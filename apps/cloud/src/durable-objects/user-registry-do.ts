import { DurableObject } from "cloudflare:workers";
import { runSqlMigrations, type SqlMigration } from "../db/migrate.ts";
import type { AppEnv } from "../env.ts";
import { randomToken } from "../lib/crypto.ts";

export interface UserRecord {
  readonly userId: string;
  readonly githubUserId: number;
  readonly githubLogin: string;
  readonly displayName: string;
  readonly email: string | null;
  readonly avatarUrl: string | null;
  readonly signupApproved: boolean;
  readonly activeOrgId: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface UserOrgMembership {
  readonly userId: string;
  readonly orgId: string;
  readonly role: "admin" | "member";
  readonly status: "active" | "removed";
  readonly updatedAt: number;
}

export interface PendingDeviceLogin {
  readonly stateId: string;
  readonly deviceCode: string;
  readonly userCode: string;
  readonly verificationUri: string;
  readonly interval: number;
  readonly returnTo: string;
  readonly expiresAt: number;
}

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

function mapUserRow(row: {
  user_id: string;
  github_user_id: number;
  github_login: string;
  display_name: string;
  email: string | null;
  avatar_url: string | null;
  signup_approved: number;
  active_org_id: string | null;
  created_at: number;
  updated_at: number;
}): UserRecord {
  return {
    userId: row.user_id,
    githubUserId: row.github_user_id,
    githubLogin: row.github_login,
    displayName: row.display_name,
    email: row.email,
    avatarUrl: row.avatar_url,
    signupApproved: row.signup_approved === 1,
    activeOrgId: row.active_org_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Global SQLite Durable Object registry for GitHub user accounts, signup gate status,
 * pending GitHub Device Flow states, and user→org membership lookups.
 * Accessed exclusively via Workers RPC.
 */
export class UserRegistryDO extends DurableObject<AppEnv> {
  constructor(ctx: DurableObjectState, env: AppEnv) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      runSqlMigrations(this.ctx.storage.sql, MIGRATIONS);
    });
  }

  async getUserByGitHubId(githubUserId: number): Promise<UserRecord | null> {
    const rows = this.ctx.storage.sql
      .exec<{
        user_id: string;
        github_user_id: number;
        github_login: string;
        display_name: string;
        email: string | null;
        avatar_url: string | null;
        signup_approved: number;
        active_org_id: string | null;
        created_at: number;
        updated_at: number;
      }>("SELECT * FROM users WHERE github_user_id = ?", githubUserId)
      .toArray();
    return rows[0] ? mapUserRow(rows[0]) : null;
  }

  async getUser(userId: string): Promise<UserRecord | null> {
    const rows = this.ctx.storage.sql
      .exec<{
        user_id: string;
        github_user_id: number;
        github_login: string;
        display_name: string;
        email: string | null;
        avatar_url: string | null;
        signup_approved: number;
        active_org_id: string | null;
        created_at: number;
        updated_at: number;
      }>("SELECT * FROM users WHERE user_id = ?", userId)
      .toArray();
    return rows[0] ? mapUserRow(rows[0]) : null;
  }

  async upsertGitHubUser(input: {
    readonly githubUserId: number;
    readonly githubLogin: string;
    readonly displayName: string;
    readonly email: string | null;
    readonly avatarUrl: string | null;
    readonly approveSignup?: boolean;
  }): Promise<UserRecord> {
    const now = Date.now();
    const existing = await this.getUserByGitHubId(input.githubUserId);
    if (existing) {
      const approved = existing.signupApproved || Boolean(input.approveSignup);
      this.ctx.storage.sql.exec(
        `UPDATE users
         SET github_login = ?, display_name = ?, email = ?, avatar_url = ?, signup_approved = ?, updated_at = ?
         WHERE user_id = ?`,
        input.githubLogin,
        input.displayName,
        input.email,
        input.avatarUrl,
        approved ? 1 : 0,
        now,
        existing.userId,
      );
      return {
        ...existing,
        githubLogin: input.githubLogin,
        displayName: input.displayName,
        email: input.email,
        avatarUrl: input.avatarUrl,
        signupApproved: approved,
        updatedAt: now,
      };
    }

    const userId = `usr_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
    const approved = Boolean(input.approveSignup);
    this.ctx.storage.sql.exec(
      `INSERT INTO users (user_id, github_user_id, github_login, display_name, email, avatar_url, signup_approved, active_org_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
      userId,
      input.githubUserId,
      input.githubLogin,
      input.displayName,
      input.email,
      input.avatarUrl,
      approved ? 1 : 0,
      now,
      now,
    );
    return {
      userId,
      githubUserId: input.githubUserId,
      githubLogin: input.githubLogin,
      displayName: input.displayName,
      email: input.email,
      avatarUrl: input.avatarUrl,
      signupApproved: approved,
      activeOrgId: null,
      createdAt: now,
      updatedAt: now,
    };
  }

  async setActiveOrg(userId: string, orgId: string): Promise<void> {
    this.ctx.storage.sql.exec(
      "UPDATE users SET active_org_id = ?, updated_at = ? WHERE user_id = ?",
      orgId,
      Date.now(),
      userId,
    );
  }

