import {
  normalizeCloudMemorySlug,
  normalizeCloudMemoryWhenFiles,
  type CloudMemory,
  type CloudMemoryCreateInput,
  type CloudMemoryImportEntry,
  type CloudMemoryRevision,
  type CloudMemoryRevisionAction,
  type CloudMemoryScope,
  type CloudMemoryUpdatePatch,
  type ThreadMemoryContextEntry,
} from "@t3tools/contracts/cloudMemories";
import { randomToken } from "../lib/crypto.ts";
import type { WorkstreamShard } from "../workstreams/lunora.ts";

const MAX_SUMMARY_CHARS = 300;
const MAX_BODY_CHARS = 32_000;
const MAX_RATIONALE_CHARS = 2_000;
const MAX_ARCHIVE_REASON_CHARS = 500;

type StoredCloudMemoryRow = {
  readonly id: string;
  readonly slug: string;
  readonly summary: string;
  readonly body: string;
  readonly rationale: string;
  readonly scope: string;
  readonly project_id: string | null;
  readonly target_user_id: string | null;
  readonly target_user_display_name: string | null;
  readonly when_files_json: string;
  readonly author_user_id: string;
  readonly author_display_name: string;
  readonly author_avatar_url: string | null;
  readonly updated_by_user_id: string;
  readonly updated_by_display_name: string;
  readonly revision: number;
  readonly archived_at: number | null;
  readonly archived_reason: string | null;
  readonly created_at: number;
  readonly updated_at: number;
  readonly sync_revision: number;
};

type StoredCloudMemoryRevisionRow = {
  readonly id: string;
  readonly memory_id: string;
  readonly revision: number;
  readonly slug: string;
  readonly summary: string;
  readonly body: string;
  readonly rationale: string;
  readonly scope: string;
  readonly project_id: string | null;
  readonly target_user_id: string | null;
  readonly when_files_json: string;
  readonly editor_user_id: string;
  readonly editor_display_name: string;
  readonly action: string;
  readonly reason: string | null;
  readonly created_at: number;
};

const CONFLICT_PREFIX = "CLOUD_MEMORY_CONFLICT:";
const FORBIDDEN_PREFIX = "CLOUD_MEMORY_FORBIDDEN:";

export function createCloudMemoryConflictError(message: string): Error {
  return new Error(`${CONFLICT_PREFIX}${message}`);
}

export function isCloudMemoryConflictError(error: unknown): error is Error {
  return error instanceof Error && error.message.startsWith(CONFLICT_PREFIX);
}

export function createCloudMemoryForbiddenError(message: string): Error {
  return new Error(`${FORBIDDEN_PREFIX}${message}`);
}

export function isCloudMemoryForbiddenError(error: unknown): error is Error {
  return error instanceof Error && error.message.startsWith(FORBIDDEN_PREFIX);
}

export function stripCloudMemoryErrorPrefix(error: Error): string {
  if (error.message.startsWith(CONFLICT_PREFIX)) {
    return error.message.slice(CONFLICT_PREFIX.length);
  }
  if (error.message.startsWith(FORBIDDEN_PREFIX)) {
    return error.message.slice(FORBIDDEN_PREFIX.length);
  }
  return error.message;
}

export interface CloudMemoryActor {
  readonly userId: string;
  readonly displayName: string;
  readonly avatarUrl: string | null;
}

function cleanScope(
  raw: string | undefined,
  projectId: string | null,
  targetUserId: string | null,
): CloudMemoryScope {
  if (raw === "org" || raw === "project" || raw === "user") return raw;
  if (targetUserId) return "user";
  if (projectId) return "project";
  return "org";
}

function parseWhenFiles(raw: string | null): ReadonlyArray<string> {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((entry): entry is string => typeof entry === "string" && entry.length > 0)
      : [];
  } catch {
    return [];
  }
}

