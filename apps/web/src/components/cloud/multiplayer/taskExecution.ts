import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  GitRefName,
  TrimmedNonEmptyString,
  type EnvironmentId,
  type ModelSelection,
  type ProjectId,
  type RuntimeMode,
  type ServerConfig,
  type ServerProvider,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { part, plural, useGT } from "gt-react";
import { useState } from "react";
import { requestConfirmDialog } from "~/confirmDialog";
import { newMessageId, newThreadId, randomUUID } from "~/lib/utils";
import {
  resolveDefaultProviderModelSelection,
  resolveProjectDefaultProviderModelSelection,
} from "~/providerInstances";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useProjects } from "~/state/entities";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { orchestrationLaunchThread, projectsEnsureScratchCommand } from "~/state/orchestration";
import { environmentPresentations } from "~/state/presentation";
import { environmentServerConfigsAtom } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { toastManager } from "../../ui/toast";
import {
  claimWorkstreamTask,
  filePendingTaskSuggestion,
  linkWorkstreamThread,
  type OrgPickupableTask,
  type WorkstreamTaskCheckoutSnapshot,
} from "./multiplayerApi";
import {
  applyTaskUpdated,
  applyWorkstreamItemUpserted,
  applyWorkstreamThreadsUpdated,
  loadOrgTasks,
} from "./multiplayerLiveStore";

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

  const contextLines: string[] = [`- Workstream: ${task.workstreamTitle}`];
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

function normalizeRepoSlug(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let value = raw.trim().toLowerCase();
  if (!value) return null;
  value = value.replace(/\.git$/i, "");
  // Strip ssh/https host prefix if URL-like
  const sshMatch = /^[^@]+@[^:]+:(.+)$/.exec(value);
  if (sshMatch?.[1]) {
    value = sshMatch[1];
  } else if (/^[a-z]+:\/\//.test(value)) {
    const withoutScheme = value.replace(/^[a-z]+:\/\/[^/]+\//, "");
    if (withoutScheme !== value) {
      value = withoutScheme;
    }
  }
  const parts = value.split("/").filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
  }
  return parts[0] ?? null;
}

export function getPrimaryProjectRepoSlug(project: EnvironmentProject): string {
  const identity = project.repositoryIdentity;
  if (identity?.owner && identity.name) {
    return `${identity.owner}/${identity.name}`;
  }
  for (const candidate of [
    identity?.displayName,
    identity?.origin?.displayName,
    identity?.locator.remoteUrl,
    identity?.origin?.remoteUrl,
  ]) {
    const normalized = normalizeRepoSlug(candidate);
    if (normalized) return normalized;
  }
  return project.title.trim() || workspaceBasename(project.workspaceRoot);
}

export function matchLocalProjectByRepoSlug(
  repoSlug: string | null | undefined,
  projects: ReadonlyArray<EnvironmentProject>,
  primaryEnvironmentId: EnvironmentId | null,
): EnvironmentProject | null {
  const usableProjects = projects.filter(
    (project) => project.archivedAt == null && project.isScratch !== true,
  );
  const preferredOrder = usableProjects.toSorted((a, b) => {
    const aPrimary = primaryEnvironmentId !== null && a.environmentId === primaryEnvironmentId;
    const bPrimary = primaryEnvironmentId !== null && b.environmentId === primaryEnvironmentId;
    if (aPrimary !== bPrimary) return aPrimary ? -1 : 1;
    return 0;
  });
  const targetSlug = normalizeRepoSlug(repoSlug);
  const targetRepoName = targetSlug ? (targetSlug.split("/").at(-1) ?? targetSlug) : null;

  if (targetSlug) {
    const exactMatch = preferredOrder.find((project) => projectRepoSlugs(project).has(targetSlug));
    if (exactMatch) return exactMatch;
  }
  if (targetRepoName) {
    const basenameMatch = preferredOrder.find((project) => {
      if (workspaceBasename(project.workspaceRoot) === targetRepoName) return true;
      if (project.title.trim().toLowerCase() === targetRepoName) return true;
      return project.repositoryIdentity?.name?.toLowerCase() === targetRepoName;
    });
    if (basenameMatch) return basenameMatch;
  }
  return null;
}

