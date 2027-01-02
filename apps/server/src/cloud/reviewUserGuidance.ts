import type { MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2RuntimeRequest,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
  OrchestrationV2UserInputQuestion,
} from "@t3tools/contracts/orchestrationV2";
import type { UserQuestionRecord } from "@t3tools/contracts/userQuestion";
import { expandAssistantCitationsForProvider } from "@t3tools/shared/assistantCitations";
import { composerContextProviderTextForDisplay } from "@t3tools/shared/composerContextReferences";
import {
  getQuestionAnswerText,
  parseAnsweredQuestionMessageId,
  questionAnswerEntries,
} from "@t3tools/shared/questionAnswers";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";

import { resolveAttachmentPath } from "../attachmentStore.ts";
import { turnItemsSinceContextBoundary } from "../orchestration-v2/contextBoundary.ts";
import {
  attachedContext,
  visibleConversationItems,
} from "../orchestration-v2/ContextHandoffService.ts";
import type * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import type * as UserQuestions from "../questions/UserQuestions.ts";

export const MAX_USER_GUIDANCE_BYTES = 32 * 1024;
const MIN_ENTRY_BODY_BYTES = 512;
const ATTACHED_EXCERPT_MAX_CHARS = 4_000;
const MAX_FORK_DEPTH = 8;
const APPROVAL_FEEDBACK_PREFIX = "approval-feedback:";

const utf8Encoder = new TextEncoder();

export function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).byteLength;
}

/** Slices `text` to at most `maxBytes` UTF-8 bytes without splitting code points. */
function sliceUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (utf8ByteLength(text) <= maxBytes) return text;

  let bytes = 0;
  let endIndex = 0;
  for (const ch of text) {
    const chBytes = utf8Encoder.encode(ch).byteLength;
    if (bytes + chBytes > maxBytes) break;
    bytes += chBytes;
    endIndex += ch.length;
  }

  // Prefer cutting cleanly at a nearby newline or space in the last 10% of the slice.
  const raw = text.slice(0, endIndex);
  const softFloor = Math.floor(raw.length * 0.9);
  const lastNewline = raw.lastIndexOf("\n");
  if (lastNewline >= softFloor) {
    return raw.slice(0, lastNewline);
  }
  const lastSpace = raw.lastIndexOf(" ");
  if (lastSpace >= softFloor) {
    return raw.slice(0, lastSpace);
  }
  return raw;
}

export type ReviewUserGuidanceEntryKind =
  | "user_request"
  | "user_message"
  | "user_steer"
  | "question_answer"
  | "accepted_assumption"
  | "dismissed_question"
  | "unreviewed_assumption"
  | "approval_feedback";

export interface ReviewUserGuidanceEntry {
  readonly kind: ReviewUserGuidanceEntryKind;
  readonly label: string;
  readonly body: string;
  readonly threadId: string;
  readonly itemId?: string | undefined;
  readonly questionId?: string | undefined;
  readonly timestampMs?: number | undefined;
}

export interface ReviewUserGuidanceResult {
  readonly summary: string;
  readonly truncated: boolean;
}

function formatEntryHeader(
  index: number,
  entry: ReviewUserGuidanceEntry,
  primaryThreadId: string,
): string {
  const refs: Array<string> = [];
  if (entry.threadId !== primaryThreadId) {
    refs.push(`thread: ${entry.threadId}`);
  }
  if (entry.itemId) {
    refs.push(`item: ${entry.itemId}`);
  } else if (entry.questionId) {
    refs.push(`question: ${entry.questionId}`);
  }
  const suffix = refs.length > 0 ? ` (${refs.join(", ")})` : "";
  return `### ${index}. ${entry.label}${suffix}`;
}

function formatEntryTruncationTrailer(
  entry: ReviewUserGuidanceEntry,
  omittedBytes: number,
): string {
  if (entry.itemId) {
    return `\n[... truncated ${omittedBytes} bytes; read full item with t3_thread_read({ threadId: "${entry.threadId}", view: "activity", itemId: "${entry.itemId}" })]`;
  }
  return `\n[... truncated ${omittedBytes} bytes; inspect thread "${entry.threadId}" with t3_thread_read({ threadId: "${entry.threadId}", view: "messages" })]`;
}

