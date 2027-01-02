import { Link, useLocation, useNavigate, useRouter } from "@tanstack/react-router";
import {
  buildWorkstreamShareUrl,
  formatWorkstreamMarkdownLink,
} from "@t3tools/client-runtime/dockyard-references";
import {
  createSharedThreadProjectLookup,
  filterSharedThreads,
  type ResolvedSharedThreadProject,
} from "@t3tools/client-runtime/shared-threads";
import { pickableProjectGroups } from "@t3tools/client-runtime/state/project-grouping";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ContextMenuSource } from "@t3tools/contracts/ipc";
import {
  filterWorkstreams,
  isClosedWorkstreamStatus,
  resolveWorkstreamCoordinatorAvatarSeed,
  slugifyWorkstreamTitle,
  type FilterWorkstreamsThreadLike,
  type WorkstreamStatus,
} from "@t3tools/client-runtime/workstreams";
import { resolvePersistentAgentAvatarTint } from "@t3tools/shared/persistentAgentAvatar";
import * as Arr from "effect/Array";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import {
  ChevronDownIcon,
  EyeIcon,
  FolderGit2Icon,
  LockIcon,
  PlusIcon,
  StarIcon,
  XIcon,
} from "lucide-react";
import {
  type ComponentProps,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  useRef,
  useState,
} from "react";
import { requestConfirmDialog } from "~/confirmDialog";
import { contextMenuSourceOf, openContextMenuFromKeyboard } from "~/contextMenuSource";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useSidebarProjectGroups } from "~/hooks/useSidebarProjectGroups";
import { useThreadRouteTarget } from "~/hooks/useThreadRouteTarget";
import type { DockyardContext } from "~/lib/dockyardApi";
import { cn } from "~/lib/utils";
import { readLocalApi } from "~/localApi";
import {
  projectGroupsSpanEnvironments,
  type SidebarProjectSnapshot,
} from "~/sidebarProjectGrouping";
import { useProjects, useQuietThreadShell } from "~/state/entities";
import { useEnvironmentMachines, usePrimaryEnvironmentId } from "~/state/environments";
import type { Project } from "~/types";
import { useThreadSelectionStore } from "~/threadSelectionStore";
import { useUiStateStore } from "~/uiStateStore";
import { RemoteProjectIcon } from "../../ProjectFavicon";
import { useLocalDockyardLinkState } from "../../settings/DockyardMachines";
import { ProjectPicker } from "../../sidebar/SidebarProjectScopeMenu";
import { ThreadHoverCardTrigger } from "../../ThreadHoverCard";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { CheckboxMark } from "../../ui/checkbox";
import { ComboboxTrigger } from "../../ui/combobox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../ui/dialog";
import { Input } from "../../ui/input";
import { Label } from "../../ui/label";
import { Textarea } from "../../ui/textarea";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../../ui/select";
import {
  SidebarGroup,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebarMobile,
} from "../../ui/sidebar";
import { useSearchCollapsible } from "../../sidebar/useSearchCollapsible";
import { Spinner } from "../../ui/spinner";
import { toastManager } from "../../ui/toast";
import { TooltipScrollDismissArea } from "../../ui/tooltip";
import { DockyardMemberAvatar } from "../DockyardMemberAvatar";
import { useDockyardContext } from "../DockyardOrgSwitcher";
import { DockyardSignInSidebarItem, useDockyardSignInOffered } from "../DockyardSignInLink";
import { MentionTextarea } from "./MentionField";
import { extractMentionHandles } from "./mentions";
import { MentionsInboxButton } from "./MentionsInboxButton";
import {
  createMentions,
  createWorkstream,
  deleteWorkstream,
  linkWorkstreamThread,
  updateWorkstream,
  type ThreadAccessSummary,
  type WorkstreamSummary,
  type WorkstreamTemplate,
} from "./multiplayerApi";
import {
  applyWorkstreamDeleted,
  applyWorkstreamThreadsUpdated,
  applyWorkstreamUpserted,
  getWorkstreamsSnapshot,
  useCloudProjects,
  useOnlineOrgPeers,
  usePendingDraftWorkstreams,
  useSharedThreads,
  useThreadAccessById,
  useThreadPeers,
  useWorkstreamDetails,
  useWorkstreamPeers,
  useWorkstreams,
  type ActiveWorkstreamHighlight,
} from "./multiplayerLiveStore";
import { PeerAvatarStack } from "./PeerAvatarStack";
import { getPrimaryProjectRepoSlug } from "./threadLaunchTarget";
import { buildSidebarWorkstreamMenuItems } from "./workstreamActionMenu.logic";
import { WorkstreamAvatar } from "./WorkstreamAvatar";
import { resolveDockyardShareOrigin, WorkstreamChipHoverCard } from "./WorkstreamContextChip";
import { useStopWorkstreamCoordinator } from "./WorkstreamCoordinatorCard";

const ALL_ORG_TEAM_VALUE = "__org__";

function WorkstreamRenameInput({
  title,
  onTitleChange,
  onCommit,
  onCancel,
}: {
  readonly title: string;
  readonly onTitleChange: (title: string) => void;
  readonly onCommit: () => void;
  readonly onCancel: () => void;
}) {
  const settledRef = useRef(false);
  const gt = useGT();
  const handleKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    event.stopPropagation();
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter") {
      event.preventDefault();
      settledRef.current = true;
      onCommit();
    } else if (event.key === "Escape") {
      event.preventDefault();
      settledRef.current = true;
      onCancel();
    }
  };
  return (
    <input
      autoFocus
      value={title}
      dir="auto"
      aria-label={gt`Workstream title`}
      onChange={(event) => onTitleChange(event.target.value)}
      onFocus={(event) => event.currentTarget.select()}
      onKeyDown={handleKeyDown}
      onBlur={() => {
        if (!settledRef.current) onCommit();
      }}
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      onContextMenu={(event) => event.stopPropagation()}
      className="min-w-0 flex-1 rounded-sm bg-card px-1 text-xs font-medium text-card-foreground outline-none ring-1 ring-inset ring-input focus:ring-foreground"
    />
  );
}

