import type { AppEnv } from "../env.ts";
import {
  BouncerClient,
  type BouncerClientConfig,
  DEFAULT_BOUNCER_ISSUER,
  WELL_KNOWN_BOUNCER_PATH,
} from "@bouncer/client";
import { parseRequestOrgHost } from "./org-host.ts";

export const DOCKYARD_BOUNCER_DEFAULT_ROLE = "member";

export const DOCKYARD_BOUNCER_ROLES: Record<string, string[]> = {
  admin: [
    "org:manage",
    "org:members:manage",
    "org:roles:manage",
    "projects:manage",
    "threads:read",
    "threads:share",
    "threads:write",
  ],
  developer: ["projects:manage", "threads:read", "threads:share", "threads:write"],
  member: ["threads:read", "threads:share", "threads:write"],
  viewer: ["threads:read"],
};

export const DOCKYARD_BOUNCER_PERMISSIONS = [
  "org:manage",
  "org:members:manage",
  "org:roles:manage",
  "projects:manage",
  "threads:read",
  "threads:share",
  "threads:write",
] as const;

export type DockyardPermission = (typeof DOCKYARD_BOUNCER_PERMISSIONS)[number] | (string & {});

export function parseBouncerAdmins(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(/[,\n]/)
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry.length > 0 && entry.includes("@"));
}

export function isBouncerWaitlistEnabled(env: Pick<AppEnv, "BOUNCER_WAITLIST">): boolean {
  const raw = (env.BOUNCER_WAITLIST ?? "").trim().toLowerCase();
  return raw === "true" || raw === "1" || raw === "yes";
}

export function resolveBouncerIssuer(env: Pick<AppEnv, "BOUNCER_ISSUER">): string {
  const configured = env.BOUNCER_ISSUER?.trim();
  return configured ? configured.replace(/\/+$/, "") : DEFAULT_BOUNCER_ISSUER;
}

/**
 * Resolves Dockyard 7's canonical Bouncer OIDC `client_id` / `origin`.
 * Always uses the apex origin (never an org subdomain) so pairwise `sub` values
 * and Organizations share a single unified Bouncer app namespace across `*.d7.semistrict.com`.
 */
export function resolveBouncerOrigin(
  url: URL,
  env: Pick<AppEnv, "BOUNCER_ORIGIN" | "BASE_DOMAIN">,
): string {
  const configured = env.BOUNCER_ORIGIN?.trim();
  if (configured) {
    return new URL(configured).origin;
  }
  const hostInfo = parseRequestOrgHost(url, env);
  // Hosts that are neither the apex nor an org (reserved or multi-label subdomains) never become
  // an origin of their own: they would publish bouncer.json as a second app with Dockyard's key.
  return hostInfo.kind === "other" ? `https://${hostInfo.baseDomain}` : hostInfo.baseOrigin;
}

export type DockyardBouncerEnv = Pick<
  AppEnv,
  | "BOUNCER_ISSUER"
  | "BOUNCER_WAITLIST"
  | "BOUNCER_ADMINS"
  | "BOUNCER_ORIGIN_SEED"
  | "BOUNCER_ORIGIN"
  | "APP_DISPLAY_NAME"
  | "BASE_DOMAIN"
>;

/** The SDK's sign-in, session, and logout routes. `/api/auth/*` belongs to T3 Code's own auth API. */
export const BOUNCER_ROUTES_PATH = "/api/bouncer";

/**
 * Dockyard 7's Bouncer client for a request: always the apex origin, whose session cookie every
 * org subdomain shares. The SDK seals this policy into `/.well-known/bouncer.json` and derives
 * the origin key and session keys from the seed, so the seed is required.
 */
