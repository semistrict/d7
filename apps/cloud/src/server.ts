import { CloudMachineDO } from "./durable-objects/cloud-machine-entry.ts";
import { HostDO } from "./durable-objects/host-do.ts";
import { IntegrationDO } from "./durable-objects/integration-do.ts";
import { integrationApi } from "./http/integration-api.ts";
import { MachineDO } from "./durable-objects/machine-do.ts";
import { OrgDO } from "./durable-objects/org-do.ts";
import { OrgRegistryDO } from "./durable-objects/org-registry-do.ts";
import { ShellDO } from "./durable-objects/shell-do.ts";
import { ThreadDO } from "./durable-objects/thread-do.ts";
import { UserProfileDO } from "./durable-objects/user-profile-do.ts";
import { UserRegistryDO } from "./durable-objects/user-registry-do.ts";
import { orgStub, userProfileStub, type AppEnv } from "./env.ts";
import { handleAuthRoutes } from "./http/auth-routes.ts";
import { handleDockyardRoutes } from "./http/dockyard-routes.ts";
import { handleHostRunnerApiRoutes, handleHostRunnerTransport } from "./http/host-runner-routes.ts";
import { authenticateMachineSession, machineAccount, machineTransport } from "./http/machines.ts";
import {
  DOCKYARD_HEAD_INJECTION,
  handleDockyardThemeAsset,
  resolvePublicIconAssetPath,
} from "./lib/dockyard-theme.ts";
import { FLAMINGO_JWKS_PATH, flamingoJwks } from "./lib/flamingo-identity.ts";
import {
  createForgeProvider,
  enterForgeOrg,
  isForgeAuthProvider,
  resolveUserForgeAccess,
  syncUserForgeOrgs,
} from "./lib/forge/index.ts";
import { emitLog } from "./lib/observability.ts";
import { buildOrgOrigin, parseRequestOrgHost, resolveOrgBySlug } from "./lib/org-host.ts";
import {
  SESSION_COOKIE_NAME,
  clearSessionCookies,
  isSecureRequest,
  parseCookies,
  readSessionFromRequest,
  sealSessionCookie,
  type CloudSession,
} from "./lib/session.ts";

export {
  CloudMachineDO,
  HostDO,
  IntegrationDO,
  MachineDO,
  OrgDO,
  OrgRegistryDO,
  ShellDO,
  ThreadDO,
  UserProfileDO,
  UserRegistryDO,
};

function injectDockyardHead(html: string): string {
  let out = html.replace(/<title>[^<]*<\/title>/, "<title>Dockyard 7</title>");
  if (!out.includes("__DOCKYARD_CLOUD__")) {
    out = out.replace("</head>", `${DOCKYARD_HEAD_INJECTION}\n</head>`);
  }
  return out;
}

function isSpaHtmlNavigation(request: Request, url: URL): boolean {
  if (request.method !== "GET") return false;
  const accept = request.headers.get("Accept") ?? "";
  if (!accept.includes("text/html")) return false;
  return (
    !url.pathname.startsWith("/api/") &&
    !url.pathname.startsWith("/ws") &&
    !url.pathname.startsWith("/_dockyard/") &&
    !url.pathname.startsWith("/.well-known/") &&
    !url.pathname.startsWith("/assets/") &&
    !url.pathname.startsWith("/mobile/assets/")
  );
}

function shouldLogHttpRequest(request: Request, url: URL, status: number, isNav: boolean): boolean {
  if (
    [
      "/api/dockyard/history",
      "/api/dockyard/preferences",
      "/api/dockyard/relay-session",
      "/api/dockyard/machines",
    ].includes(url.pathname)
  ) {
    return false;
  }
  if (status >= 400) return true;
  if (isNav) return true;
  if (
    url.pathname === "/health" ||
    url.pathname.startsWith("/assets/") ||
    url.pathname.startsWith("/mobile/assets/") ||
    url.pathname.startsWith("/_dockyard/")
  ) {
    return false;
  }
  const method = request.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") return true;
  return url.pathname.startsWith("/api/dockyard/") || url.pathname.startsWith("/api/auth/");
}

