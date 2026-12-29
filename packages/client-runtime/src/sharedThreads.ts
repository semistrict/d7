import {
  cloudProjectRepoInfoFromIdentity,
  normalizeCloudProjectRepoKey,
  type CloudProject,
} from "@t3tools/contracts/cloudProjects";
import type { ProjectIconOverride } from "@t3tools/contracts/project";
import { normalizeProjectFaviconDataUrl } from "@t3tools/shared/projectFavicon";
import type { LocalProjectLike } from "./cloudProjects.ts";
import type { ThreadAccessRole } from "./workstreams.ts";

export interface SharedThreadLike {
  readonly threadId: string;
  readonly environmentId: string | null;
  readonly title?: string | null;
  readonly ownerUserId: string | null;
  readonly ownerDisplayName: string | null;
  readonly myRole: ThreadAccessRole;
  readonly projectId?: string | null;
  readonly cloudProjectId?: string | null;
  readonly projectTitle?: string | null;
  readonly projectRepoKey?: string | null;
  readonly projectIcon?: ProjectIconOverride | null;
  readonly projectFaviconDataUrl?: string | null;
  readonly linkedWorkstreams?: ReadonlyArray<{ readonly id: string; readonly title: string }>;
}

export interface LocalSharedThreadProjectLike extends LocalProjectLike {
  readonly projectIcon?: ProjectIconOverride | null | undefined;
}

export interface ResolvedSharedThreadProject<TLocal extends LocalSharedThreadProjectLike> {
  readonly cloudProject: CloudProject | null;
  readonly localProject: TLocal | null;
  readonly projectId: string | null;
  readonly cloudProjectId: string | null;
  readonly projectTitle: string | null;
  readonly projectRepoKey: string | null;
  readonly projectIcon: ProjectIconOverride | null;
  readonly projectFaviconDataUrl: string | null;
}

export interface SharedThreadProjectLookup<TLocal extends LocalSharedThreadProjectLike> {
  readonly resolve: (thread: SharedThreadLike) => ResolvedSharedThreadProject<TLocal>;
}

export function isOwnSharedThread(
  thread: Pick<SharedThreadLike, "ownerUserId" | "myRole">,
  selfUserId: string | null,
): boolean {
  if (thread.myRole === "owner") return true;
  return selfUserId !== null && thread.ownerUserId === selfUserId;
}

function checkoutKey(environmentId: string, projectId: string): string {
  return `${environmentId}\0${projectId}`;
}

export function createSharedThreadProjectLookup<TLocal extends LocalSharedThreadProjectLike>(
  cloudProjects: ReadonlyArray<CloudProject>,
  localProjects: ReadonlyArray<TLocal>,
): SharedThreadProjectLookup<TLocal> {
  const cloudById = new Map<string, CloudProject>();
  const cloudByCheckout = new Map<string, CloudProject>();
  const cloudByRepoKey = new Map<string, CloudProject>();

  for (const project of cloudProjects) {
    cloudById.set(project.id, project);
    for (const checkout of project.checkouts) {
      cloudByCheckout.set(checkoutKey(checkout.environmentId, checkout.localProjectId), project);
    }
    if (project.archivedAt === null && project.repoCanonicalKey) {
      const normalized = normalizeCloudProjectRepoKey(project.repoCanonicalKey);
      if (normalized && !cloudByRepoKey.has(normalized)) {
        cloudByRepoKey.set(normalized, project);
      }
    }
  }

  const localByCheckout = new Map<string, TLocal>();
  const localByRepoKey = new Map<string, TLocal>();
  for (const local of localProjects) {
    localByCheckout.set(checkoutKey(local.environmentId, local.id), local);
    if (local.archivedAt == null && !local.isScratch) {
      const repoKey = cloudProjectRepoInfoFromIdentity(local.repositoryIdentity).repoCanonicalKey;
      if (repoKey && !localByRepoKey.has(repoKey)) {
        localByRepoKey.set(repoKey, local);
      }
    }
  }

  return {
    resolve(thread) {
      const threadProjectId = thread.projectId?.trim() || null;
      const threadRepoKey = normalizeCloudProjectRepoKey(thread.projectRepoKey);

      const cloudProject =
        (thread.cloudProjectId ? (cloudById.get(thread.cloudProjectId) ?? null) : null) ??
        (thread.environmentId && threadProjectId
          ? (cloudByCheckout.get(checkoutKey(thread.environmentId, threadProjectId)) ?? null)
          : null) ??
        (threadRepoKey ? (cloudByRepoKey.get(threadRepoKey) ?? null) : null);

      const resolvedRepoKey =
        threadRepoKey ?? normalizeCloudProjectRepoKey(cloudProject?.repoCanonicalKey) ?? null;

      const localProject =
        (thread.environmentId && threadProjectId
          ? (localByCheckout.get(checkoutKey(thread.environmentId, threadProjectId)) ?? null)
          : null) ?? (resolvedRepoKey ? (localByRepoKey.get(resolvedRepoKey) ?? null) : null);

      const finalRepoKey =
        resolvedRepoKey ??
        (localProject
          ? cloudProjectRepoInfoFromIdentity(localProject.repositoryIdentity).repoCanonicalKey
          : null);

      const projectTitle =
        thread.projectTitle?.trim() ||
        cloudProject?.title?.trim() ||
        localProject?.title?.trim() ||
        null;

      const projectIcon =
        thread.projectIcon ?? cloudProject?.projectIcon ?? localProject?.projectIcon ?? null;

      const projectFaviconDataUrl =
        normalizeProjectFaviconDataUrl(thread.projectFaviconDataUrl) ??
        normalizeProjectFaviconDataUrl(cloudProject?.faviconDataUrl) ??
        null;

      return {
        cloudProject,
        localProject,
        projectId: threadProjectId,
        cloudProjectId: thread.cloudProjectId ?? cloudProject?.id ?? null,
        projectTitle,
        projectRepoKey: finalRepoKey,
        projectIcon,
        projectFaviconDataUrl,
      };
    },
  };
}

