import {
  cloudProjectRepoInfoFromIdentity,
  type CloudProjectMachineCheckoutInput,
} from "@t3tools/contracts/cloudProjects";
import type { RepositoryIdentity, ThreadEnvMode } from "@t3tools/contracts/environment";
import type { ProjectIconOverride, ProjectScript } from "@t3tools/contracts/project";
import { normalizeProjectFaviconDataUrl } from "@t3tools/shared/projectFavicon";

interface SyncedThread {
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
interface SyncedShell {
  readonly threads?: ReadonlyArray<SyncedThread>;
  readonly archivedThreads?: ReadonlyArray<SyncedThread>;
  readonly projects?: ReadonlyArray<SyncedProject>;
}

function findThread(shell: ArrayBuffer, threadId: string) {
  const { threads, archivedThreads, projects } = JSON.parse(
    new TextDecoder().decode(shell),
  ) as SyncedShell;
  const thread = [...(threads ?? []), ...(archivedThreads ?? [])].find(
    (item) => item.id === threadId,
  );
  return { thread, projects };
}

export const syncedThreadTitle = (shell: ArrayBuffer, threadId: string): string | null =>
  findThread(shell, threadId).thread?.title?.trim() || null;

/** The repository a synced thread's project checks out, or null when it has none or never said. */
export function syncedThreadRepository(shell: ArrayBuffer | null, threadId: string): string | null {
  if (!shell) return null;
  const { thread, projects } = findThread(shell, threadId);
  const identity = projects?.find(
    (project) => project.id === thread?.projectId,
  )?.repositoryIdentity;
  return identity?.origin?.canonicalKey ?? identity?.canonicalKey ?? null;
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
  shell: ArrayBuffer,
): ReadonlyArray<CloudProjectMachineCheckoutInput> {
  const parsed = JSON.parse(new TextDecoder().decode(shell)) as SyncedShell;
  const projects = parsed.projects ?? [];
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
    const owner = repoFullName.trim().split("/")[0]?.trim().toLowerCase();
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
  const parsed = JSON.parse(new TextDecoder().decode(shell)) as SyncedShell;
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

/** Maps every thread (active or archived) in a machine's shell to its local project & git repo. */
export function syncedShellThreadProjectBindings(
  shell: ArrayBuffer,
): ReadonlyArray<SyncedThreadProjectBinding> {
  const parsed = JSON.parse(new TextDecoder().decode(shell)) as SyncedShell;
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
export function syncedShellListedThreads(shell: ArrayBuffer): ReadonlyArray<SyncedListedThread> {
  const parsed = JSON.parse(new TextDecoder().decode(shell)) as SyncedShell;
  const projectsById = new Map<string, SyncedProject>();
  for (const project of parsed.projects ?? []) {
    if (project.id) projectsById.set(project.id, project);
  }
  const out: SyncedListedThread[] = [];
  for (const thread of parsed.threads ?? []) {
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
