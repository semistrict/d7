import {
  AuthOrchestrationOperateScope,
  CommandId,
  GitRefName,
  MessageId,
  TrimmedNonEmptyString,
  type EnvironmentId,
  type ModelSelection,
  type OrchestrationV2ThreadLaunchWorkspaceStrategy,
  type ProjectId,
  type ServerConfig,
  type ServerProvider,
  type ThreadId,
} from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { createModelSelection } from "@t3tools/shared/model";
import { useNavigate } from "@tanstack/react-router";
import { part, plural, T, useGT, Var } from "gt-react";
import {
  CheckIcon,
  ChevronDownIcon,
  EyeIcon,
  GitForkIcon,
  LaptopIcon,
  LockIcon,
  PlusIcon,
  UsersIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  forkDockyardThread,
  hasDockyardOrgPermission,
  refreshDockyardContextNow,
  type DockyardOrgMember,
  type DockyardTeam,
} from "~/lib/dockyardApi";
import { randomUUID } from "~/lib/utils";
import {
  getThreadForkContext,
  updateThreadAccess,
  type ThreadAccessMode,
  type ThreadAccessSummary,
  type ThreadForkContext,
  type UpdateThreadAccessInput,
} from "~/lib/workstreamsApi";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useProjects } from "~/state/entities";
import {
  readEnvironmentProviders,
  useConnectedEnvironmentIds,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "~/state/environments";
import { orchestrationLaunchThread, projectsEnsureScratchCommand } from "~/state/orchestration";
import { environmentServerConfigsAtom } from "~/state/server";
import { readEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { ReadOnlyComposerBar, ReadOnlyComposerLead } from "../chat/ReadOnlyComposerBar";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { DockyardMemberAvatar, formatDockyardMemberLabel } from "./DockyardMemberAvatar";
import { useDockyardContext } from "./DockyardOrgSwitcher";
import { DockyardThreadHeaderWorkstreamExtras } from "./workstreams/DockyardThreadPresence";
import {
  applyThreadAccessUpdated,
  isDockyardPrimaryEnvironment,
  useThreadAccess,
} from "./workstreams/workstreamsLiveStore";

function isEligibleCollaborator(
  member: DockyardOrgMember,
  selfUserId: string,
  existingIds: ReadonlySet<string>,
): boolean {
  if (!member.userId) return false;
  if (member.userId === selfUserId) return false;
  if (member.status !== "active") return false;
  if (existingIds.has(member.userId)) return false;
  const allRoles = [member.role, ...member.roles].map((slug) => slug.toLowerCase());
  const isAdmin =
    allRoles.includes("admin") ||
    allRoles.includes("owner") ||
    member.permissions.includes("org:manage");
  if (isAdmin) return true;
  if (member.permissions.length > 0) {
    return member.permissions.includes("threads:write");
  }
  return !allRoles.every(
    (slug) => slug === "viewer" || slug === "readonly" || slug === "read_only",
  );
}

function resolveLaunchModelSelection(
  providers: ReadonlyArray<ServerProvider>,
  config: ServerConfig | null | undefined,
): ModelSelection | null {
  const preferred = config?.settings.defaultModelSelection;
  if (preferred) {
    const provider = providers.find(
      (entry) =>
        entry.instanceId === preferred.instanceId && entry.enabled && entry.status === "ready",
    );
    if (provider) {
      return preferred;
    }
  }
  const readyProvider = providers.find(
    (entry) => entry.enabled && entry.status === "ready" && entry.models.length > 0,
  );
  const firstModel = readyProvider?.models[0];
  if (!readyProvider || !firstModel) return null;
  return createModelSelection(readyProvider.instanceId, firstModel.slug);
}

function findMatchingLocalProjectId(
  envProjects: ReadonlyArray<{
    readonly id: ProjectId;
    readonly title: string;
    readonly workspaceRoot: string;
  }>,
  context: ThreadForkContext,
): ProjectId | null {
  if (envProjects.length === 0) return null;
  if (context.projectId) {
    const exact = envProjects.find((project) => project.id === context.projectId);
    if (exact) return exact.id;
  }
  const repoSegment = context.repoFullName?.split("/").at(-1)?.trim().toLowerCase();
  if (repoSegment) {
    const byName = envProjects.find(
      (project) =>
        project.title.trim().toLowerCase() === repoSegment ||
        project.workspaceRoot.replace(/\/+$/, "").toLowerCase().endsWith(`/${repoSegment}`),
    );
    if (byName) return byName.id;
  }
  return null;
}

function useConnectedLocalEnvironments(sourceEnvironmentId: EnvironmentId) {
  const { environments } = useEnvironments();
  const connectedEnvironmentIds = useConnectedEnvironmentIds();
  const connectedIdSet = new Set(connectedEnvironmentIds);
  return environments.filter(
    (env) =>
      env.environmentId !== sourceEnvironmentId &&
      connectedIdSet.has(env.environmentId) &&
      readEnvironmentScope(env.environmentId, AuthOrchestrationOperateScope),
  );
}

function useDockyardForkAction(environmentId: EnvironmentId, threadId: ThreadId) {
  const gt = useGT();
  const navigate = useNavigate();
  const allProjects = useProjects();
  const runLaunchThread = useAtomCommand(orchestrationLaunchThread, {
    reportFailure: false,
  });
  const runEnsureScratch = useAtomCommand(projectsEnsureScratchCommand, {
    reportFailure: false,
  });
  const [forking, setForking] = useState(false);
  const activeThreadIdRef = useRef<ThreadId | null>(threadId);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks mounted threadId so post-await fork navigation skips unmounted or switched threads
  useEffect(() => {
    activeThreadIdRef.current = threadId;
    return () => {
      activeThreadIdRef.current = null;
    };
  }, [threadId]);

  const forkInDockyard = async () => {
    if (forking) return;
    const startedThreadId = threadId;
    setForking(true);
    const progressToast = toastManager.add({
      type: "loading",
      title: gt`Forking thread...`,
      description: gt`Creating your own copy of this thread`,
      timeout: 0,
    });
    const result = await forkDockyardThread(startedThreadId, { preserveWorkstream: true });
    toastManager.close(progressToast);
    if (activeThreadIdRef.current === startedThreadId) {
      setForking(false);
    }
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not fork thread`,
        description: result.error,
      });
      return;
    }
    toastManager.add({
      type: "success",
      title: gt`Forked thread into your workspace`,
    });
    if (activeThreadIdRef.current !== startedThreadId) return;
    void navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId, threadId: result.data.threadId as ThreadId },
    });
  };

  const forkOnEnvironment = async (targetEnvironmentId: EnvironmentId, label: string) => {
    if (forking) return;
    const startedThreadId = threadId;
    const serverConfig = appAtomRegistry.get(environmentServerConfigsAtom).get(targetEnvironmentId);
    const providers =
      readEnvironmentProviders(targetEnvironmentId) ?? serverConfig?.providers ?? [];
    const modelSelection = resolveLaunchModelSelection(providers, serverConfig);
    if (!modelSelection) {
      toastManager.add({
        type: "error",
        title: gt`No provider ready on ${{ environment: label }}`,
        description: gt`Connect a provider on that machine before forking.`,
      });
      return;
    }

    setForking(true);
    const progressToast = toastManager.add({
      type: "loading",
      title: gt`Forking to ${{ environment: label }}...`,
      timeout: 0,
    });

    const contextResult = await getThreadForkContext(startedThreadId);
    if (!contextResult.ok) {
      toastManager.close(progressToast);
      if (activeThreadIdRef.current === startedThreadId) setForking(false);
      toastManager.add({
        type: "error",
        title: gt`Could not fork thread`,
        description: contextResult.error,
      });
      return;
    }

    const forkContext = contextResult.data;
    const envProjects = allProjects.filter(
      (project) => project.environmentId === targetEnvironmentId,
    );
    const matchedProjectId = findMatchingLocalProjectId(envProjects, forkContext);
    let targetProjectId = matchedProjectId;

    if (!targetProjectId) {
      const scratchResult = await runEnsureScratch({
        environmentId: targetEnvironmentId,
        input: {},
      });
      if (scratchResult._tag !== "Success") {
        toastManager.close(progressToast);
        if (activeThreadIdRef.current === startedThreadId) setForking(false);
        const err = squashAtomCommandFailure(scratchResult);
        toastManager.add({
          type: "error",
          title: gt`Could not fork to ${{ environment: label }}`,
          description: err instanceof Error ? err.message : gt`Could not prepare workspace.`,
        });
        return;
      }
      targetProjectId = scratchResult.value.projectId;
    }

    const runtimeMode = serverConfig?.managedPolicy?.limits?.maxRuntimeMode ?? "approval-required";
    const handoffPrompt = forkContext.summaryPrompt.trim() || forkContext.transcriptMarkdown.trim();
    const branch = forkContext.branch?.trim() || null;

    const launchWithStrategy = (workspaceStrategy: OrchestrationV2ThreadLaunchWorkspaceStrategy) =>
      runLaunchThread({
        environmentId: targetEnvironmentId,
        input: {
          commandId: CommandId.make(randomUUID()),
          creationSource: "web",
          projectId: targetProjectId,
          title: TrimmedNonEmptyString.make(forkContext.title.trim() || "Forked thread"),
          generateTitle: false,
          modelSelection,
          runtimeMode,
          interactionMode: "default",
          workspaceStrategy,
          initialMessage: {
            messageId: MessageId.make(randomUUID()),
            text: handoffPrompt,
            attachments: [],
          },
        },
      });

    const preferredStrategy: OrchestrationV2ThreadLaunchWorkspaceStrategy =
      matchedProjectId && branch
        ? {
            type: "worktree",
            baseRef: GitRefName.make(branch),
            startFromOrigin: true,
          }
        : { type: "root" };

    let launchResult = await launchWithStrategy(preferredStrategy);
    if (launchResult._tag !== "Success" && preferredStrategy.type === "worktree") {
      launchResult = await launchWithStrategy({ type: "root" });
    }

    toastManager.close(progressToast);
    if (activeThreadIdRef.current === startedThreadId) {
      setForking(false);
    }

    if (launchResult._tag !== "Success") {
      const err = squashAtomCommandFailure(launchResult);
      toastManager.add({
        type: "error",
        title: gt`Could not fork to ${{ environment: label }}`,
        description: err instanceof Error ? err.message : gt`An error occurred.`,
      });
      return;
    }

    toastManager.add({
      type: "success",
      title: gt`Forked thread to ${{ environment: label }}`,
    });
    if (activeThreadIdRef.current !== startedThreadId) return;
    void navigate({
      to: "/$environmentId/$threadId",
      params: {
        environmentId: targetEnvironmentId,
        threadId: launchResult.value.threadId,
      },
    });
  };

  return { forking, forkInDockyard, forkOnEnvironment };
}

function renderRoleBadge(access: ThreadAccessSummary) {
  if (access.myRole === "view") {
    return (
      <Badge variant="outline" size="sm">
        <EyeIcon />
        {access.ownerDisplayName ? (
          <T>
            View only · <Var>{access.ownerDisplayName}</Var>
          </T>
        ) : (
          <T>View only</T>
        )}
      </Badge>
    );
  }
  if (access.myRole === "collaborate") {
    return (
      <Badge variant="info" size="sm">
        <UsersIcon />
        {access.ownerDisplayName ? (
          <T>
            Collaborator · <Var>{access.ownerDisplayName}</Var>
          </T>
        ) : (
          <T>Collaborator</T>
        )}
      </Badge>
    );
  }
  if (access.myRole === "none") {
    return (
      <Badge variant="outline" size="sm">
        <LockIcon />
        <T>Private</T>
      </Badge>
    );
  }
  return null;
}

function OwnerAccessPopover({
  threadId,
  access,
  selfUserId,
  members,
  teams,
}: {
  readonly threadId: ThreadId;
  readonly access: ThreadAccessSummary;
  readonly selfUserId: string;
  readonly members: ReadonlyArray<DockyardOrgMember>;
  readonly teams: ReadonlyArray<DockyardTeam>;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);

  const memberByUserId = new Map<string, DockyardOrgMember>();
  for (const member of members) {
    if (member.userId) {
      memberByUserId.set(member.userId, member);
    }
  }
  const teamById = new Map<string, DockyardTeam>();
  for (const team of teams) {
    teamById.set(team.teamId, team);
  }

  const collaboratorTeamIds = access.collaboratorTeamIds ?? [];
  const collaboratorSet = new Set(access.collaboratorUserIds);
  const collaboratorTeamSet = new Set(collaboratorTeamIds);
  const addableMembers = members.filter((member) =>
    isEligibleCollaborator(member, selfUserId, collaboratorSet),
  );
  const addableTeams = [...teams]
    .filter((team) => !collaboratorTeamSet.has(team.teamId))
    .toSorted((a, b) => {
      if (a.isMember !== b.isMember) return a.isMember ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

  const handleOpenChange = (nextOpen: boolean) => {
    setOpen(nextOpen);
    if (nextOpen && members.length === 0 && teams.length === 0) {
      void refreshDockyardContextNow();
    }
  };

  const saveAccess = async (
    patch: UpdateThreadAccessInput,
    messages: { readonly errorTitle: string; readonly successTitle: string },
  ) => {
    if (saving) return;
    setSaving(true);
    const result = await updateThreadAccess(threadId, patch);
    setSaving(false);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: messages.errorTitle,
        description: result.error,
      });
      return;
    }
    applyThreadAccessUpdated(result.data.access);
    toastManager.add({
      type: "success",
      title: messages.successTitle,
    });
  };

  const collaboratorCount = access.collaboratorUserIds.length + collaboratorTeamIds.length;
  const triggerIcon =
    access.accessMode === "private" ? (
      <LockIcon />
    ) : access.accessMode === "org_collaborate" || collaboratorCount > 0 ? (
      <UsersIcon />
    ) : (
      <EyeIcon />
    );
  const triggerLabel =
    access.accessMode === "private"
      ? gt`Private`
      : access.accessMode === "org_collaborate"
        ? gt`Org: Collaborate`
        : collaboratorCount > 0
          ? gt`${plural(
              { count: collaboratorCount },
              {
                one: part`${{ count: collaboratorCount }} collaborator`,
                other: part`${{ count: collaboratorCount }} collaborators`,
              },
            )}`
          : gt`Org: View only`;

  const visibilityOptions: ReadonlyArray<{
    readonly mode: ThreadAccessMode;
    readonly icon: typeof LockIcon;
    readonly title: string;
    readonly description: string;
    readonly successTitle: string;
  }> = [
    {
      mode: "private",
      icon: LockIcon,
      title: gt`Private`,
      description: gt`Only you can see and prompt this thread`,
      successTitle: gt`Thread set to Private`,
    },
    {
      mode: "org_view",
      icon: EyeIcon,
      title: gt`Org: View only`,
      description: gt`Default: teammates can watch and fork`,
      successTitle: gt`Thread set to Org: View only`,
    },
    {
      mode: "org_collaborate",
      icon: UsersIcon,
      title: gt`Org: Collaborate`,
      description: gt`Any org writer can prompt this thread`,
      successTitle: gt`Thread open for org collaboration`,
    },
  ];

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger
        render={
          <Button
            size="xs"
            variant="outline"
            disabled={saving}
            aria-label={gt`Thread access: ${{ state: triggerLabel }}`}
          />
        }
      >
        {saving ? <Spinner size="xs" /> : triggerIcon}
        <span>{triggerLabel}</span>
      </PopoverTrigger>
      <PopoverPopup width="md" padding="compact" align="end">
        <div className="space-y-3">
          <div className="space-y-1">
            <div className="px-1.5 text-2xs font-semibold uppercase tracking-wide text-muted-foreground">
              <T>Workspace visibility</T>
            </div>
            <div className="space-y-0.5">
              {visibilityOptions.map((option) => {
                const OptionIcon = option.icon;
                const active = access.accessMode === option.mode;
                return (
                  <button
                    key={option.mode}
                    type="button"
                    disabled={saving}
                    onClick={() => {
                      if (active) return;
                      void saveAccess(
                        { accessMode: option.mode },
                        {
                          errorTitle: gt`Could not update thread access`,
                          successTitle: option.successTitle,
                        },
                      );
                    }}
                    className={
                      active
                        ? "flex w-full cursor-pointer items-start gap-2 rounded-md bg-accent px-2 py-1.5 text-left text-accent-foreground transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                        : "flex w-full cursor-pointer items-start gap-2 rounded-md px-2 py-1.5 text-left text-foreground transition-colors hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    }
                  >
                    <OptionIcon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
                    <span className="min-w-0 flex-1">
                      <span className="block text-xs font-medium">{option.title}</span>
                      <span className="block text-2xs text-muted-foreground">
                        {option.description}
                      </span>
                    </span>
                    {active ? (
                      <CheckIcon className="mt-0.5 size-3.5 shrink-0 text-primary" />
                    ) : null}
                  </button>
                );
              })}
            </div>
          </div>

          {access.accessMode === "org_collaborate" ? (
            <p className="border-t border-border px-1.5 pt-2.5 text-2xs leading-relaxed text-muted-foreground">
              <T>All organization members with write access can already collaborate.</T>
            </p>
          ) : access.accessMode === "org_view" ? (
            <div className="space-y-2 border-t border-border pt-2.5">
              <div className="px-1.5 text-2xs font-semibold uppercase tracking-wide text-muted-foreground">
                <T>Collaborators</T>
              </div>

              {collaboratorTeamIds.length > 0 ? (
                <div className="flex flex-wrap gap-1 px-1">
                  {collaboratorTeamIds.map((teamId) => {
                    const team = teamById.get(teamId);
                    const teamLabel = team ? `@${team.slug}` : teamId;
                    return (
                      <span
                        key={teamId}
                        className="inline-flex items-center gap-1 rounded-full border border-border bg-secondary/60 py-0.5 pr-1 pl-2 text-2xs text-foreground"
                      >
                        <UsersIcon className="size-3 shrink-0 text-muted-foreground" />
                        <span className="truncate font-medium">
                          <T>
                            <Var>{teamLabel}</Var> · team
                          </T>
                        </span>
                        <Button
                          size="icon-tiny"
                          variant="ghost-muted"
                          disabled={saving}
                          aria-label={gt`Remove team ${{ name: teamLabel }} from collaborators`}
                          onClick={() =>
                            void saveAccess(
                              {
                                collaboratorTeamIds: collaboratorTeamIds.filter(
                                  (entry) => entry !== teamId,
                                ),
                              },
                              {
                                errorTitle: gt`Could not remove team collaborator`,
                                successTitle: gt`Removed team ${{ name: teamLabel }} from collaborators`,
                              },
                            )
                          }
                        >
                          <XIcon />
                        </Button>
                      </span>
                    );
                  })}
                </div>
              ) : null}

              {access.collaboratorUserIds.length > 0 ? (
                <ul className="space-y-1">
                  {access.collaboratorUserIds.map((userId) => {
                    const member = memberByUserId.get(userId);
                    const label = member ? formatDockyardMemberLabel(member) : userId;
                    return (
                      <li
                        key={userId}
                        className="flex items-center justify-between gap-2 rounded-md px-1.5 py-1"
                      >
                        <div className="flex min-w-0 items-center gap-1.5">
                          <DockyardMemberAvatar
                            displayName={label}
                            avatarUrl={member?.avatarUrl}
                            size="xs"
                          />
                          <span className="truncate text-xs text-foreground">{label}</span>
                        </div>
                        <Button
                          size="icon-micro"
                          variant="ghost-muted"
                          disabled={saving}
                          aria-label={gt`Remove ${{ name: label }} from collaborators`}
                          onClick={() =>
                            void saveAccess(
                              {
                                collaboratorUserIds: access.collaboratorUserIds.filter(
                                  (entry) => entry !== userId,
                                ),
                              },
                              {
                                errorTitle: gt`Could not remove collaborator`,
                                successTitle: gt`Removed ${{ name: label }} from collaborators`,
                              },
                            )
                          }
                        >
                          <XIcon />
                        </Button>
                      </li>
                    );
                  })}
                </ul>
              ) : null}

              {addableTeams.length > 0 || addableMembers.length > 0 ? (
                <div className="max-h-44 space-y-2 overflow-y-auto">
                  {addableTeams.length > 0 ? (
                    <div className="space-y-0.5">
                      <div className="px-1.5 text-3xs font-medium uppercase tracking-wide text-muted-foreground">
                        <T>Teams</T>
                      </div>
                      {addableTeams.map((team) => {
                        const teamLabel = `@${team.slug}`;
                        return (
                          <button
                            key={team.teamId}
                            type="button"
                            disabled={saving}
                            onClick={() =>
                              void saveAccess(
                                {
                                  collaboratorTeamIds: [...collaboratorTeamIds, team.teamId],
                                },
                                {
                                  errorTitle: gt`Could not add team collaborator`,
                                  successTitle: gt`Added team ${{ name: teamLabel }} as collaborator`,
                                },
                              )
                            }
                            className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-1.5 py-1 text-left text-xs text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60"
                          >
                            <span className="flex min-w-0 items-center gap-1.5">
                              <UsersIcon className="size-3.5 shrink-0 text-muted-foreground" />
                              <span className="truncate font-medium">{teamLabel}</span>
                              <span className="truncate text-2xs text-muted-foreground">
                                {team.name}
                              </span>
                            </span>
                            <PlusIcon className="size-3.5 shrink-0 text-muted-foreground" />
                          </button>
                        );
                      })}
                    </div>
                  ) : null}

                  {addableMembers.length > 0 ? (
                    <div className="space-y-0.5">
                      {teams.length > 0 ? (
                        <div className="px-1.5 text-3xs font-medium uppercase tracking-wide text-muted-foreground">
                          <T>Members</T>
                        </div>
                      ) : null}
                      {addableMembers.map((member) => {
                        const label = formatDockyardMemberLabel(member);
                        return (
                          <button
                            key={member.userId}
                            type="button"
                            disabled={saving}
                            onClick={() =>
                              void saveAccess(
                                {
                                  collaboratorUserIds: [
                                    ...access.collaboratorUserIds,
                                    member.userId,
                                  ],
                                },
                                {
                                  errorTitle: gt`Could not add collaborator`,
                                  successTitle: gt`Added ${{ name: label }} as collaborator`,
                                },
                              )
                            }
                            className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-1.5 py-1 text-left text-xs text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60"
                          >
                            <span className="flex min-w-0 items-center gap-1.5">
                              <DockyardMemberAvatar
                                displayName={label}
                                avatarUrl={member.avatarUrl}
                                size="xs"
                              />
                              <span className="truncate">{label}</span>
                            </span>
                            <PlusIcon className="size-3.5 shrink-0 text-muted-foreground" />
                          </button>
                        );
                      })}
                    </div>
                  ) : null}
                </div>
              ) : collaboratorCount === 0 ? (
                <p className="px-1.5 text-2xs text-muted-foreground">
                  <T>No other active teammates or teams available to add.</T>
                </p>
              ) : null}

              <p className="px-1.5 text-2xs leading-relaxed text-muted-foreground">
                <T>
                  Collaborators can prompt this thread; their messages are marked to the agent as
                  not the owner.
                </T>
              </p>
            </div>
          ) : null}
        </div>
      </PopoverPopup>
    </Popover>
  );
}

function DockyardForkControl({
  canForkInDockyard,
  connectedLocalEnvironments,
  forking,
  onForkInDockyard,
  onForkOnEnvironment,
}: {
  readonly canForkInDockyard: boolean;
  readonly connectedLocalEnvironments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }>;
  readonly forking: boolean;
  readonly onForkInDockyard: () => void;
  readonly onForkOnEnvironment: (environmentId: EnvironmentId, label: string) => void;
}) {
  const gt = useGT();
  const totalTargets = (canForkInDockyard ? 1 : 0) + connectedLocalEnvironments.length;
  if (totalTargets === 0) return null;

  // Single destination: 1-click immediate fork with zero menus or dialogs.
  if (totalTargets === 1) {
    if (canForkInDockyard) {
      return (
        <Button
          size="xs"
          variant="outline"
          disabled={forking}
          aria-label={gt`Fork thread`}
          onClick={onForkInDockyard}
        >
          {forking ? <Spinner size="xs" /> : <GitForkIcon />}
          {forking ? <T>Forking…</T> : <T>Fork</T>}
        </Button>
      );
    }
    const target = connectedLocalEnvironments[0]!;
    return (
      <Button
        size="xs"
        variant="outline"
        disabled={forking}
        aria-label={gt`Fork on ${{ environment: target.label }}`}
        onClick={() => onForkOnEnvironment(target.environmentId, target.label)}
      >
        {forking ? <Spinner size="xs" /> : <LaptopIcon />}
        <T>
          Fork on <Var>{target.label}</Var>
        </T>
      </Button>
    );
  }

  // Multiple live destinations: direct 1-click target list (no modal, no copy instructions).
  return (
    <Menu>
      <MenuTrigger
        render={
          <Button size="xs" variant="outline" disabled={forking} aria-label={gt`Fork thread`} />
        }
      >
        {forking ? <Spinner size="xs" /> : <GitForkIcon />}
        {forking ? <T>Forking…</T> : <T>Fork</T>}
        <ChevronDownIcon />
      </MenuTrigger>
      <MenuPopup align="end">
        {canForkInDockyard ? (
          <MenuItem disabled={forking} onClick={onForkInDockyard}>
            <GitForkIcon />
            <T>Fork in Dockyard</T>
          </MenuItem>
        ) : null}
        {connectedLocalEnvironments.map((env) => (
          <MenuItem
            key={env.environmentId}
            disabled={forking}
            onClick={() => onForkOnEnvironment(env.environmentId, env.label)}
          >
            <LaptopIcon />
            <T>
              Fork on <Var>{env.label}</Var>
            </T>
          </MenuItem>
        ))}
      </MenuPopup>
    </Menu>
  );
}

function DockyardThreadControlsInner({
  environmentId,
  threadId,
  projectId = null,
  branch = null,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly projectId?: string | null | undefined;
  readonly branch?: string | null | undefined;
}) {
  const context = useDockyardContext();
  const access = useThreadAccess(threadId);
  const connectedLocalEnvironments = useConnectedLocalEnvironments(environmentId);
  const { forking, forkInDockyard, forkOnEnvironment } = useDockyardForkAction(
    environmentId,
    threadId,
  );

  if (!context) return null;

  const canForkInDockyard = hasDockyardOrgPermission(context.activeOrg, "threads:write");

  return (
    <div className="flex shrink-0 items-center gap-1.5" data-dockyard-thread-controls="true">
      <DockyardThreadHeaderWorkstreamExtras
        environmentId={environmentId}
        threadId={threadId}
        projectId={projectId}
        branch={branch}
      />

      {access?.myRole === "owner" ? (
        <OwnerAccessPopover
          threadId={threadId}
          access={access}
          selfUserId={context.user.userId}
          members={context.members}
          teams={context.teams}
        />
      ) : access ? (
        renderRoleBadge(access)
      ) : null}

      {access?.myRole !== "none" ? (
        <DockyardForkControl
          canForkInDockyard={canForkInDockyard}
          connectedLocalEnvironments={connectedLocalEnvironments}
          forking={forking}
          onForkInDockyard={() => void forkInDockyard()}
          onForkOnEnvironment={(envId, label) => void forkOnEnvironment(envId, label)}
        />
      ) : null}
    </div>
  );
}

export function DockyardThreadControls(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly projectId?: string | null | undefined;
  readonly branch?: string | null | undefined;
}) {
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  if (!isDockyardPrimaryEnvironment(props.environmentId, primaryEnvironmentId)) return null;
  return <DockyardThreadControlsInner key={props.threadId} {...props} />;
}

export function DockyardReadOnlyThreadBar({
  environmentId,
  threadId,
  access,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly access: ThreadAccessSummary;
}) {
  const context = useDockyardContext();
  const connectedLocalEnvironments = useConnectedLocalEnvironments(environmentId);
  const { forking, forkInDockyard, forkOnEnvironment } = useDockyardForkAction(
    environmentId,
    threadId,
  );

  const isPrivate = access.myRole === "none";
  const canForkInDockyard = context
    ? hasDockyardOrgPermission(context.activeOrg, "threads:write")
    : false;
  const hasActions = !isPrivate && (canForkInDockyard || connectedLocalEnvironments.length > 0);

  return (
    <ReadOnlyComposerBar
      actions={
        hasActions ? (
          <div className="flex shrink-0 items-center gap-1.5">
            {canForkInDockyard ? (
              <Button
                size="xs"
                variant="outline"
                disabled={forking}
                onClick={() => void forkInDockyard()}
              >
                {forking ? <Spinner size="xs" /> : <GitForkIcon />}
                {forking ? <T>Forking…</T> : <T>Fork</T>}
              </Button>
            ) : null}
            {connectedLocalEnvironments.length === 1 ? (
              <Button
                size="xs"
                variant="secondary"
                disabled={forking}
                onClick={() =>
                  void forkOnEnvironment(
                    connectedLocalEnvironments[0]!.environmentId,
                    connectedLocalEnvironments[0]!.label,
                  )
                }
              >
                {forking ? <Spinner size="xs" /> : <LaptopIcon />}
                <T>
                  Fork on <Var>{connectedLocalEnvironments[0]!.label}</Var>
                </T>
              </Button>
            ) : connectedLocalEnvironments.length > 1 ? (
              <Menu>
                <MenuTrigger render={<Button size="xs" variant="secondary" disabled={forking} />}>
                  {forking ? <Spinner size="xs" /> : <LaptopIcon />}
                  <T>Fork on machine</T>
                  <ChevronDownIcon />
                </MenuTrigger>
                <MenuPopup align="end">
                  {connectedLocalEnvironments.map((env) => (
                    <MenuItem
                      key={env.environmentId}
                      disabled={forking}
                      onClick={() => void forkOnEnvironment(env.environmentId, env.label)}
                    >
                      <LaptopIcon />
                      <T>
                        Fork on <Var>{env.label}</Var>
                      </T>
                    </MenuItem>
                  ))}
                </MenuPopup>
              </Menu>
            ) : null}
          </div>
        ) : undefined
      }
    >
      <ReadOnlyComposerLead>
        {isPrivate ? (
          <LockIcon className="size-4 shrink-0 text-muted-foreground" />
        ) : (
          <EyeIcon className="size-4 shrink-0 text-muted-foreground" />
        )}
        <span className="min-w-0 truncate font-medium text-foreground">
          {isPrivate ? (
            <T>This thread is private</T>
          ) : access.ownerDisplayName ? (
            <T>
              Read-only · Owned by <Var>{access.ownerDisplayName}</Var>
            </T>
          ) : (
            <T>Read-only thread</T>
          )}
        </span>
      </ReadOnlyComposerLead>
    </ReadOnlyComposerBar>
  );
}
