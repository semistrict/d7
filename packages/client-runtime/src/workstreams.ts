import {
  DEFAULT_THREAD_ACCESS_MODE,
  sanitizeWorkstreamThreadDefaults,
  workstreamCoordinatorAvatarSeed,
  type ThreadAccessMode,
  type ThreadAccessRole,
  type WorkstreamCoordinator,
  type WorkstreamCoordinatorHandoff,
  type WorkstreamCoordinatorLeaseState,
  type WorkstreamRevision,
  type WorkstreamThreadDefaults,
  type WorkstreamThreadDefaultsModelSelection,
  type WorkstreamThreadEnvMode,
  type WorkstreamThreadReport,
  type WorkstreamThreadRuntimeMode,
  type WorkstreamThreadStatus,
} from "@t3tools/contracts/workstreams";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";

import type { EnvironmentThreadShell } from "./state/models.ts";

export {
  DEFAULT_THREAD_ACCESS_MODE,
  sanitizeWorkstreamThreadDefaults,
  workstreamCoordinatorAvatarSeed,
  type ThreadAccessMode,
  type ThreadAccessRole,
  type WorkstreamCoordinator,
  type WorkstreamCoordinatorHandoff,
  type WorkstreamCoordinatorLeaseState,
  type WorkstreamThreadDefaults,
  type WorkstreamThreadDefaultsModelSelection,
  type WorkstreamThreadEnvMode,
  type WorkstreamThreadRuntimeMode,
};

export type WorkstreamStatus = "active" | "paused" | "completed" | "archived";
export type WorkstreamTemplate = "feature" | "migration" | "bug_sweep" | "research" | "custom";
export type WorkstreamItemKind = "task" | "check" | "note";
export type WorkstreamTaskStatus = "todo" | "in_progress" | "review" | "done";
export type WorkstreamCheckStatus = "pending" | "passing" | "failing";
export type WorkstreamItemStatus = WorkstreamTaskStatus | WorkstreamCheckStatus | null;
export type WorkstreamTaskFilingState = "pending" | "filed";
export type WorkstreamTaskTriggerKind = "immediate" | "at_time" | "after_task";
export type WorkstreamTaskGateMode = "none" | "warn_on_failing_checks";
export type WorkstreamTaskScheduleState = "none" | "waiting" | "scheduled" | "ready" | "paused";

export interface WorkstreamTaskCheckoutSnapshot {
  readonly repoFullName: string | null;
  readonly remoteUrl: string | null;
  readonly branch: string | null;
  readonly headSha: string | null;
  readonly upstreamBranch: string | null;
  readonly aheadCount: number;
  readonly behindCount: number;
  readonly isDirty: boolean;
  readonly stagedCount: number;
  readonly unstagedCount: number;
  readonly untrackedCount: number;
  readonly dirtyFiles: ReadonlyArray<string>;
  readonly isWorktree: boolean;
}

export interface WorkstreamTaskProvenance {
  readonly filedByKind: "agent" | "human";
  readonly controllingUserId: string;
  readonly controllingUserDisplayName: string;
  readonly controllingUserAvatarUrl: string | null;
  readonly agent?: {
    readonly provider: string;
    readonly providerInstanceId: string | null;
    readonly model: string;
    readonly effort: string | null;
    readonly runtimeMode: string | null;
    readonly interactionMode: string | null;
    readonly persistentAgentName: string | null;
  } | null;
  readonly source?: {
    readonly threadId: string;
    readonly environmentId: string;
    readonly machineLabel: string | null;
    readonly threadTitle: string | null;
    readonly turnId: string | null;
  } | null;
  readonly checkouts: ReadonlyArray<WorkstreamTaskCheckoutSnapshot>;
  readonly relevantPaths: ReadonlyArray<string>;
}

export interface WorkstreamTaskSchedule {
  readonly triggerKind: WorkstreamTaskTriggerKind;
  readonly state: WorkstreamTaskScheduleState;
  readonly scheduledAt: number | null;
  readonly dependsOnTaskId: string | null;
  readonly delayMs: number | null;
  readonly avoidWeekends: boolean;
  readonly timezone: string | null;
  readonly dueAt: number | null;
  readonly gateMode: WorkstreamTaskGateMode;
  readonly snoozedUntil: number | null;
  readonly lastNotifiedAt: number | null;
}

