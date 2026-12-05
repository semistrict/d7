import {
  durablePiThreadStub,
  orgStub,
  sandboxVmStub,
  threadComputeStub,
  workspaceHubStub,
  type AppEnv,
} from "../env.ts";
import { mintSandboxBrokerToken, resolveContainerBrokerOrigin } from "../lib/sandbox-broker.ts";
import { hubIdForUserOrg } from "../lib/sandbox-ids.ts";
import type { CloudSession } from "../lib/session.ts";

const DEFAULT_UNKERNEL_MIRROR_BASE =
  "https://unkernel.semistrict.com/_mirror/github/pithings/unkernel/releases/download/v0.3.0-261202-b033dc7";

const ALLOWED_DISTROS: Readonly<
  Record<string, { readonly filename: string; readonly contentType: string }>
> = {
  "alpine.erofs": { filename: "alpine.erofs", contentType: "application/octet-stream" },
  "debian.erofs": { filename: "debian.erofs", contentType: "application/octet-stream" },
  "distros.json": { filename: "distros.json", contentType: "application/json; charset=utf-8" },
};

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function parseSingleByteRange(
  rangeHeader: string | null,
  totalSize: number,
): { readonly offset: number; readonly length: number; readonly end: number } | null {
  if (!rangeHeader) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
  if (!match) return null;
  const rawStart = match[1] ?? "";
  const rawEnd = match[2] ?? "";
  if (!rawStart && !rawEnd) return null;
  let start: number;
  let end: number;
  if (!rawStart) {
    const suffix = Number(rawEnd);
    if (!Number.isFinite(suffix) || suffix <= 0) return null;
    start = Math.max(0, totalSize - suffix);
    end = totalSize - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd ? Math.min(totalSize - 1, Number(rawEnd)) : totalSize - 1;
  }
  if (
    !Number.isFinite(start) ||
    !Number.isFinite(end) ||
    start < 0 ||
    start > end ||
    start >= totalSize
  ) {
    return null;
  }
  return { offset: start, length: end - start + 1, end };
}

async function serveUnkernelBinary(
  request: Request,
  env: AppEnv,
  r2Key: string,
  upstreamFilename: string,
  contentType: string,
): Promise<Response> {
  const method = request.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    return new Response("Method Not Allowed", { status: 405 });
  }
  const rangeHeader = request.headers.get("Range");

  // 1. Prefer custom semistrict/unkernel build uploaded to R2 (`system/unkernel/*`)
  const head = await env.BACKUPS.head(r2Key).catch(() => null);
  if (head) {
    const headers = new Headers({
      "Content-Type": contentType,
      "Accept-Ranges": "bytes",
      "Cache-Control": "public, max-age=86400",
      "Cross-Origin-Resource-Policy": "same-origin",
      ETag: head.httpEtag,
    });
    if (method === "HEAD") {
      headers.set("Content-Length", String(head.size));
      return new Response(null, { status: 200, headers });
    }
    if (rangeHeader) {
      const parsed = parseSingleByteRange(rangeHeader, head.size);
      if (!parsed) {
        headers.set("Content-Range", `bytes */${head.size}`);
        return new Response("Range Not Satisfiable", { status: 416, headers });
      }
      const part = await env.BACKUPS.get(r2Key, {
        range: { offset: parsed.offset, length: parsed.length },
      });
      if (!part) return new Response("Not Found", { status: 404 });
      headers.set("Content-Range", `bytes ${parsed.offset}-${parsed.end}/${head.size}`);
      headers.set("Content-Length", String(parsed.length));
      return new Response(part.body, { status: 206, headers });
    }
    const obj = await env.BACKUPS.get(r2Key);
    if (!obj) return new Response("Not Found", { status: 404 });
    headers.set("Content-Length", String(head.size));
    return new Response(obj.body, { status: 200, headers });
  }

  // 2. Fall back to the edge-cached release mirror (forwarding Range requests for lazy EROFS paging)
  const upstreamUrl = `${DEFAULT_UNKERNEL_MIRROR_BASE}/${upstreamFilename}`;
  const upstreamHeaders = new Headers();
  if (rangeHeader) {
    upstreamHeaders.set("Range", rangeHeader);
  }
  const upstreamRes = await fetch(upstreamUrl, {
    method,
    headers: upstreamHeaders,
    cf: { cacheEverything: true, cacheTtl: 86_400 },
  } as RequestInit);

  if (!upstreamRes.ok && upstreamRes.status !== 206) {
    return new Response(`Upstream unkernel asset unavailable (${upstreamRes.status})`, {
      status: upstreamRes.status === 404 ? 404 : 502,
    });
  }

  const outHeaders = new Headers();
  outHeaders.set("Content-Type", contentType);
  outHeaders.set("Accept-Ranges", "bytes");
  outHeaders.set("Cache-Control", "public, max-age=86400");
  outHeaders.set("Cross-Origin-Resource-Policy", "same-origin");
  for (const h of ["Content-Length", "Content-Range", "ETag", "Last-Modified"]) {
    const v = upstreamRes.headers.get(h);
    if (v) outHeaders.set(h, v);
  }
  return new Response(method === "HEAD" ? null : upstreamRes.body, {
    status: upstreamRes.status,
    headers: outHeaders,
  });
}

