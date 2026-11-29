import type { OrgRecord } from "../durable-objects/org-registry-do.ts";
import {
  orgMemberStub,
  orgRegistryStub,
  orgStub,
  userRegistryStub,
  workspaceHubStub,
  type AppEnv,
} from "../env.ts";
import { hubIdForUserOrg } from "../lib/sandbox-runner.ts";
import { renderGitHubLoginPage, renderSignupCodePage } from "../lib/auth-pages.ts";
import { randomToken, verifySignupCode } from "../lib/crypto.ts";
import {
  fetchGitHubUser,
  pollGitHubDeviceToken,
  resolveGitHubClientId,
  startGitHubDeviceFlow,
} from "../lib/github.ts";
import { buildOrgOrigin, parseRequestOrgHost, primeOrgSlugCache } from "../lib/org-host.ts";
import {
  clearPendingSignupCookies,
  clearSessionCookies,
  isSecureRequest,
  readPendingSignupCookie,
  readSessionFromRequest,
  sealPendingSignupCookie,
  sealSessionCookie,
} from "../lib/session.ts";

function json(data: unknown, status = 200, headers?: HeadersInit): Response {
  const h = new Headers(headers);
  h.set("Content-Type", "application/json; charset=utf-8");
  h.set("Cache-Control", "no-store");
  return new Response(JSON.stringify(data), { status, headers: h });
}

function sanitizeReturnTo(raw: string | null | undefined, origin: string): string {
  if (!raw || !raw.startsWith("/") || raw.startsWith("//") || raw.includes("\\")) return "/";
  if (/[\u0000-\u001f\u007f]/.test(raw)) return "/";
  try {
    const parsed = new URL(raw, origin);
    if (parsed.origin !== origin) return "/";
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return "/";
  }
}

function isDevLocalLoginEnabled(env: AppEnv): boolean {
  return env.DEV_ALLOW_LOCAL_LOGIN === "true" || env.DEV_ALLOW_LOCAL_LOGIN === "1";
}

/**
 * Provisions a newly approved user's personal org (if they don't already have one)
 * and seals their active session cookie.
 */
