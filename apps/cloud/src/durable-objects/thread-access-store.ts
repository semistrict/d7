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

export const THREAD_ACCESS_TEAM_MIGRATION_STATEMENTS: ReadonlyArray<string> = [
  `CREATE TABLE IF NOT EXISTS thread_team_collaborators (
    thread_id TEXT NOT NULL,
    team_id TEXT NOT NULL,
    added_by_user_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (thread_id, team_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_thread_team_collaborators_team ON thread_team_collaborators (team_id)`,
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

type ThreadTeamCollaboratorRow = {
  [key: string]: SqlStorageValue;
  readonly thread_id: string;
  readonly team_id: string;
};

export function normalizeAccessMode(raw: unknown): ThreadAccessMode {
  if (typeof raw === "string" && THREAD_ACCESS_MODES.has(raw as ThreadAccessMode)) {
    return raw as ThreadAccessMode;
  }
  return "org_view";
}

export function isRowVisibleToViewer(
  row: { readonly access_mode?: string | null; readonly created_by_user_id: string | null },
  viewerUserId?: string | null,
): boolean {
  if (!viewerUserId) return true;
  if (normalizeAccessMode(row.access_mode) !== "private") return true;
  if (!row.created_by_user_id) return true;
  return row.created_by_user_id === viewerUserId;
}

export function hasMatchingTeamId(
  collaboratorTeamIds: ReadonlyArray<string> | ReadonlySet<string> | undefined,
  viewerTeamIds: ReadonlyArray<string> | ReadonlySet<string> | undefined,
): boolean {
  if (!collaboratorTeamIds || !viewerTeamIds) return false;
  const viewerSet = viewerTeamIds instanceof Set ? viewerTeamIds : new Set<string>(viewerTeamIds);
  if (viewerSet.size === 0) return false;
  for (const teamId of collaboratorTeamIds) {
    if (viewerSet.has(teamId)) return true;
  }
  return false;
}

export function resolveThreadAccessRole(input: {
  readonly ownerUserId: string | null;
  readonly accessMode: ThreadAccessMode;
  readonly isCollaborator: boolean;
  readonly isTeamCollaborator?: boolean;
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
  if (input.accessMode === "org_collaborate" || input.isCollaborator || input.isTeamCollaborator) {
    return "collaborate";
  }
  return "view";
}

export function buildThreadAccessSummary(input: {
  readonly threadId: string;
  readonly ownerUserId: string | null;
  readonly accessMode: ThreadAccessMode;
  readonly collaboratorUserIds: ReadonlyArray<string>;
  readonly collaboratorTeamIds?: ReadonlyArray<string>;
  readonly viewerUserId: string;
  readonly viewerCanWrite: boolean;
  readonly viewerTeamIds?: ReadonlyArray<string> | ReadonlySet<string>;
  readonly memberNames: ReadonlyMap<string, string>;
}): ThreadAccessSummary {
  const collaboratorUserIds = input.ownerUserId
    ? input.collaboratorUserIds.filter((uid) => uid !== input.ownerUserId)
    : [...input.collaboratorUserIds];
  const collaboratorTeamIds = [...(input.collaboratorTeamIds ?? [])];
  const isCollaborator =
    Boolean(input.viewerUserId) && collaboratorUserIds.includes(input.viewerUserId);
  const isTeamCollaborator = hasMatchingTeamId(collaboratorTeamIds, input.viewerTeamIds);
  const myRole = resolveThreadAccessRole({
    ownerUserId: input.ownerUserId,
    accessMode: input.accessMode,
    isCollaborator,
    isTeamCollaborator,
    viewerUserId: input.viewerUserId,
    viewerCanWrite: input.viewerCanWrite,
  });
  const hidden = myRole === "none";
  return {
    threadId: input.threadId,
    ownerUserId: hidden ? null : input.ownerUserId,
    ownerDisplayName: hidden
      ? null
      : ((input.ownerUserId && input.memberNames.get(input.ownerUserId)) ?? null),
    accessMode: input.accessMode,
    collaboratorUserIds: hidden ? [] : collaboratorUserIds,
    collaboratorTeamIds: hidden ? [] : collaboratorTeamIds,
    myRole,
  };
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

function normalizeCollaboratorTeamIds(rawIds: ReadonlyArray<string>): Array<string> {
  const seen = new Set<string>();
  const result: Array<string> = [];
  for (const raw of rawIds) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const clamped = trimmed.length > 128 ? trimmed.slice(0, 128) : trimmed;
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

  getCollaboratorUserIds(threadId: string): Array<string> {
    return this.sql
      .exec<{ user_id: string }>(
        `SELECT user_id FROM thread_collaborators WHERE thread_id = ? ORDER BY created_at ASC, user_id ASC`,
        threadId,
      )
      .toArray()
      .map((row) => row.user_id);
  }

  getCollaboratorTeamIds(threadId: string): Array<string> {
    try {
      return this.sql
        .exec<{ team_id: string }>(
          `SELECT team_id FROM thread_team_collaborators WHERE thread_id = ? ORDER BY created_at ASC, team_id ASC`,
          threadId,
        )
        .toArray()
        .map((row) => row.team_id);
    } catch {
      return [];
    }
  }

  listThreadIdsWithTeamCollaborators(): Array<string> {
    try {
      return this.sql
        .exec<{ thread_id: string }>(`SELECT DISTINCT thread_id FROM thread_team_collaborators`)
        .toArray()
        .map((row) => row.thread_id);
    } catch {
      return [];
    }
  }

  isTeamCollaborator(
    threadId: string,
    viewerTeamIds?: ReadonlyArray<string> | ReadonlySet<string>,
  ): boolean {
    if (!viewerTeamIds) return false;
    const teamIds = this.getCollaboratorTeamIds(threadId);
    return hasMatchingTeamId(teamIds, viewerTeamIds);
  }

  isCollaborator(
    threadId: string,
    userId: string,
    viewerTeamIds?: ReadonlyArray<string> | ReadonlySet<string>,
  ): boolean {
    if (userId) {
      const row = this.sql
        .exec<{ user_id: string }>(
          `SELECT user_id FROM thread_collaborators WHERE thread_id = ? AND user_id = ? LIMIT 1`,
          threadId,
          userId,
        )
        .toArray()[0];
      if (row) return true;
    }
    return this.isTeamCollaborator(threadId, viewerTeamIds);
  }

  setThreadAccess(
    threadId: string,
    input: {
      readonly accessMode?: ThreadAccessMode;
      readonly collaboratorUserIds?: ReadonlyArray<string>;
      readonly collaboratorTeamIds?: ReadonlyArray<string>;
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
    const actingUserId = input.actingUserId.trim() || null;
    const ownerUserId = row.created_by_user_id ?? actingUserId;
    const nextMode = input.accessMode !== undefined ? normalizeAccessMode(input.accessMode) : null;

    if (nextMode !== null || (!row.created_by_user_id && actingUserId)) {
      this.sql.exec(
        `UPDATE thread_registry
         SET access_mode = COALESCE(?, access_mode),
             created_by_user_id = COALESCE(created_by_user_id, ?),
             updated_at = ?
         WHERE thread_id = ? AND deleted_at IS NULL`,
        nextMode,
        actingUserId,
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

    if (input.collaboratorTeamIds !== undefined) {
      const cleanedTeams = normalizeCollaboratorTeamIds(input.collaboratorTeamIds);
      this.sql.exec(`DELETE FROM thread_team_collaborators WHERE thread_id = ?`, threadId);
      for (const teamId of cleanedTeams) {
        this.sql.exec(
          `INSERT INTO thread_team_collaborators (thread_id, team_id, added_by_user_id, created_at)
           VALUES (?, ?, ?, ?)`,
          threadId,
          teamId,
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
    viewerTeamIds?: ReadonlyArray<string> | ReadonlySet<string>,
  ): Array<ThreadAccessSummary> {
    const whereExclude = excludeThreadId ? " AND thread_id != ?" : "";
    const rows = this.sql
      .exec<ThreadAccessRow>(
        `SELECT thread_id, created_by_user_id, access_mode
         FROM thread_registry
         WHERE deleted_at IS NULL AND prewarmed_only = 0${whereExclude}
         ORDER BY updated_at DESC`,
        ...(excludeThreadId ? [excludeThreadId] : []),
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

    const teamCollabsByThread = new Map<string, Array<string>>();
    try {
      const teamCollabRows = this.sql
        .exec<ThreadTeamCollaboratorRow>(
          `SELECT thread_id, team_id FROM thread_team_collaborators ORDER BY created_at ASC, team_id ASC`,
        )
        .toArray();
      for (const tc of teamCollabRows) {
        const list = teamCollabsByThread.get(tc.thread_id);
        if (list) list.push(tc.team_id);
        else teamCollabsByThread.set(tc.thread_id, [tc.team_id]);
      }
    } catch {
      // ignore if team collaborators table is not migrated yet
    }

    const result: Array<ThreadAccessSummary> = [];
    for (const row of rows) {
      const summary = buildThreadAccessSummary({
        threadId: row.thread_id,
        ownerUserId: row.created_by_user_id ?? null,
        accessMode: normalizeAccessMode(row.access_mode),
        collaboratorUserIds: collabsByThread.get(row.thread_id) ?? [],
        collaboratorTeamIds: teamCollabsByThread.get(row.thread_id) ?? [],
        viewerUserId,
        viewerCanWrite,
        ...(viewerTeamIds ? { viewerTeamIds } : {}),
        memberNames,
      });
      if (summary.myRole !== "none") {
        result.push(summary);
      }
    }
    return result;
  }

  getThreadAccessForViewer(
    threadId: string,
    viewerUserId: string,
    viewerCanWrite: boolean,
    memberNames: ReadonlyMap<string, string>,
    viewerTeamIds?: ReadonlyArray<string> | ReadonlySet<string>,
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

    return buildThreadAccessSummary({
      threadId: row.thread_id,
      ownerUserId: row.created_by_user_id ?? null,
      accessMode: normalizeAccessMode(row.access_mode),
      collaboratorUserIds: this.getCollaboratorUserIds(threadId),
      collaboratorTeamIds: this.getCollaboratorTeamIds(threadId),
      viewerUserId,
      viewerCanWrite,
      ...(viewerTeamIds ? { viewerTeamIds } : {}),
      memberNames,
    });
  }

  getPrivateThreadOwners(threadIds: ReadonlyArray<string>): Map<string, string> {
    const owners = new Map<string, string>();
    if (threadIds.length === 0) return owners;
    const placeholders = threadIds.map(() => "?").join(", ");
    const rows = this.sql
      .exec<{ thread_id: string; created_by_user_id: string }>(
        `SELECT thread_id, created_by_user_id
         FROM thread_registry
         WHERE thread_id IN (${placeholders})
           AND deleted_at IS NULL
           AND access_mode = 'private'
           AND created_by_user_id IS NOT NULL`,
        ...threadIds,
      )
      .toArray();
    for (const row of rows) {
      owners.set(row.thread_id, row.created_by_user_id);
    }
    return owners;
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
    return row ? isRowVisibleToViewer(row, viewerUserId) : true;
  }

  deleteCollaboratorsForThread(threadId: string): void {
    this.sql.exec(`DELETE FROM thread_collaborators WHERE thread_id = ?`, threadId);
    try {
      this.sql.exec(`DELETE FROM thread_team_collaborators WHERE thread_id = ?`, threadId);
    } catch {
      // ignore if team collaborators table is not migrated yet
    }
  }
}
