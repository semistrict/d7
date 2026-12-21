import {
  type SidePanelBridgeCommand,
  SidePanelError,
  type SidePanelPluginKey,
  type SidePanelWebMcpTool,
  type ThreadId,
} from "@t3tools/contracts";
import type * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";

const COMMAND_TIMEOUT_MS = 30_000;

interface ConnectedClient {
  readonly clientId: string;
  readonly connectionId: string;
  readonly queue: Queue.Queue<SidePanelBridgeCommand, Cause.Done>;
}

interface ReportedPanelSession {
  readonly clientId: string;
  readonly threadId: ThreadId;
  readonly pluginKey: SidePanelPluginKey;
  readonly tools: ReadonlyArray<SidePanelWebMcpTool>;
}

interface PendingCommand {
  readonly clientId: string;
  readonly deferred: Deferred.Deferred<unknown, SidePanelError>;
}

interface BrokerState {
  readonly clients: ReadonlyMap<string, ConnectedClient>;
  readonly sessions: ReadonlyMap<string, ReportedPanelSession>;
  readonly pending: ReadonlyMap<string, PendingCommand>;
}

const sessionKey = (clientId: string, threadId: ThreadId, pluginKey: SidePanelPluginKey) =>
  `${clientId}\u0000${threadId}\u0000${pluginKey}`;

export interface ThreadSidePanelToolsSnapshot {
  readonly pluginKey: SidePanelPluginKey;
  readonly open: boolean;
  readonly tools: ReadonlyArray<SidePanelWebMcpTool>;
}

export class SidePanelBroker extends Context.Service<
  SidePanelBroker,
  {
    readonly connect: (clientId: string) => Effect.Effect<Stream.Stream<SidePanelBridgeCommand>>;
    readonly reportTools: (input: {
      readonly clientId: string;
      readonly threadId: ThreadId;
      readonly pluginKey: SidePanelPluginKey;
      readonly open: boolean;
      readonly tools: ReadonlyArray<SidePanelWebMcpTool>;
    }) => Effect.Effect<void>;
    readonly respond: (input: {
      readonly clientId: string;
      readonly requestId: string;
      readonly ok: boolean;
      readonly result?: unknown;
      readonly error?: string;
    }) => Effect.Effect<void>;
    readonly getThreadTools: (input: {
      readonly threadId: ThreadId;
      readonly pluginKey?: SidePanelPluginKey;
    }) => Effect.Effect<ReadonlyArray<ThreadSidePanelToolsSnapshot>>;
    readonly openPanelOnClient: (input: {
      readonly threadId: ThreadId;
      readonly pluginKey: SidePanelPluginKey;
      readonly title: string;
    }) => Effect.Effect<boolean>;
    readonly callTool: (input: {
      readonly threadId: ThreadId;
      readonly pluginKey: SidePanelPluginKey;
      readonly tool: string;
      readonly arguments: Record<string, unknown>;
    }) => Effect.Effect<unknown, SidePanelError>;
  }
>()("t3/sidePanels/SidePanelBroker") {}

