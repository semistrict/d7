import { DurableObject } from "cloudflare:workers";
import { runSqlMigrations, type SqlMigration } from "../db/migrate.ts";
import { userProfileStub, type AppEnv } from "../env.ts";
import { decryptJson, encryptJson } from "../lib/crypto.ts";
import {
  GITHUB_OAUTH_REFRESH_LEAD_MS,
  fetchGitHubUser,
  pollGitHubDeviceToken,
  refreshGitHubOAuthToken,
  resolveGitHubClientId,
  startGitHubDeviceFlow,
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
import type { StoredProviderSecret } from "./user-profile-do.ts";

interface StoredGitHubUserSecret {
  readonly accessToken: string;
  readonly refreshToken: string | null;
  readonly clientId: string;
  readonly expiresAt: number;
}

const MIGRATIONS: ReadonlyArray<SqlMigration> = [
  {
    id: "001_org_member_init",
    statements: [
      `CREATE TABLE IF NOT EXISTS member_meta (
        id TEXT PRIMARY KEY NOT NULL,
        legacy_migrated INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      )`,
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
      `CREATE TABLE IF NOT EXISTS provider_oauth_states (
        state_id TEXT PRIMARY KEY NOT NULL,
        driver TEXT NOT NULL,
        code_verifier TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      )`,
    ],
  },
];

function normalizeStoredDriver(raw: string): CloudHarnessDriver {
  if (raw === "codex") return "codex";
  if (raw === "antigravity") return "antigravity";
  if (raw === "opencode") return "opencode";
  return "claudeAgent";
}

/**
 * Per-(org, user) credential store (`${orgId}:${userId}`). New orgs call `markInitialized()` so
 * only pre-existing memberships lazily import encrypted credentials once from `UserProfileDO`.
 */
export class OrgMemberDO extends DurableObject<AppEnv> {
  constructor(ctx: DurableObjectState, env: AppEnv) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      runSqlMigrations(this.ctx.storage.sql, MIGRATIONS);
    });
  }

  private isLegacyMigrated(): boolean {
    const row = this.ctx.storage.sql
      .exec<{ legacy_migrated: number }>(
        "SELECT legacy_migrated FROM member_meta WHERE id = 'primary' LIMIT 1",
      )
      .toArray()[0];
    return row?.legacy_migrated === 1;
  }

  private setLegacyMigrated(): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO member_meta (id, legacy_migrated, updated_at)
       VALUES ('primary', 1, ?)
       ON CONFLICT(id) DO UPDATE SET legacy_migrated = 1, updated_at = excluded.updated_at`,
      Date.now(),
    );
  }

  /**
   * Marks a newly created or newly joined `(orgId, userId)` member as initialized with empty credentials
   * so it never pulls legacy credentials from `UserProfileDO`.
   */
  async markInitialized(): Promise<void> {
    this.setLegacyMigrated();
  }

  private async ensureMigratedFromLegacy(legacyUserId?: string): Promise<void> {
    if (this.isLegacyMigrated()) return;
    if (!legacyUserId) {
      this.setLegacyMigrated();
      return;
    }
    const snapshot = await userProfileStub(this.env, legacyUserId)
      .exportLegacySnapshot()
      .catch(() => null);
    if (snapshot) {
      for (const cred of snapshot.providerCredentials) {
        this.ctx.storage.sql.exec(
          `INSERT OR IGNORE INTO provider_credentials (
             instance_id, driver, auth_type, account_label, encrypted_blob, expires_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          cred.instanceId,
          cred.driver,
          cred.authType,
          cred.accountLabel,
          cred.encryptedBlob,
          cred.expiresAt,
          cred.updatedAt,
        );
      }
      if (snapshot.githubOAuth) {
        this.ctx.storage.sql.exec(
          `INSERT OR IGNORE INTO github_oauth (id, github_login, encrypted_blob, expires_at, updated_at)
           VALUES ('primary', ?, ?, ?, ?)`,
          snapshot.githubOAuth.githubLogin,
          snapshot.githubOAuth.encryptedBlob,
          snapshot.githubOAuth.expiresAt,
          snapshot.githubOAuth.updatedAt,
        );
      }
    }
    this.setLegacyMigrated();
  }

  async storeGitHubOAuth(input: {
    readonly githubLogin: string;
    readonly accessToken: string;
    readonly refreshToken: string | null;
    readonly expiresAt: number;
    readonly legacyUserId?: string;
  }): Promise<void> {
    if (input.legacyUserId) {
      await this.ensureMigratedFromLegacy(input.legacyUserId);
    } else {
      this.setLegacyMigrated();
    }
    const now = Date.now();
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

  async getFreshGitHubToken(legacyUserId?: string): Promise<{
    readonly token: string;
    readonly githubLogin: string;
  } | null> {
    await this.ensureMigratedFromLegacy(legacyUserId);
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

    const now = Date.now();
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

  async startGitHubDeviceLogin(): Promise<{
    readonly stateId: string;
    readonly userCode: string;
    readonly verificationUri: string;
    readonly intervalSeconds: number;
  }> {
    const clientId = resolveGitHubClientId(this.env.GITHUB_CLIENT_ID);
    const challenge = await startGitHubDeviceFlow(clientId);
    const stateId = `ghdev_${crypto.randomUUID().replaceAll("-", "")}`;
    const now = Date.now();
    this.ctx.storage.sql.exec("DELETE FROM provider_oauth_states WHERE expires_at < ?", now);
    this.ctx.storage.sql.exec(
      `INSERT INTO provider_oauth_states (state_id, driver, code_verifier, expires_at, created_at)
       VALUES (?, 'github-device', ?, ?, ?)`,
      stateId,
      challenge.deviceCode,
      now + challenge.expiresIn * 1000,
      now,
    );
    return {
      stateId,
      userCode: challenge.userCode,
      verificationUri: challenge.verificationUri,
      intervalSeconds: challenge.interval,
    };
  }

  async pollGitHubDeviceLogin(stateId: string): Promise<
    | { readonly status: "pending"; readonly slowDown: boolean }
    | { readonly status: "expired"; readonly error?: string }
    | {
        readonly status: "connected";
        readonly githubLogin: string;
        readonly avatarUrl: string | null;
      }
  > {
    const row = this.ctx.storage.sql
      .exec<{ code_verifier: string; expires_at: number }>(
        "SELECT code_verifier, expires_at FROM provider_oauth_states WHERE state_id = ? AND driver = 'github-device'",
        stateId,
      )
      .toArray()[0];
    if (!row || row.expires_at <= Date.now()) {
      this.ctx.storage.sql.exec("DELETE FROM provider_oauth_states WHERE state_id = ?", stateId);
      return { status: "expired", error: "GitHub device code expired. Please try again." };
    }
    const clientId = resolveGitHubClientId(this.env.GITHUB_CLIENT_ID);
    const polled = await pollGitHubDeviceToken(clientId, row.code_verifier);
    if (polled.status === "authorization_pending") {
      return { status: "pending", slowDown: false };
    }
    if (polled.status === "slow_down") {
      return { status: "pending", slowDown: true };
    }
    this.ctx.storage.sql.exec("DELETE FROM provider_oauth_states WHERE state_id = ?", stateId);
    if (polled.status !== "authorized" || !polled.accessToken) {
      return { status: "expired", error: polled.error ?? "GitHub authorization failed." };
    }
    const ghUser = await fetchGitHubUser(polled.accessToken);
    const now = Date.now();
    await this.storeGitHubOAuth({
      githubLogin: ghUser.login,
      accessToken: polled.accessToken,
      refreshToken: polled.refreshToken ?? null,
      expiresAt: polled.expiresIn ? now + polled.expiresIn * 1000 : 0,
    });
    return {
      status: "connected",
      githubLogin: ghUser.login,
      avatarUrl: ghUser.avatarUrl,
    };
  }

  async storeProviderCredential(input: {
    readonly instanceId: string;
    readonly driver: CloudHarnessDriver;
    readonly authType: "oauth" | "api-key";
    readonly accountLabel: string | null;
    readonly secret: StoredProviderSecret;
    readonly legacyUserId?: string;
  }): Promise<ProviderCredentialStatus> {
    if (input.legacyUserId) {
      await this.ensureMigratedFromLegacy(input.legacyUserId);
    } else {
      this.setLegacyMigrated();
    }
    const now = Date.now();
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

  async removeProviderCredential(instanceId: string, legacyUserId?: string): Promise<void> {
    await this.ensureMigratedFromLegacy(legacyUserId);
    this.ctx.storage.sql.exec("DELETE FROM provider_credentials WHERE instance_id = ?", instanceId);
  }

  async listProviderStatuses(legacyUserId?: string): Promise<Array<ProviderCredentialStatus>> {
    await this.ensureMigratedFromLegacy(legacyUserId);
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

  async getDecryptedProviderCredential(
    instanceId: string,
    legacyUserId?: string,
  ): Promise<{
    readonly driver: CloudHarnessDriver;
    readonly authType: "oauth" | "api-key";
    readonly accountLabel: string | null;
    readonly secret: StoredProviderSecret;
  } | null> {
    await this.ensureMigratedFromLegacy(legacyUserId);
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
    const stateId = `pstate_${crypto.randomUUID().replaceAll("-", "")}`;
    const now = Date.now();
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
    readonly legacyUserId?: string;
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
    if (!row || row.expires_at <= Date.now()) {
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
      ...(input.legacyUserId ? { legacyUserId: input.legacyUserId } : {}),
    });
  }

  async startCodexDeviceLogin(): Promise<{
    readonly stateId: string;
    readonly userCode: string;
    readonly verificationUri: string;
    readonly intervalSeconds: number;
  }> {
    const challenge = await startCodexDeviceAuth();
    const stateId = `cdev_${crypto.randomUUID().replaceAll("-", "")}`;
    const now = Date.now();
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
    legacyUserId?: string,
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
    if (!row || row.expires_at <= Date.now()) {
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
      ...(legacyUserId ? { legacyUserId } : {}),
    });
    return { status: "connected", provider };
  }

  async getFreshProviderCredential(
    driver: CloudHarnessDriver,
    legacyUserId?: string,
  ): Promise<{
    readonly driver: CloudHarnessDriver;
    readonly authType: "oauth" | "api-key";
    readonly accessToken: string;
    readonly idToken: string | null;
    readonly accountId: string | null;
  } | null> {
    const existing = await this.getDecryptedProviderCredential(driver, legacyUserId);
    if (!existing) return null;

    const now = Date.now();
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

  async exportMemberCredentialsSnapshot(legacyUserId?: string): Promise<{
    readonly providerCredentials: Array<{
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
  }> {
    await this.ensureMigratedFromLegacy(legacyUserId);
    const creds = this.ctx.storage.sql
      .exec<{
        instance_id: string;
        driver: string;
        auth_type: string;
        account_label: string | null;
        encrypted_blob: string;
        expires_at: number;
        updated_at: number;
      }>(
        `SELECT instance_id, driver, auth_type, account_label, encrypted_blob, expires_at, updated_at
         FROM provider_credentials`,
      )
      .toArray();
    const gh = this.ctx.storage.sql
      .exec<{
        github_login: string;
        encrypted_blob: string;
        expires_at: number;
        updated_at: number;
      }>(
        "SELECT github_login, encrypted_blob, expires_at, updated_at FROM github_oauth WHERE id = 'primary' LIMIT 1",
      )
      .toArray()[0];
    return {
      providerCredentials: creds.map((c) => ({
        instanceId: c.instance_id,
        driver: c.driver,
        authType: c.auth_type,
        accountLabel: c.account_label,
        encryptedBlob: c.encrypted_blob,
        expiresAt: c.expires_at,
        updatedAt: c.updated_at,
      })),
      githubOAuth: gh
        ? {
            githubLogin: gh.github_login,
            encryptedBlob: gh.encrypted_blob,
            expiresAt: gh.expires_at,
            updatedAt: gh.updated_at,
          }
        : null,
    };
  }

  async importMemberCredentialsSnapshot(input: {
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
  }): Promise<{
    readonly providersImported: number;
    readonly githubImported: boolean;
    readonly githubLogin: string | null;
  }> {
    let providersImported = 0;
    for (const c of input.providerCredentials) {
      const exists = this.ctx.storage.sql
        .exec<{ instance_id: string }>(
          "SELECT instance_id FROM provider_credentials WHERE instance_id = ? LIMIT 1",
          c.instanceId,
        )
        .toArray()[0];
      if (!exists) providersImported += 1;
      this.ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO provider_credentials (
           instance_id, driver, auth_type, account_label, encrypted_blob, expires_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        c.instanceId,
        c.driver,
        c.authType,
        c.accountLabel,
        c.encryptedBlob,
        c.expiresAt,
        c.updatedAt,
      );
    }

    let githubImported = false;
    let githubLogin: string | null = null;
    if (input.githubOAuth) {
      const exists = this.ctx.storage.sql
        .exec<{ id: string }>("SELECT id FROM github_oauth WHERE id = 'primary' LIMIT 1")
        .toArray()[0];
      if (!exists) githubImported = true;
      githubLogin = input.githubOAuth.githubLogin;
      this.ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO github_oauth (id, github_login, encrypted_blob, expires_at, updated_at)
         VALUES ('primary', ?, ?, ?, ?)`,
        input.githubOAuth.githubLogin,
        input.githubOAuth.encryptedBlob,
        input.githubOAuth.expiresAt,
        input.githubOAuth.updatedAt,
      );
    }
    this.setLegacyMigrated();
    return { providersImported, githubImported, githubLogin };
  }
}
