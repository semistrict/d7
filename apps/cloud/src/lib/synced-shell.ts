import {
  cloudProjectRepoInfoFromIdentity,
  normalizeCloudProjectRepoKey,
  normalizeCloudProjectRepoSlug,
  type CloudProjectMachineCheckoutInput,
} from "@t3tools/contracts/cloudProjects";
import type { RepositoryIdentity, ThreadEnvMode } from "@t3tools/contracts/environment";
import type { ProjectIconOverride, ProjectScript } from "@t3tools/contracts/project";
import { normalizeProjectFaviconDataUrl } from "@t3tools/shared/projectFavicon";

import type { UploadedShellThread } from "../threads/threadFacts.ts";

interface SyncedThread extends UploadedShellThread {
  readonly id: string;
  readonly projectId: string;
  readonly activeRunId?: string | null;
  readonly title?: string;
  readonly archivedAt?: string | null;
  readonly deletedAt?: string | null;
  readonly delegatedFrom?: unknown;
  readonly lineage?: {
    readonly relationshipToParent?: string | null;
    readonly sideChat?: boolean;
    readonly workflowStep?: boolean;
  } | null;
  readonly handoff?: { state: string; environmentId: string; threadId?: string };
}

interface SyncedProject {
  readonly id: string;
  readonly title?: string;
  readonly workspaceRoot?: string;
  readonly repositoryIdentity?: RepositoryIdentity | null;
  readonly projectIcon?: ProjectIconOverride | null;
  readonly faviconDataUrl?: string | null;
  readonly scripts?: ReadonlyArray<ProjectScript>;
  readonly defaultThreadEnvMode?: ThreadEnvMode | null;
  readonly archivedAt?: string | null;
}

/** The parts the cloud reads of the thread list that a machine keeps synced. */
export interface SyncedShell {
  readonly threads?: ReadonlyArray<SyncedThread>;
  readonly archivedThreads?: ReadonlyArray<SyncedThread>;
  readonly projects?: ReadonlyArray<SyncedProject>;
}

export const parseSyncedShell = (shell: ArrayBuffer) =>
  JSON.parse(new TextDecoder().decode(shell)) as SyncedShell;

function findThread(shell: ArrayBuffer, threadId: string) {
  const { threads, archivedThreads, projects } = parseSyncedShell(shell);
  const thread = [...(threads ?? []), ...(archivedThreads ?? [])].find(
    (item) => item.id === threadId,
  );
  return { thread, projects };
}

export const syncedThreadTitle = (shell: ArrayBuffer, threadId: string): string | null =>
  findThread(shell, threadId).thread?.title?.trim() || null;

/** The repository a synced thread's project checks out, or null when it has none or never said. */
export function syncedThreadRepository(shell: ArrayBuffer | null, threadId: string): string | null {
  return syncedThreadSourceInfo(shell, threadId).repository;
}

/** Source repository and scratch metadata for a synced thread, used by fork and offline handoff. */
export function syncedThreadSourceInfo(
  shell: ArrayBuffer | null,
  threadId: string,
): {
  readonly repository: string | null;
  readonly repositoryIdentity: RepositoryIdentity | null;
  readonly scratch: boolean;
} {
  if (!shell) return { repository: null, repositoryIdentity: null, scratch: false };
  try {
    const { thread, projects } = findThread(shell, threadId);
    const project = projects?.find((item) => item.id === thread?.projectId);
    const identity = project?.repositoryIdentity ?? null;
    const repository = identity?.origin?.canonicalKey ?? identity?.canonicalKey ?? null;
    const root = project?.workspaceRoot?.replaceAll("\\", "/").replace(/\/+$/, "") ?? "";
    const scratch =
      identity === null &&
      project?.title?.trim() === "No project" &&
      (root === "scratch" || root.endsWith("/scratch"));
    return { repository, repositoryIdentity: identity, scratch };
  } catch {
    return { repository: null, repositoryIdentity: null, scratch: false };
  }
}

export function syncedThreadLocation(shell: ArrayBuffer, threadId: string) {
  const { thread } = findThread(shell, threadId);
  if (!thread) return null;
  const move = thread.handoff;
  return move?.state === "departed" && move.threadId
    ? { environmentId: move.environmentId, threadId: move.threadId }
    : { threadId, activeRunId: thread.activeRunId };
}

