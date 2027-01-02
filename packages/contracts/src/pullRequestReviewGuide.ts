import * as Schema from "effect/Schema";

import { IsoDateTime, PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";

const GuidePath = Schema.NonEmptyString;

export const PullRequestReviewGuideAttention = Schema.Struct({
  kind: Schema.Literals(["tradeoff", "contract", "product", "risk", "accessibility"]),
  note: TrimmedNonEmptyString,
});
export type PullRequestReviewGuideAttention = typeof PullRequestReviewGuideAttention.Type;

export const PullRequestReviewGuideExcerpt = Schema.Struct({
  path: GuidePath,
  side: Schema.Literals(["new", "old"]),
  start: PositiveInt,
  end: PositiveInt,
  caption: Schema.String,
});
export type PullRequestReviewGuideExcerpt = typeof PullRequestReviewGuideExcerpt.Type;

export const PullRequestReviewGuideNote = Schema.Struct({
  path: GuidePath,
  side: Schema.optionalKey(Schema.Literals(["new", "old"])),
  line: PositiveInt,
  title: TrimmedNonEmptyString,
  body: Schema.String,
});
export type PullRequestReviewGuideNote = typeof PullRequestReviewGuideNote.Type;

export const PullRequestReviewGuideStop = Schema.Struct({
  title: TrimmedNonEmptyString,
  summary: Schema.String,
  attention: Schema.NullOr(PullRequestReviewGuideAttention),
  excerpts: Schema.Array(PullRequestReviewGuideExcerpt),
  files: Schema.Array(
    Schema.Struct({
      path: GuidePath,
      note: Schema.optionalKey(Schema.String),
    }),
  ),
  notes: Schema.Array(PullRequestReviewGuideNote),
  questions: Schema.Array(TrimmedNonEmptyString),
});
export type PullRequestReviewGuideStop = typeof PullRequestReviewGuideStop.Type;

export const PullRequestReviewGuideCreator = Schema.Struct({
  userId: Schema.optionalKey(TrimmedNonEmptyString),
  displayName: TrimmedNonEmptyString,
  login: Schema.optionalKey(TrimmedNonEmptyString),
  avatarUrl: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
export type PullRequestReviewGuideCreator = typeof PullRequestReviewGuideCreator.Type;

export const PullRequestReviewGuideAgentOptionValue = Schema.Union([
  Schema.String,
  Schema.Number,
  Schema.Boolean,
  Schema.Null,
]);

export const PullRequestReviewGuideAgent = Schema.Struct({
  provider: Schema.optionalKey(TrimmedNonEmptyString),
  providerLabel: Schema.optionalKey(TrimmedNonEmptyString),
  model: TrimmedNonEmptyString,
  modelLabel: Schema.optionalKey(TrimmedNonEmptyString),
  options: Schema.optionalKey(Schema.Record(Schema.String, PullRequestReviewGuideAgentOptionValue)),
});
export type PullRequestReviewGuideAgent = typeof PullRequestReviewGuideAgent.Type;

export const PullRequestReviewGuide = Schema.Struct({
  headSha: TrimmedNonEmptyString,
  generatedAt: IsoDateTime,
  modelSelection: ModelSelection,
  createdBy: Schema.optionalKey(PullRequestReviewGuideCreator),
  agent: Schema.optionalKey(PullRequestReviewGuideAgent),
  stops: Schema.Array(PullRequestReviewGuideStop),
});
export type PullRequestReviewGuide = typeof PullRequestReviewGuide.Type;

export const PullRequestReviewGuideRun = Schema.Union([
  Schema.TaggedStruct("Running", {
    headSha: TrimmedNonEmptyString,
    startedAt: IsoDateTime,
  }),
  Schema.TaggedStruct("Failed", {
    headSha: TrimmedNonEmptyString,
    failedAt: IsoDateTime,
    detail: TrimmedNonEmptyString,
  }),
]);
export type PullRequestReviewGuideRun = typeof PullRequestReviewGuideRun.Type;

export const PullRequestReviewGuideResult = Schema.Struct({
  guide: Schema.NullOr(PullRequestReviewGuide),
  run: Schema.NullOr(PullRequestReviewGuideRun),
  currentHeadSha: Schema.NullOr(TrimmedNonEmptyString),
});
export type PullRequestReviewGuideResult = typeof PullRequestReviewGuideResult.Type;