async function finalizeUserSession(params: {
  readonly env: AppEnv;
  readonly secure: boolean;
  readonly cookieDomain: string | null;
  readonly hostOrg?: OrgRecord | null | undefined;
  readonly githubUserId: number;
  readonly githubLogin: string;
  readonly displayName: string;
  readonly email: string | null;
  readonly avatarUrl: string | null;
  readonly githubAccessToken?: string | null;
  readonly githubRefreshToken?: string | null;
  readonly githubTokenExpiresAt?: number;
  readonly joinedOrg?: { readonly orgId: string; readonly role: "admin" | "member" } | null;
}): Promise<{
  readonly cookie: string;
  readonly orgId: string;
  readonly orgSlug: string;
  readonly userId: string;
}> {
  const userRegistry = userRegistryStub(params.env);
  const orgRegistry = orgRegistryStub(params.env);

  const user = await userRegistry.upsertGitHubUser({
    githubUserId: params.githubUserId,
    githubLogin: params.githubLogin,
    displayName: params.displayName,
    email: params.email,
    avatarUrl: params.avatarUrl,
    approveSignup: true,
  });

  let memberships = await userRegistry.listUserMemberships(user.userId);
  let createdPersonalOrgId: string | null = null;

  // Always ensure the user has a personal org
  if (memberships.length === 0) {
    const personalOrg = await orgRegistry.createOrg({
      name: params.githubLogin,
      slug: params.githubLogin,
      isPersonal: true,
      ownerUserId: user.userId,
    });
    createdPersonalOrgId = personalOrg.orgId;
    await orgStub(params.env, personalOrg.orgId).ensureOrg({
      orgId: personalOrg.orgId,
      slug: personalOrg.slug,
      name: personalOrg.name,
      isPersonal: true,
    });
    await orgStub(params.env, personalOrg.orgId).upsertMember({
      userId: user.userId,
      githubLogin: params.githubLogin,
      displayName: params.displayName,
      avatarUrl: params.avatarUrl,
      email: params.email,
      role: "admin",
    });
    await userRegistry.recordMembership({
      userId: user.userId,
      orgId: personalOrg.orgId,
      role: "admin",
    });
    await orgMemberStub(params.env, personalOrg.orgId, user.userId).markInitialized();
    memberships = await userRegistry.listUserMemberships(user.userId);
  }

  // If the user redeemed an org invite code during signup, add them to that org too
  if (params.joinedOrg) {
    await orgStub(params.env, params.joinedOrg.orgId).upsertMember({
      userId: user.userId,
      githubLogin: params.githubLogin,
      displayName: params.displayName,
      avatarUrl: params.avatarUrl,
      email: params.email,
      role: params.joinedOrg.role,
    });
    await userRegistry.recordMembership({
      userId: user.userId,
      orgId: params.joinedOrg.orgId,
      role: params.joinedOrg.role,
    });
    await orgMemberStub(params.env, params.joinedOrg.orgId, user.userId).markInitialized();
    memberships = await userRegistry.listUserMemberships(user.userId);
  }

  const targetOrgId =
    params.joinedOrg?.orgId ??
    (params.hostOrg && memberships.some((m) => m.orgId === params.hostOrg!.orgId)
      ? params.hostOrg.orgId
      : user.activeOrgId && memberships.some((m) => m.orgId === user.activeOrgId)
        ? user.activeOrgId
        : memberships[0]!.orgId);

  const activeMembership = memberships.find((m) => m.orgId === targetOrgId) ?? memberships[0]!;
  const orgRecord = await orgRegistry.getOrg(activeMembership.orgId);
  if (!orgRecord) {
    throw new Error("Active organization record missing.");
  }
  primeOrgSlugCache(orgRecord);

  if (params.githubAccessToken) {
    await orgMemberStub(params.env, orgRecord.orgId, user.userId).storeGitHubOAuth({
      githubLogin: params.githubLogin,
      accessToken: params.githubAccessToken,
      refreshToken: params.githubRefreshToken ?? null,
      expiresAt: params.githubTokenExpiresAt ?? 0,
      ...(createdPersonalOrgId === orgRecord.orgId || params.joinedOrg?.orgId === orgRecord.orgId
        ? {}
        : { legacyUserId: user.userId }),
    });
  }

  await userRegistry.setActiveOrg(user.userId, orgRecord.orgId);

  const { cookie } = await sealSessionCookie(
    params.env,
    {
      sessionId: `ses_${randomToken(12)}`,
      userId: user.userId,
      orgId: orgRecord.orgId,
      orgSlug: orgRecord.slug,
      orgName: orgRecord.name,
      role: activeMembership.role,
      githubLogin: params.githubLogin,
      displayName: params.displayName,
      avatarUrl: params.avatarUrl,
      email: params.email,
    },
    params.secure,
    params.cookieDomain,
  );

  return { cookie, orgId: orgRecord.orgId, orgSlug: orgRecord.slug, userId: user.userId };
}