export function syncedShellProjects(
  shell: SyncedShell,
): ReadonlyArray<CloudProjectMachineCheckoutInput> {
  const projects = shell.projects ?? [];
  const checkouts: CloudProjectMachineCheckoutInput[] = [];
  for (const project of projects) {
    if (!project.id || !project.workspaceRoot) continue;
    const repo = cloudProjectRepoInfoFromIdentity(project.repositoryIdentity);
    checkouts.push({
      localProjectId: project.id,
      title: project.title?.trim() || project.id,
      workspaceRoot: project.workspaceRoot,
      repoCanonicalKey: repo.repoCanonicalKey,
      repoFullName: repo.repoFullName,
      remoteUrl: repo.remoteUrl,
      defaultBranch: null,
      projectIcon: project.projectIcon ?? null,
      faviconDataUrl: normalizeProjectFaviconDataUrl(project.faviconDataUrl),
      scripts: Array.isArray(project.scripts) ? project.scripts : [],
      defaultThreadEnvMode: project.defaultThreadEnvMode ?? null,
      archived: project.archivedAt != null,
    });
  }
  return checkouts;
}

export function repoOwnerNamespace(
  repoFullName: string | null | undefined,
  repoCanonicalKey?: string | null | undefined,
): string | null {
  if (repoFullName) {
    const parts = repoFullName
      .trim()
      .split("/")
      .map((part) => part.trim())
      .filter(Boolean);
    const owner = parts.length >= 3 ? parts[1]?.toLowerCase() : parts[0]?.toLowerCase();
    if (owner) return owner;
  }
  if (repoCanonicalKey) {
    const parts = repoCanonicalKey
      .trim()
      .split("/")
      .map((part) => part.trim())
      .filter(Boolean);
    // Canonical keys are `<host>/<owner>/<repo...>` (e.g. `github.com/semistrict/d7`).
    const owner = parts.length >= 3 ? parts[1]?.toLowerCase() : parts[0]?.toLowerCase();
    if (owner) return owner;
  }
  return null;
}

export function syncedRunningThreadsForMemory(
  shell: ArrayBuffer,
  filter: {
    readonly excludeThreadId?: string | undefined;
    readonly scopedToProject: boolean;
    readonly localProjectIds: ReadonlySet<string>;
    readonly repoCanonicalKeys: ReadonlySet<string>;
    readonly allowedThreadIds?: ReadonlySet<string> | undefined;
    readonly orgForgeLogin?: string | null | undefined;
  },
): ReadonlyArray<{ readonly threadId: string; readonly activeRunId: string }> {
  const parsed = parseSyncedShell(shell);
  const projectsById = new Map<string, SyncedProject>();
  for (const project of parsed.projects ?? []) {
    projectsById.set(project.id, project);
  }
  const normalizedOrgLogin = filter.orgForgeLogin?.trim().toLowerCase() || null;
  const matches: Array<{ readonly threadId: string; readonly activeRunId: string }> = [];
  for (const thread of parsed.threads ?? []) {
    if (!thread.activeRunId) continue;
    if (filter.excludeThreadId && thread.id === filter.excludeThreadId) continue;
    if (thread.handoff?.state === "departed") continue;

    const localProject = projectsById.get(thread.projectId);
    const repo = cloudProjectRepoInfoFromIdentity(localProject?.repositoryIdentity);
    const matchesProject =
      filter.localProjectIds.has(thread.projectId) ||
      (repo.repoCanonicalKey !== null && filter.repoCanonicalKeys.has(repo.repoCanonicalKey));

    if (filter.scopedToProject) {
      if (!matchesProject) continue;
    } else {
      const matchesThread = filter.allowedThreadIds?.has(thread.id) === true;
      const matchesOrgOwner =
        normalizedOrgLogin !== null &&
        repoOwnerNamespace(repo.repoFullName, repo.repoCanonicalKey) === normalizedOrgLogin;
      if (!matchesProject && !matchesThread && !matchesOrgOwner) continue;
    }

    matches.push({ threadId: thread.id, activeRunId: thread.activeRunId });
  }
  return matches;
}

export interface SyncedThreadProjectBinding {
  readonly threadId: string;
  readonly localProjectId: string | null;
  readonly repoCanonicalKey: string | null;
  readonly repoFullName: string | null;
}

export interface ThreadProjectRepoBinding {
  readonly localProjectId: string | null;
  readonly repoCanonicalKey: string | null;
  readonly repoFullName: string | null;
  /** False when only a bare localProjectId was supplied without a matching project in the shell. */
  readonly projectKnown?: boolean;
}

export interface OrgThreadProjectScope {
  readonly orgId: string;
  readonly isPersonal: boolean;
  readonly forgeLogin: string | null;
  readonly projectRepoKeys: ReadonlySet<string>;
  readonly manualLocalProjectIds: ReadonlySet<string>;
}

export type ThreadTargetOrgDecision =
  | { readonly kind: "matched"; readonly orgId: string }
  | { readonly kind: "ambiguous"; readonly orgIds: ReadonlyArray<string> }
  | { readonly kind: "unmatched" };