export default {
  async fetch(request: Request, env: AppEnv, ctx?: ExecutionContext): Promise<Response> {
    const startedAt = performance.now();
    const url = new URL(request.url);
    const isNav = isSpaHtmlNavigation(request, url);
    let activeSession: CloudSession | null = null;
    let resolvedOrgSlug: string | null = null;
    const pendingSetCookies: string[] = [];

    const finalize = (res: Response): Response => {
      if (pendingSetCookies.length > 0 && res.status !== 101) {
        // The handler's own cookies go last so an explicit org switch or sign-out wins over
        // the session entered on the way in.
        const headers = new Headers();
        for (const cookie of pendingSetCookies) headers.append("Set-Cookie", cookie);
        for (const [name, value] of res.headers) {
          if (name !== "set-cookie") headers.append(name, value);
        }
        for (const cookie of res.headers.getSetCookie()) headers.append("Set-Cookie", cookie);
        res = new Response(res.body, {
          status: res.status,
          statusText: res.statusText,
          headers,
        });
      }
      const status = res.status;
      if (shouldLogHttpRequest(request, url, status, isNav)) {
        const durationMs = Math.round(performance.now() - startedAt);
        const level = status >= 500 ? "error" : status >= 400 ? "warn" : "info";
        const event =
          status >= 400
            ? "dockyard.http.error"
            : isNav
              ? "dockyard.http.nav"
              : "dockyard.http.request";
        emitLog(level, event, {
          method: request.method,
          host: url.host,
          pathname: url.pathname,
          status,
          durationMs,
          orgId: activeSession?.orgId ?? null,
          orgSlug: activeSession?.orgSlug ?? resolvedOrgSlug,
          userId: activeSession?.userId ?? null,
          sessionId: activeSession?.sessionId ?? null,
        });
      }
      return res;
    };

    try {
      const machine = await machineTransport(request, env, url);
      if (machine) return machine;
      const hostRunner = await handleHostRunnerTransport(request, env, url);
      if (hostRunner) return hostRunner;

      // 1. Health check
      if (url.pathname === "/health" && request.method === "GET") {
        return Response.json({ status: "ok", service: "dockyard7" });
      }

      if (url.pathname === FLAMINGO_JWKS_PATH && request.method === "GET") {
        return Response.json(await flamingoJwks(env.SESSION_SECRET), {
          headers: { "Cache-Control": "public, max-age=300" },
        });
      }

      // 2. Dockyard 7 static theme, SVG brand assets, and raster app icons (always public for iOS/PWA)
      const themeRes = handleDockyardThemeAsset(request);
      if (themeRes) return themeRes;
      if (env.ASSETS && (request.method === "GET" || request.method === "HEAD")) {
        const publicIconPath = resolvePublicIconAssetPath(url.pathname);
        if (publicIconPath) {
          const iconRequest =
            publicIconPath === url.pathname
              ? request
              : new Request(new URL(publicIconPath, url.origin), {
                  method: request.method,
                  headers: request.headers,
                });
          return env.ASSETS.fetch(iconRequest);
        }
      }

      // 3. Resolve per-org subdomain (`<org>.d7.semistrict.com` or `<org>.localhost`)
      const hostInfo = parseRequestOrgHost(url, env);
      resolvedOrgSlug = hostInfo.orgSlug ?? null;
      const hostOrg =
        hostInfo.kind === "org" && hostInfo.orgSlug
          ? await resolveOrgBySlug(env, hostInfo.orgSlug)
          : null;
      if (hostInfo.kind === "org" && !hostOrg) {
        if (isNav) {
          return finalize(
            new Response(
              `<!doctype html><meta charset="utf-8"><title>Organization not found · dockyard 7</title><body style="font-family:system-ui;background:#0a0e1a;color:#e5e7eb;display:grid;place-items:center;min-height:100vh;margin:0"><div style="text-align:center"><h2>Organization not found</h2><p>No Dockyard 7 organization matches <code>${hostInfo.orgSlug}</code>.</p><p><a href="${hostInfo.baseOrigin}" style="color:#60a5fa">Return to dockyard 7</a></p></div></body>`,
              { status: 404, headers: { "Content-Type": "text/html; charset=utf-8" } },
            ),
          );
        }
        return finalize(
          Response.json(
            { error: `Organization "${hostInfo.orgSlug}" not found.` },
            { status: 404 },
          ),
        );
      }

      if (url.pathname.startsWith("/api/v1/")) {
        return finalize(await integrationApi(request, env, hostInfo, hostOrg));
      }

      // 4. Forge OAuth Web Flow login/callback, logout, and local dev quick-login
      const authRes = await handleAuthRoutes(request, env, hostOrg);
      if (authRes) return finalize(authRes);

      // 5. Verify browser session cookie, bound to hostOrg on org subdomains
      let session = await readSessionFromRequest(request, env, hostOrg);
      if (session && isNav && hostOrg && session.sessionMethod === "browser-session-cookie") {
        const profileStub = userProfileStub(env, session.userId);
        const cookieNeedsReseal = Boolean(
          session.cookieOrgId && session.cookieOrgId !== hostOrg.orgId,
        );
        const activeOrgSynced = await profileStub
          .setActiveOrgId(hostOrg.orgId)
          .then(() => true)
          .catch(() => false);
        if (cookieNeedsReseal && activeOrgSynced) {
          const [entered] = await Promise.all([
            sealSessionCookie(
              env,
              {
                ...session,
                orgId: hostOrg.orgId,
                orgSlug: hostOrg.slug,
                orgName: hostOrg.name,
              },
              isSecureRequest(request),
              hostInfo.cookieDomain,
            ),
            typeof profileStub.recordSessionOrg === "function"
              ? profileStub.recordSessionOrg(session.sessionId, hostOrg.orgId).catch(() => {})
              : Promise.resolve(),
          ]);
          pendingSetCookies.push(entered.cookie);
          session = {
            ...entered.session,
            sessionMethod: "browser-session-cookie",
            cookieOrgId: hostOrg.orgId,
          };
        }
      }
      if (
        !session &&
        url.pathname.startsWith("/api/dockyard/") &&
        request.headers.get("Authorization")?.startsWith("D7-Machine ")
      ) {
        session = await authenticateMachineSession(request, env);
      }
      const hasBrowserCookie = Boolean(
        parseCookies(request.headers.get("Cookie"))[SESSION_COOKIE_NAME],
      );

      // 5a. Signed-in user visiting another org subdomain they belong to: seamlessly enter `hostOrg`.
      if (!session && hostOrg && hasBrowserCookie) {
        const previous = await readSessionFromRequest(request, env, null);
        if (previous && previous.orgId !== hostOrg.orgId) {
          const profileStub = userProfileStub(env, previous.userId);
          if (isForgeAuthProvider(previous.authProvider)) {
            const [cachedOrgs, storedVerifiedEmails] = await Promise.all([
              profileStub.listCachedOrgs().catch(() => []),
              profileStub.getVerifiedEmails().catch(() => []),
            ]);
            const cachedDecision = await resolveUserForgeAccess(env, {
              userId: previous.userId,
              login: previous.githubLogin,
              verifiedEmails: storedVerifiedEmails,
            });
            const allowedMappedSet = cachedDecision.restrictToMappedOrgs
              ? new Set(cachedDecision.mappedOrgLogins.map((l) => l.toLowerCase()))
              : null;
            let matchedForgeOrg = cachedDecision.allowed
              ? (cachedOrgs.find(
                  (o) =>
                    o.orgId === hostOrg.orgId &&
                    (!allowedMappedSet ||
                      (!o.isPersonal && allowedMappedSet.has(o.login.toLowerCase()))),
                ) ?? null)
              : null;

            if (!matchedForgeOrg) {
              const token = await profileStub.getFreshForgeToken().catch(() => null);
              if (token) {
                const forge = createForgeProvider(env, { kind: token.provider });
                const currentUser = await forge.getCurrentUser(token.accessToken).catch(() => null);
                if (currentUser) {
                  let verifiedEmails = currentUser.verifiedEmails;
                  if (verifiedEmails.length > 0) {
                    await profileStub.setVerifiedEmails(verifiedEmails).catch(() => {});
                  } else {
                    verifiedEmails = storedVerifiedEmails;
                  }
                  const accessDecision = await resolveUserForgeAccess(env, {
                    userId: currentUser.userId,
                    login: currentUser.login,
                    verifiedEmails,
                  });
                  if (accessDecision.allowed) {
                    let liveSyncSucceeded = false;
                    const synced = await syncUserForgeOrgs({
                      env,
                      forge,
                      user: currentUser,
                      accessToken: token.accessToken,
                      accessDecision,
                    })
                      .then((res) => {
                        liveSyncSucceeded = true;
                        return res;
                      })
                      .catch(() => null);
                    matchedForgeOrg =
                      synced?.orgs.find(({ org }) => org.orgId === hostOrg.orgId)?.forgeOrg ?? null;
                    if (liveSyncSucceeded && !matchedForgeOrg) {
                      await orgStub(env, hostOrg.orgId)
                        .setMemberStatus(previous.userId, "removed")
                        .catch(() => {});
                    }
                  }
                }
              }
            }

            if (matchedForgeOrg) {
              const entered = await enterForgeOrg({
                env,
                user: {
                  userId: previous.userId,
                  login: previous.githubLogin,
                  displayName: previous.displayName,
                  avatarUrl: previous.avatarUrl,
                  email: previous.email,
                },
                forgeOrg: matchedForgeOrg,
                org: hostOrg,
                sessionId: previous.sessionId,
                secure: isSecureRequest(request),
                cookieDomain: hostInfo.cookieDomain,
              });
              pendingSetCookies.push(entered.cookie);
              session = { ...entered.session, sessionMethod: "browser-session-cookie" };
            }
          } else {
            // Local dev-login fallback only; Forge accounts never fall back to stale OrgDO rows.
            const isLocalMember = await orgStub(env, hostOrg.orgId)
              .isActiveMember(previous.userId)
              .catch(() => false);
            if (isLocalMember) {
              const access = await orgStub(env, hostOrg.orgId).validateActiveSession({
                sessionId: previous.sessionId,
                userId: previous.userId,
              });
              if (access.valid) {
                const entered = await sealSessionCookie(
                  env,
                  {
                    ...previous,
                    orgId: hostOrg.orgId,
                    orgSlug: hostOrg.slug,
                    orgName: hostOrg.name,
                    role: access.role,
                    roles: access.roles,
                    permissions: access.permissions,
                  },
                  isSecureRequest(request),
                  hostInfo.cookieDomain,
                );
                pendingSetCookies.push(entered.cookie);
                session = { ...entered.session, sessionMethod: "browser-session-cookie" };
              }
            }
          }
        }
      }
      activeSession = session;

      // 5b. Redirect authenticated browser visits on apex (`d7.semistrict.com`) to `<org>.d7.semistrict.com`,
      // verifying the org slug still exists so stale org cookies never trap users in a 404 loop.
      if (
        hostInfo.kind === "apex" &&
        hostInfo.cookieDomain &&
        session &&
        session.sessionMethod === "browser-session-cookie" &&
        isNav
      ) {
        const secure = isSecureRequest(request);
        let targetOrg = await resolveOrgBySlug(env, session.orgSlug);
        if (!targetOrg && isForgeAuthProvider(session.authProvider)) {
          const profileStub = userProfileStub(env, session.userId);
          const token = await profileStub.getFreshForgeToken().catch(() => null);
          if (token) {
            const forge = createForgeProvider(env, { kind: token.provider });
            const currentUser = await forge.getCurrentUser(token.accessToken).catch(() => null);
            if (currentUser) {
              let verifiedEmails = currentUser.verifiedEmails;
              if (verifiedEmails.length > 0) {
                await profileStub.setVerifiedEmails(verifiedEmails).catch(() => {});
              } else {
                verifiedEmails = await profileStub.getVerifiedEmails().catch(() => []);
              }
              const accessDecision = await resolveUserForgeAccess(env, {
                userId: currentUser.userId,
                login: currentUser.login,
                verifiedEmails,
              });
              if (accessDecision.allowed) {
                const { orgs } = await syncUserForgeOrgs({
                  env,
                  forge,
                  user: currentUser,
                  accessToken: token.accessToken,
                  accessDecision,
                }).catch(() => ({ orgs: [] }));
                const fallback = accessDecision.restrictToMappedOrgs
                  ? orgs[0]
                  : (orgs.find(({ forgeOrg }) => !forgeOrg.isPersonal) ?? orgs[0]);
                if (fallback) {
                  const entered = await enterForgeOrg({
                    env,
                    user: currentUser,
                    forgeOrg: fallback.forgeOrg,
                    org: fallback.org,
                    sessionId: session.sessionId,
                    secure,
                    cookieDomain: hostInfo.cookieDomain,
                  });
                  pendingSetCookies.push(entered.cookie);
                  targetOrg = fallback.org;
                }
              }
            }
          }
        }

        if (!targetOrg) {
          pendingSetCookies.push(...clearSessionCookies(secure, hostInfo.cookieDomain));
          const returnTo = encodeURIComponent(`${url.pathname}${url.search}`);
          return finalize(
            Response.redirect(`${url.origin}/api/auth/login?returnTo=${returnTo}`, 302),
          );
        }

        const targetOrigin = buildOrgOrigin(url, env, targetOrg.slug);
        if (targetOrigin !== url.origin) {
          return finalize(Response.redirect(`${targetOrigin}${url.pathname}${url.search}`, 302));
        }
      }

      // 6. Dockyard 7 machine relay account endpoints & org/team API (`/api/dockyard/*`)
      const allowLocalDevMachines =
        session?.authProvider === "dev" &&
        (env.DEV_ALLOW_LOCAL_LOGIN === "true" || env.DEV_ALLOW_LOCAL_LOGIN === "1");
      if (
        session &&
        (isForgeAuthProvider(session.authProvider) || allowLocalDevMachines) &&
        session.sessionMethod === "browser-session-cookie"
      ) {
        const response = await machineAccount(request, env, session.userId);
        if (response) return finalize(response);
      }
      const hostRunnerApiRes = await handleHostRunnerApiRoutes(request, env, session);
      if (hostRunnerApiRes) return finalize(hostRunnerApiRes);
      const dockyardRes = await handleDockyardRoutes(request, env, session, ctx);
      if (dockyardRes) return finalize(dockyardRes);

      // 7. Redirect unauthenticated HTML browser visits straight to Forge login
      if (!session && isNav) {
        const returnTo = encodeURIComponent(`${url.pathname}${url.search}`);
        return finalize(
          Response.redirect(`${url.origin}/api/auth/login?returnTo=${returnTo}`, 302),
        );
      }

      // 8. Serve the React Native Web mobile SPA at `/mobile` or the web SPA from Cloudflare Static Assets
      if (env.ASSETS) {
        const isMobileRoute = url.pathname === "/mobile" || url.pathname.startsWith("/mobile/");
        const lastSegment = url.pathname.slice(url.pathname.lastIndexOf("/") + 1);
        const isMobileStaticFile =
          url.pathname.startsWith("/mobile/assets/") ||
          (isMobileRoute && url.pathname !== "/mobile" && /\.[a-z0-9]+$/i.test(lastSegment));
        const assetRequest =
          isMobileRoute && !isMobileStaticFile
            ? new Request(new URL("/mobile/index.html", url.origin), {
                method: request.method,
                headers: request.headers,
              })
            : request;
        const assetRes = await env.ASSETS.fetch(assetRequest);
        const contentType = assetRes.headers.get("Content-Type") ?? "";
        if (contentType.includes("text/html")) {
          let html = injectDockyardHead(await assetRes.text());
          if (
            (isForgeAuthProvider(session?.authProvider) || allowLocalDevMachines) &&
            session?.sessionMethod === "browser-session-cookie"
          ) {
            const config = JSON.stringify({
              relayUrl: url.origin,
              accountId: session.userId,
            }).replaceAll("<", "\\u003c");
            html = html.replace(
              /<head\b[^>]*>/i,
              (head) => `${head}<script>window.__D7_RELAY__=${config};</script>`,
            );
          }
          const headers = new Headers(assetRes.headers);
          headers.delete("Content-Length");
          headers.delete("ETag");
          headers.set("Cache-Control", "private, no-store");
          return finalize(
            new Response(html, {
              status: assetRes.status,
              statusText: assetRes.statusText,
              headers,
            }),
          );
        }
        return finalize(assetRes);
      }

      return finalize(new Response("Not Found", { status: 404 }));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const stack = err instanceof Error ? err.stack : undefined;
      emitLog("error", "dockyard.http.exception", {
        method: request.method,
        host: url.host,
        pathname: url.pathname,
        durationMs: Math.round(performance.now() - startedAt),
        orgId: activeSession?.orgId ?? null,
        orgSlug: activeSession?.orgSlug ?? resolvedOrgSlug,
        userId: activeSession?.userId ?? null,
        error: message,
        ...(stack ? { stack } : {}),
      });
      if (url.pathname.startsWith("/api/v1/")) {
        return finalize(Response.json({ error: "Service unavailable" }, { status: 503 }));
      }
      return Response.json({ error: message }, { status: 500 });
    }
  },
};
