interface SyncedThread {
  readonly id: string;
  readonly projectId: string;
  readonly activeRunId?: string | null;
  readonly title?: string;
  readonly handoff?: { state: string; environmentId: string; threadId?: string };
}

/** The parts the cloud reads of the thread list that a machine keeps synced. */
interface SyncedShell {
  readonly threads?: ReadonlyArray<SyncedThread>;
  readonly archivedThreads?: ReadonlyArray<SyncedThread>;
  readonly projects?: ReadonlyArray<{
    readonly id: string;
    readonly repositoryIdentity?: {
      readonly canonicalKey: string;
      readonly origin?: { readonly canonicalKey: string };
    } | null;
  }>;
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
