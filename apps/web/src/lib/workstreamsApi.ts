import { msg } from "gt-react";
import { m } from "~/i18n/messages";
import type { DockyardApiResult } from "./dockyardApi";

export type WorkstreamStatus = "active" | "paused" | "completed" | "archived";
export type WorkstreamTemplate = "feature" | "migration" | "bug_sweep" | "research" | "custom";
export type WorkstreamItemKind = "task" | "check" | "note";
export type WorkstreamTaskStatus = "todo" | "in_progress" | "review" | "done";
export type WorkstreamCheckStatus = "pending" | "passing" | "failing";
export type WorkstreamTrackRole = "orchestrator" | "worker" | "validator" | "research";
export type ThreadAccessMode = "private" | "org_view" | "org_collaborate";
export type ThreadAccessRole = "owner" | "collaborate" | "view" | "none";

export interface ThreadAccessSummary {
  readonly threadId: string;
  readonly ownerUserId: string | null;
  readonly ownerDisplayName: string | null;
  readonly accessMode: ThreadAccessMode;
  readonly collaboratorUserIds: ReadonlyArray<string>;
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
  readonly accessMode?: ThreadAccessMode;
  readonly myRole?: ThreadAccessRole;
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

export interface WorkstreamsListResponse {
  readonly workstreams: ReadonlyArray<WorkstreamSummary>;
  readonly tracks: ReadonlyArray<WorkstreamTrackSummary>;
  readonly peers?: ReadonlyArray<OrgPresencePeer>;
  readonly threadAccess?: ReadonlyArray<ThreadAccessSummary>;
}

export interface CreateWorkstreamInput {
  readonly title: string;
  readonly goal?: string;
  readonly template?: WorkstreamTemplate;
  readonly projectId?: string | null;
  readonly defaultBranch?: string | null;
  readonly brief?: string;
  readonly initialTasks?: ReadonlyArray<{ readonly title: string; readonly body?: string }>;
  readonly initialChecks?: ReadonlyArray<{ readonly title: string; readonly body?: string }>;
}

export interface UpdateWorkstreamInput {
  readonly title?: string;
  readonly goal?: string;
  readonly status?: WorkstreamStatus;
  readonly projectId?: string | null;
  readonly defaultBranch?: string | null;
  readonly brief?: string;
}

export interface CreateWorkstreamItemInput {
  readonly kind: WorkstreamItemKind;
  readonly title: string;
  readonly body?: string;
  readonly status?: string;
  readonly threadId?: string | null;
  readonly assigneeUserId?: string | null;
  readonly evidence?: string | null;
}

export interface UpdateWorkstreamItemInput {
  readonly title?: string;
  readonly body?: string;
  readonly status?: string;
  readonly threadId?: string | null;
  readonly assigneeUserId?: string | null;
  readonly evidence?: string | null;
  readonly position?: number;
}

export interface CreateWorkstreamTrackInput {
  readonly title?: string;
  readonly prompt?: string;
  readonly projectId?: string | null;
  readonly branch?: string | null;
  readonly taskId?: string | null;
  readonly role?: WorkstreamTrackRole;
}

export interface CreateWorkstreamTrackResponse {
  readonly threadId: string;
  readonly environmentId?: string;
  readonly workstreamId: string;
  readonly title?: string;
  readonly branch?: string | null;
  readonly tracks: ReadonlyArray<WorkstreamTrackSummary>;
  readonly workstream?: WorkstreamSummary;
}

async function fetchWorkstreamJson<T>(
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
      error: err instanceof Error ? err.message : m(msg("Network request failed")),
    };
  }
}

export function listWorkstreams(): Promise<DockyardApiResult<WorkstreamsListResponse>> {
  return fetchWorkstreamJson("/api/dockyard/workstreams");
}