/**
 * Serves static unkernel Wasm kernel and distro images under `/_unkernel/*` with
 * Range support and `Cross-Origin-Resource-Policy: same-origin` for COOP/COEP isolation.
 */
export async function handleUnkernelAssetRoutes(
  request: Request,
  env: AppEnv,
): Promise<Response | null> {
  const url = new URL(request.url);
  const { pathname } = url;
  if (!pathname.startsWith("/_unkernel/")) return null;

  if (pathname === "/_unkernel/kernel.wasm" || pathname === "/_unkernel/unkernel.wasm") {
    return serveUnkernelBinary(
      request,
      env,
      "system/unkernel/unkernel.wasm",
      "unkernel.wasm",
      "application/wasm",
    );
  }

  const distroMatch = /^\/_unkernel\/distros\/([^/]+)$/.exec(pathname);
  if (distroMatch?.[1]) {
    const entry = ALLOWED_DISTROS[distroMatch[1]];
    if (!entry) {
      return new Response("Not Found", { status: 404 });
    }
    return serveUnkernelBinary(
      request,
      env,
      `system/unkernel/distros/${entry.filename}`,
      entry.filename,
      entry.contentType,
    );
  }

  return new Response("Not Found", { status: 404 });
}

/**
 * Authenticated unkernel runtime endpoints (DO-hosted Wisp TCP tunnel, repo tarball bootstrap,
 * zero-secret broker token minting, and browser-sandbox runner WebSocket).
 */
