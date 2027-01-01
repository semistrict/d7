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
const CLOCK_SKEW_GRACE_MS = 15 * 60_000;
export const IDLE_GUIDANCE_SUMMARY = "Checked if the agent needs guidance to continue";
export const IDLE_GUIDANCE_CLAIMED_TASKS_SUMMARY =
  "Checked if claimed workstream tasks should be updated";

export interface IdleGuidanceClaimedTask {
  readonly workstreamId: string;
  readonly workstreamTitle: string;
  readonly itemId: string;
  readonly title: string;
  readonly status: string;
  readonly claimedAt: number | null;
}

export const IDLE_GUIDANCE_PROMPT = [
  "[T3 Code suggestion (optional)] This thread stopped with no open pull request, active background work, or open user question. This is only a recommendation, not a requirement:",
  "",
  "- If you were waiting on the user's go-ahead, offering next steps, or need a decision to continue, either proceed directly when the next step is clear, or call `ask_user_question` (it raises the question to the user and, if they don't reply before the timer expires, lets you call `record_question_assumption` to keep making progress or `keep_question_open` if you truly must wait).",
  "- If the user's request is already completely finished and nothing else is needed, briefly confirm and stop. Do not ask a filler question or invent extra work.",
].join("\n");

function singleLineClip(text: string, maxChars: number): string {
  const clean = text.replaceAll(/\s+/g, " ").trim();
  const chars = Array.from(clean);
  return chars.length > maxChars ? `${chars.slice(0, maxChars - 1).join("")}…` : clean;
}

function formatClaimedTaskBullet(task: IdleGuidanceClaimedTask): string {
  const title = singleLineClip(task.title, 160) || task.itemId;
  const workstreamTitle = singleLineClip(task.workstreamTitle, 80) || task.workstreamId;
  return `- "${title}" (workstream: "${workstreamTitle}", workstreamId: \`${task.workstreamId}\`, itemId: \`${task.itemId}\`)`;
}

export function buildIdleGuidancePrompt(input: {
  readonly includeGeneralGuidance: boolean;
  readonly claimedTasks: ReadonlyArray<IdleGuidanceClaimedTask>;
}): string {
  if (input.claimedTasks.length === 0) {
    return IDLE_GUIDANCE_PROMPT;
  }
  const taskLines = input.claimedTasks.map(formatClaimedTaskBullet);
  if (input.includeGeneralGuidance) {
    return [
      "[T3 Code suggestion (optional)] This thread stopped with no open pull request, active background work, or open user question, while still holding claimed workstream task(s) in progress:",
      ...taskLines,
      "",
      "This is only a recommendation, not a requirement:",
      "",
      '- If a claimed task is finished, mark it done with `d7.tasks.act` in `d7_transact` (`action: "complete"`). If you are no longer working on it or want someone else to pick it up, release it the same way (`action: "release"`).',
      "- If you were waiting on the user's go-ahead, offering next steps, or need a decision to continue, either proceed directly when the next step is clear, or call `ask_user_question` (it raises the question to the user and, if they don't reply before the timer expires, lets you call `record_question_assumption` to keep making progress or `keep_question_open` if you truly must wait).",
      "- If the work is still waiting on something external or nothing else is needed, briefly confirm where things stand and stop. Do not ask a filler question or invent extra work.",
    ].join("\n");
  }
  return [
    "[T3 Code suggestion (optional)] This thread stopped while still holding claimed workstream task(s) in progress:",
    ...taskLines,
    "",
    "This is only a recommendation, not a requirement:",
    "",
    '- If a claimed task is finished, mark it done with `d7.tasks.act` in `d7_transact` (`action: "complete"`).',
    '- If you are no longer working on it or want someone else to pick it up, release it the same way (`action: "release"`).',
    "- If it is genuinely still in progress or waiting on external work or review, leave it as is (or update its status) and stop without inventing extra work.",
  ].join("\n");
}

export function idleGuidanceSummary(input: {
  readonly includeGeneralGuidance: boolean;
  readonly claimedTasks: ReadonlyArray<IdleGuidanceClaimedTask>;
}): string {
  return !input.includeGeneralGuidance && input.claimedTasks.length > 0
    ? IDLE_GUIDANCE_CLAIMED_TASKS_SUMMARY
    : IDLE_GUIDANCE_SUMMARY;
}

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

function latestMessageMarkers(messages: IdleGuidanceRecords["messages"]): {
  readonly latestUserIndex: number;
  readonly latestUserMs: number;
  readonly latestGuidanceIndex: number;
  readonly latestGuidanceMs: number;
} {
  let latestUserIndex = -1;
  let latestUserMs = Number.NEGATIVE_INFINITY;
  let latestGuidanceIndex = -1;
  let latestGuidanceMs = Number.NEGATIVE_INFINITY;
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!;
    const createdAtMs = DateTime.toEpochMillis(message.createdAt);
    if (isUserAuthoredPrompt(message) && createdAtMs >= latestUserMs) {
      latestUserMs = createdAtMs;
      latestUserIndex = index;
    }
    if (isIdleGuidanceMessageId(message.id) && createdAtMs >= latestGuidanceMs) {
      latestGuidanceMs = createdAtMs;
      latestGuidanceIndex = index;
    }
  }
  return { latestUserIndex, latestUserMs, latestGuidanceIndex, latestGuidanceMs };
}

