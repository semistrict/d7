export type CloudHarnessDriver = "claudeAgent" | "codex" | "antigravity" | "opencode";
export type PkceHarnessDriver = "claudeAgent" | "codex";

export interface HarnessOAuthToken {
  readonly accessToken: string;
  readonly refreshToken?: string | null;
  readonly idToken?: string | null;
  readonly accountId?: string | null;
  readonly expiresAt?: number;
  readonly accountLabel?: string | null;
}

interface HarnessOAuthProviderConfig {
  readonly driver: PkceHarnessDriver;
  readonly displayName: string;
  readonly authorizationUrl: string;
  readonly tokenUrl: string;
  readonly clientId: string;
  readonly scopes: ReadonlyArray<string>;
  readonly defaultRedirectUri: string;
}

export const HARNESS_OAUTH_CONFIGS: Record<PkceHarnessDriver, HarnessOAuthProviderConfig> = {
  claudeAgent: {
    driver: "claudeAgent",
    displayName: "Claude Code",
    authorizationUrl: "https://claude.ai/oauth/authorize",
    tokenUrl: "https://console.anthropic.com/v1/oauth/token",
    clientId: "9d1c250a-e61b-44d9-88ed-5944d1962f5e",
    scopes: ["org:create_api_key", "user:profile", "user:inference"],
    defaultRedirectUri: "https://console.anthropic.com/oauth/code/callback",
  },
  codex: {
    driver: "codex",
    displayName: "OpenAI Codex",
    authorizationUrl: "https://auth.openai.com/oauth/authorize",
    tokenUrl: "https://auth.openai.com/oauth/token",
    clientId: "app_EMoamEEZ73f0CkXaXp7hrann",
    scopes: ["openid", "profile", "email", "offline_access"],
    defaultRedirectUri: "http://localhost:1455/auth/callback",
  },
};

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

export async function generatePkcePair(): Promise<{
  readonly codeVerifier: string;
  readonly codeChallenge: string;
}> {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  const codeVerifier = base64UrlEncode(bytes);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(codeVerifier));
  const codeChallenge = base64UrlEncode(new Uint8Array(digest));
  return { codeVerifier, codeChallenge };
}

export function buildHarnessAuthorizeUrl(params: {
  readonly driver: PkceHarnessDriver;
  readonly state: string;
  readonly codeChallenge: string;
  readonly redirectUri?: string;
}): string {
  const cfg = HARNESS_OAUTH_CONFIGS[params.driver];
  const url = new URL(cfg.authorizationUrl);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", cfg.clientId);
  url.searchParams.set("redirect_uri", params.redirectUri ?? cfg.defaultRedirectUri);
  url.searchParams.set("scope", cfg.scopes.join(" "));
  url.searchParams.set("state", params.state);
  url.searchParams.set("code_challenge", params.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  if (params.driver === "claudeAgent") {
    url.searchParams.set("code", "true");
  }
  return url.toString();
}

function decodeJwtPayload(jwt?: string | null): Record<string, unknown> | null {
  if (!jwt) return null;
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

export async function exchangeHarnessOAuthCode(params: {
  readonly driver: PkceHarnessDriver;
  readonly code: string;
  readonly codeVerifier: string;
  readonly redirectUri?: string;
  readonly state?: string;
}): Promise<HarnessOAuthToken> {
  const cfg = HARNESS_OAUTH_CONFIGS[params.driver];
  let cleanCode = params.code.trim();
  if (cleanCode.startsWith("http://") || cleanCode.startsWith("https://")) {
    try {
      const parsed = new URL(cleanCode);
      cleanCode = parsed.searchParams.get("code") ?? cleanCode;
    } catch {
      // fall through
    }
  }
  cleanCode = (cleanCode.split("#")[0] ?? cleanCode).trim();

  const isJson = params.driver === "claudeAgent";
  const payload: Record<string, string> = {
    grant_type: "authorization_code",
    client_id: cfg.clientId,
    code: cleanCode,
    code_verifier: params.codeVerifier,
    redirect_uri: params.redirectUri ?? cfg.defaultRedirectUri,
  };
  if (params.state && params.driver === "claudeAgent") {
    payload.state = params.state;
  }

  const res = await fetch(cfg.tokenUrl, {
    method: "POST",
    headers: {
      "Content-Type": isJson ? "application/json" : "application/x-www-form-urlencoded",
    },
    body: isJson ? JSON.stringify(payload) : new URLSearchParams(payload).toString(),
  });
  if (!res.ok) {
    throw new Error(`OAuth token exchange failed (${res.status}): ${await res.text()}`);
  }

  const data = (await res.json()) as {
    access_token: string;
    refresh_token?: string;
    id_token?: string;
    expires_in?: number;
    account?: { email_address?: string };
  };
  const claims = decodeJwtPayload(data.id_token ?? data.access_token);
  const openAiAuth = claims?.["https://api.openai.com/auth"] as
    | { chatgpt_account_id?: string }
    | undefined;
  const emailFromJwt = typeof claims?.email === "string" ? claims.email : null;

  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token ?? null,
    idToken: data.id_token ?? null,
    accountId: openAiAuth?.chatgpt_account_id ?? null,
    ...(data.expires_in ? { expiresAt: Date.now() + data.expires_in * 1000 } : {}),
    accountLabel: data.account?.email_address ?? emailFromJwt,
  };
}

export async function refreshHarnessOAuthToken(params: {
  readonly driver: PkceHarnessDriver;
  readonly refreshToken: string;
}): Promise<HarnessOAuthToken> {
  const cfg = HARNESS_OAUTH_CONFIGS[params.driver];
  const isJson = params.driver === "claudeAgent";
  const payload = {
    grant_type: "refresh_token",
    client_id: cfg.clientId,
    refresh_token: params.refreshToken,
  };
  const res = await fetch(cfg.tokenUrl, {
    method: "POST",
    headers: {
      "Content-Type": isJson ? "application/json" : "application/x-www-form-urlencoded",
    },
    body: isJson ? JSON.stringify(payload) : new URLSearchParams(payload).toString(),
  });
  if (!res.ok) {
    throw new Error(`OAuth token refresh failed (${res.status}): ${await res.text()}`);
  }

  const data = (await res.json()) as {
    access_token: string;
    refresh_token?: string;
    id_token?: string;
    expires_in?: number;
  };
  const claims = decodeJwtPayload(data.id_token ?? data.access_token);
  const openAiAuth = claims?.["https://api.openai.com/auth"] as
    | { chatgpt_account_id?: string }
    | undefined;
  const emailFromJwt = typeof claims?.email === "string" ? claims.email : null;

  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token ?? params.refreshToken,
    idToken: data.id_token ?? null,
    accountId: openAiAuth?.chatgpt_account_id ?? null,
    ...(data.expires_in ? { expiresAt: Date.now() + data.expires_in * 1000 } : {}),
    accountLabel: emailFromJwt,
  };
}

