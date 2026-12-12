import * as Schema from "effect/Schema";

import { IsoDateTime, PositiveInt, RunId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const THREAD_WATCH_MAX_PER_THREAD = 50;
export const THREAD_WATCH_MAX_STALL_MINUTES = 1_440;

export const ThreadWatchTarget = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("thread"),
    threadId: ThreadId,
    title: Schema.optional(TrimmedNonEmptyString),
  }),
  Schema.Struct({
    kind: Schema.Literal("group"),
    groupId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
    groupName: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(80))),
  }),
]);
export type ThreadWatchTarget = typeof ThreadWatchTarget.Type;

export const ThreadWatchObservedThread = Schema.Struct({
  threadId: ThreadId,
  status: Schema.String,
  latestRunId: Schema.NullOr(RunId),
  /** Run id whose terminal state was already reported or present at baseline. */
  reportedRunId: Schema.NullOr(RunId),
  hadPendingBackgroundWork: Schema.Boolean,
  pendingRequestIds: Schema.Array(TrimmedNonEmptyString),
  pullRequestKeys: Schema.Array(TrimmedNonEmptyString),
  lastActivityAt: IsoDateTime,
  /** Activity timestamp already reported as stalled, to avoid repeated wakes. */
  stallReportedForActivityAt: Schema.optional(Schema.NullOr(IsoDateTime)),
});
export type ThreadWatchObservedThread = typeof ThreadWatchObservedThread.Type;

export const ThreadWatch = Schema.Struct({
  startedAt: IsoDateTime,
  target: ThreadWatchTarget,
  stallAfterMinutes: Schema.optional(
    PositiveInt.check(Schema.isLessThanOrEqualTo(THREAD_WATCH_MAX_STALL_MINUTES)),
  ),
  observed: Schema.Array(ThreadWatchObservedThread),
});
export type ThreadWatch = typeof ThreadWatch.Type;

export function threadWatchTargetKey(target: ThreadWatchTarget): string {
  return target.kind === "thread" ? `thread:${target.threadId}` : `group:${target.groupId}`;
}
