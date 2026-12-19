import { PAIRING_CODE_ALPHABET, PAIRING_CODE_LENGTH } from "@t3tools/contracts";
import { DurableObject } from "cloudflare:workers";
import { runSqlMigrations, type SqlMigration } from "../db/migrate.ts";
import { orgMemberStub, type AppEnv, type OrgSandboxBackendKind } from "../env.ts";
import { decryptJson, encryptJson, randomToken, sha256Hex } from "../lib/crypto.ts";
import { isDockyardOrgAdmin } from "../lib/bouncer-config.ts";
import type { StoredOrgSandboxConfig } from "../lib/org-sandbox-config.ts";
import {
  GITHUB_OAUTH_REFRESH_LEAD_MS,
  GITHUB_TOKEN_LEASE_TTL_MS,
  GIT_HTTPS_USERNAME,
  normalizeRepoFullName,
  refreshGitHubOAuthToken,
  resolveGitHubClientId,
  workspaceRootForRepo,
} from "../lib/github.ts";
import {
  normalizeThreadMemberGrants,
  normalizeThreadOrgRole,
  resolveThreadAccessRole,
  type ThreadAccessRole,
  type ThreadGrantRole,
  type ThreadMemberGrant,
  type ThreadOrgRole,
} from "../lib/multiplayer.ts";
import type { StoredOrgProject, StoredThreadSummary } from "../lib/t3-builders.ts";

export type { ThreadAccessRole, ThreadGrantRole, ThreadMemberGrant, ThreadOrgRole };

export interface OrgMemberRecord {
  readonly userId: string;
  readonly githubLogin: string;
  readonly displayName: string;
  readonly avatarUrl: string | null;
  readonly email: string | null;
  readonly role: string;
  readonly roles: ReadonlyArray<string>;
  readonly permissions: ReadonlyArray<string>;
  readonly status: "active" | "inactive" | "pending" | "removed";
  readonly updatedAt: number;
}

export interface ActiveMemberAccess {
  readonly role: string;
  readonly roles: ReadonlyArray<string>;
  readonly permissions: ReadonlyArray<string>;
  readonly isAdmin: boolean;
}

export interface OrgGitCredentialSummary {
  readonly name: string;
  readonly host: string;
  readonly repos: ReadonlyArray<string>;
  readonly username: string;
  readonly refreshable: boolean;
  readonly expiresAt: number;
  readonly updatedAt: number;
}

interface StoredOrgGitSecret {
  readonly token: string;
  readonly refreshToken?: string | null;
  readonly clientId?: string;
  readonly tokenExpiresAt?: number;
}

export interface SharedThreadCatalogEntry {
  readonly threadId: string;
  readonly ownerUserId: string;
  readonly ownerGithubLogin: string;
  readonly ownerDisplayName: string;
  readonly ownerAvatarUrl: string | null;
  readonly projectId: string;
  readonly title: string;
  readonly visibility: "org" | "members";
  readonly orgRole: ThreadOrgRole;
  readonly summary: StoredThreadSummary;
  readonly updatedAt: number;
}

export interface SharedThreadAccessRecord {
  readonly threadId: string;
  readonly role: ThreadAccessRole;
  readonly orgRole: ThreadOrgRole;
  readonly visibility: "org" | "members";
  readonly ownerUserId: string;
  readonly ownerGithubLogin: string;
  readonly ownerDisplayName: string;
  readonly ownerAvatarUrl: string | null;
  readonly sandboxId: string | null;
  readonly projectId: string;
  readonly title: string;
  readonly branch: string | null;
  readonly liveStatus: string;
  readonly shellJson: string | null;
  readonly grants: ReadonlyArray<ThreadMemberGrant>;
  readonly updatedAt: number;
}

export interface VisibleSharedThreadEntry {
  readonly threadId: string;
  readonly ownerUserId: string;
  readonly ownerGithubLogin: string;
  readonly ownerDisplayName: string;
  readonly ownerAvatarUrl: string | null;
  readonly projectId: string;
  readonly title: string;
  readonly branch: string | null;
  readonly orgRole: ThreadOrgRole;
  readonly myRole: Exclude<ThreadAccessRole, "none">;
  readonly visibility: "org" | "members";
  readonly liveStatus: string;
  readonly grantCount: number;
  readonly shellJson: string | null;
  readonly updatedAt: number;
}

export interface StoredPairingLink {
  readonly id: string;
  readonly userId: string;
  readonly orgId: string;
  readonly orgSlug: string;
  readonly orgName: string;
  readonly githubLogin: string;
  readonly displayName: string;
  readonly avatarUrl: string | null;
  readonly email: string | null;
  readonly label: string | null;
  readonly scopes: ReadonlyArray<string>;
  readonly createdAt: number;
  readonly expiresAt: number;
}

export interface StoredPairedSession {
  readonly sessionId: string;
  readonly userId: string;
  readonly orgId: string;
  readonly method: "bearer-access-token" | "dpop-access-token";
  readonly scopes: ReadonlyArray<string>;
  readonly proofKeyThumbprint: string | null;
  readonly clientLabel: string | null;
  readonly clientDeviceType: "desktop" | "mobile" | "tablet" | "bot" | "unknown";
  readonly clientOs: string | null;
  readonly clientBrowser: string | null;
  readonly userAgent: string | null;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly lastConnectedAt: number | null;
}

function generatePairingCode(): string {
  const bytes = new Uint8Array(PAIRING_CODE_LENGTH);
  crypto.getRandomValues(bytes);
  let out = "";
  for (let i = 0; i < PAIRING_CODE_LENGTH; i++) {
    out += PAIRING_CODE_ALPHABET[bytes[i]! % PAIRING_CODE_ALPHABET.length]!;
  }
  return out;
}

function parseScopesJson(raw: string): ReadonlyArray<string> {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((entry): entry is string => typeof entry === "string" && entry.length > 0)
      : [];
  } catch {
    return [];
  }
}

const MIGRATIONS: ReadonlyArray<SqlMigration> = [
  {
    id: "001_org_do_init",
    statements: [
      `CREATE TABLE IF NOT EXISTS org_profile (
        id TEXT PRIMARY KEY NOT NULL,
        org_id TEXT NOT NULL,
        slug TEXT NOT NULL,
        name TEXT NOT NULL,
        is_personal INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS org_members (
        user_id TEXT PRIMARY KEY NOT NULL,
        github_login TEXT NOT NULL,
        display_name TEXT NOT NULL,
        avatar_url TEXT,
        email TEXT,
        role TEXT NOT NULL DEFAULT 'member',
        status TEXT NOT NULL DEFAULT 'active',
        updated_at INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS org_projects (
        id TEXT PRIMARY KEY NOT NULL,
        title TEXT NOT NULL,
        repo_full_name TEXT,
        default_branch TEXT NOT NULL DEFAULT 'main',
        workspace_root TEXT NOT NULL,
        scripts_json TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        deleted_at INTEGER
      )`,
      `CREATE TABLE IF NOT EXISTS org_git_credentials (
        name TEXT PRIMARY KEY NOT NULL,
        host TEXT NOT NULL DEFAULT 'github.com',
        repos_json TEXT NOT NULL DEFAULT '[]',
        username TEXT NOT NULL DEFAULT '',
        refreshable INTEGER NOT NULL DEFAULT 0,
        expires_at INTEGER NOT NULL DEFAULT 0,
        encrypted_secret TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS org_shared_threads (
        thread_id TEXT PRIMARY KEY NOT NULL,
        owner_user_id TEXT NOT NULL,
        owner_github_login TEXT NOT NULL,
        project_id TEXT NOT NULL,
        title TEXT NOT NULL,
        visibility TEXT NOT NULL,
        summary_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS org_shared_thread_grants (
        thread_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (thread_id, user_id)
      )`,
    ],
  },
  {
    id: "002_repo_base_snapshots",
    statements: [
      `ALTER TABLE org_projects ADD COLUMN base_snapshot_id TEXT`,
      `ALTER TABLE org_projects ADD COLUMN base_snapshot_image TEXT`,
      `ALTER TABLE org_projects ADD COLUMN base_snapshot_at INTEGER`,
    ],
  },
  {
    id: "003_repo_base_snapshot_token",
    statements: [`ALTER TABLE org_projects ADD COLUMN base_snapshot_daemon_token TEXT`],
  },
  {
    id: "004_project_metadata_json",
    statements: [`ALTER TABLE org_projects ADD COLUMN metadata_json TEXT NOT NULL DEFAULT '{}'`],
  },
  {
    id: "005_org_auth_sessions",
    statements: [
      `CREATE TABLE IF NOT EXISTS revoked_sessions (
        session_id TEXT PRIMARY KEY NOT NULL,
        user_id TEXT NOT NULL,
        revoked_at INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS pairing_links (
        id TEXT PRIMARY KEY NOT NULL,
        code_hash TEXT UNIQUE NOT NULL,
        user_id TEXT NOT NULL,
        org_id TEXT NOT NULL,
        org_slug TEXT NOT NULL,
        org_name TEXT NOT NULL,
        github_login TEXT NOT NULL,
        display_name TEXT NOT NULL,
        avatar_url TEXT,
        email TEXT,
        label TEXT,
        scopes_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        consumed_at INTEGER
      )`,
      `CREATE INDEX IF NOT EXISTS idx_org_pairing_links_user ON pairing_links (user_id, expires_at)`,
      `CREATE TABLE IF NOT EXISTS paired_sessions (
        session_id TEXT PRIMARY KEY NOT NULL,
        user_id TEXT NOT NULL,
        org_id TEXT NOT NULL,
        method TEXT NOT NULL,
        scopes_json TEXT NOT NULL,
        proof_key_thumbprint TEXT,
        client_label TEXT,
        client_device_type TEXT NOT NULL DEFAULT 'unknown',
        client_os TEXT,
        client_browser TEXT,
        user_agent TEXT,
        issued_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        last_connected_at INTEGER,
        revoked_at INTEGER
      )`,
      `CREATE INDEX IF NOT EXISTS idx_org_paired_sessions_user ON paired_sessions (user_id, revoked_at)`,
      `CREATE TABLE IF NOT EXISTS consumed_ws_tickets (
        ticket_id TEXT PRIMARY KEY NOT NULL,
        expires_at INTEGER NOT NULL
      )`,
    ],
  },
  {
    id: "006_bouncer_rbac",
    statements: [
      `ALTER TABLE org_members ADD COLUMN roles_json TEXT NOT NULL DEFAULT '["member"]'`,
      `ALTER TABLE org_members ADD COLUMN permissions_json TEXT NOT NULL DEFAULT '[]'`,
    ],
  },
  {
    id: "007_org_sandbox_config",
    statements: [
      `CREATE TABLE IF NOT EXISTS org_sandbox_config (
        id TEXT PRIMARY KEY NOT NULL,
        backend TEXT NOT NULL,
        hotbed_url TEXT,
        encrypted_hotbed_token TEXT,
        hotbed_project TEXT,
        hotbed_arch TEXT,
        sync_hotbed_projects INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      )`,
    ],
  },
  {
    id: "008_org_maintenance",
    statements: [
      `CREATE TABLE IF NOT EXISTS org_maintenance (
        key TEXT PRIMARY KEY NOT NULL,
        completed_at INTEGER NOT NULL
      )`,
    ],
  },
  {
    id: "009_multiplayer_acl",
    statements: [
      `ALTER TABLE org_shared_threads ADD COLUMN org_role TEXT NOT NULL DEFAULT 'view'`,
      `ALTER TABLE org_shared_threads ADD COLUMN owner_display_name TEXT`,
      `ALTER TABLE org_shared_threads ADD COLUMN owner_avatar_url TEXT`,
      `ALTER TABLE org_shared_threads ADD COLUMN sandbox_id TEXT`,
      `ALTER TABLE org_shared_threads ADD COLUMN branch TEXT`,
      `ALTER TABLE org_shared_threads ADD COLUMN live_status TEXT NOT NULL DEFAULT 'idle'`,
      `ALTER TABLE org_shared_threads ADD COLUMN shell_json TEXT`,
      `UPDATE org_shared_threads SET org_role = 'none' WHERE visibility = 'members'`,
      `ALTER TABLE org_shared_thread_grants ADD COLUMN role TEXT NOT NULL DEFAULT 'view'`,
    ],
  },
];

