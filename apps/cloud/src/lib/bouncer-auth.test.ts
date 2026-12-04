import { describe, expect, it, vi } from "vite-plus/test";
import type { AppEnv } from "../env.ts";
import {
  BouncerClient,
  BouncerError,
  base64UrlEncode,
  computeBouncerPolicy,
  hashAdminEmail,
  type JwksDocument,
  type PublicJwk,
  verifyIdTokenWithJwks,
} from "./bouncer/index.ts";
import {
  DOCKYARD_BOUNCER_ROLES,
  createDockyardBouncerClient,
  formatPairwiseUserLabel,
  hasDockyardPermission,
  isDockyardOrgAdmin,
  resolveBouncerOrigin,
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

async function createTestEs256KeyPair(): Promise<{
  readonly privateKey: CryptoKey;
  readonly jwks: JwksDocument;
  readonly kid: string;
}> {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const pubJwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as PublicJwk;
  const kid = "test-kid-1";
  return {
    privateKey: pair.privateKey,
    kid,
    jwks: {
      keys: [
        {
          ...pubJwk,
          kid,
          alg: "ES256",
          use: "sig",
        },
      ],
    },
  };
}

async function signTestIdToken(
  privateKey: CryptoKey,
  kid: string,
  payload: Record<string, unknown>,
): Promise<string> {
  const enc = new TextEncoder();
  const headerB64 = base64UrlEncode(enc.encode(JSON.stringify({ alg: "ES256", typ: "JWT", kid })));
  const payloadB64 = base64UrlEncode(enc.encode(JSON.stringify(payload)));
  const sigBuf = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    privateKey,
    enc.encode(`${headerB64}.${payloadB64}`),
  );
  return `${headerB64}.${payloadB64}.${base64UrlEncode(sigBuf)}`;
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

  it("computes deterministic canonical bouncer_policy and salted admin hashes", async () => {
    const origin = "https://d7.semistrict.com";
    const hash = await hashAdminEmail(origin, "  Alice@Example.com ");
    const policy = await computeBouncerPolicy({
      origin,
      waitlist: true,
      admins: ["alice@example.com", "ALICE@EXAMPLE.COM"],
      orgs: true,
      defaultRole: "member",
      multipleRoles: true,
      roles: DOCKYARD_BOUNCER_ROLES,
    });
    expect(policy.policy.v).toBe(1);
    expect(policy.policy.waitlist).toBe(true);
    expect(policy.policy.orgs).toBe(true);
    expect(policy.policy.multiple_roles).toBe(true);
    expect(policy.policy.default_role).toBeUndefined();
    expect(policy.policy.admin_hashes).toEqual([hash]);
    expect(policy.canonicalJson).not.toContain("alice@example.com");
    expect(policy.commitmentJson).not.toContain("admin_hashes");
    expect(policy.policyHash.length).toBeGreaterThan(20);
  });

  it("verifies ES256 ID tokens and rejects tampered policy_hash or unknown admin_hash claims", async () => {
    const fixedNowMs = Date.parse("2026-12-03T12:00:00.000Z");
    const nowSec = Math.floor(fixedNowMs / 1000);
    const { privateKey, jwks, kid } = await createTestEs256KeyPair();
    const issuer = "https://bouncer.semistrict.com";
    const origin = "https://d7.semistrict.com";

    const policy = await computeBouncerPolicy({
      origin,
      orgs: true,
      multipleRoles: true,
      roles: DOCKYARD_BOUNCER_ROLES,
    });

    const validJwt = await signTestIdToken(privateKey, kid, {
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
      policy_hash: policy.policyHash,
    });

    const claims = await verifyIdTokenWithJwks(validJwt, jwks, {
      issuer,
      audience: origin,
      expectedPolicyHash: policy.policyHash,
      nowSec,
    });
    expect(claims.sub).toBe("usr_pairwise_abc123");
    expect(claims.org_id).toBe("org_semistrict");
    expect(claims.role).toBe("admin");

    const tamperedJwt = await signTestIdToken(privateKey, kid, {
      iss: issuer,
      sub: "usr_pairwise_abc123",
      aud: origin,
      iat: nowSec,
      exp: nowSec + 3600,
      role: "admin",
      policy_hash: "wrong-policy-hash",
    });

    await expect(
      verifyIdTokenWithJwks(tamperedJwt, jwks, {
        issuer,
        audience: origin,
        expectedPolicyHash: policy.policyHash,
        nowSec,
      }),
    ).rejects.toThrow(BouncerError);

    const badAdminJwt = await signTestIdToken(privateKey, kid, {
      iss: issuer,
      sub: "usr_pairwise_abc123",
      aud: origin,
      iat: nowSec,
      exp: nowSec + 3600,
      role: "admin",
      policy_hash: policy.policyHash,
      admin_hash: "untrusted-admin-hash",
    });

    await expect(
      verifyIdTokenWithJwks(badAdminJwt, jwks, {
        issuer,
        audience: origin,
        expectedPolicyHash: policy.policyHash,
        expectedAdminHashes: [],
        nowSec,
      }),
    ).rejects.toThrow(BouncerError);
  });

  it("performs PKCE authorization URL, code exchange, refresh-token org switching, and org REST calls", async () => {
    const fixedNowMs = Date.parse("2026-12-03T12:00:00.000Z");
    const nowSec = Math.floor(fixedNowMs / 1000);
    vi.useFakeTimers();
    vi.setSystemTime(fixedNowMs);
    try {
      const { privateKey, jwks, kid } = await createTestEs256KeyPair();
      const issuer = "https://bouncer.semistrict.com";
      const origin = "https://d7.semistrict.com";
      const seenRequests: Array<{ method: string; url: string; body: string | null }> = [];

      const bouncer: BouncerClient = createDockyardBouncerClient({
        origin,
        env: {
          BOUNCER_ISSUER: issuer,
          BOUNCER_WAITLIST: "false",
          BOUNCER_ADMINS: "owner@semistrict.com",
        },
        fetchImpl: async (input, init) => {
          const reqUrl =
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          const method = init?.method ?? "GET";
          const body = typeof init?.body === "string" ? init.body : null;
          seenRequests.push({ method, url: reqUrl, body });

          if (reqUrl.endsWith("/.well-known/jwks.json")) {
            return Response.json(jwks);
          }
          if (reqUrl.endsWith("/oauth/token")) {
            const form = new URLSearchParams(body ?? "");
            const grantType = form.get("grant_type");
            const policy = await bouncer.getPolicy();
            if (grantType === "authorization_code") {
              const idToken = await signTestIdToken(privateKey, kid, {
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
                policy_hash: policy.policyHash,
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
              const switchedOrgId = form.get("organization_id") || "org_alpha";
              const idToken = await signTestIdToken(privateKey, kid, {
                iss: issuer,
                sub: "usr_pairwise_999",
                aud: origin,
                iat: nowSec,
                exp: nowSec + 3600,
                role: "developer",
                roles: ["developer", "org-reviewer"],
                permissions: ["projects:manage", "threads:read", "threads:share", "threads:write"],
                org_id: switchedOrgId,
                org_name: "beta",
                policy_hash: policy.policyHash,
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
      });

      const authz = await bouncer.createAuthorizationUrl({ organizationId: "org_alpha" });
      const parsedAuthz = new URL(authz.url);
      expect(parsedAuthz.origin).toBe(issuer);
      expect(parsedAuthz.searchParams.get("client_id")).toBe(origin);
      expect(parsedAuthz.searchParams.get("redirect_uri")).toBe(`${origin}/api/auth/callback`);
      expect(parsedAuthz.searchParams.get("code_challenge_method")).toBe("S256");
      expect(parsedAuthz.searchParams.get("scope")).toBe("openid offline_access");
      expect(parsedAuthz.searchParams.get("organization_id")).toBe("org_alpha");
      expect(parsedAuthz.searchParams.get("bouncer_policy")).toBeTruthy();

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
