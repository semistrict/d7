/**
 * Pure URL and origin security policy for Thin Electron Cloud Shell mode.
 * Kept free of Node and Effect runtime imports so sandboxed preload scripts can share it directly.
 */

export const DEFAULT_CLOUD_SHELL_ORIGIN = "https://d7.semistrict.com";

export interface DesktopBridgeOriginOptions {
  readonly isDevelopment: boolean;
  readonly cloudShellOrigin: string | null;
}

export interface CloudShellNavigationOptions extends DesktopBridgeOriginOptions {
  readonly allowedOAuthHosts?: ReadonlyArray<string> | undefined;
}

const SINGLE_DNS_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const IPV4_LITERAL_PATTERN = /^\d{1,3}(?:\.\d{1,3}){3}$/;

const BUILTIN_OAUTH_HOST_PREFIXES: Readonly<Record<string, ReadonlyArray<string>>> = {
  "github.com": ["/login", "/session", "/sessions"],
  "gitlab.com": ["/oauth", "/users/sign_in"],
};

const CUSTOM_FORGE_OAUTH_PREFIXES: ReadonlyArray<string> = [
  "/login",
  "/session",
  "/sessions",
  "/oauth",
  "/users/sign_in",
  "/user/oauth",
];

function isLocalDevHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "localhost" || lower === "127.0.0.1" || lower === "[::1]";
}

function isIpAddressHostname(hostname: string): boolean {
  return hostname.startsWith("[") || hostname.includes(":") || IPV4_LITERAL_PATTERN.test(hostname);
}

function parseUrlSafe(raw: string): URL | null {
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

function parseStrictCloudOriginUrl(raw: string): URL | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  const parsed = parseUrlSafe(trimmed);
  if (parsed === null) return null;
  if (parsed.username !== "" || parsed.password !== "") return null;
  if (parsed.hostname === "") return null;
  if (parsed.protocol === "https:") return parsed;
  if (parsed.protocol === "http:" && isLocalDevHostname(parsed.hostname)) return parsed;
  return null;
}

/**
 * Parses and normalizes a Cloud Shell origin override.
 * Defaults to `https://d7.semistrict.com` when omitted or blank; allows `https://` origins
 * and `http://localhost` / `http://127.0.0.1` for local development. Returns `null` on invalid input.
 */
export function parseCloudShellOrigin(raw?: string | null): string | null {
  if (raw === undefined || raw === null || raw.trim() === "") {
    return DEFAULT_CLOUD_SHELL_ORIGIN;
  }
  const parsed = parseStrictCloudOriginUrl(raw);
  return parsed === null ? null : parsed.origin;
}

function matchesCloudShellHost(candidateHost: string, baseHost: string): boolean {
  const candidate = candidateHost.toLowerCase();
  const base = baseHost.toLowerCase();
  if (candidate === base) return true;
  if (isIpAddressHostname(base)) return false;

  const suffix = `.${base}`;
  if (!candidate.endsWith(suffix)) return false;
  const subdomain = candidate.slice(0, -suffix.length);
  return SINGLE_DNS_LABEL_PATTERN.test(subdomain);
}

function matchesCloudShellOrigin(url: URL, cloudShellOrigin: string | null): boolean {
  if (cloudShellOrigin === null) return false;
  const base = parseStrictCloudOriginUrl(cloudShellOrigin);
  if (base === null) return false;
  if (url.protocol !== base.protocol) return false;
  if (url.port !== base.port) return false;
  return matchesCloudShellHost(url.hostname, base.hostname);
}

/**
 * Determines whether a main-window top-frame URL is permitted to receive `window.desktopBridge`
 * and call privileged desktop IPC channels. Fails closed on third-party origins (including OAuth
 * redirects), protocol downgrades, port mismatches, nested subdomains, and spoofed hostnames.
 */
export function isAllowedDesktopBridgeOrigin(
  frameUrl: string,
  options: DesktopBridgeOriginOptions,
): boolean {
  const url = parseUrlSafe(frameUrl);
  if (url === null) return false;
  if (url.username !== "" || url.password !== "") return false;

  if (url.protocol === "dockyard7:" && url.host === "app") {
    return true;
  }
  if (options.isDevelopment && url.protocol === "dockyard7-dev:" && url.host === "app") {
    return true;
  }

  return matchesCloudShellOrigin(url, options.cloudShellOrigin);
}

function matchesPathPrefix(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

function normalizeOAuthHostname(raw: string): string | null {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.length === 0) return null;
  if (trimmed.includes("/") || trimmed.includes("*") || trimmed.includes(":")) {
    const parsed = parseUrlSafe(trimmed);
    if (parsed === null || parsed.protocol !== "https:" || parsed.hostname === "") return null;
    return parsed.hostname.toLowerCase();
  }
  return trimmed;
}

/**
 * Determines whether the main Electron window may navigate directly to `navigationUrl` while
 * Cloud Shell mode is active. Allows the configured Cloud Shell origin, single-label org
 * subdomains, and OAuth login paths on supported Forge hosts; external links fall through to
 * `ElectronShell.openExternal`.
 */
export function isAllowedCloudShellNavigation(
  navigationUrl: string,
  options: CloudShellNavigationOptions,
): boolean {
  if (isAllowedDesktopBridgeOrigin(navigationUrl, options)) {
    return true;
  }
  if (options.cloudShellOrigin === null) {
    return false;
  }

  const url = parseUrlSafe(navigationUrl);
  if (url === null) return false;
  if (url.username !== "" || url.password !== "") return false;
  if (url.protocol !== "https:") return false;

  const hostname = url.hostname.toLowerCase();
  const builtinPrefixes = BUILTIN_OAUTH_HOST_PREFIXES[hostname];
  if (builtinPrefixes !== undefined) {
    return builtinPrefixes.some((prefix) => matchesPathPrefix(url.pathname, prefix));
  }

  if (options.allowedOAuthHosts !== undefined) {
    for (const rawHost of options.allowedOAuthHosts) {
      const normalized = normalizeOAuthHostname(rawHost);
      if (normalized !== null && normalized === hostname) {
        return CUSTOM_FORGE_OAUTH_PREFIXES.some((prefix) =>
          matchesPathPrefix(url.pathname, prefix),
        );
      }
    }
  }

  return false;
}
