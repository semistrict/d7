import {
  BouncerClient,
  BouncerError,
  base64UrlEncode,
  createBouncerClientCache,
  generateOriginKeyPair,
  type JwksDocument,
  verifyIdTokenWithJwks,
} from "@bouncer/client";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { describe, expect, it, vi } from "vite-plus/test";
import type { AppEnv } from "../env.ts";
import {
  DOCKYARD_BOUNCER_ROLES,
  createDockyardBouncerClient,
  formatPairwiseUserLabel,
  hasDockyardPermission,
  isDockyardOrgAdmin,
  resolveBouncerOrigin,
  serveBouncerWellKnown,
} from "./bouncer-config.ts";
import { renderOrgOnboardingPage } from "./auth-pages.ts";
import {
  OIDC_STATE_COOKIE_NAME,
  ONBOARDING_COOKIE_NAME,
  clearOidcStateCookies,
  clearOnboardingCookies,
  readOidcStateCookie,
  readOnboardingCookie,
  sealOidcStateCookie,
  sealOnboardingCookie,
} from "./session.ts";

function createTestMlDsa65KeyPair(kid = "test-kid-1"): {
  readonly secretKey: Uint8Array;
  readonly jwks: JwksDocument;
  readonly kid: string;
} {
  const { publicKey, secretKey } = ml_dsa65.keygen();
  return {
    secretKey,
    kid,
    jwks: {
      keys: [{ kty: "AKP", alg: "ML-DSA-65", use: "sig", kid, pub: base64UrlEncode(publicKey) }],
    },
  };
}

function signTestIdToken(
  secretKey: Uint8Array,
  kid: string,
  payload: Record<string, unknown>,
): string {
  const enc = new TextEncoder();
  const headerB64 = base64UrlEncode(
    enc.encode(JSON.stringify({ alg: "ML-DSA-65", typ: "JWT", kid })),
  );
  const payloadB64 = base64UrlEncode(enc.encode(JSON.stringify(payload)));
  const sig = ml_dsa65.sign(enc.encode(`${headerB64}.${payloadB64}`), secretKey);
  return `${headerB64}.${payloadB64}.${base64UrlEncode(sig)}`;
}

function requestUrl(input: RequestInfo | URL): string {
  return typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
}