function workspaceBasename(workspaceRoot: string): string {
  const trimmed = workspaceRoot.replace(/[\\/]+$/, "");
  const lastSlash = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return (lastSlash >= 0 ? trimmed.slice(lastSlash + 1) : trimmed).toLowerCase();
}

function projectRepoSlugs(project: EnvironmentProject): ReadonlySet<string> {
  const slugs = new Set<string>();
  const identity = project.repositoryIdentity;
  if (identity) {
    if (identity.owner && identity.name) {
      slugs.add(`${identity.owner}/${identity.name}`.toLowerCase());
    }
    for (const candidate of [
      identity.displayName,
      identity.canonicalKey,
      identity.locator.remoteUrl,
      identity.origin?.remoteUrl,
      identity.origin?.displayName,
      identity.origin?.canonicalKey,
    ]) {
      const normalized = normalizeRepoSlug(candidate);
      if (normalized) slugs.add(normalized);
    }
  }
  return slugs;
}

export type TaskExecutionTarget =
  | {
      readonly kind: "project";
      readonly project: EnvironmentProject;
    }
  | {
      readonly kind: "scratch";
      readonly environmentId: EnvironmentId;
    };

export function matchProjectForTask(
  task: OrgPickupableTask,
  projects: ReadonlyArray<EnvironmentProject>,
  primaryEnvironmentId: EnvironmentId | null,
  workstreamProjectRepos?: ReadonlyArray<string>,
): TaskExecutionTarget | null {
  const usableProjects = projects.filter(
    (project) => project.archivedAt == null && project.isScratch !== true,
  );
  const preferredOrder = usableProjects.toSorted((a, b) => {
    const aPrimary = primaryEnvironmentId !== null && a.environmentId === primaryEnvironmentId;
    const bPrimary = primaryEnvironmentId !== null && b.environmentId === primaryEnvironmentId;
    if (aPrimary !== bPrimary) return aPrimary ? -1 : 1;
    return 0;
  });

  const primaryCheckout = task.item.provenance?.checkouts[0] ?? null;
  const candidateSlugs = [
    primaryCheckout?.repoFullName,
    primaryCheckout?.remoteUrl,
    ...(workstreamProjectRepos ?? []),
  ];
  for (const candidate of candidateSlugs) {
    const matched = matchLocalProjectByRepoSlug(candidate, preferredOrder, primaryEnvironmentId);
    if (matched) {
      return { kind: "project", project: matched };
    }
  }

  const fallbackProject = preferredOrder[0];
  if (fallbackProject) {
    return { kind: "project", project: fallbackProject };
  }

  if (primaryEnvironmentId) {
    return { kind: "scratch", environmentId: primaryEnvironmentId };
  }

  return null;
}

function resolveLaunchModelSelection(
  providers: ReadonlyArray<ServerProvider>,
  serverConfig: ServerConfig | undefined,
  project: EnvironmentProject | null,
): ModelSelection | null {
  if (project?.defaultModelSelection) {
    const matched = resolveDefaultProviderModelSelection(providers, project.defaultModelSelection);
    if (matched) return matched;
  }
  const settings = serverConfig?.settings ?? DEFAULT_SERVER_SETTINGS;
  return (
    resolveProjectDefaultProviderModelSelection(providers, settings, project?.id ?? null) ??
    resolveDefaultProviderModelSelection(providers, null)
  );
}

export interface BeginWorkstreamTaskOptions {
  readonly workstreamGoal?: string | null | undefined;
  readonly workstreamProjectRepos?: ReadonlyArray<string> | undefined;
  readonly fileFirst?: boolean | undefined;
  readonly onStarted?: (() => void) | undefined;
}

