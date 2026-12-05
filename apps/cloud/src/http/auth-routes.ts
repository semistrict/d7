import type { OrgRecord } from "../durable-objects/org-registry-do.ts";
import {
  orgMemberStub,
  orgRegistryStub,
  orgStub,
  userProfileStub,
  workspaceHubStub,
  type AppEnv,
} from "../env.ts";
import { renderBouncerLoginPage, renderOrgOnboardingPage } from "../lib/auth-pages.ts";
import { BouncerError, type BouncerAuthResult, type BouncerUserOrgEntry } from "@bouncer/client";
import {
  DOCKYARD_BOUNCER_ROLES,
  createDockyardBouncerClient,
  formatPairwiseUserLabel,
  resolveBouncerIssuer,
  resolveBouncerOrigin,
  serveBouncerWellKnown,
} from "../lib/bouncer-config.ts";
import { randomToken } from "../lib/crypto.ts";
import {
  buildOrgOrigin,
  parseRequestOrgHost,
  primeOrgSlugCache,
  validateOrgDnsName,
} from "../lib/org-host.ts";
import { hubIdForUserOrg } from "../lib/sandbox-runner.ts";
import {
  clearOidcStateCookies,
  clearOnboardingCookies,
  clearSessionCookies,
  isSecureRequest,
  readOidcStateCookie,
  readOnboardingCookie,
  readSessionFromRequest,
  sealOidcStateCookie,
  sealOnboardingCookie,
  sealSessionCookie,
} from "../lib/session.ts";

function json(data: unknown, status = 200, headers?: HeadersInit): Response {
  const h = new Headers(headers);
  h.set("Content-Type", "application/json; charset=utf-8");
  h.set("Cache-Control", "no-store");
  return new Response(JSON.stringify(data), { status, headers: h });
}

