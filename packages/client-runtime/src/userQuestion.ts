import type { RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2TurnItem,
  OrchestrationV2UserInputQuestion,
} from "@t3tools/contracts/orchestrationV2";
import type { UserInputAttachments } from "@t3tools/contracts/providerPolicy";
import type {
  UserQuestionAnswersRecord,
  UserQuestionAnswerValue,
  UserQuestionRecord,
  UserQuestionsStreamEvent,
  UserQuestionStatus,
} from "@t3tools/contracts/userQuestion";
import {
  parseAnsweredQuestionMessageId,
  parseUserQuestionFollowUpMessage,
  questionAnswerEntries,
} from "@t3tools/shared/questionAnswers";
import { mSource, msg, type M } from "gt-i18n";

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
  return status === "awaiting_user" || status === "unanswered" || status === "assumed";
}

/**
 * Whether a question belongs in the sidebar catch-up section: either it currently needs
 * post-timeout/assumption attention, or it previously timed out / was auto-answered.
 * Live `pending` questions and ordinarily answered questions stay in their thread.
 */
export function isSidebarCatchUpQuestion(
  question: Pick<UserQuestionRecord, "status" | "assumption" | "waitingReason">,
): boolean {
  if (question.status === "pending") return false;
  return (
    isUserQuestionAttentionStatus(question.status) ||
    question.assumption !== null ||
    question.waitingReason !== null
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

export function questionSelectionIncludes(
  value: string | ReadonlyArray<string> | undefined,
  optionValue: string,
  optionLabel?: string,
): boolean {
  if (value === undefined) return false;
  if (Array.isArray(value)) {
    return (
      value.includes(optionValue) || (optionLabel !== undefined && value.includes(optionLabel))
    );
  }
  return value === optionValue || (optionLabel !== undefined && value === optionLabel);
}

export function normalizeRawQuestionAnswers(
  questions: ReadonlyArray<OrchestrationV2UserInputQuestion>,
  raw: Readonly<Record<string, unknown>> | undefined,
): UserQuestionAnswersRecord {
  if (!raw) return {};
  const result: Record<string, UserQuestionAnswerValue> = {};
  const byKey = new Map<string, string>();
  for (const question of questions) {
    byKey.set(question.id, question.id);
    byKey.set(question.id.toLowerCase(), question.id);
    byKey.set(question.header.toLowerCase(), question.id);
    byKey.set(question.question.toLowerCase(), question.id);
  }
  for (const [key, value] of Object.entries(raw)) {
    const canonical = byKey.get(key) ?? byKey.get(key.trim().toLowerCase()) ?? key;
    if (typeof value === "string") {
      result[canonical] = value;
    } else if (Array.isArray(value)) {
      result[canonical] = value.filter((item): item is string => typeof item === "string");
    } else if (
      typeof value === "object" &&
      value !== null &&
      Array.isArray(Reflect.get(value, "answers"))
    ) {
      const list = (Reflect.get(value, "answers") as ReadonlyArray<unknown>).filter(
        (item): item is string => typeof item === "string",
      );
      result[canonical] = list.length === 1 ? (list[0] ?? "") : list;
    }
  }
  return result;
}

function optionValueMatches(
  question: OrchestrationV2UserInputQuestion,
  candidate: string,
): string | null {
  const matched = question.options.find(
    (option) =>
      (option.value !== undefined && option.value === candidate) || option.label === candidate,
  );
  return matched ? (matched.value ?? matched.label) : null;
}

export function initialQuestionSelections(
  questions: ReadonlyArray<OrchestrationV2UserInputQuestion>,
  source: UserQuestionAnswersRecord | undefined,
): Record<string, ReadonlyArray<string>> {
  const result: Record<string, ReadonlyArray<string>> = {};
  for (const question of questions) {
    const raw = source?.[question.id];
    if (Array.isArray(raw)) {
      const matched = raw
        .map((item) => optionValueMatches(question, item))
        .filter((item): item is string => item !== null);
      result[question.id] = matched;
    } else if (typeof raw === "string") {
      const matched = optionValueMatches(question, raw);
      result[question.id] = matched !== null ? [matched] : [];
    } else {
      result[question.id] = [];
    }
  }
  return result;
}

export function initialQuestionCustomText(
  questions: ReadonlyArray<OrchestrationV2UserInputQuestion>,
  source: UserQuestionAnswersRecord | undefined,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const question of questions) {
    const raw = source?.[question.id];
    if (typeof raw === "string") {
      if (raw.trim().length > 0 && optionValueMatches(question, raw) === null) {
        result[question.id] = raw;
      }
    } else if (Array.isArray(raw)) {
      const extras = raw.filter(
        (item) => item.trim().length > 0 && optionValueMatches(question, item) === null,
      );
      if (extras.length > 0) result[question.id] = extras.join(", ");
    }
  }
  return result;
}

export function buildQuestionSubmissionAnswers(
  questions: ReadonlyArray<OrchestrationV2UserInputQuestion>,
  selectedByQuestionId: Record<string, ReadonlyArray<string>>,
  customTextByQuestionId: Record<string, string>,
  baselineAnswers?: UserQuestionAnswersRecord | undefined,
): UserQuestionAnswersRecord | null {
  const answers: Record<string, string | Array<string>> = {};
  for (const question of questions) {
    const selected = selectedByQuestionId[question.id] ?? [];
    const custom =
      question.allowCustomAnswer === false
        ? ""
        : (customTextByQuestionId[question.id] ?? "").trim();
    const preservedEmptyAttachment =
      baselineAnswers !== undefined &&
      Object.hasOwn(baselineAnswers, question.id) &&
      baselineAnswers[question.id] === "";
    if (question.multiSelect) {
      const selectionsRequired = question.required === true && question.minSelections !== undefined;
      if (selectionsRequired && selected.length < (question.minSelections ?? 1)) {
        return null;
      }
      if (selected.length > 0) {
        if (selected.length < (question.minSelections ?? 1)) {
          return null;
        }
        answers[question.id] =
          custom.length > 0 && !selected.includes(custom) ? [...selected, custom] : [...selected];
      } else if (custom.length > 0) {
        answers[question.id] = [custom];
      } else if (preservedEmptyAttachment) {
        answers[question.id] = "";
      } else if (question.required === true) {
        return null;
      } else {
        answers[question.id] = [];
      }
    } else if (custom.length > 0) {
      answers[question.id] = custom;
    } else if (selected[0] !== undefined) {
      answers[question.id] = selected[0];
    } else if (preservedEmptyAttachment) {
      answers[question.id] = "";
    } else if (question.required !== false) {
      return null;
    }
  }
  return Object.keys(answers).length > 0 ? answers : null;
}

export function isQuestionSelectionComplete(
  question: OrchestrationV2UserInputQuestion,
  selected: ReadonlyArray<string> | undefined,
  customText: string | undefined,
  baselineAnswer?: UserQuestionAnswerValue | undefined,
): boolean {
  const baselineAnswers =
    baselineAnswer === undefined ? undefined : { [question.id]: baselineAnswer };
  const built = buildQuestionSubmissionAnswers(
    [question],
    selected === undefined ? {} : { [question.id]: selected },
    customText === undefined ? {} : { [question.id]: customText },
    baselineAnswers,
  );
  if (built === null) return false;
  const hasSelected = (selected?.length ?? 0) > 0;
  const hasCustom = question.allowCustomAnswer !== false && (customText?.trim().length ?? 0) > 0;
  return hasSelected || hasCustom || baselineAnswer === "";
}

export interface UserQuestionStepProgress {
  readonly questionIndex: number;
  readonly activeQuestion: OrchestrationV2UserInputQuestion | null;
  readonly isLastQuestion: boolean;
  readonly canAdvance: boolean;
  readonly submissionAnswers: UserQuestionAnswersRecord | null;
  readonly answersChanged: boolean;
}

export function deriveUserQuestionStepProgress(input: {
  readonly questions: ReadonlyArray<OrchestrationV2UserInputQuestion>;
  readonly selectedByQuestionId: Record<string, ReadonlyArray<string>>;
  readonly customTextByQuestionId: Record<string, string>;
  readonly activeIndex: number;
  readonly baselineAnswers?: UserQuestionAnswersRecord | undefined;
}): UserQuestionStepProgress {
  const { questions, selectedByQuestionId, customTextByQuestionId, activeIndex, baselineAnswers } =
    input;
  const questionIndex =
    questions.length === 0 ? 0 : Math.max(0, Math.min(activeIndex, questions.length - 1));
  const activeQuestion = questions[questionIndex] ?? null;
  const isLastQuestion = questions.length === 0 ? true : questionIndex >= questions.length - 1;
  const submissionAnswers = buildQuestionSubmissionAnswers(
    questions,
    selectedByQuestionId,
    customTextByQuestionId,
    baselineAnswers,
  );
  const answersChanged = haveQuestionAnswersChanged(questions, baselineAnswers, submissionAnswers);

  let canAdvance = false;
  if (activeQuestion !== null) {
    const activeBuilt = buildQuestionSubmissionAnswers(
      [activeQuestion],
      selectedByQuestionId,
      customTextByQuestionId,
      baselineAnswers,
    );
    canAdvance =
      activeBuilt !== null || (!activeQuestion.multiSelect && activeQuestion.required === false);
  }

  return {
    questionIndex,
    activeQuestion,
    isLastQuestion,
    canAdvance,
    submissionAnswers,
    answersChanged,
  };
}

function canonicalAnswerList(
  question: OrchestrationV2UserInputQuestion,
  value: UserQuestionAnswerValue | undefined,
): ReadonlyArray<string> {
  if (value === undefined) return [];
  const items = Array.isArray(value) ? value : [value];
  return items
    .map((entry) => {
      const trimmed = entry.trim();
      if (!trimmed) return "";
      return optionValueMatches(question, entry) ?? trimmed;
    })
    .filter(Boolean);
}

export function haveQuestionAnswersChanged(
  questions: ReadonlyArray<OrchestrationV2UserInputQuestion>,
  baseline: UserQuestionAnswersRecord | undefined,
  next: UserQuestionAnswersRecord | null,
): boolean {
  if (next === null) return false;
  if (!baseline) return true;
  return questions.some((question) => {
    const prevList = canonicalAnswerList(question, baseline[question.id]);
    const nextList = canonicalAnswerList(question, next[question.id]);
    if (prevList.length !== nextList.length) return true;
    return prevList.some((entry, index) => entry !== nextList[index]);
  });
}

export interface AnsweredQuestionEntry {
  readonly id: string;
  readonly header?: string | undefined;
  readonly question: string;
  readonly answerText: string;
  readonly selectedOptionLabels: ReadonlyArray<string>;
  readonly customAnswerText?: string | undefined;
  readonly previousAnswerText?: string | undefined;
  readonly previousAssumptionText?: string | undefined;
  readonly noneSelected?: boolean | undefined;
  readonly attachments: ReadonlyArray<UserInputAttachments[string][number]>;
}

export interface AnsweredQuestionPresentation {
  readonly kind: "answered" | "updated" | "overturned";
  readonly entries: ReadonlyArray<AnsweredQuestionEntry>;
  readonly record: UserQuestionRecord | null;
  readonly editableQuestions: ReadonlyArray<OrchestrationV2UserInputQuestion>;
  readonly currentAnswers: UserQuestionAnswersRecord;
  readonly requestId: RuntimeRequestId | null;
  readonly assumptionReasoning?: string | undefined;
}

type UserInputRequestTurnItem = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "user_input_request" }
>;

