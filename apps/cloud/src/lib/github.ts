export const HOTBED_GITHUB_CLIENT_ID = "Ov23li2OfqK7WCZDH6qU";
export const HOTBED_GITHUB_DEFAULT_SCOPES = [
  "repo",
  "read:org",
  "read:user",
  "user:email",
] as const;
export const GITHUB_OAUTH_REFRESH_LEAD_MS = 5 * 60_000;
export const GITHUB_TOKEN_LEASE_TTL_MS = 15 * 60_000;
export const GIT_HTTPS_USERNAME = "x-access-token";

export interface GitHubDeviceCodeChallenge {
  readonly deviceCode: string;
  readonly userCode: string;
  readonly verificationUri: string;
  readonly expiresIn: number;
  readonly interval: number;
}

export interface GitHubOAuthTokenResult {
  readonly status: "authorized" | "authorization_pending" | "slow_down" | "expired" | "error";
  readonly accessToken?: string;
  readonly refreshToken?: string | null;
  readonly expiresIn?: number;
  readonly refreshTokenExpiresIn?: number;
  readonly error?: string;
}

export interface GitHubUserProfile {
  readonly id: number;
  readonly login: string;
  readonly name: string | null;
  readonly email: string | null;
  readonly avatarUrl: string | null;
}

export interface GitHubRepoSummary {
  readonly id: number;
  readonly fullName: string;
  readonly name: string;
  readonly owner: string;
  readonly defaultBranch: string;
  readonly isPrivate: boolean;
  readonly htmlUrl: string;
  readonly cloneUrl: string;
  readonly description: string | null;
}

export function resolveGitHubClientId(configured?: string): string {
  return configured?.trim() || HOTBED_GITHUB_CLIENT_ID;
}

export async function startGitHubDeviceFlow(
  clientId: string,
  scopes: ReadonlyArray<string> = HOTBED_GITHUB_DEFAULT_SCOPES,
): Promise<GitHubDeviceCodeChallenge> {
  const form = new URLSearchParams({ client_id: clientId });
  if (scopes.length > 0) {
    form.set("scope", scopes.join(" "));
  }
  const res = await fetch("https://github.com/login/device/code", {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": "dockyard7",
    },
    body: form.toString(),
  });
  const data = (await res.json()) as {
    device_code?: string;
    user_code?: string;
    verification_uri?: string;
    expires_in?: number;
    interval?: number;
    error?: string;
    error_description?: string;
  };
  if (!res.ok || data.error || !data.device_code || !data.user_code) {
    throw new Error(
      `GitHub device flow start failed: ${data.error_description || data.error || `HTTP ${res.status}`}`,
    );
  }
  return {
    deviceCode: data.device_code,
    userCode: data.user_code,
    verificationUri: data.verification_uri ?? "https://github.com/login/device",
    expiresIn: data.expires_in ?? 900,
    interval: data.interval ?? 5,
  };
}

export async function pollGitHubDeviceToken(
  clientId: string,
  deviceCode: string,
): Promise<GitHubOAuthTokenResult> {
  const form = new URLSearchParams({
    client_id: clientId,
    device_code: deviceCode,
    grant_type: "urn:ietf:params:oauth:grant-type:device_code",
  });
  const res = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": "dockyard7",
    },
    body: form.toString(),
  });
  const data = (await res.json()) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    refresh_token_expires_in?: number;
    error?: string;
    error_description?: string;
  };

  if (data.access_token) {
    return {
      status: "authorized",
      accessToken: data.access_token,
      refreshToken: data.refresh_token ?? null,
      ...(data.expires_in !== undefined ? { expiresIn: data.expires_in } : {}),
      ...(data.refresh_token_expires_in !== undefined
        ? { refreshTokenExpiresIn: data.refresh_token_expires_in }
        : {}),
    };
  }
  if (data.error === "authorization_pending") {
    return { status: "authorization_pending" };
  }
  if (data.error === "slow_down") {
    return { status: "slow_down" };
  }
  if (data.error === "expired_token" || data.error === "access_denied") {
    return { status: "expired", error: data.error_description || data.error };
  }
  return {
    status: "error",
    error: data.error_description || data.error || `HTTP ${res.status}`,
  };
}

