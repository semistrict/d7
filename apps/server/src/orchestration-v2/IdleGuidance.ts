import {
  CommandId,
  MessageId,
  type ProviderThreadId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  isCompactionCommandMessage,
  isDelegatedAppThread,
  isListedThreadLineage,
  parseGoalCommand,
  type OrchestrationV2AppThread,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { isMiniOrbThreadId } from "@t3tools/contracts/realtimeVoice";
import type { UserQuestionRecord } from "@t3tools/contracts/userQuestion";
import { isWorkstreamCoordinatorThreadId } from "@t3tools/contracts/workstreams";
import { derivePendingBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { visibleThreadPullRequests } from "@t3tools/shared/threadPullRequests";
import * as DateTime from "effect/DateTime";

import { runOutcome } from "./RestartBackgroundNote.ts";

const IDLE_GUIDANCE_MESSAGE_PREFIX = "message:idle-guidance:";
export const IDLE_GUIDANCE_SUMMARY = "Checked if the agent needs guidance to continue";

export const IDLE_GUIDANCE_PROMPT = [
  "[T3 Code suggestion (optional)] This thread stopped with no open pull request, active background work, or open user question. This is only a recommendation, not a requirement:",
  "",
  "- If you were waiting on the user's go-ahead, offering next steps, or need a decision to continue, either proceed directly when the next step is clear, or call `ask_user_question` (it raises the question to the user and, if they don't reply before the timer expires, lets you call `record_question_assumption` to keep making progress or `keep_question_open` if you truly must wait).",
  "- If the user's request is already completely finished and nothing else is needed, briefly confirm and stop. Do not ask a filler question or invent extra work.",
].join("\n");

export function idleGuidanceMessageId(threadId: ThreadId, runId: RunId): MessageId {
  return MessageId.make(`${IDLE_GUIDANCE_MESSAGE_PREFIX}${threadId}:${runId}`);
}

export function idleGuidanceCommandId(threadId: ThreadId, runId: RunId): CommandId {
  return CommandId.make(`server:idle-guidance:${threadId}:${runId}`);
}

function isIdleGuidanceMessageId(messageId: MessageId): boolean {
  return messageId.startsWith(IDLE_GUIDANCE_MESSAGE_PREFIX);
}

function hasOpenPullRequest(
  thread: Pick<
    OrchestrationV2AppThread,
    "pullRequests" | "linkedPullRequest" | "branchPullRequest"
  >,
): boolean {
  const links = visibleThreadPullRequests(thread.pullRequests ?? []);
  if (links.some((link) => link.snapshot === null || link.snapshot.state === "open")) {
    return true;
  }
  return (
    links.length === 0 && (thread.linkedPullRequest != null || thread.branchPullRequest != null)
  );
}

export type IdleGuidanceRecords = Pick<
  OrchestrationV2ThreadProjection,
  | "thread"
  | "runs"
  | "messages"
  | "providerThreads"
  | "runtimeRequests"
  | "turnItems"
  | "contextTransfers"
>;

export type IdleGuidanceShell = Pick<
  OrchestrationV2ThreadShell,
  | "activeRunId"
  | "hasActionableProposedPlan"
  | "pendingGuestMessageCount"
  | "pendingRuntimeRequest"
  | "latestRunStopRequested"
  | "latestRunPermissionDenied"
  | "latestRunQuiet"
  | "latestRunBackgroundWake"
>;

export type IdleGuidanceQuestion = Pick<UserQuestionRecord, "status" | "runId">;

function isUserAuthoredPrompt(message: IdleGuidanceRecords["messages"][number]): boolean {
  return (
    message.role === "user" &&
    message.createdBy === "user" &&
    message.scheduledTaskId === undefined &&
    !isCompactionCommandMessage(message) &&
    parseGoalCommand(message) === null
  );
}

function alreadyPromptedSinceLatestUserMessage(messages: IdleGuidanceRecords["messages"]): boolean {
  let latestUserIndex = -1;
  let latestUserMs = Number.NEGATIVE_INFINITY;
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!;
    if (!isUserAuthoredPrompt(message)) continue;
    const createdAtMs = DateTime.toEpochMillis(message.createdAt);
    if (createdAtMs >= latestUserMs) {
      latestUserMs = createdAtMs;
      latestUserIndex = index;
    }
  }
  if (latestUserIndex === -1) return true;
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!;
    if (!isIdleGuidanceMessageId(message.id)) continue;
    const createdAtMs = DateTime.toEpochMillis(message.createdAt);
    if (createdAtMs > latestUserMs || (createdAtMs === latestUserMs && index > latestUserIndex)) {
      return true;
    }
  }
  return false;
}