const make = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  const stateRef = yield* Ref.make<BrokerState>({
    clients: new Map(),
    sessions: new Map(),
    pending: new Map(),
  });

  const nextId = () =>
    random
      .randomBytes(12)
      .pipe(
        Effect.map((bytes) =>
          Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(""),
        ),
      );

  const disconnectClient = Effect.fnUntraced(function* (clientId: string, connectionId: string) {
    const failed = yield* Ref.modify(
      stateRef,
      (current): readonly [ReadonlyArray<PendingCommand>, BrokerState] => {
        const existing = current.clients.get(clientId);
        if (existing?.connectionId !== connectionId) {
          return [[], current];
        }
        const clients = new Map(current.clients);
        clients.delete(clientId);
        const sessions = new Map(current.sessions);
        for (const [key, session] of sessions) {
          if (session.clientId === clientId) sessions.delete(key);
        }
        const pending = new Map(current.pending);
        const dropped: PendingCommand[] = [];
        for (const [reqId, entry] of pending) {
          if (entry.clientId === clientId) {
            pending.delete(reqId);
            dropped.push(entry);
          }
        }
        return [dropped, { clients, sessions, pending }];
      },
    );

    yield* Effect.forEach(
      failed,
      (entry) =>
        Deferred.fail(
          entry.deferred,
          new SidePanelError({
            reason: "client-unavailable",
            message: "The client hosting this side panel disconnected.",
          }),
        ).pipe(Effect.ignore),
      { discard: true },
    );
  });

  const connect: SidePanelBroker["Service"]["connect"] = Effect.fn("SidePanelBroker.connect")(
    function* (clientId) {
      const connectionId = yield* nextId();
      const queue = yield* Queue.unbounded<SidePanelBridgeCommand, Cause.Done>();
      const previous = yield* Ref.modify(stateRef, (current) => {
        const prev = current.clients.get(clientId);
        const clients = new Map(current.clients);
        clients.set(clientId, { clientId, connectionId, queue });
        return [prev, { ...current, clients }] as const;
      });
      if (previous) {
        yield* Queue.end(previous.queue).pipe(Effect.ignore);
      }
      return Stream.fromQueue(queue).pipe(
        Stream.ensuring(
          Effect.all(
            [Queue.end(queue).pipe(Effect.ignore), disconnectClient(clientId, connectionId)],
            { discard: true },
          ),
        ),
      );
    },
  );

  const reportTools: SidePanelBroker["Service"]["reportTools"] = Effect.fn(
    "SidePanelBroker.reportTools",
  )(function* ({ clientId, threadId, pluginKey, open, tools }) {
    const key = sessionKey(clientId, threadId, pluginKey);
    yield* Ref.update(stateRef, (current) => {
      const sessions = new Map(current.sessions);
      if (!open) {
        sessions.delete(key);
      } else {
        sessions.set(key, { clientId, threadId, pluginKey, tools });
      }
      return { ...current, sessions };
    });
  });

  const respond: SidePanelBroker["Service"]["respond"] = Effect.fn("SidePanelBroker.respond")(
    function* ({ requestId, ok, result, error }) {
      const pending = yield* Ref.modify(stateRef, (current) => {
        const entry = current.pending.get(requestId);
        if (!entry) return [undefined, current] as const;
        const nextPending = new Map(current.pending);
        nextPending.delete(requestId);
        return [entry, { ...current, pending: nextPending }] as const;
      });
      if (!pending) return;
      if (ok) {
        yield* Deferred.succeed(pending.deferred, result).pipe(Effect.ignore);
      } else {
        yield* Deferred.fail(
          pending.deferred,
          new SidePanelError({
            reason: "execution-failed",
            message: error ?? "Side panel tool execution failed.",
          }),
        ).pipe(Effect.ignore);
      }
    },
  );

  const getThreadTools: SidePanelBroker["Service"]["getThreadTools"] = Effect.fn(
    "SidePanelBroker.getThreadTools",
  )(function* ({ threadId, pluginKey }) {
    const state = yield* Ref.get(stateRef);
    const byPlugin = new Map<SidePanelPluginKey, ReadonlyArray<SidePanelWebMcpTool>>();
    for (const session of state.sessions.values()) {
      if (session.threadId !== threadId) continue;
      if (pluginKey !== undefined && session.pluginKey !== pluginKey) continue;
      if (!state.clients.has(session.clientId)) continue;
      const existing = byPlugin.get(session.pluginKey);
      if (existing === undefined || session.tools.length >= existing.length) {
        byPlugin.set(session.pluginKey, session.tools);
      }
    }
    return [...byPlugin.entries()].map(([key, tools]) => ({
      pluginKey: key,
      open: true,
      tools,
    }));
  });

  const openPanelOnClient: SidePanelBroker["Service"]["openPanelOnClient"] = Effect.fn(
    "SidePanelBroker.openPanelOnClient",
  )(function* ({ threadId, pluginKey, title }) {
    const state = yield* Ref.get(stateRef);
    const clients = [...state.clients.values()];
    if (clients.length === 0) return false;
    const requestId = yield* nextId();
    const command: SidePanelBridgeCommand = {
      _tag: "open-panel",
      requestId,
      threadId,
      pluginKey,
      title,
    };
    yield* Effect.forEach(
      clients,
      (client) => Queue.offer(client.queue, command).pipe(Effect.ignore),
      { discard: true },
    );
    return true;
  });

  const callTool: SidePanelBroker["Service"]["callTool"] = Effect.fn("SidePanelBroker.callTool")(
    function* ({ threadId, pluginKey, tool, arguments: args }) {
      const state = yield* Ref.get(stateRef);
      let targetClient: ConnectedClient | undefined;
      for (const session of state.sessions.values()) {
        if (session.threadId !== threadId || session.pluginKey !== pluginKey) continue;
        const client = state.clients.get(session.clientId);
        if (!client) continue;
        if (session.tools.some((entry) => entry.name === tool)) {
          targetClient = client;
          break;
        }
        targetClient ??= client;
      }
      if (!targetClient) {
        return yield* new SidePanelError({
          reason: "client-unavailable",
          message:
            "This side panel is not currently open in a connected client for this thread. Call side_panel_open first.",
          pluginKey,
        });
      }

      const requestId = yield* nextId();
      const deferred = yield* Deferred.make<unknown, SidePanelError>();
      yield* Ref.update(stateRef, (current) => {
        const pending = new Map(current.pending);
        pending.set(requestId, { clientId: targetClient.clientId, deferred });
        return { ...current, pending };
      });

      const offered = yield* Queue.offer(targetClient.queue, {
        _tag: "call-tool",
        requestId,
        threadId,
        pluginKey,
        tool,
        arguments: args,
      }).pipe(Effect.orElseSucceed(() => false));

      if (!offered) {
        yield* Ref.update(stateRef, (current) => {
          const pending = new Map(current.pending);
          pending.delete(requestId);
          return { ...current, pending };
        });
        return yield* new SidePanelError({
          reason: "client-unavailable",
          message: "Could not deliver tool call to the client hosting this side panel.",
          pluginKey,
        });
      }

      return yield* Deferred.await(deferred).pipe(
        Effect.timeoutOption(Duration.millis(COMMAND_TIMEOUT_MS)),
        Effect.flatMap(
          Option.match({
            onNone: () =>
              Ref.update(stateRef, (current) => {
                const pending = new Map(current.pending);
                pending.delete(requestId);
                return { ...current, pending };
              }).pipe(
                Effect.flatMap(() =>
                  Effect.fail(
                    new SidePanelError({
                      reason: "timeout",
                      message: `WebMCP tool "${tool}" timed out after ${COMMAND_TIMEOUT_MS / 1000}s.`,
                      pluginKey,
                    }),
                  ),
                ),
              ),
            onSome: Effect.succeed,
          }),
        ),
        Effect.onInterrupt(() =>
          Ref.update(stateRef, (current) => {
            const pending = new Map(current.pending);
            pending.delete(requestId);
            return { ...current, pending };
          }),
        ),
      );
    },
  );

  return SidePanelBroker.of({
    connect,
    reportTools,
    respond,
    getThreadTools,
    openPanelOnClient,
    callTool,
  });
});

export const layer = Layer.effect(SidePanelBroker, make);
