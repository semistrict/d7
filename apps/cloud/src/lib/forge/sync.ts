import type { DockyardTeam, OrgMemberRecord } from "../../durable-objects/org-do.ts";
import type { OrgRecord } from "../../durable-objects/org-registry-do.ts";
import {
  orgMemberStub,
  orgRegistryStub,
  orgStub,
  userProfileStub,
  workspaceHubStub,
  type AppEnv,
} from "../../env.ts";
import { randomToken } from "../crypto.ts";
import { primeOrgSlugCache } from "../org-host.ts";
import { permissionsForRole } from "../permissions.ts";
import { hubIdForOrg } from "../sandbox-ids.ts";
import { sealSessionCookie, type CloudSession } from "../session.ts";
import type { ForgeOrg, ForgeProvider, ForgeTeam, ForgeUser } from "./types.ts";

export interface SyncedForgeOrg {
  readonly forgeOrg: ForgeOrg;
  readonly org: OrgRecord;
}

const MAX_TEAMS_TO_HYDRATE_MEMBERS = 20;
const TEAM_MEMBER_FETCH_BATCH_SIZE = 5;

/**
 * Mirrors all of a user's Forge organizations (including their personal workspace) into
 * `UserProfileDO`, `OrgRegistryDO` (DNS-safe subdomain slugs), and each org's `OrgDO`.
 */
export async function syncUserForgeOrgs(params: {
  readonly env: AppEnv;
  readonly forge: ForgeProvider;
  readonly user: ForgeUser;
  readonly accessToken: string;
}): Promise<{ readonly orgs: ReadonlyArray<SyncedForgeOrg> }> {
  const forgeOrgs = await params.forge.listUserOrgs(params.accessToken, params.user);
  const registry = orgRegistryStub(params.env);
  const synced: SyncedForgeOrg[] = [];
  const normalizedOrgs: ForgeOrg[] = [];

  for (const forgeOrg of forgeOrgs) {
    const org = await registry.upsertOrgMapping({
      orgId: forgeOrg.orgId,
      name: forgeOrg.name,
      preferredSlug: forgeOrg.slug || forgeOrg.login,
      isPersonal: forgeOrg.isPersonal,
      ownerUserId: params.user.userId,
      claimStaleSlug: true,
    });
    primeOrgSlugCache(org);

    const effectiveForgeOrg: ForgeOrg =
      org.slug !== forgeOrg.slug ? { ...forgeOrg, slug: org.slug } : forgeOrg;
    normalizedOrgs.push(effectiveForgeOrg);

    const orgDo = orgStub(params.env, org.orgId);
    const permissions = permissionsForRole(forgeOrg.role);
    await Promise.all([
      orgDo.ensureOrg({
        orgId: org.orgId,
        slug: org.slug,
        name: org.name,
        isPersonal: org.isPersonal,
      }),
      orgDo.setForgeMeta({
        provider: forgeOrg.provider,
        login: forgeOrg.login,
        avatarUrl: forgeOrg.avatarUrl,
        htmlUrl: forgeOrg.htmlUrl,
      }),
      orgDo.upsertMember({
        userId: params.user.userId,
        githubLogin: params.user.login,
        displayName: params.user.displayName,
        avatarUrl: params.user.avatarUrl,
        email: params.user.email,
        role: forgeOrg.role,
        roles: [forgeOrg.role],
        permissions,
        status: "active",
      }),
    ]);

    synced.push({ forgeOrg: effectiveForgeOrg, org });
  }

  await userProfileStub(params.env, params.user.userId)
    .replaceCachedOrgs(normalizedOrgs)
    .catch(() => {});

  return { orgs: synced };
}

/**
 * Syncs an organization's active members and teams (with team member rosters, batched safely)
 * from the configured Forge provider into `OrgDO` and invalidates `WorkspaceHubDO` caches.
 */
