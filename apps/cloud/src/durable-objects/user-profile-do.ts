import * as DateTime from "effect/DateTime";
import { DurableObject } from "cloudflare:workers";
import { runSqlMigrations, type SqlMigration } from "../db/migrate.ts";
import type { AppEnv } from "../env.ts";
import { decryptJson, encryptJson, randomToken } from "../lib/crypto.ts";
import {
  GITHUB_OAUTH_REFRESH_LEAD_MS,
  refreshGitHubOAuthToken,
  resolveGitHubClientId,
} from "../lib/github.ts";
import {
  buildHarnessAuthorizeUrl,
  exchangeHarnessOAuthCode,
  generatePkcePair,
  pollCodexDeviceAuth,
  refreshHarnessOAuthToken,
  startCodexDeviceAuth,
  type CloudHarnessDriver,
  type PkceHarnessDriver,
} from "../lib/harness-oauth.ts";
import type { ProviderCredentialStatus } from "../lib/t3-builders.ts";

export interface LegacyUserProfileSnapshot {
  readonly providerCredentials: ReadonlyArray<{
    readonly instanceId: string;
    readonly driver: string;
    readonly authType: string;
    readonly accountLabel: string | null;
    readonly encryptedBlob: string;
    readonly expiresAt: number;
    readonly updatedAt: number;
  }>;
  readonly githubOAuth: {
    readonly githubLogin: string;
    readonly encryptedBlob: string;
    readonly expiresAt: number;
    readonly updatedAt: number;
  } | null;
}

export interface StoredProviderSecret {
  readonly accessToken: string;
  readonly refreshToken?: string | null;
  readonly idToken?: string | null;
  readonly accountId?: string | null;
  readonly expiresAt?: number;
}

