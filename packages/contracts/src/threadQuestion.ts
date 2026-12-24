import * as Schema from "effect/Schema";

import { IsoDateTime, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

/** Open questions travel with every update of the asking thread, so both bounds keep it small. */
export const THREAD_QUESTION_MAX_OPEN_PER_THREAD = 20;
export const THREAD_QUESTION_MAX_CHARS = 8_000;

export const ThreadQuestionId = TrimmedNonEmptyString.check(Schema.isMaxLength(128));
export type ThreadQuestionId = typeof ThreadQuestionId.Type;

/** A question this thread's agent asked another thread, kept until that thread's answer arrives. */
export const ThreadQuestion = Schema.Struct({
  id: ThreadQuestionId,
  /** The thread that owes the answer. */
  threadId: ThreadId,
  title: Schema.optional(TrimmedNonEmptyString),
  question: TrimmedNonEmptyString.check(Schema.isMaxLength(THREAD_QUESTION_MAX_CHARS)),
  askedAt: IsoDateTime,
});
export type ThreadQuestion = typeof ThreadQuestion.Type;
