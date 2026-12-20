import { DurableObject } from "cloudflare:workers";
import { runSqlMigrations, type SqlMigration } from "../db/migrate.ts";
import type { AppEnv } from "../env.ts";
import {
  resolveForgeKind,
  type ForgeKind,
  type ForgeOrgMember,
  type ForgeTeam,
} from "../lib/forge/index.ts";
import { isDockyardOrgAdmin, permissionsForRole } from "../lib/permissions.ts";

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

export interface OrgForgeMeta {
  readonly provider: ForgeKind;
  readonly login: string;
  readonly avatarUrl: string | null;
  readonly htmlUrl: string;
  readonly lastSyncedAt: number;
}

export interface DockyardTeam {
  readonly teamId: string;
  readonly orgId: string;
  readonly slug: string;
  readonly name: string;
  readonly description: string | null;
  readonly privacy: "closed" | "secret" | "visible";
  readonly permission: string | null;
  readonly htmlUrl: string;
  readonly memberCount: number;
  readonly repoCount: number;
  readonly isMember: boolean;
  readonly memberUserIds: ReadonlyArray<string>;
  readonly memberLogins: ReadonlyArray<string>;
  readonly updatedAt: number;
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
  {
    id: "010_forge_org_and_teams",
    statements: [
      `CREATE TABLE IF NOT EXISTS org_teams (
        team_id TEXT PRIMARY KEY NOT NULL,
        slug TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT,
        privacy TEXT NOT NULL DEFAULT 'closed',
        permission TEXT,
        html_url TEXT NOT NULL DEFAULT '',
        member_count INTEGER NOT NULL DEFAULT 0,
        repo_count INTEGER NOT NULL DEFAULT 0,
        member_user_ids_json TEXT NOT NULL DEFAULT '[]',
        member_logins_json TEXT NOT NULL DEFAULT '[]',
        updated_at INTEGER NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_org_teams_slug ON org_teams (slug)`,
      `CREATE TABLE IF NOT EXISTS org_forge_meta (
        id TEXT PRIMARY KEY NOT NULL,
        provider TEXT NOT NULL,
        login TEXT NOT NULL,
        avatar_url TEXT,
        html_url TEXT NOT NULL,
        last_synced_at INTEGER NOT NULL DEFAULT 0
      )`,
    ],
  },
];

