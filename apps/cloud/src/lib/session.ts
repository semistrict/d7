import type { AuthEnvironmentScope, ServerAuthSessionMethod } from "@t3tools/contracts/auth";
import { verifyDpopProof, type DpopVerificationResult } from "@t3tools/shared/dpop";
import type { OrgRecord } from "../durable-objects/org-registry-do.ts";
import { orgStub, userProfileStub, type AppEnv } from "../env.ts";
import { decryptJson, encryptJson } from "./crypto.ts";
import { isDockyardOrgAdmin } from "./permissions.ts";

export const SESSION_COOKIE_NAME = "dockyard7_session";
export const OAUTH_STATE_COOKIE_NAME = "dockyard7_oauth_state";
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

export interface OAuthStatePayload {
  readonly state: string;
  readonly codeVerifier: string;
  readonly returnTo: string;
  readonly requestedOrgSlug: string | null;
  readonly expiresAt: number;
}

export interface CloudSession {
  readonly sessionId: string;
  /** Canonical Forge user ID (`gh:<id>`, `gl:<id>`, or `gt:<id>`), or `usr_dev_*` in local dev quick-login. */
  readonly userId: string;
  /** Canonical Forge organization ID (`gh_org_<id>`, `gh_user_<id>`, `gl_group_<id>`, `gl_user_<id>`, `gt_org_<id>`, `gt_user_<id>`, or `org_dev_*`). */
  readonly orgId: string;
  readonly orgSlug: string;
  readonly orgName: string;
  /** Primary org role ("admin", "member", or "viewer"). */
  readonly role: string;
  /** Assigned org roles. */
  readonly roles: ReadonlyArray<string>;
  /** Flattened permission slugs resolved from `roles`. */
  readonly permissions: ReadonlyArray<string>;
  readonly isAdmin: boolean;
  /** Forge login handle (e.g. GitHub username). */
  readonly githubLogin: string;
  readonly displayName: string;
  readonly avatarUrl: string | null;
  readonly email: string | null;
  readonly authProvider?: "github" | "gitlab" | "gitea" | "dev";
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly sessionMethod?: ServerAuthSessionMethod | "machine-proxy";
  readonly scopes?: ReadonlyArray<AuthEnvironmentScope>;
  /** Runtime-only: orgId sealed inside the incoming browser cookie before host-org binding. */
  readonly cookieOrgId?: string;
  /** Runtime-only: actions that a machine's call must not take here, as they may belong elsewhere. */
  readonly misplacedActions?: ReadonlyArray<string>;
}

export function parseCookies(cookieHeader: string | null): Record<string, string> {
  if (!cookieHeader) return {};
  const result: Record<string, string> = {};
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const rawValue = part.slice(idx + 1).trim();
    try {
      result[key] = decodeURIComponent(rawValue);
    } catch {
      result[key] = rawValue;
    }
  }
  return result;
}

export function isSecureRequest(request: Request): boolean {
  return new URL(request.url).protocol === "https:";
}