export function createWorkstream(
  input: CreateWorkstreamInput,
): Promise<DockyardApiResult<WorkstreamDetail>> {
  return fetchWorkstreamJson("/api/dockyard/workstreams", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function getWorkstreamDetail(id: string): Promise<DockyardApiResult<WorkstreamDetail>> {
  return fetchWorkstreamJson(`/api/dockyard/workstreams/${encodeURIComponent(id)}`);
}

export function updateWorkstream(
  id: string,
  input: UpdateWorkstreamInput,
): Promise<DockyardApiResult<{ readonly workstream: WorkstreamRecord }>> {
  return fetchWorkstreamJson(`/api/dockyard/workstreams/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify(input),
  });
}

export function deleteWorkstream(
  id: string,
): Promise<DockyardApiResult<{ readonly deleted: true; readonly workstreamId?: string }>> {
  return fetchWorkstreamJson(`/api/dockyard/workstreams/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}

export function createWorkstreamItem(
  workstreamId: string,
  input: CreateWorkstreamItemInput,
): Promise<DockyardApiResult<{ readonly item: WorkstreamItemRecord }>> {
  return fetchWorkstreamJson(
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
  input: UpdateWorkstreamItemInput,
): Promise<DockyardApiResult<{ readonly item: WorkstreamItemRecord }>> {
  return fetchWorkstreamJson(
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
): Promise<DockyardApiResult<{ readonly deleted: true; readonly id: string }>> {
  return fetchWorkstreamJson(
    `/api/dockyard/workstreams/${encodeURIComponent(workstreamId)}/items/${encodeURIComponent(itemId)}`,
    {
      method: "DELETE",
    },
  );
}

export function createWorkstreamTrack(
  workstreamId: string,
  input: CreateWorkstreamTrackInput,
): Promise<DockyardApiResult<CreateWorkstreamTrackResponse>> {
  return fetchWorkstreamJson(
    `/api/dockyard/workstreams/${encodeURIComponent(workstreamId)}/tracks`,
    {
      method: "POST",
      body: JSON.stringify(input),
    },
  );
}

export function linkThreadToWorkstream(
  workstreamId: string,
  threadId: string,
): Promise<
  DockyardApiResult<{
    readonly ok?: true;
    readonly workstreamId: string;
    readonly threadId: string;
    readonly tracks: ReadonlyArray<WorkstreamTrackSummary>;
    readonly workstream?: WorkstreamSummary;
  }>
> {
  return fetchWorkstreamJson(
    `/api/dockyard/workstreams/${encodeURIComponent(workstreamId)}/tracks/${encodeURIComponent(threadId)}/link`,
    {
      method: "POST",
    },
  );
}

export function unlinkWorkstreamTrack(
  workstreamId: string,
  threadId: string,
): Promise<
  DockyardApiResult<{
    readonly unlinked: true;
    readonly workstreamId: string;
    readonly threadId: string;
    readonly tracks: ReadonlyArray<WorkstreamTrackSummary>;
    readonly workstream?: WorkstreamSummary;
  }>
> {
  return fetchWorkstreamJson(
    `/api/dockyard/workstreams/${encodeURIComponent(workstreamId)}/tracks/${encodeURIComponent(threadId)}`,
    {
      method: "DELETE",
    },
  );
}

export function getThreadAccess(
  threadId: string,
): Promise<DockyardApiResult<{ readonly access: ThreadAccessSummary }>> {
  return fetchWorkstreamJson(`/api/dockyard/threads/${encodeURIComponent(threadId)}/access`);
}

export function updateThreadAccess(
  threadId: string,
  input: {
    readonly accessMode?: ThreadAccessMode;
    readonly collaboratorUserIds?: ReadonlyArray<string>;
  },
): Promise<DockyardApiResult<{ readonly access: ThreadAccessSummary }>> {
  return fetchWorkstreamJson(`/api/dockyard/threads/${encodeURIComponent(threadId)}/access`, {
    method: "PUT",
    body: JSON.stringify(input),
  });
}

export function getThreadForkContext(
  threadId: string,
): Promise<DockyardApiResult<ThreadForkContext>> {
  return fetchWorkstreamJson(`/api/dockyard/threads/${encodeURIComponent(threadId)}/fork-context`);
}
