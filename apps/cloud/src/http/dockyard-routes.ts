import { emitLog } from "../lib/observability.ts";
import { ClientSettingsPatch } from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";
import type { DockyardTeam, OrgMemberRecord } from "../durable-objects/org-do.ts";
import {
  userProfileStub,
  userRegistryStub,
  orgMemberStub,
  orgRegistryStub,
  orgStub,
  threadComputeStub,
  workspaceHubStub,
  type AppEnv,
  type OrgSandboxBackendKind,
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
import { normalizeRepoFullName } from "../lib/github.ts";
import { syncHotbedProjectsForOrg, syncSingleRepoToHotbed } from "../lib/hotbed-project-sync.ts";
import { formatOrgMemberLabel } from "../lib/message-author.ts";
import { buildOrgOrigin, parseRequestOrgHost, primeOrgSlugCache } from "../lib/org-host.ts";
import { getOrgPublicSandboxConfig, resolveOrgSandboxBackend } from "../lib/org-sandbox-config.ts";
import {
  hasDockyardPermission,
  isDockyardOrgAdmin,
  permissionsForRole,
} from "../lib/permissions.ts";
import { mintSandboxBrokerToken, resolveContainerBrokerOrigin } from "../lib/sandbox-broker.ts";
import {
  clearSandboxSnapshotOnly,
  completeAntigravityOAuthInSandbox,
  forceDestroySandboxOnly,
  forceSnapshotAndDestroySandbox,
  getSandboxPersistenceStatus,
  hubIdForOrg,
  persistSandboxState,
  runSandboxExec,
  startAntigravityOAuthInSandbox,
  vmIdForUserOrg,
} from "../lib/sandbox-runner.ts";
import { isSecureRequest, sealSessionCookie, type CloudSession } from "../lib/session.ts";
import { handleDockyardWorkstreamRoutes } from "./dockyard-workstream-routes.ts";

const decodePatch = Schema.decodeOption(Schema.fromJsonString(ClientSettingsPatch));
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

async function syncVmCredentials(
  env: AppEnv,
  session: CloudSession,
  requestOrigin: string,
): Promise<void> {
  const brokerOrigin = resolveContainerBrokerOrigin(requestOrigin);
  const hubId = hubIdForOrg(session.orgId);
  await workspaceHubStub(env, hubId)
    .broadcastCredentialsChanged({
      orgId: session.orgId,
      userId: session.userId,
      brokerOrigin,
    })
    .catch(() => {});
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
 * Dockyard 7 multi-org, Teams, Forge repo-picker, and provider-credential control plane
 * (`/api/dockyard/*`), backed by the configured Forge provider (GitHub/GitLab/Gitea) and SQLite Durable Objects.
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

  const workstreamRes = await handleDockyardWorkstreamRoutes(request, env, session, url);
  if (workstreamRes) return workstreamRes;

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
    const preferences = await userProfileStub(env, session.userId).clientPreferences(patch.value);
    return Response.json(preferences, { headers: { "Cache-Control": "private, no-store" } });
  }

  // GET /api/dockyard/context — unified Forge + Org + Members + Teams + Projects + Providers context
  if (pathname === "/api/dockyard/context" && method === "GET") {
    await syncHotbedProjectsForOrg(env, session.orgId, { orgSlug: session.orgSlug });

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

    // Lightweight refresh if the org's directory cache is missing or older than 5 minutes.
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

    const [
      projects,
      gitCredentials,
      providers,
      sandbox,
      orgMembers,
      savedProfile,
      forgeMeta,
      cachedOrgs,
    ] = await Promise.all([
      orgDo.listProjects(false),
      orgDo.listGitCredentials(),
      orgMemberStub(env, session.orgId, session.userId).listProviderStatuses(session.userId),
      getOrgPublicSandboxConfig(env, session.orgId, session.orgSlug),
      orgDo.listMembers(),
      profileStub.getProfile().catch(() => null),
      orgDo.getForgeMeta().catch(() => null),
      profileStub.listCachedOrgs().catch(() => []),
    ]);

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
      projects: projects.map((p) => ({
        id: p.id,
        orgId: p.orgId,
        title: p.title,
        repoFullName: p.repoFullName,
        defaultBranch: p.defaultBranch,
        workspaceRoot: p.workspaceRoot,
        scriptsJson: p.scriptsJson,
        baseSnapshotId: p.baseSnapshotId,
        baseSnapshotAt: p.baseSnapshotAt,
        createdAt: p.createdAt,
        updatedAt: p.updatedAt,
        deletedAt: p.deletedAt,
      })),
      gitCredentials,
      providers,
      sandbox,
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

    await workspaceHubStub(env, hubIdForOrg(session.orgId))
      .updateClientProfile(session.userId, {
        displayName: finalDisplayName,
        avatarUrl: finalAvatarUrl,
      })
      .catch(() => {});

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

  // GET / PUT / DELETE /api/dockyard/orgs/sandbox — inspect or configure per-org compute backend
  if (pathname === "/api/dockyard/orgs/sandbox" && method === "GET") {
    const sandbox = await getOrgPublicSandboxConfig(env, session.orgId, session.orgSlug);
    return json({ sandbox }, 200);
  }

  if (pathname === "/api/dockyard/orgs/sandbox" && method === "PUT") {
    if (!hasDockyardPermission(session, "org:manage")) {
      return json({ error: "Missing required permission: org:manage" }, 403);
    }
    const body = (await request.json().catch(() => ({}))) as {
      backend?: string;
      hotbedUrl?: string | null;
      hotbedToken?: string | null;
      hotbedProject?: string | null;
      hotbedArch?: string | null;
      syncHotbedProjects?: boolean;
    };
    const backend = body.backend?.trim();
    if (backend !== "durable-pi" && backend !== "cloudflare" && backend !== "hotbed") {
      return json({ error: "backend must be one of 'durable-pi', 'cloudflare', or 'hotbed'" }, 400);
    }
    await orgStub(env, session.orgId).setSandboxConfig({
      backend: backend as OrgSandboxBackendKind,
      ...(body.hotbedUrl !== undefined ? { hotbedUrl: body.hotbedUrl } : {}),
      ...(body.hotbedToken !== undefined ? { hotbedToken: body.hotbedToken } : {}),
      ...(body.hotbedProject !== undefined ? { hotbedProject: body.hotbedProject } : {}),
      ...(body.hotbedArch !== undefined ? { hotbedArch: body.hotbedArch } : {}),
      ...(body.syncHotbedProjects !== undefined
        ? { syncHotbedProjects: Boolean(body.syncHotbedProjects) }
        : {}),
    });
    const hub = workspaceHubStub(env, hubIdForOrg(session.orgId));
    await hub.invalidateConfigCache().catch(() => {});
    const sandbox = await getOrgPublicSandboxConfig(env, session.orgId, session.orgSlug);
    return json({ sandbox }, 200);
  }

  if (pathname === "/api/dockyard/orgs/sandbox" && method === "DELETE") {
    if (!hasDockyardPermission(session, "org:manage")) {
      return json({ error: "Missing required permission: org:manage" }, 403);
    }
    await orgStub(env, session.orgId).clearSandboxConfig();
    const hub = workspaceHubStub(env, hubIdForOrg(session.orgId));
    await hub.invalidateConfigCache().catch(() => {});
    const sandbox = await getOrgPublicSandboxConfig(env, session.orgId, session.orgSlug);
    return json({ sandbox }, 200);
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
      const redirectUrl = hostInfo.cookieDomain ? buildOrgOrigin(url, env, orgRecord.slug) : null;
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
        { "Set-Cookie": cookie },
      );
    }

    // Dev-login fallback: allow switching to any org where the user is an active member in OrgDO.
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
    const redirectUrl = hostInfo.cookieDomain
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
      { "Set-Cookie": cookie },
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

  // GET /api/dockyard/github/repos & /api/dockyard/forge/repos — org- or team-scoped repository listing
  if (
    (pathname === "/api/dockyard/github/repos" || pathname === "/api/dockyard/forge/repos") &&
    method === "GET"
  ) {
    const profileStub = userProfileStub(env, session.userId);
    const forgeToken = await profileStub.getFreshForgeToken().catch(() => null);
    const legacyToken =
      !forgeToken && forge.kind === "github"
        ? await orgMemberStub(env, session.orgId, session.userId)
            .getFreshGitHubToken(session.userId)
            .catch(() => null)
        : null;

    const accessToken = forgeToken?.accessToken ?? legacyToken?.token ?? null;
    const login = forgeToken?.login ?? legacyToken?.githubLogin ?? "";
    if (!accessToken) {
      return json({ repos: [], connected: false, login: "", githubLogin: "" });
    }

    const [forgeMeta, cachedOrgs, registryOrg] = await Promise.all([
      orgStub(env, session.orgId)
        .getForgeMeta()
        .catch(() => null),
      profileStub.listCachedOrgs().catch(() => []),
      orgRegistryStub(env)
        .getOrg(session.orgId)
        .catch(() => null),
    ]);
    const activeCached = cachedOrgs.find((o) => o.orgId === session.orgId) ?? null;
    const isPersonal = activeCached?.isPersonal ?? registryOrg?.isPersonal ?? true;
    const orgLogin = forgeMeta?.login || activeCached?.login || session.orgSlug || login;
    const teamSlug = url.searchParams.get("team")?.trim() || "";

    try {
      const repos =
        teamSlug && !isPersonal
          ? await forge.listTeamRepos(accessToken, orgLogin, teamSlug)
          : await forge.listOrgRepos(accessToken, { login: orgLogin, isPersonal });
      return json({ repos, connected: true, login, githubLogin: login });
    } catch (err) {
      return json(
        {
          error:
            err instanceof Error ? err.message : `Failed to list ${forge.displayName} repositories`,
        },
        502,
      );
    }
  }

  // POST /api/dockyard/projects — register Forge repo in OrgDO, notify sidebar, and build reusable base snapshot
  if (pathname === "/api/dockyard/projects" && method === "POST") {
    if (!hasDockyardPermission(session, "projects:manage")) {
      return json({ error: "Missing required permission: projects:manage" }, 403);
    }
    const body = (await request.json().catch(() => ({}))) as {
      repoFullName?: string;
      title?: string;
      defaultBranch?: string;
    };
    const normalized = body.repoFullName
      ? normalizeRepoFullName(body.repoFullName, forge.host)
      : null;
    if (!normalized) {
      return json(
        {
          error:
            forge.kind === "gitlab"
              ? `Valid ${forge.displayName} repository (group/repo or group/subgroup/repo) is required`
              : `Valid ${forge.displayName} repository (owner/repo) is required`,
        },
        400,
      );
    }
    const repoLeafName = normalized.split("/").pop() || normalized;
    const project = await orgStub(env, session.orgId).createProject({
      title: body.title?.trim() || repoLeafName,
      repoFullName: normalized,
      ...(body.defaultBranch ? { defaultBranch: body.defaultBranch } : {}),
    });

    await syncSingleRepoToHotbed(env, {
      orgId: session.orgId,
      orgSlug: session.orgSlug,
      repoFullName: normalized,
      defaultBranch: project.defaultBranch,
      title: project.title,
    }).catch((err) => {
      emitLog("warn", "dockyard.projects.sync", {
        repo: normalized,
        error: err instanceof Error ? err.message : String(err),
      });
    });

    const brokerOrigin = resolveContainerBrokerOrigin(url.origin);
    const hub = workspaceHubStub(env, hubIdForOrg(session.orgId));
    await hub.notifyProjectAdded(project);
    // Build the reusable per-repo base container snapshot in the background so project add returns immediately.
    await hub.scheduleRepoBaseSnapshot({
      orgId: session.orgId,
      userId: session.userId,
      project,
      brokerOrigin,
    });

    return json({ project, baseSnapshot: null }, 201);
  }

  // POST /api/dockyard/threads/prewarm — eagerly fork a per-thread container while user types in new message box
  if (pathname === "/api/dockyard/threads/prewarm" && method === "POST") {
    if (!hasDockyardPermission(session, "threads:write")) {
      return json({ error: "Forbidden: read-only org member" }, 403);
    }
    const body = (await request.json().catch(() => ({}))) as {
      threadId?: string;
      projectId?: string;
    };
    const threadId = body.threadId?.trim();
    const projectId = body.projectId?.trim();
    if (!threadId || !projectId) {
      return json({ error: "threadId and projectId are required" }, 400);
    }
    const brokerOrigin = resolveContainerBrokerOrigin(url.origin);
    const hub = workspaceHubStub(env, hubIdForOrg(session.orgId));
    const result = await hub.prewarmDraftThread({
      orgId: session.orgId,
      userId: session.userId,
      threadId,
      projectId,
      brokerOrigin,
    });
    return json({ ok: true, threadId, projectId, ...result }, 202);
  }

  // Provider credentials (Claude Code, OpenAI Codex, Google Antigravity) — encrypted per (org, user) in OrgMemberDO & synced to VM
  const providerMatch =
    /^\/api\/dockyard\/providers\/(claudeAgent|codex|antigravity)(?:\/(oauth\/start|oauth\/complete|device\/start|device\/poll|token))?$/.exec(
      pathname,
    );
  if (providerMatch) {
    const driver = providerMatch[1] as "claudeAgent" | "codex" | "antigravity";
    const action = providerMatch[2] ?? "";
    const member = orgMemberStub(env, session.orgId, session.userId);

    if (driver === "codex" && action === "device/start" && method === "POST") {
      try {
        const started = await member.startCodexDeviceLogin();
        return json(started, 200);
      } catch (err) {
        return json(
          { error: err instanceof Error ? err.message : "Failed to start ChatGPT device sign-in" },
          500,
        );
      }
    }

    if (driver === "codex" && action === "device/poll" && method === "POST") {
      const body = (await request.json().catch(() => ({}))) as { stateId?: string };
      if (!body.stateId) return json({ error: "stateId is required" }, 400);
      try {
        const result = await member.pollCodexDeviceLogin(body.stateId, session.userId);
        if (result.status === "connected") {
          await syncVmCredentials(env, session, url.origin);
        }
        return json(result, 200);
      } catch (err) {
        return json(
          { error: err instanceof Error ? err.message : "Failed to poll ChatGPT device sign-in" },
          400,
        );
      }
    }

    if (driver === "antigravity" && action === "oauth/start" && method === "POST") {
      try {
        const started = await startAntigravityOAuthInSandbox({
          env,
          orgId: session.orgId,
          userId: session.userId,
        });
        return json(started, 200);
      } catch (err) {
        return json(
          { error: err instanceof Error ? err.message : "Failed to start Google sign-in" },
          500,
        );
      }
    }

    if (driver === "antigravity" && action === "oauth/complete" && method === "POST") {
      const body = (await request.json().catch(() => ({}))) as { stateId?: string; code?: string };
      if (!body.stateId || !body.code?.trim()) {
        return json({ error: "Both stateId and code are required" }, 400);
      }
      try {
        const completed = await completeAntigravityOAuthInSandbox({
          env,
          orgId: session.orgId,
          userId: session.userId,
          stateId: body.stateId,
          code: body.code.trim(),
        });
        const status = await member.storeProviderCredential({
          instanceId: "antigravity",
          driver: "antigravity",
          authType: "oauth",
          accountLabel: completed.accountLabel,
          secret: { accessToken: completed.tokenJson },
          legacyUserId: session.userId,
        });
        await syncVmCredentials(env, session, url.origin);
        return json({ provider: status }, 200);
      } catch (err) {
        return json(
          { error: err instanceof Error ? err.message : "Failed to complete Google sign-in" },
          400,
        );
      }
    }

    if (driver === "claudeAgent" && action === "oauth/start" && method === "POST") {
      const started = await member.startProviderOAuth(driver);
      return json(started, 200);
    }

    if (driver === "claudeAgent" && action === "oauth/complete" && method === "POST") {
      const body = (await request.json().catch(() => ({}))) as { stateId?: string; code?: string };
      if (!body.stateId || !body.code?.trim()) {
        return json({ error: "Both stateId and code are required" }, 400);
      }
      try {
        const status = await member.completeProviderOAuth({
          stateId: body.stateId,
          code: body.code.trim(),
          legacyUserId: session.userId,
        });
        await syncVmCredentials(env, session, url.origin);
        return json({ provider: status }, 200);
      } catch (err) {
        return json(
          { error: err instanceof Error ? err.message : "OAuth token exchange failed" },
          400,
        );
      }
    }

    if (action === "token" && method === "POST") {
      const body = (await request.json().catch(() => ({}))) as {
        token?: string;
        authType?: "oauth" | "api-key";
        accountLabel?: string;
        idToken?: string;
        accountId?: string;
      };
      const rawToken = body.token?.trim();
      if (!rawToken) return json({ error: "Token or API key is required" }, 400);
      const authType: "oauth" | "api-key" =
        body.authType === "oauth" || rawToken.startsWith("sk-ant-oat") ? "oauth" : "api-key";
      const defaultLabel =
        authType === "oauth"
          ? driver === "codex"
            ? "ChatGPT OAuth Token"
            : driver === "antigravity"
              ? "Google OAuth Token"
              : "Claude OAuth Token"
          : driver === "codex"
            ? "OpenAI API Key"
            : driver === "antigravity"
              ? "Gemini API Key"
              : "Anthropic API Key";
      const status = await member.storeProviderCredential({
        instanceId: driver,
        driver,
        authType,
        accountLabel: body.accountLabel?.trim() || defaultLabel,
        secret: {
          accessToken: rawToken,
          ...(body.idToken ? { idToken: body.idToken } : {}),
          ...(body.accountId ? { accountId: body.accountId } : {}),
        },
        legacyUserId: session.userId,
      });
      await syncVmCredentials(env, session, url.origin);
      return json({ provider: status }, 200);
    }

    if (action === "" && method === "DELETE") {
      await member.removeProviderCredential(driver, session.userId);
      await syncVmCredentials(env, session, url.origin);
      return json({ removed: true, driver }, 200);
    }
  }

  // Authenticated VM recycle/upgrade for a specific thread sandbox (`POST /api/dockyard/diagnostics/recycle?threadId=...`)
  if (pathname === "/api/dockyard/diagnostics/recycle") {
    if (method !== "POST") {
      return json({ error: "Method Not Allowed" }, 405);
    }
    if (!hasDockyardPermission(session, "org:manage")) {
      return json({ error: "Forbidden: org:manage permission required" }, 403);
    }
    const originHeader = request.headers.get("Origin");
    const fetchSite = request.headers.get("Sec-Fetch-Site");
    if (
      (originHeader && originHeader !== url.origin) ||
      (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none")
    ) {
      return json({ error: "Cross-origin recycle request denied." }, 403);
    }
    const threadId = url.searchParams.get("threadId")?.trim();
    if (!threadId) {
      return json({ error: "threadId is required." }, 400);
    }
    const hub = workspaceHubStub(env, hubIdForOrg(session.orgId));
    const sandboxId = await hub.getThreadSandboxId(session.orgId, threadId);
    if (!sandboxId) {
      return json({ error: "Thread sandbox not found." }, 404);
    }
    const stub = threadComputeStub(env, sandboxId);
    try {
      const upgradeInstance = url.searchParams.get("upgrade") === "1";
      const persisted = await stub.persistState({ takeSnapshot: !upgradeInstance });
      if (upgradeInstance) {
        await stub.clearSnapshotOnly();
      }
      await stub.forceDestroyOnly();
      const status = await stub.getPersistenceStatus();
      return json(
        {
          sandboxId,
          threadId: threadId ?? null,
          recycled: true,
          upgradeInstance,
          persisted,
          status,
        },
        200,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return json({ sandboxId, error: message }, 500);
    }
  }

  // Cleanly snapshot and release one idle thread VM (`?threadId=...`) or all idle thread VMs.
  if (pathname === "/api/dockyard/diagnostics/sleep" && method === "POST") {
    if (!hasDockyardPermission(session, "threads:write")) {
      return json({ error: "Forbidden: read-only org member" }, 403);
    }
    const hub = workspaceHubStub(env, hubIdForOrg(session.orgId));
    const requestedThreadId = url.searchParams.get("threadId")?.trim();
    const registered = await hub.listRegisteredThreads(session.userId);
    const targets = requestedThreadId
      ? registered.filter((t) => t.threadId === requestedThreadId)
      : registered;
    const seen = new Set<string>();
    const results: Array<{
      readonly threadId: string;
      readonly sandboxId: string;
      readonly slept: boolean;
      readonly reason: string;
      readonly snapshotId: string | null;
    }> = [];
    for (const item of targets) {
      if (seen.has(item.sandboxId)) continue;
      seen.add(item.sandboxId);
      const outcome = await threadComputeStub(env, item.sandboxId)
        .sleepIfIdle()
        .catch((err) => ({
          slept: false,
          reason: err instanceof Error ? err.message : String(err),
          snapshotId: null,
        }));
      results.push({
        threadId: item.threadId,
        sandboxId: item.sandboxId,
        ...outcome,
      });
    }
    const purgedDeletedSandboxes: Array<string> = [];
    if (!requestedThreadId) {
      const deletedSandboxes = await hub.listDeletedOnlySandboxIds();
      for (const sid of deletedSandboxes) {
        if (seen.has(sid)) continue;
        seen.add(sid);
        const vm = threadComputeStub(env, sid);
        const running = await vm.isContainerRunning().catch(() => false);
        if (running) {
          await vm.destroyAndPurge().catch(() => {});
          purgedDeletedSandboxes.push(sid);
        }
      }
    }
    return json({ results, purgedDeletedSandboxes }, 200);
  }

  // Authenticated chronological user activity & error timeline (`GET /api/dockyard/diagnostics/activity`)
  if (pathname === "/api/dockyard/diagnostics/activity" && method === "GET") {
    const hub = workspaceHubStub(env, hubIdForOrg(session.orgId));
    const limitParam = Number.parseInt(url.searchParams.get("limit") ?? "100", 10);
    const limit = Number.isFinite(limitParam) ? Math.max(1, Math.min(500, limitParam)) : 100;
    const errorsOnly =
      url.searchParams.get("errorsOnly") === "1" || url.searchParams.get("errorsOnly") === "true";
    const threadId = url.searchParams.get("threadId")?.trim() || null;
    const [environmentId, rawEntries] = await Promise.all([
      hub.getEnvironmentId(),
      hub.listActivityLog({ limit, errorsOnly, threadId, viewerUserId: session.userId }),
    ]);
    const entries = rawEntries.map((row) => {
      let detail: Record<string, unknown> | null = null;
      if (row.detailJson) {
        try {
          detail = JSON.parse(row.detailJson) as Record<string, unknown>;
        } catch {
          detail = { raw: row.detailJson };
        }
      }
      return {
        id: row.id,
        ts: row.ts,
        level: row.level,
        event: row.event,
        ok: row.ok,
        threadId: row.threadId,
        projectId: row.projectId,
        sandboxId: row.sandboxId,
        rpcMethod: row.rpcMethod,
        commandType: row.commandType,
        durationMs: row.durationMs,
        error: row.error,
        detail,
      };
    });
    const errorCount = entries.filter((e) => !e.ok || e.level === "error").length;
    return json(
      {
        orgId: session.orgId,
        orgSlug: session.orgSlug,
        userId: session.userId,
        environmentId,
        count: entries.length,
        errorCount,
        entries,
      },
      200,
    );
  }

  // Authenticated perf & trace diagnostics across per-thread sandboxes (`?threadId=...` inspects a thread VM)
  if (pathname === "/api/dockyard/diagnostics/perf" && method === "GET") {
    const hub = workspaceHubStub(env, hubIdForOrg(session.orgId));
    const [environmentId, registeredThreads, orgBackend] = await Promise.all([
      hub.getEnvironmentId(),
      hub.listRegisteredThreads(session.userId),
      resolveOrgSandboxBackend(env, session.orgId, session.orgSlug),
    ]);
    const requestedThreadId = url.searchParams.get("threadId")?.trim();
    if (requestedThreadId) {
      const role = await hub.getThreadAccessRoleForUser(
        requestedThreadId,
        session.userId,
        hasDockyardPermission(session, "threads:write"),
      );
      if (role === "none") {
        return json({ error: "Thread not found" }, 404);
      }
    }
    const targetThreadId =
      requestedThreadId ??
      registeredThreads.find((t) => !t.prewarmedOnly)?.threadId ??
      registeredThreads[0]?.threadId ??
      null;
    const sandboxId = targetThreadId
      ? await hub.getThreadSandboxId(session.orgId, targetThreadId)
      : null;
    if (!sandboxId) {
      return json(
        {
          mode: "per-thread-distributed",
          sandboxBackend: orgBackend.backend,
          environmentId,
          registeredThreads,
          sandboxId: null,
          status: null,
          perfEvents: [],
          container: null,
        },
        200,
      );
    }
    const stub = threadComputeStub(env, sandboxId);
    try {
      const diagnostics = await stub.getPerfDiagnostics();
      return json(
        {
          mode: "per-thread-distributed",
          sandboxBackend: orgBackend.backend,
          environmentId,
          threadId: targetThreadId,
          registeredThreads,
          sandboxId,
          ...diagnostics,
        },
        200,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const stack = err instanceof Error ? err.stack : undefined;
      emitLog("error", "dockyard.diagnostics.perf", { message, stack });
      return json(
        {
          mode: "per-thread-distributed",
          environmentId,
          threadId: targetThreadId,
          registeredThreads,
          sandboxId,
          error: message,
          ...(stack ? { stack } : {}),
        },
        500,
      );
    }
  }

  // Fork a thread in this org hub into a new isolated per-thread sandbox (`POST /api/dockyard/threads/:threadId/fork`)
  const threadForkMatch = /^\/api\/dockyard\/threads\/([^/]+)\/fork$/.exec(pathname);
  if (threadForkMatch?.[1]) {
    if (method !== "POST") {
      return json({ error: "Method Not Allowed" }, 405);
    }
    const canWrite = hasDockyardPermission(session, "threads:write");
    if (!canWrite) {
      return json({ error: "Missing required permission: threads:write" }, 403);
    }
    const sourceThreadId = decodeURIComponent(threadForkMatch[1]);
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const preserveWorkstream =
      body && typeof body.preserveWorkstream === "boolean" ? body.preserveWorkstream : true;
    const hub = workspaceHubStub(env, hubIdForOrg(session.orgId));
    try {
      const forked = await hub.forkThreadIntoNewSandbox({
        orgId: session.orgId,
        userId: session.userId,
        canWrite,
        sourceThreadId,
        brokerOrigin: resolveContainerBrokerOrigin(url.origin),
        preserveWorkstream,
      });
      return json({ threadId: forked.threadId }, 200);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const status = /not found/i.test(msg) ? 404 : /forbidden/i.test(msg) ? 403 : 500;
      return json({ error: msg }, status);
    }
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

  // Local dev only: verify headless T3 Code daemon + CLIs + Hotbed broker
  if (
    pathname === "/api/dockyard/dev/sandbox-smoke" &&
    method === "POST" &&
    env.DEV_ALLOW_LOCAL_LOGIN === "true"
  ) {
    const body = (await request.json().catch(() => ({}))) as { repoFullName?: string };
    const repo = body.repoFullName?.trim() || "semistrict/t3code";
    const sandboxId = vmIdForUserOrg(session.orgId, session.userId);
    const brokerOrigin = resolveContainerBrokerOrigin(url.origin);
    const brokerToken = await mintSandboxBrokerToken(env, {
      orgId: session.orgId,
      userId: session.userId,
      threadId: "smoke",
      repoFullName: repo,
    });
    const probe = await runSandboxExec(
      env,
      sandboxId,
      [
        "/bin/bash",
        "-lc",
        `echo T3=$(t3 --version 2>&1 | head -n1); echo CLAUDE=$(claude --version 2>&1 | head -n1); echo CODEX=$(codex --version 2>&1 | head -n1); echo OPENCODE=$(opencode --version 2>&1 | head -n1); echo ANTIGRAVITY=$(antigravity --version 2>&1 | head -n1); echo GIT=$(git --version); echo GH=$(gh --version); gh auth status && curl -fsS -H "Authorization: Bearer $DOCKYARD_BROKER_TOKEN" "$DOCKYARD_BROKER_URL/_sandbox-broker/workers-ai/v1/models" | jq -r '.data | length'`,
      ],
      {
        env: {
          DOCKYARD_BROKER_URL: brokerOrigin,
          DOCKYARD_BROKER_TOKEN: brokerToken,
          DOCKYARD_REPO: repo,
        },
        timeout: 60_000,
      },
    );
    return json({ sandboxId, brokerOrigin, repo, ...probe }, probe.exitCode === 0 ? 200 : 500);
  }

  // Local dev only: inspect or exercise VM persistence (snapshot + R2 DirectoryBackup across destroy/wake)
  if (
    pathname === "/api/dockyard/dev/sandbox-persistence" &&
    (method === "GET" || method === "POST") &&
    env.DEV_ALLOW_LOCAL_LOGIN === "true"
  ) {
    type PersistenceBody = {
      action?:
        | "status"
        | "persist"
        | "snapshot-destroy"
        | "destroy-only"
        | "clear-snapshot"
        | "exec";
      workspaceDir?: string;
      cmd?: string;
    };
    const body: PersistenceBody =
      method === "POST"
        ? ((await request.json().catch(() => ({}))) as PersistenceBody)
        : { action: "status" };
    const sandboxId = vmIdForUserOrg(session.orgId, session.userId);
    const action = body.action ?? "status";

    if (action === "persist") {
      const res = await persistSandboxState(env, sandboxId, body.workspaceDir);
      const status = await getSandboxPersistenceStatus(env, sandboxId);
      return json({ sandboxId, result: res, status });
    }
    if (action === "snapshot-destroy") {
      const res = await forceSnapshotAndDestroySandbox(env, sandboxId, body.workspaceDir);
      const status = await getSandboxPersistenceStatus(env, sandboxId);
      return json({ sandboxId, result: res, status });
    }
    if (action === "destroy-only") {
      await forceDestroySandboxOnly(env, sandboxId);
      const status = await getSandboxPersistenceStatus(env, sandboxId);
      return json({ sandboxId, status });
    }
    if (action === "clear-snapshot") {
      await clearSandboxSnapshotOnly(env, sandboxId);
      const status = await getSandboxPersistenceStatus(env, sandboxId);
      return json({ sandboxId, status });
    }
    if (action === "exec" && body.cmd) {
      const out = await runSandboxExec(env, sandboxId, ["/bin/bash", "-lc", body.cmd], {
        ...(body.workspaceDir ? { cwd: body.workspaceDir } : {}),
        timeout: 60_000,
      });
      const status = await getSandboxPersistenceStatus(env, sandboxId);
      return json({ sandboxId, ...out, status });
    }
    const status = await getSandboxPersistenceStatus(env, sandboxId);
    return json({ sandboxId, status });
  }

  return null;
}
