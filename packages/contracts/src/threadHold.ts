import * as Schema from "effect/Schema";

import { IsoDateTime, TrimmedNonEmptyString } from "./baseSchemas.ts";

/** Holds travel with every update of their thread, so both bounds keep it small. */
export const THREAD_HOLD_MAX_PER_THREAD = 20;
const THREAD_HOLD_EXPIRED_MESSAGE_MAX_CHARS = 4_000;

export const ThreadHoldId = TrimmedNonEmptyString.check(Schema.isMaxLength(128));
export type ThreadHoldId = typeof ThreadHoldId.Type;

/** Something outside this environment that the thread waits for. Dockyard 7 opens and releases it. */
export const ThreadHold = Schema.Struct({
  id: ThreadHoldId,
  /** What the thread waits for, as in "Waiting for an answer from Fix login". */
  summary: TrimmedNonEmptyString.check(Schema.isMaxLength(300)),
  openedAt: IsoDateTime,
  /** From then on this environment ends the hold itself, so it cannot outlive the cloud. Omit when there is no fixed deadline. */
  expiresAt: Schema.optional(IsoDateTime),
  /** What the agent is told when that happens. Omit when ending the hold should not wake the thread. */
  expiredMessage: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(THREAD_HOLD_EXPIRED_MESSAGE_MAX_CHARS)),
  ),
});
export type ThreadHold = typeof ThreadHold.Type;
