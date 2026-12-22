import { flamingoOriginOf } from "@t3tools/shared/flamingoEmbed";

import { orgStub, userProfileStub, type AppEnv } from "../env.ts";
import {
  flamingoOrganizationId,
  signFlamingoAssertion,
  type FlamingoUse,
  type FlamingoWorkspace,
} from "../lib/flamingo-identity.ts";
import { parseRequestOrgHost } from "../lib/org-host.ts";
import type { CloudSession } from "../lib/session.ts";

const USE_BY_PATH: Readonly<Record<string, FlamingoUse>> = {
  "/api/dockyard/flamingo/panel": "panel",
  "/api/dockyard/flamingo/agent": "agent",
};

const json = (data: unknown, status = 200) =>
  Response.json(data, { status, headers: { "Cache-Control": "no-store" } });

/**
 * Vouches for the signed-in user to Flamingo, as a member of one workspace: the one behind
 * `organization` (Flamingo's id for it), or the session's own when a caller has no page yet.
 */
export async function handleFlamingoRoutes(
  request: Request,
  env: AppEnv,
  session: CloudSession,
): Promise<Response | null> {
  const url = new URL(request.url);
  const use = USE_BY_PATH[url.pathname];
  if (use === undefined) return null;
  if (request.method !== "POST") return json({ error: "Method not allowed." }, 405);
  // Agents run on a linked machine. A browser session has no use for this much access.
  if (use === "agent" && session.sessionMethod !== "machine-proxy") {
    return json({ error: "Only a linked machine can ask for this." }, 403);
  }

  const body = (await request.json().catch(() => null)) as {
    readonly flamingo?: unknown;
    readonly organization?: unknown;
  } | null;
  const flamingoOrigin =
    typeof body?.flamingo === "string" ? flamingoOriginOf(body.flamingo) : null;
  if (flamingoOrigin === null)
    return json({ error: "`flamingo` must be Flamingo's address." }, 400);
  const organization = typeof body?.organization === "string" ? body.organization : null;
  if (use === "panel" && organization === null) {
    return json({ error: "`organization` is required." }, 400);
  }

  const issuer = parseRequestOrgHost(url, env).baseOrigin;
  const profileStub = userProfileStub(env, session.userId);
  const [profile, cachedOrgs] = await Promise.all([
    profileStub.getProfile(),
    organization === null ? [] : profileStub.listCachedOrgs(),
  ]);
  const candidates = [{ orgId: session.orgId, name: session.orgName }, ...cachedOrgs];
  const organizationIds = await Promise.all(
    candidates.map(({ orgId }) => flamingoOrganizationId(issuer, orgId)),
  );
  const index = organization === null ? 0 : organizationIds.indexOf(organization);
  const candidate = candidates[index];
  const access = candidate
    ? await orgStub(env, candidate.orgId).getActiveMemberAccess(session.userId)
    : null;
  if (!candidate || !access) {
    return json(
      { error: "You are not a member of this page's workspace.", code: "not-member" },
      403,
    );
  }

  const workspace: FlamingoWorkspace = {
    orgId: candidate.orgId,
    name: candidate.name,
    role: access.isAdmin ? "admin" : "member",
  };
  const signed = await signFlamingoAssertion({
    secret: env.SESSION_SECRET,
    issuer,
    flamingoOrigin,
    use,
    person: {
      userId: session.userId,
      name: profile?.displayName ?? session.displayName,
      avatarUrl: profile?.avatarUrl ?? session.avatarUrl,
    },
    workspace,
    nowMs: Date.now(),
  });
  return json({ ...signed, organization: organizationIds[index] });
}
