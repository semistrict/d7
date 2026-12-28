import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

interface ClientActivityState {
  readonly lastUserActivityAt: number | null;
  readonly activeClients: ReadonlySet<string>;
}

const initialState: ClientActivityState = {
  lastUserActivityAt: null,
  activeClients: new Set(),
};

/**
 * Tracks recent human interaction across connected clients so long-running interactive prompts
 * (such as `ask_user_question`) can tell whether the user is around or inactive.
 */
export class ClientActivity extends Context.Service<
  ClientActivity,
  {
    readonly recordActivity: (clientId?: string) => Effect.Effect<void>;
    readonly reportClientActivity: (
      clientId: string,
      active: boolean,
      idleMs?: number,
    ) => Effect.Effect<void>;
    readonly onClientDisconnect: (clientId: string) => Effect.Effect<void>;
    readonly lastActivityAt: Effect.Effect<number | null>;
    readonly isUserActiveWithin: (windowMs: number) => Effect.Effect<boolean>;
  }
>()("t3/environment/ClientActivity") {}

const make = Effect.gen(function* () {
  const stateRef = yield* Ref.make(initialState);

  const recordActivity = Effect.fn("ClientActivity.recordActivity")(function* (clientId?: string) {
    const now = yield* Clock.currentTimeMillis;
    yield* Ref.update(stateRef, (state) => {
      if (clientId === undefined) {
        return { ...state, lastUserActivityAt: now };
      }
      const activeClients = new Set(state.activeClients);
      activeClients.add(clientId);
      return { lastUserActivityAt: now, activeClients };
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
        return { lastUserActivityAt: nextLastActivityAt, activeClients };
      }
      activeClients.delete(clientId);
      return { ...state, activeClients };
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
    isUserActiveWithin,
  });
});

export const layer = Layer.effect(ClientActivity, make);
