import { orgStub, type AppEnv } from "../env.ts";
import { normalizeRepoFullName } from "./github.ts";
import { HotbedClient, parseGitHubRepoFromHotbed } from "./hotbed-client.ts";
import { resolveOrgSandboxBackend } from "./org-sandbox-config.ts";

const SYNC_TTL_MS = 60_000;
const lastSyncByOrg = new Map<string, number>();

/**
 * Two-way project sync between Dockyard 7 (`OrgDO`) and Hotbed (`ClusterService`):
 * projects are matched 1:1 by canonical GitHub repo (`owner/repo` <-> `github.com/owner/repo`)
 * so both surfaces expose the same projects and Hotbed threads inherit the project's warm base.
 */
export async function syncHotbedProjectsForOrg(
  env: AppEnv,
  orgId: string,
  options?: { readonly force?: boolean; readonly orgSlug?: string | null },
): Promise<void> {
  const resolved = await resolveOrgSandboxBackend(env, orgId, options?.orgSlug);
  if (resolved.backend !== "hotbed" || !resolved.syncHotbedProjects || !resolved.hotbedConfig) {
    return;
  }

  const now = Date.now();
  if (!options?.force) {
    const prev = lastSyncByOrg.get(orgId) ?? 0;
    if (now - prev < SYNC_TTL_MS) return;
  }
  lastSyncByOrg.set(orgId, now);

  try {
    const hotbed = new HotbedClient(resolved.hotbedConfig);
    const org = orgStub(env, orgId);
    const [hotbedProjects, hotbedRepos, orgProjects] = await Promise.all([
      hotbed.listProjects(),
      hotbed.listRepos(),
      org.listProjects(false),
    ]);

    const orgReposLower = new Set(
      orgProjects.map((p) => p.repoFullName?.toLowerCase()).filter((r): r is string => Boolean(r)),
    );
    const hotbedRepoBranchByCanonical = new Map<string, string>();
    for (const r of hotbedRepos) {
      const gh = parseGitHubRepoFromHotbed(r.url);
      if (gh && r.branch) {
        hotbedRepoBranchByCanonical.set(gh.toLowerCase(), r.branch);
      }
    }

    // 1. Hotbed -> Dockyard 7: import every GitHub-repo-backed Hotbed project missing from OrgDO
    for (const hp of hotbedProjects) {
      const primaryRepo = (hp.repos ?? [])
        .map((r) => parseGitHubRepoFromHotbed(r))
        .find((r): r is string => Boolean(r));
      if (!primaryRepo) continue;
      const normalized = normalizeRepoFullName(primaryRepo);
      if (!normalized || orgReposLower.has(normalized.toLowerCase())) continue;
      await org
        .createProject({
          title: hp.name || normalized.split("/")[1] || normalized,
          repoFullName: normalized,
          defaultBranch: hotbedRepoBranchByCanonical.get(normalized.toLowerCase()) || "main",
        })
        .catch(() => {});
      orgReposLower.add(normalized.toLowerCase());
    }

    // 2. Dockyard 7 -> Hotbed: ensure every Dockyard 7 GitHub repo has a matching Hotbed project + repo
    const hotbedProjectReposLower = new Set<string>();
    for (const hp of hotbedProjects) {
      for (const r of hp.repos ?? []) {
        const gh = parseGitHubRepoFromHotbed(r);
        if (gh) hotbedProjectReposLower.add(gh.toLowerCase());
      }
    }
    const hotbedRegisteredReposLower = new Set<string>();
    for (const r of hotbedRepos) {
      const gh = parseGitHubRepoFromHotbed(r.url);
      if (gh) hotbedRegisteredReposLower.add(gh.toLowerCase());
    }

    for (const dp of orgProjects) {
      if (!dp.repoFullName) continue;
      const key = dp.repoFullName.toLowerCase();
      if (hotbedProjectReposLower.has(key) && hotbedRegisteredReposLower.has(key)) continue;
      await hotbed
        .ensureRepoProject({
          repoFullName: dp.repoFullName,
          defaultBranch: dp.defaultBranch,
          preferredName: dp.title,
        })
        .catch(() => {});
      hotbedProjectReposLower.add(key);
      hotbedRegisteredReposLower.add(key);
    }
  } catch (err) {
    // Non-fatal: allow Dockyard UI to render even if Hotbed is momentarily unreachable
    console.warn(
      "[dockyard/hotbed-sync] Project sync warning:",
      err instanceof Error ? err.message : String(err),
    );
  }
}

export async function syncSingleRepoToHotbed(
  env: AppEnv,
  input: {
    readonly orgId: string;
    readonly orgSlug?: string | null;
    readonly repoFullName: string;
    readonly defaultBranch?: string | null;
    readonly title?: string | null;
  },
): Promise<void> {
  const resolved = await resolveOrgSandboxBackend(env, input.orgId, input.orgSlug);
  if (resolved.backend !== "hotbed" || !resolved.hotbedConfig) return;
  const hotbed = new HotbedClient(resolved.hotbedConfig);
  await hotbed.ensureRepoProject({
    repoFullName: input.repoFullName,
    defaultBranch: input.defaultBranch ?? null,
    preferredName: input.title ?? null,
  });
}