export interface WorkstreamTaskScheduleInput {
  readonly triggerKind?: WorkstreamTaskTriggerKind | undefined;
  readonly scheduledAt?: number | null | undefined;
  readonly dependsOnTaskId?: string | null | undefined;
  readonly delayMs?: number | null | undefined;
  readonly avoidWeekends?: boolean | undefined;
  readonly timezone?: string | null | undefined;
  readonly gateMode?: WorkstreamTaskGateMode | undefined;
}

export interface WorkstreamTaskClaim {
  readonly userId: string;
  readonly displayName: string;
  readonly avatarUrl: string | null;
  readonly claimedAt: number;
  readonly expiresAt: number | null;
  readonly linkedThreadId: string | null;
  readonly linkedEnvironmentId: string | null;
}

export interface MultiplayerAuthor {
  readonly userId: string;
  readonly displayName: string;
  readonly avatarUrl?: string | null | undefined;
}

export interface WorkstreamSummary extends WorkstreamRevision {
  readonly id: string;
  readonly orgId?: string;
  readonly title: string;
  readonly goal: string;
  readonly status: WorkstreamStatus;
  readonly template?: WorkstreamTemplate;
  readonly teamId: string | null;
  readonly teamSlug: string | null;
  readonly projectRepos?: ReadonlyArray<string>;
  readonly threadDefaults?: WorkstreamThreadDefaults | null;
  readonly participantUserIds?: ReadonlyArray<string>;
  readonly participantTeamIds?: ReadonlyArray<string>;
  readonly taskCount?: number;
  readonly doneTaskCount?: number;
  readonly readyTaskCount?: number;
  readonly checkCount?: number;
  readonly passingCheckCount?: number;
  readonly failingCheckCount?: number;
  readonly noteCount?: number;
  readonly threadCount?: number;
  readonly coordinator?: WorkstreamCoordinator | null;
  readonly createdAt?: string;
  readonly updatedAt?: string;
  readonly createdBy?: MultiplayerAuthor | null;
}

export interface WorkstreamItemRecord {
  readonly id: string;
  readonly workstreamId?: string;
  readonly kind: WorkstreamItemKind;
  readonly title: string;
  readonly body: string;
  readonly status: WorkstreamItemStatus;
  readonly author: MultiplayerAuthor;
  readonly prompt?: string | null;
  readonly filingState?: WorkstreamTaskFilingState;
  readonly autoFileAt?: number | null;
  readonly provenance?: WorkstreamTaskProvenance | null;
  readonly schedule?: WorkstreamTaskSchedule | null;
  readonly claim?: WorkstreamTaskClaim | null;
  readonly completedBy?: MultiplayerAuthor | null;
  readonly completedAt?: number | null;
  readonly outcomeSummary?: string | null;
  readonly createdAt?: string | number;
  readonly updatedAt?: string | number;
}

export interface OrgPickupableTask {
  readonly workstreamId: string;
  readonly workstreamTitle: string;
  readonly workstreamTeamSlug: string | null;
  readonly failingCheckCount: number;
  readonly totalCheckCount: number;
  readonly passingCheckCount: number;
  readonly item: WorkstreamItemRecord;
}

export interface WorkstreamLinkedThread {
  readonly threadId: string;
  readonly environmentId: string | null;
  readonly title: string | null;
  readonly branch: string | null;
  readonly linkedAt?: string;
  readonly linkedBy?: MultiplayerAuthor | null;
  readonly accessMode?: ThreadAccessMode | null;
  readonly myRole?: ThreadAccessRole | null;
  readonly ownerUserId?: string | null;
  readonly ownerDisplayName?: string | null;
  readonly report?: WorkstreamThreadReport | null;
}

export interface WorkstreamDetail {
  readonly workstream: WorkstreamSummary;
  readonly items: ReadonlyArray<WorkstreamItemRecord>;
  readonly threads: ReadonlyArray<WorkstreamLinkedThread>;
}

