export const HOTBED_GITHUB_CLIENT_ID = "Ov23liOPPdhyrNeJiWyP";
export const GITHUB_OAUTH_REFRESH_LEAD_MS = 5 * 60_000;
export const GITHUB_TOKEN_LEASE_TTL_MS = 15 * 60_000;
export const GIT_HTTPS_USERNAME = "x-access-token";

export function resolveGitHubClientId(configured?: string): string {
  return configured?.trim() || HOTBED_GITHUB_CLIENT_ID;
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

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function normalizeRepoFullName(raw: string, forgeHost = "github.com"): string | null {
  const host =
    forgeHost
      .trim()
      .replace(/^https?:\/\//i, "")
      .replace(/\/+$/g, "")
      .toLowerCase() || "github.com";
  const hostRe = escapeRegExp(host);

  let s = raw.trim();
  s = s.replace(new RegExp(`^https?:\\/\\/${hostRe}\\/`, "i"), "");
  s = s.replace(new RegExp(`^git@${hostRe}:`, "i"), "");
  s = s.replace(new RegExp(`^${hostRe}\\/`, "i"), "");
  s = s.replace(/^\/+|\/+$/g, "");
  if (s.endsWith(".git")) s = s.slice(0, -4);
  if (!s) return null;

  const parts = s.split("/");
  const isGitHub = host === "github.com";
  if (isGitHub ? parts.length !== 2 : parts.length < 2) return null;
  for (const part of parts) {
    if (!part || part === "." || part === ".." || part.includes("..")) return null;
    if (!/^[A-Za-z0-9_.-]+$/.test(part)) return null;
  }
  return parts.join("/");
}

export function workspaceRootForRepo(repoFullName: string): string {
  return `/workspace/${repoFullName.replaceAll("/", "__")}`;
}