function repoKeySegments(raw: string): ReadonlyArray<string> {
  return raw
    .trim()
    .toLowerCase()
    .split("/")
    .map((part) => part.trim())
    .filter(Boolean);
}

function scopeMatchesRepoBinding(
  scope: OrgThreadProjectScope,
  binding: ThreadProjectRepoBinding,
): boolean {
  const normalizedKey = binding.repoCanonicalKey
    ? normalizeCloudProjectRepoKey(binding.repoCanonicalKey)
    : null;
  // Canonical keys include a host (`host/owner/repo`); match those strictly so different hosts
  // with the same `owner/repo` slug never collide.
  if (normalizedKey !== null && repoKeySegments(normalizedKey).length >= 3) {
    return scope.projectRepoKeys.has(normalizedKey);
  }
  const normalizedSlug =
    normalizeCloudProjectRepoSlug(binding.repoFullName ?? normalizedKey)?.toLowerCase() ?? null;
  if (!normalizedSlug) return false;
  if (scope.projectRepoKeys.has(normalizedSlug)) return true;
  for (const key of scope.projectRepoKeys) {
    if (normalizeCloudProjectRepoSlug(key)?.toLowerCase() === normalizedSlug) {
      return true;
    }
  }
  return false;
}

/**
 * Resolves the organization that owns a thread based on its local project and git repository
 * binding, preserving ambiguity explicitly and refusing to treat an unknown bare `localProjectId`
 * (missing from shell sync) as personal ownership.
 */
export function resolveThreadTargetOrgDecision(
  binding: ThreadProjectRepoBinding,
  activeScopes: ReadonlyArray<OrgThreadProjectScope>,
): ThreadTargetOrgDecision {
  const sharedScopes = activeScopes.filter((scope) => !scope.isPersonal);
  const personalScopes = activeScopes.filter((scope) => scope.isPersonal);
  const sharedForgeLogins = new Set(
    sharedScopes
      .map((scope) => scope.forgeLogin)
      .filter((login): login is string => Boolean(login)),
  );
  const personalForgeLogins = new Set(
    personalScopes
      .map((scope) => scope.forgeLogin)
      .filter((login): login is string => Boolean(login)),
  );

  const repoOwner = repoOwnerNamespace(binding.repoFullName, binding.repoCanonicalKey);
  const manualMatches = sharedScopes.filter(
    (scope) =>
      binding.localProjectId !== null && scope.manualLocalProjectIds.has(binding.localProjectId),
  );
  let matchedShared = manualMatches;
  const ownedByPersonalLogin =
    repoOwner !== null && personalForgeLogins.has(repoOwner) && !sharedForgeLogins.has(repoOwner);
  if (matchedShared.length === 0 && repoOwner && sharedForgeLogins.has(repoOwner)) {
    matchedShared = sharedScopes.filter((scope) => scope.forgeLogin === repoOwner);
  }
  if (
    matchedShared.length === 0 &&
    !ownedByPersonalLogin &&
    (binding.repoCanonicalKey || binding.repoFullName)
  ) {
    matchedShared = sharedScopes.filter((scope) => scopeMatchesRepoBinding(scope, binding));
  }

  if (matchedShared.length === 1) {
    return { kind: "matched", orgId: matchedShared[0]!.orgId };
  }
  if (matchedShared.length > 1) {
    return { kind: "ambiguous", orgIds: matchedShared.map((scope) => scope.orgId) };
  }

  const hasRepoIdentity = Boolean(binding.repoCanonicalKey || binding.repoFullName);
  if (binding.projectKnown === false && !hasRepoIdentity) {
    return { kind: "unmatched" };
  }

  if (personalScopes.length === 1 && (!repoOwner || !sharedForgeLogins.has(repoOwner))) {
    return { kind: "matched", orgId: personalScopes[0]!.orgId };
  }
  return { kind: "unmatched" };
}

/**
 * Resolves the single unambiguous organization that owns a thread based on its local project and
 * git repository binding, enforcing personal-org forge-login precedence over stale shared-org rows.
 */
export function resolveThreadTargetOrgId(
  binding: ThreadProjectRepoBinding,
  activeScopes: ReadonlyArray<OrgThreadProjectScope>,
): string | null {
  const decision = resolveThreadTargetOrgDecision(binding, activeScopes);
  return decision.kind === "matched" ? decision.orgId : null;
}

/**
 * Resolves a thread's project/repo binding from a machine's synced shell, falling back to
 * `localProjectId` when a newly created thread has not reached the shell snapshot yet.
 */
