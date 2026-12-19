import {
  THREAD_ACCESS_MODES,
  THREAD_MAX_COLLABORATORS,
  type ThreadAccessMode,
  type ThreadAccessRole,
  type ThreadAccessSummary,
} from "../lib/workstream-types.ts";

export interface ThreadAccessSqlLike {
  exec<T extends Record<string, SqlStorageValue> = Record<string, SqlStorageValue>>(
    query: string,
    ...bindings: Array<unknown>
  ): { toArray(): Array<T> };
}

export const THREAD_ACCESS_MIGRATION_STATEMENTS: ReadonlyArray<string> = [
  `ALTER TABLE thread_registry ADD COLUMN access_mode TEXT NOT NULL DEFAULT 'org_view'`,
  `CREATE TABLE IF NOT EXISTS thread_collaborators (
    thread_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    added_by_user_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (thread_id, user_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_thread_collaborators_user ON thread_collaborators(user_id)`,
];

type ThreadAccessRow = {
  [key: string]: SqlStorageValue;
  readonly thread_id: string;
  readonly created_by_user_id: string | null;
  readonly access_mode: string | null;
};

type ThreadCollaboratorRow = {
  [key: string]: SqlStorageValue;
  readonly thread_id: string;
  readonly user_id: string;
};

export function normalizeAccessMode(raw: unknown): ThreadAccessMode {
  if (typeof raw === "string" && THREAD_ACCESS_MODES.has(raw as ThreadAccessMode)) {
    return raw as ThreadAccessMode;
  }
  return "org_view";
}

export function resolveThreadAccessRole(input: {
  readonly ownerUserId: string | null;
  readonly accessMode: ThreadAccessMode;
  readonly isCollaborator: boolean;
  readonly viewerUserId: string;
  readonly viewerCanWrite: boolean;
}): ThreadAccessRole {
  if (!input.ownerUserId || input.ownerUserId === input.viewerUserId) {
    return input.viewerCanWrite ? "owner" : "view";
  }
  if (input.accessMode === "private") {
    return "none";
  }
  if (!input.viewerCanWrite) {
    return "view";
  }
  if (input.accessMode === "org_collaborate" || input.isCollaborator) {
    return "collaborate";
  }
  return "view";
}

function normalizeCollaboratorUserIds(
  rawIds: ReadonlyArray<string>,
  ownerUserId: string | null,
): Array<string> {
  const seen = new Set<string>();
  const result: Array<string> = [];
  for (const raw of rawIds) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const clamped = trimmed.length > 128 ? trimmed.slice(0, 128) : trimmed;
    if (ownerUserId && clamped === ownerUserId) continue;
    if (seen.has(clamped)) continue;
    seen.add(clamped);
    result.push(clamped);
    if (result.length >= THREAD_MAX_COLLABORATORS) break;
  }
  return result;
}

export class ThreadAccessStore {
  private readonly sql: ThreadAccessSqlLike;

  constructor(sql: ThreadAccessSqlLike) {
    this.sql = sql;
  }

  normalizeAccessMode(raw: unknown): ThreadAccessMode {
    return normalizeAccessMode(raw);
  }

  getCollaboratorUserIds(threadId: string): Array<string> {
    return this.sql
      .exec<{ user_id: string }>(
        `SELECT user_id FROM thread_collaborators WHERE thread_id = ? ORDER BY created_at ASC, user_id ASC`,
        threadId,
      )
      .toArray()
      .map((row) => row.user_id);
  }

  isCollaborator(threadId: string, userId: string): boolean {
    if (!userId) return false;
    const row = this.sql
      .exec<{ user_id: string }>(
        `SELECT user_id FROM thread_collaborators WHERE thread_id = ? AND user_id = ? LIMIT 1`,
        threadId,
        userId,
      )
      .toArray()[0];
    return Boolean(row);
  }

  setThreadAccess(
    threadId: string,
    input: {
      readonly accessMode?: ThreadAccessMode;
      readonly collaboratorUserIds?: ReadonlyArray<string>;
      readonly actingUserId: string;
    },
  ): void {
    const row = this.sql
      .exec<{ created_by_user_id: string | null }>(
        `SELECT created_by_user_id FROM thread_registry WHERE thread_id = ? AND deleted_at IS NULL LIMIT 1`,
        threadId,
      )
      .toArray()[0];
    if (!row) return;

    const now = Date.now();
    const ownerUserId = row.created_by_user_id ?? null;

    if (input.accessMode !== undefined) {
      const normalizedMode = normalizeAccessMode(input.accessMode);
      this.sql.exec(
        `UPDATE thread_registry SET access_mode = ?, updated_at = ? WHERE thread_id = ? AND deleted_at IS NULL`,
        normalizedMode,
        now,
        threadId,
      );
    }

    if (input.collaboratorUserIds !== undefined) {
      const cleaned = normalizeCollaboratorUserIds(input.collaboratorUserIds, ownerUserId);
      this.sql.exec(`DELETE FROM thread_collaborators WHERE thread_id = ?`, threadId);
      for (const userId of cleaned) {
        this.sql.exec(
          `INSERT INTO thread_collaborators (thread_id, user_id, added_by_user_id, created_at)
           VALUES (?, ?, ?, ?)`,
          threadId,
          userId,
          input.actingUserId,
          now,
        );
      }
    }
  }