export function createDockyardBouncerClient(
  url: URL,
  env: DockyardBouncerEnv,
  overrides?: Pick<BouncerClientConfig, "fetch" | "cache">,
): BouncerClient {
  const origin = resolveBouncerOrigin(url, env);
  const seed = env.BOUNCER_ORIGIN_SEED?.trim();
  if (!seed) {
    throw new Error("BOUNCER_ORIGIN_SEED is not configured.");
  }
  const name = env.APP_DISPLAY_NAME?.trim();
  const apex = new URL(origin);
  return new BouncerClient({
    origin,
    originKey: { seed },
    issuer: resolveBouncerIssuer(env),
    ...(name ? { name } : {}),
    waitlist: isBouncerWaitlistEnabled(env),
    admins: parseBouncerAdmins(env.BOUNCER_ADMINS),
    orgs: true,
    // Orgs are created on Dockyard's onboarding page, never per work email domain by Bouncer.
    autoDomainOrgs: false,
    defaultRole: DOCKYARD_BOUNCER_DEFAULT_ROLE,
    multipleRoles: true,
    roles: DOCKYARD_BOUNCER_ROLES,
    requestUsername: true,
    offlineAccess: true,
    web: {
      basePath: BOUNCER_ROUTES_PATH,
      // Local dev runs on one http host; https deployments share the session with org subdomains.
      ...(apex.protocol === "https:" ? { cookieDomain: apex.hostname } : {}),
    },
    ...overrides,
  });
}

/**
 * Serves `/.well-known/bouncer.json` (apex origin only) and the SDK routes under
 * `BOUNCER_ROUTES_PATH`; `null` for anything else, without touching the seed.
 */
export async function serveBouncerRoutes(
  request: Request,
  env: DockyardBouncerEnv,
  overrides?: Pick<BouncerClientConfig, "fetch" | "cache">,
): Promise<Response | null> {
  const url = new URL(request.url);
  const isWellKnown = url.pathname === WELL_KNOWN_BOUNCER_PATH;
  if (!isWellKnown && !url.pathname.startsWith(`${BOUNCER_ROUTES_PATH}/`)) return null;
  if (isWellKnown && url.origin !== resolveBouncerOrigin(url, env)) {
    return Response.json({ error: "Not found." }, { status: 404 });
  }
  return createDockyardBouncerClient(url, env, overrides).handleRequest(request);
}

interface DockyardOrgRoles {
  readonly role: string;
  readonly roles?: ReadonlyArray<string>;
  readonly permissions?: ReadonlyArray<string>;
}

/**
 * Org admin in the active org, from its org role and permissions only. Bouncer's `isAdmin` is
 * app-level (`app_role`) and must not grant org rights.
 */
export function isDockyardOrgAdmin(member: DockyardOrgRoles): boolean {
  return (
    member.role === "admin" ||
    Boolean(member.roles?.includes("admin")) ||
    Boolean(member.permissions?.includes("org:manage"))
  );
}

export function hasDockyardPermission(
  member: DockyardOrgRoles,
  permission: DockyardPermission,
): boolean {
  return isDockyardOrgAdmin(member) || Boolean(member.permissions?.includes(permission));
}

/**
 * Privacy-first user label derived from a pairwise Bouncer `sub` (`usr_...`) when no
 * external handle (such as an optionally linked GitHub account) is connected.
 */
export function formatPairwiseUserLabel(sub: string): string {
  const clean = sub.trim();
  if (!clean) return "user";
  const body = clean.startsWith("usr_") ? clean.slice(4) : clean;
  return `usr_${body.slice(0, 8)}`;
}

/** True when `value` is merely a synthetic pairwise `usr_...` placeholder rather than a real name. */
export function isPairwiseUserLabel(
  value: string | null | undefined,
  userId: string | null | undefined,
): boolean {
  const trimmed = value?.trim();
  const cleanSub = userId?.trim();
  if (!trimmed || !cleanSub) return false;
  if (trimmed === cleanSub) return true;
  if (trimmed === formatPairwiseUserLabel(cleanSub)) return true;
  const body = cleanSub.startsWith("usr_") ? cleanSub.slice(4) : cleanSub;
  return trimmed === `usr_${body.slice(0, 10)}`;
}