export async function handleUnkernelApiRoutes(
  request: Request,
  env: AppEnv,
  session: CloudSession | null,
): Promise<Response | null> {
  const url = new URL(request.url);
  const { pathname } = url;
  const method = request.method.toUpperCase();

  if (pathname === "/api/dockyard/unkernel/wisp") {
    if (!session) {
      return json({ error: "Authentication required" }, 401);
    }
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return json({ error: "Expected WebSocket upgrade" }, 426);
    }
    const threadId = url.searchParams.get("threadId")?.trim() || "";
    const headers = new Headers(request.headers);
    headers.set("x-dockyard-org-id", session.orgId);
    headers.set("x-dockyard-user-id", session.userId);
    if (threadId) {
      headers.set("x-dockyard-thread-id", threadId);
      const hub = workspaceHubStub(env, hubIdForUserOrg(session.orgId, session.userId));
      const sandboxId = await hub.getThreadSandboxId(session.orgId, threadId).catch(() => null);
      if (sandboxId) {
        const internalReq = new Request("https://sandbox.internal/_unkernel/wisp", {
          method: "GET",
          headers,
        });
        return threadComputeStub(env, sandboxId).fetch(internalReq);
      }
    }
    const hub = workspaceHubStub(env, hubIdForUserOrg(session.orgId, session.userId));
    const internalReq = new Request("https://hub.internal/_unkernel/wisp", {
      method: "GET",
      headers,
    });
    return hub.fetch(internalReq);
  }

  if (pathname === "/api/dockyard/unkernel/repo-tarball" && method === "GET") {
    if (!session) {
      return json({ error: "Authentication required" }, 401);
    }
    const threadId = url.searchParams.get("threadId")?.trim() ?? "";
    if (!threadId) {
      return json({ error: "threadId is required" }, 400);
    }
    const hub = workspaceHubStub(env, hubIdForUserOrg(session.orgId, session.userId));
    const owns = await hub.ownsThread(threadId);
    if (!owns) {
      return json({ error: "Thread not found or not owned by caller" }, 403);
    }
    const threadProject = await hub.getThreadProjectMeta(threadId).catch(() => null);
    const repoFullName = threadProject?.repoFullName?.trim() ?? "";
    if (!repoFullName || !/^[^/]+\/[^/]+$/.test(repoFullName)) {
      return json({ error: "Thread is not linked to a GitHub repository." }, 404);
    }
    const branch = url.searchParams.get("ref")?.trim() || threadProject?.defaultBranch || "main";
    const minted = await orgStub(env, session.orgId)
      .mintGitToken({ repoFullName, fallbackUserId: session.userId })
      .catch(() => null);

    const reqHeaders = new Headers({
      Accept: "application/vnd.github+json",
      "User-Agent": "dockyard7-unkernel-bootstrap",
    });
    if (minted?.token) {
      reqHeaders.set("Authorization", `Bearer ${minted.token}`);
    }
    const tarballUrl = `https://api.github.com/repos/${repoFullName}/tarball/${encodeURIComponent(branch)}`;
    let ghRes = await fetch(tarballUrl, { headers: reqHeaders, redirect: "follow" });
    if (ghRes.status === 404 && branch !== "HEAD") {
      ghRes = await fetch(`https://api.github.com/repos/${repoFullName}/tarball`, {
        headers: reqHeaders,
        redirect: "follow",
      });
    }
    if (!ghRes.ok || !ghRes.body) {
      const detail = await ghRes.text().catch(() => `HTTP ${ghRes.status}`);
      return json(
        { error: `Failed to fetch repository tarball (${ghRes.status}): ${detail.slice(0, 300)}` },
        502,
      );
    }
    const resHeaders = new Headers({
      "Content-Type": "application/gzip",
      "Cache-Control": "no-store",
      "Cross-Origin-Resource-Policy": "same-origin",
    });
    const contentLength = ghRes.headers.get("Content-Length");
    if (contentLength) {
      resHeaders.set("Content-Length", contentLength);
    }
    return new Response(ghRes.body, { status: 200, headers: resHeaders });
  }

  if (pathname === "/api/dockyard/unkernel/broker-token" && method === "POST") {
    if (!session) {
      return json({ error: "Authentication required" }, 401);
    }
    const body = (await request.json().catch(() => ({}))) as {
      threadId?: string;
      repoFullName?: string | null;
    };
    const threadId = body.threadId?.trim() ?? "";
    if (!threadId) {
      return json({ error: "threadId is required" }, 400);
    }
    const hub = workspaceHubStub(env, hubIdForUserOrg(session.orgId, session.userId));
    const owns = await hub.ownsThread(threadId);
    if (!owns) {
      return json({ error: "Thread not found or not owned by caller" }, 403);
    }
    const threadProject = await hub.getThreadProjectMeta(threadId).catch(() => null);
    let repoFullName = threadProject?.repoFullName ?? null;
    if (!repoFullName && body.repoFullName?.trim()) {
      const projects = await orgStub(env, session.orgId).listProjects(false);
      const requested = body.repoFullName.trim().toLowerCase();
      const matched = projects.find((p) => p.repoFullName?.toLowerCase() === requested);
      repoFullName = matched?.repoFullName ?? null;
    }

    const ttlMs = 30 * 60 * 1000;
    const brokerToken = await mintSandboxBrokerToken(
      env,
      {
        orgId: session.orgId,
        userId: session.userId,
        threadId,
        repoFullName,
      },
      ttlMs,
    );
    return json(
      {
        brokerOrigin: resolveContainerBrokerOrigin(url.origin),
        brokerToken,
        repoFullName,
        defaultBranch: threadProject?.defaultBranch ?? "main",
        workspaceDir: threadProject?.workspaceDir ?? "/workspace/scratch",
        expiresAt: Date.now() + ttlMs,
      },
      200,
    );
  }

  const runnerWsMatch = /^\/api\/dockyard\/threads\/([^/]+)\/browser-sandbox\/ws$/.exec(pathname);
  if (runnerWsMatch?.[1]) {
    if (!session) {
      return json({ error: "Authentication required" }, 401);
    }
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return json({ error: "Expected WebSocket upgrade" }, 426);
    }
    const threadId = decodeURIComponent(runnerWsMatch[1]);
    const hub = workspaceHubStub(env, hubIdForUserOrg(session.orgId, session.userId));
    const [sandboxId, threadProject, environmentId] = await Promise.all([
      hub.getThreadSandboxId(session.orgId, threadId),
      hub.getThreadProjectMeta(threadId).catch(() => null),
      hub.getEnvironmentId().catch(() => null),
    ]);
    if (!sandboxId) {
      return json({ error: "Thread not found or not owned by caller." }, 404);
    }
    const headers = new Headers(request.headers);
    headers.set("x-dockyard-org-id", session.orgId);
    headers.set("x-dockyard-user-id", session.userId);
    headers.set("x-dockyard-thread-id", threadId);
    headers.set("x-dockyard-broker-origin", resolveContainerBrokerOrigin(url.origin));
    if (environmentId) headers.set("x-dockyard-environment-id", environmentId);
    if (threadProject?.repoFullName) {
      headers.set("x-dockyard-repo-full-name", threadProject.repoFullName);
    }
    if (threadProject?.defaultBranch) {
      headers.set("x-dockyard-default-branch", threadProject.defaultBranch);
    }
    if (threadProject?.workspaceDir) {
      headers.set("x-dockyard-workspace-dir", threadProject.workspaceDir);
    }
    const internalReq = new Request("https://sandbox.internal/_browser-sandbox/ws", {
      method: "GET",
      headers,
    });
    if (sandboxId.startsWith("dy7-pi-")) {
      return durablePiThreadStub(env, sandboxId).fetch(internalReq);
    }
    return sandboxVmStub(env, sandboxId).fetch(internalReq);
  }

  return null;
}