function memorySelectSql(whereClause = ""): string {
  return `SELECT
    id,
    json_extract(__doc__, '$.slug') AS slug,
    json_extract(__doc__, '$.summary') AS summary,
    json_extract(__doc__, '$.body') AS body,
    json_extract(__doc__, '$.rationale') AS rationale,
    json_extract(__doc__, '$.scope') AS scope,
    json_extract(__doc__, '$.project_id') AS project_id,
    json_extract(__doc__, '$.target_user_id') AS target_user_id,
    json_extract(__doc__, '$.target_user_display_name') AS target_user_display_name,
    json_extract(__doc__, '$.when_files_json') AS when_files_json,
    json_extract(__doc__, '$.author_user_id') AS author_user_id,
    json_extract(__doc__, '$.author_display_name') AS author_display_name,
    json_extract(__doc__, '$.author_avatar_url') AS author_avatar_url,
    json_extract(__doc__, '$.updated_by_user_id') AS updated_by_user_id,
    json_extract(__doc__, '$.updated_by_display_name') AS updated_by_display_name,
    json_extract(__doc__, '$.revision') AS revision,
    json_extract(__doc__, '$.archived_at') AS archived_at,
    json_extract(__doc__, '$.archived_reason') AS archived_reason,
    json_extract(__doc__, '$.created_at') AS created_at,
    json_extract(__doc__, '$.updated_at') AS updated_at,
    COALESCE(json_extract(__doc__, '$._commitSeq'), 0) AS sync_revision
  FROM cloudMemories ${whereClause}`;
}

function revisionSelectSql(whereClause = ""): string {
  return `SELECT
    id,
    json_extract(__doc__, '$.memory_id') AS memory_id,
    json_extract(__doc__, '$.revision') AS revision,
    json_extract(__doc__, '$.slug') AS slug,
    json_extract(__doc__, '$.summary') AS summary,
    json_extract(__doc__, '$.body') AS body,
    json_extract(__doc__, '$.rationale') AS rationale,
    json_extract(__doc__, '$.scope') AS scope,
    json_extract(__doc__, '$.project_id') AS project_id,
    json_extract(__doc__, '$.target_user_id') AS target_user_id,
    json_extract(__doc__, '$.when_files_json') AS when_files_json,
    json_extract(__doc__, '$.editor_user_id') AS editor_user_id,
    json_extract(__doc__, '$.editor_display_name') AS editor_display_name,
    json_extract(__doc__, '$.action') AS action,
    json_extract(__doc__, '$.reason') AS reason,
    json_extract(__doc__, '$.created_at') AS created_at
  FROM cloudMemoryRevisions ${whereClause}`;
}

export class CloudMemories {
  private readonly sql: SqlStorage;
  private readonly shard: WorkstreamShard;
  constructor(sql: SqlStorage, shard: WorkstreamShard) {
    this.sql = sql;
    this.shard = shard;
  }

  private toMemory(orgId: string, row: StoredCloudMemoryRow): CloudMemory {
    const scope: CloudMemoryScope =
      row.scope === "project" || row.scope === "user" ? row.scope : "org";
    return {
      id: row.id,
      orgId,
      slug: row.slug,
      summary: row.summary,
      body: row.body,
      rationale: row.rationale ?? "",
      scope,
      projectId: row.project_id ?? null,
      targetUserId: row.target_user_id ?? null,
      targetUserDisplayName: row.target_user_display_name ?? null,
      whenFiles: parseWhenFiles(row.when_files_json),
      authorUserId: row.author_user_id,
      authorDisplayName: row.author_display_name,
      authorAvatarUrl: row.author_avatar_url ?? null,
      updatedByUserId: row.updated_by_user_id,
      updatedByDisplayName: row.updated_by_display_name,
      revision: Number(row.revision ?? 1),
      archivedAt: row.archived_at ?? null,
      archivedReason: row.archived_reason ?? null,
      createdAt: Number(row.created_at ?? 0),
      updatedAt: Number(row.updated_at ?? 0),
      syncRevision: Number(row.sync_revision ?? 0),
    };
  }

  private toRevision(row: StoredCloudMemoryRevisionRow): CloudMemoryRevision {
    const scope: CloudMemoryScope =
      row.scope === "project" || row.scope === "user" ? row.scope : "org";
    const action: CloudMemoryRevisionAction =
      row.action === "updated" || row.action === "archived" || row.action === "restored"
        ? row.action
        : "created";
    return {
      id: row.id,
      memoryId: row.memory_id,
      revision: Number(row.revision ?? 1),
      slug: row.slug,
      summary: row.summary,
      body: row.body,
      rationale: row.rationale ?? "",
      scope,
      projectId: row.project_id ?? null,
      targetUserId: row.target_user_id ?? null,
      whenFiles: parseWhenFiles(row.when_files_json),
      editorUserId: row.editor_user_id,
      editorDisplayName: row.editor_display_name,
      action,
      reason: row.reason ?? null,
      createdAt: Number(row.created_at ?? 0),
    };
  }