interface StoredGitHubUserSecret {
  readonly accessToken: string;
  readonly refreshToken: string | null;
  readonly clientId: string;
  readonly expiresAt: number;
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
    id: "003_bouncer_sessions",
    statements: [
      `CREATE TABLE IF NOT EXISTS bouncer_sessions (
        session_id TEXT PRIMARY KEY NOT NULL,
        encrypted_blob TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
    ],
  },
  {
    // Bouncer tokens now live only in the SDK's sealed session cookie.
    id: "004_drop_bouncer_sessions",
    statements: [`DROP TABLE IF EXISTS bouncer_sessions`],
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
];

/**
 * Per-user global SQLite Durable Object (`userId`).
 * Holds AES-256-GCM encrypted personal provider credentials (Claude, Codex) and
 * the user's refreshable GitHub OAuth token so a user connects accounts once across all orgs.
 * Accessed exclusively via Workers RPC.
 */
function normalizeStoredDriver(raw: string): CloudHarnessDriver {
  if (raw === "codex") return "codex";
  if (raw === "antigravity") return "antigravity";
  if (raw === "opencode") return "opencode";
  return "claudeAgent";
}

export class UserProfileDO extends DurableObject<AppEnv> {
  constructor(ctx: DurableObjectState, env: AppEnv) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      runSqlMigrations(this.ctx.storage.sql, MIGRATIONS);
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

  clientPreferences(patch: Record<string, unknown>) {
    const sql = this.ctx.storage.sql;
    return this.ctx.storage.transactionSync(() => {
      for (const [key, value] of Object.entries(patch)) {
        sql.exec(
          "INSERT OR REPLACE INTO client_preferences VALUES (?, ?)",
          key,
          JSON.stringify(value),
        );
      }
      return Object.fromEntries(
        sql
          .exec<{ name: string; value_json: string }>(
            "SELECT name, value_json FROM client_preferences",
          )
          .toArray()
          .map((row) => [row.name, JSON.parse(row.value_json) as unknown]),
      );
    });
  }

  getProfile(): {
    readonly displayName: string | null;
    readonly avatarUrl: string | null;
    readonly updatedAt: number;
  } | null {
    const row = this.ctx.storage.sql
      .exec<{
        display_name: string | null;
        avatar_url: string | null;
        updated_at: number;
      }>("SELECT display_name, avatar_url, updated_at FROM user_profile_info WHERE id = 'primary'")
      .toArray()[0];
    if (!row) return null;
    return {
      displayName: row.display_name,
      avatarUrl: row.avatar_url,
      updatedAt: row.updated_at,
    };
  }

  updateProfile(patch: { readonly displayName?: string; readonly avatarUrl?: string | null }): {
    readonly displayName: string | null;
    readonly avatarUrl: string | null;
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
    return { displayName, avatarUrl, updatedAt: now };
  }

  async storeGitHubOAuth(input: {
    readonly githubLogin: string;
    readonly accessToken: string;
    readonly refreshToken: string | null;
    readonly expiresAt: number;
  }): Promise<void> {
    const now = DateTime.nowUnsafe().epochMilliseconds;
    const secret: StoredGitHubUserSecret = {
      accessToken: input.accessToken,
      refreshToken: input.refreshToken,
      clientId: resolveGitHubClientId(this.env.GITHUB_CLIENT_ID),
      expiresAt: input.expiresAt,
    };
    const encrypted = await encryptJson(
      this.env.CREDENTIAL_ENCRYPTION_KEY,
      "dockyard7-github-user-oauth",
      secret,
    );
    this.ctx.storage.sql.exec(
      `INSERT INTO github_oauth (id, github_login, encrypted_blob, expires_at, updated_at)
       VALUES ('primary', ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         github_login = excluded.github_login,
         encrypted_blob = excluded.encrypted_blob,
         expires_at = excluded.expires_at,
         updated_at = excluded.updated_at`,
      input.githubLogin,
      encrypted,
      input.expiresAt,
      now,
    );
  }

  async getFreshGitHubToken(): Promise<{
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
        secret.clientId,
        secret.refreshToken,
        this.env.GITHUB_CLIENT_SECRET,
      );
      await this.storeGitHubOAuth({
        githubLogin: row.github_login,
        accessToken: refreshed.accessToken,
        refreshToken: refreshed.refreshToken,
        expiresAt: refreshed.expiresAt,
      });
      return { token: refreshed.accessToken, githubLogin: row.github_login };
    }

    return { token: secret.accessToken, githubLogin: row.github_login };
  }

  async storeProviderCredential(input: {
    readonly instanceId: string;
    readonly driver: CloudHarnessDriver;
    readonly authType: "oauth" | "api-key";
    readonly accountLabel: string | null;
    readonly secret: StoredProviderSecret;
  }): Promise<ProviderCredentialStatus> {
    const now = DateTime.nowUnsafe().epochMilliseconds;
    const encrypted = await encryptJson(
      this.env.CREDENTIAL_ENCRYPTION_KEY,
      `dockyard7-provider:${input.instanceId}`,
      input.secret,
    );
    this.ctx.storage.sql.exec(
      `INSERT INTO provider_credentials (instance_id, driver, auth_type, account_label, encrypted_blob, expires_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(instance_id) DO UPDATE SET
         driver = excluded.driver,
         auth_type = excluded.auth_type,
         account_label = excluded.account_label,
         encrypted_blob = excluded.encrypted_blob,
         expires_at = excluded.expires_at,
         updated_at = excluded.updated_at`,
      input.instanceId,
      input.driver,
      input.authType,
      input.accountLabel,
      encrypted,
      input.secret.expiresAt ?? 0,
      now,
    );
    return {
      instanceId: input.instanceId,
      driver: input.driver,
      connected: true,
      accountLabel: input.accountLabel,
      authType: input.authType,
      updatedAt: now,
    };
  }

  async removeProviderCredential(instanceId: string): Promise<void> {
    this.ctx.storage.sql.exec("DELETE FROM provider_credentials WHERE instance_id = ?", instanceId);
  }

  async listProviderStatuses(): Promise<Array<ProviderCredentialStatus>> {
    return this.ctx.storage.sql
      .exec<{
        instance_id: string;
        driver: string;
        auth_type: string;
        account_label: string | null;
        updated_at: number;
      }>(
        "SELECT instance_id, driver, auth_type, account_label, updated_at FROM provider_credentials",
      )
      .toArray()
      .map((row) => ({
        instanceId: row.instance_id,
        driver: normalizeStoredDriver(row.driver),
        connected: true,
        accountLabel: row.account_label,
        authType: row.auth_type,
        updatedAt: row.updated_at,
      }));
  }

  async getDecryptedProviderCredential(instanceId: string): Promise<{
    readonly driver: CloudHarnessDriver;
    readonly authType: "oauth" | "api-key";
    readonly accountLabel: string | null;
    readonly secret: StoredProviderSecret;
  } | null> {
    const rows = this.ctx.storage.sql
      .exec<{
        driver: string;
        auth_type: string;
        account_label: string | null;
        encrypted_blob: string;
      }>(
        "SELECT driver, auth_type, account_label, encrypted_blob FROM provider_credentials WHERE instance_id = ?",
        instanceId,
      )
      .toArray();
    const row = rows[0];
    if (!row) return null;
    const secret = await decryptJson<StoredProviderSecret>(
      this.env.CREDENTIAL_ENCRYPTION_KEY,
      `dockyard7-provider:${instanceId}`,
      row.encrypted_blob,
    );
    if (!secret) return null;
    return {
      driver: normalizeStoredDriver(row.driver),
      authType: row.auth_type === "api-key" ? "api-key" : "oauth",
      accountLabel: row.account_label,
      secret,
    };
  }

  async startProviderOAuth(driver: PkceHarnessDriver): Promise<{
    readonly stateId: string;
    readonly authorizeUrl: string;
  }> {
    const { codeVerifier, codeChallenge } = await generatePkcePair();
    const stateId = `pstate_${randomToken()}`;
    const now = DateTime.nowUnsafe().epochMilliseconds;
    this.ctx.storage.sql.exec("DELETE FROM provider_oauth_states WHERE expires_at < ?", now);
    this.ctx.storage.sql.exec(
      `INSERT INTO provider_oauth_states (state_id, driver, code_verifier, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?)`,
      stateId,
      driver,
      codeVerifier,
      now + 15 * 60 * 1000,
      now,
    );
    const authorizeUrl = buildHarnessAuthorizeUrl({
      driver,
      state: stateId,
      codeChallenge,
    });
    return { stateId, authorizeUrl };
  }

  async completeProviderOAuth(input: {
    readonly stateId: string;
    readonly code: string;
  }): Promise<ProviderCredentialStatus> {
    const rows = this.ctx.storage.sql
      .exec<{
        state_id: string;
        driver: string;
        code_verifier: string;
        expires_at: number;
      }>(
        "SELECT state_id, driver, code_verifier, expires_at FROM provider_oauth_states WHERE state_id = ?",
        input.stateId,
      )
      .toArray();
    const row = rows[0];
    if (!row || row.expires_at <= DateTime.nowUnsafe().epochMilliseconds) {
      throw new Error("OAuth sign-in state expired or not found. Please start again.");
    }
    const driver: PkceHarnessDriver = row.driver === "codex" ? "codex" : "claudeAgent";
    const token = await exchangeHarnessOAuthCode({
      driver,
      code: input.code,
      codeVerifier: row.code_verifier,
      state: row.state_id,
    });
    this.ctx.storage.sql.exec(
      "DELETE FROM provider_oauth_states WHERE state_id = ?",
      input.stateId,
    );
    return this.storeProviderCredential({
      instanceId: driver,
      driver,
      authType: "oauth",
      accountLabel: token.accountLabel ?? (driver === "codex" ? "ChatGPT OAuth" : "Claude OAuth"),
      secret: {
        accessToken: token.accessToken,
        refreshToken: token.refreshToken ?? null,
        idToken: token.idToken ?? null,
        accountId: token.accountId ?? null,
        ...(token.expiresAt ? { expiresAt: token.expiresAt } : {}),
      },
    });
  }

  async startCodexDeviceLogin(): Promise<{
    readonly stateId: string;
    readonly userCode: string;
    readonly verificationUri: string;
    readonly intervalSeconds: number;
  }> {
    const challenge = await startCodexDeviceAuth();
    const stateId = `cdev_${randomToken()}`;
    const now = DateTime.nowUnsafe().epochMilliseconds;
    this.ctx.storage.sql.exec("DELETE FROM provider_oauth_states WHERE expires_at < ?", now);
    this.ctx.storage.sql.exec(
      `INSERT INTO provider_oauth_states (state_id, driver, code_verifier, expires_at, created_at)
       VALUES (?, 'codex-device', ?, ?, ?)`,
      stateId,
      JSON.stringify({
        deviceAuthId: challenge.deviceAuthId,
        userCode: challenge.userCode,
      }),
      challenge.expiresAt,
      now,
    );
    return {
      stateId,
      userCode: challenge.userCode,
      verificationUri: challenge.verificationUri,
      intervalSeconds: challenge.intervalSeconds,
    };
  }

  async pollCodexDeviceLogin(
    stateId: string,
  ): Promise<
    | { readonly status: "pending" }
    | { readonly status: "expired" }
    | { readonly status: "connected"; readonly provider: ProviderCredentialStatus }
  > {
    const row = this.ctx.storage.sql
      .exec<{ code_verifier: string; expires_at: number }>(
        "SELECT code_verifier, expires_at FROM provider_oauth_states WHERE state_id = ? AND driver = 'codex-device'",
        stateId,
      )
      .toArray()[0];
    if (!row || row.expires_at <= DateTime.nowUnsafe().epochMilliseconds) {
      this.ctx.storage.sql.exec("DELETE FROM provider_oauth_states WHERE state_id = ?", stateId);
      return { status: "expired" };
    }
    const stored = JSON.parse(row.code_verifier) as {
      deviceAuthId: string;
      userCode: string;
    };
    const polled = await pollCodexDeviceAuth(stored);
    if (polled.status === "pending") {
      return { status: "pending" };
    }
    this.ctx.storage.sql.exec("DELETE FROM provider_oauth_states WHERE state_id = ?", stateId);
    const provider = await this.storeProviderCredential({
      instanceId: "codex",
      driver: "codex",
      authType: "oauth",
      accountLabel: polled.token.accountLabel ?? "ChatGPT OAuth",
      secret: {
        accessToken: polled.token.accessToken,
        refreshToken: polled.token.refreshToken ?? null,
        idToken: polled.token.idToken ?? null,
        accountId: polled.token.accountId ?? null,
        ...(polled.token.expiresAt ? { expiresAt: polled.token.expiresAt } : {}),
      },
    });
    return { status: "connected", provider };
  }

  async getFreshProviderCredential(driver: CloudHarnessDriver): Promise<{
    readonly driver: CloudHarnessDriver;
    readonly authType: "oauth" | "api-key";
    readonly accessToken: string;
    readonly idToken: string | null;
    readonly accountId: string | null;
  } | null> {
    const existing = await this.getDecryptedProviderCredential(driver);
    if (!existing) return null;

    const now = DateTime.nowUnsafe().epochMilliseconds;
    const needsRefresh =
      existing.authType === "oauth" &&
      Boolean(existing.secret.refreshToken) &&
      Boolean(existing.secret.expiresAt) &&
      (existing.secret.expiresAt ?? 0) <= now + 5 * 60 * 1000;

    if (
      needsRefresh &&
      existing.secret.refreshToken &&
      (driver === "claudeAgent" || driver === "codex")
    ) {
      const refreshed = await refreshHarnessOAuthToken({
        driver,
        refreshToken: existing.secret.refreshToken,
      });
      await this.storeProviderCredential({
        instanceId: driver,
        driver,
        authType: "oauth",
        accountLabel: refreshed.accountLabel ?? existing.accountLabel,
        secret: {
          accessToken: refreshed.accessToken,
          refreshToken: refreshed.refreshToken ?? existing.secret.refreshToken,
          idToken: refreshed.idToken ?? existing.secret.idToken ?? null,
          accountId: refreshed.accountId ?? existing.secret.accountId ?? null,
          ...(refreshed.expiresAt ? { expiresAt: refreshed.expiresAt } : {}),
        },
      });
      return {
        driver,
        authType: "oauth",
        accessToken: refreshed.accessToken,
        idToken: refreshed.idToken ?? existing.secret.idToken ?? null,
        accountId: refreshed.accountId ?? existing.secret.accountId ?? null,
      };
    }

    return {
      driver,
      authType: existing.authType,
      accessToken: existing.secret.accessToken,
      idToken: existing.secret.idToken ?? null,
      accountId: existing.secret.accountId ?? null,
    };
  }

  /**
   * Read-only encrypted export used once per pre-existing `(orgId, userId)` to seed `OrgMemberDO`.
   */
  async exportLegacySnapshot(): Promise<LegacyUserProfileSnapshot> {
    const providerCredentials = this.ctx.storage.sql
      .exec<{
        instance_id: string;
        driver: string;
        auth_type: string;
        account_label: string | null;
        encrypted_blob: string;
        expires_at: number;
        updated_at: number;
      }>(
        "SELECT instance_id, driver, auth_type, account_label, encrypted_blob, expires_at, updated_at FROM provider_credentials",
      )
      .toArray()
      .map((row) => ({
        instanceId: row.instance_id,
        driver: row.driver,
        authType: row.auth_type,
        accountLabel: row.account_label,
        encryptedBlob: row.encrypted_blob,
        expiresAt: row.expires_at,
        updatedAt: row.updated_at,
      }));
    const ghRow = this.ctx.storage.sql
      .exec<{
        github_login: string;
        encrypted_blob: string;
        expires_at: number;
        updated_at: number;
      }>(
        "SELECT github_login, encrypted_blob, expires_at, updated_at FROM github_oauth WHERE id = 'primary'",
      )
      .toArray()[0];
    return {
      providerCredentials,
      githubOAuth: ghRow
        ? {
            githubLogin: ghRow.github_login,
            encryptedBlob: ghRow.encrypted_blob,
            expiresAt: ghRow.expires_at,
            updatedAt: ghRow.updated_at,
          }
        : null,
    };
  }
}
