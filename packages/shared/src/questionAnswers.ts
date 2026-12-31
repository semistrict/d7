import { sha256 } from "@noble/hashes/sha2";
import { MessageId, RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2UserInputQuestion } from "@t3tools/contracts/orchestrationV2";
import type { UserInputAttachmentAnswerPayload } from "@t3tools/contracts/providerPolicy";
import {
  UserQuestionId,
  type UserQuestionAnswersRecord,
  type UserQuestionAnswerValue,
  type UserQuestionAssumption,
} from "@t3tools/contracts/userQuestion";
import * as Base64Url from "effect/encoding/Base64Url";
import { composerContextProviderTextForDisplay } from "./composerContextReferences.ts";

/** Derives a deterministic `uq_<16-char base64url>` id from an idempotency key. */
export function deriveStableUserQuestionId(stableKey: string): UserQuestionId {
  const token = Base64Url.encode(sha256(new TextEncoder().encode(stableKey)).subarray(0, 12));
  return UserQuestionId.make(`uq_${token}`);
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

type AnsweredQuestion = Pick<OrchestrationV2UserInputQuestion, "id" | "options">;

export function getQuestionAnswerText(
  value: unknown,
  question?: Pick<AnsweredQuestion, "options">,
): string {
  if (typeof value === "string") {
    // Options with an explicit value were submitted as that value, not their label.
    const option = question?.options.find((candidate) => candidate.value === value);
    // Answers holding context chips are stored in provider form.
    return option ? option.label : composerContextProviderTextForDisplay(value);
  }
  if (Array.isArray(value)) {
    return value
      .map((entry) => getQuestionAnswerText(entry, question))
      .filter(Boolean)
      .join(", ");
  }
  const nested = record(value);
  return nested ? getQuestionAnswerText(nested.answers, question) : "";
}

function splitQuestionAnswerParts(
  value: unknown,
  question?: Pick<AnsweredQuestion, "options">,
): {
  readonly selectedOptionLabels: ReadonlyArray<string>;
  readonly customAnswerText: string | undefined;
} {
  const selectedOptionLabels: Array<string> = [];
  const customParts: Array<string> = [];
  const visit = (entry: unknown): void => {
    if (typeof entry === "string") {
      const trimmed = entry.trim();
      if (!trimmed) return;
      const option = question?.options.find(
        (candidate) =>
          (candidate.value !== undefined && candidate.value === entry) || candidate.label === entry,
      );
      if (option) {
        selectedOptionLabels.push(option.label);
      } else {
        const display = composerContextProviderTextForDisplay(entry).trim();
        if (display) customParts.push(display);
      }
      return;
    }
    if (Array.isArray(entry)) {
      for (const item of entry) visit(item);
      return;
    }
    const nested = record(entry);
    if (nested) visit(nested.answers);
  };
  visit(value);
  return {
    selectedOptionLabels,
    customAnswerText: customParts.length > 0 ? customParts.join(", ") : undefined,
  };
}

const ATTACHMENT_PATH_SUFFIX =
  /^("(?:[^"\\]|\\.)*")(?: \(text extracted to: "(?:[^"\\]|\\.)*"\))?$/;

// Stored files are named by the server-made attachment id, so typed text that only names the file is kept.
function isStoredAttachmentPath(quoted: string, attachmentId: string): boolean {
  let fileName: string | undefined;
  try {
    fileName = String(JSON.parse(quoted)).split(/[\\/]/).at(-1);
  } catch {
    return false;
  }
  return fileName === attachmentId || fileName?.startsWith(`${attachmentId}.`) === true;
}

type AnswerAttachment = UserInputAttachmentAnswerPayload["attachmentsByQuestionId"][string][number];

function isAttachmentPathBlock(text: string, attachments: readonly AnswerAttachment[]): boolean {
  const lines = text.split("\n");
  return (
    lines.length === attachments.length &&
    lines.every((line, index) => {
      const attachment = attachments[index];
      if (!attachment) return false;
      const prefix = `Attached ${attachment.type} ${JSON.stringify(attachment.name)}: `;
      if (!line.startsWith(prefix)) return false;
      const path = ATTACHMENT_PATH_SUFFIX.exec(line.slice(prefix.length))?.[1];
      return path !== undefined && isStoredAttachmentPath(path, attachment.id);
    })
  );
}

// Mirrors appendUserInputAttachmentPaths in apps/server/src/provider/userInputAttachments.ts.
function stripAttachmentPathLines(
  value: unknown,
  attachments: readonly AnswerAttachment[] | undefined,
): unknown {
  if (!attachments || attachments.length === 0) return value;
  if (typeof value === "string") {
    if (isAttachmentPathBlock(value, attachments)) return "";
    const lines = value.split("\n");
    const start = lines.length - attachments.length;
    return start >= 2 &&
      lines[start - 1] === "" &&
      isAttachmentPathBlock(lines.slice(start).join("\n"), attachments)
      ? lines.slice(0, start - 1).join("\n")
      : value;
  }
  if (!Array.isArray(value)) return value;
  const last = value.at(-1);
  if (typeof last !== "string" || !isAttachmentPathBlock(last, attachments)) return value;
  return value.length === 1 ? "" : value.slice(0, -1);
}