function formatTruncationBanner(input: {
  readonly threadId: string;
  readonly totalEntries: number;
  readonly keptEntries: number;
  readonly omittedEntries: number;
  readonly clippedEntries: number;
  readonly omittedExternalContent: boolean;
  readonly maxBytes: number;
}): string {
  const limitLabel =
    input.maxBytes % 1024 === 0 ? `${input.maxBytes / 1024} KB` : `${input.maxBytes} bytes`;
  const details: Array<string> = [];
  if (input.omittedEntries > 0) {
    details.push(
      `showing ${input.keptEntries} of ${input.totalEntries} entries (${input.omittedEntries} middle ${input.omittedEntries === 1 ? "entry" : "entries"} omitted)`,
    );
  } else {
    details.push(`all ${input.totalEntries} entries listed`);
  }
  if (input.clippedEntries > 0) {
    details.push(
      `${input.clippedEntries} included ${input.clippedEntries === 1 ? "entry was" : "entries were"} cut off`,
    );
  }
  if (input.omittedExternalContent) {
    details.push("one or more large pasted text attachments were omitted");
  }
  return `NOTE: This user guidance summary was truncated to fit the ${limitLabel} limit (${details.join("; ")}). Do not assume omitted or cut-off text was unimportant. Use \`t3_thread_read\` on thread \`${input.threadId}\` (e.g. \`t3_thread_read({ threadId: "${input.threadId}", view: "messages" })\` or \`view: "activity"\` with \`itemId\`/\`textOffset\`) to read the full user guidance whenever needed.`;
}

function formatOmissionMarker(input: {
  readonly threadId: string;
  readonly omittedCount: number;
  readonly fromIndex: number;
  readonly toIndex: number;
}): string {
  const range =
    input.fromIndex === input.toIndex
      ? `entry ${input.fromIndex}`
      : `entries ${input.fromIndex}-${input.toIndex}`;
  return `[... ${input.omittedCount} user guidance ${input.omittedCount === 1 ? "entry" : "entries"} omitted (${range}); inspect thread \`${input.threadId}\` with \`t3_thread_read\` ...]`;
}

/**
 * Formats collected user guidance into a length-limited summary (default max 32 KB).
 * Keeps short messages verbatim via water-filling and points to `t3_thread_read` if cut off.
 */
