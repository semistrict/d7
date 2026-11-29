import { userRegistryStub, type AppEnv } from "../env.ts";
import { decryptJson, encryptJson } from "./crypto.ts";

export const SESSION_COOKIE_NAME = "dockyard7_session";
export const PENDING_SIGNUP_COOKIE_NAME = "dockyard7_pending_signup";
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const PENDING_SIGNUP_TTL_MS = 15 * 60 * 1000;

export interface CloudSession {
  readonly sessionId: string;
  readonly userId: string;
  readonly orgId: string;
  readonly orgSlug: string;
  readonly orgName: string;
  readonly role: "admin" | "member";
  readonly githubLogin: string;
  readonly displayName: string;
  readonly avatarUrl: string | null;
  readonly email: string | null;
  readonly issuedAt: number;
  readonly expiresAt: number;
}

export interface PendingSignupSession {
  readonly githubUserId: number;
  readonly githubLogin: string;
  readonly displayName: string;
  readonly email: string | null;
  readonly avatarUrl: string | null;
  readonly githubAccessToken: string;
  readonly githubRefreshToken: string | null;
  readonly githubTokenExpiresAt: number;
  readonly returnTo: string;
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
  options: { readonly maxAgeSeconds: number; readonly secure: boolean },
): string {
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${options.maxAgeSeconds}`,
  ];
  if (options.secure) parts.push("Secure");
  return parts.join("; ");
}

export async function sealSessionCookie(
  env: AppEnv,
  session: Omit<CloudSession, "issuedAt" | "expiresAt"> & {
    readonly issuedAt?: number;
    readonly expiresAt?: number;
  },
  secure: boolean,
): Promise<{ readonly cookie: string; readonly session: CloudSession }> {
  const now = Date.now();
  const full: CloudSession = {
    ...session,
    issuedAt: session.issuedAt ?? now,
    expiresAt: session.expiresAt ?? now + SESSION_TTL_MS,
  };
  const sealed = await encryptJson(env.SESSION_SECRET, "dockyard7-session", full);
  return {
    cookie: serializeCookie(SESSION_COOKIE_NAME, sealed, {
      maxAgeSeconds: Math.floor(SESSION_TTL_MS / 1000),
      secure,
    }),
    session: full,
  };
}

export function clearSessionCookie(secure: boolean): string {
  return serializeCookie(SESSION_COOKIE_NAME, "", { maxAgeSeconds: 0, secure });
}

export async function readSessionFromRequest(
  request: Request,
  env: AppEnv,
): Promise<CloudSession | null> {
  const cookies = parseCookies(request.headers.get("Cookie"));
  const raw = cookies[SESSION_COOKIE_NAME];
  if (!raw) return null;
  const decoded = await decryptJson<CloudSession>(env.SESSION_SECRET, "dockyard7-session", raw);
  if (!decoded) return null;
  if (decoded.expiresAt <= Date.now()) return null;
  if (!decoded.userId || !decoded.orgId || !decoded.sessionId) return null;
  const check = await userRegistryStub(env).validateActiveSession({
    sessionId: decoded.sessionId,
    userId: decoded.userId,
    orgId: decoded.orgId,
  });
  if (!check.valid) return null;
  return { ...decoded, role: check.role };
}

export async function sealPendingSignupCookie(
  env: AppEnv,
  payload: Omit<PendingSignupSession, "expiresAt">,
  secure: boolean,
): Promise<string> {
  const sealed = await encryptJson(env.SESSION_SECRET, "dockyard7-pending-signup", {
    ...payload,
    expiresAt: Date.now() + PENDING_SIGNUP_TTL_MS,
  } satisfies PendingSignupSession);
  return serializeCookie(PENDING_SIGNUP_COOKIE_NAME, sealed, {
    maxAgeSeconds: Math.floor(PENDING_SIGNUP_TTL_MS / 1000),
    secure,
  });
}

export async function readPendingSignupCookie(
  request: Request,
  env: AppEnv,
): Promise<PendingSignupSession | null> {
  const cookies = parseCookies(request.headers.get("Cookie"));
  const raw = cookies[PENDING_SIGNUP_COOKIE_NAME];
  if (!raw) return null;
  const decoded = await decryptJson<PendingSignupSession>(
    env.SESSION_SECRET,
    "dockyard7-pending-signup",
    raw,
  );
  if (!decoded || decoded.expiresAt <= Date.now()) return null;
  return decoded;
}

export function clearPendingSignupCookie(secure: boolean): string {
  return serializeCookie(PENDING_SIGNUP_COOKIE_NAME, "", { maxAgeSeconds: 0, secure });
}
