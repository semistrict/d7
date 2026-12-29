import {
  cloudProjectRepoInfoFromIdentity,
  normalizeCloudProjectRepoKey,
  normalizeCloudProjectRepoSlug,
  type CloudProject,
  type CloudProjectCreateInput,
  type CloudProjectUpdatePatch,
} from "@t3tools/contracts/cloudProjects";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";

export interface LocalProjectLike {
  readonly environmentId: string;
  readonly id: string;
  readonly title: string;
  readonly workspaceRoot: string;
  readonly repositoryIdentity?: RepositoryIdentity | null | undefined;
  readonly archivedAt?: string | null | undefined;
  readonly isScratch?: boolean | undefined;
}

export interface ReconciledCloudProjects<TLocal extends LocalProjectLike> {
  readonly byId: ReadonlyMap<string, CloudProject>;
  readonly forLocal: (
    local: Pick<LocalProjectLike, "environmentId" | "id" | "repositoryIdentity">,
  ) => CloudProject | null;
  readonly localCheckoutsFor: (cloudProjectId: string) => ReadonlyArray<TLocal>;
  readonly cloudOnlyProjects: ReadonlyArray<CloudProject>;
}

function checkoutKey(environmentId: string, localProjectId: string): string {
  return `${environmentId}\0${localProjectId}`;
}

export function reconcileCloudAndLocalProjects<TLocal extends LocalProjectLike>(
  cloudProjects: ReadonlyArray<CloudProject>,
  localProjects: ReadonlyArray<TLocal>,
): ReconciledCloudProjects<TLocal> {
  const byId = new Map<string, CloudProject>();
  const byCheckout = new Map<string, CloudProject>();
  const byRepoKey = new Map<string, CloudProject>();

  for (const project of cloudProjects) {
    byId.set(project.id, project);
    for (const checkout of project.checkouts) {
      byCheckout.set(checkoutKey(checkout.environmentId, checkout.localProjectId), project);
    }
    if (project.archivedAt === null && project.repoCanonicalKey) {
      const normalized = normalizeCloudProjectRepoKey(project.repoCanonicalKey);
      if (normalized && !byRepoKey.has(normalized)) {
        byRepoKey.set(normalized, project);
      }
    }
  }

  const forLocal = (
    local: Pick<LocalProjectLike, "environmentId" | "id" | "repositoryIdentity">,
  ): CloudProject | null => {
    const direct = byCheckout.get(checkoutKey(local.environmentId, local.id));
    if (direct) return direct;
    const repo = cloudProjectRepoInfoFromIdentity(local.repositoryIdentity);
    if (repo.repoCanonicalKey) {
      return byRepoKey.get(repo.repoCanonicalKey) ?? null;
    }
    return null;
  };

  const localsByCloudId = new Map<string, TLocal[]>();
  for (const local of localProjects) {
    if (local.archivedAt != null || local.isScratch) continue;
    const matched = forLocal(local);
    if (!matched) continue;
    let list = localsByCloudId.get(matched.id);
    if (!list) {
      list = [];
      localsByCloudId.set(matched.id, list);
    }
    list.push(local);
  }

  const cloudOnlyProjects = cloudProjects.filter(
    (project) =>
      project.archivedAt === null && (localsByCloudId.get(project.id)?.length ?? 0) === 0,
  );

  return {
    byId,
    forLocal,
    localCheckoutsFor: (cloudProjectId) => localsByCloudId.get(cloudProjectId) ?? [],
    cloudOnlyProjects,
  };
}

export function buildOptimisticCloudProject(input: {
  readonly tempId: string;
  readonly orgId: string;
  readonly createdByUserId: string;
  readonly data: CloudProjectCreateInput;
  readonly now: number;
}): CloudProject {
  const repoCanonicalKey =
    normalizeCloudProjectRepoKey(input.data.repoCanonicalKey) ??
    normalizeCloudProjectRepoKey(input.data.remoteUrl) ??
    null;
  const repoFullName =
    normalizeCloudProjectRepoSlug(input.data.repoFullName) ??
    normalizeCloudProjectRepoSlug(input.data.remoteUrl) ??
    normalizeCloudProjectRepoSlug(repoCanonicalKey) ??
    null;
  return {
    id: input.tempId,
    orgId: input.orgId,
    title: input.data.title.trim(),
    description: input.data.description?.trim() ?? "",
    repoCanonicalKey,
    repoFullName,
    defaultBranch: input.data.defaultBranch?.trim() || null,
    remoteUrl: input.data.remoteUrl?.trim() || null,
    projectIcon: input.data.projectIcon ?? null,
    faviconDataUrl: input.data.faviconDataUrl ?? null,
    scripts: input.data.scripts ?? [],
    defaultThreadEnvMode: input.data.defaultThreadEnvMode ?? null,
    archivedAt: null,
    createdByUserId: input.createdByUserId,
    createdAt: input.now,
    updatedAt: input.now,
    checkouts: [],
  };
}

export function applyCloudProjectPatch(
  project: CloudProject,
  patch: CloudProjectUpdatePatch,
  now: number,
): CloudProject {
  const nextTitle = patch.title !== undefined ? patch.title.trim() || project.title : project.title;
  const nextRepoKey =
    patch.repoCanonicalKey !== undefined
      ? normalizeCloudProjectRepoKey(patch.repoCanonicalKey)
      : project.repoCanonicalKey;
  const nextRepoSlug =
    patch.repoFullName !== undefined
      ? normalizeCloudProjectRepoSlug(patch.repoFullName)
      : project.repoFullName;
  return {
    ...project,
    title: nextTitle,
    description: patch.description !== undefined ? patch.description.trim() : project.description,
    repoCanonicalKey: nextRepoKey,
    repoFullName: nextRepoSlug,
    defaultBranch:
      patch.defaultBranch !== undefined
        ? patch.defaultBranch?.trim() || null
        : project.defaultBranch,
    remoteUrl: patch.remoteUrl !== undefined ? patch.remoteUrl?.trim() || null : project.remoteUrl,
    projectIcon: patch.projectIcon !== undefined ? patch.projectIcon : project.projectIcon,
    faviconDataUrl:
      patch.faviconDataUrl !== undefined ? patch.faviconDataUrl : (project.faviconDataUrl ?? null),
    scripts: patch.scripts !== undefined ? patch.scripts : project.scripts,
    defaultThreadEnvMode:
      patch.defaultThreadEnvMode !== undefined
        ? patch.defaultThreadEnvMode
        : project.defaultThreadEnvMode,
    archivedAt:
      patch.archived !== undefined
        ? patch.archived
          ? (project.archivedAt ?? now)
          : null
        : project.archivedAt,
    updatedAt: now,
  };
}
