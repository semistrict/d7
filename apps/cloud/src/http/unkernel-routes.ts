import { connect } from "cloudflare:sockets";
import { durablePiThreadStub, orgStub, workspaceHubStub, type AppEnv } from "../env.ts";
import { emitLog } from "../lib/observability.ts";
import { mintSandboxBrokerToken, resolveContainerBrokerOrigin } from "../lib/sandbox-broker.ts";
import { hubIdForUserOrg } from "../lib/sandbox-ids.ts";
import type { CloudSession } from "../lib/session.ts";
import {
  WISP_CLOSE,
  WISP_CLOSE_BLOCKED,
  WISP_CLOSE_INVALID,
  WISP_CLOSE_NETWORK,
  WISP_CLOSE_NORMAL,
  WISP_CLOSE_REFUSED,
  WISP_CONNECT,
  WISP_DATA,
  WISP_SOCK_TCP,
  decodeWispPacket,
  encodeWispClose,
  encodeWispContinue,
  encodeWispData,
  isBlockedWispTarget,
} from "../lib/wisp-v1.ts";

const DEFAULT_UNKERNEL_MIRROR_BASE =
  "https://unkernel.semistrict.com/_mirror/github/pithings/unkernel/releases/download/v0.3.0-261202-b033dc7";

const ALLOWED_DISTROS: Readonly<
  Record<string, { readonly filename: string; readonly contentType: string }>
> = {
  "alpine.erofs": { filename: "alpine.erofs", contentType: "application/octet-stream" },
  "debian.erofs": { filename: "debian.erofs", contentType: "application/octet-stream" },
  "distros.json": { filename: "distros.json", contentType: "application/json; charset=utf-8" },
};

const WISP_INITIAL_BUFFER = 128;
const WISP_MAX_STREAMS = 64;
const WISP_CHUNK_SIZE = 16_384;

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

interface WispStreamState {
  readonly streamId: number;
  readonly socket: Socket;
  readonly writer: WritableStreamDefaultWriter<Uint8Array>;
  closed: boolean;
  pendingCredit: number;
}