export function syncedShellThreadOrProjectBinding(
  shell: ArrayBuffer,
  input: {
    readonly threadId?: string | null;
    readonly localProjectId?: string | null;
  },
): ThreadProjectRepoBinding | null {
  const parsed = parseSyncedShell(shell);
  const projectsById = new Map<string, SyncedProject>();
  for (const project of parsed.projects ?? []) {
    if (project.id) projectsById.set(project.id, project);
  }
  const cleanThreadId = input.threadId?.trim() || null;
  const cleanProjectId = input.localProjectId?.trim() || null;

  if (cleanThreadId) {
    const thread = [...(parsed.threads ?? []), ...(parsed.archivedThreads ?? [])].find(
      (item) => item.id === cleanThreadId,
    );
    if (thread) {
      const resolvedProjectId = thread.projectId?.trim() || cleanProjectId;
      const localProject = resolvedProjectId ? projectsById.get(resolvedProjectId) : undefined;
      const repo = cloudProjectRepoInfoFromIdentity(localProject?.repositoryIdentity);
      return {
        localProjectId: resolvedProjectId,
        repoCanonicalKey: repo.repoCanonicalKey,
        repoFullName: repo.repoFullName,
        projectKnown: localProject !== undefined,
      };
    }
  }

  if (cleanProjectId) {
    const localProject = projectsById.get(cleanProjectId);
    if (localProject) {
      const repo = cloudProjectRepoInfoFromIdentity(localProject.repositoryIdentity);
      return {
        localProjectId: cleanProjectId,
        repoCanonicalKey: repo.repoCanonicalKey,
        repoFullName: repo.repoFullName,
        projectKnown: true,
      };
    }
    return {
      localProjectId: cleanProjectId,
      repoCanonicalKey: null,
      repoFullName: null,
      projectKnown: false,
    };
  }

  return null;
}

/** Maps every thread (active or archived) in a machine's shell to its local project & git repo. */
export function syncedShellThreadProjectBindings(
  shell: ArrayBuffer,
): ReadonlyArray<SyncedThreadProjectBinding> {
  const parsed = parseSyncedShell(shell);
  const projectsById = new Map<string, SyncedProject>();
  for (const project of parsed.projects ?? []) {
    if (project.id) projectsById.set(project.id, project);
  }
  const seen = new Set<string>();
  const out: SyncedThreadProjectBinding[] = [];
  for (const thread of [...(parsed.threads ?? []), ...(parsed.archivedThreads ?? [])]) {
    if (!thread.id || seen.has(thread.id)) continue;
    seen.add(thread.id);
    const localProject = thread.projectId ? projectsById.get(thread.projectId) : undefined;
    const repo = cloudProjectRepoInfoFromIdentity(localProject?.repositoryIdentity);
    out.push({
      threadId: thread.id,
      localProjectId: thread.projectId || null,
      repoCanonicalKey: repo.repoCanonicalKey,
      repoFullName: repo.repoFullName,
    });
  }
  return out;
}

export interface SyncedListedThread {
  readonly threadId: string;
  readonly title: string;
  readonly localProjectId: string | null;
  readonly repoCanonicalKey: string | null;
  readonly repoFullName: string | null;
  readonly projectTitle: string | null;
  readonly projectIcon: ProjectIconOverride | null;
  readonly projectFaviconDataUrl: string | null;
}

/** Active top-level threads in a machine's shell (excludes subagents, side chats, workflow steps, and departed threads). */
export function syncedShellListedThreads(shell: SyncedShell): ReadonlyArray<SyncedListedThread> {
  const projectsById = new Map<string, SyncedProject>();
  for (const project of shell.projects ?? []) {
    if (project.id) projectsById.set(project.id, project);
  }
  const out: SyncedListedThread[] = [];
  for (const thread of shell.threads ?? []) {
    if (!thread.id) continue;
    if (thread.deletedAt != null || thread.archivedAt != null) continue;
    if (thread.handoff?.state === "departed") continue;
    if (thread.delegatedFrom != null) continue;
    if (
      thread.lineage?.relationshipToParent === "subagent" ||
      thread.lineage?.sideChat === true ||
      thread.lineage?.workflowStep === true
    ) {
      continue;
    }
    const localProject = thread.projectId ? projectsById.get(thread.projectId) : undefined;
    const repo = cloudProjectRepoInfoFromIdentity(localProject?.repositoryIdentity);
    out.push({
      threadId: thread.id,
      title: thread.title?.trim() ?? "",
      localProjectId: thread.projectId?.trim() || null,
      repoCanonicalKey: repo.repoCanonicalKey,
      repoFullName: repo.repoFullName,
      projectTitle: localProject?.title?.trim() || null,
      projectIcon: localProject?.projectIcon ?? null,
      projectFaviconDataUrl: normalizeProjectFaviconDataUrl(localProject?.faviconDataUrl),
    });
  }
  return out;
}
