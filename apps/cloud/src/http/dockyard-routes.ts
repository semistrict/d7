import { emitLog } from "../lib/observability.ts";
import { ClientSettingsPatch } from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";
import {
  userProfileStub,
  orgMemberStub,
  orgRegistryStub,
  orgStub,
  threadComputeStub,
  workspaceHubStub,
  type AppEnv,
  type OrgSandboxBackendKind,
} from "../env.ts";
import {
  BouncerError,
  type BouncerOrgInvitation,
  type BouncerOrgMember,
  type BouncerOrgRolesList,
} from "@bouncer/client";
import {
  DOCKYARD_BOUNCER_PERMISSIONS,
  DOCKYARD_BOUNCER_ROLES,
  createDockyardBouncerClient,
  formatPairwiseUserLabel,
  hasDockyardPermission,
  isDockyardOrgAdmin,
  resolveBouncerOrigin,
} from "../lib/bouncer-config.ts";
import {
  enterBouncerOrg,
  membershipRoles,
  syncBouncerOrgs,
  type ActiveBouncerOrg,
} from "../lib/bouncer-orgs.ts";
import { listGitHubUserRepos, normalizeRepoFullName } from "../lib/github.ts";
import { syncHotbedProjectsForOrg, syncSingleRepoToHotbed } from "../lib/hotbed-project-sync.ts";
import { getOrgPublicSandboxConfig, resolveOrgSandboxBackend } from "../lib/org-sandbox-config.ts";
import { mintSandboxBrokerToken, resolveContainerBrokerOrigin } from "../lib/sandbox-broker.ts";
import {
  clearSandboxSnapshotOnly,
  completeAntigravityOAuthInSandbox,
  forceDestroySandboxOnly,
  forceSnapshotAndDestroySandbox,
  getSandboxPersistenceStatus,
  hubIdForUserOrg,
  persistSandboxState,
  runSandboxExec,
  startAntigravityOAuthInSandbox,
  vmIdForUserOrg,
} from "../lib/sandbox-runner.ts";
import {
  buildOrgOrigin,
  evictOrgSlugCache,
  parseRequestOrgHost,
  primeOrgSlugCache,
  validateOrgDnsName,
} from "../lib/org-host.ts";
import {
  formatOrgMemberLabel,
  normalizeThreadMemberGrants,
  normalizeThreadOrgRole,
  synthesizeSharedThreadShell,
} from "../lib/multiplayer.ts";
import {
  clearSessionCookies,
  isSecureRequest,
  sealSessionCookie,
  type CloudSession,
} from "../lib/session.ts";

const decodePatch = Schema.decodeOption(Schema.fromJsonString(ClientSettingsPatch));

function json(data: unknown, status = 200, headers?: HeadersInit): Response {
  const h = new Headers(headers);
  h.set("Content-Type", "application/json; charset=utf-8");
  h.set("Cache-Control", "no-store");
  return new Response(JSON.stringify(data), { status, headers: h });
}

async function syncVmCredentials(
  env: AppEnv,
  session: CloudSession,
  requestOrigin: string,
): Promise<void> {
  const brokerOrigin = resolveContainerBrokerOrigin(requestOrigin);
  const hubId = hubIdForUserOrg(session.orgId, session.userId);
  await workspaceHubStub(env, hubId)
    .broadcastCredentialsChanged({
      orgId: session.orgId,
      userId: session.userId,
      brokerOrigin,
    })
    .catch(() => {});
}

async function enforceForeignAccessForOrgUser(
  env: AppEnv,
  orgId: string,
  targetUserId: string,
): Promise<void> {
  const sharedRefs = await orgStub(env, orgId)
    .listAllSharedThreadOwners()
    .catch(() => []);
  const ownerIds = new Set<string>();
  for (const ref of sharedRefs) {
    if (ref.ownerUserId && ref.ownerUserId !== targetUserId) {
      ownerIds.add(ref.ownerUserId);
    }
  }
  if (ownerIds.size === 0) return;
  await Promise.allSettled(
    Array.from(ownerIds).map((ownerUserId) =>
      workspaceHubStub(env, hubIdForUserOrg(orgId, ownerUserId)).enforceForeignAccessForUser(
        targetUserId,
      ),
    ),
  );
}

async function revokeMemberSessionsAndForeignAccess(
  env: AppEnv,
  orgId: string,
  targetUserId: string,
): Promise<void> {
  const targetHub = workspaceHubStub(env, hubIdForUserOrg(orgId, targetUserId));
  await Promise.allSettled([
    targetHub.closeClientSessions(),
    enforceForeignAccessForOrgUser(env, orgId, targetUserId),
  ]);
}

function bouncerErrorResponse(err: unknown, fallback: string): Response {
  if (err instanceof BouncerError) {
    const status =
      err.status && err.status >= 400 && err.status < 600
        ? err.status
        : err.code === "unauthorized" || err.code === "invalid_grant"
          ? 401
          : err.code === "forbidden" || err.code === "access_denied"
            ? 403
            : err.code === "not_found"
              ? 404
              : 400;
    return json({ error: err.message, code: err.code }, status);
  }
  return json({ error: err instanceof Error ? err.message : fallback }, 500);
}

/** Management calls act for the signed-in Bouncer user with the app token. */
function requireBouncerAccess(
  env: AppEnv,
  session: CloudSession,
  url: URL,
):
  | {
      readonly ok: true;
      readonly bouncer: ReturnType<typeof createDockyardBouncerClient>;
      readonly actor: { readonly actSub: string };
    }
  | { readonly ok: false; readonly response: Response } {
  if (session.authProvider !== "bouncer") {
    return {
      ok: false,
      response: json(
        { error: "This session is not signed in with Bouncer.", code: "bouncer_required" },
        400,
      ),
    };
  }
  return {
    ok: true,
    bouncer: createDockyardBouncerClient(url, env),
    actor: { actSub: session.userId },
  };
}

/**
 * Dockyard 7 multi-org, RBAC, invitation, GitHub repo-picker, and provider-credential control plane
 * (`/api/dockyard/*`), backed by Bouncer (`https://bouncer.semistrict.com`) and SQLite Durable Objects.
 */
