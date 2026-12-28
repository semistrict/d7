import type { DoSqlStorage } from "@t3tools/shared/doSqliteClient";
import { decryptJson, encryptJson } from "./crypto.ts";

const OPENAI_CODEX_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const OPENAI_AUTH_BASE_URL = "https://auth.openai.com";
const OPENAI_AUTHORIZE_URL = `${OPENAI_AUTH_BASE_URL}/oauth/authorize`;
const OPENAI_TOKEN_URL = `${OPENAI_AUTH_BASE_URL}/oauth/token`;
const OPENAI_BROWSER_REDIRECT_URI = "http://localhost:1455/auth/callback";
const OPENAI_DEVICE_USER_CODE_URL = `${OPENAI_AUTH_BASE_URL}/api/accounts/deviceauth/usercode`;
const OPENAI_DEVICE_TOKEN_URL = `${OPENAI_AUTH_BASE_URL}/api/accounts/deviceauth/token`;
export const OPENAI_DEVICE_VERIFICATION_URI = `${OPENAI_AUTH_BASE_URL}/codex/device`;
const OPENAI_DEVICE_REDIRECT_URI = `${OPENAI_AUTH_BASE_URL}/deviceauth/callback`;
const OPENAI_SCOPE = "openid profile email offline_access";
const OPENAI_JWT_AUTH_CLAIM = "https://api.openai.com/auth";
const CODEX_AUTH_ENC_PURPOSE = "d7-cloud-do-codex-oauth";

export interface StoredCodexOAuthCredential {
  readonly access: string;
  readonly refresh: string;
  readonly expires: number;
  readonly accountId: string;
  readonly email?: string | null;
}

export interface CodexDeviceAuthStart {
  readonly deviceAuthId: string;
  readonly userCode: string;
  readonly intervalSeconds: number;
  readonly verificationUrl: string;
}

export interface CodexBrowserAuthStart {
  readonly url: string;
  readonly verifier: string;
  readonly state: string;
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

function decodeJwtPayload(jwt: string): Record<string, unknown> | null {
  const parts = jwt.split(".");
  if (parts.length < 2) return null;
  try {
    const padded = parts[1]!.replaceAll("-", "+").replaceAll("_", "/");
    const padLen = (4 - (padded.length % 4)) % 4;
    return JSON.parse(atob(padded + "=".repeat(padLen))) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function extractCodexAccountInfo(
  accessToken: string,
  idToken?: string | null,
): { readonly accountId: string; readonly email: string | null } {
  const accessClaims = decodeJwtPayload(accessToken);
  const idClaims = idToken ? decodeJwtPayload(idToken) : null;
  const authClaim = (accessClaims?.[OPENAI_JWT_AUTH_CLAIM] ?? idClaims?.[OPENAI_JWT_AUTH_CLAIM]) as
    | Record<string, unknown>
    | undefined;
  const accountId =
    typeof authClaim?.chatgpt_account_id === "string" && authClaim.chatgpt_account_id.length > 0
      ? authClaim.chatgpt_account_id
      : null;
  if (!accountId) {
    throw new Error("Could not extract ChatGPT account ID from OpenAI OAuth token.");
  }
  const profileClaim = accessClaims?.["https://api.openai.com/profile"] as
    | Record<string, unknown>
    | undefined;
  const email =
    (typeof idClaims?.email === "string" && idClaims.email) ||
    (typeof accessClaims?.email === "string" && accessClaims.email) ||
    (typeof profileClaim?.email === "string" ? profileClaim.email : null);
  return { accountId, email };
}

async function parseTokenResponse(
  response: Response,
  operation: "exchange" | "refresh",
): Promise<StoredCodexOAuthCredential> {
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error(
      `OpenAI Codex token ${operation} failed (${response.status}): ${detail || response.statusText}`,
    );
  }
  const data = (await response.json()) as {
    access_token?: string;
    refresh_token?: string;
    id_token?: string;
    expires_in?: number;
  };
  if (!data.access_token || !data.refresh_token || typeof data.expires_in !== "number") {
    throw new Error(`OpenAI Codex token ${operation} response missing required fields.`);
  }
  const { accountId, email } = extractCodexAccountInfo(data.access_token, data.id_token);
  return {
    access: data.access_token,
    refresh: data.refresh_token,
    expires: Date.now() + data.expires_in * 1000,
    accountId,
    email,
  };
}

export async function createCodexPkceFlow(): Promise<CodexBrowserAuthStart> {
  const verifierBytes = new Uint8Array(32);
  crypto.getRandomValues(verifierBytes);
  const verifier = base64UrlEncode(verifierBytes);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const challenge = base64UrlEncode(new Uint8Array(digest));

  const stateBytes = new Uint8Array(16);
  crypto.getRandomValues(stateBytes);
  const state = Array.from(stateBytes, (b) => b.toString(16).padStart(2, "0")).join("");

  const url = new URL(OPENAI_AUTHORIZE_URL);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", OPENAI_CODEX_CLIENT_ID);
  url.searchParams.set("redirect_uri", OPENAI_BROWSER_REDIRECT_URI);
  url.searchParams.set("scope", OPENAI_SCOPE);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", state);
  url.searchParams.set("id_token_add_organizations", "true");
  url.searchParams.set("codex_cli_simplified_flow", "true");
  url.searchParams.set("originator", "pi");

  return { url: url.toString(), verifier, state };
}

export function parseCodexCallbackInput(input: string): {
  readonly code?: string;
  readonly state?: string;
} {
  const trimmed = input.trim();
  if (!trimmed) return {};
  try {
    const parsed = new URL(trimmed);
    const code = parsed.searchParams.get("code") ?? undefined;
    const state = parsed.searchParams.get("state") ?? undefined;
    return {
      ...(code ? { code } : {}),
      ...(state ? { state } : {}),
    };
  } catch {
    // Not a full URL
  }
  if (trimmed.includes("#")) {
    const [code, state] = trimmed.split("#", 2);
    return {
      ...(code ? { code } : {}),
      ...(state ? { state } : {}),
    };
  }
  if (trimmed.includes("code=")) {
    const params = new URLSearchParams(trimmed);
    const code = params.get("code") ?? undefined;
    const state = params.get("state") ?? undefined;
    return {
      ...(code ? { code } : {}),
      ...(state ? { state } : {}),
    };
  }
  return { code: trimmed };
}

export async function exchangeCodexAuthorizationCode(params: {
  readonly code: string;
  readonly verifier: string;
  readonly redirectUri?: string;
}): Promise<StoredCodexOAuthCredential> {
  const response = await fetch(OPENAI_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: OPENAI_CODEX_CLIENT_ID,
      code: params.code,
      code_verifier: params.verifier,
      redirect_uri: params.redirectUri ?? OPENAI_BROWSER_REDIRECT_URI,
    }),
  });
  return parseTokenResponse(response, "exchange");
}

