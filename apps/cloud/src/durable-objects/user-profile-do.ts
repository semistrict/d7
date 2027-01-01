import type { CloudPreferences } from "@t3tools/contracts/settings";
import { accountPreferences, migrateAccountPreferences } from "../db/accountPreferences.ts";
import * as DateTime from "effect/DateTime";
import { DurableObject } from "cloudflare:workers";
import { runSqlMigrations, type SqlMigration } from "../db/migrate.ts";
import type { AppEnv } from "../env.ts";
import { decryptJson, encryptJson } from "../lib/crypto.ts";
import {
  GITHUB_OAUTH_REFRESH_LEAD_MS,
  refreshGitHubOAuthToken,
  resolveGitHubClientId,
} from "../lib/github.ts";
import {
  createForgeProvider,
  resolveForgeKind,
  type ForgeKind,
  type ForgeOrg,
  type ForgeTokenSet,
} from "../lib/forge/index.ts";

interface StoredGitHubUserSecret {
  readonly accessToken: string;
  readonly refreshToken: string | null;
  readonly clientId: string;
  readonly expiresAt: number;
}

interface StoredForgeSecret {
  readonly accessToken: string;
  readonly refreshToken: string | null;
  readonly expiresAt: number;
  readonly refreshExpiresAt: number;
  readonly scope: string;
}

const MIGRATIONS: ReadonlyArray<SqlMigration> = [
  {
    id: "001_user_profile_init",
    statements: [
      `CREATE TABLE IF NOT EXISTS provider_credentials (
        instance_id TEXT PRIMARY KEY NOT NULL,
        driver TEXT NOT NULL,
        auth_type TEXT NOT NULL,
        account_label TEXT,
        encrypted_blob TEXT NOT NULL,
        expires_at INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS github_oauth (
        id TEXT PRIMARY KEY NOT NULL,
        github_login TEXT NOT NULL,
        encrypted_blob TEXT NOT NULL,
        expires_at INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      )`,
    ],
  },
  {
    id: "002_provider_oauth_states",
    statements: [
      `CREATE TABLE IF NOT EXISTS provider_oauth_states (
        state_id TEXT PRIMARY KEY NOT NULL,
        driver TEXT NOT NULL,
        code_verifier TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      )`,
    ],
  },
  {
    id: "005_client_preferences",
    statements: [
      `CREATE TABLE IF NOT EXISTS client_preferences (
      name TEXT PRIMARY KEY NOT NULL,
      value_json TEXT NOT NULL
    )`,
      `CREATE TABLE IF NOT EXISTS machines (id TEXT PRIMARY KEY, linked_at TEXT NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS relay_proofs (id TEXT PRIMARY KEY, expires INTEGER NOT NULL)`,
    ],
  },
  {
    id: "006_user_profile_info",
    statements: [
      `CREATE TABLE IF NOT EXISTS user_profile_info (
        id TEXT PRIMARY KEY NOT NULL,
        display_name TEXT,
        avatar_url TEXT,
        updated_at INTEGER NOT NULL
      )`,
    ],
  },
  {
    id: "007_forge_auth",
    statements: [
      `CREATE TABLE IF NOT EXISTS forge_oauth (
        id TEXT PRIMARY KEY NOT NULL,
        provider TEXT NOT NULL,
        login TEXT NOT NULL,
        encrypted_blob TEXT NOT NULL,
        expires_at INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS user_orgs_cache (
        org_id TEXT PRIMARY KEY NOT NULL,
        provider TEXT NOT NULL,
        external_id TEXT NOT NULL,
        slug TEXT NOT NULL,
        login TEXT NOT NULL,
        name TEXT NOT NULL,
        avatar_url TEXT,
        html_url TEXT NOT NULL,
        is_personal INTEGER NOT NULL DEFAULT 0,
        role TEXT NOT NULL DEFAULT 'member',
        updated_at INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS user_forge_meta (
        id TEXT PRIMARY KEY NOT NULL,
        login TEXT,
        active_org_id TEXT,
        profile_url TEXT,
        updated_at INTEGER NOT NULL
      )`,
    ],
  },
  {
    id: "008_user_verified_emails",
    statements: [
      `ALTER TABLE user_forge_meta ADD COLUMN verified_emails_json TEXT NOT NULL DEFAULT '[]'`,
    ],
  },
  {
    id: "009_session_revocations",
    statements: [
      `CREATE TABLE IF NOT EXISTS revoked_sessions (
        session_id TEXT PRIMARY KEY NOT NULL,
        revoked_at INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS session_orgs (
        session_id TEXT NOT NULL,
        org_id TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (session_id, org_id)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_session_orgs_session ON session_orgs(session_id)`,
    ],
  },
];

