import * as Schema from "effect/Schema";

import { ForwardCompatibleOptional, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const CloudReviewState = Schema.Literals([
  "requested",
  "in_progress",
  "done",
  "failed",
  "cancelled",
  "closed",
]);
export type CloudReviewState = typeof CloudReviewState.Type;

export const CloudFindingSeverity = Schema.Literals(["important", "pre_existing", "nit"]);
export type CloudFindingSeverity = typeof CloudFindingSeverity.Type;

export const CLOUD_FINDING_KINDS = ["code", "deviation", "shortcut"] as const;
export const CloudFindingKind = Schema.Literals(CLOUD_FINDING_KINDS);
export type CloudFindingKind = typeof CloudFindingKind.Type;

export const CLOUD_REVIEW_FINDING_KINDS_HEADER = "X-D7-Review-Finding-Kinds";

export const CloudFindingVerdict = Schema.Literals(["confirmed", "plausible"]);
export type CloudFindingVerdict = typeof CloudFindingVerdict.Type;

export const CloudFindingDecision = Schema.Literals([
  "open",
  "accepted",
  "dismissed",
  "wont_fix",
  "deferred",
  "fixed",
  "invalid",
]);
export type CloudFindingDecision = typeof CloudFindingDecision.Type;

export const CloudFindingQuickAction = Schema.Literals(["verify", "fix_if_verified", "wont_fix"]);
export type CloudFindingQuickAction = typeof CloudFindingQuickAction.Type;

export const CloudReviewerState = Schema.Literals(["in_progress", "done", "failed"]);
export type CloudReviewerState = typeof CloudReviewerState.Type;

export const CloudReviewActorKind = Schema.Literals(["user", "agent"]);
export type CloudReviewActorKind = typeof CloudReviewActorKind.Type;

export const CloudReviewSubmissionVerdict = Schema.Literals([
  "comment",
  "request_changes",
  "approve",
]);
export type CloudReviewSubmissionVerdict = typeof CloudReviewSubmissionVerdict.Type;

export const CloudReviewWalkthroughStepKind = Schema.Literals(["core", "supporting", "other"]);
export type CloudReviewWalkthroughStepKind = typeof CloudReviewWalkthroughStepKind.Type;

export const CloudReviewLocation = Schema.Struct({
  path: TrimmedNonEmptyString,
  startLine: Schema.optionalKey(Schema.Number),
  endLine: Schema.optionalKey(Schema.Number),
  excerpt: Schema.optionalKey(Schema.String),
});
export type CloudReviewLocation = typeof CloudReviewLocation.Type;

export const CloudReviewFinding = Schema.Struct({
  id: Schema.Number,
  kind: ForwardCompatibleOptional(CloudFindingKind),
  title: Schema.String,
  summary: Schema.optionalKey(Schema.String),
  failureScenario: Schema.optionalKey(Schema.String),
  category: Schema.optionalKey(Schema.String),
  severity: CloudFindingSeverity,
  verdict: Schema.optionalKey(CloudFindingVerdict),
  decision: CloudFindingDecision,
  decisionReason: Schema.optionalKey(Schema.String),
  decisionActorKind: Schema.optionalKey(CloudReviewActorKind),
  decisionActorModel: Schema.optionalKey(Schema.String),
  decisionActorUserId: Schema.optionalKey(Schema.String),
  decisionActorDisplayName: Schema.optionalKey(Schema.String),
  decidedAt: Schema.optionalKey(Schema.Number),
  fixedCommit: Schema.optionalKey(Schema.String),
  fixedWhere: Schema.optionalKey(Schema.String),
  fixedNotes: Schema.optionalKey(Schema.String),
  invalidEvidence: Schema.optionalKey(Schema.String),
  quickAction: Schema.optionalKey(CloudFindingQuickAction),
  quickBy: Schema.optionalKey(CloudReviewActorKind),
  quickAt: Schema.optionalKey(Schema.Number),
  reviewerId: Schema.optionalKey(Schema.Number),
  workstreamTaskId: Schema.optionalKey(Schema.String),
  locations: Schema.Array(CloudReviewLocation),
});
export type CloudReviewFinding = typeof CloudReviewFinding.Type;

export const CloudReviewReviewer = Schema.Struct({
  id: Schema.Number,
  model: Schema.optionalKey(Schema.String),
  subagent: Schema.optionalKey(Schema.String),
  t3codeThreadId: Schema.optionalKey(Schema.String),
  state: CloudReviewerState,
  summary: Schema.optionalKey(Schema.String),
  reportMarkdown: Schema.optionalKey(Schema.String),
  findingsCount: Schema.Number,
  startedAt: Schema.optionalKey(Schema.Number),
  endedAt: Schema.optionalKey(Schema.Number),
  actorKind: Schema.optionalKey(CloudReviewActorKind),
});
export type CloudReviewReviewer = typeof CloudReviewReviewer.Type;

export const CloudReviewCounts = Schema.Struct({
  important: Schema.Number,
  preExisting: Schema.Number,
  nits: Schema.Number,
  deviations: Schema.optionalKey(Schema.Number),
  shortcuts: Schema.optionalKey(Schema.Number),
  open: Schema.Number,
  accepted: Schema.Number,
  responses: Schema.Number,
});
export type CloudReviewCounts = typeof CloudReviewCounts.Type;

export const CloudReviewResponse = Schema.Struct({
  id: Schema.Number,
  findingId: Schema.optionalKey(Schema.Number),
  stepIndex: Schema.optionalKey(Schema.Number),
  hunkId: Schema.optionalKey(Schema.String),
  path: Schema.optionalKey(Schema.String),
  line: Schema.optionalKey(Schema.Number),
  verdict: Schema.optionalKey(CloudReviewSubmissionVerdict),
  body: Schema.String,
  actorKind: CloudReviewActorKind,
  actorUserId: Schema.optionalKey(Schema.String),
  actorDisplayName: Schema.optionalKey(Schema.String),
  actorModel: Schema.optionalKey(Schema.String),
  actorThreadId: Schema.optionalKey(Schema.String),
  readByAgentAt: Schema.optionalKey(Schema.Number),
  createdAt: Schema.Number,
});
export type CloudReviewResponse = typeof CloudReviewResponse.Type;

export const CloudReviewEvent = Schema.Struct({
  id: Schema.Number,
  type: Schema.String,
  actorKind: CloudReviewActorKind,
  actorUserId: Schema.optionalKey(Schema.String),
  actorDisplayName: Schema.optionalKey(Schema.String),
  actorModel: Schema.optionalKey(Schema.String),
  actorThreadId: Schema.optionalKey(Schema.String),
  summary: Schema.String,
  createdAt: Schema.Number,
});
export type CloudReviewEvent = typeof CloudReviewEvent.Type;

export const CloudReviewWalkthroughFold = Schema.Struct({
  startLine: Schema.Number,
  endLine: Schema.Number,
  reason: Schema.optionalKey(Schema.String),
});
export type CloudReviewWalkthroughFold = typeof CloudReviewWalkthroughFold.Type;

export const CloudReviewWalkthroughHunk = Schema.Struct({
  hunkId: TrimmedNonEmptyString,
  path: Schema.optionalKey(Schema.String),
  startLine: Schema.optionalKey(Schema.Number),
  endLine: Schema.optionalKey(Schema.Number),
  note: Schema.optionalKey(Schema.String),
  diff: Schema.optionalKey(Schema.String),
  movedFrom: Schema.optionalKey(Schema.String),
  folds: Schema.optionalKey(Schema.Array(CloudReviewWalkthroughFold)),
});
export type CloudReviewWalkthroughHunk = typeof CloudReviewWalkthroughHunk.Type;

export const CloudReviewWalkthroughStep = Schema.Struct({
  index: Schema.Number,
  title: Schema.String,
  kind: CloudReviewWalkthroughStepKind,
  narrative: Schema.optionalKey(Schema.String),
  hunks: Schema.Array(CloudReviewWalkthroughHunk),
});
export type CloudReviewWalkthroughStep = typeof CloudReviewWalkthroughStep.Type;

export const CloudReviewWalkthrough = Schema.Struct({
  overview: Schema.optionalKey(Schema.String),
  otherSummary: Schema.optionalKey(Schema.String),
  steps: Schema.Array(CloudReviewWalkthroughStep),
  otherHunks: Schema.optionalKey(Schema.Array(CloudReviewWalkthroughHunk)),
  updatedAt: Schema.Number,
});
export type CloudReviewWalkthrough = typeof CloudReviewWalkthrough.Type;

export const CloudReviewOptionValue = Schema.Union([
  Schema.String,
  Schema.Number,
  Schema.Boolean,
  Schema.Null,
]);
export type CloudReviewOptionValue = typeof CloudReviewOptionValue.Type;

export const CloudReviewDefaultReviewer = Schema.Struct({
  providerInstanceId: TrimmedNonEmptyString,
  model: TrimmedNonEmptyString,
  options: Schema.optionalKey(Schema.Record(Schema.String, CloudReviewOptionValue)),
});
export type CloudReviewDefaultReviewer = typeof CloudReviewDefaultReviewer.Type;

export const DEFAULT_CLOUD_REVIEWER: CloudReviewDefaultReviewer = {
  providerInstanceId: "claudeAgent",
  model: "claude-opus-5-5",
};

export const CloudReview = Schema.Struct({
  id: TrimmedNonEmptyString,
  number: Schema.Number,
  orgId: TrimmedNonEmptyString,
  projectId: Schema.optionalKey(Schema.String),
  repo: Schema.optionalKey(Schema.String),
  title: Schema.String,
  instructions: Schema.optionalKey(Schema.String),
  base: Schema.optionalKey(Schema.String),
  head: Schema.optionalKey(Schema.String),
  branch: Schema.optionalKey(Schema.String),
  snapshotOf: Schema.optionalKey(Schema.String),
  state: CloudReviewState,
  summary: Schema.optionalKey(Schema.String),
  model: Schema.optionalKey(Schema.String),
  implementerModel: Schema.optionalKey(Schema.String),
  requestedAt: Schema.optionalKey(Schema.Number),
  updatedAt: Schema.optionalKey(Schema.Number),
  closedAt: Schema.optionalKey(Schema.Number),
  requestedThreadId: Schema.optionalKey(Schema.String),
  implementerThreadId: Schema.optionalKey(Schema.String),
  environmentId: Schema.optionalKey(Schema.String),
  workstreamId: Schema.optionalKey(Schema.String),
  requestedByUserId: Schema.optionalKey(Schema.String),
  requestedByDisplayName: Schema.optionalKey(Schema.String),
  requestedByAvatarUrl: Schema.optionalKey(Schema.NullOr(Schema.String)),
  walkthroughSteps: Schema.optionalKey(Schema.Number),
  counts: CloudReviewCounts,
  reviewers: Schema.Array(CloudReviewReviewer),
  findings: Schema.Array(CloudReviewFinding),
  syncRevision: Schema.optionalKey(Schema.Number),
});
export type CloudReview = typeof CloudReview.Type;

export const CloudReviewDetail = Schema.Struct({
  ...CloudReview.fields,
  userGuidance: Schema.optionalKey(Schema.String),
  userGuidanceTruncated: Schema.optionalKey(Schema.Boolean),
  responses: Schema.Array(CloudReviewResponse),
  events: Schema.Array(CloudReviewEvent),
  walkthrough: Schema.NullOr(CloudReviewWalkthrough),
});
export type CloudReviewDetail = typeof CloudReviewDetail.Type;

export const CloudThreadReviewsInput = Schema.Struct({
  threadId: ThreadId,
  repo: Schema.optionalKey(TrimmedNonEmptyString),
  branch: Schema.optionalKey(TrimmedNonEmptyString),
});
export type CloudThreadReviewsInput = typeof CloudThreadReviewsInput.Type;

export const CloudPullRequestReviewsInput = Schema.Struct({
  repo: TrimmedNonEmptyString,
  branch: TrimmedNonEmptyString,
});
export type CloudPullRequestReviewsInput = typeof CloudPullRequestReviewsInput.Type;

export const CloudReviewListInput = Schema.Struct({
  orgId: Schema.optionalKey(TrimmedNonEmptyString),
  threadId: Schema.optionalKey(TrimmedNonEmptyString),
  repo: Schema.optionalKey(TrimmedNonEmptyString),
  branch: Schema.optionalKey(TrimmedNonEmptyString),
  projectId: Schema.optionalKey(TrimmedNonEmptyString),
  workstreamId: Schema.optionalKey(TrimmedNonEmptyString),
  state: Schema.optionalKey(CloudReviewState),
  limit: Schema.optionalKey(Schema.Number),
});
export type CloudReviewListInput = typeof CloudReviewListInput.Type;

export const CloudReviewDetailInput = Schema.Struct({
  reviewId: TrimmedNonEmptyString,
  orgId: Schema.optionalKey(TrimmedNonEmptyString),
});
export type CloudReviewDetailInput = typeof CloudReviewDetailInput.Type;

export const CloudReviewsResult = Schema.Struct({
  reviews: Schema.Array(CloudReview),
});
export type CloudReviewsResult = typeof CloudReviewsResult.Type;

export const CloudReviewDetailResult = Schema.Struct({
  review: CloudReviewDetail,
});
export type CloudReviewDetailResult = typeof CloudReviewDetailResult.Type;

export const CloudReviewTriageInput = Schema.Struct({
  reviewId: TrimmedNonEmptyString,
  orgId: Schema.optionalKey(TrimmedNonEmptyString),
  findingIds: Schema.Array(Schema.Number),
  decision: Schema.optionalKey(CloudFindingDecision),
  quickAction: Schema.optionalKey(CloudFindingQuickAction),
  reason: Schema.optionalKey(Schema.String),
  commit: Schema.optionalKey(Schema.String),
  where: Schema.optionalKey(Schema.String),
  notes: Schema.optionalKey(Schema.String),
  evidence: Schema.optionalKey(Schema.String),
});
export type CloudReviewTriageInput = typeof CloudReviewTriageInput.Type;

export const CloudReviewRespondInput = Schema.Struct({
  reviewId: TrimmedNonEmptyString,
  orgId: Schema.optionalKey(TrimmedNonEmptyString),
  body: TrimmedNonEmptyString,
  findingId: Schema.optionalKey(Schema.Number),
  stepIndex: Schema.optionalKey(Schema.Number),
  hunkId: Schema.optionalKey(Schema.String),
  path: Schema.optionalKey(Schema.String),
  line: Schema.optionalKey(Schema.Number),
});
export type CloudReviewRespondInput = typeof CloudReviewRespondInput.Type;

export const CloudReviewBatchCommentInput = Schema.Struct({
  body: TrimmedNonEmptyString,
  findingId: Schema.optionalKey(Schema.Number),
  stepIndex: Schema.optionalKey(Schema.Number),
  hunkId: Schema.optionalKey(Schema.String),
  path: Schema.optionalKey(Schema.String),
  line: Schema.optionalKey(Schema.Number),
});
export type CloudReviewBatchCommentInput = typeof CloudReviewBatchCommentInput.Type;

export const CloudReviewSubmitInput = Schema.Struct({
  reviewId: TrimmedNonEmptyString,
  orgId: Schema.optionalKey(TrimmedNonEmptyString),
  verdict: CloudReviewSubmissionVerdict,
  comment: Schema.optionalKey(Schema.String),
  comments: Schema.optionalKey(Schema.Array(CloudReviewBatchCommentInput)),
});
export type CloudReviewSubmitInput = typeof CloudReviewSubmitInput.Type;

export const CloudReviewLifecycleInput = Schema.Struct({
  reviewId: TrimmedNonEmptyString,
  orgId: Schema.optionalKey(TrimmedNonEmptyString),
  action: Schema.Literals(["close", "reopen", "cancel"]),
  reason: Schema.optionalKey(Schema.String),
});
export type CloudReviewLifecycleInput = typeof CloudReviewLifecycleInput.Type;

export const CloudReviewSettingsInput = Schema.Struct({
  orgId: Schema.optionalKey(TrimmedNonEmptyString),
  projectId: Schema.optionalKey(TrimmedNonEmptyString),
  localProjectId: Schema.optionalKey(TrimmedNonEmptyString),
  repo: Schema.optionalKey(TrimmedNonEmptyString),
});
export type CloudReviewSettingsInput = typeof CloudReviewSettingsInput.Type;

export const CloudReviewSettingsUpdateInput = Schema.Struct({
  orgId: Schema.optionalKey(TrimmedNonEmptyString),
  projectId: Schema.optionalKey(TrimmedNonEmptyString),
  localProjectId: Schema.optionalKey(TrimmedNonEmptyString),
  repo: Schema.optionalKey(TrimmedNonEmptyString),
  defaultReviewer: Schema.NullOr(CloudReviewDefaultReviewer),
});
export type CloudReviewSettingsUpdateInput = typeof CloudReviewSettingsUpdateInput.Type;

export const CloudReviewSettingsResult = Schema.Struct({
  defaultReviewer: CloudReviewDefaultReviewer,
  inherited: Schema.Boolean,
  projectId: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
export type CloudReviewSettingsResult = typeof CloudReviewSettingsResult.Type;

export const CloudReviewErrorReason = Schema.Literals([
  "unavailable",
  "not-found",
  "timeout",
  "unauthorized",
  "invalid",
  "failed",
]);
export type CloudReviewErrorReason = typeof CloudReviewErrorReason.Type;

export class CloudReviewError extends Schema.TaggedError<CloudReviewError>()("CloudReviewError", {
  reason: CloudReviewErrorReason,
}) {
  override get message(): string {
    switch (this.reason) {
      case "unavailable":
        return "Dockyard 7 cloud reviews are not available on this environment.";
      case "not-found":
        return "That review was not found.";
      case "timeout":
        return "Dockyard 7 cloud did not respond in time.";
      case "unauthorized":
        return "This environment is not authorized to access Dockyard 7 cloud reviews.";
      case "invalid":
        return "That review update is invalid.";
      case "failed":
        return "Could not complete the review request.";
    }
  }
}