export async function refreshCodexOAuthToken(
  refreshToken: string,
): Promise<StoredCodexOAuthCredential> {
  const response = await fetch(OPENAI_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: OPENAI_CODEX_CLIENT_ID,
    }),
  });
  return parseTokenResponse(response, "refresh");
}

export async function startCodexDeviceAuth(): Promise<CodexDeviceAuthStart> {
  const response = await fetch(OPENAI_DEVICE_USER_CODE_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_id: OPENAI_CODEX_CLIENT_ID }),
  });
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(
      `OpenAI Codex device auth failed (${response.status}): ${body || response.statusText}`,
    );
  }
  const json = (await response.json()) as {
    device_auth_id?: string;
    user_code?: string;
    interval?: number | string;
  };
  const intervalSeconds =
    typeof json.interval === "string" ? Number(json.interval.trim()) : json.interval;
  if (
    !json.device_auth_id ||
    !json.user_code ||
    typeof intervalSeconds !== "number" ||
    !Number.isFinite(intervalSeconds)
  ) {
    throw new Error("OpenAI Codex device auth response missing fields.");
  }
  return {
    deviceAuthId: json.device_auth_id,
    userCode: json.user_code,
    intervalSeconds: Math.max(2, intervalSeconds),
    verificationUrl: OPENAI_DEVICE_VERIFICATION_URI,
  };
}

export type CodexDevicePollResult =
  | { readonly status: "pending" }
  | { readonly status: "slow_down" }
  | { readonly status: "complete"; readonly credential: StoredCodexOAuthCredential }
  | { readonly status: "failed"; readonly message: string };

