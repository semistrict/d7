import type { AuthEnvironmentScope, ServerAuthSessionMethod } from "@t3tools/contracts";
import { verifyDpopProof, type DpopVerificationResult } from "@t3tools/shared/dpop";
import type { OrgRecord } from "../durable-objects/org-registry-do.ts";
import { orgStub, type AppEnv } from "../env.ts";
import { decryptJson, encryptJson, randomToken } from "./crypto.ts";

export const SESSION_COOKIE_NAME = "dockyard7_session";
export const OIDC_STATE_COOKIE_NAME = "dockyard7_oidc_state";
export const ONBOARDING_COOKIE_NAME = "dockyard7_onboarding";
export const REMOTE_ACCESS_TOKEN_PREFIX = "d7s1.";
export const WS_TICKET_PREFIX = "d7t1.";
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const DPOP_ACCESS_TOKEN_TTL_MS = 60 * 60 * 1000;
export const WS_TICKET_TTL_MS = 60 * 1000;
const OIDC_STATE_TTL_MS = 10 * 60 * 1000;
const ONBOARDING_TTL_MS = 30 * 60 * 1000;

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
  /** Bouncer pairwise user subject (`usr_...`), or `usr_dev_*` in local dev quick-login. */
  readonly userId: string;
  /** Bouncer organization ID (`org_...`). */
  readonly orgId: string;
  readonly orgSlug: string;
  readonly orgName: string;
  /** Primary Bouncer role slug (e.g. "admin", "developer", "member", "viewer", "org-*"). */
  readonly role: string;
  /** All assigned Bouncer role slugs for this organization. */
  readonly roles: ReadonlyArray<string>;
  /** Flattened Bouncer permission slugs resolved from `roles`. */
  readonly permissions: ReadonlyArray<string>;
  readonly isAdmin: boolean;
  /** Optional linked GitHub handle for repository integration (empty if not connected). */
  readonly githubLogin: string;
  readonly displayName: string;
  readonly avatarUrl: string | null;
  /** Always null for Bouncer sessions (privacy-first; Bouncer never shares raw emails). */
  readonly email: string | null;
  readonly authProvider?: "bouncer" | "dev";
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

export interface OidcLoginState {
  readonly state: string;
  readonly codeVerifier: string;
  readonly bouncerOrigin: string;
  readonly returnTo: string;
  readonly requestedOrgSlug: string | null;
  readonly expiresAt: number;
}

export interface PendingOrgOnboarding {
  readonly sessionId: string;
  readonly userId: string;
  readonly bouncerOrigin: string;
  readonly returnTo: string;
  readonly requestedOrgSlug: string | null;
  readonly expiresAt: number;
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
    readonly isAdmin?: boolean;
    readonly issuedAt?: number;
    readonly expiresAt?: number;
  },
): CloudSession {
  const now = Date.now();
  const role = session.role || "member";
  const roles = session.roles && session.roles.length > 0 ? session.roles : [role];
  const permissions = session.permissions ?? [];
  const isAdmin =
    session.isAdmin ??
    (role === "admin" || roles.includes("admin") || permissions.includes("org:manage"));
  return {
    ...session,
    role,
    roles,
    permissions,
    isAdmin,
    issuedAt: session.issuedAt ?? now,
    expiresAt: session.expiresAt ?? now + SESSION_TTL_MS,
  };
}