export interface CodexDeviceAuthChallenge {
  readonly deviceAuthId: string;
  readonly userCode: string;
  readonly verificationUri: string;
  readonly intervalSeconds: number;
  readonly expiresAt: number;
}

const CODEX_DEVICE_CALLBACK_URI = "https://auth.openai.com/deviceauth/callback";

export async function startCodexDeviceAuth(): Promise<CodexDeviceAuthChallenge> {
  const cfg = HARNESS_OAUTH_CONFIGS.codex;
  const res = await fetch("https://auth.openai.com/api/accounts/deviceauth/usercode", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_id: cfg.clientId }),
  });
  if (!res.ok) {
    throw new Error(`OpenAI device auth start failed (${res.status}): ${await res.text()}`);
  }
  const data = (await res.json()) as {
    device_auth_id?: string;
    user_code?: string;
    interval?: string | number;
    expires_at?: string;
  };
  if (!data.device_auth_id || !data.user_code) {
    throw new Error("OpenAI device auth response missing device_auth_id or user_code");
  }
  const parsedExp = data.expires_at ? Date.parse(data.expires_at) : Number.NaN;
  return {
    deviceAuthId: data.device_auth_id,
    userCode: data.user_code,
    verificationUri: "https://auth.openai.com/codex/device",
    intervalSeconds: Math.max(3, Number(data.interval ?? 5) || 5),
    expiresAt: Number.isFinite(parsedExp) ? parsedExp : Date.now() + 15 * 60 * 1000,
  };
}

export async function pollCodexDeviceAuth(params: {
  readonly deviceAuthId: string;
  readonly userCode: string;
}): Promise<
  | { readonly status: "pending" }
  | { readonly status: "authorized"; readonly token: HarnessOAuthToken }
> {
  const res = await fetch("https://auth.openai.com/api/accounts/deviceauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      device_auth_id: params.deviceAuthId,
      user_code: params.userCode,
    }),
  });
  if (res.status === 403 || res.status === 404) {
    return { status: "pending" };
  }
  if (!res.ok) {
    throw new Error(`OpenAI device auth poll failed (${res.status}): ${await res.text()}`);
  }
  const data = (await res.json()) as {
    authorization_code?: string;
    code_verifier?: string;
  };
  if (!data.authorization_code || !data.code_verifier) {
    return { status: "pending" };
  }
  const token = await exchangeHarnessOAuthCode({
    driver: "codex",
    code: data.authorization_code,
    codeVerifier: data.code_verifier,
    redirectUri: CODEX_DEVICE_CALLBACK_URI,
  });
  return { status: "authorized", token };
}
