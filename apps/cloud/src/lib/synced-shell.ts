import {
  cloudProjectRepoInfoFromIdentity,
  type CloudProjectMachineCheckoutInput,
} from "@t3tools/contracts/cloudProjects";
import type { RepositoryIdentity, ThreadEnvMode } from "@t3tools/contracts/environment";
import type { ProjectIconOverride, ProjectScript } from "@t3tools/contracts/project";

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
      scripts: Array.isArray(project.scripts) ? project.scripts : [],
      defaultThreadEnvMode: project.defaultThreadEnvMode ?? null,
      archived: project.archivedAt != null,
    });
  }
  return checkouts;
}

export function syncedRunningThreadsForMemory(
  shell: ArrayBuffer,
  filter: {
    readonly excludeThreadId?: string | undefined;
    readonly scopedToProject: boolean;
    readonly localProjectIds: ReadonlySet<string>;
    readonly repoCanonicalKey: string | null;
  },
): ReadonlyArray<{ readonly threadId: string; readonly activeRunId: string }> {
  const parsed = JSON.parse(new TextDecoder().decode(shell)) as SyncedShell;
  const projectsById = new Map<string, SyncedProject>();
  for (const project of parsed.projects ?? []) {
    projectsById.set(project.id, project);
  }
  const matches: Array<{ readonly threadId: string; readonly activeRunId: string }> = [];
  for (const thread of parsed.threads ?? []) {
    if (!thread.activeRunId) continue;
    if (filter.excludeThreadId && thread.id === filter.excludeThreadId) continue;
    if (thread.handoff?.state === "departed") continue;
    if (filter.scopedToProject) {
      let matched = filter.localProjectIds.has(thread.projectId);
      if (!matched && filter.repoCanonicalKey) {
        const localProject = projectsById.get(thread.projectId);
        const repo = cloudProjectRepoInfoFromIdentity(localProject?.repositoryIdentity);
        matched = repo.repoCanonicalKey === filter.repoCanonicalKey;
      }
      if (!matched) continue;
    }
    matches.push({ threadId: thread.id, activeRunId: thread.activeRunId });
  }
  return matches;
}

export interface SyncedListedThread {
  readonly threadId: string;
  readonly title: string;
}

/** Active top-level threads in a machine's shell (excludes subagents, side chats, workflow steps, and departed threads). */
export function syncedShellListedThreads(shell: ArrayBuffer): ReadonlyArray<SyncedListedThread> {
  const parsed = JSON.parse(new TextDecoder().decode(shell)) as SyncedShell;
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
    out.push({
      threadId: thread.id,
      title: thread.title?.trim() ?? "",
    });
  }
  return out;
}