function alreadyPromptedSinceLatestUserMessage(
  markers: ReturnType<typeof latestMessageMarkers>,
): boolean {
  if (markers.latestUserIndex === -1) return true;
  if (markers.latestGuidanceIndex === -1) return false;
  return (
    markers.latestGuidanceMs > markers.latestUserMs ||
    (markers.latestGuidanceMs === markers.latestUserMs &&
      markers.latestGuidanceIndex > markers.latestUserIndex)
  );
}

function isInProgressClaimedTask(task: IdleGuidanceClaimedTask): boolean {
  return task.status !== "done" && task.status !== "review";
}

function claimedTasksNeedingReminder(
  claimedTasks: ReadonlyArray<IdleGuidanceClaimedTask>,
  messages: IdleGuidanceRecords["messages"],
  markers: ReturnType<typeof latestMessageMarkers>,
): ReadonlyArray<IdleGuidanceClaimedTask> {
  const cycleGuidanceMessages =
    markers.latestGuidanceIndex === -1
      ? []
      : messages.filter((message, index) => {
          if (!isIdleGuidanceMessageId(message.id)) return false;
          if (markers.latestUserIndex === -1) return true;
          const createdAtMs = DateTime.toEpochMillis(message.createdAt);
          return (
            createdAtMs > markers.latestUserMs ||
            (createdAtMs === markers.latestUserMs && index > markers.latestUserIndex)
          );
        });

  return claimedTasks.filter((task) => {
    if (!isInProgressClaimedTask(task)) return false;
    if (markers.latestGuidanceIndex === -1) return true;
    // Checking the reminded itemId inside this cycle's guidance messages avoids repeat nudges when
    // the local machine clock lags behind the cloud claim timestamp.
    const itemMarker = `itemId: \`${task.itemId}\``;
    const claimedAtMs = task.claimedAt ?? Number.NEGATIVE_INFINITY;
    if (
      cycleGuidanceMessages.some(
        (message) =>
          message.text.includes(itemMarker) &&
          (task.claimedAt === null ||
            claimedAtMs <= DateTime.toEpochMillis(message.createdAt) + CLOCK_SKEW_GRACE_MS),
      )
    ) {
      return false;
    }
    const cycleStartMs = Math.max(markers.latestUserMs, claimedAtMs);
    if (cycleStartMs === Number.NEGATIVE_INFINITY) return false;
    if (markers.latestGuidanceMs > cycleStartMs) return false;
    if (
      markers.latestGuidanceMs === cycleStartMs &&
      (markers.latestUserMs >= claimedAtMs
        ? markers.latestGuidanceIndex > markers.latestUserIndex
        : true)
    ) {
      return false;
    }
    return true;
  });
}

export interface IdleGuidanceBaseCandidate {
  readonly runId: RunId;
  readonly providerThreadId: ProviderThreadId | null;
}

export interface IdleGuidanceCandidate extends IdleGuidanceBaseCandidate {
  readonly includeGeneralGuidance: boolean;
  readonly claimedTasks: ReadonlyArray<IdleGuidanceClaimedTask>;
}

/**
 * Checks local run/thread preconditions shared by both general idle guidance and claimed-task
 * reminders so the reactor skips remote task lookups when the thread is already ineligible.
 */
export function idleGuidanceBaseEligible(input: {
  readonly records: IdleGuidanceRecords;
  readonly shell: IdleGuidanceShell | null;
  readonly questions: ReadonlyArray<IdleGuidanceQuestion>;
  readonly nowMs: number;
}): IdleGuidanceBaseCandidate | null {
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
  if (thread.workflowRun != null) return null;
  if (thread.interactionMode === "plan") return null;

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

  return {
    runId: latestRun.id,
    providerThreadId: thread.activeProviderThreadId,
  };
}

/**
 * Decides whether a freshly completed idle thread should receive a one-time optional prompt to
 * continue, use `ask_user_question`, or complete/release claimed in-progress workstream tasks.
 */
export function idleGuidanceCandidate(input: {
  readonly records: IdleGuidanceRecords;
  readonly shell: IdleGuidanceShell | null;
  readonly questions: ReadonlyArray<IdleGuidanceQuestion>;
  readonly claimedTasks?: ReadonlyArray<IdleGuidanceClaimedTask> | undefined;
  readonly nowMs: number;
}): IdleGuidanceCandidate | null {
  const base = idleGuidanceBaseEligible(input);
  if (base === null) return null;

  const { thread, messages } = input.records;
  const markers = latestMessageMarkers(messages);
  const includeGeneralGuidance =
    thread.persistentIdentity == null &&
    !isWorkstreamCoordinatorThreadId(thread.id) &&
    !hasOpenPullRequest(thread) &&
    !alreadyPromptedSinceLatestUserMessage(markers);
  const claimedTasks = claimedTasksNeedingReminder(input.claimedTasks ?? [], messages, markers);

  if (!includeGeneralGuidance && claimedTasks.length === 0) return null;

  return {
    runId: base.runId,
    providerThreadId: base.providerThreadId,
    includeGeneralGuidance,
    claimedTasks,
  };
}
