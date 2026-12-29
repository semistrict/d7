import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";

const MAX_TRACKED_THREADS = 512;

interface ClientActivityState {
  readonly lastUserActivityAt: number | null;
  readonly activeClients: ReadonlySet<string>;
  readonly lastActivityByClient: ReadonlyMap<string, number>;
  readonly viewedThreadsByClient: ReadonlyMap<string, ReadonlyMap<ThreadId, number>>;
  readonly lastThreadActivityAt: ReadonlyMap<ThreadId, number>;
}

const initialState: ClientActivityState = {
  lastUserActivityAt: null,
  activeClients: new Set(),
  lastActivityByClient: new Map(),
  viewedThreadsByClient: new Map(),
  lastThreadActivityAt: new Map(),
};

function upsertThreadActivity(
  current: ReadonlyMap<ThreadId, number>,
  threadId: ThreadId,
  timestampMs: number,
): Map<ThreadId, number> {
  const previous = current.get(threadId);
  if (previous !== undefined && timestampMs <= previous) {
    return current as Map<ThreadId, number>;
  }
  const next = new Map(current);
  next.delete(threadId);
  next.set(threadId, timestampMs);
  while (next.size > MAX_TRACKED_THREADS) {
    const oldest = next.keys().next().value;
    if (oldest === undefined) break;
    next.delete(oldest);
  }
  return next;
}

function upsertViewedThreadsActivity(
  current: ReadonlyMap<ThreadId, number>,
  viewedThreads: ReadonlyMap<ThreadId, number> | undefined,
  timestampMs: number,
): ReadonlyMap<ThreadId, number> {
  if (viewedThreads === undefined || viewedThreads.size === 0) return current;
  let next = current;
  for (const threadId of viewedThreads.keys()) {
    next = upsertThreadActivity(next, threadId, timestampMs);
  }
  return next;
}

/**
 * Tracks recent human interaction across connected clients so long-running interactive prompts
 * (such as `ask_user_question`) and idle-guidance timers can tell whether the user is active.
 */
export class ClientActivity extends Context.Service<
  ClientActivity,
  {
    readonly recordActivity: (clientId?: string, threadId?: ThreadId) => Effect.Effect<void>;
    readonly reportClientActivity: (
      clientId: string,
      active: boolean,
      idleMs?: number,
    ) => Effect.Effect<void>;
    readonly viewThread: (
      clientId: string,
      threadId: ThreadId,
    ) => Effect.Effect<void, never, Scope.Scope>;
    readonly onClientDisconnect: (clientId: string) => Effect.Effect<void>;
    readonly lastActivityAt: Effect.Effect<number | null>;
    readonly lastThreadActivityAt: (threadId: ThreadId) => Effect.Effect<number | null>;
    readonly isUserActiveWithin: (windowMs: number) => Effect.Effect<boolean>;
  }
>()("t3/environment/ClientActivity") {}

