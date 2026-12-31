import type { CloudMemory } from "@t3tools/contracts/cloudMemories";
import type { CloudProject } from "@t3tools/contracts/cloudProjects";
import type { CloudReview } from "@t3tools/contracts/cloudReviews";
import type { ProjectIconOverride } from "@t3tools/contracts/project";
import type {
  ThreadAccessMode,
  ThreadAccessRole,
  WorkstreamCoordinator,
  WorkstreamCoordinatorModelOption,
  WorkstreamCoordinatorModelSelection,
  WorkstreamPersistentAgent,
  WorkstreamRevision,
  WorkstreamTaskPriority,
  WorkstreamTaskLink,
  WorkstreamThreadDefaults,
  WorkstreamThreadReport,
  WorkstreamThreadStatus,
} from "@t3tools/contracts/workstreams";

export type {
  ThreadAccessMode,
  ThreadAccessRole,
  WorkstreamCoordinator,
  WorkstreamCoordinatorModelOption,
  WorkstreamCoordinatorModelSelection,
  WorkstreamPersistentAgent,
  WorkstreamTaskPriority,
  WorkstreamThreadDefaults,
};

export type WorkstreamStatus = "active" | "paused" | "completed" | "archived";
export type WorkstreamTemplate = "feature" | "migration" | "bug_sweep" | "research" | "custom";
export type WorkstreamItemKind = "task" | "check" | "note";
export type WorkstreamTaskStatus = "todo" | "in_progress" | "review" | "done";
export type WorkstreamCheckStatus = "pending" | "passing" | "failing";
export type WorkstreamTaskFilingState = "pending" | "filed";
export type WorkstreamTaskTriggerKind = "immediate" | "at_time" | "after_task";
export type WorkstreamTaskGateMode = "none" | "warn_on_failing_checks";
export type WorkstreamTaskScheduleState = "none" | "waiting" | "scheduled" | "ready" | "paused";
export type ThreadAccessRequestStatus = "pending" | "approved" | "declined";
export type ThreadAccessRequestedRole = "view" | "collaborate";
export type ThreadPromptSuggestionStatus = "pending" | "sent" | "dismissed";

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

export interface WorkstreamTaskAgentProvenance {
  readonly provider: string;
  readonly providerInstanceId: string | null;
  readonly model: string;
  readonly effort: string | null;
  readonly runtimeMode: string | null;
  readonly interactionMode: string | null;
  readonly persistentAgentName: string | null;
}

export interface WorkstreamTaskSourceProvenance {
  readonly threadId: string;
  readonly environmentId: string;
  readonly machineLabel: string | null;
  readonly threadTitle: string | null;
  readonly turnId: string | null;
}

