export type WorkstreamStatus = "active" | "paused" | "completed" | "archived";
export type WorkstreamTemplate = "feature" | "migration" | "bug_sweep" | "research" | "custom";
export type WorkstreamItemKind = "task" | "check" | "note";
export type WorkstreamTaskStatus = "todo" | "in_progress" | "review" | "done";
export type WorkstreamCheckStatus = "pending" | "passing" | "failing";
export type ThreadAccessMode = "private" | "org_view" | "org_collaborate";
export type ThreadAccessRole = "owner" | "collaborate" | "view" | "none";

export const THREAD_ACCESS_MODES: ReadonlySet<ThreadAccessMode> = new Set([
  "private",
  "org_view",
  "org_collaborate",
]);

export const THREAD_MAX_COLLABORATORS = 50;

export interface ThreadAccessSummary {
  readonly threadId: string;
  readonly ownerUserId: string | null;
  readonly ownerDisplayName: string | null;
  readonly accessMode: ThreadAccessMode;
  readonly collaboratorUserIds: ReadonlyArray<string>;
  readonly collaboratorTeamIds: ReadonlyArray<string>;
  readonly myRole: ThreadAccessRole;
}

export interface ThreadForkContext {
  readonly threadId: string;
  readonly title: string;
  readonly projectId: string | null;
  readonly repoFullName: string | null;
  readonly branch: string | null;
  readonly workstreamId: string | null;
  readonly ownerDisplayName: string | null;
  readonly transcriptMarkdown: string;
  readonly summaryPrompt: string;
}

export const WORKSTREAM_STATUSES: ReadonlySet<WorkstreamStatus> = new Set([
  "active",
  "paused",
  "completed",
  "archived",
]);

export const WORKSTREAM_TEMPLATES: ReadonlySet<WorkstreamTemplate> = new Set([
  "feature",
  "migration",
  "bug_sweep",
  "research",
  "custom",
]);

export const WORKSTREAM_ITEM_KINDS: ReadonlySet<WorkstreamItemKind> = new Set([
  "task",
  "check",
  "note",
]);

export const WORKSTREAM_TASK_STATUSES: ReadonlySet<WorkstreamTaskStatus> = new Set([
  "todo",
  "in_progress",
  "review",
  "done",
]);

export const WORKSTREAM_CHECK_STATUSES: ReadonlySet<WorkstreamCheckStatus> = new Set([
  "pending",
  "passing",
  "failing",
]);

export const WORKSTREAM_TITLE_MAX_CHARS = 160;
export const WORKSTREAM_GOAL_MAX_CHARS = 1000;
export const WORKSTREAM_BRIEF_MAX_CHARS = 32 * 1024;
export const WORKSTREAM_ITEM_TITLE_MAX_CHARS = 240;
export const WORKSTREAM_ITEM_BODY_MAX_CHARS = 8 * 1024;
export const WORKSTREAM_ITEM_EVIDENCE_MAX_CHARS = 4 * 1024;
export const WORKSTREAM_MAX_ITEMS = 200;
export const WORKSTREAM_MAX_TRACKS = 12;
export const WORKSTREAM_MAX_SPLITS = 8;

export interface WorkstreamAuthor {
  readonly kind: "human" | "agent";
  readonly userId?: string | null;
  readonly threadId?: string | null;
  readonly displayName: string;
  readonly avatarUrl?: string | null;
}