function serializeCookie(
  name: string,
  value: string,
  options: {
    readonly maxAgeSeconds: number;
    readonly secure: boolean;
    readonly domain?: string | null;
  },
): string {
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${options.maxAgeSeconds}`,
  ];
  if (options.domain) parts.push(`Domain=${options.domain}`);
  if (options.secure) parts.push("Secure");
  return parts.join("; ");
}

function normalizeLegacySessionFields(
  session: Omit<CloudSession, "issuedAt" | "expiresAt" | "roles" | "permissions" | "isAdmin"> & {
    readonly roles?: ReadonlyArray<string>;
    readonly permissions?: ReadonlyArray<string>;
    readonly issuedAt?: number;
    readonly expiresAt?: number;
  },
): CloudSession {
  const now = Date.now();
  const role = session.role || "member";
  const roles = session.roles && session.roles.length > 0 ? session.roles : [role];
  const permissions = session.permissions ?? [];
  return {
    ...session,
    role,
    roles,
    permissions,
    isAdmin: isDockyardOrgAdmin({ role, roles, permissions }),
    issuedAt: session.issuedAt ?? now,
    expiresAt: session.expiresAt ?? now + SESSION_TTL_MS,
  };
}

export async function sealSessionCookie(
  env: AppEnv,
  session: Omit<CloudSession, "issuedAt" | "expiresAt" | "roles" | "permissions" | "isAdmin"> & {
    readonly roles?: ReadonlyArray<string>;
    readonly permissions?: ReadonlyArray<string>;
    readonly issuedAt?: number;
    readonly expiresAt?: number;
  },
  secure: boolean,
  cookieDomain?: string | null,
): Promise<{ readonly cookie: string; readonly session: CloudSession }> {
  const { cookieOrgId: _cookieOrgId, ...sealable } = session;
  const full = normalizeLegacySessionFields(sealable);
  const sealed = await encryptJson(env.SESSION_SECRET, "dockyard7-session", full);
  return {
    cookie: serializeCookie(SESSION_COOKIE_NAME, sealed, {
      maxAgeSeconds: Math.floor(SESSION_TTL_MS / 1000),
      secure,
      domain: cookieDomain ?? null,
    }),
    session: full,
  };
}

export function clearSessionCookies(secure: boolean, cookieDomain?: string | null): string[] {
  const out = [serializeCookie(SESSION_COOKIE_NAME, "", { maxAgeSeconds: 0, secure })];
  if (cookieDomain) {
    out.push(
      serializeCookie(SESSION_COOKIE_NAME, "", {
        maxAgeSeconds: 0,
        secure,
        domain: cookieDomain,
      }),
    );
  }
  return out;
}

export async function sealOAuthStateCookie(
  env: Pick<AppEnv, "SESSION_SECRET">,
  payload: Omit<OAuthStatePayload, "expiresAt"> & { readonly expiresAt?: number },
  secure: boolean,
  cookieDomain?: string | null,
): Promise<string> {
  const full: OAuthStatePayload = {
    state: payload.state,
    codeVerifier: payload.codeVerifier,
    returnTo: payload.returnTo,
    requestedOrgSlug: payload.requestedOrgSlug,
    expiresAt: payload.expiresAt ?? Date.now() + OAUTH_STATE_TTL_MS,
  };
  const sealed = await encryptJson(env.SESSION_SECRET, "dockyard7-oauth-state", full);
  return serializeCookie(OAUTH_STATE_COOKIE_NAME, sealed, {
    maxAgeSeconds: Math.floor(OAUTH_STATE_TTL_MS / 1000),
    secure,
    domain: cookieDomain ?? null,
  });
}

export async function readOAuthStateCookie(
  request: Request,
  env: Pick<AppEnv, "SESSION_SECRET">,
): Promise<OAuthStatePayload | null> {
  const cookies = parseCookies(request.headers.get("Cookie"));
  const raw = cookies[OAUTH_STATE_COOKIE_NAME];
  if (!raw) return null;
  const decoded = await decryptJson<OAuthStatePayload>(
    env.SESSION_SECRET,
    "dockyard7-oauth-state",
    raw,
  );
  if (!decoded || !decoded.state || !decoded.codeVerifier) return null;
  if (decoded.expiresAt <= Date.now()) return null;
  return decoded;
}

export function clearOAuthStateCookie(secure: boolean, cookieDomain?: string | null): string[] {
  const out = [serializeCookie(OAUTH_STATE_COOKIE_NAME, "", { maxAgeSeconds: 0, secure })];
  if (cookieDomain) {
    out.push(
      serializeCookie(OAUTH_STATE_COOKIE_NAME, "", {
        maxAgeSeconds: 0,
        secure,
        domain: cookieDomain,
      }),
    );
  }
  return out;
}

export function verifyRequestDpop(
  request: Request,
  options?: {
    readonly proofOverride?: string | null;
    readonly expectedThumbprint?: string;
    readonly expectedAccessToken?: string;
  },
): DpopVerificationResult {
  const proof = options?.proofOverride ?? request.headers.get("DPoP") ?? "";
  const url = new URL(request.url);
  if (url.protocol === "ws:") url.protocol = "http:";
  if (url.protocol === "wss:") url.protocol = "https:";
  return verifyDpopProof({
    proof,
    method: request.method.toUpperCase(),
    url: url.href,
    nowEpochSeconds: Math.floor(Date.now() / 1_000),
    ...(options?.expectedThumbprint ? { expectedThumbprint: options.expectedThumbprint } : {}),
    ...(options?.expectedAccessToken ? { expectedAccessToken: options.expectedAccessToken } : {}),
  });
}

export async function readSessionFromRequest(
  request: Request,
  env: AppEnv,
  hostOrg?: OrgRecord | null,
): Promise<CloudSession | null> {
  const cookies = parseCookies(request.headers.get("Cookie"));
  const raw = cookies[SESSION_COOKIE_NAME];
  if (!raw) return null;
  const rawDecoded = await decryptJson<CloudSession>(env.SESSION_SECRET, "dockyard7-session", raw);
  if (!rawDecoded) return null;
  const decoded = normalizeLegacySessionFields(rawDecoded);
  if (decoded.expiresAt <= Date.now()) return null;
  if (!decoded.userId || !decoded.orgId || !decoded.sessionId) return null;
  const effectiveOrgId = hostOrg?.orgId ?? decoded.orgId;
  const profileStub = env.USER_PROFILE_DO ? userProfileStub(env, decoded.userId) : null;
  const [check, globallyRevoked] = await Promise.all([
    orgStub(env, effectiveOrgId).validateActiveSession({
      sessionId: decoded.sessionId,
      userId: decoded.userId,
    }),
    profileStub && typeof profileStub.isSessionRevoked === "function"
      ? profileStub.isSessionRevoked(decoded.sessionId).catch(() => false)
      : Promise.resolve(false),
  ]);
  if (!check.valid || globallyRevoked) return null;
  return {
    ...decoded,
    orgId: effectiveOrgId,
    orgSlug: hostOrg?.slug ?? decoded.orgSlug,
    orgName: hostOrg?.name ?? decoded.orgName,
    role: check.role,
    roles: check.roles,
    permissions: check.permissions,
    isAdmin: check.isAdmin,
    sessionMethod: "browser-session-cookie",
    cookieOrgId: decoded.orgId,
  };
}