/**
 * Per-organization SQLite Durable Object (`orgId`).
 * Owns org profile, Forge metadata, members/roles/permissions, teams, and revoked sessions.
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

  async setForgeMeta(input: {
    readonly provider: ForgeKind;
    readonly login: string;
    readonly avatarUrl?: string | null;
    readonly htmlUrl?: string;
    readonly lastSyncedAt?: number;
  }): Promise<OrgForgeMeta> {
    const existing = await this.getForgeMeta();
    const provider = input.provider;
    const login = input.login.trim() || existing?.login || "";
    const avatarUrl =
      input.avatarUrl !== undefined ? input.avatarUrl : (existing?.avatarUrl ?? null);
    const htmlUrl = input.htmlUrl !== undefined ? input.htmlUrl : (existing?.htmlUrl ?? "");
    const lastSyncedAt =
      input.lastSyncedAt !== undefined ? input.lastSyncedAt : (existing?.lastSyncedAt ?? 0);
    this.ctx.storage.sql.exec(
      `INSERT INTO org_forge_meta (id, provider, login, avatar_url, html_url, last_synced_at)
       VALUES ('primary', ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         provider = excluded.provider,
         login = excluded.login,
         avatar_url = excluded.avatar_url,
         html_url = excluded.html_url,
         last_synced_at = excluded.last_synced_at`,
      provider,
      login,
      avatarUrl,
      htmlUrl,
      lastSyncedAt,
    );
    return { provider, login, avatarUrl, htmlUrl, lastSyncedAt };
  }

  async getForgeMeta(): Promise<OrgForgeMeta | null> {
    const row = this.ctx.storage.sql
      .exec<{
        provider: string;
        login: string;
        avatar_url: string | null;
        html_url: string;
        last_synced_at: number;
      }>(
        "SELECT provider, login, avatar_url, html_url, last_synced_at FROM org_forge_meta WHERE id = 'primary' LIMIT 1",
      )
      .toArray()[0];
    if (!row) return null;
    return {
      provider: resolveForgeKind({ FORGE_PROVIDER: row.provider }),
      login: row.login,
      avatarUrl: row.avatar_url,
      htmlUrl: row.html_url,
      lastSyncedAt: row.last_synced_at,
    };
  }

  async syncMembersFromForge(
    members: ReadonlyArray<ForgeOrgMember>,
    options?: {
      readonly preserveUserId?: string | null;
      readonly complete?: boolean;
      readonly preserveExisting?: boolean;
    },
  ): Promise<Array<OrgMemberRecord>> {
    const now = Date.now();
    const activeIds = new Set<string>();
    const preserveUserId = options?.preserveUserId?.trim() || null;
    const preserveExisting = Boolean(options?.preserveExisting);
    if (preserveUserId) activeIds.add(preserveUserId);

    this.ctx.storage.transactionSync(() => {
      for (const m of members) {
        if (!m.userId) continue;
        activeIds.add(m.userId);
        const role = m.role === "admin" ? "admin" : "member";
        const roles = [role];
        const permissions = permissionsForRole(role);
        if (m.roleUnknown) {
          this.ctx.storage.sql.exec(
            `INSERT INTO org_members (user_id, github_login, display_name, avatar_url, email, role, roles_json, permissions_json, status, updated_at)
             VALUES (?, ?, ?, ?, NULL, ?, ?, ?, 'active', ?)
             ON CONFLICT(user_id) DO UPDATE SET
               github_login = CASE WHEN excluded.github_login != '' THEN excluded.github_login ELSE org_members.github_login END,
               display_name = CASE WHEN org_members.display_name = '' OR org_members.display_name = org_members.user_id THEN excluded.display_name ELSE org_members.display_name END,
               avatar_url = COALESCE(excluded.avatar_url, org_members.avatar_url),
               status = 'active',
               updated_at = excluded.updated_at`,
            m.userId,
            m.login,
            m.displayName || m.login,
            m.avatarUrl ?? null,
            role,
            JSON.stringify(roles),
            JSON.stringify(permissions),
            now,
          );
        } else if (preserveExisting) {
          this.ctx.storage.sql.exec(
            `INSERT INTO org_members (user_id, github_login, display_name, avatar_url, email, role, roles_json, permissions_json, status, updated_at)
             VALUES (?, ?, ?, ?, NULL, ?, ?, ?, 'active', ?)
             ON CONFLICT(user_id) DO UPDATE SET
               github_login = CASE WHEN excluded.github_login != '' THEN excluded.github_login ELSE org_members.github_login END,
               display_name = CASE WHEN org_members.display_name = '' OR org_members.display_name = org_members.user_id THEN excluded.display_name ELSE org_members.display_name END,
               avatar_url = COALESCE(excluded.avatar_url, org_members.avatar_url),
               role = CASE WHEN org_members.role = 'admin' THEN org_members.role ELSE excluded.role END,
               roles_json = CASE WHEN org_members.role = 'admin' THEN org_members.roles_json ELSE excluded.roles_json END,
               permissions_json = CASE WHEN org_members.role = 'admin' THEN org_members.permissions_json ELSE excluded.permissions_json END,
               status = 'active',
               updated_at = excluded.updated_at`,
            m.userId,
            m.login,
            m.displayName || m.login,
            m.avatarUrl ?? null,
            role,
            JSON.stringify(roles),
            JSON.stringify(permissions),
            now,
          );
        } else {
          this.ctx.storage.sql.exec(
            `INSERT INTO org_members (user_id, github_login, display_name, avatar_url, email, role, roles_json, permissions_json, status, updated_at)
             VALUES (?, ?, ?, ?, NULL, ?, ?, ?, 'active', ?)
             ON CONFLICT(user_id) DO UPDATE SET
               github_login = CASE WHEN excluded.github_login != '' THEN excluded.github_login ELSE org_members.github_login END,
               display_name = CASE WHEN org_members.display_name = '' OR org_members.display_name = org_members.user_id THEN excluded.display_name ELSE org_members.display_name END,
               avatar_url = COALESCE(excluded.avatar_url, org_members.avatar_url),
               role = excluded.role,
               roles_json = excluded.roles_json,
               permissions_json = excluded.permissions_json,
               status = 'active',
               updated_at = excluded.updated_at`,
            m.userId,
            m.login,
            m.displayName || m.login,
            m.avatarUrl ?? null,
            role,
            JSON.stringify(roles),
            JSON.stringify(permissions),
            now,
          );
        }
      }

      if (preserveUserId) {
        this.ctx.storage.sql.exec(
          "UPDATE org_members SET status = 'active', updated_at = ? WHERE user_id = ? AND status != 'active'",
          now,
          preserveUserId,
        );
      }

      const isComplete = options?.complete ?? members.length < 100;
      if (!preserveExisting && members.length > 0 && isComplete) {
        const existingRows = this.ctx.storage.sql
          .exec<{ user_id: string }>(
            "SELECT user_id FROM org_members WHERE status = 'active' AND (user_id LIKE 'gh:%' OR user_id LIKE 'gl:%')",
          )
          .toArray();
        for (const row of existingRows) {
          if (!activeIds.has(row.user_id)) {
            this.ctx.storage.sql.exec(
              "UPDATE org_members SET status = 'removed', updated_at = ? WHERE user_id = ?",
              now,
              row.user_id,
            );
          }
        }
      }
    });

    return this.listMembers();
  }

  private mapTeamRow(
    orgId: string,
    row: {
      team_id: string;
      slug: string;
      name: string;
      description: string | null;
      privacy: string;
      permission: string | null;
      html_url: string;
      member_count: number;
      repo_count: number;
      member_user_ids_json: string;
      member_logins_json: string;
      updated_at: number;
    },
    viewerUserId?: string | null,
    viewerLogin?: string | null,
  ): DockyardTeam {
    const memberUserIds = parseScopesJson(row.member_user_ids_json);
    const memberLogins = parseScopesJson(row.member_logins_json);
    const cleanViewerId = viewerUserId?.trim() || "";
    const cleanViewerLogin = viewerLogin?.trim().toLowerCase() || "";
    const isMember = Boolean(
      (cleanViewerId && memberUserIds.includes(cleanViewerId)) ||
      (cleanViewerLogin && memberLogins.some((l) => l.toLowerCase() === cleanViewerLogin)),
    );
    const privacy =
      row.privacy === "secret"
        ? ("secret" as const)
        : row.privacy === "visible"
          ? ("visible" as const)
          : ("closed" as const);
    return {
      teamId: row.team_id,
      orgId,
      slug: row.slug,
      name: row.name,
      description: row.description,
      privacy,
      permission: row.permission,
      htmlUrl: row.html_url,
      memberCount: Math.max(row.member_count, memberUserIds.length),
      repoCount: row.repo_count,
      isMember,
      memberUserIds,
      memberLogins,
      updatedAt: row.updated_at,
    };
  }

  async syncTeamsFromForge(teams: ReadonlyArray<ForgeTeam>): Promise<Array<DockyardTeam>> {
    const now = Date.now();
    const keepIds = new Set<string>();
    const sql = this.ctx.storage.sql;

    this.ctx.storage.transactionSync(() => {
      const existingById = new Map<
        string,
        { readonly memberUserIdsJson: string; readonly memberLoginsJson: string }
      >();
      for (const row of sql
        .exec<{ team_id: string; member_user_ids_json: string; member_logins_json: string }>(
          "SELECT team_id, member_user_ids_json, member_logins_json FROM org_teams",
        )
        .toArray()) {
        existingById.set(row.team_id, {
          memberUserIdsJson: row.member_user_ids_json,
          memberLoginsJson: row.member_logins_json,
        });
      }

      for (const team of teams) {
        if (!team.teamId || !team.slug) continue;
        keepIds.add(team.teamId);
        const prev = existingById.get(team.teamId);
        const memberUserIdsJson =
          team.memberUserIds !== undefined
            ? JSON.stringify([...new Set(team.memberUserIds)])
            : (prev?.memberUserIdsJson ?? "[]");
        const memberLoginsJson =
          team.memberLogins !== undefined
            ? JSON.stringify([...new Set(team.memberLogins)])
            : (prev?.memberLoginsJson ?? "[]");
        sql.exec(
          `INSERT INTO org_teams (
             team_id, slug, name, description, privacy, permission, html_url,
             member_count, repo_count, member_user_ids_json, member_logins_json, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(team_id) DO UPDATE SET
             slug = excluded.slug,
             name = excluded.name,
             description = excluded.description,
             privacy = excluded.privacy,
             permission = excluded.permission,
             html_url = excluded.html_url,
             member_count = excluded.member_count,
             repo_count = excluded.repo_count,
             member_user_ids_json = excluded.member_user_ids_json,
             member_logins_json = excluded.member_logins_json,
             updated_at = excluded.updated_at`,
          team.teamId,
          team.slug,
          team.name,
          team.description ?? null,
          team.privacy,
          team.permission ?? null,
          team.htmlUrl,
          team.memberCount,
          team.repoCount,
          memberUserIdsJson,
          memberLoginsJson,
          now,
        );
      }

      for (const existingId of existingById.keys()) {
        if (!keepIds.has(existingId)) {
          sql.exec("DELETE FROM org_teams WHERE team_id = ?", existingId);
        }
      }
    });

    return this.listTeams();
  }

  async updateTeamMembers(
    teamSlug: string,
    memberUserIds: ReadonlyArray<string>,
    memberLogins: ReadonlyArray<string>,
  ): Promise<DockyardTeam | null> {
    const cleanSlug = teamSlug.trim();
    if (!cleanSlug) return null;
    const existing = this.ctx.storage.sql
      .exec<{ team_id: string }>(
        "SELECT team_id FROM org_teams WHERE lower(slug) = lower(?) OR team_id = ? LIMIT 1",
        cleanSlug,
        cleanSlug,
      )
      .toArray()[0];
    if (!existing) return null;
    const uniqueIds = [...new Set(memberUserIds.map((id) => id.trim()).filter(Boolean))];
    const uniqueLogins = [...new Set(memberLogins.map((l) => l.trim()).filter(Boolean))];
    const now = Date.now();
    this.ctx.storage.sql.exec(
      `UPDATE org_teams
       SET member_user_ids_json = ?, member_logins_json = ?, member_count = ?, updated_at = ?
       WHERE team_id = ?`,
      JSON.stringify(uniqueIds),
      JSON.stringify(uniqueLogins),
      uniqueIds.length,
      now,
      existing.team_id,
    );
    return this.getTeamBySlugOrId(existing.team_id);
  }

  async listTeams(
    viewerUserId?: string | null,
    viewerLogin?: string | null,
  ): Promise<Array<DockyardTeam>> {
    const orgId = this.getOrgId();
    return this.ctx.storage.sql
      .exec<{
        team_id: string;
        slug: string;
        name: string;
        description: string | null;
        privacy: string;
        permission: string | null;
        html_url: string;
        member_count: number;
        repo_count: number;
        member_user_ids_json: string;
        member_logins_json: string;
        updated_at: number;
      }>("SELECT * FROM org_teams ORDER BY name ASC, slug ASC")
      .toArray()
      .map((row) => this.mapTeamRow(orgId, row, viewerUserId, viewerLogin));
  }

  async getTeamBySlugOrId(
    slugOrId: string,
    viewerUserId?: string | null,
    viewerLogin?: string | null,
  ): Promise<DockyardTeam | null> {
    const clean = slugOrId.trim();
    if (!clean) return null;
    const orgId = this.getOrgId();
    const row = this.ctx.storage.sql
      .exec<{
        team_id: string;
        slug: string;
        name: string;
        description: string | null;
        privacy: string;
        permission: string | null;
        html_url: string;
        member_count: number;
        repo_count: number;
        member_user_ids_json: string;
        member_logins_json: string;
        updated_at: number;
      }>(
        "SELECT * FROM org_teams WHERE lower(slug) = lower(?) OR team_id = ? LIMIT 1",
        clean,
        clean,
      )
      .toArray()[0];
    return row ? this.mapTeamRow(orgId, row, viewerUserId, viewerLogin) : null;
  }

  private readActiveMemberAccessSync(userId: string): ActiveMemberAccess | null {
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

  async getActiveMemberAccess(userId: string): Promise<ActiveMemberAccess | null> {
    return this.readActiveMemberAccessSync(userId);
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
    const access = await this.getActiveMemberAccess(input.userId);
    if (!access) return { valid: false };
    return { valid: true, ...access };
  }
}
