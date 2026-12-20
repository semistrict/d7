import { DurableObject } from "cloudflare:workers";
import { runSqlMigrations, type SqlMigration } from "../db/migrate.ts";
import type { AppEnv } from "../env.ts";

export type WaitlistStatus = "waitlisted" | "approved" | "revoked";

export interface WaitlistEntryRecord {
  readonly userId: string;
  readonly provider: string;
  readonly login: string;
  readonly displayName: string;
  readonly email: string | null;
  readonly avatarUrl: string | null;
  readonly status: WaitlistStatus;
  readonly approvedBy: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

const MIGRATIONS: ReadonlyArray<SqlMigration> = [
  {
    id: "001_user_registry_init",
    statements: [
      `CREATE TABLE IF NOT EXISTS users (
        user_id TEXT PRIMARY KEY NOT NULL,
        github_user_id INTEGER UNIQUE NOT NULL,
        github_login TEXT NOT NULL,
        display_name TEXT NOT NULL,
        email TEXT,
        avatar_url TEXT,
        signup_approved INTEGER NOT NULL DEFAULT 0,
        active_org_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS user_org_memberships (
        user_id TEXT NOT NULL,
        org_id TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'member',
        status TEXT NOT NULL DEFAULT 'active',
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (user_id, org_id)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_memberships_user_active ON user_org_memberships (user_id, status)`,
      `CREATE TABLE IF NOT EXISTS pending_device_logins (
        state_id TEXT PRIMARY KEY NOT NULL,
        device_code TEXT NOT NULL,
        user_code TEXT NOT NULL,
        verification_uri TEXT NOT NULL,
        interval_sec INTEGER NOT NULL,
        return_to TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      )`,
    ],
  },
  {
    id: "002_revoked_sessions",
    statements: [
      `CREATE TABLE IF NOT EXISTS revoked_sessions (
        session_id TEXT PRIMARY KEY NOT NULL,
        user_id TEXT NOT NULL,
        revoked_at INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS oauth_codes (
        code_hash TEXT PRIMARY KEY NOT NULL,
        user_id TEXT NOT NULL,
        org_id TEXT NOT NULL,
        client_id TEXT NOT NULL,
        redirect_uri TEXT NOT NULL,
        code_challenge TEXT NOT NULL,
        scope TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      )`,
    ],
  },
  {
    id: "003_mobile_pairing",
    statements: [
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
      `CREATE INDEX IF NOT EXISTS idx_pairing_links_owner ON pairing_links (user_id, org_id, expires_at)`,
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
      `CREATE INDEX IF NOT EXISTS idx_paired_sessions_owner ON paired_sessions (user_id, org_id, revoked_at)`,
      `CREATE TABLE IF NOT EXISTS consumed_ws_tickets (
        ticket_id TEXT PRIMARY KEY NOT NULL,
        expires_at INTEGER NOT NULL
      )`,
    ],
  },
  {
    id: "004_waitlist_entries",
    statements: [
      `CREATE TABLE IF NOT EXISTS waitlist_entries (
        user_id TEXT PRIMARY KEY NOT NULL,
        provider TEXT NOT NULL,
        login TEXT NOT NULL,
        display_name TEXT NOT NULL,
        email TEXT,
        avatar_url TEXT,
        status TEXT NOT NULL DEFAULT 'waitlisted',
        approved_by TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
    ],
  },
];

function mapWaitlistRow(row: {
  user_id: string;
  provider: string;
  login: string;
  display_name: string;
  email: string | null;
  avatar_url: string | null;
  status: string;
  approved_by: string | null;
  created_at: number;
  updated_at: number;
}): WaitlistEntryRecord {
  const status: WaitlistStatus =
    row.status === "approved" || row.status === "revoked" ? row.status : "waitlisted";
  return {
    userId: row.user_id,
    provider: row.provider,
    login: row.login,
    displayName: row.display_name,
    email: row.email,
    avatarUrl: row.avatar_url,
    status,
    approvedBy: row.approved_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Global SQLite Durable Object registry for waitlist entries.
 */
export class UserRegistryDO extends DurableObject<AppEnv> {
  constructor(ctx: DurableObjectState, env: AppEnv) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      runSqlMigrations(this.ctx.storage.sql, MIGRATIONS);
    });
  }

  async getWaitlistEntry(userId: string): Promise<WaitlistEntryRecord | null> {
    const row = this.ctx.storage.sql
      .exec<{
        user_id: string;
        provider: string;
        login: string;
        display_name: string;
        email: string | null;
        avatar_url: string | null;
        status: string;
        approved_by: string | null;
        created_at: number;
        updated_at: number;
      }>("SELECT * FROM waitlist_entries WHERE user_id = ? LIMIT 1", userId)
      .toArray()[0];
    return row ? mapWaitlistRow(row) : null;
  }

  async recordWaitlistSignup(input: {
    readonly userId: string;
    readonly provider: string;
    readonly login: string;
    readonly displayName: string;
    readonly email: string | null;
    readonly avatarUrl: string | null;
  }): Promise<WaitlistEntryRecord> {
    const now = Date.now();
    this.ctx.storage.sql.exec(
      `INSERT INTO waitlist_entries (
         user_id, provider, login, display_name, email, avatar_url, status, approved_by, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, 'waitlisted', NULL, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         provider = excluded.provider,
         login = excluded.login,
         display_name = excluded.display_name,
         email = excluded.email,
         avatar_url = excluded.avatar_url,
         status = CASE WHEN waitlist_entries.status = 'approved' THEN 'approved' ELSE waitlist_entries.status END,
         updated_at = excluded.updated_at`,
      input.userId,
      input.provider,
      input.login,
      input.displayName,
      input.email,
      input.avatarUrl,
      now,
      now,
    );
    const saved = await this.getWaitlistEntry(input.userId);
    if (!saved) {
      throw new Error(`Failed to persist waitlist entry for ${input.userId}`);
    }
    return saved;
  }

  async listWaitlistEntries(): Promise<Array<WaitlistEntryRecord>> {
    return this.ctx.storage.sql
      .exec<{
        user_id: string;
        provider: string;
        login: string;
        display_name: string;
        email: string | null;
        avatar_url: string | null;
        status: string;
        approved_by: string | null;
        created_at: number;
        updated_at: number;
      }>("SELECT * FROM waitlist_entries ORDER BY updated_at DESC, created_at DESC")
      .toArray()
      .map(mapWaitlistRow);
  }

  async setWaitlistStatus(
    userId: string,
    status: WaitlistStatus,
    approvedBy: string,
  ): Promise<WaitlistEntryRecord | null> {
    const existing = await this.getWaitlistEntry(userId);
    if (!existing) return null;
    const now = Date.now();
    this.ctx.storage.sql.exec(
      `UPDATE waitlist_entries
       SET status = ?, approved_by = ?, updated_at = ?
       WHERE user_id = ?`,
      status,
      approvedBy.trim() || null,
      now,
      userId,
    );
    return {
      ...existing,
      status,
      approvedBy: approvedBy.trim() || null,
      updatedAt: now,
    };
  }
}