function parseVerifiedEmailsJson(raw: string | null | undefined): Array<string> {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: Array<string> = [];
    for (const entry of parsed) {
      if (typeof entry !== "string") continue;
      const clean = entry.trim().toLowerCase();
      if (!clean || seen.has(clean)) continue;
      seen.add(clean);
      out.push(clean);
    }
    return out;
  } catch {
    return [];
  }
}

function normalizeVerifiedEmails(emails: ReadonlyArray<string>): Array<string> {
  const seen = new Set<string>();
  const out: Array<string> = [];
  for (const email of emails) {
    const clean = email.trim().toLowerCase();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

interface FreshForgeToken {
  readonly provider: ForgeKind;
  readonly login: string;
  readonly accessToken: string;
  readonly expiresAt: number;
  readonly scope: string;
}

/**
 * Per-user global SQLite Durable Object (`userId`).
 * Holds encrypted Forge OAuth tokens, cached org memberships, user profile,
 * synced client preferences, and linked relay machines.
 */
export class UserProfileDO extends DurableObject<AppEnv> {
  private inFlightForgeRefresh: Promise<FreshForgeToken | null> | null = null;

  constructor(ctx: DurableObjectState, env: AppEnv) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      runSqlMigrations(this.ctx.storage.sql, MIGRATIONS);
      migrateAccountPreferences(this.ctx.storage);
    });
  }

  useRelayProof(id: string) {
    const now = DateTime.nowUnsafe().epochMilliseconds;
    const sql = this.ctx.storage.sql;
    sql.exec("DELETE FROM relay_proofs WHERE expires < ?", now);
    return (
      sql
        .exec("INSERT OR IGNORE INTO relay_proofs VALUES (?,?) RETURNING id", id, now + 600000)
        .toArray().length === 1
    );
  }

  machineList() {
    return this.ctx.storage.sql
      .exec<{ id: string; linked_at: string }>("SELECT * FROM machines ORDER BY linked_at")
      .toArray();
  }

  addMachine(id: string) {
    if (this.machineList().length >= 32) return false;
    this.ctx.storage.sql.exec(
      "INSERT OR IGNORE INTO machines VALUES (?,?)",
      id,
      DateTime.formatIso(DateTime.nowUnsafe()),
    );
    return true;
  }

  removeMachine(id: string) {
    this.ctx.storage.sql.exec("DELETE FROM machines WHERE id = ?", id);
  }

  clientPreferences(patch: Record<string, unknown>, seed: CloudPreferences = {}) {
    return accountPreferences(this.ctx.storage, patch, seed);
  }

  hasExistingAccount(): boolean {
    const row = this.ctx.storage.sql
      .exec<{ present: number }>(
        `SELECT 1 AS present
         WHERE EXISTS (SELECT 1 FROM forge_oauth WHERE id = 'primary')
            OR EXISTS (SELECT 1 FROM github_oauth WHERE id = 'primary')
            OR EXISTS (SELECT 1 FROM user_profile_info WHERE id = 'primary')
            OR EXISTS (SELECT 1 FROM user_forge_meta WHERE id = 'primary')
            OR EXISTS (SELECT 1 FROM user_orgs_cache LIMIT 1)`,
      )
      .toArray()[0];
    return Boolean(row?.present);
  }

  getProfile(): {
    readonly displayName: string | null;
    readonly avatarUrl: string | null;
    readonly login: string | null;
    readonly profileUrl: string | null;
    readonly activeOrgId: string | null;
    readonly verifiedEmails: ReadonlyArray<string>;
    readonly updatedAt: number;
  } | null {
    const row = this.ctx.storage.sql
      .exec<{
        display_name: string | null;
        avatar_url: string | null;
        updated_at: number;
      }>("SELECT display_name, avatar_url, updated_at FROM user_profile_info WHERE id = 'primary'")
      .toArray()[0];
    const meta = this.ctx.storage.sql
      .exec<{
        login: string | null;
        active_org_id: string | null;
        profile_url: string | null;
        verified_emails_json: string | null;
        updated_at: number;
      }>(
        "SELECT login, active_org_id, profile_url, verified_emails_json, updated_at FROM user_forge_meta WHERE id = 'primary'",
      )
      .toArray()[0];
    if (!row && !meta) return null;
    return {
      displayName: row?.display_name ?? null,
      avatarUrl: row?.avatar_url ?? null,
      login: meta?.login ?? null,
      profileUrl: meta?.profile_url ?? null,
      activeOrgId: meta?.active_org_id ?? null,
      verifiedEmails: parseVerifiedEmailsJson(meta?.verified_emails_json),
      updatedAt: Math.max(row?.updated_at ?? 0, meta?.updated_at ?? 0),
    };
  }

  updateProfile(patch: {
    readonly displayName?: string;
    readonly avatarUrl?: string | null;
    readonly login?: string | null;
    readonly profileUrl?: string | null;
    readonly verifiedEmails?: ReadonlyArray<string>;
  }): {
    readonly displayName: string | null;
    readonly avatarUrl: string | null;
    readonly login: string | null;
    readonly profileUrl: string | null;
    readonly activeOrgId: string | null;
    readonly verifiedEmails: ReadonlyArray<string>;
    readonly updatedAt: number;
  } {
    const existing = this.getProfile();
    const displayName =
      patch.displayName !== undefined
        ? patch.displayName.trim().slice(0, 128) || null
        : (existing?.displayName ?? null);
    const avatarUrl =
      patch.avatarUrl !== undefined
        ? patch.avatarUrl && patch.avatarUrl.trim().length > 0
          ? patch.avatarUrl.trim().slice(0, 2048)
          : null
        : (existing?.avatarUrl ?? null);
    const login =
      patch.login !== undefined
        ? patch.login && patch.login.trim().length > 0
          ? patch.login.trim().slice(0, 128)
          : null
        : (existing?.login ?? null);
    const profileUrl =
      patch.profileUrl !== undefined
        ? patch.profileUrl && patch.profileUrl.trim().length > 0
          ? patch.profileUrl.trim().slice(0, 2048)
          : null
        : (existing?.profileUrl ?? null);
    const verifiedEmails =
      patch.verifiedEmails !== undefined
        ? normalizeVerifiedEmails(patch.verifiedEmails)
        : (existing?.verifiedEmails ?? []);
    const activeOrgId = existing?.activeOrgId ?? null;
    const now = DateTime.nowUnsafe().epochMilliseconds;
    this.ctx.storage.sql.exec(
      `INSERT INTO user_profile_info (id, display_name, avatar_url, updated_at)
       VALUES ('primary', ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         display_name = excluded.display_name,
         avatar_url = excluded.avatar_url,
         updated_at = excluded.updated_at`,
      displayName,
      avatarUrl,
      now,
    );
    if (
      patch.login !== undefined ||
      patch.profileUrl !== undefined ||
      patch.verifiedEmails !== undefined
    ) {
      this.ctx.storage.sql.exec(
        `INSERT INTO user_forge_meta (id, login, active_org_id, profile_url, verified_emails_json, updated_at)
         VALUES ('primary', ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           login = COALESCE(excluded.login, user_forge_meta.login),
           profile_url = COALESCE(excluded.profile_url, user_forge_meta.profile_url),
           verified_emails_json = CASE WHEN ? THEN excluded.verified_emails_json ELSE user_forge_meta.verified_emails_json END,
           updated_at = excluded.updated_at`,
        login,
        activeOrgId,
        profileUrl,
        JSON.stringify(verifiedEmails),
        now,
        patch.verifiedEmails !== undefined ? 1 : 0,
      );
    }
    return {
      displayName,
      avatarUrl,
      login,
      profileUrl,
      activeOrgId,
      verifiedEmails,
      updatedAt: now,
    };
  }

  async setVerifiedEmails(emails: ReadonlyArray<string>): Promise<void> {
    const normalized = normalizeVerifiedEmails(emails);
    const now = DateTime.nowUnsafe().epochMilliseconds;
    this.ctx.storage.sql.exec(
      `INSERT INTO user_forge_meta (id, login, active_org_id, profile_url, verified_emails_json, updated_at)
       VALUES ('primary', NULL, NULL, NULL, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         verified_emails_json = excluded.verified_emails_json,
         updated_at = excluded.updated_at`,
      JSON.stringify(normalized),
      now,
    );
  }

  async getVerifiedEmails(): Promise<Array<string>> {
    const row = this.ctx.storage.sql
      .exec<{ verified_emails_json: string | null }>(
        "SELECT verified_emails_json FROM user_forge_meta WHERE id = 'primary' LIMIT 1",
      )
      .toArray()[0];
    return parseVerifiedEmailsJson(row?.verified_emails_json);
  }

  async storeForgeOAuth(input: {
    readonly provider: ForgeKind;
    readonly login: string;
    readonly tokens: ForgeTokenSet;
  }): Promise<void> {
    const now = DateTime.nowUnsafe().epochMilliseconds;
    const secret: StoredForgeSecret = {
      accessToken: input.tokens.accessToken,
      refreshToken: input.tokens.refreshToken,
      expiresAt: input.tokens.expiresAt,
      refreshExpiresAt: input.tokens.refreshExpiresAt,
      scope: input.tokens.scope,
    };
    const encrypted = await encryptJson(
      this.env.CREDENTIAL_ENCRYPTION_KEY,
      "dockyard7-forge-oauth",
      secret,
    );
    this.ctx.storage.sql.exec(
      `INSERT INTO forge_oauth (id, provider, login, encrypted_blob, expires_at, updated_at)
       VALUES ('primary', ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         provider = excluded.provider,
         login = excluded.login,
         encrypted_blob = excluded.encrypted_blob,
         expires_at = excluded.expires_at,
         updated_at = excluded.updated_at`,
      input.provider,
      input.login,
      encrypted,
      input.tokens.expiresAt,
      now,
    );
    this.ctx.storage.sql.exec(
      `INSERT INTO user_forge_meta (id, login, active_org_id, profile_url, updated_at)
       VALUES ('primary', ?, NULL, NULL, ?)
       ON CONFLICT(id) DO UPDATE SET
         login = excluded.login,
         updated_at = excluded.updated_at`,
      input.login,
      now,
    );
  }

  async getFreshForgeToken(): Promise<FreshForgeToken | null> {
    if (this.inFlightForgeRefresh) {
      return this.inFlightForgeRefresh;
    }

    const row = this.ctx.storage.sql
      .exec<{
        provider: string;
        login: string;
        encrypted_blob: string;
        expires_at: number;
      }>("SELECT provider, login, encrypted_blob, expires_at FROM forge_oauth WHERE id = 'primary'")
      .toArray()[0];
    if (!row) {
      const legacy = await this.getLegacyGitHubToken().catch(() => null);
      if (!legacy) return null;
      return {
        provider: "github",
        login: legacy.githubLogin,
        accessToken: legacy.token,
        expiresAt: 0,
        scope: "",
      };
    }

    const secret = await decryptJson<StoredForgeSecret>(
      this.env.CREDENTIAL_ENCRYPTION_KEY,
      "dockyard7-forge-oauth",
      row.encrypted_blob,
    );
    if (!secret?.accessToken) return null;

    const providerKind: ForgeKind = resolveForgeKind({ FORGE_PROVIDER: row.provider });
    const now = DateTime.nowUnsafe().epochMilliseconds;
    if (
      secret.refreshToken &&
      secret.expiresAt > 0 &&
      secret.expiresAt <= now + GITHUB_OAUTH_REFRESH_LEAD_MS
    ) {
      if (this.inFlightForgeRefresh) {
        return this.inFlightForgeRefresh;
      }
      const refreshToken = secret.refreshToken;
      const login = row.login;
      const refreshPromise = (async (): Promise<FreshForgeToken | null> => {
        const forge = createForgeProvider(this.env, { kind: providerKind });
        const refreshed = await forge.refreshToken(refreshToken);
        await this.storeForgeOAuth({
          provider: providerKind,
          login,
          tokens: refreshed,
        });
        return {
          provider: providerKind,
          login,
          accessToken: refreshed.accessToken,
          expiresAt: refreshed.expiresAt,
          scope: refreshed.scope,
        };
      })();
      this.inFlightForgeRefresh = refreshPromise;
      try {
        return await refreshPromise;
      } finally {
        if (this.inFlightForgeRefresh === refreshPromise) {
          this.inFlightForgeRefresh = null;
        }
      }
    }

    return {
      provider: providerKind,
      login: row.login,
      accessToken: secret.accessToken,
      expiresAt: secret.expiresAt,
      scope: secret.scope,
    };
  }

  async replaceCachedOrgs(orgs: ReadonlyArray<ForgeOrg>): Promise<void> {
    const now = DateTime.nowUnsafe().epochMilliseconds;
    const sql = this.ctx.storage.sql;
    this.ctx.storage.transactionSync(() => {
      sql.exec("DELETE FROM user_orgs_cache");
      for (const org of orgs) {
        sql.exec(
          `INSERT INTO user_orgs_cache (
             org_id, provider, external_id, slug, login, name, avatar_url, html_url, is_personal, role, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          org.orgId,
          org.provider,
          org.externalId,
          org.slug,
          org.login,
          org.name,
          org.avatarUrl,
          org.htmlUrl,
          org.isPersonal ? 1 : 0,
          org.role,
          now,
        );
      }
    });
  }

  async upsertCachedOrg(org: ForgeOrg): Promise<void> {
    const now = DateTime.nowUnsafe().epochMilliseconds;
    this.ctx.storage.sql.exec(
      `INSERT INTO user_orgs_cache (
         org_id, provider, external_id, slug, login, name, avatar_url, html_url, is_personal, role, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(org_id) DO UPDATE SET
         provider = excluded.provider,
         external_id = excluded.external_id,
         slug = excluded.slug,
         login = excluded.login,
         name = excluded.name,
         avatar_url = excluded.avatar_url,
         html_url = excluded.html_url,
         is_personal = excluded.is_personal,
         role = excluded.role,
         updated_at = excluded.updated_at`,
      org.orgId,
      org.provider,
      org.externalId,
      org.slug,
      org.login,
      org.name,
      org.avatarUrl,
      org.htmlUrl,
      org.isPersonal ? 1 : 0,
      org.role,
      now,
    );
  }

  async removeCachedOrg(orgId: string): Promise<void> {
    const cleanOrgId = orgId.trim();
    if (!cleanOrgId) return;
    const sql = this.ctx.storage.sql;
    this.ctx.storage.transactionSync(() => {
      sql.exec("DELETE FROM user_orgs_cache WHERE org_id = ?", cleanOrgId);
      sql.exec(
        "UPDATE user_forge_meta SET active_org_id = NULL WHERE id = 'primary' AND active_org_id = ?",
        cleanOrgId,
      );
    });
  }

  async listCachedOrgs(): Promise<Array<ForgeOrg>> {
    return this.ctx.storage.sql
      .exec<{
        org_id: string;
        provider: string;
        external_id: string;
        slug: string;
        login: string;
        name: string;
        avatar_url: string | null;
        html_url: string;
        is_personal: number;
        role: string;
      }>(
        `SELECT org_id, provider, external_id, slug, login, name, avatar_url, html_url, is_personal, role
         FROM user_orgs_cache
         ORDER BY is_personal ASC, name ASC`,
      )
      .toArray()
      .map((row) => ({
        provider: resolveForgeKind({ FORGE_PROVIDER: row.provider }),
        externalId: row.external_id,
        orgId: row.org_id,
        slug: row.slug,
        login: row.login,
        name: row.name,
        description: null,
        avatarUrl: row.avatar_url,
        htmlUrl: row.html_url,
        isPersonal: row.is_personal === 1,
        role: row.role === "admin" ? ("admin" as const) : ("member" as const),
      }));
  }

  async setActiveOrgId(orgId: string | null): Promise<void> {
    const existing = this.ctx.storage.sql
      .exec<{ active_org_id: string | null }>(
        "SELECT active_org_id FROM user_forge_meta WHERE id = 'primary' LIMIT 1",
      )
      .toArray()[0];
    if (existing && existing.active_org_id === orgId) return;
    const now = DateTime.nowUnsafe().epochMilliseconds;
    this.ctx.storage.sql.exec(
      `INSERT INTO user_forge_meta (id, login, active_org_id, profile_url, updated_at)
       VALUES ('primary', NULL, ?, NULL, ?)
       ON CONFLICT(id) DO UPDATE SET
         active_org_id = excluded.active_org_id,
         updated_at = excluded.updated_at`,
      orgId,
      now,
    );
  }

  async getActiveOrgId(): Promise<string | null> {
    const row = this.ctx.storage.sql
      .exec<{ active_org_id: string | null }>(
        "SELECT active_org_id FROM user_forge_meta WHERE id = 'primary' LIMIT 1",
      )
      .toArray()[0];
    return row?.active_org_id ?? null;
  }

  async recordSessionOrg(sessionId: string, orgId: string): Promise<void> {
    const cleanSessionId = sessionId.trim();
    const cleanOrgId = orgId.trim();
    if (!cleanSessionId || !cleanOrgId) return;
    const now = DateTime.nowUnsafe().epochMilliseconds;
    const cutoff = now - 35 * 24 * 60 * 60 * 1000;
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        `INSERT INTO session_orgs (session_id, org_id, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(session_id, org_id) DO UPDATE SET updated_at = excluded.updated_at`,
        cleanSessionId,
        cleanOrgId,
        now,
      );
      this.ctx.storage.sql.exec("DELETE FROM session_orgs WHERE updated_at < ?", cutoff);
    });
  }

  async revokeSession(sessionId: string): Promise<Array<string>> {
    const cleanSessionId = sessionId.trim();
    if (!cleanSessionId) return [];
    const now = DateTime.nowUnsafe().epochMilliseconds;
    const cutoff = now - 35 * 24 * 60 * 60 * 1000;
    return this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        "INSERT OR REPLACE INTO revoked_sessions (session_id, revoked_at) VALUES (?, ?)",
        cleanSessionId,
        now,
      );
      const sessionOrgIds = this.ctx.storage.sql
        .exec<{ org_id: string }>(
          "SELECT org_id FROM session_orgs WHERE session_id = ?",
          cleanSessionId,
        )
        .toArray()
        .map((row) => row.org_id);
      const cachedOrgIds = this.ctx.storage.sql
        .exec<{ org_id: string }>("SELECT org_id FROM user_orgs_cache")
        .toArray()
        .map((row) => row.org_id);
      const activeOrgId = this.ctx.storage.sql
        .exec<{ active_org_id: string | null }>(
          "SELECT active_org_id FROM user_forge_meta WHERE id = 'primary' LIMIT 1",
        )
        .toArray()[0]?.active_org_id;
      this.ctx.storage.sql.exec("DELETE FROM session_orgs WHERE session_id = ?", cleanSessionId);
      this.ctx.storage.sql.exec("DELETE FROM revoked_sessions WHERE revoked_at < ?", cutoff);
      const all = new Set<string>([...sessionOrgIds, ...cachedOrgIds]);
      if (activeOrgId) all.add(activeOrgId);
      return [...all];
    });
  }

  async isSessionRevoked(sessionId: string): Promise<boolean> {
    const cleanSessionId = sessionId.trim();
    if (!cleanSessionId) return false;
    const row = this.ctx.storage.sql
      .exec<{ session_id: string }>(
        "SELECT session_id FROM revoked_sessions WHERE session_id = ? LIMIT 1",
        cleanSessionId,
      )
      .toArray()[0];
    return Boolean(row);
  }

  private async getLegacyGitHubToken(): Promise<{
    readonly token: string;
    readonly githubLogin: string;
  } | null> {
    const rows = this.ctx.storage.sql
      .exec<{
        github_login: string;
        encrypted_blob: string;
        expires_at: number;
      }>("SELECT github_login, encrypted_blob, expires_at FROM github_oauth WHERE id = 'primary'")
      .toArray();
    const row = rows[0];
    if (!row) return null;

    const secret = await decryptJson<StoredGitHubUserSecret>(
      this.env.CREDENTIAL_ENCRYPTION_KEY,
      "dockyard7-github-user-oauth",
      row.encrypted_blob,
    );
    if (!secret?.accessToken) return null;

    const now = DateTime.nowUnsafe().epochMilliseconds;
    if (
      secret.refreshToken &&
      secret.expiresAt > 0 &&
      secret.expiresAt <= now + GITHUB_OAUTH_REFRESH_LEAD_MS
    ) {
      const refreshed = await refreshGitHubOAuthToken(
        secret.clientId || resolveGitHubClientId(this.env.GITHUB_CLIENT_ID),
        secret.refreshToken,
        this.env.GITHUB_CLIENT_SECRET,
      );
      await this.storeForgeOAuth({
        provider: "github",
        login: row.github_login,
        tokens: {
          accessToken: refreshed.accessToken,
          refreshToken: refreshed.refreshToken,
          expiresAt: refreshed.expiresAt,
          refreshExpiresAt: refreshed.refreshExpiresAt,
          scope: "",
        },
      });
      return { token: refreshed.accessToken, githubLogin: row.github_login };
    }

    return { token: secret.accessToken, githubLogin: row.github_login };
  }
}
