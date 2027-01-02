import { DOCKYARD_THREAD_TOOLS_PATH } from "@t3tools/contracts/dockyardProtocol";
import { CloudPreferences } from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";
import type { DockyardTeam, OrgMemberRecord } from "../durable-objects/org-do.ts";
import {
  orgRegistryStub,
  orgStub,
  userProfileStub,
  userRegistryStub,
  type AppEnv,
} from "../env.ts";
import { isWaitlistAppAdmin, isWaitlistEnabled } from "../lib/access-policy.ts";
import { fromOwnPage } from "../lib/auth-request.ts";
import {
  createForgeProvider,
  enterForgeOrg,
  isForgeAuthProvider,
  resolveUserForgeAccess,
  syncOrgDirectoryFromForge,
  syncUserForgeOrgs,
  type ForgeOrg,
  type ForgeProvider,
} from "../lib/forge/index.ts";
import { formatOrgMemberLabel } from "../lib/message-author.ts";
import { buildOrgOrigin, parseRequestOrgHost, primeOrgSlugCache } from "../lib/org-host.ts";
import { isDockyardOrgAdmin, permissionsForRole } from "../lib/permissions.ts";
import { isSecureRequest, sealSessionCookie, type CloudSession } from "../lib/session.ts";
import { handleDockyardMultiplayerRoutes } from "./dockyard-multiplayer-routes.ts";
import { handleFlamingoRoutes } from "./flamingo-routes.ts";
import { handleOrbRoutes } from "./orb-routes.ts";
import { handleVoiceRoutes } from "./voice-routes.ts";

const decodePatch = Schema.decodeOption(
  Schema.fromJsonString(
    Schema.Struct({ ...CloudPreferences.fields, seed: Schema.optionalKey(CloudPreferences) }),
  ),
);
const ORG_DIRECTORY_STALE_MS = 5 * 60 * 1000;

function json(data: unknown, status = 200, headers?: HeadersInit): Response {
  const h = new Headers(headers);
  h.set("Content-Type", "application/json; charset=utf-8");
  h.set("Cache-Control", "no-store");
  return new Response(JSON.stringify(data), { status, headers: h });
}

async function resolveRefreshedUserAccess(
  env: AppEnv,
  profileStub: ReturnType<typeof userProfileStub>,
  currentUser: {
    readonly userId: string;
    readonly login: string;
    readonly verifiedEmails: ReadonlyArray<string>;
  },
) {
  let verifiedEmails = currentUser.verifiedEmails;
  if (verifiedEmails.length > 0) {
    await profileStub.setVerifiedEmails(verifiedEmails).catch(() => {});
  } else {
    verifiedEmails = await profileStub.getVerifiedEmails().catch(() => []);
  }
  return resolveUserForgeAccess(env, {
    userId: currentUser.userId,
    login: currentUser.login,
    verifiedEmails,
  });
}

function formatContextOrg(org: ForgeOrg) {
  const permissions = permissionsForRole(org.role);
  const roles = [org.role];
  return {
    orgId: org.orgId,
    slug: org.slug,
    login: org.login,
    name: org.name,
    isPersonal: org.isPersonal,
    avatarUrl: org.avatarUrl,
    htmlUrl: org.htmlUrl,
    provider: org.provider,
    role: org.role,
    roles,
    permissions,
    isAdmin: isDockyardOrgAdmin({ role: org.role, roles, permissions }),
  };
}

function formatContextMember(
  member: OrgMemberRecord,
  forge: Pick<ForgeProvider, "buildOrgUrls">,
  teams: ReadonlyArray<DockyardTeam> = [],
) {
  const displayName = formatOrgMemberLabel({
    userId: member.userId,
    displayName: member.displayName,
    githubLogin: member.githubLogin,
  });
  const loginLower = member.githubLogin?.trim().toLowerCase() || "";
  const memberTeams = teams.filter(
    (t) =>
      t.memberUserIds.includes(member.userId) ||
      (loginLower.length > 0 && t.memberLogins.some((l) => l.toLowerCase() === loginLower)),
  );
  return {
    userId: member.userId,
    login: member.githubLogin,
    githubLogin: member.githubLogin,
    displayName,
    avatarUrl: member.avatarUrl,
    profileUrl: member.githubLogin ? forge.buildOrgUrls(member.githubLogin, true).orgUrl : "",
    role: member.role,
    roles: [...member.roles],
    permissions: [...member.permissions],
    isAdmin: isDockyardOrgAdmin(member),
    status: member.status,
    teamIds: memberTeams.map((t) => t.teamId),
    teamSlugs: memberTeams.map((t) => t.slug),
    updatedAt: member.updatedAt,
  };
}