function WorkstreamSidebarRow({
  workstream,
  active,
  filtered,
  workstreamHighlight,
  workstreamTint,
  isRenaming,
  renamingTitle,
  onRenameTitleChange,
  onCommitRename,
  onCancelRename,
  onSelect,
  onContextMenu,
}: {
  readonly workstream: WorkstreamSummary;
  readonly active: boolean;
  readonly filtered: boolean;
  readonly workstreamHighlight?: "active" | "peer" | undefined;
  readonly workstreamTint?: string | undefined;
  readonly isRenaming: boolean;
  readonly renamingTitle: string;
  readonly onRenameTitleChange: (title: string) => void;
  readonly onCommitRename: () => void;
  readonly onCancelRename: () => void;
  readonly onSelect: () => void;
  readonly onContextMenu: (
    workstream: WorkstreamSummary,
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => void;
}) {
  const peers = useWorkstreamPeers(workstream.id);
  const totalTasks = workstream.taskCount ?? 0;
  const doneTasks = workstream.doneTaskCount ?? 0;
  const isClosed = isClosedWorkstreamStatus(workstream.status);
  const effectiveHighlight = workstreamTint === undefined ? undefined : workstreamHighlight;
  const workstreamRowStyle =
    effectiveHighlight !== undefined && workstreamTint !== undefined
      ? ({ "--workstream-tint": workstreamTint } as React.CSSProperties)
      : undefined;
  const peerTextClassName =
    effectiveHighlight === "peer" ? "text-sidebar-foreground/90" : undefined;

  if (isRenaming) {
    return (
      <SidebarMenuItem>
        <SidebarMenuButton
          isActive={active}
          variant={filtered && !active ? "outline" : "default"}
          size="sm"
          data-workstream-filtered={filtered ? "true" : undefined}
          data-workstream-highlight={effectiveHighlight}
          style={workstreamRowStyle}
          className={peerTextClassName}
          render={<div />}
        >
          <WorkstreamAvatar workstream={workstream} size={16} className="size-4" />
          <WorkstreamRenameInput
            title={renamingTitle}
            onTitleChange={onRenameTitleChange}
            onCommit={onCommitRename}
            onCancel={onCancelRename}
          />
        </SidebarMenuButton>
      </SidebarMenuItem>
    );
  }

  const handleContextMenu = (event: ReactMouseEvent) => {
    event.preventDefault();
    onContextMenu(workstream, { x: event.clientX, y: event.clientY }, contextMenuSourceOf(event));
  };

  return (
    <SidebarMenuItem>
      <ThreadHoverCardTrigger
        card={<WorkstreamChipHoverCard workstream={workstream} />}
        render={
          <SidebarMenuButton
            isActive={active}
            variant={filtered && !active ? "outline" : "default"}
            size="sm"
            data-touch-menu
            data-workstream-filtered={filtered ? "true" : undefined}
            data-workstream-highlight={effectiveHighlight}
            style={workstreamRowStyle}
            className={peerTextClassName}
            onContextMenu={handleContextMenu}
            onKeyDown={openContextMenuFromKeyboard}
            render={
              <Link
                to="/workstreams/$workstreamId"
                params={{ workstreamId: workstream.id }}
                onClick={onSelect}
              />
            }
          />
        }
      >
        <WorkstreamAvatar workstream={workstream} size={16} className="size-4" />
        <span className={cn("min-w-0 flex-1 truncate", isClosed && "text-sidebar-foreground/75")}>
          {workstream.title}
        </span>
        {workstream.teamSlug ? (
          <span className="max-w-20 shrink-0 truncate font-mono text-3xs text-muted-foreground">
            @{workstream.teamSlug}
          </span>
        ) : null}
        {isClosed ? (
          <span className="shrink-0 text-3xs text-muted-foreground">
            {workstream.status === "completed" ? <T>Completed</T> : <T>Archived</T>}
          </span>
        ) : totalTasks > 0 ? (
          <span className="shrink-0 text-3xs tabular-nums text-muted-foreground">
            {doneTasks}/{totalTasks}
          </span>
        ) : null}
        {peers.length > 0 ? (
          <span className="shrink-0" onFocus={(event) => event.stopPropagation()}>
            <PeerAvatarStack peers={peers} size="xs" maxVisible={2} surface="sidebar" />
          </span>
        ) : null}
      </ThreadHoverCardTrigger>
    </SidebarMenuItem>
  );
}

function WorkstreamProjectPicker({
  selectedRepos,
  onAdd,
}: {
  readonly selectedRepos: readonly string[];
  readonly onAdd: (slug: string) => void;
}) {
  const gt = useGT();
  const groups = useSidebarProjectGroups();
  const cloudProjects = useCloudProjects();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const environmentMachineById = useEnvironmentMachines();
  const seen = new Set(selectedRepos.map((repo) => repo.toLowerCase()));
  const options: SidebarProjectSnapshot[] = [];
  for (const group of pickableProjectGroups(groups)) {
    if (group.isScratch) continue;
    // A sidebar group can include forks, while a workstream stores each owner/repo separately.
    const membersByRepo = Arr.groupBy(
      group.memberProjects.filter((member) => member.archivedAt == null),
      (member) => getPrimaryProjectRepoSlug(member).toLowerCase(),
    );
    const repos = Object.entries(membersByRepo);
    for (const [key, members] of repos) {
      if (seen.has(key)) continue;
      seen.add(key);
      const project = members[0];
      const repo = getPrimaryProjectRepoSlug(project);
      const name = repos.length > 1 ? project.title : group.displayName;
      options.push({
        ...group,
        ...project,
        projectKey: `repo:${key}`,
        displayName:
          key === name.toLowerCase() || key.endsWith(`/${name.toLowerCase()}`)
            ? repo
            : `${name} · ${repo}`,
        memberProjects: members,
      });
    }
  }

  const cloudOnlyRepos = cloudProjects.filter((project) => {
    if (project.archivedAt !== null || !project.repoFullName) return false;
    return !seen.has(project.repoFullName.toLowerCase());
  });

  if (options.length === 0 && cloudOnlyRepos.length === 0) return null;
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {options.length > 0 ? (
        <ProjectPicker
          scopeGroups={options}
          primaryEnvironmentId={primaryEnvironmentId}
          environmentMachineById={environmentMachineById}
          showProjectEnvironments={projectGroupsSpanEnvironments(groups)}
          onPick={(project) => onAdd(getPrimaryProjectRepoSlug(project))}
        >
          <ComboboxTrigger
            aria-label={gt`Add project`}
            render={<Button variant="outline" size="xs" />}
          >
            <T>+ Add project</T>
            <ChevronDownIcon />
          </ComboboxTrigger>
        </ProjectPicker>
      ) : null}
      {cloudOnlyRepos.map((project) => (
        <Button
          key={project.id}
          type="button"
          variant="outline"
          size="xs"
          onClick={() => {
            if (project.repoFullName) onAdd(project.repoFullName);
          }}
        >
          + {project.repoFullName}
        </Button>
      ))}
    </div>
  );
}

