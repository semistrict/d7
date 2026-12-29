import {
  cloudProjectCheckoutId,
  normalizeCloudProjectRepoKey,
  normalizeCloudProjectRepoSlug,
  type CloudProject,
  type CloudProjectCheckout,
  type CloudProjectCheckoutBindInput,
  type CloudProjectCheckoutBindingSource,
  type CloudProjectCreateInput,
  type CloudProjectMachineCheckoutInput,
  type CloudProjectUpdatePatch,
} from "@t3tools/contracts/cloudProjects";
import type { ThreadEnvMode } from "@t3tools/contracts/environment";
import type { ProjectIconOverride, ProjectScript } from "@t3tools/contracts/project";
import { normalizeProjectFaviconDataUrl } from "@t3tools/shared/projectFavicon";
import { stripRemoteUrlCredentials } from "../lib/multiplayer.ts";
import { repoOwnerNamespace } from "../lib/synced-shell.ts";
import { randomToken } from "../lib/crypto.ts";
import type { WorkstreamShard } from "../workstreams/lunora.ts";

const MAX_TITLE_CHARS = 160;
const MAX_DESCRIPTION_CHARS = 2_000;
const MAX_REMOTE_URL_CHARS = 1_024;
const MAX_BRANCH_CHARS = 256;
const MAX_SCRIPTS = 32;

type StoredCloudProjectRow = {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly repo_canonical_key: string | null;
  readonly repo_full_name: string | null;
  readonly default_branch: string | null;
  readonly remote_url: string | null;
  readonly project_icon_json: string | null;
  readonly favicon_data_url: string | null;
  readonly scripts_json: string;
  readonly default_thread_env_mode: string | null;
  readonly archived_at: number | null;
  readonly created_by_user_id: string;
  readonly created_at: number;
  readonly updated_at: number;
  readonly sync_revision: number;
};

type StoredCloudProjectCheckoutRow = {
  readonly id: string;
  readonly cloud_project_id: string;
  readonly environment_id: string;
  readonly local_project_id: string;
  readonly owner_user_id: string;
  readonly owner_display_name: string;
  readonly machine_label: string | null;
  readonly workspace_root: string | null;
  readonly repo_canonical_key: string | null;
  readonly repo_full_name: string | null;
  readonly default_branch: string | null;
  readonly binding_source: string;
  readonly updated_at: number;
};

const CLOUD_PROJECT_CONFLICT_PREFIX = "CLOUD_PROJECT_CONFLICT:";
const CLOUD_PROJECT_FORBIDDEN_PREFIX = "CLOUD_PROJECT_FORBIDDEN:";

export function createCloudProjectConflictError(message: string): Error {
  return new Error(`${CLOUD_PROJECT_CONFLICT_PREFIX}${message}`);
}

export function isCloudProjectConflictError(error: unknown): error is Error {
  return error instanceof Error && error.message.startsWith(CLOUD_PROJECT_CONFLICT_PREFIX);
}

export function stripCloudProjectErrorPrefix(error: Error): string {
  if (error.message.startsWith(CLOUD_PROJECT_CONFLICT_PREFIX)) {
    return error.message.slice(CLOUD_PROJECT_CONFLICT_PREFIX.length);
  }
  if (error.message.startsWith(CLOUD_PROJECT_FORBIDDEN_PREFIX)) {
    return error.message.slice(CLOUD_PROJECT_FORBIDDEN_PREFIX.length);
  }
  return error.message;
}

export function createCloudProjectForbiddenError(message: string): Error {
  return new Error(`${CLOUD_PROJECT_FORBIDDEN_PREFIX}${message}`);
}

export function isCloudProjectForbiddenError(error: unknown): error is Error {
  return error instanceof Error && error.message.startsWith(CLOUD_PROJECT_FORBIDDEN_PREFIX);
}

function cleanText(raw: string | null | undefined, maxChars: number): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed.slice(0, maxChars) : null;
}

function cleanEnvMode(raw: string | null | undefined): ThreadEnvMode | null {
  return raw === "local" || raw === "worktree" ? raw : null;
}

function cleanRemoteUrl(raw: string | null | undefined): string | null {
  const cleaned = cleanText(raw, MAX_REMOTE_URL_CHARS);
  if (!cleaned) return null;
  return stripRemoteUrlCredentials(cleaned) ?? cleaned;
}

function parseProjectIcon(raw: string | null): ProjectIconOverride | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || !("kind" in parsed)) return null;
    const kind = (parsed as { kind?: unknown }).kind;
    if (kind === "lucide" || kind === "emoji" || kind === "monogram") {
      return parsed as ProjectIconOverride;
    }
    return null;
  } catch {
    return null;
  }
}

function parseProjectScripts(raw: string | null): ReadonlyArray<ProjectScript> {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.slice(0, MAX_SCRIPTS) as ReadonlyArray<ProjectScript>;
  } catch {
    return [];
  }
}

function sanitizeScripts(
  scripts: ReadonlyArray<ProjectScript> | undefined,
): ReadonlyArray<ProjectScript> {
  if (!scripts || !Array.isArray(scripts)) return [];
  return scripts.slice(0, MAX_SCRIPTS);
}