function splitTextAnswerAgainstQuestion(
  answerText: string,
  question: OrchestrationV2UserInputQuestion | undefined,
): {
  readonly selectedOptionLabels: ReadonlyArray<string>;
  readonly customAnswerText: string | undefined;
} {
  const trimmed = answerText.trim();
  if (!trimmed) return { selectedOptionLabels: [], customAnswerText: undefined };
  if (!question) return { selectedOptionLabels: [], customAnswerText: trimmed };
  if (question.multiSelect) {
    const tokens = trimmed
      .split(/,\s*/)
      .map((part) => part.trim())
      .filter(Boolean);
    const selectedOptionLabels: Array<string> = [];
    const customParts: Array<string> = [];
    for (const token of tokens) {
      const option = question.options.find(
        (candidate) => candidate.label === token || candidate.value === token,
      );
      if (option) selectedOptionLabels.push(option.label);
      else customParts.push(token);
    }
    return {
      selectedOptionLabels,
      customAnswerText: customParts.length > 0 ? customParts.join(", ") : undefined,
    };
  }
  const matched = question.options.find(
    (candidate) => candidate.label === trimmed || candidate.value === trimmed,
  );
  return matched
    ? { selectedOptionLabels: [matched.label], customAnswerText: undefined }
    : { selectedOptionLabels: [], customAnswerText: trimmed };
}

