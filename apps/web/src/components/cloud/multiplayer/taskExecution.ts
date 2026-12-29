import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useNavigate } from "@tanstack/react-router";
import { part, plural, useGT } from "gt-react";
import { useState } from "react";
import { requestConfirmDialog } from "~/confirmDialog";
import { newMessageId, newThreadId } from "~/lib/utils";
import { useProjects } from "~/state/entities";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { toastManager } from "../../ui/toast";
import {
  DEFAULT_THREAD_ACCESS_MODE,
  claimWorkstreamTask,
  filePendingTaskSuggestion,
  linkWorkstreamThread,
  updateThreadAccess,
  type OrgPickupableTask,
  type WorkstreamTaskCheckoutSnapshot,
  type WorkstreamThreadDefaults,
} from "./multiplayerApi";
import {
  applyTaskUpdated,
  applyThreadAccessUpdated,
  applyWorkstreamItemUpserted,
  applyWorkstreamThreadsUpdated,
  getWorkstreamsSnapshot,
  loadOrgTasks,
} from "./multiplayerLiveStore";
import {
  doesLocalProjectMatchRepoSlug,
  matchLocalProjectByRepoSlug,
  useLaunchOnTarget,
  type LaunchTarget,
} from "./threadLaunchTarget";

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
    `- Manage task status: use \`d7_task_action\` with \`workstreamId: "${task.workstreamId}"\` and \`itemId: "${item.id}"\` to mark it complete when done or release it if you are not continuing.`,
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
  readonly stayInWorkstream?: boolean | undefined;
  readonly fileFirst?: boolean | undefined;
  readonly onStarted?: (() => void) | undefined;
}

