import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestrationV2ShellSnapshotJson,
  OrchestrationV2ThreadProjectionJson,
  OrchestrationV2ThreadStreamItem,
} from "@t3tools/contracts/orchestrationV2";
import { SIDE_PANEL_PAGE_ROUTE_PREFIX, SharedSidePanelPages } from "@t3tools/contracts/sidePanel";
import { mediaMimeTypeFromExtension } from "@t3tools/shared/mediaPreview";
import {
  isProjectFaviconPath,
  normalizeProjectFaviconDataUrl,
} from "@t3tools/shared/projectFavicon";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { DockyardLink, makeLink, origin } from "./DockyardLink.ts";
import * as DockyardThreads from "./DockyardThreads.ts";
import { dockyardCloud } from "./dockyardThreadsSocket.ts";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as DateTime from "effect/DateTime";
import * as Stream from "effect/Stream";
import type * as Undici from "undici";
import { extractIcnsPng } from "../assets/icns.ts";
import { ServerConfig } from "../config.ts";
import { EnvironmentAuth } from "../auth/EnvironmentAuth.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  DOCKYARD_PEER_ENV_ID_HEADER,
  DOCKYARD_PEER_LABEL_HEADER,
  DOCKYARD_PEER_SECRET_HEADER,
  DockyardPeerAuth,
} from "../peer/DockyardPeerAuth.ts";
import { loadUndici } from "../outboundHttp.ts";
import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import {
  buildBoundedThreadProjection,
  THREAD_HISTORY_PAGE_POLICY,
  THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
} from "../orchestration-v2/threadHistoryPaging.ts";
import { coalesceThreadLiveStream } from "../orchestration-v2/ThreadLiveEventCoalescer.ts";
import {
  buildBoundedThreadStreamSnapshot,
  withLiveTextDeltas,
} from "../orchestration-v2/ThreadStream.ts";
import { threadStreamEventItem } from "../orchestration-v2/WireProjection.ts";
import { ProjectStoreV2 } from "../orchestration-v2/ProjectStore.ts";
import { OrchestrationEventStore } from "../persistence/OrchestrationEventStore.ts";
import { ManagedPolicy } from "../policy/ManagedPolicy.ts";
import { ProjectEnrichmentService } from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import { allowsConnect } from "../policy/managedLimits.ts";
import * as ViewerSidePanels from "../sidePanels/ViewerSidePanels.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";

const { Agent, buildConnector, WebSocket, request, fetch } = loadUndici();

const encodeShell = Schema.encodeEffect(OrchestrationV2ShellSnapshotJson);
const encodeProjection = Schema.encodeEffect(OrchestrationV2ThreadProjectionJson);
const CollabThreadFrame = Schema.Struct({
  type: Schema.Literal("thread"),
  item: OrchestrationV2ThreadStreamItem,
});
const encodeCollabThreadFrame = Schema.encodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(CollabThreadFrame)),
);
const encodeSharedSidePanelPages = Schema.encodeEffect(Schema.fromJsonString(SharedSidePanelPages));

const MAX_COLLAB_STREAMS = 64;
const MAX_PEER_UPLOADS = 8;
const PEER_HTTP_MAX_BODY_BYTES = 64 * 1024 * 1024;
const PEER_HTTP_DEFAULT_TIMEOUT_MS = 300_000;
const PEER_HTTP_MAX_TIMEOUT_MS = 300_000;
const PEER_STREAM_CHUNK_BYTES = 512 * 1024;
const PROJECT_FAVICON_ICNS_MIN_SIZE = 96;
const MAX_REMOTE_FAVICON_SOURCE_BYTES = 2 * 1024 * 1024;

const API_REQUEST_HEADERS = [
  "authorization",
  "dpop",
  "content-type",
  "content-encoding",
  "x-t3-orchestration-protocol",
  "if-none-match",
  "if-modified-since",
  "if-range",
  "range",
  "accept",
];
const decodeHttpMethod = Schema.decodeUnknownOption(
  Schema.Literals(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]),
);
const isSidePanelPath = (path: string) => path.startsWith(`${SIDE_PANEL_PAGE_ROUTE_PREFIX}/`);