export function useBeginWorkstreamTask() {
  const gt = useGT();
  const navigate = useNavigate();
  const projects = useProjects();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const runLaunchThread = useAtomCommand(orchestrationLaunchThread, { reportFailure: false });
  const runEnsureScratch = useAtomCommand(projectsEnsureScratchCommand, { reportFailure: false });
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

    const serverConfigs = appAtomRegistry.get(environmentServerConfigsAtom);
    const providersByEnv = appAtomRegistry.get(environmentPresentations.providersByEnvironmentAtom);
    const target = matchProjectForTask(
      claimedTask,
      projects,
      primaryEnvironmentId,
      options?.workstreamProjectRepos,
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

    const environmentId: EnvironmentId =
      target.kind === "project" ? target.project.environmentId : target.environmentId;
    const serverConfig = serverConfigs.get(environmentId);
    const providers = providersByEnv.get(environmentId) ?? [];

    let projectId: ProjectId;
    const matchedProject = target.kind === "project" ? target.project : null;
    if (matchedProject) {
      projectId = matchedProject.id;
    } else {
      const scratchResult = await runEnsureScratch({ environmentId, input: {} });
      if (scratchResult._tag !== "Success") {
        setBeginningTaskKey(null);
        toastManager.add({
          type: "info",
          title: gt`Task claimed`,
          description: gt`Claimed. Open Dockyard 7 on your computer to run with an agent, or mark complete manually.`,
        });
        return true;
      }
      projectId = scratchResult.value.projectId;
    }

    const modelSelection = resolveLaunchModelSelection(providers, serverConfig, matchedProject);
    if (!modelSelection) {
      setBeginningTaskKey(null);
      toastManager.add({
        type: "info",
        title: gt`Task claimed`,
        description: gt`Claimed. Open Dockyard 7 on your computer to run with an agent, or mark complete manually.`,
      });
      return true;
    }

    const runtimeMode: RuntimeMode =
      serverConfig?.managedPolicy?.limits?.maxRuntimeMode ?? "full-access";
    const handoffPrompt = buildTaskHandoffPrompt(claimedTask, options?.workstreamGoal);
    const threadId = newThreadId();
    const messageId = newMessageId();
    const threadTitleText = claimedTask.item.title.trim().slice(0, 120) || "Workstream task";
    const threadTitle = TrimmedNonEmptyString.make(threadTitleText);

    const canUseWorktree =
      matchedProject !== null &&
      matchedProject.repositoryIdentity != null &&
      serverConfig?.environment.capabilities.worktreeLaunchWithoutBaseRef === true;
    const sourceBranch = claimedTask.item.provenance?.checkouts[0]?.branch?.trim() || null;

    const launchWithStrategy = async (
      workspaceStrategy:
        | { readonly type: "root" }
        | { readonly type: "worktree"; readonly baseRef?: typeof GitRefName.Type },
    ) =>
      runLaunchThread({
        environmentId,
        input: {
          commandId: CommandId.make(`cmd-task-${randomUUID()}`),
          creationSource: "web",
          threadId,
          projectId,
          title: threadTitle,
          generateTitle: false,
          modelSelection,
          runtimeMode,
          interactionMode: "default",
          workspaceStrategy,
          initialMessage: {
            messageId,
            text: handoffPrompt,
            attachments: [],
          },
        },
      });

    let launchResult = canUseWorktree
      ? await launchWithStrategy({
          type: "worktree",
          ...(sourceBranch ? { baseRef: GitRefName.make(sourceBranch) } : {}),
        })
      : await launchWithStrategy({ type: "root" });

    if (launchResult._tag === "Failure" && canUseWorktree) {
      launchResult = await launchWithStrategy({ type: "root" });
    }

    setBeginningTaskKey(null);

    if (launchResult._tag !== "Success") {
      toastManager.add({
        type: "warning",
        title: gt`Task claimed`,
        description: gt`Could not start an agent thread automatically. Open Dockyard 7 on your computer or mark complete manually.`,
      });
      return true;
    }

    const launchedThreadId = launchResult.value.threadId;
    const launchedBranch = launchResult.value.projection.thread.branch ?? null;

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

    void linkWorkstreamThread(claimedTask.workstreamId, {
      threadId: launchedThreadId,
      environmentId,
      title: claimedTask.item.title,
      branch: launchedBranch,
      shareWithWorkstream: true,
    }).then((linkThreadResult) => {
      if (linkThreadResult.ok) {
        applyWorkstreamThreadsUpdated(
          claimedTask.workstreamId,
          linkThreadResult.data.threads,
          linkThreadResult.data.workstream,
        );
      }
    });

    options?.onStarted?.();
    void navigate({
      to: "/$environmentId/$threadId",
      params: {
        environmentId,
        threadId: launchedThreadId,
      },
    });
    return true;
  };

  return {
    beginTask,
    beginningTaskKey,
    isBeginningAny: beginningTaskKey !== null,
  };
}
