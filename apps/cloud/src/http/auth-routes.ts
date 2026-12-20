import type { OrgRecord } from "../durable-objects/org-registry-do.ts";
import { orgMemberStub, orgRegistryStub, orgStub, workspaceHubStub, type AppEnv } from "../env.ts";
import { renderBouncerLoginPage, renderOrgOnboardingPage } from "../lib/auth-pages.ts";
import { BouncerError, type BouncerClient, type BouncerUser } from "@bouncer/client";
import {
  BOUNCER_ROUTES_PATH,
  DOCKYARD_BOUNCER_ROLES,
  createDockyardBouncerClient,
  formatPairwiseUserLabel,
  resolveBouncerIssuer,
  resolveBouncerOrigin,
  serveBouncerRoutes,
} from "../lib/bouncer-config.ts";
import { enterBouncerOrg, syncBouncerOrgs, type ActiveBouncerOrg } from "../lib/bouncer-orgs.ts";
import { randomToken } from "../lib/crypto.ts";
import {
  buildOrgOrigin,
  parseRequestOrgHost,
  primeOrgSlugCache,
  validateOrgDnsName,
} from "../lib/org-host.ts";
import { fromOwnPage, sanitizeReturnTo } from "../lib/auth-request.ts";
import { hubIdForOrg } from "../lib/sandbox-runner.ts";
import {
  clearSessionCookies,
  isSecureRequest,
  readSessionFromRequest,
  sealSessionCookie,
  type CloudSession,
} from "../lib/session.ts";

/** A signed-in SDK session: Dockyard keys its own session on the SDK's stable `sessionId`. */
interface BouncerSignedIn {
  readonly bouncer: BouncerClient;
  readonly user: BouncerUser;
  readonly sessionId: string;
}

/** Bouncer's `return_to` after sign-in: Dockyard picks the org and opens its own session here. */
const LANDING_PATH = "/api/auth/landing";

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

