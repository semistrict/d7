import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  NodeId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { OrchestrationV2UserInputQuestion } from "./orchestrationV2.ts";

export const UserQuestionId = TrimmedNonEmptyString.pipe(Schema.brand("UserQuestionId"));
export type UserQuestionId = typeof UserQuestionId.Type;

export const UserQuestionStatus = Schema.Literals([
  "pending",
  "awaiting_user",
  "unanswered",
  "assumed",
  "answered",
  "accepted",
  "dismissed",
]);
export type UserQuestionStatus = typeof UserQuestionStatus.Type;

export const UserQuestionAnswerValue = Schema.Union([Schema.String, Schema.Array(Schema.String)]);
export type UserQuestionAnswerValue = typeof UserQuestionAnswerValue.Type;

export const UserQuestionAnswersRecord = Schema.Record(Schema.String, UserQuestionAnswerValue);
export type UserQuestionAnswersRecord = typeof UserQuestionAnswersRecord.Type;

export const UserQuestionAssumption = Schema.Struct({
  selections: UserQuestionAnswersRecord,
  reasoning: TrimmedNonEmptyString,
  recordedAt: IsoDateTime,
});
export type UserQuestionAssumption = typeof UserQuestionAssumption.Type;

export const UserQuestionAnswer = Schema.Struct({
  answers: UserQuestionAnswersRecord,
  answeredAt: IsoDateTime,
  overturnedAssumption: Schema.optional(Schema.Boolean),
});
export type UserQuestionAnswer = typeof UserQuestionAnswer.Type;

export const UserQuestionRecord = Schema.Struct({
  id: UserQuestionId,
  threadId: ThreadId,
  projectId: Schema.NullOr(ProjectId),
  threadTitle: Schema.NullOr(Schema.String),
  runId: Schema.NullOr(RunId),
  nodeId: Schema.NullOr(NodeId),
  requestId: Schema.NullOr(RuntimeRequestId),
  status: UserQuestionStatus,
  questions: Schema.Array(OrchestrationV2UserInputQuestion),
  waitingReason: Schema.NullOr(Schema.String),
  inactiveAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  assumption: Schema.NullOr(UserQuestionAssumption),
  answer: Schema.NullOr(UserQuestionAnswer),
  acceptedAt: Schema.NullOr(IsoDateTime),
  dismissedAt: Schema.NullOr(IsoDateTime),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type UserQuestionRecord = typeof UserQuestionRecord.Type;

export const UserQuestionsListInput = Schema.Struct({
  threadId: Schema.optional(ThreadId),
  includeResolved: Schema.optional(Schema.Boolean),
});
export type UserQuestionsListInput = typeof UserQuestionsListInput.Type;

export const UserQuestionsListResult = Schema.Struct({
  questions: Schema.Array(UserQuestionRecord),
});
export type UserQuestionsListResult = typeof UserQuestionsListResult.Type;

export const UserQuestionsStreamEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("snapshot"),
    questions: Schema.Array(UserQuestionRecord),
  }),
  Schema.Struct({
    type: Schema.Literal("upsert"),
    question: UserQuestionRecord,
  }),
  Schema.Struct({
    type: Schema.Literal("delete"),
    questionId: UserQuestionId,
  }),
]);
export type UserQuestionsStreamEvent = typeof UserQuestionsStreamEvent.Type;

export const UserQuestionAnswerInput = Schema.Struct({
  questionId: UserQuestionId,
  answers: UserQuestionAnswersRecord,
});
export type UserQuestionAnswerInput = typeof UserQuestionAnswerInput.Type;

export const UserQuestionAcceptAssumptionInput = Schema.Struct({
  questionId: UserQuestionId,
});
export type UserQuestionAcceptAssumptionInput = typeof UserQuestionAcceptAssumptionInput.Type;

export const UserQuestionDismissInput = Schema.Struct({
  questionId: UserQuestionId,
});
export type UserQuestionDismissInput = typeof UserQuestionDismissInput.Type;

export const UserQuestionReopenInput = Schema.Struct({
  questionId: UserQuestionId,
});
export type UserQuestionReopenInput = typeof UserQuestionReopenInput.Type;

export const USER_QUESTION_INACTIVE_NOTE =
  "The user has not answered after 3 minutes and appears inactive (away from the app). Choose one of two options:\n" +
  "1. If you can safely continue autonomously with your best assumption, call `record_question_assumption` with this `questionId`, the option(s) you are proceeding with, and your reasoning. This clears the blocking prompt and records your assumption in the sidebar for later review.\n" +
  "2. If this question genuinely requires the user's answer before you can proceed, call `keep_question_open` with this `questionId` (and an optional `reason` explaining what is blocked) and end your turn. The question will stay open in this thread and the sidebar until they answer.";

export const USER_QUESTION_OUTCOME_NOTE = {
  dismissed:
    "The user dismissed this question without answering. Do not assume approval or start executing; pause and discuss the framing or options with the user in chat.",
  cancelled:
    "The question closed because the run ended or was steered. Ask again only if it is still needed.",
  user_inactive: USER_QUESTION_INACTIVE_NOTE,
} as const;

const USER_QUESTION_FAILURE_MESSAGES = {
  not_found: "This question no longer exists.",
  invalid_state: "This question cannot be updated in its current state.",
  invalid_answers: "Answer each required question before submitting.",
  storage_failed: "Could not read or save the question.",
  dispatch_failed: "Saved the answer, but could not notify the thread.",
} as const;

export const UserQuestionFailureReason = Schema.Literals(
  Object.keys(USER_QUESTION_FAILURE_MESSAGES) as Array<keyof typeof USER_QUESTION_FAILURE_MESSAGES>,
);
export type UserQuestionFailureReason = typeof UserQuestionFailureReason.Type;

export class UserQuestionError extends Schema.TaggedError<UserQuestionError>()(
  "UserQuestionError",
  {
    reason: UserQuestionFailureReason,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    return USER_QUESTION_FAILURE_MESSAGES[this.reason];
  }
}