  private getRowSync(memoryId: string): StoredCloudMemoryRow | null {
    return (
      this.sql.exec<StoredCloudMemoryRow>(memorySelectSql("WHERE id = ?"), memoryId).toArray()[0] ??
      null
    );
  }

  private findActiveDuplicateSync(
    slug: string,
    scope: CloudMemoryScope,
    projectId: string | null,
    targetUserId: string | null,
  ): StoredCloudMemoryRow | null {
    const rows = this.sql
      .exec<StoredCloudMemoryRow>(
        memorySelectSql(
          "WHERE json_extract(__doc__, '$.slug') = ? AND json_extract(__doc__, '$.scope') = ? AND json_extract(__doc__, '$.archived_at') IS NULL",
        ),
        slug,
        scope,
      )
      .toArray();
    return (
      rows.find(
        (row) =>
          (row.project_id ?? null) === projectId && (row.target_user_id ?? null) === targetUserId,
      ) ?? null
    );
  }

  listSync(
    orgId: string,
    options?: {
      readonly scope?: CloudMemoryScope | undefined;
      readonly projectId?: string | undefined;
      readonly targetUserId?: string | undefined;
      readonly query?: string | undefined;
      readonly includeArchived?: boolean | undefined;
      readonly sinceRevision?: number | undefined;
    },
  ): ReadonlyArray<CloudMemory> {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (!options?.includeArchived) {
      clauses.push("json_extract(__doc__, '$.archived_at') IS NULL");
    }
    if (options?.scope) {
      clauses.push("json_extract(__doc__, '$.scope') = ?");
      params.push(options.scope);
    }
    if (options?.projectId) {
      clauses.push("json_extract(__doc__, '$.project_id') = ?");
      params.push(options.projectId);
    }
    if (options?.targetUserId) {
      clauses.push("json_extract(__doc__, '$.target_user_id') = ?");
      params.push(options.targetUserId);
    }
    if (options?.sinceRevision !== undefined && Number.isFinite(options.sinceRevision)) {
      clauses.push("COALESCE(json_extract(__doc__, '$._commitSeq'), 0) > ?");
      params.push(Math.floor(options.sinceRevision));
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.sql
      .exec<StoredCloudMemoryRow>(
        memorySelectSql(`${where} ORDER BY json_extract(__doc__, '$.updated_at') DESC, id ASC`),
        ...params,
      )
      .toArray();
    let result = rows.map((row) => this.toMemory(orgId, row));
    const q = options?.query?.trim().toLowerCase();
    if (q) {
      result = result.filter(
        (memory) =>
          memory.slug.toLowerCase().includes(q) ||
          memory.summary.toLowerCase().includes(q) ||
          memory.body.toLowerCase().includes(q) ||
          memory.rationale.toLowerCase().includes(q),
      );
    }
    return result;
  }

  getSync(
    orgId: string,
    idOrSlug: string,
    hint?: { readonly projectId?: string | null; readonly targetUserId?: string | null },
  ): CloudMemory | null {
    const direct = this.getRowSync(idOrSlug);
    if (direct) return this.toMemory(orgId, direct);
    const normalizedSlug = normalizeCloudMemorySlug(idOrSlug);
    if (!normalizedSlug) return null;
    const candidates = this.sql
      .exec<StoredCloudMemoryRow>(
        memorySelectSql(
          "WHERE json_extract(__doc__, '$.slug') = ? AND json_extract(__doc__, '$.archived_at') IS NULL ORDER BY json_extract(__doc__, '$.updated_at') DESC",
        ),
        normalizedSlug,
      )
      .toArray();
    if (candidates.length === 0) return null;
    if (hint?.targetUserId) {
      const userMatch = candidates.find(
        (row) =>
          row.scope === "user" &&
          row.target_user_id === hint.targetUserId &&
          (!hint.projectId || row.project_id === hint.projectId || row.project_id === null),
      );
      if (userMatch) return this.toMemory(orgId, userMatch);
    }
    if (hint?.projectId) {
      const projMatch = candidates.find(
        (row) => row.scope === "project" && row.project_id === hint.projectId,
      );
      if (projMatch) return this.toMemory(orgId, projMatch);
    }
    const orgMatch = candidates.find((row) => row.scope === "org");
    return this.toMemory(orgId, orgMatch ?? candidates[0]!);
  }

  getRevisionsSync(memoryId: string): ReadonlyArray<CloudMemoryRevision> {
    const rows = this.sql
      .exec<StoredCloudMemoryRevisionRow>(
        revisionSelectSql(
          "WHERE json_extract(__doc__, '$.memory_id') = ? ORDER BY json_extract(__doc__, '$.revision') DESC",
        ),
        memoryId,
      )
      .toArray();
    return rows.map((row) => this.toRevision(row));
  }

  forThreadContextSync(
    orgId: string,
    input: { readonly userId: string; readonly cloudProjectId: string | null },
  ): ReadonlyArray<ThreadMemoryContextEntry> {
    const active = this.listSync(orgId, { includeArchived: false });
    const applicable = active.filter((memory) => {
      if (memory.scope === "org") return true;
      if (memory.scope === "project") {
        return input.cloudProjectId !== null && memory.projectId === input.cloudProjectId;
      }
      if (memory.scope === "user") {
        if (memory.targetUserId !== input.userId) return false;
        return memory.projectId === null || memory.projectId === input.cloudProjectId;
      }
      return false;
    });
    return applicable.map((memory) => ({
      id: memory.id,
      slug: memory.slug,
      summary: memory.summary,
      body: memory.body,
      scope: memory.scope,
      projectId: memory.projectId,
      targetUserId: memory.targetUserId,
      authorDisplayName: memory.authorDisplayName,
      whenFiles: memory.whenFiles,
      revision: memory.revision,
      updatedAt: memory.updatedAt,
    }));
  }

  async create(
    orgId: string,
    input: CloudMemoryCreateInput,
    actor: CloudMemoryActor,
    resolveUserDisplayName: (userId: string) => string | null,
    validators?: {
      readonly isActiveMember?: (userId: string) => boolean;
      readonly projectExists?: (projectId: string) => boolean;
    },
  ): Promise<CloudMemory> {
    const slug = normalizeCloudMemorySlug(input.slug);
    if (!slug) throw new Error("Memory slug is required.");
    const summary = input.summary.trim().slice(0, MAX_SUMMARY_CHARS);
    if (!summary) throw new Error("Memory summary is required.");
    const body = input.body.trim().slice(0, MAX_BODY_CHARS);
    if (!body) throw new Error("Memory body is required.");
    const rationale = (input.rationale ?? "").trim().slice(0, MAX_RATIONALE_CHARS);
    const projectId = input.projectId?.trim() || null;
    const targetUserId = input.targetUserId?.trim() || null;
    const scope = cleanScope(input.scope, projectId, targetUserId);
    if (scope === "project" && !projectId) {
      throw new Error("projectId is required for project-scoped memories.");
    }
    if (scope === "user" && !targetUserId) {
      throw new Error("targetUserId is required for user-targeted memories.");
    }
    const normalizedProjectId = scope === "org" ? null : projectId;
    const normalizedTargetUserId = scope === "user" ? targetUserId : null;
    if (
      normalizedTargetUserId &&
      validators?.isActiveMember &&
      !validators.isActiveMember(normalizedTargetUserId)
    ) {
      throw createCloudMemoryForbiddenError(
        "Target user must be an active member of this organization.",
      );
    }
    if (
      normalizedProjectId &&
      validators?.projectExists &&
      !validators.projectExists(normalizedProjectId)
    ) {
      throw new Error("Project not found in this organization.");
    }
    const targetUserDisplayName = normalizedTargetUserId
      ? (resolveUserDisplayName(normalizedTargetUserId) ?? normalizedTargetUserId)
      : null;
    const whenFiles = normalizeCloudMemoryWhenFiles(input.whenFiles);

    const existing = this.findActiveDuplicateSync(
      slug,
      scope,
      normalizedProjectId,
      normalizedTargetUserId,
    );
    if (existing) {
      throw createCloudMemoryConflictError(
        `An active memory with slug "${slug}" already exists in this scope.`,
      );
    }

    const now = Date.now();
    const id = `mem_${randomToken(12)}`;
    const revId = `mrev_${randomToken(12)}`;
    const whenFilesJson = JSON.stringify(whenFiles);

    await this.shard.write(async (db) => {
      await db.insert(
        "cloudMemories",
        {
          _id: id,
          _creationTime: now,
          slug,
          summary,
          body,
          rationale,
          scope,
          project_id: normalizedProjectId,
          target_user_id: normalizedTargetUserId,
          target_user_display_name: targetUserDisplayName,
          when_files_json: whenFilesJson,
          author_user_id: actor.userId,
          author_display_name: actor.displayName,
          author_avatar_url: actor.avatarUrl,
          updated_by_user_id: actor.userId,
          updated_by_display_name: actor.displayName,
          revision: 1,
          archived_at: null,
          archived_reason: null,
          created_at: now,
          updated_at: now,
        },
        { allowExplicitId: true },
      );
      await db.insert(
        "cloudMemoryRevisions",
        {
          _id: revId,
          _creationTime: now,
          memory_id: id,
          revision: 1,
          slug,
          summary,
          body,
          rationale,
          scope,
          project_id: normalizedProjectId,
          target_user_id: normalizedTargetUserId,
          when_files_json: whenFilesJson,
          editor_user_id: actor.userId,
          editor_display_name: actor.displayName,
          action: "created",
          reason: null,
          created_at: now,
        },
        { allowExplicitId: true },
      );
    });

    return this.getSync(orgId, id)!;
  }

  async update(
    orgId: string,
    memoryId: string,
    patch: CloudMemoryUpdatePatch,
    actor: CloudMemoryActor,
    resolveUserDisplayName: (userId: string) => string | null,
    validators?: {
      readonly isActiveMember?: (userId: string) => boolean;
      readonly projectExists?: (projectId: string) => boolean;
    },
  ): Promise<CloudMemory | null> {
    const existing = this.getRowSync(memoryId);
    if (!existing) return null;

    const nextSlug =
      patch.slug !== undefined ? normalizeCloudMemorySlug(patch.slug) : existing.slug;
    if (!nextSlug) throw new Error("Memory slug cannot be empty.");
    const nextSummary =
      patch.summary !== undefined
        ? patch.summary.trim().slice(0, MAX_SUMMARY_CHARS)
        : existing.summary;
    if (!nextSummary) throw new Error("Memory summary cannot be empty.");
    const nextBody =
      patch.body !== undefined ? patch.body.trim().slice(0, MAX_BODY_CHARS) : existing.body;
    if (!nextBody) throw new Error("Memory body cannot be empty.");
    const nextRationale =
      patch.rationale !== undefined
        ? patch.rationale.trim().slice(0, MAX_RATIONALE_CHARS)
        : existing.rationale;
    const rawProjectId =
      patch.projectId !== undefined ? patch.projectId?.trim() || null : existing.project_id;
    const rawTargetUserId =
      patch.targetUserId !== undefined
        ? patch.targetUserId?.trim() || null
        : existing.target_user_id;
    const nextScope = cleanScope(
      patch.scope ?? (existing.scope as CloudMemoryScope),
      rawProjectId,
      rawTargetUserId,
    );
    if (nextScope === "project" && !rawProjectId) {
      throw new Error("projectId is required for project-scoped memories.");
    }
    if (nextScope === "user" && !rawTargetUserId) {
      throw new Error("targetUserId is required for user-targeted memories.");
    }
    const nextProjectId = nextScope === "org" ? null : rawProjectId;
    const nextTargetUserId = nextScope === "user" ? rawTargetUserId : null;
    if (
      nextTargetUserId &&
      validators?.isActiveMember &&
      !validators.isActiveMember(nextTargetUserId)
    ) {
      throw createCloudMemoryForbiddenError(
        "Target user must be an active member of this organization.",
      );
    }
    if (nextProjectId && validators?.projectExists && !validators.projectExists(nextProjectId)) {
      throw new Error("Project not found in this organization.");
    }
    const nextTargetDisplayName = nextTargetUserId
      ? (resolveUserDisplayName(nextTargetUserId) ?? nextTargetUserId)
      : null;
    const nextWhenFiles =
      patch.whenFiles !== undefined
        ? normalizeCloudMemoryWhenFiles(patch.whenFiles)
        : parseWhenFiles(existing.when_files_json);

    if (existing.archived_at === null) {
      const dup = this.findActiveDuplicateSync(
        nextSlug,
        nextScope,
        nextProjectId,
        nextTargetUserId,
      );
      if (dup && dup.id !== memoryId) {
        throw createCloudMemoryConflictError(
          `Another active memory with slug "${nextSlug}" already exists in this scope.`,
        );
      }
    }

    const now = Date.now();
    const nextRevision = Number(existing.revision ?? 1) + 1;
    const whenFilesJson = JSON.stringify(nextWhenFiles);
    const revId = `mrev_${randomToken(12)}`;

    await this.shard.write(async (db) => {
      await db.patch("cloudMemories", memoryId, {
        slug: nextSlug,
        summary: nextSummary,
        body: nextBody,
        rationale: nextRationale,
        scope: nextScope,
        project_id: nextProjectId,
        target_user_id: nextTargetUserId,
        target_user_display_name: nextTargetDisplayName,
        when_files_json: whenFilesJson,
        updated_by_user_id: actor.userId,
        updated_by_display_name: actor.displayName,
        revision: nextRevision,
        updated_at: now,
      });
      await db.insert(
        "cloudMemoryRevisions",
        {
          _id: revId,
          _creationTime: now,
          memory_id: memoryId,
          revision: nextRevision,
          slug: nextSlug,
          summary: nextSummary,
          body: nextBody,
          rationale: nextRationale,
          scope: nextScope,
          project_id: nextProjectId,
          target_user_id: nextTargetUserId,
          when_files_json: whenFilesJson,
          editor_user_id: actor.userId,
          editor_display_name: actor.displayName,
          action: "updated",
          reason: null,
          created_at: now,
        },
        { allowExplicitId: true },
      );
    });

    return this.getSync(orgId, memoryId);
  }

  async archive(
    orgId: string,
    memoryId: string,
    reason: string | null,
    actor: CloudMemoryActor,
  ): Promise<CloudMemory | null> {
    const existing = this.getRowSync(memoryId);
    if (!existing) return null;
    if (existing.archived_at !== null) return this.toMemory(orgId, existing);

    const now = Date.now();
    const nextRevision = Number(existing.revision ?? 1) + 1;
    const cleanReason = reason?.trim().slice(0, MAX_ARCHIVE_REASON_CHARS) || null;
    const revId = `mrev_${randomToken(12)}`;

    await this.shard.write(async (db) => {
      await db.patch("cloudMemories", memoryId, {
        archived_at: now,
        archived_reason: cleanReason,
        updated_by_user_id: actor.userId,
        updated_by_display_name: actor.displayName,
        revision: nextRevision,
        updated_at: now,
      });
      await db.insert(
        "cloudMemoryRevisions",
        {
          _id: revId,
          _creationTime: now,
          memory_id: memoryId,
          revision: nextRevision,
          slug: existing.slug,
          summary: existing.summary,
          body: existing.body,
          rationale: existing.rationale,
          scope: existing.scope,
          project_id: existing.project_id,
          target_user_id: existing.target_user_id,
          when_files_json: existing.when_files_json,
          editor_user_id: actor.userId,
          editor_display_name: actor.displayName,
          action: "archived",
          reason: cleanReason,
          created_at: now,
        },
        { allowExplicitId: true },
      );
    });

    return this.getSync(orgId, memoryId);
  }

  async restore(
    orgId: string,
    memoryId: string,
    actor: CloudMemoryActor,
  ): Promise<CloudMemory | null> {
    const existing = this.getRowSync(memoryId);
    if (!existing) return null;
    if (existing.archived_at === null) return this.toMemory(orgId, existing);

    const dup = this.findActiveDuplicateSync(
      existing.slug,
      existing.scope as CloudMemoryScope,
      existing.project_id ?? null,
      existing.target_user_id ?? null,
    );
    if (dup && dup.id !== memoryId) {
      throw createCloudMemoryConflictError(
        `Cannot restore "${existing.slug}" because another active memory already uses that slug in this scope.`,
      );
    }

    const now = Date.now();
    const nextRevision = Number(existing.revision ?? 1) + 1;
    const revId = `mrev_${randomToken(12)}`;

    await this.shard.write(async (db) => {
      await db.patch("cloudMemories", memoryId, {
        archived_at: null,
        archived_reason: null,
        updated_by_user_id: actor.userId,
        updated_by_display_name: actor.displayName,
        revision: nextRevision,
        updated_at: now,
      });
      await db.insert(
        "cloudMemoryRevisions",
        {
          _id: revId,
          _creationTime: now,
          memory_id: memoryId,
          revision: nextRevision,
          slug: existing.slug,
          summary: existing.summary,
          body: existing.body,
          rationale: existing.rationale,
          scope: existing.scope,
          project_id: existing.project_id,
          target_user_id: existing.target_user_id,
          when_files_json: existing.when_files_json,
          editor_user_id: actor.userId,
          editor_display_name: actor.displayName,
          action: "restored",
          reason: null,
          created_at: now,
        },
        { allowExplicitId: true },
      );
    });

    return this.getSync(orgId, memoryId);
  }

  async delete(memoryId: string): Promise<boolean> {
    const existing = this.getRowSync(memoryId);
    if (!existing) return false;
    const revIds = this.sql
      .exec<{ id: string }>(
        "SELECT id FROM cloudMemoryRevisions WHERE json_extract(__doc__, '$.memory_id') = ?",
        memoryId,
      )
      .toArray()
      .map((row) => row.id);
    await this.shard.write(async (db) => {
      for (const revId of revIds) {
        await db.delete("cloudMemoryRevisions", revId);
      }
      await db.delete("cloudMemories", memoryId);
    });
    return true;
  }

  async importBatch(
    orgId: string,
    entries: ReadonlyArray<CloudMemoryImportEntry>,
    actor: CloudMemoryActor,
    helpers: {
      readonly resolveProjectId: (entry: CloudMemoryImportEntry) => string | null;
      readonly resolveUserDisplayName: (userId: string) => string | null;
      readonly isActiveMember?: (userId: string) => boolean;
      readonly projectExists?: (projectId: string) => boolean;
    },
  ): Promise<{
    readonly imported: ReadonlyArray<CloudMemory>;
    readonly skipped: number;
  }> {
    const imported: CloudMemory[] = [];
    let skipped = 0;

    for (const entry of entries) {
      const slug = normalizeCloudMemorySlug(entry.slug);
      if (!slug || !entry.summary.trim() || !entry.body.trim()) {
        skipped += 1;
        continue;
      }
      const projectId = helpers.resolveProjectId(entry);
      const targetUserId = entry.targetUserId?.trim() || null;
      const scope = cleanScope(entry.scope, projectId, targetUserId);
      if (scope === "project" && !projectId) {
        skipped += 1;
        continue;
      }
      if (scope === "user" && !targetUserId) {
        skipped += 1;
        continue;
      }
      if (
        scope === "user" &&
        targetUserId &&
        helpers.isActiveMember &&
        !helpers.isActiveMember(targetUserId)
      ) {
        skipped += 1;
        continue;
      }
      const existing = this.findActiveDuplicateSync(
        slug,
        scope,
        scope === "org" ? null : projectId,
        scope === "user" ? targetUserId : null,
      );
      if (existing) {
        skipped += 1;
        continue;
      }
      const created = await this.create(
        orgId,
        {
          slug,
          summary: entry.summary,
          body: entry.body,
          rationale: entry.rationale,
          scope,
          projectId: scope === "org" ? null : projectId,
          targetUserId: scope === "user" ? targetUserId : null,
          whenFiles: entry.whenFiles,
        },
        actor,
        helpers.resolveUserDisplayName,
        {
          ...(helpers.isActiveMember ? { isActiveMember: helpers.isActiveMember } : {}),
          ...(helpers.projectExists ? { projectExists: helpers.projectExists } : {}),
        },
      );
      imported.push(created);
    }

    return { imported, skipped };
  }
}
