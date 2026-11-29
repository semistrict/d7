import { DurableObject } from "cloudflare:workers";
import { runSqlMigrations, type SqlMigration } from "../db/migrate.ts";
import { userProfileStub, type AppEnv } from "../env.ts";
import { decryptJson, encryptJson } from "../lib/crypto.ts";
import {
  GITHUB_OAUTH_REFRESH_LEAD_MS,
  GITHUB_TOKEN_LEASE_TTL_MS,
  GIT_HTTPS_USERNAME,
  normalizeRepoFullName,
  refreshGitHubOAuthToken,
  resolveGitHubClientId,
  workspaceRootForRepo,
} from "../lib/github.ts";
import type { StoredOrgProject, StoredThreadSummary } from "../lib/t3-builders.ts";

export interface OrgMemberRecord {
  readonly userId: string;
  readonly githubLogin: string;
  readonly displayName: string;
  readonly avatarUrl: string | null;
  readonly email: string | null;
  readonly role: "admin" | "member";
  readonly status: "active" | "removed";
  readonly updatedAt: number;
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
  readonly projectId: string;
  readonly title: string;
  readonly visibility: "org" | "members";
  readonly summary: StoredThreadSummary;
  readonly updatedAt: number;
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
    readonly githubLogin: string;
    readonly displayName: string;
    readonly avatarUrl: string | null;
    readonly email: string | null;
    readonly role: "admin" | "member";
  }): Promise<void> {
    const now = Date.now();
    this.ctx.storage.sql.exec(
      `INSERT INTO org_members (user_id, github_login, display_name, avatar_url, email, role, status, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'active', ?)
       ON CONFLICT(user_id) DO UPDATE SET
         github_login = excluded.github_login,
         display_name = excluded.display_name,
         avatar_url = excluded.avatar_url,
         email = excluded.email,
         role = excluded.role,
         status = 'active',
         updated_at = excluded.updated_at`,
      input.userId,
      input.githubLogin,
      input.displayName,
      input.avatarUrl,
      input.email,
      input.role,
      now,
    );
  }

  async removeMember(userId: string): Promise<void> {
    this.ctx.storage.sql.exec(
      "UPDATE org_members SET status = 'removed', updated_at = ? WHERE user_id = ?",
      Date.now(),
      userId,
    );
  }

  async isActiveMember(userId: string): Promise<boolean> {
    const row = this.ctx.storage.sql
      .exec<{ status: string }>("SELECT status FROM org_members WHERE user_id = ?", userId)
      .toArray()[0];
    return row?.status === "active";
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
        status: string;
        updated_at: number;
      }>("SELECT * FROM org_members WHERE status = 'active' ORDER BY github_login ASC")
      .toArray()
      .map((row) => ({
        userId: row.user_id,
        githubLogin: row.github_login,
        displayName: row.display_name,
        avatarUrl: row.avatar_url,
        email: row.email,
        role: row.role === "admin" ? "admin" : "member",
        status: "active",
        updatedAt: row.updated_at,
      }));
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

    // Fallback to the acting user's personal Hotbed/GitHub OAuth token in UserProfileDO
    if (input.fallbackUserId) {
      const userTok = await userProfileStub(this.env, input.fallbackUserId).getFreshGitHubToken();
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

  // ── Read-Only Shared Threads Catalog ──────────────────────────────────

  async publishSharedThread(input: {
    readonly summary: StoredThreadSummary;
    readonly visibility: "org" | "members";
    readonly granteeUserIds?: ReadonlyArray<string>;
  }): Promise<void> {
    const existing = this.ctx.storage.sql
      .exec<{ owner_user_id: string }>(
        `SELECT owner_user_id FROM org_shared_threads WHERE thread_id = ? LIMIT 1`,
        input.summary.id,
      )
      .toArray()[0];
    if (existing && existing.owner_user_id !== input.summary.ownerUserId) {
      throw new Error("Only the thread owner can modify sharing settings.");
    }
    const now = Date.now();
    this.ctx.storage.sql.exec(
      `INSERT INTO org_shared_threads (thread_id, owner_user_id, owner_github_login, project_id, title, visibility, summary_json, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(thread_id) DO UPDATE SET
         title = excluded.title,
         visibility = excluded.visibility,
         summary_json = excluded.summary_json,
         updated_at = excluded.updated_at
       WHERE org_shared_threads.owner_user_id = excluded.owner_user_id`,
      input.summary.id,
      input.summary.ownerUserId,
      input.summary.ownerGithubLogin,
      input.summary.projectId,
      input.summary.title,
      input.visibility,
      JSON.stringify(input.summary),
      now,
    );

    if (input.granteeUserIds !== undefined) {
      this.ctx.storage.sql.exec(
        "DELETE FROM org_shared_thread_grants WHERE thread_id = ?",
        input.summary.id,
      );
      for (const userId of input.granteeUserIds) {
        this.ctx.storage.sql.exec(
          "INSERT OR IGNORE INTO org_shared_thread_grants (thread_id, user_id, created_at) VALUES (?, ?, ?)",
          input.summary.id,
          userId,
          now,
        );
      }
    }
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

  async listVisibleSharedThreads(userId: string): Promise<Array<StoredThreadSummary>> {
    const rows = this.ctx.storage.sql
      .exec<{ summary_json: string }>(
        `SELECT s.summary_json
         FROM org_shared_threads s
         WHERE s.owner_user_id != ?
           AND (
             s.visibility = 'org'
             OR EXISTS (
               SELECT 1 FROM org_shared_thread_grants g
               WHERE g.thread_id = s.thread_id AND g.user_id = ?
             )
           )
         ORDER BY s.updated_at DESC`,
        userId,
        userId,
      )
      .toArray();
    return rows.map((row) => JSON.parse(row.summary_json) as StoredThreadSummary);
  }

  async getSharedThread(threadId: string): Promise<{
    readonly threadId: string;
    readonly ownerUserId: string;
    readonly ownerGithubLogin: string;
    readonly visibility: "org" | "members";
    readonly granteeUserIds: ReadonlyArray<string>;
  } | null> {
    const row = this.ctx.storage.sql
      .exec<{
        thread_id: string;
        owner_user_id: string;
        owner_github_login: string;
        visibility: "org" | "members";
      }>(
        `SELECT thread_id, owner_user_id, owner_github_login, visibility
         FROM org_shared_threads WHERE thread_id = ? LIMIT 1`,
        threadId,
      )
      .toArray()[0];
    if (!row) return null;
    const grants = this.ctx.storage.sql
      .exec<{ user_id: string }>(
        `SELECT user_id FROM org_shared_thread_grants WHERE thread_id = ?`,
        threadId,
      )
      .toArray()
      .map((g) => g.user_id);
    return {
      threadId: row.thread_id,
      ownerUserId: row.owner_user_id,
      ownerGithubLogin: row.owner_github_login,
      visibility: row.visibility,
      granteeUserIds: grants,
    };
  }

  async hasReadAccessToSharedThread(threadId: string, userId: string): Promise<boolean> {
    const rows = this.ctx.storage.sql
      .exec<{ thread_id: string }>(
        `SELECT s.thread_id
         FROM org_shared_threads s
         WHERE s.thread_id = ?
           AND (
             s.owner_user_id = ?
             OR s.visibility = 'org'
             OR EXISTS (
               SELECT 1 FROM org_shared_thread_grants g
               WHERE g.thread_id = s.thread_id AND g.user_id = ?
             )
           )`,
        threadId,
        userId,
        userId,
      )
      .toArray();
    return rows.length > 0;
  }
}
