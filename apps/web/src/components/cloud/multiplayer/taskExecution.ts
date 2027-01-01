import { formatWorkstreamMarkdownLink } from "@t3tools/client-runtime/dockyard-references";
import { isTaskBlocked } from "@t3tools/contracts/workstreams";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import { useGT } from "gt-react";
import { useState } from "react";
import { useNewThreadHandler } from "~/hooks/useHandleNewThread";
import { useProjects } from "~/state/entities";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { projectsEnsureScratchCommand } from "~/state/orchestration";
import { useAtomCommand } from "~/state/use-atom-command";
import { toastManager } from "../../ui/toast";
import { applyWorkstreamThreadDefaultsToDraft } from "./ComposerDraftMultiplayerControls";
import {
  filePendingTaskSuggestion,
  type OrgPickupableTask,
  type WorkstreamTaskCheckoutSnapshot,
  type WorkstreamThreadDefaults,
} from "./multiplayerApi";
import {
  applyTaskUpdated,
  applyWorkstreamItemUpserted,
  getWorkstreamsSnapshot,
  setPendingDraftWorkstream,
  setPendingDraftWorkstreamTask,
} from "./multiplayerLiveStore";
import { matchLocalProjectByRepoSlug, type LaunchTarget } from "./threadLaunchTarget";

const MAX_DIRTY_FILES_IN_PROMPT = 20;

function formatCheckoutPromptLine(checkout: WorkstreamTaskCheckoutSnapshot): string {
  const parts: string[] = [];
  if (checkout.repoFullName) {
    parts.push(checkout.repoFullName);
  }
  if (checkout.branch) {
    parts.push(`branch ${checkout.branch}`);
  }
  if (checkout.headSha) {
    parts.push(`@${checkout.headSha.slice(0, 7)}`);
  }
  const syncBits: string[] = [];
  if (checkout.aheadCount > 0) syncBits.push(`+${checkout.aheadCount} ahead`);
  if (checkout.behindCount > 0) syncBits.push(`-${checkout.behindCount} behind`);
  if (syncBits.length > 0) {
    parts.push(`(${syncBits.join(", ")})`);
  }
  return parts.join(" · ") || checkout.remoteUrl || "unknown checkout";
}

export function buildTaskHandoffPrompt(
  task: OrgPickupableTask,
  workstreamGoal?: string | null,
): string {
  const { item } = task;
  const trimmedTitle = item.title.trim();
  const trimmedPrompt = item.prompt?.trim() ?? "";
  const trimmedBody = item.body.trim();
  const trimmedGoal = workstreamGoal?.trim() ?? "";
  const provenance = item.provenance ?? null;

  const sections: string[] = [];

  if (trimmedPrompt) {
    if (trimmedTitle && trimmedTitle !== trimmedPrompt) {
      sections.push(`# Task: ${trimmedTitle}\n\n${trimmedPrompt}`);
    } else {
      sections.push(trimmedPrompt);
    }
  } else {
    sections.push(`# Task: ${trimmedTitle}`);
  }

  if (trimmedBody && trimmedBody !== trimmedPrompt) {
    sections.push(`## Details\n${trimmedBody}`);
  }

  const contextLines: string[] = [
    `- Workstream: ${task.workstreamTitle} (${task.workstreamId})`,
    `- Task ID: ${item.id}`,
    `- Manage task status: use \`d7.tasks.act\` in \`d7_transact\` with \`workstreamId: "${task.workstreamId}"\` and \`itemId: "${item.id}"\` to mark it complete when done or release it if you are not continuing.`,
  ];
  if (item.priority) {
    contextLines.push(`- Priority: ${item.priority}`);
  }
  if (item.projectRepos && item.projectRepos.length > 0) {
    contextLines.push(`- Projects: ${item.projectRepos.join(", ")}`);
  }
  if (item.tags && item.tags.length > 0) {
    contextLines.push(`- Tags: ${item.tags.join(", ")}`);
  }
  if (trimmedGoal) {
    contextLines.push(`- Goal: ${trimmedGoal}`);
  }
  if (task.totalCheckCount > 0) {
    const checkSummary = `${task.passingCheckCount}/${task.totalCheckCount} passing`;
    contextLines.push(
      task.failingCheckCount > 0
        ? `- Checks: ${checkSummary} (${task.failingCheckCount} failing; verify before proceeding)`
        : `- Checks: ${checkSummary}`,
    );
  }
  sections.push(`## Workstream Context\n${contextLines.join("\n")}`);

  if (provenance) {
    const provLines: string[] = [];
    if (provenance.filedByKind === "agent" && provenance.agent) {
      const modelBits = [
        provenance.agent.model,
        provenance.agent.effort ? `effort: ${provenance.agent.effort}` : null,
        provenance.agent.provider ? `provider: ${provenance.agent.provider}` : null,
      ].filter(Boolean);
      const agentLabel = provenance.agent.persistentAgentName
        ? `${provenance.agent.persistentAgentName} (${modelBits.join(", ")})`
        : modelBits.join(", ");
      provLines.push(
        `- Filed by: agent ${agentLabel}, controlled by ${provenance.controllingUserDisplayName}`,
      );
    } else {
      provLines.push(`- Filed by: ${provenance.controllingUserDisplayName}`);
    }

    if (provenance.source?.threadId) {
      const sourceBits = [
        provenance.source.threadTitle ? `"${provenance.source.threadTitle}"` : null,
        `thread ${provenance.source.threadId}`,
        provenance.source.machineLabel ? `on ${provenance.source.machineLabel}` : null,
      ].filter(Boolean);
      provLines.push(`- Source thread: ${sourceBits.join(" · ")}`);
    }

    for (const checkout of provenance.checkouts) {
      provLines.push(`- Checkout: ${formatCheckoutPromptLine(checkout)}`);
      if (checkout.isDirty) {
        const dirtyTotal =
          checkout.dirtyFiles.length ||
          checkout.stagedCount + checkout.unstagedCount + checkout.untrackedCount;
        provLines.push(
          `  - WARNING: Source checkout was dirty (${dirtyTotal} uncommitted ${dirtyTotal === 1 ? "file" : "files"} may not be in git history yet)`,
        );
        if (checkout.dirtyFiles.length > 0) {
          const shown = checkout.dirtyFiles.slice(0, MAX_DIRTY_FILES_IN_PROMPT);
          const extraCount = checkout.dirtyFiles.length - shown.length;
          const fileList = shown.map((file) => `\`${file}\``).join(", ");
          provLines.push(
            extraCount > 0
              ? `  - Modified files: ${fileList} (+${extraCount} more)`
              : `  - Modified files: ${fileList}`,
          );
        }
      }
    }

    if (provenance.relevantPaths.length > 0) {
      provLines.push(
        `- Relevant paths: ${provenance.relevantPaths.map((p) => `\`${p}\``).join(", ")}`,
      );
    }

    sections.push(`## Provenance\n${provLines.join("\n")}`);
  }

  return sections.join("\n\n");
}

