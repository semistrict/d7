import type { AuthEnvironmentScope, ServerAuthSessionMethod } from "@t3tools/contracts";
import { verifyDpopProof, type DpopVerificationResult } from "@t3tools/shared/dpop";
import type { OrgRecord } from "../durable-objects/org-registry-do.ts";
import { orgStub, type AppEnv } from "../env.ts";
import { decryptJson, encryptJson, randomToken } from "./crypto.ts";
import { isDockyardOrgAdmin } from "./permissions.ts";

export const SESSION_COOKIE_NAME = "dockyard7_session";
export const OAUTH_STATE_COOKIE_NAME = "dockyard7_oauth_state";
export const REMOTE_ACCESS_TOKEN_PREFIX = "d7s1.";
export const WS_TICKET_PREFIX = "d7t1.";
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
export const DPOP_ACCESS_TOKEN_TTL_MS = 60 * 60 * 1000;
export const WS_TICKET_TTL_MS = 60 * 1000;

export interface OAuthStatePayload {
  readonly state: string;
  readonly codeVerifier: string;
  readonly returnTo: string;
  readonly requestedOrgSlug: string | null;
  readonly expiresAt: number;
}

export function publicCloudEnvironmentId(origin: string): string {
  try {
    const parsed = new URL(origin);
    const normalized = parsed.host.toLowerCase().replace(/[^a-z0-9.-]/g, "_");
    return `dy7_${normalized}`;
  } catch {
    return "dy7_cloud";
  }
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
  readonly sessionMethod?: ServerAuthSessionMethod;
  readonly scopes?: ReadonlyArray<AuthEnvironmentScope>;
  readonly proofKeyThumbprint?: string;
  /** Set for paired remote sessions (Bearer/DPoP/wsTicket) so environmentId matches /.well-known/t3/environment. */
  readonly overrideEnvironmentId?: string;
}