/**
 * Decides whether a freshly completed idle thread should receive a one-time optional prompt to
 * continue or use `ask_user_question`. Returns the completed run's id and active provider thread
 * when eligible, or null otherwise.
 */
export function idleGuidanceCandidate(input: {
  readonly records: IdleGuidanceRecords;
  readonly shell: IdleGuidanceShell | null;
  readonly questions: ReadonlyArray<IdleGuidanceQuestion>;
  readonly nowMs: number;
}): {
  readonly runId: RunId;
  readonly providerThreadId: ProviderThreadId | null;
} | null {
  const { records, shell, questions, nowMs } = input;
  const { thread, runs, messages, providerThreads, runtimeRequests, turnItems, contextTransfers } =
    records;

  if (thread.deletedAt !== null || thread.archivedAt !== null) return null;
  if (thread.settledAt !== null || thread.settledOverride === "settled") return null;
  if (thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > nowMs) {
    return null;
  }
  if (thread.handoff?.state === "departing") return null;
  if (!isListedThreadLineage(thread.lineage) || isDelegatedAppThread(thread)) return null;
  if (isMiniOrbThreadId(thread.id)) return null;
  if (
    thread.persistentIdentity != null ||
    thread.workflowRun != null ||
    isWorkstreamCoordinatorThreadId(thread.id)
  ) {
    return null;
  }
  if (thread.interactionMode === "plan") return null;
  if (hasOpenPullRequest(thread)) return null;

  if (
    shell !== null &&
    (shell.activeRunId !== null ||
      shell.hasActionableProposedPlan ||
      (shell.pendingGuestMessageCount ?? 0) > 0 ||
      shell.pendingRuntimeRequest !== null ||
      shell.latestRunStopRequested === true ||
      shell.latestRunPermissionDenied === true ||
      shell.latestRunQuiet === true ||
      shell.latestRunBackgroundWake === true)
  ) {
    return null;
  }

  if (
    runs.some(
      (run) =>
        run.status === "preparing" ||
        run.status === "queued" ||
        run.status === "starting" ||
        run.status === "running" ||
        run.status === "waiting",
    )
  ) {
    return null;
  }

  const latestRun = runs
    .filter((run) => run.status !== "cancelled" || run.startedAt !== null)
    .reduce<(typeof runs)[number] | null>(
      (latest, run) => (latest === null || run.ordinal > latest.ordinal ? run : latest),
      null,
    );
  const providerThread = providerThreads.find(
    (candidate) => candidate.id === (latestRun?.providerThreadId ?? thread.activeProviderThreadId),
  );
  if (
    latestRun === null ||
    runOutcome(latestRun) !== "completed" ||
    latestRun.completedAt === null ||
    latestRun.permissionDenied === true ||
    latestRun.outputSchema !== undefined ||
    latestRun.providerInstanceId === "replay" ||
    providerThread?.driver === "replay"
  ) {
    return null;
  }

  if (runtimeRequests.some((request) => request.status === "pending")) return null;
  if (
    contextTransfers.some(
      (transfer) =>
        transfer.type === "merge_back" &&
        transfer.targetThreadId === thread.id &&
        transfer.status === "pending",
    )
  ) {
    return null;
  }

  const pendingBackgroundWork = derivePendingBackgroundWork({
    latestRun,
    runs,
    providerThreads,
    turnItems,
    activeProviderThreadId: thread.activeProviderThreadId,
    pullRequests: thread.pullRequests,
    mcpEventWatches: thread.mcpEventWatches,
    threadWatches: thread.threadWatches,
    holds: thread.holds,
  });
  if (pendingBackgroundWork.length > 0) return null;

  if (
    questions.some(
      (question) =>
        question.status === "pending" ||
        question.status === "unanswered" ||
        question.status === "awaiting_user" ||
        (question.status === "dismissed" && question.runId === latestRun.id),
    )
  ) {
    return null;
  }

  const triggerMessage = messages.find((candidate) => candidate.id === latestRun.userMessageId);
  if (
    triggerMessage === undefined ||
    isIdleGuidanceMessageId(triggerMessage.id) ||
    triggerMessage.scheduledTaskId !== undefined ||
    isCompactionCommandMessage(triggerMessage) ||
    triggerMessage.idleCompaction !== undefined ||
    parseGoalCommand(triggerMessage) !== null
  ) {
    return null;
  }

  if (alreadyPromptedSinceLatestUserMessage(messages)) return null;

  return {
    runId: latestRun.id,
    providerThreadId: thread.activeProviderThreadId,
  };
}
