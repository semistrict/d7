import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  toCoordinatorModelSelection,
  type WorkstreamCoordinatorModelSelection,
  type WorkstreamThreadDefaults,
} from "@t3tools/client-runtime/workstreams";
import {
  CommandId,
  type EnvironmentId,
  GitRefName,
  type ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2ThreadLaunchInput } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { isRuntimeModeAbove, type RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ServerConfig, ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { isCoordinatorProviderUsable } from "@t3tools/shared/listedModels";
import { createModelSelection } from "@t3tools/shared/model";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { newThreadId, randomUUID } from "~/lib/utils";
import {
  resolveDefaultProviderModelSelection,
  resolveProjectDefaultProviderModelSelection,
} from "~/providerInstances";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { orchestrationLaunchThread, projectsEnsureScratchCommand } from "~/state/orchestration";
import { environmentPresentations } from "~/state/presentation";
import { environmentServerConfigsAtom } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";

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
  options?: { readonly exactOnly?: boolean | undefined },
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
  if (options?.exactOnly) {
    return null;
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

export function doesLocalProjectMatchRepoSlug(
  project: EnvironmentProject,
  repoSlug: string | null | undefined,
): boolean {
  const targetSlug = normalizeRepoSlug(repoSlug);
  if (!targetSlug) return false;
  if (projectRepoSlugs(project).has(targetSlug)) return true;
  if (targetSlug.includes("/")) return false;
  return (
    workspaceBasename(project.workspaceRoot) === targetSlug ||
    project.title.trim().toLowerCase() === targetSlug ||
    project.repositoryIdentity?.name?.toLowerCase() === targetSlug
  );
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

/** Where a thread that started from a teammate's work runs on this user's machines. */
export type LaunchTarget =
  | { readonly kind: "project"; readonly project: EnvironmentProject }
  | { readonly kind: "scratch"; readonly environmentId: EnvironmentId };

/**
 * Resolves a workstream's launch target from its configured repos, falling back to scratch
 * ("No project") instead of picking an unrelated local repository checkout.
 */
export function resolveWorkstreamProjectOrScratchTarget(
  projectRepos: ReadonlyArray<string> | null | undefined,
  projects: ReadonlyArray<EnvironmentProject>,
  primaryEnvironmentId: EnvironmentId | null,
): LaunchTarget | null {
  const usableProjects = projects.filter(
    (project) => project.archivedAt == null && project.isScratch !== true,
  );
  for (const repo of projectRepos ?? []) {
    const matched = matchLocalProjectByRepoSlug(repo, usableProjects, primaryEnvironmentId);
    if (matched) return { kind: "project", project: matched };
  }
  const scratchEnvironmentId =
    primaryEnvironmentId ??
    projects.find((project) => project.archivedAt == null)?.environmentId ??
    null;
  if (scratchEnvironmentId) {
    return { kind: "scratch", environmentId: scratchEnvironmentId };
  }
  return null;
}

export function resolveWorkstreamDefaultModelSelection(
  providers: ReadonlyArray<ServerProvider>,
  threadDefaults: WorkstreamThreadDefaults | null | undefined,
): ModelSelection | null {
  const configured = threadDefaults?.modelSelection;
  if (!configured) return null;
  const candidate = createModelSelection(
    ProviderInstanceId.make(configured.instanceId),
    configured.model,
    configured.effort ? [{ id: "reasoningEffort", value: configured.effort }] : undefined,
  );
  return resolveDefaultProviderModelSelection(providers, candidate);
}

function resolveLaunchModelSelection(
  providers: ReadonlyArray<ServerProvider>,
  serverConfig: ServerConfig | undefined,
  project: EnvironmentProject | null,
  threadDefaults?: WorkstreamThreadDefaults | null,
): ModelSelection | null {
  const workstreamModel = resolveWorkstreamDefaultModelSelection(providers, threadDefaults);
  if (workstreamModel) return workstreamModel;
  const settings = serverConfig?.settings ?? DEFAULT_SERVER_SETTINGS;
  const chosen = resolveProjectSettings(settings, project?.id ?? null, project ?? undefined)
    .settings.defaultModelSelection;
  if (chosen) {
    const matched = resolveDefaultProviderModelSelection(providers, chosen);
    if (matched) return matched;
  }
  return (
    resolveProjectDefaultProviderModelSelection(providers, settings, project?.id ?? null) ??
    resolveDefaultProviderModelSelection(providers, null)
  );
}

function matchSelectableModelSelection(
  providers: ReadonlyArray<ServerProvider>,
  selection: ModelSelection | null | undefined,
): ModelSelection | null {
  if (!selection) return null;
  const provider = providers.find((candidate) => candidate.instanceId === selection.instanceId);
  if (!provider || !isCoordinatorProviderUsable(provider)) return null;
  const matched = resolveDefaultProviderModelSelection(providers, selection);
  return matched && matched.instanceId === selection.instanceId ? matched : null;
}

export function resolveCoordinatorModelSelection(
  providers: ReadonlyArray<ServerProvider>,
  serverConfig: ServerConfig | undefined,
  project: EnvironmentProject | null,
  threadDefaults?: WorkstreamThreadDefaults | null,
  workstreamCoordinatorModelSelection?: WorkstreamCoordinatorModelSelection | null,
  activeCoordinatorModelSelection?: ModelSelection | null,
): ModelSelection | null {
  const savedWorkstreamModel = matchSelectableModelSelection(
    providers,
    toCoordinatorModelSelection(workstreamCoordinatorModelSelection),
  );
  if (savedWorkstreamModel) return savedWorkstreamModel;

  const activeModel = matchSelectableModelSelection(providers, activeCoordinatorModelSelection);
  if (activeModel) return activeModel;

  const savedCoordinatorModel = matchSelectableModelSelection(
    providers,
    serverConfig?.settings?.workstreamCoordinatorModelSelection ?? null,
  );
  if (savedCoordinatorModel) return savedCoordinatorModel;

  return resolveLaunchModelSelection(providers, serverConfig, project, threadDefaults);
}

export function resolveLaunchRuntimeMode(
  serverConfig: ServerConfig | undefined,
  threadDefaults?: WorkstreamThreadDefaults | null,
): RuntimeMode {
  const ceiling = serverConfig?.managedPolicy?.limits?.maxRuntimeMode;
  const requested: RuntimeMode =
    threadDefaults?.runtimeMode ?? serverConfig?.settings?.defaultRuntimeMode ?? "full-access";
  if (ceiling && isRuntimeModeAbove(requested, ceiling)) {
    return ceiling;
  }
  return requested;
}

export interface LaunchRequest extends Pick<
  OrchestrationV2ThreadLaunchInput,
  "history" | "initialMessage"
> {
  readonly threadId?: ThreadId | undefined;
  readonly title: string;
  /**
   * The branch the work was on; a checkout that lacks it starts from its current commit.
   * `fromOrigin` prefers the pushed branch, for work that lives on someone else's machine.
   */
  readonly base: { readonly branch: string; readonly fromOrigin: boolean } | null;
  readonly workspaceMode?: "root" | "worktree" | undefined;
  readonly threadDefaults?: WorkstreamThreadDefaults | null | undefined;
  readonly modelSelection?: ModelSelection | null | undefined;
}

export type LaunchOutcome =
  | {
      readonly ok: true;
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly branch: string | null;
      readonly runtimeMode: OrchestrationV2ThreadLaunchInput["runtimeMode"];
      readonly interactionMode: OrchestrationV2ThreadLaunchInput["interactionMode"];
      /** False when the checkout has no copy of the requested base branch. */
      readonly startedFromBase: boolean;
    }
  /** `unavailable`: the machine cannot run a thread now. `failed`: it refused this one. */
  | { readonly ok: false; readonly reason: "unavailable" | "failed" };

/** Starts a thread on a target with the user's own defaults, in a new worktree where it can. */
export function useLaunchOnTarget() {
  const runLaunchThread = useAtomCommand(orchestrationLaunchThread, { reportFailure: false });
  const runEnsureScratch = useAtomCommand(projectsEnsureScratchCommand, { reportFailure: false });

  return async (target: LaunchTarget, request: LaunchRequest): Promise<LaunchOutcome> => {
    const project = target.kind === "project" ? target.project : null;
    const environmentId =
      target.kind === "project" ? target.project.environmentId : target.environmentId;
    const serverConfig = appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId);
    const providers =
      appAtomRegistry.get(environmentPresentations.providersByEnvironmentAtom).get(environmentId) ??
      [];

    let projectId = project?.id;
    if (projectId === undefined) {
      const scratch = await runEnsureScratch({ environmentId, input: {} });
      if (scratch._tag !== "Success") return { ok: false, reason: "unavailable" };
      projectId = scratch.value.projectId;
    }
    const explicitModelSelection = request.modelSelection
      ? resolveDefaultProviderModelSelection(providers, request.modelSelection)
      : null;
    const modelSelection =
      explicitModelSelection ??
      resolveLaunchModelSelection(providers, serverConfig, project, request.threadDefaults);
    if (!modelSelection) return { ok: false, reason: "unavailable" };

    const runtimeMode = resolveLaunchRuntimeMode(serverConfig, request.threadDefaults);
    const { base, threadDefaults, workspaceMode } = request;
    const projectSettings = resolveProjectSettings(
      serverConfig?.settings ?? DEFAULT_SERVER_SETTINGS,
      project?.id ?? null,
      project ?? undefined,
    ).settings;
    const defaultStartFromOrigin =
      threadDefaults?.startFromOrigin ?? projectSettings.newWorktreesStartFromOrigin;
    const strategies: Array<OrchestrationV2ThreadLaunchInput["workspaceStrategy"]> = [];
    if (
      workspaceMode !== "root" &&
      threadDefaults?.envMode !== "local" &&
      project?.repositoryIdentity != null
    ) {
      if (base) {
        strategies.push({
          type: "worktree",
          baseRef: GitRefName.make(base.branch),
          startFromOrigin: base.fromOrigin,
        });
      } else if (threadDefaults?.baseBranch) {
        strategies.push({
          type: "worktree",
          baseRef: GitRefName.make(threadDefaults.baseBranch),
          startFromOrigin: defaultStartFromOrigin,
        });
      }
      strategies.push({
        type: "worktree",
        baseRef: GitRefName.make("HEAD"),
        startFromOrigin: defaultStartFromOrigin,
      });
    }
    strategies.push({ type: "root" });

    const threadId = request.threadId ?? newThreadId();
    for (const [index, workspaceStrategy] of strategies.entries()) {
      const result = await runLaunchThread({
        environmentId,
        input: {
          commandId: CommandId.make(`cmd-launch-${randomUUID()}`),
          creationSource: "web",
          threadId,
          projectId,
          title: TrimmedNonEmptyString.make(request.title),
          generateTitle: false,
          modelSelection,
          runtimeMode,
          interactionMode: "default",
          workspaceStrategy,
          ...(request.history === undefined ? {} : { history: request.history }),
          ...(request.initialMessage === undefined
            ? {}
            : { initialMessage: request.initialMessage }),
        },
      });
      if (result._tag === "Success") {
        return {
          ok: true,
          environmentId,
          threadId: result.value.threadId,
          branch: result.value.projection.thread.branch ?? null,
          runtimeMode: result.value.projection.thread.runtimeMode,
          interactionMode: result.value.projection.thread.interactionMode,
          startedFromBase: base === null || (index === 0 && workspaceStrategy.type === "worktree"),
        };
      }
    }
    return { ok: false, reason: "failed" };
  };
}