export type LocalWorkstreamThreadShell = Pick<
  EnvironmentThreadShell,
  | "id"
  | "environmentId"
  | "title"
  | "branch"
  | "archivedAt"
  | "deletedAt"
  | "handoff"
  | "settledAt"
  | "settledOverride"
  | "runtime"
  | "latestRun"
  | "hasPendingApprovals"
  | "hasPendingUserInput"
  | "pendingSubagentRequest"
  | "pendingBackgroundTasks"
  | "limitRecovery"
> & {
  readonly source?: Pick<EnvironmentThreadShell["source"], "pendingRuntimeRequest"> | undefined;
};

function workstreamThreadStatusFromShell(
  shell: LocalWorkstreamThreadShell,
): WorkstreamThreadStatus {
  if (shell.deletedAt !== null) return "deleted";
  if (shell.handoff?.state === "departed") return "moved";
  if (shell.archivedAt !== null) return "archived";
  if (shell.settledOverride === "settled" || shell.settledAt !== null) return "settled";
  if (shell.handoff?.state === "departing") return "working";
  if (
    shell.hasPendingApprovals ||
    shell.hasPendingUserInput ||
    shell.pendingSubagentRequest != null ||
    shell.source?.pendingRuntimeRequest != null
  ) {
    return "needs-user";
  }
  const runtimeStatus = shell.runtime?.status;
  if (
    runtimeStatus === "preparing" ||
    runtimeStatus === "starting" ||
    runtimeStatus === "running" ||
    runtimeStatus === "waiting" ||
    runtimeStatus === "queued" ||
    shell.limitRecovery?.autoResume === true ||
    backgroundWorkHoldsCompletion(shell.pendingBackgroundTasks)
  ) {
    return "working";
  }
  if (shell.latestRun?.status === "failed") return "failed";
  return "idle";
}

/**
 * Overlays live status from connected local thread shells onto workstream threads so
 * local changes (starting, finishing, settling, archiving) show up without waiting for cloud sync.
 */
export function overlayLocalWorkstreamThreads(
  threads: ReadonlyArray<WorkstreamLinkedThread>,
  shells: ReadonlyArray<LocalWorkstreamThreadShell>,
  connectedEnvironmentIds: ReadonlySet<string>,
): ReadonlyArray<WorkstreamLinkedThread> {
  if (threads.length === 0 || shells.length === 0 || connectedEnvironmentIds.size === 0) {
    return threads;
  }
  const byScopedKey = new Map<string, LocalWorkstreamThreadShell>();
  const byThreadId = new Map<string, LocalWorkstreamThreadShell>();
  for (const shell of shells) {
    if (!connectedEnvironmentIds.has(shell.environmentId)) continue;
    byScopedKey.set(`${shell.environmentId}:${shell.id}`, shell);
    byThreadId.set(shell.id, shell);
  }
  if (byScopedKey.size === 0) return threads;
  return threads.map((thread) => {
    if (thread.myRole === "none") return thread;
    const shell =
      (thread.environmentId !== null
        ? byScopedKey.get(`${thread.environmentId}:${thread.threadId}`)
        : undefined) ??
      (thread.environmentId === null ? byThreadId.get(thread.threadId) : undefined);
    if (!shell) return thread;
    const status = workstreamThreadStatusFromShell(shell);
    const completedAtMs = shell.latestRun?.completedAt
      ? Date.parse(shell.latestRun.completedAt)
      : NaN;
    const finishedAt = Number.isNaN(completedAtMs)
      ? (thread.report?.finishedAt ?? null)
      : Math.max(completedAtMs, thread.report?.finishedAt ?? 0);
    const existingRecap = thread.report?.recap ?? null;
    const latestRun = shell.latestRun;
    const latestTurnSettled =
      latestRun !== null &&
      latestRun.status !== "cancelled" &&
      latestRun.status !== "rolled_back" &&
      latestRun.status !== "preparing" &&
      latestRun.status !== "starting" &&
      latestRun.status !== "running" &&
      latestRun.status !== "waiting" &&
      latestRun.status !== "queued";
    const recap =
      existingRecap !== null && latestTurnSettled && existingRecap.turnId !== latestRun.runId
        ? { ...existingRecap, next: null, blocked: null, needsUser: null }
        : existingRecap;
    return {
      ...thread,
      environmentId: thread.environmentId ?? shell.environmentId,
      title: shell.title || thread.title,
      branch: shell.branch ?? thread.branch,
      report: {
        status,
        finishedAt,
        pullRequests: thread.report?.pullRequests ?? [],
        recap,
      },
    };
  });
}