export async function syncOrgDirectoryFromForge(params: {
  readonly env: AppEnv;
  readonly forge: ForgeProvider;
  readonly orgId: string;
  readonly orgLogin: string;
  readonly isPersonal: boolean;
  readonly accessToken: string;
  readonly currentUser?: Pick<ForgeUser, "userId" | "login"> | null;
}): Promise<{
  readonly members: ReadonlyArray<OrgMemberRecord>;
  readonly teams: ReadonlyArray<DockyardTeam>;
  readonly syncedAt: number;
}> {
  const orgDo = orgStub(params.env, params.orgId);
  const syncedAt = Date.now();

  if (params.isPersonal) {
    await Promise.all([
      orgDo.syncTeamsFromForge([]),
      orgDo.setForgeMeta({
        provider: params.forge.kind,
        login: params.orgLogin,
        lastSyncedAt: syncedAt,
      }),
    ]);
    await workspaceHubStub(params.env, hubIdForOrg(params.orgId))
      .invalidateOrgDirectoryCache()
      .catch(() => {});
    const members = await orgDo.listMembers();
    return { members, teams: [], syncedAt };
  }

  const [fetchedMembers, fetchedTeams] = await Promise.all([
    params.forge
      .listOrgMembers(params.accessToken, {
        login: params.orgLogin,
        isPersonal: false,
      })
      .catch(() => null),
    params.forge
      .listOrgTeams(params.accessToken, {
        orgId: params.orgId,
        login: params.orgLogin,
        isPersonal: false,
      })
      .catch(() => null),
  ]);

  // Hydrate team member rosters in bounded parallel batches to stay friendly to rate limits.
  const enrichedTeams: ForgeTeam[] = [];
  if (fetchedTeams) {
    const teamsToHydrate = fetchedTeams.slice(0, MAX_TEAMS_TO_HYDRATE_MEMBERS);
    const remainingTeams = fetchedTeams.slice(MAX_TEAMS_TO_HYDRATE_MEMBERS);

    for (let i = 0; i < teamsToHydrate.length; i += TEAM_MEMBER_FETCH_BATCH_SIZE) {
      const batch = teamsToHydrate.slice(i, i + TEAM_MEMBER_FETCH_BATCH_SIZE);
      const batchResults = await Promise.all(
        batch.map(async (team): Promise<ForgeTeam> => {
          const teamMembers = await params.forge
            .listTeamMembers(params.accessToken, params.orgLogin, team.slug)
            .catch(() => null);
          if (!teamMembers) {
            return team;
          }
          const memberUserIds = new Set(teamMembers.map((m) => m.userId));
          const memberLogins = new Set(teamMembers.map((m) => m.login));
          if (team.isMember && params.currentUser) {
            memberUserIds.add(params.currentUser.userId);
            memberLogins.add(params.currentUser.login);
          }
          return {
            ...team,
            memberCount: Math.max(team.memberCount, memberUserIds.size),
            memberUserIds: [...memberUserIds],
            memberLogins: [...memberLogins],
          };
        }),
      );
      enrichedTeams.push(...batchResults);
    }

    enrichedTeams.push(...remainingTeams);
  }

  const [members, teams] = await Promise.all([
    fetchedMembers && fetchedMembers.length > 0
      ? orgDo.syncMembersFromForge(fetchedMembers, {
          preserveUserId: params.currentUser?.userId ?? null,
          complete: fetchedMembers.length < 100,
        })
      : orgDo.listMembers(),
    fetchedTeams !== null ? orgDo.syncTeamsFromForge(enrichedTeams) : orgDo.listTeams(),
  ]);

  await orgDo.setForgeMeta({
    provider: params.forge.kind,
    login: params.orgLogin,
    lastSyncedAt: syncedAt,
  });

  await workspaceHubStub(params.env, hubIdForOrg(params.orgId))
    .invalidateOrgDirectoryCache()
    .catch(() => {});

  const teamsForViewer = params.currentUser
    ? await orgDo.listTeams(params.currentUser.userId, params.currentUser.login)
    : teams;

  return { members, teams: teamsForViewer, syncedAt };
}

/**
 * Enters `org` for `user`, persisting active org selection in `UserProfileDO`,
 * ensuring active membership in `OrgDO`, and sealing the `dockyard7_session` cookie.
 */
export async function enterForgeOrg(params: {
  readonly env: AppEnv;
  readonly user: Pick<ForgeUser, "userId" | "login" | "displayName" | "avatarUrl" | "email">;
  readonly forgeOrg: Pick<ForgeOrg, "provider" | "role">;
  readonly org: OrgRecord;
  readonly sessionId?: string;
  readonly secure: boolean;
  readonly cookieDomain: string | null;
}): Promise<{ readonly cookie: string; readonly session: CloudSession }> {
  const role = params.forgeOrg.role;
  const roles = [role];
  const permissions = permissionsForRole(role);

  await Promise.all([
    userProfileStub(params.env, params.user.userId).setActiveOrgId(params.org.orgId),
    orgStub(params.env, params.org.orgId).upsertMember({
      userId: params.user.userId,
      githubLogin: params.user.login,
      displayName: params.user.displayName,
      avatarUrl: params.user.avatarUrl,
      email: params.user.email,
      role,
      roles,
      permissions,
      status: "active",
    }),
    orgMemberStub(params.env, params.org.orgId, params.user.userId).markInitialized(),
  ]);

  return sealSessionCookie(
    params.env,
    {
      sessionId: params.sessionId ?? `ses_${randomToken(12)}`,
      userId: params.user.userId,
      orgId: params.org.orgId,
      orgSlug: params.org.slug,
      orgName: params.org.name,
      role,
      roles,
      permissions,
      githubLogin: params.user.login,
      displayName: params.user.displayName,
      avatarUrl: params.user.avatarUrl,
      email: params.user.email,
      authProvider: params.forgeOrg.provider,
    },
    params.secure,
    params.cookieDomain,
  );
}
