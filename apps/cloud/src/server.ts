import { DirectoryBackupGateway } from "@cloudflare/sandbox";
import { DurablePiThreadDO } from "./durable-objects/durable-pi-thread-do.ts";
import { MachineDO } from "./durable-objects/machine-do.ts";
import { OrgDO } from "./durable-objects/org-do.ts";
import { OrgMemberDO } from "./durable-objects/org-member-do.ts";
import { OrgRegistryDO } from "./durable-objects/org-registry-do.ts";
import { SandboxVmDO } from "./durable-objects/sandbox-vm-do.ts";
import { UserProfileDO } from "./durable-objects/user-profile-do.ts";
import { UserRegistryDO } from "./durable-objects/user-registry-do.ts";
import { WorkspaceHubDO } from "./durable-objects/workspace-hub-do.ts";
import { orgStub, userProfileStub, workspaceHubStub, type AppEnv } from "./env.ts";
import { handleAuthRoutes } from "./http/auth-routes.ts";
import { handleDockyardRoutes } from "./http/dockyard-routes.ts";
import { machineAccount, machineTransport } from "./http/machines.ts";
import { handleSandboxBrokerRoutes } from "./http/sandbox-broker-routes.ts";
import { handleT3HttpRoutes } from "./http/t3-http-routes.ts";
import { DOCKYARD_HEAD_INJECTION, handleDockyardThemeAsset } from "./lib/dockyard-theme.ts";
import {
  createForgeProvider,
  enterForgeOrg,
  isForgeAuthProvider,
  resolveUserForgeAccess,
  syncUserForgeOrgs,
} from "./lib/forge/index.ts";
import { emitLog, extractThreadIdFromPathname } from "./lib/observability.ts";
import { buildOrgOrigin, parseRequestOrgHost, resolveOrgBySlug } from "./lib/org-host.ts";
import { hubIdForOrg } from "./lib/sandbox-runner.ts";
import {
  SESSION_COOKIE_NAME,
  clearSessionCookies,
  isSecureRequest,
  parseCookies,
  readSessionFromRequest,
  requestCredential,
  sealSessionCookie,
  type CloudSession,
} from "./lib/session.ts";