const COORDINATOR_NAME_MAX_CHARS = 80;
const COORDINATOR_DESCRIPTION_MAX_CHARS = 500;

export function resolveWorkstreamCoordinatorAvatarSeed(workstream: {
  readonly id: string;
  readonly coordinator?: Pick<WorkstreamCoordinator, "avatarSeed"> | null | undefined;
}): string {
  return (
    workstream.coordinator?.avatarSeed?.trim() || workstreamCoordinatorAvatarSeed(workstream.id)
  );
}

/**
 * Resolves the set of thread IDs associated with a workstream from its detail,
 * coordinator, pending drafts, and (while detail is loading) thread-access snapshots.
 */
export function resolveWorkstreamThreadIds(input: {
  readonly workstreamId: string;
  readonly workstream?: Pick<WorkstreamSummary, "id" | "coordinator"> | null | undefined;
  readonly detail?: Pick<WorkstreamDetail, "threads"> | null | undefined;
  readonly threadAccessList?:
    | Iterable<
        | {
            readonly threadId: string;
            readonly linkedWorkstreams?: ReadonlyArray<{ readonly id: string }> | undefined;
          }
        | null
        | undefined
      >
    | null
    | undefined;
  readonly pendingDraftWorkstreams?:
    | ReadonlyMap<string, { readonly id: string }>
    | null
    | undefined;
}): ReadonlySet<string> {
  const ids = new Set<string>();
  const coordinator = input.workstream?.coordinator ?? null;
  if (coordinator?.threadId && coordinator.leaseState !== "released") {
    ids.add(coordinator.threadId);
  }
  if (input.pendingDraftWorkstreams) {
    for (const [threadId, workstream] of input.pendingDraftWorkstreams) {
      if (workstream.id === input.workstreamId) {
        ids.add(threadId);
      }
    }
  }
  if (input.detail) {
    for (const thread of input.detail.threads) {
      ids.add(thread.threadId);
    }
    return ids;
  }
  if (input.threadAccessList) {
    for (const access of input.threadAccessList) {
      if (access?.linkedWorkstreams?.some((ws) => ws.id === input.workstreamId)) {
        ids.add(access.threadId);
      }
    }
  }
  return ids;
}

export function buildWorkstreamCoordinatorIdentity(workstream: {
  readonly id: string;
  readonly title: string;
  readonly coordinator?: WorkstreamCoordinator | null;
}): {
  readonly name: string;
  readonly description: string;
  readonly avatarSeed: string;
} {
  const cleanTitle = workstream.title.trim() || "Workstream";
  const suffix = " Coordinator";
  const maxTitleChars = Math.max(1, COORDINATOR_NAME_MAX_CHARS - suffix.length);
  const name =
    cleanTitle.length > maxTitleChars
      ? `${cleanTitle.slice(0, maxTitleChars - 1).trimEnd()}…${suffix}`
      : `${cleanTitle}${suffix}`;
  const description =
    `Coordinates workstream "${cleanTitle}" (${workstream.id}): keeps tasks, checks, notes, and linked thread states accurate and drives work forward.`.slice(
      0,
      COORDINATOR_DESCRIPTION_MAX_CHARS,
    );
  const avatarSeed = resolveWorkstreamCoordinatorAvatarSeed(workstream);
  return { name, description, avatarSeed };
}