export function sanitizeReturnTo(raw: string | null | undefined, origin: string): string {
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

function bouncerIssuerHost(env: AppEnv): string {
  try {
    return new URL(resolveBouncerIssuer(env)).host;
  } catch {
    return "bouncer.semistrict.com";
  }
}

/**
 * Syncs a list of Bouncer organizations into `OrgRegistryDO` (subdomain slug index)
 * and ensures each active org's `OrgDO` has the user's latest membership & RBAC claims.
 */
export async function syncBouncerOrgsForUser(params: {
  readonly env: AppEnv;
  readonly userId: string;
  readonly displayName: string;
  readonly githubLogin: string;
  readonly avatarUrl: string | null;
  readonly entries: ReadonlyArray<BouncerUserOrgEntry>;
}): Promise<Map<string, OrgRecord>> {
  const orgRegistry = orgRegistryStub(params.env);
  const byId = new Map<string, OrgRecord>();

  for (const entry of params.entries) {
    const bOrg = entry.organization;
    const isPersonal = Boolean(bOrg.metadata?.personal);
    const mapped = await orgRegistry.upsertOrgMapping({
      orgId: bOrg.id,
      name: bOrg.name,
      preferredSlug: bOrg.slug || bOrg.name,
      isPersonal,
      ownerUserId: params.userId,
      bouncerManaged: true,
    });
    primeOrgSlugCache(mapped);
    byId.set(bOrg.id, mapped);

    const org = orgStub(params.env, bOrg.id);
    await org.ensureOrg({
      orgId: mapped.orgId,
      slug: mapped.slug,
      name: mapped.name,
      isPersonal: mapped.isPersonal,
    });
    const roleSlugs = entry.membership.roles.map((r) => r.slug);
    await org.upsertMember({
      userId: params.userId,
      githubLogin: params.githubLogin,
      displayName: params.displayName,
      avatarUrl: params.avatarUrl,
      email: null,
      role: entry.membership.role.slug,
      roles: roleSlugs.length > 0 ? roleSlugs : [entry.membership.role.slug],
      permissions: entry.membership.permissions ?? [],
      status: entry.membership.status,
    });
  }

  return byId;
}

/** Resolves the user's active Bouncer org (or sends them to org onboarding if they have none), persists encrypted tokens, and seals the session cookie. */
async function finalizeBouncerLogin(params: {
  readonly env: AppEnv;
  readonly bouncerOrigin: string;
  readonly secure: boolean;
  readonly cookieDomain: string | null;
  readonly requestedOrgSlug: string | null;
  readonly returnTo: string;
  readonly initialAuth: BouncerAuthResult;
  readonly existingSessionId?: string;
}): Promise<
  | {
      readonly status: "authenticated";
      readonly cookie: string;
      readonly orgId: string;
      readonly orgSlug: string;
      readonly userId: string;
    }
  | {
      readonly status: "onboarding";
      readonly onboardingCookie: string;
      readonly userId: string;
    }
> {
  const bouncer = createDockyardBouncerClient({
    origin: params.bouncerOrigin,
    env: params.env,
  });

  let auth = params.initialAuth;
  const userId = auth.user.sub;
  const sessionId = params.existingSessionId ?? `ses_${randomToken(12)}`;

  const bouncerOrgs = await bouncer
    .listOrgs({ actSub: auth.user.sub })
    .catch(() => [] as BouncerUserOrgEntry[]);
  const activeEntries = bouncerOrgs.filter((entry) => entry.membership.status === "active");

  // No active Bouncer orgs yet: store Bouncer tokens and route the user to interactive org setup
  // rather than silently inventing a random `u-xxxxxxxx` org name.
  if (activeEntries.length === 0) {
    await userProfileStub(params.env, userId).storeBouncerSession({
      sessionId,
      accessToken: auth.accessToken,
      refreshToken: auth.refreshToken ?? null,
      expiresInSeconds: auth.expiresIn,
      origin: params.bouncerOrigin,
      user: auth.user,
    });
    const onboardingCookie = await sealOnboardingCookie(
      params.env,
      {
        sessionId,
        userId,
        bouncerOrigin: params.bouncerOrigin,
        returnTo: params.returnTo,
        requestedOrgSlug: params.requestedOrgSlug,
      },
      params.secure,
      params.cookieDomain,
    );
    return { status: "onboarding", onboardingCookie, userId };
  }

  // Sync all Bouncer orgs into our subdomain routing registry
  const baseLabel = formatPairwiseUserLabel(userId);
  const mappedById = await syncBouncerOrgsForUser({
    env: params.env,
    userId,
    displayName: baseLabel,
    githubLogin: "",
    avatarUrl: null,
    entries: bouncerOrgs,
  });

  // Determine the target org: prefer requested subdomain org if member, else JWT org_id, else first active org
  let targetOrgId: string | undefined;
  if (params.requestedOrgSlug) {
    const requested = params.requestedOrgSlug.toLowerCase();
    const match = activeEntries.find((entry) => {
      const mapped = mappedById.get(entry.organization.id);
      return (
        mapped?.slug.toLowerCase() === requested ||
        entry.organization.slug.toLowerCase() === requested
      );
    });
    if (match) {
      targetOrgId = match.organization.id;
    }
  }
  if (
    !targetOrgId &&
    auth.user.orgId &&
    activeEntries.some((e) => e.organization.id === auth.user.orgId)
  ) {
    targetOrgId = auth.user.orgId;
  }
  if (!targetOrgId) {
    targetOrgId = activeEntries[0]?.organization.id ?? auth.user.orgId;
  }
  if (!targetOrgId) {
    throw new Error("Could not resolve an active Bouncer organization for this account.");
  }

  // If the target org differs from the JWT's org_id, switch context via refresh-token org switching
  if (auth.user.orgId !== targetOrgId && auth.refreshToken) {
    auth = await bouncer.refresh({
      refreshToken: auth.refreshToken,
      organizationId: targetOrgId,
    });
  }

  let orgRecord = mappedById.get(targetOrgId);
  if (!orgRecord) {
    const fetchedOrg = await bouncer.getOrg(targetOrgId, { actSub: auth.user.sub });
    orgRecord = await orgRegistryStub(params.env).upsertOrgMapping({
      orgId: fetchedOrg.id,
      name: fetchedOrg.name,
      preferredSlug: fetchedOrg.slug || fetchedOrg.name,
      isPersonal: Boolean(fetchedOrg.metadata?.personal),
      ownerUserId: userId,
      bouncerManaged: true,
    });
    primeOrgSlugCache(orgRecord);
  }

  // Preserve any optionally connected GitHub handle for this (org, user)
  const linkedGitHub = await orgMemberStub(params.env, orgRecord.orgId, userId)
    .getFreshGitHubToken()
    .catch(() => null);
  const githubLogin = linkedGitHub?.githubLogin ?? "";
  const displayName = githubLogin ? `@${githubLogin}` : baseLabel;

  const org = orgStub(params.env, orgRecord.orgId);
  await org.ensureOrg({
    orgId: orgRecord.orgId,
    slug: orgRecord.slug,
    name: orgRecord.name,
    isPersonal: orgRecord.isPersonal,
  });
  await org.upsertMember({
    userId,
    githubLogin,
    displayName,
    avatarUrl: null,
    email: null,
    role: auth.user.role,
    roles: auth.user.roles,
    permissions: auth.user.permissions,
    status: "active",
  });
  await orgMemberStub(params.env, orgRecord.orgId, userId).markInitialized();

  await userProfileStub(params.env, userId).storeBouncerSession({
    sessionId,
    accessToken: auth.accessToken,
    refreshToken: auth.refreshToken ?? null,
    expiresInSeconds: auth.expiresIn,
    origin: params.bouncerOrigin,
    user: auth.user,
  });

  const { cookie } = await sealSessionCookie(
    params.env,
    {
      sessionId,
      userId,
      orgId: orgRecord.orgId,
      orgSlug: orgRecord.slug,
      orgName: orgRecord.name,
      role: auth.user.role,
      roles: auth.user.roles,
      permissions: auth.user.permissions,
      isAdmin: auth.user.isAdmin,
      githubLogin,
      displayName,
      avatarUrl: null,
      email: null,
      authProvider: "bouncer",
    },
    params.secure,
    params.cookieDomain,
  );

  return {
    status: "authenticated",
    cookie,
    orgId: orgRecord.orgId,
    orgSlug: orgRecord.slug,
    userId,
  };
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
  const bouncerOrigin = resolveBouncerOrigin(url, env);

  const postLoginLocation = (orgSlug: string, returnTo: string): string => {
    if (hostInfo.cookieDomain) {
      const targetOrigin = buildOrgOrigin(url, env, orgSlug);
      if (targetOrigin !== url.origin) {
        return `${targetOrigin}${returnTo}`;
      }
    }
    return returnTo;
  };

  const wellKnown = await serveBouncerWellKnown(request, env);
  if (wellKnown) return wellKnown;

  // GET /api/auth/login — initiate Bouncer OIDC PKCE S256 login (or render dev-login / error page)
  if (pathname === "/api/auth/login" && method === "GET") {
    const returnTo = sanitizeReturnTo(url.searchParams.get("returnTo"), url.origin);
    const requestedOrgSlug =
      url.searchParams.get("org")?.trim().toLowerCase() || hostOrg?.slug || null;
    const error = url.searchParams.get("error");
    const forceStart = url.searchParams.get("start") === "1";
    const promptLogin = url.searchParams.get("prompt") === "login";

    // Always initiate OIDC from the canonical apex origin so client_id and redirect_uri match
    // and the HttpOnly PKCE state cookie is guaranteed to arrive at /api/auth/callback.
    if (url.origin !== bouncerOrigin) {
      const target = new URL("/api/auth/login", bouncerOrigin);
      target.searchParams.set("returnTo", returnTo);
      if (requestedOrgSlug) target.searchParams.set("org", requestedOrgSlug);
      if (error) target.searchParams.set("error", error);
      if (forceStart) target.searchParams.set("start", "1");
      if (promptLogin) target.searchParams.set("prompt", "login");
      return Response.redirect(target.toString(), 302);
    }

    const devEnabled = isDevLocalLoginEnabled(env);
    if ((error || devEnabled) && !forceStart) {
      const startParams = new URLSearchParams({ start: "1", returnTo });
      if (requestedOrgSlug) startParams.set("org", requestedOrgSlug);
      if (promptLogin) startParams.set("prompt", "login");
      return renderBouncerLoginPage({
        returnTo,
        startHref: `/api/auth/login?${startParams.toString()}`,
        issuerHost: bouncerIssuerHost(env),
        devLocalLoginEnabled: devEnabled,
        error,
      });
    }

    const bouncer = createDockyardBouncerClient({ origin: bouncerOrigin, env });
    // Avoid passing organization_id to /authorize: pre-Bouncer slugs in OrgRegistryDO or orgs the
    // user has not joined yet cause Bouncer to hard-fail login. finalizeBouncerLogin switches to
    // requestedOrgSlug (or routes to org onboarding) after callback.
    const authz = await bouncer.createAuthorizationUrl(
      promptLogin ? { prompt: "login" as const } : {},
    );

    const stateCookie = await sealOidcStateCookie(
      env,
      {
        state: authz.state,
        codeVerifier: authz.codeVerifier,
        bouncerOrigin,
        returnTo,
        requestedOrgSlug,
      },
      secure,
      hostInfo.cookieDomain,
    );

    return new Response(null, {
      status: 302,
      headers: {
        Location: authz.url,
        "Set-Cookie": stateCookie,
        "Cache-Control": "no-store",
      },
    });
  }

  // GET /api/auth/callback — verify state, exchange PKCE code (signed client assertion), verify the ML-DSA-65 id_token
  if (pathname === "/api/auth/callback" && method === "GET") {
    const oauthError = url.searchParams.get("error");
    const oauthErrorDesc = url.searchParams.get("error_description");
    const saved = await readOidcStateCookie(request, env);

    const failWithLoginPage = (message: string): Response => {
      const returnTo = saved?.returnTo ?? "/";
      const startParams = new URLSearchParams({ start: "1", returnTo });
      if (saved?.requestedOrgSlug) startParams.set("org", saved.requestedOrgSlug);
      const page = renderBouncerLoginPage({
        returnTo,
        startHref: `/api/auth/login?${startParams.toString()}`,
        issuerHost: bouncerIssuerHost(env),
        devLocalLoginEnabled: isDevLocalLoginEnabled(env),
        error: message,
      });
      const headers = new Headers(page.headers);
      for (const c of clearOidcStateCookies(secure, hostInfo.cookieDomain)) {
        headers.append("Set-Cookie", c);
      }
      return new Response(page.body, { status: 400, headers });
    };

    if (oauthError) {
      return failWithLoginPage(oauthErrorDesc || `Sign-in failed (${oauthError}).`);
    }

    const code = url.searchParams.get("code")?.trim() ?? "";
    const state = url.searchParams.get("state")?.trim() ?? "";
    if (!saved || !state || state !== saved.state) {
      return failWithLoginPage("Invalid or expired sign-in state. Please try signing in again.");
    }
    if (!code) {
      return failWithLoginPage("Missing authorization code from Bouncer.");
    }

    try {
      const bouncer = createDockyardBouncerClient({
        origin: saved.bouncerOrigin,
        env,
      });
      const initialAuth = await bouncer.exchangeCode({
        code,
        codeVerifier: saved.codeVerifier,
      });
      const result = await finalizeBouncerLogin({
        env,
        bouncerOrigin: saved.bouncerOrigin,
        secure,
        cookieDomain: hostInfo.cookieDomain,
        requestedOrgSlug: saved.requestedOrgSlug,
        returnTo: saved.returnTo,
        initialAuth,
      });

      const headers = new Headers();
      for (const c of clearOidcStateCookies(secure, hostInfo.cookieDomain)) {
        headers.append("Set-Cookie", c);
      }
      headers.set("Cache-Control", "no-store");

      if (result.status === "onboarding") {
        headers.append("Set-Cookie", result.onboardingCookie);
        headers.set("Location", `${saved.bouncerOrigin}/api/auth/onboarding`);
        return new Response(null, { status: 302, headers });
      }

      for (const c of clearOnboardingCookies(secure, hostInfo.cookieDomain)) {
        headers.append("Set-Cookie", c);
      }
      headers.append("Set-Cookie", result.cookie);
      headers.set("Location", postLoginLocation(result.orgSlug, saved.returnTo));
      return new Response(null, { status: 302, headers });
    } catch (err) {
      const message =
        err instanceof BouncerError
          ? `${err.message} (${err.code})`
          : err instanceof Error
            ? err.message
            : "Bouncer sign-in failed.";
      return failWithLoginPage(message);
    }
  }

  // GET /api/auth/onboarding — interactive org creation for new Bouncer users with 0 orgs
  if (pathname === "/api/auth/onboarding" && method === "GET") {
    const pending = await readOnboardingCookie(request, env);
    if (!pending) {
      return Response.redirect(`${bouncerOrigin}/api/auth/login`, 302);
    }

    const fresh = await userProfileStub(env, pending.userId)
      .getFreshBouncerSession({ sessionId: pending.sessionId })
      .catch(() => null);
    if (!fresh) {
      return Response.redirect(`${bouncerOrigin}/api/auth/login`, 302);
    }

    const bouncer = createDockyardBouncerClient({ origin: pending.bouncerOrigin, env });
    if (url.searchParams.get("recheck") === "1") {
      const bouncerOrgs = await bouncer.listOrgs({ actSub: fresh.user.sub }).catch(() => []);
      const activeOrg = bouncerOrgs.find((entry) => entry.membership.status === "active");
      if (activeOrg) {
        const switched = await userProfileStub(env, pending.userId).getFreshBouncerSession({
          sessionId: pending.sessionId,
          organizationId: activeOrg.organization.id,
          forceRefresh: true,
        });
        if (switched) {
          const baseLabel = formatPairwiseUserLabel(pending.userId);
          const mappedById = await syncBouncerOrgsForUser({
            env,
            userId: pending.userId,
            displayName: baseLabel,
            githubLogin: "",
            avatarUrl: null,
            entries: bouncerOrgs,
          });
          const orgRecord = mappedById.get(activeOrg.organization.id)!;
          const { cookie } = await sealSessionCookie(
            env,
            {
              sessionId: pending.sessionId,
              userId: pending.userId,
              orgId: orgRecord.orgId,
              orgSlug: orgRecord.slug,
              orgName: orgRecord.name,
              role: switched.user.role,
              roles: switched.user.roles,
              permissions: switched.user.permissions,
              isAdmin: switched.user.isAdmin,
              githubLogin: "",
              displayName: baseLabel,
              avatarUrl: null,
              email: null,
              authProvider: "bouncer",
            },
            secure,
            hostInfo.cookieDomain,
          );
          const headers = new Headers();
          for (const c of clearOnboardingCookies(secure, hostInfo.cookieDomain)) {
            headers.append("Set-Cookie", c);
          }
          headers.append("Set-Cookie", cookie);
          headers.set("Location", postLoginLocation(orgRecord.slug, pending.returnTo));
          return new Response(null, { status: 302, headers });
        }
      }
      return renderOrgOnboardingPage({
        userLabel: formatPairwiseUserLabel(pending.userId),
        suggestedSlug: pending.requestedOrgSlug ?? "",
        baseDomain: hostInfo.baseDomain,
        error:
          "No organization membership found yet. Accept your invitation email or create an organization below.",
      });
    }

    let suggestedSlug = "";
    if (pending.requestedOrgSlug) {
      const check = validateOrgDnsName(pending.requestedOrgSlug);
      if (check.ok && (await orgRegistryStub(env).isSlugAvailable(check.slug))) {
        suggestedSlug = check.slug;
      }
    }

    return renderOrgOnboardingPage({
      userLabel: formatPairwiseUserLabel(pending.userId),
      suggestedSlug,
      baseDomain: hostInfo.baseDomain,
    });
  }

  // POST /api/auth/onboarding — create chosen Bouncer org (claiming unclaimed legacy slug if present)
  if (pathname === "/api/auth/onboarding" && method === "POST") {
    const pending = await readOnboardingCookie(request, env);
    if (!pending) {
      return Response.redirect(`${bouncerOrigin}/api/auth/login`, 302);
    }
    const form = await request.formData();
    const rawSlug = String(form.get("slug") ?? "")
      .trim()
      .toLowerCase();
    const rawDomains = String(form.get("domains") ?? "");
    const autoJoinDomains = form.get("autoJoinDomains") === "1";

    const validated = validateOrgDnsName(rawSlug);
    if (!validated.ok) {
      return renderOrgOnboardingPage({
        userLabel: formatPairwiseUserLabel(pending.userId),
        suggestedSlug: rawSlug,
        baseDomain: hostInfo.baseDomain,
        error: validated.error,
        status: 400,
      });
    }

    const slugFree = await orgRegistryStub(env).isSlugAvailable(validated.slug);
    if (!slugFree) {
      return renderOrgOnboardingPage({
        userLabel: formatPairwiseUserLabel(pending.userId),
        suggestedSlug: rawSlug,
        baseDomain: hostInfo.baseDomain,
        error: `Organization "${validated.slug}" already exists. Choose another name or ask an admin for an invite.`,
        status: 409,
      });
    }

    const fresh = await userProfileStub(env, pending.userId)
      .getFreshBouncerSession({ sessionId: pending.sessionId })
      .catch(() => null);
    if (!fresh) {
      return Response.redirect(`${bouncerOrigin}/api/auth/login`, 302);
    }

    try {
      const bouncer = createDockyardBouncerClient({ origin: pending.bouncerOrigin, env });
      const domains = rawDomains
        .split(/[,\s]+/)
        .map((d) => d.trim().toLowerCase())
        .filter(Boolean);
      const created = await bouncer.createOrg(
        {
          name: validated.slug,
          slug: validated.slug,
          ...(domains.length > 0 ? { domains } : {}),
          ...(autoJoinDomains ? { auto_join_domains: true } : {}),
        },
        { actSub: fresh.user.sub },
      );

      const orgRecord = await orgRegistryStub(env).upsertOrgMapping({
        orgId: created.id,
        name: created.name,
        preferredSlug: validated.slug,
        isPersonal: false,
        ownerUserId: pending.userId,
        bouncerManaged: true,
        claimLegacySlug: true,
      });
      primeOrgSlugCache(orgRecord);

      const switched = await userProfileStub(env, pending.userId).getFreshBouncerSession({
        sessionId: pending.sessionId,
        organizationId: created.id,
        forceRefresh: true,
      });
      const verifiedUser = switched?.user ?? {
        sub: pending.userId,
        role: "admin",
        roles: ["admin"],
        permissions: DOCKYARD_BOUNCER_ROLES.admin ?? [],
        isAdmin: true,
        orgId: created.id,
        orgName: created.name,
      };

      const baseLabel = formatPairwiseUserLabel(pending.userId);
      const org = orgStub(env, orgRecord.orgId);
      await org.ensureOrg({
        orgId: orgRecord.orgId,
        slug: orgRecord.slug,
        name: orgRecord.name,
        isPersonal: false,
      });
      await org.upsertMember({
        userId: pending.userId,
        githubLogin: "",
        displayName: baseLabel,
        avatarUrl: null,
        email: null,
        role: verifiedUser.role,
        roles: verifiedUser.roles,
        permissions: verifiedUser.permissions,
        status: "active",
      });
      await orgMemberStub(env, orgRecord.orgId, pending.userId).markInitialized();

      const { cookie } = await sealSessionCookie(
        env,
        {
          sessionId: pending.sessionId,
          userId: pending.userId,
          orgId: orgRecord.orgId,
          orgSlug: orgRecord.slug,
          orgName: orgRecord.name,
          role: verifiedUser.role,
          roles: verifiedUser.roles,
          permissions: verifiedUser.permissions,
          isAdmin: verifiedUser.isAdmin,
          githubLogin: "",
          displayName: baseLabel,
          avatarUrl: null,
          email: null,
          authProvider: "bouncer",
        },
        secure,
        hostInfo.cookieDomain,
      );

      const headers = new Headers();
      for (const c of clearOnboardingCookies(secure, hostInfo.cookieDomain)) {
        headers.append("Set-Cookie", c);
      }
      headers.append("Set-Cookie", cookie);
      headers.set("Location", postLoginLocation(orgRecord.slug, pending.returnTo));
      return new Response(null, { status: 302, headers });
    } catch (err) {
      return renderOrgOnboardingPage({
        userLabel: formatPairwiseUserLabel(pending.userId),
        suggestedSlug: rawSlug,
        baseDomain: hostInfo.baseDomain,
        error: err instanceof Error ? err.message : "Could not create organization.",
        status: 400,
      });
    }
  }

  // GET / POST /api/auth/logout — revoke Bouncer tokens + local session
  if (pathname === "/api/auth/logout" && (method === "GET" || method === "POST")) {
    const current = await readSessionFromRequest(request, env, hostOrg).catch(() => null);
    const pendingOnboarding = !current
      ? await readOnboardingCookie(request, env).catch(() => null)
      : null;
    if (current) {
      await Promise.allSettled([
        userProfileStub(env, current.userId).revokeBouncerSession(current.sessionId),
        orgStub(env, current.orgId).revokeSession(current.sessionId, current.userId),
        workspaceHubStub(env, hubIdForUserOrg(current.orgId, current.userId)).closeClientSessions(
          current.sessionId,
        ),
      ]);
    } else if (pendingOnboarding) {
      await userProfileStub(env, pendingOnboarding.userId)
        .revokeBouncerSession(pendingOnboarding.sessionId)
        .catch(() => {});
    }
    const headers = new Headers();
    for (const c of clearSessionCookies(secure, hostInfo.cookieDomain)) {
      headers.append("Set-Cookie", c);
    }
    for (const c of clearOidcStateCookies(secure, hostInfo.cookieDomain)) {
      headers.append("Set-Cookie", c);
    }
    for (const c of clearOnboardingCookies(secure, hostInfo.cookieDomain)) {
      headers.append("Set-Cookie", c);
    }
    headers.set("Location", "/api/auth/login");
    return new Response(null, { status: 302, headers });
  }

  // Local development only: instant mock login for fast offline iteration & multi-user tests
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

    const cleanLogin = login.replace(/[^a-z0-9_-]/g, "") || "dev";
    const userId = `usr_dev_${cleanLogin}`;
    const orgId = `org_dev_${cleanLogin}`;
    const orgRecord = await orgRegistryStub(env).upsertOrgMapping({
      orgId,
      name: cleanLogin,
      preferredSlug: cleanLogin,
      isPersonal: true,
      ownerUserId: userId,
      bouncerManaged: false,
    });
    primeOrgSlugCache(orgRecord);

    const org = orgStub(env, orgRecord.orgId);
    await org.ensureOrg({
      orgId: orgRecord.orgId,
      slug: orgRecord.slug,
      name: orgRecord.name,
      isPersonal: true,
    });
    const adminPerms = DOCKYARD_BOUNCER_ROLES.admin ?? [];
    await org.upsertMember({
      userId,
      githubLogin: cleanLogin,
      displayName,
      avatarUrl: null,
      email: null,
      role: "admin",
      roles: ["admin"],
      permissions: adminPerms,
      status: "active",
    });
    await orgMemberStub(env, orgRecord.orgId, userId).markInitialized();

    const { cookie } = await sealSessionCookie(
      env,
      {
        sessionId: `ses_${randomToken(12)}`,
        userId,
        orgId: orgRecord.orgId,
        orgSlug: orgRecord.slug,
        orgName: orgRecord.name,
        role: "admin",
        roles: ["admin"],
        permissions: adminPerms,
        isAdmin: true,
        githubLogin: cleanLogin,
        displayName,
        avatarUrl: null,
        email: null,
        authProvider: "dev",
      },
      secure,
      hostInfo.cookieDomain,
    );

    const headers = new Headers();
    headers.append("Set-Cookie", cookie);
    headers.set("Location", postLoginLocation(orgRecord.slug, returnTo));
    return new Response(null, { status: 302, headers });
  }

  return null;
}
