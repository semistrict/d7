import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ThreadRecaps from "../src/cloud/ThreadRecaps.ts";

/** Sums up a turn by the recap it follows, so tests see which one the server passed on. */
export const layer = Layer.succeed(
  ThreadRecaps.ThreadRecaps,
  ThreadRecaps.ThreadRecaps.of({
    write: ({ turn, previous }) =>
      Effect.succeed({
        turnId: turn.id,
        done: `Turn after: ${previous?.done ?? "nothing"}`,
        next: null,
        blocked: null,
        needsUser: null,
      }),
  }),
);
