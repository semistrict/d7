import { DirectoryBackupGateway } from "@cloudflare/sandbox";
import { DurablePiThreadDO } from "./durable-objects/durable-pi-thread-do.ts";
import { OrgDO } from "./durable-objects/org-do.ts";
import { OrgMemberDO } from "./durable-objects/org-member-do.ts";
import { OrgRegistryDO } from "./durable-objects/org-registry-do.ts";
import { SandboxVmDO } from "./durable-objects/sandbox-vm-do.ts";
import { UserProfileDO } from "./durable-objects/user-profile-do.ts";
import { UserRegistryDO } from "./durable-objects/user-registry-do.ts";
import { WorkspaceHubDO } from "./durable-objects/workspace-hub-do.ts";
import { orgStub, workspaceHubStub, type AppEnv } from "./env.ts";
import { endDockyardSession, handleAuthRoutes } from "./http/auth-routes.ts";
import { machineTransport, machineAccount } from "./http/machines.ts";
import { MachineDO } from "./durable-objects/machine-do.ts";
import { handleDockyardRoutes } from "./http/dockyard-routes.ts";
import { handleSandboxBrokerRoutes } from "./http/sandbox-broker-routes.ts";
import { handleT3HttpRoutes } from "./http/t3-http-routes.ts";
import { DOCKYARD_HEAD_INJECTION, handleDockyardThemeAsset } from "./lib/dockyard-theme.ts";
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
  type CloudSession,
} from "./lib/session.ts";
import { createDockyardBouncerClient } from "./lib/bouncer-config.ts";
import { enterBouncerOrg, syncBouncerOrgs } from "./lib/bouncer-orgs.ts";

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

