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