/** Revokes a Dockyard session in its org and closes its open hub connections. */
export async function endDockyardSession(env: AppEnv, session: CloudSession): Promise<void> {
  await Promise.allSettled([
    orgStub(env, session.orgId).revokeSession(session.sessionId, session.userId),
    workspaceHubStub(env, hubIdForOrg(session.orgId)).closeClientSessions({
      userId: session.userId,
      sessionId: session.sessionId,
    }),
  ]);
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

function errorMessage(err: unknown, fallback: string): string {
  if (err instanceof BouncerError) return `${err.message} (${err.code})`;
  return err instanceof Error ? err.message : fallback;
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

  // `/.well-known/bouncer.json` and the SDK's sign-in, callback, session and logout routes
  const bouncerRes = await serveBouncerRoutes(request, env);
  if (bouncerRes) return bouncerRes;

  const returnTo = sanitizeReturnTo(url.searchParams.get("returnTo"), url.origin);
  const requestedOrgSlug =
    url.searchParams.get("org")?.trim().toLowerCase() || hostOrg?.slug || null;
  /** `returnTo` and the requested org, carried across Dockyard's sign-in pages. */
  const signInQuery = (extra: Record<string, string> = {}): string => {
    const params = new URLSearchParams({ ...extra, returnTo });
    if (requestedOrgSlug) params.set("org", requestedOrgSlug);
    return params.toString();
  };

  const loginPage = (error: string | null, status = 200): Response => {
    const page = renderBouncerLoginPage({
      returnTo,
      startHref: `/api/auth/login?${signInQuery({ start: "1" })}`,
      issuerHost: bouncerIssuerHost(env),
      devLocalLoginEnabled: isDevLocalLoginEnabled(env),
      error,
    });
    return new Response(page.body, { status, headers: page.headers });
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

  /**
   * Runs `handle` for the signed-in Bouncer user, or `signedOut`, and passes the SDK's refreshed
   * (or cleared) session cookie on with whatever response comes back.
   */
  const withBouncerSession = async (
    handle: (signedIn: BouncerSignedIn) => Promise<Response>,
    signedOut: () => Response,
  ): Promise<Response> => {
    const bouncer = createDockyardBouncerClient(url, env);
    const { user, sessionId, setCookie } = await bouncer.getSession(request);
    // The SDK may have just rotated the refresh token: its cookie must reach the browser even
    // when the handler fails.
    const res = await (async () =>
      user && sessionId ? handle({ bouncer, user, sessionId }) : signedOut())().catch(
      (err: unknown) => loginPage(errorMessage(err, "Sign-in failed."), 502),
    );
    return withCookies(res, setCookie);
  };

  /** Opens Dockyard's session in the requested org (else the first), or sends the user to onboarding. */
  const openDockyardSession = async (
    { user, sessionId }: BouncerSignedIn,
    active: ReadonlyArray<ActiveBouncerOrg>,
  ): Promise<Response> => {
    const target =
      active.find(
        ({ org, entry }) =>
          org.slug === requestedOrgSlug || entry.organization.slug === requestedOrgSlug,
      ) ?? active[0];
    if (!target) {
      return redirect(`/api/auth/onboarding?${signInQuery()}`);
    }
    const { cookie } = await enterBouncerOrg({
      env,
      userId: user.sub,
      username: user.username ?? null,
      name: user.name ?? null,
      sessionId,
      target,
      secure,
      cookieDomain: hostInfo.cookieDomain,
    });
    return redirect(postLoginLocation(target.org.slug, returnTo), [cookie]);
  };

  const onboardingPage = (
    user: Pick<BouncerUser, "sub" | "username" | "name">,
    suggestedSlug: string,
    error?: string,
    status?: number,
  ): Response =>
    renderOrgOnboardingPage({
      userLabel: user.username?.trim() || user.name?.trim() || formatPairwiseUserLabel(user.sub),
      suggestedSlug,
      baseDomain: hostInfo.baseDomain,
      query: signInQuery(),
      ...(error ? { error } : {}),
      ...(status ? { status } : {}),
    });

  // GET /api/auth/login — Dockyard's sign-in page (dev login / errors), then the SDK's Bouncer login
  if (pathname === "/api/auth/login" && method === "GET") {
    const error = url.searchParams.get("error");
    const forceStart = url.searchParams.get("start") === "1";
    const promptLogin = url.searchParams.get("prompt") === "login";

    // Sign-in always runs on the apex origin, Bouncer's client_id and redirect_uri.
    if (url.origin !== bouncerOrigin) {
      const target = new URL("/api/auth/login", bouncerOrigin);
      target.search = url.search;
      if (requestedOrgSlug) target.searchParams.set("org", requestedOrgSlug);
      return redirect(target.toString());
    }

    if ((error || isDevLocalLoginEnabled(env)) && !forceStart) {
      return loginPage(error);
    }

    const login = new URLSearchParams({ return_to: `${LANDING_PATH}?${signInQuery()}` });
    if (promptLogin) login.set("prompt", "login");
    return redirect(`${BOUNCER_ROUTES_PATH}/login?${login.toString()}`);
  }

  // GET /api/auth/landing — after Bouncer sign-in: sync the user's orgs and open Dockyard's session
  if (pathname === LANDING_PATH && method === "GET") {
    const bouncerError = url.searchParams.get("bouncer_error");
    if (bouncerError) return loginPage(`Sign-in failed (${bouncerError}).`, 400);
    return withBouncerSession(
      async (signedIn) => {
        try {
          const { active } = await syncBouncerOrgs({
            env,
            bouncer: signedIn.bouncer,
            userId: signedIn.user.sub,
          });
          return await openDockyardSession(signedIn, active);
        } catch (err) {
          return loginPage(errorMessage(err, "Could not load your organizations."), 502);
        }
      },
      () => loginPage("Sign-in did not complete. Please try again.", 400),
    );
  }

  // GET /api/auth/onboarding — org creation for a signed-in Bouncer user with no organization
  if (pathname === "/api/auth/onboarding" && method === "GET") {
    return withBouncerSession(
      async (signedIn) => {
        if (url.searchParams.get("recheck") === "1") {
          const { active } = await syncBouncerOrgs({
            env,
            bouncer: signedIn.bouncer,
            userId: signedIn.user.sub,
          });
          if (active.length > 0) return openDockyardSession(signedIn, active);
          return onboardingPage(
            signedIn.user,
            requestedOrgSlug ?? "",
            "No organization membership found yet. Accept your invitation email or create an organization below.",
          );
        }
        let suggestedSlug = "";
        if (requestedOrgSlug) {
          const check = validateOrgDnsName(requestedOrgSlug);
          if (check.ok && (await orgRegistryStub(env).isSlugAvailable(check.slug))) {
            suggestedSlug = check.slug;
          }
        }
        return onboardingPage(signedIn.user, suggestedSlug);
      },
      () => redirect(`/api/auth/login?${signInQuery()}`),
    );
  }

  // POST /api/auth/onboarding — create the chosen Bouncer org (claiming an unclaimed legacy slug) and enter it
  if (pathname === "/api/auth/onboarding" && method === "POST") {
    if (!fromOwnPage(request, false)) return json({ error: "forbidden" }, 403);
    return withBouncerSession(
      async (signedIn) => {
        const userId = signedIn.user.sub;
        const form = await request.formData();
        const rawSlug = String(form.get("slug") ?? "")
          .trim()
          .toLowerCase();
        const domains = String(form.get("domains") ?? "")
          .split(/[,\s]+/)
          .map((d) => d.trim().toLowerCase())
          .filter(Boolean);
        const autoJoinDomains = form.get("autoJoinDomains") === "1";

        const validated = validateOrgDnsName(rawSlug);
        if (!validated.ok) return onboardingPage(signedIn.user, rawSlug, validated.error, 400);
        if (!(await orgRegistryStub(env).isSlugAvailable(validated.slug))) {
          return onboardingPage(
            signedIn.user,
            rawSlug,
            `Organization "${validated.slug}" already exists. Choose another name or ask an admin for an invite.`,
            409,
          );
        }

        try {
          const created = await signedIn.bouncer.createOrg(
            {
              name: validated.slug,
              slug: validated.slug,
              ...(domains.length > 0 ? { domains } : {}),
              ...(autoJoinDomains ? { auto_join_domains: true } : {}),
            },
            { actSub: userId },
          );
          primeOrgSlugCache(
            await orgRegistryStub(env).upsertOrgMapping({
              orgId: created.id,
              name: created.name,
              preferredSlug: validated.slug,
              isPersonal: false,
              ownerUserId: userId,
              bouncerManaged: true,
              claimLegacySlug: true,
            }),
          );
          const { active } = await syncBouncerOrgs({ env, bouncer: signedIn.bouncer, userId });
          return await openDockyardSession(
            signedIn,
            active.filter(({ org }) => org.orgId === created.id),
          );
        } catch (err) {
          return onboardingPage(
            signedIn.user,
            rawSlug,
            errorMessage(err, "Could not create organization."),
            400,
          );
        }
      },
      () => redirect(`/api/auth/login?${signInQuery()}`, [], 303),
    );
  }

  // GET / POST /api/auth/logout — end Dockyard's session, then the SDK revokes Bouncer's
  if (pathname === "/api/auth/logout" && (method === "GET" || method === "POST")) {
    if (!fromOwnPage(request, method === "GET")) return json({ error: "forbidden" }, 403);
    const current = await readSessionFromRequest(request, env, hostOrg).catch(() => null);
    if (current) await endDockyardSession(env, current);
    const next =
      current?.authProvider === "dev" ? "/api/auth/login" : `${BOUNCER_ROUTES_PATH}/logout`;
    return redirect(next, clearSessionCookies(secure, hostInfo.cookieDomain), 303);
  }

  // Local development only: instant mock login for fast offline iteration & multi-user tests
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
    if (contentType.includes("application/json")) {
      const body = (await request.json().catch(() => ({}))) as {
        login?: string;
        name?: string;
        org?: string;
        role?: string;
        returnTo?: string;
      };
      login = (body.login || "alice").trim().toLowerCase();
      displayName = (body.name || login).trim();
      rawOrg = (body.org || "").trim().toLowerCase();
      rawRole = (body.role || "admin").trim().toLowerCase();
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
      devReturnTo = sanitizeReturnTo(String(form.get("returnTo") || "/"), url.origin);
    }

    const cleanLogin = login.replace(/[^a-z0-9_-]/g, "") || "dev";
    const cleanOrg = rawOrg.replace(/[^a-z0-9-]/g, "");
    const devRole: "admin" | "developer" | "member" | "viewer" =
      rawRole === "admin" || rawRole === "developer" || rawRole === "member" || rawRole === "viewer"
        ? rawRole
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
      bouncerManaged: false,
    });
    primeOrgSlugCache(orgRecord);

    const org = orgStub(env, orgRecord.orgId);
    await org.ensureOrg({
      orgId: orgRecord.orgId,
      slug: orgRecord.slug,
      name: orgRecord.name,
      isPersonal,
    });
    const rolePerms = DOCKYARD_BOUNCER_ROLES[devRole] ?? [];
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
    await orgMemberStub(env, orgRecord.orgId, userId).markInitialized();

    const { cookie } = await sealSessionCookie(
      env,
      {
        sessionId: `ses_${randomToken(12)}`,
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

    const headers = new Headers();
    headers.append("Set-Cookie", cookie);
    headers.set("Location", postLoginLocation(orgRecord.slug, devReturnTo));
    return new Response(null, { status: 302, headers });
  }

  return null;
}
