import type { OrgRecord } from "../durable-objects/org-registry-do.ts";
import {
  orgRegistryStub,
  orgStub,
  userProfileStub,
  userRegistryStub,
  type AppEnv,
} from "../env.ts";
import { evaluateForgeAccess } from "../lib/access-policy.ts";
import { ensureDefaultCloudMachine, handleLocalBrowserAuth, machineStub } from "./machines.ts";
import { renderForgeLoginPage, renderWaitlistPage } from "../lib/auth-pages.tsx";
import { fromOwnPage, sanitizeReturnTo } from "../lib/auth-request.ts";
import { generatePkcePair, randomToken, timingSafeStringEqual } from "../lib/crypto.ts";
import {
  createForgeProvider,
  enterForgeOrg,
  syncOrgDirectoryFromForge,
  syncUserForgeOrgs,
  type ForgeTeam,
} from "../lib/forge/index.ts";
import {
  buildOrgOrigin,
  parseRequestOrgHost,
  primeOrgSlugCache,
  resolveCanonicalOrigin,
} from "../lib/org-host.ts";
import { permissionsForRole } from "../lib/permissions.ts";
import {
  clearOAuthStateCookie,
  clearSessionCookies,
  isSecureRequest,
  readOAuthStateCookie,
  readSessionFromRequest,
  sealOAuthStateCookie,
  sealSessionCookie,
  type CloudSession,
} from "../lib/session.ts";

function json(data: unknown, status = 200, headers?: HeadersInit): Response {
  const h = new Headers(headers);
  h.set("Content-Type", "application/json; charset=utf-8");
  h.set("Cache-Control", "no-store");
  return new Response(JSON.stringify(data), { status, headers: h });
}

function redirect(location: string, cookies: ReadonlyArray<string> = [], status = 302): Response {
  const headers = new Headers({ Location: location, "Cache-Control": "no-store" });
  for (const cookie of cookies) headers.append("Set-Cookie", cookie);
  return new Response(null, { status, headers });
}

function withCookies(res: Response, cookies: ReadonlyArray<string>): Response {
  if (cookies.length === 0) return res;
  const headers = new Headers(res.headers);
  for (const cookie of cookies) headers.append("Set-Cookie", cookie);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

/** Revokes a Dockyard session across every organization it touched or cached. */
async function endDockyardSession(env: AppEnv, session: CloudSession): Promise<void> {
  const orgIds = new Set<string>([session.orgId]);
  let machineIds: ReadonlyArray<string> = [];
  if (env.USER_PROFILE_DO) {
    const profile = userProfileStub(env, session.userId);
    const [revokedOrgIds, cachedOrgs, machines] = await Promise.all([
      typeof profile.revokeSession === "function"
        ? Promise.resolve(profile.revokeSession(session.sessionId)).catch(() => [] as Array<string>)
        : Promise.resolve([] as Array<string>),
      typeof profile.listCachedOrgs === "function"
        ? Promise.resolve(profile.listCachedOrgs()).catch(() => [])
        : Promise.resolve([]),
      typeof profile.machineList === "function"
        ? Promise.resolve(profile.machineList()).catch(() => [])
        : Promise.resolve([]),
    ]);
    for (const orgId of revokedOrgIds) orgIds.add(orgId);
    for (const org of cachedOrgs) orgIds.add(org.orgId);
    machineIds = machines.map((m) => m.id);
  }
  await Promise.allSettled([
    ...[...orgIds].map((orgId) =>
      orgStub(env, orgId).revokeSession(session.sessionId, session.userId),
    ),
    ...(env.MACHINE_DO || env.CLOUD_MACHINE_DO
      ? machineIds.map((machineId) =>
          machineStub(env, machineId).revokeCollabSessionSockets(session.sessionId, session.userId),
        )
      : []),
  ]);
}

function isDevLocalLoginEnabled(env: AppEnv): boolean {
  return env.DEV_ALLOW_LOCAL_LOGIN === "true" || env.DEV_ALLOW_LOCAL_LOGIN === "1";
}

function errorMessage(err: unknown, fallback: string): string {
  return err instanceof Error ? err.message : fallback;
}

function parseDevTeams(raw: unknown): Array<string> {
  const entries = Array.isArray(raw)
    ? raw.filter((v): v is string => typeof v === "string")
    : typeof raw === "string"
      ? raw.split(/[,\n]+/)
      : [];
  const seen = new Set<string>();
  const out: Array<string> = [];
  for (const entry of entries) {
    const slug = entry
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/^-+|-+$/g, "");
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    out.push(slug);
  }
  return out;
}