function CreateWorkstreamDialog({
  open,
  context,
  defaultProjectRepos,
  onClose,
}: {
  readonly open: boolean;
  readonly context: DockyardContext;
  readonly defaultProjectRepos?: ReadonlyArray<string> | null | undefined;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const projects = useProjects();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const routeTarget = useThreadRouteTarget();
  const routeThreadRef = routeTarget?.kind === "server" ? routeTarget.threadRef : null;
  const currentThread = useQuietThreadShell(routeThreadRef);

  const [title, setTitle] = useState("");
  const [goal, setGoal] = useState("");
  const [template, setTemplate] = useState<WorkstreamTemplate>("feature");
  const [teamSlugValue, setTeamSlugValue] = useState<string>(ALL_ORG_TEAM_VALUE);
  const [projectReposOverride, setProjectReposOverride] = useState<ReadonlyArray<string> | null>(
    null,
  );
  const [publishAsPersistentAgent, setPublishAsPersistentAgent] = useState(false);
  const [persistentAgentSlug, setPersistentAgentSlug] = useState("");
  const [persistentAgentDescription, setPersistentAgentDescription] = useState("");
  const [linkCurrentThread, setLinkCurrentThread] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const usableProjects = projects
    .filter((project) => project.archivedAt == null && project.isScratch !== true)
    .toSorted((a, b) => {
      const aPrimary = primaryEnvironmentId !== null && a.environmentId === primaryEnvironmentId;
      const bPrimary = primaryEnvironmentId !== null && b.environmentId === primaryEnvironmentId;
      if (aPrimary !== bPrimary) return aPrimary ? -1 : 1;
      return a.title.localeCompare(b.title);
    });

  const currentThreadProject = currentThread
    ? (usableProjects.find(
        (project) =>
          project.environmentId === currentThread.environmentId &&
          project.id === currentThread.projectId,
      ) ?? null)
    : null;
  const defaultProject = currentThreadProject ?? usableProjects[0];
  const selectedRepos =
    projectReposOverride ??
    (defaultProjectRepos != null
      ? defaultProjectRepos
      : defaultProject
        ? [getPrimaryProjectRepoSlug(defaultProject)]
        : []);

  const resetForm = () => {
    setTitle("");
    setGoal("");
    setTemplate("feature");
    setTeamSlugValue(ALL_ORG_TEAM_VALUE);
    setProjectReposOverride(null);
    setPublishAsPersistentAgent(false);
    setPersistentAgentSlug("");
    setPersistentAgentDescription("");
    setLinkCurrentThread(true);
    setError(null);
  };

  const handleClose = () => {
    if (submitting) return;
    resetForm();
    onClose();
  };

  const handleRemoveRepo = (slug: string) => {
    setProjectReposOverride(
      selectedRepos.filter((entry) => entry.toLowerCase() !== slug.toLowerCase()),
    );
  };

  const handleMakePrimaryRepo = (slug: string) => {
    const rest = selectedRepos.filter((entry) => entry.toLowerCase() !== slug.toLowerCase());
    setProjectReposOverride([slug, ...rest]);
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmedTitle = title.trim();
    if (!trimmedTitle || submitting) return;
    setSubmitting(true);
    setError(null);
    const selectedTeam =
      teamSlugValue === ALL_ORG_TEAM_VALUE
        ? null
        : (context.teams.find((team) => team.slug === teamSlugValue) ?? null);
    const trimmedGoal = goal.trim();
    const trimmedAgentSlug = persistentAgentSlug.trim();
    const trimmedAgentDescription = persistentAgentDescription.trim();
    const result = await createWorkstream({
      title: trimmedTitle,
      goal: trimmedGoal || undefined,
      template,
      ...(selectedTeam ? { teamId: selectedTeam.teamId, teamSlug: selectedTeam.slug } : {}),
      ...(selectedRepos.length > 0 ? { projectRepos: selectedRepos } : {}),
      ...(publishAsPersistentAgent
        ? {
            persistentAgent: {
              ...(trimmedAgentSlug ? { slug: trimmedAgentSlug } : {}),
              ...(trimmedAgentDescription ? { description: trimmedAgentDescription } : {}),
            },
          }
        : {}),
    });
    if (!result.ok) {
      setSubmitting(false);
      setError(result.error);
      return;
    }
    const createdWorkstream = result.data.workstream;
    applyWorkstreamUpserted(createdWorkstream);

    if (linkCurrentThread && currentThread) {
      const linkResult = await linkWorkstreamThread(createdWorkstream.id, {
        threadId: currentThread.id,
        environmentId: currentThread.environmentId,
        title: currentThread.title,
        branch: currentThread.branch,
      });
      if (linkResult.ok) {
        applyWorkstreamThreadsUpdated(
          createdWorkstream.id,
          linkResult.data.threads,
          linkResult.data.workstream,
        );
      }
    }

    if (trimmedGoal && extractMentionHandles(trimmedGoal).length > 0) {
      void createMentions({
        targetKind: "workstream",
        workstreamId: createdWorkstream.id,
        targetTitle: createdWorkstream.title,
        text: trimmedGoal,
      });
    }
    setSubmitting(false);
    resetForm();
    onClose();
    toastManager.add({
      type: "success",
      title: gt`Created workstream`,
      data: {
        about: formatWorkstreamMarkdownLink({
          workstreamId: createdWorkstream.id,
          title: createdWorkstream.title,
        }),
      },
    });
    void navigate({
      to: "/workstreams/$workstreamId",
      params: { workstreamId: createdWorkstream.id },
    });
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) handleClose();
      }}
    >
      <DialogPopup>
        <form className="flex min-h-0 flex-col" onSubmit={(event) => void handleSubmit(event)}>
          <DialogHeader>
            <DialogTitle>
              <T>New workstream</T>
            </DialogTitle>
            <DialogDescription>
              <T>Coordinate shared tasks, skills, checks, and threads across your organization.</T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="flex flex-col gap-3">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="workstream-title-input">
                  <T>Title</T>
                </Label>
                <Input
                  id="workstream-title-input"
                  autoFocus
                  placeholder={gt`e.g. Ship multiplayer sync`}
                  value={title}
                  onChange={(event) => setTitle(event.target.value)}
                />
              </div>

              <div className="flex flex-col gap-1.5">
                <Label htmlFor="workstream-goal-input">
                  <T>Goal</T>
                </Label>
                <MentionTextarea
                  id="workstream-goal-input"
                  rows={2}
                  placeholder={gt`What does done look like?`}
                  value={goal}
                  onValueChange={setGoal}
                />
              </div>

              {usableProjects.length > 0 || selectedRepos.length > 0 ? (
                <div className="flex flex-col gap-1.5">
                  <Label>
                    <T>Projects</T>
                  </Label>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {selectedRepos.map((repo, index) => {
                      const isPrimary = index === 0;
                      return (
                        <span
                          key={repo}
                          className={cn(
                            "inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-xs",
                            isPrimary
                              ? "border-primary/40 bg-primary/8 text-foreground"
                              : "border-border bg-muted/40 text-muted-foreground",
                          )}
                        >
                          <button
                            type="button"
                            aria-label={
                              isPrimary
                                ? gt`Primary project (default for new threads): ${{ repo }}`
                                : gt`Make ${{ repo }} primary project`
                            }
                            onClick={() => handleMakePrimaryRepo(repo)}
                            className="inline-flex cursor-pointer items-center gap-1 font-mono text-2xs"
                          >
                            {isPrimary ? (
                              <StarIcon className="size-3 fill-primary text-primary" />
                            ) : (
                              <FolderGit2Icon className="size-3 text-muted-foreground" />
                            )}
                            <span>{repo}</span>
                          </button>
                          <button
                            type="button"
                            aria-label={gt`Remove ${{ repo }}`}
                            onClick={() => handleRemoveRepo(repo)}
                            className="ml-0.5 cursor-pointer rounded-sm p-0.5 text-muted-foreground hover:text-foreground"
                          >
                            <XIcon className="size-3" />
                          </button>
                        </span>
                      );
                    })}
                    <WorkstreamProjectPicker
                      selectedRepos={selectedRepos}
                      onAdd={(repo) => setProjectReposOverride([...selectedRepos, repo])}
                    />
                  </div>
                </div>
              ) : null}

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="flex flex-col gap-1.5">
                  <Label>
                    <T>Template</T>
                  </Label>
                  <Select
                    value={template}
                    onValueChange={(value) => {
                      if (value) setTemplate(value as WorkstreamTemplate);
                    }}
                  >
                    <SelectTrigger size="sm">
                      <SelectValue>
                        {template === "feature" ? (
                          <T>Feature</T>
                        ) : template === "migration" ? (
                          <T>Migration</T>
                        ) : template === "bug_sweep" ? (
                          <T>Bug sweep</T>
                        ) : template === "research" ? (
                          <T>Research</T>
                        ) : (
                          <T>Custom</T>
                        )}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      <SelectItem value="feature">
                        <T>Feature</T>
                      </SelectItem>
                      <SelectItem value="migration">
                        <T>Migration</T>
                      </SelectItem>
                      <SelectItem value="bug_sweep">
                        <T>Bug sweep</T>
                      </SelectItem>
                      <SelectItem value="research">
                        <T>Research</T>
                      </SelectItem>
                      <SelectItem value="custom">
                        <T>Custom</T>
                      </SelectItem>
                    </SelectPopup>
                  </Select>
                </div>

                {context.teams.length > 0 ? (
                  <div className="flex flex-col gap-1.5">
                    <Label>
                      <T>Team</T>
                    </Label>
                    <Select
                      value={teamSlugValue}
                      onValueChange={(value) => {
                        if (value) setTeamSlugValue(value);
                      }}
                    >
                      <SelectTrigger size="sm">
                        <SelectValue>
                          {teamSlugValue === ALL_ORG_TEAM_VALUE ? (
                            <T>All org</T>
                          ) : (
                            `@${teamSlugValue}`
                          )}
                        </SelectValue>
                      </SelectTrigger>
                      <SelectPopup>
                        <SelectItem value={ALL_ORG_TEAM_VALUE}>
                          <T>All org</T>
                        </SelectItem>
                        {context.teams.map((team) => (
                          <SelectItem key={team.teamId} value={team.slug}>
                            @{team.slug}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  </div>
                ) : null}
              </div>

              <div className="flex flex-col gap-2 rounded-md border border-border/70 bg-muted/25 p-2.5">
                <button
                  type="button"
                  data-create-workstream-persistent-agent-toggle="true"
                  onClick={() => setPublishAsPersistentAgent((value) => !value)}
                  className="flex w-full cursor-pointer items-start gap-2 text-left text-xs"
                >
                  <span className="mt-0.5 shrink-0">
                    <CheckboxMark checked={publishAsPersistentAgent} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="font-medium text-foreground">
                      <T>Publish as persistent agent</T>
                    </div>
                    <div className="text-2xs text-muted-foreground">
                      <T>
                        Other threads across your organization see this workstream and file tasks
                        here for related issues.
                      </T>
                    </div>
                  </div>
                </button>
                {publishAsPersistentAgent ? (
                  <div className="flex flex-col gap-2 pl-6">
                    <div className="flex flex-col gap-1">
                      <Label htmlFor="workstream-agent-slug-input">
                        <T>Slug</T>
                      </Label>
                      <Input
                        id="workstream-agent-slug-input"
                        size="sm"
                        placeholder={title.trim() ? slugifyWorkstreamTitle(title) : "my-agent"}
                        value={persistentAgentSlug}
                        onChange={(event) => setPersistentAgentSlug(event.target.value)}
                      />
                    </div>
                    <div className="flex flex-col gap-1">
                      <Label htmlFor="workstream-agent-description-input">
                        <T>When to file tasks here</T>
                      </Label>
                      <Textarea
                        id="workstream-agent-description-input"
                        size="sm"
                        rows={2}
                        placeholder={gt`Defaults to the workstream goal if left blank`}
                        value={persistentAgentDescription}
                        onChange={(event) => setPersistentAgentDescription(event.target.value)}
                      />
                    </div>
                  </div>
                ) : null}
              </div>

              {currentThread ? (
                <button
                  type="button"
                  onClick={() => setLinkCurrentThread((value) => !value)}
                  className="flex w-full cursor-pointer items-start gap-2 rounded-md border border-border/70 bg-muted/25 px-2.5 py-2 text-left text-xs transition-colors hover:bg-accent/40"
                >
                  <span className="mt-0.5 shrink-0">
                    <CheckboxMark checked={linkCurrentThread} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-medium text-foreground">
                      <T>Move current thread into this workstream</T>
                    </div>
                    <div className="truncate text-2xs text-muted-foreground">
                      {currentThread.title} · <T>Shared with all workstream participants</T>
                    </div>
                  </div>
                </button>
              ) : null}

              {error ? (
                <p role="alert" className="text-xs text-destructive">
                  {error}
                </p>
              ) : null}
            </div>
          </DialogPanel>
          <DialogFooter>
            <Button size="sm" variant="ghost" disabled={submitting} onClick={handleClose}>
              <T>Cancel</T>
            </Button>
            <Button
              size="sm"
              type="submit"
              disabled={submitting || title.trim().length === 0}
              aria-busy={submitting}
            >
              {submitting ? <Spinner size="xs" /> : null}
              <T>Create</T>
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}

function SharedThreadSidebarRow({
  thread,
  resolvedProject,
  active,
  workstreamHighlight,
  workstreamTint,
  onSelect,
}: {
  readonly thread: ThreadAccessSummary;
  readonly resolvedProject: ResolvedSharedThreadProject<Project>;
  readonly active: boolean;
  readonly workstreamHighlight?: "active" | "peer" | undefined;
  readonly workstreamTint?: string | undefined;
  readonly onSelect: () => void;
}) {
  const gt = useGT();
  const peers = useThreadPeers(thread.threadId);
  const title = thread.title?.trim() || gt`Shared thread`;
  const effectiveHighlight = workstreamTint === undefined ? undefined : workstreamHighlight;
  const workstreamRowStyle =
    effectiveHighlight !== undefined && workstreamTint !== undefined
      ? ({ "--workstream-tint": workstreamTint } as React.CSSProperties)
      : undefined;
  const roleCue =
    thread.accessMode === "private" ? (
      <LockIcon aria-label={gt`Private`} className="size-3 shrink-0 text-muted-foreground/80" />
    ) : thread.myRole === "view" ? (
      <EyeIcon aria-label={gt`View only`} className="size-3 shrink-0 text-muted-foreground/80" />
    ) : null;

  const rowContent = (
    <>
      <DockyardMemberAvatar
        displayName={thread.ownerDisplayName}
        avatarUrl={thread.ownerAvatarUrl ?? null}
        size="xs"
        tone="info"
      />
      <RemoteProjectIcon
        projectIcon={resolvedProject.projectIcon}
        faviconDataUrl={resolvedProject.projectFaviconDataUrl}
        localProject={resolvedProject.localProject}
        projectTitle={resolvedProject.projectTitle}
        className="size-3.5 shrink-0"
      />
      <span className="min-w-0 flex-1 truncate">{title}</span>
      {peers.length > 0 ? (
        <PeerAvatarStack peers={peers} size="xs" maxVisible={2} surface="sidebar" />
      ) : null}
      {roleCue}
    </>
  );

  return (
    <SidebarMenuItem>
      {thread.environmentId ? (
        <SidebarMenuButton
          isActive={active}
          size="sm"
          data-workstream-highlight={effectiveHighlight}
          style={workstreamRowStyle}
          render={
            <Link
              to="/$environmentId/$threadId"
              params={{ environmentId: thread.environmentId, threadId: thread.threadId }}
              onClick={onSelect}
            />
          }
        >
          {rowContent}
        </SidebarMenuButton>
      ) : (
        <SidebarMenuButton
          isActive={active}
          size="sm"
          disabled
          data-workstream-highlight={effectiveHighlight}
          style={workstreamRowStyle}
        >
          {rowContent}
        </SidebarMenuButton>
      )}
    </SidebarMenuItem>
  );
}

/** A sidebar group whose heading folds its rows. */
function CollapsibleSidebarGroup({
  title,
  count,
  actions,
  scrolls = false,
  defaultExpanded = true,
  expanded: controlledExpanded,
  onToggleExpanded,
  children,
  ...props
}: {
  readonly title: ReactNode;
  readonly count: number;
  readonly actions?: ReactNode;
  /** Keeps a long list from pushing the threads below it out of view. */
  readonly scrolls?: boolean;
  readonly defaultExpanded?: boolean;
  readonly expanded?: boolean | undefined;
  readonly onToggleExpanded?: (() => void) | undefined;
  readonly children: ReactNode;
} & Omit<ComponentProps<typeof SidebarGroup>, "title" | "children">) {
  const [uncontrolledExpanded, setUncontrolledExpanded] = useState(defaultExpanded);
  const isExpanded = controlledExpanded ?? uncontrolledExpanded;
  const handleToggle = onToggleExpanded ?? (() => setUncontrolledExpanded((value) => !value));
  return (
    <SidebarGroup {...props}>
      <div className="flex items-center justify-between gap-1 px-1">
        <button
          type="button"
          aria-expanded={isExpanded}
          onClick={handleToggle}
          className="flex h-7 min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md px-1 text-left text-2xs font-semibold tracking-wider text-sidebar-muted-foreground uppercase transition-colors hover:text-sidebar-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <ChevronDownIcon
            aria-hidden
            className={cn("size-3 shrink-0 transition-transform", !isExpanded && "-rotate-90")}
          />
          <span className="truncate">{title}</span>
          {count > 0 ? (
            <Badge variant="secondary" size="sm">
              {count}
            </Badge>
          ) : null}
        </button>
        {actions}
      </div>
      {isExpanded && children ? (
        scrolls ? (
          <TooltipScrollDismissArea className="mt-0.5 max-h-48 overflow-y-auto">
            <SidebarMenu>{children}</SidebarMenu>
          </TooltipScrollDismissArea>
        ) : (
          <SidebarMenu className="mt-0.5">{children}</SidebarMenu>
        )
      ) : null}
    </SidebarGroup>
  );
}

function useCloseMobileSidebar() {
  const { isMobile, setOpenMobile } = useSidebarMobile();
  return () => {
    if (isMobile) setOpenMobile(false);
  };
}

function WorkstreamsSidebarGroup({
  count = 0,
  actions,
  expanded,
  onToggleExpanded,
  children,
}: {
  readonly count?: number;
  readonly actions?: ReactNode;
  readonly expanded?: boolean | undefined;
  readonly onToggleExpanded?: (() => void) | undefined;
  readonly children: ReactNode;
}) {
  return (
    <CollapsibleSidebarGroup
      data-multiplayer-workstreams-section="true"
      className="shrink-0"
      title={<T>Workstreams</T>}
      count={count}
      actions={actions}
      scrolls
      expanded={expanded}
      onToggleExpanded={onToggleExpanded}
    >
      {children}
    </CollapsibleSidebarGroup>
  );
}

function SharedThreadsSidebarGroup({
  count = 0,
  expanded,
  onToggleExpanded,
  children,
}: {
  readonly count?: number;
  readonly expanded?: boolean | undefined;
  readonly onToggleExpanded?: (() => void) | undefined;
  readonly children: ReactNode;
}) {
  return (
    <CollapsibleSidebarGroup
      data-shared-threads-section="true"
      title={<T>Shared Threads</T>}
      count={count}
      defaultExpanded={false}
      expanded={expanded}
      onToggleExpanded={onToggleExpanded}
    >
      {children}
    </CollapsibleSidebarGroup>
  );
}

export interface WorkstreamsSidebarSectionProps {
  readonly onWorkstreamScopeChange?: (() => void) | undefined;
  readonly scopedProjectGroups?: readonly SidebarProjectSnapshot[];
  readonly scopedProjectKeys?: ReadonlySet<string> | null;
  readonly searchQuery?: string;
  readonly threads?: ReadonlyArray<FilterWorkstreamsThreadLike>;
  readonly localProjects?: readonly Project[];
  readonly activeWorkstreamHighlight?: ActiveWorkstreamHighlight | null | undefined;
}

function WorkstreamsSidebarSectionConnected({
  context,
  onWorkstreamScopeChange,
  scopedProjectGroups,
  scopedProjectKeys = null,
  searchQuery,
  threads,
  localProjects,
  activeWorkstreamHighlight,
}: WorkstreamsSidebarSectionProps & {
  readonly context: DockyardContext;
}) {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const router = useRouter();
  const workstreams = useWorkstreams();
  const workstreamDetails = useWorkstreamDetails();
  const cloudProjects = useCloudProjects();
  const storeProjects = useProjects();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const linkState = useLocalDockyardLinkState(primaryEnvironmentId);
  const threadAccessById = useThreadAccessById();
  const pendingDraftWorkstreams = usePendingDraftWorkstreams();
  const onlinePeers = useOnlineOrgPeers();
  const closeMobileSidebar = useCloseMobileSidebar();
  const stopWorkstreamCoordinator = useStopWorkstreamCoordinator();
  const pathname = useLocation({ select: (location) => location.pathname });
  const sidebarWorkstreamScopeId = useUiStateStore((store) => store.sidebarWorkstreamScopeId);
  const setSidebarWorkstreamScopeId = useUiStateStore((store) => store.setSidebarWorkstreamScopeId);
  const clearSelection = useThreadSelectionStore((store) => store.clearSelection);
  const [createOpen, setCreateOpen] = useState(false);
  const [renamingWorkstream, setRenamingWorkstream] = useState<{
    readonly id: string;
    readonly originalTitle: string;
    readonly title: string;
  } | null>(null);

  const { copyToClipboard: copyWorkstreamLink } = useCopyToClipboard({
    target: {
      target: "workstream link",
      unavailableMessage: msg("Clipboard API is unavailable while copying workstream link."),
      failureMessage: msg("Failed to copy workstream link to the clipboard."),
    },
    onCopy: () => {
      toastManager.add({
        type: "success",
        title: gt`Workstream link copied`,
      });
    },
  });
  const { copyToClipboard: copyWorkstreamId } = useCopyToClipboard<{ workstreamId: string }>({
    target: {
      target: "workstream ID",
      unavailableMessage: msg("Clipboard API is unavailable while copying workstream ID."),
      failureMessage: msg("Failed to copy workstream ID to the clipboard."),
    },
    onCopy: ({ workstreamId }) => {
      toastManager.add({
        type: "success",
        title: gt`Workstream ID copied`,
        description: workstreamId,
      });
    },
  });

  const isSearching = (searchQuery ?? "").trim().length > 0;
  const { isExpanded, toggleExpanded } = useSearchCollapsible(true, isSearching);
  const visibleWorkstreams = isSearching
    ? workstreams.toSorted(
        (left, right) =>
          Number(isClosedWorkstreamStatus(left.status)) -
          Number(isClosedWorkstreamStatus(right.status)),
      )
    : workstreams.filter((item) => !isClosedWorkstreamStatus(item.status));
  const resolvedLocalProjects = localProjects ?? storeProjects;
  const scopedProjects = scopedProjectGroups?.flatMap((group) => group.memberProjects);
  const detailsById = new Map(
    [...workstreamDetails.entries()].map(([id, state]) => [id, state.detail] as const),
  );
  const filteredWorkstreams = filterWorkstreams(visibleWorkstreams, {
    scopedProjects,
    scopedProjectKeys,
    cloudProjects,
    localProjects: resolvedLocalProjects,
    detailsById,
    threads,
    threadAccessById,
    pendingDraftWorkstreams,
    searchQuery,
  });

  const hasProjectFilter =
    scopedProjectKeys !== null ||
    (scopedProjectGroups !== undefined && scopedProjectGroups.length > 0);
  const showGroup = !isSearching || filteredWorkstreams.length > 0;

  const commitWorkstreamRename = async () => {
    const current = renamingWorkstream;
    setRenamingWorkstream(null);
    if (!current) return;
    const trimmed = current.title.trim();
    if (!trimmed || trimmed === current.originalTitle) return;
    const result = await updateWorkstream(current.id, { title: trimmed });
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not rename workstream`,
        description: result.error,
        data: {
          about: formatWorkstreamMarkdownLink({
            workstreamId: current.id,
            title: current.originalTitle,
          }),
        },
      });
      return;
    }
    applyWorkstreamUpserted(result.data.workstream);
  };

  const restoreWorkstreamStatus = async (
    workstreamId: string,
    expectedStatus: WorkstreamStatus,
    restoreToStatus: WorkstreamStatus,
  ) => {
    const latest = getWorkstreamsSnapshot().find((item) => item.id === workstreamId);
    if (!latest || latest.status !== expectedStatus) return;
    const result = await updateWorkstream(workstreamId, { status: restoreToStatus });
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not update workstream`,
        description: result.error,
        data: {
          about: formatWorkstreamMarkdownLink({ workstreamId: workstreamId, title: latest.title }),
        },
      });
      return;
    }
    applyWorkstreamUpserted(result.data.workstream);
  };

  const changeWorkstreamStatus = async (ws: WorkstreamSummary, nextStatus: WorkstreamStatus) => {
    const current = getWorkstreamsSnapshot().find((item) => item.id === ws.id) ?? ws;
    if (current.status === nextStatus) return;
    const previousStatus = current.status;
    const result = await updateWorkstream(ws.id, { status: nextStatus });
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not update workstream`,
        description: result.error,
        data: {
          about: formatWorkstreamMarkdownLink({ workstreamId: ws.id, title: current.title }),
        },
      });
      return;
    }
    applyWorkstreamUpserted(result.data.workstream);
    if (
      isClosedWorkstreamStatus(nextStatus) &&
      useUiStateStore.getState().sidebarWorkstreamScopeId === ws.id
    ) {
      setSidebarWorkstreamScopeId(null);
    }
    if (nextStatus === "completed" || nextStatus === "archived") {
      toastManager.add({
        type: "success",
        title:
          nextStatus === "completed" ? gt`Marked workstream completed` : gt`Archived workstream`,
        data: {
          about: formatWorkstreamMarkdownLink({ workstreamId: ws.id, title: current.title }),
        },
        actionProps: {
          children: gt`Undo`,
          onClick: () => {
            void restoreWorkstreamStatus(ws.id, nextStatus, previousStatus);
          },
        },
      });
    }
  };

  const handleDeleteWorkstream = async (ws: WorkstreamSummary) => {
    const confirmed = await requestConfirmDialog(
      gt`Delete workstream "${{ title: ws.title }}"? Its tasks, checks, and notes will be permanently removed.`,
      { variant: "destructive" },
    );
    if (!confirmed) return;
    const result = await deleteWorkstream(ws.id);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not delete workstream`,
        description: result.error,
        data: { about: formatWorkstreamMarkdownLink({ workstreamId: ws.id, title: ws.title }) },
      });
      return;
    }
    applyWorkstreamDeleted(ws.id);
    if (useUiStateStore.getState().sidebarWorkstreamScopeId === ws.id) {
      setSidebarWorkstreamScopeId(null);
    }
    toastManager.add({ type: "success", title: gt`Deleted workstream` });
    const currentPathname = router.state.location.pathname;
    const isViewingDeleted =
      currentPathname === `/workstreams/${encodeURIComponent(ws.id)}` ||
      currentPathname === `/workstreams/${ws.id}`;
    if (isViewingDeleted) {
      void navigate({ to: "/" });
    }
  };

  const handleWorkstreamContextMenu = (
    ws: WorkstreamSummary,
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => {
    void (async () => {
      const api = readLocalApi();
      if (!api) return;
      const isFiltered = sidebarWorkstreamScopeId === ws.id;
      const coordinator = ws.coordinator ?? null;
      const activeCoordinatorThreadId =
        coordinator && coordinator.leaseState !== "released" ? coordinator.threadId : null;
      const detail = detailsById.get(ws.id) ?? null;
      const linkedCoordinator = activeCoordinatorThreadId
        ? detail?.coordinatorThread?.threadId === activeCoordinatorThreadId
          ? detail.coordinatorThread
          : (detail?.threads.find((thread) => thread.threadId === activeCoordinatorThreadId) ??
            null)
        : null;
      const coordinatorEnvId =
        linkedCoordinator?.environmentId ?? coordinator?.environmentId ?? null;
      const isCoordinatorOwner =
        activeCoordinatorThreadId !== null && coordinator?.ownerUserId === context.user.userId;
      const canOpenCoordinator =
        activeCoordinatorThreadId !== null &&
        coordinatorEnvId !== null &&
        (linkedCoordinator ? linkedCoordinator.myRole !== "none" : isCoordinatorOwner);

      const clicked = await settlePromise(() =>
        api.contextMenu.show(
          buildSidebarWorkstreamMenuItems(
            {
              status: ws.status,
              isFiltered,
              hasActiveCoordinator: activeCoordinatorThreadId !== null,
              canOpenCoordinator,
            },
            messages,
          ),
          position,
          source,
          { minWidth: 176 },
        ),
      );
      if (clicked._tag === "Failure" || clicked.value === null) return;
      switch (clicked.value) {
        case "filter-toggle":
          clearSelection();
          setSidebarWorkstreamScopeId(isFiltered ? null : ws.id);
          onWorkstreamScopeChange?.();
          closeMobileSidebar();
          return;
        case "status:active":
          await changeWorkstreamStatus(ws, "active");
          return;
        case "status:paused":
          await changeWorkstreamStatus(ws, "paused");
          return;
        case "status:completed":
          await changeWorkstreamStatus(ws, "completed");
          return;
        case "status:archived":
          await changeWorkstreamStatus(ws, "archived");
          return;
        case "rename":
          setRenamingWorkstream({ id: ws.id, originalTitle: ws.title, title: ws.title });
          return;
        case "open-coordinator":
          if (activeCoordinatorThreadId && coordinatorEnvId) {
            closeMobileSidebar();
            void navigate({
              to: "/$environmentId/$threadId",
              params: {
                environmentId: coordinatorEnvId,
                threadId: activeCoordinatorThreadId,
              },
            });
          }
          return;
        case "stop-coordinator": {
          const latest = getWorkstreamsSnapshot().find((item) => item.id === ws.id);
          const latestCoordinator = latest?.coordinator ?? null;
          const latestThreadId =
            latestCoordinator && latestCoordinator.leaseState !== "released"
              ? latestCoordinator.threadId
              : null;
          if (!latest || latestThreadId !== activeCoordinatorThreadId) return;
          await stopWorkstreamCoordinator(latest, {
            currentUserId: context.user.userId,
            openEnvironmentId: latestCoordinator?.environmentId ?? coordinatorEnvId,
          });
          return;
        }
        case "copy-link":
          copyWorkstreamLink(
            buildWorkstreamShareUrl({
              workstreamId: ws.id,
              origin: resolveDockyardShareOrigin(context, linkState?.origin),
            }),
            undefined,
          );
          return;
        case "copy-id":
          copyWorkstreamId(ws.id, { workstreamId: ws.id });
          return;
        case "delete":
          await handleDeleteWorkstream(ws);
          return;
      }
    })();
  };

  const defaultProjectRepos = (() => {
    if (!scopedProjectGroups || scopedProjectGroups.length === 0) return null;
    const seen = new Set<string>();
    const repos: string[] = [];
    for (const group of scopedProjectGroups) {
      if (group.isScratch) continue;
      for (const member of group.memberProjects) {
        if (member.archivedAt != null || member.isScratch) continue;
        const slug = getPrimaryProjectRepoSlug(member);
        const key = slug.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        repos.push(slug);
      }
    }
    return repos;
  })();

  return (
    <>
      {showGroup ? (
        <WorkstreamsSidebarGroup
          count={filteredWorkstreams.length}
          expanded={isExpanded}
          onToggleExpanded={toggleExpanded}
          actions={
            <div className="flex shrink-0 items-center gap-1.5">
              {onlinePeers.length > 0 ? (
                <PeerAvatarStack peers={onlinePeers} size="xs" maxVisible={2} surface="sidebar" />
              ) : null}
              <MentionsInboxButton onNavigate={closeMobileSidebar} />
              <Button
                size="icon-micro"
                variant="ghost-muted"
                aria-label={gt`New workstream`}
                onClick={() => setCreateOpen(true)}
              >
                <PlusIcon />
              </Button>
            </div>
          }
        >
          {filteredWorkstreams.length === 0 ? (
            hasProjectFilter ? null : (
              <SidebarMenuItem>
                <button
                  type="button"
                  onClick={() => setCreateOpen(true)}
                  className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-sidebar-muted-foreground transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
                >
                  <PlusIcon className="size-3 shrink-0" />
                  <span className="truncate">
                    <T>Create first workstream</T>
                  </span>
                </button>
              </SidebarMenuItem>
            )
          ) : (
            filteredWorkstreams.map((ws) => {
              const active =
                pathname === `/workstreams/${encodeURIComponent(ws.id)}` ||
                pathname === `/workstreams/${ws.id}`;
              const filtered = sidebarWorkstreamScopeId === ws.id;
              const isRenaming = renamingWorkstream?.id === ws.id;
              const workstreamHighlight = active
                ? "active"
                : activeWorkstreamHighlight?.workstreamId === ws.id
                  ? "peer"
                  : undefined;
              const workstreamTint =
                workstreamHighlight === "active"
                  ? resolvePersistentAgentAvatarTint(resolveWorkstreamCoordinatorAvatarSeed(ws))
                  : workstreamHighlight === "peer"
                    ? activeWorkstreamHighlight?.tint
                    : undefined;
              return (
                <WorkstreamSidebarRow
                  key={ws.id}
                  workstream={ws}
                  active={active}
                  filtered={filtered}
                  workstreamHighlight={workstreamHighlight}
                  workstreamTint={workstreamTint}
                  isRenaming={isRenaming}
                  renamingTitle={isRenaming ? renamingWorkstream.title : ws.title}
                  onRenameTitleChange={(nextTitle) =>
                    setRenamingWorkstream((current) =>
                      current?.id === ws.id ? { ...current, title: nextTitle } : current,
                    )
                  }
                  onCommitRename={() => void commitWorkstreamRename()}
                  onCancelRename={() => setRenamingWorkstream(null)}
                  onContextMenu={handleWorkstreamContextMenu}
                  onSelect={() => {
                    clearSelection();
                    // Clicking the already-open filtered workstream clears the filter without leaving it.
                    setSidebarWorkstreamScopeId(active && filtered ? null : ws.id);
                    onWorkstreamScopeChange?.();
                    closeMobileSidebar();
                  }}
                />
              );
            })
          )}
        </WorkstreamsSidebarGroup>
      ) : null}
      <CreateWorkstreamDialog
        open={createOpen}
        context={context}
        defaultProjectRepos={defaultProjectRepos}
        onClose={() => setCreateOpen(false)}
      />
    </>
  );
}

