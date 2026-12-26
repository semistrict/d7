import type { WorkstreamThreadReport } from "@t3tools/contracts/workstreams";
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

export interface WorkstreamSummary {
  readonly id: string;
  readonly orgId?: string;
  readonly title: string;
  readonly goal: string;
  readonly status: WorkstreamStatus;
  readonly template?: WorkstreamTemplate;
  readonly teamId: string | null;
  readonly teamSlug: string | null;
  readonly projectRepos?: ReadonlyArray<string>;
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
      readonly pickupTasks?: ReadonlyArray<OrgPickupableTask>;
      readonly pendingTaskSuggestions?: ReadonlyArray<OrgPickupableTask>;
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
      readonly type: "workstream.threads.updated";
      readonly workstreamId: string;
      readonly threads: ReadonlyArray<WorkstreamLinkedThread>;
      readonly workstream: WorkstreamSummary;
    }
  | {
      readonly type: "workstream.thread.updated";
      readonly workstreamId: string;
      readonly thread: WorkstreamLinkedThread;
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
      readonly type: "task.suggested";
      readonly task: OrgPickupableTask;
    }
  | {
      readonly type: "task.suggestion.removed";
      readonly workstreamId: string;
      readonly itemId: string;
    }
  | {
      readonly type: "task.updated";
      readonly task: OrgPickupableTask;
    }
  | {
      readonly type: "task.deleted";
      readonly workstreamId: string;
      readonly itemId: string;
    }
  | {
      readonly type: "task.due";
      readonly task: OrgPickupableTask;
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
  readonly projectRepos?: ReadonlyArray<string> | undefined;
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
    readonly projectRepos?: ReadonlyArray<string> | undefined;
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

/** What a fork of a teammate's thread starts from: its synced history and its repository. */
export function getThreadForkSource(
  threadId: string,
  environmentId: string,
): Promise<DockyardApiResult<{ readonly repository: string | null; readonly snapshot: unknown }>> {
  return fetchMultiplayerJson(
    `/api/dockyard/threads/${encodeURIComponent(threadId)}/fork-source?environmentId=${encodeURIComponent(environmentId)}`,
  );
}

export function deleteWorkstream(
  workstreamId: string,
): Promise<DockyardApiResult<{ readonly ok: true }>> {
  return fetchMultiplayerJson(`/api/dockyard/workstreams/${encodeURIComponent(workstreamId)}`, {
    method: "DELETE",
  });
}

/** Moves everything the others hold into the first, and deletes them. */
export function mergeWorkstreams(
  intoWorkstreamId: string,
  workstreamIds: ReadonlyArray<string>,
): Promise<DockyardApiResult<WorkstreamDetail>> {
  return fetchMultiplayerJson(
    `/api/dockyard/workstreams/${encodeURIComponent(intoWorkstreamId)}/merge`,
    { method: "POST", body: JSON.stringify({ workstreamIds }) },
  );
}

export function createWorkstreamItem(
  workstreamId: string,
  input: {
    readonly kind: WorkstreamItemKind;
    readonly title: string;
    readonly body?: string | undefined;
    readonly status?: WorkstreamItemStatus | undefined;
    readonly prompt?: string | null | undefined;
    readonly schedule?: WorkstreamTaskScheduleInput | null | undefined;
    readonly autoFileAfterMs?: number | null | undefined;
    readonly provenance?: WorkstreamTaskProvenance | null | undefined;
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
    readonly prompt?: string | null | undefined;
    readonly schedule?: WorkstreamTaskScheduleInput | null | undefined;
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
    /** The thread's machine is off; the prompt is delivered when it returns. */
    readonly waiting: boolean;
    readonly mentions?: RecordMentionsResult;
  }>
> {
  return fetchMultiplayerJson(`/api/dockyard/threads/${encodeURIComponent(threadId)}/prompt`, {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function cancelWaitingPrompt(
  threadId: string,
  input: { readonly promptId: string; readonly environmentId: string },
): Promise<DockyardApiResult<{ readonly ok: true }>> {
  return fetchMultiplayerJson(
    `/api/dockyard/threads/${encodeURIComponent(threadId)}/prompt/${encodeURIComponent(input.promptId)}?environmentId=${encodeURIComponent(input.environmentId)}`,
    { method: "DELETE" },
  );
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

export function listOrgTasks(): Promise<
  DockyardApiResult<{
    readonly tasks: ReadonlyArray<OrgPickupableTask>;
    readonly pendingSuggestions: ReadonlyArray<OrgPickupableTask>;
  }>
> {
  return fetchMultiplayerJson("/api/dockyard/tasks");
}

export function suggestOrgTask(input: {
  readonly workstreamId?: string | null | undefined;
  readonly workstreamTitle?: string | null | undefined;
  readonly title: string;
  readonly body?: string | undefined;
  readonly prompt?: string | null | undefined;
  readonly autoFileAfterMs?: number | null | undefined;
  readonly schedule?: WorkstreamTaskScheduleInput | null | undefined;
  readonly provenance?: WorkstreamTaskProvenance | null | undefined;
}): Promise<
  DockyardApiResult<{
    readonly task: OrgPickupableTask;
    readonly item: WorkstreamItemRecord;
    readonly workstream: WorkstreamSummary;
  }>
> {
  return fetchMultiplayerJson("/api/dockyard/tasks/suggest", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function holdPendingTaskSuggestion(
  workstreamId: string,
  itemId: string,
  input: {
    readonly paused: boolean;
    readonly resumeAfterMs?: number | undefined;
  },
): Promise<
  DockyardApiResult<{
    readonly task: OrgPickupableTask;
    readonly item: WorkstreamItemRecord;
  }>
> {
  return fetchMultiplayerJson(
    `/api/dockyard/workstreams/${encodeURIComponent(workstreamId)}/items/${encodeURIComponent(itemId)}/hold`,
    {
      method: "POST",
      body: JSON.stringify(input),
    },
  );
}

export function filePendingTaskSuggestion(
  workstreamId: string,
  itemId: string,
  body?: {
    readonly title?: string | undefined;
    readonly body?: string | undefined;
    readonly prompt?: string | null | undefined;
    readonly schedule?: WorkstreamTaskScheduleInput | null | undefined;
  },
): Promise<
  DockyardApiResult<{
    readonly task: OrgPickupableTask;
    readonly item: WorkstreamItemRecord;
    readonly workstream: WorkstreamSummary;
  }>
> {
  return fetchMultiplayerJson(
    `/api/dockyard/workstreams/${encodeURIComponent(workstreamId)}/items/${encodeURIComponent(itemId)}/file`,
    {
      method: "POST",
      body: JSON.stringify(body ?? {}),
    },
  );
}

export type ClaimWorkstreamTaskResult =
  | {
      readonly ok: true;
      readonly data: {
        readonly task: OrgPickupableTask;
        readonly item: WorkstreamItemRecord;
        readonly workstream: WorkstreamSummary;
      };
    }
  | {
      readonly ok: false;
      readonly error: string;
      readonly status?: number;
      readonly conflict?: true;
      readonly claim?: WorkstreamTaskClaim | null;
    };

export async function claimWorkstreamTask(
  workstreamId: string,
  itemId: string,
  body?: {
    readonly linkedThreadId?: string | null | undefined;
    readonly linkedEnvironmentId?: string | null | undefined;
    readonly ttlMs?: number | null | undefined;
  },
): Promise<ClaimWorkstreamTaskResult> {
  try {
    const res = await fetch(
      `/api/dockyard/workstreams/${encodeURIComponent(workstreamId)}/items/${encodeURIComponent(itemId)}/claim`,
      {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body ?? {}),
      },
    );
    const contentType = res.headers.get("content-type") ?? "";
    if (!contentType.includes("application/json")) {
      return {
        ok: false,
        error: `HTTP ${res.status}`,
        status: res.status,
        ...(res.status === 409 ? { conflict: true as const } : {}),
      };
    }
    const payload = (await res.json()) as {
      readonly task?: OrgPickupableTask;
      readonly item?: WorkstreamItemRecord;
      readonly workstream?: WorkstreamSummary;
      readonly error?: string;
      readonly claim?: WorkstreamTaskClaim | null;
      readonly claimedBy?: WorkstreamTaskClaim | null;
    };
    if (!res.ok) {
      if (res.status === 409) {
        return {
          ok: false,
          error: payload.error ?? (await getMessages())(msg("Task is already claimed")),
          status: 409,
          conflict: true,
          claim: payload.claim ?? payload.claimedBy ?? null,
        };
      }
      return {
        ok: false,
        error: payload.error ?? `HTTP ${res.status}`,
        status: res.status,
      };
    }
    return {
      ok: true,
      data: {
        task: payload.task!,
        item: payload.item!,
        workstream: payload.workstream!,
      },
    };
  } catch (err) {
    return {
      ok: false,
      error:
        err instanceof Error ? err.message : (await getMessages())(msg("Network request failed")),
    };
  }
}

export function releaseWorkstreamTask(
  workstreamId: string,
  itemId: string,
): Promise<
  DockyardApiResult<{
    readonly task: OrgPickupableTask;
    readonly item: WorkstreamItemRecord;
    readonly workstream: WorkstreamSummary;
  }>
> {
  return fetchMultiplayerJson(
    `/api/dockyard/workstreams/${encodeURIComponent(workstreamId)}/items/${encodeURIComponent(itemId)}/release`,
    {
      method: "POST",
      body: JSON.stringify({}),
    },
  );
}

export function snoozeWorkstreamTask(
  workstreamId: string,
  itemId: string,
  input: { readonly untilMs: number },
): Promise<
  DockyardApiResult<{
    readonly task: OrgPickupableTask;
    readonly item: WorkstreamItemRecord;
    readonly workstream: WorkstreamSummary;
  }>
> {
  return fetchMultiplayerJson(
    `/api/dockyard/workstreams/${encodeURIComponent(workstreamId)}/items/${encodeURIComponent(itemId)}/snooze`,
    {
      method: "POST",
      body: JSON.stringify(input),
    },
  );
}

export function pauseWorkstreamTask(
  workstreamId: string,
  itemId: string,
  input: { readonly paused: boolean },
): Promise<
  DockyardApiResult<{
    readonly task: OrgPickupableTask;
    readonly item: WorkstreamItemRecord;
    readonly workstream: WorkstreamSummary;
  }>
> {
  return fetchMultiplayerJson(
    `/api/dockyard/workstreams/${encodeURIComponent(workstreamId)}/items/${encodeURIComponent(itemId)}/pause`,
    {
      method: "POST",
      body: JSON.stringify(input),
    },
  );
}

export function completeWorkstreamTask(
  workstreamId: string,
  itemId: string,
  input?: { readonly outcomeSummary?: string | null | undefined },
): Promise<
  DockyardApiResult<{
    readonly item: WorkstreamItemRecord;
    readonly workstream: WorkstreamSummary;
    readonly activatedTasks: ReadonlyArray<WorkstreamItemRecord>;
    readonly task?: OrgPickupableTask;
  }>
> {
  return fetchMultiplayerJson(
    `/api/dockyard/workstreams/${encodeURIComponent(workstreamId)}/items/${encodeURIComponent(itemId)}/complete`,
    {
      method: "POST",
      body: JSON.stringify(input ?? {}),
    },
  );
}
