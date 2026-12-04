import { DirectoryBackupGateway } from "@cloudflare/sandbox";
import { DurablePiThreadDO } from "./durable-objects/durable-pi-thread-do.ts";
import { OrgDO } from "./durable-objects/org-do.ts";
import { OrgMemberDO } from "./durable-objects/org-member-do.ts";
import { OrgRegistryDO } from "./durable-objects/org-registry-do.ts";
import { SandboxVmDO } from "./durable-objects/sandbox-vm-do.ts";
import { UserProfileDO } from "./durable-objects/user-profile-do.ts";
import { UserRegistryDO } from "./durable-objects/user-registry-do.ts";
import { WorkspaceHubDO } from "./durable-objects/workspace-hub-do.ts";
import { orgStub, userProfileStub, workspaceHubStub, type AppEnv } from "./env.ts";
import { handleAuthRoutes, syncBouncerOrgsForUser } from "./http/auth-routes.ts";
import { handleCladefsRoutes } from "./http/cladefs-routes.ts";
import { handleDockyardRoutes } from "./http/dockyard-routes.ts";
import { handleSandboxBrokerRoutes } from "./http/sandbox-broker-routes.ts";
import { handleT3HttpRoutes } from "./http/t3-http-routes.ts";
import { handleUnkernelApiRoutes, handleUnkernelAssetRoutes } from "./http/unkernel-routes.ts";
import { DOCKYARD_HEAD_INJECTION, handleDockyardThemeAsset } from "./lib/dockyard-theme.ts";
import { emitLog, extractThreadIdFromPathname } from "./lib/observability.ts";
import { buildOrgOrigin, parseRequestOrgHost, resolveOrgBySlug } from "./lib/org-host.ts";
import { hubIdForUserOrg } from "./lib/sandbox-runner.ts";
import {
  SESSION_COOKIE_NAME,
  clearSessionCookies,
  isSecureRequest,
  parseCookies,
  readSessionFromRequest,
  sealSessionCookie,
  type CloudSession,
} from "./lib/session.ts";
import { decryptJson } from "./lib/crypto.ts";
import { createDockyardBouncerClient, formatPairwiseUserLabel } from "./lib/bouncer-config.ts";

export {
  DirectoryBackupGateway,
  DurablePiThreadDO,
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
    !url.pathname.startsWith("/_unkernel/") &&
    !url.pathname.startsWith("/.well-known/") &&
    !url.pathname.startsWith("/assets/")
  );
}