  async recordMembership(input: {
    readonly userId: string;
    readonly orgId: string;
    readonly role: "admin" | "member";
  }): Promise<void> {
    const now = Date.now();
    this.ctx.storage.sql.exec(
      `INSERT INTO user_org_memberships (user_id, org_id, role, status, updated_at)
       VALUES (?, ?, ?, 'active', ?)
       ON CONFLICT(user_id, org_id) DO UPDATE SET role = excluded.role, status = 'active', updated_at = excluded.updated_at`,
      input.userId,
      input.orgId,
      input.role,
      now,
    );
  }

  async removeMembership(userId: string, orgId: string): Promise<void> {
    this.ctx.storage.sql.exec(
      "UPDATE user_org_memberships SET status = 'removed', updated_at = ? WHERE user_id = ? AND org_id = ?",
      Date.now(),
      userId,
      orgId,
    );
  }

  async listUserMemberships(userId: string): Promise<Array<UserOrgMembership>> {
    return this.ctx.storage.sql
      .exec<{
        user_id: string;
        org_id: string;
        role: string;
        status: string;
        updated_at: number;
      }>(
        "SELECT * FROM user_org_memberships WHERE user_id = ? AND status = 'active' ORDER BY updated_at DESC",
        userId,
      )
      .toArray()
      .map((row) => ({
        userId: row.user_id,
        orgId: row.org_id,
        role: row.role === "admin" ? "admin" : "member",
        status: "active",
        updatedAt: row.updated_at,
      }));
  }

  async storePendingDeviceLogin(input: {
    readonly deviceCode: string;
    readonly userCode: string;
    readonly verificationUri: string;
    readonly interval: number;
    readonly returnTo: string;
    readonly expiresInSeconds: number;
  }): Promise<PendingDeviceLogin> {
    const now = Date.now();
    this.ctx.storage.sql.exec("DELETE FROM pending_device_logins WHERE expires_at <= ?", now);
    const stateId = randomToken(18);
    const expiresAt = now + input.expiresInSeconds * 1000;
    this.ctx.storage.sql.exec(
      `INSERT INTO pending_device_logins (state_id, device_code, user_code, verification_uri, interval_sec, return_to, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      stateId,
      input.deviceCode,
      input.userCode,
      input.verificationUri,
      input.interval,
      input.returnTo,
      expiresAt,
    );
    return {
      stateId,
      deviceCode: input.deviceCode,
      userCode: input.userCode,
      verificationUri: input.verificationUri,
      interval: input.interval,
      returnTo: input.returnTo,
      expiresAt,
    };
  }

  async getPendingDeviceLogin(stateId: string): Promise<PendingDeviceLogin | null> {
    const now = Date.now();
    const rows = this.ctx.storage.sql
      .exec<{
        state_id: string;
        device_code: string;
        user_code: string;
        verification_uri: string;
        interval_sec: number;
        return_to: string;
        expires_at: number;
      }>("SELECT * FROM pending_device_logins WHERE state_id = ?", stateId)
      .toArray();
    const row = rows[0];
    if (!row || row.expires_at <= now) {
      if (row) {
        this.ctx.storage.sql.exec("DELETE FROM pending_device_logins WHERE state_id = ?", stateId);
      }
      return null;
    }
    return {
      stateId: row.state_id,
      deviceCode: row.device_code,
      userCode: row.user_code,
      verificationUri: row.verification_uri,
      interval: row.interval_sec,
      returnTo: row.return_to,
      expiresAt: row.expires_at,
    };
  }

  async deletePendingDeviceLogin(stateId: string): Promise<void> {
    this.ctx.storage.sql.exec("DELETE FROM pending_device_logins WHERE state_id = ?", stateId);
  }

  async storeOAuthCode(input: {
    readonly codeHash: string;
    readonly userId: string;
    readonly orgId: string;
    readonly clientId: string;
    readonly redirectUri: string;
    readonly codeChallenge: string;
    readonly scope: string;
    readonly expiresAt: number;
  }): Promise<void> {
    this.ctx.storage.sql.exec(`DELETE FROM oauth_codes WHERE expires_at <= ?`, Date.now());
    this.ctx.storage.sql.exec(
      `INSERT INTO oauth_codes (code_hash, user_id, org_id, client_id, redirect_uri, code_challenge, scope, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      input.codeHash,
      input.userId,
      input.orgId,
      input.clientId,
      input.redirectUri,
      input.codeChallenge,
      input.scope,
      input.expiresAt,
    );
  }

  async consumeOAuthCode(codeHash: string): Promise<{
    readonly userId: string;
    readonly orgId: string;
    readonly clientId: string;
    readonly redirectUri: string;
    readonly codeChallenge: string;
    readonly scope: string;
  } | null> {
    const now = Date.now();
    const row = this.ctx.storage.sql
      .exec<{
        user_id: string;
        org_id: string;
        client_id: string;
        redirect_uri: string;
        code_challenge: string;
        scope: string;
        expires_at: number;
      }>(`SELECT * FROM oauth_codes WHERE code_hash = ? LIMIT 1`, codeHash)
      .toArray()[0];
    this.ctx.storage.sql.exec(`DELETE FROM oauth_codes WHERE code_hash = ?`, codeHash);
    if (!row || row.expires_at <= now) return null;
    return {
      userId: row.user_id,
      orgId: row.org_id,
      clientId: row.client_id,
      redirectUri: row.redirect_uri,
      codeChallenge: row.code_challenge,
      scope: row.scope,
    };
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