export {
  DirectoryBackupGateway,
  DurablePiThreadDO,
  MachineDO,
  OrgDO,
  OrgMemberDO,
  OrgRegistryDO,
  SandboxVmDO,
  UserProfileDO,
  UserRegistryDO,
  WorkspaceHubDO,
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
  )
    return false;
  if (status >= 400) return true;
  if (isNav) return true;
  if (
    url.pathname === "/health" ||
    url.pathname === "/api/observability/v1/traces" ||
    url.pathname === "/_sandbox-broker/orchestrator/shell-sync" ||
    url.pathname.startsWith("/assets/") ||
    url.pathname.startsWith("/mobile/assets/") ||
    url.pathname.startsWith("/_dockyard/")
  ) {
    return false;
  }
  const method = request.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") return true;
  return (
    url.pathname.startsWith("/api/dockyard/") ||
    url.pathname.startsWith("/api/auth/") ||
    url.pathname.startsWith("/api/orchestration/threads/")
  );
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
        const threadId = extractThreadIdFromPathname(url.pathname);
        const level = status >= 500 ? "error" : status >= 400 ? "warn" : "info";
        const event =
          status >= 400
            ? "dockyard.http.error"
            : isNav
              ? "dockyard.http.nav"
              : "dockyard.http.request";
        const fields = {
          method: request.method,
          host: url.host,
          pathname: url.pathname,
          status,
          durationMs,
          orgId: activeSession?.orgId ?? null,
          orgSlug: activeSession?.orgSlug ?? resolvedOrgSlug,
          userId: activeSession?.userId ?? null,
          sessionId: activeSession?.sessionId ?? null,
          ...(threadId ? { threadId } : {}),
        };
        emitLog(level, event, fields);
        const shouldRecordInHub =
          Boolean(activeSession?.orgId && activeSession?.userId) &&
          url.pathname !== "/api/dockyard/diagnostics/activity" &&
          (status >= 400 ||
            isNav ||
            (request.method.toUpperCase() !== "GET" &&
              request.method.toUpperCase() !== "HEAD" &&
              request.method.toUpperCase() !== "OPTIONS" &&
              url.pathname.startsWith("/api/")));
        if (shouldRecordInHub && activeSession) {
          const hub = workspaceHubStub(env, hubIdForOrg(activeSession.orgId));
          const recordWork = hub
            .recordExternalActivity({
              level,
              event,
              ok: status < 400,
              threadId,
              durationMs,
              error: status >= 400 ? `HTTP ${status} ${request.method} ${url.pathname}` : null,
              detailJson: JSON.stringify({
                method: request.method,
                host: url.host,
                pathname: url.pathname,
                status,
              }),
            })
            .catch(() => {});
          if (ctx) {
            ctx.waitUntil(recordWork);
          }
        }
      }
      return res;
    };

    try {
      const machine = await machineTransport(request, env, url);
      if (machine) return machine;

      // 1. Health check
      if (url.pathname === "/health" && request.method === "GET") {
        return Response.json({ status: "ok", service: "dockyard7" });
      }

      // 2. Hotbed-style zero-disk-secret sandbox broker (`/_sandbox-broker/*`)
      const brokerRes = await handleSandboxBrokerRoutes(request, env);
      if (brokerRes) return finalize(brokerRes);

      // 3. Dockyard 7 static theme & SVG brand assets
      const themeRes = handleDockyardThemeAsset(request);
      if (themeRes) return themeRes;

      // 3b. Resolve per-org subdomain (`<org>.d7.semistrict.com` or `<org>.localhost`)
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

      // 4. Forge OAuth Web Flow login/callback, logout, and local dev quick-login
      const authRes = await handleAuthRoutes(request, env, hostOrg);
      if (authRes) return finalize(authRes);

      // 5. Verify session (DPoP / Bearer / WS ticket / browser cookie), bound to hostOrg on org subdomains
      let session = await readSessionFromRequest(request, env, hostOrg);
      const viaCookie = requestCredential(request).kind === "cookie";
      const hasBrowserCookie = Boolean(
        parseCookies(request.headers.get("Cookie"))[SESSION_COOKIE_NAME],
      );

      // 5a. Signed-in user visiting another org subdomain they belong to: seamlessly enter `hostOrg`.
      if (!session && hostOrg && viaCookie && hasBrowserCookie) {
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

      // 6. Dockyard 7 multi-org / teams / repo-picker / workstreams API (`/api/dockyard/*`)
      if (
        session &&
        isForgeAuthProvider(session.authProvider) &&
        session.sessionMethod === "browser-session-cookie"
      ) {
        const response = await machineAccount(request, env, session.userId);
        if (response) return finalize(response);
      }
      const dockyardRes = await handleDockyardRoutes(request, env, session, ctx);
      if (dockyardRes) return finalize(dockyardRes);

      // 7. T3 Code HTTP & WebSocket RPC protocol (`/.well-known/t3/environment`, `/api/auth/session`, `/api/orchestration/*`, `/api/projects`, `/ws`)
      const t3Res = await handleT3HttpRoutes(request, env, session, hostOrg, ctx);
      if (t3Res) return finalize(t3Res);

      // 8. Redirect unauthenticated HTML browser visits straight to Forge login
      if (!session && isNav) {
        const returnTo = encodeURIComponent(`${url.pathname}${url.search}`);
        return finalize(
          Response.redirect(`${url.origin}/api/auth/login?returnTo=${returnTo}`, 302),
        );
      }

      // 9. Serve the React Native Web mobile SPA at `/mobile` or the desktop web SPA from Cloudflare Static Assets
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
            isForgeAuthProvider(session?.authProvider) &&
            session?.sessionMethod === "browser-session-cookie"
          ) {
            const config = JSON.stringify({
              relayUrl: url.origin,
              accountId: session.userId,
            }).replaceAll("<", "\\u003c");
            html = html.replace(
              "</head>",
              () => `<script>window.__D7_RELAY__=${config};</script></head>`,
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
      return Response.json({ error: message }, { status: 500 });
    }
  },
};
