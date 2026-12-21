import { DurableObject } from "cloudflare:workers";
import { runSqlMigrations, type SqlMigration } from "../db/migrate.ts";
import type { AppEnv } from "../env.ts";
import { randomToken } from "../lib/crypto.ts";
import {
  resolveForgeKind,
  type ForgeKind,
  type ForgeOrgMember,
  type ForgeTeam,
} from "../lib/forge/index.ts";
import { buildMentionSnippet, extractMentionHandles } from "../lib/mentions.ts";
import {
  createMultiplayerForbiddenError,
  deduplicatePresencePeers,
  isThreadAccessMode,
  isWorkstreamItemKind,
  isWorkstreamStatus,
  isWorkstreamTemplate,
  maskedThreadAccessSummary,
  maskPresencePeersForViewer,
  resolveThreadAccessRole,
  validateWorkstreamItemStatus,
} from "../lib/multiplayer.ts";
import type {
  MultiplayerLiveServerEvent,
  OrgMentionNotification,
  OrgPresencePeer,
  OrgThreadAccessRequest,
  OrgThreadPromptSuggestion,
  RecordMentionsResult,
  ThreadAccessMode,
  ThreadAccessRequestedRole,
  ThreadAccessRequestStatus,
  ThreadAccessRole,
  ThreadAccessSummary,
  ThreadLinkedWorkstreamRef,
  ThreadPromptSuggestionStatus,
  UninvitedMentionCandidate,
  WorkstreamAuthor,
  WorkstreamCheckStatus,
  WorkstreamDetail,
  WorkstreamItemKind,
  WorkstreamItemRecord,
  WorkstreamLinkedThread,
  WorkstreamStatus,
  WorkstreamSummary,
  WorkstreamTaskStatus,
  WorkstreamTemplate,
} from "../lib/multiplayer-types.ts";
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
  {
    id: "011_org_multiplayer",
    statements: [
      `CREATE TABLE IF NOT EXISTS org_workstreams (
        id TEXT PRIMARY KEY NOT NULL,
        title TEXT NOT NULL,
        goal TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'active',
        template TEXT NOT NULL DEFAULT 'custom',
        team_id TEXT,
        team_slug TEXT,
        created_by_user_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_org_workstreams_team_slug ON org_workstreams (team_slug)`,
      `CREATE TABLE IF NOT EXISTS org_workstream_items (
        id TEXT PRIMARY KEY NOT NULL,
        workstream_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL DEFAULT '',
        status TEXT,
        author_user_id TEXT NOT NULL,
        author_display_name TEXT NOT NULL,
        author_avatar_url TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_org_workstream_items_ws ON org_workstream_items (workstream_id, created_at)`,
      `CREATE TABLE IF NOT EXISTS org_workstream_threads (
        workstream_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        environment_id TEXT,
        title TEXT NOT NULL DEFAULT '',
        owner_user_id TEXT NOT NULL,
        owner_display_name TEXT NOT NULL,
        branch TEXT,
        linked_at INTEGER NOT NULL,
        PRIMARY KEY (workstream_id, thread_id)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_org_workstream_threads_ws ON org_workstream_threads (workstream_id, linked_at)`,
      `CREATE TABLE IF NOT EXISTS org_thread_access (
        thread_id TEXT PRIMARY KEY NOT NULL,
        environment_id TEXT,
        owner_user_id TEXT NOT NULL,
        owner_display_name TEXT NOT NULL,
        access_mode TEXT NOT NULL DEFAULT 'org_view',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS org_thread_collaborators (
        thread_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (thread_id, user_id)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_org_thread_collaborators_user ON org_thread_collaborators (user_id)`,
      `CREATE TABLE IF NOT EXISTS org_thread_team_collaborators (
        thread_id TEXT NOT NULL,
        team_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (thread_id, team_id)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_org_thread_team_collaborators_team ON org_thread_team_collaborators (team_id)`,
    ],
  },
  {
    id: "012_org_participants_and_mentions",
    statements: [
      `ALTER TABLE org_workstreams ADD COLUMN participant_user_ids_json TEXT NOT NULL DEFAULT '[]'`,
      `ALTER TABLE org_workstreams ADD COLUMN participant_team_ids_json TEXT NOT NULL DEFAULT '[]'`,
      `CREATE TABLE IF NOT EXISTS org_mentions (
        id TEXT PRIMARY KEY NOT NULL,
        recipient_user_id TEXT NOT NULL,
        actor_user_id TEXT NOT NULL,
        actor_display_name TEXT NOT NULL,
        actor_avatar_url TEXT,
        target_kind TEXT NOT NULL,
        thread_id TEXT,
        environment_id TEXT,
        workstream_id TEXT,
        workstream_item_id TEXT,
        target_title TEXT NOT NULL,
        snippet TEXT NOT NULL,
        matched_handle TEXT NOT NULL,
        read_at INTEGER,
        created_at INTEGER NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_org_mentions_recipient ON org_mentions (recipient_user_id, created_at DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_org_mentions_unread ON org_mentions (recipient_user_id, read_at)`,
    ],
  },
  {
    id: "013_thread_access_titles_and_requests",
    statements: [
      `ALTER TABLE org_thread_access ADD COLUMN title TEXT NOT NULL DEFAULT ''`,
      `ALTER TABLE org_thread_access ADD COLUMN owner_avatar_url TEXT`,
      `CREATE TABLE IF NOT EXISTS org_thread_access_requests (
        id TEXT PRIMARY KEY NOT NULL,
        thread_id TEXT NOT NULL,
        environment_id TEXT,
        thread_title TEXT NOT NULL DEFAULT '',
        owner_user_id TEXT NOT NULL,
        requester_user_id TEXT NOT NULL,
        requester_display_name TEXT NOT NULL,
        requester_avatar_url TEXT,
        requested_role TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at INTEGER NOT NULL,
        resolved_at INTEGER,
        UNIQUE(thread_id, requester_user_id)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_org_thread_access_requests_owner ON org_thread_access_requests (owner_user_id, status, created_at DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_org_thread_access_requests_requester ON org_thread_access_requests (requester_user_id, status, created_at DESC)`,
    ],
  },
  {
    id: "014_thread_prompt_suggestions",
    statements: [
      `CREATE TABLE IF NOT EXISTS org_thread_prompt_suggestions (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        environment_id TEXT,
        thread_title TEXT NOT NULL DEFAULT '',
        owner_user_id TEXT NOT NULL,
        author_user_id TEXT NOT NULL,
        author_display_name TEXT NOT NULL,
        author_avatar_url TEXT,
        text TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at INTEGER NOT NULL,
        resolved_at INTEGER
      )`,
      `CREATE INDEX IF NOT EXISTS idx_org_prompt_suggestions_thread_status
        ON org_thread_prompt_suggestions (thread_id, status, created_at ASC)`,
      `CREATE INDEX IF NOT EXISTS idx_org_prompt_suggestions_owner_status
        ON org_thread_prompt_suggestions (owner_user_id, status, created_at DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_org_prompt_suggestions_author_status
        ON org_thread_prompt_suggestions (author_user_id, status, created_at DESC)`,
    ],
  },
];

interface LivePeerSocket {
  readonly socket: WebSocket;
  readonly userId: string;
  readonly userLogin: string;
  readonly sessionId: string;
  readonly displayName: string;
  readonly avatarUrl: string | null;
  readonly canWrite: boolean;
  workstreamId: string | null;
  environmentId: string | null;
  threadId: string | null;
  typingThreadId: string | null;
  updatedAt: number;
}

type WorkstreamRow = {
  id: string;
  title: string;
  goal: string;
  status: string;
  template: string;
  team_id: string | null;
  team_slug: string | null;
  participant_user_ids_json?: string | null;
  participant_team_ids_json?: string | null;
  created_by_user_id: string;
  created_at: number;
  updated_at: number;
};

type MentionRow = {
  id: string;
  recipient_user_id: string;
  actor_user_id: string;
  actor_display_name: string;
  actor_avatar_url: string | null;
  target_kind: string;
  thread_id: string | null;
  environment_id: string | null;
  workstream_id: string | null;
  workstream_item_id: string | null;
  target_title: string;
  snippet: string;
  matched_handle: string;
  read_at: number | null;
  created_at: number;
};

type WorkstreamItemRow = {
  id: string;
  workstream_id: string;
  kind: string;
  title: string;
  body: string;
  status: string | null;
  author_user_id: string;
  author_display_name: string;
  author_avatar_url: string | null;
  created_at: number;
  updated_at: number;
};

type WorkstreamThreadRow = {
  workstream_id: string;
  thread_id: string;
  environment_id: string | null;
  title: string;
  owner_user_id: string;
  owner_display_name: string;
  branch: string | null;
  linked_at: number;
};

interface StoredThreadAccessRow {
  readonly threadId: string;
  readonly environmentId: string | null;
  readonly title: string;
  readonly ownerUserId: string;
  readonly ownerDisplayName: string;
  readonly ownerAvatarUrl: string | null;
  readonly accessMode: ThreadAccessMode;
  readonly collaboratorUserIds: ReadonlyArray<string>;
  readonly collaboratorTeamIds: ReadonlyArray<string>;
  readonly updatedAt: number;
}

type ThreadAccessRequestRow = {
  id: string;
  thread_id: string;
  environment_id: string | null;
  thread_title: string;
  owner_user_id: string;
  requester_user_id: string;
  requester_display_name: string;
  requester_avatar_url: string | null;
  requested_role: string;
  status: string;
  created_at: number;
  resolved_at: number | null;
};

type ThreadPromptSuggestionRow = {
  id: string;
  thread_id: string;
  environment_id: string | null;
  thread_title: string;
  owner_user_id: string;
  author_user_id: string;
  author_display_name: string;
  author_avatar_url: string | null;
  text: string;
  status: string;
  created_at: number;
  resolved_at: number | null;
};

interface WorkstreamThreadViewer {
  readonly userId: string;
  readonly userLogin?: string | null;
  readonly canWrite: boolean;
}

const PRESENCE_BROADCAST_THROTTLE_MS = 250;
const MAX_WORKSTREAM_PARTICIPANT_USERS = 100;
const MAX_WORKSTREAM_PARTICIPANT_TEAMS = 50;
const MAX_MENTIONS_PER_RECIPIENT = 200;
const MAX_LINKED_WORKSTREAMS_PER_THREAD = 10;
const MAX_PENDING_PROMPT_SUGGESTIONS_PER_THREAD = 50;
const MAX_PROMPT_SUGGESTION_CHARS = 8_000;

function decodeHeaderValue(raw: string | null): string {
  if (!raw) return "";
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function cleanOptionalId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed.slice(0, 256) : null;
}

/**
 * Per-organization SQLite Durable Object (`orgId`).
 * Owns org profile, Forge metadata, members/roles/permissions, teams, revoked sessions,
 * live org presence, workstreams, and user-owned thread access controls.
 */
