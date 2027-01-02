import type { DockyardTeam, OrgMemberRecord } from "../../durable-objects/org-do.ts";
import type { OrgRecord } from "../../durable-objects/org-registry-do.ts";
import {
  orgRegistryStub,
  orgStub,
  userProfileStub,
  userRegistryStub,
  type AppEnv,
} from "../../env.ts";
import {
  evaluateForgeAccess,
  isDomainMappedOrgLogin,
  type ForgeAccessDecision,
} from "../access-policy.ts";
import { randomToken } from "../crypto.ts";
import { normalizePersonalOrgSlug, primeOrgSlugCache } from "../org-host.ts";
import { permissionsForRole } from "../permissions.ts";
import { sealSessionCookie, type CloudSession } from "../session.ts";
import type { ForgeOrg, ForgeProvider, ForgeTeam, ForgeUser } from "./types.ts";

export interface SyncedForgeOrg {
  readonly forgeOrg: ForgeOrg;
  readonly org: OrgRecord;
}

const MAX_TEAMS_TO_HYDRATE_MEMBERS = 20;
const TEAM_MEMBER_FETCH_BATCH_SIZE = 5;

export async function resolveUserForgeAccess(
  env: AppEnv,
  input: {
    readonly userId: string;
    readonly login: string;
    readonly verifiedEmails: ReadonlyArray<string>;
  },
): Promise<ForgeAccessDecision> {
  const initial = evaluateForgeAccess(env, {
    login: input.login,
    verifiedEmails: input.verifiedEmails,
  });
  if (initial.allowed) return initial;

  const waitlistEntry = env.USER_REGISTRY_DO
    ? await userRegistryStub(env)
        .getWaitlistEntry(input.userId)
        .catch(() => null)
    : null;
  if (waitlistEntry?.status === "approved" || waitlistEntry?.status === "revoked") {
    return evaluateForgeAccess(env, {
      login: input.login,
      verifiedEmails: input.verifiedEmails,
      waitlistApproved: waitlistEntry.status === "approved",
      waitlistRevoked: waitlistEntry.status === "revoked",
    });
  }

  const profileStub = env.USER_PROFILE_DO ? userProfileStub(env, input.userId) : null;
  const existingUser =
    profileStub && typeof profileStub.hasExistingAccount === "function"
      ? await Promise.resolve(profileStub.hasExistingAccount()).catch(() => false)
      : false;
  return evaluateForgeAccess(env, {
    login: input.login,
    verifiedEmails: input.verifiedEmails,
    existingUser,
  });
}

export async function resolveEffectiveForgeOrgs(params: {
  readonly env: AppEnv;
  readonly forge: ForgeProvider;
  readonly user: ForgeUser;
  readonly accessToken: string;
  readonly accessDecision: ForgeAccessDecision;
}): Promise<ReadonlyArray<ForgeOrg>> {
  const liveOrgs = await params.forge.listUserOrgs(params.accessToken, params.user);
  const resolvedMappedOrgs: ForgeOrg[] = [];
  const seenMappedOrgIds = new Set<string>();

  for (const orgLogin of params.accessDecision.mappedOrgLogins) {
    const targetLower = orgLogin.trim().toLowerCase();
    if (!targetLower) continue;

    const existingLive = liveOrgs.find(
      (org) => !org.isPersonal && org.login.toLowerCase() === targetLower,
    );
    let resolved: ForgeOrg | null = null;
    if (existingLive) {
      resolved = {
        ...existingLive,
        role:
          existingLive.role === "admin" || params.accessDecision.isAppAdmin ? "admin" : "member",
      };
    } else {
      const fetched = await params.forge
        .getOrgByLogin(orgLogin, params.accessToken)
        .catch(() => null);
      if (fetched) {
        resolved = {
          ...fetched,
          role: params.accessDecision.isAppAdmin ? "admin" : "member",
        };
      } else {
        const fallbackSlug = normalizePersonalOrgSlug(orgLogin);
        const existingRegOrg = await orgRegistryStub(params.env)
          .getOrgBySlug(fallbackSlug)
          .catch(() => null);
        if (existingRegOrg && !existingRegOrg.isPersonal) {
          const urls = params.forge.buildOrgUrls(orgLogin, false);
          resolved = {
            provider: params.forge.kind,
            externalId: existingRegOrg.orgId,
            orgId: existingRegOrg.orgId,
            slug: existingRegOrg.slug,
            login: orgLogin,
            name: existingRegOrg.name,
            description: null,
            avatarUrl: null,
            htmlUrl: urls.orgUrl,
            isPersonal: false,
            role: params.accessDecision.isAppAdmin ? "admin" : "member",
          };
        }
      }
    }

    if (resolved && !seenMappedOrgIds.has(resolved.orgId)) {
      seenMappedOrgIds.add(resolved.orgId);
      resolvedMappedOrgs.push(resolved);
    }
  }

  if (params.accessDecision.restrictToMappedOrgs) {
    return resolvedMappedOrgs;
  }

  const merged: ForgeOrg[] = [...resolvedMappedOrgs];
  const seenIds = new Set(resolvedMappedOrgs.map((org) => org.orgId));
  for (const liveOrg of liveOrgs) {
    if (seenIds.has(liveOrg.orgId)) continue;
    seenIds.add(liveOrg.orgId);
    merged.push(liveOrg);
  }
  return merged;
}

