import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  SidePanelId,
  SidePanelOutcome,
  SidePanelReportInput,
  SidePanelRequest,
  SidePanelRequests,
  SidePanelRespondInput,
} from "@t3tools/contracts/sidePanel";
import type * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

const CALL_TIMEOUT = "30 seconds";
// A page signs in, connects to its database and registers its tools before it is ready.
const SHOW_TIMEOUT = "10 seconds";

/** What a client last said about a panel it has open. */
export type ShownSidePanel = NonNullable<SidePanelReportInput["panel"]>;

interface Client {
  readonly connectionId: string;
  readonly queue: Queue.Queue<SidePanelRequests, Cause.Done>;
  readonly unanswered: Map<string, SidePanelRequest>;
  readonly panels: Map<string, ShownSidePanel>;
}

interface PendingCall {
  readonly clientId: string;
  readonly outcome: Deferred.Deferred<SidePanelOutcome>;
}

export class SidePanelCallError extends Schema.TaggedError<SidePanelCallError>()(
  "SidePanelCallError",
  { reason: Schema.Literals(["not-ready", "no-tool", "failed"]), message: Schema.String },
) {}

const panelKey = (threadId: ThreadId, panelId: SidePanelId) => `${threadId}\u0000${panelId}`;
const UNSETTLED: ReadonlySet<ShownSidePanel["status"]> = new Set([
  "loading",
  "copying",
  "starting",
]);
const isSettled = (panel: ShownSidePanel) => !UNSETTLED.has(panel.status);
const failed = (error: string): SidePanelOutcome => ({ _tag: "failed", error });

/**
 * A side panel's page runs in the clients that have it open, so agents reach its tools through one
 * of them. Nothing here is stored: the thread records which panels it has.
 */
export class SidePanelBroker extends Context.Service<
  SidePanelBroker,
  {
    readonly connect: (clientId: string) => Stream.Stream<SidePanelRequests>;
    readonly report: (input: SidePanelReportInput) => Effect.Effect<void>;
    readonly respond: (input: SidePanelRespondInput) => Effect.Effect<void>;
    /** The panel in the client that got furthest with it, or null when none has it open. */
    readonly shown: (threadId: ThreadId, panelId: SidePanelId) => ShownSidePanel | null;
    /** Opens the panel's tab in every client and waits for the page to load in one of them. */
    readonly open: (
      threadId: ThreadId,
      panelId: SidePanelId,
    ) => Effect.Effect<ShownSidePanel | null>;
    readonly call: (input: {
      readonly threadId: ThreadId;
      readonly panelId: SidePanelId;
      readonly tool: string;
      readonly arguments: Readonly<Record<string, unknown>>;
    }) => Effect.Effect<unknown, SidePanelCallError>;
  }
>()("t3/sidePanels/SidePanelBroker") {}

