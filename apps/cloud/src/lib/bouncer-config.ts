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
  return hostInfo.baseOrigin;
}

type DockyardBouncerEnv = Pick<
  AppEnv,
  | "BOUNCER_ISSUER"
  | "BOUNCER_WAITLIST"
  | "BOUNCER_ADMINS"
  | "BOUNCER_ORIGIN_SEED"
  | "APP_DISPLAY_NAME"
>;

/**
 * Dockyard 7's Bouncer client. The SDK seals this policy into `/.well-known/bouncer.json` and
 * signs every token request with the origin key, so the seed is required.
 */
export function createDockyardBouncerClient(params: {
  readonly origin: string;
  readonly env: DockyardBouncerEnv;
  readonly overrides?: Pick<BouncerClientConfig, "fetch" | "cache"> | undefined;
}): BouncerClient {
  const origin = new URL(params.origin).origin;
  const seed = params.env.BOUNCER_ORIGIN_SEED?.trim();
  if (!seed) {
    throw new Error("BOUNCER_ORIGIN_SEED is not configured.");
  }
  const name = params.env.APP_DISPLAY_NAME?.trim();
  return new BouncerClient({
    origin,
    originKey: { seed },
    redirectUri: `${origin}/api/auth/callback`,
    issuer: resolveBouncerIssuer(params.env),
    ...(name ? { name } : {}),
    waitlist: isBouncerWaitlistEnabled(params.env),
    admins: parseBouncerAdmins(params.env.BOUNCER_ADMINS),
    orgs: true,
    defaultRole: DOCKYARD_BOUNCER_DEFAULT_ROLE,
    multipleRoles: true,
    roles: DOCKYARD_BOUNCER_ROLES,
    offlineAccess: true,
    ...params.overrides,
  });
}

/** Serves `/.well-known/bouncer.json` on the apex origin only; `null` for any other path. */
export async function serveBouncerWellKnown(
  request: Request,
  env: DockyardBouncerEnv & Pick<AppEnv, "BOUNCER_ORIGIN" | "BASE_DOMAIN">,
  overrides?: Pick<BouncerClientConfig, "fetch" | "cache">,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== WELL_KNOWN_BOUNCER_PATH) return null;
  const origin = resolveBouncerOrigin(url, env);
  if (url.origin !== origin) {
    return Response.json({ error: "Not found." }, { status: 404 });
  }
  return createDockyardBouncerClient({ origin, env, overrides }).handleWellKnownRequest(request);
}

export function hasDockyardPermission(
  session: {
    readonly role: string;
    readonly roles?: ReadonlyArray<string>;
    readonly permissions?: ReadonlyArray<string>;
    readonly isAdmin?: boolean;
  },
  permission: DockyardPermission,
): boolean {
  if (session.isAdmin || session.role === "admin" || session.roles?.includes("admin")) {
    return true;
  }
  if (session.permissions?.includes("org:manage")) {
    return true;
  }
  return Boolean(session.permissions?.includes(permission));
}

export function isDockyardOrgAdmin(session: {
  readonly role: string;
  readonly roles?: ReadonlyArray<string>;
  readonly permissions?: ReadonlyArray<string>;
  readonly isAdmin?: boolean;
}): boolean {
  return (
    Boolean(session.isAdmin) ||
    session.role === "admin" ||
    Boolean(session.roles?.includes("admin")) ||
    Boolean(session.permissions?.includes("org:manage"))
  );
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