export function formatReviewUserGuidance(input: {
  readonly threadId: string;
  readonly entries: ReadonlyArray<ReviewUserGuidanceEntry>;
  readonly maxBytes?: number | undefined;
  readonly omittedExternalContent?: boolean | undefined;
}): ReviewUserGuidanceResult | undefined {
  const entries = input.entries.filter((entry) => entry.body.trim().length > 0);
  if (entries.length === 0) return undefined;

  const maxBytes = Math.max(256, input.maxBytes ?? MAX_USER_GUIDANCE_BYTES);
  const omittedExternalContent = input.omittedExternalContent === true;
  const threadLine = `Thread: ${input.threadId}`;

  const fullBlocks = entries.map(
    (entry, index) => `${formatEntryHeader(index + 1, entry, input.threadId)}\n${entry.body}`,
  );
  if (!omittedExternalContent) {
    const fullSummary = `${threadLine}\n\n${fullBlocks.join("\n\n")}`;
    if (utf8ByteLength(fullSummary) <= maxBytes) {
      return { summary: fullSummary, truncated: false };
    }
  } else {
    const banner = formatTruncationBanner({
      threadId: input.threadId,
      totalEntries: entries.length,
      keptEntries: entries.length,
      omittedEntries: 0,
      clippedEntries: 0,
      omittedExternalContent: true,
      maxBytes,
    });
    const fullWithBanner = `${banner}\n\n${threadLine}\n\n${fullBlocks.join("\n\n")}`;
    if (utf8ByteLength(fullWithBanner) <= maxBytes) {
      return { summary: fullWithBanner, truncated: true };
    }
  }

  // Reserve space for the worst-case banner and omission marker before choosing kept entries.
  const maxBannerBytes = utf8ByteLength(
    formatTruncationBanner({
      threadId: input.threadId,
      totalEntries: entries.length,
      keptEntries: entries.length,
      omittedEntries: entries.length,
      clippedEntries: entries.length,
      omittedExternalContent,
      maxBytes,
    }),
  );
  const maxOmissionBytes =
    entries.length > 2
      ? utf8ByteLength(
          formatOmissionMarker({
            threadId: input.threadId,
            omittedCount: entries.length,
            fromIndex: 2,
            toIndex: entries.length,
          }),
        ) + 2
      : 0;
  const fixedPrefixBytes = maxBannerBytes + 2 + utf8ByteLength(threadLine) + 2;

  interface IndexedEntry {
    readonly index: number; // 1-based position in `entries`
    readonly entry: ReviewUserGuidanceEntry;
    readonly header: string;
    readonly headerBytes: number;
    readonly bodyBytes: number;
    readonly maxTrailerBytes: number;
  }

  const indexed: ReadonlyArray<IndexedEntry> = entries.map((entry, idx) => {
    const header = formatEntryHeader(idx + 1, entry, input.threadId);
    const bodyBytes = utf8ByteLength(entry.body);
    return {
      index: idx + 1,
      entry,
      header,
      headerBytes: utf8ByteLength(header),
      bodyBytes,
      maxTrailerBytes: utf8ByteLength(formatEntryTruncationTrailer(entry, bodyBytes)),
    };
  });

  const entryFloorBytes = (item: IndexedEntry) =>
    item.headerBytes + 1 + Math.min(item.bodyBytes, MIN_ENTRY_BODY_BYTES + item.maxTrailerBytes);

  // Decide which entries to keep: all if they fit at floor, else first + newest tail.
  let kept: ReadonlyArray<IndexedEntry>;
  const allFloorBytes =
    fixedPrefixBytes +
    indexed.reduce((sum, item) => sum + entryFloorBytes(item), 0) +
    Math.max(0, indexed.length - 1) * 2;

  if (allFloorBytes <= maxBytes) {
    kept = indexed;
  } else {
    const selected: Array<IndexedEntry> = [indexed[0]!];
    let used = fixedPrefixBytes + maxOmissionBytes + entryFloorBytes(indexed[0]!);
    const tail: Array<IndexedEntry> = [];
    for (let i = indexed.length - 1; i >= 1; i -= 1) {
      const candidate = indexed[i]!;
      const needed = 2 + entryFloorBytes(candidate);
      if (used + needed > maxBytes) break;
      tail.unshift(candidate);
      used += needed;
    }
    kept = [...selected, ...tail];
  }

  const omittedCount = entries.length - kept.length;
  const omissionMarker =
    omittedCount > 0
      ? formatOmissionMarker({
          threadId: input.threadId,
          omittedCount,
          fromIndex: 2,
          toIndex: kept.length > 1 ? kept[1]!.index - 1 : entries.length,
        })
      : null;

  // Water-fill remaining body budget so short messages stay completely verbatim.
  const blockCount = kept.length + (omissionMarker ? 1 : 0);
  const overheadBytes =
    fixedPrefixBytes +
    (omissionMarker ? utf8ByteLength(omissionMarker) : 0) +
    Math.max(0, blockCount - 1) * 2 +
    kept.reduce((sum, item) => sum + item.headerBytes + 1, 0);

  let remainingBudget = Math.max(0, maxBytes - overheadBytes);
  const allocatedBodies = new Map<number, { readonly text: string; readonly clipped: boolean }>();
  let unfixed: Array<IndexedEntry> = [...kept];

  while (unfixed.length > 0) {
    const share = Math.floor(remainingBudget / unfixed.length);
    const fit = unfixed.filter((item) => item.bodyBytes <= share);
    if (fit.length === 0) break;
    for (const item of fit) {
      allocatedBodies.set(item.index, { text: item.entry.body, clipped: false });
      remainingBudget = Math.max(0, remainingBudget - item.bodyBytes);
    }
    unfixed = unfixed.filter((item) => item.bodyBytes > share);
  }

  let clippedCount = 0;
  for (let i = 0; i < unfixed.length; i += 1) {
    const item = unfixed[i]!;
    const share = Math.floor(remainingBudget / (unfixed.length - i));
    const textBudget = Math.max(0, share - item.maxTrailerBytes);
    const prefix = sliceUtf8Bytes(item.entry.body, textBudget);
    const omittedBytes = Math.max(1, item.bodyBytes - utf8ByteLength(prefix));
    const trailer = formatEntryTruncationTrailer(item.entry, omittedBytes);
    const combined =
      textBudget > 0 && utf8ByteLength(prefix + trailer) <= share
        ? prefix + trailer
        : sliceUtf8Bytes(item.entry.body, share);
    allocatedBodies.set(item.index, { text: combined, clipped: true });
    remainingBudget = Math.max(0, remainingBudget - utf8ByteLength(combined));
    clippedCount += 1;
  }

  const banner = formatTruncationBanner({
    threadId: input.threadId,
    totalEntries: entries.length,
    keptEntries: kept.length,
    omittedEntries: omittedCount,
    clippedEntries: clippedCount,
    omittedExternalContent,
    maxBytes,
  });

  const blocks: Array<string> = [];
  for (let i = 0; i < kept.length; i += 1) {
    const item = kept[i]!;
    const renderedBody = allocatedBodies.get(item.index)?.text ?? "";
    blocks.push(`${item.header}\n${renderedBody}`);
    if (i === 0 && omissionMarker !== null) {
      blocks.push(omissionMarker);
    }
  }

  let summary = `${banner}\n\n${threadLine}\n\n${blocks.join("\n\n")}`;
  if (utf8ByteLength(summary) > maxBytes) {
    summary = sliceUtf8Bytes(summary, maxBytes);
  }
  return { summary, truncated: true };
}