const make = Effect.gen(function* () {
  const stateRef = yield* Ref.make(initialState);

  const recordActivity = Effect.fn("ClientActivity.recordActivity")(function* (
    clientId?: string,
    threadId?: ThreadId,
  ) {
    const now = yield* Clock.currentTimeMillis;
    yield* Ref.update(stateRef, (state) => {
      const nextLastUserActivityAt =
        state.lastUserActivityAt === null ? now : Math.max(state.lastUserActivityAt, now);
      let activeClients = state.activeClients;
      let lastActivityByClient = state.lastActivityByClient;
      if (clientId !== undefined) {
        const nextActiveClients = new Set(state.activeClients);
        nextActiveClients.add(clientId);
        activeClients = nextActiveClients;
        const prevClientActivityAt = state.lastActivityByClient.get(clientId);
        const nextClientActivityAt =
          prevClientActivityAt === undefined ? now : Math.max(prevClientActivityAt, now);
        const nextLastActivityByClient = new Map(state.lastActivityByClient);
        nextLastActivityByClient.set(clientId, nextClientActivityAt);
        lastActivityByClient = nextLastActivityByClient;
      }
      const lastThreadActivityAt =
        threadId !== undefined
          ? upsertThreadActivity(state.lastThreadActivityAt, threadId, now)
          : clientId !== undefined
            ? upsertViewedThreadsActivity(
                state.lastThreadActivityAt,
                state.viewedThreadsByClient.get(clientId),
                now,
              )
            : state.lastThreadActivityAt;
      return {
        ...state,
        lastUserActivityAt: nextLastUserActivityAt,
        activeClients,
        lastActivityByClient,
        lastThreadActivityAt,
      };
    });
  });

  const reportClientActivity = Effect.fn("ClientActivity.reportClientActivity")(function* (
    clientId: string,
    active: boolean,
    idleMs = 0,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const effectiveActivityAt = now - Math.max(0, idleMs);
    yield* Ref.update(stateRef, (state) => {
      const activeClients = new Set(state.activeClients);
      if (active) {
        activeClients.add(clientId);
        const nextLastActivityAt =
          state.lastUserActivityAt === null
            ? effectiveActivityAt
            : Math.max(state.lastUserActivityAt, effectiveActivityAt);
        const prevClientActivityAt = state.lastActivityByClient.get(clientId);
        const nextClientActivityAt =
          prevClientActivityAt === undefined
            ? effectiveActivityAt
            : Math.max(prevClientActivityAt, effectiveActivityAt);
        const lastActivityByClient = new Map(state.lastActivityByClient);
        lastActivityByClient.set(clientId, nextClientActivityAt);
        const lastThreadActivityAt = upsertViewedThreadsActivity(
          state.lastThreadActivityAt,
          state.viewedThreadsByClient.get(clientId),
          effectiveActivityAt,
        );
        return {
          ...state,
          lastUserActivityAt: nextLastActivityAt,
          activeClients,
          lastActivityByClient,
          lastThreadActivityAt,
        };
      }
      activeClients.delete(clientId);
      return { ...state, activeClients };
    });
  });

  const viewThread = Effect.fn("ClientActivity.viewThread")(function* (
    clientId: string,
    threadId: ThreadId,
  ) {
    yield* Effect.acquireRelease(
      Ref.update(stateRef, (state) => {
        const viewedThreadsByClient = new Map(state.viewedThreadsByClient);
        const clientThreads = new Map(viewedThreadsByClient.get(clientId));
        clientThreads.set(threadId, (clientThreads.get(threadId) ?? 0) + 1);
        viewedThreadsByClient.set(clientId, clientThreads);
        const clientLastActivityAt = state.lastActivityByClient.get(clientId);
        const lastThreadActivityAt =
          clientLastActivityAt === undefined
            ? state.lastThreadActivityAt
            : upsertThreadActivity(state.lastThreadActivityAt, threadId, clientLastActivityAt);
        return {
          ...state,
          viewedThreadsByClient,
          lastThreadActivityAt,
        };
      }),
      () =>
        Ref.update(stateRef, (state) => {
          const existing = state.viewedThreadsByClient.get(clientId);
          if (existing === undefined || !existing.has(threadId)) return state;
          const viewedThreadsByClient = new Map(state.viewedThreadsByClient);
          const clientThreads = new Map(existing);
          const remaining = (clientThreads.get(threadId) ?? 1) - 1;
          if (remaining > 0) {
            clientThreads.set(threadId, remaining);
            viewedThreadsByClient.set(clientId, clientThreads);
          } else {
            clientThreads.delete(threadId);
            if (clientThreads.size > 0) {
              viewedThreadsByClient.set(clientId, clientThreads);
            } else {
              viewedThreadsByClient.delete(clientId);
            }
          }
          return { ...state, viewedThreadsByClient };
        }),
    );
  });

  const onClientDisconnect = Effect.fn("ClientActivity.onClientDisconnect")(function* (
    clientId: string,
  ) {
    yield* Ref.update(stateRef, (state) => {
      if (
        !state.activeClients.has(clientId) &&
        !state.lastActivityByClient.has(clientId) &&
        !state.viewedThreadsByClient.has(clientId)
      ) {
        return state;
      }
      const activeClients = new Set(state.activeClients);
      activeClients.delete(clientId);
      const lastActivityByClient = new Map(state.lastActivityByClient);
      lastActivityByClient.delete(clientId);
      const viewedThreadsByClient = new Map(state.viewedThreadsByClient);
      viewedThreadsByClient.delete(clientId);
      return {
        ...state,
        activeClients,
        lastActivityByClient,
        viewedThreadsByClient,
      };
    });
  });

  const lastActivityAt = Ref.get(stateRef).pipe(Effect.map((state) => state.lastUserActivityAt));

  const lastThreadActivityAt = Effect.fn("ClientActivity.lastThreadActivityAt")(function* (
    threadId: ThreadId,
  ) {
    const state = yield* Ref.get(stateRef);
    return state.lastThreadActivityAt.get(threadId) ?? null;
  });

  const isUserActiveWithin = Effect.fn("ClientActivity.isUserActiveWithin")(function* (
    windowMs: number,
  ) {
    const [state, now] = yield* Effect.all([Ref.get(stateRef), Clock.currentTimeMillis]);
    if (state.lastUserActivityAt === null) return false;
    return now - state.lastUserActivityAt < windowMs;
  });

  return ClientActivity.of({
    recordActivity,
    reportClientActivity,
    viewThread,
    onClientDisconnect,
    lastActivityAt,
    lastThreadActivityAt,
    isUserActiveWithin,
  });
});

export const layer = Layer.effect(ClientActivity, make);