export async function handleDockyardRoutes(
  request: Request,
  env: AppEnv,
  session: CloudSession | null,
): Promise<Response | null> {
  const url = new URL(request.url);
  const { pathname } = url;
  if (!pathname.startsWith("/api/dockyard/")) return null;

  if (!session) {
    return json({ error: "Authentication required" }, 401);
  }

  const method = request.method.toUpperCase();
  const secure = isSecureRequest(request);
  const hostInfo = parseRequestOrgHost(url, env);

  if (pathname === "/api/dockyard/preferences") {
    if (
      session.authProvider !== "bouncer" ||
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

  /** Re-seals this browser's Dockyard session in `target` and tells the client where it now lives. */
  const enterOrgResponse = async (
    target: ActiveBouncerOrg,
    status: number,
    extra: Record<string, unknown> = {},
  ): Promise<Response> => {
    if (!session) throw new Error("enterOrgResponse needs a session");
    const { cookie, session: entered } = await enterBouncerOrg({
      env,
      userId: session.userId,
      sessionId: session.sessionId,
      target,
      secure,
      cookieDomain: hostInfo.cookieDomain,
    });
    const redirectUrl = hostInfo.cookieDomain ? buildOrgOrigin(url, env, target.org.slug) : null;
    return json(
      {
        ...extra,
        org: {
          orgId: entered.orgId,
          slug: entered.orgSlug,
          name: entered.orgName,
          role: entered.role,
          roles: entered.roles,
          permissions: entered.permissions,
          isAdmin: entered.isAdmin,
        },
        ...(redirectUrl ? { redirectUrl } : {}),
      },
      status,
      { "Set-Cookie": cookie },
    );
  };
  const clearSessionCookieHeaders = (): Headers => {
    const headers = new Headers();
    for (const c of clearSessionCookies(secure, hostInfo.cookieDomain)) {
      headers.append("Set-Cookie", c);
    }
    return headers;
  };

  if (pathname === "/api/dockyard/context" && method === "GET") {
    await syncHotbedProjectsForOrg(env, session.orgId, { orgSlug: session.orgSlug });

    const [projects, gitCredentials, providers, linkedGitHub, sandbox, orgMembers, savedProfile] =
      await Promise.all([
        orgStub(env, session.orgId).listProjects(false),
        orgStub(env, session.orgId).listGitCredentials(),
        orgMemberStub(env, session.orgId, session.userId).listProviderStatuses(session.userId),
        orgMemberStub(env, session.orgId, session.userId)
          .getFreshGitHubToken(session.userId)
          .catch(() => null),
        getOrgPublicSandboxConfig(env, session.orgId, session.orgSlug),
        orgStub(env, session.orgId).listMembers(),
        userProfileStub(env, session.userId)
          .getProfile()
          .catch(() => null),
      ]);

    const orgMemberByUserId = new Map(orgMembers.map((m) => [m.userId, m]));
    const currentOrgMember = orgMemberByUserId.get(session.userId) ?? null;
    const githubLogin =
      linkedGitHub?.githubLogin || currentOrgMember?.githubLogin || session.githubLogin || "";
    const displayName = formatOrgMemberLabel({
      userId: session.userId,
      displayName: savedProfile?.displayName ?? currentOrgMember?.displayName,
      fallbackDisplayName: session.authProvider === "dev" ? session.displayName : null,
      githubLogin,
    });
    const avatarUrl =
      savedProfile?.avatarUrl ?? currentOrgMember?.avatarUrl ?? session.avatarUrl ?? null;

    // Fetch live organizations, members, roles, and invitations from Bouncer when using Bouncer auth
    let orgsList: Array<{
      readonly orgId: string;
      readonly slug: string;
      readonly name: string;
      readonly isPersonal: boolean;
      readonly role: string;
      readonly roles: ReadonlyArray<string>;
      readonly permissions: ReadonlyArray<string>;
      readonly isAdmin: boolean;
      readonly domains?: ReadonlyArray<string>;
      readonly autoJoinDomains?: boolean;
    }> = [];
    let members: ReadonlyArray<
      BouncerOrgMember & {
        readonly displayName: string;
        readonly githubLogin: string;
        readonly avatarUrl: string | null;
      }
    > = [];
    let rolesList: BouncerOrgRolesList = {
      default_role: "member",
      multiple_roles: true,
      roles: Object.entries(DOCKYARD_BOUNCER_ROLES).map(([slug, permissions]) => ({
        object: "role" as const,
        slug,
        name: slug.charAt(0).toUpperCase() + slug.slice(1),
        type: "environment" as const,
        is_default: slug === "member",
        permissions,
      })),
    };
    let invitations: ReadonlyArray<BouncerOrgInvitation> = [];
    let activeDomains: ReadonlyArray<string> = [];
    let activeAutoJoinDomains = false;

    if (session.authProvider === "bouncer") {
      const bouncer = createDockyardBouncerClient(url, env);
      const actor = { actSub: session.userId };
      const { active } = await syncBouncerOrgs({ env, bouncer, userId: session.userId }).catch(
        () => ({ active: [] }),
      );

      orgsList = active.map(({ entry, org }) => {
        const roles = membershipRoles(entry);
        if (org.orgId === session.orgId) {
          activeDomains = entry.organization.domains;
          activeAutoJoinDomains = entry.organization.auto_join_domains;
        }
        return {
          orgId: org.orgId,
          slug: org.slug,
          name: entry.organization.name,
          isPersonal: Boolean(entry.organization.metadata?.personal),
          ...roles,
          isAdmin: isDockyardOrgAdmin(roles),
          domains: entry.organization.domains,
          autoJoinDomains: entry.organization.auto_join_domains,
        };
      });

      const canManageMembers = hasDockyardPermission(session, "org:members:manage");
      const [fetchedMembers, fetchedRoles, fetchedInvitations] = await Promise.all([
        bouncer.listOrgMembers(session.orgId, actor).catch(() => []),
        bouncer.listOrgRoles(session.orgId, actor).catch(() => rolesList),
        canManageMembers
          ? bouncer.listOrgInvitations(session.orgId, actor).catch(() => [])
          : Promise.resolve([]),
      ]);
      members = fetchedMembers.map((m) => {
        const local = m.user_sub ? orgMemberByUserId.get(m.user_sub) : undefined;
        const mGithubLogin = local?.githubLogin || "";
        const mDisplayName = formatOrgMemberLabel({
          userId: m.user_sub ?? m.id,
          displayName: local?.displayName,
          fallbackDisplayName: m.name,
          githubLogin: mGithubLogin,
        });
        return {
          ...m,
          name: m.name ?? mDisplayName,
          displayName: mDisplayName,
          githubLogin: mGithubLogin,
          avatarUrl: local?.avatarUrl ?? null,
        };
      });
      rolesList = fetchedRoles;
      invitations = fetchedInvitations;
    } else {
      // Dev-login fallback (no external Bouncer token)
      const localOrg = await orgRegistryStub(env).getOrg(session.orgId);
      orgsList = [
        {
          orgId: session.orgId,
          slug: localOrg?.slug ?? session.orgSlug,
          name: localOrg?.name ?? session.orgName,
          isPersonal: localOrg?.isPersonal ?? true,
          role: session.role,
          roles: session.roles,
          permissions: session.permissions,
          isAdmin: session.isAdmin,
        },
      ];
      members = orgMembers.map((m) => {
        const mDisplayName = formatOrgMemberLabel({
          userId: m.userId,
          displayName: m.displayName,
          githubLogin: m.githubLogin,
        });
        return {
          object: "organization_membership",
          id: `mem_${m.userId}`,
          organization_id: session.orgId,
          user_sub: m.userId,
          username: m.githubLogin || null,
          name: mDisplayName,
          displayName: mDisplayName,
          githubLogin: m.githubLogin,
          avatarUrl: m.avatarUrl,
          status: m.status === "removed" ? "inactive" : m.status,
          role: { slug: m.role },
          roles: m.roles.map((slug) => ({ slug })),
          permissions: [...m.permissions],
          custom_attributes: {},
          created_at: m.updatedAt,
          updated_at: m.updatedAt,
        };
      });
    }

    return json({
      user: {
        userId: session.userId,
        githubLogin,
        displayName,
        avatarUrl,
        githubConnected: Boolean(linkedGitHub),
      },
      activeOrg: {
        orgId: session.orgId,
        slug: session.orgSlug,
        name: session.orgName,
        role: session.role,
        roles: session.roles,
        permissions: session.permissions,
        isAdmin: session.isAdmin,
        domains: activeDomains,
        autoJoinDomains: activeAutoJoinDomains,
      },
      orgs: orgsList,
      members,
      roles: rolesList,
      invitations,
      availablePermissions: DOCKYARD_BOUNCER_PERMISSIONS,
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

    await workspaceHubStub(env, hubIdForUserOrg(session.orgId, session.userId))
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

  // GET /api/dockyard/shared-threads — list all shared threads visible to the signed-in member
  if (pathname === "/api/dockyard/shared-threads" && method === "GET") {
    const rawThreads = await orgStub(env, session.orgId).listVisibleSharedThreads(session.userId, {
      includeShellJson: false,
    });
    const threads = rawThreads.map(({ shellJson: _shellJson, ...entry }) => ({
      ...entry,
      grantCount: entry.ownerUserId === session.userId ? entry.grantCount : 0,
    }));
    return json({ threads }, 200);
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
    const hub = workspaceHubStub(env, hubIdForUserOrg(session.orgId, session.userId));
    await hub.invalidateConfigCache().catch(() => {});
    const sandbox = await getOrgPublicSandboxConfig(env, session.orgId, session.orgSlug);
    return json({ sandbox }, 200);
  }

  if (pathname === "/api/dockyard/orgs/sandbox" && method === "DELETE") {
    if (!hasDockyardPermission(session, "org:manage")) {
      return json({ error: "Missing required permission: org:manage" }, 403);
    }
    await orgStub(env, session.orgId).clearSandboxConfig();
    const hub = workspaceHubStub(env, hubIdForUserOrg(session.orgId, session.userId));
    await hub.invalidateConfigCache().catch(() => {});
    const sandbox = await getOrgPublicSandboxConfig(env, session.orgId, session.orgSlug);
    return json({ sandbox }, 200);
  }

  // POST /api/dockyard/orgs — create a new Bouncer org (strict lowercase DNS-safe slug) and switch to it
  if (pathname === "/api/dockyard/orgs" && method === "POST") {
    const body = (await request.json().catch(() => ({}))) as {
      name?: string;
      slug?: string;
      domains?: ReadonlyArray<string>;
      autoJoinDomains?: boolean;
    };
    const validated = validateOrgDnsName(body.slug ?? body.name ?? "");
    if (!validated.ok) return json({ error: validated.error }, 400);

    const slugFree = await orgRegistryStub(env).isSlugAvailable(validated.slug);
    if (!slugFree) {
      return json({ error: `Organization "${validated.slug}" already exists.` }, 409);
    }

    const authCtx = requireBouncerAccess(env, session, url);
    if (!authCtx.ok) return authCtx.response;

    try {
      const domains = Array.isArray(body.domains)
        ? body.domains.filter((d): d is string => typeof d === "string" && d.trim().length > 0)
        : undefined;
      const bouncerOrg = await authCtx.bouncer.createOrg(
        {
          name: validated.slug,
          slug: validated.slug,
          ...(domains && domains.length > 0 ? { domains } : {}),
          ...(body.autoJoinDomains !== undefined
            ? { auto_join_domains: Boolean(body.autoJoinDomains) }
            : {}),
        },
        authCtx.actor,
      );

      const orgRecord = await orgRegistryStub(env).upsertOrgMapping({
        orgId: bouncerOrg.id,
        name: bouncerOrg.name,
        preferredSlug: validated.slug,
        isPersonal: false,
        ownerUserId: session.userId,
        bouncerManaged: true,
        claimLegacySlug: true,
      });
      primeOrgSlugCache(orgRecord);

      const { active } = await syncBouncerOrgs({
        env,
        bouncer: authCtx.bouncer,
        userId: session.userId,
      });
      const target = active.find(({ org }) => org.orgId === bouncerOrg.id);
      if (!target) {
        return json({ error: "The new organization is not active for this account yet." }, 409);
      }
      return await enterOrgResponse(target, 201);
    } catch (err) {
      return bouncerErrorResponse(err, "Could not create organization");
    }
  }

  // PATCH /api/dockyard/orgs/current — update org domains / JIT auto-join / metadata in Bouncer
  if (pathname === "/api/dockyard/orgs/current" && method === "PATCH") {
    if (!hasDockyardPermission(session, "org:manage")) {
      return json({ error: "Missing required permission: org:manage" }, 403);
    }
    const body = (await request.json().catch(() => ({}))) as {
      domains?: ReadonlyArray<string>;
      autoJoinDomains?: boolean;
      metadata?: Record<string, string | number | boolean | null>;
    };
    const authCtx = requireBouncerAccess(env, session, url);
    if (!authCtx.ok) return authCtx.response;
    try {
      const updated = await authCtx.bouncer.updateOrg(
        session.orgId,
        {
          ...(Array.isArray(body.domains)
            ? { domains: body.domains.filter((d): d is string => typeof d === "string") }
            : {}),
          ...(body.autoJoinDomains !== undefined
            ? { auto_join_domains: Boolean(body.autoJoinDomains) }
            : {}),
          ...(body.metadata ? { metadata: body.metadata } : {}),
        },
        authCtx.actor,
      );
      return json({ org: updated }, 200);
    } catch (err) {
      return bouncerErrorResponse(err, "Could not update organization");
    }
  }

  // DELETE /api/dockyard/orgs/current — delete current organization in Bouncer and switch/onboard
  if (pathname === "/api/dockyard/orgs/current" && method === "DELETE") {
    if (!hasDockyardPermission(session, "org:manage")) {
      return json({ error: "Missing required permission: org:manage" }, 403);
    }
    const authCtx = requireBouncerAccess(env, session, url);
    if (!authCtx.ok) return authCtx.response;
    try {
      await authCtx.bouncer.deleteOrg(session.orgId, authCtx.actor);
      const { deletedSlug } = await orgRegistryStub(env).deleteOrgMapping(session.orgId);
      if (deletedSlug) evictOrgSlugCache(deletedSlug);
      evictOrgSlugCache(session.orgSlug);
    } catch (err) {
      return bouncerErrorResponse(err, "Could not delete organization");
    }
    // The org is gone. Move to the next one, or let sign-in landing pick (or onboard) if there
    // is none or the membership sync fails.
    const next = await syncBouncerOrgs({ env, bouncer: authCtx.bouncer, userId: session.userId })
      .then(({ active }) => active.find(({ org }) => org.orgId !== session.orgId))
      .catch(() => undefined);
    if (next) {
      const entered = await enterOrgResponse(next, 200, { deleted: true }).catch(() => null);
      if (entered) return entered;
    }
    return json(
      { deleted: true, redirectUrl: `${resolveBouncerOrigin(url, env)}/api/auth/landing` },
      200,
      clearSessionCookieHeaders(),
    );
  }

  // POST /api/dockyard/orgs/import-legacy — migrate projects, threads, and credentials from a claimed pre-Bouncer org
  if (pathname === "/api/dockyard/orgs/import-legacy" && method === "POST") {
    if (!hasDockyardPermission(session, "org:manage")) {
      return json({ error: "Missing required permission: org:manage" }, 403);
    }
    const body = (await request.json().catch(() => ({}))) as {
      legacyOrgId?: string;
      legacyUserId?: string;
    };
    const legacyOrgId = body.legacyOrgId?.trim() ?? "";
    if (!legacyOrgId || legacyOrgId === session.orgId) {
      return json({ error: "Valid legacyOrgId is required" }, 400);
    }

    const legacyReg = await orgRegistryStub(env).getOrg(legacyOrgId);
    if (legacyReg?.bouncerManaged) {
      return json({ error: "Cannot import from an active Bouncer-managed organization" }, 403);
    }

    const legacyOrgSnap = await orgStub(env, legacyOrgId).exportLegacyOrgSnapshot();
    if (!legacyOrgSnap.profile) {
      return json({ error: "Legacy organization not found" }, 404);
    }
    if (legacyOrgSnap.profile.slug.toLowerCase() !== session.orgSlug.toLowerCase()) {
      return json(
        { error: "Legacy organization slug does not match the current organization" },
        403,
      );
    }

    const requestedLegacyUserId = body.legacyUserId?.trim() || "";
    const matchedMember = requestedLegacyUserId
      ? legacyOrgSnap.members.find((m) => m.userId === requestedLegacyUserId)
      : (legacyOrgSnap.members.find((m) => m.status === "active" && m.role === "admin") ??
        legacyOrgSnap.members.find((m) => m.status === "active"));
    if (!matchedMember) {
      return json({ error: "Legacy organization member not found" }, 404);
    }
    const sourceUserId = matchedMember.userId;

    const orgImport = await orgStub(env, session.orgId).importLegacyOrgSnapshot({
      projects: legacyOrgSnap.projects,
      gitCredentials: legacyOrgSnap.gitCredentials,
      sharedThreads: legacyOrgSnap.sharedThreads,
      sharedThreadGrants: legacyOrgSnap.sharedThreadGrants,
      legacyUserId: sourceUserId,
      targetUserId: session.userId,
    });

    const memberSnap = await orgMemberStub(
      env,
      legacyOrgId,
      sourceUserId,
    ).exportMemberCredentialsSnapshot(sourceUserId);
    const memberImport = await orgMemberStub(
      env,
      session.orgId,
      session.userId,
    ).importMemberCredentialsSnapshot(memberSnap);

    if (memberImport.githubLogin) {
      await orgStub(env, session.orgId).upsertMember({
        userId: session.userId,
        githubLogin: memberImport.githubLogin,
        displayName: `@${memberImport.githubLogin}`,
        avatarUrl: session.avatarUrl,
        email: null,
        role: session.role,
        roles: session.roles,
        permissions: session.permissions,
        status: "active",
      });
    }

    const hubSnap = await workspaceHubStub(
      env,
      hubIdForUserOrg(legacyOrgId, sourceUserId),
    ).exportHubSnapshot();
    const hubImport = await workspaceHubStub(
      env,
      hubIdForUserOrg(session.orgId, session.userId),
    ).importHubSnapshot(hubSnap);

    return json({
      ok: true,
      legacyOrgId,
      legacyUserId: sourceUserId,
      ...orgImport,
      ...memberImport,
      ...hubImport,
    });
  }

  // POST /api/dockyard/orgs/switch — refresh-token org switching via Bouncer
  if (pathname === "/api/dockyard/orgs/switch" && method === "POST") {
    const body = (await request.json().catch(() => ({}))) as { orgId?: string };
    const targetOrgId = body.orgId?.trim();
    if (!targetOrgId) return json({ error: "orgId is required" }, 400);

    const authCtx = requireBouncerAccess(env, session, url);
    if (!authCtx.ok) return authCtx.response;

    try {
      const { active } = await syncBouncerOrgs({
        env,
        bouncer: authCtx.bouncer,
        userId: session.userId,
      });
      const target = active.find(({ org }) => org.orgId === targetOrgId);
      if (!target)
        return json({ error: "You are not an active member of that organization." }, 403);
      return await enterOrgResponse(target, 200);
    } catch (err) {
      return bouncerErrorResponse(err, "Could not switch organization");
    }
  }

  // ── Bouncer Organization Members API (`/api/dockyard/orgs/members`) ──────
  if (pathname === "/api/dockyard/orgs/members" && method === "GET") {
    const authCtx = requireBouncerAccess(env, session, url);
    if (!authCtx.ok) return authCtx.response;
    try {
      const [fetchedMembers, orgMembers] = await Promise.all([
        authCtx.bouncer.listOrgMembers(session.orgId, authCtx.actor),
        orgStub(env, session.orgId).listMembers(),
      ]);
      const byUserId = new Map(orgMembers.map((m) => [m.userId, m]));
      const members = fetchedMembers.map((m) => {
        const local = m.user_sub ? byUserId.get(m.user_sub) : undefined;
        const mGithubLogin = local?.githubLogin || "";
        const mDisplayName = formatOrgMemberLabel({
          userId: m.user_sub ?? m.id,
          displayName: local?.displayName,
          fallbackDisplayName: m.name,
          githubLogin: mGithubLogin,
        });
        return {
          ...m,
          name: m.name ?? mDisplayName,
          displayName: mDisplayName,
          githubLogin: mGithubLogin,
          avatarUrl: local?.avatarUrl ?? null,
        };
      });
      return json({ members }, 200);
    } catch (err) {
      return bouncerErrorResponse(err, "Could not list organization members");
    }
  }

  if (pathname === "/api/dockyard/orgs/members" && method === "POST") {
    if (!hasDockyardPermission(session, "org:members:manage")) {
      return json({ error: "Missing required permission: org:members:manage" }, 403);
    }
    const body = (await request.json().catch(() => ({}))) as {
      email?: string;
      roleSlug?: string;
      roleSlugs?: ReadonlyArray<string>;
      status?: "active" | "inactive" | "pending";
      customAttributes?: Record<string, string | number | boolean | null>;
    };
    const email = body.email?.trim() ?? "";
    if (!email) return json({ error: "email is required" }, 400);
    const authCtx = requireBouncerAccess(env, session, url);
    if (!authCtx.ok) return authCtx.response;
    try {
      const member = await authCtx.bouncer.addOrgMember(
        session.orgId,
        {
          email,
          ...(body.roleSlug ? { role_slug: body.roleSlug } : {}),
          ...(Array.isArray(body.roleSlugs) && body.roleSlugs.length > 0
            ? { role_slugs: [...body.roleSlugs] }
            : {}),
          ...(body.status ? { status: body.status } : {}),
          ...(body.customAttributes ? { custom_attributes: body.customAttributes } : {}),
        },
        authCtx.actor,
      );
      if (member.user_sub) {
        await orgStub(env, session.orgId).upsertMember({
          userId: member.user_sub,
          displayName: formatPairwiseUserLabel(member.user_sub),
          role: member.role.slug,
          roles: member.roles.map((r) => r.slug),
          permissions: member.permissions,
          status: member.status,
        });
      }
      return json({ member }, 201);
    } catch (err) {
      return bouncerErrorResponse(err, "Could not add organization member");
    }
  }

  const memberItemMatch = /^\/api\/dockyard\/orgs\/members\/([^/]+)$/.exec(pathname);
  if (memberItemMatch?.[1]) {
    if (!hasDockyardPermission(session, "org:members:manage")) {
      return json({ error: "Missing required permission: org:members:manage" }, 403);
    }
    const memberId = decodeURIComponent(memberItemMatch[1]);
    const authCtx = requireBouncerAccess(env, session, url);
    if (!authCtx.ok) return authCtx.response;

    if (method === "PATCH") {
      const body = (await request.json().catch(() => ({}))) as {
        roleSlug?: string;
        roleSlugs?: ReadonlyArray<string>;
        status?: "active" | "inactive" | "pending";
        customAttributes?: Record<string, string | number | boolean | null>;
      };
      try {
        const updated = await authCtx.bouncer.updateOrgMember(
          session.orgId,
          memberId,
          {
            ...(body.roleSlug ? { role_slug: body.roleSlug } : {}),
            ...(Array.isArray(body.roleSlugs) && body.roleSlugs.length > 0
              ? { role_slugs: [...body.roleSlugs] }
              : {}),
            ...(body.status ? { status: body.status } : {}),
            ...(body.customAttributes ? { custom_attributes: body.customAttributes } : {}),
          },
          authCtx.actor,
        );
        if (updated.user_sub) {
          await orgStub(env, session.orgId).upsertMember({
            userId: updated.user_sub,
            role: updated.role.slug,
            roles: updated.roles.map((r) => r.slug),
            permissions: updated.permissions,
            status: updated.status,
          });
          if (updated.status !== "active") {
            await revokeMemberSessionsAndForeignAccess(env, session.orgId, updated.user_sub);
          } else {
            await enforceForeignAccessForOrgUser(env, session.orgId, updated.user_sub);
          }
        }
        return json({ member: updated }, 200);
      } catch (err) {
        return bouncerErrorResponse(err, "Could not update organization member");
      }
    }

    if (method === "DELETE") {
      let targetUserSub = url.searchParams.get("userSub")?.trim() || null;
      if (!targetUserSub) {
        const currentMembers = await authCtx.bouncer
          .listOrgMembers(session.orgId, authCtx.actor)
          .catch(() => []);
        targetUserSub = currentMembers.find((m) => m.id === memberId)?.user_sub ?? null;
      }
      try {
        const result = await authCtx.bouncer.removeOrgMember(
          session.orgId,
          memberId,
          authCtx.actor,
        );
        if (targetUserSub) {
          await orgStub(env, session.orgId).removeMember(targetUserSub);
          await revokeMemberSessionsAndForeignAccess(env, session.orgId, targetUserSub);
        }
        return json(result, 200);
      } catch (err) {
        return bouncerErrorResponse(err, "Could not remove organization member");
      }
    }
  }

  // ── Bouncer Organization Roles (RBAC) API (`/api/dockyard/orgs/roles`) ───
  if (pathname === "/api/dockyard/orgs/roles" && method === "GET") {
    const authCtx = requireBouncerAccess(env, session, url);
    if (!authCtx.ok) return authCtx.response;
    try {
      const roles = await authCtx.bouncer.listOrgRoles(session.orgId, authCtx.actor);
      return json(roles, 200);
    } catch (err) {
      return bouncerErrorResponse(err, "Could not list organization roles");
    }
  }

  if (pathname === "/api/dockyard/orgs/roles" && method === "POST") {
    if (!hasDockyardPermission(session, "org:roles:manage")) {
      return json({ error: "Missing required permission: org:roles:manage" }, 403);
    }
    const body = (await request.json().catch(() => ({}))) as {
      slug?: string;
      name?: string;
      description?: string | null;
      permissions?: ReadonlyArray<string>;
    };
    const slug = body.slug?.trim() ?? "";
    if (!slug) return json({ error: "Role slug is required" }, 400);
    if (!Array.isArray(body.permissions)) {
      return json({ error: "permissions array is required" }, 400);
    }
    const authCtx = requireBouncerAccess(env, session, url);
    if (!authCtx.ok) return authCtx.response;
    try {
      const role = await authCtx.bouncer.upsertOrgRole(
        session.orgId,
        {
          slug,
          ...(body.name ? { name: body.name } : {}),
          ...(body.description !== undefined ? { description: body.description } : {}),
          permissions: body.permissions.filter((p): p is string => typeof p === "string"),
        },
        authCtx.actor,
      );
      return json({ role }, 201);
    } catch (err) {
      return bouncerErrorResponse(err, "Could not save organization role");
    }
  }

  const roleItemMatch = /^\/api\/dockyard\/orgs\/roles\/([^/]+)$/.exec(pathname);
  if (roleItemMatch?.[1] && method === "DELETE") {
    if (!hasDockyardPermission(session, "org:roles:manage")) {
      return json({ error: "Missing required permission: org:roles:manage" }, 403);
    }
    const slug = decodeURIComponent(roleItemMatch[1]);
    const authCtx = requireBouncerAccess(env, session, url);
    if (!authCtx.ok) return authCtx.response;
    try {
      const result = await authCtx.bouncer.deleteOrgRole(session.orgId, slug, authCtx.actor);
      return json(result, 200);
    } catch (err) {
      return bouncerErrorResponse(err, "Could not delete organization role");
    }
  }

  // ── Bouncer Organization Invitations API (`/api/dockyard/orgs/invitations`)
  if (pathname === "/api/dockyard/orgs/invitations" && method === "GET") {
    if (!hasDockyardPermission(session, "org:members:manage")) {
      return json({ error: "Missing required permission: org:members:manage" }, 403);
    }
    const authCtx = requireBouncerAccess(env, session, url);
    if (!authCtx.ok) return authCtx.response;
    try {
      const invitations = await authCtx.bouncer.listOrgInvitations(session.orgId, authCtx.actor);
      return json({ invitations }, 200);
    } catch (err) {
      return bouncerErrorResponse(err, "Could not list organization invitations");
    }
  }

  if (pathname === "/api/dockyard/orgs/invitations" && method === "POST") {
    if (!hasDockyardPermission(session, "org:members:manage")) {
      return json({ error: "Missing required permission: org:members:manage" }, 403);
    }
    const body = (await request.json().catch(() => ({}))) as {
      email?: string;
      roleSlug?: string;
      roleSlugs?: ReadonlyArray<string>;
      expiresInDays?: number;
      sendEmail?: boolean;
    };
    const email = body.email?.trim() ?? "";
    if (!email) return json({ error: "email is required" }, 400);
    const authCtx = requireBouncerAccess(env, session, url);
    if (!authCtx.ok) return authCtx.response;
    try {
      const invitation = await authCtx.bouncer.createOrgInvitation(
        session.orgId,
        {
          email,
          ...(body.roleSlug ? { role_slug: body.roleSlug } : {}),
          ...(Array.isArray(body.roleSlugs) && body.roleSlugs.length > 0
            ? { role_slugs: [...body.roleSlugs] }
            : {}),
          ...(typeof body.expiresInDays === "number"
            ? { expires_in_days: body.expiresInDays }
            : {}),
          ...(body.sendEmail !== undefined ? { send_email: Boolean(body.sendEmail) } : {}),
        },
        authCtx.actor,
      );
      return json({ invitation }, 201);
    } catch (err) {
      return bouncerErrorResponse(err, "Could not create organization invitation");
    }
  }

  const invitationItemMatch = /^\/api\/dockyard\/orgs\/invitations\/([^/]+)$/.exec(pathname);
  if (invitationItemMatch?.[1] && method === "DELETE") {
    if (!hasDockyardPermission(session, "org:members:manage")) {
      return json({ error: "Missing required permission: org:members:manage" }, 403);
    }
    const invitationId = decodeURIComponent(invitationItemMatch[1]);
    const authCtx = requireBouncerAccess(env, session, url);
    if (!authCtx.ok) return authCtx.response;
    try {
      const result = await authCtx.bouncer.revokeOrgInvitation(
        session.orgId,
        invitationId,
        authCtx.actor,
      );
      return json(result, 200);
    } catch (err) {
      return bouncerErrorResponse(err, "Could not revoke organization invitation");
    }
  }

  // ── Optional Post-Login GitHub Repository Integration (decoupled from Bouncer auth) ──
  if (pathname === "/api/dockyard/github/device/start" && method === "POST") {
    try {
      const started = await orgMemberStub(
        env,
        session.orgId,
        session.userId,
      ).startGitHubDeviceLogin();
      return json(started, 200);
    } catch (err) {
      return json(
        { error: err instanceof Error ? err.message : "Failed to start GitHub connection" },
        500,
      );
    }
  }

  if (pathname === "/api/dockyard/github/device/poll" && method === "POST") {
    const body = (await request.json().catch(() => ({}))) as { stateId?: string };
    const stateId = body.stateId?.trim();
    if (!stateId) return json({ error: "stateId is required" }, 400);
    try {
      const result = await orgMemberStub(env, session.orgId, session.userId).pollGitHubDeviceLogin(
        stateId,
      );
      if (result.status === "connected") {
        await orgStub(env, session.orgId).upsertMember({
          userId: session.userId,
          githubLogin: result.githubLogin,
          displayName: `@${result.githubLogin}`,
          avatarUrl: result.avatarUrl,
          role: session.role,
          roles: session.roles,
          permissions: session.permissions,
          status: "active",
        });
      }
      return json(result, 200);
    } catch (err) {
      return json(
        { error: err instanceof Error ? err.message : "Failed to poll GitHub connection" },
        400,
      );
    }
  }

  if (pathname === "/api/dockyard/github/repos" && method === "GET") {
    const token = await orgMemberStub(env, session.orgId, session.userId).getFreshGitHubToken(
      session.userId,
    );
    if (!token) {
      return json({ repos: [], connected: false });
    }
    const repos = await listGitHubUserRepos(token.token);
    return json({ repos, connected: true, githubLogin: token.githubLogin });
  }

  // POST /api/dockyard/projects — register GitHub repo in OrgDO, notify sidebar, and build reusable base snapshot
  if (pathname === "/api/dockyard/projects" && method === "POST") {
    if (!hasDockyardPermission(session, "projects:manage") && !isDockyardOrgAdmin(session)) {
      return json({ error: "Missing required permission: projects:manage" }, 403);
    }
    const body = (await request.json().catch(() => ({}))) as {
      repoFullName?: string;
      title?: string;
      defaultBranch?: string;
    };
    const normalized = body.repoFullName ? normalizeRepoFullName(body.repoFullName) : null;
    if (!normalized) {
      return json({ error: "Valid GitHub repository (owner/repo) is required" }, 400);
    }
    const project = await orgStub(env, session.orgId).createProject({
      title: body.title?.trim() || normalized.split("/")[1] || normalized,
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
    const hub = workspaceHubStub(env, hubIdForUserOrg(session.orgId, session.userId));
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
    const hub = workspaceHubStub(env, hubIdForUserOrg(session.orgId, session.userId));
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
    const originHeader = request.headers.get("Origin");
    const fetchSite = request.headers.get("Sec-Fetch-Site");
    if (
      (originHeader && originHeader !== url.origin) ||
      (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none")
    ) {
      return json({ error: "Cross-origin recycle request denied." }, 403);
    }
    const threadId = url.searchParams.get("threadId")?.trim();
    const hub = workspaceHubStub(env, hubIdForUserOrg(session.orgId, session.userId));
    const sandboxId = threadId
      ? await hub.getThreadSandboxId(session.orgId, threadId)
      : vmIdForUserOrg(session.orgId, session.userId);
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
    const hub = workspaceHubStub(env, hubIdForUserOrg(session.orgId, session.userId));
    const requestedThreadId = url.searchParams.get("threadId")?.trim();
    const registered = await hub.listRegisteredThreads();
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
    const hub = workspaceHubStub(env, hubIdForUserOrg(session.orgId, session.userId));
    const limitParam = Number.parseInt(url.searchParams.get("limit") ?? "100", 10);
    const limit = Number.isFinite(limitParam) ? Math.max(1, Math.min(500, limitParam)) : 100;
    const errorsOnly =
      url.searchParams.get("errorsOnly") === "1" || url.searchParams.get("errorsOnly") === "true";
    const threadId = url.searchParams.get("threadId")?.trim() || null;
    const [environmentId, rawEntries] = await Promise.all([
      hub.getEnvironmentId(),
      hub.listActivityLog({ limit, errorsOnly, threadId }),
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
    const hub = workspaceHubStub(env, hubIdForUserOrg(session.orgId, session.userId));
    const [environmentId, registeredThreads, orgBackend] = await Promise.all([
      hub.getEnvironmentId(),
      hub.listRegisteredThreads(),
      resolveOrgSandboxBackend(env, session.orgId, session.orgSlug),
    ]);
    const requestedThreadId = url.searchParams.get("threadId")?.trim();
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

  // Thread sharing settings (`GET/PUT /api/dockyard/threads/:threadId/sharing`)
  const threadSharingMatch = /^\/api\/dockyard\/threads\/([^/]+)\/sharing$/.exec(pathname);
  if (threadSharingMatch?.[1]) {
    const threadId = decodeURIComponent(threadSharingMatch[1]);
    const hub = workspaceHubStub(env, hubIdForUserOrg(session.orgId, session.userId));
    const org = orgStub(env, session.orgId);

    const resolveOwnerMeta = async () => {
      const member = await org.getMember(session.userId).catch(() => null);
      const ownerGithubLogin = member?.githubLogin || session.githubLogin || "";
      const ownerDisplayName = formatOrgMemberLabel({
        userId: session.userId,
        displayName: member?.displayName,
        fallbackDisplayName: session.displayName,
        githubLogin: ownerGithubLogin,
      });
      const ownerAvatarUrl = member?.avatarUrl ?? session.avatarUrl ?? null;
      return { ownerGithubLogin, ownerDisplayName, ownerAvatarUrl };
    };

    if (method === "GET") {
      const access = await org.getThreadAccess(threadId, session.userId);
      if (access) {
        if (access.role === "none") {
          return json({ error: "Forbidden" }, 403);
        }
        const isOwner = access.role === "owner";
        return json(
          {
            threadId,
            ownerUserId: access.ownerUserId,
            ownerGithubLogin: access.ownerGithubLogin,
            ownerDisplayName: access.ownerDisplayName,
            ownerAvatarUrl: access.ownerAvatarUrl,
            visibility: access.visibility,
            orgRole: access.orgRole,
            myRole: access.role,
            granteeUserIds: isOwner ? access.grants.map((g) => g.userId) : [],
            grants: isOwner ? access.grants : [],
          },
          200,
        );
      }
      const owned = await hub.ownsThread(threadId);
      if (!owned) {
        return json({ error: "Thread not found" }, 404);
      }
      const ownerMeta = await resolveOwnerMeta();
      return json(
        {
          threadId,
          ownerUserId: session.userId,
          ownerGithubLogin: ownerMeta.ownerGithubLogin,
          ownerDisplayName: ownerMeta.ownerDisplayName,
          ownerAvatarUrl: ownerMeta.ownerAvatarUrl,
          visibility: "private",
          orgRole: "none",
          myRole: "owner",
          granteeUserIds: [],
          grants: [],
        },
        200,
      );
    }

    if (method === "PUT") {
      if (!hasDockyardPermission(session, "threads:share")) {
        return json({ error: "Missing required permission: threads:share" }, 403);
      }
      const existing = await org.getThreadAccess(threadId, session.userId);
      if (existing && existing.ownerUserId !== session.userId) {
        return json({ error: "Only the thread owner can modify sharing settings." }, 403);
      }
      const owned = await hub.ownsThread(threadId);
      if (!owned) {
        return json({ error: "Only the thread owner can modify sharing settings." }, 403);
      }
      const body = (await request.json().catch(() => ({}))) as {
        orgRole?: unknown;
        grants?: ReadonlyArray<{ readonly userId?: unknown; readonly role?: unknown }>;
        visibility?: unknown;
        granteeUserIds?: ReadonlyArray<unknown>;
      };
      const orgRole = normalizeThreadOrgRole(body.orgRole, body.visibility);
      const grants = normalizeThreadMemberGrants(body.grants, body.granteeUserIds, session.userId);
      const prevAudience = await org.listSharedThreadAudienceUserIds(threadId).catch(() => []);
      const ownerMeta = await resolveOwnerMeta();

      if (orgRole === "none" && grants.length === 0) {
        const ok = await org.unshareThread(threadId, session.userId);
        if (!ok) {
          return json({ error: "Only the thread owner can modify sharing settings." }, 403);
        }
        await hub.enforceForeignAccessForThread(threadId).catch(() => {});
        if (prevAudience.length > 0) {
          await Promise.allSettled(
            prevAudience.map((uid) =>
              workspaceHubStub(env, hubIdForUserOrg(session.orgId, uid)).notifySharedThreadRemoved(
                threadId,
              ),
            ),
          );
        }
        return json(
          {
            threadId,
            ownerUserId: session.userId,
            ownerGithubLogin: ownerMeta.ownerGithubLogin,
            ownerDisplayName: ownerMeta.ownerDisplayName,
            ownerAvatarUrl: ownerMeta.ownerAvatarUrl,
            visibility: "private",
            orgRole: "none",
            myRole: "owner",
            granteeUserIds: [],
            grants: [],
          },
          200,
        );
      }

      const visibility: "org" | "members" = orgRole !== "none" ? "org" : "members";
      const exported = await hub.exportThreadShellForSharing(threadId);
      const projectId = exported?.projectId ?? "unknown";
      const title = exported?.title ?? "Shared thread";
      const branch = exported?.branch ?? null;
      const liveStatus = exported?.liveStatus ?? "idle";
      await org.publishSharedThread({
        threadId,
        ownerUserId: session.userId,
        ownerGithubLogin: ownerMeta.ownerGithubLogin,
        ownerDisplayName: ownerMeta.ownerDisplayName,
        ownerAvatarUrl: ownerMeta.ownerAvatarUrl,
        sandboxId: exported?.sandboxId ?? null,
        projectId,
        title,
        branch,
        liveStatus,
        shellJson: exported?.shellJson ?? null,
        orgRole,
        grants,
      });

      await hub.enforceForeignAccessForThread(threadId).catch(() => {});
      const nextAudience = await org.listSharedThreadAudienceUserIds(threadId).catch(() => []);
      const nextAudienceSet = new Set(nextAudience);
      const removedAudience = prevAudience.filter((uid) => !nextAudienceSet.has(uid));
      let parsedShellForPush: Record<string, unknown> | null = null;
      if (exported?.shellJson) {
        try {
          const parsed = JSON.parse(exported.shellJson) as Record<string, unknown>;
          if (parsed && typeof parsed === "object") {
            parsedShellForPush = parsed;
          }
        } catch {
          parsedShellForPush = null;
        }
      }
      const baseShellForPush =
        parsedShellForPush ??
        synthesizeSharedThreadShell({
          threadId,
          projectId,
          title,
          branch,
          liveStatus,
          updatedAt: Date.now(),
        });
      // Stamp a fresh updatedAt so already-open teammate browsers immediately detect role/ACL changes via shell sync.
      const shellForPush: Record<string, unknown> = {
        ...baseShellForPush,
        updatedAt: new Date().toISOString(),
      };

      await Promise.allSettled([
        ...removedAudience.map((uid) =>
          workspaceHubStub(env, hubIdForUserOrg(session.orgId, uid)).notifySharedThreadRemoved(
            threadId,
          ),
        ),
        ...nextAudience.map((uid) =>
          workspaceHubStub(env, hubIdForUserOrg(session.orgId, uid)).notifySharedThreadUpdated(
            shellForPush,
          ),
        ),
      ]);

      return json(
        {
          threadId,
          ownerUserId: session.userId,
          ownerGithubLogin: ownerMeta.ownerGithubLogin,
          ownerDisplayName: ownerMeta.ownerDisplayName,
          ownerAvatarUrl: ownerMeta.ownerAvatarUrl,
          visibility,
          orgRole,
          myRole: "owner",
          granteeUserIds: grants.map((g) => g.userId),
          grants,
        },
        200,
      );
    }

    return json({ error: "Method Not Allowed" }, 405);
  }

  // Fork an owned or org-shared thread into a new isolated per-thread sandbox (`POST /api/dockyard/threads/:threadId/fork`)
  const threadForkMatch = /^\/api\/dockyard\/threads\/([^/]+)\/fork$/.exec(pathname);
  if (threadForkMatch?.[1]) {
    if (method !== "POST") {
      return json({ error: "Method Not Allowed" }, 405);
    }
    if (!hasDockyardPermission(session, "threads:write")) {
      return json({ error: "Missing required permission: threads:write" }, 403);
    }
    const sourceThreadId = decodeURIComponent(threadForkMatch[1]);
    const hub = workspaceHubStub(env, hubIdForUserOrg(session.orgId, session.userId));
    const org = orgStub(env, session.orgId);
    const ownedByCaller = await hub.ownsThread(sourceThreadId);
    let sourceOwnerUserId = session.userId;
    if (!ownedByCaller) {
      const access = await org.getThreadAccess(sourceThreadId, session.userId);
      if (!access || access.role === "none") {
        return json({ error: "You do not have access to fork this thread." }, 403);
      }
      sourceOwnerUserId = access.ownerUserId;
    }
    const forked = await hub.forkThreadIntoNewSandbox({
      orgId: session.orgId,
      userId: session.userId,
      sourceThreadId,
      sourceOwnerUserId,
      brokerOrigin: resolveContainerBrokerOrigin(url.origin),
    });
    return json({ threadId: forked.threadId }, 200);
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