export interface WorkstreamRecord {
  readonly id: string;
  readonly title: string;
  readonly goal: string;
  readonly template: WorkstreamTemplate;
  readonly status: WorkstreamStatus;
  readonly projectId: string | null;
  readonly defaultBranch: string | null;
  readonly teamId: string | null;
  readonly teamSlug: string | null;
  readonly teamName: string | null;
  readonly brief: string;
  readonly createdByUserId: string | null;
  readonly createdByName: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface WorkstreamItemRecord {
  readonly id: string;
  readonly workstreamId: string;
  readonly kind: WorkstreamItemKind;
  readonly title: string;
  readonly body: string;
  readonly status: string;
  readonly threadId: string | null;
  readonly assigneeUserId: string | null;
  readonly assigneeName: string | null;
  readonly evidence: string | null;
  readonly author: WorkstreamAuthor | null;
  readonly position: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface WorkstreamTrackSummary {
  readonly threadId: string;
  readonly workstreamId: string;
  readonly projectId: string | null;
  readonly title: string;
  readonly status: string;
  readonly branch: string | null;
  readonly needsHuman: boolean;
  readonly createdByUserId: string | null;
  readonly createdByName: string | null;
  readonly updatedAt: string;
  readonly accessMode: ThreadAccessMode;
  readonly myRole: ThreadAccessRole;
}

export interface WorkstreamSummary extends WorkstreamRecord {
  readonly trackCount: number;
  readonly activeTrackCount: number;
  readonly needsHumanCount: number;
  readonly taskCounts: { readonly total: number; readonly done: number };
  readonly checkCounts: {
    readonly total: number;
    readonly passing: number;
    readonly failing: number;
  };
  readonly noteCount: number;
}

export interface WorkstreamDetail {
  readonly workstream: WorkstreamRecord;
  readonly items: ReadonlyArray<WorkstreamItemRecord>;
  readonly tracks: ReadonlyArray<WorkstreamTrackSummary>;
}

export interface OrgPresencePeer {
  readonly userId: string;
  readonly displayName: string;
  readonly avatarUrl: string | null;
  readonly workstreamId: string | null;
  readonly threadId: string | null;
  readonly typingThreadId: string | null;
  readonly updatedAt: number;
}

export interface WorkstreamInitialItemInput {
  readonly title: string;
  readonly body?: string | null;
  readonly status?: string | null;
}

export interface CreateWorkstreamInput {
  readonly title: string;
  readonly goal?: string | null;
  readonly template?: WorkstreamTemplate | string | null;
  readonly status?: WorkstreamStatus | string | null;
  readonly projectId?: string | null;
  readonly defaultBranch?: string | null;
  readonly teamId?: string | null;
  readonly teamSlug?: string | null;
  readonly teamName?: string | null;
  readonly brief?: string | null;
  readonly createdByUserId?: string | null;
  readonly createdByName?: string | null;
  readonly initialTasks?: ReadonlyArray<string | WorkstreamInitialItemInput>;
  readonly initialChecks?: ReadonlyArray<string | WorkstreamInitialItemInput>;
  readonly author?: WorkstreamAuthor | null;
}

export interface UpdateWorkstreamPatch {
  readonly title?: string;
  readonly goal?: string;
  readonly template?: WorkstreamTemplate | string;
  readonly status?: WorkstreamStatus | string;
  readonly projectId?: string | null;
  readonly defaultBranch?: string | null;
  readonly teamId?: string | null;
  readonly teamSlug?: string | null;
  readonly teamName?: string | null;
  readonly brief?: string;
}

export interface CreateWorkstreamItemInput {
  readonly kind: WorkstreamItemKind;
  readonly title: string;
  readonly body?: string | null;
  readonly status?: string | null;
  readonly threadId?: string | null;
  readonly assigneeUserId?: string | null;
  readonly assigneeName?: string | null;
  readonly evidence?: string | null;
  readonly author?: WorkstreamAuthor | null;
  readonly position?: number | null;
}

export interface UpdateWorkstreamItemPatch {
  readonly title?: string;
  readonly body?: string;
  readonly status?: string;
  readonly threadId?: string | null;
  readonly assigneeUserId?: string | null;
  readonly assigneeName?: string | null;
  readonly evidence?: string | null;
  readonly position?: number;
}

export interface WorkstreamSplitSpec {
  readonly title: string;
  readonly goal?: string | null;
  readonly brief?: string | null;
  readonly template?: WorkstreamTemplate | string | null;
  readonly defaultBranch?: string | null;
  readonly projectId?: string | null;
  readonly teamId?: string | null;
  readonly teamSlug?: string | null;
  readonly teamName?: string | null;
  readonly itemIds?: ReadonlyArray<string>;
  readonly threadIds?: ReadonlyArray<string>;
  readonly initialTasks?: ReadonlyArray<string | WorkstreamInitialItemInput>;
  readonly initialChecks?: ReadonlyArray<string | WorkstreamInitialItemInput>;
  readonly keepInSource?: boolean;
}

export interface SplitWorkstreamInput {
  readonly sourceWorkstreamId: string;
  readonly splits: ReadonlyArray<WorkstreamSplitSpec>;
  readonly sourcePatch?: {
    readonly title?: string;
    readonly goal?: string;
    readonly brief?: string;
    readonly status?: WorkstreamStatus | string;
  };
  readonly note?: string | null;
  readonly createdByUserId?: string | null;
  readonly createdByName?: string | null;
  readonly author?: WorkstreamAuthor | null;
}

export interface SplitWorkstreamResult {
  readonly source: WorkstreamSummary;
  readonly created: ReadonlyArray<{
    readonly workstream: WorkstreamSummary;
    readonly movedItemIds: ReadonlyArray<string>;
    readonly movedThreadIds: ReadonlyArray<string>;
  }>;
  readonly skippedThreadIds: ReadonlyArray<string>;
}

export type WorkstreamLiveServerEvent =
  | {
      readonly type: "snapshot";
      readonly me: {
        readonly userId: string;
        readonly displayName: string;
        readonly avatarUrl: string | null;
      };
      readonly workstreams: ReadonlyArray<WorkstreamSummary>;
      readonly tracks: ReadonlyArray<WorkstreamTrackSummary>;
      readonly peers: ReadonlyArray<OrgPresencePeer>;
      readonly threadAccess: ReadonlyArray<ThreadAccessSummary>;
    }
  | {
      readonly type: "peers.updated";
      readonly peers: ReadonlyArray<OrgPresencePeer>;
    }
  | {
      readonly type: "workstream.upserted";
      readonly workstream: WorkstreamSummary;
    }
  | {
      readonly type: "workstream.deleted";
      readonly workstreamId: string;
    }
  | {
      readonly type: "item.upserted";
      readonly workstreamId: string;
      readonly item: WorkstreamItemRecord;
      readonly workstream: WorkstreamSummary;
    }
  | {
      readonly type: "item.deleted";
      readonly workstreamId: string;
      readonly itemId: string;
      readonly workstream: WorkstreamSummary;
    }
  | {
      readonly type: "tracks.updated";
      readonly workstreamId: string;
      readonly tracks: ReadonlyArray<WorkstreamTrackSummary>;
      readonly workstream: WorkstreamSummary;
    }
  | {
      readonly type: "threadAccess.updated";
      readonly access: ThreadAccessSummary;
    }
  | {
      readonly type: "threadAccess.removed";
      readonly threadId: string;
    };