export async function handleAuthRoutes(
  request: Request,
  env: AppEnv,
  hostOrg?: OrgRecord | null,
): Promise<Response | null> {
  const url = new URL(request.url);
  const { pathname } = url;
  const method = request.method.toUpperCase();
  const secure = isSecureRequest(request);
  const hostInfo = parseRequestOrgHost(url, env);
  const postLoginLocation = (orgSlug: string, returnTo: string): string => {
    if (hostInfo.cookieDomain) {
      const targetOrigin = buildOrgOrigin(url, env, orgSlug);
      if (targetOrigin !== url.origin) {
        return `${targetOrigin}${returnTo}`;
      }
    }
    return returnTo;
  };

  if (pathname === "/api/auth/login" && method === "GET") {
    const returnTo = sanitizeReturnTo(url.searchParams.get("returnTo"), url.origin);
    return renderGitHubLoginPage({
      returnTo,
      devLocalLoginEnabled: isDevLocalLoginEnabled(env),
      error: url.searchParams.get("error"),
    });
  }

  if (pathname === "/api/auth/logout" && (method === "GET" || method === "POST")) {
    const current = await readSessionFromRequest(request, env, hostOrg).catch(() => null);
    if (current) {
      await Promise.allSettled([
        orgStub(env, current.orgId).revokeSession(current.sessionId, current.userId),
        workspaceHubStub(env, hubIdForUserOrg(current.orgId, current.userId)).closeClientSessions(
          current.sessionId,
        ),
      ]);
    }
    const headers = new Headers();
    for (const c of clearSessionCookies(secure, hostInfo.cookieDomain)) {
      headers.append("Set-Cookie", c);
    }
    for (const c of clearPendingSignupCookies(secure, hostInfo.cookieDomain)) {
      headers.append("Set-Cookie", c);
    }
    headers.set("Location", "/api/auth/login");
    return new Response(null, { status: 302, headers });
  }

  // Start GitHub OAuth Device Flow using Hotbed's GitHub App client ID
  if (pathname === "/api/auth/github/device/start" && method === "POST") {
    try {
      const body = (await request.json().catch(() => ({}))) as { returnTo?: string };
      const returnTo = sanitizeReturnTo(body.returnTo, url.origin);
      const clientId = resolveGitHubClientId(env.GITHUB_CLIENT_ID);
      const challenge = await startGitHubDeviceFlow(clientId);
      const pending = await userRegistryStub(env).storePendingDeviceLogin({
        deviceCode: challenge.deviceCode,
        userCode: challenge.userCode,
        verificationUri: challenge.verificationUri,
        interval: challenge.interval,
        returnTo,
        expiresInSeconds: challenge.expiresIn,
      });
      return json({
        stateId: pending.stateId,
        userCode: pending.userCode,
        verificationUri: pending.verificationUri,
        interval: pending.interval,
      });
    } catch (err) {
      return json(
        { error: err instanceof Error ? err.message : "Failed to start GitHub login" },
        500,
      );
    }
  }

  // Poll GitHub OAuth Device Flow completion
  if (pathname === "/api/auth/github/device/poll" && method === "POST") {
    const body = (await request.json().catch(() => ({}))) as { stateId?: string };
    const stateId = body.stateId?.trim();
    if (!stateId) return json({ status: "error", error: "Missing stateId" }, 400);

    const userRegistry = userRegistryStub(env);
    const pending = await userRegistry.getPendingDeviceLogin(stateId);
    if (!pending) {
      return json({ status: "error", error: "Login session expired. Reload to try again." }, 410);
    }

    const clientId = resolveGitHubClientId(env.GITHUB_CLIENT_ID);
    const polled = await pollGitHubDeviceToken(clientId, pending.deviceCode);
    if (polled.status === "authorization_pending") {
      return json({ status: "pending", slowDown: false });
    }
    if (polled.status === "slow_down") {
      return json({ status: "pending", slowDown: true });
    }
    if (polled.status !== "authorized" || !polled.accessToken) {
      await userRegistry.deletePendingDeviceLogin(stateId);
      return json({ status: "error", error: polled.error ?? "GitHub authorization failed." }, 401);
    }

    await userRegistry.deletePendingDeviceLogin(stateId);
    const ghUser = await fetchGitHubUser(polled.accessToken);
    const now = Date.now();
    const tokenExpiresAt = polled.expiresIn ? now + polled.expiresIn * 1000 : 0;
    const existing = await userRegistry.getUserByGitHubId(ghUser.id);
    const signupGateRequired = Boolean(env.SIGNUP_CODE?.trim()) && !existing?.signupApproved;

    if (signupGateRequired) {
      const pendingCookie = await sealPendingSignupCookie(
        env,
        {
          githubUserId: ghUser.id,
          githubLogin: ghUser.login,
          displayName: ghUser.name || ghUser.login,
          email: ghUser.email,
          avatarUrl: ghUser.avatarUrl,
          githubAccessToken: polled.accessToken,
          githubRefreshToken: polled.refreshToken ?? null,
          githubTokenExpiresAt: tokenExpiresAt,
          returnTo: pending.returnTo,
        },
        secure,
        hostInfo.cookieDomain,
      );
      return json({ status: "signup_required", redirectTo: "/api/auth/signup-code" }, 200, {
        "Set-Cookie": pendingCookie,
      });
    }

    const { cookie, orgSlug } = await finalizeUserSession({
      env,
      secure,
      cookieDomain: hostInfo.cookieDomain,
      hostOrg,
      githubUserId: ghUser.id,
      githubLogin: ghUser.login,
      displayName: ghUser.name || ghUser.login,
      email: ghUser.email,
      avatarUrl: ghUser.avatarUrl,
      githubAccessToken: polled.accessToken,
      githubRefreshToken: polled.refreshToken ?? null,
      githubTokenExpiresAt: tokenExpiresAt,
    });
    return json(
      { status: "authenticated", redirectTo: postLoginLocation(orgSlug, pending.returnTo) },
      200,
      {
        "Set-Cookie": cookie,
      },
    );
  }

  // Signup / invite code gate for brand-new GitHub accounts
  if (pathname === "/api/auth/signup-code" && method === "GET") {
    const pending = await readPendingSignupCookie(request, env);
    if (!pending) {
      return Response.redirect(`${url.origin}/api/auth/login`, 302);
    }
    return renderSignupCodePage({ githubLogin: pending.githubLogin });
  }

  if (pathname === "/api/auth/signup-code" && method === "POST") {
    const pending = await readPendingSignupCookie(request, env);
    if (!pending) {
      return Response.redirect(`${url.origin}/api/auth/login`, 302);
    }
    const form = await request.formData();
    const submittedCode = String(form.get("code") ?? "").trim();

    // Accept either the global SIGNUP_CODE or a valid org invite code from OrgRegistryDO
    let joinedOrg: { readonly orgId: string; readonly role: "admin" | "member" } | null = null;
    const matchedGlobal = await verifySignupCode(submittedCode, env.SIGNUP_CODE);
    if (!matchedGlobal) {
      const redeemed = await orgRegistryStub(env).redeemInviteCode(submittedCode);
      if (!redeemed) {
        return renderSignupCodePage({
          githubLogin: pending.githubLogin,
          error: "Invalid or expired signup / invite code.",
          status: 403,
        });
      }
      joinedOrg = { orgId: redeemed.org.orgId, role: redeemed.role };
    }

    const { cookie, orgSlug } = await finalizeUserSession({
      env,
      secure,
      cookieDomain: hostInfo.cookieDomain,
      hostOrg,
      githubUserId: pending.githubUserId,
      githubLogin: pending.githubLogin,
      displayName: pending.displayName,
      email: pending.email,
      avatarUrl: pending.avatarUrl,
      githubAccessToken: pending.githubAccessToken,
      githubRefreshToken: pending.githubRefreshToken,
      githubTokenExpiresAt: pending.githubTokenExpiresAt,
      joinedOrg,
    });

    const headers = new Headers();
    for (const c of clearPendingSignupCookies(secure, hostInfo.cookieDomain)) {
      headers.append("Set-Cookie", c);
    }
    headers.append("Set-Cookie", cookie);
    headers.set("Location", postLoginLocation(orgSlug, pending.returnTo));
    return new Response(null, { status: 302, headers });
  }

  // Local development only: instant mock GitHub user login for fast local iteration & multi-user tests
  if (pathname === "/api/auth/dev-login" && method === "POST") {
    if (!isDevLocalLoginEnabled(env)) {
      return json({ error: "Local dev login is disabled." }, 403);
    }
    const contentType = request.headers.get("Content-Type") ?? "";
    let login = "alice";
    let displayName = "Alice Dev";
    let returnTo = "/";
    if (contentType.includes("application/json")) {
      const body = (await request.json().catch(() => ({}))) as {
        login?: string;
        name?: string;
        returnTo?: string;
      };
      login = (body.login || "alice").trim().toLowerCase();
      displayName = (body.name || login).trim();
      returnTo = sanitizeReturnTo(body.returnTo, url.origin);
    } else {
      const form = await request.formData();
      login = String(form.get("login") || "alice")
        .trim()
        .toLowerCase();
      displayName = String(form.get("name") || login).trim();
      returnTo = sanitizeReturnTo(String(form.get("returnTo") || "/"), url.origin);
    }

    // Deterministic synthetic GitHub user ID per local dev login
    let hash = 900_000;
    for (let i = 0; i < login.length; i++) {
      hash = (hash * 31 + login.charCodeAt(i)) & 0x7fffffff;
    }

    const { cookie, orgSlug } = await finalizeUserSession({
      env,
      secure,
      cookieDomain: hostInfo.cookieDomain,
      hostOrg,
      githubUserId: hash,
      githubLogin: login,
      displayName,
      email: `${login}@dockyard7.local`,
      avatarUrl: `https://github.com/${encodeURIComponent(login)}.png?size=64`,
    });

    const headers = new Headers();
    headers.append("Set-Cookie", cookie);
    headers.set("Location", postLoginLocation(orgSlug, returnTo));
    return new Response(null, { status: 302, headers });
  }

  return null;
}