export function filterSharedThreads<
  TThread extends SharedThreadLike,
  TLocal extends LocalSharedThreadProjectLike,
>(
  threads: ReadonlyArray<TThread>,
  options: {
    readonly selfUserId?: string | null | undefined;
    readonly lookup: SharedThreadProjectLookup<TLocal>;
    readonly scopedProjects?: ReadonlyArray<TLocal> | undefined;
    readonly scopedProjectKeys?: ReadonlySet<string> | null | undefined;
    readonly cloudProjects?: ReadonlyArray<CloudProject> | undefined;
    readonly excludedEnvironmentIds?: ReadonlySet<string> | undefined;
    readonly searchQuery?: string | undefined;
  },
): ReadonlyArray<TThread> {
  const {
    selfUserId,
    lookup,
    scopedProjects,
    scopedProjectKeys = null,
    cloudProjects = [],
    excludedEnvironmentIds,
    searchQuery,
  } = options;

  const hasProjectFilter =
    scopedProjectKeys !== null || (scopedProjects !== undefined && scopedProjects.length > 0);
  const scopedRepoKeys = new Set<string>();
  const scopedCloudProjectIds = new Set<string>();
  const directScopedKeys = new Set<string>(scopedProjectKeys ?? []);

  if (hasProjectFilter && scopedProjects) {
    const cloudByCheckout = new Map<string, CloudProject>();
    const cloudByRepoKey = new Map<string, CloudProject>();
    for (const project of cloudProjects) {
      for (const checkout of project.checkouts) {
        cloudByCheckout.set(checkoutKey(checkout.environmentId, checkout.localProjectId), project);
      }
      if (project.archivedAt === null && project.repoCanonicalKey) {
        const normalized = normalizeCloudProjectRepoKey(project.repoCanonicalKey);
        if (normalized && !cloudByRepoKey.has(normalized)) {
          cloudByRepoKey.set(normalized, project);
        }
      }
    }
    for (const project of scopedProjects) {
      directScopedKeys.add(`${project.environmentId}:${project.id}`);
      const repoKey = cloudProjectRepoInfoFromIdentity(project.repositoryIdentity).repoCanonicalKey;
      if (repoKey) scopedRepoKeys.add(repoKey);
      const matchedCloud =
        cloudByCheckout.get(checkoutKey(project.environmentId, project.id)) ??
        (repoKey ? cloudByRepoKey.get(repoKey) : undefined);
      if (matchedCloud) {
        scopedCloudProjectIds.add(matchedCloud.id);
        const cloudRepoKey = normalizeCloudProjectRepoKey(matchedCloud.repoCanonicalKey);
        if (cloudRepoKey) scopedRepoKeys.add(cloudRepoKey);
      }
    }
  }

  const hasEnvFilter = excludedEnvironmentIds !== undefined && excludedEnvironmentIds.size > 0;
  const tokens = (searchQuery ?? "")
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((token) => token.length > 0);

  return threads.filter((thread) => {
    if (selfUserId !== undefined && isOwnSharedThread(thread, selfUserId)) {
      return false;
    }
    if (
      hasEnvFilter &&
      thread.environmentId !== null &&
      excludedEnvironmentIds.has(thread.environmentId)
    ) {
      return false;
    }
    const resolved = lookup.resolve(thread);
    if (hasProjectFilter) {
      const matchesDirect =
        thread.environmentId !== null &&
        resolved.projectId !== null &&
        directScopedKeys.has(`${thread.environmentId}:${resolved.projectId}`);
      const matchesCloudId =
        resolved.cloudProjectId !== null && scopedCloudProjectIds.has(resolved.cloudProjectId);
      const matchesRepo =
        resolved.projectRepoKey !== null && scopedRepoKeys.has(resolved.projectRepoKey);
      if (!matchesDirect && !matchesCloudId && !matchesRepo) {
        return false;
      }
    }
    if (tokens.length === 0) {
      return true;
    }
    const parts: string[] = [];
    if (thread.title) parts.push(thread.title);
    if (thread.ownerDisplayName) parts.push(thread.ownerDisplayName);
    if (resolved.projectTitle) parts.push(resolved.projectTitle);
    if (resolved.projectRepoKey) parts.push(resolved.projectRepoKey);
    if (resolved.cloudProject?.repoFullName) parts.push(resolved.cloudProject.repoFullName);
    if (thread.linkedWorkstreams) {
      for (const workstream of thread.linkedWorkstreams) {
        if (workstream.title) parts.push(workstream.title);
      }
    }
    const haystack = parts.join("\n").toLowerCase();
    return tokens.every((token) => haystack.includes(token));
  });
}