/**
 * Mirrors all of a user's effective Forge organizations into
 * `UserProfileDO`, `OrgRegistryDO` (DNS-safe subdomain slugs), and each org's `OrgDO`.
 */
export async function syncUserForgeOrgs(params: {
  readonly env: AppEnv;
  readonly forge: ForgeProvider;
  readonly user: ForgeUser;
  readonly accessToken: string;
  readonly accessDecision?: ForgeAccessDecision;
}): Promise<{ readonly orgs: ReadonlyArray<SyncedForgeOrg> }> {
  const accessDecision =
    params.accessDecision ??
    (await resolveUserForgeAccess(params.env, {
      userId: params.user.userId,
      login: params.user.login,
      verifiedEmails: params.user.verifiedEmails,
    }));
  const forgeOrgs = await resolveEffectiveForgeOrgs({
    env: params.env,
    forge: params.forge,
    user: params.user,
    accessToken: params.accessToken,
    accessDecision,
  });
  const registry = orgRegistryStub(params.env);
  const synced: SyncedForgeOrg[] = [];
  const normalizedOrgs: ForgeOrg[] = [];

  const profileStub = userProfileStub(params.env, params.user.userId);
  const previousCachedOrgs = await profileStub.listCachedOrgs().catch(() => [] as Array<ForgeOrg>);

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

  await profileStub.replaceCachedOrgs(normalizedOrgs).catch(() => {});

  const currentOrgIds = new Set(normalizedOrgs.map((org) => org.orgId));
  const droppedOrgs = previousCachedOrgs.filter((org) => !currentOrgIds.has(org.orgId));
  if (droppedOrgs.length > 0) {
    await Promise.allSettled(
      droppedOrgs.map((org) =>
        orgStub(params.env, org.orgId).setMemberStatus(params.user.userId, "removed"),
      ),
    );
  }

  return { orgs: synced };
}

/**
 * Syncs an organization's active members and teams (with team member rosters, batched safely)
 * from the configured Forge provider into `OrgDO`.
 */
export async function syncOrgDirectoryFromForge(params: {
  readonly env: AppEnv;
  readonly forge: ForgeProvider;
  readonly orgId: string;
  readonly orgLogin: string;
  readonly isPersonal: boolean;
  readonly accessToken: string;
  readonly currentUser?: Pick<ForgeUser, "userId" | "login"> | null;
  readonly preserveExisting?: boolean;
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

  const isDomainMappedOrg = isDomainMappedOrgLogin(params.env, params.orgLogin);
  const preserveExisting = Boolean(
    params.preserveExisting || !fetchedMembers || fetchedMembers.length === 0,
  );
  const memberFetchComplete = Boolean(fetchedMembers && fetchedMembers.length < 5000);

  const [members, teams] = await Promise.all([
    orgDo.syncMembersFromForge(fetchedMembers ?? [], {
      complete: memberFetchComplete,
      preserveExisting,
      ...(isDomainMappedOrg ? { domainMappedOrgLogin: params.orgLogin } : {}),
    }),
    fetchedTeams !== null ? orgDo.syncTeamsFromForge(enrichedTeams) : orgDo.listTeams(),
  ]);

  await orgDo.setForgeMeta({
    provider: params.forge.kind,
    login: params.orgLogin,
    lastSyncedAt: syncedAt,
  });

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

  const sessionId = params.sessionId ?? `ses_${randomToken(12)}`;
  const profileStub = userProfileStub(params.env, params.user.userId);
  await Promise.all([
    profileStub.setActiveOrgId(params.org.orgId),
    typeof profileStub.recordSessionOrg === "function"
      ? profileStub.recordSessionOrg(sessionId, params.org.orgId).catch(() => {})
      : Promise.resolve(),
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
  ]);

  return sealSessionCookie(
    params.env,
    {
      sessionId,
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
