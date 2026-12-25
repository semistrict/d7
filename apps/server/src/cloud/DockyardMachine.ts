import { CommandId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { MessageAuthorAttribution } from "@t3tools/contracts/composerContext";
import {
  OrchestrationV2ShellSnapshotJson,
  OrchestrationV2ThreadProjectionJson,
  OrchestrationV2ThreadStreamItem,
} from "@t3tools/contracts/orchestrationV2";
import { SIDE_PANEL_PAGE_ROUTE_PREFIX, SharedSidePanelPages } from "@t3tools/contracts/sidePanel";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import { DockyardLink, makeLink, origin } from "./DockyardLink.ts";
import * as DockyardThreads from "./DockyardThreads.ts";
import { dockyardCloud } from "./dockyardThreadsSocket.ts";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as DateTime from "effect/DateTime";
import * as Stream from "effect/Stream";
import type * as Undici from "undici";
import { ServerConfig } from "../config.ts";
import { EnvironmentAuth } from "../auth/EnvironmentAuth.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { loadUndici } from "../outboundHttp.ts";
import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import {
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
import { allowsConnect } from "../policy/managedLimits.ts";
import * as ViewerSidePanels from "../sidePanels/ViewerSidePanels.ts";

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
const decodeAuthorAttribution = Schema.decodeUnknownOption(MessageAuthorAttribution);

const MAX_COLLAB_STREAMS = 64;

const API_REQUEST_HEADERS = [
  "authorization",
  "dpop",
  "content-type",
  "content-encoding",
  "x-t3-orchestration-protocol",
  "if-none-match",
  "if-modified-since",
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
    method: isSidePanel || method === "POST" ? method : "GET",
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
    mint: (key: string) => Promise<unknown>;
    sync: (signal: AbortSignal) => Promise<void>;
    openCollab: (
      threadId: string,
      emit: (json: string) => void,
      close: (reason?: string) => void,
      signal: AbortSignal,
    ) => Promise<void>;
    promptCollab: (payload: unknown) => Promise<unknown>;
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
      void dispatcher.destroy();
      clearInterval(heartbeat);
      signal.removeEventListener("abort", stop);
      for (const client of clients.values()) client.close();
      for (const controller of collabs.values()) controller.abort();
      collabs.clear();
      socket.close();
      resolve();
    };
    signal.addEventListener("abort", stop, { once: true });
    socket.onclose = stop;
    socket.onerror = stop;
    socket.onopen = () => {
      void input.sync(lifetime.signal).catch(() => socket.close());
    };
    socket.onmessage = (event) => {
      const [op, id, value] = JSON.parse(String(event.data)) as [string, string, unknown];
      if (op === "pong") {
        lastPong = true;
        return;
      }
      if (op === "http" || op === "connect" || op === "collab-prompt") {
        const result =
          op === "http"
            ? localRequest(base, input.host, input.forwardedProto, value as HttpCall)
            : op === "connect"
              ? input.mint(value as string)
              : input.promptCollab(value);
        void result.then(
          (reply) => send("reply", id, JSON.stringify(reply)),
          () => send("reply", id, '{"status":503}'),
        );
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
    if (!allowsConnect(yield* ManagedPolicy))
      return DockyardLink.of({
        command: Effect.fn("DockyardLink.disabled")(() =>
          Effect.succeed({ status: "disabled" as const }),
        ),
        credentials: Effect.succeed(null),
        prepareBrowserLogin: Effect.succeed(null),
        completeBrowserLogin: Effect.fn("DockyardLink.completeBrowserLogin.disabled")(() =>
          Effect.succeed({ status: "disabled" as const }),
        ),
      });
    const config = yield* ServerConfig;
    const auth = yield* EnvironmentAuth;
    const environment = yield* ServerEnvironment;
    const orchestrator = yield* OrchestratorV2;
    const threads = yield* ThreadManagementService;
    const projects = yield* ProjectStoreV2;
    const enrichment = yield* ProjectEnrichmentService;
    const events = yield* OrchestrationEventStore;
    const random = yield* SecureRandom.SecureRandom;
    const viewerSidePanels = yield* ViewerSidePanels.make;
    const dockyardThreads = yield* DockyardThreads.DockyardThreads;
    const mint = Effect.fn("DockyardMachine.mint")(function* (thumbprint: string) {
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
      const list = yield* Effect.forEach(
        yield* projects.listShells(),
        (project) =>
          enrichment
            .readRepositoryIdentity(project.workspaceRoot)
            .pipe(Effect.map((repositoryIdentity) => ({ ...project, repositoryIdentity }))),
        { concurrency: 4 },
      );
      return yield* encodeShell({ ...snapshot, projects: list });
    });
    const readThread = Effect.fn("DockyardMachine.thread")(function* (id: ThreadId) {
      const snapshot = yield* threads.getThreadSnapshot(id);
      return {
        snapshotSequence: snapshot.snapshotSequence,
        projection: yield* encodeProjection(snapshot.projection),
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
    const promptCollab = Effect.fn("DockyardMachine.promptCollab")(function* (payload: unknown) {
      if (!payload || typeof payload !== "object") {
        return { status: 400, error: "Invalid collaborator prompt payload." };
      }
      const raw = payload as Record<string, unknown>;
      const rawThreadId = typeof raw.threadId === "string" ? raw.threadId.trim() : "";
      const text = typeof raw.text === "string" ? raw.text : "";
      const authorOption = decodeAuthorAttribution(raw.author);
      if (!rawThreadId || text.trim().length === 0 || Option.isNone(authorOption)) {
        return { status: 400, error: "Invalid collaborator prompt payload." };
      }
      const threadId = ThreadId.make(rawThreadId);
      const snapshotOption = yield* threads.getThreadSnapshot(threadId).pipe(Effect.option);
      if (
        Option.isNone(snapshotOption) ||
        snapshotOption.value.projection.thread.deletedAt !== null ||
        snapshotOption.value.projection.thread.archivedAt !== null
      ) {
        return { status: 404, error: "Thread not found." };
      }
      const hasActiveRun = snapshotOption.value.projection.runs.some(
        (r) =>
          r.status === "running" ||
          r.status === "queued" ||
          r.status === "preparing" ||
          r.status === "starting" ||
          r.status === "waiting",
      );
      const dispatchMode = hasActiveRun
        ? ({ type: "queue_after_active" } as const)
        : ({ type: "start_immediately" } as const);
      const commandId = CommandId.make("collab:" + (yield* random.uuidV4().pipe(Effect.orDie)));
      const messageId = MessageId.make("msg:" + (yield* random.uuidV4().pipe(Effect.orDie)));
      const dispatched = yield* threads
        .dispatch({
          type: "message.dispatch",
          commandId,
          threadId,
          messageId,
          text,
          attachments: [],
          context: { version: 1, author: authorOption.value, records: [] },
          createdBy: "user",
          creationSource: "web",
          dispatchMode,
        })
        .pipe(Effect.result);
      if (dispatched._tag === "Failure") {
        return {
          status: 409,
          error: dispatched.failure.message || "Failed to send prompt.",
        };
      }
      return {
        status: 200,
        sequence: dispatched.success.sequence,
        messageId,
      };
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
          const ws = new URL(url);
          ws.protocol = url.protocol === "https:" ? "wss:" : "ws:";
          const dirty = new Set<ThreadId>();
          yield* Effect.forkScoped(
            Stream.runForEach(threads.streamDomainEvents, (e) =>
              Effect.sync(() => {
                dirty.add(e.threadId);
              }),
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
                  for (const thread of [...shell.threads, ...shell.archivedThreads]) {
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
            Effect.promise((signal) =>
              bridge(
                {
                  url: ws,
                  key,
                  port: config.port,
                  host,
                  forwardedProto,
                  mint: (thumbprint) => run(mint(thumbprint)),
                  sync,
                  openCollab: (threadId, emit, close, collabSignal) =>
                    run(openCollab(threadId, `${url.protocol}//${host}`, emit, close), {
                      signal: collabSignal,
                    }),
                  promptCollab: (payload) => run(promptCollab(payload)),
                },
                signal,
              ),
            ).pipe(Effect.andThen(Effect.sleep("10 seconds"))),
          );
        }).pipe(Effect.ignoreCause({ log: true })),
      ),
    );
  }),
);