function formatQuestionSelectionList(
  questions: ReadonlyArray<OrchestrationV2UserInputQuestion>,
  record: Readonly<Record<string, unknown>>,
  valueLabel: string,
): string {
  return questions
    .map((question) => {
      const answerText = getQuestionAnswerText(record[question.id], question).trim();
      const heading = question.header
        ? `**${question.header}**: ${question.question}`
        : question.question;
      return `${heading}\n- ${valueLabel}: ${answerText || "(none selected)"}`;
    })
    .join("\n\n");
}

function isDirectUserGuidanceMessage(
  item: Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }>,
): boolean {
  return (
    item.createdBy === "user" &&
    item.scheduledTaskId === undefined &&
    item.idleCompaction === undefined &&
    item.senderThreadId === undefined &&
    item.linkedSender === undefined &&
    item.workflowScript !== true
  );
}

function isPastedTextAttachment(
  attachment: Extract<
    OrchestrationV2TurnItem,
    { readonly type: "user_message" }
  >["attachments"][number],
): boolean {
  return (
    attachment.type === "file" &&
    "source" in attachment &&
    attachment.source?._tag === "pasted-text"
  );
}

function formatApprovalFeedbackEntry(
  request: OrchestrationV2RuntimeRequest,
  threadId: string,
): ReviewUserGuidanceEntry | null {
  if (request.kind === "user_input") return null;
  const feedback = request.feedback?.trim();
  if (!feedback) return null;
  const qualifier = [request.kind, request.decision].filter(Boolean).join(", ");
  return {
    kind: "approval_feedback",
    label: `Approval feedback (${qualifier})`,
    body: feedback,
    threadId,
    timestampMs: DateTime.toEpochMillis(request.resolvedAt ?? request.createdAt),
  };
}