function formatCoordinatorHandoffBlock(
  handoff: WorkstreamCoordinatorHandoff | null | undefined,
): string | null {
  if (!handoff) return null;
  const sections: string[] = [];

  if (handoff.disconnectedMidTurn) {
    sections.push(
      "Warning: the previous coordinator went offline mid-turn. Inspect current workstream tasks, PRs, and linked threads before repeating any action.",
    );
  }

  if (handoff.checkpoint) {
    const cp = handoff.checkpoint;
    const lines = [`Saved checkpoint: ${cp.summary}`];
    if (cp.currentFocus) lines.push(`Current focus: ${cp.currentFocus}`);
    if (cp.nextSteps.length > 0) {
      lines.push(`Next steps:\n${cp.nextSteps.map((step) => `- ${step}`).join("\n")}`);
    }
    if (cp.openQuestions.length > 0) {
      lines.push(`Open questions:\n${cp.openQuestions.map((q) => `- ${q}`).join("\n")}`);
    }
    sections.push(lines.join("\n"));
  }

  if (handoff.recap) {
    const lines: string[] = ["Last turn recap:"];
    if (handoff.recap.done) lines.push(`- Done: ${handoff.recap.done}`);
    if (handoff.recap.next) lines.push(`- Next: ${handoff.recap.next}`);
    if (handoff.recap.blocked) lines.push(`- Blocked: ${handoff.recap.blocked}`);
    if (handoff.recap.needsUser) lines.push(`- Needs user: ${handoff.recap.needsUser}`);
    if (lines.length > 1) sections.push(lines.join("\n"));
  }

  if (handoff.recentMessages.length > 0) {
    const lines = handoff.recentMessages.map((msg) => `[${msg.role}] ${msg.text.trim()}`);
    sections.push(`Recent messages from the previous coordinator:\n${lines.join("\n\n")}`);
  }

  if (handoff.unreadEvents.length > 0) {
    const lines = handoff.unreadEvents.map((evt) => `- #${evt.seq} [${evt.type}] ${evt.summary}`);
    const omitted = Math.max(
      0,
      handoff.latestEventSeq - handoff.lastAckedEventSeq - handoff.unreadEvents.length,
    );
    sections.push(
      `Unread workstream events since seq #${handoff.lastAckedEventSeq}${omitted > 0 ? ` (showing ${handoff.unreadEvents.length}; call d7_list_workstream_events with sinceSeq ${handoff.lastAckedEventSeq} for full history)` : ""}:\n${lines.join("\n")}`,
    );
  }

  if (sections.length === 0) return null;
  return `<coordinator_handoff>\n${sections.join("\n\n")}\n</coordinator_handoff>`;
}

export function buildWorkstreamCoordinatorPrompt(input: {
  readonly workstream: Pick<WorkstreamSummary, "id" | "title" | "goal">;
  readonly mode: "start" | "restart" | "takeover";
  readonly previousThreadId?: string | null | undefined;
  readonly previousOwnerDisplayName?: string | null | undefined;
  readonly handoff?: WorkstreamCoordinatorHandoff | null | undefined;
}): string {
  const { workstream, mode, previousThreadId, previousOwnerDisplayName, handoff } = input;
  const effectivePreviousThreadId = previousThreadId ?? handoff?.previousThreadId ?? null;
  const effectivePreviousOwner =
    previousOwnerDisplayName ?? handoff?.previousOwnerDisplayName ?? null;
  const goal = workstream.goal.trim();
  const intro =
    mode === "restart"
      ? `You are continuing as the coordinator for Dockyard 7 workstream "${workstream.title}" (${workstream.id}) in a fresh thread.${effectivePreviousThreadId ? ` Your previous thread was ${effectivePreviousThreadId} (read it with t3_thread_read only if you need prior details beyond the handoff snapshot and workstream state).` : ""}`
      : mode === "takeover"
        ? `You are taking over as the coordinator for Dockyard 7 workstream "${workstream.title}" (${workstream.id})${effectivePreviousOwner ? ` from ${effectivePreviousOwner}` : ""}.${effectivePreviousThreadId ? ` The prior coordinator thread was ${effectivePreviousThreadId}.` : ""}`
        : `You are the coordinator for Dockyard 7 workstream "${workstream.title}" (${workstream.id}).`;
  const handoffBlock = formatCoordinatorHandoffBlock(handoff);

  return [
    intro,
    ...(goal ? [`Goal: ${goal}`] : []),
    ...(handoffBlock ? ["", handoffBlock] : []),
    "",
    "Your responsibilities:",
    `1. Call \`d7_get_workstream\` with \`workstreamId: ${JSON.stringify(workstream.id)}\` right now to inspect all tasks, checks, notes, pull requests, and linked threads.`,
    "2. Keep the workstream state accurate: reconcile task and check statuses with what linked threads have actually completed, and settle finished threads you own when their work is done so stale blockers do not linger.",
    "3. Keep work in flight: nudge stalled threads, follow up on ready tasks or failing checks within the goal, and surface real blockers that need a human decision concisely.",
    "4. Save a brief running-state checkpoint with `d7_save_coordinator_state` whenever your focus, plan, or pending questions shift so another machine can take over seamlessly if this environment goes offline.",
    "5. Your workstream watch is already active. After acting on the current state, end your turn without polling and wait for the next workstream wake. On wakes where nothing actionable changed, finish briefly without noise.",
  ].join("\n");
}

