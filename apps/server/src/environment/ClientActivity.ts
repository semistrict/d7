import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

const MAX_TRACKED_THREADS = 512;

export interface ClientActivityReportOptions {
  readonly hasInteractionTimestamp?: boolean;
  readonly threadInteractions?: ReadonlyArray<{
    readonly threadId: ThreadId;
    readonly idleMs: number;
  }>;
}

interface ClientActivityState {
  readonly lastUserActivityAt: number | null;
  readonly activeClients: ReadonlySet<string>;
  readonly lastThreadActivityAt: ReadonlyMap<ThreadId, number>;
}

const initialState: ClientActivityState = {
  lastUserActivityAt: null,
  activeClients: new Set(),
  lastThreadActivityAt: new Map(),
};

function upsertThreadActivity(
  current: ReadonlyMap<ThreadId, number>,
  threadId: ThreadId,
  timestampMs: number,
): ReadonlyMap<ThreadId, number> {
  const previous = current.get(threadId);
  if (previous !== undefined && timestampMs <= previous) {
    return current;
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
      options?: ClientActivityReportOptions,
    ) => Effect.Effect<void>;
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
      if (clientId !== undefined && !state.activeClients.has(clientId)) {
        const nextActiveClients = new Set(state.activeClients);
        nextActiveClients.add(clientId);
        activeClients = nextActiveClients;
      }
      const lastThreadActivityAt =
        threadId !== undefined
          ? upsertThreadActivity(state.lastThreadActivityAt, threadId, now)
          : state.lastThreadActivityAt;
      return {
        lastUserActivityAt: nextLastUserActivityAt,
        activeClients,
        lastThreadActivityAt,
      };
    });
  });

  const reportClientActivity = Effect.fn("ClientActivity.reportClientActivity")(function* (
    clientId: string,
    active: boolean,
    idleMs = 0,
    options?: ClientActivityReportOptions,
  ) {
    const now = yield* Clock.currentTimeMillis;
    yield* Ref.update(stateRef, (state) => {
      const activeClients = new Set(state.activeClients);
      if (active) {
        activeClients.add(clientId);
      } else {
        activeClients.delete(clientId);
      }

      let lastUserActivityAt = state.lastUserActivityAt;
      // Preserve explicit interaction timestamps even when a visibility transition marks active=false.
      if (active || options?.hasInteractionTimestamp === true) {
        const effectiveActivityAt = now - Math.max(0, idleMs);
        lastUserActivityAt =
          lastUserActivityAt === null
            ? effectiveActivityAt
            : Math.max(lastUserActivityAt, effectiveActivityAt);
      }

      let lastThreadActivityAt = state.lastThreadActivityAt;
      if (options?.threadInteractions !== undefined) {
        for (const interaction of options.threadInteractions) {
          const effectiveThreadAt = now - Math.max(0, interaction.idleMs);
          lastThreadActivityAt = upsertThreadActivity(
            lastThreadActivityAt,
            interaction.threadId,
            effectiveThreadAt,
          );
        }
      }

      return {
        lastUserActivityAt,
        activeClients,
        lastThreadActivityAt,
      };
    });
  });

  const onClientDisconnect = Effect.fn("ClientActivity.onClientDisconnect")(function* (
    clientId: string,
  ) {
    yield* Ref.update(stateRef, (state) => {
      if (!state.activeClients.has(clientId)) return state;
      const activeClients = new Set(state.activeClients);
      activeClients.delete(clientId);
      return { ...state, activeClients };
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
    onClientDisconnect,
    lastActivityAt,
    lastThreadActivityAt,
    isUserActiveWithin,
  });
});

export const layer = Layer.effect(ClientActivity, make);