export class OrgDO extends DurableObject<AppEnv> {
  private readonly liveSockets = new Map<WebSocket, LivePeerSocket>();
  private presenceBroadcastTimer: ReturnType<typeof setTimeout> | null = null;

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

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname !== "/live/ws") {
      return new Response("Not Found", { status: 404 });
    }
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket upgrade", { status: 426 });
    }

    const userId = request.headers.get("X-D7-User-Id")?.trim() ?? "";
    if (!userId) {
      return new Response("Unauthorized", { status: 401 });
    }
    const sessionId = request.headers.get("X-D7-Session-Id")?.trim() || `ws_${randomToken(8)}`;
    const userLogin = decodeHeaderValue(request.headers.get("X-D7-User-Login")).trim();
    const rawDisplayName = decodeHeaderValue(request.headers.get("X-D7-Display-Name")).trim();
    const displayName = rawDisplayName || userLogin || userId;
    const rawAvatar = request.headers.get("X-D7-Avatar-Url")?.trim() ?? "";
    const avatarUrl = rawAvatar.length > 0 ? rawAvatar : null;
    const canWrite = request.headers.get("X-D7-Can-Write") !== "0";

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    server.accept();

    const peer: LivePeerSocket = {
      socket: server,
      userId,
      userLogin,
      sessionId,
      displayName,
      avatarUrl,
      canWrite,
      workstreamId: null,
      environmentId: null,
      threadId: null,
      typingThreadId: null,
      updatedAt: Date.now(),
    };
    this.liveSockets.set(server, peer);

    const mentionSnapshot = this.listMentionsSync(userId, { limit: 50 });
    const snapshot: MultiplayerLiveServerEvent = {
      type: "snapshot",
      workstreams: this.listWorkstreamsSync(),
      peers: this.buildPeersForViewer(userId, userLogin, canWrite),
      threadAccess: this.listThreadAccessForViewerSync(userId, canWrite, userLogin),
      mentions: mentionSnapshot.mentions,
      unreadMentionCount: mentionSnapshot.unreadCount,
      accessRequests: this.listAccessRequestsSync(userId),
      promptSuggestions: this.listPromptSuggestionsForViewerSync(userId),
    };
    this.sendEvent(server, snapshot);
    this.broadcastPeersNow(server);

    server.addEventListener("message", (event) => {
      if (typeof event.data !== "string") return;
      let parsed: Record<string, unknown>;
      try {
        const raw = JSON.parse(event.data);
        if (!raw || typeof raw !== "object") return;
        parsed = raw as Record<string, unknown>;
      } catch {
        return;
      }

      if (parsed.type === "ping") {
        const ts =
          typeof parsed.ts === "number" && Number.isFinite(parsed.ts) ? parsed.ts : Date.now();
        this.sendEvent(server, { type: "pong", ts });
        return;
      }

      if (parsed.type === "presence") {
        peer.workstreamId = cleanOptionalId(parsed.workstreamId);
        peer.environmentId = cleanOptionalId(parsed.environmentId);
        peer.threadId = cleanOptionalId(parsed.threadId);
        peer.typingThreadId = cleanOptionalId(parsed.typingThreadId);
        peer.updatedAt = Date.now();
        this.schedulePresenceBroadcast();
        return;
      }

      if (parsed.type === "typing") {
        peer.typingThreadId = cleanOptionalId(parsed.typingThreadId ?? parsed.threadId);
        peer.updatedAt = Date.now();
        this.schedulePresenceBroadcast();
      }
    });

    const onDisconnect = () => {
      if (this.liveSockets.delete(server)) {
        this.broadcastPeersNow();
      }
    };
    server.addEventListener("close", onDisconnect);
    server.addEventListener("error", onDisconnect);

    return new Response(null, { status: 101, webSocket: client });
  }

  private sendEvent(socket: WebSocket, event: MultiplayerLiveServerEvent): void {
    if (socket.readyState !== 1) {
      this.liveSockets.delete(socket);
      return;
    }
    try {
      socket.send(JSON.stringify(event));
    } catch {
      this.liveSockets.delete(socket);
    }
  }

  private broadcastEvent(event: MultiplayerLiveServerEvent): void {
    const payload = JSON.stringify(event);
    for (const socket of this.liveSockets.keys()) {
      if (socket.readyState !== 1) {
        this.liveSockets.delete(socket);
        continue;
      }
      try {
        socket.send(payload);
      } catch {
        this.liveSockets.delete(socket);
      }
    }
  }

  private pushEventToUser(userId: string, event: MultiplayerLiveServerEvent): void {
    const payload = JSON.stringify(event);
    for (const [socket, peer] of this.liveSockets.entries()) {
      if (peer.userId !== userId) continue;
      if (socket.readyState !== 1) {
        this.liveSockets.delete(socket);
        continue;
      }
      try {
        socket.send(payload);
      } catch {
        this.liveSockets.delete(socket);
      }
    }
  }

  private schedulePresenceBroadcast(): void {
    if (this.presenceBroadcastTimer !== null) return;
    this.presenceBroadcastTimer = setTimeout(() => {
      this.presenceBroadcastTimer = null;
      this.broadcastPeersNow();
    }, PRESENCE_BROADCAST_THROTTLE_MS);
  }

  private broadcastPeersNow(excludeSocket?: WebSocket): void {
    if (this.presenceBroadcastTimer !== null) {
      clearTimeout(this.presenceBroadcastTimer);
      this.presenceBroadcastTimer = null;
    }
    const rawPeers = this.collectLivePeers();
    const deduped = deduplicatePresencePeers(rawPeers);
    for (const [socket, recipient] of this.liveSockets.entries()) {
      if (excludeSocket && socket === excludeSocket) continue;
      if (socket.readyState !== 1) {
        this.liveSockets.delete(socket);
        continue;
      }
      const viewerTeamIds = this.getUserTeamIds(recipient.userId, recipient.userLogin);
      const masked = maskPresencePeersForViewer(deduped, (threadId) =>
        this.canViewerSeeThreadSync(threadId, recipient.userId, viewerTeamIds, recipient.canWrite),
      );
      this.sendEvent(socket, { type: "peers", peers: masked });
    }
  }

  private collectLivePeers(): Array<OrgPresencePeer> {
    const peers: OrgPresencePeer[] = [];
    for (const [socket, entry] of this.liveSockets.entries()) {
      if (socket.readyState !== 1) {
        this.liveSockets.delete(socket);
        continue;
      }
      peers.push({
        userId: entry.userId,
        displayName: entry.displayName,
        avatarUrl: entry.avatarUrl,
        workstreamId: entry.workstreamId,
        environmentId: entry.environmentId,
        threadId: entry.threadId,
        typingThreadId: entry.typingThreadId,
        updatedAt: entry.updatedAt,
      });
    }
    return peers;
  }

  private buildPeersForViewer(
    viewerUserId: string,
    viewerUserLogin: string,
    viewerCanWrite: boolean,
  ): Array<OrgPresencePeer> {
    const deduped = deduplicatePresencePeers(this.collectLivePeers());
    const viewerTeamIds = this.getUserTeamIds(viewerUserId, viewerUserLogin);
    return maskPresencePeersForViewer(deduped, (threadId) =>
      this.canViewerSeeThreadSync(threadId, viewerUserId, viewerTeamIds, viewerCanWrite),
    );
  }

  private getUserTeamIds(userId: string, userLogin?: string | null): Set<string> {
    const cleanUserId = userId.trim();
    let cleanLogin = userLogin?.trim().toLowerCase() ?? "";
    if (!cleanLogin && cleanUserId) {
      const memberRow = this.ctx.storage.sql
        .exec<{ github_login: string }>(
          "SELECT github_login FROM org_members WHERE user_id = ? LIMIT 1",
          cleanUserId,
        )
        .toArray()[0];
      cleanLogin = memberRow?.github_login?.trim().toLowerCase() ?? "";
    }

    const teamIds = new Set<string>();
    const rows = this.ctx.storage.sql
      .exec<{
        team_id: string;
        member_user_ids_json: string;
        member_logins_json: string;
      }>("SELECT team_id, member_user_ids_json, member_logins_json FROM org_teams")
      .toArray();
    for (const row of rows) {
      const memberIds = parseScopesJson(row.member_user_ids_json);
      const memberLogins = parseScopesJson(row.member_logins_json);
      if (
        (cleanUserId && memberIds.includes(cleanUserId)) ||
        (cleanLogin && memberLogins.some((login) => login.toLowerCase() === cleanLogin))
      ) {
        teamIds.add(row.team_id);
      }
    }
    return teamIds;
  }

  private resolveTeamReferenceSync(input: {
    readonly teamId?: string | null;
    readonly teamSlug?: string | null;
  }): { readonly teamId: string | null; readonly teamSlug: string | null } {
    const rawId = input.teamId?.trim() || null;
    const rawSlug = input.teamSlug?.trim() || null;
    const lookup = rawId ?? rawSlug;
    if (!lookup) return { teamId: null, teamSlug: null };

    const row = this.ctx.storage.sql
      .exec<{ team_id: string; slug: string }>(
        "SELECT team_id, slug FROM org_teams WHERE team_id = ? OR lower(slug) = lower(?) LIMIT 1",
        lookup,
        lookup,
      )
      .toArray()[0];
    if (row) {
      return { teamId: row.team_id, teamSlug: row.slug };
    }
    return { teamId: rawId, teamSlug: rawSlug };
  }

  private parseWorkstreamParticipantsSync(row: WorkstreamRow): {
    readonly participantUserIds: Array<string>;
    readonly participantTeamIds: Array<string>;
  } {
    const rawUsers = row.participant_user_ids_json
      ? parseScopesJson(row.participant_user_ids_json)
      : [];
    const dedupedUsers = [...new Set(rawUsers.map((id) => id.trim()).filter(Boolean))];
    const fallbackCreator = row.created_by_user_id.trim();
    const participantUserIds =
      dedupedUsers.length > 0 ? dedupedUsers : fallbackCreator ? [fallbackCreator] : [];

    const rawTeams = row.participant_team_ids_json
      ? parseScopesJson(row.participant_team_ids_json)
      : [];
    const participantTeamIds = [...new Set(rawTeams.map((id) => id.trim()).filter(Boolean))];

    return { participantUserIds, participantTeamIds };
  }

  private buildWorkstreamSummarySync(row: WorkstreamRow): WorkstreamSummary {
    const itemStats = this.ctx.storage.sql
      .exec<{ kind: string; status: string | null; count: number }>(
        `SELECT kind, status, COUNT(*) AS count
         FROM org_workstream_items
         WHERE workstream_id = ?
         GROUP BY kind, status`,
        row.id,
      )
      .toArray();
    let taskCount = 0;
    let doneTaskCount = 0;
    let checkCount = 0;
    let passingCheckCount = 0;
    let failingCheckCount = 0;
    let noteCount = 0;
    for (const stat of itemStats) {
      if (stat.kind === "task") {
        taskCount += stat.count;
        if (stat.status === "done") doneTaskCount += stat.count;
      } else if (stat.kind === "check") {
        checkCount += stat.count;
        if (stat.status === "passing") passingCheckCount += stat.count;
        else if (stat.status === "failing") failingCheckCount += stat.count;
      } else if (stat.kind === "note") {
        noteCount += stat.count;
      }
    }
    const threadCountRow = this.ctx.storage.sql
      .exec<{ count: number }>(
        "SELECT COUNT(*) AS count FROM org_workstream_threads WHERE workstream_id = ?",
        row.id,
      )
      .toArray()[0];
    const { participantUserIds, participantTeamIds } = this.parseWorkstreamParticipantsSync(row);

    return {
      id: row.id,
      orgId: this.getOrgId(),
      title: row.title,
      goal: row.goal,
      status: isWorkstreamStatus(row.status) ? row.status : "active",
      template: isWorkstreamTemplate(row.template) ? row.template : "custom",
      teamId: row.team_id,
      teamSlug: row.team_slug,
      participantUserIds,
      participantTeamIds,
      taskCount,
      doneTaskCount,
      checkCount,
      passingCheckCount,
      failingCheckCount,
      noteCount,
      threadCount: threadCountRow?.count ?? 0,
      createdByUserId: row.created_by_user_id,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private getWorkstreamRowSync(id: string): WorkstreamRow | null {
    return (
      this.ctx.storage.sql
        .exec<WorkstreamRow>("SELECT * FROM org_workstreams WHERE id = ? LIMIT 1", id)
        .toArray()[0] ?? null
    );
  }

  private mapWorkstreamItemRow(row: WorkstreamItemRow): WorkstreamItemRecord {
    const kind: WorkstreamItemKind = isWorkstreamItemKind(row.kind) ? row.kind : "note";
    const validated = validateWorkstreamItemStatus(kind, row.status, {
      defaultWhenUndefined: true,
    });
    return {
      id: row.id,
      workstreamId: row.workstream_id,
      kind,
      title: row.title,
      body: row.body,
      status: validated.ok ? validated.status : null,
      author: {
        userId: row.author_user_id,
        displayName: row.author_display_name,
        avatarUrl: row.author_avatar_url,
      },
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private listWorkstreamThreadsSync(
    wsId: string,
    viewer?: WorkstreamThreadViewer,
  ): Array<WorkstreamLinkedThread> {
    const viewerTeamIds = viewer ? this.getUserTeamIds(viewer.userId, viewer.userLogin) : null;
    return this.ctx.storage.sql
      .exec<WorkstreamThreadRow>(
        `SELECT * FROM org_workstream_threads
         WHERE workstream_id = ?
         ORDER BY linked_at DESC, thread_id ASC`,
        wsId,
      )
      .toArray()
      .map((row) => {
        const accessRecord = this.readThreadAccessRowSync(row.thread_id);
        if (accessRecord) {
          const myRole: ThreadAccessRole | null = viewer
            ? resolveThreadAccessRole(accessRecord, {
                viewerUserId: viewer.userId,
                viewerTeamIds: viewerTeamIds!,
                viewerCanWrite: viewer.canWrite,
              })
            : null;
          return {
            threadId: row.thread_id,
            environmentId: row.environment_id ?? accessRecord.environmentId,
            title: row.title || accessRecord.title,
            ownerUserId: accessRecord.ownerUserId,
            ownerDisplayName: accessRecord.ownerDisplayName,
            branch: row.branch,
            linkedAt: row.linked_at,
            accessMode: accessRecord.accessMode,
            myRole,
          };
        }
        const ownerUserId = row.owner_user_id.trim() || null;
        const ownerDisplayName = row.owner_display_name.trim() || null;
        const myRole: ThreadAccessRole | null = viewer
          ? ownerUserId && viewer.userId === ownerUserId
            ? "owner"
            : "none"
          : null;
        return {
          threadId: row.thread_id,
          environmentId: row.environment_id,
          title: row.title,
          ownerUserId,
          ownerDisplayName,
          branch: row.branch,
          linkedAt: row.linked_at,
          accessMode: "private",
          myRole,
        };
      });
  }

  private broadcastWorkstreamThreadsUpdated(wsId: string, workstream: WorkstreamSummary): void {
    for (const [socket, recipient] of this.liveSockets.entries()) {
      if (socket.readyState !== 1) {
        this.liveSockets.delete(socket);
        continue;
      }
      const threads = this.listWorkstreamThreadsSync(wsId, {
        userId: recipient.userId,
        userLogin: recipient.userLogin,
        canWrite: recipient.canWrite,
      });
      this.sendEvent(socket, {
        type: "workstream.threads.updated",
        workstreamId: wsId,
        threads,
        workstream,
      });
    }
  }

  private listWorkstreamsSync(teamSlug?: string | null): Array<WorkstreamSummary> {
    const cleanSlug = teamSlug?.trim().toLowerCase() ?? "";
    const rows = cleanSlug
      ? this.ctx.storage.sql
          .exec<WorkstreamRow>(
            `SELECT * FROM org_workstreams
             WHERE lower(COALESCE(team_slug, '')) = ?
             ORDER BY updated_at DESC, created_at DESC`,
            cleanSlug,
          )
          .toArray()
      : this.ctx.storage.sql
          .exec<WorkstreamRow>(
            `SELECT * FROM org_workstreams
             ORDER BY updated_at DESC, created_at DESC`,
          )
          .toArray();
    return rows.map((row) => this.buildWorkstreamSummarySync(row));
  }

  async listWorkstreams(teamSlug?: string | null): Promise<Array<WorkstreamSummary>> {
    return this.listWorkstreamsSync(teamSlug);
  }

  async createWorkstream(input: {
    readonly title: string;
    readonly goal?: string;
    readonly status?: WorkstreamStatus;
    readonly template?: WorkstreamTemplate;
    readonly teamId?: string | null;
    readonly teamSlug?: string | null;
    readonly participantUserIds?: ReadonlyArray<string>;
    readonly participantTeamIds?: ReadonlyArray<string>;
    readonly createdByUserId: string;
  }): Promise<WorkstreamSummary> {
    const now = Date.now();
    const id = `ws_${randomToken(12)}`;
    const title = input.title.trim().slice(0, 200);
    const goal = (input.goal ?? "").trim().slice(0, 4000);
    const status: WorkstreamStatus = isWorkstreamStatus(input.status) ? input.status : "active";
    const template: WorkstreamTemplate = isWorkstreamTemplate(input.template)
      ? input.template
      : "custom";
    const team = this.resolveTeamReferenceSync({
      teamId: input.teamId ?? null,
      teamSlug: input.teamSlug ?? null,
    });
    const participantUserIds = [
      ...new Set(
        [input.createdByUserId, ...(input.participantUserIds ?? [])]
          .map((uid) => uid.trim())
          .filter(Boolean),
      ),
    ].slice(0, MAX_WORKSTREAM_PARTICIPANT_USERS);
    const participantTeamIds = this.canonicalizeTeamIdsSync([
      ...(team.teamId ? [team.teamId] : []),
      ...(input.participantTeamIds ?? []),
    ]).slice(0, MAX_WORKSTREAM_PARTICIPANT_TEAMS);
    const participantUserIdsJson = JSON.stringify(participantUserIds);
    const participantTeamIdsJson = JSON.stringify(participantTeamIds);

    this.ctx.storage.sql.exec(
      `INSERT INTO org_workstreams (
         id, title, goal, status, template, team_id, team_slug,
         participant_user_ids_json, participant_team_ids_json,
         created_by_user_id, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      title,
      goal,
      status,
      template,
      team.teamId,
      team.teamSlug,
      participantUserIdsJson,
      participantTeamIdsJson,
      input.createdByUserId,
      now,
      now,
    );

    const summary = this.buildWorkstreamSummarySync({
      id,
      title,
      goal,
      status,
      template,
      team_id: team.teamId,
      team_slug: team.teamSlug,
      participant_user_ids_json: participantUserIdsJson,
      participant_team_ids_json: participantTeamIdsJson,
      created_by_user_id: input.createdByUserId,
      created_at: now,
      updated_at: now,
    });
    this.broadcastEvent({ type: "workstream.upserted", workstream: summary });
    return summary;
  }

  async getWorkstream(
    id: string,
    viewer?: WorkstreamThreadViewer,
  ): Promise<WorkstreamDetail | null> {
    const row = this.getWorkstreamRowSync(id);
    if (!row) return null;
    const workstream = this.buildWorkstreamSummarySync(row);
    const items = this.ctx.storage.sql
      .exec<WorkstreamItemRow>(
        `SELECT * FROM org_workstream_items
         WHERE workstream_id = ?
         ORDER BY created_at ASC, id ASC`,
        id,
      )
      .toArray()
      .map((itemRow) => this.mapWorkstreamItemRow(itemRow));
    const threads = this.listWorkstreamThreadsSync(id, viewer);
    return { workstream, items, threads };
  }

  async updateWorkstream(
    id: string,
    patch: {
      readonly title?: string;
      readonly goal?: string;
      readonly status?: WorkstreamStatus;
      readonly template?: WorkstreamTemplate;
      readonly teamId?: string | null;
      readonly teamSlug?: string | null;
    },
  ): Promise<WorkstreamSummary | null> {
    const existing = this.getWorkstreamRowSync(id);
    if (!existing) return null;

    const now = Date.now();
    const title =
      patch.title !== undefined && patch.title.trim().length > 0
        ? patch.title.trim().slice(0, 200)
        : existing.title;
    const goal = patch.goal !== undefined ? patch.goal.trim().slice(0, 4000) : existing.goal;
    const status =
      patch.status !== undefined && isWorkstreamStatus(patch.status)
        ? patch.status
        : existing.status;
    const template =
      patch.template !== undefined && isWorkstreamTemplate(patch.template)
        ? patch.template
        : existing.template;

    let teamId = existing.team_id;
    let teamSlug = existing.team_slug;
    if (patch.teamId !== undefined || patch.teamSlug !== undefined) {
      if (patch.teamId === null && patch.teamSlug === null) {
        teamId = null;
        teamSlug = null;
      } else {
        const resolved = this.resolveTeamReferenceSync({
          teamId: patch.teamId ?? null,
          teamSlug: patch.teamSlug ?? null,
        });
        teamId = resolved.teamId;
        teamSlug = resolved.teamSlug;
      }
    }

    this.ctx.storage.sql.exec(
      `UPDATE org_workstreams
       SET title = ?, goal = ?, status = ?, template = ?, team_id = ?, team_slug = ?, updated_at = ?
       WHERE id = ?`,
      title,
      goal,
      status,
      template,
      teamId,
      teamSlug,
      now,
      id,
    );

    const updated = this.getWorkstreamRowSync(id);
    if (!updated) return null;
    const summary = this.buildWorkstreamSummarySync(updated);
    this.broadcastEvent({ type: "workstream.upserted", workstream: summary });
    const titleChanged = title !== existing.title;
    const archivedChanged = (status === "archived") !== (existing.status === "archived");
    if (titleChanged || archivedChanged) {
      this.broadcastLinkedThreadsAccessUpdated(id);
    }
    return summary;
  }

  async updateWorkstreamParticipants(
    workstreamId: string,
    input: {
      readonly participantUserIds?: ReadonlyArray<string>;
      readonly participantTeamIds?: ReadonlyArray<string>;
      readonly addUserIds?: ReadonlyArray<string>;
      readonly removeUserIds?: ReadonlyArray<string>;
      readonly addTeamIds?: ReadonlyArray<string>;
      readonly removeTeamIds?: ReadonlyArray<string>;
    },
  ): Promise<WorkstreamSummary | null> {
    const existing = this.getWorkstreamRowSync(workstreamId);
    if (!existing) return null;

    const current = this.parseWorkstreamParticipantsSync(existing);
    const userSet = new Set<string>(
      (input.participantUserIds !== undefined
        ? input.participantUserIds
        : current.participantUserIds
      )
        .map((uid) => uid.trim())
        .filter(Boolean),
    );
    if (input.addUserIds) {
      for (const uid of input.addUserIds) {
        const clean = uid.trim();
        if (clean) userSet.add(clean);
      }
    }
    if (input.removeUserIds) {
      for (const uid of input.removeUserIds) {
        const clean = uid.trim();
        if (clean) userSet.delete(clean);
      }
    }
    const nextUserIds = [...userSet].slice(0, MAX_WORKSTREAM_PARTICIPANT_USERS);

    const teamSet = new Set<string>(
      input.participantTeamIds !== undefined
        ? this.canonicalizeTeamIdsSync(input.participantTeamIds)
        : current.participantTeamIds,
    );
    if (input.addTeamIds) {
      for (const tid of this.canonicalizeTeamIdsSync(input.addTeamIds)) {
        teamSet.add(tid);
      }
    }
    if (input.removeTeamIds) {
      for (const rawTid of input.removeTeamIds) {
        const clean = rawTid.trim();
        if (clean) teamSet.delete(clean);
      }
      for (const tid of this.canonicalizeTeamIdsSync(input.removeTeamIds)) {
        teamSet.delete(tid);
      }
    }
    const nextTeamIds = [...teamSet].slice(0, MAX_WORKSTREAM_PARTICIPANT_TEAMS);

    const now = Date.now();
    this.ctx.storage.sql.exec(
      `UPDATE org_workstreams
       SET participant_user_ids_json = ?, participant_team_ids_json = ?, updated_at = ?
       WHERE id = ?`,
      JSON.stringify(nextUserIds),
      JSON.stringify(nextTeamIds),
      now,
      workstreamId,
    );

    const updated = this.getWorkstreamRowSync(workstreamId);
    if (!updated) return null;
    const summary = this.buildWorkstreamSummarySync(updated);
    this.broadcastEvent({ type: "workstream.upserted", workstream: summary });
    return summary;
  }

  async deleteWorkstream(id: string): Promise<boolean> {
    const existing = this.getWorkstreamRowSync(id);
    if (!existing) return false;
    const affectedThreadIds = this.ctx.storage.sql
      .exec<{ thread_id: string }>(
        "SELECT thread_id FROM org_workstream_threads WHERE workstream_id = ?",
        id,
      )
      .toArray()
      .map((row) => row.thread_id);
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("DELETE FROM org_workstream_items WHERE workstream_id = ?", id);
      this.ctx.storage.sql.exec("DELETE FROM org_workstream_threads WHERE workstream_id = ?", id);
      this.ctx.storage.sql.exec("DELETE FROM org_workstreams WHERE id = ?", id);
    });
    this.broadcastEvent({ type: "workstream.deleted", workstreamId: id });
    for (const threadId of affectedThreadIds) {
      const record = this.readThreadAccessRowSync(threadId);
      if (record) {
        this.broadcastThreadAccessUpdated(record, { skipPeerBroadcast: true });
      }
    }
    return true;
  }

  async addWorkstreamItem(
    wsId: string,
    input: {
      readonly kind: WorkstreamItemKind;
      readonly title: string;
      readonly body?: string;
      readonly status?: WorkstreamTaskStatus | WorkstreamCheckStatus | null;
      readonly author: WorkstreamAuthor;
    },
  ): Promise<{
    readonly item: WorkstreamItemRecord;
    readonly workstream: WorkstreamSummary;
  } | null> {
    const existingWs = this.getWorkstreamRowSync(wsId);
    if (!existingWs) return null;

    const statusCheck = validateWorkstreamItemStatus(input.kind, input.status, {
      defaultWhenUndefined: true,
    });
    if (!statusCheck.ok) {
      throw new Error(statusCheck.error);
    }

    const now = Date.now();
    const id = `wsi_${randomToken(12)}`;
    const title = input.title.trim().slice(0, 300);
    const body = (input.body ?? "").trim().slice(0, 16_000);
    const authorDisplayName = input.author.displayName.trim() || input.author.userId;

    const authorUserId = input.author.userId.trim();
    const existingParticipants = this.parseWorkstreamParticipantsSync(existingWs);
    const shouldAddAuthor =
      authorUserId.length > 0 &&
      !existingParticipants.participantUserIds.includes(authorUserId) &&
      existingParticipants.participantUserIds.length < MAX_WORKSTREAM_PARTICIPANT_USERS;
    const nextParticipantUsersJson = shouldAddAuthor
      ? JSON.stringify([...existingParticipants.participantUserIds, authorUserId])
      : null;

    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        `INSERT INTO org_workstream_items (
           id, workstream_id, kind, title, body, status,
           author_user_id, author_display_name, author_avatar_url, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        wsId,
        input.kind,
        title,
        body,
        statusCheck.status,
        input.author.userId,
        authorDisplayName,
        input.author.avatarUrl ?? null,
        now,
        now,
      );
      if (nextParticipantUsersJson !== null) {
        this.ctx.storage.sql.exec(
          "UPDATE org_workstreams SET participant_user_ids_json = ?, updated_at = ? WHERE id = ?",
          nextParticipantUsersJson,
          now,
          wsId,
        );
      } else {
        this.ctx.storage.sql.exec(
          "UPDATE org_workstreams SET updated_at = ? WHERE id = ?",
          now,
          wsId,
        );
      }
    });

    const item: WorkstreamItemRecord = {
      id,
      workstreamId: wsId,
      kind: input.kind,
      title,
      body,
      status: statusCheck.status,
      author: {
        userId: input.author.userId,
        displayName: authorDisplayName,
        avatarUrl: input.author.avatarUrl ?? null,
      },
      createdAt: now,
      updatedAt: now,
    };
    const updatedWs = this.getWorkstreamRowSync(wsId)!;
    const workstream = this.buildWorkstreamSummarySync(updatedWs);
    this.broadcastEvent({
      type: "workstream.item.upserted",
      workstreamId: wsId,
      item,
      workstream,
    });
    return { item, workstream };
  }

  async updateWorkstreamItem(
    wsId: string,
    itemId: string,
    patch: {
      readonly title?: string;
      readonly body?: string;
      readonly status?: WorkstreamTaskStatus | WorkstreamCheckStatus | null;
    },
  ): Promise<{
    readonly item: WorkstreamItemRecord;
    readonly workstream: WorkstreamSummary;
  } | null> {
    const existingRow = this.ctx.storage.sql
      .exec<WorkstreamItemRow>(
        "SELECT * FROM org_workstream_items WHERE workstream_id = ? AND id = ? LIMIT 1",
        wsId,
        itemId,
      )
      .toArray()[0];
    if (!existingRow) return null;

    const kind: WorkstreamItemKind = isWorkstreamItemKind(existingRow.kind)
      ? existingRow.kind
      : "note";
    let nextStatus = existingRow.status;
    if (patch.status !== undefined) {
      const statusCheck = validateWorkstreamItemStatus(kind, patch.status, {
        defaultWhenUndefined: false,
      });
      if (!statusCheck.ok) {
        throw new Error(statusCheck.error);
      }
      nextStatus = statusCheck.status;
    }

    const now = Date.now();
    const nextTitle =
      patch.title !== undefined ? patch.title.trim().slice(0, 300) : existingRow.title;
    const nextBody =
      patch.body !== undefined ? patch.body.trim().slice(0, 16_000) : existingRow.body;

    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        `UPDATE org_workstream_items
         SET title = ?, body = ?, status = ?, updated_at = ?
         WHERE workstream_id = ? AND id = ?`,
        nextTitle,
        nextBody,
        nextStatus,
        now,
        wsId,
        itemId,
      );
      this.ctx.storage.sql.exec(
        "UPDATE org_workstreams SET updated_at = ? WHERE id = ?",
        now,
        wsId,
      );
    });

    const updatedItemRow = this.ctx.storage.sql
      .exec<WorkstreamItemRow>(
        "SELECT * FROM org_workstream_items WHERE workstream_id = ? AND id = ? LIMIT 1",
        wsId,
        itemId,
      )
      .toArray()[0]!;
    const item = this.mapWorkstreamItemRow(updatedItemRow);
    const updatedWs = this.getWorkstreamRowSync(wsId)!;
    const workstream = this.buildWorkstreamSummarySync(updatedWs);
    this.broadcastEvent({
      type: "workstream.item.upserted",
      workstreamId: wsId,
      item,
      workstream,
    });
    return { item, workstream };
  }

  async deleteWorkstreamItem(
    wsId: string,
    itemId: string,
  ): Promise<{ readonly itemId: string; readonly workstream: WorkstreamSummary } | null> {
    const existing = this.ctx.storage.sql
      .exec<{ id: string }>(
        "SELECT id FROM org_workstream_items WHERE workstream_id = ? AND id = ? LIMIT 1",
        wsId,
        itemId,
      )
      .toArray()[0];
    if (!existing) return null;

    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        "DELETE FROM org_workstream_items WHERE workstream_id = ? AND id = ?",
        wsId,
        itemId,
      );
      this.ctx.storage.sql.exec(
        "UPDATE org_workstreams SET updated_at = ? WHERE id = ?",
        now,
        wsId,
      );
    });

    const updatedWs = this.getWorkstreamRowSync(wsId)!;
    const workstream = this.buildWorkstreamSummarySync(updatedWs);
    this.broadcastEvent({
      type: "workstream.item.deleted",
      workstreamId: wsId,
      itemId,
      workstream,
    });
    return { itemId, workstream };
  }

  async linkWorkstreamThread(
    wsId: string,
    input: {
      readonly threadId: string;
      readonly environmentId?: string | null;
      readonly title?: string;
      readonly ownerUserId: string;
      readonly ownerDisplayName: string;
      readonly branch?: string | null;
    },
    viewer?: WorkstreamThreadViewer,
  ): Promise<{
    readonly threads: Array<WorkstreamLinkedThread>;
    readonly workstream: WorkstreamSummary;
  } | null> {
    const existingWs = this.getWorkstreamRowSync(wsId);
    if (!existingWs) return null;

    const now = Date.now();
    const threadId = input.threadId.trim();
    const environmentId = cleanOptionalId(input.environmentId);
    const title = (input.title ?? "").trim().slice(0, 300);
    const branch = cleanOptionalId(input.branch);
    const ownerDisplayName = input.ownerDisplayName.trim() || input.ownerUserId;

    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        `INSERT INTO org_workstream_threads (
           workstream_id, thread_id, environment_id, title, owner_user_id, owner_display_name, branch, linked_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(workstream_id, thread_id) DO UPDATE SET
           environment_id = COALESCE(excluded.environment_id, org_workstream_threads.environment_id),
           title = CASE WHEN excluded.title != '' THEN excluded.title ELSE org_workstream_threads.title END,
           branch = COALESCE(excluded.branch, org_workstream_threads.branch),
           owner_user_id = excluded.owner_user_id,
           owner_display_name = excluded.owner_display_name`,
        wsId,
        threadId,
        environmentId,
        title,
        input.ownerUserId,
        ownerDisplayName,
        branch,
        now,
      );
      if (title.length > 0) {
        const existingAccess = this.ctx.storage.sql
          .exec<{ title: string }>(
            "SELECT title FROM org_thread_access WHERE thread_id = ? LIMIT 1",
            threadId,
          )
          .toArray()[0];
        if (existingAccess && existingAccess.title !== title) {
          this.ctx.storage.sql.exec(
            "UPDATE org_thread_access SET title = ?, updated_at = ? WHERE thread_id = ?",
            title,
            now,
            threadId,
          );
        }
      }
      this.ctx.storage.sql.exec(
        "UPDATE org_workstreams SET updated_at = ? WHERE id = ?",
        now,
        wsId,
      );
    });

    const updatedAccess = this.readThreadAccessRowSync(threadId);
    if (updatedAccess) {
      this.broadcastThreadAccessUpdated(updatedAccess, { skipPeerBroadcast: true });
    }

    const threads = this.listWorkstreamThreadsSync(wsId, viewer);
    const updatedWs = this.getWorkstreamRowSync(wsId)!;
    const workstream = this.buildWorkstreamSummarySync(updatedWs);
    this.broadcastWorkstreamThreadsUpdated(wsId, workstream);
    return { threads, workstream };
  }

  async unlinkWorkstreamThread(
    wsId: string,
    threadId: string,
    viewer?: WorkstreamThreadViewer,
  ): Promise<{
    readonly threads: Array<WorkstreamLinkedThread>;
    readonly workstream: WorkstreamSummary;
  } | null> {
    const existingWs = this.getWorkstreamRowSync(wsId);
    if (!existingWs) return null;

    const now = Date.now();
    let wasLinked = false;
    this.ctx.storage.transactionSync(() => {
      const existingLink = this.ctx.storage.sql
        .exec<{ thread_id: string }>(
          "SELECT thread_id FROM org_workstream_threads WHERE workstream_id = ? AND thread_id = ? LIMIT 1",
          wsId,
          threadId,
        )
        .toArray()[0];
      wasLinked = Boolean(existingLink);
      this.ctx.storage.sql.exec(
        "DELETE FROM org_workstream_threads WHERE workstream_id = ? AND thread_id = ?",
        wsId,
        threadId,
      );
      this.ctx.storage.sql.exec(
        "UPDATE org_workstreams SET updated_at = ? WHERE id = ?",
        now,
        wsId,
      );
    });

    if (wasLinked) {
      const accessRecord = this.readThreadAccessRowSync(threadId);
      if (accessRecord) {
        this.broadcastThreadAccessUpdated(accessRecord, { skipPeerBroadcast: true });
      }
    }

    const threads = this.listWorkstreamThreadsSync(wsId, viewer);
    const updatedWs = this.getWorkstreamRowSync(wsId)!;
    const workstream = this.buildWorkstreamSummarySync(updatedWs);
    this.broadcastWorkstreamThreadsUpdated(wsId, workstream);
    return { threads, workstream };
  }

  private lookupMemberAvatarSync(userId: string): string | null {
    if (!userId) return null;
    const row = this.ctx.storage.sql
      .exec<{ avatar_url: string | null }>(
        "SELECT avatar_url FROM org_members WHERE user_id = ? LIMIT 1",
        userId,
      )
      .toArray()[0];
    const avatar = row?.avatar_url?.trim();
    return avatar && avatar.length > 0 ? avatar : null;
  }

  private readThreadAccessRowSync(threadId: string): StoredThreadAccessRow | null {
    const row = this.ctx.storage.sql
      .exec<{
        thread_id: string;
        environment_id: string | null;
        title: string;
        owner_user_id: string;
        owner_display_name: string;
        owner_avatar_url: string | null;
        access_mode: string;
        updated_at: number;
      }>(
        `SELECT thread_id, environment_id, title, owner_user_id, owner_display_name, owner_avatar_url, access_mode, updated_at
         FROM org_thread_access
         WHERE thread_id = ?
         LIMIT 1`,
        threadId,
      )
      .toArray()[0];
    if (!row) return null;
    const collaboratorUserIds = this.ctx.storage.sql
      .exec<{ user_id: string }>(
        "SELECT user_id FROM org_thread_collaborators WHERE thread_id = ? ORDER BY user_id ASC",
        threadId,
      )
      .toArray()
      .map((entry) => entry.user_id);
    const collaboratorTeamIds = this.ctx.storage.sql
      .exec<{ team_id: string }>(
        "SELECT team_id FROM org_thread_team_collaborators WHERE thread_id = ? ORDER BY team_id ASC",
        threadId,
      )
      .toArray()
      .map((entry) => entry.team_id);

    return {
      threadId: row.thread_id,
      environmentId: row.environment_id,
      title: row.title ?? "",
      ownerUserId: row.owner_user_id,
      ownerDisplayName: row.owner_display_name,
      ownerAvatarUrl: row.owner_avatar_url,
      accessMode: isThreadAccessMode(row.access_mode) ? row.access_mode : "org_view",
      collaboratorUserIds,
      collaboratorTeamIds,
      updatedAt: row.updated_at,
    };
  }

  private listLinkedWorkstreamsForThreadSync(threadId: string): Array<ThreadLinkedWorkstreamRef> {
    return this.ctx.storage.sql
      .exec<{ id: string; title: string }>(
        `SELECT w.id, w.title
         FROM org_workstream_threads wt
         INNER JOIN org_workstreams w ON w.id = wt.workstream_id
         WHERE wt.thread_id = ?
         ORDER BY CASE WHEN w.status = 'archived' THEN 1 ELSE 0 END ASC, w.updated_at DESC, w.id ASC
         LIMIT ?`,
        threadId,
        MAX_LINKED_WORKSTREAMS_PER_THREAD,
      )
      .toArray()
      .map((row) => ({ id: row.id, title: row.title }));
  }

  private listAllLinkedWorkstreamsByThreadSync(): Map<string, Array<ThreadLinkedWorkstreamRef>> {
    const rows = this.ctx.storage.sql
      .exec<{ thread_id: string; id: string; title: string }>(
        `SELECT wt.thread_id, w.id, w.title
         FROM org_workstream_threads wt
         INNER JOIN org_workstreams w ON w.id = wt.workstream_id
         ORDER BY CASE WHEN w.status = 'archived' THEN 1 ELSE 0 END ASC, w.updated_at DESC, w.id ASC`,
      )
      .toArray();
    const byThread = new Map<string, Array<ThreadLinkedWorkstreamRef>>();
    for (const row of rows) {
      let list = byThread.get(row.thread_id);
      if (!list) {
        list = [];
        byThread.set(row.thread_id, list);
      }
      if (list.length < MAX_LINKED_WORKSTREAMS_PER_THREAD) {
        list.push({ id: row.id, title: row.title });
      }
    }
    return byThread;
  }

  private broadcastLinkedThreadsAccessUpdated(workstreamId: string): void {
    const threadRows = this.ctx.storage.sql
      .exec<{ thread_id: string }>(
        "SELECT thread_id FROM org_workstream_threads WHERE workstream_id = ?",
        workstreamId,
      )
      .toArray();
    for (const row of threadRows) {
      const record = this.readThreadAccessRowSync(row.thread_id);
      if (record) {
        this.broadcastThreadAccessUpdated(record, { skipPeerBroadcast: true });
      }
    }
  }

  private buildThreadAccessSummary(
    record: StoredThreadAccessRow,
    viewerUserId: string,
    viewerTeamIds: ReadonlySet<string>,
    viewerCanWrite: boolean,
    linkedWorkstreams?: ReadonlyArray<ThreadLinkedWorkstreamRef>,
  ): ThreadAccessSummary {
    const myRole = resolveThreadAccessRole(record, {
      viewerUserId,
      viewerTeamIds,
      viewerCanWrite,
    });
    if (myRole === "none") {
      return maskedThreadAccessSummary(record.threadId);
    }
    const resolvedTitle =
      record.title.trim() || this.lookupThreadTitleSync(record.threadId) || null;
    const resolvedAvatar =
      (record.ownerAvatarUrl && record.ownerAvatarUrl.trim()) ||
      this.lookupMemberAvatarSync(record.ownerUserId) ||
      null;
    const resolvedLinkedWorkstreams =
      linkedWorkstreams ?? this.listLinkedWorkstreamsForThreadSync(record.threadId);
    return {
      threadId: record.threadId,
      environmentId: record.environmentId,
      title: resolvedTitle,
      ownerUserId: record.ownerUserId,
      ownerDisplayName: record.ownerDisplayName,
      ownerAvatarUrl: resolvedAvatar,
      accessMode: record.accessMode,
      collaboratorUserIds: record.collaboratorUserIds,
      collaboratorTeamIds: record.collaboratorTeamIds,
      myRole,
      updatedAt: record.updatedAt,
      linkedWorkstreams: resolvedLinkedWorkstreams,
    };
  }

  private canViewerSeeThreadSync(
    threadId: string,
    viewerUserId: string,
    viewerTeamIds: ReadonlySet<string>,
    viewerCanWrite: boolean,
  ): boolean {
    const record = this.readThreadAccessRowSync(threadId);
    if (!record) return true;
    return (
      resolveThreadAccessRole(record, {
        viewerUserId,
        viewerTeamIds,
        viewerCanWrite,
      }) !== "none"
    );
  }

  private listThreadAccessForViewerSync(
    viewerUserId: string,
    viewerCanWrite: boolean,
    viewerUserLogin?: string | null,
  ): Array<ThreadAccessSummary> {
    const viewerTeamIds = this.getUserTeamIds(viewerUserId, viewerUserLogin);
    const rows = this.ctx.storage.sql
      .exec<{ thread_id: string }>(
        "SELECT thread_id FROM org_thread_access ORDER BY updated_at DESC, thread_id ASC",
      )
      .toArray();
    const linkedByThread = this.listAllLinkedWorkstreamsByThreadSync();
    const out: ThreadAccessSummary[] = [];
    for (const row of rows) {
      const record = this.readThreadAccessRowSync(row.thread_id);
      if (!record) continue;
      const summary = this.buildThreadAccessSummary(
        record,
        viewerUserId,
        viewerTeamIds,
        viewerCanWrite,
        linkedByThread.get(row.thread_id) ?? [],
      );
      if (summary.myRole !== "none") {
        out.push(summary);
      }
    }
    return out;
  }

  private canonicalizeTeamIdsSync(rawIds: ReadonlyArray<string>): Array<string> {
    const unique = new Set<string>();
    for (const raw of rawIds) {
      const clean = raw.trim();
      if (!clean) continue;
      const teamRow = this.ctx.storage.sql
        .exec<{ team_id: string }>(
          "SELECT team_id FROM org_teams WHERE team_id = ? OR lower(slug) = lower(?) LIMIT 1",
          clean,
          clean,
        )
        .toArray()[0];
      unique.add(teamRow?.team_id ?? clean);
    }
    return [...unique];
  }

  private broadcastThreadAccessUpdated(
    record: StoredThreadAccessRow,
    options?: { readonly skipPeerBroadcast?: boolean },
  ): void {
    const linkedWorkstreams = this.listLinkedWorkstreamsForThreadSync(record.threadId);
    for (const [socket, recipient] of this.liveSockets.entries()) {
      if (socket.readyState !== 1) {
        this.liveSockets.delete(socket);
        continue;
      }
      const viewerTeamIds = this.getUserTeamIds(recipient.userId, recipient.userLogin);
      const summary = this.buildThreadAccessSummary(
        record,
        recipient.userId,
        viewerTeamIds,
        recipient.canWrite,
        linkedWorkstreams,
      );
      this.sendEvent(socket, { type: "threadAccess.updated", access: summary });
    }
    if (record.accessMode === "private" && !options?.skipPeerBroadcast) {
      this.broadcastPeersNow();
    }
  }

  async getThreadAccess(
    threadId: string,
    viewerUserId: string,
    viewerCanWrite: boolean,
    viewerUserLogin?: string | null,
  ): Promise<ThreadAccessSummary | null> {
    const record = this.readThreadAccessRowSync(threadId);
    if (!record) return null;
    const viewerTeamIds = this.getUserTeamIds(viewerUserId, viewerUserLogin);
    return this.buildThreadAccessSummary(record, viewerUserId, viewerTeamIds, viewerCanWrite);
  }

  async listThreadAccessForViewer(
    viewerUserId: string,
    viewerCanWrite: boolean,
    viewerUserLogin?: string | null,
  ): Promise<Array<ThreadAccessSummary>> {
    return this.listThreadAccessForViewerSync(viewerUserId, viewerCanWrite, viewerUserLogin);
  }

  async updateThreadAccess(input: {
    readonly threadId: string;
    readonly actingUserId: string;
    readonly actingDisplayName: string;
    readonly actingAvatarUrl?: string | null;
    readonly actingCanWrite: boolean;
    readonly actingUserLogin?: string | null;
    readonly environmentId?: string | null;
    readonly title?: string | null;
    readonly accessMode?: ThreadAccessMode;
    readonly collaboratorUserIds?: ReadonlyArray<string>;
    readonly collaboratorTeamIds?: ReadonlyArray<string>;
    readonly addCollaboratorUserIds?: ReadonlyArray<string>;
    readonly removeCollaboratorUserIds?: ReadonlyArray<string>;
    readonly addCollaboratorTeamIds?: ReadonlyArray<string>;
    readonly removeCollaboratorTeamIds?: ReadonlyArray<string>;
  }): Promise<ThreadAccessSummary> {
    const threadId = input.threadId.trim();
    const existing = this.readThreadAccessRowSync(threadId);
    const cleanedRemoveUsers =
      input.removeCollaboratorUserIds !== undefined
        ? [...new Set(input.removeCollaboratorUserIds.map((id) => id.trim()).filter(Boolean))]
        : [];
    const now = Date.now();

    if (existing && existing.ownerUserId !== input.actingUserId) {
      const isSelfLeave =
        input.accessMode === undefined &&
        input.collaboratorUserIds === undefined &&
        input.collaboratorTeamIds === undefined &&
        input.addCollaboratorUserIds === undefined &&
        input.addCollaboratorTeamIds === undefined &&
        input.removeCollaboratorTeamIds === undefined &&
        cleanedRemoveUsers.length === 1 &&
        cleanedRemoveUsers[0] === input.actingUserId;
      if (!isSelfLeave) {
        throw createMultiplayerForbiddenError();
      }
      this.ctx.storage.transactionSync(() => {
        this.ctx.storage.sql.exec(
          "DELETE FROM org_thread_collaborators WHERE thread_id = ? AND user_id = ?",
          threadId,
          input.actingUserId,
        );
        this.ctx.storage.sql.exec(
          "UPDATE org_thread_access SET updated_at = ? WHERE thread_id = ?",
          now,
          threadId,
        );
      });
      const updated = this.readThreadAccessRowSync(threadId)!;
      this.broadcastThreadAccessUpdated(updated);
      const actingTeamIds = this.getUserTeamIds(input.actingUserId, input.actingUserLogin);
      return this.buildThreadAccessSummary(
        updated,
        input.actingUserId,
        actingTeamIds,
        input.actingCanWrite,
      );
    }

    const ownerUserId = existing?.ownerUserId ?? input.actingUserId;
    const nextMode: ThreadAccessMode =
      input.accessMode !== undefined && isThreadAccessMode(input.accessMode)
        ? input.accessMode
        : (existing?.accessMode ?? "org_view");
    const nextEnvironmentId =
      input.environmentId !== undefined
        ? cleanOptionalId(input.environmentId)
        : (existing?.environmentId ?? null);
    const incomingTitle = typeof input.title === "string" ? input.title.trim().slice(0, 300) : "";
    const nextTitle = incomingTitle.length > 0 ? incomingTitle : (existing?.title ?? "");
    const ownerDisplayName =
      input.actingDisplayName.trim() || existing?.ownerDisplayName || ownerUserId;
    const incomingAvatar =
      typeof input.actingAvatarUrl === "string" && input.actingAvatarUrl.trim().length > 0
        ? input.actingAvatarUrl.trim().slice(0, 2048)
        : null;
    const nextOwnerAvatarUrl =
      incomingAvatar ??
      existing?.ownerAvatarUrl ??
      this.lookupMemberAvatarSync(ownerUserId) ??
      null;

    const hasUserMutations =
      input.collaboratorUserIds !== undefined ||
      input.addCollaboratorUserIds !== undefined ||
      input.removeCollaboratorUserIds !== undefined;
    let nextUserCollaborators: Array<string> | null = null;
    if (hasUserMutations) {
      const baseUsers =
        input.collaboratorUserIds !== undefined
          ? input.collaboratorUserIds
          : (existing?.collaboratorUserIds ?? []);
      const userSet = new Set<string>(
        baseUsers.map((id) => id.trim()).filter((id) => id.length > 0 && id !== ownerUserId),
      );
      if (input.addCollaboratorUserIds) {
        for (const id of input.addCollaboratorUserIds) {
          const clean = id.trim();
          if (clean.length > 0 && clean !== ownerUserId) {
            userSet.add(clean);
          }
        }
      }
      for (const id of cleanedRemoveUsers) {
        userSet.delete(id);
      }
      nextUserCollaborators = [...userSet];
    }

    const hasTeamMutations =
      input.collaboratorTeamIds !== undefined ||
      input.addCollaboratorTeamIds !== undefined ||
      input.removeCollaboratorTeamIds !== undefined;
    let nextTeamCollaborators: Array<string> | null = null;
    if (hasTeamMutations) {
      const baseTeams =
        input.collaboratorTeamIds !== undefined
          ? this.canonicalizeTeamIdsSync(input.collaboratorTeamIds)
          : (existing?.collaboratorTeamIds ?? []);
      const teamSet = new Set<string>(baseTeams);
      if (input.addCollaboratorTeamIds) {
        for (const teamId of this.canonicalizeTeamIdsSync(input.addCollaboratorTeamIds)) {
          teamSet.add(teamId);
        }
      }
      if (input.removeCollaboratorTeamIds) {
        for (const rawTeamId of input.removeCollaboratorTeamIds) {
          const clean = rawTeamId.trim();
          if (clean) teamSet.delete(clean);
        }
        for (const teamId of this.canonicalizeTeamIdsSync(input.removeCollaboratorTeamIds)) {
          teamSet.delete(teamId);
        }
      }
      nextTeamCollaborators = [...teamSet];
    }

    this.ctx.storage.transactionSync(() => {
      if (!existing) {
        this.ctx.storage.sql.exec(
          `INSERT INTO org_thread_access (
             thread_id, environment_id, title, owner_user_id, owner_display_name, owner_avatar_url, access_mode, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          threadId,
          nextEnvironmentId,
          nextTitle,
          ownerUserId,
          ownerDisplayName,
          nextOwnerAvatarUrl,
          nextMode,
          now,
          now,
        );
      } else {
        this.ctx.storage.sql.exec(
          `UPDATE org_thread_access
           SET environment_id = ?, title = ?, owner_display_name = ?, owner_avatar_url = ?, access_mode = ?, updated_at = ?
           WHERE thread_id = ?`,
          nextEnvironmentId,
          nextTitle,
          ownerDisplayName,
          nextOwnerAvatarUrl,
          nextMode,
          now,
          threadId,
        );
      }

      if (nextUserCollaborators !== null) {
        this.ctx.storage.sql.exec(
          "DELETE FROM org_thread_collaborators WHERE thread_id = ?",
          threadId,
        );
        for (const userId of nextUserCollaborators) {
          this.ctx.storage.sql.exec(
            "INSERT OR IGNORE INTO org_thread_collaborators (thread_id, user_id, created_at) VALUES (?, ?, ?)",
            threadId,
            userId,
            now,
          );
        }
      }

      if (nextTeamCollaborators !== null) {
        this.ctx.storage.sql.exec(
          "DELETE FROM org_thread_team_collaborators WHERE thread_id = ?",
          threadId,
        );
        for (const teamId of nextTeamCollaborators) {
          this.ctx.storage.sql.exec(
            "INSERT OR IGNORE INTO org_thread_team_collaborators (thread_id, team_id, created_at) VALUES (?, ?, ?)",
            threadId,
            teamId,
            now,
          );
        }
      }
    });

    const updated = this.readThreadAccessRowSync(threadId)!;
    this.broadcastThreadAccessUpdated(updated);
    const actingTeamIds = this.getUserTeamIds(input.actingUserId, input.actingUserLogin);
    return this.buildThreadAccessSummary(
      updated,
      input.actingUserId,
      actingTeamIds,
      input.actingCanWrite,
    );
  }

  private mapAccessRequestRow(orgId: string, row: ThreadAccessRequestRow): OrgThreadAccessRequest {
    const requestedRole: ThreadAccessRequestedRole =
      row.requested_role === "view" ? "view" : "collaborate";
    const status: ThreadAccessRequestStatus =
      row.status === "approved" ? "approved" : row.status === "declined" ? "declined" : "pending";
    return {
      id: row.id,
      orgId,
      threadId: row.thread_id,
      environmentId: row.environment_id,
      threadTitle: row.thread_title,
      ownerUserId: row.owner_user_id,
      requesterUserId: row.requester_user_id,
      requesterDisplayName: row.requester_display_name,
      requesterAvatarUrl: row.requester_avatar_url,
      requestedRole,
      status,
      createdAt: row.created_at,
      resolvedAt: row.resolved_at,
    };
  }

  private listAccessRequestsSync(userId: string): Array<OrgThreadAccessRequest> {
    const orgId = this.getOrgId();
    return this.ctx.storage.sql
      .exec<ThreadAccessRequestRow>(
        `SELECT * FROM org_thread_access_requests
         WHERE status = 'pending' AND (owner_user_id = ? OR requester_user_id = ?)
         ORDER BY created_at DESC, id DESC
         LIMIT 50`,
        userId,
        userId,
      )
      .toArray()
      .map((row) => this.mapAccessRequestRow(orgId, row));
  }

  async listAccessRequests(userId: string): Promise<Array<OrgThreadAccessRequest>> {
    return this.listAccessRequestsSync(userId);
  }

  async requestThreadAccess(input: {
    readonly threadId: string;
    readonly environmentId?: string | null;
    readonly requestedRole: ThreadAccessRequestedRole;
    readonly requesterUserId: string;
    readonly requesterDisplayName: string;
    readonly requesterAvatarUrl: string | null;
    readonly requesterLogin?: string | null;
    readonly requesterCanWrite: boolean;
  }): Promise<
    | { readonly ok: true; readonly request: OrgThreadAccessRequest }
    | { readonly ok: false; readonly status: 400 | 404; readonly error: string }
  > {
    const threadId = input.threadId.trim();
    if (!threadId) {
      return { ok: false, status: 400, error: "threadId is required." };
    }

    let ownerUserId = "";
    let resolvedEnvironmentId = cleanOptionalId(input.environmentId);
    let resolvedThreadTitle = "";

    const accessRecord = this.readThreadAccessRowSync(threadId);
    if (accessRecord) {
      ownerUserId = accessRecord.ownerUserId;
      resolvedEnvironmentId ??= accessRecord.environmentId;
      resolvedThreadTitle = accessRecord.title.trim() || this.lookupThreadTitleSync(threadId);
    } else {
      const wsThreadRow = this.ctx.storage.sql
        .exec<{
          owner_user_id: string;
          title: string;
          environment_id: string | null;
        }>(
          `SELECT owner_user_id, title, environment_id
           FROM org_workstream_threads
           WHERE thread_id = ?
           ORDER BY linked_at DESC
           LIMIT 1`,
          threadId,
        )
        .toArray()[0];
      if (wsThreadRow && wsThreadRow.owner_user_id.trim().length > 0) {
        ownerUserId = wsThreadRow.owner_user_id.trim();
        resolvedEnvironmentId ??= wsThreadRow.environment_id;
        resolvedThreadTitle = wsThreadRow.title.trim();
      }
    }

    if (!ownerUserId) {
      return {
        ok: false,
        status: 404,
        error: "Thread owner could not be resolved; ask them to share this thread first.",
      };
    }

    if (ownerUserId === input.requesterUserId) {
      return { ok: false, status: 400, error: "You already own this thread." };
    }

    const now = Date.now();
    const id = `acr_${randomToken(12)}`;
    const requesterDisplayName =
      input.requesterDisplayName.trim() || input.requesterLogin?.trim() || input.requesterUserId;
    const requestedRole: ThreadAccessRequestedRole =
      input.requestedRole === "view" ? "view" : "collaborate";

    this.ctx.storage.sql.exec(
      `INSERT INTO org_thread_access_requests (
         id, thread_id, environment_id, thread_title, owner_user_id,
         requester_user_id, requester_display_name, requester_avatar_url,
         requested_role, status, created_at, resolved_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, NULL)
       ON CONFLICT(thread_id, requester_user_id) DO UPDATE SET
         owner_user_id = excluded.owner_user_id,
         requester_display_name = excluded.requester_display_name,
         requester_avatar_url = COALESCE(excluded.requester_avatar_url, org_thread_access_requests.requester_avatar_url),
         requested_role = excluded.requested_role,
         status = 'pending',
         environment_id = COALESCE(excluded.environment_id, org_thread_access_requests.environment_id),
         thread_title = CASE WHEN excluded.thread_title != '' THEN excluded.thread_title ELSE org_thread_access_requests.thread_title END,
         created_at = excluded.created_at,
         resolved_at = NULL`,
      id,
      threadId,
      resolvedEnvironmentId,
      resolvedThreadTitle.slice(0, 300),
      ownerUserId,
      input.requesterUserId,
      requesterDisplayName,
      input.requesterAvatarUrl ?? null,
      requestedRole,
      now,
    );

    const savedRow = this.ctx.storage.sql
      .exec<ThreadAccessRequestRow>(
        "SELECT * FROM org_thread_access_requests WHERE thread_id = ? AND requester_user_id = ? LIMIT 1",
        threadId,
        input.requesterUserId,
      )
      .toArray()[0]!;
    const request = this.mapAccessRequestRow(this.getOrgId(), savedRow);

    this.pushEventToUser(ownerUserId, { type: "accessRequest.updated", request });
    this.pushEventToUser(input.requesterUserId, { type: "accessRequest.updated", request });
    return { ok: true, request };
  }

  async respondThreadAccessRequest(input: {
    readonly requestId: string;
    readonly actingUserId: string;
    readonly actingDisplayName: string;
    readonly actingAvatarUrl?: string | null;
    readonly actingUserLogin?: string | null;
    readonly actingCanWrite: boolean;
    readonly decision: "approve" | "decline";
  }): Promise<
    | {
        readonly ok: true;
        readonly request: OrgThreadAccessRequest;
        readonly access?: ThreadAccessSummary;
      }
    | { readonly ok: false; readonly status: 404; readonly error: string }
  > {
    const requestId = input.requestId.trim();
    const existing = this.ctx.storage.sql
      .exec<ThreadAccessRequestRow>(
        "SELECT * FROM org_thread_access_requests WHERE id = ? LIMIT 1",
        requestId,
      )
      .toArray()[0];
    if (!existing) {
      return { ok: false, status: 404, error: "Access request not found." };
    }
    if (existing.owner_user_id !== input.actingUserId) {
      throw createMultiplayerForbiddenError(
        "Only the thread owner can respond to access requests.",
      );
    }

    const now = Date.now();
    const nextStatus: ThreadAccessRequestStatus =
      input.decision === "approve" ? "approved" : "declined";
    this.ctx.storage.sql.exec(
      "UPDATE org_thread_access_requests SET status = ?, resolved_at = ? WHERE id = ?",
      nextStatus,
      now,
      requestId,
    );

    const updatedRow = this.ctx.storage.sql
      .exec<ThreadAccessRequestRow>(
        "SELECT * FROM org_thread_access_requests WHERE id = ? LIMIT 1",
        requestId,
      )
      .toArray()[0]!;
    const request = this.mapAccessRequestRow(this.getOrgId(), updatedRow);

    let access: ThreadAccessSummary | undefined;
    if (nextStatus === "approved") {
      const existingAccess = this.readThreadAccessRowSync(existing.thread_id);
      access = await this.updateThreadAccess({
        threadId: existing.thread_id,
        environmentId: existing.environment_id,
        ...(existing.thread_title ? { title: existing.thread_title } : {}),
        actingUserId: input.actingUserId,
        actingDisplayName: input.actingDisplayName,
        actingAvatarUrl: input.actingAvatarUrl ?? null,
        actingUserLogin: input.actingUserLogin ?? null,
        actingCanWrite: input.actingCanWrite,
        ...(!existingAccess ? { accessMode: "private" as const } : {}),
        addCollaboratorUserIds: [existing.requester_user_id],
      });
    }

    this.pushEventToUser(existing.owner_user_id, { type: "accessRequest.updated", request });
    if (existing.requester_user_id !== existing.owner_user_id) {
      this.pushEventToUser(existing.requester_user_id, { type: "accessRequest.updated", request });
    }

    return {
      ok: true,
      request,
      ...(access ? { access } : {}),
    };
  }

  private mapPromptSuggestionRow(
    orgId: string,
    row: ThreadPromptSuggestionRow,
  ): OrgThreadPromptSuggestion {
    const status: ThreadPromptSuggestionStatus =
      row.status === "sent" ? "sent" : row.status === "dismissed" ? "dismissed" : "pending";
    return {
      id: row.id,
      orgId,
      threadId: row.thread_id,
      environmentId: row.environment_id,
      threadTitle: row.thread_title,
      ownerUserId: row.owner_user_id,
      authorUserId: row.author_user_id,
      authorDisplayName: row.author_display_name,
      authorAvatarUrl: row.author_avatar_url,
      text: row.text,
      status,
      createdAt: row.created_at,
      resolvedAt: row.resolved_at,
    };
  }

  private pushPromptSuggestionUpdated(suggestion: OrgThreadPromptSuggestion): void {
    for (const [socket, recipient] of this.liveSockets.entries()) {
      if (socket.readyState !== 1) {
        this.liveSockets.delete(socket);
        continue;
      }
      const isOwnerOrAuthor =
        recipient.userId === suggestion.ownerUserId || recipient.userId === suggestion.authorUserId;
      if (!isOwnerOrAuthor) {
        const viewerTeamIds = this.getUserTeamIds(recipient.userId, recipient.userLogin);
        if (
          !this.canViewerSeeThreadSync(
            suggestion.threadId,
            recipient.userId,
            viewerTeamIds,
            recipient.canWrite,
          )
        ) {
          continue;
        }
      }
      this.sendEvent(socket, { type: "promptSuggestion.updated", suggestion });
    }
  }

  private listPromptSuggestionsForViewerSync(
    viewerUserId: string,
  ): Array<OrgThreadPromptSuggestion> {
    const orgId = this.getOrgId();
    return this.ctx.storage.sql
      .exec<ThreadPromptSuggestionRow>(
        `SELECT * FROM org_thread_prompt_suggestions
         WHERE status = 'pending' AND (owner_user_id = ? OR author_user_id = ?)
         ORDER BY created_at ASC, id ASC
         LIMIT ?`,
        viewerUserId,
        viewerUserId,
        MAX_PENDING_PROMPT_SUGGESTIONS_PER_THREAD,
      )
      .toArray()
      .map((row) => this.mapPromptSuggestionRow(orgId, row));
  }

  async listPromptSuggestions(viewerUserId: string): Promise<Array<OrgThreadPromptSuggestion>> {
    return this.listPromptSuggestionsForViewerSync(viewerUserId);
  }

  async listThreadPromptSuggestions(input: {
    readonly threadId: string;
    readonly viewerUserId: string;
    readonly viewerLogin?: string | null;
    readonly viewerCanWrite: boolean;
  }): Promise<Array<OrgThreadPromptSuggestion> | null> {
    const threadId = input.threadId.trim();
    if (!threadId) return null;
    const record = this.readThreadAccessRowSync(threadId);
    if (!record) return null;
    const viewerTeamIds = this.getUserTeamIds(input.viewerUserId, input.viewerLogin);
    const myRole = resolveThreadAccessRole(record, {
      viewerUserId: input.viewerUserId,
      viewerTeamIds,
      viewerCanWrite: input.viewerCanWrite,
    });
    if (myRole === "none") return null;
    const orgId = this.getOrgId();
    return this.ctx.storage.sql
      .exec<ThreadPromptSuggestionRow>(
        `SELECT * FROM org_thread_prompt_suggestions
         WHERE thread_id = ? AND status = 'pending'
         ORDER BY created_at ASC, id ASC
         LIMIT ?`,
        threadId,
        MAX_PENDING_PROMPT_SUGGESTIONS_PER_THREAD,
      )
      .toArray()
      .map((row) => this.mapPromptSuggestionRow(orgId, row));
  }

  async createThreadPromptSuggestion(input: {
    readonly threadId: string;
    readonly environmentId?: string | null;
    readonly threadTitle?: string | null;
    readonly authorUserId: string;
    readonly authorDisplayName: string;
    readonly authorAvatarUrl: string | null;
    readonly authorLogin?: string | null;
    readonly authorCanWrite: boolean;
    readonly text: string;
  }): Promise<
    | { readonly ok: true; readonly suggestion: OrgThreadPromptSuggestion }
    | { readonly ok: false; readonly status: number; readonly error: string }
  > {
    const threadId = input.threadId.trim();
    if (!threadId) {
      return { ok: false, status: 400, error: "threadId is required." };
    }
    const access = this.readThreadAccessRowSync(threadId);
    if (!access) {
      return { ok: false, status: 404, error: "Thread not found." };
    }
    const authorTeamIds = this.getUserTeamIds(input.authorUserId, input.authorLogin);
    const myRole = resolveThreadAccessRole(access, {
      viewerUserId: input.authorUserId,
      viewerTeamIds: authorTeamIds,
      viewerCanWrite: input.authorCanWrite,
    });
    if (myRole === "none") {
      return { ok: false, status: 404, error: "Thread not found." };
    }
    if (myRole !== "collaborate" && myRole !== "owner") {
      return {
        ok: false,
        status: 403,
        error: "View-only access: ask the thread owner to enable collaboration.",
      };
    }

    const text = input.text.trim();
    if (text.length === 0 || text.length > MAX_PROMPT_SUGGESTION_CHARS) {
      return {
        ok: false,
        status: 400,
        error: "Prompt suggestion text must be between 1 and 8,000 characters.",
      };
    }

    const pendingCountRow = this.ctx.storage.sql
      .exec<{ count: number }>(
        "SELECT COUNT(*) AS count FROM org_thread_prompt_suggestions WHERE thread_id = ? AND status = 'pending'",
        threadId,
      )
      .toArray()[0];
    if ((pendingCountRow?.count ?? 0) >= MAX_PENDING_PROMPT_SUGGESTIONS_PER_THREAD) {
      return {
        ok: false,
        status: 409,
        error: "This thread has reached the maximum of 50 pending prompt suggestions.",
      };
    }

    const now = Date.now();
    const id = `ps_${randomToken(12)}`;
    const environmentId = cleanOptionalId(input.environmentId) ?? access.environmentId ?? null;
    const threadTitle = (
      input.threadTitle?.trim() ||
      access.title.trim() ||
      this.lookupThreadTitleSync(threadId) ||
      ""
    ).slice(0, 300);
    const authorDisplayName =
      input.authorDisplayName.trim() || input.authorLogin?.trim() || input.authorUserId;
    const authorAvatarUrl = input.authorAvatarUrl ?? null;

    this.ctx.storage.sql.exec(
      `INSERT INTO org_thread_prompt_suggestions (
         id, thread_id, environment_id, thread_title, owner_user_id,
         author_user_id, author_display_name, author_avatar_url,
         text, status, created_at, resolved_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, NULL)`,
      id,
      threadId,
      environmentId,
      threadTitle,
      access.ownerUserId,
      input.authorUserId,
      authorDisplayName,
      authorAvatarUrl,
      text,
      now,
    );

    const suggestion: OrgThreadPromptSuggestion = {
      id,
      orgId: this.getOrgId(),
      threadId,
      environmentId,
      threadTitle,
      ownerUserId: access.ownerUserId,
      authorUserId: input.authorUserId,
      authorDisplayName,
      authorAvatarUrl,
      text,
      status: "pending",
      createdAt: now,
      resolvedAt: null,
    };
    this.pushPromptSuggestionUpdated(suggestion);
    return { ok: true, suggestion };
  }

  async resolveThreadPromptSuggestion(input: {
    readonly threadId: string;
    readonly suggestionId: string;
    readonly actingUserId: string;
    readonly action: "sent" | "dismissed";
  }): Promise<
    | { readonly ok: true; readonly suggestion: OrgThreadPromptSuggestion }
    | { readonly ok: false; readonly status: number; readonly error: string }
  > {
    const threadId = input.threadId.trim();
    const suggestionId = input.suggestionId.trim();
    const existing = this.ctx.storage.sql
      .exec<ThreadPromptSuggestionRow>(
        `SELECT * FROM org_thread_prompt_suggestions
         WHERE id = ? AND thread_id = ?
         LIMIT 1`,
        suggestionId,
        threadId,
      )
      .toArray()[0];
    if (!existing) {
      return { ok: false, status: 404, error: "Prompt suggestion not found." };
    }

    const isOwner = input.actingUserId === existing.owner_user_id;
    const isAuthor = input.actingUserId === existing.author_user_id;
    if (!isOwner) {
      if (input.action === "sent") {
        return {
          ok: false,
          status: 403,
          error: "Only the thread owner can mark a prompt suggestion as sent.",
        };
      }
      if (!isAuthor) {
        return {
          ok: false,
          status: 403,
          error: "Only the thread owner or suggestion author can dismiss this prompt suggestion.",
        };
      }
    }

    const orgId = this.getOrgId();
    if (existing.status !== "pending") {
      return { ok: true, suggestion: this.mapPromptSuggestionRow(orgId, existing) };
    }

    const now = Date.now();
    this.ctx.storage.sql.exec(
      `UPDATE org_thread_prompt_suggestions
       SET status = ?, resolved_at = ?
       WHERE id = ? AND thread_id = ?`,
      input.action,
      now,
      suggestionId,
      threadId,
    );

    const updatedRow = this.ctx.storage.sql
      .exec<ThreadPromptSuggestionRow>(
        `SELECT * FROM org_thread_prompt_suggestions
         WHERE id = ? AND thread_id = ?
         LIMIT 1`,
        suggestionId,
        threadId,
      )
      .toArray()[0]!;
    const suggestion = this.mapPromptSuggestionRow(orgId, updatedRow);
    this.pushPromptSuggestionUpdated(suggestion);
    return { ok: true, suggestion };
  }

  private mapMentionRow(orgId: string, row: MentionRow): OrgMentionNotification {
    return {
      id: row.id,
      orgId,
      recipientUserId: row.recipient_user_id,
      actorUserId: row.actor_user_id,
      actorDisplayName: row.actor_display_name,
      actorAvatarUrl: row.actor_avatar_url,
      targetKind: row.target_kind === "workstream" ? "workstream" : "thread",
      threadId: row.thread_id,
      environmentId: row.environment_id,
      workstreamId: row.workstream_id,
      workstreamItemId: row.workstream_item_id,
      targetTitle: row.target_title,
      snippet: row.snippet,
      matchedHandle: row.matched_handle,
      readAt: row.read_at,
      createdAt: row.created_at,
    };
  }

  private countUnreadMentionsSync(userId: string): number {
    const row = this.ctx.storage.sql
      .exec<{ count: number }>(
        "SELECT COUNT(*) AS count FROM org_mentions WHERE recipient_user_id = ? AND read_at IS NULL",
        userId,
      )
      .toArray()[0];
    return row?.count ?? 0;
  }

  private listMentionsSync(
    userId: string,
    options?: { readonly unreadOnly?: boolean; readonly limit?: number },
  ): { readonly mentions: Array<OrgMentionNotification>; readonly unreadCount: number } {
    const limit = Math.max(1, Math.min(200, Math.floor(options?.limit ?? 50)));
    const orgId = this.getOrgId();
    const rows = options?.unreadOnly
      ? this.ctx.storage.sql
          .exec<MentionRow>(
            `SELECT * FROM org_mentions
             WHERE recipient_user_id = ? AND read_at IS NULL
             ORDER BY created_at DESC, id DESC
             LIMIT ?`,
            userId,
            limit,
          )
          .toArray()
      : this.ctx.storage.sql
          .exec<MentionRow>(
            `SELECT * FROM org_mentions
             WHERE recipient_user_id = ?
             ORDER BY created_at DESC, id DESC
             LIMIT ?`,
            userId,
            limit,
          )
          .toArray();
    return {
      mentions: rows.map((row) => this.mapMentionRow(orgId, row)),
      unreadCount: this.countUnreadMentionsSync(userId),
    };
  }

  private lookupThreadTitleSync(threadId: string | null): string {
    if (!threadId) return "";
    const accessRow = this.ctx.storage.sql
      .exec<{ title: string }>(
        "SELECT title FROM org_thread_access WHERE thread_id = ? AND title != '' LIMIT 1",
        threadId,
      )
      .toArray()[0];
    if (accessRow?.title?.trim()) {
      return accessRow.title.trim();
    }
    const row = this.ctx.storage.sql
      .exec<{ title: string }>(
        "SELECT title FROM org_workstream_threads WHERE thread_id = ? AND title != '' ORDER BY linked_at DESC LIMIT 1",
        threadId,
      )
      .toArray()[0];
    return row?.title?.trim() ?? "";
  }

  async listMentions(
    userId: string,
    options?: { readonly unreadOnly?: boolean; readonly limit?: number },
  ): Promise<{
    readonly mentions: ReadonlyArray<OrgMentionNotification>;
    readonly unreadCount: number;
  }> {
    return this.listMentionsSync(userId, options);
  }

  async markMentionsRead(
    userId: string,
    input: {
      readonly mentionId?: string;
      readonly mentionIds?: ReadonlyArray<string>;
      readonly threadId?: string;
      readonly workstreamId?: string;
      readonly all?: boolean;
    },
  ): Promise<{
    readonly unreadCount: number;
    readonly mentionIds: ReadonlyArray<string>;
    readonly all: boolean;
  }> {
    const now = Date.now();
    const all = Boolean(input.all);
    const cleanThreadId = cleanOptionalId(input.threadId);
    const cleanWorkstreamId = cleanOptionalId(input.workstreamId);
    const explicitIdSet = new Set<string>();
    if (typeof input.mentionId === "string" && input.mentionId.trim().length > 0) {
      explicitIdSet.add(input.mentionId.trim());
    }
    if (Array.isArray(input.mentionIds)) {
      for (const rawId of input.mentionIds) {
        if (typeof rawId === "string" && rawId.trim().length > 0) {
          explicitIdSet.add(rawId.trim());
        }
      }
    }
    const collectedIdSet = new Set<string>(explicitIdSet);

    if (all) {
      this.ctx.storage.sql.exec(
        "UPDATE org_mentions SET read_at = ? WHERE recipient_user_id = ? AND read_at IS NULL",
        now,
        userId,
      );
    } else if (explicitIdSet.size > 0 || cleanThreadId || cleanWorkstreamId) {
      this.ctx.storage.transactionSync(() => {
        if (cleanThreadId) {
          const rows = this.ctx.storage.sql
            .exec<{ id: string }>(
              `SELECT id FROM org_mentions
               WHERE recipient_user_id = ? AND target_kind = 'thread' AND thread_id = ? AND read_at IS NULL`,
              userId,
              cleanThreadId,
            )
            .toArray();
          for (const row of rows) {
            collectedIdSet.add(row.id);
          }
          if (rows.length > 0) {
            this.ctx.storage.sql.exec(
              `UPDATE org_mentions
               SET read_at = ?
               WHERE recipient_user_id = ? AND target_kind = 'thread' AND thread_id = ? AND read_at IS NULL`,
              now,
              userId,
              cleanThreadId,
            );
          }
        }
        if (cleanWorkstreamId) {
          const rows = this.ctx.storage.sql
            .exec<{ id: string }>(
              `SELECT id FROM org_mentions
               WHERE recipient_user_id = ? AND target_kind = 'workstream' AND workstream_id = ? AND read_at IS NULL`,
              userId,
              cleanWorkstreamId,
            )
            .toArray();
          for (const row of rows) {
            collectedIdSet.add(row.id);
          }
          if (rows.length > 0) {
            this.ctx.storage.sql.exec(
              `UPDATE org_mentions
               SET read_at = ?
               WHERE recipient_user_id = ? AND target_kind = 'workstream' AND workstream_id = ? AND read_at IS NULL`,
              now,
              userId,
              cleanWorkstreamId,
            );
          }
        }
        for (const id of explicitIdSet) {
          this.ctx.storage.sql.exec(
            "UPDATE org_mentions SET read_at = ? WHERE id = ? AND recipient_user_id = ? AND read_at IS NULL",
            now,
            id,
            userId,
          );
        }
      });
    }

    const targetIds = all ? [] : [...collectedIdSet];
    const unreadCount = this.countUnreadMentionsSync(userId);
    this.pushEventToUser(userId, {
      type: "mentions.read",
      mentionIds: targetIds,
      all,
      unreadCount,
    });
    return { unreadCount, mentionIds: targetIds, all };
  }

  async recordMentions(input: {
    readonly actorUserId: string;
    readonly actorDisplayName: string;
    readonly actorAvatarUrl: string | null;
    readonly actorLogin?: string | null;
    readonly actorCanWrite: boolean;
    readonly targetKind: "thread" | "workstream";
    readonly threadId?: string | null;
    readonly environmentId?: string | null;
    readonly workstreamId?: string | null;
    readonly workstreamItemId?: string | null;
    readonly targetTitle?: string | null;
    readonly text: string;
    readonly respectThreadAccess?: boolean;
    readonly addParticipantUserIds?: ReadonlyArray<string>;
    readonly addParticipantTeamIds?: ReadonlyArray<string>;
  }): Promise<RecordMentionsResult> {
    const cleanThreadId = cleanOptionalId(input.threadId);
    const cleanWorkstreamId = cleanOptionalId(input.workstreamId);
    const cleanWorkstreamItemId = cleanOptionalId(input.workstreamItemId);
    const addUserIds = [
      ...new Set((input.addParticipantUserIds ?? []).map((id) => id.trim()).filter(Boolean)),
    ];
    const addTeamIds = [
      ...new Set((input.addParticipantTeamIds ?? []).map((id) => id.trim()).filter(Boolean)),
    ];

    let updatedAccess: ThreadAccessSummary | undefined;
    let updatedWorkstream: WorkstreamSummary | undefined;

    const cleanTargetTitle = input.targetTitle?.trim().slice(0, 300) ?? "";

    if (addUserIds.length > 0 || addTeamIds.length > 0) {
      if (input.targetKind === "workstream" && cleanWorkstreamId) {
        const ws = await this.updateWorkstreamParticipants(cleanWorkstreamId, {
          ...(addUserIds.length > 0 ? { addUserIds } : {}),
          ...(addTeamIds.length > 0 ? { addTeamIds } : {}),
        });
        if (ws) updatedWorkstream = ws;
      } else if (input.targetKind === "thread" && cleanThreadId) {
        const existingAccess = this.readThreadAccessRowSync(cleanThreadId);
        updatedAccess = await this.updateThreadAccess({
          threadId: cleanThreadId,
          actingUserId: input.actorUserId,
          actingDisplayName: input.actorDisplayName,
          actingAvatarUrl: input.actorAvatarUrl ?? null,
          actingCanWrite: input.actorCanWrite,
          actingUserLogin: input.actorLogin ?? null,
          ...(input.environmentId !== undefined ? { environmentId: input.environmentId } : {}),
          ...(cleanTargetTitle.length > 0 ? { title: cleanTargetTitle } : {}),
          ...(!existingAccess ? { accessMode: "private" as const } : {}),
          ...(addUserIds.length > 0 ? { addCollaboratorUserIds: addUserIds } : {}),
          ...(addTeamIds.length > 0 ? { addCollaboratorTeamIds: addTeamIds } : {}),
        });
      }
    }

    if (
      input.targetKind === "thread" &&
      cleanThreadId &&
      cleanTargetTitle.length > 0 &&
      !updatedAccess
    ) {
      const existingAccess = this.readThreadAccessRowSync(cleanThreadId);
      if (existingAccess && existingAccess.title !== cleanTargetTitle) {
        const actorTeamIds = this.getUserTeamIds(input.actorUserId, input.actorLogin);
        const actorRole = resolveThreadAccessRole(existingAccess, {
          viewerUserId: input.actorUserId,
          viewerTeamIds: actorTeamIds,
          viewerCanWrite: input.actorCanWrite,
        });
        if (actorRole !== "none") {
          this.ctx.storage.sql.exec(
            "UPDATE org_thread_access SET title = ?, updated_at = ? WHERE thread_id = ?",
            cleanTargetTitle,
            Date.now(),
            cleanThreadId,
          );
          const refreshed = this.readThreadAccessRowSync(cleanThreadId);
          if (refreshed) {
            this.broadcastThreadAccessUpdated(refreshed);
          }
        }
      }
    }

    const handles = extractMentionHandles(input.text);
    if (handles.length === 0) {
      return {
        notified: [],
        uninvited: [],
        ...(updatedAccess ? { access: updatedAccess } : {}),
        ...(updatedWorkstream ? { workstream: updatedWorkstream } : {}),
      };
    }

    const activeMembers = await this.listMembers();
    const memberByLogin = new Map<string, OrgMemberRecord>();
    for (const member of activeMembers) {
      const loginKey = member.githubLogin.trim().toLowerCase();
      if (loginKey && !memberByLogin.has(loginKey)) {
        memberByLogin.set(loginKey, member);
      }
    }

    const teams = await this.listTeams();
    const teamById = new Map<string, DockyardTeam>();
    const teamBySlug = new Map<string, DockyardTeam>();
    for (const team of teams) {
      teamById.set(team.teamId, team);
      const slugKey = team.slug.trim().toLowerCase();
      if (slugKey && !teamBySlug.has(slugKey)) {
        teamBySlug.set(slugKey, team);
      }
    }

    const wsRow =
      input.targetKind === "workstream" && cleanWorkstreamId
        ? this.getWorkstreamRowSync(cleanWorkstreamId)
        : null;
    const wsSummary = updatedWorkstream ?? (wsRow ? this.buildWorkstreamSummarySync(wsRow) : null);
    const wsParticipantUserIds = new Set<string>(wsSummary?.participantUserIds ?? []);
    const wsParticipantTeamIds = new Set<string>(wsSummary?.participantTeamIds ?? []);

    const threadRecord =
      input.targetKind === "thread" && cleanThreadId
        ? this.readThreadAccessRowSync(cleanThreadId)
        : null;
    const threadOwnerUserId = threadRecord?.ownerUserId ?? input.actorUserId;
    const threadAccessMode: ThreadAccessMode = threadRecord?.accessMode ?? "private";
    const threadCollaboratorUserIds = new Set<string>(threadRecord?.collaboratorUserIds ?? []);
    const threadCollaboratorTeamIds = new Set<string>(threadRecord?.collaboratorTeamIds ?? []);

    const isMemberInTeam = (member: OrgMemberRecord, team: DockyardTeam): boolean => {
      if (team.memberUserIds.includes(member.userId)) return true;
      const loginLower = member.githubLogin.trim().toLowerCase();
      return loginLower.length > 0 && team.memberLogins.some((l) => l.toLowerCase() === loginLower);
    };

    const userBelongsToAnyTeam = (
      member: OrgMemberRecord,
      teamIdSet: ReadonlySet<string>,
    ): boolean => {
      for (const teamId of teamIdSet) {
        const team = teamById.get(teamId);
        if (team && isMemberInTeam(member, team)) return true;
      }
      return false;
    };

    const evaluateUser = (
      member: OrgMemberRecord,
    ): { readonly hasAccess: boolean; readonly isParticipant: boolean } => {
      if (input.targetKind === "workstream") {
        const isParticipant =
          wsParticipantUserIds.has(member.userId) ||
          userBelongsToAnyTeam(member, wsParticipantTeamIds);
        return { hasAccess: true, isParticipant };
      }
      const isParticipant =
        member.userId === threadOwnerUserId ||
        threadCollaboratorUserIds.has(member.userId) ||
        userBelongsToAnyTeam(member, threadCollaboratorTeamIds);
      const hasAccess =
        isParticipant || threadAccessMode === "org_view" || threadAccessMode === "org_collaborate";
      return { hasAccess, isParticipant };
    };

    const evaluateTeam = (
      team: DockyardTeam,
    ): { readonly hasAccess: boolean; readonly isParticipant: boolean } => {
      if (input.targetKind === "workstream") {
        return { hasAccess: true, isParticipant: wsParticipantTeamIds.has(team.teamId) };
      }
      const isParticipant = threadCollaboratorTeamIds.has(team.teamId);
      const hasAccess =
        isParticipant || threadAccessMode === "org_view" || threadAccessMode === "org_collaborate";
      return { hasAccess, isParticipant };
    };

    const respectThreadAccess = input.respectThreadAccess !== false;
    const uninvitedByKey = new Map<string, UninvitedMentionCandidate>();
    const recipientsByUserId = new Map<string, { readonly matchedHandle: string }>();

    for (const handle of handles) {
      const matchedMember = memberByLogin.get(handle);
      if (matchedMember && matchedMember.userId !== input.actorUserId) {
        const { hasAccess, isParticipant } = evaluateUser(matchedMember);
        if (!isParticipant || !hasAccess) {
          const key = `user:${matchedMember.userId}`;
          if (!uninvitedByKey.has(key)) {
            uninvitedByKey.set(key, {
              kind: "user",
              id: matchedMember.userId,
              handle: matchedMember.githubLogin,
              displayName: matchedMember.displayName || matchedMember.githubLogin,
              avatarUrl: matchedMember.avatarUrl,
              hasAccess,
              isParticipant,
            });
          }
        }
        if ((hasAccess || !respectThreadAccess) && !recipientsByUserId.has(matchedMember.userId)) {
          recipientsByUserId.set(matchedMember.userId, {
            matchedHandle: `@${matchedMember.githubLogin}`,
          });
        }
      }

      const matchedTeam = teamBySlug.get(handle);
      if (matchedTeam) {
        const { hasAccess: teamHasAccess, isParticipant: teamIsParticipant } =
          evaluateTeam(matchedTeam);
        if (!teamIsParticipant || !teamHasAccess) {
          const key = `team:${matchedTeam.teamId}`;
          if (!uninvitedByKey.has(key)) {
            uninvitedByKey.set(key, {
              kind: "team",
              id: matchedTeam.teamId,
              handle: matchedTeam.slug,
              displayName: matchedTeam.name || matchedTeam.slug,
              avatarUrl: null,
              hasAccess: teamHasAccess,
              isParticipant: teamIsParticipant,
            });
          }
        }
        for (const member of activeMembers) {
          if (member.userId === input.actorUserId) continue;
          if (!isMemberInTeam(member, matchedTeam)) continue;
          const memberEval = evaluateUser(member);
          if (
            (memberEval.hasAccess || !respectThreadAccess) &&
            !recipientsByUserId.has(member.userId)
          ) {
            recipientsByUserId.set(member.userId, {
              matchedHandle: `@${matchedTeam.slug}`,
            });
          }
        }
      }
    }

    const now = Date.now();
    const orgId = this.getOrgId();
    const actorDisplayName =
      input.actorDisplayName.trim() || input.actorLogin?.trim() || input.actorUserId;
    const resolvedEnvironmentId =
      cleanOptionalId(input.environmentId) ??
      (input.targetKind === "thread" ? (threadRecord?.environmentId ?? null) : null);
    const resolvedTargetTitle = (
      input.targetTitle?.trim() ||
      (input.targetKind === "workstream"
        ? (wsSummary?.title ?? "Workstream")
        : this.lookupThreadTitleSync(cleanThreadId) || "Thread")
    ).slice(0, 200);
    const snippet = buildMentionSnippet(input.text);
    const notified: OrgMentionNotification[] = [];

    if (recipientsByUserId.size > 0) {
      this.ctx.storage.transactionSync(() => {
        for (const [recipientUserId, { matchedHandle }] of recipientsByUserId.entries()) {
          const id = `mnt_${randomToken(12)}`;
          this.ctx.storage.sql.exec(
            `INSERT INTO org_mentions (
               id, recipient_user_id, actor_user_id, actor_display_name, actor_avatar_url,
               target_kind, thread_id, environment_id, workstream_id, workstream_item_id,
               target_title, snippet, matched_handle, read_at, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
            id,
            recipientUserId,
            input.actorUserId,
            actorDisplayName,
            input.actorAvatarUrl ?? null,
            input.targetKind,
            cleanThreadId,
            resolvedEnvironmentId,
            cleanWorkstreamId,
            cleanWorkstreamItemId,
            resolvedTargetTitle,
            snippet,
            matchedHandle,
            now,
          );
          this.ctx.storage.sql.exec(
            `DELETE FROM org_mentions
             WHERE recipient_user_id = ?
               AND id NOT IN (
                 SELECT id FROM org_mentions
                 WHERE recipient_user_id = ?
                 ORDER BY created_at DESC, id DESC
                 LIMIT ?
               )`,
            recipientUserId,
            recipientUserId,
            MAX_MENTIONS_PER_RECIPIENT,
          );
          notified.push({
            id,
            orgId,
            recipientUserId,
            actorUserId: input.actorUserId,
            actorDisplayName,
            actorAvatarUrl: input.actorAvatarUrl ?? null,
            targetKind: input.targetKind,
            threadId: cleanThreadId,
            environmentId: resolvedEnvironmentId,
            workstreamId: cleanWorkstreamId,
            workstreamItemId: cleanWorkstreamItemId,
            targetTitle: resolvedTargetTitle,
            snippet,
            matchedHandle,
            readAt: null,
            createdAt: now,
          });
        }
      });

      for (const mention of notified) {
        const unreadCount = this.countUnreadMentionsSync(mention.recipientUserId);
        this.pushEventToUser(mention.recipientUserId, {
          type: "mention.created",
          mention,
          unreadCount,
        });
      }
    }

    return {
      notified,
      uninvited: [...uninvitedByKey.values()],
      ...(updatedAccess ? { access: updatedAccess } : {}),
      ...(updatedWorkstream ? { workstream: updatedWorkstream } : {}),
    };
  }
}