function projectSelectSql(whereClause = ""): string {
  return `SELECT
    id,
    json_extract(__doc__, '$.title') AS title,
    json_extract(__doc__, '$.description') AS description,
    json_extract(__doc__, '$.repo_canonical_key') AS repo_canonical_key,
    json_extract(__doc__, '$.repo_full_name') AS repo_full_name,
    json_extract(__doc__, '$.default_branch') AS default_branch,
    json_extract(__doc__, '$.remote_url') AS remote_url,
    json_extract(__doc__, '$.project_icon_json') AS project_icon_json,
    json_extract(__doc__, '$.favicon_data_url') AS favicon_data_url,
    json_extract(__doc__, '$.scripts_json') AS scripts_json,
    json_extract(__doc__, '$.default_thread_env_mode') AS default_thread_env_mode,
    json_extract(__doc__, '$.archived_at') AS archived_at,
    json_extract(__doc__, '$.created_by_user_id') AS created_by_user_id,
    json_extract(__doc__, '$.created_at') AS created_at,
    json_extract(__doc__, '$.updated_at') AS updated_at,
    COALESCE(json_extract(__doc__, '$._commitSeq'), 0) AS sync_revision
  FROM cloudProjects ${whereClause}`;
}

function checkoutSelectSql(whereClause = ""): string {
  return `SELECT
    id,
    json_extract(__doc__, '$.cloud_project_id') AS cloud_project_id,
    json_extract(__doc__, '$.environment_id') AS environment_id,
    json_extract(__doc__, '$.local_project_id') AS local_project_id,
    json_extract(__doc__, '$.owner_user_id') AS owner_user_id,
    json_extract(__doc__, '$.owner_display_name') AS owner_display_name,
    json_extract(__doc__, '$.machine_label') AS machine_label,
    json_extract(__doc__, '$.workspace_root') AS workspace_root,
    json_extract(__doc__, '$.repo_canonical_key') AS repo_canonical_key,
    json_extract(__doc__, '$.repo_full_name') AS repo_full_name,
    json_extract(__doc__, '$.default_branch') AS default_branch,
    json_extract(__doc__, '$.binding_source') AS binding_source,
    json_extract(__doc__, '$.updated_at') AS updated_at
  FROM cloudProjectCheckouts ${whereClause}`;
}

export function maskCloudProjectForViewer(
  project: CloudProject,
  viewerUserId: string | null,
): CloudProject {
  if (project.checkouts.length === 0) return project;
  let changed = false;
  const checkouts = project.checkouts.map((checkout) => {
    if (viewerUserId && checkout.ownerUserId === viewerUserId) return checkout;
    if (checkout.workspaceRoot === null) return checkout;
    changed = true;
    return { ...checkout, workspaceRoot: null };
  });
  return changed ? { ...project, checkouts } : project;
}

export class CloudProjects {
  private readonly sql: SqlStorage;
  private readonly shard: WorkstreamShard;
  constructor(sql: SqlStorage, shard: WorkstreamShard) {
    this.sql = sql;
    this.shard = shard;
  }

  private toCheckout(
    row: StoredCloudProjectCheckoutRow,
    viewerUserId: string | null,
  ): CloudProjectCheckout {
    const bindingSource: CloudProjectCheckoutBindingSource =
      row.binding_source === "manual" ? "manual" : "auto_repo";
    return {
      id: row.id,
      cloudProjectId: row.cloud_project_id,
      environmentId: row.environment_id,
      localProjectId: row.local_project_id,
      ownerUserId: row.owner_user_id,
      ownerDisplayName: row.owner_display_name,
      machineLabel: row.machine_label ?? null,
      workspaceRoot:
        viewerUserId && row.owner_user_id === viewerUserId ? (row.workspace_root ?? null) : null,
      repoCanonicalKey: row.repo_canonical_key ?? null,
      repoFullName: row.repo_full_name ?? null,
      defaultBranch: row.default_branch ?? null,
      bindingSource,
      updatedAt: Number(row.updated_at ?? 0),
    };
  }

  private toProject(
    orgId: string,
    row: StoredCloudProjectRow,
    checkouts: ReadonlyArray<CloudProjectCheckout>,
  ): CloudProject {
    return {
      id: row.id,
      orgId,
      title: row.title,
      description: row.description ?? "",
      repoCanonicalKey: row.repo_canonical_key ?? null,
      repoFullName: row.repo_full_name ?? null,
      defaultBranch: row.default_branch ?? null,
      remoteUrl: row.remote_url ?? null,
      projectIcon: parseProjectIcon(row.project_icon_json),
      faviconDataUrl: normalizeProjectFaviconDataUrl(row.favicon_data_url),
      scripts: parseProjectScripts(row.scripts_json),
      defaultThreadEnvMode: cleanEnvMode(row.default_thread_env_mode),
      archivedAt: row.archived_at ?? null,
      createdByUserId: row.created_by_user_id,
      createdAt: Number(row.created_at ?? 0),
      updatedAt: Number(row.updated_at ?? 0),
      syncRevision: Number(row.sync_revision ?? 0),
      checkouts,
    };
  }

  private getRowSync(projectId: string): StoredCloudProjectRow | null {
    return (
      this.sql
        .exec<StoredCloudProjectRow>(projectSelectSql("WHERE id = ?"), projectId)
        .toArray()[0] ?? null
    );
  }

