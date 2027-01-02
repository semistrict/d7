import type { TaskLinkInput } from "@t3tools/contracts/workstreams";
import type {
  CloudMemory,
  CloudMemoryCreateInput,
  CloudMemoryImportEntry,
  CloudMemoryRevision,
  CloudMemoryScope,
  CloudMemoryUpdatePatch,
} from "@t3tools/contracts/cloudMemories";
import type {
  CloudProject,
  CloudProjectCheckoutBindInput,
  CloudProjectCreateInput,
  CloudProjectUpdatePatch,
} from "@t3tools/contracts/cloudProjects";
import type {
  CloudFindingDecision,
  CloudFindingQuickAction,
  CloudReview,
  CloudReviewDefaultReviewer,
  CloudReviewDetail,
  CloudReviewState,
  CloudReviewSubmissionVerdict,
} from "@t3tools/contracts/cloudReviews";
import type { ProjectIconOverride } from "@t3tools/contracts/project";
import type {
  WorkstreamStatus,
  WorkstreamTemplate,
  WorkstreamItemKind,
  WorkstreamItemStatus,
  WorkstreamTaskPriority,
  ThreadAccessMode,
  ThreadAccessRole,
  WorkstreamTaskProvenance,
  WorkstreamTaskScheduleInput,
  WorkstreamTaskClaim,
  WorkstreamSummary,
  WorkstreamCoordinatorHandoff,
  WorkstreamCoordinatorModelSelection,
  WorkstreamItemRecord,
  OrgPickupableTask,
  WorkstreamLinkedThread,
  WorkstreamDetail,
  WorkstreamPersistentAgentInput,
  WorkstreamThreadDefaults,
} from "@t3tools/client-runtime/workstreams";
import { getMessages, msg } from "gt-react";
import type { DockyardApiResult } from "~/lib/dockyardApi";
import { fetchDockyard } from "~/lib/dockyardTransport";