function isWebSocketUpgrade(request: Request): boolean {
  return request.headers.get("Upgrade")?.toLowerCase() === "websocket";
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
        // the session entered or refreshed on the way in.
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

      // 4. Bouncer OIDC login/callback, logout, and local dev quick-login
      const authRes = await handleAuthRoutes(request, env, hostOrg);
      if (authRes) return finalize(authRes);

      // 5. Verify session (DPoP / Bearer / WS ticket / browser cookie), bound to hostOrg on org subdomains
      let session = await readSessionFromRequest(request, env, hostOrg);
      const viaCookie = requestCredential(request).kind === "cookie";
      const cookieSession = viaCookie ? session : null;
      const hasBrowserCookie = Boolean(
        parseCookies(request.headers.get("Cookie"))[SESSION_COOKIE_NAME],
      );
      const upgrade = isWebSocketUpgrade(request);

      // A Bouncer browser session lives only as long as the SDK session it was opened in (same
      // user, same SDK `sessionId`), which the SDK refreshes and Bouncer can end every few
      // minutes. Only the SDK cookie is read here: an `Authorization` header on the same request
      // (e.g. on /mcp) may carry some other session. `null` means Bouncer was unreachable.
      const bouncerSession =
        viaCookie && hasBrowserCookie && (session ? session.authProvider === "bouncer" : true)
          ? await createDockyardBouncerClient(url, env)
              .getSession(
                new Request(url, { headers: { Cookie: request.headers.get("Cookie") ?? "" } }),
                // A WebSocket upgrade cannot set cookies, so it never refreshes.
                upgrade ? { refresh: false } : {},
              )
              .then((result) => {
                pendingSetCookies.push(...result.setCookie);
                return result;
              })
              .catch((err: unknown) => {
                emitLog("warn", "dockyard.bouncer.session_unavailable", { error: String(err) });
                return null;
              })
          : null;
      if (cookieSession?.authProvider === "bouncer") {
        const live =
          bouncerSession?.user?.sub === cookieSession.userId &&
          bouncerSession.sessionId === cookieSession.sessionId;
        if (!live) {
          session = null;
          // A refreshing read that does not return this SDK session is final: Bouncer ended it,
          // the SDK cookie is gone, or another session replaced it. Revoke the Dockyard session
          // and cut its open hub connections, which authenticated once at upgrade. Not on a
          // no-refresh upgrade read, whose claims may merely have aged out of a live session.
          if (bouncerSession && (bouncerSession.user || bouncerSession.ended || !upgrade)) {
            const ending = endDockyardSession(env, cookieSession);
            if (ctx) ctx.waitUntil(ending);
          }
        }
      }

      // 5a. A Bouncer user on an org subdomain Dockyard has not seen them join yet (e.g. right after
      // accepting an invitation): sync their Bouncer orgs and enter this one in the same session.
      const bouncerUser = bouncerSession?.user;
      if (!session && hostOrg && bouncerUser && bouncerSession.sessionId) {
        const previous = await readSessionFromRequest(request, env, null);
        if (
          previous?.authProvider === "bouncer" &&
          previous.userId === bouncerUser.sub &&
          previous.sessionId === bouncerSession.sessionId
        ) {
          const { active } = await syncBouncerOrgs({
            env,
            bouncer: createDockyardBouncerClient(url, env),
            userId: bouncerUser.sub,
          });
          const target = active.find(({ org }) => org.orgId === hostOrg.orgId);
          const access = target
            ? await orgStub(env, hostOrg.orgId).validateActiveSession({
                sessionId: previous.sessionId,
                userId: bouncerUser.sub,
              })
            : null;
          if (target && access?.valid) {
            const entered = await enterBouncerOrg({
              env,
              userId: bouncerUser.sub,
              username: bouncerUser.username ?? null,
              name: bouncerUser.name ?? null,
              sessionId: previous.sessionId,
              target,
              secure: isSecureRequest(request),
              cookieDomain: hostInfo.cookieDomain,
            });
            pendingSetCookies.push(entered.cookie);
            session = { ...entered.session, sessionMethod: "browser-session-cookie" };
          }
        }
      }
      activeSession = session;

      // 5b. Redirect authenticated browser visits on apex (`d7.semistrict.com`) to `<org>.d7.semistrict.com`,
      // verifying the org slug still exists so stale/deleted org cookies never trap users in a 404 loop.
      if (
        hostInfo.kind === "apex" &&
        hostInfo.cookieDomain &&
        session &&
        session.sessionMethod === "browser-session-cookie" &&
        isNav
      ) {
        const secure = isSecureRequest(request);
        let targetOrg = await resolveOrgBySlug(env, session.orgSlug);
        if (!targetOrg && session.authProvider === "bouncer") {
          const { active } = await syncBouncerOrgs({
            env,
            bouncer: createDockyardBouncerClient(url, env),
            userId: session.userId,
          }).catch(() => ({ active: [] }));
          const target = active[0];
          if (target) {
            const entered = await enterBouncerOrg({
              env,
              userId: session.userId,
              name: session.displayName,
              sessionId: session.sessionId,
              target,
              secure,
              cookieDomain: hostInfo.cookieDomain,
            });
            pendingSetCookies.push(entered.cookie);
            targetOrg = target.org;
          }
        }

        if (!targetOrg) {
          pendingSetCookies.push(...clearSessionCookies(secure, hostInfo.cookieDomain));
          return finalize(Response.redirect(`${url.origin}/api/auth/login`, 302));
        }

        const targetOrigin = buildOrgOrigin(url, env, targetOrg.slug);
        if (targetOrigin !== url.origin) {
          return finalize(Response.redirect(`${targetOrigin}${url.pathname}${url.search}`, 302));
        }
      }

      // 6. Dockyard 7 multi-org / repo-picker / read-only sharing API (`/api/dockyard/*`)
      if (
        session &&
        session.authProvider === "bouncer" &&
        session.sessionMethod === "browser-session-cookie"
      ) {
        const response = await machineAccount(request, env, session.userId);
        if (response) return finalize(response);
      }
      const dockyardRes = await handleDockyardRoutes(request, env, session);
      if (dockyardRes) return finalize(dockyardRes);

      // 7. T3 Code HTTP & WebSocket RPC protocol (`/.well-known/t3/environment`, `/api/auth/session`, `/api/orchestration/*`, `/api/projects`, `/ws`)
      const t3Res = await handleT3HttpRoutes(request, env, session, hostOrg, ctx);
      if (t3Res) return finalize(t3Res);

      // 8. Redirect unauthenticated HTML browser visits straight to Bouncer login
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
            session?.authProvider === "bouncer" &&
            session.sessionMethod === "browser-session-cookie"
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
