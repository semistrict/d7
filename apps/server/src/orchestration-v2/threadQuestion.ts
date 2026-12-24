import { CommandId, MessageId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Notification,
  OrchestrationV2Run,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { ThreadQuestion, ThreadQuestionId } from "@t3tools/contracts/threadQuestion";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";

/** Ends the wait of an agent that never answers, such as one whose provider has no T3 Code tools. */
const MAX_REMINDERS = 10;
/** Ended work often continues at once: a restart, a recovery, or the user's next message. */
const ENDED_RUN_GRACE_MS = 60_000;
/** How long a reminded agent may wait on its own background work before the next reminder. */
const BACKGROUND_WORK_HOLD_MS = 15 * 60_000;
/** Keeps a reminder within one message; the next one lists the questions that did not fit. */
const MAX_QUESTIONS_PER_REMINDER = 10;

const QUESTION_MESSAGE_PREFIX = "message:thread-question:";
const REMINDER_MESSAGE_PREFIX = "message:thread-question-reminder:";

export const questionMessageId = (questionId: ThreadQuestionId) =>
  MessageId.make(`${QUESTION_MESSAGE_PREFIX}${questionId}`);

export const questionCommandId = (questionId: ThreadQuestionId, attempt: "auto" | "queue") =>
  CommandId.make(`server:thread-question:${questionId}:${attempt}`);

/** One reminder per finished run, however often that run is looked at. */
export const reminderIds = (runId: RunId) => ({
  commandId: CommandId.make(`server:thread-question-reminder:${runId}`),
  messageId: MessageId.make(`${REMINDER_MESSAGE_PREFIX}${runId}`),
});

const isReminderRun = (run: OrchestrationV2Run) =>
  run.userMessageId.startsWith(REMINDER_MESSAGE_PREFIX);

const isQuestionRun = (run: OrchestrationV2Run) =>
  isReminderRun(run) || run.userMessageId.startsWith(QUESTION_MESSAGE_PREFIX);

/** A question with the thread that asked it. */
export interface AskedQuestion extends ThreadQuestion {
  readonly asker: { readonly id: ThreadId; readonly title: string };
}

export type AskedThread = Pick<
  OrchestrationV2ThreadShell,
  | "archivedAt"
  | "deletedAt"
  | "handoff"
  | "lastError"
  | "limitRecovery"
  | "pendingBackgroundTasks"
  | "pendingRuntimeRequest"
  | "settledAt"
  | "settledOverride"
>;

export type QuestionFollowUp =
  | { readonly type: "wait" }
  | { readonly type: "deliver" }
  | { readonly type: "remind"; readonly runId: RunId }
  /** The thread kept finishing turns without answering, so its last message has to do. */
  | { readonly type: "give_up" }
  | { readonly type: "close"; readonly reason: string };

const wait: QuestionFollowUp = { type: "wait" };
const close = (reason: string): QuestionFollowUp => ({ type: "close", reason });

const endedRunReason = (run: OrchestrationV2Run, lastError: string | null | undefined) => {
  switch (run.status) {
    case "failed":
      return `its turn failed${lastError ? `: ${lastError}` : "."}`;
    case "interrupted":
      return "its turn was stopped.";
    case "rolled_back":
      return "the user rewound it to before the question.";
    default:
      return "the question was removed from its queue.";
  }
};

/**
 * What an unanswered question needs next from the thread that owes the answer. Every path ends in
 * an answer, a reminder, or a close, except while the thread works or waits for its user.
 */
export function questionFollowUp(input: {
  readonly question: ThreadQuestion;
  readonly delivered: boolean;
  /** Null once the thread is gone. */
  readonly thread: AskedThread | null;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly nowMs: number;
}): QuestionFollowUp {
  const { question, thread, runs, nowMs } = input;
  if (thread === null || thread.deletedAt !== null) return close("it was deleted.");
  if (thread.archivedAt !== null) return close("it was archived.");
  if (thread.handoff?.state === "departing") return wait;
  if (thread.handoff?.state === "departed") return close("it moved to another environment.");
  if (!input.delivered) return { type: "deliver" };
  if (thread.settledOverride === "settled" || thread.settledAt !== null) {
    return close("it was settled.");
  }

  const askedAtMs = Date.parse(question.askedAt);
  const settlesAt = (endedAtMs: number, reason: string) =>
    nowMs - Math.max(endedAtMs, askedAtMs) < ENDED_RUN_GRACE_MS ? wait : close(reason);

  let latest: OrchestrationV2Run | null = null;
  let held = false;
  for (const run of runs) {
    switch (run.status) {
      case "preparing":
      case "starting":
      case "running":
      case "waiting":
        return wait;
      case "queued":
        if (run.queueHeld !== true) return wait;
        held = true;
        continue;
      case "cancelled":
      case "rolled_back":
        // Other work the user withdrew says nothing about the question.
        if (!isQuestionRun(run)) continue;
        break;
      case "completed":
      case "failed":
      case "interrupted":
        break;
    }
    if (latest === null || run.ordinal > latest.ordinal) latest = run;
  }
  if (thread.pendingRuntimeRequest !== null || thread.limitRecovery?.autoResume === true) {
    return wait;
  }
  if (latest === null) return settlesAt(askedAtMs, "it has not run.");
  const endedAtMs = DateTime.toEpochMillis(latest.completedAt ?? latest.requestedAt);
  if (held) return settlesAt(endedAtMs, "its queue is paused.");
  if (latest.status !== "completed") {
    return settlesAt(endedAtMs, endedRunReason(latest, thread.lastError));
  }

  const reminders = runs.filter(
    (run) => isReminderRun(run) && DateTime.toEpochMillis(run.requestedAt) >= askedAtMs,
  ).length;
  if (reminders >= MAX_REMINDERS) return { type: "give_up" };
  if (
    isReminderRun(latest) &&
    backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? []) &&
    nowMs - endedAtMs < BACKGROUND_WORK_HOLD_MS
  ) {
    return wait;
  }
  return { type: "remind", runId: latest.id };
}