  private findByRepoKeySync(
    repoCanonicalKey: string,
    options?: { readonly includeArchived?: boolean },
  ): StoredCloudProjectRow | null {
    const rows = this.sql
      .exec<StoredCloudProjectRow>(
        projectSelectSql(
          "WHERE json_extract(__doc__, '$.repo_canonical_key') = ? ORDER BY json_extract(__doc__, '$.created_at') ASC",
        ),
        repoCanonicalKey,
      )
      .toArray();
    const active = rows.find((row) => row.archived_at === null);
    if (active) return active;
    return options?.includeArchived ? (rows[0] ?? null) : null;
  }

  private checkoutsForProjectsSync(
    projectIds: ReadonlyArray<string>,
    viewerUserId: string | null,
  ): Map<string, CloudProjectCheckout[]> {
    const byProject = new Map<string, CloudProjectCheckout[]>();
    if (projectIds.length === 0) return byProject;
    const placeholders = projectIds.map(() => "?").join(", ");
    const rows = this.sql
      .exec<StoredCloudProjectCheckoutRow>(
        checkoutSelectSql(
          `WHERE json_extract(__doc__, '$.cloud_project_id') IN (${placeholders}) ORDER BY json_extract(__doc__, '$.updated_at') DESC, id ASC`,
        ),
        ...projectIds,
      )
      .toArray();
    for (const row of rows) {
      let bucket = byProject.get(row.cloud_project_id);
      if (!bucket) {
        bucket = [];
        byProject.set(row.cloud_project_id, bucket);
      }
      bucket.push(this.toCheckout(row, viewerUserId));
    }
    return byProject;
  }

  private checkoutsForEnvironmentSync(
    environmentId: string,
    ownerUserId: string,
  ): ReadonlyArray<StoredCloudProjectCheckoutRow> {
    return this.sql
      .exec<StoredCloudProjectCheckoutRow>(
        checkoutSelectSql(
          "WHERE json_extract(__doc__, '$.environment_id') = ? AND json_extract(__doc__, '$.owner_user_id') = ?",
        ),
        environmentId,
        ownerUserId,
      )
      .toArray();
  }

  private checkoutsForLocalProjectSync(
    environmentId: string,
    localProjectId: string,
  ): ReadonlyArray<StoredCloudProjectCheckoutRow> {
    return this.sql
      .exec<StoredCloudProjectCheckoutRow>(
        checkoutSelectSql(
          "WHERE json_extract(__doc__, '$.environment_id') = ? AND json_extract(__doc__, '$.local_project_id') = ?",
        ),
        environmentId,
        localProjectId,
      )
      .toArray();
  }