function formatUserQuestionRecordEntry(record: UserQuestionRecord): ReviewUserGuidanceEntry | null {
  if (record.status === "answered" && record.answer !== null) {
    const lines = formatQuestionSelectionList(
      record.questions,
      record.answer.answers,
      record.answer.overturnedAssumption
        ? "User's answer (overturned assumption)"
        : "User's answer",
    );
    const assumptionNote =
      record.answer.overturnedAssumption && record.assumption?.reasoning
        ? `\n\n(Replaced earlier assumption: ${record.assumption.reasoning})`
        : "";
    return {
      kind: "question_answer",
      label: record.answer.overturnedAssumption
        ? "Question answered (overturned assumption)"
        : "Question answered",
      body: `${lines}${assumptionNote}`,
      threadId: record.threadId,
      questionId: record.id,
      timestampMs:
        Date.parse(record.answer.answeredAt) || Date.parse(record.updatedAt) || undefined,
    };
  }
  if (record.status === "accepted" && record.assumption !== null) {
    const lines = formatQuestionSelectionList(
      record.questions,
      record.assumption.selections,
      "Accepted assumption",
    );
    return {
      kind: "accepted_assumption",
      label: "User accepted assumption",
      body: `${lines}\n\nReasoning: ${record.assumption.reasoning}`,
      threadId: record.threadId,
      questionId: record.id,
      timestampMs:
        (record.acceptedAt ? Date.parse(record.acceptedAt) : NaN) ||
        Date.parse(record.updatedAt) ||
        undefined,
    };
  }
  if (record.status === "dismissed") {
    const lines = record.questions
      .map((question) =>
        question.header ? `**${question.header}**: ${question.question}` : question.question,
      )
      .join("\n");
    return {
      kind: "dismissed_question",
      label: "User dismissed question",
      body: `${lines}\n- User dismissed this prompt without approving an option.`,
      threadId: record.threadId,
      questionId: record.id,
      timestampMs:
        (record.dismissedAt ? Date.parse(record.dismissedAt) : NaN) ||
        Date.parse(record.updatedAt) ||
        undefined,
    };
  }
  if (record.status === "assumed" && record.assumption !== null) {
    const lines = formatQuestionSelectionList(
      record.questions,
      record.assumption.selections,
      "Unreviewed agent assumption (not yet confirmed by user)",
    );
    return {
      kind: "unreviewed_assumption",
      label: "Unreviewed agent assumption",
      body: `${lines}\n\nReasoning: ${record.assumption.reasoning}`,
      threadId: record.threadId,
      questionId: record.id,
      timestampMs:
        Date.parse(record.assumption.recordedAt) || Date.parse(record.updatedAt) || undefined,
    };
  }
  return null;
}

interface ThreadGuidanceSegment {
  readonly threadId: ThreadId;
  readonly boundary: number;
  readonly postBoundaryRunIds: ReadonlySet<RunId>;
  readonly forkCutoffMs: number | null;
  readonly items: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly runtimeRequests: ReadonlyArray<OrchestrationV2RuntimeRequest>;
}

/**
 * Collects a length-limited (<= 32 KB) summary of all ways the user guided `threadId`:
 * direct prompts, steers, attached review comments/preview annotations, pasted text,
 * answered questions, accepted/dismissed/unreviewed assumptions, and approval feedback.
 */
