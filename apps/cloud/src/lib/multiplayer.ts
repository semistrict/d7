import type {
  OrgPresencePeer,
  ThreadAccessMode,
  ThreadAccessRequestedRole,
  ThreadAccessRole,
  ThreadAccessSummary,
  WorkstreamCheckStatus,
  WorkstreamItemKind,
  WorkstreamStatus,
  WorkstreamTaskStatus,
  WorkstreamTemplate,
} from "./multiplayer-types.ts";

export const WORKSTREAM_STATUSES = [
  "active",
  "paused",
  "completed",
  "archived",
] as const satisfies ReadonlyArray<WorkstreamStatus>;

export const WORKSTREAM_TEMPLATES = [
  "feature",
  "migration",
  "bug_sweep",
  "research",
  "custom",
] as const satisfies ReadonlyArray<WorkstreamTemplate>;

export const WORKSTREAM_ITEM_KINDS = [
  "task",
  "check",
  "note",
] as const satisfies ReadonlyArray<WorkstreamItemKind>;

export const WORKSTREAM_TASK_STATUSES = [
  "todo",
  "in_progress",
  "review",
  "done",
] as const satisfies ReadonlyArray<WorkstreamTaskStatus>;

export const WORKSTREAM_CHECK_STATUSES = [
  "pending",
  "passing",
  "failing",
] as const satisfies ReadonlyArray<WorkstreamCheckStatus>;

export const THREAD_ACCESS_MODES = [
  "private",
  "org_view",
  "org_collaborate",
] as const satisfies ReadonlyArray<ThreadAccessMode>;

const WORKSTREAM_STATUS_SET = new Set<string>(WORKSTREAM_STATUSES);
const WORKSTREAM_TEMPLATE_SET = new Set<string>(WORKSTREAM_TEMPLATES);
const WORKSTREAM_ITEM_KIND_SET = new Set<string>(WORKSTREAM_ITEM_KINDS);
const WORKSTREAM_TASK_STATUS_SET = new Set<string>(WORKSTREAM_TASK_STATUSES);
const WORKSTREAM_CHECK_STATUS_SET = new Set<string>(WORKSTREAM_CHECK_STATUSES);
const THREAD_ACCESS_MODE_SET = new Set<string>(THREAD_ACCESS_MODES);

export function isWorkstreamStatus(value: unknown): value is WorkstreamStatus {
  return typeof value === "string" && WORKSTREAM_STATUS_SET.has(value);
}

export function isWorkstreamTemplate(value: unknown): value is WorkstreamTemplate {
  return typeof value === "string" && WORKSTREAM_TEMPLATE_SET.has(value);
}

export function isWorkstreamItemKind(value: unknown): value is WorkstreamItemKind {
  return typeof value === "string" && WORKSTREAM_ITEM_KIND_SET.has(value);
}

export function isThreadAccessMode(value: unknown): value is ThreadAccessMode {
  return typeof value === "string" && THREAD_ACCESS_MODE_SET.has(value);
}

export function isThreadAccessRequestedRole(value: unknown): value is ThreadAccessRequestedRole {
  return value === "view" || value === "collaborate";
}

export function validateWorkstreamItemStatus(
  kind: WorkstreamItemKind,
  status: unknown,
  options?: { readonly defaultWhenUndefined?: boolean },
):
  | { readonly ok: true; readonly status: WorkstreamTaskStatus | WorkstreamCheckStatus | null }
  | { readonly ok: false; readonly error: string } {
  const useDefault = options?.defaultWhenUndefined ?? true;
  if (kind === "task") {
    if (status === undefined && useDefault) return { ok: true, status: "todo" };
    if (typeof status === "string" && WORKSTREAM_TASK_STATUS_SET.has(status)) {
      return { ok: true, status: status as WorkstreamTaskStatus };
    }
    return {
      ok: false,
      error: `Invalid task status. Expected one of: ${WORKSTREAM_TASK_STATUSES.join(", ")}.`,
    };
  }
  if (kind === "check") {
    if (status === undefined && useDefault) return { ok: true, status: "pending" };
    if (typeof status === "string" && WORKSTREAM_CHECK_STATUS_SET.has(status)) {
      return { ok: true, status: status as WorkstreamCheckStatus };
    }
    return {
      ok: false,
      error: `Invalid check status. Expected one of: ${WORKSTREAM_CHECK_STATUSES.join(", ")}.`,
    };
  }
  if (status === undefined || status === null) {
    return { ok: true, status: null };
  }
  return { ok: false, error: "Note items must have a null status." };
}