export function matchProjectForTask(
  task: OrgPickupableTask,
  projects: ReadonlyArray<EnvironmentProject>,
  primaryEnvironmentId: EnvironmentId | null,
  workstreamProjectRepos?: ReadonlyArray<string>,
): LaunchTarget | null {
  const usableProjects = projects.filter(
    (project) => project.archivedAt == null && project.isScratch !== true,
  );
  const preferredOrder = usableProjects.toSorted((a, b) => {
    const aPrimary = primaryEnvironmentId !== null && a.environmentId === primaryEnvironmentId;
    const bPrimary = primaryEnvironmentId !== null && b.environmentId === primaryEnvironmentId;
    if (aPrimary !== bPrimary) return aPrimary ? -1 : 1;
    return 0;
  });

  const taskProjectRepos = task.item.projectRepos ?? [];
  const primaryCheckout = task.item.provenance?.checkouts[0] ?? null;
  const candidateGroups: ReadonlyArray<ReadonlyArray<string | null | undefined>> = [
    taskProjectRepos,
    [primaryCheckout?.repoFullName, primaryCheckout?.remoteUrl],
    workstreamProjectRepos ?? [],
  ];
  for (const group of candidateGroups) {
    // Prefer exact owner/repo identity across the entire group before falling back to basename.
    for (const candidate of group) {
      const exact = matchLocalProjectByRepoSlug(candidate, preferredOrder, primaryEnvironmentId, {
        exactOnly: true,
      });
      if (exact) {
        return { kind: "project", project: exact };
      }
    }
    for (const candidate of group) {
      if (candidate?.includes("/")) continue;
      const matched = matchLocalProjectByRepoSlug(candidate, preferredOrder, primaryEnvironmentId);
      if (matched) {
        return { kind: "project", project: matched };
      }
    }
  }
  // Last-resort basename fallback for qualified slugs when no exact owner/repo matched anywhere.
  for (const group of candidateGroups) {
    for (const candidate of group) {
      if (!candidate?.includes("/")) continue;
      const fallback = matchLocalProjectByRepoSlug(candidate, preferredOrder, primaryEnvironmentId);
      if (fallback) {
        return { kind: "project", project: fallback };
      }
    }
  }

  if (primaryEnvironmentId) {
    return { kind: "scratch", environmentId: primaryEnvironmentId };
  }

  return null;
}

export interface BeginWorkstreamTaskOptions {
  readonly workstreamGoal?: string | null | undefined;
  readonly workstreamProjectRepos?: ReadonlyArray<string> | undefined;
  readonly workstreamThreadDefaults?: WorkstreamThreadDefaults | null | undefined;
  readonly fileFirst?: boolean | undefined;
  readonly onStarted?: (() => void) | undefined;
}

