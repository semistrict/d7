import * as Schema from "effect/Schema";

import { EnvironmentId, IsoDateTime, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

/** Holds travel with every update of their thread, so both bounds keep it small. */
export const THREAD_HOLD_MAX_PER_THREAD = 20;
export const THREAD_HOLD_MAX_THREADS = 20;
export const THREAD_QUESTION_HOLD_SUMMARY_PREFIX = "Waiting for an answer from ";
const THREAD_HOLD_THREAD_TITLE_MAX_CHARS = 200;
const THREAD_HOLD_EXPIRED_MESSAGE_MAX_CHARS = 4_000;

export const ThreadHoldId = TrimmedNonEmptyString.check(Schema.isMaxLength(128));
export type ThreadHoldId = typeof ThreadHoldId.Type;

/** A thread that a hold or monitor waits on, so clients can list its status and open it. */
export const ThreadHoldThread = Schema.Struct({
  threadId: ThreadId,
  environmentId: Schema.optional(EnvironmentId),
  title: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(THREAD_HOLD_THREAD_TITLE_MAX_CHARS)),
  ),
});
export type ThreadHoldThread = typeof ThreadHoldThread.Type;

/** Something outside this environment that the thread waits for. Dockyard 7 opens and releases it. */
export const ThreadHold = Schema.Struct({
  id: ThreadHoldId,
  /** Automatic launch follow-ups are independent of explicit workstream subscriptions. */
  launchOnly: Schema.optional(Schema.Boolean),
  /** What the thread waits for, as in "Waiting for an answer from Fix login". */
  summary: TrimmedNonEmptyString.check(Schema.isMaxLength(300)),
  openedAt: IsoDateTime,
  /** Threads this hold waits on, when known, so clients can list and open them. */
  threads: Schema.optional(
    Schema.Array(ThreadHoldThread).check(Schema.isMaxLength(THREAD_HOLD_MAX_THREADS)),
  ),
  /** From then on this environment ends the hold itself, so it cannot outlive the cloud. Omit when there is no fixed deadline. */
  expiresAt: Schema.optional(IsoDateTime),
  /** What the agent is told when that happens. Omit when ending the hold should not wake the thread. */
  expiredMessage: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(THREAD_HOLD_EXPIRED_MESSAGE_MAX_CHARS)),
  ),
});
export type ThreadHold = typeof ThreadHold.Type;

export function sanitizeThreadHoldThread(input: {
  readonly threadId: string;
  readonly environmentId?: string | null | undefined;
  readonly title?: string | null | undefined;
}): ThreadHoldThread | null {
  const threadId = input.threadId.trim();
  if (threadId.length === 0) return null;
  const environmentId = input.environmentId?.trim();
  const title = input.title?.trim().slice(0, THREAD_HOLD_THREAD_TITLE_MAX_CHARS).trim();
  return {
    threadId: ThreadId.make(threadId),
    ...(environmentId ? { environmentId: EnvironmentId.make(environmentId) } : {}),
    ...(title ? { title } : {}),
  };
}

function threadHoldThreadsEqual(
  left: ReadonlyArray<ThreadHoldThread> | undefined,
  right: ReadonlyArray<ThreadHoldThread> | undefined,
): boolean {
  const a = left ?? [];
  const b = right ?? [];
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i]!;
    const y = b[i]!;
    if (x.threadId !== y.threadId || x.environmentId !== y.environmentId || x.title !== y.title) {
      return false;
    }
  }
  return true;
}

export function threadHoldsEqual(left: ThreadHold, right: ThreadHold): boolean {
  return (
    left.id === right.id &&
    left.summary === right.summary &&
    left.openedAt === right.openedAt &&
    left.expiresAt === right.expiresAt &&
    left.expiredMessage === right.expiredMessage &&
    threadHoldThreadsEqual(left.threads, right.threads)
  );
}