export interface WorkstreamTaskProvenance {
  readonly filedByKind: "agent" | "human";
  readonly controllingUserId: string;
  readonly controllingUserDisplayName: string;
  readonly controllingUserAvatarUrl: string | null;
  readonly agent?: WorkstreamTaskAgentProvenance | null;
  readonly source?: WorkstreamTaskSourceProvenance | null;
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

export interface WorkstreamTaskClaim {
  readonly userId: string;
  readonly displayName: string;
  readonly avatarUrl: string | null;
  readonly claimedAt: number;
  readonly expiresAt: number | null;
  readonly linkedThreadId: string | null;
  readonly linkedEnvironmentId: string | null;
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

export interface WorkstreamAuthor {
  readonly userId: string;
  readonly displayName: string;
  readonly avatarUrl: string | null;
}

export interface WorkstreamLinkedThread {
  readonly threadId: string;
  readonly environmentId: string | null;
  readonly title: string;
  readonly ownerUserId?: string | null;
  readonly ownerDisplayName?: string | null;
  readonly branch: string | null;
  readonly linkedAt: number;
  readonly accessMode?: ThreadAccessMode | null;
  readonly myRole?: ThreadAccessRole | null;
  /** Null until the thread's machine reports on it. */
  readonly report?: WorkstreamThreadReport | null;
}

export interface WorkstreamSummary extends WorkstreamRevision {
  readonly id: string;
  readonly orgId: string;
  readonly title: string;
  readonly goal: string;
  readonly status: WorkstreamStatus;
  readonly template: WorkstreamTemplate;
  readonly teamId: string | null;
  readonly teamSlug: string | null;
  readonly projectRepos?: ReadonlyArray<string>;
  readonly threadDefaults?: WorkstreamThreadDefaults | null;
  readonly coordinatorModelSelection?: WorkstreamCoordinatorModelSelection | null;
  readonly participantUserIds: ReadonlyArray<string>;
  readonly participantTeamIds: ReadonlyArray<string>;
  readonly taskCount: number;
  readonly doneTaskCount: number;
  readonly readyTaskCount: number;
  readonly checkCount: number;
  readonly passingCheckCount: number;
  readonly failingCheckCount: number;
  readonly noteCount: number;
  readonly threadCount: number;
  readonly coordinator?: WorkstreamCoordinator | null;
  readonly persistentAgent?: WorkstreamPersistentAgent | null;
  readonly createdByUserId: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface WorkstreamItemRecord {
  readonly links?: ReadonlyArray<WorkstreamTaskLink>;
  readonly id: string;
  readonly workstreamId: string;
  readonly kind: WorkstreamItemKind;
  readonly title: string;
  readonly body: string;
  readonly status: WorkstreamTaskStatus | WorkstreamCheckStatus | null;
  readonly priority?: WorkstreamTaskPriority | null;
  readonly sortOrder?: number | null;
  readonly tags?: ReadonlyArray<string>;
  readonly projectRepos?: ReadonlyArray<string>;
  readonly author: WorkstreamAuthor;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly prompt?: string | null;
  readonly filingState?: WorkstreamTaskFilingState;
  readonly autoFileAt?: number | null;
  readonly provenance?: WorkstreamTaskProvenance | null;
  readonly schedule?: WorkstreamTaskSchedule | null;
  readonly claim?: WorkstreamTaskClaim | null;
  readonly completedBy?: WorkstreamAuthor | null;
  readonly completedAt?: number | null;
  readonly outcomeSummary?: string | null;
}

export interface WorkstreamWithThreads extends WorkstreamSummary {
  readonly threads: ReadonlyArray<WorkstreamLinkedThread>;
}

export interface WorkstreamDetail {
  readonly workstream: WorkstreamSummary;
  readonly items: ReadonlyArray<WorkstreamItemRecord>;
  readonly threads: ReadonlyArray<WorkstreamLinkedThread>;
  readonly coordinatorThread?: WorkstreamLinkedThread | null;
}

export interface WorkstreamCatchUp {
  readonly workstreamId: string;
  readonly title: string;
  /** Markdown, in English, for agents. */
  readonly summary: string;
}

export interface WorkstreamSkillNote {
  readonly id: string;
  readonly title: string;
  readonly body: string;
  readonly updatedAt: number;
}

export interface WorkstreamContextThread {
  readonly threadId: string;
  readonly title: string;
  readonly branch: string | null;
  readonly status: WorkstreamThreadStatus | null;
}

export interface WorkstreamContextTask {
  readonly id: string;
  readonly title: string;
  readonly status: WorkstreamTaskStatus;
  readonly priority?: WorkstreamTaskPriority | null;
  readonly sortOrder?: number | null;
  readonly tags?: ReadonlyArray<string>;
  readonly projectRepos?: ReadonlyArray<string>;
  readonly claimedBy: string | null;
  readonly claimedByThreadId?: string | null;
}

export interface ThreadWorkstreamContextEntry {
  readonly workstreamId: string;
  readonly title: string;
  readonly status: WorkstreamStatus;
  readonly goal: string;
  readonly projectRepos: ReadonlyArray<string>;
  readonly notes: ReadonlyArray<WorkstreamSkillNote>;
  /** The other threads in it that the viewer may open. */
  readonly threads: ReadonlyArray<WorkstreamContextThread>;
  readonly openTasks: ReadonlyArray<WorkstreamContextTask>;
}

export interface OrgPresencePeer {
  readonly userId: string;
  readonly displayName: string;
  readonly avatarUrl: string | null;
  readonly workstreamId: string | null;
  readonly environmentId: string | null;
  readonly threadId: string | null;
  readonly typingThreadId: string | null;
  readonly updatedAt: number;
}

export interface OrgMachineStatus {
  readonly machineId: string;
  readonly environmentId: string;
  readonly ownerUserId: string;
  readonly label: string | null;
  readonly online: boolean;
  readonly updatedAt: number;
}

export interface ThreadLinkedWorkstreamRef {
  readonly id: string;
  readonly title: string;
}

export interface ThreadAccessSummary {
  readonly threadId: string;
  readonly environmentId: string | null;
  readonly title?: string | null;
  readonly ownerUserId: string | null;
  readonly ownerDisplayName: string | null;
  readonly ownerAvatarUrl?: string | null;
  readonly accessMode: ThreadAccessMode;
  readonly collaboratorUserIds: ReadonlyArray<string>;
  readonly collaboratorTeamIds: ReadonlyArray<string>;
  readonly myRole: ThreadAccessRole;
  readonly updatedAt?: number;
  readonly linkedWorkstreams?: ReadonlyArray<ThreadLinkedWorkstreamRef>;
  readonly projectId?: string | null;
  readonly cloudProjectId?: string | null;
  readonly projectTitle?: string | null;
  readonly projectRepoKey?: string | null;
  readonly projectIcon?: ProjectIconOverride | null;
  readonly projectFaviconDataUrl?: string | null;
}

export interface OrgThreadAccessRequest {
  readonly id: string;
  readonly orgId: string;
  readonly threadId: string;
  readonly environmentId: string | null;
  readonly threadTitle: string;
  readonly ownerUserId: string;
  readonly requesterUserId: string;
  readonly requesterDisplayName: string;
  readonly requesterAvatarUrl: string | null;
  readonly requestedRole: ThreadAccessRequestedRole;
  readonly status: ThreadAccessRequestStatus;
  readonly createdAt: number;
  readonly resolvedAt: number | null;
}

export interface OrgThreadPromptSuggestion {
  readonly id: string;
  readonly orgId: string;
  readonly threadId: string;
  readonly environmentId: string | null;
  readonly threadTitle: string;
  readonly ownerUserId: string;
  readonly authorUserId: string;
  readonly authorDisplayName: string;
  readonly authorAvatarUrl: string | null;
  readonly text: string;
  readonly status: ThreadPromptSuggestionStatus;
  readonly createdAt: number;
  readonly resolvedAt: number | null;
}

export interface OrgMentionNotification {
  readonly id: string;
  readonly orgId: string;
  readonly recipientUserId: string;
  readonly actorUserId: string;
  readonly actorDisplayName: string;
  readonly actorAvatarUrl: string | null;
  readonly targetKind: "thread" | "workstream";
  readonly threadId: string | null;
  readonly environmentId: string | null;
  readonly workstreamId: string | null;
  readonly workstreamItemId: string | null;
  readonly targetTitle: string;
  readonly snippet: string;
  readonly matchedHandle: string;
  readonly readAt: number | null;
  readonly createdAt: number;
}

export interface UninvitedMentionCandidate {
  readonly kind: "user" | "team";
  readonly id: string;
  readonly handle: string;
  readonly displayName: string;
  readonly avatarUrl: string | null;
  readonly hasAccess: boolean;
  readonly isParticipant: boolean;
}

export interface RecordMentionsResult {
  readonly notified: ReadonlyArray<OrgMentionNotification>;
  readonly uninvited: ReadonlyArray<UninvitedMentionCandidate>;
  readonly access?: ThreadAccessSummary | undefined;
  readonly workstream?: WorkstreamSummary | undefined;
}

export type MultiplayerLiveServerEvent =
  | {
      readonly type: "snapshot";
      readonly workstreams: ReadonlyArray<WorkstreamSummary>;
      readonly workstreamThreadIds?: Readonly<Record<string, ReadonlyArray<string>>>;
      readonly projects?: ReadonlyArray<CloudProject>;
      readonly memories?: ReadonlyArray<CloudMemory>;
      readonly reviews?: ReadonlyArray<CloudReview>;
      readonly machineStatuses?: ReadonlyArray<OrgMachineStatus>;
      readonly peers: ReadonlyArray<OrgPresencePeer>;
      readonly threadAccess: ReadonlyArray<ThreadAccessSummary>;
      readonly mentions: ReadonlyArray<OrgMentionNotification>;
      readonly unreadMentionCount: number;
      readonly accessRequests?: ReadonlyArray<OrgThreadAccessRequest>;
      readonly promptSuggestions?: ReadonlyArray<OrgThreadPromptSuggestion>;
      readonly pickupTasks: ReadonlyArray<OrgPickupableTask>;
      readonly pendingTaskSuggestions: ReadonlyArray<OrgPickupableTask>;
    }
  | { readonly type: "peers"; readonly peers: ReadonlyArray<OrgPresencePeer> }
  | { readonly type: "machine.status"; readonly machine: OrgMachineStatus }
  | {
      readonly type: "machine.removed";
      readonly machineId: string;
      readonly ownerUserId: string;
      readonly environmentId: string | null;
    }
  | { readonly type: "project.upserted"; readonly project: CloudProject }
  | { readonly type: "project.deleted"; readonly projectId: string }
  | { readonly type: "memory.upserted"; readonly memory: CloudMemory }
  | { readonly type: "memory.deleted"; readonly memoryId: string }
  | { readonly type: "review.upserted"; readonly review: CloudReview }
  | { readonly type: "workstream.upserted"; readonly workstream: WorkstreamSummary }
  | {
      readonly type: "workstream.deleted";
      readonly workstreamId: string;
      /** The workstream that has all of its content now. */
      readonly mergedInto?: string;
    }
  | {
      readonly type: "workstream.item.upserted";
      readonly workstreamId: string;
      readonly item: WorkstreamItemRecord;
      readonly workstream: WorkstreamSummary;
    }
  | {
      readonly type: "workstream.item.deleted";
      readonly workstreamId: string;
      readonly itemId: string;
      readonly workstream: WorkstreamSummary;
    }
  | {
      readonly type: "workstream.items.reordered";
      readonly workstreamId: string;
      readonly itemOrders: ReadonlyArray<{ readonly id: string; readonly sortOrder: number }>;
      readonly updatedAt?: number;
      readonly workstream: WorkstreamSummary;
    }
  | {
      readonly type: "workstream.threads.updated";
      readonly workstreamId: string;
      readonly threads: ReadonlyArray<WorkstreamLinkedThread>;
      readonly coordinatorThread?: WorkstreamLinkedThread | null;
      readonly workstream: WorkstreamSummary;
    }
  | {
      readonly type: "workstream.thread.updated";
      readonly workstreamId: string;
      readonly thread: WorkstreamLinkedThread;
    }
  | { readonly type: "task.suggested"; readonly task: OrgPickupableTask }
  | {
      readonly type: "task.suggestion.removed";
      readonly workstreamId: string;
      readonly itemId: string;
    }
  | { readonly type: "task.updated"; readonly task: OrgPickupableTask }
  | {
      readonly type: "task.deleted";
      readonly workstreamId: string;
      readonly itemId: string;
    }
  | { readonly type: "task.due"; readonly task: OrgPickupableTask }
  | { readonly type: "threadAccess.updated"; readonly access: ThreadAccessSummary }
  | { readonly type: "accessRequest.updated"; readonly request: OrgThreadAccessRequest }
  | { readonly type: "promptSuggestion.updated"; readonly suggestion: OrgThreadPromptSuggestion }
  | {
      readonly type: "mention.created";
      readonly mention: OrgMentionNotification;
      readonly unreadCount: number;
    }
  | {
      readonly type: "mentions.read";
      readonly mentionIds: ReadonlyArray<string>;
      readonly all: boolean;
      readonly unreadCount: number;
    }
  | { readonly type: "pong"; readonly ts: number };
