import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  cloudProjectRepoInfoFromIdentity,
  normalizeCloudProjectRepoKey,
  normalizeCloudProjectRepoSlug,
  type CloudProject,
} from "@t3tools/contracts/cloudProjects";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  DEFAULT_THREAD_ACCESS_MODE,
  MAX_WORKSTREAM_TASK_PROJECT_REPOS,
  MAX_WORKSTREAM_TASK_TAGS,
  WORKSTREAM_TASK_PRIORITIES,
  buildWorkstreamCoordinatorResponsibilities,
  formatWorkstreamCoordinatorDescription,
  formatWorkstreamCoordinatorName,
  isClosedWorkstreamStatus,
  isWorkstreamCoordinatorThreadId,
  isWorkstreamTaskClosedStatus,
  isWorkstreamTaskPriority,
  isWorkstreamThreadClosedStatus,
  matchesWorkstreamTaskProjectFilter,
  matchesWorkstreamTaskTagFilters,
  normalizeWorkstreamTaskProjectRepo,
  normalizeWorkstreamTaskTag,
  parseWorkstreamTaskTag,
  sanitizeWorkstreamCoordinatorModelSelection,
  sanitizeWorkstreamTaskProjectRepos,
  sanitizeWorkstreamThreadDefaults,
  slugifyWorkstreamTitle,
  workstreamCoordinatorAvatarSeed,
  workstreamTaskPriorityRank,
  type ThreadAccessMode,
  type ThreadAccessRole,
  type WorkstreamCoordinator,
  type WorkstreamCoordinatorHandoff,
  type WorkstreamCoordinatorLeaseState,
  type WorkstreamCoordinatorModelOption,
  type WorkstreamCoordinatorModelSelection,
  type WorkstreamItemMoveDependencyMode,
  type WorkstreamPersistentAgent,
  type WorkstreamPersistentAgentInput,
  type WorkstreamRevision,
  type WorkstreamTaskPriority,
  type WorkstreamTaskLink,
  type WorkstreamThreadDefaults,
  type WorkstreamThreadDefaultsModelSelection,
  type WorkstreamThreadEnvMode,
  type WorkstreamThreadOverview,
  type WorkstreamThreadReport,
  type WorkstreamThreadRuntimeMode,
  type WorkstreamThreadState,
  type WorkstreamThreadStatus,
} from "@t3tools/contracts/workstreams";
import { createModelSelection } from "@t3tools/shared/model";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { foldSearchText } from "@t3tools/shared/path";
import {
  buildWorkstreamBrief,
  workstreamPullRequests,
  type BriefItem,
  type BriefLine,
  type BriefReason,
  type WorkstreamPullRequest,
} from "@t3tools/shared/workstreamBrief";
import { threadOverviewOf } from "@t3tools/shared/workstreamThreadOverview";

import type { LocalProjectLike } from "./cloudProjects.ts";
import { createSharedThreadProjectLookup, type SharedThreadLike } from "./sharedThreads.ts";
import type { EnvironmentThreadShell } from "./state/models.ts";

export {
  DEFAULT_THREAD_ACCESS_MODE,
  MAX_WORKSTREAM_TASK_PROJECT_REPOS,
  MAX_WORKSTREAM_TASK_TAGS,
  WORKSTREAM_TASK_PRIORITIES,
  isClosedWorkstreamStatus,
  isWorkstreamTaskClosedStatus,
  isWorkstreamTaskPriority,
  isWorkstreamThreadClosedStatus,
  normalizeWorkstreamTaskProjectRepo,
  normalizeWorkstreamTaskTag,
  parseWorkstreamTaskTag,
  sanitizeWorkstreamCoordinatorModelSelection,
  sanitizeWorkstreamThreadDefaults,
  slugifyWorkstreamTitle,
  workstreamCoordinatorAvatarSeed,
  type ThreadAccessMode,
  type ThreadAccessRole,
  type WorkstreamCoordinator,
  type WorkstreamCoordinatorHandoff,
  type WorkstreamCoordinatorLeaseState,
  type WorkstreamCoordinatorModelOption,
  type WorkstreamCoordinatorModelSelection,
  type WorkstreamItemMoveDependencyMode,
  type WorkstreamPersistentAgent,
  type WorkstreamPersistentAgentInput,
  type WorkstreamTaskPriority,
  type WorkstreamThreadDefaults,
  type WorkstreamThreadDefaultsModelSelection,
  type WorkstreamThreadEnvMode,
  type WorkstreamThreadRuntimeMode,
};

export type WorkstreamTaskPriorityFilter = WorkstreamTaskPriority | "none";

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
  readonly coordinatorModelSelection?: WorkstreamCoordinatorModelSelection | null;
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
  readonly persistentAgent?: WorkstreamPersistentAgent | null;
  readonly createdAt?: string;
  readonly updatedAt?: string;
  readonly createdBy?: MultiplayerAuthor | null;
}

export interface WorkstreamItemRecord {
  readonly links?: ReadonlyArray<WorkstreamTaskLink>;
  readonly id: string;
  readonly workstreamId?: string;
  readonly kind: WorkstreamItemKind;
  readonly title: string;
  readonly body: string;
  readonly status: WorkstreamItemStatus;
  readonly priority?: WorkstreamTaskPriority | null;
  readonly sortOrder?: number | null;
  readonly tags?: ReadonlyArray<string>;
  readonly projectRepos?: ReadonlyArray<string>;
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
  readonly coordinatorThread?: WorkstreamLinkedThread | null;
}

export interface MoveWorkstreamItemsInput {
  readonly destinationWorkstreamId: string;
  readonly itemIds: ReadonlyArray<string>;
  readonly onDependencyConflict?: WorkstreamItemMoveDependencyMode | undefined;
}

export interface MoveWorkstreamItemsResult {
  readonly movedItems: ReadonlyArray<WorkstreamItemRecord>;
  readonly clearedDependencyItemIds: ReadonlyArray<string>;
  readonly sourceWorkstream: WorkstreamSummary;
  readonly destinationWorkstream: WorkstreamSummary;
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
        overview: threadOverviewOf({ status, finishedAt, recap }, thread.report?.overview),
      },
    };
  });
}

export function resolveWorkstreamCoordinatorAvatarSeed(workstream: {
  readonly id: string;
  readonly coordinator?: Pick<WorkstreamCoordinator, "avatarSeed"> | null | undefined;
}): string {
  return (
    workstream.coordinator?.avatarSeed?.trim() || workstreamCoordinatorAvatarSeed(workstream.id)
  );
}

const decodeProviderInstanceId = Schema.decodeUnknownOption(ProviderInstanceId);

export function toCoordinatorModelSelection(
  saved: WorkstreamCoordinatorModelSelection | null | undefined,
): ModelSelection | null {
  const sanitized = sanitizeWorkstreamCoordinatorModelSelection(saved);
  if (!sanitized) return null;
  const instanceId = decodeProviderInstanceId(sanitized.instanceId);
  if (Option.isNone(instanceId)) return null;
  return createModelSelection(
    instanceId.value,
    sanitized.model,
    sanitized.options?.map((option) => ({
      id: TrimmedNonEmptyString.make(option.id),
      value:
        typeof option.value === "boolean" ? option.value : TrimmedNonEmptyString.make(option.value),
    })),
  );
}

export interface WorkstreamCoordinatorModelSaveResult {
  readonly ok: boolean;
  readonly error?: string | undefined;
}

/**
 * Serializes and coalesces coordinator model saves per workstream so rapid picker edits
 * (e.g. model + effort + tier) never persist out of order on the server.
 */
export function createWorkstreamCoordinatorModelSaver<
  TResult extends WorkstreamCoordinatorModelSaveResult,
>(
  save: (workstreamId: string, selection: WorkstreamCoordinatorModelSelection) => Promise<TResult>,
) {
  const queues = new Map<
    string,
    {
      inFlight: boolean;
      pending: {
        readonly selection: WorkstreamCoordinatorModelSelection;
        readonly onSettled?: ((result: TResult, isLatest: boolean) => void) | undefined;
      } | null;
      waiters: Array<() => void>;
    }
  >();

  const drain = async (workstreamId: string): Promise<void> => {
    const queue = queues.get(workstreamId);
    if (!queue || queue.inFlight) return;
    queue.inFlight = true;
    try {
      while (queue.pending !== null) {
        const current = queue.pending;
        queue.pending = null;
        const result = await save(workstreamId, current.selection);
        const isLatest = queue.pending === null;
        current.onSettled?.(result, isLatest);
      }
    } finally {
      queue.inFlight = false;
      if (queue.pending !== null) {
        void drain(workstreamId);
      } else {
        const waiters = queue.waiters;
        queues.delete(workstreamId);
        for (const resolve of waiters) {
          resolve();
        }
      }
    }
  };

  return {
    enqueue(
      workstreamId: string,
      selection: WorkstreamCoordinatorModelSelection,
      onSettled?: (result: TResult, isLatest: boolean) => void,
    ): void {
      let queue = queues.get(workstreamId);
      if (!queue) {
        queue = { inFlight: false, pending: null, waiters: [] };
        queues.set(workstreamId, queue);
      }
      queue.pending = { selection, onSettled };
      if (!queue.inFlight) {
        void drain(workstreamId);
      }
    },
    hasPendingOrInFlight(workstreamId: string): boolean {
      const queue = queues.get(workstreamId);
      return Boolean(queue && (queue.inFlight || queue.pending !== null));
    },
    flush(workstreamId: string): Promise<void> {
      const queue = queues.get(workstreamId);
      if (!queue || (!queue.inFlight && queue.pending === null)) {
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
        queue.waiters.push(resolve);
      });
    },
  };
}

