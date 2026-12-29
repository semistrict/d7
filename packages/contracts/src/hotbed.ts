import * as Schema from "effect/Schema";

import { ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const HotbedCommandState = Schema.Literals(["queued", "running", "parked", "paused"]);
export type HotbedCommandState = typeof HotbedCommandState.Type;

export const HotbedCommandProgress = Schema.Struct({
  status: Schema.optionalKey(Schema.String),
  percent: Schema.optionalKey(Schema.Number),
  done: Schema.optionalKey(Schema.Number),
  total: Schema.optionalKey(Schema.Number),
  etaSeconds: Schema.optionalKey(Schema.Number),
  updatedAt: Schema.optionalKey(Schema.Number),
});
export type HotbedCommandProgress = typeof HotbedCommandProgress.Type;

export const HotbedThreadCommand = Schema.Struct({
  id: TrimmedNonEmptyString,
  workspaceId: Schema.optionalKey(Schema.String),
  node: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  argv: Schema.optionalKey(Schema.String),
  kind: Schema.optionalKey(Schema.String),
  state: HotbedCommandState,
  url: Schema.optionalKey(Schema.String),
  reason: Schema.optionalKey(Schema.String),
  progress: Schema.optionalKey(HotbedCommandProgress),
  queuedAt: Schema.optionalKey(Schema.Number),
  startedAt: Schema.optionalKey(Schema.Number),
  cockpitUrl: Schema.optionalKey(Schema.String),
});
export type HotbedThreadCommand = typeof HotbedThreadCommand.Type;

export const HotbedThreadCommandsInput = Schema.Struct({
  threadId: ThreadId,
});
export type HotbedThreadCommandsInput = typeof HotbedThreadCommandsInput.Type;

export const HotbedThreadCommandsResult = Schema.Struct({
  sessionId: Schema.NullOr(TrimmedNonEmptyString),
  cockpitUrl: Schema.NullOr(Schema.String),
  commands: Schema.Array(HotbedThreadCommand),
});
export type HotbedThreadCommandsResult = typeof HotbedThreadCommandsResult.Type;

export const HotbedStopCommandInput = Schema.Struct({
  commandId: TrimmedNonEmptyString,
  sessionId: Schema.optionalKey(TrimmedNonEmptyString),
});
export type HotbedStopCommandInput = typeof HotbedStopCommandInput.Type;

export const HotbedReviewState = Schema.Literals([
  "requested",
  "in_progress",
  "done",
  "failed",
  "cancelled",
  "closed",
]);
export type HotbedReviewState = typeof HotbedReviewState.Type;

export const HotbedFindingSeverity = Schema.Literals(["important", "pre_existing", "nit"]);
export type HotbedFindingSeverity = typeof HotbedFindingSeverity.Type;

export const HotbedFindingVerdict = Schema.Literals(["confirmed", "plausible"]);
export type HotbedFindingVerdict = typeof HotbedFindingVerdict.Type;

export const HotbedFindingDecision = Schema.Literals([
  "open",
  "accepted",
  "dismissed",
  "wont_fix",
  "deferred",
  "fixed",
  "invalid",
]);
export type HotbedFindingDecision = typeof HotbedFindingDecision.Type;

export const HotbedReviewerState = Schema.Literals(["in_progress", "done", "failed"]);
export type HotbedReviewerState = typeof HotbedReviewerState.Type;

export const HotbedReviewLocation = Schema.Struct({
  path: TrimmedNonEmptyString,
  startLine: Schema.optionalKey(Schema.Number),
  endLine: Schema.optionalKey(Schema.Number),
});
export type HotbedReviewLocation = typeof HotbedReviewLocation.Type;

export const HotbedReviewFinding = Schema.Struct({
  id: Schema.Number,
  title: Schema.String,
  summary: Schema.optionalKey(Schema.String),
  category: Schema.optionalKey(Schema.String),
  severity: HotbedFindingSeverity,
  verdict: Schema.optionalKey(HotbedFindingVerdict),
  decision: HotbedFindingDecision,
  decisionReason: Schema.optionalKey(Schema.String),
  reviewerId: Schema.optionalKey(Schema.Number),
  boardTaskId: Schema.optionalKey(Schema.String),
  locations: Schema.Array(HotbedReviewLocation),
});
export type HotbedReviewFinding = typeof HotbedReviewFinding.Type;

export const HotbedReviewReviewer = Schema.Struct({
  id: Schema.Number,
  model: Schema.optionalKey(Schema.String),
  subagent: Schema.optionalKey(Schema.String),
  session: Schema.optionalKey(Schema.String),
  t3codeThreadId: Schema.optionalKey(Schema.String),
  state: HotbedReviewerState,
  summary: Schema.optionalKey(Schema.String),
  findingsCount: Schema.Number,
  startedAt: Schema.optionalKey(Schema.Number),
  endedAt: Schema.optionalKey(Schema.Number),
});
export type HotbedReviewReviewer = typeof HotbedReviewReviewer.Type;

export const HotbedReviewCounts = Schema.Struct({
  important: Schema.Number,
  preExisting: Schema.Number,
  nits: Schema.Number,
  open: Schema.Number,
  accepted: Schema.Number,
  responses: Schema.Number,
});
export type HotbedReviewCounts = typeof HotbedReviewCounts.Type;

export const HotbedReview = Schema.Struct({
  id: Schema.Number,
  project: TrimmedNonEmptyString,
  repo: Schema.optionalKey(Schema.String),
  title: Schema.String,
  base: Schema.optionalKey(Schema.String),
  head: Schema.optionalKey(Schema.String),
  branch: Schema.optionalKey(Schema.String),
  snapshotOf: Schema.optionalKey(Schema.String),
  state: HotbedReviewState,
  summary: Schema.optionalKey(Schema.String),
  model: Schema.optionalKey(Schema.String),
  implementerModel: Schema.optionalKey(Schema.String),
  requestedAt: Schema.optionalKey(Schema.Number),
  updatedAt: Schema.optionalKey(Schema.Number),
  requestedThreadId: Schema.optionalKey(Schema.String),
  implementerThreadId: Schema.optionalKey(Schema.String),
  cockpitUrl: Schema.optionalKey(Schema.String),
  walkthroughSteps: Schema.optionalKey(Schema.Number),
  counts: HotbedReviewCounts,
  reviewers: Schema.Array(HotbedReviewReviewer),
  findings: Schema.Array(HotbedReviewFinding),
});
export type HotbedReview = typeof HotbedReview.Type;

export const HotbedThreadReviewsInput = Schema.Struct({
  threadId: ThreadId,
  repo: Schema.optionalKey(TrimmedNonEmptyString),
  branch: Schema.optionalKey(TrimmedNonEmptyString),
});
export type HotbedThreadReviewsInput = typeof HotbedThreadReviewsInput.Type;

export const HotbedPullRequestReviewsInput = Schema.Struct({
  repo: TrimmedNonEmptyString,
  branch: TrimmedNonEmptyString,
});
export type HotbedPullRequestReviewsInput = typeof HotbedPullRequestReviewsInput.Type;

export const HotbedReviewsResult = Schema.Struct({
  reviews: Schema.Array(HotbedReview),
});
export type HotbedReviewsResult = typeof HotbedReviewsResult.Type;

export const HotbedCommandErrorReason = Schema.Literals([
  "unavailable",
  "not-found",
  "timeout",
  "unauthorized",
  "failed",
]);
export type HotbedCommandErrorReason = typeof HotbedCommandErrorReason.Type;

export class HotbedCommandError extends Schema.TaggedError<HotbedCommandError>()(
  "HotbedCommandError",
  {
    reason: HotbedCommandErrorReason,
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "unavailable":
        return "Hotbed is not available on this environment.";
      case "not-found":
        return "That Hotbed command was not found.";
      case "timeout":
        return "Hotbed did not respond in time.";
      case "unauthorized":
        return "Hotbed is not signed in on this environment.";
      case "failed":
        return "Hotbed could not complete the request.";
    }
  }
}