export interface SharedThreadsSidebarSectionProps {
  readonly scopedProjectGroups?: readonly SidebarProjectSnapshot[];
  readonly scopedProjectKeys?: ReadonlySet<string> | null;
  readonly scopedThreadIds?: ReadonlySet<string> | null | undefined;
  readonly excludedThreadIds?: ReadonlySet<string> | null | undefined;
  readonly excludedEnvironmentIds?: ReadonlySet<EnvironmentId>;
  readonly searchQuery?: string;
  readonly localProjects?: readonly Project[];
  readonly activeWorkstreamHighlight?: ActiveWorkstreamHighlight | null | undefined;
}

function SharedThreadsSidebarSectionConnected({
  context,
  scopedProjectGroups,
  scopedProjectKeys,
  scopedThreadIds,
  excludedThreadIds,
  excludedEnvironmentIds,
  searchQuery,
  localProjects,
  activeWorkstreamHighlight,
}: SharedThreadsSidebarSectionProps & { readonly context: DockyardContext }) {
  const allSharedThreads = useSharedThreads();
  const cloudProjects = useCloudProjects();
  const storeProjects = useProjects();
  const closeMobileSidebar = useCloseMobileSidebar();
  const pathname = useLocation({ select: (location) => location.pathname });
  const isSearching = (searchQuery ?? "").trim().length > 0;
  const { isExpanded, toggleExpanded } = useSearchCollapsible(false, isSearching);
  const [showAllSharedThreads, setShowAllSharedThreads] = useState(false);

  const sharedThreads =
    scopedThreadIds == null && excludedThreadIds == null
      ? allSharedThreads
      : allSharedThreads.filter(
          (thread) =>
            (scopedThreadIds == null || scopedThreadIds.has(thread.threadId)) &&
            (excludedThreadIds == null || !excludedThreadIds.has(thread.threadId)),
        );
  const resolvedLocalProjects = localProjects ?? storeProjects;
  const projectLookup = createSharedThreadProjectLookup(cloudProjects, resolvedLocalProjects);
  const scopedProjects = scopedProjectGroups?.flatMap((group) => group.memberProjects);
  const filteredSharedThreads = filterSharedThreads(sharedThreads, {
    selfUserId: context.user.userId,
    lookup: projectLookup,
    scopedProjects,
    scopedProjectKeys,
    cloudProjects,
    excludedEnvironmentIds,
    searchQuery,
  });

  if (filteredSharedThreads.length === 0) {
    return null;
  }

  const visibleSharedThreads = showAllSharedThreads
    ? filteredSharedThreads
    : filteredSharedThreads.slice(0, 8);

  return (
    <SharedThreadsSidebarGroup
      count={filteredSharedThreads.length}
      expanded={isExpanded}
      onToggleExpanded={toggleExpanded}
    >
      {visibleSharedThreads.map((thread) => {
        const encodedPath = thread.environmentId
          ? `/${encodeURIComponent(thread.environmentId)}/${encodeURIComponent(thread.threadId)}`
          : null;
        const rawPath = thread.environmentId ? `/${thread.environmentId}/${thread.threadId}` : null;
        const isActive =
          (encodedPath !== null && pathname === encodedPath) ||
          (rawPath !== null && pathname === rawPath);
        const workstreamHighlight =
          activeWorkstreamHighlight == null ||
          !activeWorkstreamHighlight.threadIds.has(thread.threadId)
            ? undefined
            : isActive
              ? "active"
              : "peer";
        return (
          <SharedThreadSidebarRow
            key={thread.threadId}
            thread={thread}
            resolvedProject={projectLookup.resolve(thread)}
            active={isActive}
            workstreamHighlight={workstreamHighlight}
            workstreamTint={
              workstreamHighlight !== undefined ? activeWorkstreamHighlight?.tint : undefined
            }
            onSelect={closeMobileSidebar}
          />
        );
      })}
      {filteredSharedThreads.length > 8 ? (
        <SidebarMenuItem>
          <button
            type="button"
            onClick={() => setShowAllSharedThreads((value) => !value)}
            className="flex w-full cursor-pointer items-center justify-center rounded-md px-2 py-1 text-2xs text-sidebar-muted-foreground transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
          >
            {showAllSharedThreads ? (
              <T>Show fewer</T>
            ) : (
              <T>
                Show all (<Var>{filteredSharedThreads.length}</Var>)
              </T>
            )}
          </button>
        </SidebarMenuItem>
      ) : null}
    </SharedThreadsSidebarGroup>
  );
}

export function WorkstreamsSidebarSection(props: WorkstreamsSidebarSectionProps = {}) {
  const context = useDockyardContext();
  const signInOffered = useDockyardSignInOffered();
  const closeMobileSidebar = useCloseMobileSidebar();
  if (context) {
    return <WorkstreamsSidebarSectionConnected {...props} context={context} />;
  }
  if (!signInOffered || (props.searchQuery ?? "").trim().length > 0) return null;
  return (
    <WorkstreamsSidebarGroup>
      <DockyardSignInSidebarItem onSelect={closeMobileSidebar} />
    </WorkstreamsSidebarGroup>
  );
}

export function SharedThreadsSidebarSection(props: SharedThreadsSidebarSectionProps = {}) {
  const context = useDockyardContext();
  const signInOffered = useDockyardSignInOffered();
  const closeMobileSidebar = useCloseMobileSidebar();
  if (context) return <SharedThreadsSidebarSectionConnected {...props} context={context} />;
  if (!signInOffered) return null;
  return (
    <SharedThreadsSidebarGroup>
      <DockyardSignInSidebarItem onSelect={closeMobileSidebar} />
    </SharedThreadsSidebarGroup>
  );
}
