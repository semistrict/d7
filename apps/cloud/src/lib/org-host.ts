import { orgRegistryStub, type AppEnv } from "../env.ts";
import type { OrgRecord } from "../durable-objects/org-registry-do.ts";

export const DEFAULT_BASE_DOMAIN = "d7.semistrict.com";

/**
 * RFC 1123 DNS label rule for Dockyard 7 org names:
 * lowercase ASCII letters, digits, and single internal hyphens, 1-40 chars.
 */
const ORG_DNS_NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;

export const RESERVED_ORG_SLUGS = new Set([
  "admin",
  "api",
  "app",
  "assets",
  "auth",
  "cdn",
  "d7",
  "dockyard",
  "localhost",
  "login",
  "mail",
  "mcp",
  "ns1",
  "ns2",
  "oauth",
  "preview",
  "smtp",
  "static",
  "status",
  "www",
]);

export function validateOrgDnsName(
  raw: string,
): { readonly ok: true; readonly slug: string } | { readonly ok: false; readonly error: string } {
  const value = raw.trim();
  if (!value) {
    return { ok: false, error: "Organization name is required." };
  }
  if (value !== value.toLowerCase()) {
    return {
      ok: false,
      error: "Organization name must be lowercase (a-z, 0-9, and hyphens only).",
    };
  }
  if (value.length > 40) {
    return { ok: false, error: "Organization name must be 40 characters or fewer." };
  }
  if (!ORG_DNS_NAME_RE.test(value) || value.includes("--") || value.startsWith("xn--")) {
    return {
      ok: false,
      error:
        "Organization name must be DNS-safe: lowercase letters, numbers, and single hyphens only (no spaces or underscores).",
    };
  }
  if (RESERVED_ORG_SLUGS.has(value)) {
    return { ok: false, error: `"${value}" is a reserved subdomain name.` };
  }
  return { ok: true, slug: value };
}

/**
 * Normalizes a GitHub login into a valid lowercase DNS label for an auto-created personal org.
 */
export function normalizePersonalOrgSlug(raw: string): string {
  let slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 34);
  if (!slug || slug.startsWith("xn--")) {
    slug = "user";
  }
  if (RESERVED_ORG_SLUGS.has(slug)) {
    slug = `${slug}-org`;
  }
  return slug;
}

export function randomDnsSuffix(length = 4): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let out = "";
  for (let i = 0; i < length; i++) {
    out += alphabet[bytes[i]! % alphabet.length]!;
  }
  return out;
}

export interface ParsedRequestOrgHost {
  readonly kind: "apex" | "org" | "other";
  readonly orgSlug: string | null;
  readonly baseDomain: string;
  readonly baseOrigin: string;
  /** Shared cookie Domain attribute (e.g. `.d7.semistrict.com`), or null for localhost/IPs. */
  readonly cookieDomain: string | null;
}

export function resolveBaseDomain(env: Pick<AppEnv, "BASE_DOMAIN">): string {
  const configured = env.BASE_DOMAIN?.trim().toLowerCase();
  return configured && configured.length > 0 ? configured : DEFAULT_BASE_DOMAIN;
}

export function parseRequestOrgHost(
  url: URL,
  env: Pick<AppEnv, "BASE_DOMAIN">,
): ParsedRequestOrgHost {
  const host = url.hostname.toLowerCase();
  const portSuffix = url.port ? `:${url.port}` : "";
  const baseDomain = resolveBaseDomain(env);

  const sharedCookieDomain = baseDomain.includes(".") ? `.${baseDomain}` : null;

  if (host === baseDomain) {
    return {
      kind: "apex",
      orgSlug: null,
      baseDomain,
      baseOrigin: `${url.protocol}//${baseDomain}${portSuffix}`,
      cookieDomain: sharedCookieDomain,
    };
  }

  const baseSuffix = `.${baseDomain}`;
  if (host.endsWith(baseSuffix)) {
    const sub = host.slice(0, -baseSuffix.length);
    if (sub.length > 0 && !sub.includes(".") && validateOrgDnsName(sub).ok) {
      return {
        kind: "org",
        orgSlug: sub,
        baseDomain,
        baseOrigin: `${url.protocol}//${baseDomain}${portSuffix}`,
        cookieDomain: sharedCookieDomain,
      };
    }
  }

  if (host === "localhost") {
    return {
      kind: "apex",
      orgSlug: null,
      baseDomain: "localhost",
      baseOrigin: `${url.protocol}//localhost${portSuffix}`,
      cookieDomain: null,
    };
  }

  if (host.endsWith(".localhost")) {
    const sub = host.slice(0, -".localhost".length);
    if (sub.length > 0 && !sub.includes(".") && validateOrgDnsName(sub).ok) {
      return {
        kind: "org",
        orgSlug: sub,
        baseDomain: "localhost",
        baseOrigin: `${url.protocol}//localhost${portSuffix}`,
        cookieDomain: null,
      };
    }
  }

  return {
    kind: "other",
    orgSlug: null,
    baseDomain,
    baseOrigin: url.origin,
    cookieDomain: null,
  };
}

export function resolveCanonicalOrigin(url: URL, env: Pick<AppEnv, "BASE_DOMAIN">): string {
  const hostInfo = parseRequestOrgHost(url, env);
  return hostInfo.kind === "other" ? `https://${hostInfo.baseDomain}` : hostInfo.baseOrigin;
}

export function buildOrgOrigin(
  url: URL,
  env: Pick<AppEnv, "BASE_DOMAIN">,
  orgSlug: string,
): string {
  const parsed = parseRequestOrgHost(url, env);
  const portSuffix = url.port ? `:${url.port}` : "";
  if (parsed.kind === "apex" || parsed.kind === "org") {
    return `${url.protocol}//${orgSlug}.${parsed.baseDomain}${portSuffix}`;
  }
  return url.origin;
}

interface CachedOrgEntry {
  readonly org: OrgRecord | null;
  readonly expiresAt: number;
}

const ORG_SLUG_CACHE_TTL_MS = 5 * 60 * 1000;
const ORG_SLUG_MISS_TTL_MS = 10 * 1000;
const orgSlugCache = new Map<string, CachedOrgEntry>();

export function primeOrgSlugCache(org: OrgRecord): void {
  orgSlugCache.set(org.slug.toLowerCase(), {
    org,
    expiresAt: Date.now() + ORG_SLUG_CACHE_TTL_MS,
  });
}

export function evictOrgSlugCache(slug: string): void {
  orgSlugCache.delete(slug.trim().toLowerCase());
}

export async function resolveOrgBySlug(env: AppEnv, slug: string): Promise<OrgRecord | null> {
  const key = slug.trim().toLowerCase();
  const now = Date.now();
  const cached = orgSlugCache.get(key);
  if (cached && cached.expiresAt > now) {
    return cached.org;
  }
  const org = await orgRegistryStub(env).getOrgBySlug(key);
  orgSlugCache.set(key, {
    org,
    expiresAt: now + (org ? ORG_SLUG_CACHE_TTL_MS : ORG_SLUG_MISS_TTL_MS),
  });
  return org;
}