export interface WsTicketPayload {
  readonly ticketId: string;
  readonly use: "rpc" | "media" | "any";
  readonly session: CloudSession;
  readonly exp: number;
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
  const full = normalizeLegacySessionFields(session);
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

export async function sealRemoteAccessToken(env: AppEnv, session: CloudSession): Promise<string> {
  const sealed = await encryptJson(env.SESSION_SECRET, "dockyard7-remote-access", session);
  return `${REMOTE_ACCESS_TOKEN_PREFIX}${sealed}`;
}

export async function unsealRemoteAccessToken(
  env: AppEnv,
  rawToken: string,
): Promise<CloudSession | null> {
  if (!rawToken.startsWith(REMOTE_ACCESS_TOKEN_PREFIX)) return null;
  const decoded = await decryptJson<CloudSession>(
    env.SESSION_SECRET,
    "dockyard7-remote-access",
    rawToken.slice(REMOTE_ACCESS_TOKEN_PREFIX.length),
  );
  if (!decoded || !decoded.userId || !decoded.orgId || !decoded.sessionId) return null;
  if (decoded.expiresAt <= Date.now()) return null;
  return normalizeLegacySessionFields(decoded);
}

export async function sealWebSocketTicket(
  env: AppEnv,
  input: {
    readonly session: CloudSession;
    readonly use: "rpc" | "media" | "any";
    readonly ttlMs?: number;
  },
): Promise<{ readonly ticket: string; readonly expiresAt: number }> {
  const exp = Date.now() + (input.ttlMs ?? WS_TICKET_TTL_MS);
  const payload: WsTicketPayload = {
    ticketId: `wst_${randomToken(12)}`,
    use: input.use,
    session: input.session,
    exp,
  };
  const sealed = await encryptJson(env.SESSION_SECRET, "dockyard7-ws-ticket", payload);
  return {
    ticket: `${WS_TICKET_PREFIX}${sealed}`,
    expiresAt: exp,
  };
}

function isMediaTicketPath(pathname: string): boolean {
  return (
    pathname.startsWith("/api/assets/") ||
    pathname.startsWith("/attachments/") ||
    pathname.startsWith("/api/preview/")
  );
}

export type RequestCredential =
  | { readonly kind: "dpop"; readonly token: string }
  | { readonly kind: "bearer"; readonly token: string }
  | { readonly kind: "ws-ticket"; readonly ticket: string }
  | { readonly kind: "cookie" }
  | { readonly kind: "none" };

/**
 * The one credential `readSessionFromRequest` authenticates a request with, in precedence
 * order. A WebSocket ticket carries a copy of the browser session it was minted from, so only
 * this (not `sessionMethod`) says whether the cookie itself is in play.
 */
export function requestCredential(request: Request): RequestCredential {
  const url = new URL(request.url);
  const authHeader = request.headers.get("Authorization")?.trim() ?? "";
  if (/^DPoP\s+/i.test(authHeader)) {
    return { kind: "dpop", token: authHeader.replace(/^DPoP\s+/i, "").trim() };
  }
  if (/^Bearer\s+/i.test(authHeader)) {
    const token = authHeader.replace(/^Bearer\s+/i, "").trim();
    if (token.startsWith(REMOTE_ACCESS_TOKEN_PREFIX)) return { kind: "bearer", token };
    // Leave external MCP OAuth bearer tokens (`d7m1.*`) on `/mcp` for t3-http-routes.ts.
    if (!(url.pathname === "/mcp" || url.pathname.startsWith("/mcp/"))) return { kind: "none" };
  }
  const ticket = url.searchParams.get("wsTicket")?.trim() ?? "";
  if (ticket) return { kind: "ws-ticket", ticket };
  return { kind: "cookie" };
}

export async function readSessionFromRequest(
  request: Request,
  env: AppEnv,
  hostOrg?: OrgRecord | null,
): Promise<CloudSession | null> {
  const url = new URL(request.url);
  const credential = requestCredential(request);
  if (credential.kind === "none") return null;

  // 1. DPoP-bound remote access token (`Authorization: DPoP d7s1.*` + `DPoP` header)
  if (credential.kind === "dpop") {
    const rawToken = credential.token;
    const decoded = await unsealRemoteAccessToken(env, rawToken);
    if (!decoded || !decoded.proofKeyThumbprint) return null;
    if (hostOrg && decoded.orgId !== hostOrg.orgId) return null;
    const dpopCheck = verifyRequestDpop(request, {
      expectedThumbprint: decoded.proofKeyThumbprint,
      expectedAccessToken: rawToken,
    });
    if (!dpopCheck.ok) return null;
    const check = await orgStub(env, decoded.orgId).validateActiveSession({
      sessionId: decoded.sessionId,
      userId: decoded.userId,
    });
    if (!check.valid) return null;
    return {
      ...decoded,
      ...(hostOrg ? { orgSlug: hostOrg.slug, orgName: hostOrg.name } : {}),
      role: check.role,
      roles: check.roles,
      permissions: check.permissions,
      isAdmin: check.isAdmin,
      sessionMethod: "dpop-access-token",
      overrideEnvironmentId: decoded.overrideEnvironmentId ?? publicCloudEnvironmentId(url.origin),
    };
  }

  // 2. Plain Bearer remote access token (`Authorization: Bearer d7s1.*`)
  if (credential.kind === "bearer") {
    const rawToken = credential.token;
    const decoded = await unsealRemoteAccessToken(env, rawToken);
    // DPoP-bound tokens must never authenticate as plain Bearer tokens.
    if (!decoded || decoded.proofKeyThumbprint) return null;
    if (hostOrg && decoded.orgId !== hostOrg.orgId) return null;
    const check = await orgStub(env, decoded.orgId).validateActiveSession({
      sessionId: decoded.sessionId,
      userId: decoded.userId,
    });
    if (!check.valid) return null;
    return {
      ...decoded,
      ...(hostOrg ? { orgSlug: hostOrg.slug, orgName: hostOrg.name } : {}),
      role: check.role,
      roles: check.roles,
      permissions: check.permissions,
      isAdmin: check.isAdmin,
      sessionMethod: "bearer-access-token",
      overrideEnvironmentId: decoded.overrideEnvironmentId ?? publicCloudEnvironmentId(url.origin),
    };
  }

  // 3. Short-lived WebSocket / media ticket (`?wsTicket=d7t1.*`)
  if (credential.kind === "ws-ticket") {
    const rawWsTicket = credential.ticket;
    const isRpcWsPath = url.pathname === "/ws" || url.pathname.startsWith("/ws/");
    const isMediaPath = isMediaTicketPath(url.pathname);
    if (!isRpcWsPath && !isMediaPath) return null;
    if (!rawWsTicket.startsWith(WS_TICKET_PREFIX)) return null;
    const payload = await decryptJson<WsTicketPayload>(
      env.SESSION_SECRET,
      "dockyard7-ws-ticket",
      rawWsTicket.slice(WS_TICKET_PREFIX.length),
    );
    if (!payload || payload.exp <= Date.now()) return null;
    if (isRpcWsPath && payload.use !== "rpc" && payload.use !== "any") return null;
    if (isMediaPath && !isRpcWsPath && payload.use !== "media" && payload.use !== "any") {
      return null;
    }
    const decoded = payload.session ? normalizeLegacySessionFields(payload.session) : null;
    if (!decoded || decoded.expiresAt <= Date.now()) return null;
    if (hostOrg && decoded.orgId !== hostOrg.orgId) return null;
    if (isRpcWsPath && decoded.proofKeyThumbprint) {
      const upgradeDpop = url.searchParams.get("dpop")?.trim() ?? "";
      const dpopCheck = verifyRequestDpop(request, {
        proofOverride: upgradeDpop,
        expectedThumbprint: decoded.proofKeyThumbprint,
        expectedAccessToken: rawWsTicket,
      });
      if (!dpopCheck.ok) return null;
    }
    const org = orgStub(env, decoded.orgId);
    if (isRpcWsPath) {
      const consumed = await org.consumeWsTicket(payload.ticketId, payload.exp);
      if (!consumed) return null;
    }
    const check = await org.validateActiveSession({
      sessionId: decoded.sessionId,
      userId: decoded.userId,
    });
    if (!check.valid) return null;
    return {
      ...decoded,
      ...(hostOrg ? { orgSlug: hostOrg.slug, orgName: hostOrg.name } : {}),
      role: check.role,
      roles: check.roles,
      permissions: check.permissions,
      isAdmin: check.isAdmin,
      overrideEnvironmentId: decoded.overrideEnvironmentId ?? publicCloudEnvironmentId(url.origin),
    };
  }

  // 4. Browser session cookie (`dockyard7_session`), scoped to hostOrg when on an org subdomain.
  const cookies = parseCookies(request.headers.get("Cookie"));
  const raw = cookies[SESSION_COOKIE_NAME];
  if (!raw) return null;
  const rawDecoded = await decryptJson<CloudSession>(env.SESSION_SECRET, "dockyard7-session", raw);
  if (!rawDecoded) return null;
  const decoded = normalizeLegacySessionFields(rawDecoded);
  if (decoded.expiresAt <= Date.now()) return null;
  if (!decoded.userId || !decoded.orgId || !decoded.sessionId) return null;
  const effectiveOrgId = hostOrg?.orgId ?? decoded.orgId;
  const check = await orgStub(env, effectiveOrgId).validateActiveSession({
    sessionId: decoded.sessionId,
    userId: decoded.userId,
  });
  if (!check.valid) return null;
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
  };
}