/** The app's own socket comes as its path. A side panel's also names its subprotocols. */
const decodeSocketOpen = Schema.decodeUnknownOption(
  Schema.Union([
    Schema.String.check(Schema.isStartingWith("/ws?")),
    Schema.Struct({
      path: Schema.String.check(Schema.isStartingWith(`${SIDE_PANEL_PAGE_ROUTE_PREFIX}/`)),
      protocols: Schema.Array(Schema.String),
    }),
  ]),
);

type HttpCall = {
  path: string;
  method: string;
  headers: Record<string, string>;
  body: string | null;
};
type PeerHttpCall = HttpCall & {
  callerEnvironmentId: string;
  callerLabel: string;
  timeoutMs?: number;
};
type PeerHttpStart = {
  path: string;
  method: string;
  headers: Record<string, string>;
  callerEnvironmentId: string;
  callerLabel: string;
  timeoutMs?: number;
};
type PeerStreamOpen = {
  path: string;
  headers: Record<string, string>;
  callerEnvironmentId: string;
  callerLabel: string;
};

const PEER_REQUEST_HEADERS = [
  "content-type",
  "content-encoding",
  "accept",
  "mcp-session-id",
  "mcp-protocol-version",
  "t3-mode-limit",
  "t3-sender-thread",
  "t3-link-label",
  "t3-question-cursor",
];

function isAllowedPeerPath(pathname: string, method: string): boolean {
  if (pathname === "/.well-known/t3/environment") return method === "GET";
  if (pathname === "/mcp") return method === "POST";
  if (
    pathname === "/api/links/thread/stream" ||
    pathname === "/api/links/thread/history" ||
    pathname === "/api/links/thread/item"
  ) {
    return method === "GET";
  }
  if (pathname.startsWith("/api/attachments/upload/")) return method === "POST";
  return false;
}

function flattenResponseHeaders(
  raw: Record<string, string | string[] | undefined>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === "string") out[key] = value;
    else if (Array.isArray(value) && value.length > 0) out[key] = value.join(", ");
  }
  return out;
}

async function localPeerRequest(
  base: string,
  host: string,
  forwardedProto: "http" | "https",
  peerSecret: string,
  call: Omit<PeerHttpCall, "body">,
  body: Buffer | null,
  signal: AbortSignal,
) {
  const url = new URL(call.path, base);
  const method = Option.getOrElse(decodeHttpMethod(call.method), () => "GET" as const);
  if (url.origin !== base || !isAllowedPeerPath(url.pathname, method)) {
    throw new Error("Unexpected peer request");
  }
  const headers: Record<string, string> = {};
  for (const key of PEER_REQUEST_HEADERS) {
    const value = call.headers[key];
    if (value) headers[key] = value;
  }
  headers.host = host;
  headers["x-forwarded-proto"] = forwardedProto;
  headers[DOCKYARD_PEER_SECRET_HEADER] = peerSecret;
  headers[DOCKYARD_PEER_ENV_ID_HEADER] = call.callerEnvironmentId;
  headers[DOCKYARD_PEER_LABEL_HEADER] = encodeURIComponent(call.callerLabel);
  const requestedTimeout =
    typeof call.timeoutMs === "number" && Number.isFinite(call.timeoutMs)
      ? Math.max(1_000, Math.min(call.timeoutMs, PEER_HTTP_MAX_TIMEOUT_MS))
      : PEER_HTTP_DEFAULT_TIMEOUT_MS;
  const res = await request(url, {
    method,
    headers,
    body,
    signal: AbortSignal.any([signal, AbortSignal.timeout(requestedTimeout)]),
  });
  const data = await res.body.arrayBuffer();
  return {
    status: res.statusCode,
    headers: flattenResponseHeaders(res.headers),
    body: Buffer.from(data).toString("base64"),
  };
}
async function localRequest(
  base: string,
  host: string,
  forwardedProto: "http" | "https",
  call: HttpCall,
) {
  const url = new URL(call.path, base);
  if (
    url.origin !== base ||
    !(
      url.pathname.startsWith("/api/") ||
      url.pathname === "/.well-known/t3/environment" ||
      url.pathname === "/oauth/token"
    )
  )
    throw new Error("Unexpected machine request");
  const isSidePanel = isSidePanelPath(url.pathname);
  const headers: Record<string, string> = {};
  for (const key of isSidePanel ? Object.keys(call.headers) : API_REQUEST_HEADERS) {
    const value = call.headers[key];
    if (value) headers[key] = value;
  }
  headers.host = host;
  headers["x-forwarded-proto"] = forwardedProto;
  const method = Option.getOrElse(decodeHttpMethod(call.method), () => "GET" as const);
  const res = await request(url, {
    method: isSidePanel || method === "POST" || method === "HEAD" ? method : "GET",
    headers,
    body: call.body ? Buffer.from(call.body, "base64") : null,
    signal: AbortSignal.timeout(29000),
  });
  const data = await res.body.arrayBuffer();
  return {
    status: res.statusCode,
    headers: res.headers,
    body: Buffer.from(data).toString("base64"),
  };
}