/** Each answered question as an answered question card shows it. */
export function questionAnswerEntries(
  answer: UserInputAttachmentAnswerPayload,
  questions: readonly OrchestrationV2UserInputQuestion[] | undefined,
) {
  const ids = new Set([
    ...Object.keys(answer.questionTextById ?? {}),
    ...Object.keys(answer.answers),
    ...Object.keys(answer.attachmentsByQuestionId),
  ]);
  return Array.from(ids, (id) => {
    const question = questions?.find((candidate) => candidate.id === id);
    const value = stripAttachmentPathLines(answer.answers[id], answer.attachmentsByQuestionId[id]);
    const parts = splitQuestionAnswerParts(value, question);
    return {
      id,
      header: question?.header,
      question: answer.questionTextById?.[id] || question?.question,
      text: getQuestionAnswerText(value, question),
      selectedOptionLabels: parts.selectedOptionLabels,
      customAnswerText: parts.customAnswerText,
      // Shown as translated copy, not as the answer's own text.
      noneSelected: Boolean(
        question?.multiSelect && !question.required && Array.isArray(value) && value.length === 0,
      ),
      attachments: answer.attachmentsByQuestionId[id] ?? [],
    };
  });
}

const ASYNC_ANSWER_PREFIX = "async-answer:";
const USER_QUESTION_ANSWER_PREFIX = "user-question-answer:";
const USER_QUESTION_ANSWER_QUEUED_PREFIX = "user-question-answer-q:";

export type ParsedAnsweredQuestionMessageId =
  | { readonly kind: "async-answer"; readonly requestId: RuntimeRequestId }
  | {
      readonly kind: "user-question-answer";
      readonly questionId: UserQuestionId | undefined;
    };

export function parseAnsweredQuestionMessageId(
  messageId: string | undefined,
): ParsedAnsweredQuestionMessageId | null {
  if (!messageId) return null;
  if (messageId.startsWith(ASYNC_ANSWER_PREFIX)) {
    const requestId = messageId.slice(ASYNC_ANSWER_PREFIX.length).trim();
    return requestId ? { kind: "async-answer", requestId: RuntimeRequestId.make(requestId) } : null;
  }
  const followUpPrefix = messageId.startsWith(USER_QUESTION_ANSWER_PREFIX)
    ? USER_QUESTION_ANSWER_PREFIX
    : messageId.startsWith(USER_QUESTION_ANSWER_QUEUED_PREFIX)
      ? USER_QUESTION_ANSWER_QUEUED_PREFIX
      : null;
  if (followUpPrefix === null) return null;
  const remainder = messageId.slice(followUpPrefix.length);
  if (!remainder) return null;
  const separator = remainder.indexOf(":");
  if (separator > 0) {
    const encodedQuestionId = remainder.slice(0, separator);
    try {
      const decoded = decodeURIComponent(encodedQuestionId).trim();
      if (decoded.length > 0) {
        return { kind: "user-question-answer", questionId: UserQuestionId.make(decoded) };
      }
    } catch {
      // Fall through to legacy format without an embedded questionId.
    }
  }
  return { kind: "user-question-answer", questionId: undefined };
}

export function buildUserQuestionFollowUpMessageId(
  questionId: string | null,
  suffix: string,
  queued = false,
): MessageId {
  const prefix = queued ? USER_QUESTION_ANSWER_QUEUED_PREFIX : USER_QUESTION_ANSWER_PREFIX;
  return questionId
    ? MessageId.make(`${prefix}${encodeURIComponent(questionId)}:${suffix}`)
    : MessageId.make(`${prefix}${suffix}`);
}

function formatFollowUpAnswerValue(
  question: Pick<OrchestrationV2UserInputQuestion, "options">,
  value: UserQuestionAnswerValue | undefined,
): string {
  if (value === undefined) return "(no answer)";
  if (typeof value === "string") {
    const text = getQuestionAnswerText(value, question).trim();
    return text || "(no answer)";
  }
  const text = getQuestionAnswerText(value, question).trim();
  return text || "(none selected)";
}

export function formatUserQuestionFollowUpMessage(input: {
  readonly questions: ReadonlyArray<OrchestrationV2UserInputQuestion>;
  readonly answers: UserQuestionAnswersRecord;
  readonly previousAnswers: UserQuestionAnswersRecord | null;
  readonly assumption?: UserQuestionAssumption | null | undefined;
  readonly overturnedAssumption?: boolean | undefined;
}): string {
  const overturnedAssumption = input.overturnedAssumption === true;
  const header =
    input.previousAnswers !== null
      ? "The user updated their answer to an earlier question:"
      : overturnedAssumption
        ? "The user reviewed your recorded assumption and changed the answer:"
        : "The user answered your earlier question:";
  const lines = input.questions.map((question) => {
    const userAnswer = formatFollowUpAnswerValue(question, input.answers[question.id]);
    const previousAnswer = input.previousAnswers?.[question.id];
    const assumed = input.assumption?.selections[question.id];
    const details: Array<string> = [];
    if (overturnedAssumption && assumed !== undefined) {
      details.push(`- Previously assumed: ${formatFollowUpAnswerValue(question, assumed)}`);
    }
    if (previousAnswer !== undefined) {
      details.push(`- Previously answered: ${formatFollowUpAnswerValue(question, previousAnswer)}`);
    }
    details.push(
      input.previousAnswers !== null || overturnedAssumption
        ? `- New user answer: ${userAnswer}`
        : `- User's answer: ${userAnswer}`,
    );
    return `**${question.header}**: ${question.question}\n${details.join("\n")}`;
  });
  const reasoningNote =
    overturnedAssumption && input.assumption?.reasoning
      ? `\n\n(Previous assumption reasoning: ${input.assumption.reasoning})`
      : "";
  return `${header}\n\n${lines.join("\n\n")}${reasoningNote}`;
}

