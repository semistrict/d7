import { getMessages, msg } from "gt-react";
import type { DockyardApiResult } from "~/lib/dockyardApi";

export type WorkstreamStatus = "active" | "paused" | "completed" | "archived";
export type WorkstreamTemplate = "feature" | "migration" | "bug_sweep" | "research" | "custom";
export type WorkstreamItemKind = "task" | "check" | "note";
export type WorkstreamTaskStatus = "todo" | "in_progress" | "review" | "done";
export type WorkstreamCheckStatus = "pending" | "passing" | "failing";
export type WorkstreamItemStatus = WorkstreamTaskStatus | WorkstreamCheckStatus | null;
export type ThreadAccessMode = "private" | "org_view" | "org_collaborate";
export type ThreadAccessRole = "owner" | "collaborate" | "view" | "none";

export interface MultiplayerAuthor {
  readonly userId: string;
  readonly displayName: string;
  readonly avatarUrl?: string | null | undefined;
}

export interface WorkstreamSummary {
  readonly id: string;
  readonly orgId?: string;
  readonly title: string;
  readonly goal: string;
  readonly status: WorkstreamStatus;
  readonly template?: WorkstreamTemplate;
  readonly teamId: string | null;
  readonly teamSlug: string | null;
  readonly participantUserIds?: ReadonlyArray<string>;
  readonly participantTeamIds?: ReadonlyArray<string>;
  readonly taskCount?: number;
  readonly doneTaskCount?: number;
  readonly checkCount?: number;
  readonly passingCheckCount?: number;
  readonly failingCheckCount?: number;
  readonly noteCount?: number;
  readonly threadCount?: number;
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
  readonly createdAt?: string;
  readonly updatedAt?: string;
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
  readonly updatedAt: number | string;
}

export interface ThreadLinkedWorkstreamRef {
  readonly id: string;
  readonly title: string;
}

export interface ThreadAccessSummary {
  readonly threadId: string;
  readonly environmentId: string | null;
  readonly ownerUserId: string;
  readonly ownerDisplayName: string;
  readonly accessMode: ThreadAccessMode;
  readonly collaboratorUserIds: ReadonlyArray<string>;
  readonly collaboratorTeamIds: ReadonlyArray<string>;
  readonly myRole: ThreadAccessRole;
  readonly title?: string | null;
  readonly ownerAvatarUrl?: string | null;
  readonly updatedAt?: number;
  readonly linkedWorkstreams?: ReadonlyArray<ThreadLinkedWorkstreamRef>;
}

export type ThreadAccessRequestStatus = "pending" | "approved" | "declined";
export type ThreadAccessRequestedRole = "view" | "collaborate";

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

export type ThreadPromptSuggestionStatus = "pending" | "sent" | "dismissed";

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
  readonly access?: ThreadAccessSummary;
  readonly workstream?: WorkstreamSummary;
}

export type MultiplayerLiveClientMessage =
  | {
      readonly type: "presence";
      readonly workstreamId: string | null;
      readonly environmentId: string | null;
      readonly threadId: string | null;
      readonly typingThreadId: string | null;
    }
  | { readonly type: "ping" };