const OPTIMISTIC_ITEM_ID_PREFIX = "optimistic:";
let nextOptimisticItemSeq = 0;

export function isOptimisticWorkstreamItemId(itemId: string): boolean {
  return itemId.startsWith(OPTIMISTIC_ITEM_ID_PREFIX);
}

export function newOptimisticWorkstreamItemId(): string {
  nextOptimisticItemSeq += 1;
  return `${OPTIMISTIC_ITEM_ID_PREFIX}${nextOptimisticItemSeq}`;
}

function itemTimestampMs(value: string | number | null | undefined): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function activeTaskStatusRank(status: WorkstreamItemStatus): number {
  switch (status) {
    case "in_progress":
      return 0;
    case "review":
      return 1;
    default:
      return 2;
  }
}

/**
 * Splits workstream tasks into active (in-progress first, then review, then to-do, newest first)
 * and completed (most recently completed first) so done tasks can be collapsed at the bottom.
 */
export function partitionWorkstreamTasks(tasks: ReadonlyArray<WorkstreamItemRecord>): {
  readonly active: ReadonlyArray<WorkstreamItemRecord>;
  readonly done: ReadonlyArray<WorkstreamItemRecord>;
} {
  const active: WorkstreamItemRecord[] = [];
  const done: WorkstreamItemRecord[] = [];
  for (const task of tasks) {
    if (task.status === "done") done.push(task);
    else active.push(task);
  }
  active.sort((a, b) => {
    const rankDiff = activeTaskStatusRank(a.status) - activeTaskStatusRank(b.status);
    if (rankDiff !== 0) return rankDiff;
    const timeDiff =
      itemTimestampMs(b.createdAt ?? b.updatedAt) - itemTimestampMs(a.createdAt ?? a.updatedAt);
    if (timeDiff !== 0) return timeDiff;
    return a.id.localeCompare(b.id);
  });
  done.sort((a, b) => {
    const timeDiff =
      itemTimestampMs(b.completedAt ?? b.updatedAt ?? b.createdAt) -
      itemTimestampMs(a.completedAt ?? a.updatedAt ?? a.createdAt);
    if (timeDiff !== 0) return timeDiff;
    return a.id.localeCompare(b.id);
  });
  return { active, done };
}

export function buildPersistentAgentRestartPrompt(input: {
  readonly name: string;
  readonly description: string;
  readonly previousThreadId: string;
}): string {
  return [
    `You are continuing your persistent agent role "${input.name}" in a fresh thread.`,
    `Role: ${input.description}`,
    `Your previous thread was ${input.previousThreadId}. Your identity and any event subscriptions have been transferred here. Use \`t3_thread_read\` on ${input.previousThreadId} only if you need prior context, check whether anything currently needs attention, and then end your turn ready for incoming work.`,
  ].join("\n\n");
}