export type {
  CloudMemory,
  CloudMemoryCreateInput,
  CloudMemoryImportEntry,
  CloudMemoryRevision,
  CloudMemoryScope,
  CloudMemoryUpdatePatch,
} from "@t3tools/contracts/cloudMemories";
export type {
  CloudProject,
  CloudProjectCheckout,
  CloudProjectCheckoutBindInput,
  CloudProjectCreateInput,
  CloudProjectUpdatePatch,
} from "@t3tools/contracts/cloudProjects";
export {
  DEFAULT_THREAD_ACCESS_MODE,
  type WorkstreamStatus,
  type WorkstreamTemplate,
  type WorkstreamItemKind,
  type WorkstreamTaskStatus,
  type WorkstreamTaskPriority,
  type WorkstreamTaskPriorityFilter,
  type WorkstreamCheckStatus,
  type WorkstreamItemStatus,
  type ThreadAccessMode,
  type ThreadAccessRole,
  type WorkstreamTaskFilingState,
  type WorkstreamTaskTriggerKind,
  type WorkstreamTaskGateMode,
  type WorkstreamTaskScheduleState,
  type WorkstreamTaskCheckoutSnapshot,
  type WorkstreamTaskProvenance,
  type WorkstreamTaskSchedule,
  type WorkstreamTaskScheduleInput,
  type WorkstreamTaskClaim,
  type MultiplayerAuthor,
  type WorkstreamSummary,
  type WorkstreamCoordinatorHandoff,
  type WorkstreamCoordinatorModelOption,
  type WorkstreamCoordinatorModelSelection,
  type WorkstreamItemRecord,
  type OrgPickupableTask,
  type WorkstreamLinkedThread,
  type WorkstreamDetail,
  type WorkstreamThreadDefaults,
  type WorkstreamThreadDefaultsModelSelection,
  type WorkstreamThreadEnvMode,
  type WorkstreamThreadRuntimeMode,
} from "@t3tools/client-runtime/workstreams";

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
  readonly projectId?: string | null;
  readonly cloudProjectId?: string | null;
  readonly projectTitle?: string | null;
  readonly projectRepoKey?: string | null;
  readonly projectIcon?: ProjectIconOverride | null;
  readonly projectFaviconDataUrl?: string | null;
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
      readonly workstreamThreadIds?: Readonly<Record<string, ReadonlyArray<string>>>;
      readonly projects?: ReadonlyArray<CloudProject>;
      readonly memories?: ReadonlyArray<CloudMemory>;
      readonly reviews?: ReadonlyArray<CloudReview>;
      readonly machineStatuses?: ReadonlyArray<OrgMachineStatus>;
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
      readonly type: "machine.status";
      readonly machine: OrgMachineStatus;
    }
  | {
      readonly type: "machine.removed";
      readonly machineId: string;
      readonly ownerUserId: string;
      readonly environmentId: string | null;
    }
  | {
      readonly type: "project.upserted";
      readonly project: CloudProject;
    }
  | {
      readonly type: "project.deleted";
      readonly projectId: string;
    }
  | {
      readonly type: "memory.upserted";
      readonly memory: CloudMemory;
    }
  | {
      readonly type: "memory.deleted";
      readonly memoryId: string;
    }
  | {
      readonly type: "review.upserted";
      readonly review: CloudReview;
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
    const res = await fetchDockyard(input, { ...init, headers });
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

/** Asks for the state of each thread in the answer. Only the pages that show it do. */
const WITH_OVERVIEWS = "overviews=1";

export function listWorkstreams(options?: {
  readonly teamSlug?: string | null | undefined;
}): Promise<DockyardApiResult<{ readonly workstreams: ReadonlyArray<WorkstreamSummary> }>> {
  const query = options?.teamSlug ? `?teamSlug=${encodeURIComponent(options.teamSlug)}` : "";
  return fetchMultiplayerJson(`/api/dockyard/workstreams${query}`);
}

export function listOrgMachineStatuses(): Promise<
  DockyardApiResult<{ readonly machines: ReadonlyArray<OrgMachineStatus> }>
> {
  return fetchMultiplayerJson("/api/dockyard/machines/status");
}

export function createWorkstream(input: {
  readonly title: string;
  readonly goal?: string | undefined;
  readonly template?: WorkstreamTemplate | undefined;
  readonly teamId?: string | null | undefined;
  readonly teamSlug?: string | null | undefined;
  readonly projectRepos?: ReadonlyArray<string> | undefined;
  readonly threadDefaults?: WorkstreamThreadDefaults | null | undefined;
  readonly coordinatorModelSelection?: WorkstreamCoordinatorModelSelection | null | undefined;
  readonly persistentAgent?: WorkstreamPersistentAgentInput | undefined;
}): Promise<DockyardApiResult<{ readonly workstream: WorkstreamSummary }>> {
  return fetchMultiplayerJson("/api/dockyard/workstreams", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function syncWorkstreams(ids: readonly string[]) {
  const query = new URLSearchParams({ include: "details" });
  for (const id of ids) query.append("id", id);
  return fetchMultiplayerJson<{ readonly details: readonly (WorkstreamDetail | null)[] }>(
    `/api/dockyard/workstreams?${query}&${WITH_OVERVIEWS}`,
  );
}

export function getWorkstreamDetail(
  workstreamId: string,
): Promise<DockyardApiResult<WorkstreamDetail>> {
  return fetchMultiplayerJson(
    `/api/dockyard/workstreams/${encodeURIComponent(workstreamId)}?${WITH_OVERVIEWS}`,
  );
}

export function closeWorkstream(workstreamId: string): Promise<
  DockyardApiResult<{
    readonly workstream: WorkstreamSummary;
    readonly settledThreadIds: ReadonlyArray<string>;
    readonly unsettledThreads: ReadonlyArray<{
      readonly threadId: string;
      readonly environmentId: string | null;
      readonly reason: string;
    }>;
    readonly threadsToSettle: ReadonlyArray<{
      readonly threadId: string;
      readonly environmentId: string | null;
    }>;
  }>
> {
  return fetchMultiplayerJson(
    `/api/dockyard/workstreams/${encodeURIComponent(workstreamId)}/close`,
    {
      method: "POST",
    },
  );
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
    readonly threadDefaults?: WorkstreamThreadDefaults | null | undefined;
    readonly coordinatorModelSelection?: WorkstreamCoordinatorModelSelection | null | undefined;
    readonly persistentAgent?: WorkstreamPersistentAgentInput | null | undefined;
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
    `/api/dockyard/workstreams/${encodeURIComponent(intoWorkstreamId)}/merge?${WITH_OVERVIEWS}`,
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
    readonly priority?: WorkstreamTaskPriority | null | undefined;
    readonly tags?: ReadonlyArray<string> | undefined;
    readonly projectRepos?: ReadonlyArray<string> | undefined;
    readonly prompt?: string | null | undefined;
    readonly schedule?: WorkstreamTaskScheduleInput | null | undefined;
    readonly autoFileAfterMs?: number | null | undefined;
    readonly provenance?: WorkstreamTaskProvenance | null | undefined;
  },
  options?: { readonly environmentId?: string | null | undefined },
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
      ...(options?.environmentId
        ? { headers: { "X-D7-Environment-Id": options.environmentId } }
        : {}),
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
    readonly priority?: WorkstreamTaskPriority | null | undefined;
    readonly tags?: ReadonlyArray<string> | undefined;
    readonly projectRepos?: ReadonlyArray<string> | undefined;
    readonly prompt?: string | null | undefined;
    readonly schedule?: WorkstreamTaskScheduleInput | null | undefined;
  },
  options?: { readonly environmentId?: string | null | undefined },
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
      ...(options?.environmentId
        ? { headers: { "X-D7-Environment-Id": options.environmentId } }
        : {}),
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

export function setTaskLink(input: TaskLinkInput) {
  return fetchMultiplayerJson<{
    updates: readonly { workstream: WorkstreamSummary; item: WorkstreamItemRecord }[];
  }>("/api/dockyard/tasks/link", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function reorderWorkstreamTasks(
  workstreamId: string,
  input: {
    readonly taskIds: ReadonlyArray<string>;
    readonly beforeTaskId?: string | undefined;
    readonly afterTaskId?: string | undefined;
    readonly position?: "top" | "bottom" | undefined;
  },
): Promise<
  DockyardApiResult<{
    readonly workstream: WorkstreamSummary;
    readonly taskIds: ReadonlyArray<string>;
    readonly itemOrders: ReadonlyArray<{ readonly id: string; readonly sortOrder: number }>;
    readonly updatedAt?: number;
  }>
> {
  return fetchMultiplayerJson(
    `/api/dockyard/workstreams/${encodeURIComponent(workstreamId)}/tasks/reorder`,
    {
      method: "POST",
      body: JSON.stringify(input),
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
    readonly accessMode?: ThreadAccessMode | undefined;
  },
): Promise<
  DockyardApiResult<{
    readonly threads: ReadonlyArray<WorkstreamLinkedThread>;
    readonly workstream: WorkstreamSummary;
  }>
> {
  return fetchMultiplayerJson(
    `/api/dockyard/workstreams/${encodeURIComponent(workstreamId)}/threads?${WITH_OVERVIEWS}`,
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
    `/api/dockyard/workstreams/${encodeURIComponent(workstreamId)}/threads/${encodeURIComponent(threadId)}?${WITH_OVERVIEWS}`,
    {
      method: "DELETE",
    },
  );
}

export function setWorkstreamCoordinator(
  workstreamId: string,
  input: {
    readonly threadId: string;
    readonly environmentId?: string | null | undefined;
    readonly title?: string | null | undefined;
    readonly branch?: string | null | undefined;
    readonly avatarSeed?: string | null | undefined;
    readonly modelSelection?: WorkstreamCoordinatorModelSelection | null | undefined;
  },
): Promise<
  DockyardApiResult<{
    readonly threads: ReadonlyArray<WorkstreamLinkedThread>;
    readonly coordinatorThread?: WorkstreamLinkedThread | null;
    readonly workstream: WorkstreamSummary;
    readonly previousThreadId: string | null;
    readonly handoff?: WorkstreamCoordinatorHandoff | null;
  }>
> {
  return fetchMultiplayerJson(
    `/api/dockyard/workstreams/${encodeURIComponent(workstreamId)}/coordinator?${WITH_OVERVIEWS}`,
    {
      method: "PUT",
      body: JSON.stringify(input),
    },
  );
}

export function clearWorkstreamCoordinator(workstreamId: string): Promise<
  DockyardApiResult<{
    readonly threads: ReadonlyArray<WorkstreamLinkedThread>;
    readonly coordinatorThread?: WorkstreamLinkedThread | null;
    readonly workstream: WorkstreamSummary;
    readonly previousThreadId: string | null;
    readonly handoff?: WorkstreamCoordinatorHandoff | null;
  }>
> {
  return fetchMultiplayerJson(
    `/api/dockyard/workstreams/${encodeURIComponent(workstreamId)}/coordinator?${WITH_OVERVIEWS}`,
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
    readonly projectId?: string | null | undefined;
    readonly projectTitle?: string | null | undefined;
    readonly projectRepoKey?: string | null | undefined;
    readonly projectIcon?: ProjectIconOverride | null | undefined;
    readonly projectFaviconDataUrl?: string | null | undefined;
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
  readonly workstreamId: string;
  readonly title: string;
  readonly body?: string | undefined;
  readonly priority?: WorkstreamTaskPriority | null | undefined;
  readonly tags?: ReadonlyArray<string> | undefined;
  readonly projectRepos?: ReadonlyArray<string> | undefined;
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

export type FilePendingTaskSuggestionResult =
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
      readonly autoFileAt?: number | null;
      readonly serverNow?: number;
    };

export async function filePendingTaskSuggestion(
  workstreamId: string,
  itemId: string,
  body?: {
    readonly title?: string | undefined;
    readonly body?: string | undefined;
    readonly prompt?: string | null | undefined;
    readonly schedule?: WorkstreamTaskScheduleInput | null | undefined;
    readonly autoFile?: boolean | undefined;
  },
): Promise<FilePendingTaskSuggestionResult> {
  try {
    const res = await fetchDockyard(
      `/api/dockyard/workstreams/${encodeURIComponent(workstreamId)}/items/${encodeURIComponent(itemId)}/file`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body ?? {}),
      },
    );
    const contentType = res.headers.get("content-type") ?? "";
    if (!contentType.includes("application/json")) {
      return { ok: false, error: `HTTP ${res.status}`, status: res.status };
    }
    const payload = (await res.json()) as {
      readonly task?: OrgPickupableTask;
      readonly item?: WorkstreamItemRecord;
      readonly workstream?: WorkstreamSummary;
      readonly error?: string;
      readonly autoFileAt?: number | null;
      readonly serverNow?: number;
    };
    if (!res.ok) {
      return {
        ok: false,
        error: payload.error ?? `HTTP ${res.status}`,
        status: res.status,
        ...(payload.autoFileAt !== undefined ? { autoFileAt: payload.autoFileAt } : {}),
        ...(typeof payload.serverNow === "number" && Number.isFinite(payload.serverNow)
          ? { serverNow: payload.serverNow }
          : {}),
      };
    }
    if (!payload.task || !payload.item || !payload.workstream) {
      return { ok: false, error: `HTTP ${res.status}`, status: res.status };
    }
    return {
      ok: true,
      data: {
        task: payload.task,
        item: payload.item,
        workstream: payload.workstream,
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
    const res = await fetchDockyard(
      `/api/dockyard/workstreams/${encodeURIComponent(workstreamId)}/items/${encodeURIComponent(itemId)}/claim`,
      {
        method: "POST",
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

export function listCloudProjects(options?: {
  readonly includeArchived?: boolean;
  readonly sinceRevision?: number;
}): Promise<DockyardApiResult<{ readonly projects: ReadonlyArray<CloudProject> }>> {
  const params = new URLSearchParams();
  if (options?.includeArchived) params.set("includeArchived", "1");
  if (options?.sinceRevision !== undefined) {
    params.set("sinceRevision", String(options.sinceRevision));
  }
  const query = params.toString();
  return fetchMultiplayerJson(`/api/dockyard/projects${query ? `?${query}` : ""}`);
}

export function createCloudProject(
  input: CloudProjectCreateInput,
): Promise<DockyardApiResult<{ readonly project: CloudProject; readonly created: boolean }>> {
  return fetchMultiplayerJson("/api/dockyard/projects", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function updateCloudProject(
  projectId: string,
  patch: CloudProjectUpdatePatch,
): Promise<DockyardApiResult<{ readonly project: CloudProject }>> {
  return fetchMultiplayerJson(`/api/dockyard/projects/${encodeURIComponent(projectId)}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

export function bindCloudProjectCheckout(
  projectId: string,
  input: CloudProjectCheckoutBindInput,
): Promise<
  DockyardApiResult<{
    readonly project: CloudProject;
    readonly previousProject: CloudProject | null;
  }>
> {
  return fetchMultiplayerJson(`/api/dockyard/projects/${encodeURIComponent(projectId)}/checkouts`, {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function unbindCloudProjectCheckout(
  projectId: string,
  input: { readonly environmentId: string; readonly localProjectId: string },
): Promise<DockyardApiResult<{ readonly project: CloudProject }>> {
  return fetchMultiplayerJson(`/api/dockyard/projects/${encodeURIComponent(projectId)}/checkouts`, {
    method: "DELETE",
    body: JSON.stringify(input),
  });
}

export function listCloudMemories(options?: {
  readonly scope?: CloudMemoryScope;
  readonly projectId?: string;
  readonly targetUserId?: string;
  readonly query?: string;
  readonly includeArchived?: boolean;
  readonly sinceRevision?: number;
}): Promise<DockyardApiResult<{ readonly memories: ReadonlyArray<CloudMemory> }>> {
  const params = new URLSearchParams();
  if (options?.scope) params.set("scope", options.scope);
  if (options?.projectId) params.set("projectId", options.projectId);
  if (options?.targetUserId) params.set("targetUserId", options.targetUserId);
  if (options?.query) params.set("q", options.query);
  if (options?.includeArchived) params.set("includeArchived", "1");
  if (options?.sinceRevision !== undefined) {
    params.set("sinceRevision", String(options.sinceRevision));
  }
  const query = params.toString();
  return fetchMultiplayerJson(`/api/dockyard/memories${query ? `?${query}` : ""}`);
}

export function getCloudMemoryDetail(memoryId: string): Promise<
  DockyardApiResult<{
    readonly memory: CloudMemory;
    readonly revisions: ReadonlyArray<CloudMemoryRevision>;
  }>
> {
  return fetchMultiplayerJson(`/api/dockyard/memories/${encodeURIComponent(memoryId)}`);
}

export function createCloudMemory(
  input: CloudMemoryCreateInput,
): Promise<DockyardApiResult<{ readonly memory: CloudMemory }>> {
  return fetchMultiplayerJson("/api/dockyard/memories", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function updateCloudMemory(
  memoryId: string,
  patch: CloudMemoryUpdatePatch,
): Promise<DockyardApiResult<{ readonly memory: CloudMemory }>> {
  return fetchMultiplayerJson(`/api/dockyard/memories/${encodeURIComponent(memoryId)}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

export function archiveCloudMemory(
  memoryId: string,
  reason?: string,
): Promise<DockyardApiResult<{ readonly memory: CloudMemory }>> {
  return fetchMultiplayerJson(`/api/dockyard/memories/${encodeURIComponent(memoryId)}/archive`, {
    method: "POST",
    body: JSON.stringify(reason ? { reason } : {}),
  });
}

export function restoreCloudMemory(
  memoryId: string,
): Promise<DockyardApiResult<{ readonly memory: CloudMemory }>> {
  return fetchMultiplayerJson(`/api/dockyard/memories/${encodeURIComponent(memoryId)}/restore`, {
    method: "POST",
    body: JSON.stringify({}),
  });
}

export function deleteCloudMemory(
  memoryId: string,
): Promise<DockyardApiResult<{ readonly deleted: boolean; readonly memoryId: string }>> {
  return fetchMultiplayerJson(`/api/dockyard/memories/${encodeURIComponent(memoryId)}`, {
    method: "DELETE",
  });
}

export function importCloudMemories(entries: ReadonlyArray<CloudMemoryImportEntry>): Promise<
  DockyardApiResult<{
    readonly imported: ReadonlyArray<CloudMemory>;
    readonly skipped: number;
  }>
> {
  return fetchMultiplayerJson("/api/dockyard/memories/import", {
    method: "POST",
    body: JSON.stringify({ memories: entries }),
  });
}

export function listCloudReviews(options?: {
  readonly projectId?: string;
  readonly threadId?: string;
  readonly repo?: string;
  readonly branch?: string;
  readonly state?: CloudReviewState;
  readonly sinceRevision?: number;
  readonly limit?: number;
}): Promise<DockyardApiResult<{ readonly reviews: ReadonlyArray<CloudReview> }>> {
  const params = new URLSearchParams();
  if (options?.threadId) params.set("threadId", options.threadId);
  if (options?.repo) params.set("repo", options.repo);
  if (options?.branch) params.set("branch", options.branch);
  if (options?.state) params.set("state", options.state);
  if (options?.sinceRevision !== undefined && Number.isFinite(options.sinceRevision)) {
    params.set("sinceRevision", String(Math.floor(options.sinceRevision)));
  }
  if (options?.limit !== undefined && Number.isFinite(options.limit)) {
    params.set("limit", String(Math.trunc(options.limit)));
  }
  const query = params.toString();
  const basePath = options?.projectId
    ? `/api/dockyard/projects/${encodeURIComponent(options.projectId)}/reviews`
    : "/api/dockyard/reviews";
  return fetchMultiplayerJson(`${basePath}${query ? `?${query}` : ""}`);
}

export interface CloudReviewSettingsTarget {
  readonly projectId?: string | null | undefined;
  readonly localProjectId?: string | null | undefined;
  readonly repo?: string | null | undefined;
}

function normalizeReviewSettingsTarget(
  target?: string | null | CloudReviewSettingsTarget,
): CloudReviewSettingsTarget {
  if (!target) return {};
  return typeof target === "string" ? { projectId: target } : target;
}

export function getCloudReviewSettings(target?: string | null | CloudReviewSettingsTarget): Promise<
  DockyardApiResult<{
    readonly defaultReviewer: CloudReviewDefaultReviewer;
    readonly inherited?: boolean;
    readonly projectId?: string | null;
  }>
> {
  const { projectId, localProjectId, repo } = normalizeReviewSettingsTarget(target);
  if (projectId) {
    return fetchMultiplayerJson(
      `/api/dockyard/projects/${encodeURIComponent(projectId)}/reviews/settings`,
    );
  }
  const params = new URLSearchParams();
  if (localProjectId) params.set("localProjectId", localProjectId);
  if (repo) params.set("repo", repo);
  const query = params.toString();
  return fetchMultiplayerJson(`/api/dockyard/reviews/settings${query ? `?${query}` : ""}`);
}

export function updateCloudReviewSettings(
  defaultReviewer: CloudReviewDefaultReviewer | null,
  target?: string | null | CloudReviewSettingsTarget,
): Promise<
  DockyardApiResult<{
    readonly defaultReviewer: CloudReviewDefaultReviewer;
    readonly inherited?: boolean;
    readonly projectId?: string | null;
  }>
> {
  const { projectId, localProjectId, repo } = normalizeReviewSettingsTarget(target);
  if (projectId) {
    return fetchMultiplayerJson(
      `/api/dockyard/projects/${encodeURIComponent(projectId)}/reviews/settings`,
      {
        method: "PUT",
        body: JSON.stringify({ defaultReviewer }),
      },
    );
  }
  return fetchMultiplayerJson("/api/dockyard/reviews/settings", {
    method: "PUT",
    body: JSON.stringify({
      defaultReviewer,
      ...(localProjectId ? { localProjectId } : {}),
      ...(repo ? { repo } : {}),
    }),
  });
}

function withReviewOrgQuery(path: string, orgId?: string | null): string {
  const clean = orgId?.trim();
  if (!clean) return path;
  const separator = path.includes("?") ? "&" : "?";
  return `${path}${separator}orgId=${encodeURIComponent(clean)}`;
}

export function getCloudReviewDetail(
  reviewId: string,
  orgId?: string | null,
): Promise<DockyardApiResult<{ readonly review: CloudReviewDetail }>> {
  return fetchMultiplayerJson(
    withReviewOrgQuery(`/api/dockyard/reviews/${encodeURIComponent(reviewId)}`, orgId),
  );
}

export function triageCloudReview(
  reviewId: string,
  payload: {
    readonly findingIds: ReadonlyArray<number>;
    readonly decision?: CloudFindingDecision;
    readonly quickAction?: CloudFindingQuickAction;
    readonly reason?: string;
    readonly orgId?: string | null;
  },
): Promise<DockyardApiResult<{ readonly review: CloudReviewDetail }>> {
  const { orgId, ...rest } = payload;
  return fetchMultiplayerJson(
    withReviewOrgQuery(`/api/dockyard/reviews/${encodeURIComponent(reviewId)}/triage`, orgId),
    {
      method: "POST",
      body: JSON.stringify({ ...rest, actorKind: "user" }),
    },
  );
}

export function respondCloudReview(
  reviewId: string,
  payload: {
    readonly body: string;
    readonly findingId?: number;
    readonly orgId?: string | null;
  },
): Promise<DockyardApiResult<{ readonly review: CloudReviewDetail }>> {
  const { orgId, ...rest } = payload;
  return fetchMultiplayerJson(
    withReviewOrgQuery(`/api/dockyard/reviews/${encodeURIComponent(reviewId)}/responses`, orgId),
    {
      method: "POST",
      body: JSON.stringify({ ...rest, actorKind: "user" }),
    },
  );
}

export function submitCloudReview(
  reviewId: string,
  payload: {
    readonly verdict: CloudReviewSubmissionVerdict;
    readonly comment?: string;
    readonly orgId?: string | null;
  },
): Promise<DockyardApiResult<{ readonly review: CloudReviewDetail }>> {
  const { orgId, ...rest } = payload;
  return fetchMultiplayerJson(
    withReviewOrgQuery(`/api/dockyard/reviews/${encodeURIComponent(reviewId)}/submit`, orgId),
    {
      method: "POST",
      body: JSON.stringify({ ...rest, actorKind: "user" }),
    },
  );
}

export function lifecycleCloudReview(
  reviewId: string,
  payload: {
    readonly action: "close" | "reopen" | "cancel";
    readonly reason?: string;
    readonly orgId?: string | null;
  },
): Promise<DockyardApiResult<{ readonly review: CloudReviewDetail }>> {
  const { orgId, ...rest } = payload;
  return fetchMultiplayerJson(
    withReviewOrgQuery(`/api/dockyard/reviews/${encodeURIComponent(reviewId)}/lifecycle`, orgId),
    {
      method: "POST",
      body: JSON.stringify({ ...rest, actorKind: "user" }),
    },
  );
}
