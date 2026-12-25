import type { FinishedTurn, ThreadState } from "@t3tools/contracts/dockyardProtocol";

/** Ends the wait on an agent that never answers, such as one whose provider has no T3 Code tools. */
export const MAX_REMINDERS = 10;
/** Ended work often continues at once: a restart, a recovery, or the user's next message. */
const ENDED_TURN_GRACE_MS = 60_000;
/**
 * How long a reminded agent may wait on other work before the next reminder. Doubled each time, so
 * the reminders outlast work that takes days.
 */
const OTHER_WORK_HOLD_MS = 15 * 60_000;

/** An unanswered question, as the machine of the asked thread's record keeps it. */
export interface OpenQuestion {
  readonly askedAt: number;
  readonly deadline: number;
  /** The report sequence at which the thread had the question, or null while it is under way. */
  readonly acceptedSequence: number | null;
  readonly reminders: number;
  /** The finished turn the last reminder was for. */
  readonly remindedTurn: string | null;
  /** Null while that reminder is under way. */
  readonly remindedSequence: number | null;
}

export const questionDeliveryId = (questionId: string) => `question:${questionId}`;
export const reminderDeliveryId = (turnId: string) => `question-reminder:${turnId}`;

/** Another message the user took from the queue says nothing about the question. */
const isOtherWorkRemoved = (turn: FinishedTurn) =>
  turn.outcome === "removed" && turn.deliveryId?.startsWith("question") !== true;

export type NextStep =
  /** Look again at `until` unless news comes first. */
  | { readonly type: "wait"; readonly until: number }
  | { readonly type: "remind"; readonly turnId: string }
  | { readonly type: "forward"; readonly to: { environmentId: string; threadId: string } }
  | { readonly type: "settle"; readonly outcome: UnansweredOutcome };

export type UnansweredOutcome =
  | { readonly type: "closed"; readonly reason: string }
  | { readonly type: "expired"; readonly delivered: boolean }
  | { readonly type: "gave-up"; readonly lastMessage: string | null };

const closed = (reason: string): NextStep => ({
  type: "settle",
  outcome: { type: "closed", reason },
});

const goneReason = {
  deleted: "it was deleted.",
  archived: "it was archived.",
  settled: "it was settled.",
  moved: "it moved to an environment that Dockyard 7 cannot reach.",
} as const;

const endedTurnReason = (turn: FinishedTurn) => {
  switch (turn.outcome) {
    case "failed":
      return `its turn failed${turn.error ? `: ${turn.error}` : "."}`;
    case "stopped":
      return "its turn was stopped.";
    default:
      return "the question was removed from its queue.";
  }
};

/**
 * What an unanswered question needs next. Every path ends in a reminder or an outcome for the
 * asker, except while the asked thread works or waits for its user, and the deadline ends those.
 */
export function nextStep(input: {
  readonly question: OpenQuestion;
  readonly report: { readonly sequence: number; readonly state: ThreadState } | null;
  readonly now: number;
}): NextStep {
  const { question, report, now } = input;
  if (now >= question.deadline) {
    return {
      type: "settle",
      outcome: { type: "expired", delivered: question.acceptedSequence !== null },
    };
  }
  const waitUntil = (until: number): NextStep => ({
    type: "wait",
    until: Math.min(until, question.deadline),
  });
  const wait = waitUntil(question.deadline);

  if (question.acceptedSequence === null || report === null) return wait;
  // Reports from before the question or its reminder arrived say nothing about either.
  if (report.sequence < question.acceptedSequence) return wait;
  if (question.remindedTurn !== null) {
    if (question.remindedSequence === null || report.sequence < question.remindedSequence) {
      return wait;
    }
  }

  const { state } = report;
  switch (state.type) {
    case "working":
    case "waiting-for-user":
      return wait;
    case "gone":
      return state.reason === "moved" && state.movedTo !== undefined
        ? { type: "forward", to: state.movedTo }
        : closed(goneReason[state.reason]);
    case "idle":
      break;
  }

  const settlesAfter = (endedAt: number, reason: string) => {
    const until = Math.max(endedAt, question.askedAt) + ENDED_TURN_GRACE_MS;
    return now < until ? waitUntil(until) : closed(reason);
  };
  const turn = state.lastTurn;
  if (turn === null) return settlesAfter(question.askedAt, "it has not run.");
  const endedAt = Date.parse(turn.endedAt);
  if (state.queuePaused === true) return settlesAfter(endedAt, "its queue is paused.");
  if (turn.outcome !== "completed" && !isOtherWorkRemoved(turn))
    return settlesAfter(endedAt, endedTurnReason(turn));
  if (turn.id === question.remindedTurn) return closed("its reminder was removed from its queue.");
  if (question.reminders >= MAX_REMINDERS) {
    return {
      type: "settle",
      outcome: { type: "gave-up", lastMessage: turn.text?.trim() || null },
    };
  }
  if (question.reminders > 0 && state.backgroundWork === true) {
    const heldUntil = endedAt + OTHER_WORK_HOLD_MS * 2 ** (question.reminders - 1);
    if (now < heldUntil) return waitUntil(heldUntil);
  }
  return { type: "remind", turnId: turn.id };
}