/**
 * Sentinel sidebar scope ID that filters to threads not linked to any workstream.
 */
export const NO_WORKSTREAM_SCOPE_ID = "__no_workstream__";

export function isNoWorkstreamScopeId(workstreamId: string | null | undefined): boolean {
  return workstreamId === NO_WORKSTREAM_SCOPE_ID;
}

/**
 * Resolves the set of thread IDs associated with a workstream from its detail,
 * coordinator, pending drafts, and (while detail is loading) snapshot links or
 * thread-access snapshots.
 */
export function resolveWorkstreamThreadIds(input: {
  readonly workstreamId: string;
  readonly workstream?: Pick<WorkstreamSummary, "id" | "coordinator"> | null | undefined;
  readonly detail?: Pick<WorkstreamDetail, "threads"> | null | undefined;
  readonly linkedThreadIds?: ReadonlySet<string> | null | undefined;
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
  if (input.linkedThreadIds) {
    for (const threadId of input.linkedThreadIds) {
      ids.add(threadId);
    }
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

/**
 * When `workstreamThreadIdsAuthoritative` is true, `workstreamThreadIdsByWorkstream`
 * overrides potentially stale cached workstream details and thread-access snapshots.
 */
export function resolveAllWorkstreamThreadIds(input: {
  readonly workstreams?:
    | ReadonlyArray<Pick<WorkstreamSummary, "id" | "coordinator">>
    | null
    | undefined;
  readonly workstreamThreadIdsByWorkstream?:
    | ReadonlyMap<string, ReadonlySet<string>>
    | null
    | undefined;
  readonly workstreamThreadIdsAuthoritative?: boolean | undefined;
  readonly workstreamDetails?:
    | ReadonlyMap<
        string,
        { readonly detail?: Pick<WorkstreamDetail, "threads"> | null | undefined }
      >
    | null
    | undefined;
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

  if (input.workstreams) {
    for (const workstream of input.workstreams) {
      const coordinator = workstream.coordinator ?? null;
      if (coordinator?.threadId && coordinator.leaseState !== "released") {
        ids.add(coordinator.threadId);
      }
    }
  }
  if (input.pendingDraftWorkstreams) {
    for (const threadId of input.pendingDraftWorkstreams.keys()) {
      ids.add(threadId);
    }
  }
  if (input.workstreamThreadIdsAuthoritative) {
    if (input.workstreamThreadIdsByWorkstream) {
      for (const threadIds of input.workstreamThreadIdsByWorkstream.values()) {
        for (const threadId of threadIds) {
          ids.add(threadId);
        }
      }
    }
    return ids;
  }

  const liveWorkstreamIds = new Set<string>();
  if (input.workstreamThreadIdsByWorkstream) {
    for (const [workstreamId, threadIds] of input.workstreamThreadIdsByWorkstream) {
      liveWorkstreamIds.add(workstreamId);
      for (const threadId of threadIds) {
        ids.add(threadId);
      }
    }
  }
  if (input.workstreamDetails) {
    for (const [workstreamId, state] of input.workstreamDetails) {
      if (!state.detail || liveWorkstreamIds.has(workstreamId)) continue;
      for (const thread of state.detail.threads) {
        ids.add(thread.threadId);
      }
    }
  }
  if (input.threadAccessList) {
    for (const access of input.threadAccessList) {
      if (access?.linkedWorkstreams && access.linkedWorkstreams.length > 0) {
        ids.add(access.threadId);
      }
    }
  }
  return ids;
}

export function buildWorkstreamCoordinatorIdentity(workstream: {
  readonly id: string;
  readonly title: string;
  readonly goal?: string | null;
  readonly coordinator?: WorkstreamCoordinator | null;
  readonly persistentAgent?: WorkstreamPersistentAgent | null;
}): {
  readonly name: string;
  readonly description: string;
  readonly avatarSeed: string;
} {
  const name = formatWorkstreamCoordinatorName(workstream.title);
  const description = formatWorkstreamCoordinatorDescription(
    workstream.id,
    workstream.title,
    workstream.persistentAgent?.description || workstream.goal,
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
  readonly workstream: Pick<WorkstreamSummary, "id" | "title" | "goal" | "persistentAgent">;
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
  const persistentAgent = workstream.persistentAgent ?? null;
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
    ...(persistentAgent
      ? [
          `Persistent agent role (@${persistentAgent.slug}): ${persistentAgent.description}`,
          "Other threads across the organization see this workstream in their startup prompt and file tasks here for related issues or requests.",
        ]
      : []),
    ...(handoffBlock ? ["", handoffBlock] : []),
    "",
    "Your responsibilities:",
    ...buildWorkstreamCoordinatorResponsibilities({
      workstreamId: workstream.id,
      isPersistentAgent: persistentAgent !== null,
    }),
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
 * Splits workstream tasks into active (in-progress first, then review, then to-do; within each
 * status highest priority first, then newest first) and completed (most recently completed first)
 * so done tasks can be collapsed at the bottom.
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
    const aOrder =
      typeof a.sortOrder === "number" && Number.isFinite(a.sortOrder) ? a.sortOrder : null;
    const bOrder =
      typeof b.sortOrder === "number" && Number.isFinite(b.sortOrder) ? b.sortOrder : null;
    if (aOrder !== null || bOrder !== null) {
      if (aOrder === null) return 1;
      if (bOrder === null) return -1;
      if (aOrder !== bOrder) return aOrder - bOrder;
    }
    const rankDiff = activeTaskStatusRank(a.status) - activeTaskStatusRank(b.status);
    if (rankDiff !== 0) return rankDiff;
    const priorityDiff =
      workstreamTaskPriorityRank(a.priority) - workstreamTaskPriorityRank(b.priority);
    if (priorityDiff !== 0) return priorityDiff;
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

export interface WorkstreamTaskRelativeReorder {
  readonly taskIds: ReadonlyArray<string>;
  readonly beforeTaskId?: string | undefined;
  readonly afterTaskId?: string | undefined;
  readonly position?: "top" | "bottom" | undefined;
}

/**
 * Computes a single-task relative reorder request for dragging `activeId` onto `overId`
 * within `visibleIds`. Uses `beforeTaskId`/`afterTaskId` so concurrent edits to other tasks
 * are preserved and backlogs larger than the bulk cap remain reorderable.
 */
export function planRelativeTaskDragReorder(
  visibleIds: ReadonlyArray<string>,
  activeId: string,
  overId: string,
): WorkstreamTaskRelativeReorder | null {
  if (activeId === overId) return null;
  const fromVisible = visibleIds.indexOf(activeId);
  const toVisible = visibleIds.indexOf(overId);
  if (fromVisible === -1 || toVisible === -1 || fromVisible === toVisible) return null;
  return fromVisible < toVisible
    ? { taskIds: [activeId], afterTaskId: overId }
    : { taskIds: [activeId], beforeTaskId: overId };
}

/**
 * Computes a single-task relative reorder request for menu moves within `visibleIds`.
 * When `isFiltered` is false, top/bottom use `position`; otherwise they anchor to the
 * visible list bounds so hidden tasks are not unexpectedly jumped.
 */
export function planRelativeTaskMenuMove(
  visibleIds: ReadonlyArray<string>,
  taskId: string,
  target: "top" | "up" | "down" | "bottom",
  isFiltered: boolean,
): WorkstreamTaskRelativeReorder | null {
  const index = visibleIds.indexOf(taskId);
  if (index === -1 || visibleIds.length <= 1) return null;
  if (target === "top") {
    if (index === 0) return null;
    return isFiltered
      ? { taskIds: [taskId], beforeTaskId: visibleIds[0]! }
      : { taskIds: [taskId], position: "top" };
  }
  if (target === "bottom") {
    if (index === visibleIds.length - 1) return null;
    return isFiltered
      ? { taskIds: [taskId], afterTaskId: visibleIds[visibleIds.length - 1]! }
      : { taskIds: [taskId], position: "bottom" };
  }
  if (target === "up") {
    if (index === 0) return null;
    return { taskIds: [taskId], beforeTaskId: visibleIds[index - 1]! };
  }
  if (index === visibleIds.length - 1) return null;
  return { taskIds: [taskId], afterTaskId: visibleIds[index + 1]! };
}

/** Applies a relative reorder payload locally to `allActiveIds` for optimistic UI projection. */
export function applyRelativeTaskReorder(
  allActiveIds: ReadonlyArray<string>,
  payload: WorkstreamTaskRelativeReorder,
): ReadonlyArray<string> | null {
  const movedSet = new Set(payload.taskIds);
  const remaining = allActiveIds.filter((id) => !movedSet.has(id));
  if (payload.beforeTaskId !== undefined) {
    const idx = remaining.indexOf(payload.beforeTaskId);
    if (idx === -1) return null;
    return [...remaining.slice(0, idx), ...payload.taskIds, ...remaining.slice(idx)];
  }
  if (payload.afterTaskId !== undefined) {
    const idx = remaining.indexOf(payload.afterTaskId);
    if (idx === -1) return null;
    return [...remaining.slice(0, idx + 1), ...payload.taskIds, ...remaining.slice(idx + 1)];
  }
  if (payload.position === "bottom") {
    return [...remaining, ...payload.taskIds];
  }
  return [...payload.taskIds, ...remaining];
}

export interface FilterWorkstreamTasksOptions {
  readonly searchQuery?: string | undefined;
  readonly statuses?: ReadonlySet<WorkstreamTaskStatus> | undefined;
  readonly priorities?: ReadonlySet<WorkstreamTaskPriorityFilter> | undefined;
  readonly tags?: ReadonlySet<string> | undefined;
  readonly projectRepos?: ReadonlySet<string> | undefined;
}

export interface WorkstreamTaskTagFacet {
  readonly tag: string;
  readonly count: number;
}

export interface WorkstreamTaskKeyTagFacetGroup {
  readonly key: string;
  readonly count: number;
  readonly values: ReadonlyArray<{
    readonly tag: string;
    readonly value: string;
    readonly count: number;
  }>;
}

export interface WorkstreamTaskTagFacets {
  readonly freeform: ReadonlyArray<WorkstreamTaskTagFacet>;
  readonly keyGroups: ReadonlyArray<WorkstreamTaskKeyTagFacetGroup>;
  readonly allTags: ReadonlyArray<WorkstreamTaskTagFacet>;
}

export function collectWorkstreamTaskTagFacets(
  tasks: ReadonlyArray<Pick<WorkstreamItemRecord, "tags">>,
): WorkstreamTaskTagFacets {
  const canonicalByLower = new Map<string, string>();
  const countByLower = new Map<string, number>();
  const keyCanonicalByLower = new Map<string, string>();
  const keyTaskCounts = new Map<string, number>();

  for (const task of tasks) {
    const tags = task.tags ?? [];
    if (tags.length === 0) continue;
    const seenTaskTags = new Set<string>();
    const seenTaskKeys = new Set<string>();
    for (const rawTag of tags) {
      const tag = normalizeWorkstreamTaskTag(rawTag);
      if (!tag) continue;
      const lower = tag.toLowerCase();
      if (!canonicalByLower.has(lower)) canonicalByLower.set(lower, tag);
      if (!seenTaskTags.has(lower)) {
        seenTaskTags.add(lower);
        countByLower.set(lower, (countByLower.get(lower) ?? 0) + 1);
      }
      const parsed = parseWorkstreamTaskTag(tag);
      if (parsed.key !== null) {
        const keyLower = parsed.key.toLowerCase();
        if (!keyCanonicalByLower.has(keyLower)) keyCanonicalByLower.set(keyLower, parsed.key);
        if (!seenTaskKeys.has(keyLower)) {
          seenTaskKeys.add(keyLower);
          keyTaskCounts.set(keyLower, (keyTaskCounts.get(keyLower) ?? 0) + 1);
        }
      }
    }
  }

  const freeform: Array<WorkstreamTaskTagFacet> = [];
  const groupedValues = new Map<
    string,
    Array<{ readonly tag: string; readonly value: string; readonly count: number }>
  >();
  const allTags: Array<WorkstreamTaskTagFacet> = [];

  for (const [lower, count] of countByLower) {
    const tag = canonicalByLower.get(lower)!;
    allTags.push({ tag, count });
    const parsed = parseWorkstreamTaskTag(tag);
    if (parsed.key === null) {
      freeform.push({ tag, count });
    } else {
      const keyLower = parsed.key.toLowerCase();
      const bucket = groupedValues.get(keyLower);
      const entry = { tag, value: parsed.value, count };
      if (bucket) bucket.push(entry);
      else groupedValues.set(keyLower, [entry]);
    }
  }

  const byCountDescAlpha = (
    a: { readonly count: number },
    b: { readonly count: number },
    aStr: string,
    bStr: string,
  ) => b.count - a.count || aStr.localeCompare(bStr);

  freeform.sort((a, b) => byCountDescAlpha(a, b, a.tag, b.tag));
  allTags.sort((a, b) => byCountDescAlpha(a, b, a.tag, b.tag));

  const keyGroups: Array<WorkstreamTaskKeyTagFacetGroup> = [];
  for (const [keyLower, values] of groupedValues) {
    values.sort((a, b) => byCountDescAlpha(a, b, a.value, b.value));
    keyGroups.push({
      key: keyCanonicalByLower.get(keyLower) ?? keyLower,
      count: keyTaskCounts.get(keyLower) ?? values.length,
      values,
    });
  }
  keyGroups.sort((a, b) => a.key.localeCompare(b.key));

  return { freeform, keyGroups, allTags };
}

export interface WorkstreamTaskProjectFacet {
  readonly repo: string;
  readonly count: number;
  readonly inWorkstream: boolean;
}

export function collectWorkstreamTaskProjectFacets(
  tasks: ReadonlyArray<Pick<WorkstreamItemRecord, "projectRepos">>,
  workstreamProjectRepos?: ReadonlyArray<string> | null | undefined,
): {
  readonly projects: ReadonlyArray<WorkstreamTaskProjectFacet>;
  readonly unassignedCount: number;
} {
  const orderedWorkstreamRepos = sanitizeWorkstreamTaskProjectRepos(workstreamProjectRepos);
  const workstreamLower = new Map<string, string>();
  for (const repo of orderedWorkstreamRepos) {
    workstreamLower.set(repo.toLowerCase(), repo);
  }

  const counts = new Map<string, number>();
  const extraCanonical = new Map<string, string>();
  let unassignedCount = 0;

  for (const task of tasks) {
    const repos = sanitizeWorkstreamTaskProjectRepos(task.projectRepos);
    if (repos.length === 0) {
      unassignedCount += 1;
      continue;
    }
    const seen = new Set<string>();
    for (const repo of repos) {
      const lower = repo.toLowerCase();
      if (seen.has(lower)) continue;
      seen.add(lower);
      counts.set(lower, (counts.get(lower) ?? 0) + 1);
      if (!workstreamLower.has(lower) && !extraCanonical.has(lower)) {
        extraCanonical.set(lower, repo);
      }
    }
  }

  const projects: Array<WorkstreamTaskProjectFacet> = orderedWorkstreamRepos.map((repo) => ({
    repo,
    count: counts.get(repo.toLowerCase()) ?? 0,
    inWorkstream: true,
  }));
  const extras = [...extraCanonical.entries()]
    .map(([lower, repo]) => ({
      repo,
      count: counts.get(lower) ?? 0,
      inWorkstream: false,
    }))
    .sort((a, b) => b.count - a.count || a.repo.localeCompare(b.repo));

  return { projects: [...projects, ...extras], unassignedCount };
}

export function normalizeWorkstreamTaskStatus(
  status: WorkstreamItemStatus | undefined,
): WorkstreamTaskStatus {
  return status === "in_progress" || status === "review" || status === "done" ? status : "todo";
}

function tokenizeWorkstreamSearch(query: string | null | undefined): ReadonlyArray<string> {
  return foldSearchText(query ?? "")
    .trim()
    .split(/\s+/)
    .filter((token) => token.length > 0);
}

function matchesWorkstreamSearchTokens(
  parts: ReadonlyArray<string | null | undefined>,
  tokens: ReadonlyArray<string>,
): boolean {
  if (tokens.length === 0) return true;
  const haystack = foldSearchText(
    parts.filter((part): part is string => typeof part === "string" && part.length > 0).join("\n"),
  );
  return tokens.every((token) => haystack.includes(token));
}

export type WorkstreamNoteSort = "newest" | "oldest" | "title";

export interface FilterWorkstreamNotesOptions {
  readonly searchQuery?: string | undefined;
  readonly authorIds?: ReadonlySet<string> | undefined;
  readonly sort?: WorkstreamNoteSort | undefined;
}

function workstreamItemTimestampMs(value: string | number | null | undefined): number {
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

export function filterWorkstreamNotes<TNote extends WorkstreamItemRecord>(
  notes: ReadonlyArray<TNote>,
  options: FilterWorkstreamNotesOptions,
): ReadonlyArray<TNote> {
  const authorIds = options.authorIds;
  const hasAuthorFilter = authorIds !== undefined && authorIds.size > 0;
  const tokens = tokenizeWorkstreamSearch(options.searchQuery);
  const sort = options.sort ?? "newest";

  const filtered =
    !hasAuthorFilter && tokens.length === 0
      ? notes
      : notes.filter((note) => {
          if (hasAuthorFilter && !authorIds.has(note.author.userId)) {
            return false;
          }
          return matchesWorkstreamSearchTokens(
            [note.title, note.body, note.author.displayName],
            tokens,
          );
        });

  return [...filtered].sort((a, b) => {
    if (sort === "newest") {
      return (
        workstreamItemTimestampMs(b.createdAt) - workstreamItemTimestampMs(a.createdAt) ||
        b.id.localeCompare(a.id)
      );
    }
    if (sort === "oldest") {
      return (
        workstreamItemTimestampMs(a.createdAt) - workstreamItemTimestampMs(b.createdAt) ||
        a.id.localeCompare(b.id)
      );
    }
    return (
      (a.title || a.body).localeCompare(b.title || b.body, undefined, { sensitivity: "base" }) ||
      workstreamItemTimestampMs(b.updatedAt) - workstreamItemTimestampMs(a.updatedAt)
    );
  });
}

export type WorkstreamHomeSectionFilter = "needs_you" | "blocked" | "in_progress" | "done";

export interface WorkstreamHomeSectionCounts {
  readonly needs_you: number;
  readonly blocked: number;
  readonly in_progress: number;
  readonly done: number;
  readonly total: number;
  readonly matched: number;
}

export interface WorkstreamHomeThread {
  readonly type: "thread";
  readonly thread: WorkstreamLinkedThread;
  /** Null for a thread the viewer cannot open, or that no machine reported on. */
  readonly overview: WorkstreamThreadOverview | null;
  /** The tasks it claimed, which would otherwise stand beside it as work of their own. */
  readonly tasks: ReadonlyArray<BriefLine>;
}

export type WorkstreamHomeEntry =
  | WorkstreamHomeThread
  | { readonly type: "item"; readonly line: BriefLine };

export interface WorkstreamHomeData {
  readonly memberThreads: ReadonlyArray<WorkstreamLinkedThread>;
  readonly visible: ReadonlyArray<WorkstreamLinkedThread & { readonly title: string }>;
  readonly briefItems: ReadonlyArray<BriefItem>;
  readonly environmentIds: ReadonlyMap<string, string>;
  readonly needsYou: ReadonlyArray<WorkstreamHomeEntry>;
  readonly blocked: ReadonlyArray<WorkstreamHomeEntry>;
  readonly inProgress: ReadonlyArray<WorkstreamHomeEntry>;
  readonly done: ReadonlyArray<WorkstreamHomeEntry>;
  readonly otherThreads: ReadonlyArray<WorkstreamHomeThread>;
  readonly pullRequests: ReadonlyArray<WorkstreamPullRequest>;
  readonly hasAnySummaryContent: boolean;
  readonly hasFiltersApplied: boolean;
  readonly autoExpandDone: boolean;
  readonly autoExpandPullRequests: boolean;
  readonly counts: WorkstreamHomeSectionCounts;
}

type WorkstreamThreadOwnerState = Extract<
  WorkstreamThreadState,
  "question" | "approval" | "needs-user" | "needs-action" | "plan-ready" | "asks"
>;

/** Whether a thread in this state goes on only once its owner acts. */
export function isWorkstreamThreadOwnerState(
  state: WorkstreamThreadState,
): state is WorkstreamThreadOwnerState {
  return (
    state === "question" ||
    state === "approval" ||
    state === "needs-user" ||
    state === "needs-action" ||
    state === "plan-ready" ||
    state === "asks"
  );
}

export const isOwnWorkstreamThread = ({ myRole }: Pick<WorkstreamLinkedThread, "myRole">) =>
  myRole === "owner" || myRole == null;

/** Each thread is in one section, by its state, or in none when nothing is left to do in it. */
function homeSectionOfThread({
  thread,
  overview,
}: WorkstreamHomeThread): WorkstreamHomeSectionFilter | null {
  if (overview === null) return null;
  const { state, limit } = overview;
  if (isWorkstreamThreadOwnerState(state)) {
    return isOwnWorkstreamThread(thread) ? "needs_you" : "blocked";
  }
  switch (state) {
    case "failed":
    case "blocked":
      return "blocked";
    case "usage-limit":
      return limit?.resumes ? "in_progress" : "blocked";
    case "working":
    case "waiting":
    case "paused":
      return "in_progress";
    case "stopped":
      return thread.report?.recap?.next ? "in_progress" : null;
    case "idle":
      return null;
    case "settled":
    case "archived":
    case "moved":
    case "deleted":
      return "done";
  }
}

const homeEntryText = (entry: WorkstreamHomeEntry): ReadonlyArray<string | null | undefined> => {
  if (entry.type === "item") return [entry.line.title, entry.line.detail, entry.line.person];
  const { thread, overview, tasks } = entry;
  if (thread.myRole === "none") return [];
  return [
    thread.title || thread.threadId,
    thread.branch,
    thread.ownerDisplayName,
    thread.report?.recap?.done,
    overview?.headline,
    overview?.lastMessage?.text,
    ...tasks.map(({ title }) => title),
  ];
};

export function buildWorkstreamHomeData(
  workstream: Pick<WorkstreamSummary, "coordinator">,
  threads: ReadonlyArray<WorkstreamLinkedThread>,
  items: ReadonlyArray<WorkstreamItemRecord>,
  options?: {
    readonly searchQuery?: string | undefined;
    readonly sectionFilters?: ReadonlySet<WorkstreamHomeSectionFilter> | undefined;
  },
): WorkstreamHomeData {
  const activeCoordinatorThreadId =
    workstream.coordinator && workstream.coordinator.leaseState !== "released"
      ? workstream.coordinator.threadId
      : null;
  const memberThreads = threads.filter(
    (thread) =>
      thread.threadId !== activeCoordinatorThreadId &&
      !isWorkstreamCoordinatorThreadId(thread.threadId),
  );
  const visible = memberThreads
    .filter(({ myRole }) => myRole !== "none")
    .map((thread) => ({ ...thread, title: thread.title?.trim() || thread.threadId }));
  const environmentIds = new Map(
    visible.flatMap(({ threadId, environmentId }) =>
      environmentId === null ? [] : [[threadId, environmentId] as const],
    ),
  );
  const filed = items.filter(({ filingState }) => filingState !== "pending");
  const briefItems: ReadonlyArray<BriefItem> = filed.map((item) => ({
    ...item,
    updatedAt: workstreamItemTimestampMs(item.updatedAt),
  }));
  const itemLines = buildWorkstreamBrief([], briefItems);

  const sections: Record<WorkstreamHomeSectionFilter, Array<WorkstreamHomeThread>> = {
    needs_you: [],
    blocked: [],
    in_progress: [],
    done: [],
  };
  const otherThreads: Array<WorkstreamHomeThread> = [];
  const workerOfItem = new Map(
    filed.flatMap(({ id, claim }) =>
      claim?.linkedThreadId ? [[id, claim.linkedThreadId] as const] : [],
    ),
  );
  const shownWithThread = new Set<BriefLine>();
  for (const thread of memberThreads) {
    const overview =
      thread.myRole === "none" || !thread.report
        ? null
        : (thread.report.overview ?? threadOverviewOf(thread.report, null));
    const entry: WorkstreamHomeThread = { type: "thread", thread, overview, tasks: [] };
    const section = homeSectionOfThread(entry);
    if (section === null || section === "done") {
      (section === null ? otherThreads : sections.done).push(entry);
      continue;
    }
    const tasks = itemLines.inProgress.filter(
      ({ source }) => source.type === "item" && workerOfItem.get(source.itemId) === thread.threadId,
    );
    for (const line of tasks) shownWithThread.add(line);
    sections[section].push({ ...entry, tasks });
  }
  // What runs by itself comes before what someone has to pick up again.
  const isAtRest = ({ overview }: WorkstreamHomeThread) =>
    overview?.state === "paused" || overview?.state === "stopped";
  sections.in_progress.sort((a, b) => Number(isAtRest(a)) - Number(isAtRest(b)));

  const withItems = (
    entries: ReadonlyArray<WorkstreamHomeThread>,
    lines: ReadonlyArray<BriefLine>,
  ): ReadonlyArray<WorkstreamHomeEntry> => [
    ...entries,
    ...lines
      .filter((line) => !shownWithThread.has(line))
      .map((line) => ({ type: "item" as const, line })),
  ];
  const needsYou = withItems(sections.needs_you, itemLines.needsYou);
  const blocked = withItems(sections.blocked, itemLines.blocked);
  const inProgress = withItems(sections.in_progress, itemLines.inProgress);
  const done = [
    ...sections.done.map((entry) => ({
      entry,
      at: entry.thread.report?.finishedAt ?? workstreamItemTimestampMs(entry.thread.linkedAt),
    })),
    ...briefItems
      .filter((item) => item.kind === "task" && item.status === "done")
      .map((item) => ({
        entry: {
          type: "item" as const,
          line: {
            source: { type: "item" as const, itemId: item.id },
            title: item.title,
            reason: "finished" as const,
            detail: item.outcomeSummary?.trim() || null,
            person: item.claim?.displayName ?? null,
          },
        },
        at: item.completedAt ?? item.updatedAt,
      })),
  ]
    .sort((a, b) => b.at - a.at)
    .map(({ entry }): WorkstreamHomeEntry => entry);
  const pullRequests = workstreamPullRequests(visible);

  const tokens = tokenizeWorkstreamSearch(options?.searchQuery);
  const sectionFilters = options?.sectionFilters;
  const hasSectionFilters = sectionFilters !== undefined && sectionFilters.size > 0;
  const matching = <TEntry extends WorkstreamHomeEntry>(entries: ReadonlyArray<TEntry>) =>
    tokens.length === 0
      ? entries
      : entries.filter((entry) => matchesWorkstreamSearchTokens(homeEntryText(entry), tokens));
  const inSection = (
    section: WorkstreamHomeSectionFilter,
    entries: ReadonlyArray<WorkstreamHomeEntry>,
  ) => (!hasSectionFilters || sectionFilters.has(section) ? matching(entries) : []);

  const filtered = {
    needsYou: inSection("needs_you", needsYou),
    blocked: inSection("blocked", blocked),
    inProgress: inSection("in_progress", inProgress),
    done: inSection("done", done),
    otherThreads: hasSectionFilters ? [] : matching(otherThreads),
    pullRequests: hasSectionFilters
      ? []
      : pullRequests.filter((pr) =>
          matchesWorkstreamSearchTokens(
            [pr.title, pr.repository, `#${pr.number}`, ...pr.threads.map((t) => t.title)],
            tokens,
          ),
        ),
  };
  const summaryTotal =
    needsYou.length + blocked.length + inProgress.length + done.length + otherThreads.length;

  return {
    memberThreads,
    visible,
    briefItems,
    environmentIds,
    ...filtered,
    hasAnySummaryContent: summaryTotal > 0,
    hasFiltersApplied: tokens.length > 0 || hasSectionFilters,
    autoExpandDone: tokens.length > 0 || (hasSectionFilters && sectionFilters.has("done")),
    autoExpandPullRequests: tokens.length > 0,
    counts: {
      needs_you: needsYou.length,
      blocked: blocked.length,
      in_progress: inProgress.length,
      done: done.length,
      total: summaryTotal + pullRequests.length,
      matched: Object.values(filtered).reduce((sum, { length }) => sum + length, 0),
    },
  };
}

export function filterWorkstreamTasks<TTask extends WorkstreamItemRecord>(
  tasks: ReadonlyArray<TTask>,
  options: FilterWorkstreamTasksOptions,
): ReadonlyArray<TTask> {
  const statuses = options.statuses;
  const priorities = options.priorities;
  const tags = options.tags;
  const projectRepos = options.projectRepos;
  const hasStatusFilter = statuses !== undefined && statuses.size > 0;
  const hasPriorityFilter = priorities !== undefined && priorities.size > 0;
  const hasTagFilter = tags !== undefined && tags.size > 0;
  const hasProjectFilter = projectRepos !== undefined && projectRepos.size > 0;
  const tokens = tokenizeWorkstreamSearch(options.searchQuery);

  if (
    !hasStatusFilter &&
    !hasPriorityFilter &&
    !hasTagFilter &&
    !hasProjectFilter &&
    tokens.length === 0
  ) {
    return tasks;
  }

  return tasks.filter((task) => {
    if (hasStatusFilter && !statuses.has(normalizeWorkstreamTaskStatus(task.status))) {
      return false;
    }
    if (hasPriorityFilter) {
      const taskPriority: WorkstreamTaskPriorityFilter = isWorkstreamTaskPriority(task.priority)
        ? task.priority
        : "none";
      if (!priorities.has(taskPriority)) {
        return false;
      }
    }
    if (hasTagFilter && !matchesWorkstreamTaskTagFilters(task.tags, tags)) {
      return false;
    }
    if (hasProjectFilter) {
      let matchedProject = false;
      for (const selectedRepo of projectRepos) {
        if (matchesWorkstreamTaskProjectFilter(task.projectRepos, selectedRepo)) {
          matchedProject = true;
          break;
        }
      }
      if (!matchedProject) {
        return false;
      }
    }
    if (tokens.length === 0) {
      return true;
    }
    const parts: string[] = [task.title];
    if (task.body) parts.push(task.body);
    if (task.prompt) parts.push(task.prompt);
    if (task.outcomeSummary) parts.push(task.outcomeSummary);
    if (task.priority) parts.push(task.priority);
    if (task.tags) {
      for (const tag of task.tags) {
        parts.push(tag);
      }
    }
    if (task.projectRepos) {
      for (const repo of task.projectRepos) {
        parts.push(repo);
      }
    }
    if (task.author.displayName) parts.push(task.author.displayName);
    if (task.claim?.displayName) parts.push(task.claim.displayName);
    if (task.provenance) {
      for (const path of task.provenance.relevantPaths) {
        parts.push(path);
      }
      for (const checkout of task.provenance.checkouts) {
        if (checkout.repoFullName) parts.push(checkout.repoFullName);
        if (checkout.branch) parts.push(checkout.branch);
      }
    }
    const haystack = foldSearchText(parts.join("\n"));
    return tokens.every((token) => haystack.includes(token));
  });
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

export interface FilterWorkstreamsThreadLike {
  readonly id: string;
  readonly environmentId: string;
  readonly projectId: string;
}

export interface FilterWorkstreamsOptions<TLocal extends LocalProjectLike = LocalProjectLike> {
  readonly scopedProjects?: ReadonlyArray<TLocal> | undefined;
  readonly scopedProjectKeys?: ReadonlySet<string> | null | undefined;
  readonly cloudProjects?: ReadonlyArray<CloudProject> | undefined;
  readonly localProjects?: ReadonlyArray<TLocal> | undefined;
  readonly detailsById?:
    | ReadonlyMap<string, Pick<WorkstreamDetail, "threads"> | null | undefined>
    | undefined;
  readonly threads?: ReadonlyArray<FilterWorkstreamsThreadLike> | undefined;
  readonly threadAccessById?: ReadonlyMap<string, SharedThreadLike | null> | undefined;
  readonly pendingDraftWorkstreams?: ReadonlyMap<string, { readonly id: string }> | undefined;
  readonly searchQuery?: string | undefined;
}

function workstreamCheckoutKey(environmentId: string, projectId: string): string {
  return `${environmentId}\0${projectId}`;
}

function workspaceBasenameLower(workspaceRoot: string): string {
  const trimmed = workspaceRoot.replace(/[\\/]+$/, "");
  const lastSlash = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return (lastSlash >= 0 ? trimmed.slice(lastSlash + 1) : trimmed).trim().toLowerCase();
}

function collectLocalProjectIdentifiers(
  project: LocalProjectLike,
  repoKeys: Set<string>,
  repoSlugs: Set<string>,
  bareNames: Set<string>,
): void {
  const identity = project.repositoryIdentity;
  if (identity) {
    const info = cloudProjectRepoInfoFromIdentity(identity);
    if (info.repoCanonicalKey) repoKeys.add(info.repoCanonicalKey);
    if (info.repoFullName) repoSlugs.add(info.repoFullName.toLowerCase());
    if (identity.owner && identity.name) {
      repoSlugs.add(`${identity.owner}/${identity.name}`.toLowerCase());
    }
    if (identity.name?.trim()) {
      bareNames.add(identity.name.trim().toLowerCase());
    }
    for (const candidate of [
      identity.canonicalKey,
      identity.displayName,
      identity.locator?.remoteUrl,
      identity.origin?.canonicalKey,
      identity.origin?.displayName,
      identity.origin?.remoteUrl,
    ]) {
      const key = normalizeCloudProjectRepoKey(candidate);
      if (key) repoKeys.add(key);
      const slug = normalizeCloudProjectRepoSlug(candidate)?.toLowerCase();
      if (slug) repoSlugs.add(slug);
    }
  }
  const title = project.title.trim().toLowerCase();
  if (title) bareNames.add(title);
  const basename = workspaceBasenameLower(project.workspaceRoot);
  if (basename) bareNames.add(basename);
}

function collectCloudProjectIdentifiers(
  project: CloudProject,
  repoKeys: Set<string>,
  repoSlugs: Set<string>,
  bareNames: Set<string>,
): void {
  for (const candidate of [project.repoCanonicalKey, project.remoteUrl]) {
    const key = normalizeCloudProjectRepoKey(candidate);
    if (key) repoKeys.add(key);
  }
  for (const candidate of [project.repoFullName, project.repoCanonicalKey, project.remoteUrl]) {
    const slug = normalizeCloudProjectRepoSlug(candidate)?.toLowerCase();
    if (slug) repoSlugs.add(slug);
  }
  const title = project.title.trim().toLowerCase();
  if (title) bareNames.add(title);
}

function workstreamRepoMatches(
  rawRepo: string,
  repoKeys: ReadonlySet<string>,
  repoSlugs: ReadonlySet<string>,
  bareNames: ReadonlySet<string>,
): boolean {
  const key = normalizeCloudProjectRepoKey(rawRepo);
  if (key && repoKeys.has(key)) return true;
  const slug = normalizeCloudProjectRepoSlug(rawRepo)?.toLowerCase();
  if (slug && repoSlugs.has(slug)) return true;
  const bare = rawRepo.trim().toLowerCase();
  return bare.length > 0 && !bare.includes("/") && bareNames.has(bare);
}

export function filterWorkstreams<
  TWorkstream extends WorkstreamSummary,
  TLocal extends LocalProjectLike = LocalProjectLike,
>(
  workstreams: ReadonlyArray<TWorkstream>,
  options: FilterWorkstreamsOptions<TLocal>,
): ReadonlyArray<TWorkstream> {
  const {
    scopedProjects,
    scopedProjectKeys = null,
    cloudProjects = [],
    localProjects = [],
    detailsById,
    threads = [],
    threadAccessById,
    pendingDraftWorkstreams,
    searchQuery,
  } = options;

  const hasProjectFilter =
    scopedProjectKeys !== null || (scopedProjects !== undefined && scopedProjects.length > 0);
  const tokens = foldSearchText(searchQuery ?? "")
    .trim()
    .split(/\s+/)
    .filter((token) => token.length > 0);

  if (!hasProjectFilter && tokens.length === 0) {
    return workstreams;
  }

  const allLocalProjects =
    localProjects.length > 0 ? localProjects : (scopedProjects ?? ([] as ReadonlyArray<TLocal>));

  const cloudByCheckout = new Map<string, CloudProject>();
  const cloudByRepoKey = new Map<string, CloudProject>();
  for (const project of cloudProjects) {
    for (const checkout of project.checkouts) {
      cloudByCheckout.set(
        workstreamCheckoutKey(checkout.environmentId, checkout.localProjectId),
        project,
      );
    }
    if (project.archivedAt === null && project.repoCanonicalKey) {
      const normalized = normalizeCloudProjectRepoKey(project.repoCanonicalKey);
      if (normalized && !cloudByRepoKey.has(normalized)) {
        cloudByRepoKey.set(normalized, project);
      }
    }
  }

  const localProjectByScopedKey = new Map<string, TLocal>();
  for (const project of allLocalProjects) {
    localProjectByScopedKey.set(`${project.environmentId}:${project.id}`, project);
  }

  const directScopedKeys = new Set<string>(scopedProjectKeys ?? []);
  const effectiveScopedProjects =
    scopedProjects ??
    allLocalProjects.filter((project) =>
      directScopedKeys.has(`${project.environmentId}:${project.id}`),
    );
  const scopedRepoKeys = new Set<string>();
  const scopedRepoSlugs = new Set<string>();
  const scopedBareNames = new Set<string>();
  const scopedCloudProjectIds = new Set<string>();
  let includesScratch = false;

  if (hasProjectFilter) {
    for (const project of effectiveScopedProjects) {
      directScopedKeys.add(`${project.environmentId}:${project.id}`);
      if (project.isScratch) {
        includesScratch = true;
        continue;
      }
      collectLocalProjectIdentifiers(project, scopedRepoKeys, scopedRepoSlugs, scopedBareNames);
      const repoKey = cloudProjectRepoInfoFromIdentity(project.repositoryIdentity).repoCanonicalKey;
      const matchedCloud =
        cloudByCheckout.get(workstreamCheckoutKey(project.environmentId, project.id)) ??
        (repoKey ? cloudByRepoKey.get(repoKey) : undefined);
      if (matchedCloud) {
        scopedCloudProjectIds.add(matchedCloud.id);
        collectCloudProjectIdentifiers(
          matchedCloud,
          scopedRepoKeys,
          scopedRepoSlugs,
          scopedBareNames,
        );
      }
    }
  }

  const localThreadsById = new Map<string, FilterWorkstreamsThreadLike[]>();
  for (const thread of threads) {
    let list = localThreadsById.get(thread.id);
    if (!list) {
      list = [];
      localThreadsById.set(thread.id, list);
    }
    list.push(thread);
  }

  const accessThreadIdsByWorkstream = new Map<string, Set<string>>();
  if (threadAccessById) {
    for (const access of threadAccessById.values()) {
      if (!access?.linkedWorkstreams) continue;
      for (const linked of access.linkedWorkstreams) {
        let ids = accessThreadIdsByWorkstream.get(linked.id);
        if (!ids) {
          ids = new Set<string>();
          accessThreadIdsByWorkstream.set(linked.id, ids);
        }
        ids.add(access.threadId);
      }
    }
  }

  const draftThreadIdsByWorkstream = new Map<string, Set<string>>();
  if (pendingDraftWorkstreams) {
    for (const [threadId, workstream] of pendingDraftWorkstreams) {
      let ids = draftThreadIdsByWorkstream.get(workstream.id);
      if (!ids) {
        ids = new Set<string>();
        draftThreadIdsByWorkstream.set(workstream.id, ids);
      }
      ids.add(threadId);
    }
  }

  const sharedThreadLookup = createSharedThreadProjectLookup(cloudProjects, allLocalProjects);

  const projectTitlesByRepoIdentifier = new Map<string, Set<string>>();
  if (tokens.length > 0) {
    const indexTitle = (identifier: string, title: string) => {
      const cleanTitle = title.trim();
      if (!cleanTitle) return;
      let titles = projectTitlesByRepoIdentifier.get(identifier);
      if (!titles) {
        titles = new Set<string>();
        projectTitlesByRepoIdentifier.set(identifier, titles);
      }
      titles.add(cleanTitle);
    };
    for (const project of allLocalProjects) {
      if (project.isScratch || project.archivedAt != null) continue;
      const keys = new Set<string>();
      const slugs = new Set<string>();
      const bare = new Set<string>();
      collectLocalProjectIdentifiers(project, keys, slugs, bare);
      for (const id of [...keys, ...slugs, ...bare]) {
        indexTitle(id, project.title);
      }
    }
    for (const project of cloudProjects) {
      if (project.archivedAt !== null) continue;
      const keys = new Set<string>();
      const slugs = new Set<string>();
      const bare = new Set<string>();
      collectCloudProjectIdentifiers(project, keys, slugs, bare);
      for (const id of [...keys, ...slugs, ...bare]) {
        indexTitle(id, project.title);
      }
    }
  }

  const resolveThreadIds = (workstream: TWorkstream): Set<string> => {
    const ids = new Set<string>();
    const coordinator = workstream.coordinator ?? null;
    if (coordinator?.threadId && coordinator.leaseState !== "released") {
      ids.add(coordinator.threadId);
    }
    const draftIds = draftThreadIdsByWorkstream.get(workstream.id);
    if (draftIds) {
      for (const id of draftIds) ids.add(id);
    }
    const detail = detailsById?.get(workstream.id);
    if (detail) {
      for (const thread of detail.threads) ids.add(thread.threadId);
    } else {
      const accessIds = accessThreadIdsByWorkstream.get(workstream.id);
      if (accessIds) {
        for (const id of accessIds) ids.add(id);
      }
    }
    return ids;
  };

  return workstreams.filter((workstream) => {
    const threadIds = resolveThreadIds(workstream);

    if (hasProjectFilter) {
      const repos = workstream.projectRepos ?? [];
      let matchesProject = repos.some((repo) =>
        workstreamRepoMatches(repo, scopedRepoKeys, scopedRepoSlugs, scopedBareNames),
      );
      let hasNonScratchThread = false;

      if (!matchesProject) {
        for (const threadId of threadIds) {
          const matchedLocalThreads = localThreadsById.get(threadId);
          if (matchedLocalThreads) {
            for (const thread of matchedLocalThreads) {
              const scopedKey = `${thread.environmentId}:${thread.projectId}`;
              if (directScopedKeys.has(scopedKey)) {
                matchesProject = true;
                break;
              }
              const project = localProjectByScopedKey.get(scopedKey);
              if (project && !project.isScratch) {
                hasNonScratchThread = true;
              }
            }
          }
          if (matchesProject) break;

          const access = threadAccessById?.get(threadId);
          if (access) {
            const resolved = sharedThreadLookup.resolve(access);
            const matchesDirect =
              access.environmentId !== null &&
              resolved.projectId !== null &&
              directScopedKeys.has(`${access.environmentId}:${resolved.projectId}`);
            const matchesCloudId =
              resolved.cloudProjectId !== null &&
              scopedCloudProjectIds.has(resolved.cloudProjectId);
            const matchesRepo =
              resolved.projectRepoKey !== null && scopedRepoKeys.has(resolved.projectRepoKey);
            if (matchesDirect || matchesCloudId || matchesRepo) {
              matchesProject = true;
              break;
            }
            if (
              resolved.cloudProjectId !== null ||
              resolved.projectRepoKey !== null ||
              (resolved.localProject !== null && !resolved.localProject.isScratch)
            ) {
              hasNonScratchThread = true;
            }
          }
        }
      }

      if (!matchesProject && includesScratch && repos.length === 0 && !hasNonScratchThread) {
        matchesProject = true;
      }

      if (!matchesProject) {
        return false;
      }
    }

    if (tokens.length === 0) {
      return true;
    }

    const parts: string[] = [workstream.title];
    if (workstream.goal) parts.push(workstream.goal);
    if (workstream.teamSlug) {
      parts.push(workstream.teamSlug, `@${workstream.teamSlug}`);
    }
    if (workstream.createdBy?.displayName) {
      parts.push(workstream.createdBy.displayName);
    }
    for (const repo of workstream.projectRepos ?? []) {
      parts.push(repo);
      const repoKey = normalizeCloudProjectRepoKey(repo);
      const repoSlug = normalizeCloudProjectRepoSlug(repo)?.toLowerCase();
      const bare = repo.trim().toLowerCase();
      for (const lookupKey of [repoKey, repoSlug, bare && !bare.includes("/") ? bare : null]) {
        if (!lookupKey) continue;
        const titles = projectTitlesByRepoIdentifier.get(lookupKey);
        if (titles) {
          for (const title of titles) parts.push(title);
        }
      }
    }
    for (const threadId of threadIds) {
      const matchedLocalThreads = localThreadsById.get(threadId);
      if (matchedLocalThreads) {
        for (const thread of matchedLocalThreads) {
          const project = localProjectByScopedKey.get(
            `${thread.environmentId}:${thread.projectId}`,
          );
          if (project && !project.isScratch && project.title) {
            parts.push(project.title);
          }
        }
      }
      const access = threadAccessById?.get(threadId);
      if (access) {
        const resolved = sharedThreadLookup.resolve(access);
        if (resolved.projectTitle) parts.push(resolved.projectTitle);
        if (resolved.projectRepoKey) parts.push(resolved.projectRepoKey);
      }
    }

    const haystack = foldSearchText(parts.join("\n"));
    return tokens.every((token) => haystack.includes(token));
  });
}

export type WorkstreamHoverCoordinatorState =
  | "working"
  | "needs-user"
  | "failed"
  | "watching"
  | "stopped"
  | "offline"
  | "available";

export interface WorkstreamHoverCoordinatorSummary {
  readonly state: WorkstreamHoverCoordinatorState;
  readonly ownerDisplayName: string | null;
  readonly queuedEvents: number;
  readonly currentFocus: string | null;
}

export type WorkstreamHoverHighlightKind = "needs-you" | "blocked" | "in-progress";

export interface WorkstreamHoverHighlight {
  readonly key: string;
  readonly kind: WorkstreamHoverHighlightKind;
  readonly title: string;
  readonly reason: BriefReason;
  readonly detail: string | null;
}

export interface WorkstreamHoverSummary {
  readonly status: WorkstreamStatus;
  readonly teamSlug: string | null;
  readonly description: string | null;
  readonly repos: {
    readonly names: ReadonlyArray<string>;
    readonly overflowCount: number;
  };
  readonly tasks: {
    readonly total: number;
    readonly done: number;
    readonly inProgress: number;
    readonly inReview: number;
    readonly ready: number;
  };
  readonly checks: {
    readonly total: number;
    readonly passing: number;
    readonly failing: number;
    readonly pending: number;
  };
  readonly threads: {
    readonly total: number;
    readonly working: number;
    readonly needsUser: number;
    readonly failed: number;
    readonly settled: number;
    readonly allSettled: boolean;
  };
  readonly pullRequests: {
    readonly open: number;
    readonly merged: number;
    readonly closed: number;
    readonly unknown: number;
    readonly openChecksFailing: number;
  };
  readonly coordinator: WorkstreamHoverCoordinatorSummary | null;
  readonly highlights: ReadonlyArray<WorkstreamHoverHighlight>;
  readonly highlightsOverflowCount: number;
  readonly focusNote: string | null;
  readonly isEmpty: boolean;
}

const EMPTY_ENVIRONMENT_IDS: ReadonlySet<string> = new Set();
const MAX_SAME_OWNER_REPOS = 3;
const MAX_MIXED_OWNER_REPOS = 2;
const MAX_HOVER_HIGHLIGHTS = 3;

function summarizeWorkstreamRepos(projectRepos: ReadonlyArray<string> | undefined): {
  readonly names: ReadonlyArray<string>;
  readonly overflowCount: number;
} {
  if (!projectRepos || projectRepos.length === 0) {
    return { names: [], overflowCount: 0 };
  }
  const seen = new Set<string>();
  const cleaned: string[] = [];
  for (const raw of projectRepos) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    cleaned.push(trimmed);
  }
  if (cleaned.length <= 1) {
    return { names: cleaned, overflowCount: 0 };
  }

  const split = cleaned.map((entry) => {
    const slash = entry.lastIndexOf("/");
    return slash > 0 && slash < entry.length - 1
      ? { owner: entry.slice(0, slash), name: entry.slice(slash + 1) }
      : null;
  });
  const firstOwner = split[0]?.owner.toLowerCase() ?? null;
  const allShareOwner =
    firstOwner !== null &&
    split.every((part) => part !== null && part.owner.toLowerCase() === firstOwner);

  if (allShareOwner) {
    const shortNames = split.map((part) => part!.name);
    return {
      names: shortNames.slice(0, MAX_SAME_OWNER_REPOS),
      overflowCount: Math.max(0, shortNames.length - MAX_SAME_OWNER_REPOS),
    };
  }
  return {
    names: cleaned.slice(0, MAX_MIXED_OWNER_REPOS),
    overflowCount: Math.max(0, cleaned.length - MAX_MIXED_OWNER_REPOS),
  };
}

function isSettledThreadStatus(status: WorkstreamThreadStatus | undefined): boolean {
  return (
    status === "settled" || status === "archived" || status === "moved" || status === "deleted"
  );
}

function resolveCoordinatorState(
  leaseState: WorkstreamCoordinatorLeaseState | null,
  status: WorkstreamThreadStatus | null,
): WorkstreamHoverCoordinatorState {
  if (leaseState === "offline_grace") return "offline";
  if (leaseState === "released") return "available";
  switch (status) {
    case "working":
      return "working";
    case "needs-user":
      return "needs-user";
    case "failed":
      return "failed";
    case "settled":
    case "archived":
    case "deleted":
      return "stopped";
    default:
      return "watching";
  }
}

function toBriefTimestampMs(value: string | number | undefined): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? 0 : parsed;
  }
  return 0;
}

/**
 * Derives a compact, real-time hover summary for a workstream from its summary,
 * optional cached detail, and connected local thread shells.
 */
export function deriveWorkstreamHoverSummary(input: {
  readonly workstream: WorkstreamSummary;
  readonly detail?: WorkstreamDetail | null | undefined;
  readonly localShells?: ReadonlyArray<LocalWorkstreamThreadShell> | undefined;
  readonly connectedEnvironmentIds?: ReadonlySet<string> | undefined;
}): WorkstreamHoverSummary {
  const { workstream, detail } = input;
  const shells = input.localShells ?? [];
  const connectedIds = input.connectedEnvironmentIds ?? EMPTY_ENVIRONMENT_IDS;

  const repos = summarizeWorkstreamRepos(workstream.projectRepos);
  const currentFocus = workstream.coordinator?.checkpoint?.currentFocus?.trim() || null;
  const checkpointSummary = workstream.coordinator?.checkpoint?.summary?.trim() || null;
  const goal = workstream.goal.trim();
  const description = goal || currentFocus || checkpointSummary || null;

  const filedItems = detail ? detail.items.filter((item) => item.filingState !== "pending") : [];
  const filedTasks = filedItems.filter((item) => item.kind === "task");
  const filedChecks = filedItems.filter((item) => item.kind === "check");

  let inProgressTasks = 0;
  let inReviewTasks = 0;
  let doneTasksFromItems = 0;
  for (const task of filedTasks) {
    const normalized = normalizeWorkstreamTaskStatus(task.status);
    if (normalized === "done") {
      doneTasksFromItems += 1;
    } else if (normalized === "review") {
      inReviewTasks += 1;
    } else if (normalized === "in_progress" || task.claim != null) {
      inProgressTasks += 1;
    }
  }
  const tasksTotal = workstream.taskCount ?? filedTasks.length;
  const tasksDone = workstream.doneTaskCount ?? doneTasksFromItems;
  const tasksReady = workstream.readyTaskCount ?? 0;

  const checksTotal = workstream.checkCount ?? filedChecks.length;
  const checksPassing =
    workstream.passingCheckCount ??
    filedChecks.filter((check) => check.status === "passing").length;
  const checksFailing =
    workstream.failingCheckCount ??
    filedChecks.filter((check) => check.status === "failing").length;
  const checksPending = Math.max(0, checksTotal - checksPassing - checksFailing);

  const overlaidThreads = detail
    ? overlayLocalWorkstreamThreads(detail.threads, shells, connectedIds)
    : [];
  const activeCoordinatorThreadId =
    workstream.coordinator && workstream.coordinator.leaseState !== "released"
      ? workstream.coordinator.threadId
      : null;
  const memberThreads = overlaidThreads.filter(
    (thread) =>
      thread.threadId !== activeCoordinatorThreadId &&
      !isWorkstreamCoordinatorThreadId(thread.threadId),
  );
  const visibleThreads = memberThreads
    .filter((thread) => thread.myRole !== "none")
    .map((thread) => ({ ...thread, title: thread.title?.trim() || thread.threadId }));

  let workingThreads = 0;
  let needsUserThreads = 0;
  let failedThreads = 0;
  let settledThreads = 0;
  for (const thread of visibleThreads) {
    const status = thread.report?.status;
    const isOwn =
      thread.myRole === undefined || thread.myRole === null || thread.myRole === "owner";
    if (status === "working") workingThreads += 1;
    else if (status === "needs-user" && isOwn) needsUserThreads += 1;
    else if (status === "failed") failedThreads += 1;
    else if (isSettledThreadStatus(status)) settledThreads += 1;
  }
  const threadsTotal = Math.max(workstream.threadCount ?? 0, memberThreads.length);
  const allThreadsSettled =
    threadsTotal > 0 &&
    memberThreads.length === threadsTotal &&
    visibleThreads.length === memberThreads.length &&
    workingThreads === 0 &&
    needsUserThreads === 0 &&
    failedThreads === 0 &&
    settledThreads === threadsTotal;

  const prs = detail ? workstreamPullRequests(visibleThreads) : [];
  let openPrs = 0;
  let mergedPrs = 0;
  let closedPrs = 0;
  let unknownPrs = 0;
  let openChecksFailing = 0;
  for (const pr of prs) {
    if (pr.state === "open") {
      openPrs += 1;
      if (pr.checks === "failing") openChecksFailing += 1;
    } else if (pr.state === "merged") {
      mergedPrs += 1;
    } else if (pr.state === "closed") {
      closedPrs += 1;
    } else {
      unknownPrs += 1;
    }
  }

  let coordinator: WorkstreamHoverCoordinatorSummary | null = null;
  if (workstream.coordinator) {
    const coord = workstream.coordinator;
    const leaseState = coord.leaseState ?? null;
    let coordinatorStatus: WorkstreamThreadStatus | null = null;
    if (leaseState !== "offline_grace" && leaseState !== "released" && coord.threadId) {
      const overlaidCoordinator = detail?.coordinatorThread
        ? (overlayLocalWorkstreamThreads([detail.coordinatorThread], shells, connectedIds)[0] ??
          null)
        : null;
      const matched =
        (overlaidCoordinator?.threadId === coord.threadId ? overlaidCoordinator : null) ??
        overlaidThreads.find((thread) => thread.threadId === coord.threadId) ??
        null;
      if (matched?.myRole === "none") {
        coordinatorStatus = null;
      } else if (matched?.report) {
        coordinatorStatus = matched.report.status;
      } else if (matched === null) {
        const localShell = shells.find(
          (shell) =>
            connectedIds.has(shell.environmentId) &&
            shell.id === coord.threadId &&
            (coord.environmentId == null || shell.environmentId === coord.environmentId),
        );
        if (localShell) {
          coordinatorStatus = workstreamThreadStatusFromShell(localShell);
        }
      }
    }
    coordinator = {
      state: resolveCoordinatorState(leaseState, coordinatorStatus),
      ownerDisplayName:
        leaseState === "released"
          ? (coord.previousOwnerDisplayName ?? null)
          : (coord.ownerDisplayName ?? null),
      queuedEvents:
        leaseState === "offline_grace" || leaseState === "released"
          ? (coord.unreadEventCount ?? 0)
          : 0,
      currentFocus,
    };
  }

  const allHighlights: WorkstreamHoverHighlight[] = [];
  if (detail) {
    const briefItems: BriefItem[] = filedItems.map((item) => ({
      ...item,
      updatedAt: toBriefTimestampMs(item.updatedAt),
    }));
    const brief = buildWorkstreamBrief(visibleThreads, briefItems);
    const seenSources = new Set<string>();
    const pushBucket = (kind: WorkstreamHoverHighlightKind, lines: ReadonlyArray<BriefLine>) => {
      for (const line of lines) {
        const sourceKey =
          line.source.type === "thread"
            ? `thread:${line.source.threadId}`
            : `item:${line.source.itemId}`;
        if (seenSources.has(sourceKey)) continue;
        seenSources.add(sourceKey);
        allHighlights.push({
          key: `${sourceKey}:${line.reason}`,
          kind,
          title: line.title,
          reason: line.reason,
          detail: line.detail,
        });
      }
    };
    pushBucket("needs-you", brief.needsYou);
    pushBucket("blocked", brief.blocked);
    pushBucket("in-progress", brief.inProgress);
  }

  const highlights = allHighlights.slice(0, MAX_HOVER_HIGHLIGHTS);
  const highlightsOverflowCount = Math.max(0, allHighlights.length - highlights.length);
  const focusNote =
    highlights.length === 0 &&
    workstream.status === "active" &&
    currentFocus !== null &&
    currentFocus !== description
      ? currentFocus
      : null;

  const isEmpty =
    description === null &&
    repos.names.length === 0 &&
    tasksTotal === 0 &&
    checksTotal === 0 &&
    threadsTotal === 0 &&
    prs.length === 0 &&
    coordinator === null &&
    highlights.length === 0 &&
    focusNote === null;

  return {
    status: workstream.status,
    teamSlug: workstream.teamSlug,
    description,
    repos,
    tasks: {
      total: tasksTotal,
      done: tasksDone,
      inProgress: inProgressTasks,
      inReview: inReviewTasks,
      ready: tasksReady,
    },
    checks: {
      total: checksTotal,
      passing: checksPassing,
      failing: checksFailing,
      pending: checksPending,
    },
    threads: {
      total: threadsTotal,
      working: workingThreads,
      needsUser: needsUserThreads,
      failed: failedThreads,
      settled: settledThreads,
      allSettled: allThreadsSettled,
    },
    pullRequests: {
      open: openPrs,
      merged: mergedPrs,
      closed: closedPrs,
      unknown: unknownPrs,
      openChecksFailing,
    },
    coordinator,
    highlights,
    highlightsOverflowCount,
    focusNote,
    isEmpty,
  };
}