export function useBeginWorkstreamTask() {
  const gt = useGT();
  const projects = useProjects();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const handleNewThread = useNewThreadHandler();
  const runEnsureScratch = useAtomCommand(projectsEnsureScratchCommand, { reportFailure: false });
  const [beginningTaskKey, setBeginningTaskKey] = useState<string | null>(null);

  const beginTask = async (
    task: OrgPickupableTask,
    options?: BeginWorkstreamTaskOptions,
  ): Promise<boolean> => {
    const taskKey = `${task.workstreamId}:${task.item.id}`;
    if (beginningTaskKey !== null || isTaskBlocked(task.item)) return false;

    setBeginningTaskKey(taskKey);

    let activeTask = task;
    if (options?.fileFirst || task.item.filingState === "pending") {
      const fileResult = await filePendingTaskSuggestion(task.workstreamId, task.item.id);
      if (!fileResult.ok) {
        setBeginningTaskKey(null);
        toastManager.add({
          type: "error",
          title: gt`Could not file task`,
          description: fileResult.error,
          data: {
            about: formatWorkstreamMarkdownLink({
              workstreamId: task.workstreamId,
              itemId: task.item.id,
              title: task.item.title,
            }),
          },
        });
        return false;
      }
      activeTask = fileResult.data.task;
      applyTaskUpdated(fileResult.data.task);
      applyWorkstreamItemUpserted(
        task.workstreamId,
        fileResult.data.item,
        fileResult.data.workstream,
      );
    }

    const liveWorkstream =
      getWorkstreamsSnapshot().find((ws) => ws.id === activeTask.workstreamId) ?? null;
    const effectiveProjectRepos = options?.workstreamProjectRepos ?? liveWorkstream?.projectRepos;
    const effectiveThreadDefaults =
      options?.workstreamThreadDefaults !== undefined
        ? options.workstreamThreadDefaults
        : (liveWorkstream?.threadDefaults ?? null);

    const target = matchProjectForTask(
      activeTask,
      projects,
      primaryEnvironmentId,
      effectiveProjectRepos,
    );

    let targetRef: ScopedProjectRef | null = null;
    if (target?.kind === "project") {
      targetRef = scopeProjectRef(target.project.environmentId, target.project.id);
    } else {
      const scratchEnvironmentId =
        target?.environmentId ??
        projects.find((project) => project.archivedAt == null)?.environmentId ??
        null;
      if (scratchEnvironmentId) {
        const existingScratch =
          projects.find(
            (project) =>
              project.archivedAt == null &&
              project.isScratch === true &&
              project.environmentId === scratchEnvironmentId,
          ) ?? null;
        if (existingScratch) {
          targetRef = scopeProjectRef(existingScratch.environmentId, existingScratch.id);
        } else {
          const scratchResult = await runEnsureScratch({
            environmentId: scratchEnvironmentId,
            input: {},
          });
          if (scratchResult._tag === "Success") {
            targetRef = scopeProjectRef(scratchEnvironmentId, scratchResult.value.projectId);
          }
        }
      }
    }

    if (!targetRef) {
      setBeginningTaskKey(null);
      toastManager.add({
        type: "info",
        title: gt`No connected environment available`,
        description: gt`Open Dockyard 7 on a connected computer to start a thread for this task.`,
        data: {
          about: formatWorkstreamMarkdownLink({
            workstreamId: activeTask.workstreamId,
            itemId: activeTask.item.id,
            title: activeTask.item.title,
          }),
        },
      });
      return false;
    }

    const handoffPrompt = buildTaskHandoffPrompt(
      activeTask,
      options?.workstreamGoal ?? liveWorkstream?.goal,
    );
    const created = await handleNewThread(targetRef, {
      ...(effectiveThreadDefaults?.envMode !== undefined
        ? { envMode: effectiveThreadDefaults.envMode }
        : {}),
      ...(effectiveThreadDefaults?.baseBranch
        ? { branch: effectiveThreadDefaults.baseBranch }
        : {}),
      ...(effectiveThreadDefaults?.startFromOrigin !== undefined
        ? { startFromOrigin: effectiveThreadDefaults.startFromOrigin }
        : {}),
      prompt: handoffPrompt,
    }).catch(() => null);
    setBeginningTaskKey(null);

    if (!created) {
      toastManager.add({
        type: "warning",
        title: gt`Could not open thread composer`,
        description: gt`Try opening a new thread and pasting the task details manually.`,
        data: {
          about: formatWorkstreamMarkdownLink({
            workstreamId: activeTask.workstreamId,
            itemId: activeTask.item.id,
            title: activeTask.item.title,
          }),
        },
      });
      return false;
    }

    setPendingDraftWorkstream(created.threadId, {
      id: activeTask.workstreamId,
      title: activeTask.workstreamTitle,
    });
    setPendingDraftWorkstreamTask(created.threadId, {
      workstreamId: activeTask.workstreamId,
      itemId: activeTask.item.id,
      title: activeTask.item.title,
    });
    applyWorkstreamThreadDefaultsToDraft({
      environmentId: targetRef.environmentId,
      threadId: created.threadId,
      draftId: created.draftId,
      threadDefaults: effectiveThreadDefaults,
    });

    options?.onStarted?.();
    return true;
  };

  return {
    beginTask,
    beginningTaskKey,
    isBeginningAny: beginningTaskKey !== null,
  };
}