const howToAnswer =
  "Answer with `t3_thread_answer` and the question ID; a normal reply does not reach the asking thread. If you cannot or should not answer, call it with `dismissed: true` and say why. If the tool is not in your list, find it with your tool search.";

const askerName = ({ asker }: AskedQuestion) => `T3 thread ${JSON.stringify(asker.title)}`;

export const formatQuestion = (question: AskedQuestion) =>
  `Question ${question.id} from ${askerName(question)}, which waits for your answer:

${question.question}

${howToAnswer} T3 Code reminds you after every turn until you do.`;

export function formatReminder(questions: ReadonlyArray<AskedQuestion>): {
  readonly text: string;
  readonly notification: OrchestrationV2Notification;
} {
  const listed = questions.slice(0, MAX_QUESTIONS_PER_REMINDER);
  const count = questions.length === 1 ? "a question" : `${questions.length} questions`;
  const more =
    questions.length > listed.length
      ? `\n\n${questions.length - listed.length} more follow once these are answered.`
      : "";
  return {
    text: `Your turn ended without answering ${count} from other threads' agents, not from the user. Each asking thread is blocked until you answer.

${listed
  .map(
    (question) =>
      `Question ${question.id} from ${askerName(question)} (${question.asker.id}):\n\n${question.question}`,
  )
  .join("\n\n---\n\n")}${more}

${howToAnswer}`,
    notification: {
      source: { kind: "system" },
      outcome: "updated",
      summary:
        questions.length === 1
          ? "Another thread waits for an answer"
          : `Other threads wait for ${questions.length} answers`,
      threads: [...new Set(listed.map(({ asker }) => asker.id))].map((threadId) => ({ threadId })),
    },
  };
}

const QUOTED_QUESTION_MAX_CHARS = 500;

/** The asker may have forgotten what it asked by the time it hears back. */
const quoteQuestion = ({ question }: ThreadQuestion) =>
  question.length <= QUOTED_QUESTION_MAX_CHARS
    ? question
    : `${Array.from(question).slice(0, QUOTED_QUESTION_MAX_CHARS).join("")}…`;

const askedName = (question: ThreadQuestion) =>
  question.title === undefined
    ? `T3 thread ${question.threadId}`
    : `T3 thread ${JSON.stringify(question.title)}`;

export const formatAnswer = (question: ThreadQuestion, answer: string, dismissed: boolean) =>
  `${askedName(question)} ${dismissed ? "dismissed your question without answering it" : "answered your question"} (${question.id}).

You asked: ${quoteQuestion(question)}

${dismissed ? "Reason" : "Answer"}:

${answer}`;

export function formatClosedQuestion(
  question: ThreadQuestion,
  outcome:
    | { readonly type: "close"; readonly reason: string }
    | { readonly type: "give_up"; readonly lastMessage: string | null },
): { readonly text: string; readonly notification: OrchestrationV2Notification } {
  const why =
    outcome.type === "close"
      ? `${askedName(question)} will not answer your question (${question.id}): ${outcome.reason}`
      : `${askedName(question)} did not answer your question (${question.id}) after ${MAX_REMINDERS} reminders.`;
  const lastMessage =
    outcome.type === "give_up" && outcome.lastMessage !== null
      ? `\n\nThe last message its agent wrote, which may hold the answer:\n\n${outcome.lastMessage}`
      : "";
  return {
    text: `${why}

You asked: ${quoteQuestion(question)}${lastMessage}

You no longer wait for this question. Continue without the answer, or read that thread with \`t3_thread_read\` and ask again if it is still worth it.`,
    notification: {
      source: { kind: "system" },
      outcome: "failed",
      summary: "Question to another thread went unanswered",
      threads: [{ threadId: question.threadId }],
    },
  };
}
