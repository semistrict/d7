import {
  OrchestrationV2ShellSnapshotJson,
  OrchestrationV2ThreadProjectionJson,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { DockyardLink, makeLink, origin } from "./DockyardLink.ts";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as DateTime from "effect/DateTime";
import * as Stream from "effect/Stream";
import { Agent, buildConnector, WebSocket, request, fetch } from "undici";
import { ServerConfig } from "../config.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { EnvironmentAuth } from "../auth/EnvironmentAuth.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { ProjectStoreV2 } from "../orchestration-v2/ProjectStore.ts";
import { OrchestrationEventStore } from "../persistence/OrchestrationEventStore.ts";
import { ManagedPolicy } from "../policy/ManagedPolicy.ts";
import { allowsConnect } from "../policy/managedLimits.ts";

const encodeShell = Schema.encodeEffect(OrchestrationV2ShellSnapshotJson);
const encodeProjection = Schema.encodeEffect(OrchestrationV2ThreadProjectionJson);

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
  const headers: Record<string, string> = { host, "x-forwarded-proto": forwardedProto };
  for (const key of [
    "authorization",
    "dpop",
    "content-type",
    "content-encoding",
    "x-t3-orchestration-protocol",
    "if-none-match",
    "if-modified-since",
    "accept",
  ]) {
    const value = call.headers[key];
    if (value) headers[key] = value;
  }
  const res = await request(url, {
    method: call.method === "POST" ? "POST" : "GET",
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
    const clients = new Map<string, WebSocket>();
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
      const [op, id, value] = JSON.parse(String(event.data)) as [string, string, string];
      if (op === "pong") {
        lastPong = true;
        return;
      }
      if (op === "http" || op === "connect") {
        const result =
          op === "http"
            ? localRequest(base, input.host, input.forwardedProto, value as unknown as HttpCall)
            : input.mint(value);
        void result.then(
          (reply) => send("reply", id, JSON.stringify(reply)),
          () => send("reply", id, '{"status":503}'),
        );
        return;
      }
      if (op === "open") {
        if (!value.startsWith("/ws?") || clients.size >= 128) {
          send("close", id);
          return;
        }
        const client = new WebSocket("ws://" + input.host + value, {
          dispatcher,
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
      const frame = op === "text" ? value : Buffer.from(value, "base64");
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
      });
    const config = yield* ServerConfig;
    const auth = yield* EnvironmentAuth;
    const settings = yield* ServerSettingsService;
    const environment = yield* ServerEnvironment;
    const threads = yield* ThreadManagementService;
    const projects = yield* ProjectStoreV2;
    const events = yield* OrchestrationEventStore;
    const mint = Effect.fn("DockyardMachine.mint")(function* (thumbprint: string) {
      const issued = yield* auth.issueConnectCredential({
        proofKeyThumbprint: thumbprint,
        requireApproval: (yield* settings.getSettings).requireConnectDeviceApproval,
      });
      return {
        status: 200,
        credential: issued.credential,
        expiresAt: DateTime.formatIso(issued.expiresAt),
      };
    });
    const readShell = Effect.fn("DockyardMachine.shell")(function* () {
      const snapshot = yield* threads.getShellSnapshot();
      const list = yield* projects.listShells();
      return yield* encodeShell({ ...snapshot, projects: list });
    });
    const readThread = Effect.fn("DockyardMachine.thread")(function* (id: ThreadId) {
      const snapshot = yield* threads.getThreadSnapshot(id);
      return {
        snapshotSequence: snapshot.snapshotSequence,
        projection: yield* encodeProjection(snapshot.projection),
      };
    });
    return yield* makeLink((key) =>
      Effect.scoped(
        Effect.gen(function* () {
          const descriptor = yield* environment.getDescriptor;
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