describe("Dockyard 7 Bouncer authentication, organizations & RBAC", () => {
  it("resolves canonical apex origin as Bouncer client_id across org subdomains and local dev", () => {
    const prodEnv = { BASE_DOMAIN: "d7.semistrict.com" };
    expect(resolveBouncerOrigin(new URL("https://d7.semistrict.com/"), prodEnv)).toBe(
      "https://d7.semistrict.com",
    );
    expect(resolveBouncerOrigin(new URL("https://acme.d7.semistrict.com/ws"), prodEnv)).toBe(
      "https://d7.semistrict.com",
    );
    expect(resolveBouncerOrigin(new URL("http://acme.localhost:8795/"), prodEnv)).toBe(
      "http://localhost:8795",
    );
    expect(
      resolveBouncerOrigin(new URL("https://acme.d7.semistrict.com/"), {
        ...prodEnv,
        BOUNCER_ORIGIN: "https://custom.d7.example/ignored",
      }),
    ).toBe("https://custom.d7.example");
  });

  it("registers Dockyard's waitlist, admins, and RBAC roles with Bouncer as one cached config", async () => {
    const configBodies: unknown[] = [];
    const bouncer = createDockyardBouncerClient({
      origin: "https://d7.semistrict.com/some/path",
      env: {
        BOUNCER_ISSUER: "https://bouncer.semistrict.com/",
        BOUNCER_WAITLIST: "yes",
        BOUNCER_ADMINS: " Owner@Semistrict.com ,not-an-email\nsecond@semistrict.com",
      },
      overrides: {
        cache: createBouncerClientCache(),
        fetch: async (input, init) => {
          expect(requestUrl(input)).toBe("https://bouncer.semistrict.com/oauth/config");
          expect(init?.method).toBe("POST");
          configBodies.push(JSON.parse(String(init?.body)));
          return Response.json({ config_id: "cfg_dockyard" });
        },
      },
    });

    expect(await bouncer.getConfigId()).toBe("cfg_dockyard");
    expect(await bouncer.getConfigId()).toBe("cfg_dockyard");
    expect(configBodies).toEqual([
      {
        origin: "https://d7.semistrict.com",
        waitlist: true,
        admins: ["owner@semistrict.com", "second@semistrict.com"],
        orgs: true,
        multiple_roles: true,
        roles: DOCKYARD_BOUNCER_ROLES,
      },
    ]);
  });

  it("shares the registered config_id across per-request clients in an isolate", async () => {
    const configCalls: string[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      configCalls.push(requestUrl(input));
      return Response.json({ config_id: "cfg_shared" });
    });
    try {
      const env = {
        BOUNCER_ISSUER: "https://bouncer.semistrict.com",
        BOUNCER_WAITLIST: "false",
        BOUNCER_ADMINS: "",
      };
      const origin = "https://shared-cache.d7.example";
      const first = createDockyardBouncerClient({ origin, env });
      const second = createDockyardBouncerClient({ origin, env });
      expect(second).not.toBe(first);
      expect(await first.getConfigId()).toBe("cfg_shared");
      expect(await second.getConfigId()).toBe("cfg_shared");
      expect(configCalls).toEqual(["https://bouncer.semistrict.com/oauth/config"]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("verifies ML-DSA-65 ID tokens and rejects a mismatched config_id or foreign signature", async () => {
    const fixedNowMs = Date.parse("2026-12-03T12:00:00.000Z");
    const nowSec = Math.floor(fixedNowMs / 1000);
    const { secretKey, jwks, kid } = createTestMlDsa65KeyPair();
    const issuer = "https://bouncer.semistrict.com";
    const origin = "https://d7.semistrict.com";
    const claims = {
      iss: issuer,
      sub: "usr_pairwise_abc123",
      aud: origin,
      iat: nowSec,
      exp: nowSec + 3600,
      role: "admin",
      roles: ["admin"],
      permissions: DOCKYARD_BOUNCER_ROLES.admin,
      org_id: "org_semistrict",
      org_name: "semistrict",
      config_id: "cfg_dockyard",
    };
    const options = { issuer, audience: origin, expectedConfigId: "cfg_dockyard", nowSec };

    const verified = await verifyIdTokenWithJwks(
      signTestIdToken(secretKey, kid, claims),
      jwks,
      options,
    );
    expect(verified.sub).toBe("usr_pairwise_abc123");
    expect(verified.org_id).toBe("org_semistrict");
    expect(verified.role).toBe("admin");

    const otherConfigJwt = signTestIdToken(secretKey, kid, { ...claims, config_id: "cfg_other" });
    await expect(verifyIdTokenWithJwks(otherConfigJwt, jwks, options)).rejects.toMatchObject({
      name: "BouncerError",
      code: "config_mismatch",
    });

    const forgedJwt = signTestIdToken(createTestMlDsa65KeyPair(kid).secretKey, kid, claims);
    await expect(verifyIdTokenWithJwks(forgedJwt, jwks, options)).rejects.toThrow(
      new BouncerError("invalid_signature", "ID token signature verification failed"),
    );
  });

  it("performs PKCE authorization URL, code exchange, refresh-token org switching, and org REST calls", async () => {
    const fixedNowMs = Date.parse("2026-12-03T12:00:00.000Z");
    const nowSec = Math.floor(fixedNowMs / 1000);
    vi.useFakeTimers();
    vi.setSystemTime(fixedNowMs);
    try {
      const { secretKey, jwks, kid } = createTestMlDsa65KeyPair();
      const issuer = "https://bouncer.semistrict.com";
      const origin = "https://d7.semistrict.com";
      const configId = "cfg_dockyard";
      const seenRequests: Array<{ method: string; url: string; body: string | null }> = [];

      const bouncer: BouncerClient = createDockyardBouncerClient({
        origin,
        env: {
          BOUNCER_ISSUER: issuer,
          BOUNCER_WAITLIST: "false",
          BOUNCER_ADMINS: "owner@semistrict.com",
        },
        overrides: {
          cache: createBouncerClientCache(),
          fetch: async (input, init) => {
            const reqUrl = requestUrl(input);
            const method = init?.method ?? "GET";
            const body = typeof init?.body === "string" ? init.body : null;
            seenRequests.push({ method, url: reqUrl, body });

            if (reqUrl.endsWith("/oauth/config") && method === "POST") {
              return Response.json({ config_id: configId });
            }
            if (reqUrl.endsWith("/.well-known/jwks.json")) {
              return Response.json(jwks);
            }
            if (reqUrl.endsWith("/oauth/token")) {
              const form = new URLSearchParams(body ?? "");
              const grantType = form.get("grant_type");
              if (grantType === "authorization_code") {
                const idToken = signTestIdToken(secretKey, kid, {
                  iss: issuer,
                  sub: "usr_pairwise_999",
                  aud: origin,
                  iat: nowSec,
                  exp: nowSec + 3600,
                  role: "admin",
                  roles: ["admin"],
                  permissions: DOCKYARD_BOUNCER_ROLES.admin,
                  org_id: "org_alpha",
                  org_name: "alpha",
                  config_id: configId,
                });
                return Response.json({
                  access_token: "at_1",
                  token_type: "Bearer",
                  expires_in: 3600,
                  scope: "openid offline_access",
                  id_token: idToken,
                  refresh_token: "rt_1",
                });
              }
              if (grantType === "refresh_token") {
                expect(form.get("refresh_token")).toBe("rt_1");
                expect(form.get("config_id")).toBe(configId);
                const switchedOrgId = form.get("organization_id") || "org_alpha";
                const idToken = signTestIdToken(secretKey, kid, {
                  iss: issuer,
                  sub: "usr_pairwise_999",
                  aud: origin,
                  iat: nowSec,
                  exp: nowSec + 3600,
                  role: "developer",
                  roles: ["developer", "org-reviewer"],
                  permissions: [
                    "projects:manage",
                    "threads:read",
                    "threads:share",
                    "threads:write",
                  ],
                  org_id: switchedOrgId,
                  org_name: "beta",
                  config_id: configId,
                });
                return Response.json({
                  access_token: "at_2",
                  token_type: "Bearer",
                  expires_in: 3600,
                  scope: "openid offline_access",
                  id_token: idToken,
                  refresh_token: "rt_2",
                });
              }
            }
            if (reqUrl.endsWith("/api/v1/orgs") && method === "GET") {
              return Response.json({
                data: [
                  {
                    organization: {
                      object: "organization",
                      id: "org_beta",
                      name: "beta",
                      slug: "beta",
                      domains: ["beta.dev"],
                      auto_join_domains: true,
                      metadata: {},
                      created_at: 1,
                      updated_at: 1,
                    },
                    membership: {
                      object: "organization_membership",
                      id: "mem_1",
                      organization_id: "org_beta",
                      status: "active",
                      role: { slug: "developer" },
                      roles: [{ slug: "developer" }, { slug: "org-reviewer" }],
                      permissions: ["projects:manage", "threads:read"],
                    },
                  },
                ],
              });
            }
            if (reqUrl.endsWith("/api/v1/orgs/org_beta/invitations") && method === "POST") {
              return Response.json(
                {
                  object: "invitation",
                  id: "inv_1",
                  organization_id: "org_beta",
                  invited_hint: "te***@beta.dev",
                  role_slug: "developer",
                  role_slugs: ["developer"],
                  state: "pending",
                  accept_invitation_url: "https://bouncer.semistrict.com/invite?token=tok_123",
                  expires_at: fixedNowMs + 86_400_000,
                  created_at: fixedNowMs,
                  accepted_at: null,
                },
                { status: 201 },
              );
            }
            if (reqUrl.endsWith("/oauth/revoke") && method === "POST") {
              return new Response(null, { status: 200 });
            }
            return new Response("Not Found", { status: 404 });
          },
        },
      });

      const authz = await bouncer.createAuthorizationUrl({ organizationId: "org_alpha" });
      const parsedAuthz = new URL(authz.url);
      expect(parsedAuthz.origin).toBe(issuer);
      expect(parsedAuthz.searchParams.get("client_id")).toBe(origin);
      expect(parsedAuthz.searchParams.get("redirect_uri")).toBe(`${origin}/api/auth/callback`);
      expect(parsedAuthz.searchParams.get("code_challenge_method")).toBe("S256");
      expect(parsedAuthz.searchParams.get("scope")).toBe("openid offline_access");
      expect(parsedAuthz.searchParams.get("organization_id")).toBe("org_alpha");
      expect(parsedAuthz.searchParams.get("config_id")).toBe(configId);
      expect(authz.configId).toBe(configId);

      const exchanged = await bouncer.exchangeCode({
        code: "code_abc",
        codeVerifier: authz.codeVerifier,
      });
      expect(exchanged.user.sub).toBe("usr_pairwise_999");
      expect(exchanged.user.orgId).toBe("org_alpha");
      expect(exchanged.user.isAdmin).toBe(true);
      expect(exchanged.refreshToken).toBe("rt_1");

      // Refresh-token org switching
      const switched = await bouncer.refresh({
        refreshToken: exchanged.refreshToken!,
        organizationId: "org_beta",
      });
      expect(switched.user.orgId).toBe("org_beta");
      expect(switched.user.roles).toEqual(["developer", "org-reviewer"]);
      expect(switched.refreshToken).toBe("rt_2");

      const orgs = await bouncer.listOrgs(switched.accessToken);
      expect(orgs).toHaveLength(1);
      expect(orgs[0]?.organization.slug).toBe("beta");

      const inv = await bouncer.createOrgInvitation(switched.accessToken, "org_beta", {
        email: "teammate@beta.dev",
        role_slugs: ["developer"],
      });
      expect(inv.invited_hint).toBe("te***@beta.dev");
      expect(inv.accept_invitation_url).toContain("https://bouncer.semistrict.com/invite?token=");

      await bouncer.revokeToken(switched.refreshToken!);
      expect(seenRequests.some((r) => r.url.endsWith("/oauth/revoke"))).toBe(true);
      expect(seenRequests.filter((r) => r.url.endsWith("/oauth/config"))).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("enforces RBAC permission helpers and generates DNS-safe pairwise labels/slugs", () => {
    expect(
      hasDockyardPermission(
        { role: "viewer", roles: ["viewer"], permissions: ["threads:read"], isAdmin: false },
        "projects:manage",
      ),
    ).toBe(false);
    expect(
      hasDockyardPermission(
        {
          role: "developer",
          roles: ["developer"],
          permissions: ["projects:manage", "threads:read"],
          isAdmin: false,
        },
        "projects:manage",
      ),
    ).toBe(true);
    expect(
      isDockyardOrgAdmin({
        role: "org-owner",
        roles: ["org-owner"],
        permissions: ["org:manage"],
        isAdmin: false,
      }),
    ).toBe(true);

    expect(formatPairwiseUserLabel("usr_9f8e7d6c5b4a3210")).toBe("usr_9f8e7d6c");
  });

  it("seals, reads, and clears OIDC PKCE state and org onboarding cookies", async () => {
    const fakeEnv = { SESSION_SECRET: "test-oidc-state-secret-32-bytes!!" } as AppEnv;
    const cookieHeader = await sealOidcStateCookie(
      fakeEnv,
      {
        state: "st_123",
        codeVerifier: "cv_456",
        bouncerOrigin: "https://d7.semistrict.com",
        returnTo: "/threads",
        requestedOrgSlug: "semistrict",
      },
      true,
      ".d7.semistrict.com",
    );
    expect(cookieHeader).toContain(`${OIDC_STATE_COOKIE_NAME}=`);
    expect(cookieHeader).toContain("HttpOnly");
    expect(cookieHeader).toContain("SameSite=Lax");
    expect(cookieHeader).toContain("Domain=.d7.semistrict.com");

    const cookiePair = cookieHeader.split(";")[0]!;
    const req = new Request("https://d7.semistrict.com/api/auth/callback", {
      headers: { Cookie: cookiePair },
    });
    const decoded = await readOidcStateCookie(req, fakeEnv);
    expect(decoded?.state).toBe("st_123");
    expect(decoded?.codeVerifier).toBe("cv_456");
    expect(decoded?.requestedOrgSlug).toBe("semistrict");

    const cleared = clearOidcStateCookies(true, ".d7.semistrict.com");
    expect(cleared).toHaveLength(2);
    expect(cleared[0]).toContain("Max-Age=0");

    const onboardingHeader = await sealOnboardingCookie(
      fakeEnv,
      {
        sessionId: "ses_onboard_1",
        userId: "usr_pairwise_999",
        bouncerOrigin: "https://d7.semistrict.com",
        returnTo: "/threads",
        requestedOrgSlug: "semistrict",
      },
      true,
      ".d7.semistrict.com",
    );
    expect(onboardingHeader).toContain(`${ONBOARDING_COOKIE_NAME}=`);
    expect(onboardingHeader).toContain("HttpOnly");
    const onboardingReq = new Request("https://d7.semistrict.com/api/auth/onboarding", {
      headers: { Cookie: onboardingHeader.split(";")[0]! },
    });
    const decodedOnboarding = await readOnboardingCookie(onboardingReq, fakeEnv);
    expect(decodedOnboarding?.sessionId).toBe("ses_onboard_1");
    expect(decodedOnboarding?.userId).toBe("usr_pairwise_999");
    expect(decodedOnboarding?.requestedOrgSlug).toBe("semistrict");

    const clearedOnboarding = clearOnboardingCookies(true, ".d7.semistrict.com");
    expect(clearedOnboarding).toHaveLength(2);
    expect(clearedOnboarding[0]).toContain("Max-Age=0");
  });

  it("escapes user-controlled values in the organization onboarding page", async () => {
    const html = await renderOrgOnboardingPage({
      userLabel: "usr_abc<script>",
      suggestedSlug: 'semistrict"><img src=x>',
      baseDomain: "d7.semistrict.com",
      error: "Slug <b>taken</b>",
      status: 409,
    }).text();
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<img src=x>");
    expect(html).toContain("usr_abc&lt;script&gt;");
    expect(html).toContain("Slug &lt;b&gt;taken&lt;/b&gt;");
    expect(html).toContain("Create your organization");
  });
});

describe("GET /.well-known/bouncer.json", () => {
  const prodEnv = { BASE_DOMAIN: "d7.semistrict.com" };

  it("publishes the apex origin's ML-DSA-65 key from BOUNCER_ORIGIN_SEED", async () => {
    const { seed, wellKnownKey } = await generateOriginKeyPair();
    const res = await serveBouncerWellKnown(
      new URL("https://d7.semistrict.com/.well-known/bouncer.json"),
      { ...prodEnv, BOUNCER_ORIGIN_SEED: seed },
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/json");
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=300");
    expect(wellKnownKey.alg).toBe("ML-DSA-65");
    expect(await res.json()).toEqual({
      origin: "https://d7.semistrict.com",
      orgs: true,
      waitlist: false,
      waitlist_mode: "bouncer",
      default_role: "member",
      multiple_roles: true,
      roles: DOCKYARD_BOUNCER_ROLES,
      keys: [wellKnownKey],
    });
  });

  it("is not served on org subdomains", async () => {
    const { seed } = await generateOriginKeyPair();
    const res = await serveBouncerWellKnown(
      new URL("https://acme.d7.semistrict.com/.well-known/bouncer.json"),
      { ...prodEnv, BOUNCER_ORIGIN_SEED: seed },
    );

    expect(res.status).toBe(404);
  });

  it("is not served without an origin seed", async () => {
    const res = await serveBouncerWellKnown(
      new URL("https://d7.semistrict.com/.well-known/bouncer.json"),
      prodEnv,
    );

    expect(res.status).toBe(404);
  });
});
