import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  TerminalLayout,
  TerminalLayoutAction,
  TerminalLayoutRequest,
} from "@t3tools/contracts/terminalLayout";
import type * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

// Clients answer from memory, so a slower one is a suspended tab or a dead socket.
const REPLY_TIMEOUT = "2 seconds";

type RequestQueue = Queue.Queue<TerminalLayoutRequest, Cause.Done>;

interface PendingRequest {
  readonly requestId: string;
  readonly awaiting: Set<string>;
  readonly answered: Deferred.Deferred<void>;
  layout: TerminalLayout | null;
}

/**
 * Terminal tabs, splits and the drawer belong to each client. An agent's request goes to every
 * connected client, so a thread looks right wherever it is opened next, and the answer comes from
 * the client that has the thread on screen.
 */
export class TerminalLayoutBroker extends Context.Service<
  TerminalLayoutBroker,
  {
    readonly connect: (clientId: string) => Stream.Stream<TerminalLayoutRequest>;
    readonly respond: (input: {
      readonly clientId: string;
      readonly requestId: string;
      readonly layout: TerminalLayout;
    }) => Effect.Effect<void>;
    /** The layout after `action`, or null when no client answers. */
    readonly request: (
      threadId: ThreadId,
      action: TerminalLayoutAction,
    ) => Effect.Effect<TerminalLayout | null>;
  }
>()("t3/terminal/TerminalLayoutBroker") {}

const make = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  const clients = new Map<string, RequestQueue>();
  let pending: PendingRequest | null = null;
  // Clients read requests from an atom that keeps only the latest value, so one is out at a time.
  const oneAtATime = Semaphore.makeUnsafe(1);

  const settle = (clientId: string, layout: TerminalLayout | null) => {
    if (pending === null || !pending.awaiting.delete(clientId)) return;
    if (layout !== null && (pending.layout === null || layout.viewing)) pending.layout = layout;
    if (pending.awaiting.size === 0 || layout?.viewing === true) {
      Deferred.doneUnsafe(pending.answered, Effect.void);
    }
  };

  const connect: TerminalLayoutBroker["Service"]["connect"] = (clientId) =>
    Stream.unwrap(
      Effect.acquireRelease(
        Effect.gen(function* () {
          const queue: RequestQueue = yield* Queue.unbounded<TerminalLayoutRequest, Cause.Done>();
          const previous = clients.get(clientId);
          clients.set(clientId, queue);
          if (previous) yield* Queue.end(previous);
          return queue;
        }),
        (queue) =>
          Effect.sync(() => {
            if (clients.get(clientId) !== queue) return;
            clients.delete(clientId);
            settle(clientId, null);
          }).pipe(Effect.andThen(Queue.end(queue))),
      ).pipe(Effect.map((queue) => Stream.fromQueue(queue))),
    );

  const respond: TerminalLayoutBroker["Service"]["respond"] = ({ clientId, requestId, layout }) =>
    Effect.sync(() => {
      if (pending?.requestId === requestId) settle(clientId, layout);
    });

  const request: TerminalLayoutBroker["Service"]["request"] = Effect.fn(
    "TerminalLayoutBroker.request",
  )(
    function* (threadId, action) {
      if (clients.size === 0) return null;
      const requestId = yield* random.uuidV4();
      const answered = yield* Deferred.make<void>();
      const current: PendingRequest = {
        requestId,
        awaiting: new Set(clients.keys()),
        answered,
        layout: null,
      };
      pending = current;
      yield* Effect.forEach(
        [...clients.values()],
        (queue) => Queue.offer(queue, { requestId, threadId, action }),
        { discard: true },
      );
      yield* Deferred.await(answered).pipe(
        Effect.timeoutOption(REPLY_TIMEOUT),
        Effect.map(Option.isSome),
      );
      return current.layout;
    },
    Effect.ensuring(Effect.sync(() => void (pending = null))),
    oneAtATime.withPermits(1),
  );

  return TerminalLayoutBroker.of({ connect, respond, request });
});

export const layer = Layer.effect(TerminalLayoutBroker, make);