export interface ParsedFollowUpQuestionEntry {
  readonly header: string;
  readonly question: string;
  readonly answerText: string;
  readonly previousAnswerText?: string | undefined;
  readonly previousAssumptionText?: string | undefined;
}

export interface ParsedUserQuestionFollowUp {
  readonly kind: "answered" | "updated" | "overturned";
  readonly entries: ReadonlyArray<ParsedFollowUpQuestionEntry>;
  readonly assumptionReasoning?: string | undefined;
}

const FOLLOW_UP_HEADERS: ReadonlyArray<{
  readonly prefix: string;
  readonly kind: ParsedUserQuestionFollowUp["kind"];
}> = [
  { prefix: "The user updated their answer to an earlier question:", kind: "updated" },
  {
    prefix: "The user reviewed your recorded assumption and changed the answer:",
    kind: "overturned",
  },
  { prefix: "The user answered your earlier question:", kind: "answered" },
];

export function parseUserQuestionFollowUpMessage(text: string): ParsedUserQuestionFollowUp | null {
  const normalized = text.replaceAll("\r\n", "\n").trim();
  const matchedHeader = FOLLOW_UP_HEADERS.find((candidate) =>
    normalized.startsWith(candidate.prefix),
  );
  if (!matchedHeader) return null;

  let body = normalized.slice(matchedHeader.prefix.length).trim();
  let assumptionReasoning: string | undefined;
  const reasoningMarker = "\n\n(Previous assumption reasoning: ";
  const reasoningIndex = body.lastIndexOf(reasoningMarker);
  if (reasoningIndex !== -1 && body.endsWith(")")) {
    assumptionReasoning = body.slice(reasoningIndex + reasoningMarker.length, -1).trim();
    body = body.slice(0, reasoningIndex).trim();
  }
  if (!body) return null;

  const blocks = body.split(/\n\n(?=\*\*[^*\n]+\*\*: )/);
  const entries: Array<ParsedFollowUpQuestionEntry> = [];
  for (const block of blocks) {
    const headerMatch = /^\*\*([^*\n]+)\*\*: ([^\n]*)(?:\n([\s\S]*))?$/.exec(block);
    if (!headerMatch) continue;
    const header = headerMatch[1]?.trim() ?? "";
    const questionLines: Array<string> = [headerMatch[2] ?? ""];
    const restLines = (headerMatch[3] ?? "").split("\n");
    let previousAssumptionText: string | undefined;
    let previousAnswerText: string | undefined;
    let answerText: string | undefined;
    let currentField: "question" | "assumed" | "previous" | "answer" = "question";

    for (const line of restLines) {
      if (line.startsWith("- Previously assumed: ")) {
        currentField = "assumed";
        previousAssumptionText = line.slice("- Previously assumed: ".length);
      } else if (line.startsWith("- Previously answered: ")) {
        currentField = "previous";
        previousAnswerText = line.slice("- Previously answered: ".length);
      } else if (line.startsWith("- New user answer: ")) {
        currentField = "answer";
        answerText = line.slice("- New user answer: ".length);
      } else if (line.startsWith("- User's answer: ")) {
        currentField = "answer";
        answerText = line.slice("- User's answer: ".length);
      } else if (currentField === "question") {
        questionLines.push(line);
      } else if (currentField === "assumed") {
        previousAssumptionText = `${previousAssumptionText ?? ""}\n${line}`;
      } else if (currentField === "previous") {
        previousAnswerText = `${previousAnswerText ?? ""}\n${line}`;
      } else {
        answerText = `${answerText ?? ""}\n${line}`;
      }
    }

    const question = questionLines.join("\n").trim();
    const cleanedAnswer = (answerText ?? "").trim();
    if (!question && !cleanedAnswer) continue;
    entries.push({
      header,
      question,
      answerText: cleanedAnswer === "(no answer)" ? "" : cleanedAnswer,
      ...(previousAnswerText !== undefined
        ? { previousAnswerText: previousAnswerText.trim() }
        : {}),
      ...(previousAssumptionText !== undefined
        ? { previousAssumptionText: previousAssumptionText.trim() }
        : {}),
    });
  }

  return entries.length > 0
    ? {
        kind: matchedHeader.kind,
        entries,
        ...(assumptionReasoning ? { assumptionReasoning } : {}),
      }
    : null;
}