export async function sealSessionCookie(
  env: AppEnv,
  session: Omit<CloudSession, "issuedAt" | "expiresAt" | "roles" | "permissions" | "isAdmin"> & {
    readonly roles?: ReadonlyArray<string>;
    readonly permissions?: ReadonlyArray<string>;
    readonly isAdmin?: boolean;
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

export async function readSessionFromRequest(
  request: Request,
  env: AppEnv,
  hostOrg?: OrgRecord | null,
): Promise<CloudSession | null> {
  const url = new URL(request.url);
  const authHeader = request.headers.get("Authorization")?.trim() ?? "";

  // 1. DPoP-bound remote access token (`Authorization: DPoP d7s1.*` + `DPoP` header)
  if (/^DPoP\s+/i.test(authHeader)) {
    const rawToken = authHeader.replace(/^DPoP\s+/i, "").trim();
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
  if (/^Bearer\s+/i.test(authHeader)) {
    const rawToken = authHeader.replace(/^Bearer\s+/i, "").trim();
    if (rawToken.startsWith(REMOTE_ACCESS_TOKEN_PREFIX)) {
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
        overrideEnvironmentId:
          decoded.overrideEnvironmentId ?? publicCloudEnvironmentId(url.origin),
      };
    }
    // Leave external MCP OAuth bearer tokens (`d7m1.*`) on `/mcp` for t3-http-routes.ts.
    if (!(url.pathname === "/mcp" || url.pathname.startsWith("/mcp/"))) {
      return null;
    }
  }

  // 3. Short-lived WebSocket / media ticket (`?wsTicket=d7t1.*`)
  const rawWsTicket = url.searchParams.get("wsTicket")?.trim() ?? "";
  if (rawWsTicket) {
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

export async function sealOidcStateCookie(
  env: AppEnv,
  payload: Omit<OidcLoginState, "expiresAt">,
  secure: boolean,
  cookieDomain?: string | null,
): Promise<string> {
  const sealed = await encryptJson(env.SESSION_SECRET, "dockyard7-oidc-state", {
    ...payload,
    expiresAt: Date.now() + OIDC_STATE_TTL_MS,
  } satisfies OidcLoginState);
  return serializeCookie(OIDC_STATE_COOKIE_NAME, sealed, {
    maxAgeSeconds: Math.floor(OIDC_STATE_TTL_MS / 1000),
    secure,
    domain: cookieDomain ?? null,
  });
}

export async function readOidcStateCookie(
  request: Request,
  env: AppEnv,
): Promise<OidcLoginState | null> {
  const cookies = parseCookies(request.headers.get("Cookie"));
  const raw = cookies[OIDC_STATE_COOKIE_NAME];
  if (!raw) return null;
  const decoded = await decryptJson<OidcLoginState>(
    env.SESSION_SECRET,
    "dockyard7-oidc-state",
    raw,
  );
  if (!decoded || decoded.expiresAt <= Date.now()) return null;
  return decoded;
}

export function clearOidcStateCookies(secure: boolean, cookieDomain?: string | null): string[] {
  const out = [serializeCookie(OIDC_STATE_COOKIE_NAME, "", { maxAgeSeconds: 0, secure })];
  if (cookieDomain) {
    out.push(
      serializeCookie(OIDC_STATE_COOKIE_NAME, "", {
        maxAgeSeconds: 0,
        secure,
        domain: cookieDomain,
      }),
    );
  }
  return out;
}

export async function sealOnboardingCookie(
  env: AppEnv,
  payload: Omit<PendingOrgOnboarding, "expiresAt">,
  secure: boolean,
  cookieDomain?: string | null,
): Promise<string> {
  const sealed = await encryptJson(env.SESSION_SECRET, "dockyard7-onboarding", {
    ...payload,
    expiresAt: Date.now() + ONBOARDING_TTL_MS,
  } satisfies PendingOrgOnboarding);
  return serializeCookie(ONBOARDING_COOKIE_NAME, sealed, {
    maxAgeSeconds: Math.floor(ONBOARDING_TTL_MS / 1000),
    secure,
    domain: cookieDomain ?? null,
  });
}

export async function readOnboardingCookie(
  request: Request,
  env: AppEnv,
): Promise<PendingOrgOnboarding | null> {
  const cookies = parseCookies(request.headers.get("Cookie"));
  const raw = cookies[ONBOARDING_COOKIE_NAME];
  if (!raw) return null;
  const decoded = await decryptJson<PendingOrgOnboarding>(
    env.SESSION_SECRET,
    "dockyard7-onboarding",
    raw,
  );
  if (!decoded || decoded.expiresAt <= Date.now()) return null;
  return decoded;
}

export function clearOnboardingCookies(secure: boolean, cookieDomain?: string | null): string[] {
  const out = [serializeCookie(ONBOARDING_COOKIE_NAME, "", { maxAgeSeconds: 0, secure })];
  if (cookieDomain) {
    out.push(
      serializeCookie(ONBOARDING_COOKIE_NAME, "", {
        maxAgeSeconds: 0,
        secure,
        domain: cookieDomain,
      }),
    );
  }
  return out;
}