export const collectReviewUserGuidance = Effect.fn("DockyardTaskClient.collectReviewUserGuidance")(
  function* (input: {
    readonly threadId: ThreadId;
    readonly orchestrator: Orchestrator.OrchestratorV2["Service"];
    readonly userQuestions?: Option.Option<UserQuestions.UserQuestions["Service"]> | undefined;
    readonly fileSystem?: Option.Option<FileSystem.FileSystem> | undefined;
    readonly attachmentsDir?: string | undefined;
    readonly maxBytes?: number | undefined;
  }) {
    const segments: Array<ThreadGuidanceSegment> = [];
    const visited = new Set<ThreadId>();
    let currentThreadId: ThreadId | null = input.threadId;
    let throughRunId: RunId | undefined;

    if (typeof input.orchestrator.getThreadRecords !== "function") return undefined;

    for (let depth = 0; depth < MAX_FORK_DEPTH && currentThreadId !== null; depth += 1) {
      if (visited.has(currentThreadId)) break;
      visited.add(currentThreadId);
      const loaded: Pick<
        OrchestrationV2ThreadProjection,
        "thread" | "runs" | "attempts" | "nodes" | "turnItems" | "runtimeRequests"
      > | null = yield* input.orchestrator
        .getThreadRecords(
          currentThreadId,
          ["runs", "attempts", "nodes", "turnItems", "runtimeRequests"],
          {
            ...(throughRunId === undefined ? {} : { throughRunId }),
            supersededAttemptsOnly: true,
            turnItemTypes: ["user_message", "user_input_request"],
          },
        )
        .pipe(Effect.orElseSucceed(() => null));
      if (loaded === null) break;

      const forkRun =
        throughRunId === undefined ? undefined : loaded.runs.find((run) => run.id === throughRunId);
      if (throughRunId !== undefined && forkRun === undefined) break;

      // Restrict parent segments to runs at or before the fork point so post-fork parent turns never leak in.
      const eligibleRuns = loaded.runs.filter(
        (run) =>
          run.status !== "rolled_back" && (forkRun === undefined || run.ordinal <= forkRun.ordinal),
      );
      const eligibleRunIds = new Set(eligibleRuns.map((run) => run.id));
      const eligibleTurnItems = loaded.turnItems.filter((item) =>
        item.runId === null
          ? forkRun === undefined ||
            DateTime.toEpochMillis(item.updatedAt) <=
              DateTime.toEpochMillis(
                forkRun.completedAt ?? forkRun.startedAt ?? forkRun.requestedAt,
              )
          : eligibleRunIds.has(item.runId),
      );

      const { boundary, turnItems: boundedItems } = turnItemsSinceContextBoundary({
        runs: eligibleRuns,
        turnItems: eligibleTurnItems,
      });
      const postBoundaryRunIds = new Set(
        eligibleRuns.filter((run) => run.ordinal >= boundary).map((run) => run.id),
      );
      const visibleItems = visibleConversationItems(
        { runs: eligibleRuns, attempts: loaded.attempts },
        boundedItems,
      )
        .filter((item) =>
          item.runId === null ? boundary === 0 : postBoundaryRunIds.has(item.runId),
        )
        .toSorted((left, right) => left.ordinal - right.ordinal);

      const visibleNodes = new Set([
        ...(loaded.nodes ?? [])
          .filter((node) => node.runId !== null && postBoundaryRunIds.has(node.runId))
          .map((node) => node.id),
        ...visibleItems.flatMap((item) => (item.nodeId !== null ? [item.nodeId] : [])),
      ]);
      const relevantRuntimeRequests = loaded.runtimeRequests.filter((request) =>
        visibleNodes.has(request.nodeId),
      );

      segments.unshift({
        threadId: currentThreadId,
        boundary,
        postBoundaryRunIds,
        forkCutoffMs:
          forkRun === undefined
            ? null
            : DateTime.toEpochMillis(
                forkRun.completedAt ?? forkRun.startedAt ?? forkRun.requestedAt,
              ),
        items: visibleItems,
        runtimeRequests: relevantRuntimeRequests,
      });

      const forkedFrom: OrchestrationV2ThreadProjection["thread"]["forkedFrom"] =
        loaded.thread.forkedFrom;
      if (boundary > 0 || forkedFrom?.type !== "run") break;
      currentThreadId = forkedFrom.threadId;
      throughRunId = forkedFrom.runId;
    }

    // Batch-resolve full text for any user_message whose turn-item body was deduplicated.
    const messagesByThread = new Map<ThreadId, ReadonlyMap<MessageId, { readonly text: string }>>();
    for (const segment of segments) {
      const omittedIds = segment.items.flatMap((item) =>
        item.type === "user_message" &&
        isDirectUserGuidanceMessage(item) &&
        item.textOmitted === true
          ? [item.messageId]
          : [],
      );
      if (omittedIds.length === 0 || typeof input.orchestrator.getMessagesById !== "function") {
        continue;
      }
      const resolved = yield* input.orchestrator
        .getMessagesById(segment.threadId, omittedIds)
        .pipe(Effect.orElseSucceed(() => new Map()));
      messagesByThread.set(segment.threadId, resolved);
    }

    const fs = input.fileSystem && Option.isSome(input.fileSystem) ? input.fileSystem.value : null;
    const attachmentsDir = input.attachmentsDir;
    const maxPasteReadBytes = input.maxBytes ?? MAX_USER_GUIDANCE_BYTES;

    const readAttachmentsSummary = Effect.fn("reviewUserGuidance.readAttachmentsSummary")(
      function* (
        item: Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }>,
        threadId: ThreadId,
      ) {
        if (item.attachments.length === 0) {
          return { parts: [] as ReadonlyArray<string>, omittedPasted: false };
        }
        const parts: Array<string> = [];
        const otherNames: Array<string> = [];
        let omittedPasted = false;
        for (const attachment of item.attachments) {
          if (!isPastedTextAttachment(attachment)) {
            otherNames.push(attachment.name);
            continue;
          }
          let inlined: string | null = null;
          if (fs !== null && attachmentsDir !== undefined) {
            const path = resolveAttachmentPath({ attachmentsDir, attachment });
            if (path !== null) {
              const info = yield* fs.stat(path).pipe(Effect.orElseSucceed(() => null));
              if (info !== null && Number(info.size) <= maxPasteReadBytes) {
                inlined = yield* fs.readFileString(path).pipe(Effect.orElseSucceed(() => null));
              }
            }
          }
          if (inlined !== null && inlined.trim().length > 0) {
            parts.push(`[Pasted text: ${attachment.name}]\n${inlined.trim()}`);
          } else {
            omittedPasted = true;
            const sizeNote =
              "sizeBytes" in attachment && typeof attachment.sizeBytes === "number"
                ? ` (${attachment.sizeBytes} bytes)`
                : "";
            parts.push(
              `[Pasted text "${attachment.name}"${sizeNote} omitted; read full item with t3_thread_read({ threadId: "${threadId}", view: "activity", itemId: "${item.id}" })]`,
            );
          }
        }
        if (otherNames.length > 0) {
          parts.push(`[Attachments: ${otherNames.join(", ")}]`);
        }
        return { parts, omittedPasted };
      },
    );

    const seenQuestionIds = new Set<string>();
    const seenRequestIds = new Set<string>();
    const seenApprovalRequestIds = new Set<string>();
    const entries: Array<ReviewUserGuidanceEntry> = [];
    let sawFirstUserMessage = false;
    let omittedExternalContent = false;

    for (const segment of segments) {
      const resolvedMessages = messagesByThread.get(segment.threadId);
      const segmentEntries: Array<{
        readonly order: number;
        readonly timestampMs: number;
        readonly entry: ReviewUserGuidanceEntry;
      }> = [];
      let order = 0;

      for (const item of segment.items) {
        if (item.type === "user_message") {
          if (!isDirectUserGuidanceMessage(item)) continue;

          const answeredMeta = parseAnsweredQuestionMessageId(item.messageId);
          if (answeredMeta?.kind === "async-answer") {
            if (seenRequestIds.has(answeredMeta.requestId)) continue;
            seenRequestIds.add(answeredMeta.requestId);
          } else if (
            answeredMeta?.kind === "user-question-answer" &&
            answeredMeta.questionId !== undefined
          ) {
            seenQuestionIds.add(answeredMeta.questionId);
          }

          if (item.messageId.startsWith(APPROVAL_FEEDBACK_PREFIX)) {
            const reqId = item.messageId.slice(APPROVAL_FEEDBACK_PREFIX.length).trim();
            if (reqId) seenApprovalRequestIds.add(reqId);
          }

          const rawText =
            item.textOmitted === true
              ? (resolvedMessages?.get(item.messageId)?.text ?? item.text)
              : item.text;
          const cleaned = composerContextProviderTextForDisplay(
            expandAssistantCitationsForProvider(rawText),
          ).trim();
          const attached = attachedContext(
            rawText === item.text ? item : { ...item, text: rawText },
            ATTACHED_EXCERPT_MAX_CHARS,
          );
          const attachmentInfo = yield* readAttachmentsSummary(item, segment.threadId);
          if (attachmentInfo.omittedPasted) omittedExternalContent = true;

          const bodyParts = [
            cleaned,
            attached?.attachedComments,
            attached?.attachedExcerpts,
            ...attachmentInfo.parts,
          ].filter((part): part is string => Boolean(part && part.trim().length > 0));
          const body = bodyParts.join("\n\n").trim();
          if (!body) continue;

          let kind: ReviewUserGuidanceEntryKind;
          let label: string;
          if (answeredMeta !== null) {
            kind = "question_answer";
            label = "Question answered";
          } else if (item.messageId.startsWith(APPROVAL_FEEDBACK_PREFIX)) {
            kind = "approval_feedback";
            label = "Approval feedback";
          } else if (
            item.inputIntent === "steer" ||
            item.inputIntent === "promoted_queued_to_steer"
          ) {
            kind = "user_steer";
            label = "User steer";
          } else if (!sawFirstUserMessage) {
            sawFirstUserMessage = true;
            kind = "user_request";
            label = "User request";
          } else {
            kind = "user_message";
            label = "User follow-up";
          }

          const timestampMs = DateTime.toEpochMillis(item.updatedAt);
          segmentEntries.push({
            order: order++,
            timestampMs,
            entry: {
              kind,
              label,
              body,
              threadId: segment.threadId,
              itemId: item.id,
              timestampMs,
            },
          });
          continue;
        }

        if (item.type === "user_input_request") {
          if (item.questionAnswer === undefined || item.answeredBy !== undefined) continue;
          if (seenRequestIds.has(item.requestId)) continue;
          seenRequestIds.add(item.requestId);
          const qaEntries = questionAnswerEntries(item.questionAnswer, item.questions);
          const body = qaEntries
            .map((qa) => {
              const heading = qa.header
                ? `**${qa.header}**: ${qa.question ?? qa.id}`
                : (qa.question ?? qa.id);
              const answerText = qa.noneSelected ? "(none selected)" : qa.text || "(no answer)";
              return `${heading}\n- User's answer: ${answerText}`;
            })
            .join("\n\n")
            .trim();
          if (!body) continue;
          const timestampMs = DateTime.toEpochMillis(item.updatedAt);
          segmentEntries.push({
            order: order++,
            timestampMs,
            entry: {
              kind: "question_answer",
              label: "Question answered",
              body,
              threadId: segment.threadId,
              itemId: item.id,
              timestampMs,
            },
          });
        }
      }

      for (const request of segment.runtimeRequests) {
        if (seenApprovalRequestIds.has(request.id)) continue;
        const entry = formatApprovalFeedbackEntry(request, segment.threadId);
        if (entry === null) continue;
        seenApprovalRequestIds.add(request.id);
        segmentEntries.push({
          order: order++,
          timestampMs: entry.timestampMs ?? 0,
          entry,
        });
      }

      // Include sidebar UserQuestions scoped to this segment's visible history.
      if (input.userQuestions && Option.isSome(input.userQuestions)) {
        const listed = yield* input.userQuestions.value
          .list({ threadId: segment.threadId, includeResolved: true })
          .pipe(Effect.orElseSucceed(() => ({ questions: [] })));
        for (const record of listed.questions) {
          if (seenQuestionIds.has(record.id)) continue;
          if (record.requestId !== null && seenRequestIds.has(record.requestId)) continue;
          if (record.runId !== null) {
            if (!segment.postBoundaryRunIds.has(record.runId)) continue;
          } else {
            if (segment.boundary > 0) continue;
            if (
              segment.forkCutoffMs !== null &&
              (Date.parse(record.createdAt) || Number.POSITIVE_INFINITY) > segment.forkCutoffMs
            ) {
              continue;
            }
          }
          const entry = formatUserQuestionRecordEntry(record);
          if (entry === null) continue;
          seenQuestionIds.add(record.id);
          if (record.requestId !== null) seenRequestIds.add(record.requestId);
          segmentEntries.push({
            order: order++,
            timestampMs: entry.timestampMs ?? (Date.parse(record.createdAt) || 0),
            entry,
          });
        }
      }

      segmentEntries.sort((left, right) =>
        left.timestampMs !== right.timestampMs
          ? left.timestampMs - right.timestampMs
          : left.order - right.order,
      );
      for (const item of segmentEntries) {
        entries.push(item.entry);
      }
    }

    return formatReviewUserGuidance({
      threadId: input.threadId,
      entries,
      maxBytes: input.maxBytes,
      omittedExternalContent,
    });
  },
);