  listSync(
    orgId: string,
    viewerUserId: string | null,
    options?: { readonly includeArchived?: boolean; readonly sinceRevision?: number },
  ): ReadonlyArray<CloudProject> {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (!options?.includeArchived) {
      clauses.push("json_extract(__doc__, '$.archived_at') IS NULL");
    }
    if (options?.sinceRevision !== undefined && Number.isFinite(options.sinceRevision)) {
      clauses.push("COALESCE(json_extract(__doc__, '$._commitSeq'), 0) > ?");
      params.push(Math.floor(options.sinceRevision));
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.sql
      .exec<StoredCloudProjectRow>(
        projectSelectSql(`${where} ORDER BY json_extract(__doc__, '$.updated_at') DESC, id ASC`),
        ...params,
      )
      .toArray();
    const checkouts = this.checkoutsForProjectsSync(
      rows.map((row) => row.id),
      viewerUserId,
    );
    return rows.map((row) => this.toProject(orgId, row, checkouts.get(row.id) ?? []));
  }

  getSync(orgId: string, projectId: string, viewerUserId: string | null): CloudProject | null {
    const row = this.getRowSync(projectId);
    if (!row) return null;
    const checkouts = this.checkoutsForProjectsSync([row.id], viewerUserId);
    return this.toProject(orgId, row, checkouts.get(row.id) ?? []);
  }

  findProjectIdForCheckoutSync(environmentId: string, localProjectId: string): string | null {
    const rows = this.checkoutsForLocalProjectSync(environmentId, localProjectId);
    for (const row of rows) {
      const project = this.getRowSync(row.cloud_project_id);
      if (project && project.archived_at === null) {
        return project.id;
      }
    }
    return null;
  }

  getBatchSync(
    orgId: string,
    ids: ReadonlyArray<string>,
    viewerUserId: string | null,
  ): ReadonlyArray<CloudProject | null> {
    const unique = [...new Set(ids)];
    const rowsById = new Map<string, StoredCloudProjectRow>();
    if (unique.length > 0) {
      const placeholders = unique.map(() => "?").join(", ");
      const rows = this.sql
        .exec<StoredCloudProjectRow>(projectSelectSql(`WHERE id IN (${placeholders})`), ...unique)
        .toArray();
      for (const row of rows) rowsById.set(row.id, row);
    }
    const checkouts = this.checkoutsForProjectsSync([...rowsById.keys()], viewerUserId);
    return ids.map((id) => {
      const row = rowsById.get(id);
      return row ? this.toProject(orgId, row, checkouts.get(id) ?? []) : null;
    });
  }

  resolveRepoSlugsForProjectIdsSync(projectIds: ReadonlyArray<string>): ReadonlyArray<string> {
    const unique = [...new Set(projectIds.map((id) => id.trim()).filter(Boolean))];
    if (unique.length === 0) return [];
    const placeholders = unique.map(() => "?").join(", ");
    const rows = this.sql
      .exec<{ repo_full_name: string | null }>(
        `SELECT json_extract(__doc__, '$.repo_full_name') AS repo_full_name FROM cloudProjects WHERE id IN (${placeholders})`,
        ...unique,
      )
      .toArray();
    return rows.map((row) => row.repo_full_name?.trim() ?? "").filter((slug) => slug.length > 0);
  }

  async create(
    orgId: string,
    input: CloudProjectCreateInput,
    actor: { readonly userId: string },
  ): Promise<{ readonly project: CloudProject; readonly created: boolean }> {
    const title = cleanText(input.title, MAX_TITLE_CHARS);
    if (!title) throw new Error("Project title is required.");
    const remoteUrl = cleanRemoteUrl(input.remoteUrl);
    const repoCanonicalKey =
      normalizeCloudProjectRepoKey(input.repoCanonicalKey) ??
      normalizeCloudProjectRepoKey(remoteUrl) ??
      null;
    const repoFullName =
      normalizeCloudProjectRepoSlug(input.repoFullName) ??
      normalizeCloudProjectRepoSlug(remoteUrl) ??
      normalizeCloudProjectRepoSlug(repoCanonicalKey) ??
      null;

    if (repoCanonicalKey) {
      const existing = this.findByRepoKeySync(repoCanonicalKey);
      if (existing) {
        return {
          project: this.getSync(orgId, existing.id, actor.userId)!,
          created: false,
        };
      }
    }

    const now = Date.now();
    const id = `prj_${randomToken(12)}`;
    const description = cleanText(input.description, MAX_DESCRIPTION_CHARS) ?? "";
    const defaultBranch = cleanText(input.defaultBranch, MAX_BRANCH_CHARS);
    const scripts = sanitizeScripts(input.scripts);
    const projectIconJson = input.projectIcon ? JSON.stringify(input.projectIcon) : null;
    const faviconDataUrl = normalizeProjectFaviconDataUrl(input.faviconDataUrl);
    const envMode = cleanEnvMode(input.defaultThreadEnvMode);

    await this.shard.write((db) =>
      db.insert(
        "cloudProjects",
        {
          _id: id,
          _creationTime: now,
          title,
          description,
          repo_canonical_key: repoCanonicalKey,
          repo_full_name: repoFullName,
          default_branch: defaultBranch,
          remote_url: remoteUrl,
          project_icon_json: projectIconJson,
          favicon_data_url: faviconDataUrl,
          scripts_json: JSON.stringify(scripts),
          default_thread_env_mode: envMode,
          archived_at: null,
          created_by_user_id: actor.userId,
          created_at: now,
          updated_at: now,
        },
        { allowExplicitId: true },
      ),
    );

    return {
      project: this.getSync(orgId, id, actor.userId)!,
      created: true,
    };
  }

  async update(
    orgId: string,
    projectId: string,
    patch: CloudProjectUpdatePatch,
    viewerUserId: string,
  ): Promise<CloudProject | null> {
    const existing = this.getRowSync(projectId);
    if (!existing) return null;

    const nextTitle =
      patch.title !== undefined ? cleanText(patch.title, MAX_TITLE_CHARS) : existing.title;
    if (!nextTitle) throw new Error("Project title cannot be empty.");

    const nextRemoteUrl =
      patch.remoteUrl !== undefined ? cleanRemoteUrl(patch.remoteUrl) : existing.remote_url;
    const nextRepoKey =
      patch.repoCanonicalKey !== undefined
        ? normalizeCloudProjectRepoKey(patch.repoCanonicalKey)
        : existing.repo_canonical_key;
    const nextRepoSlug =
      patch.repoFullName !== undefined
        ? normalizeCloudProjectRepoSlug(patch.repoFullName)
        : existing.repo_full_name;
    const nextArchivedAt =
      patch.archived !== undefined
        ? patch.archived
          ? (existing.archived_at ?? Date.now())
          : null
        : existing.archived_at;

    if (nextRepoKey && nextArchivedAt === null) {
      const duplicate = this.findByRepoKeySync(nextRepoKey);
      if (duplicate && duplicate.id !== projectId) {
        throw createCloudProjectConflictError(
          `Another active cloud project ("${duplicate.title}") is already linked to ${nextRepoKey}.`,
        );
      }
    }

    const now = Date.now();
    await this.shard.write((db) =>
      db.patch("cloudProjects", projectId, {
        title: nextTitle,
        ...(patch.description !== undefined
          ? { description: cleanText(patch.description, MAX_DESCRIPTION_CHARS) ?? "" }
          : {}),
        repo_canonical_key: nextRepoKey,
        repo_full_name: nextRepoSlug,
        ...(patch.defaultBranch !== undefined
          ? { default_branch: cleanText(patch.defaultBranch, MAX_BRANCH_CHARS) }
          : {}),
        remote_url: nextRemoteUrl,
        ...(patch.projectIcon !== undefined
          ? {
              project_icon_json: patch.projectIcon ? JSON.stringify(patch.projectIcon) : null,
            }
          : {}),
        ...(patch.faviconDataUrl !== undefined
          ? {
              favicon_data_url: normalizeProjectFaviconDataUrl(patch.faviconDataUrl),
            }
          : {}),
        ...(patch.scripts !== undefined
          ? { scripts_json: JSON.stringify(sanitizeScripts(patch.scripts)) }
          : {}),
        ...(patch.defaultThreadEnvMode !== undefined
          ? { default_thread_env_mode: cleanEnvMode(patch.defaultThreadEnvMode) }
          : {}),
        archived_at: nextArchivedAt,
        updated_at: now,
      }),
    );

    return this.getSync(orgId, projectId, viewerUserId);
  }

  async delete(projectId: string): Promise<boolean> {
    const existing = this.getRowSync(projectId);
    if (!existing) return false;
    const checkoutIds = this.sql
      .exec<{ id: string }>(
        "SELECT id FROM cloudProjectCheckouts WHERE json_extract(__doc__, '$.cloud_project_id') = ?",
        projectId,
      )
      .toArray()
      .map((row) => row.id);
    await this.shard.write(async (db) => {
      for (const checkoutId of checkoutIds) {
        await db.delete("cloudProjectCheckouts", checkoutId);
      }
      await db.delete("cloudProjects", projectId);
    });
    return true;
  }

  async bindCheckout(
    orgId: string,
    projectId: string,
    input: CloudProjectCheckoutBindInput,
    owner: { readonly userId: string; readonly displayName: string },
  ): Promise<{
    readonly project: CloudProject;
    readonly previousProject: CloudProject | null;
  } | null> {
    const target = this.getRowSync(projectId);
    if (!target) return null;
    const environmentId = cleanText(input.environmentId, 256);
    const localProjectId = cleanText(input.localProjectId, 256);
    if (!environmentId || !localProjectId) {
      throw new Error("environmentId and localProjectId are required.");
    }

    const existingForLocal = this.checkoutsForLocalProjectSync(environmentId, localProjectId);
    for (const row of existingForLocal) {
      if (row.owner_user_id !== owner.userId) {
        throw createCloudProjectForbiddenError("Only the machine owner can rebind this checkout.");
      }
    }

    const now = Date.now();
    const nextId = cloudProjectCheckoutId(projectId, environmentId, localProjectId);
    const removedProjectIds = new Set<string>();
    const repoCanonicalKey =
      normalizeCloudProjectRepoKey(input.repoCanonicalKey) ?? target.repo_canonical_key;
    const repoFullName = normalizeCloudProjectRepoSlug(input.repoFullName) ?? target.repo_full_name;
    const defaultBranch = cleanText(input.defaultBranch, MAX_BRANCH_CHARS);
    const machineLabel = cleanText(input.machineLabel, 128);
    const workspaceRoot = cleanText(input.workspaceRoot, 2048);

    await this.shard.write(async (db) => {
      for (const row of existingForLocal) {
        if (row.id !== nextId) {
          await db.delete("cloudProjectCheckouts", row.id);
          if (row.cloud_project_id !== projectId) removedProjectIds.add(row.cloud_project_id);
        }
      }
      const alreadyThere = existingForLocal.some((row) => row.id === nextId);
      const fields = {
        cloud_project_id: projectId,
        environment_id: environmentId,
        local_project_id: localProjectId,
        owner_user_id: owner.userId,
        owner_display_name: owner.displayName,
        machine_label: machineLabel,
        workspace_root: workspaceRoot,
        repo_canonical_key: repoCanonicalKey,
        repo_full_name: repoFullName,
        default_branch: defaultBranch,
        binding_source: "manual",
        updated_at: now,
      };
      if (alreadyThere) {
        await db.patch("cloudProjectCheckouts", nextId, fields);
      } else {
        await db.insert(
          "cloudProjectCheckouts",
          {
            _id: nextId,
            _creationTime: now,
            ...fields,
          },
          { allowExplicitId: true },
        );
      }
      await db.patch("cloudProjects", projectId, { updated_at: now });
      for (const prevId of removedProjectIds) {
        await db.patch("cloudProjects", prevId, { updated_at: now });
      }
    });

    const previousId = [...removedProjectIds][0];
    return {
      project: this.getSync(orgId, projectId, owner.userId)!,
      previousProject: previousId ? this.getSync(orgId, previousId, owner.userId) : null,
    };
  }

  async unbindCheckout(
    orgId: string,
    projectId: string,
    environmentId: string,
    localProjectId: string,
    actor: { readonly userId: string; readonly isAdmin: boolean },
  ): Promise<CloudProject | null> {
    const target = this.getRowSync(projectId);
    if (!target) return null;
    const checkoutId = cloudProjectCheckoutId(projectId, environmentId, localProjectId);
    const existing = this.sql
      .exec<StoredCloudProjectCheckoutRow>(checkoutSelectSql("WHERE id = ?"), checkoutId)
      .toArray()[0];
    if (!existing) return this.getSync(orgId, projectId, actor.userId);
    if (existing.owner_user_id !== actor.userId && !actor.isAdmin) {
      throw createCloudProjectForbiddenError(
        "Only the checkout owner or an org admin can unbind it.",
      );
    }
    const now = Date.now();
    await this.shard.write(async (db) => {
      await db.delete("cloudProjectCheckouts", checkoutId);
      await db.patch("cloudProjects", projectId, { updated_at: now });
    });
    return this.getSync(orgId, projectId, actor.userId);
  }

  listMachineScopeSync(
    environmentId: string,
    ownerUserId: string,
  ): {
    readonly projectRepoKeys: ReadonlyArray<string>;
    readonly manualLocalProjectIds: ReadonlyArray<string>;
    readonly hasAnyCheckoutsForMachine: boolean;
  } {
    const projectRepoKeys = this.sql
      .exec<{ repo_canonical_key: string | null }>(
        `SELECT json_extract(__doc__, '$.repo_canonical_key') AS repo_canonical_key
         FROM cloudProjects
         WHERE json_extract(__doc__, '$.archived_at') IS NULL`,
      )
      .toArray()
      .map((row) => row.repo_canonical_key)
      .filter((key): key is string => typeof key === "string" && key.length > 0);
    const machineCheckouts = this.checkoutsForEnvironmentSync(environmentId, ownerUserId);
    const manualLocalProjectIds = machineCheckouts
      .filter((row) => row.binding_source === "manual")
      .map((row) => row.local_project_id);
    return {
      projectRepoKeys: [...new Set(projectRepoKeys)],
      manualLocalProjectIds: [...new Set(manualLocalProjectIds)],
      hasAnyCheckoutsForMachine: machineCheckouts.length > 0,
    };
  }

  /**
   * Removes auto-created cross-org projects leaked by legacy shell fan-out:
   * non-matching repo owner, empty description, only `auto_repo` checkouts (at least one),
   * no manual checkouts, and no cloud memories attached.
   */
  async pruneAutoLeakedProjects(orgForgeLogin: string): Promise<ReadonlyArray<string>> {
    const cleanLogin = orgForgeLogin.trim().toLowerCase();
    if (!cleanLogin) return [];
    const projectRows = this.sql.exec<StoredCloudProjectRow>(projectSelectSql()).toArray();
    if (projectRows.length === 0) return [];

    const memoryProjectIds = new Set(
      this.sql
        .exec<{ project_id: string | null }>(
          "SELECT json_extract(__doc__, '$.project_id') AS project_id FROM cloudMemories WHERE json_extract(__doc__, '$.project_id') IS NOT NULL",
        )
        .toArray()
        .map((row) => row.project_id)
        .filter((id): id is string => typeof id === "string" && id.length > 0),
    );

    const checkoutsByProject = new Map<string, StoredCloudProjectCheckoutRow[]>();
    for (const row of this.sql.exec<StoredCloudProjectCheckoutRow>(checkoutSelectSql()).toArray()) {
      const list = checkoutsByProject.get(row.cloud_project_id) ?? [];
      list.push(row);
      checkoutsByProject.set(row.cloud_project_id, list);
    }

    const toDeleteProjects: string[] = [];
    const toDeleteCheckouts: string[] = [];
    for (const project of projectRows) {
      if ((project.description ?? "").trim().length > 0) continue;
      if (memoryProjectIds.has(project.id)) continue;
      const repoOwner = repoOwnerNamespace(project.repo_full_name, project.repo_canonical_key);
      if (!repoOwner || repoOwner === cleanLogin) continue;
      const checkouts = checkoutsByProject.get(project.id) ?? [];
      if (checkouts.length === 0) continue;
      if (checkouts.some((checkout) => checkout.binding_source === "manual")) continue;
      toDeleteProjects.push(project.id);
      for (const checkout of checkouts) {
        toDeleteCheckouts.push(checkout.id);
      }
    }

    if (toDeleteProjects.length === 0) return [];
    await this.shard.write(async (db) => {
      for (const checkoutId of toDeleteCheckouts) {
        await db.delete("cloudProjectCheckouts", checkoutId);
      }
      for (const projectId of toDeleteProjects) {
        await db.delete("cloudProjects", projectId);
      }
    });
    return toDeleteProjects;
  }

  async syncMachineCheckouts(
    orgId: string,
    input: {
      readonly environmentId: string;
      readonly machineLabel: string | null;
      readonly ownerUserId: string;
      readonly ownerDisplayName: string;
      readonly checkouts: ReadonlyArray<CloudProjectMachineCheckoutInput>;
    },
    options?: {
      readonly canAutoCreateRepo?: (
        repoCanonicalKey: string,
        repoFullName: string | null,
      ) => boolean;
    },
  ): Promise<ReadonlyArray<CloudProject>> {
    const existingBindings = this.checkoutsForEnvironmentSync(
      input.environmentId,
      input.ownerUserId,
    );
    const existingByLocalId = new Map<string, StoredCloudProjectCheckoutRow>();
    for (const row of existingBindings) {
      existingByLocalId.set(row.local_project_id, row);
    }

    const activeLocalIds = new Set<string>();
    const machineLabel = cleanText(input.machineLabel, 128);
    const now = Date.now();

    type PlannedOp =
      | {
          readonly kind: "create_project";
          readonly projectId: string;
          readonly title: string;
          readonly repoCanonicalKey: string;
          readonly repoFullName: string | null;
          readonly remoteUrl: string | null;
          readonly defaultBranch: string | null;
          readonly projectIconJson: string | null;
          readonly faviconDataUrl: string | null;
          readonly scriptsJson: string;
          readonly defaultThreadEnvMode: ThreadEnvMode | null;
        }
      | {
          readonly kind: "patch_project_media";
          readonly projectId: string;
          readonly projectIconJson?: string | null;
          readonly faviconDataUrl?: string | null;
        }
      | {
          readonly kind: "insert_checkout";
          readonly id: string;
          readonly projectId: string;
          readonly localProjectId: string;
          readonly workspaceRoot: string | null;
          readonly repoCanonicalKey: string | null;
          readonly repoFullName: string | null;
          readonly defaultBranch: string | null;
          readonly bindingSource: CloudProjectCheckoutBindingSource;
        }
      | {
          readonly kind: "patch_checkout";
          readonly id: string;
          readonly projectId: string;
          readonly workspaceRoot: string | null;
          readonly repoCanonicalKey: string | null;
          readonly repoFullName: string | null;
          readonly defaultBranch: string | null;
        }
      | {
          readonly kind: "delete_checkout";
          readonly id: string;
          readonly projectId: string;
        };

    const ops: PlannedOp[] = [];
    const touchedProjectIds = new Set<string>();
    const createdByRepoKey = new Map<string, string>();

    for (const item of input.checkouts) {
      if (item.archived) continue;
      const localProjectId = cleanText(item.localProjectId, 256);
      if (!localProjectId) continue;
      activeLocalIds.add(localProjectId);

      const remoteUrl = cleanRemoteUrl(item.remoteUrl);
      const repoCanonicalKey =
        normalizeCloudProjectRepoKey(item.repoCanonicalKey) ??
        normalizeCloudProjectRepoKey(remoteUrl) ??
        null;
      const repoFullName =
        normalizeCloudProjectRepoSlug(item.repoFullName) ??
        normalizeCloudProjectRepoSlug(remoteUrl) ??
        normalizeCloudProjectRepoSlug(repoCanonicalKey) ??
        null;
      const defaultBranch = cleanText(item.defaultBranch, MAX_BRANCH_CHARS);
      const workspaceRoot = cleanText(item.workspaceRoot, 2048);
      const itemProjectIconJson = item.projectIcon ? JSON.stringify(item.projectIcon) : null;
      const itemFaviconDataUrl = normalizeProjectFaviconDataUrl(item.faviconDataUrl);
      const existing = existingByLocalId.get(localProjectId);

      if (existing && existing.binding_source === "manual") {
        const manualProject = this.getRowSync(existing.cloud_project_id);
        if (manualProject && manualProject.archived_at === null) {
          const nextIconJson =
            itemProjectIconJson !== null && itemProjectIconJson !== manualProject.project_icon_json
              ? itemProjectIconJson
              : undefined;
          const nextFavicon =
            itemFaviconDataUrl !== null && itemFaviconDataUrl !== manualProject.favicon_data_url
              ? itemFaviconDataUrl
              : undefined;
          if (nextIconJson !== undefined || nextFavicon !== undefined) {
            ops.push({
              kind: "patch_project_media",
              projectId: manualProject.id,
              ...(nextIconJson !== undefined ? { projectIconJson: nextIconJson } : {}),
              ...(nextFavicon !== undefined ? { faviconDataUrl: nextFavicon } : {}),
            });
            touchedProjectIds.add(manualProject.id);
          }
        }
        if (
          existing.machine_label !== machineLabel ||
          existing.workspace_root !== workspaceRoot ||
          existing.repo_canonical_key !== repoCanonicalKey ||
          existing.repo_full_name !== repoFullName ||
          existing.default_branch !== defaultBranch ||
          existing.owner_display_name !== input.ownerDisplayName
        ) {
          ops.push({
            kind: "patch_checkout",
            id: existing.id,
            projectId: existing.cloud_project_id,
            workspaceRoot,
            repoCanonicalKey,
            repoFullName,
            defaultBranch,
          });
          touchedProjectIds.add(existing.cloud_project_id);
        }
        continue;
      }

      if (!repoCanonicalKey) {
        if (existing && existing.binding_source === "auto_repo") {
          ops.push({
            kind: "delete_checkout",
            id: existing.id,
            projectId: existing.cloud_project_id,
          });
          touchedProjectIds.add(existing.cloud_project_id);
        }
        continue;
      }

      let targetProjectId = createdByRepoKey.get(repoCanonicalKey);
      if (!targetProjectId) {
        const existingProject = this.findByRepoKeySync(repoCanonicalKey, { includeArchived: true });
        if (existingProject) {
          if (existingProject.archived_at !== null) {
            if (existing && existing.binding_source === "auto_repo") {
              ops.push({
                kind: "delete_checkout",
                id: existing.id,
                projectId: existing.cloud_project_id,
              });
              touchedProjectIds.add(existing.cloud_project_id);
            }
            continue;
          }
          targetProjectId = existingProject.id;
          const nextIconJson =
            itemProjectIconJson !== null &&
            itemProjectIconJson !== existingProject.project_icon_json
              ? itemProjectIconJson
              : undefined;
          const nextFavicon =
            itemFaviconDataUrl !== null && itemFaviconDataUrl !== existingProject.favicon_data_url
              ? itemFaviconDataUrl
              : undefined;
          if (nextIconJson !== undefined || nextFavicon !== undefined) {
            ops.push({
              kind: "patch_project_media",
              projectId: existingProject.id,
              ...(nextIconJson !== undefined ? { projectIconJson: nextIconJson } : {}),
              ...(nextFavicon !== undefined ? { faviconDataUrl: nextFavicon } : {}),
            });
            touchedProjectIds.add(existingProject.id);
          }
        } else {
          if (
            options?.canAutoCreateRepo &&
            !options.canAutoCreateRepo(repoCanonicalKey, repoFullName)
          ) {
            if (existing && existing.binding_source === "auto_repo") {
              ops.push({
                kind: "delete_checkout",
                id: existing.id,
                projectId: existing.cloud_project_id,
              });
              touchedProjectIds.add(existing.cloud_project_id);
            }
            continue;
          }
          targetProjectId = `prj_${randomToken(12)}`;
          createdByRepoKey.set(repoCanonicalKey, targetProjectId);
          const title =
            cleanText(item.title, MAX_TITLE_CHARS) ??
            repoFullName?.split("/").at(-1) ??
            repoCanonicalKey;
          ops.push({
            kind: "create_project",
            projectId: targetProjectId,
            title,
            repoCanonicalKey,
            repoFullName,
            remoteUrl,
            defaultBranch,
            projectIconJson: itemProjectIconJson,
            faviconDataUrl: itemFaviconDataUrl,
            scriptsJson: JSON.stringify(sanitizeScripts(item.scripts)),
            defaultThreadEnvMode: cleanEnvMode(item.defaultThreadEnvMode),
          });
          touchedProjectIds.add(targetProjectId);
        }
      }

      const nextCheckoutId = cloudProjectCheckoutId(
        targetProjectId,
        input.environmentId,
        localProjectId,
      );
      if (existing && existing.id === nextCheckoutId) {
        if (
          existing.machine_label !== machineLabel ||
          existing.workspace_root !== workspaceRoot ||
          existing.repo_canonical_key !== repoCanonicalKey ||
          existing.repo_full_name !== repoFullName ||
          existing.default_branch !== defaultBranch ||
          existing.owner_display_name !== input.ownerDisplayName
        ) {
          ops.push({
            kind: "patch_checkout",
            id: existing.id,
            projectId: targetProjectId,
            workspaceRoot,
            repoCanonicalKey,
            repoFullName,
            defaultBranch,
          });
          touchedProjectIds.add(targetProjectId);
        }
      } else {
        if (existing) {
          ops.push({
            kind: "delete_checkout",
            id: existing.id,
            projectId: existing.cloud_project_id,
          });
          touchedProjectIds.add(existing.cloud_project_id);
        }
        ops.push({
          kind: "insert_checkout",
          id: nextCheckoutId,
          projectId: targetProjectId,
          localProjectId,
          workspaceRoot,
          repoCanonicalKey,
          repoFullName,
          defaultBranch,
          bindingSource: "auto_repo",
        });
        touchedProjectIds.add(targetProjectId);
      }
    }

    for (const row of existingBindings) {
      if (row.binding_source === "auto_repo" && !activeLocalIds.has(row.local_project_id)) {
        ops.push({
          kind: "delete_checkout",
          id: row.id,
          projectId: row.cloud_project_id,
        });
        touchedProjectIds.add(row.cloud_project_id);
      }
    }

    if (ops.length === 0) return [];

    const createdIds = new Set(
      ops.filter((op) => op.kind === "create_project").map((op) => op.projectId),
    );

    await this.shard.write(async (db) => {
      for (const op of ops) {
        switch (op.kind) {
          case "create_project":
            await db.insert(
              "cloudProjects",
              {
                _id: op.projectId,
                _creationTime: now,
                title: op.title,
                description: "",
                repo_canonical_key: op.repoCanonicalKey,
                repo_full_name: op.repoFullName,
                default_branch: op.defaultBranch,
                remote_url: op.remoteUrl,
                project_icon_json: op.projectIconJson,
                favicon_data_url: op.faviconDataUrl,
                scripts_json: op.scriptsJson,
                default_thread_env_mode: op.defaultThreadEnvMode,
                archived_at: null,
                created_by_user_id: input.ownerUserId,
                created_at: now,
                updated_at: now,
              },
              { allowExplicitId: true },
            );
            break;
          case "patch_project_media":
            await db.patch("cloudProjects", op.projectId, {
              ...(op.projectIconJson !== undefined
                ? { project_icon_json: op.projectIconJson }
                : {}),
              ...(op.faviconDataUrl !== undefined ? { favicon_data_url: op.faviconDataUrl } : {}),
              updated_at: now,
            });
            break;
          case "insert_checkout":
            await db.insert(
              "cloudProjectCheckouts",
              {
                _id: op.id,
                _creationTime: now,
                cloud_project_id: op.projectId,
                environment_id: input.environmentId,
                local_project_id: op.localProjectId,
                owner_user_id: input.ownerUserId,
                owner_display_name: input.ownerDisplayName,
                machine_label: machineLabel,
                workspace_root: op.workspaceRoot,
                repo_canonical_key: op.repoCanonicalKey,
                repo_full_name: op.repoFullName,
                default_branch: op.defaultBranch,
                binding_source: op.bindingSource,
                updated_at: now,
              },
              { allowExplicitId: true },
            );
            break;
          case "patch_checkout":
            await db.patch("cloudProjectCheckouts", op.id, {
              owner_display_name: input.ownerDisplayName,
              machine_label: machineLabel,
              workspace_root: op.workspaceRoot,
              repo_canonical_key: op.repoCanonicalKey,
              repo_full_name: op.repoFullName,
              default_branch: op.defaultBranch,
              updated_at: now,
            });
            break;
          case "delete_checkout":
            await db.delete("cloudProjectCheckouts", op.id);
            break;
        }
      }
      for (const projectId of touchedProjectIds) {
        if (!createdIds.has(projectId) && this.getRowSync(projectId)) {
          await db.patch("cloudProjects", projectId, { updated_at: now });
        }
      }
    });

    const changed: CloudProject[] = [];
    for (const projectId of touchedProjectIds) {
      const project = this.getSync(orgId, projectId, input.ownerUserId);
      if (project) changed.push(project);
    }
    return changed;
  }
}