function bridge(
  input: {
    url: URL;
    key: string;
    port: number;
    host: string;
    forwardedProto: "http" | "https";
    peerSecret: string;
    onSocket?: (sendPeerAccess: ((access: string) => void) | null) => void;
    mint: (key: string) => Promise<unknown>;
    sync: (signal: AbortSignal) => Promise<void>;
    openCollab: (
      threadId: string,
      emit: (json: string) => void,
      close: (reason?: string) => void,
      signal: AbortSignal,
    ) => Promise<void>;
  },
  signal: AbortSignal,
) {
  return new Promise<void>((resolve) => {
    const socket = new WebSocket(input.url, { headers: { Authorization: "Bearer " + input.key } });
    // Preserve the browser's signed authority while dialing only the local listener.
    const connect = buildConnector({});
    const dispatcher = new Agent({
      connect: (options, callback) =>
        connect({ ...options, hostname: "127.0.0.1", port: String(input.port) }, callback),
    });
    const clients = new Map<string, Undici.WebSocket>();
    const collabs = new Map<string, AbortController>();
    const peerStreams = new Map<string, AbortController>();
    const peerRequests = new Map<string, AbortController>();
    const peerUploads = new Map<
      string,
      {
        readonly call: PeerHttpStart;
        readonly chunks: Array<Buffer>;
        receivedBytes: number;
      }
    >();
    const base = "http://127.0.0.1:" + input.port;
    const lifetime = new AbortController();
    let lastPong = true;
    const send = (op: string, id: string, value?: unknown) => {
      if (socket.readyState !== 1) return;
      if (socket.bufferedAmount > 32 * 1024 * 1024) {
        socket.close();
        return;
      }
      socket.send(JSON.stringify([op, id, value]));
    };
    // oxlint-disable-next-line effecttsgo/global-timers -- Stop the heartbeat with the socket in the close callback.
    const heartbeat = setInterval(() => {
      if (!lastPong) {
        socket.close();
        return;
      }
      lastPong = false;
      send("ping", "");
    }, 30000);
    const stop = () => {
      if (lifetime.signal.aborted) return;
      lifetime.abort();
      input.onSocket?.(null);
      void dispatcher.destroy();
      clearInterval(heartbeat);
      signal.removeEventListener("abort", stop);
      for (const client of clients.values()) client.close();
      for (const controller of collabs.values()) controller.abort();
      collabs.clear();
      for (const controller of peerStreams.values()) controller.abort();
      peerStreams.clear();
      for (const controller of peerRequests.values()) controller.abort();
      peerRequests.clear();
      peerUploads.clear();
      socket.close();
      resolve();
    };
    signal.addEventListener("abort", stop, { once: true });
    socket.onclose = stop;
    socket.onerror = stop;
    socket.onopen = () => {
      input.onSocket?.((access) => send("peer-access", "", access));
      void input.sync(lifetime.signal).catch(() => socket.close());
    };
    socket.onmessage = (event) => {
      const [op, id, value] = JSON.parse(String(event.data)) as [string, string, unknown];
      if (op === "pong") {
        lastPong = true;
        return;
      }
      const runPeerHttp = (call: Omit<PeerHttpCall, "body">, body: Buffer | null) => {
        const controller = new AbortController();
        peerRequests.set(id, controller);
        const combinedSignal = AbortSignal.any([lifetime.signal, controller.signal]);
        void localPeerRequest(
          base,
          input.host,
          input.forwardedProto,
          input.peerSecret,
          call,
          body,
          combinedSignal,
        )
          .then(
            (reply) => {
              if (!controller.signal.aborted) send("reply", id, JSON.stringify(reply));
            },
            () => {
              if (!controller.signal.aborted) send("reply", id, '{"status":503}');
            },
          )
          .finally(() => {
            if (peerRequests.get(id) === controller) peerRequests.delete(id);
          });
      };
      if (op === "http" || op === "connect") {
        const result =
          op === "http"
            ? localRequest(base, input.host, input.forwardedProto, value as HttpCall)
            : input.mint(value as string);
        void result.then(
          (reply) => send("reply", id, JSON.stringify(reply)),
          () => send("reply", id, '{"status":503}'),
        );
        return;
      }
      if (op === "peer-http") {
        const call = value as PeerHttpCall;
        runPeerHttp(call, call.body ? Buffer.from(call.body, "base64") : null);
        return;
      }
      if (op === "peer-http-start") {
        const start = value as PeerHttpStart | null;
        if (!start || peerUploads.size >= MAX_PEER_UPLOADS) {
          send("reply", id, '{"status":429}');
          return;
        }
        peerUploads.set(id, { call: start, chunks: [], receivedBytes: 0 });
        return;
      }
      if (op === "peer-http-chunk") {
        const upload = peerUploads.get(id);
        if (!upload || typeof value !== "string") return;
        const chunk = Buffer.from(value, "base64");
        upload.receivedBytes += chunk.byteLength;
        if (upload.receivedBytes > PEER_HTTP_MAX_BODY_BYTES) {
          peerUploads.delete(id);
          send("reply", id, '{"status":413}');
          return;
        }
        upload.chunks.push(chunk);
        return;
      }
      if (op === "peer-http-end") {
        const upload = peerUploads.get(id);
        if (!upload) return;
        peerUploads.delete(id);
        runPeerHttp(upload.call, Buffer.concat(upload.chunks, upload.receivedBytes));
        return;
      }
      if (op === "peer-http-cancel") {
        peerUploads.delete(id);
        const controller = peerRequests.get(id);
        if (controller) {
          peerRequests.delete(id);
          controller.abort();
        }
        return;
      }
      if (op === "peer-stream-open") {
        const opening = value as PeerStreamOpen | null;
        if (
          !opening ||
          typeof opening.path !== "string" ||
          typeof opening.callerEnvironmentId !== "string" ||
          peerStreams.size >= MAX_COLLAB_STREAMS
        ) {
          send("peer-stream-head", id, JSON.stringify({ status: 400 }));
          send("peer-stream-close", id);
          return;
        }
        const streamUrl = new URL(opening.path, base);
        if (streamUrl.origin !== base || streamUrl.pathname !== "/api/links/thread/stream") {
          send("peer-stream-head", id, JSON.stringify({ status: 404 }));
          send("peer-stream-close", id);
          return;
        }
        const existing = peerStreams.get(id);
        if (existing) {
          existing.abort();
          peerStreams.delete(id);
        }
        const controller = new AbortController();
        peerStreams.set(id, controller);
        const streamSignal = AbortSignal.any([lifetime.signal, controller.signal]);
        const headers: Record<string, string> = {};
        for (const key of PEER_REQUEST_HEADERS) {
          const headerVal = opening.headers?.[key];
          if (headerVal) headers[key] = headerVal;
        }
        headers.host = input.host;
        headers["x-forwarded-proto"] = input.forwardedProto;
        headers[DOCKYARD_PEER_SECRET_HEADER] = input.peerSecret;
        headers[DOCKYARD_PEER_ENV_ID_HEADER] = opening.callerEnvironmentId;
        headers[DOCKYARD_PEER_LABEL_HEADER] = encodeURIComponent(
          opening.callerLabel || opening.callerEnvironmentId,
        );
        void (async () => {
          let sentHead = false;
          try {
            const res = await request(streamUrl, {
              method: "GET",
              headers,
              signal: streamSignal,
            });
            const responseHeaders = flattenResponseHeaders(res.headers);
            if (res.statusCode !== 200) {
              const errBody = await res.body.arrayBuffer();
              sentHead = true;
              send(
                "peer-stream-head",
                id,
                JSON.stringify({
                  status: res.statusCode,
                  headers: responseHeaders,
                  body: Buffer.from(errBody).toString("base64"),
                }),
              );
              send("peer-stream-close", id);
              return;
            }
            sentHead = true;
            send(
              "peer-stream-head",
              id,
              JSON.stringify({ status: res.statusCode, headers: responseHeaders }),
            );
            for await (const chunk of res.body) {
              if (streamSignal.aborted) break;
              const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
              for (let offset = 0; offset < buf.byteLength; offset += PEER_STREAM_CHUNK_BYTES) {
                if (streamSignal.aborted) break;
                const slice = buf.subarray(
                  offset,
                  Math.min(offset + PEER_STREAM_CHUNK_BYTES, buf.byteLength),
                );
                if (slice.byteLength > 0) {
                  send("peer-stream-chunk", id, slice.toString("base64"));
                }
              }
            }
          } catch {
            if (!sentHead && !lifetime.signal.aborted) {
              send("peer-stream-head", id, JSON.stringify({ status: 503 }));
            }
          } finally {
            if (peerStreams.get(id) === controller) peerStreams.delete(id);
            if (!lifetime.signal.aborted) send("peer-stream-close", id);
          }
        })();
        return;
      }
      if (op === "peer-stream-close") {
        const controller = peerStreams.get(id);
        if (controller) {
          peerStreams.delete(id);
          controller.abort();
        }
        return;
      }
      if (op === "collab-open") {
        if (typeof value !== "string" || value.length === 0 || collabs.size >= MAX_COLLAB_STREAMS) {
          send(
            "collab-close",
            id,
            collabs.size >= MAX_COLLAB_STREAMS
              ? "Too many collaborator streams."
              : "Invalid thread.",
          );
          return;
        }
        const existing = collabs.get(id);
        if (existing) {
          existing.abort();
          collabs.delete(id);
        }
        const controller = new AbortController();
        collabs.set(id, controller);
        const streamSignal = AbortSignal.any([lifetime.signal, controller.signal]);
        const emit = (json: string) => {
          if (streamSignal.aborted) return;
          send("collab-event", id, json);
        };
        const close = (reason?: string) => {
          if (collabs.get(id) === controller) {
            collabs.delete(id);
          }
          if (!controller.signal.aborted) {
            controller.abort();
          }
          if (!lifetime.signal.aborted) {
            send("collab-close", id, reason ?? "");
          }
        };
        void input
          .openCollab(value, emit, close, streamSignal)
          .catch(() => {
            if (!streamSignal.aborted) {
              close("Failed to stream thread.");
            }
          })
          .finally(() => {
            if (collabs.get(id) === controller) {
              collabs.delete(id);
            }
          });
        return;
      }
      if (op === "collab-close") {
        const controller = collabs.get(id);
        if (controller) {
          collabs.delete(id);
          controller.abort();
        }
        return;
      }
      if (op === "open") {
        const opening = decodeSocketOpen(value);
        if (Option.isNone(opening) || clients.size >= 128) {
          send("close", id);
          return;
        }
        const { path, protocols } =
          typeof opening.value === "string"
            ? { path: opening.value, protocols: [] }
            : opening.value;
        const client = new WebSocket("ws://" + input.host + path, {
          dispatcher,
          protocols: [...protocols],
          headers: { "x-forwarded-proto": input.forwardedProto },
        });
        client.binaryType = "arraybuffer";
        clients.set(id, client);
        client.onmessage = ({ data }) =>
          typeof data === "string"
            ? send("text", id, data)
            : send("bytes", id, Buffer.from(data as ArrayBuffer).toString("base64"));
        client.onclose = () => {
          clients.delete(id);
          send("close", id);
        };
        client.onerror = () => client.close();
        return;
      }
      const client = clients.get(id);
      if (!client) return;
      if (op === "close" || client.bufferedAmount > 16 * 1024 * 1024) {
        client.close();
        return;
      }
      const rawValue = typeof value === "string" ? value : "";
      const frame = op === "text" ? rawValue : Buffer.from(rawValue, "base64");
      if (client.readyState === 0)
        client.addEventListener("open", () => client.send(frame), { once: true });
      else if (client.readyState === 1) client.send(frame);
    };
  });
}

