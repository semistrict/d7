import {
  BouncerClient,
  BouncerError,
  CLIENT_ASSERTION_TYPE,
  base64UrlDecode,
  base64UrlEncode,
  createBouncerClientCache,
  decodeBase64UrlJson,
  generateOriginKeyPair,
  type JwksDocument,
  verifyIdTokenWithJwks,
} from "@bouncer/client";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  DOCKYARD_BOUNCER_ROLES,
  createDockyardBouncerClient,
  formatPairwiseUserLabel,
  hasDockyardPermission,
  isDockyardOrgAdmin,
  resolveBouncerOrigin,
  serveBouncerRoutes,
} from "./bouncer-config.ts";
import { renderOrgOnboardingPage } from "./auth-pages.ts";
import { fromOwnPage, sanitizeReturnTo } from "./auth-request.ts";
import { requestCredential } from "./session.ts";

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
    // Reserved and multi-label hosts never become an app origin of their own.
    expect(resolveBouncerOrigin(new URL("https://www.d7.semistrict.com/"), prodEnv)).toBe(
      "https://d7.semistrict.com",
    );
    expect(resolveBouncerOrigin(new URL("https://a.b.d7.semistrict.com/"), prodEnv)).toBe(
      "https://d7.semistrict.com",
    );
  });

  it("keeps returnTo on the origin, including dot segments that normalize to //host", () => {
    const origin = "https://acme.d7.semistrict.com";
    expect(sanitizeReturnTo("/threads?x=1#h", origin)).toBe("/threads?x=1#h");
    expect(sanitizeReturnTo("/a/..//evil.example/x", origin)).toBe("/");
    expect(sanitizeReturnTo("//evil.example", origin)).toBe("/");
    expect(sanitizeReturnTo("https://evil.example/", origin)).toBe("/");
  });

  it("tells a WebSocket ticket (a copy of the browser session) apart from the cookie itself", () => {
    const at = (path: string, headers: Record<string, string> = {}) =>
      requestCredential(new Request(`https://acme.d7.semistrict.com${path}`, { headers }));
    const cookie = { Cookie: "dockyard7_session=sealed" };
    expect(at("/ws?wsTicket=d7t1.abc", cookie)).toEqual({ kind: "ws-ticket", ticket: "d7t1.abc" });
    expect(at("/api/dockyard/context", cookie)).toEqual({ kind: "cookie" });
    expect(at("/api/x", { Authorization: "Bearer d7s1.tok" })).toEqual({
      kind: "bearer",
      token: "d7s1.tok",
    });
    expect(at("/api/x", { Authorization: "Bearer d7m1.tok" })).toEqual({ kind: "none" });
    expect(at("/mcp", { ...cookie, Authorization: "Bearer d7m1.tok" })).toEqual({
      kind: "cookie",
    });
  });

  it("accepts sign-in state changes only from the origin's own pages", () => {
    const from = (headers: Record<string, string>) =>
      new Request("https://d7.semistrict.com/api/auth/onboarding", { headers });
    expect(fromOwnPage(from({ Origin: "https://d7.semistrict.com" }), false)).toBe(true);
    expect(fromOwnPage(from({ Origin: "https://acme.d7.semistrict.com" }), false)).toBe(false);
    expect(fromOwnPage(from({ "Sec-Fetch-Site": "same-site" }), true)).toBe(false);
    expect(fromOwnPage(from({ "Sec-Fetch-Site": "none" }), true)).toBe(true);
    expect(fromOwnPage(from({ "Sec-Fetch-Site": "none" }), false)).toBe(false);
  });

  it("refuses to build a Bouncer client without BOUNCER_ORIGIN_SEED", () => {
    expect(() => createDockyardBouncerClient(new URL("https://d7.semistrict.com"), {})).toThrow(
      new Error("BOUNCER_ORIGIN_SEED is not configured."),
    );
  });

  it("verifies ML-DSA-65 ID tokens and rejects a foreign signature", async () => {
    const nowSec = Math.floor(Date.parse("2026-12-03T12:00:00.000Z") / 1000);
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
    };
    const options = { issuer, audience: origin, nowSec };

    const verified = await verifyIdTokenWithJwks(
      signTestIdToken(secretKey, kid, claims),
      jwks,
      options,
    );
    expect(verified.sub).toBe("usr_pairwise_abc123");
    expect(verified.org_id).toBe("org_semistrict");
    expect(verified.role).toBe("admin");

    const forgedJwt = signTestIdToken(createTestMlDsa65KeyPair(kid).secretKey, kid, claims);
    await expect(verifyIdTokenWithJwks(forgedJwt, jwks, options)).rejects.toThrow(
      new BouncerError("invalid_signature", "ID token signature verification failed"),
    );
  });

  it("signs in through the SDK routes with a session shared by org subdomains, refreshes it, and manages orgs for the user", async () => {
    const fixedNowMs = Date.parse("2026-12-03T12:00:00.000Z");
    const nowSec = Math.floor(fixedNowMs / 1000);
    vi.useFakeTimers();
    vi.setSystemTime(fixedNowMs);
    try {
      const { secretKey, jwks, kid } = createTestMlDsa65KeyPair();
      const issuer = "https://bouncer.semistrict.com";
      const origin = "https://d7.semistrict.com";
      const originKey = await generateOriginKeyPair();
      let clockSec = nowSec;
      const seenRequests: Array<{
        method: string;
        url: string;
        body: string | null;
        headers: Headers;
      }> = [];

      const env = {
        BASE_DOMAIN: "d7.semistrict.com",
        BOUNCER_ISSUER: issuer,
        BOUNCER_WAITLIST: "false",
        BOUNCER_ADMINS: "owner@semistrict.com",
        BOUNCER_ORIGIN_SEED: originKey.seed,
      };
      const overrides = {
        cache: createBouncerClientCache(),
        fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
          const reqUrl = requestUrl(input);
          const method = init?.method ?? "GET";
          const body = typeof init?.body === "string" ? init.body : null;
          seenRequests.push({ method, url: reqUrl, body, headers: new Headers(init?.headers) });
          if (reqUrl.endsWith("/.well-known/jwks.json")) {
            return Response.json(jwks);
          }
          if (reqUrl.endsWith("/oauth/token")) {
            const form = new URLSearchParams(body ?? "");
            expect(form.get("client_id")).toBe(origin);
            expect(form.get("client_assertion_type")).toBe(CLIENT_ASSERTION_TYPE);
            const [assertionHeader, assertionPayload] = (form.get("client_assertion") ?? "").split(
              ".",
            );
            expect(decodeBase64UrlJson(assertionHeader ?? "")).toEqual({
              alg: "ML-DSA-65",
              typ: "JWT",
              kid: originKey.kid,
            });
            expect(decodeBase64UrlJson(assertionPayload ?? "")).toMatchObject({
              iss: origin,
              sub: origin,
              aud: `${issuer}/oauth/token`,
              iat: clockSec,
            });
            const grantType = form.get("grant_type");
            if (grantType === "client_credentials") {
              return Response.json({
                access_token: "bapp_app",
                token_type: "Bearer",
                expires_in: 600,
              });
            }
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
              const idToken = signTestIdToken(secretKey, kid, {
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
      };

      const landing = "https://acme.d7.semistrict.com/api/auth/landing?returnTo=%2F";
      const login = await serveBouncerRoutes(
        new Request(`${origin}/api/bouncer/login?return_to=${encodeURIComponent(landing)}`),
        env,
        overrides,
      );
      expect(login?.status).toBe(302);
      const authorize = new URL(login?.headers.get("Location") ?? "");
      expect(authorize.origin).toBe(issuer);
      expect(authorize.searchParams.get("client_id")).toBe(origin);
      expect(authorize.searchParams.get("redirect_uri")).toBe(`${origin}/api/bouncer/callback`);
      expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
      expect(authorize.searchParams.get("scope")).toBe("openid offline_access");

      const callback = await serveBouncerRoutes(
        new Request(
          `${origin}/api/bouncer/callback?code=code_abc&state=${authorize.searchParams.get("state")}`,
          { headers: { Cookie: (login?.headers.get("Set-Cookie") ?? "").split(";")[0]! } },
        ),
        env,
        overrides,
      );
      expect(callback?.status).toBe(302);
      expect(callback?.headers.get("Location")).toBe(landing);
      const sessionSetCookie = callback?.headers
        .getSetCookie()
        .find((c) => c.startsWith("__Secure-bouncer_session="));
      expect(sessionSetCookie).toMatch(/; Domain=d7\.semistrict\.com/);
      expect(sessionSetCookie).toMatch(/; HttpOnly/);
      expect(sessionSetCookie).toMatch(/; Secure/);

      // Any org subdomain reads the same session, and Dockyard acts for that user.
      const subdomainRequest = new Request("https://acme.d7.semistrict.com/", {
        headers: { Cookie: (sessionSetCookie ?? "").split(";")[0]! },
      });
      const bouncer: BouncerClient = createDockyardBouncerClient(
        new URL(subdomainRequest.url),
        env,
        overrides,
      );
      const signedIn = await bouncer.getSession(subdomainRequest);
      expect(signedIn.user?.sub).toBe("usr_pairwise_999");
      expect(signedIn.setCookie).toEqual([]);

      clockSec = nowSec + 301;
      vi.setSystemTime(clockSec * 1000);
      const refreshed = await bouncer.getSession(subdomainRequest);
      expect(refreshed.user?.sub).toBe("usr_pairwise_999");
      expect(refreshed.setCookie.map((c) => c.split("=")[0])).toEqual(["__Secure-bouncer_session"]);

      const actor = { actSub: "usr_pairwise_999" };
      const orgs = await bouncer.listOrgs(actor);
      expect(orgs).toHaveLength(1);
      expect(orgs[0]?.organization.slug).toBe("beta");

      const inv = await bouncer.createOrgInvitation(
        "org_beta",
        { email: "teammate@beta.dev", role_slugs: ["developer"] },
        actor,
      );
      expect(inv.invited_hint).toBe("te***@beta.dev");

      const apiCalls = seenRequests.filter((r) => r.url.includes("/api/v1/"));
      expect(
        apiCalls.map((r) => [
          r.method,
          r.url,
          r.headers.get("Authorization"),
          r.headers.get("Bouncer-Act-Sub"),
        ]),
      ).toEqual([
        ["GET", `${issuer}/api/v1/orgs`, "Bearer bapp_app", "usr_pairwise_999"],
        [
          "POST",
          `${issuer}/api/v1/orgs/org_beta/invitations`,
          "Bearer bapp_app",
          "usr_pairwise_999",
        ],
      ]);
      expect(
        seenRequests
          .filter((r) => r.url.endsWith("/oauth/token"))
          .map((r) => new URLSearchParams(r.body ?? "").get("grant_type")),
      ).toEqual(["authorization_code", "refresh_token", "client_credentials"]);

      const logout = await serveBouncerRoutes(
        new Request("https://acme.d7.semistrict.com/api/bouncer/logout", {
          headers: {
            Cookie: (refreshed.setCookie[0] ?? "").split(";")[0]!,
            "Sec-Fetch-Site": "same-origin",
          },
        }),
        env,
        overrides,
      );
      expect(new URL(logout?.headers.get("Location") ?? "").pathname).toBe("/oauth/logout");
      expect(logout?.headers.getSetCookie()[0]).toMatch(/^__Secure-bouncer_session=;.*Max-Age=0/);
      expect(seenRequests.filter((r) => r.url.endsWith("/oauth/revoke"))).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("enforces RBAC permission helpers and generates DNS-safe pairwise labels/slugs", () => {
    expect(
      hasDockyardPermission(
        { role: "viewer", roles: ["viewer"], permissions: ["threads:read"] },
        "projects:manage",
      ),
    ).toBe(false);
    expect(
      hasDockyardPermission(
        {
          role: "developer",
          roles: ["developer"],
          permissions: ["projects:manage", "threads:read"],
        },
        "projects:manage",
      ),
    ).toBe(true);
    expect(
      isDockyardOrgAdmin({
        role: "org-owner",
        roles: ["org-owner"],
        permissions: ["org:manage"],
      }),
    ).toBe(true);
    expect(
      hasDockyardPermission({ role: "member", roles: ["member"], permissions: [] }, "org:manage"),
    ).toBe(false);

    expect(formatPairwiseUserLabel("usr_9f8e7d6c5b4a3210")).toBe("usr_9f8e7d6c");
  });

  it("escapes user-controlled values in the organization onboarding page", async () => {
    const html = await renderOrgOnboardingPage({
      userLabel: "usr_abc<script>",
      suggestedSlug: 'semistrict"><img src=x>',
      baseDomain: "d7.semistrict.com",
      query: 'returnTo=%2F&org="><b>',
      error: "Slug <b>taken</b>",
      status: 409,
    }).text();
    expect(html).toContain(
      'action="/api/auth/onboarding?returnTo=%2F&amp;org=&quot;&gt;&lt;b&gt;"',
    );
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<img src=x>");
    expect(html).toContain("usr_abc&lt;script&gt;");
    expect(html).toContain("Slug &lt;b&gt;taken&lt;/b&gt;");
    expect(html).toContain("Create your organization");
  });
});

describe("GET /.well-known/bouncer.json", () => {
  const issuer = "https://bouncer.semistrict.com";
  const apex = "https://d7.semistrict.com";
  const policyKey = ml_kem768.keygen();
  const bouncerJwks = {
    keys: [
      {
        kty: "AKP",
        alg: "ML-KEM-768",
        use: "enc",
        kid: "kem_test",
        pub: base64UrlEncode(policyKey.publicKey),
      },
    ],
  };
  const overrides = {
    cache: createBouncerClientCache(),
    fetch: async (input: RequestInfo | URL) => {
      expect(requestUrl(input)).toBe(`${issuer}/.well-known/jwks.json`);
      return Response.json(bouncerJwks);
    },
  };
  const env = (seed: string) => ({
    BASE_DOMAIN: "d7.semistrict.com",
    BOUNCER_ISSUER: issuer,
    BOUNCER_WAITLIST: "yes",
    BOUNCER_ADMINS: " Owner@Semistrict.com ,not-an-email\nsecond@semistrict.com",
    BOUNCER_ORIGIN_SEED: seed,
    APP_DISPLAY_NAME: "dockyard 7",
  });

  /** Opens a policy sealed per docs/app-protocol.md, as Bouncer does. */
  async function openSealedPolicy(sealed: {
    ek: string;
    iv: string;
    ct: string;
  }): Promise<unknown> {
    const sharedSecret = ml_kem768.decapsulate(base64UrlDecode(sealed.ek), policyKey.secretKey);
    const ikm = await crypto.subtle.importKey("raw", sharedSecret, "HKDF", false, ["deriveKey"]);
    const key = await crypto.subtle.deriveKey(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: new Uint8Array(),
        info: new TextEncoder().encode(`bouncer-policy-v1:${apex}`),
      },
      ikm,
      { name: "AES-GCM", length: 256 },
      false,
      ["decrypt"],
    );
    const plaintext = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: base64UrlDecode(sealed.iv),
        additionalData: new TextEncoder().encode(apex),
      },
      key,
      base64UrlDecode(sealed.ct),
    );
    return JSON.parse(new TextDecoder().decode(plaintext));
  }

  it("publishes the apex origin key and Dockyard's policy sealed to Bouncer", async () => {
    const { seed, wellKnownKey } = await generateOriginKeyPair();
    const res = await serveBouncerRoutes(
      new Request(`${apex}/.well-known/bouncer.json`),
      env(seed),
      overrides,
    );

    expect(res?.status).toBe(200);
    expect(res?.headers.get("Content-Type")).toBe("application/json");
    expect(res?.headers.get("Cache-Control")).toBe("public, max-age=300");
    const doc = (await res?.json()) as {
      origin: string;
      keys: unknown[];
      policy: { alg: string; kid: string; ek: string; iv: string; ct: string };
    };
    expect(wellKnownKey.alg).toBe("ML-DSA-65");
    expect(doc.origin).toBe(apex);
    expect(doc.keys).toEqual([wellKnownKey]);
    expect(doc.policy).toMatchObject({ alg: "ML-KEM-768+A256GCM", kid: "kem_test" });
    expect(await openSealedPolicy(doc.policy)).toEqual({
      v: 1,
      name: "dockyard 7",
      waitlist: true,
      admins: ["owner@semistrict.com", "second@semistrict.com"],
      orgs: true,
      multiple_roles: true,
      roles: DOCKYARD_BOUNCER_ROLES,
      request_username: true,
    });
  });

  it("is not served on reserved subdomains", async () => {
    const { seed } = await generateOriginKeyPair();
    const res = await serveBouncerRoutes(
      new Request("https://www.d7.semistrict.com/.well-known/bouncer.json"),
      env(seed),
      overrides,
    );

    expect(res?.status).toBe(404);
  });

  it("is not served on org subdomains", async () => {
    const { seed } = await generateOriginKeyPair();
    const res = await serveBouncerRoutes(
      new Request("https://acme.d7.semistrict.com/.well-known/bouncer.json"),
      env(seed),
      overrides,
    );

    expect(res?.status).toBe(404);
  });

  it("leaves T3 Code's /api/auth routes to the rest of the router without needing the seed", async () => {
    const res = await serveBouncerRoutes(new Request(`${apex}/api/auth/session`), {
      BASE_DOMAIN: "d7.semistrict.com",
    });

    expect(res).toBeNull();
  });
});
