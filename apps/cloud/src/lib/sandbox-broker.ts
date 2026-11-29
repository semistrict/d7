import type { AppEnv } from "../env.ts";
import { decryptJson, encryptJson } from "./crypto.ts";

export interface SandboxBrokerClaims {
  readonly orgId: string;
  readonly userId: string;
  readonly threadId: string;
  readonly repoFullName: string | null;
  readonly exp: number;
}

const BROKER_PURPOSE = "dockyard7-sandbox-broker-v1";
const DEFAULT_LEASE_MS = 6 * 60 * 60 * 1000;

export async function mintSandboxBrokerToken(
  env: AppEnv,
  input: Omit<SandboxBrokerClaims, "exp">,
  ttlMs = DEFAULT_LEASE_MS,
): Promise<string> {
  const claims: SandboxBrokerClaims = {
    ...input,
    exp: Date.now() + ttlMs,
  };
  return encryptJson(env.SESSION_SECRET, BROKER_PURPOSE, claims);
}

export async function verifySandboxBrokerToken(
  env: AppEnv,
  token: string,
): Promise<SandboxBrokerClaims | null> {
  const claims = await decryptJson<SandboxBrokerClaims>(env.SESSION_SECRET, BROKER_PURPOSE, token);
  if (!claims || claims.exp <= Date.now()) return null;
  return claims;
}

/**
 * Resolves the broker origin reachable from inside a Cloudflare Sandbox container.
 * In local `cf dev` (Docker Desktop / OrbStack on macOS), localhost inside the container
 * points to the container itself, so rewrite localhost/127.0.0.1 to `host.docker.internal`.
 */
export function resolveContainerBrokerOrigin(requestOrigin: string): string {
  try {
    const u = new URL(requestOrigin);
    if (u.hostname === "localhost" || u.hostname === "127.0.0.1") {
      u.hostname = "host.docker.internal";
      return u.origin;
    }
    return u.origin;
  } catch {
    return requestOrigin;
  }
}