function parseAsyncAnswerFallbackEntries(
  text: string,
  questions: ReadonlyArray<OrchestrationV2UserInputQuestion>,
  resolve: M,
): ReadonlyArray<AnsweredQuestionEntry> {
  const normalized = text.replaceAll("\r\n", "\n").trim();
  if (!normalized) return [];
  const blocks = normalized.split(/\n\n+/);
  const noneSelectedText = resolve(msg("None selected"));
  return blocks.map((block, index) => {
    const newline = block.indexOf("\n");
    const questionLine = (newline === -1 ? block : block.slice(0, newline)).trim();
    const answerLine = (newline === -1 ? "" : block.slice(newline + 1)).trim();
    const matchedQuestion =
      questions.find((candidate) => candidate.question.trim() === questionLine) ??
      (blocks.length === questions.length ? questions[index] : undefined);
    const noneSelected = answerLine === "None selected" || answerLine === noneSelectedText;
    const parts = noneSelected
      ? { selectedOptionLabels: [], customAnswerText: undefined }
      : splitTextAnswerAgainstQuestion(answerLine, matchedQuestion);
    return {
      id: matchedQuestion?.id ?? `q-${index}`,
      header: matchedQuestion?.header,
      question: questionLine || matchedQuestion?.question || "",
      answerText: noneSelected ? noneSelectedText : answerLine,
      selectedOptionLabels: parts.selectedOptionLabels,
      customAnswerText: parts.customAnswerText,
      noneSelected,
      attachments: [],
    };
  });
}