/**
 * Dockyard 7 multi-org, Teams, profile, preferences, and waitlist API (`/api/dockyard/*`),
 * backed by the configured Forge provider (GitHub/GitLab/Gitea) and SQLite Durable Objects.
 */
export async function handleDockyardRoutes(
  request: Request,
  env: AppEnv,
  session: CloudSession | null,
  ctx?: ExecutionContext,
): Promise<Response | null> {
  const url = new URL(request.url);
  const { pathname } = url;
  if (!pathname.startsWith("/api/dockyard/")) return null;

  if (!session) {
    return json({ error: "Authentication required" }, 401);
  }

  const method = request.method.toUpperCase();
  if (
    method !== "GET" &&
    method !== "HEAD" &&
    method !== "OPTIONS" &&
    session.sessionMethod === "browser-session-cookie" &&
    !fromOwnPage(request, false)
  ) {
    return json({ error: "Cross-origin request denied." }, 403);
  }

  if (
    pathname === DOCKYARD_THREAD_TOOLS_PATH ||
    pathname === "/api/dockyard/live/ws" ||
    pathname === "/api/dockyard/machines/status" ||
    pathname === "/api/dockyard/tasks" ||
    pathname.startsWith("/api/dockyard/tasks/") ||
    pathname === "/api/dockyard/catch-up" ||
    pathname === "/api/dockyard/workstreams" ||
    pathname.startsWith("/api/dockyard/workstreams/") ||
    pathname.startsWith("/api/dockyard/threads/") ||
    pathname === "/api/dockyard/mentions" ||
    pathname.startsWith("/api/dockyard/mentions/") ||
    pathname === "/api/dockyard/access-requests" ||
    pathname.startsWith("/api/dockyard/access-requests/") ||
    pathname === "/api/dockyard/prompt-suggestions" ||
    pathname.startsWith("/api/dockyard/prompt-suggestions/") ||
    pathname === "/api/dockyard/projects" ||
    pathname.startsWith("/api/dockyard/projects/") ||
    pathname === "/api/dockyard/memories" ||
    pathname.startsWith("/api/dockyard/memories/") ||
    pathname === "/api/dockyard/reviews" ||
    pathname.startsWith("/api/dockyard/reviews/") ||
    pathname === "/api/dockyard/review-guides" ||
    pathname.startsWith("/api/dockyard/review-guides/")
  ) {
    return handleDockyardMultiplayerRoutes(request, env, session);
  }

  const flamingoRes = await handleFlamingoRoutes(request, env, session);
  if (flamingoRes) return flamingoRes;

  const orbRes = await handleOrbRoutes(request, env, session);
  if (orbRes) return orbRes;

  const voiceRes = await handleVoiceRoutes(request, env, session);
  if (voiceRes) return voiceRes;

  const secure = isSecureRequest(request);
  const hostInfo = parseRequestOrgHost(url, env);
  const forge = createForgeProvider(
    env,
    isForgeAuthProvider(session.authProvider) ? { kind: session.authProvider } : undefined,
  );

  if (pathname === "/api/dockyard/preferences") {
    if (
      !isForgeAuthProvider(session.authProvider) ||
      session.sessionMethod !== "browser-session-cookie" ||
      request.headers.get("X-D7-Account") !== session.userId ||
      method !== "POST" ||
      request.headers.get("Origin") !== url.origin
    ) {
      return new Response(null, { status: 403 });
    }
    const body = await request.text();
    if (body.length > 512_000) return new Response(null, { status: 413 });
    const patch = decodePatch(body);
    if (patch._tag === "None") return new Response(null, { status: 400 });
    const { seed, ...changes } = patch.value;
    const preferences = await userProfileStub(env, session.userId).clientPreferences(changes, seed);
    const visible = Object.fromEntries(
      Object.entries(preferences).filter(([key]) => Object.hasOwn(CloudPreferences.fields, key)),
    );
    return Response.json(visible, { headers: { "Cache-Control": "private, no-store" } });
  }

  // GET /api/dockyard/context — unified Forge + Org + Members + Teams context
  if (pathname === "/api/dockyard/context" && method === "GET") {
    const profileStub = userProfileStub(env, session.userId);
    const orgDo = orgStub(env, session.orgId);

    const [forgeToken, initialForgeMeta, initialCachedOrgs, registryOrg] = await Promise.all([
      profileStub.getFreshForgeToken().catch(() => null),
      orgDo.getForgeMeta().catch(() => null),
      profileStub.listCachedOrgs().catch(() => []),
      orgRegistryStub(env)
        .getOrg(session.orgId)
        .catch(() => null),
    ]);

    const activeCachedOrg = initialCachedOrgs.find((o) => o.orgId === session.orgId) ?? null;
    const isPersonalInitial = activeCachedOrg?.isPersonal ?? registryOrg?.isPersonal ?? false;
    const orgLoginInitial =
      initialForgeMeta?.login || activeCachedOrg?.login || session.orgSlug || "";

    if (
      isForgeAuthProvider(session.authProvider) &&
      forgeToken &&
      (!initialForgeMeta || Date.now() - initialForgeMeta.lastSyncedAt > ORG_DIRECTORY_STALE_MS)
    ) {
      const runDirectoryRefresh = async () => {
        const currentUser = await forge.getCurrentUser(forgeToken.accessToken).catch(() => null);
        if (currentUser) {
          const accessDecision = await resolveRefreshedUserAccess(env, profileStub, currentUser);
          if (accessDecision.allowed) {
            await syncUserForgeOrgs({
              env,
              forge,
              user: currentUser,
              accessToken: forgeToken.accessToken,
              accessDecision,
            }).catch(() => {});
          }
        }
        if (orgLoginInitial) {
          await syncOrgDirectoryFromForge({
            env,
            forge,
            orgId: session.orgId,
            orgLogin: orgLoginInitial,
            isPersonal: isPersonalInitial,
            accessToken: forgeToken.accessToken,
            currentUser: currentUser ?? {
              userId: session.userId,
              login: forgeToken.login || session.githubLogin,
            },
          }).catch(() => {});
        }
      };

      const hasCachedDirectory = Boolean(initialForgeMeta && initialForgeMeta.lastSyncedAt > 0);
      if (hasCachedDirectory && ctx) {
        ctx.waitUntil(runDirectoryRefresh().catch(() => {}));
      } else {
        await runDirectoryRefresh();
      }
    }

    const [orgMembers, savedProfile, forgeMeta, cachedOrgs, stillActive] = await Promise.all([
      orgDo.listMembers(),
      profileStub.getProfile().catch(() => null),
      orgDo.getForgeMeta().catch(() => null),
      profileStub.listCachedOrgs().catch(() => []),
      orgDo.isActiveMember(session.userId).catch(() => true),
    ]);
    if (!stillActive) {
      return json({ error: "You are no longer an active member of this organization." }, 403);
    }

    const currentOrgMember = orgMembers.find((m) => m.userId === session.userId) ?? null;
    const login =
      forgeToken?.login ||
      savedProfile?.login ||
      currentOrgMember?.githubLogin ||
      session.githubLogin ||
      "";
    const teams = await orgDo.listTeams(session.userId, login).catch(() => []);

    const activeCached = cachedOrgs.find((o) => o.orgId === session.orgId) ?? null;
    const activeIsPersonal = activeCached?.isPersonal ?? registryOrg?.isPersonal ?? false;
    const activeOrgLogin = forgeMeta?.login || activeCached?.login || session.orgSlug;
    const activeOrgAvatarUrl = forgeMeta?.avatarUrl ?? activeCached?.avatarUrl ?? null;
    const forgeInfo = forge.buildOrgUrls(activeOrgLogin, activeIsPersonal);
    const activeOrgHtmlUrl = forgeMeta?.htmlUrl || activeCached?.htmlUrl || forgeInfo.orgUrl;

    const orgsList =
      cachedOrgs.length > 0
        ? cachedOrgs.map(formatContextOrg)
        : [
            {
              orgId: session.orgId,
              slug: registryOrg?.slug ?? session.orgSlug,
              login: activeOrgLogin,
              name: registryOrg?.name ?? session.orgName,
              isPersonal: activeIsPersonal,
              avatarUrl: activeOrgAvatarUrl,
              htmlUrl: activeOrgHtmlUrl,
              provider: forge.kind,
              role: session.role,
              roles: session.roles,
              permissions: session.permissions,
              isAdmin: session.isAdmin,
            },
          ];

    const displayName = formatOrgMemberLabel({
      userId: session.userId,
      displayName: savedProfile?.displayName ?? currentOrgMember?.displayName,
      fallbackDisplayName: session.displayName,
      githubLogin: login,
    });
    const avatarUrl =
      savedProfile?.avatarUrl ?? currentOrgMember?.avatarUrl ?? session.avatarUrl ?? null;
    const profileUrl =
      savedProfile?.profileUrl || (login ? forge.buildOrgUrls(login, true).orgUrl : "");

    const myTeams = teams.filter((t) => t.isMember);

    return json({
      forge: forgeInfo,
      user: {
        userId: session.userId,
        login,
        username: login,
        githubLogin: login,
        displayName,
        avatarUrl,
        email: session.email,
        profileUrl,
        provider: forge.kind,
        githubConnected: Boolean(forgeToken),
        forgeConnected: Boolean(forgeToken),
        myTeamIds: myTeams.map((t) => t.teamId),
        myTeamSlugs: myTeams.map((t) => t.slug),
      },
      activeOrg: {
        orgId: session.orgId,
        slug: session.orgSlug,
        login: activeOrgLogin,
        name: activeCached?.name ?? registryOrg?.name ?? session.orgName,
        isPersonal: activeIsPersonal,
        avatarUrl: activeOrgAvatarUrl,
        htmlUrl: activeOrgHtmlUrl,
        provider: forge.kind,
        role: session.role,
        roles: session.roles,
        permissions: session.permissions,
        isAdmin: session.isAdmin,
        lastSyncedAt: forgeMeta?.lastSyncedAt ?? 0,
      },
      orgs: orgsList,
      members: orgMembers.map((m) => formatContextMember(m, forge, teams)),
      teams,
    });
  }

  // PATCH /api/dockyard/profile — update current member's friendly display name & optional avatar
  if (pathname === "/api/dockyard/profile" && method === "PATCH") {
    const body = (await request.json().catch(() => ({}))) as {
      displayName?: unknown;
      avatarUrl?: unknown;
    };
    const hasDisplayName = body.displayName !== undefined;
    const hasAvatarUrl = body.avatarUrl !== undefined;
    if (!hasDisplayName && !hasAvatarUrl) {
      return json({ error: "displayName or avatarUrl is required." }, 400);
    }
    let nextDisplayName: string | undefined;
    if (hasDisplayName) {
      if (typeof body.displayName !== "string" || body.displayName.trim().length === 0) {
        return json({ error: "displayName must be a non-empty string." }, 400);
      }
      nextDisplayName = body.displayName.trim().slice(0, 128);
    }
    let nextAvatarUrl: string | null | undefined;
    if (hasAvatarUrl) {
      if (body.avatarUrl === null || body.avatarUrl === "") {
        nextAvatarUrl = null;
      } else if (typeof body.avatarUrl === "string") {
        const trimmed = body.avatarUrl.trim();
        if (!/^https?:\/\//i.test(trimmed) || trimmed.length > 2048) {
          return json({ error: "avatarUrl must be a valid http(s) URL." }, 400);
        }
        nextAvatarUrl = trimmed;
      } else {
        return json({ error: "avatarUrl must be a string or null." }, 400);
      }
    }

    const patch = {
      ...(nextDisplayName !== undefined ? { displayName: nextDisplayName } : {}),
      ...(nextAvatarUrl !== undefined ? { avatarUrl: nextAvatarUrl } : {}),
    };
    const [profileRes, orgRes] = await Promise.all([
      userProfileStub(env, session.userId).updateProfile(patch),
      orgStub(env, session.orgId).updateMemberProfile(session.userId, patch),
    ]);
    const finalDisplayName =
      orgRes?.displayName || profileRes.displayName || nextDisplayName || session.displayName;
    const finalAvatarUrl = orgRes?.avatarUrl ?? profileRes.avatarUrl ?? session.avatarUrl ?? null;

    const headers = new Headers();
    if (session.sessionMethod === "browser-session-cookie") {
      const { cookie } = await sealSessionCookie(
        env,
        {
          ...session,
          displayName: finalDisplayName,
          avatarUrl: finalAvatarUrl,
        },
        secure,
        hostInfo.cookieDomain,
      );
      headers.set("Set-Cookie", cookie);
    }
    return json(
      {
        userId: session.userId,
        displayName: finalDisplayName,
        avatarUrl: finalAvatarUrl,
      },
      200,
      headers,
    );
  }

  // POST /api/dockyard/orgs/sync — force immediate live sync of user orgs + active org members & teams
  if (pathname === "/api/dockyard/orgs/sync" && method === "POST") {
    const profileStub = userProfileStub(env, session.userId);
    const orgDo = orgStub(env, session.orgId);
    const forgeToken = await profileStub.getFreshForgeToken().catch(() => null);

    if (!forgeToken || !isForgeAuthProvider(session.authProvider)) {
      const [cachedOrgs, members, teams] = await Promise.all([
        profileStub.listCachedOrgs().catch(() => []),
        orgDo.listMembers(),
        orgDo.listTeams(session.userId, session.githubLogin),
      ]);
      return json({
        syncedAt: Date.now(),
        orgs: cachedOrgs.map(formatContextOrg),
        members: members.map((m) => formatContextMember(m, forge, teams)),
        teams,
      });
    }

    try {
      const currentUser = await forge.getCurrentUser(forgeToken.accessToken);
      const accessDecision = await resolveRefreshedUserAccess(env, profileStub, currentUser);
      if (!accessDecision.allowed) {
        return json({ error: "Account is currently waitlisted." }, 403);
      }
      const { orgs: syncedOrgs } = await syncUserForgeOrgs({
        env,
        forge,
        user: currentUser,
        accessToken: forgeToken.accessToken,
        accessDecision,
      });
      const activeEntry = syncedOrgs.find(({ org }) => org.orgId === session.orgId);
      const forgeMeta = await orgDo.getForgeMeta().catch(() => null);
      const orgLogin = activeEntry?.forgeOrg.login || forgeMeta?.login || session.orgSlug;
      const isPersonal = activeEntry?.forgeOrg.isPersonal ?? false;

      const directory = await syncOrgDirectoryFromForge({
        env,
        forge,
        orgId: session.orgId,
        orgLogin,
        isPersonal,
        accessToken: forgeToken.accessToken,
        currentUser,
      });

      if (!activeEntry && !(await orgDo.isActiveMember(session.userId))) {
        return json({ error: "You are no longer an active member of this organization." }, 403);
      }

      return json({
        syncedAt: directory.syncedAt,
        orgs: syncedOrgs.map(({ forgeOrg }) => formatContextOrg(forgeOrg)),
        members: directory.members.map((m) => formatContextMember(m, forge, directory.teams)),
        teams: directory.teams,
      });
    } catch (err) {
      return json(
        { error: err instanceof Error ? err.message : `Failed to sync with ${forge.displayName}` },
        502,
      );
    }
  }

  // POST /api/dockyard/orgs/switch — switch active Forge (or local dev) organization
  if (pathname === "/api/dockyard/orgs/switch" && method === "POST") {
    const body = (await request.json().catch(() => ({}))) as { orgId?: string };
    const targetOrgId = body.orgId?.trim();
    if (!targetOrgId) return json({ error: "orgId is required" }, 400);

    const profileStub = userProfileStub(env, session.userId);

    if (isForgeAuthProvider(session.authProvider)) {
      const [cachedOrgs, storedVerifiedEmails] = await Promise.all([
        profileStub.listCachedOrgs().catch(() => []),
        profileStub.getVerifiedEmails().catch(() => []),
      ]);
      const cachedDecision = await resolveUserForgeAccess(env, {
        userId: session.userId,
        login: session.githubLogin,
        verifiedEmails: storedVerifiedEmails,
      });
      if (!cachedDecision.allowed) {
        return json({ error: "Account is currently waitlisted." }, 403);
      }
      const allowedMappedSet = cachedDecision.restrictToMappedOrgs
        ? new Set(cachedDecision.mappedOrgLogins.map((l) => l.toLowerCase()))
        : null;
      let targetForgeOrg =
        cachedOrgs.find(
          (o) =>
            o.orgId === targetOrgId &&
            (!allowedMappedSet || (!o.isPersonal && allowedMappedSet.has(o.login.toLowerCase()))),
        ) ?? null;

      if (!targetForgeOrg) {
        const forgeToken = await profileStub.getFreshForgeToken().catch(() => null);
        if (forgeToken) {
          const currentUser = await forge.getCurrentUser(forgeToken.accessToken).catch(() => null);
          if (currentUser) {
            const accessDecision = await resolveRefreshedUserAccess(env, profileStub, currentUser);
            if (!accessDecision.allowed) {
              return json({ error: "Account is currently waitlisted." }, 403);
            }
            let liveSyncSucceeded = false;
            const synced = await syncUserForgeOrgs({
              env,
              forge,
              user: currentUser,
              accessToken: forgeToken.accessToken,
              accessDecision,
            })
              .then((res) => {
                liveSyncSucceeded = true;
                return res;
              })
              .catch(() => null);
            targetForgeOrg =
              synced?.orgs.find(({ org }) => org.orgId === targetOrgId)?.forgeOrg ?? null;
            if (liveSyncSucceeded && !targetForgeOrg) {
              await orgStub(env, targetOrgId)
                .setMemberStatus(session.userId, "removed")
                .catch(() => {});
            }
          }
        }
      }

      if (!targetForgeOrg) {
        return json({ error: "You are not an active member of that organization." }, 403);
      }

      let orgRecord = await orgRegistryStub(env).getOrg(targetOrgId);
      if (!orgRecord) {
        orgRecord = await orgRegistryStub(env).upsertOrgMapping({
          orgId: targetForgeOrg.orgId,
          name: targetForgeOrg.name,
          preferredSlug: targetForgeOrg.slug || targetForgeOrg.login,
          isPersonal: targetForgeOrg.isPersonal,
          ownerUserId: session.userId,
          claimStaleSlug: true,
        });
        primeOrgSlugCache(orgRecord);
      }

      const targetOrgDo = orgStub(env, orgRecord.orgId);
      const [forgeMeta, forgeToken] = await Promise.all([
        targetOrgDo.getForgeMeta().catch(() => null),
        profileStub.getFreshForgeToken().catch(() => null),
      ]);
      if (
        forgeToken &&
        (!forgeMeta || Date.now() - forgeMeta.lastSyncedAt > ORG_DIRECTORY_STALE_MS)
      ) {
        await syncOrgDirectoryFromForge({
          env,
          forge,
          orgId: orgRecord.orgId,
          orgLogin: targetForgeOrg.login,
          isPersonal: targetForgeOrg.isPersonal,
          accessToken: forgeToken.accessToken,
          currentUser: { userId: session.userId, login: forgeToken.login || session.githubLogin },
        }).catch(() => {});
      }

      const isMachineProxy = session.sessionMethod === "machine-proxy";
      const { cookie, session: entered } = await enterForgeOrg({
        env,
        user: {
          userId: session.userId,
          login: session.githubLogin,
          displayName: session.displayName,
          avatarUrl: session.avatarUrl,
          email: session.email,
        },
        forgeOrg: targetForgeOrg,
        org: orgRecord,
        sessionId: session.sessionId,
        secure,
        cookieDomain: hostInfo.cookieDomain,
      });
      const redirectUrl =
        !isMachineProxy && hostInfo.cookieDomain ? buildOrgOrigin(url, env, orgRecord.slug) : null;
      return json(
        {
          org: {
            orgId: entered.orgId,
            slug: entered.orgSlug,
            login: targetForgeOrg.login,
            name: entered.orgName,
            isPersonal: targetForgeOrg.isPersonal,
            avatarUrl: targetForgeOrg.avatarUrl,
            htmlUrl: targetForgeOrg.htmlUrl,
            role: entered.role,
            roles: entered.roles,
            permissions: entered.permissions,
            isAdmin: entered.isAdmin,
          },
          ...(redirectUrl ? { redirectUrl } : {}),
        },
        200,
        isMachineProxy ? undefined : { "Set-Cookie": cookie },
      );
    }

    // Dev-login fallback: allow switching to any org where the user is an active member in OrgDO.
    const isMachineProxy = session.sessionMethod === "machine-proxy";
    const [targetOrgRecord, targetAccess, targetForgeMeta] = await Promise.all([
      orgRegistryStub(env).getOrg(targetOrgId),
      orgStub(env, targetOrgId).getActiveMemberAccess(session.userId),
      orgStub(env, targetOrgId)
        .getForgeMeta()
        .catch(() => null),
    ]);
    if (!targetOrgRecord || !targetAccess) {
      return json({ error: "You are not an active member of that organization." }, 403);
    }
    await profileStub.setActiveOrgId(targetOrgRecord.orgId).catch(() => {});
    const { cookie, session: entered } = await sealSessionCookie(
      env,
      {
        ...session,
        orgId: targetOrgRecord.orgId,
        orgSlug: targetOrgRecord.slug,
        orgName: targetOrgRecord.name,
        role: targetAccess.role,
        roles: targetAccess.roles,
        permissions: targetAccess.permissions,
      },
      secure,
      hostInfo.cookieDomain,
    );
    const redirectUrl =
      !isMachineProxy && hostInfo.cookieDomain
        ? buildOrgOrigin(url, env, targetOrgRecord.slug)
        : null;
    const fallbackOrgUrl = forge.buildOrgUrls(
      targetOrgRecord.slug,
      targetOrgRecord.isPersonal,
    ).orgUrl;
    return json(
      {
        org: {
          orgId: entered.orgId,
          slug: entered.orgSlug,
          login: targetOrgRecord.slug,
          name: entered.orgName,
          isPersonal: targetOrgRecord.isPersonal,
          avatarUrl: targetForgeMeta?.avatarUrl ?? null,
          htmlUrl: targetForgeMeta?.htmlUrl || fallbackOrgUrl,
          role: entered.role,
          roles: entered.roles,
          permissions: entered.permissions,
          isAdmin: entered.isAdmin,
        },
        ...(redirectUrl ? { redirectUrl } : {}),
      },
      200,
      isMachineProxy ? undefined : { "Set-Cookie": cookie },
    );
  }

  // GET /api/dockyard/teams — list cached Forge teams for active org
  if (pathname === "/api/dockyard/teams" && method === "GET") {
    const teams = await orgStub(env, session.orgId).listTeams(session.userId, session.githubLogin);
    return json({ teams }, 200);
  }

  // GET /api/dockyard/teams/:teamSlug — live team members + repos (cached fallback for dev login)
  const teamDetailMatch = /^\/api\/dockyard\/teams\/([^/]+)$/.exec(pathname);
  if (teamDetailMatch?.[1] && method === "GET") {
    const teamSlug = decodeURIComponent(teamDetailMatch[1]);
    const orgDo = orgStub(env, session.orgId);
    let team = await orgDo.getTeamBySlugOrId(teamSlug, session.userId, session.githubLogin);
    if (!team) {
      return json({ error: `Team "${teamSlug}" not found.` }, 404);
    }

    const [forgeToken, forgeMeta, cachedOrgs, orgMembers, allTeams] = await Promise.all([
      userProfileStub(env, session.userId)
        .getFreshForgeToken()
        .catch(() => null),
      orgDo.getForgeMeta().catch(() => null),
      userProfileStub(env, session.userId)
        .listCachedOrgs()
        .catch(() => []),
      orgDo.listMembers(),
      orgDo.listTeams(session.userId, session.githubLogin).catch(() => []),
    ]);
    const activeCached = cachedOrgs.find((o) => o.orgId === session.orgId) ?? null;
    const isPersonal = activeCached?.isPersonal ?? false;
    const orgLogin = forgeMeta?.login || activeCached?.login || session.orgSlug;

    if (forgeToken && isForgeAuthProvider(session.authProvider) && !isPersonal && orgLogin) {
      const [liveMembers, liveRepos] = await Promise.all([
        forge.listTeamMembers(forgeToken.accessToken, orgLogin, team.slug).catch(() => null),
        forge.listTeamRepos(forgeToken.accessToken, orgLogin, team.slug).catch(() => []),
      ]);
      if (liveMembers) {
        const updated = await orgDo.updateTeamMembers(
          team.slug,
          liveMembers.map((m) => m.userId),
          liveMembers.map((m) => m.login),
        );
        if (updated) {
          team =
            (await orgDo.getTeamBySlugOrId(team.teamId, session.userId, session.githubLogin)) ??
            updated;
        }
        const effectiveTeams = allTeams.map((t) => (t.teamId === team!.teamId ? team! : t));
        if (!effectiveTeams.some((t) => t.teamId === team!.teamId)) {
          effectiveTeams.push(team);
        }
        const orgMemberById = new Map(orgMembers.map((om) => [om.userId, om]));
        const orgMemberByLogin = new Map(
          orgMembers.filter((om) => om.githubLogin).map((om) => [om.githubLogin.toLowerCase(), om]),
        );
        const normalizedMembers = liveMembers.map((lm) => {
          const existing =
            orgMemberById.get(lm.userId) ?? orgMemberByLogin.get(lm.login.toLowerCase());
          if (existing) {
            return formatContextMember(existing, forge, effectiveTeams);
          }
          const role = lm.role === "admin" ? "admin" : "member";
          const roles = [role];
          const permissions = permissionsForRole(role);
          const formatted = formatContextMember(
            {
              userId: lm.userId,
              githubLogin: lm.login,
              displayName: lm.displayName,
              avatarUrl: lm.avatarUrl,
              email: null,
              role,
              roles,
              permissions,
              status: "active",
              updatedAt: team!.updatedAt,
            },
            forge,
            effectiveTeams,
          );
          return {
            ...formatted,
            profileUrl: lm.profileUrl || formatted.profileUrl,
          };
        });
        return json({ team, members: normalizedMembers, repos: liveRepos }, 200);
      }
      const fallbackMembers = orgMembers
        .filter(
          (m) =>
            team!.memberUserIds.includes(m.userId) ||
            team!.memberLogins.some((l) => l.toLowerCase() === m.githubLogin.toLowerCase()),
        )
        .map((m) => formatContextMember(m, forge, allTeams));
      return json({ team, members: fallbackMembers, repos: liveRepos }, 200);
    }

    const cachedMembers = orgMembers
      .filter(
        (m) =>
          team!.memberUserIds.includes(m.userId) ||
          team!.memberLogins.some((l) => l.toLowerCase() === m.githubLogin.toLowerCase()),
      )
      .map((m) => formatContextMember(m, forge, allTeams));
    return json({ team, members: cachedMembers, repos: [] }, 200);
  }

  // App-admin waitlist management (`/api/dockyard/admin/waitlist*`)
  if (pathname === "/api/dockyard/admin/waitlist" && method === "GET") {
    if (!isWaitlistAppAdmin(env, session.githubLogin)) {
      return json({ error: "Forbidden: waitlist admin access required" }, 403);
    }
    const entries = await userRegistryStub(env).listWaitlistEntries();
    return json({ waitlistEnabled: isWaitlistEnabled(env), entries }, 200);
  }

  const waitlistActionMatch = /^\/api\/dockyard\/admin\/waitlist\/([^/]+)\/(approve|revoke)$/.exec(
    pathname,
  );
  if (waitlistActionMatch?.[1] && waitlistActionMatch[2] && method === "POST") {
    if (!isWaitlistAppAdmin(env, session.githubLogin)) {
      return json({ error: "Forbidden: waitlist admin access required" }, 403);
    }
    const targetUserId = decodeURIComponent(waitlistActionMatch[1]);
    const nextStatus = waitlistActionMatch[2] === "approve" ? "approved" : "revoked";
    const entry = await userRegistryStub(env).setWaitlistStatus(
      targetUserId,
      nextStatus,
      session.githubLogin || session.userId,
    );
    if (!entry) {
      return json({ error: "Waitlist entry not found." }, 404);
    }
    return json({ entry }, 200);
  }

  return null;
}
