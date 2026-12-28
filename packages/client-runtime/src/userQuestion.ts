import type {
  UserQuestionRecord,
  UserQuestionsStreamEvent,
  UserQuestionStatus,
} from "@t3tools/contracts/userQuestion";

const STATUS_PRIORITY: Record<UserQuestionStatus, number> = {
  pending: 0,
  awaiting_user: 1,
  unanswered: 2,
  assumed: 3,
  answered: 4,
  accepted: 5,
  dismissed: 6,
};

export function isUserQuestionAttentionStatus(status: UserQuestionStatus): boolean {
  return (
    status === "pending" ||
    status === "awaiting_user" ||
    status === "unanswered" ||
    status === "assumed"
  );
}

export function sortUserQuestions(
  questions: ReadonlyArray<UserQuestionRecord>,
): ReadonlyArray<UserQuestionRecord> {
  return [...questions].sort(
    (left, right) =>
      STATUS_PRIORITY[left.status] - STATUS_PRIORITY[right.status] ||
      right.updatedAt.localeCompare(left.updatedAt),
  );
}

export function applyUserQuestionsStreamEvent(
  current: ReadonlyArray<UserQuestionRecord>,
  event: UserQuestionsStreamEvent,
): ReadonlyArray<UserQuestionRecord> {
  if (event.type === "snapshot") {
    return sortUserQuestions(event.questions);
  }
  if (event.type === "delete") {
    return current.filter((item) => item.id !== event.questionId);
  }
  const withoutExisting = current.filter((item) => item.id !== event.question.id);
  return sortUserQuestions([event.question, ...withoutExisting]);
}

export function formatUserQuestionSelectionSummary(
  value: string | ReadonlyArray<string> | undefined,
): string {
  if (value === undefined) return "";
  if (typeof value === "string") return value;
  return value.join(", ");
}

const countdownListeners = new Set<() => void>();
// oxlint-disable-next-line effecttsgo/global-date -- UI countdown store read by React outside an Effect runtime.
let countdownNowMs = Date.now();
let countdownTimer: ReturnType<typeof setInterval> | null = null;

export function getUserQuestionCountdownNowMs(): number {
  return countdownNowMs;
}

export function subscribeUserQuestionCountdownTick(listener: () => void): () => void {
  countdownListeners.add(listener);
  if (countdownTimer === null) {
    // oxlint-disable-next-line effecttsgo/global-date -- UI countdown store read by React outside an Effect runtime.
    const now = Date.now();
    const changed = now !== countdownNowMs;
    countdownNowMs = now;
    // oxlint-disable-next-line effecttsgo/global-timers -- shared 1s UI countdown tick outside an Effect runtime.
    countdownTimer = setInterval(() => {
      // oxlint-disable-next-line effecttsgo/global-date -- UI countdown store read by React outside an Effect runtime.
      countdownNowMs = Date.now();
      for (const notify of countdownListeners) {
        notify();
      }
    }, 1_000);
    if (changed) listener();
  }
  return () => {
    countdownListeners.delete(listener);
    if (countdownListeners.size === 0 && countdownTimer !== null) {
      clearInterval(countdownTimer);
      countdownTimer = null;
    }
  };
}

export function formatUserQuestionCountdown(
  inactiveAtIso: string | null | undefined,
  nowMs: number,
): string | null {
  if (!inactiveAtIso) return null;
  const deadlineMs = Date.parse(inactiveAtIso);
  if (!Number.isFinite(deadlineMs)) return null;
  const totalSeconds = Math.max(0, Math.ceil((deadlineMs - nowMs) / 1_000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}
