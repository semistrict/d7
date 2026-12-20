import type { BouncerClient, BouncerUserOrgEntry } from "@bouncer/client";
import type { OrgRecord } from "../durable-objects/org-registry-do.ts";
import { orgMemberStub, orgRegistryStub, orgStub, userProfileStub, type AppEnv } from "../env.ts";
import { randomToken } from "./crypto.ts";
import { formatOrgMemberLabel } from "./message-author.ts";
import { primeOrgSlugCache } from "./org-host.ts";
import { sealSessionCookie, type CloudSession } from "./session.ts";

/** A Bouncer org the user is an active member of, with its Dockyard subdomain mapping. */
export interface ActiveBouncerOrg {
  readonly entry: BouncerUserOrgEntry;
  readonly org: OrgRecord;
}

/** The user's role, roles, and permissions in one org, as Dockyard sessions carry them. */
export function membershipRoles(entry: BouncerUserOrgEntry) {
  const role = entry.membership.role.slug;
  const roles = entry.membership.roles.map((r) => r.slug);
  return {
    role,
    roles: roles.length > 0 ? roles : [role],
    permissions: entry.membership.permissions ?? [],
  };
}

/**
 * Lists the user's Bouncer orgs (app token acting for them) and mirrors them into
 * `OrgRegistryDO` (subdomain slugs) and each org's `OrgDO` membership, which is what Dockyard's
 * sessions check roles against on every request.
 */
export async function syncBouncerOrgs(params: {
  readonly env: AppEnv;
  readonly bouncer: BouncerClient;
  readonly userId: string;
}): Promise<{
  readonly entries: ReadonlyArray<BouncerUserOrgEntry>;
  readonly active: ReadonlyArray<ActiveBouncerOrg>;
}> {
  const entries = await params.bouncer.listOrgs({ actSub: params.userId });
  const registry = orgRegistryStub(params.env);
  const active: ActiveBouncerOrg[] = [];
  for (const entry of entries) {
    const bOrg = entry.organization;
    const org = await registry.upsertOrgMapping({
      orgId: bOrg.id,
      name: bOrg.name,
      preferredSlug: bOrg.slug || bOrg.name,
      isPersonal: Boolean(bOrg.metadata?.personal),
      ownerUserId: params.userId,
      bouncerManaged: true,
    });
    primeOrgSlugCache(org);
    const orgDo = orgStub(params.env, org.orgId);
    await orgDo.ensureOrg({
      orgId: org.orgId,
      slug: org.slug,
      name: org.name,
      isPersonal: org.isPersonal,
    });
    await orgDo.upsertMember({
      userId: params.userId,
      ...membershipRoles(entry),
      status: entry.membership.status,
    });
    if (entry.membership.status === "active") active.push({ entry, org });
  }
  return { entries, active };
}

/**
 * Seals Dockyard's session cookie for `userId` in `target`, keeping `sessionId` when the browser
 * already has a Dockyard session (org switch) or starting a new one (sign-in).
 */
export async function enterBouncerOrg(params: {
  readonly env: AppEnv;
  readonly userId: string;
  readonly username?: string | null;
  readonly name?: string | null;
  readonly sessionId?: string;
  readonly target: ActiveBouncerOrg;
  readonly secure: boolean;
  readonly cookieDomain: string | null;
}): Promise<{ readonly cookie: string; readonly session: CloudSession }> {
  const { org } = params.target;
  const member = orgMemberStub(params.env, org.orgId, params.userId);
  const [linkedGitHub, savedProfile] = await Promise.all([
    member.getFreshGitHubToken().catch(() => null),
    userProfileStub(params.env, params.userId)
      .getProfile()
      .catch(() => null),
  ]);
  const githubLogin = linkedGitHub?.githubLogin ?? "";
  const displayName = formatOrgMemberLabel({
    userId: params.userId,
    displayName: savedProfile?.displayName,
    username: params.username,
    fallbackDisplayName: params.name,
    githubLogin,
  });
  const avatarUrl = savedProfile?.avatarUrl ?? null;
  const roles = membershipRoles(params.target.entry);
  await orgStub(params.env, org.orgId).upsertMember({
    userId: params.userId,
    githubLogin,
    displayName,
    avatarUrl,
    email: null,
    ...roles,
    status: "active",
  });
  await member.markInitialized();
  return sealSessionCookie(
    params.env,
    {
      sessionId: params.sessionId ?? `ses_${randomToken(12)}`,
      userId: params.userId,
      orgId: org.orgId,
      orgSlug: org.slug,
      orgName: org.name,
      ...roles,
      githubLogin,
      displayName,
      avatarUrl,
      email: null,
      authProvider: "bouncer",
    },
    params.secure,
    params.cookieDomain,
  );
}