export function useBeginWorkstreamTask() {
  const gt = useGT();
  const navigate = useNavigate();
  const projects = useProjects();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const launchOnTarget = useLaunchOnTarget();
  const [beginningTaskKey, setBeginningTaskKey] = useState<string | null>(null);

  const beginTask = async (
    task: OrgPickupableTask,
    options?: BeginWorkstreamTaskOptions,
  ): Promise<boolean> => {
    const taskKey = `${task.workstreamId}:${task.item.id}`;
    if (beginningTaskKey !== null) return false;

    const shouldWarnFailingChecks =
      task.failingCheckCount > 0 && task.item.schedule?.gateMode !== "none";
    if (shouldWarnFailingChecks) {
      const failingLabel = gt`${plural(
        { count: task.failingCheckCount },
        {
          one: part`${{ count: task.failingCheckCount }} failing check`,
          other: part`${{ count: task.failingCheckCount }} failing checks`,
        },
      )}`;
      const confirmed = await requestConfirmDialog(
        gt`Begin "${{ title: task.item.title }}" with ${{ checks: failingLabel }}?\n${{ workstream: task.workstreamTitle }} currently has ${{ checks: failingLabel }}. Review the failing checks or continue anyway.`,
        {
          variant: "destructive",
          confirmLabel: gt`Continue anyway`,
          cancelLabel: gt`Cancel`,
        },
      );
      if (!confirmed) {
        return false;
      }
    }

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

    const claimResult = await claimWorkstreamTask(activeTask.workstreamId, activeTask.item.id);
    if (!claimResult.ok) {
      setBeginningTaskKey(null);
      if (claimResult.conflict || claimResult.status === 409) {
        const claimer = claimResult.claim?.displayName;
        toastManager.add({
          type: "warning",
          title: claimer
            ? gt`Already claimed by ${{ name: claimer }}`
            : gt`Task is already claimed`,
          description: claimResult.error,
        });
        void loadOrgTasks({ force: true });
        return false;
      }
      toastManager.add({
        type: "error",
        title: gt`Could not claim task`,
        description: claimResult.error,
      });
      return false;
    }

    const claimedTask = claimResult.data.task;
    applyTaskUpdated(claimedTask);
    applyWorkstreamItemUpserted(
      claimedTask.workstreamId,
      claimResult.data.item,
      claimResult.data.workstream,
    );

    const liveWorkstream =
      getWorkstreamsSnapshot().find((ws) => ws.id === claimedTask.workstreamId) ?? null;
    const effectiveProjectRepos = options?.workstreamProjectRepos ?? liveWorkstream?.projectRepos;
    const effectiveThreadDefaults =
      options?.workstreamThreadDefaults !== undefined
        ? options.workstreamThreadDefaults
        : (liveWorkstream?.threadDefaults ?? null);

    const target = matchProjectForTask(
      claimedTask,
      projects,
      primaryEnvironmentId,
      effectiveProjectRepos,
    );

    if (!target) {
      setBeginningTaskKey(null);
      toastManager.add({
        type: "info",
        title: gt`Task claimed`,
        description: gt`Claimed. Open Dockyard 7 on your computer to run with an agent, or mark complete manually.`,
      });
      return true;
    }

    const accessMode = effectiveThreadDefaults?.accessMode ?? DEFAULT_THREAD_ACCESS_MODE;
    const preallocatedThreadId = newThreadId();
    const targetEnvironmentId =
      target.kind === "project" ? target.project.environmentId : target.environmentId;
    // Persist visibility before launching the thread so a Private pick can never race with shell sync.
    const preAccessResult = await updateThreadAccess(preallocatedThreadId, {
      environmentId: targetEnvironmentId,
      title: claimedTask.item.title,
      accessMode,
    }).catch(() => null);
    if (preAccessResult?.ok) {
      applyThreadAccessUpdated(preAccessResult.data.access);
    } else if (accessMode === "private") {
      setBeginningTaskKey(null);
      toastManager.add({
        type: "error",
        title: gt`Task claimed: thread not started`,
        description:
          preAccessResult && !preAccessResult.ok
            ? preAccessResult.error
            : gt`Could not save private thread visibility before starting the agent.`,
      });
      return true;
    }

    const matchingCheckout =
      target.kind === "project"
        ? (claimedTask.item.provenance?.checkouts.find(
            (checkout) =>
              doesLocalProjectMatchRepoSlug(target.project, checkout.repoFullName) ||
              doesLocalProjectMatchRepoSlug(target.project, checkout.remoteUrl),
          ) ?? null)
        : null;
    const sourceBranch = matchingCheckout?.branch?.trim();
    const launched = await launchOnTarget(target, {
      threadId: preallocatedThreadId,
      title: claimedTask.item.title.trim().slice(0, 120) || gt`Workstream task`,
      base: sourceBranch ? { branch: sourceBranch, fromOrigin: false } : null,
      threadDefaults: effectiveThreadDefaults,
      initialMessage: {
        messageId: newMessageId(),
        text: buildTaskHandoffPrompt(claimedTask, options?.workstreamGoal ?? liveWorkstream?.goal),
        attachments: [],
      },
    });
    setBeginningTaskKey(null);

    if (!launched.ok) {
      toastManager.add(
        launched.reason === "unavailable"
          ? {
              type: "info",
              title: gt`Task claimed`,
              description: gt`Claimed. Open Dockyard 7 on your computer to run with an agent, or mark complete manually.`,
            }
          : {
              type: "warning",
              title: gt`Task claimed`,
              description: gt`Could not start an agent thread automatically. Open Dockyard 7 on your computer or mark complete manually.`,
            },
      );
      return true;
    }

    const { environmentId, threadId: launchedThreadId, branch: launchedBranch } = launched;

    void claimWorkstreamTask(claimedTask.workstreamId, claimedTask.item.id, {
      linkedThreadId: launchedThreadId,
      linkedEnvironmentId: environmentId,
    }).then((linkClaimResult) => {
      if (linkClaimResult.ok) {
        applyTaskUpdated(linkClaimResult.data.task);
        applyWorkstreamItemUpserted(
          claimedTask.workstreamId,
          linkClaimResult.data.item,
          linkClaimResult.data.workstream,
        );
      }
    });

    const accessPromise = preAccessResult?.ok
      ? Promise.resolve(preAccessResult)
      : updateThreadAccess(launchedThreadId, {
          environmentId,
          title: claimedTask.item.title,
          accessMode,
        }).then((accessResult) => {
          if (accessResult.ok) {
            applyThreadAccessUpdated(accessResult.data.access);
          }
          return accessResult;
        });

    void accessPromise
      .then(() =>
        linkWorkstreamThread(claimedTask.workstreamId, {
          threadId: launchedThreadId,
          environmentId,
          title: claimedTask.item.title,
          branch: launchedBranch,
          shareWithWorkstream: true,
          accessMode,
        }),
      )
      .then((linkThreadResult) => {
        if (linkThreadResult.ok) {
          applyWorkstreamThreadsUpdated(
            claimedTask.workstreamId,
            linkThreadResult.data.threads,
            linkThreadResult.data.workstream,
          );
        }
      });

    options?.onStarted?.();
    if (options?.stayInWorkstream) {
      toastManager.add({
        type: "success",
        title: gt`Started thread for "${{ title: claimedTask.item.title }}"`,
        actionProps: {
          children: gt`Open`,
          onClick: () => {
            void navigate({
              to: "/$environmentId/$threadId",
              params: {
                environmentId,
                threadId: launchedThreadId,
              },
            });
          },
        },
      });
    } else {
      void navigate({
        to: "/$environmentId/$threadId",
        params: {
          environmentId,
          threadId: launchedThreadId,
        },
      });
    }
    return true;
  };

  return {
    beginTask,
    beginningTaskKey,
    isBeginningAny: beginningTaskKey !== null,
  };
}