export function createMultiplayerForbiddenError(
  message = "Only the thread owner can update access settings.",
): Error {
  return new Error(message.startsWith("Forbidden:") ? message : `Forbidden: ${message}`);
}

export function isMultiplayerForbiddenError(error: unknown): boolean {
  if (typeof error === "object" && error !== null) {
    const maybeStatus = (error as { status?: unknown }).status;
    if (maybeStatus === 403) return true;
    const maybeMessage = (error as { message?: unknown }).message;
    if (typeof maybeMessage === "string" && maybeMessage.startsWith("Forbidden:")) return true;
  }
  return false;
}

export function resolveThreadAccessRole(
  record: {
    readonly ownerUserId: string;
    readonly accessMode: ThreadAccessMode;
    readonly collaboratorUserIds: ReadonlyArray<string>;
    readonly collaboratorTeamIds: ReadonlyArray<string>;
  },
  viewer: {
    readonly viewerUserId: string;
    readonly viewerTeamIds: ReadonlySet<string>;
    readonly viewerCanWrite: boolean;
  },
): ThreadAccessRole {
  if (viewer.viewerUserId === record.ownerUserId) {
    return "owner";
  }
  const isExplicitCollaborator =
    record.collaboratorUserIds.includes(viewer.viewerUserId) ||
    record.collaboratorTeamIds.some((teamId) => viewer.viewerTeamIds.has(teamId));
  if (isExplicitCollaborator) {
    return viewer.viewerCanWrite ? "collaborate" : "view";
  }
  if (record.accessMode === "private") {
    return "none";
  }
  if (record.accessMode === "org_collaborate") {
    return viewer.viewerCanWrite ? "collaborate" : "view";
  }
  return "view";
}

export function maskedThreadAccessSummary(threadId: string): ThreadAccessSummary {
  return {
    threadId,
    environmentId: null,
    ownerUserId: null,
    ownerDisplayName: null,
    accessMode: "private",
    collaboratorUserIds: [],
    collaboratorTeamIds: [],
    myRole: "none",
  };
}

export function deduplicatePresencePeers(
  entries: ReadonlyArray<OrgPresencePeer>,
): Array<OrgPresencePeer> {
  const byUser = new Map<string, OrgPresencePeer>();
  for (const entry of entries) {
    const existing = byUser.get(entry.userId);
    if (!existing) {
      byUser.set(entry.userId, entry);
      continue;
    }
    const existingHasLocation = existing.workstreamId !== null || existing.threadId !== null;
    const candidateHasLocation = entry.workstreamId !== null || entry.threadId !== null;
    if (candidateHasLocation && !existingHasLocation) {
      byUser.set(entry.userId, entry);
      continue;
    }
    if (!candidateHasLocation && existingHasLocation) {
      continue;
    }
    if (entry.updatedAt >= existing.updatedAt) {
      byUser.set(entry.userId, entry);
    }
  }
  return [...byUser.values()].toSorted(
    (a, b) => a.displayName.localeCompare(b.displayName) || a.userId.localeCompare(b.userId),
  );
}

export function maskPresencePeersForViewer(
  peers: ReadonlyArray<OrgPresencePeer>,
  canViewThread: (threadId: string) => boolean,
): Array<OrgPresencePeer> {
  return peers.map((peer) => {
    const hideThread = peer.threadId !== null && !canViewThread(peer.threadId);
    const hideTyping = peer.typingThreadId !== null && !canViewThread(peer.typingThreadId);
    if (!hideThread && !hideTyping) return peer;
    return {
      ...peer,
      ...(hideThread ? { threadId: null, environmentId: null } : {}),
      ...(hideTyping ? { typingThreadId: null } : {}),
    };
  });
}
