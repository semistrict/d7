import * as Schema from "effect/Schema";

import { IsoDateTime, PositiveInt, RunId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { PullRequestState } from "./pullRequest.ts";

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

export const ThreadWatchObservedPullRequestState = Schema.Struct({
  state: Schema.NullOr(PullRequestState),
  isDraft: Schema.Boolean,
});
export type ThreadWatchObservedPullRequestState = typeof ThreadWatchObservedPullRequestState.Type;

export const ThreadWatchObservedThread = Schema.Struct({
  threadId: ThreadId,
  status: Schema.String,
  latestRunId: Schema.NullOr(RunId),
  /** Run id whose terminal state was already reported or present at baseline. */
  reportedRunId: Schema.NullOr(RunId),
  hadPendingBackgroundWork: Schema.Boolean,
  pendingRequestIds: Schema.Array(TrimmedNonEmptyString),
  pullRequestKeys: Schema.Array(TrimmedNonEmptyString),
  /** Last observed PR state & draft flag per PR key, to wake on merged/closed/ready transitions. */
  pullRequestStates: Schema.optional(
    Schema.Record(TrimmedNonEmptyString, ThreadWatchObservedPullRequestState),
  ),
  /** Whether the watched thread was settled at the last observation. */
  settled: Schema.optional(Schema.Boolean),
  lastActivityAt: IsoDateTime,
  /** Activity timestamp already reported as stalled, to avoid repeated wakes. */
  stallReportedForActivityAt: Schema.optional(Schema.NullOr(IsoDateTime)),
});
export type ThreadWatchObservedThread = typeof ThreadWatchObservedThread.Type;

export const ThreadWatch = Schema.Struct({
  background: Schema.optional(Schema.Boolean),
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
