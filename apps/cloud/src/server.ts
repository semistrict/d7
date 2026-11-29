import { DirectoryBackupGateway } from "@cloudflare/sandbox";
import { OrgDO } from "./durable-objects/org-do.ts";
import { OrgMemberDO } from "./durable-objects/org-member-do.ts";
import { OrgRegistryDO } from "./durable-objects/org-registry-do.ts";
import { SandboxVmDO } from "./durable-objects/sandbox-vm-do.ts";
import { UserProfileDO } from "./durable-objects/user-profile-do.ts";
import { UserRegistryDO } from "./durable-objects/user-registry-do.ts";
import { WorkspaceHubDO } from "./durable-objects/workspace-hub-do.ts";
import type { AppEnv } from "./env.ts";
import { handleAuthRoutes } from "./http/auth-routes.ts";
import { handleDockyardRoutes } from "./http/dockyard-routes.ts";
import { handleSandboxBrokerRoutes } from "./http/sandbox-broker-routes.ts";
import { handleT3HttpRoutes } from "./http/t3-http-routes.ts";
import { DOCKYARD_HEAD_INJECTION, handleDockyardThemeAsset } from "./lib/dockyard-theme.ts";
import { buildOrgOrigin, parseRequestOrgHost, resolveOrgBySlug } from "./lib/org-host.ts";
import { isSecureRequest, readSessionFromRequest, sealSessionCookie } from "./lib/session.ts";

export {
  DirectoryBackupGateway,
  OrgDO,
  OrgMemberDO,
  OrgRegistryDO,
  SandboxVmDO,
  UserProfileDO,
  UserRegistryDO,
  WorkspaceHubDO,
};

function injectDockyardHead(html: string): string {
  let out = html
    .replace(/<title>[^<]*<\/title>/, "<title>dockyard 7</title>")
    .replace(
      /<link rel="icon" href="\/favicon\.ico"[^>]*>/,
      `<link rel="icon" type="image/svg+xml" href="/_dockyard/favicon.svg" />`,
    )
    .replace(
      /<link rel="apple-touch-icon" href="\/apple-touch-icon\.png"[^>]*>/,
      `<link rel="apple-touch-icon" href="/_dockyard/logo-main.svg" />`,
    )
    .replace(
      `src="/apple-touch-icon.png" alt="T3 Code"`,
      `src="/_dockyard/logo-main.svg" alt="dockyard 7"`,
    )
    .replace(`aria-label="T3 Code splash screen"`, `aria-label="dockyard 7 splash screen"`);
  if (!out.includes("/_dockyard/theme.css")) {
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
    !url.pathname.startsWith("/assets/")
  );
}

export default {
  async fetch(request: Request, env: AppEnv): Promise<Response> {
    const url = new URL(request.url);

    // 1. Health check
    if (url.pathname === "/health" && request.method === "GET") {
      return Response.json({ status: "ok", service: "dockyard7" });
    }

    // 2. Hotbed-style zero-disk-secret sandbox broker (`/_sandbox-broker/*`)
    const brokerRes = await handleSandboxBrokerRoutes(request, env);
    if (brokerRes) return brokerRes;

    // 3. Dockyard 7 static theme & SVG brand assets
    const themeRes = handleDockyardThemeAsset(request);
    if (themeRes) return themeRes;

    // 3b. Resolve per-org subdomain (`<org>.d7.semistrict.com` or `<org>.localhost`)
    const hostInfo = parseRequestOrgHost(url, env);
    const hostOrg =
      hostInfo.kind === "org" && hostInfo.orgSlug
        ? await resolveOrgBySlug(env, hostInfo.orgSlug)
        : null;
    if (hostInfo.kind === "org" && !hostOrg) {
      if (isSpaHtmlNavigation(request, url)) {
        return new Response(
          `<!doctype html><meta charset="utf-8"><title>Organization not found · dockyard 7</title><body style="font-family:system-ui;background:#0a0e1a;color:#e5e7eb;display:grid;place-items:center;min-height:100vh;margin:0"><div style="text-align:center"><h2>Organization not found</h2><p>No Dockyard 7 organization matches <code>${hostInfo.orgSlug}</code>.</p><p><a href="${hostInfo.baseOrigin}" style="color:#60a5fa">Return to dockyard 7</a></p></div></body>`,
          { status: 404, headers: { "Content-Type": "text/html; charset=utf-8" } },
        );
      }
      return Response.json(
        { error: `Organization "${hostInfo.orgSlug}" not found.` },
        { status: 404 },
      );
    }

    // 4. Plain GitHub login, signup-code gate, logout, and local dev quick-login
    const authRes = await handleAuthRoutes(request, env, hostOrg);
    if (authRes) return authRes;

    // 5. Verify session (DPoP / Bearer / WS ticket / browser cookie), bound to hostOrg on org subdomains
    const session = await readSessionFromRequest(request, env, hostOrg);

    // 5b. Redirect authenticated browser visits on apex (`d7.semistrict.com`) to `<org>.d7.semistrict.com`,
    // upgrading legacy host-only cookies to `.d7.semistrict.com` automatically.
    if (
      hostInfo.kind === "apex" &&
      hostInfo.cookieDomain &&
      session &&
      session.sessionMethod === "browser-session-cookie" &&
      isSpaHtmlNavigation(request, url)
    ) {
      const targetOrigin = buildOrgOrigin(url, env, session.orgSlug);
      if (targetOrigin !== url.origin) {
        const { cookie } = await sealSessionCookie(
          env,
          session,
          isSecureRequest(request),
          hostInfo.cookieDomain,
        );
        return new Response(null, {
          status: 302,
          headers: {
            Location: `${targetOrigin}${url.pathname}${url.search}`,
            "Set-Cookie": cookie,
          },
        });
      }
    }

    // 6. Dockyard 7 multi-org / repo-picker / read-only sharing API (`/api/dockyard/*`)
    const dockyardRes = await handleDockyardRoutes(request, env, session);
    if (dockyardRes) return dockyardRes;

    // 7. T3 Code HTTP & WebSocket RPC protocol (`/.well-known/t3/environment`, `/api/auth/session`, `/api/orchestration/*`, `/api/projects`, `/ws`)
    const t3Res = await handleT3HttpRoutes(request, env, session, hostOrg);
    if (t3Res) return t3Res;

    // 8. Redirect unauthenticated HTML browser visits straight to GitHub login
    if (!session && isSpaHtmlNavigation(request, url)) {
      const returnTo = encodeURIComponent(`${url.pathname}${url.search}`);
      return Response.redirect(`${url.origin}/api/auth/login?returnTo=${returnTo}`, 302);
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
        return new Response(html, {
          status: assetRes.status,
          statusText: assetRes.statusText,
          headers,
        });
      }
      return assetRes;
    }

    return new Response("Not Found", { status: 404 });
  },
};