export async function pollCodexDeviceAuthOnce(params: {
  readonly deviceAuthId: string;
  readonly userCode: string;
}): Promise<CodexDevicePollResult> {
  const response = await fetch(OPENAI_DEVICE_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      device_auth_id: params.deviceAuthId,
      user_code: params.userCode,
    }),
  });
  if (response.ok) {
    const json = (await response.json()) as {
      authorization_code?: string;
      code_verifier?: string;
    };
    if (!json.authorization_code || !json.code_verifier) {
      return { status: "failed", message: "OpenAI device auth response missing code/verifier." };
    }
    const credential = await exchangeCodexAuthorizationCode({
      code: json.authorization_code,
      verifier: json.code_verifier,
      redirectUri: OPENAI_DEVICE_REDIRECT_URI,
    });
    return { status: "complete", credential };
  }
  if (response.status === 403 || response.status === 404) {
    return { status: "pending" };
  }
  const text = await response.text().catch(() => "");
  let code: string | undefined;
  try {
    const parsed = JSON.parse(text) as { error?: string | { code?: string } };
    code = typeof parsed.error === "object" ? parsed.error?.code : parsed.error;
  } catch {
    // Non-JSON body
  }
  if (code === "deviceauth_authorization_pending") return { status: "pending" };
  if (code === "slow_down") return { status: "slow_down" };
  return {
    status: "failed",
    message: `OpenAI device auth failed (${response.status}): ${text || response.statusText}`,
  };
}

export async function saveCodexOAuthCredential(
  sql: DoSqlStorage,
  secret: string,
  cred: StoredCodexOAuthCredential,
  options?: { readonly shouldCommit?: () => boolean; readonly expectedCiphertext?: string },
): Promise<boolean> {
  const ciphertext = await encryptJson(secret, CODEX_AUTH_ENC_PURPOSE, cred);
  if (options?.shouldCommit && !options.shouldCommit()) {
    return false;
  }
  if (options?.expectedCiphertext !== undefined) {
    const updated = sql
      .exec(
        `UPDATE d7_cloud_do_provider_credentials
         SET ciphertext = ?, account_label = ?, updated_at = ?
         WHERE provider_id = 'openai-codex' AND ciphertext = ?
         RETURNING provider_id`,
        ciphertext,
        cred.email ?? cred.accountId,
        Date.now(),
        options.expectedCiphertext,
      )
      .toArray();
    return updated.length > 0;
  }
  sql.exec(
    `INSERT OR REPLACE INTO d7_cloud_do_provider_credentials (provider_id, ciphertext, account_label, updated_at)
     VALUES ('openai-codex', ?, ?, ?)`,
    ciphertext,
    cred.email ?? cred.accountId,
    Date.now(),
  );
  return true;
}

export async function loadCodexOAuthCredentialWithVersion(
  sql: DoSqlStorage,
  secret: string,
): Promise<{
  readonly credential: StoredCodexOAuthCredential;
  readonly ciphertext: string;
} | null> {
  const row = sql
    .exec(
      "SELECT ciphertext FROM d7_cloud_do_provider_credentials WHERE provider_id = 'openai-codex'",
    )
    .toArray()[0] as { ciphertext?: string } | undefined;
  if (!row?.ciphertext) return null;
  const decoded = await decryptJson<StoredCodexOAuthCredential>(
    secret,
    CODEX_AUTH_ENC_PURPOSE,
    row.ciphertext,
  );
  if (!decoded?.access || !decoded?.accountId) return null;
  return { credential: decoded, ciphertext: row.ciphertext };
}

export async function loadCodexOAuthCredential(
  sql: DoSqlStorage,
  secret: string,
): Promise<StoredCodexOAuthCredential | null> {
  const loaded = await loadCodexOAuthCredentialWithVersion(sql, secret);
  return loaded?.credential ?? null;
}

export function deleteCodexOAuthCredentialIfMatch(
  sql: DoSqlStorage,
  expectedCiphertext: string,
): boolean {
  const deleted = sql
    .exec(
      "DELETE FROM d7_cloud_do_provider_credentials WHERE provider_id = 'openai-codex' AND ciphertext = ? RETURNING provider_id",
      expectedCiphertext,
    )
    .toArray();
  return deleted.length > 0;
}

export function readCodexAccountLabel(sql: DoSqlStorage): string | null {
  const row = sql
    .exec(
      "SELECT account_label FROM d7_cloud_do_provider_credentials WHERE provider_id = 'openai-codex'",
    )
    .toArray()[0] as { account_label?: string | null } | undefined;
  return row?.account_label ?? null;
}

export function clearCodexOAuthCredential(sql: DoSqlStorage): void {
  sql.exec("DELETE FROM d7_cloud_do_provider_credentials WHERE provider_id = 'openai-codex'");
}