function findMatchingRecordForFollowUp(
  userQuestions: ReadonlyArray<UserQuestionRecord>,
  parsed: NonNullable<ReturnType<typeof parseUserQuestionFollowUpMessage>>,
): UserQuestionRecord | null {
  return (
    userQuestions.find((record) =>
      parsed.entries.every((entry) =>
        record.questions.some(
          (question) =>
            question.header.trim() === entry.header.trim() &&
            question.question.trim() === entry.question.trim(),
        ),
      ),
    ) ?? null
  );
}

export function resolveAnsweredQuestionMessage(input: {
  readonly message: {
    readonly id: string;
    readonly text: string;
  };
  readonly userQuestions: ReadonlyArray<UserQuestionRecord>;
  readonly userInputItemsByRequestId: ReadonlyMap<RuntimeRequestId, UserInputRequestTurnItem>;
  readonly resolve?: M | undefined;
}): AnsweredQuestionPresentation | null {
  const resolve = input.resolve ?? mSource;
  const parsedId = parseAnsweredQuestionMessageId(input.message.id);
  if (parsedId === null) return null;

  if (parsedId.kind === "async-answer") {
    const { requestId } = parsedId;
    const record =
      input.userQuestions.find((candidate) => candidate.requestId === requestId) ?? null;
    const turnItem = input.userInputItemsByRequestId.get(requestId);
    const questions = turnItem?.questions ?? record?.questions ?? [];

    let entries: ReadonlyArray<AnsweredQuestionEntry>;
    if (turnItem?.questionAnswer !== undefined) {
      const noneSelectedText = resolve(msg("None selected"));
      entries = questionAnswerEntries(turnItem.questionAnswer, questions).map((entry) => ({
        id: entry.id,
        header: entry.header,
        question: entry.question ?? "",
        answerText: entry.noneSelected ? noneSelectedText : entry.text,
        selectedOptionLabels: entry.selectedOptionLabels,
        customAnswerText: entry.customAnswerText,
        noneSelected: entry.noneSelected,
        attachments: entry.attachments,
      }));
    } else {
      entries = parseAsyncAnswerFallbackEntries(input.message.text, questions, resolve);
    }
    if (entries.length === 0) return null;

    const currentAnswers =
      record?.answer?.answers ??
      normalizeRawQuestionAnswers(questions, turnItem?.questionAnswer?.answers);
    return {
      kind: "answered",
      entries,
      record,
      editableQuestions: questions,
      currentAnswers,
      requestId,
    };
  }

  const parsedFollowUp = parseUserQuestionFollowUpMessage(input.message.text);
  const record =
    (parsedId.questionId !== undefined
      ? input.userQuestions.find((candidate) => candidate.id === parsedId.questionId)
      : undefined) ??
    (parsedFollowUp ? findMatchingRecordForFollowUp(input.userQuestions, parsedFollowUp) : null) ??
    null;

  if (!parsedFollowUp) {
    if (!record || !record.answer) return null;
    const fallbackEntries = record.questions.map((question) => {
      const raw = record.answer?.answers[question.id];
      const text = formatUserQuestionSelectionSummary(raw);
      const parts = splitTextAnswerAgainstQuestion(text, question);
      return {
        id: question.id,
        header: question.header,
        question: question.question,
        answerText: text,
        selectedOptionLabels: parts.selectedOptionLabels,
        customAnswerText: parts.customAnswerText,
        attachments: [],
      };
    });
    return {
      kind: record.answer.overturnedAssumption ? "overturned" : "answered",
      entries: fallbackEntries,
      record,
      editableQuestions: record.questions,
      currentAnswers: record.answer.answers,
      requestId: record.requestId,
    };
  }

  const questions = record?.questions ?? [];
  const entries: ReadonlyArray<AnsweredQuestionEntry> = parsedFollowUp.entries.map(
    (entry, index) => {
      const matchedQuestion =
        questions.find(
          (candidate) =>
            candidate.header.trim() === entry.header.trim() &&
            candidate.question.trim() === entry.question.trim(),
        ) ??
        questions.find((candidate) => candidate.question.trim() === entry.question.trim()) ??
        (questions.length === parsedFollowUp.entries.length ? questions[index] : undefined);
      const noneSelected = entry.answerText === "(none selected)";
      const parts = noneSelected
        ? { selectedOptionLabels: [], customAnswerText: undefined }
        : splitTextAnswerAgainstQuestion(entry.answerText, matchedQuestion);
      return {
        id: matchedQuestion?.id ?? `followup-${index}`,
        header: entry.header || matchedQuestion?.header,
        question: entry.question,
        answerText: noneSelected ? resolve(msg("None selected")) : entry.answerText,
        selectedOptionLabels: parts.selectedOptionLabels,
        customAnswerText: parts.customAnswerText,
        previousAnswerText: entry.previousAnswerText,
        previousAssumptionText: entry.previousAssumptionText,
        noneSelected,
        attachments: [],
      };
    },
  );

  return {
    kind: parsedFollowUp.kind,
    entries,
    record,
    editableQuestions: questions,
    currentAnswers: record?.answer?.answers ?? {},
    requestId: record?.requestId ?? null,
    assumptionReasoning: parsedFollowUp.assumptionReasoning,
  };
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

export interface ScopedUserQuestionLike {
  readonly environmentId: string;
  readonly question: UserQuestionRecord;
}

export function filterUserQuestions<TEntry extends ScopedUserQuestionLike>(
  entries: ReadonlyArray<TEntry>,
  options: {
    readonly scopedProjectKeys?: ReadonlySet<string> | null | undefined;
    readonly excludedEnvironmentIds?: ReadonlySet<string> | undefined;
    readonly searchQuery?: string | undefined;
    readonly threadProjectIdByKey?: ReadonlyMap<string, string> | undefined;
    readonly projectTitleByKey?: ReadonlyMap<string, string> | undefined;
  },
): ReadonlyArray<TEntry> {
  const {
    scopedProjectKeys = null,
    excludedEnvironmentIds,
    searchQuery,
    threadProjectIdByKey,
    projectTitleByKey,
  } = options;
  const tokens = (searchQuery ?? "")
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((token) => token.length > 0);
  const hasEnvFilter = excludedEnvironmentIds !== undefined && excludedEnvironmentIds.size > 0;
  if (!hasEnvFilter && scopedProjectKeys === null && tokens.length === 0) {
    return entries;
  }

  return entries.filter((entry) => {
    if (hasEnvFilter && excludedEnvironmentIds.has(entry.environmentId)) {
      return false;
    }
    const projectId =
      entry.question.projectId ??
      threadProjectIdByKey?.get(`${entry.environmentId}:${entry.question.threadId}`) ??
      null;
    const projectKey = projectId !== null ? `${entry.environmentId}:${projectId}` : null;
    if (scopedProjectKeys !== null) {
      if (projectKey === null || !scopedProjectKeys.has(projectKey)) {
        return false;
      }
    }
    if (tokens.length === 0) {
      return true;
    }
    const parts: string[] = [];
    if (entry.question.threadTitle) parts.push(entry.question.threadTitle);
    if (entry.question.waitingReason) parts.push(entry.question.waitingReason);
    if (entry.question.assumption?.reasoning) parts.push(entry.question.assumption.reasoning);
    if (projectKey !== null) {
      const projectTitle = projectTitleByKey?.get(projectKey);
      if (projectTitle) parts.push(projectTitle);
    }
    for (const item of entry.question.questions) {
      if (item.header) parts.push(item.header);
      if (item.question) parts.push(item.question);
      if (item.body) parts.push(item.body);
      for (const option of item.options) {
        if (option.label) parts.push(option.label);
        if (option.description) parts.push(option.description);
      }
    }
    const haystack = parts.join("\n").toLowerCase();
    return tokens.every((token) => haystack.includes(token));
  });
}