export async function refreshGitHubOAuthToken(
  clientId: string,
  refreshToken: string,
  clientSecret?: string,
): Promise<{
  readonly accessToken: string;
  readonly refreshToken: string | null;
  readonly expiresAt: number;
  readonly refreshExpiresAt: number;
}> {
  const form = new URLSearchParams({
    client_id: clientId,
    grant_type: "refresh_token",
    refresh_token: refreshToken,
  });
  if (clientSecret) {
    form.set("client_secret", clientSecret);
  }
  const res = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": "dockyard7",
    },
    body: form.toString(),
  });
  const data = (await res.json()) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    refresh_token_expires_in?: number;
    error?: string;
    error_description?: string;
  };
  if (!res.ok || data.error || !data.access_token) {
    throw new Error(
      `GitHub token refresh failed: ${data.error_description || data.error || `HTTP ${res.status}`}`,
    );
  }
  const now = Date.now();
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token ?? refreshToken,
    expiresAt: data.expires_in ? now + data.expires_in * 1000 : 0,
    refreshExpiresAt: data.refresh_token_expires_in
      ? now + data.refresh_token_expires_in * 1000
      : 0,
  };
}

export async function fetchGitHubUser(accessToken: string): Promise<GitHubUserProfile> {
  const res = await fetch("https://api.github.com/user", {
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${accessToken}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "dockyard7",
    },
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch GitHub user profile: HTTP ${res.status}`);
  }
  const data = (await res.json()) as {
    id: number;
    login: string;
    name?: string | null;
    email?: string | null;
    avatar_url?: string | null;
  };
  return {
    id: data.id,
    login: data.login,
    name: data.name ?? null,
    email: data.email ?? null,
    avatarUrl: data.avatar_url ?? null,
  };
}

export async function listGitHubUserRepos(
  accessToken: string,
  perPage = 100,
): Promise<Array<GitHubRepoSummary>> {
  const res = await fetch(
    `https://api.github.com/user/repos?sort=updated&per_page=${perPage}&affiliation=owner,collaborator,organization_member`,
    {
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${accessToken}`,
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "dockyard7",
      },
    },
  );
  if (!res.ok) {
    throw new Error(`Failed to list GitHub repos: HTTP ${res.status}`);
  }
  const items = (await res.json()) as Array<{
    id: number;
    full_name: string;
    name: string;
    owner?: { login?: string };
    default_branch?: string;
    private?: boolean;
    html_url?: string;
    clone_url?: string;
    description?: string | null;
  }>;
  return items.map((item) => ({
    id: item.id,
    fullName: item.full_name,
    name: item.name,
    owner: item.owner?.login ?? item.full_name.split("/")[0] ?? "",
    defaultBranch: item.default_branch ?? "main",
    isPrivate: Boolean(item.private),
    htmlUrl: item.html_url ?? `https://github.com/${item.full_name}`,
    cloneUrl: item.clone_url ?? `https://github.com/${item.full_name}.git`,
    description: item.description ?? null,
  }));
}

export function normalizeRepoFullName(raw: string): string | null {
  let s = raw.trim();
  s = s.replace(/^https?:\/\/github\.com\//i, "");
  s = s.replace(/^git@github\.com:/i, "");
  s = s.replace(/^\/+|\/+$/g, "");
  if (s.endsWith(".git")) s = s.slice(0, -4);
  const parts = s.split("/");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  if (!/^[A-Za-z0-9_.-]+$/.test(parts[0]) || !/^[A-Za-z0-9_.-]+$/.test(parts[1])) {
    return null;
  }
  return `${parts[0]}/${parts[1]}`;
}

export function workspaceRootForRepo(repoFullName: string): string {
  return `/workspace/${repoFullName.replaceAll("/", "__")}`;
}