function matchRepoScore(patterns: ReadonlyArray<string>, repoFullName: string): number {
  if (patterns.length === 0) return 1;
  const full = repoFullName.toLowerCase();
  const [owner] = full.split("/");
  const wild = owner ? `${owner}/*` : "";
  let best = 0;
  for (const raw of patterns) {
    const p = raw.trim().toLowerCase();
    if (p === full) return 3;
    if (wild && p === wild && best < 2) best = 2;
  }
  return best;
}

/**
 * Per-organization SQLite Durable Object (`orgId`).
 * Owns org profile, members, GitHub repo projects, Hotbed-style org GitHub credentials
 * (mintGitToken + proxyGitHubAPI), and the org's read-only shared thread catalog.
 * Accessed exclusively via Workers RPC.
 */
export class OrgDO extends DurableObject<AppEnv> {
  constructor(ctx: DurableObjectState, env: AppEnv) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      runSqlMigrations(this.ctx.storage.sql, MIGRATIONS);
    });
  }

  private getOrgId(): string {
    const row = this.ctx.storage.sql
      .exec<{ org_id: string }>("SELECT org_id FROM org_profile WHERE id = 'org'")
      .toArray()[0];
    return row?.org_id ?? "";
  }

  async ensureOrg(input: {
    readonly orgId: string;
    readonly slug: string;
    readonly name: string;
    readonly isPersonal: boolean;
  }): Promise<void> {
    const now = Date.now();
    this.ctx.storage.sql.exec(
      `INSERT INTO org_profile (id, org_id, slug, name, is_personal, created_at, updated_at)
       VALUES ('org', ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         slug = excluded.slug,
         name = excluded.name,
         updated_at = excluded.updated_at`,
      input.orgId,
      input.slug,
      input.name,
      input.isPersonal ? 1 : 0,
      now,
      now,
    );
  }

  async upsertMember(input: {
    readonly userId: string;
    readonly githubLogin?: string;
    readonly displayName?: string;
    readonly avatarUrl?: string | null;
    readonly email?: string | null;
    readonly role: string;
    readonly roles?: ReadonlyArray<string>;
    readonly permissions?: ReadonlyArray<string>;
    readonly status?: "active" | "inactive" | "pending" | "removed";
  }): Promise<void> {
    const now = Date.now();
    const role = input.role.trim() || "member";
    const roles = input.roles && input.roles.length > 0 ? [...input.roles] : [role];
    const permissions = input.permissions ? [...input.permissions] : [];
    const status = input.status ?? "active";
    this.ctx.storage.sql.exec(
      `INSERT INTO org_members (user_id, github_login, display_name, avatar_url, email, role, roles_json, permissions_json, status, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         github_login = CASE WHEN excluded.github_login != '' THEN excluded.github_login ELSE org_members.github_login END,
         display_name = CASE WHEN excluded.display_name != '' THEN excluded.display_name ELSE org_members.display_name END,
         avatar_url = COALESCE(excluded.avatar_url, org_members.avatar_url),
         email = COALESCE(excluded.email, org_members.email),
         role = excluded.role,
         roles_json = excluded.roles_json,
         permissions_json = excluded.permissions_json,
         status = excluded.status,
         updated_at = excluded.updated_at`,
      input.userId,
      input.githubLogin ?? "",
      input.displayName ?? "",
      input.avatarUrl ?? null,
      input.email ?? null,
      role,
      JSON.stringify(roles),
      JSON.stringify(permissions),
      status,
      now,
    );
  }

  async setMemberStatus(
    userId: string,
    status: "active" | "inactive" | "pending" | "removed",
  ): Promise<void> {
    this.ctx.storage.sql.exec(
      "UPDATE org_members SET status = ?, updated_at = ? WHERE user_id = ?",
      status,
      Date.now(),
      userId,
    );
  }

  async removeMember(userId: string): Promise<void> {
    await this.setMemberStatus(userId, "removed");
  }

  async isActiveMember(userId: string): Promise<boolean> {
    const row = this.ctx.storage.sql
      .exec<{ status: string }>("SELECT status FROM org_members WHERE user_id = ?", userId)
      .toArray()[0];
    return row?.status === "active";
  }

  async getMember(userId: string): Promise<OrgMemberRecord | null> {
    const row = this.ctx.storage.sql
      .exec<{
        user_id: string;
        github_login: string;
        display_name: string;
        avatar_url: string | null;
        email: string | null;
        role: string;
        roles_json: string | null;
        permissions_json: string | null;
        status: string;
        updated_at: number;
      }>("SELECT * FROM org_members WHERE user_id = ? LIMIT 1", userId)
      .toArray()[0];
    if (!row) return null;
    const role = row.role || "member";
    const parsedRoles = row.roles_json ? parseScopesJson(row.roles_json) : [];
    const roles = parsedRoles.length > 0 ? parsedRoles : [role];
    const permissions = row.permissions_json ? parseScopesJson(row.permissions_json) : [];
    const status =
      row.status === "active" ||
      row.status === "inactive" ||
      row.status === "pending" ||
      row.status === "removed"
        ? row.status
        : "inactive";
    return {
      userId: row.user_id,
      githubLogin: row.github_login,
      displayName: row.display_name,
      avatarUrl: row.avatar_url,
      email: row.email,
      role,
      roles,
      permissions,
      status,
      updatedAt: row.updated_at,
    };
  }

  async updateMemberProfile(
    userId: string,
    patch: { readonly displayName?: string; readonly avatarUrl?: string | null },
  ): Promise<{
    readonly userId: string;
    readonly displayName: string;
    readonly avatarUrl: string | null;
    readonly githubLogin: string;
  } | null> {
    const existing = await this.getMember(userId);
    if (!existing) return null;
    const nextDisplayName =
      patch.displayName !== undefined && patch.displayName.trim().length > 0
        ? patch.displayName.trim().slice(0, 128)
        : existing.displayName;
    const nextAvatarUrl =
      patch.avatarUrl !== undefined
        ? patch.avatarUrl && patch.avatarUrl.trim().length > 0
          ? patch.avatarUrl.trim().slice(0, 2048)
          : null
        : existing.avatarUrl;
    const now = Date.now();
    this.ctx.storage.sql.exec(
      `UPDATE org_members SET display_name = ?, avatar_url = ?, updated_at = ? WHERE user_id = ?`,
      nextDisplayName,
      nextAvatarUrl,
      now,
      userId,
    );
    this.ctx.storage.sql.exec(
      `UPDATE org_shared_threads SET owner_display_name = ?, owner_avatar_url = ? WHERE owner_user_id = ?`,
      nextDisplayName,
      nextAvatarUrl,
      userId,
    );
    return {
      userId,
      displayName: nextDisplayName,
      avatarUrl: nextAvatarUrl,
      githubLogin: existing.githubLogin,
    };
  }

  async listMembers(): Promise<Array<OrgMemberRecord>> {
    return this.ctx.storage.sql
      .exec<{
        user_id: string;
        github_login: string;
        display_name: string;
        avatar_url: string | null;
        email: string | null;
        role: string;
        roles_json: string | null;
        permissions_json: string | null;
        status: string;
        updated_at: number;
      }>("SELECT * FROM org_members WHERE status = 'active' ORDER BY display_name ASC, user_id ASC")
      .toArray()
      .map((row) => {
        const role = row.role || "member";
        const parsedRoles = row.roles_json ? parseScopesJson(row.roles_json) : [];
        const roles = parsedRoles.length > 0 ? parsedRoles : [role];
        const permissions = row.permissions_json ? parseScopesJson(row.permissions_json) : [];
        return {
          userId: row.user_id,
          githubLogin: row.github_login,
          displayName: row.display_name,
          avatarUrl: row.avatar_url,
          email: row.email,
          role,
          roles,
          permissions,
          status: "active" as const,
          updatedAt: row.updated_at,
        };
      });
  }

  // ── Projects (GitHub Repositories) ────────────────────────────────────

  private mapProjectRow(
    orgId: string,
    row: {
      id: string;
      title: string;
      repo_full_name: string | null;
      default_branch: string;
      workspace_root: string;
      scripts_json: string;
      metadata_json?: string | null;
      base_snapshot_id: string | null;
      base_snapshot_image: string | null;
      base_snapshot_daemon_token: string | null;
      base_snapshot_at: number | null;
      created_at: number;
      updated_at: number;
      deleted_at: number | null;
    },
  ): StoredOrgProject {
    return {
      id: row.id,
      orgId,
      title: row.title,
      repoFullName: row.repo_full_name,
      defaultBranch: row.default_branch,
      workspaceRoot: row.workspace_root,
      scriptsJson: row.scripts_json,
      metadataJson: row.metadata_json ?? "{}",
      baseSnapshotId: row.base_snapshot_id ?? null,
      baseSnapshotImage: row.base_snapshot_image ?? null,
      baseSnapshotDaemonToken: row.base_snapshot_daemon_token ?? null,
      baseSnapshotAt: row.base_snapshot_at ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      deletedAt: row.deleted_at,
    };
  }

  async getProject(projectId: string): Promise<StoredOrgProject | null> {
    const orgId = this.getOrgId();
    const row = this.ctx.storage.sql
      .exec<{
        id: string;
        title: string;
        repo_full_name: string | null;
        default_branch: string;
        workspace_root: string;
        scripts_json: string;
        metadata_json: string | null;
        base_snapshot_id: string | null;
        base_snapshot_image: string | null;
        base_snapshot_daemon_token: string | null;
        base_snapshot_at: number | null;
        created_at: number;
        updated_at: number;
        deleted_at: number | null;
      }>("SELECT * FROM org_projects WHERE id = ? AND deleted_at IS NULL", projectId)
      .toArray()[0];
    return row ? this.mapProjectRow(orgId, row) : null;
  }

  async getProjectByWorkspaceRoot(workspaceRoot: string): Promise<StoredOrgProject | null> {
    const orgId = this.getOrgId();
    const row = this.ctx.storage.sql
      .exec<{
        id: string;
        title: string;
        repo_full_name: string | null;
        default_branch: string;
        workspace_root: string;
        scripts_json: string;
        metadata_json: string | null;
        base_snapshot_id: string | null;
        base_snapshot_image: string | null;
        base_snapshot_daemon_token: string | null;
        base_snapshot_at: number | null;
        created_at: number;
        updated_at: number;
        deleted_at: number | null;
      }>(
        "SELECT * FROM org_projects WHERE workspace_root = ? AND deleted_at IS NULL",
        workspaceRoot,
      )
      .toArray()[0];
    return row ? this.mapProjectRow(orgId, row) : null;
  }

  async setProjectBaseSnapshot(input: {
    readonly projectId: string;
    readonly snapshotId: string;
    readonly snapshotImage: string;
    readonly daemonToken?: string | null;
  }): Promise<void> {
    const now = Date.now();
    this.ctx.storage.sql.exec(
      `UPDATE org_projects
       SET base_snapshot_id = ?, base_snapshot_image = ?, base_snapshot_daemon_token = ?, base_snapshot_at = ?, updated_at = ?
       WHERE id = ?`,
      input.snapshotId,
      input.snapshotImage,
      input.daemonToken ?? null,
      now,
      now,
      input.projectId,
    );
  }

  async listProjects(includeDeleted = false): Promise<Array<StoredOrgProject>> {
    const orgId = this.getOrgId();
    const query = includeDeleted
      ? "SELECT * FROM org_projects ORDER BY created_at ASC"
      : "SELECT * FROM org_projects WHERE deleted_at IS NULL ORDER BY created_at ASC";
    return this.ctx.storage.sql
      .exec<{
        id: string;
        title: string;
        repo_full_name: string | null;
        default_branch: string;
        workspace_root: string;
        scripts_json: string;
        metadata_json: string | null;
        base_snapshot_id: string | null;
        base_snapshot_image: string | null;
        base_snapshot_daemon_token: string | null;
        base_snapshot_at: number | null;
        created_at: number;
        updated_at: number;
        deleted_at: number | null;
      }>(query)
      .toArray()
      .map((row) => this.mapProjectRow(orgId, row));
  }

  async createProject(input: {
    readonly projectId?: string;
    readonly title: string;
    readonly repoFullName?: string | null;
    readonly workspaceRoot?: string;
    readonly defaultBranch?: string;
    readonly scriptsJson?: string;
    readonly metadataJson?: string;
  }): Promise<StoredOrgProject> {
    const now = Date.now();
    const orgId = this.getOrgId();
    const normalizedRepo = input.repoFullName
      ? normalizeRepoFullName(input.repoFullName)
      : input.workspaceRoot
        ? normalizeRepoFullName(
            input.workspaceRoot.replace(/^\/workspace\//, "").replaceAll("__", "/"),
          )
        : null;

    const workspaceRoot = normalizedRepo
      ? workspaceRootForRepo(normalizedRepo)
      : input.workspaceRoot?.trim() ||
        `/workspace/${input.title.trim().replace(/[^a-zA-Z0-9._-]+/g, "-")}`;

    const existing = this.ctx.storage.sql
      .exec<{ id: string }>(
        "SELECT id FROM org_projects WHERE workspace_root = ? AND deleted_at IS NULL",
        workspaceRoot,
      )
      .toArray()[0];
    if (existing) {
      const projects = await this.listProjects(true);
      const found = projects.find((p) => p.id === existing.id);
      if (found) return found;
    }

    const id = input.projectId ?? `prj_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
    const title = input.title.trim() || normalizedRepo?.split("/")[1] || "workspace";
    const defaultBranch = input.defaultBranch?.trim() || "main";
    const scriptsJson = input.scriptsJson ?? "[]";
    const metadataJson = input.metadataJson ?? "{}";

    this.ctx.storage.sql.exec(
      `INSERT INTO org_projects (id, title, repo_full_name, default_branch, workspace_root, scripts_json, metadata_json, created_at, updated_at, deleted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      id,
      title,
      normalizedRepo,
      defaultBranch,
      workspaceRoot,
      scriptsJson,
      metadataJson,
      now,
      now,
    );

    const project: StoredOrgProject = {
      id,
      orgId,
      title,
      repoFullName: normalizedRepo,
      defaultBranch,
      workspaceRoot,
      scriptsJson,
      metadataJson,
      baseSnapshotId: null,
      baseSnapshotImage: null,
      baseSnapshotDaemonToken: null,
      baseSnapshotAt: null,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    };

    return project;
  }

  async updateProject(input: {
    readonly projectId: string;
    readonly title?: string;
    readonly workspaceRoot?: string;
    readonly scriptsJson?: string;
    readonly metadataPatch?: Record<string, unknown>;
    readonly trackFolders?: ReadonlyArray<Record<string, unknown>>;
    readonly untrackFolders?: ReadonlyArray<string>;
  }): Promise<StoredOrgProject | null> {
    const existing = await this.getProject(input.projectId);
    if (!existing) return null;
    const now = Date.now();
    const title = input.title?.trim() || existing.title;
    const workspaceRoot = input.workspaceRoot?.trim() || existing.workspaceRoot;
    const scriptsJson = input.scriptsJson ?? existing.scriptsJson;
    let currentMeta: Record<string, unknown> = {};
    try {
      currentMeta = JSON.parse(existing.metadataJson ?? "{}") as Record<string, unknown>;
    } catch {
      currentMeta = {};
    }
    if (input.metadataPatch && Object.keys(input.metadataPatch).length > 0) {
      currentMeta = { ...currentMeta, ...input.metadataPatch };
    }
    if (input.trackFolders || input.untrackFolders) {
      const prevFolders = Array.isArray(currentMeta.trackedFolders)
        ? (currentMeta.trackedFolders as Array<Record<string, unknown>>)
        : [];
      const removeSet = new Set(input.untrackFolders ?? []);
      const nextMap = new Map<string, Record<string, unknown>>();
      for (const f of prevFolders) {
        const p = typeof f.path === "string" ? f.path : "";
        if (p && !removeSet.has(p)) nextMap.set(p, f);
      }
      for (const f of input.trackFolders ?? []) {
        const p = typeof f.path === "string" ? f.path : "";
        if (p && !removeSet.has(p)) nextMap.set(p, f);
      }
      currentMeta.trackedFolders = [...nextMap.values()];
    }
    const metadataJson = JSON.stringify(currentMeta);
    this.ctx.storage.sql.exec(
      "UPDATE org_projects SET title = ?, workspace_root = ?, scripts_json = ?, metadata_json = ?, updated_at = ? WHERE id = ?",
      title,
      workspaceRoot,
      scriptsJson,
      metadataJson,
      now,
      input.projectId,
    );
    return { ...existing, title, workspaceRoot, scriptsJson, metadataJson, updatedAt: now };
  }

  async hasSharedThreadsForProject(projectId: string): Promise<boolean> {
    const row = this.ctx.storage.sql
      .exec<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt FROM org_shared_threads WHERE project_id = ?`,
        projectId,
      )
      .toArray()[0];
    return (row?.cnt ?? 0) > 0;
  }

  async deleteProject(projectId: string): Promise<boolean> {
    const now = Date.now();
    const res = this.ctx.storage.sql.exec(
      "UPDATE org_projects SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL",
      now,
      now,
      projectId,
    );
    return res.rowsWritten > 0;
  }

  // ── Hotbed-style Org GitHub Credentials & API Delegation ──────────────

  async putGitCredential(input: {
    readonly name: string;
    readonly host?: string;
    readonly repos?: ReadonlyArray<string>;
    readonly username?: string;
    readonly token: string;
    readonly refreshToken?: string | null;
    readonly expiresAt?: number;
  }): Promise<OrgGitCredentialSummary> {
    const now = Date.now();
    const host = (input.host ?? "github.com").trim().toLowerCase();
    const repos = (input.repos ?? []).map((r) => r.trim()).filter(Boolean);
    const secret: StoredOrgGitSecret = {
      token: input.token,
      refreshToken: input.refreshToken ?? null,
      clientId: resolveGitHubClientId(this.env.GITHUB_CLIENT_ID),
      tokenExpiresAt: input.expiresAt ?? 0,
    };
    const encrypted = await encryptJson(
      this.env.CREDENTIAL_ENCRYPTION_KEY,
      `dockyard7-org-git:${input.name}`,
      secret,
    );
    this.ctx.storage.sql.exec(
      `INSERT INTO org_git_credentials (name, host, repos_json, username, refreshable, expires_at, encrypted_secret, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(name) DO UPDATE SET
         host = excluded.host,
         repos_json = excluded.repos_json,
         username = excluded.username,
         refreshable = excluded.refreshable,
         expires_at = excluded.expires_at,
         encrypted_secret = excluded.encrypted_secret,
         updated_at = excluded.updated_at`,
      input.name,
      host,
      JSON.stringify(repos),
      input.username ?? "",
      input.refreshToken ? 1 : 0,
      input.expiresAt ?? 0,
      encrypted,
      now,
    );
    return {
      name: input.name,
      host,
      repos,
      username: input.username ?? "",
      refreshable: Boolean(input.refreshToken),
      expiresAt: input.expiresAt ?? 0,
      updatedAt: now,
    };
  }

  async listGitCredentials(): Promise<Array<OrgGitCredentialSummary>> {
    return this.ctx.storage.sql
      .exec<{
        name: string;
        host: string;
        repos_json: string;
        username: string;
        refreshable: number;
        expires_at: number;
        updated_at: number;
      }>(
        "SELECT name, host, repos_json, username, refreshable, expires_at, updated_at FROM org_git_credentials ORDER BY name",
      )
      .toArray()
      .map((row) => ({
        name: row.name,
        host: row.host,
        repos: JSON.parse(row.repos_json) as Array<string>,
        username: row.username,
        refreshable: row.refreshable === 1,
        expiresAt: row.expires_at,
        updatedAt: row.updated_at,
      }));
  }

  async mintGitToken(input: {
    readonly repoFullName: string;
    readonly fallbackUserId?: string;
  }): Promise<{
    readonly host: string;
    readonly repository: string;
    readonly username: string;
    readonly token: string;
    readonly expiresAt: number;
    readonly source: string;
  }> {
    const normalized = normalizeRepoFullName(input.repoFullName) ?? input.repoFullName;
    const rows = this.ctx.storage.sql
      .exec<{
        name: string;
        host: string;
        repos_json: string;
        username: string;
        encrypted_secret: string;
      }>(
        "SELECT name, host, repos_json, username, encrypted_secret FROM org_git_credentials WHERE host = 'github.com'",
      )
      .toArray();

    let best: (typeof rows)[number] | null = null;
    let bestScore = 0;
    for (const row of rows) {
      const patterns = JSON.parse(row.repos_json) as Array<string>;
      const score = matchRepoScore(patterns, normalized);
      if (score > bestScore) {
        best = row;
        bestScore = score;
      }
    }

    if (best) {
      const secret = await decryptJson<StoredOrgGitSecret>(
        this.env.CREDENTIAL_ENCRYPTION_KEY,
        `dockyard7-org-git:${best.name}`,
        best.encrypted_secret,
      );
      if (secret?.token) {
        const now = Date.now();
        if (
          secret.refreshToken &&
          secret.tokenExpiresAt &&
          secret.tokenExpiresAt <= now + GITHUB_OAUTH_REFRESH_LEAD_MS
        ) {
          const refreshed = await refreshGitHubOAuthToken(
            secret.clientId || resolveGitHubClientId(this.env.GITHUB_CLIENT_ID),
            secret.refreshToken,
            this.env.GITHUB_CLIENT_SECRET,
          );
          await this.putGitCredential({
            name: best.name,
            host: best.host,
            repos: JSON.parse(best.repos_json) as Array<string>,
            username: best.username,
            token: refreshed.accessToken,
            refreshToken: refreshed.refreshToken,
            expiresAt: refreshed.expiresAt,
          });
          return {
            host: best.host,
            repository: normalized,
            username: GIT_HTTPS_USERNAME,
            token: refreshed.accessToken,
            expiresAt: refreshed.expiresAt || now + GITHUB_TOKEN_LEASE_TTL_MS,
            source: `org:${best.name}`,
          };
        }
        return {
          host: best.host,
          repository: normalized,
          username: GIT_HTTPS_USERNAME,
          token: secret.token,
          expiresAt: secret.tokenExpiresAt || now + GITHUB_TOKEN_LEASE_TTL_MS,
          source: `org:${best.name}`,
        };
      }
    }

    // Fallback to the acting member's org-scoped GitHub OAuth token in OrgMemberDO
    if (input.fallbackUserId) {
      const orgId = this.getOrgId();
      const userTok = orgId
        ? await orgMemberStub(this.env, orgId, input.fallbackUserId).getFreshGitHubToken(
            input.fallbackUserId,
          )
        : null;
      if (userTok) {
        return {
          host: "github.com",
          repository: normalized,
          username: GIT_HTTPS_USERNAME,
          token: userTok.token,
          expiresAt: Date.now() + GITHUB_TOKEN_LEASE_TTL_MS,
          source: `user:@${userTok.githubLogin}`,
        };
      }
    }

    throw new Error(`No GitHub credential configured for ${normalized}`);
  }

  async proxyGitHubAPI(input: {
    readonly method: string;
    readonly path: string;
    readonly repoFullName?: string;
    readonly headers?: ReadonlyArray<string>;
    readonly body?: string;
    readonly fallbackUserId?: string;
  }): Promise<{
    readonly statusCode: number;
    readonly headers: Array<string>;
    readonly body: string;
  }> {
    const path = input.path.trim();
    if (!path.startsWith("/") || path.startsWith("//") || path.includes("://")) {
      throw new Error(`Invalid GitHub API path: ${path}`);
    }
    const minted = await this.mintGitToken({
      repoFullName: input.repoFullName ?? "",
      ...(input.fallbackUserId ? { fallbackUserId: input.fallbackUserId } : {}),
    });

    const headers = new Headers();
    for (const h of input.headers ?? []) {
      const idx = h.indexOf(":");
      if (idx <= 0) continue;
      const k = h.slice(0, idx).trim();
      const v = h.slice(idx + 1).trim();
      if (["authorization", "cookie", "host", "content-length"].includes(k.toLowerCase())) {
        continue;
      }
      headers.append(k, v);
    }
    if (!headers.has("Accept")) headers.set("Accept", "application/vnd.github+json");
    if (!headers.has("X-GitHub-Api-Version")) headers.set("X-GitHub-Api-Version", "2022-11-28");
    if (!headers.has("Content-Type") && input.body) {
      headers.set("Content-Type", "application/json");
    }
    headers.set("Authorization", `Bearer ${minted.token}`);
    headers.set("User-Agent", "dockyard7");

    const method = input.method.toUpperCase();
    const res = await fetch(`https://api.github.com${path}`, {
      method,
      headers,
      ...(input.body && method !== "GET" && method !== "HEAD" ? { body: input.body } : {}),
    });
    const outHeaders: Array<string> = [];
    res.headers.forEach((v, k) => {
      if (k.toLowerCase() === "set-cookie" || k.toLowerCase() === "authorization") return;
      outHeaders.push(`${k}: ${v}`);
    });
    return {
      statusCode: res.status,
      headers: outHeaders,
      body: await res.text(),
    };
  }

  // ── Multiplayer Shared Threads ACL & Catalog ──────────────────────────

  private listGrantsForThread(threadId: string): Array<ThreadMemberGrant> {
    return this.ctx.storage.sql
      .exec<{ user_id: string; role: string | null }>(
        `SELECT user_id, role FROM org_shared_thread_grants WHERE thread_id = ? ORDER BY user_id ASC`,
        threadId,
      )
      .toArray()
      .map((row) => ({
        userId: row.user_id,
        role: row.role === "collaborate" ? ("collaborate" as const) : ("view" as const),
      }));
  }

  private resolveOwnerDisplay(row: {
    readonly owner_user_id: string;
    readonly owner_github_login: string;
    readonly owner_display_name: string | null;
    readonly owner_avatar_url: string | null;
  }): { readonly displayName: string; readonly avatarUrl: string | null } {
    if (row.owner_display_name && row.owner_display_name.trim().length > 0) {
      return {
        displayName: row.owner_display_name.trim(),
        avatarUrl: row.owner_avatar_url ?? null,
      };
    }
    const member = this.ctx.storage.sql
      .exec<{ display_name: string; avatar_url: string | null }>(
        `SELECT display_name, avatar_url FROM org_members WHERE user_id = ? LIMIT 1`,
        row.owner_user_id,
      )
      .toArray()[0];
    const displayName =
      member?.display_name?.trim() ||
      (row.owner_github_login ? `@${row.owner_github_login}` : row.owner_user_id);
    return {
      displayName,
      avatarUrl: row.owner_avatar_url ?? member?.avatar_url ?? null,
    };
  }

  async getThreadAccess(
    threadId: string,
    userId: string,
  ): Promise<SharedThreadAccessRecord | null> {
    const row = this.ctx.storage.sql
      .exec<{
        thread_id: string;
        owner_user_id: string;
        owner_github_login: string;
        owner_display_name: string | null;
        owner_avatar_url: string | null;
        sandbox_id: string | null;
        project_id: string;
        title: string;
        branch: string | null;
        visibility: string;
        org_role: string | null;
        live_status: string | null;
        shell_json: string | null;
        updated_at: number;
      }>(
        `SELECT thread_id, owner_user_id, owner_github_login, owner_display_name, owner_avatar_url,
                sandbox_id, project_id, title, branch, visibility, org_role, live_status, shell_json, updated_at
         FROM org_shared_threads WHERE thread_id = ? LIMIT 1`,
        threadId,
      )
      .toArray()[0];
    if (!row) return null;

    const orgRole = normalizeThreadOrgRole(row.org_role, row.visibility);
    const grants = this.listGrantsForThread(threadId);
    const grant = grants.find((g) => g.userId === userId) ?? null;
    const isActiveOrgMember =
      userId === row.owner_user_id ? true : await this.isActiveMember(userId);
    const role = resolveThreadAccessRole({
      userId,
      ownerUserId: row.owner_user_id,
      isActiveOrgMember,
      orgRole,
      grantRole: grant?.role ?? null,
    });
    const ownerInfo = this.resolveOwnerDisplay(row);
    const visibility: "org" | "members" = orgRole !== "none" ? "org" : "members";

    return {
      threadId: row.thread_id,
      role,
      orgRole,
      visibility,
      ownerUserId: row.owner_user_id,
      ownerGithubLogin: row.owner_github_login,
      ownerDisplayName: ownerInfo.displayName,
      ownerAvatarUrl: ownerInfo.avatarUrl,
      sandboxId: row.sandbox_id ?? null,
      projectId: row.project_id,
      title: row.title,
      branch: row.branch ?? null,
      liveStatus: row.live_status || "idle",
      shellJson: row.shell_json ?? null,
      grants,
      updatedAt: row.updated_at,
    };
  }

  async publishSharedThread(input: {
    readonly threadId?: string;
    readonly ownerUserId?: string;
    readonly ownerGithubLogin?: string;
    readonly ownerDisplayName?: string | null;
    readonly ownerAvatarUrl?: string | null;
    readonly sandboxId?: string | null;
    readonly projectId?: string;
    readonly title?: string;
    readonly branch?: string | null;
    readonly liveStatus?: string;
    readonly shellJson?: string | null;
    readonly summary?: StoredThreadSummary;
    readonly orgRole?: ThreadOrgRole;
    readonly grants?: ReadonlyArray<ThreadMemberGrant>;
    readonly visibility?: "org" | "members";
    readonly granteeUserIds?: ReadonlyArray<string>;
  }): Promise<void> {
    const threadId = input.threadId ?? input.summary?.id ?? "";
    const ownerUserId = input.ownerUserId ?? input.summary?.ownerUserId ?? "";
    if (!threadId || !ownerUserId) {
      throw new Error("threadId and ownerUserId are required to publish a shared thread.");
    }

    const existing = this.ctx.storage.sql
      .exec<{
        owner_user_id: string;
        owner_display_name: string | null;
        owner_avatar_url: string | null;
        sandbox_id: string | null;
        branch: string | null;
        live_status: string | null;
        shell_json: string | null;
        summary_json: string;
      }>(
        `SELECT owner_user_id, owner_display_name, owner_avatar_url, sandbox_id, branch, live_status, shell_json, summary_json
         FROM org_shared_threads WHERE thread_id = ? LIMIT 1`,
        threadId,
      )
      .toArray()[0];
    if (existing && existing.owner_user_id !== ownerUserId) {
      throw new Error("Only the thread owner can modify sharing settings.");
    }

    const orgRole = normalizeThreadOrgRole(input.orgRole, input.visibility);
    const grantsProvided = input.grants !== undefined || input.granteeUserIds !== undefined;
    const effectiveGrants = grantsProvided
      ? normalizeThreadMemberGrants(input.grants, input.granteeUserIds, ownerUserId)
      : existing
        ? this.listGrantsForThread(threadId)
        : [];

    if (orgRole === "none" && effectiveGrants.length === 0) {
      await this.unshareThread(threadId, ownerUserId);
      return;
    }

    const now = Date.now();
    const visibility: "org" | "members" = orgRole !== "none" ? "org" : "members";
    const ownerGithubLogin = input.ownerGithubLogin ?? input.summary?.ownerGithubLogin ?? "";
    const ownerMember = await this.getMember(ownerUserId);
    const ownerDisplayName =
      input.ownerDisplayName?.trim() ||
      existing?.owner_display_name?.trim() ||
      ownerMember?.displayName?.trim() ||
      (ownerGithubLogin ? `@${ownerGithubLogin}` : ownerUserId);
    const ownerAvatarUrl =
      input.ownerAvatarUrl !== undefined
        ? input.ownerAvatarUrl
        : (existing?.owner_avatar_url ?? ownerMember?.avatarUrl ?? null);
    const projectId = input.projectId ?? input.summary?.projectId ?? "unknown";
    const title = input.title?.trim() || input.summary?.title || "Shared thread";
    const branch =
      input.branch !== undefined
        ? input.branch
        : (input.summary?.branch ?? existing?.branch ?? null);
    const sandboxId =
      input.sandboxId !== undefined ? input.sandboxId : (existing?.sandbox_id ?? null);
    const liveStatus = input.liveStatus ?? input.summary?.status ?? existing?.live_status ?? "idle";
    const shellJson =
      input.shellJson !== undefined ? input.shellJson : (existing?.shell_json ?? null);
    const summaryJson = input.summary
      ? JSON.stringify(input.summary)
      : (existing?.summary_json ??
        JSON.stringify({
          id: threadId,
          orgId: this.getOrgId(),
          ownerUserId,
          ownerGithubLogin,
          projectId,
          title,
          providerInstanceId: "opencode",
          model: "workers-ai/@cf/zai-org/glm-4.7-flash",
          runtimeMode: "auto",
          interactionMode: "default",
          branch,
          worktreePath: null,
          visibility,
          status: "idle",
          itemCount: 0,
          lastMessageText: null,
          lastMessageRole: null,
          lastMessageAt: now,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          pinnedAt: null,
          deletedAt: null,
        } satisfies StoredThreadSummary));

    this.ctx.storage.sql.exec(
      `INSERT INTO org_shared_threads (
         thread_id, owner_user_id, owner_github_login, owner_display_name, owner_avatar_url,
         sandbox_id, project_id, title, branch, visibility, org_role, live_status, shell_json,
         summary_json, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(thread_id) DO UPDATE SET
         owner_github_login = excluded.owner_github_login,
         owner_display_name = excluded.owner_display_name,
         owner_avatar_url = excluded.owner_avatar_url,
         sandbox_id = COALESCE(excluded.sandbox_id, org_shared_threads.sandbox_id),
         project_id = excluded.project_id,
         title = excluded.title,
         branch = excluded.branch,
         visibility = excluded.visibility,
         org_role = excluded.org_role,
         live_status = excluded.live_status,
         shell_json = COALESCE(excluded.shell_json, org_shared_threads.shell_json),
         summary_json = excluded.summary_json,
         updated_at = excluded.updated_at
       WHERE org_shared_threads.owner_user_id = excluded.owner_user_id`,
      threadId,
      ownerUserId,
      ownerGithubLogin,
      ownerDisplayName,
      ownerAvatarUrl,
      sandboxId,
      projectId,
      title,
      branch,
      visibility,
      orgRole,
      liveStatus,
      shellJson,
      summaryJson,
      now,
    );

    if (grantsProvided) {
      this.ctx.storage.sql.exec(
        "DELETE FROM org_shared_thread_grants WHERE thread_id = ?",
        threadId,
      );
      for (const grant of effectiveGrants) {
        this.ctx.storage.sql.exec(
          "INSERT OR REPLACE INTO org_shared_thread_grants (thread_id, user_id, role, created_at) VALUES (?, ?, ?, ?)",
          threadId,
          grant.userId,
          grant.role,
          now,
        );
      }
    }
  }

  async updateSharedThreadLiveState(input: {
    readonly threadId: string;
    readonly ownerUserId: string;
    readonly title?: string;
    readonly branch?: string | null;
    readonly liveStatus?: string;
    readonly shellJson?: string | null;
    readonly projectId?: string;
    readonly sandboxId?: string | null;
  }): Promise<boolean> {
    const existing = this.ctx.storage.sql
      .exec<{
        owner_user_id: string;
        project_id: string;
        title: string;
        branch: string | null;
        live_status: string | null;
        shell_json: string | null;
        sandbox_id: string | null;
      }>(
        `SELECT owner_user_id, project_id, title, branch, live_status, shell_json, sandbox_id
         FROM org_shared_threads WHERE thread_id = ? LIMIT 1`,
        input.threadId,
      )
      .toArray()[0];
    if (!existing || existing.owner_user_id !== input.ownerUserId) {
      return false;
    }
    const nextProjectId = input.projectId?.trim() || existing.project_id;
    const nextTitle = input.title?.trim() || existing.title;
    const nextBranch = input.branch !== undefined ? input.branch : existing.branch;
    const nextStatus = input.liveStatus?.trim() || existing.live_status || "idle";
    const nextShellJson = input.shellJson !== undefined ? input.shellJson : existing.shell_json;
    const nextSandboxId = input.sandboxId !== undefined ? input.sandboxId : existing.sandbox_id;
    this.ctx.storage.sql.exec(
      `UPDATE org_shared_threads
       SET project_id = ?, title = ?, branch = ?, live_status = ?, shell_json = ?, sandbox_id = ?, updated_at = ?
       WHERE thread_id = ? AND owner_user_id = ?`,
      nextProjectId,
      nextTitle,
      nextBranch,
      nextStatus,
      nextShellJson,
      nextSandboxId,
      Date.now(),
      input.threadId,
      input.ownerUserId,
    );
    return true;
  }

  async unshareThread(threadId: string, ownerUserId: string): Promise<boolean> {
    const existing = this.ctx.storage.sql
      .exec<{ owner_user_id: string }>(
        `SELECT owner_user_id FROM org_shared_threads WHERE thread_id = ? LIMIT 1`,
        threadId,
      )
      .toArray()[0];
    if (!existing) return true;
    if (existing.owner_user_id !== ownerUserId) {
      return false;
    }
    this.ctx.storage.sql.exec(
      "DELETE FROM org_shared_threads WHERE thread_id = ? AND owner_user_id = ?",
      threadId,
      ownerUserId,
    );
    this.ctx.storage.sql.exec("DELETE FROM org_shared_thread_grants WHERE thread_id = ?", threadId);
    return true;
  }

  async listVisibleSharedThreads(userId: string): Promise<Array<VisibleSharedThreadEntry>> {
    const isActiveOrgMember = await this.isActiveMember(userId);
    const rows = this.ctx.storage.sql
      .exec<{
        thread_id: string;
        owner_user_id: string;
        owner_github_login: string;
        owner_display_name: string | null;
        owner_avatar_url: string | null;
        project_id: string;
        title: string;
        branch: string | null;
        visibility: string;
        org_role: string | null;
        live_status: string | null;
        shell_json: string | null;
        updated_at: number;
      }>(
        `SELECT thread_id, owner_user_id, owner_github_login, owner_display_name, owner_avatar_url,
                project_id, title, branch, visibility, org_role, live_status, shell_json, updated_at
         FROM org_shared_threads
         ORDER BY updated_at DESC`,
      )
      .toArray();
    if (rows.length === 0) return [];

    const grantRows = this.ctx.storage.sql
      .exec<{ thread_id: string; user_id: string; role: string | null }>(
        `SELECT thread_id, user_id, role FROM org_shared_thread_grants`,
      )
      .toArray();
    const grantCountByThread = new Map<string, number>();
    const userGrantByThread = new Map<string, ThreadGrantRole>();
    for (const g of grantRows) {
      grantCountByThread.set(g.thread_id, (grantCountByThread.get(g.thread_id) ?? 0) + 1);
      if (g.user_id === userId) {
        userGrantByThread.set(g.thread_id, g.role === "collaborate" ? "collaborate" : "view");
      }
    }

    const visible: Array<VisibleSharedThreadEntry> = [];
    for (const row of rows) {
      const orgRole = normalizeThreadOrgRole(row.org_role, row.visibility);
      const myRole = resolveThreadAccessRole({
        userId,
        ownerUserId: row.owner_user_id,
        isActiveOrgMember,
        orgRole,
        grantRole: userGrantByThread.get(row.thread_id) ?? null,
      });
      if (myRole === "none") continue;
      const ownerInfo = this.resolveOwnerDisplay(row);
      visible.push({
        threadId: row.thread_id,
        ownerUserId: row.owner_user_id,
        ownerGithubLogin: row.owner_github_login,
        ownerDisplayName: ownerInfo.displayName,
        ownerAvatarUrl: ownerInfo.avatarUrl,
        projectId: row.project_id,
        title: row.title,
        branch: row.branch ?? null,
        orgRole,
        myRole,
        visibility: orgRole !== "none" ? "org" : "members",
        liveStatus: row.live_status || "idle",
        grantCount: grantCountByThread.get(row.thread_id) ?? 0,
        shellJson: row.shell_json ?? null,
        updatedAt: row.updated_at,
      });
    }
    return visible;
  }

  async listSharedThreadAudienceUserIds(threadId: string): Promise<Array<string>> {
    const row = this.ctx.storage.sql
      .exec<{ owner_user_id: string; visibility: string; org_role: string | null }>(
        `SELECT owner_user_id, visibility, org_role FROM org_shared_threads WHERE thread_id = ? LIMIT 1`,
        threadId,
      )
      .toArray()[0];
    if (!row) return [];
    const orgRole = normalizeThreadOrgRole(row.org_role, row.visibility);
    if (orgRole === "view" || orgRole === "collaborate") {
      return this.ctx.storage.sql
        .exec<{ user_id: string }>(
          `SELECT user_id FROM org_members WHERE status = 'active' AND user_id != ?`,
          row.owner_user_id,
        )
        .toArray()
        .map((m) => m.user_id);
    }
    return this.ctx.storage.sql
      .exec<{ user_id: string }>(
        `SELECT g.user_id
         FROM org_shared_thread_grants g
         INNER JOIN org_members m ON m.user_id = g.user_id
         WHERE g.thread_id = ?
           AND g.user_id != ?
           AND m.status = 'active'
           AND COALESCE(g.role, 'view') IN ('view', 'collaborate')`,
        threadId,
        row.owner_user_id,
      )
      .toArray()
      .map((m) => m.user_id);
  }

  async listSharedThreadIdsForOwner(ownerUserId: string): Promise<Array<string>> {
    return this.ctx.storage.sql
      .exec<{ thread_id: string }>(
        `SELECT thread_id FROM org_shared_threads WHERE owner_user_id = ?`,
        ownerUserId,
      )
      .toArray()
      .map((r) => r.thread_id);
  }

  async listAllSharedThreadOwners(): Promise<
    Array<{ readonly threadId: string; readonly ownerUserId: string }>
  > {
    return this.ctx.storage.sql
      .exec<{ thread_id: string; owner_user_id: string }>(
        `SELECT thread_id, owner_user_id FROM org_shared_threads`,
      )
      .toArray()
      .map((r) => ({ threadId: r.thread_id, ownerUserId: r.owner_user_id }));
  }

  async getSharedThread(threadId: string): Promise<{
    readonly threadId: string;
    readonly ownerUserId: string;
    readonly ownerGithubLogin: string;
    readonly ownerDisplayName: string;
    readonly ownerAvatarUrl: string | null;
    readonly visibility: "org" | "members";
    readonly orgRole: ThreadOrgRole;
    readonly granteeUserIds: ReadonlyArray<string>;
    readonly grants: ReadonlyArray<ThreadMemberGrant>;
  } | null> {
    const row = this.ctx.storage.sql
      .exec<{
        thread_id: string;
        owner_user_id: string;
        owner_github_login: string;
        owner_display_name: string | null;
        owner_avatar_url: string | null;
        visibility: string;
        org_role: string | null;
      }>(
        `SELECT thread_id, owner_user_id, owner_github_login, owner_display_name, owner_avatar_url, visibility, org_role
         FROM org_shared_threads WHERE thread_id = ? LIMIT 1`,
        threadId,
      )
      .toArray()[0];
    if (!row) return null;
    const orgRole = normalizeThreadOrgRole(row.org_role, row.visibility);
    const grants = this.listGrantsForThread(threadId);
    const ownerInfo = this.resolveOwnerDisplay(row);
    return {
      threadId: row.thread_id,
      ownerUserId: row.owner_user_id,
      ownerGithubLogin: row.owner_github_login,
      ownerDisplayName: ownerInfo.displayName,
      ownerAvatarUrl: ownerInfo.avatarUrl,
      visibility: orgRole !== "none" ? "org" : "members",
      orgRole,
      granteeUserIds: grants.map((g) => g.userId),
      grants,
    };
  }

  async hasReadAccessToSharedThread(threadId: string, userId: string): Promise<boolean> {
    const access = await this.getThreadAccess(threadId, userId);
    return access !== null && access.role !== "none";
  }

  async getActiveMemberAccess(userId: string): Promise<ActiveMemberAccess | null> {
    const member = this.ctx.storage.sql
      .exec<{
        role: string;
        roles_json: string | null;
        permissions_json: string | null;
        status: string;
      }>(
        `SELECT role, roles_json, permissions_json, status FROM org_members WHERE user_id = ? LIMIT 1`,
        userId,
      )
      .toArray()[0];
    if (!member || member.status !== "active") return null;
    const role = member.role || "member";
    const parsedRoles = member.roles_json ? parseScopesJson(member.roles_json) : [];
    const roles = parsedRoles.length > 0 ? parsedRoles : [role];
    const permissions = member.permissions_json ? parseScopesJson(member.permissions_json) : [];
    return { role, roles, permissions, isAdmin: isDockyardOrgAdmin({ role, roles, permissions }) };
  }

  async getActiveMemberRole(userId: string): Promise<string | null> {
    const access = await this.getActiveMemberAccess(userId);
    return access?.role ?? null;
  }

  async revokeSession(sessionId: string, userId: string): Promise<void> {
    this.ctx.storage.sql.exec(
      `INSERT OR REPLACE INTO revoked_sessions (session_id, user_id, revoked_at) VALUES (?, ?, ?)`,
      sessionId,
      userId,
      Date.now(),
    );
  }

  async validateActiveSession(input: {
    readonly sessionId: string;
    readonly userId: string;
  }): Promise<({ readonly valid: true } & ActiveMemberAccess) | { readonly valid: false }> {
    const revoked = this.ctx.storage.sql
      .exec<{ session_id: string }>(
        `SELECT session_id FROM revoked_sessions WHERE session_id = ? LIMIT 1`,
        input.sessionId,
      )
      .toArray()[0];
    if (revoked) return { valid: false };
    const paired = this.ctx.storage.sql
      .exec<{ user_id: string; expires_at: number; revoked_at: number | null }>(
        `SELECT user_id, expires_at, revoked_at FROM paired_sessions WHERE session_id = ? LIMIT 1`,
        input.sessionId,
      )
      .toArray()[0];
    if (
      paired &&
      (paired.user_id !== input.userId ||
        paired.revoked_at !== null ||
        paired.expires_at <= Date.now())
    ) {
      return { valid: false };
    }
    const access = await this.getActiveMemberAccess(input.userId);
    if (!access) return { valid: false };
    return { valid: true, ...access };
  }

  async createPairingLink(input: {
    readonly userId: string;
    readonly orgId: string;
    readonly orgSlug: string;
    readonly orgName: string;
    readonly githubLogin: string;
    readonly displayName: string;
    readonly avatarUrl: string | null;
    readonly email: string | null;
    readonly label: string | null;
    readonly scopes: ReadonlyArray<string>;
    readonly ttlMs?: number;
  }): Promise<{
    readonly link: StoredPairingLink;
    readonly credential: string;
    readonly codeHash: string;
  }> {
    const now = Date.now();
    this.ctx.storage.sql.exec(
      `DELETE FROM pairing_links WHERE expires_at <= ? OR consumed_at IS NOT NULL`,
      now,
    );
    const id = `pl_${randomToken(12)}`;
    const credential = generatePairingCode();
    const codeHash = await sha256Hex(credential);
    const expiresAt = now + (input.ttlMs ?? 15 * 60 * 1000);
    this.ctx.storage.sql.exec(
      `INSERT INTO pairing_links (
         id, code_hash, user_id, org_id, org_slug, org_name, github_login, display_name,
         avatar_url, email, label, scopes_json, created_at, expires_at, consumed_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      id,
      codeHash,
      input.userId,
      input.orgId,
      input.orgSlug,
      input.orgName,
      input.githubLogin,
      input.displayName,
      input.avatarUrl,
      input.email,
      input.label,
      JSON.stringify(input.scopes),
      now,
      expiresAt,
    );
    return {
      credential,
      codeHash,
      link: {
        id,
        userId: input.userId,
        orgId: input.orgId,
        orgSlug: input.orgSlug,
        orgName: input.orgName,
        githubLogin: input.githubLogin,
        displayName: input.displayName,
        avatarUrl: input.avatarUrl,
        email: input.email,
        label: input.label,
        scopes: input.scopes,
        createdAt: now,
        expiresAt,
      },
    };
  }

  async consumePairingLink(codeHash: string): Promise<StoredPairingLink | null> {
    const now = Date.now();
    const row = this.ctx.storage.sql
      .exec<{
        id: string;
        user_id: string;
        org_id: string;
        org_slug: string;
        org_name: string;
        github_login: string;
        display_name: string;
        avatar_url: string | null;
        email: string | null;
        label: string | null;
        scopes_json: string;
        created_at: number;
        expires_at: number;
        consumed_at: number | null;
      }>(`SELECT * FROM pairing_links WHERE code_hash = ? LIMIT 1`, codeHash)
      .toArray()[0];
    if (!row || row.consumed_at !== null || row.expires_at <= now) {
      if (row && row.expires_at <= now) {
        this.ctx.storage.sql.exec(`DELETE FROM pairing_links WHERE id = ?`, row.id);
      }
      return null;
    }
    this.ctx.storage.sql.exec(
      `UPDATE pairing_links SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL`,
      now,
      row.id,
    );
    return {
      id: row.id,
      userId: row.user_id,
      orgId: row.org_id,
      orgSlug: row.org_slug,
      orgName: row.org_name,
      githubLogin: row.github_login,
      displayName: row.display_name,
      avatarUrl: row.avatar_url,
      email: row.email,
      label: row.label,
      scopes: parseScopesJson(row.scopes_json),
      createdAt: row.created_at,
      expiresAt: row.expires_at,
    };
  }

  async revokePairingLink(
    id: string,
    userId: string,
  ): Promise<{ readonly revoked: boolean; readonly codeHash: string | null }> {
    const existing = this.ctx.storage.sql
      .exec<{ id: string; code_hash: string }>(
        `SELECT id, code_hash FROM pairing_links WHERE id = ? AND user_id = ? AND consumed_at IS NULL LIMIT 1`,
        id,
        userId,
      )
      .toArray()[0];
    if (!existing) return { revoked: false, codeHash: null };
    this.ctx.storage.sql.exec(`DELETE FROM pairing_links WHERE id = ?`, id);
    return { revoked: true, codeHash: existing.code_hash };
  }

  async recordPairedSession(input: {
    readonly sessionId: string;
    readonly userId: string;
    readonly orgId: string;
    readonly method: "bearer-access-token" | "dpop-access-token";
    readonly scopes: ReadonlyArray<string>;
    readonly proofKeyThumbprint: string | null;
    readonly clientLabel: string | null;
    readonly clientDeviceType: "desktop" | "mobile" | "tablet" | "bot" | "unknown";
    readonly clientOs: string | null;
    readonly clientBrowser: string | null;
    readonly userAgent: string | null;
    readonly issuedAt: number;
    readonly expiresAt: number;
  }): Promise<void> {
    this.ctx.storage.sql.exec(
      `INSERT OR REPLACE INTO paired_sessions (
         session_id, user_id, org_id, method, scopes_json, proof_key_thumbprint,
         client_label, client_device_type, client_os, client_browser, user_agent,
         issued_at, expires_at, last_connected_at, revoked_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      input.sessionId,
      input.userId,
      input.orgId,
      input.method,
      JSON.stringify(input.scopes),
      input.proofKeyThumbprint,
      input.clientLabel,
      input.clientDeviceType,
      input.clientOs,
      input.clientBrowser,
      input.userAgent,
      input.issuedAt,
      input.expiresAt,
      input.issuedAt,
    );
  }

  async renewPairedSession(input: {
    readonly sessionId: string;
    readonly userId: string;
    readonly expiresAt: number;
  }): Promise<boolean> {
    const row = this.ctx.storage.sql
      .exec<{ session_id: string }>(
        `SELECT session_id FROM paired_sessions
         WHERE session_id = ? AND user_id = ? AND revoked_at IS NULL LIMIT 1`,
        input.sessionId,
        input.userId,
      )
      .toArray()[0];
    if (!row) return false;
    this.ctx.storage.sql.exec(
      `UPDATE paired_sessions SET expires_at = ?, last_connected_at = ? WHERE session_id = ?`,
      input.expiresAt,
      Date.now(),
      input.sessionId,
    );
    return true;
  }

  async touchPairedSession(sessionId: string): Promise<void> {
    this.ctx.storage.sql.exec(
      `UPDATE paired_sessions SET last_connected_at = ? WHERE session_id = ? AND revoked_at IS NULL`,
      Date.now(),
      sessionId,
    );
  }

  async revokePairedSession(sessionId: string, userId: string): Promise<boolean> {
    const row = this.ctx.storage.sql
      .exec<{ session_id: string }>(
        `SELECT session_id FROM paired_sessions
         WHERE session_id = ? AND user_id = ? AND revoked_at IS NULL LIMIT 1`,
        sessionId,
        userId,
      )
      .toArray()[0];
    if (!row) return false;
    const now = Date.now();
    this.ctx.storage.sql.exec(
      `UPDATE paired_sessions SET revoked_at = ? WHERE session_id = ?`,
      now,
      sessionId,
    );
    this.ctx.storage.sql.exec(
      `INSERT OR REPLACE INTO revoked_sessions (session_id, user_id, revoked_at) VALUES (?, ?, ?)`,
      sessionId,
      userId,
      now,
    );
    return true;
  }

  async revokeOtherPairedSessions(
    currentSessionId: string,
    userId: string,
  ): Promise<ReadonlyArray<string>> {
    const rows = this.ctx.storage.sql
      .exec<{ session_id: string }>(
        `SELECT session_id FROM paired_sessions
         WHERE user_id = ? AND session_id != ? AND revoked_at IS NULL`,
        userId,
        currentSessionId,
      )
      .toArray();
    const now = Date.now();
    const revokedIds: Array<string> = [];
    for (const row of rows) {
      revokedIds.push(row.session_id);
      this.ctx.storage.sql.exec(
        `UPDATE paired_sessions SET revoked_at = ? WHERE session_id = ?`,
        now,
        row.session_id,
      );
      this.ctx.storage.sql.exec(
        `INSERT OR REPLACE INTO revoked_sessions (session_id, user_id, revoked_at) VALUES (?, ?, ?)`,
        row.session_id,
        userId,
        now,
      );
    }
    return revokedIds;
  }

  async listAuthAccess(userId: string): Promise<{
    readonly pairingLinks: ReadonlyArray<StoredPairingLink>;
    readonly clientSessions: ReadonlyArray<StoredPairedSession>;
  }> {
    const now = Date.now();
    const linkRows = this.ctx.storage.sql
      .exec<{
        id: string;
        user_id: string;
        org_id: string;
        org_slug: string;
        org_name: string;
        github_login: string;
        display_name: string;
        avatar_url: string | null;
        email: string | null;
        label: string | null;
        scopes_json: string;
        created_at: number;
        expires_at: number;
      }>(
        `SELECT id, user_id, org_id, org_slug, org_name, github_login, display_name,
                avatar_url, email, label, scopes_json, created_at, expires_at
         FROM pairing_links
         WHERE user_id = ? AND consumed_at IS NULL AND expires_at > ?
         ORDER BY created_at DESC`,
        userId,
        now,
      )
      .toArray();

    const sessionRows = this.ctx.storage.sql
      .exec<{
        session_id: string;
        user_id: string;
        org_id: string;
        method: string;
        scopes_json: string;
        proof_key_thumbprint: string | null;
        client_label: string | null;
        client_device_type: string;
        client_os: string | null;
        client_browser: string | null;
        user_agent: string | null;
        issued_at: number;
        expires_at: number;
        last_connected_at: number | null;
      }>(
        `SELECT session_id, user_id, org_id, method, scopes_json, proof_key_thumbprint,
                client_label, client_device_type, client_os, client_browser, user_agent,
                issued_at, expires_at, last_connected_at
         FROM paired_sessions
         WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ?
         ORDER BY issued_at DESC`,
        userId,
        now,
      )
      .toArray();

    return {
      pairingLinks: linkRows.map((row) => ({
        id: row.id,
        userId: row.user_id,
        orgId: row.org_id,
        orgSlug: row.org_slug,
        orgName: row.org_name,
        githubLogin: row.github_login,
        displayName: row.display_name,
        avatarUrl: row.avatar_url,
        email: row.email,
        label: row.label,
        scopes: parseScopesJson(row.scopes_json),
        createdAt: row.created_at,
        expiresAt: row.expires_at,
      })),
      clientSessions: sessionRows.map((row) => ({
        sessionId: row.session_id,
        userId: row.user_id,
        orgId: row.org_id,
        method: row.method === "dpop-access-token" ? "dpop-access-token" : "bearer-access-token",
        scopes: parseScopesJson(row.scopes_json),
        proofKeyThumbprint: row.proof_key_thumbprint,
        clientLabel: row.client_label,
        clientDeviceType:
          row.client_device_type === "desktop" ||
          row.client_device_type === "mobile" ||
          row.client_device_type === "tablet" ||
          row.client_device_type === "bot"
            ? row.client_device_type
            : "unknown",
        clientOs: row.client_os,
        clientBrowser: row.client_browser,
        userAgent: row.user_agent,
        issuedAt: row.issued_at,
        expiresAt: row.expires_at,
        lastConnectedAt: row.last_connected_at,
      })),
    };
  }

  async consumeWsTicket(ticketId: string, expiresAt: number): Promise<boolean> {
    const now = Date.now();
    this.ctx.storage.sql.exec(`DELETE FROM consumed_ws_tickets WHERE expires_at <= ?`, now);
    const existing = this.ctx.storage.sql
      .exec<{ ticket_id: string }>(
        `SELECT ticket_id FROM consumed_ws_tickets WHERE ticket_id = ? LIMIT 1`,
        ticketId,
      )
      .toArray()[0];
    if (existing) return false;
    this.ctx.storage.sql.exec(
      `INSERT INTO consumed_ws_tickets (ticket_id, expires_at) VALUES (?, ?)`,
      ticketId,
      expiresAt,
    );
    return true;
  }

  async exportLegacyOrgSnapshot(): Promise<{
    readonly profile: {
      readonly orgId: string;
      readonly slug: string;
      readonly name: string;
      readonly isPersonal: boolean;
    } | null;
    readonly members: Array<{
      readonly userId: string;
      readonly githubLogin: string;
      readonly displayName: string;
      readonly role: string;
      readonly status: string;
    }>;
    readonly projects: Array<{
      readonly id: string;
      readonly title: string;
      readonly repoFullName: string | null;
      readonly defaultBranch: string;
      readonly workspaceRoot: string;
      readonly scriptsJson: string;
      readonly metadataJson: string;
      readonly baseSnapshotId: string | null;
      readonly baseSnapshotImage: string | null;
      readonly baseSnapshotDaemonToken: string | null;
      readonly baseSnapshotAt: number | null;
      readonly createdAt: number;
      readonly updatedAt: number;
      readonly deletedAt: number | null;
    }>;
    readonly gitCredentials: Array<{
      readonly name: string;
      readonly host: string;
      readonly reposJson: string;
      readonly username: string;
      readonly refreshable: number;
      readonly expiresAt: number;
      readonly encryptedSecret: string;
      readonly updatedAt: number;
    }>;
    readonly sharedThreads: Array<{
      readonly threadId: string;
      readonly ownerUserId: string;
      readonly ownerGithubLogin: string;
      readonly projectId: string;
      readonly title: string;
      readonly visibility: string;
      readonly summaryJson: string;
      readonly updatedAt: number;
    }>;
  }> {
    const profileRow = this.ctx.storage.sql
      .exec<{
        org_id: string;
        slug: string;
        name: string;
        is_personal: number;
      }>("SELECT org_id, slug, name, is_personal FROM org_profile WHERE id = 'org' LIMIT 1")
      .toArray()[0];
    const memberRows = this.ctx.storage.sql
      .exec<{
        user_id: string;
        github_login: string;
        display_name: string;
        role: string;
        status: string;
      }>("SELECT user_id, github_login, display_name, role, status FROM org_members")
      .toArray();
    const projectRows = this.ctx.storage.sql
      .exec<{
        id: string;
        title: string;
        repo_full_name: string | null;
        default_branch: string;
        workspace_root: string;
        scripts_json: string;
        metadata_json: string;
        base_snapshot_id: string | null;
        base_snapshot_image: string | null;
        base_snapshot_daemon_token: string | null;
        base_snapshot_at: number | null;
        created_at: number;
        updated_at: number;
        deleted_at: number | null;
      }>(
        `SELECT id, title, repo_full_name, default_branch, workspace_root, scripts_json, metadata_json,
                base_snapshot_id, base_snapshot_image, base_snapshot_daemon_token, base_snapshot_at,
                created_at, updated_at, deleted_at
         FROM org_projects`,
      )
      .toArray();
    const gitCredRows = this.ctx.storage.sql
      .exec<{
        name: string;
        host: string;
        repos_json: string;
        username: string;
        refreshable: number;
        expires_at: number;
        encrypted_secret: string;
        updated_at: number;
      }>(
        `SELECT name, host, repos_json, username, refreshable, expires_at, encrypted_secret, updated_at
         FROM org_git_credentials`,
      )
      .toArray();
    const sharedRows = this.ctx.storage.sql
      .exec<{
        thread_id: string;
        owner_user_id: string;
        owner_github_login: string;
        project_id: string;
        title: string;
        visibility: string;
        summary_json: string;
        updated_at: number;
      }>(
        `SELECT thread_id, owner_user_id, owner_github_login, project_id, title, visibility, summary_json, updated_at
         FROM org_shared_threads`,
      )
      .toArray();

    return {
      profile: profileRow
        ? {
            orgId: profileRow.org_id,
            slug: profileRow.slug,
            name: profileRow.name,
            isPersonal: profileRow.is_personal === 1,
          }
        : null,
      members: memberRows.map((m) => ({
        userId: m.user_id,
        githubLogin: m.github_login,
        displayName: m.display_name,
        role: m.role,
        status: m.status,
      })),
      projects: projectRows.map((p) => ({
        id: p.id,
        title: p.title,
        repoFullName: p.repo_full_name,
        defaultBranch: p.default_branch,
        workspaceRoot: p.workspace_root,
        scriptsJson: p.scripts_json,
        metadataJson: p.metadata_json,
        baseSnapshotId: p.base_snapshot_id,
        baseSnapshotImage: p.base_snapshot_image,
        baseSnapshotDaemonToken: p.base_snapshot_daemon_token,
        baseSnapshotAt: p.base_snapshot_at,
        createdAt: p.created_at,
        updatedAt: p.updated_at,
        deletedAt: p.deleted_at,
      })),
      gitCredentials: gitCredRows.map((c) => ({
        name: c.name,
        host: c.host,
        reposJson: c.repos_json,
        username: c.username,
        refreshable: c.refreshable,
        expiresAt: c.expires_at,
        encryptedSecret: c.encrypted_secret,
        updatedAt: c.updated_at,
      })),
      sharedThreads: sharedRows.map((s) => ({
        threadId: s.thread_id,
        ownerUserId: s.owner_user_id,
        ownerGithubLogin: s.owner_github_login,
        projectId: s.project_id,
        title: s.title,
        visibility: s.visibility,
        summaryJson: s.summary_json,
        updatedAt: s.updated_at,
      })),
    };
  }

  async importLegacyOrgSnapshot(input: {
    readonly projects: ReadonlyArray<{
      readonly id: string;
      readonly title: string;
      readonly repoFullName: string | null;
      readonly defaultBranch: string;
      readonly workspaceRoot: string;
      readonly scriptsJson: string;
      readonly metadataJson: string;
      readonly baseSnapshotId: string | null;
      readonly baseSnapshotImage: string | null;
      readonly baseSnapshotDaemonToken: string | null;
      readonly baseSnapshotAt: number | null;
      readonly createdAt: number;
      readonly updatedAt: number;
      readonly deletedAt: number | null;
    }>;
    readonly gitCredentials: ReadonlyArray<{
      readonly name: string;
      readonly host: string;
      readonly reposJson: string;
      readonly username: string;
      readonly refreshable: number;
      readonly expiresAt: number;
      readonly encryptedSecret: string;
      readonly updatedAt: number;
    }>;
    readonly sharedThreads: ReadonlyArray<{
      readonly threadId: string;
      readonly ownerUserId: string;
      readonly ownerGithubLogin: string;
      readonly projectId: string;
      readonly title: string;
      readonly visibility: string;
      readonly summaryJson: string;
      readonly updatedAt: number;
    }>;
    readonly legacyUserId: string;
    readonly targetUserId: string;
  }): Promise<{
    readonly projectsImported: number;
    readonly gitCredentialsImported: number;
    readonly sharedThreadsImported: number;
  }> {
    let projectsImported = 0;
    for (const p of input.projects) {
      const exists = this.ctx.storage.sql
        .exec<{ id: string }>("SELECT id FROM org_projects WHERE id = ? LIMIT 1", p.id)
        .toArray()[0];
      if (!exists) projectsImported += 1;
      this.ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO org_projects (
           id, title, repo_full_name, default_branch, workspace_root, scripts_json, metadata_json,
           base_snapshot_id, base_snapshot_image, base_snapshot_daemon_token, base_snapshot_at,
           created_at, updated_at, deleted_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        p.id,
        p.title,
        p.repoFullName,
        p.defaultBranch,
        p.workspaceRoot,
        p.scriptsJson,
        p.metadataJson,
        p.baseSnapshotId,
        p.baseSnapshotImage,
        p.baseSnapshotDaemonToken,
        p.baseSnapshotAt,
        p.createdAt,
        p.updatedAt,
        p.deletedAt,
      );
    }

    let gitCredentialsImported = 0;
    for (const c of input.gitCredentials) {
      const exists = this.ctx.storage.sql
        .exec<{ name: string }>(
          "SELECT name FROM org_git_credentials WHERE name = ? LIMIT 1",
          c.name,
        )
        .toArray()[0];
      if (!exists) gitCredentialsImported += 1;
      this.ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO org_git_credentials (
           name, host, repos_json, username, refreshable, expires_at, encrypted_secret, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        c.name,
        c.host,
        c.reposJson,
        c.username,
        c.refreshable,
        c.expiresAt,
        c.encryptedSecret,
        c.updatedAt,
      );
    }

    let sharedThreadsImported = 0;
    for (const s of input.sharedThreads) {
      const exists = this.ctx.storage.sql
        .exec<{ thread_id: string }>(
          "SELECT thread_id FROM org_shared_threads WHERE thread_id = ? LIMIT 1",
          s.threadId,
        )
        .toArray()[0];
      if (!exists) sharedThreadsImported += 1;
      const ownerUserId = s.ownerUserId === input.legacyUserId ? input.targetUserId : s.ownerUserId;
      this.ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO org_shared_threads (
           thread_id, owner_user_id, owner_github_login, project_id, title, visibility, summary_json, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        s.threadId,
        ownerUserId,
        s.ownerGithubLogin,
        s.projectId,
        s.title,
        s.visibility,
        s.summaryJson,
        s.updatedAt,
      );
    }

    return { projectsImported, gitCredentialsImported, sharedThreadsImported };
  }

  async getSandboxConfig(): Promise<StoredOrgSandboxConfig | null> {
    const row = this.ctx.storage.sql
      .exec<{
        backend: string;
        hotbed_url: string | null;
        encrypted_hotbed_token: string | null;
        hotbed_project: string | null;
        hotbed_arch: string | null;
        sync_hotbed_projects: number;
        updated_at: number;
      }>(
        `SELECT backend, hotbed_url, encrypted_hotbed_token, hotbed_project, hotbed_arch, sync_hotbed_projects, updated_at
         FROM org_sandbox_config WHERE id = 'default' LIMIT 1`,
      )
      .toArray()[0];
    if (!row) return null;
    if (row.backend !== "hotbed" && row.backend !== "cloudflare" && row.backend !== "durable-pi") {
      return null;
    }
    const backend: OrgSandboxBackendKind = row.backend;
    let hotbedToken: string | null = null;
    if (row.encrypted_hotbed_token) {
      try {
        const decrypted = await decryptJson<{ token: string }>(
          this.env.CREDENTIAL_ENCRYPTION_KEY,
          "dockyard7-org-sandbox-hotbed",
          row.encrypted_hotbed_token,
        );
        hotbedToken = decrypted?.token || null;
      } catch {
        hotbedToken = null;
      }
    }
    return {
      backend,
      hotbedUrl: row.hotbed_url,
      hotbedToken,
      hotbedProject: row.hotbed_project,
      hotbedArch: row.hotbed_arch,
      syncHotbedProjects: row.sync_hotbed_projects === 1,
      updatedAt: row.updated_at,
    };
  }

  async setSandboxConfig(input: {
    readonly backend: OrgSandboxBackendKind;
    readonly hotbedUrl?: string | null;
    readonly hotbedToken?: string | null;
    readonly hotbedProject?: string | null;
    readonly hotbedArch?: string | null;
    readonly syncHotbedProjects?: boolean;
  }): Promise<StoredOrgSandboxConfig> {
    const now = Date.now();
    const existing = this.ctx.storage.sql
      .exec<{ encrypted_hotbed_token: string | null }>(
        "SELECT encrypted_hotbed_token FROM org_sandbox_config WHERE id = 'default' LIMIT 1",
      )
      .toArray()[0];

    let encryptedToken: string | null = existing?.encrypted_hotbed_token ?? null;
    if (input.hotbedToken !== undefined) {
      const trimmed = input.hotbedToken?.trim() ?? "";
      encryptedToken = trimmed
        ? await encryptJson(this.env.CREDENTIAL_ENCRYPTION_KEY, "dockyard7-org-sandbox-hotbed", {
            token: trimmed,
          })
        : null;
    }

    const hotbedUrl = input.hotbedUrl?.trim() ? input.hotbedUrl.trim().replace(/\/+$/, "") : null;
    const hotbedProject = input.hotbedProject?.trim() || null;
    const hotbedArch = input.hotbedArch?.trim() || null;
    const syncHotbedProjects = input.syncHotbedProjects ? 1 : 0;

    this.ctx.storage.sql.exec(
      `INSERT INTO org_sandbox_config (
         id, backend, hotbed_url, encrypted_hotbed_token, hotbed_project, hotbed_arch, sync_hotbed_projects, updated_at
       ) VALUES ('default', ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         backend = excluded.backend,
         hotbed_url = excluded.hotbed_url,
         encrypted_hotbed_token = excluded.encrypted_hotbed_token,
         hotbed_project = excluded.hotbed_project,
         hotbed_arch = excluded.hotbed_arch,
         sync_hotbed_projects = excluded.sync_hotbed_projects,
         updated_at = excluded.updated_at`,
      input.backend,
      hotbedUrl,
      encryptedToken,
      hotbedProject,
      hotbedArch,
      syncHotbedProjects,
      now,
    );

    return (await this.getSandboxConfig())!;
  }

  async clearSandboxConfig(): Promise<void> {
    this.ctx.storage.sql.exec("DELETE FROM org_sandbox_config WHERE id = 'default'");
  }

  async hasCompletedMaintenance(key: string): Promise<boolean> {
    const row = this.ctx.storage.sql
      .exec<{ key: string }>("SELECT key FROM org_maintenance WHERE key = ? LIMIT 1", key)
      .toArray()[0];
    return Boolean(row);
  }

  async pruneLeakedSystemHotbedProjects(input: {
    readonly repoFullNames: ReadonlyArray<string>;
    readonly createdBeforeMs: number;
    readonly maintenanceKey?: string;
  }): Promise<{ readonly prunedCount: number; readonly clearedBaseSnapshots: number }> {
    const maintenanceKey = input.maintenanceKey ?? "hotbed_leak_pruned_v1";
    if (await this.hasCompletedMaintenance(maintenanceKey)) {
      return { prunedCount: 0, clearedBaseSnapshots: 0 };
    }
    const now = Date.now();
    const repoSet = new Set(input.repoFullNames.map((r) => r.trim().toLowerCase()).filter(Boolean));
    const activeProjects = this.ctx.storage.sql
      .exec<{
        id: string;
        repo_full_name: string | null;
        base_snapshot_image: string | null;
        created_at: number;
      }>(
        "SELECT id, repo_full_name, base_snapshot_image, created_at FROM org_projects WHERE deleted_at IS NULL",
      )
      .toArray();

    let prunedCount = 0;
    let clearedBaseSnapshots = 0;
    for (const row of activeProjects) {
      const repoLower = row.repo_full_name?.trim().toLowerCase() ?? "";
      const hasHotbedSnapshot = Boolean(row.base_snapshot_image?.startsWith("hotbed:"));
      if (
        repoLower &&
        repoSet.has(repoLower) &&
        (row.created_at < input.createdBeforeMs || hasHotbedSnapshot)
      ) {
        this.ctx.storage.sql.exec(
          "UPDATE org_projects SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL",
          now,
          now,
          row.id,
        );
        prunedCount++;
        continue;
      }
      if (hasHotbedSnapshot) {
        this.ctx.storage.sql.exec(
          `UPDATE org_projects
           SET base_snapshot_id = NULL, base_snapshot_image = NULL, base_snapshot_daemon_token = NULL, base_snapshot_at = NULL, updated_at = ?
           WHERE id = ?`,
          now,
          row.id,
        );
        clearedBaseSnapshots++;
      }
    }

    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO org_maintenance (key, completed_at) VALUES (?, ?)",
      maintenanceKey,
      now,
    );
    return { prunedCount, clearedBaseSnapshots };
  }
}