export const layer = Layer.effect(
  DockyardLink,
  Effect.gen(function* () {
    const remoteControlAllowed = allowsConnect(yield* ManagedPolicy);
    const config = yield* ServerConfig;
    const auth = yield* EnvironmentAuth;
    const environment = yield* ServerEnvironment;
    const peerAuth = yield* DockyardPeerAuth;
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const orchestrator = yield* OrchestratorV2;
    const threads = yield* ThreadManagementService;
    const projects = yield* ProjectStoreV2;
    const enrichment = yield* ProjectEnrichmentService;
    const faviconResolver = yield* ProjectFaviconResolver.ProjectFaviconResolver;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const events = yield* OrchestrationEventStore;
    const viewerSidePanels = yield* ViewerSidePanels.make;
    const dockyardThreads = yield* DockyardThreads.DockyardThreads;
    const faviconDataUrlCache = new Map<
      string,
      { readonly cacheKey: string; readonly dataUrl: string | null }
    >();
    const readProjectFaviconDataUrl = Effect.fn("DockyardMachine.projectFaviconDataUrl")(
      function* (project: {
        readonly id: string;
        readonly workspaceRoot: string;
        readonly faviconPath?: string | null | undefined;
        readonly projectIcon?: unknown;
      }) {
        if (project.projectIcon != null) {
          faviconDataUrlCache.delete(project.id);
          return null;
        }
        const resolvedPath = yield* faviconResolver
          .resolvePath(project.workspaceRoot, project.faviconPath ?? undefined)
          .pipe(Effect.orElseSucceed(() => null));
        if (!resolvedPath || !isProjectFaviconPath(resolvedPath)) {
          faviconDataUrlCache.delete(project.id);
          return null;
        }
        const stat = yield* ProjectFaviconResolver.optionOnNotFound(
          fileSystem.stat(resolvedPath),
        ).pipe(Effect.orElseSucceed(() => Option.none()));
        if (Option.isNone(stat) || stat.value.type !== "File") {
          faviconDataUrlCache.delete(project.id);
          return null;
        }
        const fileSize = Number(stat.value.size);
        if (
          !Number.isFinite(fileSize) ||
          fileSize <= 0 ||
          fileSize > MAX_REMOTE_FAVICON_SOURCE_BYTES
        ) {
          faviconDataUrlCache.delete(project.id);
          return null;
        }
        const mtimeMs = Option.isSome(stat.value.mtime) ? stat.value.mtime.value.getTime() : 0;
        const cacheKey = `${resolvedPath}:${fileSize}:${mtimeMs}`;
        const cached = faviconDataUrlCache.get(project.id);
        if (cached && cached.cacheKey === cacheKey) {
          return cached.dataUrl;
        }
        const rawBytes = yield* WorkspacePaths.projectFileProbe(
          fileSystem.readFile(resolvedPath),
        ).pipe(Effect.orElseSucceed(() => null));
        let dataUrl: string | null = null;
        if (rawBytes) {
          const isIcns = resolvedPath.toLowerCase().endsWith(".icns");
          const bytes = isIcns ? extractIcnsPng(rawBytes, PROJECT_FAVICON_ICNS_MIN_SIZE) : rawBytes;
          const mimeType = isIcns
            ? "image/png"
            : mediaMimeTypeFromExtension(path.extname(resolvedPath));
          if (bytes && mimeType) {
            dataUrl = normalizeProjectFaviconDataUrl(
              `data:${mimeType};base64,${Buffer.from(bytes).toString("base64")}`,
            );
          }
        }
        faviconDataUrlCache.set(project.id, { cacheKey, dataUrl });
        return dataUrl;
      },
    );
    const mint = Effect.fn("DockyardMachine.mint")(function* (thumbprint: string) {
      // The policy limits who controls this machine, not signing in or sharing work.
      if (!remoteControlAllowed) return { status: 403 };
      // Dockyard 7 authenticates the machine owner before relaying here; never prompt for peer approval.
      const issued = yield* auth.issueConnectCredential({
        proofKeyThumbprint: thumbprint,
        requireApproval: false,
      });
      return {
        status: 200,
        credential: issued.credential,
        expiresAt: DateTime.formatIso(issued.expiresAt),
      };
    });
    const readShell = Effect.fn("DockyardMachine.shell")(function* () {
      const snapshot = yield* threads.getShellSnapshot();
      // A teammate's fork finds its own checkout of the same repository by this identity.
      const faviconByProjectId = new Map<string, string>();
      const list = yield* Effect.forEach(
        yield* projects.listShells(),
        (project) =>
          Effect.all([
            enrichment.readRepositoryIdentity(project.workspaceRoot),
            readProjectFaviconDataUrl(project),
          ]).pipe(
            Effect.map(([repositoryIdentity, faviconDataUrl]) => {
              if (faviconDataUrl) faviconByProjectId.set(project.id, faviconDataUrl);
              return { ...project, repositoryIdentity };
            }),
          ),
        { concurrency: 4 },
      );
      const encoded = yield* encodeShell({
        ...snapshot,
        eventLogId: events.eventLogId,
        projects: list,
      });
      return {
        ...encoded,
        projects: encoded.projects.map((project) => {
          const faviconDataUrl = faviconByProjectId.get(project.id);
          return faviconDataUrl ? { ...project, faviconDataUrl } : project;
        }),
      };
    });
    const readThread = Effect.fn("DockyardMachine.thread")(function* (id: ThreadId) {
      const snapshot = yield* threads.getThreadSnapshotWindow(id, {
        rowLimit: THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
        userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
        pruneOffWindowMessages: false,
      });
      const bounded = buildBoundedThreadProjection({
        projection: snapshot.projection,
        snapshotSequence: snapshot.snapshotSequence,
        pruneOffWindowMessages: false,
      });
      return {
        snapshotSequence: snapshot.snapshotSequence,
        eventLogId: events.eventLogId,
        projection: yield* encodeProjection(bounded.projection),
        historyCursor: bounded.historyCursor,
        hasMoreHistory: bounded.hasMoreHistory,
        latestLocalTurnOrdinal: bounded.latestLocalTurnOrdinal,
      };
    });
    const openCollab = Effect.fn("DockyardMachine.openCollab")(function* (
      threadId: string,
      /** Where the viewer's browser reaches this machine. */
      machineOrigin: string,
      emit: (json: string) => void,
      close: (reason?: string) => void,
    ) {
      const id = ThreadId.make(threadId);
      const snapshotOption = yield* orchestrator
        .getThreadSnapshotWindow(id, {
          rowLimit: THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
          userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
          pruneOffWindowMessages: false,
        })
        .pipe(Effect.option);
      if (
        Option.isNone(snapshotOption) ||
        snapshotOption.value.projection.thread.deletedAt !== null ||
        snapshotOption.value.projection.thread.archivedAt !== null
      ) {
        close("Thread not found.");
        return;
      }
      const snapshot = snapshotOption.value;
      const openingSnapshot = buildBoundedThreadStreamSnapshot({
        snapshotSequence: snapshot.snapshotSequence,
        projection: snapshot.projection,
        compactTurnItems: false,
        dedupeBodies: false,
        compactIds: false,
        compactItemBodies: false,
      });
      let deleted = false;
      const liveItems = orchestrator
        .streamStoredEventsFrom({
          threadId: id,
          afterSequence: snapshot.snapshotSequence,
        })
        .pipe(
          Stream.map(threadStreamEventItem),
          Stream.takeUntil((item) => {
            if (item.event.type === "thread.deleted") {
              deleted = true;
              return true;
            }
            return false;
          }),
          coalesceThreadLiveStream,
          Stream.filter(
            (item): item is Extract<OrchestrationV2ThreadStreamItem, { readonly kind: "event" }> =>
              item.kind === "event" &&
              !(
                item.event.type === "next-turn-message.updated" &&
                item.event.payload.createdBy === "system"
              ),
          ),
        );
      const stream = Stream.succeed<OrchestrationV2ThreadStreamItem>(openingSnapshot).pipe(
        Stream.concat(liveItems),
        withLiveTextDeltas,
      );
      const sidePanels = viewerSidePanels(id).pipe(
        Stream.map((pages) =>
          pages.map(({ panelId, path }) => ({ panelId, url: `${machineOrigin}${path}` })),
        ),
        Stream.runForEach((pages) =>
          Effect.map(encodeSharedSidePanelPages({ type: "side-panels", pages }), emit),
        ),
      );
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.forkScoped(sidePanels);
          yield* Stream.runForEach(stream, (item) =>
            Effect.map(encodeCollabThreadFrame({ type: "thread", item }), emit),
          );
        }),
      );
      close(deleted ? "Thread deleted." : undefined);
    });
    return yield* makeLink((key) =>
      Effect.scoped(
        Effect.gen(function* () {
          const descriptor = yield* environment.getDescriptor;
          const { environmentId } = descriptor;
          yield* Effect.forkScoped(
            dockyardThreads.serve(dockyardCloud({ origin, key, environmentId })),
          );
          const url = new URL("/_d7/host", origin);
          url.searchParams.set("id", descriptor.environmentId);
          url.searchParams.set("label", descriptor.label);
          const hash = yield* Effect.promise(() =>
            crypto.subtle.digest("SHA-256", new TextEncoder().encode(key)),
          );
          const host = "m-" + Buffer.from(hash).toString("hex").slice(0, 48) + "." + url.host;
          const forwardedProto = url.protocol === "https:" ? "https" : "http";
          const dirty = new Set<ThreadId>();
          yield* Effect.forkScoped(
            Stream.runForEach(threads.streamDomainEvents, (e) =>
              Effect.sync(() => {
                dirty.add(e.threadId);
              }),
            ),
          );
          let activePeerAccessSender: ((access: string) => void) | null = null;
          yield* Effect.forkScoped(
            Stream.runForEach(serverSettings.streamChanges, () =>
              peerAuth.effectiveAccess.pipe(
                Effect.tap((access) =>
                  Effect.sync(() => {
                    activePeerAccessSender?.(access);
                  }),
                ),
                Effect.ignore,
              ),
            ),
          );
          const run = Effect.runPromiseWith(yield* Effect.context<never>());
          const sync = async (signal: AbortSignal) => {
            const headers = { Authorization: "Bearer " + key };
            const requestSignal = () => AbortSignal.any([signal, AbortSignal.timeout(60000)]);
            const res = await fetch(url, { headers, signal: requestSignal() });
            if (!res.ok) throw new Error("Could not read machine revisions");
            const revisions = (await res.json()) as Record<string, string>;
            const put = async (name: string, revision: string, payload: unknown) => {
              const target = new URL(url);
              target.searchParams.set("name", name);
              target.searchParams.set("revision", revision);
              const response = await fetch(target, {
                method: "PUT",
                headers,
                body: JSON.stringify(payload),
                signal: requestSignal(),
              });
              if (!response.ok) throw new Error("Could not sync machine history");
              await response.text();
              revisions[name] = revision;
            };
            let last = -1;
            while (!signal.aborted) {
              const sequence = await run(events.latestApplicationSequence, { signal });
              if (last !== sequence || dirty.size) {
                const changed = new Set(dirty);
                dirty.clear();
                try {
                  const shell = await run(readShell(), { signal });
                  await put("shell", String(sequence), shell);
                  const candidates = [...shell.threads, ...shell.archivedThreads].toSorted((a, b) =>
                    String(b.updatedAt).localeCompare(String(a.updatedAt)),
                  );
                  for (const thread of candidates) {
                    const name = "thread:" + thread.id;
                    const revision = String(thread.updatedAt);
                    if (!changed.has(ThreadId.make(thread.id)) && revisions[name] === revision)
                      continue;
                    try {
                      const snapshot = await run(readThread(ThreadId.make(thread.id)), { signal });
                      await put(name, revision, snapshot);
                    } catch (error) {
                      if (signal.aborted) throw error;
                      dirty.add(ThreadId.make(thread.id));
                      await run(
                        Effect.logWarning("D7 will retry a thread snapshot", {
                          threadId: thread.id,
                        }),
                      );
                    }
                  }
                  last = sequence;
                } catch (error) {
                  for (const id of changed) dirty.add(id);
                  if (signal.aborted) throw error;
                  await run(Effect.logWarning("D7 will retry the machine snapshot"));
                }
              }
              await run(Effect.sleep("5 seconds"), { signal });
            }
          };
          return yield* Effect.forever(
            Effect.gen(function* () {
              const currentPeerAccess = yield* peerAuth.effectiveAccess;
              const ws = new URL(url);
              ws.protocol = url.protocol === "https:" ? "wss:" : "ws:";
              ws.searchParams.set("peerAccess", currentPeerAccess);
              yield* Effect.promise((signal) =>
                bridge(
                  {
                    url: ws,
                    key,
                    port: config.port,
                    host,
                    forwardedProto,
                    peerSecret: peerAuth.secret,
                    onSocket: (sender) => {
                      activePeerAccessSender = sender;
                    },
                    mint: (thumbprint) => run(mint(thumbprint)),
                    sync,
                    openCollab: (threadId, emit, close, collabSignal) =>
                      run(openCollab(threadId, `${url.protocol}//${host}`, emit, close), {
                        signal: collabSignal,
                      }),
                  },
                  signal,
                ),
              );
            }).pipe(Effect.andThen(Effect.sleep("10 seconds"))),
          );
        }).pipe(Effect.ignoreCause({ log: true })),
      ),
    );
  }),
);