export type MultiplayerLiveServerEvent =
  | {
      readonly type: "snapshot";
      readonly workstreams: ReadonlyArray<WorkstreamSummary>;
      readonly peers: ReadonlyArray<OrgPresencePeer>;
      readonly threadAccess: ReadonlyArray<ThreadAccessSummary>;
      readonly mentions?: ReadonlyArray<OrgMentionNotification>;
      readonly unreadMentionCount?: number;
      readonly accessRequests?: ReadonlyArray<OrgThreadAccessRequest>;
      readonly promptSuggestions?: ReadonlyArray<OrgThreadPromptSuggestion>;
    }
  | {
      readonly type: "peers";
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
  | {
      readonly type: "threadAccess.updated";
      readonly access: ThreadAccessSummary;
    }
  | {
      readonly type: "accessRequest.updated";
      readonly request: OrgThreadAccessRequest;
    }
  | {
      readonly type: "promptSuggestion.updated";
      readonly suggestion: OrgThreadPromptSuggestion;
    }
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
  | {
      readonly type: "pong";
      readonly ts: number;
    };

async function fetchMultiplayerJson<T>(
  input: string,
  init?: RequestInit,
): Promise<DockyardApiResult<T>> {
  try {
    const headers = new Headers(init?.headers);
    if (init?.body && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }
    const res = await fetch(input, {
      credentials: "include",
      ...init,
      headers,
    });
    const contentType = res.headers.get("content-type") ?? "";
    if (!contentType.includes("application/json")) {
      return { ok: false, error: `HTTP ${res.status}`, status: res.status };
    }
    const body = (await res.json()) as T & { error?: string };
    if (!res.ok) {
      return { ok: false, error: body.error ?? `HTTP ${res.status}`, status: res.status };
    }
    return { ok: true, data: body };
  } catch (err) {
    return {
      ok: false,
      error:
        err instanceof Error ? err.message : (await getMessages())(msg("Network request failed")),
    };
  }
}

export function listWorkstreams(options?: {
  readonly teamSlug?: string | null | undefined;
}): Promise<DockyardApiResult<{ readonly workstreams: ReadonlyArray<WorkstreamSummary> }>> {
  const query = options?.teamSlug ? `?teamSlug=${encodeURIComponent(options.teamSlug)}` : "";
  return fetchMultiplayerJson(`/api/dockyard/workstreams${query}`);
}

export function createWorkstream(input: {
  readonly title: string;
  readonly goal?: string | undefined;
  readonly template?: WorkstreamTemplate | undefined;
  readonly teamId?: string | null | undefined;
  readonly teamSlug?: string | null | undefined;
}): Promise<DockyardApiResult<{ readonly workstream: WorkstreamSummary }>> {
  return fetchMultiplayerJson("/api/dockyard/workstreams", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function getWorkstreamDetail(
  workstreamId: string,
): Promise<DockyardApiResult<WorkstreamDetail>> {
  return fetchMultiplayerJson(`/api/dockyard/workstreams/${encodeURIComponent(workstreamId)}`);
}

export function updateWorkstream(
  workstreamId: string,
  input: {
    readonly title?: string | undefined;
    readonly goal?: string | undefined;
    readonly status?: WorkstreamStatus | undefined;
    readonly teamId?: string | null | undefined;
    readonly teamSlug?: string | null | undefined;
  },
): Promise<DockyardApiResult<{ readonly workstream: WorkstreamSummary }>> {
  return fetchMultiplayerJson(`/api/dockyard/workstreams/${encodeURIComponent(workstreamId)}`, {
    method: "PATCH",
    body: JSON.stringify(input),
  });
}

export function updateWorkstreamParticipants(
  workstreamId: string,
  input: {
    readonly participantUserIds?: ReadonlyArray<string> | undefined;
    readonly participantTeamIds?: ReadonlyArray<string> | undefined;
    readonly addUserIds?: ReadonlyArray<string> | undefined;
    readonly removeUserIds?: ReadonlyArray<string> | undefined;
    readonly addTeamIds?: ReadonlyArray<string> | undefined;
    readonly removeTeamIds?: ReadonlyArray<string> | undefined;
  },
): Promise<DockyardApiResult<{ readonly workstream: WorkstreamSummary }>> {
  return fetchMultiplayerJson(
    `/api/dockyard/workstreams/${encodeURIComponent(workstreamId)}/participants`,
    {
      method: "PUT",
      body: JSON.stringify(input),
    },
  );
}

export function deleteWorkstream(
  workstreamId: string,
): Promise<DockyardApiResult<{ readonly ok: true }>> {
  return fetchMultiplayerJson(`/api/dockyard/workstreams/${encodeURIComponent(workstreamId)}`, {
    method: "DELETE",
  });
}

export function createWorkstreamItem(
  workstreamId: string,
  input: {
    readonly kind: WorkstreamItemKind;
    readonly title: string;
    readonly body?: string | undefined;
    readonly status?: WorkstreamItemStatus | undefined;
  },
): Promise<
  DockyardApiResult<{
    readonly item: WorkstreamItemRecord;
    readonly workstream: WorkstreamSummary;
    readonly mentions?: RecordMentionsResult;
  }>
> {
  return fetchMultiplayerJson(
    `/api/dockyard/workstreams/${encodeURIComponent(workstreamId)}/items`,
    {
      method: "POST",
      body: JSON.stringify(input),
    },
  );
}

export function updateWorkstreamItem(
  workstreamId: string,
  itemId: string,
  input: {
    readonly title?: string | undefined;
    readonly body?: string | undefined;
    readonly status?: WorkstreamItemStatus | undefined;
  },
): Promise<
  DockyardApiResult<{
    readonly item: WorkstreamItemRecord;
    readonly workstream: WorkstreamSummary;
    readonly mentions?: RecordMentionsResult;
  }>
> {
  return fetchMultiplayerJson(
    `/api/dockyard/workstreams/${encodeURIComponent(workstreamId)}/items/${encodeURIComponent(itemId)}`,
    {
      method: "PATCH",
      body: JSON.stringify(input),
    },
  );
}

export function deleteWorkstreamItem(
  workstreamId: string,
  itemId: string,
): Promise<DockyardApiResult<{ readonly ok: true; readonly workstream: WorkstreamSummary }>> {
  return fetchMultiplayerJson(
    `/api/dockyard/workstreams/${encodeURIComponent(workstreamId)}/items/${encodeURIComponent(itemId)}`,
    {
      method: "DELETE",
    },
  );
}

export function linkWorkstreamThread(
  workstreamId: string,
  input: {
    readonly threadId: string;
    readonly environmentId?: string | null | undefined;
    readonly title?: string | null | undefined;
    readonly branch?: string | null | undefined;
    readonly shareWithWorkstream?: boolean | undefined;
  },
): Promise<
  DockyardApiResult<{
    readonly threads: ReadonlyArray<WorkstreamLinkedThread>;
    readonly workstream: WorkstreamSummary;
  }>
> {
  return fetchMultiplayerJson(
    `/api/dockyard/workstreams/${encodeURIComponent(workstreamId)}/threads`,
    {
      method: "POST",
      body: JSON.stringify(input),
    },
  );
}

export function unlinkWorkstreamThread(
  workstreamId: string,
  threadId: string,
): Promise<
  DockyardApiResult<{
    readonly threads: ReadonlyArray<WorkstreamLinkedThread>;
    readonly workstream: WorkstreamSummary;
  }>
> {
  return fetchMultiplayerJson(
    `/api/dockyard/workstreams/${encodeURIComponent(workstreamId)}/threads/${encodeURIComponent(threadId)}`,
    {
      method: "DELETE",
    },
  );
}

export function getThreadAccess(
  threadId: string,
): Promise<DockyardApiResult<{ readonly access: ThreadAccessSummary }>> {
  return fetchMultiplayerJson(`/api/dockyard/threads/${encodeURIComponent(threadId)}/access`);
}

export function updateThreadAccess(
  threadId: string,
  input: {
    readonly accessMode?: ThreadAccessMode | undefined;
    readonly environmentId?: string | null | undefined;
    readonly title?: string | null | undefined;
    readonly collaboratorUserIds?: ReadonlyArray<string> | undefined;
    readonly collaboratorTeamIds?: ReadonlyArray<string> | undefined;
    readonly addCollaboratorUserIds?: ReadonlyArray<string> | undefined;
    readonly removeCollaboratorUserIds?: ReadonlyArray<string> | undefined;
    readonly addCollaboratorTeamIds?: ReadonlyArray<string> | undefined;
    readonly removeCollaboratorTeamIds?: ReadonlyArray<string> | undefined;
  },
): Promise<DockyardApiResult<{ readonly access: ThreadAccessSummary }>> {
  return fetchMultiplayerJson(`/api/dockyard/threads/${encodeURIComponent(threadId)}/access`, {
    method: "PUT",
    body: JSON.stringify(input),
  });
}

export function listAccessRequests(): Promise<
  DockyardApiResult<{ readonly requests: ReadonlyArray<OrgThreadAccessRequest> }>
> {
  return fetchMultiplayerJson("/api/dockyard/access-requests");
}

export function requestThreadAccess(
  threadId: string,
  input: {
    readonly environmentId?: string | null | undefined;
    readonly requestedRole?: ThreadAccessRequestedRole | undefined;
  } = {},
): Promise<DockyardApiResult<{ readonly request: OrgThreadAccessRequest }>> {
  return fetchMultiplayerJson(
    `/api/dockyard/threads/${encodeURIComponent(threadId)}/access-request`,
    {
      method: "POST",
      body: JSON.stringify(input),
    },
  );
}

export function respondAccessRequest(
  requestId: string,
  input: { readonly decision: "approve" | "decline" },
): Promise<
  DockyardApiResult<{
    readonly request: OrgThreadAccessRequest;
    readonly access?: ThreadAccessSummary;
  }>
> {
  return fetchMultiplayerJson(
    `/api/dockyard/access-requests/${encodeURIComponent(requestId)}/respond`,
    {
      method: "POST",
      body: JSON.stringify(input),
    },
  );
}

export function sendSharedThreadPrompt(
  threadId: string,
  input: {
    readonly text: string;
    readonly environmentId?: string | null | undefined;
  },
): Promise<
  DockyardApiResult<{
    readonly ok: true;
    readonly sequence: number;
    readonly messageId: string;
    readonly mentions?: RecordMentionsResult;
  }>
> {
  return fetchMultiplayerJson(`/api/dockyard/threads/${encodeURIComponent(threadId)}/prompt`, {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function listPromptSuggestions(): Promise<
  DockyardApiResult<{ readonly suggestions: ReadonlyArray<OrgThreadPromptSuggestion> }>
> {
  return fetchMultiplayerJson("/api/dockyard/prompt-suggestions");
}

export function listThreadPromptSuggestions(
  threadId: string,
): Promise<DockyardApiResult<{ readonly suggestions: ReadonlyArray<OrgThreadPromptSuggestion> }>> {
  return fetchMultiplayerJson(`/api/dockyard/threads/${encodeURIComponent(threadId)}/suggestions`);
}

export function createThreadPromptSuggestion(
  threadId: string,
  input: {
    readonly text: string;
    readonly environmentId?: string | null | undefined;
    readonly threadTitle?: string | null | undefined;
  },
): Promise<
  DockyardApiResult<{
    readonly suggestion: OrgThreadPromptSuggestion;
    readonly mentions?: RecordMentionsResult;
  }>
> {
  return fetchMultiplayerJson(`/api/dockyard/threads/${encodeURIComponent(threadId)}/suggestions`, {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function resolveThreadPromptSuggestion(
  threadId: string,
  suggestionId: string,
  input: { readonly action: "sent" | "dismissed" },
): Promise<DockyardApiResult<{ readonly suggestion: OrgThreadPromptSuggestion }>> {
  return fetchMultiplayerJson(
    `/api/dockyard/threads/${encodeURIComponent(threadId)}/suggestions/${encodeURIComponent(suggestionId)}/resolve`,
    {
      method: "POST",
      body: JSON.stringify(input),
    },
  );
}

export function listMentions(): Promise<
  DockyardApiResult<{
    readonly mentions: ReadonlyArray<OrgMentionNotification>;
    readonly unreadCount: number;
  }>
> {
  return fetchMultiplayerJson("/api/dockyard/mentions");
}

export function createMentions(input: {
  readonly targetKind: "thread" | "workstream";
  readonly threadId?: string | null | undefined;
  readonly environmentId?: string | null | undefined;
  readonly workstreamId?: string | null | undefined;
  readonly workstreamItemId?: string | null | undefined;
  readonly targetTitle?: string | null | undefined;
  readonly text: string;
  readonly respectThreadAccess?: boolean | undefined;
  readonly addParticipantUserIds?: ReadonlyArray<string> | undefined;
  readonly addParticipantTeamIds?: ReadonlyArray<string> | undefined;
}): Promise<DockyardApiResult<RecordMentionsResult>> {
  return fetchMultiplayerJson("/api/dockyard/mentions", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function markMentionsRead(input: {
  readonly mentionId?: string | undefined;
  readonly mentionIds?: ReadonlyArray<string> | undefined;
  readonly all?: boolean | undefined;
  readonly threadId?: string | undefined;
  readonly workstreamId?: string | undefined;
}): Promise<DockyardApiResult<{ readonly ok: true; readonly unreadCount: number }>> {
  return fetchMultiplayerJson("/api/dockyard/mentions/read", {
    method: "POST",
    body: JSON.stringify(input),
  });
}