function shouldLogHttpRequest(request: Request, url: URL, status: number, isNav: boolean): boolean {
  if (status >= 400) return true;
  if (isNav) return true;
  if (
    url.pathname === "/health" ||
    url.pathname === "/api/observability/v1/traces" ||
    url.pathname === "/_sandbox-broker/orchestrator/shell-sync" ||
    url.pathname.startsWith("/assets/") ||
    url.pathname.startsWith("/_dockyard/") ||
    url.pathname.startsWith("/_unkernel/") ||
    url.pathname.startsWith("/api/dockyard/cladefs/extents/")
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
    let pendingSetCookie: string | null = null;

    const finalize = (res: Response): Response => {
      if (pendingSetCookie && res.status !== 101) {
        const headers = new Headers(res.headers);
        headers.append("Set-Cookie", pendingSetCookie);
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
          const hub = workspaceHubStub(
            env,
            hubIdForUserOrg(activeSession.orgId, activeSession.userId),
          );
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

      // 3a. Browser unkernel static Wasm kernel & distro images (`/_unkernel/*`)
      const unkernelAssetRes = await handleUnkernelAssetRoutes(request, env);
      if (unkernelAssetRes) return unkernelAssetRes;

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

      // 5a. If an authenticated Bouncer browser user visits another org's subdomain (e.g. after accepting
      // an invitation in Bouncer), seamlessly switch org context via refresh-token org switching.
      if (!session && hostOrg) {
        const rawCookie = parseCookies(request.headers.get("Cookie"))[SESSION_COOKIE_NAME];
        if (rawCookie) {
          const cookieSession = await decryptJson<CloudSession>(
            env.SESSION_SECRET,
            "dockyard7-session",
            rawCookie,
          );
          if (
            cookieSession &&
            cookieSession.expiresAt > Date.now() &&
            cookieSession.authProvider !== "dev" &&
            cookieSession.userId &&
            cookieSession.sessionId
          ) {
            const switched = await userProfileStub(env, cookieSession.userId)
              .getFreshBouncerSession({
                sessionId: cookieSession.sessionId,
                organizationId: hostOrg.orgId,
                forceRefresh: true,
              })
              .catch(() => null);
            if (switched && switched.user.orgId === hostOrg.orgId) {
              const org = orgStub(env, hostOrg.orgId);
              await org.ensureOrg({
                orgId: hostOrg.orgId,
                slug: hostOrg.slug,
                name: hostOrg.name,
                isPersonal: hostOrg.isPersonal,
              });
              await org.upsertMember({
                userId: switched.user.sub,
                displayName: formatPairwiseUserLabel(switched.user.sub),
                role: switched.user.role,
                roles: switched.user.roles,
                permissions: switched.user.permissions,
                status: "active",
              });
              session = {
                ...cookieSession,
                orgId: hostOrg.orgId,
                orgSlug: hostOrg.slug,
                orgName: hostOrg.name,
                role: switched.user.role,
                roles: switched.user.roles,
                permissions: switched.user.permissions,
                isAdmin: switched.user.isAdmin,
                sessionMethod: "browser-session-cookie",
              };
              const sealed = await sealSessionCookie(
                env,
                session,
                isSecureRequest(request),
                hostInfo.cookieDomain,
              );
              pendingSetCookie = sealed.cookie;
            }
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
        let targetSession = session;
        let targetOrg = await resolveOrgBySlug(env, session.orgSlug);

        if (!targetOrg && session.authProvider !== "dev" && session.userId && session.sessionId) {
          const fresh = await userProfileStub(env, session.userId)
            .getFreshBouncerSession({ sessionId: session.sessionId })
            .catch(() => null);
          if (fresh) {
            const bouncer = createDockyardBouncerClient({ origin: fresh.origin, env });
            const entries = await bouncer.listOrgs(fresh.accessToken).catch(() => []);
            const activeEntries = entries.filter((e) => e.membership.status === "active");
            if (activeEntries.length > 0) {
              const mapped = await syncBouncerOrgsForUser({
                env,
                userId: session.userId,
                displayName: formatPairwiseUserLabel(session.userId),
                githubLogin: session.githubLogin,
                avatarUrl: session.avatarUrl,
                entries,
              });
              const preferred =
                activeEntries.find((e) => e.organization.id === fresh.user.orgId) ??
                activeEntries[0]!;
              const switched = await userProfileStub(env, session.userId)
                .getFreshBouncerSession({
                  sessionId: session.sessionId,
                  organizationId: preferred.organization.id,
                  forceRefresh: true,
                })
                .catch(() => null);
              const recoveredOrg = mapped.get(preferred.organization.id) ?? null;
              if (switched && recoveredOrg) {
                targetOrg = recoveredOrg;
                targetSession = {
                  ...session,
                  orgId: recoveredOrg.orgId,
                  orgSlug: recoveredOrg.slug,
                  orgName: recoveredOrg.name,
                  role: switched.user.role,
                  roles: switched.user.roles,
                  permissions: switched.user.permissions,
                  isAdmin: switched.user.isAdmin,
                };
              }
            }
          }
        }

        if (!targetOrg) {
          const headers = new Headers();
          for (const c of clearSessionCookies(secure, hostInfo.cookieDomain)) {
            headers.append("Set-Cookie", c);
          }
          headers.set("Location", `${url.origin}/api/auth/login`);
          return finalize(new Response(null, { status: 302, headers }));
        }

        const targetOrigin = buildOrgOrigin(url, env, targetOrg.slug);
        if (targetOrigin !== url.origin) {
          const { cookie } = await sealSessionCookie(
            env,
            targetSession,
            secure,
            hostInfo.cookieDomain,
          );
          return finalize(
            new Response(null, {
              status: 302,
              headers: {
                Location: `${targetOrigin}${url.pathname}${url.search}`,
                "Set-Cookie": cookie,
              },
            }),
          );
        }
      }

      // 5c. Cladefs extent/cell storage API & browser unkernel Wisp/runner routes
      const cladefsRes = await handleCladefsRoutes(request, env, session);
      if (cladefsRes) return finalize(cladefsRes);

      const unkernelApiRes = await handleUnkernelApiRoutes(request, env, session);
      if (unkernelApiRes) return finalize(unkernelApiRes);

      // 6. Dockyard 7 multi-org / repo-picker / read-only sharing API (`/api/dockyard/*`)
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

      // 9. Serve the real T3 Code web SPA from Cloudflare Static Assets (injecting Dockyard 7 head tags on HTML)
      if (env.ASSETS) {
        const assetRes = await env.ASSETS.fetch(request);
        const contentType = assetRes.headers.get("Content-Type") ?? "";
        if (contentType.includes("text/html")) {
          const html = injectDockyardHead(await assetRes.text());
          const headers = new Headers(assetRes.headers);
          headers.delete("Content-Length");
          headers.set("Cache-Control", "no-cache");
          // Enable cross-origin isolation (SharedArrayBuffer / unkernel workers) without blocking cross-origin avatars.
          headers.set("Cross-Origin-Opener-Policy", "same-origin");
          headers.set("Cross-Origin-Embedder-Policy", "credentialless");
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