  listThreadAccessForViewer(
    viewerUserId: string,
    viewerCanWrite: boolean,
    memberNames: ReadonlyMap<string, string>,
    excludeThreadId?: string,
  ): Array<ThreadAccessSummary> {
    const rows = excludeThreadId
      ? this.sql
          .exec<ThreadAccessRow>(
            `SELECT thread_id, created_by_user_id, access_mode
             FROM thread_registry
             WHERE deleted_at IS NULL AND prewarmed_only = 0 AND thread_id != ?
             ORDER BY updated_at DESC`,
            excludeThreadId,
          )
          .toArray()
      : this.sql
          .exec<ThreadAccessRow>(
            `SELECT thread_id, created_by_user_id, access_mode
             FROM thread_registry
             WHERE deleted_at IS NULL AND prewarmed_only = 0
             ORDER BY updated_at DESC`,
          )
          .toArray();

    const collabRows = this.sql
      .exec<ThreadCollaboratorRow>(
        `SELECT thread_id, user_id FROM thread_collaborators ORDER BY created_at ASC, user_id ASC`,
      )
      .toArray();
    const collabsByThread = new Map<string, Array<string>>();
    for (const c of collabRows) {
      const list = collabsByThread.get(c.thread_id);
      if (list) list.push(c.user_id);
      else collabsByThread.set(c.thread_id, [c.user_id]);
    }

    const result: Array<ThreadAccessSummary> = [];
    for (const row of rows) {
      const ownerUserId = row.created_by_user_id ?? null;
      const accessMode = normalizeAccessMode(row.access_mode);
      const rawCollabs = collabsByThread.get(row.thread_id) ?? [];
      const collaboratorUserIds = ownerUserId
        ? rawCollabs.filter((uid) => uid !== ownerUserId)
        : rawCollabs;
      const isCollaborator = Boolean(viewerUserId) && collaboratorUserIds.includes(viewerUserId);
      const myRole = resolveThreadAccessRole({
        ownerUserId,
        accessMode,
        isCollaborator,
        viewerUserId,
        viewerCanWrite,
      });
      if (myRole === "none") continue;
      result.push({
        threadId: row.thread_id,
        ownerUserId,
        ownerDisplayName: (ownerUserId && memberNames.get(ownerUserId)) ?? null,
        accessMode,
        collaboratorUserIds,
        myRole,
      });
    }
    return result;
  }

  getThreadAccessForViewer(
    threadId: string,
    viewerUserId: string,
    viewerCanWrite: boolean,
    memberNames: ReadonlyMap<string, string>,
  ): ThreadAccessSummary | null {
    const row = this.sql
      .exec<ThreadAccessRow>(
        `SELECT thread_id, created_by_user_id, access_mode
         FROM thread_registry
         WHERE thread_id = ? AND deleted_at IS NULL
         LIMIT 1`,
        threadId,
      )
      .toArray()[0];
    if (!row) return null;

    const ownerUserId = row.created_by_user_id ?? null;
    const accessMode = normalizeAccessMode(row.access_mode);
    const rawCollabs = this.getCollaboratorUserIds(threadId);
    const collaboratorUserIds = ownerUserId
      ? rawCollabs.filter((uid) => uid !== ownerUserId)
      : rawCollabs;
    const isCollaborator = Boolean(viewerUserId) && collaboratorUserIds.includes(viewerUserId);
    const myRole = resolveThreadAccessRole({
      ownerUserId,
      accessMode,
      isCollaborator,
      viewerUserId,
      viewerCanWrite,
    });

    return {
      threadId: row.thread_id,
      ownerUserId: myRole === "none" ? null : ownerUserId,
      ownerDisplayName:
        myRole === "none" ? null : ((ownerUserId && memberNames.get(ownerUserId)) ?? null),
      accessMode,
      collaboratorUserIds: myRole === "none" ? [] : collaboratorUserIds,
      myRole,
    };
  }

  isPrivateThread(threadId: string): boolean {
    const row = this.sql
      .exec<{ access_mode: string | null }>(
        `SELECT access_mode FROM thread_registry WHERE thread_id = ? AND deleted_at IS NULL LIMIT 1`,
        threadId,
      )
      .toArray()[0];
    if (!row) return false;
    return normalizeAccessMode(row.access_mode) === "private";
  }

  isThreadVisibleToViewer(threadId: string, viewerUserId: string): boolean {
    const row = this.sql
      .exec<{ created_by_user_id: string | null; access_mode: string | null }>(
        `SELECT created_by_user_id, access_mode
         FROM thread_registry
         WHERE thread_id = ? AND deleted_at IS NULL
         LIMIT 1`,
        threadId,
      )
      .toArray()[0];
    if (!row) return true;
    if (normalizeAccessMode(row.access_mode) !== "private") return true;
    if (!row.created_by_user_id) return true;
    return row.created_by_user_id === viewerUserId;
  }

  deleteCollaboratorsForThread(threadId: string): void {
    this.sql.exec(`DELETE FROM thread_collaborators WHERE thread_id = ?`, threadId);
  }
}
