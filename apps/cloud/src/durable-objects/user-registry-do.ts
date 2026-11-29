import { PAIRING_CODE_ALPHABET, PAIRING_CODE_LENGTH } from "@t3tools/contracts";
import { DurableObject } from "cloudflare:workers";
import { runSqlMigrations, type SqlMigration } from "../db/migrate.ts";
import type { AppEnv } from "../env.ts";
import { randomToken, sha256Hex } from "../lib/crypto.ts";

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
];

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
    readonly orgId: string;
  }): Promise<
    { readonly valid: true; readonly role: "admin" | "member" } | { readonly valid: false }
  > {
    const revoked = this.ctx.storage.sql
      .exec<{ session_id: string }>(
        `SELECT session_id FROM revoked_sessions WHERE session_id = ? LIMIT 1`,
        input.sessionId,
      )
      .toArray()[0];
    if (revoked) return { valid: false };
    const membership = this.ctx.storage.sql
      .exec<{ role: string; status: string }>(
        `SELECT role, status FROM user_org_memberships WHERE user_id = ? AND org_id = ? LIMIT 1`,
        input.userId,
        input.orgId,
      )
      .toArray()[0];
    if (!membership || membership.status !== "active") {
      return { valid: false };
    }
    return {
      valid: true,
      role: membership.role === "admin" ? "admin" : "member",
    };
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
  }): Promise<{ readonly link: StoredPairingLink; readonly credential: string }> {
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

  async revokePairingLink(id: string, userId: string, orgId: string): Promise<boolean> {
    const existing = this.ctx.storage.sql
      .exec<{ id: string }>(
        `SELECT id FROM pairing_links WHERE id = ? AND user_id = ? AND org_id = ? AND consumed_at IS NULL LIMIT 1`,
        id,
        userId,
        orgId,
      )
      .toArray()[0];
    if (!existing) return false;
    this.ctx.storage.sql.exec(`DELETE FROM pairing_links WHERE id = ?`, id);
    return true;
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
    readonly orgId: string;
    readonly expiresAt: number;
  }): Promise<boolean> {
    const row = this.ctx.storage.sql
      .exec<{ session_id: string }>(
        `SELECT session_id FROM paired_sessions
         WHERE session_id = ? AND user_id = ? AND org_id = ? AND revoked_at IS NULL LIMIT 1`,
        input.sessionId,
        input.userId,
        input.orgId,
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

  async revokePairedSession(sessionId: string, userId: string, orgId: string): Promise<boolean> {
    const row = this.ctx.storage.sql
      .exec<{ session_id: string }>(
        `SELECT session_id FROM paired_sessions
         WHERE session_id = ? AND user_id = ? AND org_id = ? AND revoked_at IS NULL LIMIT 1`,
        sessionId,
        userId,
        orgId,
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
    orgId: string,
  ): Promise<ReadonlyArray<string>> {
    const rows = this.ctx.storage.sql
      .exec<{ session_id: string }>(
        `SELECT session_id FROM paired_sessions
         WHERE user_id = ? AND org_id = ? AND session_id != ? AND revoked_at IS NULL`,
        userId,
        orgId,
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

  async listAuthAccess(
    userId: string,
    orgId: string,
  ): Promise<{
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
         WHERE user_id = ? AND org_id = ? AND consumed_at IS NULL AND expires_at > ?
         ORDER BY created_at DESC`,
        userId,
        orgId,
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
         WHERE user_id = ? AND org_id = ? AND revoked_at IS NULL AND expires_at > ?
         ORDER BY issued_at DESC`,
        userId,
        orgId,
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
}