function handleWispUpgrade(session: CloudSession): Response {
  const pair = new WebSocketPair();
  const [clientSocket, serverSocket] = Object.values(pair) as [WebSocket, WebSocket];
  serverSocket.accept();

  const streams = new Map<number, WispStreamState>();

  const sendBinary = (payload: Uint8Array) => {
    if (serverSocket.readyState !== 1) return;
    try {
      serverSocket.send(payload);
    } catch {
      // socket closed
    }
  };

  const closeStream = (streamId: number, reason: number, notifyClient: boolean) => {
    const st = streams.get(streamId);
    if (st && !st.closed) {
      st.closed = true;
      streams.delete(streamId);
      void st.writer.close().catch(() => {});
      void st.socket.close().catch(() => {});
    }
    if (notifyClient) {
      sendBinary(encodeWispClose(streamId, reason));
    }
  };

  const closeAll = () => {
    for (const st of streams.values()) {
      closeStream(st.streamId, WISP_CLOSE_NORMAL, false);
    }
  };

  // Wisp v1 server greeting: stream 0 CONTINUE with initial per-stream packet buffer size.
  sendBinary(encodeWispContinue(0, WISP_INITIAL_BUFFER));

  serverSocket.addEventListener("message", (evt) => {
    let raw: Uint8Array | null = null;
    if (evt.data instanceof ArrayBuffer) {
      raw = new Uint8Array(evt.data);
    } else if (ArrayBuffer.isView(evt.data)) {
      raw = new Uint8Array(evt.data.buffer, evt.data.byteOffset, evt.data.byteLength);
    }
    if (!raw) return;

    const pkt = decodeWispPacket(raw);
    if (!pkt) return;

    if (pkt.type === WISP_CONNECT) {
      if (pkt.streamId === 0 || streams.has(pkt.streamId)) {
        sendBinary(encodeWispClose(pkt.streamId, WISP_CLOSE_INVALID));
        return;
      }
      if (streams.size >= WISP_MAX_STREAMS) {
        sendBinary(encodeWispClose(pkt.streamId, WISP_CLOSE_REFUSED));
        return;
      }
      if (pkt.sockType !== WISP_SOCK_TCP) {
        sendBinary(encodeWispClose(pkt.streamId, WISP_CLOSE_REFUSED));
        return;
      }
      const blockedReason = isBlockedWispTarget(pkt.hostname, pkt.port);
      if (blockedReason) {
        emitLog("warn", "dockyard.unkernel.wisp_blocked", {
          orgId: session.orgId,
          userId: session.userId,
          hostname: pkt.hostname,
          port: pkt.port,
          reason: blockedReason,
        });
        sendBinary(encodeWispClose(pkt.streamId, WISP_CLOSE_BLOCKED));
        return;
      }

      let socket: Socket;
      try {
        socket = connect({ hostname: pkt.hostname, port: pkt.port });
      } catch {
        sendBinary(encodeWispClose(pkt.streamId, WISP_CLOSE_NETWORK));
        return;
      }

      const writer = socket.writable.getWriter();
      const st: WispStreamState = {
        streamId: pkt.streamId,
        socket,
        writer,
        closed: false,
        pendingCredit: WISP_INITIAL_BUFFER,
      };
      streams.set(pkt.streamId, st);

      void (async () => {
        const reader = socket.readable.getReader();
        try {
          while (!st.closed) {
            const { value, done } = await reader.read();
            if (done) break;
            if (!value || value.byteLength === 0) continue;
            for (let off = 0; off < value.byteLength; off += WISP_CHUNK_SIZE) {
              if (st.closed) break;
              const slice = value.subarray(off, Math.min(value.byteLength, off + WISP_CHUNK_SIZE));
              sendBinary(encodeWispData(pkt.streamId, slice));
            }
          }
          if (!st.closed) {
            closeStream(pkt.streamId, WISP_CLOSE_NORMAL, true);
          }
        } catch {
          if (!st.closed) {
            closeStream(pkt.streamId, WISP_CLOSE_NETWORK, true);
          }
        } finally {
          reader.releaseLock();
        }
      })();
      return;
    }

    if (pkt.type === WISP_DATA) {
      const st = streams.get(pkt.streamId);
      if (!st || st.closed) return;
      st.pendingCredit = Math.max(0, st.pendingCredit - 1);
      void st.writer
        .write(pkt.data)
        .then(() => {
          if (st.closed) return;
          st.pendingCredit = Math.min(WISP_INITIAL_BUFFER, st.pendingCredit + 1);
          if (
            st.pendingCredit <= WISP_INITIAL_BUFFER / 2 ||
            st.pendingCredit === WISP_INITIAL_BUFFER
          ) {
            sendBinary(encodeWispContinue(pkt.streamId, st.pendingCredit));
          }
        })
        .catch(() => {
          closeStream(pkt.streamId, WISP_CLOSE_NETWORK, true);
        });
      return;
    }

    if (pkt.type === WISP_CLOSE) {
      closeStream(pkt.streamId, pkt.reason, false);
    }
  });

  serverSocket.addEventListener("close", closeAll);
  serverSocket.addEventListener("error", closeAll);

  return new Response(null, { status: 101, webSocket: clientSocket });
}

/**
 * Authenticated unkernel runtime endpoints:
 * - `GET /api/dockyard/unkernel/wisp` — Wisp v1 WebSocket-to-TCP proxy via `cloudflare:sockets`
 * - `POST /api/dockyard/unkernel/broker-token` — short-lived repo-scoped broker token for `gh`/`git-credential`
 * - `GET /api/dockyard/threads/:threadId/browser-sandbox/ws` — attach browser unkernel runner to `DurablePiThreadDO`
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
    return handleWispUpgrade(session);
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
    const sandboxId = await hub.getThreadSandboxId(session.orgId, threadId);
    if (!sandboxId || !sandboxId.startsWith("dy7-pi-")) {
      return json({ error: "Thread does not use a Durable Pi / Browser Unkernel sandbox." }, 409);
    }
    const headers = new Headers(request.headers);
    headers.set("x-dockyard-org-id", session.orgId);
    headers.set("x-dockyard-user-id", session.userId);
    headers.set("x-dockyard-thread-id", threadId);
    headers.set("x-dockyard-broker-origin", resolveContainerBrokerOrigin(url.origin));
    const internalReq = new Request("https://sandbox.internal/_browser-sandbox/ws", {
      method: "GET",
      headers,
    });
    return durablePiThreadStub(env, sandboxId).fetch(internalReq);
  }

  return null;
}