const make = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  const clients = new Map<string, Client>();
  const calls = new Map<string, PendingCall>();
  const waiting = new Set<() => void>();

  // A client reads requests from an atom that keeps only the latest message, so each one repeats
  // whatever that client has not answered.
  const sendUnanswered = ({ connectionId, queue, unanswered }: Client) =>
    Queue.offer(queue, { connectionId, requests: [...unanswered.values()] });
  const send = (client: Client, request: SidePanelRequest) => {
    client.unanswered.set(request.requestId, request);
    return sendUnanswered(client);
  };

  const settleCall = (requestId: string, outcome: SidePanelOutcome) => {
    const call = calls.get(requestId);
    if (call === undefined) return;
    calls.delete(requestId);
    Deferred.doneUnsafe(call.outcome, Effect.succeed(outcome));
  };

  const connect: SidePanelBroker["Service"]["connect"] = (clientId) =>
    Stream.unwrap(
      Effect.acquireRelease(
        Effect.gen(function* () {
          const previous = clients.get(clientId);
          const client: Client = {
            connectionId: yield* random.uuidV4(),
            queue: yield* Queue.unbounded<SidePanelRequests, Cause.Done>(),
            unanswered: previous?.unanswered ?? new Map(),
            panels: new Map(),
          };
          clients.set(clientId, client);
          if (previous) yield* Queue.end(previous.queue);
          yield* sendUnanswered(client);
          return client;
        }),
        (client) =>
          Effect.sync(() => {
            if (clients.get(clientId) !== client) return;
            clients.delete(clientId);
            for (const [requestId, call] of calls) {
              if (call.clientId === clientId) {
                settleCall(requestId, failed("The window showing this side panel closed."));
              }
            }
          }).pipe(Effect.andThen(Queue.end(client.queue))),
      ).pipe(Effect.map((client) => Stream.fromQueue(client.queue))),
    );

  const report: SidePanelBroker["Service"]["report"] = ({ clientId, threadId, panelId, panel }) =>
    Effect.sync(() => {
      const panels = clients.get(clientId)?.panels;
      if (panels === undefined) return;
      if (panel === null) panels.delete(panelKey(threadId, panelId));
      else panels.set(panelKey(threadId, panelId), panel);
      for (const check of waiting) check();
    });

  const respond: SidePanelBroker["Service"]["respond"] = ({ clientId, requestId, outcome }) =>
    Effect.sync(() => {
      clients.get(clientId)?.unanswered.delete(requestId);
      if (calls.get(requestId)?.clientId === clientId) settleCall(requestId, outcome);
    });

  const shownIn = (key: string) =>
    [...clients].flatMap(([clientId, client]) => {
      const panel = client.panels.get(key);
      return panel === undefined ? [] : [{ clientId, client, panel }];
    });

  const shown: SidePanelBroker["Service"]["shown"] = (threadId, panelId) => {
    const panels = shownIn(panelKey(threadId, panelId)).map(({ panel }) => panel);
    return (
      panels.find((panel) => panel.status === "ready") ??
      panels.find(isSettled) ??
      panels[0] ??
      null
    );
  };

  const open: SidePanelBroker["Service"]["open"] = Effect.fn("SidePanelBroker.open")(
    function* (threadId, panelId) {
      if (clients.size === 0) return null;
      const requestId = yield* random.uuidV4();
      yield* Effect.forEach(
        [...clients.values()],
        (client) => send(client, { requestId, threadId, panelId, action: { _tag: "open" } }),
        { discard: true },
      );
      const settled = yield* Deferred.make<void>();
      const check = () => {
        const panel = shown(threadId, panelId);
        if (panel !== null && isSettled(panel)) Deferred.doneUnsafe(settled, Effect.void);
      };
      yield* Effect.acquireUseRelease(
        Effect.sync(() => {
          waiting.add(check);
          check();
        }),
        () => Deferred.await(settled).pipe(Effect.timeoutOption(SHOW_TIMEOUT)),
        () => Effect.sync(() => waiting.delete(check)),
      );
      return shown(threadId, panelId);
    },
  );

  const call: SidePanelBroker["Service"]["call"] = Effect.fn("SidePanelBroker.call")(
    function* (input) {
      const { threadId, panelId, tool } = input;
      const ready = shownIn(panelKey(threadId, panelId)).filter(
        ({ panel }) => panel.status === "ready",
      );
      if (ready.length === 0) {
        return yield* new SidePanelCallError({
          reason: "not-ready",
          message: "This side panel's page is not ready in any window. side_panel_open says why.",
        });
      }
      const target = ready.find(({ panel }) => panel.tools.some((entry) => entry.name === tool));
      if (target === undefined) {
        const names = ready[0]!.panel.tools.map((entry) => entry.name).join(", ");
        return yield* new SidePanelCallError({
          reason: "no-tool",
          message: `This side panel has no tool named "${tool}". It has: ${names || "none"}.`,
        });
      }
      const { clientId, client } = target;
      const requestId = yield* random.uuidV4();
      const pending = yield* Deferred.make<SidePanelOutcome>();
      const outcome = yield* Effect.acquireUseRelease(
        Effect.sync(() => calls.set(requestId, { clientId, outcome: pending })),
        () =>
          send(client, {
            requestId,
            threadId,
            panelId,
            action: { _tag: "call", tool, arguments: input.arguments },
          }).pipe(
            Effect.andThen(Deferred.await(pending)),
            Effect.timeoutOption(CALL_TIMEOUT),
            Effect.map(
              Option.getOrElse(() => failed(`"${tool}" did not answer in ${CALL_TIMEOUT}.`)),
            ),
          ),
        () =>
          Effect.sync(() => {
            calls.delete(requestId);
            client.unanswered.delete(requestId);
          }),
      );
      if (outcome._tag === "done") return outcome.result;
      return yield* new SidePanelCallError({ reason: "failed", message: outcome.error });
    },
  );

  return SidePanelBroker.of({ connect, report, respond, shown, open, call });
});

export const layer = Layer.effect(SidePanelBroker, make);
