import { orgMemberStub, orgStub, userProfileStub, type AppEnv } from "../env.ts";
import type { CloudHarnessDriver } from "./harness-oauth.ts";
import type { ProviderCredentialStatus } from "./t3-builders.ts";

export interface OrgFreshProviderCredential {
  readonly driver: CloudHarnessDriver;
  readonly authType: "oauth" | "api-key";
  readonly accessToken: string;
  readonly idToken: string | null;
  readonly accountId: string | null;
}

export interface OrgGitHubToken {
  readonly token: string;
  readonly githubLogin: string;
  readonly userId: string;
}

async function listCandidateMemberIds(
  env: AppEnv,
  orgId: string,
  preferredUserId?: string | null,
): Promise<Array<string>> {
  const members = await orgStub(env, orgId)
    .listMembers()
    .catch(() => []);
  const ids: Array<string> = [];
  const seen = new Set<string>();
  const preferred = preferredUserId?.trim() || "";
  if (preferred) {
    ids.push(preferred);
    seen.add(preferred);
  }
  for (const m of members) {
    if (m.status !== "active" || !m.userId || seen.has(m.userId)) continue;
    ids.push(m.userId);
    seen.add(m.userId);
  }
  return ids;
}

async function resolveAcrossOrgMembers<T>(
  env: AppEnv,
  orgId: string,
  preferredUserId: string | null | undefined,
  lookup: (userId: string) => Promise<T | null>,
): Promise<T | null> {
  if (!orgId) return null;
  const preferred = preferredUserId?.trim() || "";
  if (preferred) {
    const direct = await lookup(preferred).catch(() => null);
    if (direct !== null) return direct;
  }
  const members = await orgStub(env, orgId)
    .listMembers()
    .catch(() => []);
  const others = members
    .filter((m) => m.status === "active" && Boolean(m.userId) && m.userId !== preferred)
    .map((m) => m.userId);
  if (others.length === 0) return null;
  const results = await Promise.all(others.map((uid) => lookup(uid).catch(() => null)));
  for (const r of results) {
    if (r !== null) return r;
  }
  return null;
}

/**
 * Resolves a fresh provider credential for an org by checking `preferredUserId` first,
 * then falling back in parallel to other active members of the org (mutually trusted team pool).
 */
export async function resolveOrgProviderCredential(
  env: AppEnv,
  orgId: string,
  driver: CloudHarnessDriver,
  preferredUserId?: string | null,
): Promise<OrgFreshProviderCredential | null> {
  return resolveAcrossOrgMembers(env, orgId, preferredUserId, async (uid) => {
    const cred = await orgMemberStub(env, orgId, uid).getFreshProviderCredential(driver, uid);
    return cred?.accessToken ? cred : null;
  });
}

/**
 * Returns the union of connected provider credential statuses across all active members of an org,
 * preferring `preferredUserId`'s entry when multiple teammates connected the same provider.
 */
export async function listOrgProviderStatuses(
  env: AppEnv,
  orgId: string,
  preferredUserId?: string | null,
): Promise<Array<ProviderCredentialStatus>> {
  if (!orgId) return [];
  const candidateIds = await listCandidateMemberIds(env, orgId, preferredUserId);
  if (candidateIds.length === 0) return [];

  const allLists = await Promise.all(
    candidateIds.map((uid) =>
      orgMemberStub(env, orgId, uid)
        .listProviderStatuses(uid)
        .catch(() => [] as Array<ProviderCredentialStatus>),
    ),
  );

  const byInstance = new Map<string, ProviderCredentialStatus>();
  const preferredInstances = new Set<string>();
  const hasPreferred = Boolean(preferredUserId?.trim());
  for (let i = 0; i < allLists.length; i++) {
    const isPreferred = i === 0 && hasPreferred;
    for (const status of allLists[i]!) {
      if (!status.connected) continue;
      if (isPreferred) {
        byInstance.set(status.instanceId, status);
        preferredInstances.add(status.instanceId);
        continue;
      }
      if (preferredInstances.has(status.instanceId)) continue;
      const existing = byInstance.get(status.instanceId);
      if (!existing || status.updatedAt > existing.updatedAt) {
        byInstance.set(status.instanceId, status);
      }
    }
  }
  return [...byInstance.values()];
}

/**
 * Resolves a fresh Forge (GitHub/GitLab) OAuth token for an org by checking `UserProfileDO`
 * first (so every user's forge login token works across all orgs), falling back to `OrgMemberDO`.
 */
export async function resolveOrgGitHubToken(
  env: AppEnv,
  orgId: string,
  preferredUserId?: string | null,
): Promise<OrgGitHubToken | null> {
  return resolveAcrossOrgMembers(env, orgId, preferredUserId, async (uid) => {
    const forgeTok = await userProfileStub(env, uid)
      .getFreshForgeToken()
      .catch(() => null);
    if (forgeTok?.accessToken) {
      return { token: forgeTok.accessToken, githubLogin: forgeTok.login, userId: uid };
    }
    const tok = await orgMemberStub(env, orgId, uid)
      .getFreshGitHubToken(uid)
      .catch(() => null);
    return tok?.token ? { token: tok.token, githubLogin: tok.githubLogin, userId: uid } : null;
  });
}

export const resolveOrgForgeToken = resolveOrgGitHubToken;
