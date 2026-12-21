export type WorkstreamStatus = "active" | "paused" | "completed" | "archived";
export type WorkstreamTemplate = "feature" | "migration" | "bug_sweep" | "research" | "custom";
export type WorkstreamItemKind = "task" | "check" | "note";
export type WorkstreamTaskStatus = "todo" | "in_progress" | "review" | "done";
export type WorkstreamCheckStatus = "pending" | "passing" | "failing";
export type ThreadAccessMode = "private" | "org_view" | "org_collaborate";
export type ThreadAccessRole = "owner" | "collaborate" | "view" | "none";
export type ThreadAccessRequestStatus = "pending" | "approved" | "declined";
export type ThreadAccessRequestedRole = "view" | "collaborate";
export type ThreadPromptSuggestionStatus = "pending" | "sent" | "dismissed";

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
}

export interface WorkstreamSummary {
  readonly id: string;
  readonly orgId: string;
  readonly title: string;
  readonly goal: string;
  readonly status: WorkstreamStatus;
  readonly template: WorkstreamTemplate;
  readonly teamId: string | null;
  readonly teamSlug: string | null;
  readonly participantUserIds: ReadonlyArray<string>;
  readonly participantTeamIds: ReadonlyArray<string>;
  readonly taskCount: number;
  readonly doneTaskCount: number;
  readonly checkCount: number;
  readonly passingCheckCount: number;
  readonly failingCheckCount: number;
  readonly noteCount: number;
  readonly threadCount: number;
  readonly createdByUserId: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface WorkstreamItemRecord {
  readonly id: string;
  readonly workstreamId: string;
  readonly kind: WorkstreamItemKind;
  readonly title: string;
  readonly body: string;
  readonly status: WorkstreamTaskStatus | WorkstreamCheckStatus | null;
  readonly author: WorkstreamAuthor;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface WorkstreamDetail {
  readonly workstream: WorkstreamSummary;
  readonly items: ReadonlyArray<WorkstreamItemRecord>;
  readonly threads: ReadonlyArray<WorkstreamLinkedThread>;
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
      readonly peers: ReadonlyArray<OrgPresencePeer>;
      readonly threadAccess: ReadonlyArray<ThreadAccessSummary>;
      readonly mentions: ReadonlyArray<OrgMentionNotification>;
      readonly unreadMentionCount: number;
      readonly accessRequests?: ReadonlyArray<OrgThreadAccessRequest>;
      readonly promptSuggestions?: ReadonlyArray<OrgThreadPromptSuggestion>;
    }
  | { readonly type: "peers"; readonly peers: ReadonlyArray<OrgPresencePeer> }
  | { readonly type: "workstream.upserted"; readonly workstream: WorkstreamSummary }
  | { readonly type: "workstream.deleted"; readonly workstreamId: string }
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
      readonly type: "workstream.threads.updated";
      readonly workstreamId: string;
      readonly threads: ReadonlyArray<WorkstreamLinkedThread>;
      readonly workstream: WorkstreamSummary;
    }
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