export async function handleAuthRoutes(
  request: Request,
  env: AppEnv,
  hostOrg?: OrgRecord | null,
): Promise<Response | null> {
  const url = new URL(request.url);
  const { pathname } = url;
  if (pathname === "/api/auth/local-browser") {
    return handleLocalBrowserAuth(request, env, url);
  }
  const method = request.method.toUpperCase();
  const secure = isSecureRequest(request);
  const hostInfo = parseRequestOrgHost(url, env);
  const canonicalOrigin = resolveCanonicalOrigin(url, env);
  const forge = createForgeProvider(env);

  const returnTo = sanitizeReturnTo(url.searchParams.get("returnTo"), url.origin);
  const requestedOrgSlug =
    url.searchParams.get("org")?.trim().toLowerCase() || hostOrg?.slug || null;

  const signInQuery = (
    extra: Record<string, string> = {},
    overrides?: { readonly returnTo?: string; readonly requestedOrgSlug?: string | null },
  ): string => {
    const effectiveReturnTo = overrides?.returnTo ?? returnTo;
    const effectiveOrgSlug =
      overrides?.requestedOrgSlug !== undefined ? overrides.requestedOrgSlug : requestedOrgSlug;
    const params = new URLSearchParams({ ...extra, returnTo: effectiveReturnTo });
    if (effectiveOrgSlug) params.set("org", effectiveOrgSlug);
    return params.toString();
  };

  const loginPage = (
    error: string | null,
    status = 200,
    cookies: ReadonlyArray<string> = [],
    overrides?: { readonly returnTo?: string; readonly requestedOrgSlug?: string | null },
  ): Response => {
    const effectiveReturnTo = overrides?.returnTo
      ? sanitizeReturnTo(overrides.returnTo, url.origin)
      : returnTo;
    const effectiveOrgSlug =
      overrides?.requestedOrgSlug !== undefined ? overrides.requestedOrgSlug : requestedOrgSlug;
    const page = renderForgeLoginPage({
      providerName: forge.displayName,
      providerKind: forge.kind,
      providerHost: forge.host,
      startHref: `/api/auth/login?${signInQuery(
        { start: "1" },
        { returnTo: effectiveReturnTo, requestedOrgSlug: effectiveOrgSlug },
      )}`,
      returnTo: effectiveReturnTo,
      devLocalLoginEnabled: isDevLocalLoginEnabled(env),
      error,
    });
    return withCookies(new Response(page.body, { status, headers: page.headers }), cookies);
  };

  const postLoginLocation = (orgSlug: string, path: string): string => {
    if (hostInfo.cookieDomain) {
      const targetOrigin = buildOrgOrigin(url, env, orgSlug);
      if (targetOrigin !== url.origin) {
        return `${targetOrigin}${path}`;
      }
    }
    return path;
  };

  // GET /api/auth/login — Forge OAuth Web Application Flow (with PKCE S256)
  if (pathname === "/api/auth/login" && method === "GET") {
    const error = url.searchParams.get("error");
    const forceStart = url.searchParams.get("start") === "1";

    // Always run OAuth redirect/callback on the canonical apex origin so one callback URL works across all org subdomains.
    if (url.origin !== canonicalOrigin) {
      const target = new URL("/api/auth/login", canonicalOrigin);
      target.search = url.search;
      if (requestedOrgSlug) target.searchParams.set("org", requestedOrgSlug);
      return redirect(target.toString());
    }

    if (
      (error ||
        url.searchParams.get("signedOut") === "1" ||
        isDevLocalLoginEnabled(env) ||
        forge.kind === "gitea") &&
      !forceStart
    ) {
      return loginPage(error);
    }

    try {
      const state = randomToken(24);
      const { codeVerifier, codeChallenge } = await generatePkcePair();
      const stateCookie = await sealOAuthStateCookie(
        env,
        {
          state,
          codeVerifier,
          returnTo,
          requestedOrgSlug,
        },
        secure,
        hostInfo.cookieDomain,
      );
      const authorizeUrl = forge.buildAuthorizeUrl({
        redirectUri: `${canonicalOrigin}/api/auth/callback`,
        state,
        codeChallenge,
      });
      return redirect(authorizeUrl, [stateCookie]);
    } catch (err) {
      return loginPage(errorMessage(err, `Failed to start ${forge.displayName} sign-in.`), 500);
    }
  }

  // GET /api/auth/callback — OAuth code exchange, org & team sync, session seal
  if (pathname === "/api/auth/callback" && method === "GET") {
    const clearStateCookies = clearOAuthStateCookie(secure, hostInfo.cookieDomain);
    const storedState = await readOAuthStateCookie(request, env);
    const stateOverrides = storedState
      ? {
          returnTo: sanitizeReturnTo(storedState.returnTo, url.origin),
          requestedOrgSlug: storedState.requestedOrgSlug,
        }
      : undefined;

    const oauthError = url.searchParams.get("error");
    if (oauthError) {
      const desc = url.searchParams.get("error_description") || oauthError;
      return loginPage(
        `${forge.displayName} sign-in failed: ${desc}`,
        400,
        clearStateCookies,
        stateOverrides,
      );
    }

    const code = url.searchParams.get("code")?.trim() || "";
    const state = url.searchParams.get("state")?.trim() || "";

    if (
      !code ||
      !state ||
      !storedState ||
      !(await timingSafeStringEqual(storedState.state, state))
    ) {
      return loginPage(
        "Sign-in session expired or state mismatch. Please try signing in again.",
        400,
        clearStateCookies,
        stateOverrides,
      );
    }

    try {
      const tokens = await forge.exchangeCode({
        code,
        redirectUri: `${canonicalOrigin}/api/auth/callback`,
        codeVerifier: storedState.codeVerifier,
      });
      const user = await forge.getCurrentUser(tokens.accessToken);
      const waitlistEntry = await userRegistryStub(env)
        .getWaitlistEntry(user.userId)
        .catch(() => null);
      const accessDecision = evaluateForgeAccess(env, {
        login: user.login,
        verifiedEmails: user.verifiedEmails,
        waitlistApproved: waitlistEntry?.status === "approved",
      });
      if (!accessDecision.allowed) {
        await userRegistryStub(env)
          .recordWaitlistSignup({
            userId: user.userId,
            provider: forge.kind,
            login: user.login,
            displayName: user.displayName,
            email: user.email,
            avatarUrl: user.avatarUrl,
          })
          .catch(() => {});
        return withCookies(
          renderWaitlistPage({
            providerName: forge.displayName,
            login: user.login,
            displayName: user.displayName,
            email: user.email,
          }),
          [...clearStateCookies, ...clearSessionCookies(secure, hostInfo.cookieDomain)],
        );
      }

      const profileStub = userProfileStub(env, user.userId);
      await Promise.all([
        profileStub.storeForgeOAuth({
          provider: forge.kind,
          login: user.login,
          tokens,
        }),
        profileStub.updateProfile({
          displayName: user.displayName,
          avatarUrl: user.avatarUrl,
          login: user.login,
          profileUrl: user.profileUrl,
          verifiedEmails: user.verifiedEmails,
        }),
      ]);

      const [{ orgs: syncedOrgs }, savedActiveOrgId] = await Promise.all([
        syncUserForgeOrgs({
          env,
          forge,
          user,
          accessToken: tokens.accessToken,
          accessDecision,
        }),
        profileStub.getActiveOrgId().catch(() => null),
      ]);

      const requested = storedState.requestedOrgSlug?.trim().toLowerCase() || null;
      const requestedMatch = requested
        ? syncedOrgs.find(
            ({ org, forgeOrg }) =>
              org.slug.toLowerCase() === requested ||
              forgeOrg.slug.toLowerCase() === requested ||
              forgeOrg.login.toLowerCase() === requested,
          )
        : undefined;
      const target = accessDecision.restrictToMappedOrgs
        ? (requestedMatch ?? syncedOrgs[0])
        : (requestedMatch ??
          (savedActiveOrgId
            ? syncedOrgs.find(({ org }) => org.orgId === savedActiveOrgId)
            : undefined) ??
          syncedOrgs.find(({ forgeOrg }) => !forgeOrg.isPersonal) ??
          syncedOrgs[0]);

      if (!target) {
        return loginPage(
          `Could not resolve a workspace for your ${forge.displayName} account.`,
          500,
          clearStateCookies,
          stateOverrides,
        );
      }

      await syncOrgDirectoryFromForge({
        env,
        forge,
        orgId: target.org.orgId,
        orgLogin: target.forgeOrg.login,
        isPersonal: target.forgeOrg.isPersonal,
        accessToken: tokens.accessToken,
        currentUser: user,
      }).catch(() => {});

      const { cookie } = await enterForgeOrg({
        env,
        user,
        forgeOrg: target.forgeOrg,
        org: target.org,
        secure,
        cookieDomain: hostInfo.cookieDomain,
      });

      await ensureDefaultCloudMachine(env, user.userId).catch(() => null);

      const finalReturnTo = sanitizeReturnTo(storedState.returnTo, url.origin);
      return redirect(postLoginLocation(target.org.slug, finalReturnTo), [
        ...clearStateCookies,
        cookie,
      ]);
    } catch (err) {
      return loginPage(
        errorMessage(err, `${forge.displayName} sign-in failed.`),
        502,
        clearStateCookies,
        stateOverrides,
      );
    }
  }

  // GET / POST /api/auth/logout — revoke Dockyard session and redirect to sign-in
  if (pathname === "/api/auth/logout" && (method === "GET" || method === "POST")) {
    if (!fromOwnPage(request, method === "GET")) return json({ error: "forbidden" }, 403);
    const current = await readSessionFromRequest(request, env, hostOrg).catch(() => null);
    if (current) await endDockyardSession(env, current);
    return redirect(
      `${canonicalOrigin}/api/auth/login?signedOut=1`,
      [
        ...clearSessionCookies(secure, hostInfo.cookieDomain),
        ...clearOAuthStateCookie(secure, hostInfo.cookieDomain),
      ],
      303,
    );
  }

  // Local development only: instant mock login with multi-org and mock Teams seeding
  if (pathname === "/api/auth/dev-login" && method === "POST") {
    if (!isDevLocalLoginEnabled(env)) {
      return json({ error: "Local dev login is disabled." }, 403);
    }
    const contentType = request.headers.get("Content-Type") ?? "";
    let login = "alice";
    let displayName = "Alice Dev";
    let devReturnTo = "/";
    let rawOrg = "";
    let rawRole = "admin";
    let rawTeams: unknown = "";
    if (contentType.includes("application/json")) {
      const body = (await request.json().catch(() => ({}))) as {
        login?: string;
        name?: string;
        org?: string;
        role?: string;
        teams?: string | ReadonlyArray<string>;
        returnTo?: string;
      };
      login = (body.login || "alice").trim().toLowerCase();
      displayName = (body.name || login).trim();
      rawOrg = (body.org || "").trim().toLowerCase();
      rawRole = (body.role || "admin").trim().toLowerCase();
      rawTeams = body.teams ?? "";
      devReturnTo = sanitizeReturnTo(body.returnTo, url.origin);
    } else {
      const form = await request.formData();
      login = String(form.get("login") || "alice")
        .trim()
        .toLowerCase();
      displayName = String(form.get("name") || login).trim();
      rawOrg = String(form.get("org") || "")
        .trim()
        .toLowerCase();
      rawRole = String(form.get("role") || "admin")
        .trim()
        .toLowerCase();
      rawTeams = String(form.get("teams") || "");
      devReturnTo = sanitizeReturnTo(String(form.get("returnTo") || "/"), url.origin);
    }

    const cleanLogin = login.replace(/[^a-z0-9_-]/g, "") || "dev";
    const cleanOrg = rawOrg.replace(/[^a-z0-9-]/g, "");
    const devRole: "admin" | "member" | "viewer" =
      rawRole === "admin" || rawRole === "member" || rawRole === "viewer"
        ? rawRole
        : rawRole === "developer"
          ? "member"
          : "admin";
    const isSharedDevOrg = cleanOrg.length > 0;
    const userId = `usr_dev_${cleanLogin}`;
    const orgId = isSharedDevOrg ? `org_dev_${cleanOrg}` : `org_dev_${cleanLogin}`;
    const orgName = isSharedDevOrg ? cleanOrg : cleanLogin;
    const preferredSlug = isSharedDevOrg ? cleanOrg : cleanLogin;
    const isPersonal = !isSharedDevOrg;

    const orgRecord = await orgRegistryStub(env).upsertOrgMapping({
      orgId,
      name: orgName,
      preferredSlug,
      isPersonal,
      ownerUserId: userId,
      claimStaleSlug: false,
    });
    primeOrgSlugCache(orgRecord);

    const org = orgStub(env, orgRecord.orgId);
    const urls = forge.buildOrgUrls(orgRecord.slug, isPersonal);
    await Promise.all([
      org.ensureOrg({
        orgId: orgRecord.orgId,
        slug: orgRecord.slug,
        name: orgRecord.name,
        isPersonal,
      }),
      org.setForgeMeta({
        provider: forge.kind,
        login: orgRecord.slug,
        htmlUrl: urls.orgUrl,
        lastSyncedAt: Date.now(),
      }),
    ]);

    const rolePerms = permissionsForRole(devRole);
    await org.upsertMember({
      userId,
      githubLogin: cleanLogin,
      displayName,
      avatarUrl: null,
      email: null,
      role: devRole,
      roles: [devRole],
      permissions: rolePerms,
      status: "active",
    });

    const parsedTeamSlugs = parseDevTeams(rawTeams);
    const teamSlugs =
      parsedTeamSlugs.length > 0 ? parsedTeamSlugs : isSharedDevOrg ? ["core", "platform"] : [];
    if (teamSlugs.length > 0) {
      const existingTeams = await org.listTeams().catch(() => []);
      const existingBySlug = new Map(existingTeams.map((t) => [t.slug.toLowerCase(), t]));
      const mergedTeams: ForgeTeam[] = [];
      const seenSlugs = new Set<string>();

      for (const existing of existingTeams) {
        const lower = existing.slug.toLowerCase();
        seenSlugs.add(lower);
        const memberUserIds = new Set(existing.memberUserIds);
        const memberLogins = new Set(existing.memberLogins);
        if (teamSlugs.includes(lower)) {
          memberUserIds.add(userId);
          memberLogins.add(cleanLogin);
        }
        mergedTeams.push({
          provider: forge.kind,
          externalId: existing.teamId,
          teamId: existing.teamId,
          orgId: orgRecord.orgId,
          slug: existing.slug,
          name: existing.name,
          description: existing.description,
          privacy: existing.privacy,
          permission: existing.permission,
          htmlUrl: existing.htmlUrl,
          memberCount: memberUserIds.size,
          repoCount: existing.repoCount,
          isMember: memberUserIds.has(userId),
          memberUserIds: [...memberUserIds],
          memberLogins: [...memberLogins],
        });
      }

      for (const slug of teamSlugs) {
        if (seenSlugs.has(slug) || existingBySlug.has(slug)) continue;
        const teamId = `dev_team_${orgRecord.slug}_${slug}`;
        const label = slug
          .split("-")
          .map((part) => (part ? part.charAt(0).toUpperCase() + part.slice(1) : ""))
          .join(" ");
        mergedTeams.push({
          provider: forge.kind,
          externalId: teamId,
          teamId,
          orgId: orgRecord.orgId,
          slug,
          name: label || slug,
          description: `${label || slug} team`,
          privacy: "closed",
          permission: "push",
          htmlUrl: `${urls.teamsUrl}/${encodeURIComponent(slug)}`,
          memberCount: 1,
          repoCount: 0,
          isMember: true,
          memberUserIds: [userId],
          memberLogins: [cleanLogin],
        });
      }

      await org.syncTeamsFromForge(mergedTeams);
    }

    const profileStub = userProfileStub(env, userId);
    await Promise.all([
      profileStub.updateProfile({
        displayName,
        login: cleanLogin,
        profileUrl: urls.orgUrl,
      }),
      profileStub.upsertCachedOrg({
        provider: forge.kind,
        externalId: orgRecord.orgId,
        orgId: orgRecord.orgId,
        slug: orgRecord.slug,
        login: orgRecord.slug,
        name: orgRecord.name,
        description: null,
        avatarUrl: null,
        htmlUrl: urls.orgUrl,
        isPersonal,
        role: devRole === "admin" ? "admin" : "member",
      }),
      profileStub.setActiveOrgId(orgRecord.orgId),
    ]);

    // Ensure the user's always-on CloudMachineDO exists so the D7 UI and desktop apps see it immediately.
    await ensureDefaultCloudMachine(env, userId).catch(() => null);

    const sessionId = `ses_${randomToken(12)}`;
    const { cookie } = await sealSessionCookie(
      env,
      {
        sessionId,
        userId,
        orgId: orgRecord.orgId,
        orgSlug: orgRecord.slug,
        orgName: orgRecord.name,
        role: devRole,
        roles: [devRole],
        permissions: rolePerms,
        githubLogin: cleanLogin,
        displayName,
        avatarUrl: null,
        email: null,
        authProvider: "dev",
      },
      secure,
      hostInfo.cookieDomain,
    );
    await profileStub.recordSessionOrg(sessionId, orgRecord.orgId).catch(() => {});

    const headers = new Headers();
    headers.append("Set-Cookie", cookie);
    headers.set("Location", postLoginLocation(orgRecord.slug, devReturnTo));
    return new Response(null, { status: 302, headers });
  }

  return null;
}
