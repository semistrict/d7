import { describe, expect, it } from "vite-plus/test";

import type { AppEnv } from "../env.ts";
import {
  FLAMINGO_JWKS_PATH,
  flamingoJwks,
  flamingoOrganizationId,
} from "../lib/flamingo-identity.ts";
import type { CloudSession } from "../lib/session.ts";
import { handleFlamingoRoutes } from "./flamingo-routes.ts";

const ISSUER = "https://d7.semistrict.com";
const PAGE = "https://flamingo.semistrict.com/sites/tnt_00000000000000000000/db_1/board/";
const SESSION_SECRET = "test-secret";

const session = {
  sessionId: "session",
  userId: "gh:123",
  displayName: "ada",
  avatarUrl: null,
  orgId: "gh_user_123",
  orgSlug: "ada",
  orgName: "Ada",
  sessionMethod: "browser-session-cookie",
} as unknown as CloudSession;

/** `gh_org_7` is still cached for the user, who has since left it. */
const env = {
  SESSION_SECRET,
  USER_PROFILE_DO: {
    getByName: () => ({
      getProfile: async () => ({
        displayName: "Ada L",
        avatarUrl: "https://example.test/ada.png",
        verifiedEmails: ["ada@example.test"],
      }),
      listCachedOrgs: async () => [
        { orgId: "gh_org_42", name: "Acme" },
        { orgId: "gh_org_7", name: "Left" },
      ],
    }),
  },
  ORG_DO: {
    getByName: (orgId: string) => ({
      getActiveMemberAccess: async () =>
        orgId === "gh_org_7" ? null : { role: "member", isAdmin: orgId === "gh_user_123" },
    }),
  },
} as unknown as AppEnv;

async function ask(use: "panel" | "agent", body: object, by: Partial<CloudSession> = {}) {
  const response = await handleFlamingoRoutes(
    new Request(`${ISSUER}/api/dockyard/flamingo/${use}`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
    env,
    { ...session, ...by } as CloudSession,
  );
  return { status: response!.status, body: (await response!.json()) as Record<string, string> };
}

/** Reads an assertion as Flamingo does: with nothing but the published keys. */
async function verify(assertion: string) {
  const [header, payload, signature] = assertion.split(".") as [string, string, string];
  const decode = (part: string) => Uint8Array.from(Buffer.from(part, "base64url"));
  const json = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
  const { keys } = await flamingoJwks(SESSION_SECRET);
  const jwk = keys.find((key) => key.kid === json(header).kid);
  const key = await crypto.subtle.importKey("jwk", jwk as JsonWebKey, "Ed25519", false, ["verify"]);
  const signed = new TextEncoder().encode(`${header}.${payload}`);
  expect(await crypto.subtle.verify("Ed25519", key, decode(signature), signed)).toBe(true);
  return json(payload);
}

describe("Flamingo identity", () => {
  it("names an organization the way Flamingo does", async () => {
    // sha256("https://d7.semistrict.com|org|gh_org_42"), which Flamingo computes on its own.
    expect(await flamingoOrganizationId(ISSUER, "gh_org_42")).toBe("tnt_720a7b4e152f8ed98f18");
    expect(FLAMINGO_JWKS_PATH).toBe("/.well-known/jwks.json");
  });

  it("vouches for a viewer in the workspace that owns the page, without their email", async () => {
    const organization = await flamingoOrganizationId(ISSUER, "gh_org_42");
    const { status, body } = await ask("panel", { flamingo: PAGE, organization });
    expect({ status, organization: body.organization }).toEqual({ status: 200, organization });
    const claims = await verify(body.assertion!);
    expect(claims).toEqual({
      iss: ISSUER,
      aud: "https://flamingo.semistrict.com/v1/embed",
      sub: "gh:123",
      name: "Ada L",
      picture: "https://example.test/ada.png",
      org: { id: "gh_org_42", name: "Acme", role: "member" },
      iat: expect.any(Number),
      nbf: expect.any(Number),
      exp: claims.iat + 300,
      jti: expect.any(String),
    });
  });

  it("does not vouch for a workspace the viewer is not in, or for another site", async () => {
    for (const orgId of ["gh_org_7", "gh_org_99"]) {
      const organization = await flamingoOrganizationId(ISSUER, orgId);
      const { status, body } = await ask("panel", { flamingo: PAGE, organization });
      expect({ status, code: body.code }).toEqual({ status: 403, code: "not-member" });
    }
    const organization = await flamingoOrganizationId(ISSUER, "gh_org_42");
    expect((await ask("panel", { flamingo: "https://evil.example/", organization })).status).toBe(
      400,
    );
  });

  it("vouches for agents only on a linked machine, in the active workspace by default", async () => {
    expect((await ask("agent", { flamingo: PAGE })).status).toBe(403);
    const { body } = await ask("agent", { flamingo: PAGE }, { sessionMethod: "machine-proxy" });
    expect(await verify(body.assertion!)).toMatchObject({
      aud: "https://flamingo.semistrict.com/oauth/token",
      org: { id: "gh_user_123", name: "Ada", role: "admin" },
    });
  });
});
