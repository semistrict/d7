import {
  DndContext,
  type DragEndEvent,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { restrictToParentElement, restrictToVerticalAxis } from "@dnd-kit/modifiers";
import {
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { formatWorkstreamMarkdownLink } from "@t3tools/client-runtime/dockyard-references";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  WORKSTREAM_TASK_PRIORITIES,
  applyRelativeTaskReorder,
  buildWorkstreamHomeData,
  collectWorkstreamTaskProjectFacets,
  collectWorkstreamTaskTagFacets,
  filterWorkstreamNotes,
  filterWorkstreamTasks,
  isOptimisticWorkstreamItemId,
  isWorkstreamTaskPriority,
  newOptimisticWorkstreamItemId,
  normalizeWorkstreamTaskStatus,
  overlayLocalWorkstreamThreads,
  partitionWorkstreamTasks,
  planRelativeTaskDragReorder,
  planRelativeTaskMenuMove,
  type WorkstreamHomeSectionFilter,
  type WorkstreamNoteSort,
  type WorkstreamTaskRelativeReorder,
} from "@t3tools/client-runtime/workstreams";
import {
  isTaskBlocked,
  type TaskRelation,
  isClosedWorkstreamStatus,
  isWorkstreamCoordinatorAvatarSeed,
  isWorkstreamCoordinatorThreadId,
} from "@t3tools/contracts/workstreams";
import { Link, Navigate, useNavigate } from "@tanstack/react-router";
import { part, plural, T, useGT, Var } from "gt-react";
import {
  ArrowDownIcon,
  ArrowDownToLineIcon,
  ArrowRightIcon,
  ArrowUpIcon,
  ArrowUpToLineIcon,
  BellRingIcon,
  CalendarClockIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  CircleDotIcon,
  ClockIcon,
  CopyIcon,
  EllipsisIcon,
  FolderGit2Icon,
  GripVerticalIcon,
  HandIcon,
  Link2Icon,
  ListFilterIcon,
  LogOutIcon,
  MessageSquareIcon,
  PauseIcon,
  PencilIcon,
  PlayIcon,
  PlusIcon,
  SearchIcon,
  SlidersHorizontalIcon,
  StarIcon,
  StickyNoteIcon,
  TagIcon,
  Trash2Icon,
  Undo2Icon,
  UserPlusIcon,
  UsersIcon,
  XIcon,
} from "lucide-react";
import { useAtomValue } from "@effect/atom-react";
import { useEffect, useRef, useState } from "react";
import { requestConfirmDialog } from "~/confirmDialog";
import { isElectron } from "~/env";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useNewThreadHandler } from "~/hooks/useHandleNewThread";
import { useRightPanelSheetLayout } from "~/hooks/useRightPanelSheetLayout";
import { shortcutLabelForCommand } from "~/keybindings";
import type { DockyardContext } from "~/lib/dockyardApi";
import {
  selectSelectedRightPanelSurface,
  selectThreadRightPanelState,
  useRightPanelStore,
  workstreamPanelRef,
} from "~/rightPanelStore";
import { useProjects, useQuietThreadShells } from "~/state/entities";
import {
  useConnectedEnvironmentIds,
  usePrimaryEnvironmentId,
  usePullRequestsSupported,
} from "~/state/environments";
import { projectsEnsureScratchCommand } from "~/state/orchestration";
import { primaryServerKeybindingsAtom } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { cn } from "~/lib/utils";
import { PanelLayoutControls } from "../../chat/PanelLayoutControls";
import { DockyardMemberAvatar, formatDockyardMemberLabel } from "../DockyardMemberAvatar";
import { useDockyardContext } from "../DockyardOrgSwitcher";
import { DOCKYARD_SIGN_IN_TARGET, useDockyardSignInOffered } from "../DockyardSignInLink";
import { WorkspacePageHeader } from "../../WorkspacePageHeader";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { CheckboxMark } from "../../ui/checkbox";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "../../ui/empty";
import { Input } from "../../ui/input";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../../ui/input-group";
import {
  Menu,
  MenuCheckboxItem,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuItemDetail,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "../../ui/menu";
import { Popover, PopoverPopup, PopoverTrigger } from "../../ui/popover";
import { ScrollArea } from "../../ui/scroll-area";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../../ui/select";
import { SharedTooltipTrigger } from "../../ui/shared-tooltip";
import { SidebarInset } from "../../ui/sidebar";
import { Spinner } from "../../ui/spinner";
import { toastManager } from "../../ui/toast";
import { applyWorkstreamThreadDefaultsToDraft } from "./ComposerDraftMultiplayerControls";
import { MentionInput, MentionTextarea } from "./MentionField";
import { extractMentionHandles } from "./mentions";
import {
  claimWorkstreamTask,
  completeWorkstreamTask,
  createMentions,
  createWorkstreamItem,
  deleteWorkstream,
  deleteWorkstreamItem,
  linkWorkstreamThread,
  markMentionsRead,
  pauseWorkstreamTask,
  releaseWorkstreamTask,
  reorderWorkstreamTasks,
  setTaskLink,
  snoozeWorkstreamTask,
  unlinkWorkstreamThread,
  updateWorkstream,
  updateWorkstreamItem,
  updateWorkstreamParticipants,
  type OrgPickupableTask,
  type OrgPresencePeer,
  type UninvitedMentionCandidate,
  type WorkstreamItemRecord,
  type WorkstreamLinkedThread,
  type WorkstreamStatus,
  type WorkstreamSummary,
  type WorkstreamTaskPriority,
  type WorkstreamTaskPriorityFilter,
  type WorkstreamTaskScheduleInput,
  type WorkstreamTaskStatus,
  type WorkstreamTaskTriggerKind,
} from "./multiplayerApi";
import {
  applyMentionsRead,
  applyTaskUpdated,
  applyWorkstreamDeleted,
  applyWorkstreamItemDeleted,
  applyWorkstreamItemsReordered,
  applyWorkstreamItemUpserted,
  applyWorkstreamThreadsUpdated,
  applyWorkstreamUpserted,
  beginOptimisticWorkstreamUpdate,
  loadOrgTasks,
  loadWorkstreamDetail,
  popActivePresence,
  pushActivePresence,
  setPendingDraftWorkstream,
  startFollowingPeer,
  stopFollowingPeer,
  useFollowingUserId,
  useMentions,
  useWorkstreamDetail,
  useWorkstreamMergedInto,
  useWorkstreamPeers,
} from "./multiplayerLiveStore";
import { PeerAvatarStack } from "./PeerAvatarStack";
import { useBeginWorkstreamTask } from "./taskExecution";
import {
  TaskProjectPill,
  TaskProjectsEditorPopover,
  TaskTagPill,
  TaskTagsEditorPopover,
} from "./TaskMetadataBadges";
import { TaskLinkDialog, TaskLinks } from "./TaskLinks";
import { TaskPriorityBadge, TaskPriorityIcon, TaskPriorityLabel } from "./TaskPriorityBadge";
import { TaskProvenanceDetails } from "./TaskProvenanceDetails";
import { WorkstreamMarkdown } from "./WorkstreamMarkdown";
import {
  getPrimaryProjectRepoSlug,
  matchLocalProjectByRepoSlug,
  resolveWorkstreamProjectOrScratchTarget,
  type LaunchTarget,
} from "./threadLaunchTarget";
import { UninvitedMentionsBanner } from "./UninvitedMentionsBanner";
import { WorkstreamActionsMenu } from "./WorkstreamActionsMenu";
import { WorkstreamAvatar } from "./WorkstreamAvatar";
import { WorkstreamBriefSections } from "./WorkstreamBriefSections";
import { WorkstreamCoordinatorCard } from "./WorkstreamCoordinatorCard";
import {
  WorkstreamPanelRefContext,
  WorkstreamPullRequestPanel,
} from "./WorkstreamPullRequestPanel";
import {
  hasCustomWorkstreamThreadDefaults,
  WorkstreamThreadDefaultsDialog,
} from "./WorkstreamThreadDefaultsDialog";

type WorkstreamItemTab = "tasks" | "notes";
type WorkstreamTab = "home" | WorkstreamItemTab;
type DelayUnit = "hours" | "days";

const WORKSTREAM_TASK_STATUS_OPTIONS: ReadonlyArray<WorkstreamTaskStatus> = [
  "todo",
  "in_progress",
  "review",
  "done",
];

const WORKSTREAM_TASK_PRIORITY_FILTER_OPTIONS: ReadonlyArray<WorkstreamTaskPriorityFilter> = [
  ...WORKSTREAM_TASK_PRIORITIES,
  "none",
];

const WORKSTREAM_HOME_SECTION_OPTIONS: ReadonlyArray<WorkstreamHomeSectionFilter> = [
  "needs_you",
  "blocked",
  "in_progress",
  "done",
];

interface WorkstreamFilterState {
  readonly workstreamId: string;
  readonly searchQuery: string;
  readonly homeSections: ReadonlyArray<WorkstreamHomeSectionFilter>;
  readonly statuses: ReadonlyArray<WorkstreamTaskStatus>;
  readonly priorities: ReadonlyArray<WorkstreamTaskPriorityFilter>;
  readonly tags: ReadonlyArray<string>;
  readonly projectRepos: ReadonlyArray<string>;
  readonly noteAuthors: ReadonlyArray<string>;
  readonly noteSort: WorkstreamNoteSort;
}

function scrollContainerToTop(container: HTMLElement | null) {
  container?.closest<HTMLElement>('[data-slot="scroll-area-viewport"]')?.scrollTo({ top: 0 });
}

function createEmptyWorkstreamFilters(workstreamId: string): WorkstreamFilterState {
  return {
    workstreamId,
    searchQuery: "",
    homeSections: [],
    statuses: [],
    priorities: [],
    tags: [],
    projectRepos: [],
    noteAuthors: [],
    noteSort: "newest",
  };
}

interface ItemFormDraft {
  readonly workstreamId: string;
  readonly tab: WorkstreamItemTab;
  readonly title: string;
  readonly body: string;
  readonly prompt: string;
  readonly priority: WorkstreamTaskPriority | null;
  readonly tags: ReadonlyArray<string>;
  readonly projectRepos: ReadonlyArray<string>;
  readonly showScheduleOptions: boolean;
  readonly triggerKind: WorkstreamTaskTriggerKind;
  readonly scheduledAtInput: string;
  readonly dependsOnTaskId: string;
  readonly delayAmount: string;
  readonly delayUnit: DelayUnit;
  readonly avoidWeekends: boolean;
}

function createEmptyItemDraft(
  workstreamId: string,
  tab: WorkstreamItemTab,
  showScheduleOptions = false,
): ItemFormDraft {
  return {
    workstreamId,
    tab,
    title: "",
    body: "",
    prompt: "",
    priority: null,
    tags: [],
    projectRepos: [],
    showScheduleOptions,
    triggerKind: "immediate",
    scheduledAtInput: "",
    dependsOnTaskId: "",
    delayAmount: "24",
    delayUnit: "hours",
    avoidWeekends: true,
  };
}

function isItemDraftEmpty(draft: ItemFormDraft): boolean {
  return (
    draft.title.length === 0 &&
    draft.body.length === 0 &&
    draft.prompt.length === 0 &&
    draft.priority === null &&
    draft.tags.length === 0 &&
    draft.projectRepos.length === 0 &&
    draft.triggerKind === "immediate" &&
    draft.scheduledAtInput.length === 0 &&
    draft.dependsOnTaskId.length === 0 &&
    draft.delayAmount === "24" &&
    draft.delayUnit === "hours" &&
    draft.avoidWeekends
  );
}

function computeTomorrowNineAmMs(): number {
  const date = new Date();
  date.setDate(date.getDate() + 1);
  date.setHours(9, 0, 0, 0);
  return date.getTime();
}

function formatShortScheduledTime(timestampMs: number): string {
  return new Date(timestampMs).toLocaleString(undefined, {
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

function formatDelayCompact(delayMs: number | null | undefined): string {
  if (!delayMs || delayMs <= 0) return "";
  const hours = Math.round(delayMs / (60 * 60 * 1000));
  if (hours >= 24 && hours % 24 === 0) {
    return `+${hours / 24}d`;
  }
  return `+${Math.max(1, hours)}h`;
}

function createOptimisticWorkstreamItem(input: {
  readonly workstreamId: string;
  readonly kind: "task" | "note";
  readonly title: string;
  readonly body: string;
  readonly priority: WorkstreamTaskPriority | null;
  readonly sortOrder: number | null;
  readonly tags: ReadonlyArray<string>;
  readonly projectRepos: ReadonlyArray<string>;
  readonly prompt: string;
  readonly author: WorkstreamItemRecord["author"];
}): WorkstreamItemRecord {
  const now = Date.now();
  return {
    id: newOptimisticWorkstreamItemId(),
    workstreamId: input.workstreamId,
    kind: input.kind,
    title: input.title,
    body: input.body,
    status: input.kind === "task" ? "todo" : null,
    ...(input.kind === "task"
      ? {
          priority: input.priority,
          sortOrder: input.sortOrder,
          tags: input.tags,
          projectRepos: input.projectRepos,
        }
      : {}),
    author: input.author,
    ...(input.kind === "task" && input.prompt ? { prompt: input.prompt } : {}),
    filingState: "filed",
    createdAt: now,
    updatedAt: now,
  };
}

function toOrgPickupableTask(
  workstream: WorkstreamSummary,
  item: WorkstreamItemRecord,
): OrgPickupableTask {
  return {
    workstreamId: workstream.id,
    workstreamTitle: workstream.title,
    workstreamTeamSlug: workstream.teamSlug,
    failingCheckCount: workstream.failingCheckCount ?? 0,
    totalCheckCount: workstream.checkCount ?? 0,
    passingCheckCount: workstream.passingCheckCount ?? 0,
    item,
  };
}

function TaskScheduleBadge({
  item,
  allTasks,
}: {
  readonly item: WorkstreamItemRecord;
  readonly allTasks: ReadonlyArray<WorkstreamItemRecord>;
}) {
  const gt = useGT();
  const schedule = item.schedule;
  if (!schedule || schedule.state === "none" || item.status === "done") {
    return null;
  }

  if (schedule.state === "ready") {
    return (
      <Badge variant="warning" size="sm" data-task-schedule-badge="ready">
        <BellRingIcon />
        <T>Ready now</T>
      </Badge>
    );
  }

  if (schedule.state === "paused") {
    return (
      <Badge variant="secondary" size="sm" data-task-schedule-badge="paused">
        <PauseIcon />
        <T>Paused</T>
      </Badge>
    );
  }

  if (schedule.state === "scheduled") {
    const targetTs = schedule.dueAt ?? schedule.scheduledAt ?? schedule.snoozedUntil;
    const label = targetTs ? formatShortScheduledTime(targetTs) : null;
    return (
      <Badge variant="info" size="sm" data-task-schedule-badge="scheduled">
        <CalendarClockIcon />
        {label ? (
          <T>
            Scheduled <Var>{label}</Var>
          </T>
        ) : (
          <T>Scheduled</T>
        )}
      </Badge>
    );
  }

  const upstreamTitle =
    (schedule.dependsOnTaskId
      ? allTasks.find((candidate) => candidate.id === schedule.dependsOnTaskId)?.title
      : null) ?? gt`upstream task`;
  const delayLabel = formatDelayCompact(schedule.delayMs);

  return (
    <Badge variant="outline" size="sm" data-task-schedule-badge="waiting">
      <ClockIcon />
      {delayLabel ? (
        <T>
          Waiting: <Var>{delayLabel}</Var> after <Var>{upstreamTitle}</Var>
        </T>
      ) : (
        <T>
          Waiting after <Var>{upstreamTitle}</Var>
        </T>
      )}
    </Badge>
  );
}

function taskStatusBadgeVariant(status: WorkstreamTaskStatus) {
  switch (status) {
    case "done":
      return "success" as const;
    case "in_progress":
      return "info" as const;
    case "review":
      return "warning" as const;
    case "todo":
      return "secondary" as const;
  }
}

function TaskStatusLabel({ status }: { readonly status: WorkstreamTaskStatus }) {
  switch (status) {
    case "todo":
      return <T>To do</T>;
    case "in_progress":
      return <T>In progress</T>;
    case "review":
      return <T>In review</T>;
    case "done":
      return <T>Done</T>;
  }
}

function HomeSectionFilterLabel({ section }: { readonly section: WorkstreamHomeSectionFilter }) {
  switch (section) {
    case "needs_you":
      return <T>Needs you</T>;
    case "blocked":
      return <T>Blocked</T>;
    case "in_progress":
      return <T>In progress</T>;
    case "done":
      return <T>Done</T>;
  }
}

function HomeSectionFilterIcon({ section }: { readonly section: WorkstreamHomeSectionFilter }) {
  switch (section) {
    case "needs_you":
      return <HandIcon className="size-3.5 shrink-0 text-warning-foreground" />;
    case "blocked":
      return <CircleAlertIcon className="size-3.5 shrink-0 text-destructive" />;
    case "in_progress":
      return <CircleDotIcon className="size-3.5 shrink-0 text-info-foreground" />;
    case "done":
      return <CircleCheckIcon className="size-3.5 shrink-0 text-success-foreground" />;
  }
}

function WorkstreamParticipantsPopover({
  context,
  workstream,
  peers,
}: {
  readonly context: DockyardContext;
  readonly workstream: WorkstreamSummary;
  readonly peers: ReadonlyArray<OrgPresencePeer>;
}) {
  const gt = useGT();
  const followingUserId = useFollowingUserId();
  const [saving, setSaving] = useState(false);

  const participantUserIds = workstream.participantUserIds ?? [];
  const participantTeamIds = workstream.participantTeamIds ?? [];
  const participantUserIdSet = new Set(participantUserIds);
  const participantTeamIdSet = new Set(participantTeamIds);
  const isSelfParticipant = participantUserIdSet.has(context.user.userId);

  const membersById = new Map(context.members.map((member) => [member.userId, member] as const));
  const peerByUserId = new Map(peers.map((peer) => [peer.userId, peer] as const));

  const userRowsById = new Map<
    string,
    {
      readonly userId: string;
      readonly displayName: string;
      readonly avatarUrl: string | null;
      readonly isSelf: boolean;
      readonly isLive: boolean;
      readonly isExplicit: boolean;
    }
  >();

  // Current viewer is live in this workstream
  userRowsById.set(context.user.userId, {
    userId: context.user.userId,
    displayName: formatDockyardMemberLabel(context.user),
    avatarUrl: context.user.avatarUrl,
    isSelf: true,
    isLive: true,
    isExplicit: isSelfParticipant,
  });

  for (const peer of peers) {
    const member = membersById.get(peer.userId);
    userRowsById.set(peer.userId, {
      userId: peer.userId,
      displayName: peer.displayName || (member ? formatDockyardMemberLabel(member) : peer.userId),
      avatarUrl: peer.avatarUrl ?? member?.avatarUrl ?? null,
      isSelf: peer.userId === context.user.userId,
      isLive: true,
      isExplicit: participantUserIdSet.has(peer.userId),
    });
  }

  for (const userId of participantUserIds) {
    if (userRowsById.has(userId)) continue;
    const member = membersById.get(userId);
    userRowsById.set(userId, {
      userId,
      displayName: member ? formatDockyardMemberLabel(member) : userId,
      avatarUrl: member?.avatarUrl ?? null,
      isSelf: userId === context.user.userId,
      isLive: peerByUserId.has(userId),
      isExplicit: true,
    });
  }

  const userRows = Array.from(userRowsById.values()).toSorted((a, b) => {
    if (a.isLive !== b.isLive) return a.isLive ? -1 : 1;
    if (a.isSelf !== b.isSelf) return a.isSelf ? -1 : 1;
    return a.displayName.localeCompare(b.displayName);
  });

  const activeTeams = context.teams.filter((team) => participantTeamIdSet.has(team.teamId));
  const totalCount = userRows.length + activeTeams.length;
  const activeMembers = context.members.filter((member) => member.status === "active");

  const applyParticipantMutation = async (patch: {
    readonly addUserIds?: ReadonlyArray<string>;
    readonly removeUserIds?: ReadonlyArray<string>;
    readonly addTeamIds?: ReadonlyArray<string>;
    readonly removeTeamIds?: ReadonlyArray<string>;
  }) => {
    if (saving) return;
    setSaving(true);
    const result = await updateWorkstreamParticipants(workstream.id, patch);
    setSaving(false);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not update workstream participants`,
        description: result.error,
      });
      return;
    }
    applyWorkstreamUpserted(result.data.workstream);
  };

  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button
            size="xs"
            variant="ghost-muted"
            data-workstream-participants-trigger="true"
            aria-label={gt`${plural(
              { count: totalCount },
              {
                one: part`${{ count: totalCount }} participant`,
                other: part`${{ count: totalCount }} participants`,
              },
            )}`}
          >
            <UsersIcon />
            <span className="tabular-nums">{totalCount}</span>
          </Button>
        }
      />
      <PopoverPopup align="end" width="md" padding="compact" data-workstream-participants="true">
        <div className="flex flex-col gap-3">
          <div className="flex items-center justify-between gap-2 px-1">
            <div className="flex items-center gap-1.5">
              <span className="text-xs font-semibold text-foreground">
                <T>Participants</T>
              </span>
              <Badge variant="secondary" size="sm">
                {totalCount}
              </Badge>
              {saving ? <Spinner size="xs" tone="muted" /> : null}
            </div>
            <Button
              size="xs"
              variant={isSelfParticipant ? "outline" : "default"}
              disabled={saving}
              onClick={() =>
                void applyParticipantMutation(
                  isSelfParticipant
                    ? { removeUserIds: [context.user.userId] }
                    : { addUserIds: [context.user.userId] },
                )
              }
            >
              {isSelfParticipant ? <LogOutIcon /> : <UserPlusIcon />}
              {isSelfParticipant ? <T>Leave</T> : <T>Join</T>}
            </Button>
          </div>

          <div className="flex max-h-48 flex-col gap-1 overflow-y-auto">
            {userRows.map((row) => {
              const isFollowing = followingUserId === row.userId;
              const canFollow = row.isLive && !row.isSelf;
              return (
                <div
                  key={row.userId}
                  className="flex items-center justify-between gap-2 rounded-md px-1.5 py-1.5 text-xs hover:bg-accent/40"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <div className="relative shrink-0">
                      <DockyardMemberAvatar
                        displayName={row.displayName}
                        avatarUrl={row.avatarUrl}
                        size="sm"
                        tone={row.isSelf ? "primary" : "info"}
                      />
                      {row.isLive ? (
                        <span
                          aria-hidden="true"
                          className="absolute right-0 bottom-0 size-2 rounded-full bg-success ring-1 ring-popover"
                        />
                      ) : null}
                    </div>
                    <div className="flex min-w-0 flex-col">
                      <div className="flex items-center gap-1">
                        <span className="truncate font-medium text-foreground">
                          {row.displayName}
                        </span>
                        {row.isSelf ? (
                          <Badge variant="secondary" size="sm">
                            <T>You</T>
                          </Badge>
                        ) : null}
                      </div>
                      <span className="truncate text-2xs text-muted-foreground">
                        {row.isLive ? <T>Viewing now</T> : <T>Participant</T>}
                      </span>
                    </div>
                  </div>
                  {canFollow ? (
                    <Button
                      size="xs"
                      variant={isFollowing ? "secondary" : "outline"}
                      onClick={() => {
                        if (isFollowing) {
                          stopFollowingPeer();
                        } else {
                          startFollowingPeer(row.userId);
                        }
                      }}
                    >
                      {isFollowing ? <T>Following</T> : <T>Follow</T>}
                    </Button>
                  ) : null}
                </div>
              );
            })}
            {activeTeams.map((team) => (
              <div
                key={team.teamId}
                className="flex items-center justify-between gap-2 rounded-md px-1.5 py-1.5 text-xs hover:bg-accent/40"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-secondary text-secondary-foreground">
                    <UsersIcon aria-hidden="true" className="size-3" />
                  </span>
                  <div className="flex min-w-0 flex-col">
                    <span className="truncate font-medium text-foreground">{team.name}</span>
                    <span className="truncate font-mono text-2xs text-muted-foreground">
                      @{team.slug}
                    </span>
                  </div>
                </div>
                <Badge variant="secondary" size="sm">
                  <T>Team</T>
                </Badge>
              </div>
            ))}
          </div>

          {context.teams.length > 0 ? (
            <div className="flex flex-col gap-1 border-t border-border pt-2">
              <span className="px-1 text-2xs font-semibold uppercase tracking-wide text-muted-foreground">
                <T>Team participants</T>
              </span>
              <div className="flex max-h-28 flex-col gap-0.5 overflow-y-auto">
                {context.teams.map((team) => {
                  const checked = participantTeamIdSet.has(team.teamId);
                  return (
                    <button
                      key={team.teamId}
                      type="button"
                      disabled={saving}
                      onClick={() =>
                        void applyParticipantMutation(
                          checked
                            ? { removeTeamIds: [team.teamId] }
                            : { addTeamIds: [team.teamId] },
                        )
                      }
                      className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors hover:bg-accent/50"
                    >
                      <CheckboxMark checked={checked} />
                      <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                        {team.name}
                      </span>
                      <span className="shrink-0 font-mono text-2xs text-muted-foreground">
                        @{team.slug}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          ) : null}

          {activeMembers.length > 0 ? (
            <div className="flex flex-col gap-1 border-t border-border pt-2">
              <span className="px-1 text-2xs font-semibold uppercase tracking-wide text-muted-foreground">
                <T>Member participants</T>
              </span>
              <div className="flex max-h-36 flex-col gap-0.5 overflow-y-auto">
                {activeMembers.map((member) => {
                  const checked = participantUserIdSet.has(member.userId);
                  const label = formatDockyardMemberLabel(member);
                  return (
                    <button
                      key={member.userId}
                      type="button"
                      disabled={saving}
                      onClick={() =>
                        void applyParticipantMutation(
                          checked
                            ? { removeUserIds: [member.userId] }
                            : { addUserIds: [member.userId] },
                        )
                      }
                      className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors hover:bg-accent/50"
                    >
                      <CheckboxMark checked={checked} />
                      <DockyardMemberAvatar
                        displayName={label}
                        avatarUrl={member.avatarUrl}
                        size="xs"
                      />
                      <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                        {label}
                      </span>
                      <span className="shrink-0 font-mono text-2xs text-muted-foreground">
                        @{member.login}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          ) : null}
        </div>
      </PopoverPopup>
    </Popover>
  );
}

interface WorkstreamTaskRowProps {
  readonly focused: boolean;
  readonly workstream: WorkstreamSummary;
  readonly item: WorkstreamItemRecord;
  readonly allTasks: ReadonlyArray<WorkstreamItemRecord>;
  readonly linkedThreadsById: ReadonlyMap<string, WorkstreamLinkedThread>;
  readonly assignableThreads: ReadonlyArray<WorkstreamLinkedThread>;
  readonly suggestedTags: ReadonlyArray<string>;
  readonly localProjectRepos: ReadonlyArray<string>;
  readonly activeFilterTagsLower: ReadonlySet<string>;
  readonly activeFilterProjectsLower: ReadonlySet<string>;
  readonly onToggleTagFilter: (tag: string) => void;
  readonly onToggleProjectFilter: (repo: string) => void;
  readonly sortable?: boolean;
  readonly activeOrderIndex?: number | undefined;
  readonly activeOrderCount?: number;
  readonly onMoveOrder?: ((target: "top" | "up" | "down" | "bottom") => void) | undefined;
  readonly currentUserId: string | null;
  readonly isAdmin: boolean;
  readonly isMutating: boolean;
  readonly runItemMutation: (itemId: string, fn: () => Promise<void>) => Promise<void>;
  readonly beginningTaskKey: string | null;
  readonly isBeginningAny: boolean;
  readonly onBeginTask: (task: OrgPickupableTask) => Promise<boolean>;
  readonly onUninvitedMentions: (candidates: ReadonlyArray<UninvitedMentionCandidate>) => void;
}

function WorkstreamTaskRow({
  focused,
  workstream,
  item,
  allTasks,
  linkedThreadsById,
  assignableThreads,
  suggestedTags,
  localProjectRepos,
  activeFilterTagsLower,
  activeFilterProjectsLower,
  onToggleTagFilter,
  onToggleProjectFilter,
  sortable = false,
  activeOrderIndex,
  activeOrderCount = 0,
  onMoveOrder,
  currentUserId,
  isAdmin,
  isMutating,
  runItemMutation,
  beginningTaskKey,
  isBeginningAny,
  onBeginTask,
  onUninvitedMentions,
}: WorkstreamTaskRowProps) {
  const gt = useGT();
  const workstreamId = workstream.id;
  const [linking, setLinking] = useState(false);
  const { copyToClipboard } = useCopyToClipboard({
    onCopy: () => toastManager.add({ type: "success", title: gt`Link copied` }),
    onError: (error) => toastManager.add({ type: "error", title: error.message }),
  });
  const blocked = isTaskBlocked(item);
  const changeLink = (otherTaskId: string, relation: TaskRelation, remove = false) =>
    runItemMutation(item.id, async () => {
      const result = await setTaskLink({ taskId: item.id, otherTaskId, relation, remove });
      if (!result.ok) {
        toastManager.add({
          type: "error",
          title: gt`Could not update task links`,
          description: result.error,
        });
        return;
      }
      for (const update of result.data.updates)
        applyWorkstreamItemUpserted(update.workstream.id, update.item, update.workstream);
      setLinking(false);
    });
  const isOptimistic = isOptimisticWorkstreamItemId(item.id);
  const canDrag = sortable && !isOptimistic && activeOrderCount > 1;
  const {
    attributes: dragAttributes,
    listeners: dragListeners,
    setNodeRef: setSortableNodeRef,
    setActivatorNodeRef: setDragHandleRef,
    transform: dragTransform,
    transition: dragTransition,
    isDragging,
  } = useSortable({ id: item.id, disabled: !canDrag });
  const taskKey = `${workstreamId}:${item.id}`;
  const isBeginning = beginningTaskKey === taskKey;
  const status: WorkstreamTaskStatus =
    item.status === "in_progress" || item.status === "review" || item.status === "done"
      ? item.status
      : "todo";
  const priority: WorkstreamTaskPriority | null = isWorkstreamTaskPriority(item.priority)
    ? item.priority
    : null;
  const itemTags = item.tags ?? [];
  const itemProjectRepos = item.projectRepos ?? [];
  const isDone = status === "done";
  const schedule = item.schedule ?? null;
  const claim = item.claim ?? null;
  const canReleaseClaim =
    claim !== null && (isAdmin || (currentUserId !== null && claim.userId === currentUserId));
  const linkedThreadId = claim?.linkedThreadId ?? null;
  const linkedThread = linkedThreadId ? (linkedThreadsById.get(linkedThreadId) ?? null) : null;
  const linkedEnvironmentId = claim?.linkedEnvironmentId ?? linkedThread?.environmentId ?? null;
  const canOpenLinkedThread =
    linkedThreadId !== null && linkedEnvironmentId !== null && linkedThread?.myRole !== "none";
  const linkedThreadTitle = linkedThread?.title?.trim() || null;
  const linkedThreadStatus = linkedThread?.report?.status ?? null;
  const canStartThread = status === "todo" && !canOpenLinkedThread;
  const canLinkWorkingThread =
    !isDone && assignableThreads.length > 0 && (!claim || canReleaseClaim);
  const hasSchedule = schedule !== null && schedule.state !== "none";
  const canSnooze = !isDone && (schedule?.state === "ready" || schedule?.state === "scheduled");
  const hasTaskLifecycleMenuItems =
    !isDone &&
    (!canStartThread ||
      canLinkWorkingThread ||
      !claim ||
      canReleaseClaim ||
      canSnooze ||
      hasSchedule);

  const handleComplete = async () => {
    if (isMutating || isDone || isOptimistic) return;
    await runItemMutation(item.id, async () => {
      const completedAt = Date.now();
      const optimistic = beginOptimisticWorkstreamUpdate(workstreamId, (detail) => {
        const existing = detail.items.find((entry) => entry.id === item.id);
        if (!existing || existing.status === "done") return detail;
        return {
          ...detail,
          workstream: {
            ...detail.workstream,
            doneTaskCount: (detail.workstream.doneTaskCount ?? 0) + 1,
          },
          items: detail.items.map((entry) =>
            entry.id === item.id
              ? {
                  ...entry,
                  status: "done",
                  completedAt,
                  updatedAt: completedAt,
                  ...(entry.schedule
                    ? {
                        schedule: {
                          ...entry.schedule,
                          state: "none",
                          dueAt: null,
                          snoozedUntil: null,
                        },
                      }
                    : {}),
                }
              : entry,
          ),
        };
      });
      const result = await completeWorkstreamTask(workstreamId, item.id);
      if (!result.ok) {
        optimistic.rollback();
        toastManager.add({
          type: "error",
          title: gt`Could not complete task`,
          description: result.error,
        });
        return;
      }
      optimistic.commit(() => {
        applyWorkstreamItemUpserted(workstreamId, result.data.item, result.data.workstream);
        for (const activated of result.data.activatedTasks) {
          applyWorkstreamItemUpserted(workstreamId, activated, result.data.workstream);
        }
      });
      if (result.data.activatedTasks.length > 0) {
        const firstActivated = result.data.activatedTasks[0]!;
        toastManager.add({
          type: "success",
          title: gt`Completed "${{ title: item.title }}"`,
          description:
            result.data.activatedTasks.length === 1
              ? gt`Next rollout step armed: "${{ title: firstActivated.title }}"`
              : gt`${plural(
                  { count: result.data.activatedTasks.length },
                  {
                    one: part`${{ count: result.data.activatedTasks.length }} downstream task armed`,
                    other: part`${{ count: result.data.activatedTasks.length }} downstream tasks armed`,
                  },
                )}`,
        });
      }
    });
  };

  const handleStatusChange = async (nextStatus: WorkstreamTaskStatus) => {
    if (isMutating || isOptimistic || nextStatus === status) return;
    if (nextStatus === "done") {
      await handleComplete();
      return;
    }
    await runItemMutation(item.id, async () => {
      const updatedAt = Date.now();
      const optimistic = beginOptimisticWorkstreamUpdate(workstreamId, (detail) => {
        const existing = detail.items.find((entry) => entry.id === item.id);
        if (!existing || existing.status === nextStatus) return detail;
        const wasDone = existing.status === "done";
        return {
          ...detail,
          workstream: {
            ...detail.workstream,
            doneTaskCount: Math.max(0, (detail.workstream.doneTaskCount ?? 0) - (wasDone ? 1 : 0)),
          },
          items: detail.items.map((entry) =>
            entry.id === item.id
              ? {
                  ...entry,
                  status: nextStatus,
                  completedAt: null,
                  updatedAt,
                }
              : entry,
          ),
        };
      });
      const result = await updateWorkstreamItem(workstreamId, item.id, { status: nextStatus });
      if (!result.ok) {
        optimistic.rollback();
        toastManager.add({
          type: "error",
          title: gt`Could not update task`,
          description: result.error,
        });
        return;
      }
      optimistic.commit(() =>
        applyWorkstreamItemUpserted(workstreamId, result.data.item, result.data.workstream),
      );
      if (result.data.mentions && result.data.mentions.uninvited.length > 0) {
        onUninvitedMentions(result.data.mentions.uninvited);
      }
    });
  };

  const handlePriorityChange = async (nextPriority: WorkstreamTaskPriority | null) => {
    if (isMutating || isOptimistic || nextPriority === priority) return;
    await runItemMutation(item.id, async () => {
      const updatedAt = Date.now();
      const optimistic = beginOptimisticWorkstreamUpdate(workstreamId, (detail) => {
        const existing = detail.items.find((entry) => entry.id === item.id);
        if (!existing || (existing.priority ?? null) === nextPriority) return detail;
        return {
          ...detail,
          items: detail.items.map((entry) =>
            entry.id === item.id
              ? {
                  ...entry,
                  priority: nextPriority,
                  updatedAt,
                }
              : entry,
          ),
        };
      });
      const result = await updateWorkstreamItem(workstreamId, item.id, { priority: nextPriority });
      if (!result.ok) {
        optimistic.rollback();
        toastManager.add({
          type: "error",
          title: gt`Could not update priority`,
          description: result.error,
        });
        return;
      }
      optimistic.commit(() =>
        applyWorkstreamItemUpserted(workstreamId, result.data.item, result.data.workstream),
      );
    });
  };

  const handleTagsChange = async (nextTags: ReadonlyArray<string>) => {
    if (isMutating || isOptimistic) return;
    await runItemMutation(item.id, async () => {
      const updatedAt = Date.now();
      const optimistic = beginOptimisticWorkstreamUpdate(workstreamId, (detail) => ({
        ...detail,
        items: detail.items.map((entry) =>
          entry.id === item.id ? { ...entry, tags: nextTags, updatedAt } : entry,
        ),
      }));
      const result = await updateWorkstreamItem(workstreamId, item.id, { tags: nextTags });
      if (!result.ok) {
        optimistic.rollback();
        toastManager.add({
          type: "error",
          title: gt`Could not update tags`,
          description: result.error,
        });
        return;
      }
      optimistic.commit(() =>
        applyWorkstreamItemUpserted(workstreamId, result.data.item, result.data.workstream),
      );
    });
  };

  const handleProjectReposChange = async (nextProjectRepos: ReadonlyArray<string>) => {
    if (isMutating || isOptimistic) return;
    await runItemMutation(item.id, async () => {
      const updatedAt = Date.now();
      const optimistic = beginOptimisticWorkstreamUpdate(workstreamId, (detail) => ({
        ...detail,
        items: detail.items.map((entry) =>
          entry.id === item.id ? { ...entry, projectRepos: nextProjectRepos, updatedAt } : entry,
        ),
      }));
      const result = await updateWorkstreamItem(workstreamId, item.id, {
        projectRepos: nextProjectRepos,
      });
      if (!result.ok) {
        optimistic.rollback();
        toastManager.add({
          type: "error",
          title: gt`Could not update task projects`,
          description: result.error,
        });
        return;
      }
      optimistic.commit(() =>
        applyWorkstreamItemUpserted(workstreamId, result.data.item, result.data.workstream),
      );
    });
  };

  const handleClaim = async (thread?: WorkstreamLinkedThread) => {
    if (isMutating || isDone) return;
    await runItemMutation(item.id, async () => {
      const result = await claimWorkstreamTask(
        workstreamId,
        item.id,
        thread
          ? {
              linkedThreadId: thread.threadId,
              linkedEnvironmentId: thread.environmentId,
              ...(claim !== null && claim.userId !== currentUserId && isAdmin
                ? { forceTakeover: true }
                : {}),
            }
          : undefined,
      );
      if (!result.ok) {
        if (result.conflict || result.status === 409) {
          const claimer = result.claim?.displayName;
          toastManager.add({
            type: "warning",
            title: claimer
              ? gt`Already claimed by ${{ name: claimer }}`
              : gt`Task is already claimed`,
            description: result.error,
          });
          void loadOrgTasks({ force: true });
          return;
        }
        toastManager.add({
          type: "error",
          title: thread ? gt`Could not link thread` : gt`Could not claim task`,
          description: result.error,
        });
        return;
      }
      applyTaskUpdated(result.data.task);
      applyWorkstreamItemUpserted(workstreamId, result.data.item, result.data.workstream);
    });
  };

  const handleRelease = async () => {
    if (isMutating) return;
    await runItemMutation(item.id, async () => {
      const result = await releaseWorkstreamTask(workstreamId, item.id);
      if (!result.ok) {
        toastManager.add({
          type: "error",
          title: gt`Could not release task`,
          description: result.error,
        });
        return;
      }
      applyTaskUpdated(result.data.task);
      applyWorkstreamItemUpserted(workstreamId, result.data.item, result.data.workstream);
    });
  };

  const handleSnooze = async (untilMs: number) => {
    if (isMutating) return;
    await runItemMutation(item.id, async () => {
      const result = await snoozeWorkstreamTask(workstreamId, item.id, { untilMs });
      if (!result.ok) {
        toastManager.add({
          type: "error",
          title: gt`Could not snooze task`,
          description: result.error,
        });
        return;
      }
      applyTaskUpdated(result.data.task);
      applyWorkstreamItemUpserted(workstreamId, result.data.item, result.data.workstream);
    });
  };

  const handleTogglePause = async () => {
    if (isMutating || !schedule) return;
    const nextPaused = schedule.state !== "paused";
    await runItemMutation(item.id, async () => {
      const result = await pauseWorkstreamTask(workstreamId, item.id, { paused: nextPaused });
      if (!result.ok) {
        toastManager.add({
          type: "error",
          title: nextPaused ? gt`Could not pause task` : gt`Could not resume task`,
          description: result.error,
        });
        return;
      }
      applyTaskUpdated(result.data.task);
      applyWorkstreamItemUpserted(workstreamId, result.data.item, result.data.workstream);
    });
  };

  const handleDelete = async () => {
    if (isMutating || isOptimistic) return;
    await runItemMutation(item.id, async () => {
      const optimistic = beginOptimisticWorkstreamUpdate(workstreamId, (detail) => {
        const existing = detail.items.find((entry) => entry.id === item.id);
        if (!existing) return detail;
        const wasDone = existing.status === "done";
        return {
          ...detail,
          workstream: {
            ...detail.workstream,
            taskCount: Math.max(0, (detail.workstream.taskCount ?? 0) - 1),
            doneTaskCount: Math.max(0, (detail.workstream.doneTaskCount ?? 0) - (wasDone ? 1 : 0)),
          },
          items: detail.items.filter((entry) => entry.id !== item.id),
        };
      });
      const result = await deleteWorkstreamItem(workstreamId, item.id);
      if (!result.ok) {
        optimistic.rollback();
        toastManager.add({
          type: "error",
          title: gt`Could not delete task`,
          description: result.error,
        });
        return;
      }
      optimistic.commit(() =>
        applyWorkstreamItemDeleted(workstreamId, item.id, result.data.workstream),
      );
    });
  };

  const rowDisabled = isMutating || isBeginning || isOptimistic;
  const statusLabel =
    status === "todo" ? (
      <T>To do</T>
    ) : status === "in_progress" ? (
      <T>In progress</T>
    ) : status === "review" ? (
      <T>In review</T>
    ) : (
      <T>Done</T>
    );

  const dragStyle =
    sortable && (dragTransform !== null || dragTransition !== undefined)
      ? { transform: CSS.Translate.toString(dragTransform), transition: dragTransition }
      : undefined;

  return (
    <div
      ref={sortable ? setSortableNodeRef : undefined}
      style={dragStyle}
      data-workstream-task-row={item.id}
      data-workstream-item-row={item.id}
      data-optimistic-item={isOptimistic ? "true" : undefined}
      data-task-dragging={isDragging ? "true" : undefined}
      className={cn(
        "group/task-row flex flex-col gap-1.5 rounded-lg border bg-card px-3 py-2.5",
        schedule?.state === "ready" && !isDone && !blocked ? "border-warning/40" : "border-border",
        isOptimistic && "opacity-80",
        focused && "ring-1 ring-primary/50",
        isDragging && "relative z-10 shadow-md ring-1 ring-primary/40",
      )}
    >
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between sm:gap-2.5">
        <div className="flex min-w-0 flex-1 items-start gap-2">
          {canDrag ? (
            <button
              type="button"
              ref={setDragHandleRef}
              {...dragAttributes}
              {...dragListeners}
              data-task-drag-handle={item.id}
              aria-label={gt`Drag to reorder "${{ title: item.title }}"`}
              className="-ml-1 mt-0.5 inline-flex size-5 shrink-0 cursor-grab touch-none items-center justify-center rounded-sm text-muted-foreground/45 opacity-45 transition-opacity hover:text-foreground group-hover/task-row:opacity-100 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring active:cursor-grabbing"
            >
              <GripVerticalIcon aria-hidden="true" className="size-3.5" />
            </button>
          ) : null}
          <button
            type="button"
            disabled={rowDisabled}
            aria-label={isDone ? gt`Mark task incomplete` : gt`Mark task complete`}
            onClick={() => void handleStatusChange(isDone ? "todo" : "done")}
            className="mt-0.5 cursor-pointer rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            <CheckboxMark checked={isDone} />
          </button>
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <p
                className={cn(
                  "text-sm font-medium text-foreground",
                  isDone && "line-through text-muted-foreground",
                )}
              >
                <WorkstreamMarkdown text={item.title} inline />
              </p>
              {!blocked || schedule?.state !== "ready" ? (
                <TaskScheduleBadge item={item} allTasks={allTasks} />
              ) : null}
              {item.prompt?.trim() ? (
                <Badge variant="outline" size="sm">
                  <T>Runbook</T>
                </Badge>
              ) : null}
            </div>
            {item.body ? (
              <WorkstreamMarkdown
                text={item.body}
                className="text-xs leading-relaxed text-muted-foreground"
              />
            ) : null}
            {item.links?.length ? (
              <TaskLinks
                links={item.links}
                disabled={rowDisabled}
                onRemove={(id, relation) => void changeLink(id, relation, true)}
              />
            ) : null}
            {itemProjectRepos.length > 0 || itemTags.length > 0 ? (
              <div
                data-task-metadata={item.id}
                className="flex flex-wrap items-center gap-1 pt-0.5"
              >
                {itemProjectRepos.map((repo) => (
                  <TaskProjectPill
                    key={repo}
                    repo={repo}
                    active={activeFilterProjectsLower.has(repo.toLowerCase())}
                    onClick={() => onToggleProjectFilter(repo)}
                  />
                ))}
                {itemTags.map((tag) => (
                  <TaskTagPill
                    key={tag}
                    tag={tag}
                    active={activeFilterTagsLower.has(tag.toLowerCase())}
                    onClick={() => onToggleTagFilter(tag)}
                  />
                ))}
              </div>
            ) : null}
            {isDone && item.outcomeSummary ? (
              <div className="rounded bg-success/8 px-2 py-1 text-2xs text-success-foreground">
                <T>
                  Outcome:{" "}
                  <Var>
                    <WorkstreamMarkdown text={item.outcomeSummary} inline />
                  </Var>
                </T>
              </div>
            ) : null}
            {item.provenance ? (
              <TaskProvenanceDetails provenance={item.provenance} compact />
            ) : null}
            {claim ? (
              <div className="flex flex-wrap items-center gap-1.5 text-2xs text-muted-foreground">
                <DockyardMemberAvatar
                  displayName={claim.displayName}
                  avatarUrl={claim.avatarUrl}
                  size="xs"
                  tone="primary"
                />
                <span>
                  <T>
                    Claimed by <Var>{claim.displayName}</Var>
                  </T>
                </span>
                {canOpenLinkedThread && linkedThreadTitle ? (
                  <>
                    <span aria-hidden="true">·</span>
                    <Link
                      to="/$environmentId/$threadId"
                      params={{
                        environmentId: linkedEnvironmentId,
                        threadId: linkedThreadId,
                      }}
                      data-task-claim-thread-link={item.id}
                      className="inline-flex min-w-0 max-w-72 items-center gap-1 font-medium text-primary hover:underline"
                    >
                      <MessageSquareIcon aria-hidden="true" className="size-3 shrink-0" />
                      <span className="truncate">{linkedThreadTitle}</span>
                    </Link>
                  </>
                ) : null}
              </div>
            ) : null}
          </div>
        </div>
        <div className="flex shrink-0 flex-wrap items-center justify-end gap-1 sm:flex-nowrap">
          {!isDone && canOpenLinkedThread ? (
            <SharedTooltipTrigger
              label={
                linkedThreadTitle
                  ? gt`Open thread: ${{ title: linkedThreadTitle }}`
                  : gt`Open working thread`
              }
              render={
                <Button
                  size="xs"
                  variant="outline"
                  data-task-open-thread-button={item.id}
                  render={
                    <Link
                      to="/$environmentId/$threadId"
                      params={{
                        environmentId: linkedEnvironmentId,
                        threadId: linkedThreadId,
                      }}
                    />
                  }
                >
                  {linkedThreadStatus === "working" ? (
                    <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-info" />
                  ) : (
                    <MessageSquareIcon />
                  )}
                  <T>Open thread</T>
                </Button>
              }
            />
          ) : canStartThread ? (
            <SharedTooltipTrigger
              label={<T>Start thread for this task</T>}
              render={
                <Button
                  type="button"
                  size="icon-xs"
                  variant={schedule?.state === "ready" ? "secondary" : "ghost-muted"}
                  data-task-begin-button={item.id}
                  disabled={rowDisabled || isBeginningAny || blocked}
                  aria-busy={isBeginning}
                  aria-label={gt`Start thread for "${{ title: item.title }}"`}
                  onClick={() => void onBeginTask(toOrgPickupableTask(workstream, item))}
                >
                  {isBeginning ? <Spinner size="xs" /> : <PlayIcon />}
                </Button>
              }
            />
          ) : null}
          <span
            className={cn(
              itemProjectRepos.length === 0 &&
                "opacity-45 transition-opacity group-hover/task-row:opacity-100 group-focus-within/task-row:opacity-100",
            )}
          >
            <TaskProjectsEditorPopover
              projectRepos={itemProjectRepos}
              workstreamProjectRepos={workstream.projectRepos ?? []}
              localProjectRepos={localProjectRepos}
              disabled={rowDisabled}
              triggerTestId={item.id}
              onChange={handleProjectReposChange}
            />
          </span>
          <span
            className={cn(
              itemTags.length === 0 &&
                "opacity-45 transition-opacity group-hover/task-row:opacity-100 group-focus-within/task-row:opacity-100",
            )}
          >
            <TaskTagsEditorPopover
              tags={itemTags}
              suggestedTags={suggestedTags}
              disabled={rowDisabled}
              triggerTestId={item.id}
              onChange={handleTagsChange}
            />
          </span>
          <span
            className={cn(
              priority === null &&
                "opacity-45 transition-opacity group-hover/task-row:opacity-100 group-focus-within/task-row:opacity-100",
            )}
          >
            <Menu>
              <MenuTrigger
                render={
                  priority !== null ? (
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      disabled={rowDisabled}
                      data-task-priority-trigger={item.id}
                      aria-label={gt`Change task priority`}
                    >
                      <TaskPriorityBadge priority={priority} />
                    </Button>
                  ) : (
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost-muted"
                      disabled={rowDisabled}
                      data-task-priority-trigger={item.id}
                      aria-label={gt`Set task priority`}
                    >
                      <CircleDashedIcon />
                      <T>Priority</T>
                    </Button>
                  )
                }
              />
              <MenuPopup align="end">
                <MenuRadioGroup
                  value={priority ?? "none"}
                  onValueChange={(value) => {
                    const next = isWorkstreamTaskPriority(value) ? value : null;
                    void handlePriorityChange(next);
                  }}
                >
                  {WORKSTREAM_TASK_PRIORITIES.map((option) => (
                    <MenuRadioItem key={option} value={option} closeOnClick>
                      <span className="flex items-center gap-2">
                        <TaskPriorityIcon priority={option} />
                        <TaskPriorityLabel priority={option} />
                      </span>
                    </MenuRadioItem>
                  ))}
                  <MenuSeparator />
                  <MenuRadioItem value="none" closeOnClick>
                    <span className="flex items-center gap-2">
                      <TaskPriorityIcon priority="none" />
                      <TaskPriorityLabel priority="none" />
                    </span>
                  </MenuRadioItem>
                </MenuRadioGroup>
              </MenuPopup>
            </Menu>
          </span>
          <Menu>
            <MenuTrigger
              render={
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  disabled={rowDisabled}
                  aria-label={gt`Change task status`}
                >
                  <Badge variant={taskStatusBadgeVariant(status)} size="sm">
                    {statusLabel}
                  </Badge>
                </Button>
              }
            />
            <MenuPopup align="end">
              <MenuRadioGroup
                value={status}
                onValueChange={(value) => void handleStatusChange(value as WorkstreamTaskStatus)}
              >
                <MenuRadioItem value="todo" closeOnClick>
                  <T>To do</T>
                </MenuRadioItem>
                <MenuRadioItem value="in_progress" disabled={blocked} closeOnClick>
                  <T>In progress</T>
                </MenuRadioItem>
                <MenuRadioItem value="review" closeOnClick>
                  <T>In review</T>
                </MenuRadioItem>
                <MenuRadioItem value="done" closeOnClick>
                  <T>Done</T>
                </MenuRadioItem>
              </MenuRadioGroup>
            </MenuPopup>
          </Menu>
          <Menu>
            <MenuTrigger
              render={
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost-muted"
                  disabled={rowDisabled}
                  aria-label={gt`Task actions`}
                >
                  <EllipsisIcon />
                </Button>
              }
            />
            <MenuPopup align="end">
              <MenuItem onClick={() => setLinking(true)}>
                <Link2Icon />
                <T>Link task</T>
              </MenuItem>
              <MenuItem
                onClick={() =>
                  copyToClipboard(
                    formatWorkstreamMarkdownLink({
                      workstreamId,
                      itemId: item.id,
                      title: item.title,
                      origin: "",
                    }),
                  )
                }
              >
                <CopyIcon />
                <T>Copy Markdown link</T>
              </MenuItem>
              <MenuSeparator />
              {!isDone && !canStartThread ? (
                <MenuItem
                  disabled={rowDisabled || isBeginningAny || blocked}
                  onClick={() => void onBeginTask(toOrgPickupableTask(workstream, item))}
                >
                  <PlayIcon />
                  <T>Start new thread</T>
                </MenuItem>
              ) : null}
              {canLinkWorkingThread ? (
                <MenuSub>
                  <MenuSubTrigger disabled={rowDisabled || blocked}>
                    <MessageSquareIcon />
                    <T>Link working thread</T>
                  </MenuSubTrigger>
                  <MenuSubPopup>
                    {assignableThreads.map((thread) => {
                      const isCurrent = linkedThreadId === thread.threadId;
                      return (
                        <MenuItem
                          key={thread.threadId}
                          disabled={rowDisabled || isCurrent}
                          onClick={() => void handleClaim(thread)}
                        >
                          {isCurrent ? (
                            <CheckIcon />
                          ) : thread.report?.status === "working" ? (
                            <span
                              aria-hidden="true"
                              className="size-1.5 shrink-0 rounded-full bg-info"
                            />
                          ) : (
                            <MessageSquareIcon />
                          )}
                          <span className="max-w-56 truncate">
                            {thread.title?.trim() || thread.threadId}
                          </span>
                        </MenuItem>
                      );
                    })}
                  </MenuSubPopup>
                </MenuSub>
              ) : null}
              {!isDone && !claim ? (
                <MenuItem disabled={blocked} onClick={() => void handleClaim()}>
                  <HandIcon />
                  <T>Claim</T>
                </MenuItem>
              ) : !isDone && canReleaseClaim ? (
                <MenuItem onClick={() => void handleRelease()}>
                  <Undo2Icon />
                  <T>Release claim</T>
                </MenuItem>
              ) : null}
              {canSnooze ? (
                <>
                  <MenuItem onClick={() => void handleSnooze(Date.now() + 2 * 60 * 60 * 1000)}>
                    <ClockIcon />
                    <T>Snooze 2 hours</T>
                  </MenuItem>
                  <MenuItem onClick={() => void handleSnooze(computeTomorrowNineAmMs())}>
                    <ClockIcon />
                    <T>Snooze until tomorrow 9:00 AM</T>
                  </MenuItem>
                </>
              ) : null}
              {!isDone && hasSchedule ? (
                <MenuItem onClick={() => void handleTogglePause()}>
                  {schedule.state === "paused" ? <PlayIcon /> : <PauseIcon />}
                  {schedule.state === "paused" ? <T>Resume schedule</T> : <T>Pause schedule</T>}
                </MenuItem>
              ) : null}
              {!isDone && onMoveOrder && activeOrderCount > 1 && activeOrderIndex !== undefined ? (
                <>
                  {hasTaskLifecycleMenuItems ? <MenuSeparator /> : null}
                  {activeOrderIndex > 0 ? (
                    <>
                      <MenuItem onClick={() => onMoveOrder("top")}>
                        <ArrowUpToLineIcon />
                        <T>Move to top</T>
                      </MenuItem>
                      <MenuItem onClick={() => onMoveOrder("up")}>
                        <ArrowUpIcon />
                        <T>Move up</T>
                      </MenuItem>
                    </>
                  ) : null}
                  {activeOrderIndex < activeOrderCount - 1 ? (
                    <>
                      <MenuItem onClick={() => onMoveOrder("down")}>
                        <ArrowDownIcon />
                        <T>Move down</T>
                      </MenuItem>
                      <MenuItem onClick={() => onMoveOrder("bottom")}>
                        <ArrowDownToLineIcon />
                        <T>Move to bottom</T>
                      </MenuItem>
                    </>
                  ) : null}
                </>
              ) : null}
              {!isDone &&
              (hasTaskLifecycleMenuItems || (onMoveOrder !== undefined && activeOrderCount > 1)) ? (
                <MenuSeparator />
              ) : null}
              <MenuItem variant="destructive" onClick={() => void handleDelete()}>
                <Trash2Icon />
                <T>Delete task</T>
              </MenuItem>
            </MenuPopup>
          </Menu>
          {linking ? (
            <TaskLinkDialog
              item={item}
              disabled={rowDisabled}
              onLink={(id, relation) => void changeLink(id, relation)}
              onClose={() => setLinking(false)}
            />
          ) : null}
        </div>
      </div>
    </div>
  );
}

function WorkstreamNoteRow({
  workstreamId,
  item,
  isMutating,
  runItemMutation,
}: {
  readonly workstreamId: string;
  readonly item: WorkstreamItemRecord;
  readonly isMutating: boolean;
  readonly runItemMutation: (itemId: string, fn: () => Promise<void>) => Promise<void>;
}) {
  const gt = useGT();
  const isOptimistic = isOptimisticWorkstreamItemId(item.id);

  const handleDelete = async () => {
    if (isMutating || isOptimistic) return;
    await runItemMutation(item.id, async () => {
      const optimistic = beginOptimisticWorkstreamUpdate(workstreamId, (detail) => {
        if (!detail.items.some((entry) => entry.id === item.id)) return detail;
        return {
          ...detail,
          workstream: {
            ...detail.workstream,
            noteCount: Math.max(0, (detail.workstream.noteCount ?? 0) - 1),
          },
          items: detail.items.filter((entry) => entry.id !== item.id),
        };
      });
      const result = await deleteWorkstreamItem(workstreamId, item.id);
      if (!result.ok) {
        optimistic.rollback();
        toastManager.add({
          type: "error",
          title: gt`Could not delete note`,
          description: result.error,
        });
        return;
      }
      optimistic.commit(() =>
        applyWorkstreamItemDeleted(workstreamId, item.id, result.data.workstream),
      );
    });
  };

  return (
    <div
      data-workstream-item-row={item.id}
      className={cn("rounded-lg border border-border bg-card p-3.5", isOptimistic && "opacity-80")}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="flex items-center gap-2">
            <StickyNoteIcon className="size-3.5 shrink-0 text-muted-foreground" />
            <h3 className="text-sm font-medium text-foreground">
              <WorkstreamMarkdown text={item.title} inline />
            </h3>
          </div>
          {item.body ? (
            <WorkstreamMarkdown
              text={item.body}
              className="text-sm leading-relaxed text-foreground/90"
            />
          ) : null}
          <div className="flex items-center gap-1.5 pt-1 text-2xs text-muted-foreground">
            <DockyardMemberAvatar
              displayName={item.author.displayName}
              avatarUrl={item.author.avatarUrl}
              size="xs"
            />
            <span className="font-medium text-foreground/80">{item.author.displayName}</span>
          </div>
        </div>
        <Button
          size="icon-xs"
          variant="ghost-destructive"
          disabled={isMutating || isOptimistic}
          aria-label={gt`Delete note`}
          onClick={() => void handleDelete()}
        >
          <Trash2Icon />
        </Button>
      </div>
    </div>
  );
}

export function WorkstreamWorkspaceView({
  workstreamId,
  focusedItemId,
}: {
  readonly workstreamId: string;
  readonly focusedItemId?: string | undefined;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const context = useDockyardContext();
  const signInOffered = useDockyardSignInOffered();
  const activeOrgId = context?.activeOrg.orgId ?? null;
  const userId = context?.user.userId;
  const detailState = useWorkstreamDetail(workstreamId);
  const mergedInto = useWorkstreamMergedInto(workstreamId);
  const peers = useWorkstreamPeers(workstreamId);
  const mentions = useMentions();
  const allThreads = useQuietThreadShells();
  const connectedEnvironmentIds = useConnectedEnvironmentIds();
  const itemsContainerRef = useRef<HTMLDivElement>(null);

  const [activeTab, setActiveTab] = useState<WorkstreamTab>("home");
  const activeItemTab: WorkstreamItemTab | null = activeTab === "home" ? null : activeTab;
  const [openComposerKey, setOpenComposerKey] = useState<string | null>(null);
  const [expandedDoneWorkstreamId, setExpandedDoneWorkstreamId] = useState<string | null>(null);
  const showDoneTasks = expandedDoneWorkstreamId === workstreamId;

  const [filtersState, setFiltersState] = useState<WorkstreamFilterState>(() =>
    createEmptyWorkstreamFilters(workstreamId),
  );
  const focusedItem = focusedItemId
    ? (detailState.detail?.items.find((entry) => entry.id === focusedItemId) ?? null)
    : null;
  const focusedItemKey = focusedItem ? `${workstreamId}:${focusedItem.id}` : null;
  const [appliedFocusedItemKey, setAppliedFocusedItemKey] = useState<string | null>(null);
  if (focusedItemKey !== null && focusedItemKey !== appliedFocusedItemKey) {
    setAppliedFocusedItemKey(focusedItemKey);
    if (focusedItem!.kind === "task") setFiltersState(createEmptyWorkstreamFilters(workstreamId));
    const targetTab: WorkstreamTab =
      focusedItem!.kind === "note" ? "notes" : focusedItem!.kind === "task" ? "tasks" : "home";
    if (activeTab !== targetTab) setActiveTab(targetTab);
    if (focusedItem!.kind === "task" && focusedItem!.status === "done") {
      setExpandedDoneWorkstreamId(workstreamId);
    }
  }

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the DOM row for a deep-linked workstream item into view
  useEffect(() => {
    if (!focusedItemKey || !focusedItemId) return;
    const container = itemsContainerRef.current;
    if (!container) return;
    const row = Array.from(
      container.querySelectorAll<HTMLElement>("[data-workstream-item-row]"),
    ).find((element) => element.dataset.workstreamItemRow === focusedItemId);
    row?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [focusedItemKey, focusedItemId]);
  const currentFilters =
    filtersState.workstreamId === workstreamId
      ? filtersState
      : createEmptyWorkstreamFilters(workstreamId);
  const {
    searchQuery,
    homeSections: selectedHomeSectionList,
    statuses: selectedTaskStatusList,
    priorities: selectedTaskPriorityList,
    tags: selectedTaskTagList,
    projectRepos: selectedTaskProjectList,
    noteAuthors: selectedNoteAuthorList,
    noteSort,
  } = currentFilters;
  const selectedHomeSections = new Set<WorkstreamHomeSectionFilter>(selectedHomeSectionList);
  const selectedTaskStatuses = new Set<WorkstreamTaskStatus>(selectedTaskStatusList);
  const selectedTaskPriorities = new Set<WorkstreamTaskPriorityFilter>(selectedTaskPriorityList);
  const selectedTaskTags = new Set<string>(selectedTaskTagList);
  const selectedTaskTagsLower = new Set<string>(
    selectedTaskTagList.map((entry) => entry.toLowerCase()),
  );
  const selectedTaskProjectRepos = new Set<string>(selectedTaskProjectList);
  const selectedTaskProjectsLower = new Set<string>(
    selectedTaskProjectList.map((entry) => entry.toLowerCase()),
  );
  const selectedNoteAuthors = new Set<string>(selectedNoteAuthorList);
  const taskDragSensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const [draft, setDraft] = useState<ItemFormDraft>(() =>
    createEmptyItemDraft(workstreamId, "tasks"),
  );
  const draftTab: WorkstreamItemTab = activeItemTab ?? "tasks";
  const currentDraft =
    draft.workstreamId === workstreamId && draft.tab === draftTab
      ? draft
      : createEmptyItemDraft(workstreamId, draftTab);
  const {
    title: newTitle,
    body: newBody,
    prompt: newPrompt,
    priority: newPriority,
    tags: newTags,
    projectRepos: newProjectRepos,
    showScheduleOptions,
    triggerKind,
    scheduledAtInput,
    dependsOnTaskId,
    delayAmount,
    delayUnit,
    avoidWeekends,
  } = currentDraft;
  const updateDraft = (patch: Partial<ItemFormDraft>) => {
    setDraft((current) => {
      const base =
        current.workstreamId === workstreamId && current.tab === draftTab
          ? current
          : createEmptyItemDraft(workstreamId, draftTab);
      return { ...base, ...patch, workstreamId, tab: draftTab };
    });
  };
  const inFlightItemIdsRef = useRef<Set<string>>(new Set());
  const [inFlightItemIds, setInFlightItemIds] = useState<ReadonlySet<string>>(() => new Set());
  const runItemMutation = async (itemId: string, fn: () => Promise<void>) => {
    if (inFlightItemIdsRef.current.has(itemId)) return;
    inFlightItemIdsRef.current.add(itemId);
    setInFlightItemIds(new Set(inFlightItemIdsRef.current));
    await Promise.resolve()
      .then(fn)
      .finally(() => {
        inFlightItemIdsRef.current.delete(itemId);
        setInFlightItemIds(new Set(inFlightItemIdsRef.current));
      });
  };
  const { beginTask, beginningTaskKey, isBeginningAny } = useBeginWorkstreamTask();
  const handleNewThread = useNewThreadHandler();
  const projects = useProjects();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const pullRequestsSupported = usePullRequestsSupported();
  const useSheetLayout = useRightPanelSheetLayout();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const rightPanelRef = pullRequestsSupported ? workstreamPanelRef(workstreamId) : null;
  const rightPanelState = useRightPanelStore((state) =>
    selectThreadRightPanelState(state.byThreadKey, rightPanelRef),
  );
  const selectedRightPanelSurface = useRightPanelStore((state) =>
    selectSelectedRightPanelSurface(state.byThreadKey, rightPanelRef),
  );
  const selectedPullRequestSurface =
    selectedRightPanelSurface?.kind === "pull-request" ? selectedRightPanelSurface : null;
  const rightPanelOpen = rightPanelState.isOpen && selectedPullRequestSurface !== null;
  const [maximizedWorkstreamId, setMaximizedWorkstreamId] = useState<string | null>(null);
  if (!rightPanelOpen && maximizedWorkstreamId !== null) setMaximizedWorkstreamId(null);
  const rightPanelMaximized =
    rightPanelOpen && !useSheetLayout && maximizedWorkstreamId === workstreamId;
  const toggleRightPanel = () => {
    if (rightPanelRef === null) return;
    if (rightPanelState.isOpen) {
      useRightPanelStore.getState().close(rightPanelRef);
      return;
    }
    if (selectedPullRequestSurface === null) return;
    useRightPanelStore.getState().show(rightPanelRef);
  };
  const toggleRightPanelMaximized = () => {
    if (rightPanelOpen) {
      setMaximizedWorkstreamId((current) => (current === workstreamId ? null : workstreamId));
      return;
    }
    if (selectedPullRequestSurface === null || rightPanelRef === null) return;
    useRightPanelStore.getState().show(rightPanelRef);
    setMaximizedWorkstreamId(workstreamId);
  };
  const panelToggleControls = (
    <PanelLayoutControls
      showTerminalControl={false}
      showThreadPanelControl={false}
      terminalAvailable={false}
      terminalOpen={false}
      terminalShortcutLabel={null}
      threadPanelOpen={false}
      threadPanelPresentation="inline"
      threadPanelShortcutLabel={null}
      onToggleThreadPanel={() => undefined}
      rightPanelAvailable={selectedPullRequestSurface !== null}
      rightPanelOpen={rightPanelOpen}
      rightPanelShortcutLabel={shortcutLabelForCommand(keybindings, "rightPanel.toggle")}
      rightPanelUnavailableLabel={gt`Select a pull request first`}
      onToggleTerminal={() => undefined}
      onToggleRightPanel={toggleRightPanel}
    />
  );
  const runEnsureScratch = useAtomCommand(projectsEnsureScratchCommand, { reportFailure: false });
  const [updatingStatus, setUpdatingStatus] = useState(false);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [savingTitle, setSavingTitle] = useState(false);
  const [editingGoal, setEditingGoal] = useState(false);
  const [goalDraft, setGoalDraft] = useState("");
  const [savingGoal, setSavingGoal] = useState(false);
  const [projectPopoverOpen, setProjectPopoverOpen] = useState(false);
  const [customProjectInput, setCustomProjectInput] = useState("");
  const [savingProjects, setSavingProjects] = useState(false);
  const [startingThread, setStartingThread] = useState(false);
  const [quickPrompt, setQuickPrompt] = useState("");
  const [threadDefaultsOpen, setThreadDefaultsOpen] = useState(false);
  const [uninvitedState, setUninvitedState] = useState<{
    readonly workstreamId: string;
    readonly candidates: ReadonlyArray<UninvitedMentionCandidate>;
  } | null>(null);
  const [addingUninvited, setAddingUninvited] = useState(false);
  const [linkPopoverOpen, setLinkPopoverOpen] = useState(false);
  const [linkingThreadId, setLinkingThreadId] = useState<string | null>(null);

  const hasUnreadWorkstreamMentions = mentions.some(
    (mention) =>
      mention.readAt === null &&
      mention.targetKind === "workstream" &&
      mention.workstreamId === workstreamId,
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers active workstream presence with the live WebSocket store
  useEffect(() => {
    const token = pushActivePresence({
      workstreamId,
      environmentId: null,
      threadId: null,
    });
    return () => {
      popActivePresence(token);
    };
  }, [workstreamId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads workstream detail when opening or switching orgs
  useEffect(() => {
    if (!activeOrgId || !userId) return;
    void loadWorkstreamDetail(workstreamId);
  }, [workstreamId, activeOrgId, userId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- auto-marks unread mentions for the currently viewed workstream as read
  useEffect(() => {
    if (!hasUnreadWorkstreamMentions) return;
    applyMentionsRead({ workstreamId });
    void markMentionsRead({ workstreamId }).then((result) => {
      if (result.ok) {
        applyMentionsRead({ workstreamId, unreadCount: result.data.unreadCount });
      }
    });
  }, [hasUnreadWorkstreamMentions, workstreamId]);

  const updateFilters = (patch: Partial<Omit<WorkstreamFilterState, "workstreamId">>) => {
    setFiltersState((current) => {
      const base =
        current.workstreamId === workstreamId
          ? current
          : createEmptyWorkstreamFilters(workstreamId);
      return { ...base, ...patch, workstreamId };
    });
    scrollContainerToTop(itemsContainerRef.current);
  };
  const toggleHomeSectionFilter = (target: WorkstreamHomeSectionFilter) => {
    const next = selectedHomeSections.has(target)
      ? selectedHomeSectionList.filter((entry) => entry !== target)
      : [...selectedHomeSectionList, target];
    updateFilters({ homeSections: next });
  };
  const toggleTaskStatusFilter = (target: WorkstreamTaskStatus) => {
    const next = selectedTaskStatuses.has(target)
      ? selectedTaskStatusList.filter((entry) => entry !== target)
      : [...selectedTaskStatusList, target];
    updateFilters({ statuses: next });
  };
  const toggleTaskPriorityFilter = (target: WorkstreamTaskPriorityFilter) => {
    const next = selectedTaskPriorities.has(target)
      ? selectedTaskPriorityList.filter((entry) => entry !== target)
      : [...selectedTaskPriorityList, target];
    updateFilters({ priorities: next });
  };
  const toggleTaskTagFilter = (target: string) => {
    const lower = target.toLowerCase();
    const next = selectedTaskTagsLower.has(lower)
      ? selectedTaskTagList.filter((entry) => entry.toLowerCase() !== lower)
      : [...selectedTaskTagList, target];
    updateFilters({ tags: next });
  };
  const toggleTaskProjectFilter = (target: string) => {
    const lower = target.toLowerCase();
    const next = selectedTaskProjectsLower.has(lower)
      ? selectedTaskProjectList.filter((entry) => entry.toLowerCase() !== lower)
      : [...selectedTaskProjectList, target];
    updateFilters({ projectRepos: next });
  };
  const toggleNoteAuthorFilter = (targetUserId: string) => {
    const next = selectedNoteAuthors.has(targetUserId)
      ? selectedNoteAuthorList.filter((entry) => entry !== targetUserId)
      : [...selectedNoteAuthorList, targetUserId];
    updateFilters({ noteAuthors: next });
  };
  const clearTaskFilters = () => {
    updateFilters({
      searchQuery: "",
      statuses: [],
      priorities: [],
      tags: [],
      projectRepos: [],
    });
  };
  const clearTaskDropdownFilters = () => {
    updateFilters({
      statuses: [],
      priorities: [],
      tags: [],
      projectRepos: [],
    });
  };
  const clearHomeFilters = () => {
    updateFilters({ searchQuery: "", homeSections: [] });
  };
  const clearNoteFilters = () => {
    updateFilters({ searchQuery: "", noteAuthors: [], noteSort: "newest" });
  };
  const selectTab = (nextTab: WorkstreamTab) => {
    setActiveTab(nextTab);
    if (nextTab !== "home") {
      setDraft((current) =>
        current.workstreamId === workstreamId && current.tab === nextTab
          ? current
          : createEmptyItemDraft(workstreamId, nextTab),
      );
    }
    scrollContainerToTop(itemsContainerRef.current);
  };

  const detail = detailState.detail;
  const workstream = detail?.workstream ?? null;
  const visibleWorkstream = !context && signInOffered ? null : workstream;
  const items = detail?.items ?? [];
  const connectedEnvironmentIdSet = new Set(connectedEnvironmentIds);
  const linkedThreads = overlayLocalWorkstreamThreads(
    detail?.threads ?? [],
    allThreads,
    connectedEnvironmentIdSet,
  );
  const activeCoordinatorThreadId =
    workstream?.coordinator && workstream.coordinator.leaseState !== "released"
      ? workstream.coordinator.threadId
      : null;
  const memberThreads = linkedThreads.filter(
    (thread) =>
      thread.threadId !== activeCoordinatorThreadId &&
      !isWorkstreamCoordinatorThreadId(thread.threadId),
  );
  const rawCoordinatorThread = detail?.coordinatorThread ?? null;
  const coordinatorThread =
    rawCoordinatorThread !== null
      ? (overlayLocalWorkstreamThreads(
          [rawCoordinatorThread],
          allThreads,
          connectedEnvironmentIdSet,
        )[0] ?? rawCoordinatorThread)
      : activeCoordinatorThreadId !== null
        ? (linkedThreads.find((thread) => thread.threadId === activeCoordinatorThreadId) ?? null)
        : null;
  const linkedThreadsById = new Map<string, WorkstreamLinkedThread>();
  for (const thread of linkedThreads) {
    linkedThreadsById.set(thread.threadId, thread);
  }
  if (coordinatorThread && !linkedThreadsById.has(coordinatorThread.threadId)) {
    linkedThreadsById.set(coordinatorThread.threadId, coordinatorThread);
  }
  const assignableTaskThreads = memberThreads.filter(
    (thread) =>
      thread.myRole !== "none" &&
      thread.report?.status !== "deleted" &&
      thread.report?.status !== "archived",
  );

  const tasks = items.filter((item) => item.kind === "task" && item.filingState !== "pending");
  const selectableUpstreamTasks = tasks.filter((item) => !isOptimisticWorkstreamItemId(item.id));
  const { active: allActiveTasks } = partitionWorkstreamTasks(tasks);
  const allActiveTaskIds = allActiveTasks
    .filter((item) => !isOptimisticWorkstreamItemId(item.id))
    .map((item) => item.id);
  const readyTasks = allActiveTasks.filter(
    (item) => item.schedule?.state === "ready" && !isTaskBlocked(item),
  );
  const tagFacets = collectWorkstreamTaskTagFacets(tasks);
  const suggestedWorkstreamTags = tagFacets.allTags.map((entry) => entry.tag);
  const projectFacets = collectWorkstreamTaskProjectFacets(tasks, workstream?.projectRepos);
  const hasAnyTagOptions = tagFacets.allTags.length > 0 || selectedTaskTagList.length > 0;
  const hasAnyProjectOptions =
    projectFacets.projects.length > 0 || selectedTaskProjectList.length > 0;
  const hasSearchQuery = searchQuery.trim().length > 0;
  const hasActiveTaskDropdownFilters =
    selectedTaskStatuses.size > 0 ||
    selectedTaskPriorities.size > 0 ||
    selectedTaskTags.size > 0 ||
    selectedTaskProjectRepos.size > 0;
  const hasActiveTaskFilters = hasSearchQuery || hasActiveTaskDropdownFilters;
  const filteredTasks = filterWorkstreamTasks(tasks, {
    searchQuery,
    statuses: selectedTaskStatuses,
    priorities: selectedTaskPriorities,
    tags: selectedTaskTags,
    projectRepos: selectedTaskProjectRepos,
  });
  const { active: activeTasks, done: doneTasks } = partitionWorkstreamTasks(filteredTasks);
  const visibleActiveTaskIds = activeTasks
    .filter((item) => !isOptimisticWorkstreamItemId(item.id))
    .map((item) => item.id);
  const visibleActiveIndexById = new Map(visibleActiveTaskIds.map((id, index) => [id, index]));
  const isFilteringDoneOnly = selectedTaskStatuses.size === 1 && selectedTaskStatuses.has("done");
  const doneTasksExpanded = showDoneTasks || hasActiveTaskFilters;
  const taskStatusCounts: Record<WorkstreamTaskStatus, number> = {
    todo: 0,
    in_progress: 0,
    review: 0,
    done: 0,
  };
  const taskPriorityCounts: Record<WorkstreamTaskPriorityFilter, number> = {
    urgent: 0,
    high: 0,
    medium: 0,
    low: 0,
    none: 0,
  };
  for (const task of tasks) {
    taskStatusCounts[normalizeWorkstreamTaskStatus(task.status)] += 1;
    const taskPriority: WorkstreamTaskPriorityFilter = isWorkstreamTaskPriority(task.priority)
      ? task.priority
      : "none";
    taskPriorityCounts[taskPriority] += 1;
  }
  const notes = items.filter((item) => item.kind === "note");
  const noteAuthorMap = new Map<
    string,
    { readonly userId: string; readonly displayName: string; readonly count: number }
  >();
  for (const note of notes) {
    const authorId = note.author.userId;
    if (!authorId) continue;
    const existing = noteAuthorMap.get(authorId);
    if (existing) {
      noteAuthorMap.set(authorId, { ...existing, count: existing.count + 1 });
    } else {
      noteAuthorMap.set(authorId, {
        userId: authorId,
        displayName: note.author.displayName || authorId,
        count: 1,
      });
    }
  }
  const noteAuthorFacets = Array.from(noteAuthorMap.values()).toSorted(
    (a, b) => b.count - a.count || a.displayName.localeCompare(b.displayName),
  );
  const hasMultipleNoteAuthors = noteAuthorFacets.length > 1 || selectedNoteAuthors.size > 0;
  const hasActiveNoteDropdownFilters = selectedNoteAuthors.size > 0 || noteSort !== "newest";
  const hasActiveNoteFilters = hasSearchQuery || selectedNoteAuthors.size > 0;
  const filteredNotes = filterWorkstreamNotes(notes, {
    searchQuery,
    authorIds: selectedNoteAuthors,
    sort: noteSort,
  });
  const homeData = workstream
    ? buildWorkstreamHomeData(workstream, memberThreads, items, {
        searchQuery,
        sectionFilters: selectedHomeSections,
      })
    : null;
  const homeSectionCounts = homeData?.counts ?? {
    needs_you: 0,
    blocked: 0,
    in_progress: 0,
    done: 0,
    total: 0,
    matched: 0,
  };
  const activeTabDropdownFilterCount =
    activeTab === "tasks"
      ? selectedTaskStatuses.size +
        selectedTaskPriorities.size +
        selectedTaskTags.size +
        selectedTaskProjectRepos.size
      : activeTab === "home"
        ? selectedHomeSections.size
        : selectedNoteAuthors.size + (noteSort !== "newest" ? 1 : 0);
  const activeTabMatchCounts =
    activeTab === "tasks"
      ? hasActiveTaskFilters && tasks.length > 0
        ? { matched: filteredTasks.length, total: tasks.length }
        : null
      : activeTab === "notes"
        ? hasActiveNoteFilters && notes.length > 0
          ? { matched: filteredNotes.length, total: notes.length }
          : null
        : (hasSearchQuery || selectedHomeSections.size > 0) && homeSectionCounts.total > 0
          ? { matched: homeSectionCounts.matched, total: homeSectionCounts.total }
          : null;
  const showSearchClearAction = searchQuery.length > 0 || activeTabDropdownFilterCount > 0;
  const handleClearSearchOrFilters = () => {
    if (searchQuery.length > 0) {
      updateFilters({ searchQuery: "" });
      return;
    }
    if (activeTab === "tasks") {
      clearTaskDropdownFilters();
    } else if (activeTab === "home") {
      updateFilters({ homeSections: [] });
    } else {
      updateFilters({ noteAuthors: [], noteSort: "newest" });
    }
  };

  const linkedThreadIds = new Set(memberThreads.map((thread) => thread.threadId));
  if (activeCoordinatorThreadId) {
    linkedThreadIds.add(activeCoordinatorThreadId);
  }
  const linkableThreads = allThreads
    .filter(
      (thread) =>
        !linkedThreadIds.has(thread.id) &&
        !isWorkstreamCoordinatorThreadId(thread.id) &&
        !isWorkstreamCoordinatorAvatarSeed(thread.persistentIdentity?.avatarSeed),
    )
    .slice(0, 20);

  const composerKey = activeItemTab !== null ? `${workstreamId}:${activeItemTab}` : null;
  const isComposerOpen =
    activeItemTab !== null && (openComposerKey === composerKey || !isItemDraftEmpty(currentDraft));
  const canSubmitItem =
    activeItemTab === "notes"
      ? newTitle.trim().length > 0 || newBody.trim().length > 0
      : newTitle.trim().length > 0;

  const handleAddItem = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!activeItemTab) return;
    const trimmedTitle = newTitle.trim();
    const trimmedBody = newBody.trim();
    const trimmedPrompt = newPrompt.trim();
    const kind = activeItemTab === "tasks" ? "task" : "note";
    if (kind === "note" ? !trimmedTitle && !trimmedBody : !trimmedTitle) return;

    let schedule: WorkstreamTaskScheduleInput | undefined;
    if (kind === "task") {
      const gateMode = "none";
      if (triggerKind === "at_time") {
        const parsedMs = scheduledAtInput ? Date.parse(scheduledAtInput) : Number.NaN;
        if (!Number.isFinite(parsedMs)) {
          toastManager.add({
            type: "warning",
            title: gt`Pick a date and time`,
            description: gt`Choose when this scheduled task should become ready.`,
          });
          return;
        }
        schedule = {
          triggerKind: "at_time",
          scheduledAt: parsedMs,
          avoidWeekends,
          timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || null,
          gateMode,
        };
      } else if (triggerKind === "after_task") {
        if (!dependsOnTaskId) {
          toastManager.add({
            type: "warning",
            title: gt`Select an upstream task`,
            description: gt`Choose which task must complete before this step arms.`,
          });
          return;
        }
        const numericDelay = Math.max(0, Number.parseFloat(delayAmount) || 0);
        const delayMs = Math.round(
          numericDelay * (delayUnit === "days" ? 24 * 60 * 60 * 1000 : 60 * 60 * 1000),
        );
        schedule = {
          triggerKind: "after_task",
          dependsOnTaskId,
          delayMs,
          avoidWeekends,
          timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || null,
          gateMode,
        };
      } else if (showScheduleOptions || trimmedPrompt) {
        schedule = {
          triggerKind: "immediate",
          gateMode,
        };
      }
    }

    const submittedDraft: ItemFormDraft = {
      ...currentDraft,
      workstreamId,
      tab: activeItemTab,
    };
    const submittedPriority = kind === "task" ? newPriority : null;
    const submittedTags = kind === "task" ? [...newTags] : [];
    const submittedProjectRepos = kind === "task" ? [...newProjectRepos] : [];
    const expectedAuthorId = context?.user.userId ?? "";
    const existingAuthoritativeIds = new Set(
      items.filter((entry) => !isOptimisticWorkstreamItemId(entry.id)).map((entry) => entry.id),
    );
    const priorPendingMatches = items.filter(
      (entry) =>
        isOptimisticWorkstreamItemId(entry.id) &&
        entry.kind === kind &&
        entry.title === trimmedTitle &&
        entry.body === trimmedBody,
    ).length;
    const maxActiveSortOrder = allActiveTasks.reduce<number | null>((max, entry) => {
      if (typeof entry.sortOrder !== "number" || !Number.isFinite(entry.sortOrder)) return max;
      return max === null ? entry.sortOrder : Math.max(max, entry.sortOrder);
    }, null);
    const optimisticItem = createOptimisticWorkstreamItem({
      workstreamId,
      kind,
      title: trimmedTitle,
      body: trimmedBody,
      priority: submittedPriority,
      sortOrder: maxActiveSortOrder !== null ? maxActiveSortOrder + 1 : null,
      tags: submittedTags,
      projectRepos: submittedProjectRepos,
      prompt: trimmedPrompt,
      author: context
        ? {
            userId: context.user.userId,
            displayName: formatDockyardMemberLabel(context.user),
            avatarUrl: context.user.avatarUrl,
          }
        : { userId: "", displayName: "" },
    });

    const optimistic = beginOptimisticWorkstreamUpdate(workstreamId, (current) => {
      const echoedMatches = current.items.filter(
        (entry) =>
          !isOptimisticWorkstreamItemId(entry.id) &&
          !existingAuthoritativeIds.has(entry.id) &&
          entry.kind === kind &&
          entry.title === trimmedTitle &&
          entry.body === trimmedBody &&
          (!expectedAuthorId || entry.author.userId === expectedAuthorId),
      ).length;
      if (echoedMatches > priorPendingMatches) {
        return current;
      }
      return {
        ...current,
        workstream: {
          ...current.workstream,
          ...(kind === "task"
            ? { taskCount: (current.workstream.taskCount ?? 0) + 1 }
            : { noteCount: (current.workstream.noteCount ?? 0) + 1 }),
        },
        items: [...current.items, optimisticItem],
      };
    });

    setDraft(createEmptyItemDraft(workstreamId, activeItemTab, submittedDraft.showScheduleOptions));
    setOpenComposerKey(null);

    const result = await createWorkstreamItem(
      workstreamId,
      {
        kind,
        title: trimmedTitle,
        body: trimmedBody || undefined,
        ...(kind === "task" && submittedPriority !== null ? { priority: submittedPriority } : {}),
        ...(kind === "task" && submittedTags.length > 0 ? { tags: submittedTags } : {}),
        ...(kind === "task" && submittedProjectRepos.length > 0
          ? { projectRepos: submittedProjectRepos }
          : {}),
        ...(kind === "task" && trimmedPrompt ? { prompt: trimmedPrompt } : {}),
        ...(kind === "task" && schedule ? { schedule } : {}),
      },
      { environmentId: primaryEnvironmentId },
    );
    if (!result.ok) {
      optimistic.rollback();
      setDraft((current) => {
        if (
          current.workstreamId !== submittedDraft.workstreamId ||
          current.tab !== submittedDraft.tab ||
          !isItemDraftEmpty(current)
        ) {
          return current;
        }
        return submittedDraft;
      });
      toastManager.add({
        type: "error",
        title: gt`Could not add item`,
        description: result.error,
      });
      return;
    }
    optimistic.commit(() =>
      applyWorkstreamItemUpserted(workstreamId, result.data.item, result.data.workstream),
    );
    if (result.data.mentions && result.data.mentions.uninvited.length > 0) {
      setUninvitedState({
        workstreamId,
        candidates: result.data.mentions.uninvited,
      });
    }
  };

  const handleReorderActiveTasks = async (payload: WorkstreamTaskRelativeReorder | null) => {
    if (!payload || payload.taskIds.length === 0) return;
    const optimisticIds = applyRelativeTaskReorder(allActiveTaskIds, payload);
    const optimisticOrders = optimisticIds
      ? new Map(optimisticIds.map((id, index) => [id, index]))
      : null;
    const optimistic = optimisticOrders
      ? beginOptimisticWorkstreamUpdate(workstreamId, (current) => ({
          ...current,
          items: current.items.map((entry) => {
            const nextOrder = optimisticOrders.get(entry.id);
            return nextOrder !== undefined ? { ...entry, sortOrder: nextOrder } : entry;
          }),
        }))
      : null;
    const result = await reorderWorkstreamTasks(workstreamId, payload);
    if (!result.ok) {
      optimistic?.rollback();
      toastManager.add({
        type: "error",
        title: gt`Could not reorder tasks`,
        description: result.error,
      });
      return;
    }
    const commit = () =>
      applyWorkstreamItemsReordered(
        workstreamId,
        result.data.itemOrders,
        result.data.workstream,
        result.data.updatedAt,
      );
    if (optimistic) optimistic.commit(commit);
    else commit();
  };

  const handleTaskDragEnd = (event: DragEndEvent) => {
    if (event.over === null || event.active.id === event.over.id) return;
    const payload = planRelativeTaskDragReorder(
      visibleActiveTaskIds,
      String(event.active.id),
      String(event.over.id),
    );
    if (payload) {
      void handleReorderActiveTasks(payload);
    }
  };

  const handleSaveGoal = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!workstream || savingGoal) return;
    const trimmedGoal = goalDraft.trim();
    setSavingGoal(true);
    const result = await updateWorkstream(workstreamId, { goal: trimmedGoal });
    setSavingGoal(false);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not update goal`,
        description: result.error,
      });
      return;
    }
    applyWorkstreamUpserted(result.data.workstream);
    setEditingGoal(false);
    if (trimmedGoal && extractMentionHandles(trimmedGoal).length > 0) {
      void createMentions({
        targetKind: "workstream",
        workstreamId,
        targetTitle: result.data.workstream.title,
        text: trimmedGoal,
      }).then((mentionResult) => {
        if (mentionResult.ok && mentionResult.data.uninvited.length > 0) {
          setUninvitedState({
            workstreamId,
            candidates: mentionResult.data.uninvited,
          });
        }
      });
    }
  };

  const handleAddUninvitedParticipants = async (
    candidatesToAdd: ReadonlyArray<UninvitedMentionCandidate>,
  ) => {
    if (addingUninvited || candidatesToAdd.length === 0) return;
    const addUserIds = candidatesToAdd
      .filter((candidate) => candidate.kind === "user")
      .map((candidate) => candidate.id);
    const addTeamIds = candidatesToAdd
      .filter((candidate) => candidate.kind === "team")
      .map((candidate) => candidate.id);
    setAddingUninvited(true);
    const result = await updateWorkstreamParticipants(workstreamId, {
      ...(addUserIds.length > 0 ? { addUserIds } : {}),
      ...(addTeamIds.length > 0 ? { addTeamIds } : {}),
    });
    setAddingUninvited(false);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not add workstream participants`,
        description: result.error,
      });
      return;
    }
    applyWorkstreamUpserted(result.data.workstream);
    const addedKeys = new Set(
      candidatesToAdd.map((candidate) => `${candidate.kind}:${candidate.id}`),
    );
    setUninvitedState((current) => {
      if (!current || current.workstreamId !== workstreamId) return current;
      const remaining = current.candidates.filter(
        (candidate) => !addedKeys.has(`${candidate.kind}:${candidate.id}`),
      );
      return remaining.length > 0 ? { ...current, candidates: remaining } : null;
    });
    toastManager.add({
      type: "success",
      title: gt`Added to workstream`,
    });
  };

  const activeUninvitedCandidates =
    uninvitedState !== null && uninvitedState.workstreamId === workstreamId
      ? uninvitedState.candidates
      : [];

  const handleWorkstreamStatusChange = async (nextStatus: WorkstreamStatus) => {
    if (!workstream || updatingStatus || nextStatus === workstream.status) return;
    setUpdatingStatus(true);
    const result = await updateWorkstream(workstreamId, { status: nextStatus });
    setUpdatingStatus(false);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not update workstream`,
        description: result.error,
      });
      return;
    }
    applyWorkstreamUpserted(result.data.workstream);
  };

  const handleDeleteWorkstream = async () => {
    if (!workstream) return;
    const confirmed = await requestConfirmDialog(
      gt`Delete workstream "${{ title: workstream.title }}"? Its tasks and notes will be permanently removed.`,
      { variant: "destructive" },
    );
    if (!confirmed) return;
    const result = await deleteWorkstream(workstreamId);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not delete workstream`,
        description: result.error,
      });
      return;
    }
    applyWorkstreamDeleted(workstreamId);
    toastManager.add({ type: "success", title: gt`Deleted workstream` });
    void navigate({ to: "/" });
  };

  const handleSaveTitle = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = titleDraft.trim();
    if (!workstream || !trimmed || savingTitle) return;
    if (trimmed === workstream.title) {
      setEditingTitle(false);
      return;
    }
    setSavingTitle(true);
    const result = await updateWorkstream(workstreamId, { title: trimmed });
    setSavingTitle(false);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not rename workstream`,
        description: result.error,
      });
      return;
    }
    applyWorkstreamUpserted(result.data.workstream);
    setEditingTitle(false);
  };

  const workstreamProjectRepos = workstream?.projectRepos ?? [];
  const usableLocalProjects = projects
    .filter((project) => project.archivedAt == null && project.isScratch !== true)
    .toSorted((a, b) => {
      const aPrimary = primaryEnvironmentId !== null && a.environmentId === primaryEnvironmentId;
      const bPrimary = primaryEnvironmentId !== null && b.environmentId === primaryEnvironmentId;
      if (aPrimary !== bPrimary) return aPrimary ? -1 : 1;
      return a.title.localeCompare(b.title);
    });
  const localRepoSlugs: Array<string> = [];
  const seenLocalRepos = new Set<string>();
  for (const project of usableLocalProjects) {
    const slug = getPrimaryProjectRepoSlug(project);
    const key = slug.toLowerCase();
    if (!seenLocalRepos.has(key)) {
      seenLocalRepos.add(key);
      localRepoSlugs.push(slug);
    }
  }
  const projectRepoLowerSet = new Set(workstreamProjectRepos.map((repo) => repo.toLowerCase()));
  const addableLocalRepos = localRepoSlugs.filter(
    (slug) => !projectRepoLowerSet.has(slug.toLowerCase()),
  );

  const handleUpdateProjectRepos = async (nextRepos: ReadonlyArray<string>) => {
    if (!workstream || savingProjects) return;
    setSavingProjects(true);
    const result = await updateWorkstream(workstreamId, { projectRepos: nextRepos });
    setSavingProjects(false);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not update workstream projects`,
        description: result.error,
      });
      return;
    }
    applyWorkstreamUpserted(result.data.workstream);
  };

  const handleAddProjectRepo = async (rawSlug: string) => {
    const clean = rawSlug.trim().replace(/^\/+|\/+$/g, "");
    if (!clean || projectRepoLowerSet.has(clean.toLowerCase())) return;
    setCustomProjectInput("");
    setProjectPopoverOpen(false);
    await handleUpdateProjectRepos([...workstreamProjectRepos, clean]);
  };

  const handleRemoveProjectRepo = async (repo: string) => {
    await handleUpdateProjectRepos(
      workstreamProjectRepos.filter((entry) => entry.toLowerCase() !== repo.toLowerCase()),
    );
  };

  const handleSetPrimaryProjectRepo = async (repo: string) => {
    const rest = workstreamProjectRepos.filter(
      (entry) => entry.toLowerCase() !== repo.toLowerCase(),
    );
    await handleUpdateProjectRepos([repo, ...rest]);
  };

  const resolveWorkstreamLaunchTarget = (explicitRepo?: string | null): LaunchTarget | null => {
    if (explicitRepo === null) {
      return primaryEnvironmentId ? { kind: "scratch", environmentId: primaryEnvironmentId } : null;
    }
    return resolveWorkstreamProjectOrScratchTarget(
      explicitRepo ? [explicitRepo] : workstreamProjectRepos,
      projects,
      primaryEnvironmentId,
    );
  };

  const handleStartNewThread = async (explicitRepo?: string | null, initialPrompt?: string) => {
    if (!workstream || startingThread) return;
    setStartingThread(true);

    let targetRef = (() => {
      if (explicitRepo !== null) {
        const candidateRepos = explicitRepo ? [explicitRepo] : workstreamProjectRepos;
        for (const repo of candidateRepos) {
          const matchedProject = matchLocalProjectByRepoSlug(
            repo,
            usableLocalProjects,
            primaryEnvironmentId,
          );
          if (matchedProject) {
            return scopeProjectRef(matchedProject.environmentId, matchedProject.id);
          }
        }
      }
      const existingScratch =
        projects.find(
          (project) =>
            project.archivedAt == null &&
            project.isScratch === true &&
            (primaryEnvironmentId === null || project.environmentId === primaryEnvironmentId),
        ) ??
        projects.find((project) => project.archivedAt == null && project.isScratch === true) ??
        null;
      return existingScratch
        ? scopeProjectRef(existingScratch.environmentId, existingScratch.id)
        : null;
    })();

    if (!targetRef && primaryEnvironmentId) {
      const scratchResult = await runEnsureScratch({
        environmentId: primaryEnvironmentId,
        input: {},
      });
      if (scratchResult._tag === "Success") {
        targetRef = scopeProjectRef(primaryEnvironmentId, scratchResult.value.projectId);
      }
    }

    if (!targetRef) {
      setStartingThread(false);
      toastManager.add({
        type: "info",
        title: gt`No connected environment available`,
        description: gt`Open Dockyard 7 on a connected computer to start a thread in this workstream.`,
      });
      return;
    }

    const defaults = workstream.threadDefaults ?? null;
    const trimmedPrompt = initialPrompt?.trim();
    const created = await handleNewThread(targetRef, {
      ...(defaults?.envMode !== undefined ? { envMode: defaults.envMode } : {}),
      ...(defaults?.baseBranch ? { branch: defaults.baseBranch } : {}),
      ...(defaults?.startFromOrigin !== undefined
        ? { startFromOrigin: defaults.startFromOrigin }
        : {}),
      ...(trimmedPrompt ? { prompt: trimmedPrompt } : {}),
    }).catch(() => null);
    setStartingThread(false);
    if (created) {
      if (trimmedPrompt) {
        setQuickPrompt("");
      }
      setPendingDraftWorkstream(created.threadId, {
        id: workstream.id,
        title: workstream.title,
      });
      applyWorkstreamThreadDefaultsToDraft({
        environmentId: targetRef.environmentId,
        threadId: created.threadId,
        draftId: created.draftId,
        threadDefaults: defaults,
      });
    }
  };

  const handleLinkThread = async (thread: {
    readonly id: string;
    readonly environmentId: string;
    readonly title: string;
    readonly branch: string | null;
  }) => {
    if (linkingThreadId) return;
    setLinkingThreadId(thread.id);
    const result = await linkWorkstreamThread(workstreamId, {
      threadId: thread.id,
      environmentId: thread.environmentId,
      title: thread.title,
      branch: thread.branch,
    });
    setLinkingThreadId(null);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not link thread`,
        description: result.error,
      });
      return;
    }
    applyWorkstreamThreadsUpdated(workstreamId, result.data.threads, result.data.workstream);
    setLinkPopoverOpen(false);
  };

  const handleUnlinkThread = async (threadId: string) => {
    if (linkingThreadId) return;
    setLinkingThreadId(threadId);
    const result = await unlinkWorkstreamThread(workstreamId, threadId);
    setLinkingThreadId(null);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not unlink thread`,
        description: result.error,
      });
      return;
    }
    applyWorkstreamThreadsUpdated(workstreamId, result.data.threads, result.data.workstream);
  };

  if (mergedInto !== null) {
    return (
      <Navigate to="/workstreams/$workstreamId" params={{ workstreamId: mergedInto }} replace />
    );
  }

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <WorkstreamPanelRefContext value={rightPanelRef}>
        <div className="relative flex min-h-0 flex-1">
          <div
            inert={rightPanelMaximized}
            className={cn(
              "flex min-h-0 min-w-0 flex-col overflow-x-hidden bg-background",
              rightPanelMaximized ? "w-0 flex-none" : "flex-1",
            )}
          >
            <WorkspacePageHeader
              electron={isElectron}
              reserveNativeControls={!rightPanelOpen || useSheetLayout}
              className="@container/workstream-header border-b border-border/60"
            >
              <div className="flex min-w-0 flex-1 items-center gap-2">
                <WorkstreamAvatar
                  workstream={workstream ?? { id: workstreamId }}
                  size={18}
                  className="size-4.5"
                />
                {editingTitle && workstream ? (
                  <form
                    onSubmit={(event) => void handleSaveTitle(event)}
                    className="flex min-w-0 flex-1 items-center gap-1.5"
                  >
                    <div className="min-w-0 max-w-sm flex-1">
                      <Input
                        size="compact"
                        autoFocus
                        aria-label={gt`Workstream title`}
                        value={titleDraft}
                        onChange={(event) => setTitleDraft(event.target.value)}
                        onKeyDown={(event) => {
                          if (event.key === "Escape") {
                            event.preventDefault();
                            setEditingTitle(false);
                          }
                        }}
                      />
                    </div>
                    <Button
                      type="submit"
                      size="xs"
                      disabled={savingTitle || titleDraft.trim().length === 0}
                      aria-busy={savingTitle}
                    >
                      {savingTitle ? <Spinner size="xs" /> : <CheckIcon />}
                      <T>Save</T>
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      disabled={savingTitle}
                      onClick={() => setEditingTitle(false)}
                    >
                      <T>Cancel</T>
                    </Button>
                  </form>
                ) : (
                  <>
                    <button
                      type="button"
                      disabled={!workstream}
                      onClick={() => {
                        if (!workstream) return;
                        setTitleDraft(workstream.title);
                        setEditingTitle(true);
                      }}
                      className="group inline-flex min-w-0 cursor-pointer items-center gap-1.5 rounded-sm text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    >
                      <h1 className="min-w-0 truncate text-sm font-semibold text-foreground group-hover:underline">
                        {workstream?.title ?? gt`Workstream`}
                      </h1>
                      {workstream ? (
                        <PencilIcon
                          aria-label={gt`Rename workstream`}
                          className="size-3 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100"
                        />
                      ) : null}
                    </button>
                    {workstream?.teamSlug ? (
                      <span className="hidden shrink-0 @[30rem]/workstream-header:inline-flex">
                        <Badge variant="secondary" size="sm">
                          @{workstream.teamSlug}
                        </Badge>
                      </span>
                    ) : null}
                  </>
                )}
              </div>
              <div
                className={cn(
                  "flex shrink-0 items-center gap-1.5 @[34rem]/workstream-header:gap-2",
                  editingTitle && "hidden sm:flex",
                )}
              >
                <span className="hidden @[34rem]/workstream-header:inline-flex">
                  <PeerAvatarStack peers={peers} size="sm" />
                </span>
                {context && workstream ? (
                  <WorkstreamParticipantsPopover
                    context={context}
                    workstream={workstream}
                    peers={peers}
                  />
                ) : null}
                {workstream ? (
                  <>
                    <div className="hidden w-28 @[34rem]/workstream-header:block">
                      <Select
                        value={workstream.status}
                        disabled={updatingStatus}
                        onValueChange={(value) => {
                          if (value) void handleWorkstreamStatusChange(value as WorkstreamStatus);
                        }}
                      >
                        <SelectTrigger size="xs">
                          <SelectValue>
                            {workstream.status === "active" ? (
                              <T>Active</T>
                            ) : workstream.status === "paused" ? (
                              <T>Paused</T>
                            ) : workstream.status === "completed" ? (
                              <T>Completed</T>
                            ) : (
                              <T>Archived</T>
                            )}
                          </SelectValue>
                        </SelectTrigger>
                        <SelectPopup>
                          <SelectItem value="active">
                            <T>Active</T>
                          </SelectItem>
                          <SelectItem value="paused">
                            <T>Paused</T>
                          </SelectItem>
                          <SelectItem value="completed">
                            <T>Completed</T>
                          </SelectItem>
                          <SelectItem value="archived">
                            <T>Archived</T>
                          </SelectItem>
                        </SelectPopup>
                      </Select>
                    </div>
                    <WorkstreamActionsMenu
                      workstream={workstream}
                      updatingStatus={updatingStatus}
                      onStatusChange={(next) => void handleWorkstreamStatusChange(next)}
                      onOpenThreadDefaults={() => setThreadDefaultsOpen(true)}
                      onOpenFullNewThread={() => void handleStartNewThread()}
                      onDelete={() => void handleDeleteWorkstream()}
                    />
                  </>
                ) : null}
                {!rightPanelOpen && selectedPullRequestSurface !== null
                  ? panelToggleControls
                  : null}
              </div>
            </WorkspacePageHeader>

            {visibleWorkstream ? (
              <div
                data-workstream-controls-bar="true"
                className="shrink-0 border-b border-border/60 bg-background"
              >
                <div className="mx-auto flex w-full max-w-4xl flex-col gap-2 px-3 pt-3 pb-2 sm:px-6">
                  <div data-workstream-search-bar="true" className="flex items-center gap-1.5">
                    <div className="min-w-0 flex-1">
                      <InputGroup>
                        <InputGroupAddon align="inline-start">
                          <SearchIcon aria-hidden="true" />
                        </InputGroupAddon>
                        <InputGroupInput
                          size="compact"
                          type="search"
                          data-workstream-search="true"
                          data-workstream-task-search="true"
                          aria-label={gt`Search workstream`}
                          placeholder={gt`Search workstream…`}
                          value={searchQuery}
                          onChange={(event) => updateFilters({ searchQuery: event.target.value })}
                        />
                        {showSearchClearAction ? (
                          <InputGroupAddon align="inline-end">
                            {activeTabMatchCounts ? (
                              <span
                                data-workstream-filter-count="true"
                                className="whitespace-nowrap text-2xs text-muted-foreground tabular-nums"
                              >
                                <T>
                                  <Var>{activeTabMatchCounts.matched}</Var> of{" "}
                                  <Var>{activeTabMatchCounts.total}</Var>
                                </T>
                              </span>
                            ) : null}
                            <SharedTooltipTrigger
                              label={
                                searchQuery.length > 0 ? <T>Clear search</T> : <T>Clear filters</T>
                              }
                              render={
                                <Button
                                  type="button"
                                  size="icon-xs"
                                  variant="ghost-muted"
                                  data-workstream-clear-search="true"
                                  aria-label={
                                    searchQuery.length > 0 ? gt`Clear search` : gt`Clear filters`
                                  }
                                  onClick={handleClearSearchOrFilters}
                                >
                                  <XIcon />
                                </Button>
                              }
                            />
                          </InputGroupAddon>
                        ) : null}
                      </InputGroup>
                    </div>
                    <Menu>
                      <SharedTooltipTrigger
                        label={
                          activeTabDropdownFilterCount > 0 ? (
                            <T>
                              Filters (<Var>{activeTabDropdownFilterCount}</Var> active)
                            </T>
                          ) : (
                            <T>Filters</T>
                          )
                        }
                        render={
                          <MenuTrigger
                            render={
                              <Button
                                type="button"
                                size="icon-sm"
                                variant={activeTabDropdownFilterCount > 0 ? "secondary" : "outline"}
                                data-workstream-filter-trigger="true"
                                aria-label={
                                  activeTabDropdownFilterCount > 0
                                    ? gt`Filters (${{ count: activeTabDropdownFilterCount }} active)`
                                    : gt`Filters`
                                }
                              />
                            }
                          />
                        }
                      >
                        <span className="relative flex shrink-0 items-center justify-center">
                          <ListFilterIcon />
                          {activeTabDropdownFilterCount > 0 ? (
                            <span
                              aria-hidden="true"
                              className="pointer-events-none absolute -top-1.5 -right-1.5 grid min-w-3.5 place-items-center rounded-full bg-primary px-0.5 text-3xs font-semibold leading-3.5 text-primary-foreground tabular-nums"
                            >
                              {activeTabDropdownFilterCount}
                            </span>
                          ) : null}
                        </span>
                      </SharedTooltipTrigger>
                      <MenuPopup align="end" data-workstream-filter-menu="true">
                        {activeTab === "tasks" ? (
                          <>
                            <MenuSub>
                              <MenuSubTrigger data-workstream-task-priority-filter="true">
                                <TaskPriorityIcon
                                  priority={
                                    selectedTaskPriorityList.length === 1
                                      ? selectedTaskPriorityList[0]!
                                      : "none"
                                  }
                                />
                                <span className="flex-1">
                                  <T>Priority</T>
                                </span>
                                {selectedTaskPriorityList.length > 0 ? (
                                  <MenuItemDetail>
                                    {selectedTaskPriorityList.length === 1 ? (
                                      <TaskPriorityLabel priority={selectedTaskPriorityList[0]!} />
                                    ) : (
                                      selectedTaskPriorityList.length
                                    )}
                                  </MenuItemDetail>
                                ) : null}
                              </MenuSubTrigger>
                              <MenuSubPopup>
                                {WORKSTREAM_TASK_PRIORITY_FILTER_OPTIONS.map((option) => (
                                  <MenuCheckboxItem
                                    key={option}
                                    checked={selectedTaskPriorities.has(option)}
                                    onCheckedChange={() => toggleTaskPriorityFilter(option)}
                                  >
                                    <span className="flex items-center gap-2">
                                      <TaskPriorityIcon priority={option} />
                                      <span className="flex-1">
                                        <TaskPriorityLabel priority={option} />
                                      </span>
                                      <MenuItemDetail>{taskPriorityCounts[option]}</MenuItemDetail>
                                    </span>
                                  </MenuCheckboxItem>
                                ))}
                                {selectedTaskPriorities.size > 0 ? (
                                  <>
                                    <MenuSeparator />
                                    <MenuItem onClick={() => updateFilters({ priorities: [] })}>
                                      <XIcon />
                                      <T>Clear priority filter</T>
                                    </MenuItem>
                                  </>
                                ) : null}
                              </MenuSubPopup>
                            </MenuSub>

                            <MenuSub>
                              <MenuSubTrigger data-workstream-task-status-filter="true">
                                <CircleDashedIcon />
                                <span className="flex-1">
                                  <T>Status</T>
                                </span>
                                {selectedTaskStatusList.length > 0 ? (
                                  <MenuItemDetail>
                                    {selectedTaskStatusList.length === 1 ? (
                                      <TaskStatusLabel status={selectedTaskStatusList[0]!} />
                                    ) : (
                                      selectedTaskStatusList.length
                                    )}
                                  </MenuItemDetail>
                                ) : null}
                              </MenuSubTrigger>
                              <MenuSubPopup>
                                {WORKSTREAM_TASK_STATUS_OPTIONS.map((option) => (
                                  <MenuCheckboxItem
                                    key={option}
                                    checked={selectedTaskStatuses.has(option)}
                                    onCheckedChange={() => toggleTaskStatusFilter(option)}
                                  >
                                    <span className="flex items-center gap-2">
                                      <span className="flex-1">
                                        <TaskStatusLabel status={option} />
                                      </span>
                                      <MenuItemDetail>{taskStatusCounts[option]}</MenuItemDetail>
                                    </span>
                                  </MenuCheckboxItem>
                                ))}
                                {selectedTaskStatuses.size > 0 ? (
                                  <>
                                    <MenuSeparator />
                                    <MenuItem onClick={() => updateFilters({ statuses: [] })}>
                                      <XIcon />
                                      <T>Clear status filter</T>
                                    </MenuItem>
                                  </>
                                ) : null}
                              </MenuSubPopup>
                            </MenuSub>

                            {hasAnyProjectOptions ? (
                              <MenuSub>
                                <MenuSubTrigger data-workstream-task-project-filter="true">
                                  <FolderGit2Icon />
                                  <span className="flex-1">
                                    <T>Project</T>
                                  </span>
                                  {selectedTaskProjectList.length > 0 ? (
                                    <MenuItemDetail>
                                      {selectedTaskProjectList.length === 1 ? (
                                        selectedTaskProjectList[0] === "none" ? (
                                          <T>No project</T>
                                        ) : (
                                          <span className="max-w-28 truncate font-mono">
                                            {selectedTaskProjectList[0]}
                                          </span>
                                        )
                                      ) : (
                                        selectedTaskProjectList.length
                                      )}
                                    </MenuItemDetail>
                                  ) : null}
                                </MenuSubTrigger>
                                <MenuSubPopup>
                                  {projectFacets.projects.map((facet) => (
                                    <MenuCheckboxItem
                                      key={facet.repo}
                                      checked={selectedTaskProjectsLower.has(
                                        facet.repo.toLowerCase(),
                                      )}
                                      onCheckedChange={() => toggleTaskProjectFilter(facet.repo)}
                                    >
                                      <span className="flex items-center gap-2">
                                        <FolderGit2Icon className="size-3.5 shrink-0 text-muted-foreground" />
                                        <span className="max-w-44 flex-1 truncate font-mono">
                                          {facet.repo}
                                        </span>
                                        <MenuItemDetail>{facet.count}</MenuItemDetail>
                                      </span>
                                    </MenuCheckboxItem>
                                  ))}
                                  <MenuSeparator />
                                  <MenuCheckboxItem
                                    checked={selectedTaskProjectsLower.has("none")}
                                    onCheckedChange={() => toggleTaskProjectFilter("none")}
                                  >
                                    <span className="flex items-center gap-2">
                                      <span className="flex-1">
                                        <T>No project</T>
                                      </span>
                                      <MenuItemDetail>
                                        {projectFacets.unassignedCount}
                                      </MenuItemDetail>
                                    </span>
                                  </MenuCheckboxItem>
                                  {selectedTaskProjectRepos.size > 0 ? (
                                    <>
                                      <MenuSeparator />
                                      <MenuItem onClick={() => updateFilters({ projectRepos: [] })}>
                                        <XIcon />
                                        <T>Clear project filter</T>
                                      </MenuItem>
                                    </>
                                  ) : null}
                                </MenuSubPopup>
                              </MenuSub>
                            ) : null}

                            {hasAnyTagOptions ? (
                              <MenuSub>
                                <MenuSubTrigger data-workstream-task-tag-filter="true">
                                  <TagIcon />
                                  <span className="flex-1">
                                    <T>Tags</T>
                                  </span>
                                  {selectedTaskTagList.length > 0 ? (
                                    <MenuItemDetail>
                                      {selectedTaskTagList.length === 1
                                        ? selectedTaskTagList[0]
                                        : selectedTaskTagList.length}
                                    </MenuItemDetail>
                                  ) : null}
                                </MenuSubTrigger>
                                <MenuSubPopup>
                                  {tagFacets.freeform.length > 0 ? (
                                    <MenuGroup>
                                      {tagFacets.keyGroups.length > 0 ? (
                                        <MenuGroupLabel>
                                          <T>Tags</T>
                                        </MenuGroupLabel>
                                      ) : null}
                                      {tagFacets.freeform.map((facet) => (
                                        <MenuCheckboxItem
                                          key={facet.tag}
                                          checked={selectedTaskTagsLower.has(
                                            facet.tag.toLowerCase(),
                                          )}
                                          onCheckedChange={() => toggleTaskTagFilter(facet.tag)}
                                        >
                                          <span className="flex items-center gap-2">
                                            <span className="max-w-44 flex-1 truncate">
                                              {facet.tag}
                                            </span>
                                            <MenuItemDetail>{facet.count}</MenuItemDetail>
                                          </span>
                                        </MenuCheckboxItem>
                                      ))}
                                    </MenuGroup>
                                  ) : null}
                                  {tagFacets.keyGroups.map((group, groupIndex) => {
                                    const wildcardFilter = `${group.key}:*`;
                                    return (
                                      <MenuGroup key={group.key}>
                                        {groupIndex > 0 || tagFacets.freeform.length > 0 ? (
                                          <MenuSeparator />
                                        ) : null}
                                        <MenuGroupLabel>{group.key}</MenuGroupLabel>
                                        {group.values.length > 1 ? (
                                          <MenuCheckboxItem
                                            checked={selectedTaskTagsLower.has(
                                              wildcardFilter.toLowerCase(),
                                            )}
                                            onCheckedChange={() =>
                                              toggleTaskTagFilter(wildcardFilter)
                                            }
                                          >
                                            <span className="flex items-center gap-2">
                                              <span className="flex-1 text-muted-foreground">
                                                <T>
                                                  Any <Var>{group.key}</Var>
                                                </T>
                                              </span>
                                              <MenuItemDetail>{group.count}</MenuItemDetail>
                                            </span>
                                          </MenuCheckboxItem>
                                        ) : null}
                                        {group.values.map((entry) => (
                                          <MenuCheckboxItem
                                            key={entry.tag}
                                            checked={selectedTaskTagsLower.has(
                                              entry.tag.toLowerCase(),
                                            )}
                                            onCheckedChange={() => toggleTaskTagFilter(entry.tag)}
                                          >
                                            <span className="flex items-center gap-2">
                                              <span className="max-w-44 flex-1 truncate">
                                                {entry.value}
                                              </span>
                                              <MenuItemDetail>{entry.count}</MenuItemDetail>
                                            </span>
                                          </MenuCheckboxItem>
                                        ))}
                                      </MenuGroup>
                                    );
                                  })}
                                  {selectedTaskTags.size > 0 ? (
                                    <>
                                      <MenuSeparator />
                                      <MenuItem onClick={() => updateFilters({ tags: [] })}>
                                        <XIcon />
                                        <T>Clear tag filter</T>
                                      </MenuItem>
                                    </>
                                  ) : null}
                                </MenuSubPopup>
                              </MenuSub>
                            ) : null}

                            {hasActiveTaskDropdownFilters ? (
                              <>
                                <MenuSeparator />
                                <MenuItem onClick={clearTaskDropdownFilters}>
                                  <XIcon />
                                  <T>Clear filters</T>
                                </MenuItem>
                              </>
                            ) : null}
                          </>
                        ) : activeTab === "home" ? (
                          <>
                            <MenuGroup>
                              <MenuGroupLabel>
                                <T>Summary</T>
                              </MenuGroupLabel>
                              {WORKSTREAM_HOME_SECTION_OPTIONS.map((section) => (
                                <MenuCheckboxItem
                                  key={section}
                                  checked={selectedHomeSections.has(section)}
                                  onCheckedChange={() => toggleHomeSectionFilter(section)}
                                >
                                  <span className="flex items-center gap-2">
                                    <HomeSectionFilterIcon section={section} />
                                    <span className="flex-1">
                                      <HomeSectionFilterLabel section={section} />
                                    </span>
                                    <MenuItemDetail>{homeSectionCounts[section]}</MenuItemDetail>
                                  </span>
                                </MenuCheckboxItem>
                              ))}
                            </MenuGroup>
                            {selectedHomeSections.size > 0 ? (
                              <>
                                <MenuSeparator />
                                <MenuItem onClick={() => updateFilters({ homeSections: [] })}>
                                  <XIcon />
                                  <T>Clear filters</T>
                                </MenuItem>
                              </>
                            ) : null}
                          </>
                        ) : (
                          <>
                            <MenuGroup>
                              <MenuGroupLabel>
                                <T>Sort notes</T>
                              </MenuGroupLabel>
                              <MenuRadioGroup
                                value={noteSort}
                                onValueChange={(value) => {
                                  if (
                                    value === "newest" ||
                                    value === "oldest" ||
                                    value === "title"
                                  ) {
                                    updateFilters({ noteSort: value });
                                  }
                                }}
                              >
                                <MenuRadioItem value="newest">
                                  <T>Newest first</T>
                                </MenuRadioItem>
                                <MenuRadioItem value="oldest">
                                  <T>Oldest first</T>
                                </MenuRadioItem>
                                <MenuRadioItem value="title">
                                  <T>Title (A–Z)</T>
                                </MenuRadioItem>
                              </MenuRadioGroup>
                            </MenuGroup>
                            {hasMultipleNoteAuthors ? (
                              <>
                                <MenuSeparator />
                                <MenuGroup>
                                  <MenuGroupLabel>
                                    <T>Author</T>
                                  </MenuGroupLabel>
                                  {noteAuthorFacets.map((author) => (
                                    <MenuCheckboxItem
                                      key={author.userId}
                                      checked={selectedNoteAuthors.has(author.userId)}
                                      onCheckedChange={() => toggleNoteAuthorFilter(author.userId)}
                                    >
                                      <span className="flex items-center gap-2">
                                        <span className="max-w-44 flex-1 truncate">
                                          {author.displayName}
                                        </span>
                                        <MenuItemDetail>{author.count}</MenuItemDetail>
                                      </span>
                                    </MenuCheckboxItem>
                                  ))}
                                </MenuGroup>
                              </>
                            ) : null}
                            {hasActiveNoteDropdownFilters ? (
                              <>
                                <MenuSeparator />
                                <MenuItem
                                  onClick={() =>
                                    updateFilters({ noteAuthors: [], noteSort: "newest" })
                                  }
                                >
                                  <XIcon />
                                  <T>Reset filters</T>
                                </MenuItem>
                              </>
                            ) : null}
                          </>
                        )}
                      </MenuPopup>
                    </Menu>
                  </div>

                  <div
                    data-workstream-tabs-bar="true"
                    className="flex flex-wrap items-center justify-between gap-3"
                  >
                    <div
                      role="tablist"
                      aria-label={gt`Workstream sections`}
                      className="flex flex-wrap items-center gap-1"
                    >
                      <button
                        type="button"
                        role="tab"
                        data-workstream-tab="home"
                        aria-selected={activeTab === "home"}
                        onClick={() => selectTab("home")}
                        className={cn(
                          "inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:px-3",
                          activeTab === "home"
                            ? "bg-secondary text-foreground"
                            : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                        )}
                      >
                        <span>
                          <T>Home</T>
                        </span>
                      </button>
                      <button
                        type="button"
                        role="tab"
                        data-workstream-tab="tasks"
                        aria-selected={activeTab === "tasks"}
                        onClick={() => selectTab("tasks")}
                        className={cn(
                          "inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:px-3",
                          activeTab === "tasks"
                            ? "bg-secondary text-foreground"
                            : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                        )}
                      >
                        <span>
                          <T>Tasks</T>
                        </span>
                        <Badge
                          variant={
                            hasActiveTaskFilters && tasks.length > 0
                              ? filteredTasks.length > 0
                                ? activeTab === "tasks"
                                  ? "outline"
                                  : "info"
                                : "secondary"
                              : readyTasks.length > 0 && activeTab !== "tasks"
                                ? "warning"
                                : activeTab === "tasks"
                                  ? "outline"
                                  : "secondary"
                          }
                          size="sm"
                        >
                          {hasActiveTaskFilters && tasks.length > 0
                            ? `${filteredTasks.length}/${tasks.length}`
                            : tasks.length}
                        </Badge>
                      </button>
                      <button
                        type="button"
                        role="tab"
                        data-workstream-tab="notes"
                        aria-selected={activeTab === "notes"}
                        onClick={() => selectTab("notes")}
                        className={cn(
                          "inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:px-3",
                          activeTab === "notes"
                            ? "bg-secondary text-foreground"
                            : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                        )}
                      >
                        <span>
                          <T>Skills &amp; Notes</T>
                        </span>
                        <Badge
                          variant={
                            hasActiveNoteFilters && notes.length > 0
                              ? filteredNotes.length > 0
                                ? activeTab === "notes"
                                  ? "outline"
                                  : "info"
                                : "secondary"
                              : activeTab === "notes"
                                ? "outline"
                                : "secondary"
                          }
                          size="sm"
                        >
                          {hasActiveNoteFilters && notes.length > 0
                            ? `${filteredNotes.length}/${notes.length}`
                            : notes.length}
                        </Badge>
                      </button>
                    </div>
                    {activeItemTab !== null ? (
                      isComposerOpen ? (
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost-muted"
                          data-workstream-close-composer="true"
                          onClick={() => {
                            setDraft(createEmptyItemDraft(workstreamId, activeItemTab));
                            setOpenComposerKey(null);
                          }}
                        >
                          <XIcon />
                          <T>Cancel</T>
                        </Button>
                      ) : (
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost-muted"
                          data-workstream-open-composer="true"
                          onClick={() => {
                            setOpenComposerKey(composerKey);
                            scrollContainerToTop(itemsContainerRef.current);
                          }}
                        >
                          <PlusIcon />
                          {activeItemTab === "tasks" ? <T>Add task</T> : <T>Add note</T>}
                        </Button>
                      )
                    ) : null}
                  </div>
                </div>
              </div>
            ) : null}

            <ScrollArea key={workstreamId} className="min-h-0 flex-1">
              <div
                ref={itemsContainerRef}
                className="mx-auto flex w-full max-w-4xl flex-col gap-5 px-3 py-4 sm:gap-6 sm:px-6 sm:py-5"
              >
                {!context && signInOffered ? (
                  <Empty>
                    <EmptyHeader>
                      <EmptyTitle>
                        <T>Sign in to Dockyard 7</T>
                      </EmptyTitle>
                      <EmptyDescription>
                        <T>Workstreams keep your team's tasks, notes, and threads together.</T>
                      </EmptyDescription>
                    </EmptyHeader>
                    <EmptyContent>
                      <Button size="sm" render={<Link {...DOCKYARD_SIGN_IN_TARGET} />}>
                        <T>Sign in</T>
                      </Button>
                    </EmptyContent>
                  </Empty>
                ) : detailState.loading && !detail ? (
                  <div className="flex items-center gap-2 py-12 text-sm text-muted-foreground">
                    <Spinner size="sm" tone="muted" />
                    <T>Loading workstream…</T>
                  </div>
                ) : detailState.error && !detail ? (
                  <div className="flex flex-col items-start gap-3 rounded-lg border border-destructive/30 bg-destructive/5 p-4">
                    <p className="text-sm text-destructive">{detailState.error}</p>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => void loadWorkstreamDetail(workstreamId, { force: true })}
                    >
                      <T>Retry</T>
                    </Button>
                  </div>
                ) : workstream ? (
                  <>
                    {activeUninvitedCandidates.length > 0 ? (
                      <UninvitedMentionsBanner
                        targetKind="workstream"
                        candidates={activeUninvitedCandidates}
                        busy={addingUninvited}
                        onAddAll={(candidates) => void handleAddUninvitedParticipants(candidates)}
                        onAddSingle={(candidate) =>
                          void handleAddUninvitedParticipants([candidate])
                        }
                        onDismiss={() => setUninvitedState(null)}
                      />
                    ) : null}

                    <div
                      role="tabpanel"
                      data-workstream-tab-panel={activeTab}
                      className={cn("flex flex-col", activeTab === "home" ? "gap-6" : "gap-4")}
                    >
                      {activeTab === "home" ? (
                        <>
                          {editingGoal ? (
                            <form
                              onSubmit={(event) => void handleSaveGoal(event)}
                              className="flex flex-col gap-2 rounded-lg border border-border bg-muted/20 p-3"
                            >
                              <MentionTextarea
                                size="sm"
                                rows={2}
                                placeholder={gt`Describe the workstream goal and tag teammates with @…`}
                                value={goalDraft}
                                onValueChange={setGoalDraft}
                              />
                              <div className="flex items-center justify-end gap-1.5">
                                <Button
                                  type="button"
                                  size="xs"
                                  variant="ghost"
                                  disabled={savingGoal}
                                  onClick={() => setEditingGoal(false)}
                                >
                                  <T>Cancel</T>
                                </Button>
                                <Button
                                  type="submit"
                                  size="xs"
                                  disabled={savingGoal}
                                  aria-busy={savingGoal}
                                >
                                  {savingGoal ? <Spinner size="xs" /> : null}
                                  <T>Save goal</T>
                                </Button>
                              </div>
                            </form>
                          ) : (
                            <div className="group flex items-start justify-between gap-2">
                              {workstream.goal ? (
                                <WorkstreamMarkdown
                                  text={workstream.goal}
                                  className="min-w-0 flex-1 text-sm leading-relaxed text-muted-foreground"
                                />
                              ) : (
                                <p className="min-w-0 flex-1 text-xs text-muted-foreground/70">
                                  <T>No goal yet.</T>
                                </p>
                              )}
                              <div
                                className={cn(
                                  "shrink-0 transition-opacity",
                                  workstream.goal &&
                                    "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 pointer-coarse:opacity-100 [@media(hover:none)]:opacity-100",
                                )}
                              >
                                <Button
                                  type="button"
                                  size="xs"
                                  variant="ghost-muted"
                                  aria-label={workstream.goal ? gt`Edit goal` : gt`Add goal`}
                                  onClick={() => {
                                    setGoalDraft(workstream.goal);
                                    setEditingGoal(true);
                                  }}
                                >
                                  <PencilIcon />
                                  {workstream.goal ? <T>Edit goal</T> : <T>Add goal</T>}
                                </Button>
                              </div>
                            </div>
                          )}

                          <div
                            data-workstream-projects="true"
                            className="flex flex-wrap items-center gap-1.5 text-xs"
                          >
                            <span className="mr-0.5 text-2xs font-semibold uppercase tracking-wide text-muted-foreground">
                              <T>Projects</T>
                            </span>
                            {workstreamProjectRepos.map((repo, index) => {
                              const isPrimary = index === 0;
                              return (
                                <span
                                  key={repo}
                                  className={cn(
                                    "group/repo inline-flex max-w-full min-w-0 items-center gap-1 rounded-md border px-2 py-0.5 text-xs",
                                    isPrimary
                                      ? "border-primary/30 bg-primary/5 text-foreground"
                                      : "border-border/70 bg-muted/30 text-muted-foreground",
                                  )}
                                >
                                  <button
                                    type="button"
                                    disabled={savingProjects || isPrimary}
                                    aria-label={
                                      isPrimary
                                        ? gt`Primary project (default for new threads): ${{ repo }}`
                                        : gt`Set ${{ repo }} as primary project`
                                    }
                                    onClick={() => void handleSetPrimaryProjectRepo(repo)}
                                    className={cn(
                                      "inline-flex min-w-0 flex-1 items-center gap-1 font-mono text-2xs",
                                      !isPrimary && "cursor-pointer hover:text-foreground",
                                    )}
                                  >
                                    {isPrimary ? (
                                      <StarIcon className="size-3 shrink-0 fill-primary text-primary" />
                                    ) : (
                                      <FolderGit2Icon className="size-3 shrink-0 text-muted-foreground" />
                                    )}
                                    <span className="truncate">{repo}</span>
                                  </button>
                                  <button
                                    type="button"
                                    disabled={savingProjects}
                                    aria-label={gt`Remove project ${{ repo }}`}
                                    onClick={() => void handleRemoveProjectRepo(repo)}
                                    className="ml-0.5 shrink-0 cursor-pointer rounded-sm p-0.5 text-muted-foreground opacity-0 transition-opacity hover:text-foreground group-hover/repo:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100 [@media(hover:none)]:opacity-100"
                                  >
                                    <XIcon className="size-3" />
                                  </button>
                                </span>
                              );
                            })}
                            <Popover open={projectPopoverOpen} onOpenChange={setProjectPopoverOpen}>
                              <PopoverTrigger
                                render={
                                  <Button
                                    type="button"
                                    size="xs"
                                    variant="ghost-muted"
                                    disabled={savingProjects}
                                  >
                                    {savingProjects ? <Spinner size="xs" /> : <PlusIcon />}
                                    <T>Add project</T>
                                  </Button>
                                }
                              />
                              <PopoverPopup align="start" width="md" padding="compact">
                                <div className="flex flex-col gap-2">
                                  {addableLocalRepos.length > 0 ? (
                                    <div className="flex max-h-40 flex-col gap-0.5 overflow-y-auto">
                                      {addableLocalRepos.map((slug) => (
                                        <button
                                          key={slug}
                                          type="button"
                                          onClick={() => void handleAddProjectRepo(slug)}
                                          className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left font-mono text-xs text-foreground transition-colors hover:bg-accent"
                                        >
                                          <FolderGit2Icon className="size-3.5 shrink-0 text-muted-foreground" />
                                          <span className="min-w-0 flex-1 truncate">{slug}</span>
                                        </button>
                                      ))}
                                    </div>
                                  ) : null}
                                  <form
                                    onSubmit={(event) => {
                                      event.preventDefault();
                                      void handleAddProjectRepo(customProjectInput);
                                    }}
                                    className="flex items-center gap-1.5"
                                  >
                                    <div className="min-w-0 flex-1">
                                      <Input
                                        size="compact"
                                        placeholder={gt`owner/repo`}
                                        value={customProjectInput}
                                        onChange={(event) =>
                                          setCustomProjectInput(event.target.value)
                                        }
                                      />
                                    </div>
                                    <Button
                                      type="submit"
                                      size="xs"
                                      disabled={
                                        customProjectInput.trim().length === 0 || savingProjects
                                      }
                                    >
                                      <T>Add</T>
                                    </Button>
                                  </form>
                                </div>
                              </PopoverPopup>
                            </Popover>
                          </div>

                          <WorkstreamCoordinatorCard
                            workstream={workstream}
                            coordinatorThread={coordinatorThread}
                            currentUserId={userId ?? null}
                            canWrite={Boolean(context)}
                          />

                          <WorkstreamBriefSections
                            workstream={workstream}
                            threads={memberThreads}
                            items={items}
                            homeData={homeData ?? undefined}
                            onClearFilters={clearHomeFilters}
                            canUnlinkThread={(thread) =>
                              thread.myRole !== "none" || Boolean(context?.activeOrg.isAdmin)
                            }
                            unlinkingThreadId={linkingThreadId}
                            onUnlinkThread={(threadId) => void handleUnlinkThread(threadId)}
                            quickThreadComposer={
                              !isClosedWorkstreamStatus(workstream.status) ? (
                                <form
                                  onSubmit={(event) => {
                                    event.preventDefault();
                                    void handleStartNewThread(undefined, quickPrompt);
                                  }}
                                  data-workstream-quick-thread="true"
                                  className="flex items-center gap-1.5 border-b border-border/60 pb-3"
                                >
                                  <div className="min-w-0 flex-1">
                                    <Input
                                      size="sm"
                                      placeholder={gt`Start a thread in this workstream…`}
                                      value={quickPrompt}
                                      disabled={startingThread}
                                      onChange={(event) => setQuickPrompt(event.target.value)}
                                    />
                                  </div>
                                  <SharedTooltipTrigger
                                    label={<T>Workstream thread defaults</T>}
                                    render={
                                      <Button
                                        type="button"
                                        size="icon-xs"
                                        variant={
                                          hasCustomWorkstreamThreadDefaults(
                                            workstream.threadDefaults,
                                          )
                                            ? "secondary"
                                            : "ghost-muted"
                                        }
                                        data-workstream-thread-defaults-trigger="true"
                                        aria-label={gt`Workstream thread defaults`}
                                        onClick={() => setThreadDefaultsOpen(true)}
                                      >
                                        <SlidersHorizontalIcon />
                                      </Button>
                                    }
                                  />
                                  <SharedTooltipTrigger
                                    label={<T>Open full thread composer</T>}
                                    render={
                                      <Button
                                        type="submit"
                                        size="icon-xs"
                                        variant="default"
                                        data-workstream-new-thread="true"
                                        disabled={startingThread}
                                        aria-busy={startingThread}
                                        aria-label={gt`Open full thread composer`}
                                      >
                                        {startingThread ? (
                                          <Spinner size="xs" />
                                        ) : (
                                          <ArrowRightIcon />
                                        )}
                                      </Button>
                                    }
                                  />
                                </form>
                              ) : null
                            }
                            linkThreadControl={
                              <Popover open={linkPopoverOpen} onOpenChange={setLinkPopoverOpen}>
                                <PopoverTrigger
                                  render={
                                    <Button size="xs" variant="ghost-muted">
                                      <Link2Icon />
                                      <T>Link thread</T>
                                    </Button>
                                  }
                                />
                                <PopoverPopup align="end" width="md" padding="compact">
                                  <div className="flex flex-col gap-1.5">
                                    <p className="px-1.5 py-1 text-2xs font-semibold uppercase tracking-wide text-muted-foreground">
                                      <T>Select a thread to link</T>
                                    </p>
                                    <p className="px-1.5 text-2xs text-muted-foreground">
                                      <T>
                                        Linked threads are always shared with all workstream
                                        participants.
                                      </T>
                                    </p>
                                    {linkableThreads.length === 0 ? (
                                      <p className="px-1.5 py-3 text-center text-xs text-muted-foreground">
                                        <T>No unlinked threads available.</T>
                                      </p>
                                    ) : (
                                      <div className="flex max-h-60 flex-col gap-0.5 overflow-y-auto">
                                        {linkableThreads.map((thread) => (
                                          <button
                                            key={`${thread.environmentId}:${thread.id}`}
                                            type="button"
                                            disabled={linkingThreadId !== null}
                                            onClick={() =>
                                              void handleLinkThread({
                                                id: thread.id,
                                                environmentId: thread.environmentId,
                                                title: thread.title,
                                                branch: thread.branch,
                                              })
                                            }
                                            className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors hover:bg-accent"
                                          >
                                            <MessageSquareIcon className="size-3.5 shrink-0 text-muted-foreground" />
                                            <span className="min-w-0 flex-1 truncate text-foreground">
                                              {thread.title}
                                            </span>
                                            {thread.branch ? (
                                              <span className="max-w-28 shrink-0 truncate font-mono text-3xs text-muted-foreground">
                                                {thread.branch}
                                              </span>
                                            ) : null}
                                          </button>
                                        ))}
                                      </div>
                                    )}
                                  </div>
                                </PopoverPopup>
                              </Popover>
                            }
                          />
                        </>
                      ) : (
                        <>
                          {activeTab === "notes" ? (
                            <p className="text-xs text-muted-foreground">
                              <T>
                                Workstream notes act as workstream-scoped skills and are
                                automatically loaded into every thread linked to this workstream.
                              </T>
                            </p>
                          ) : null}
                          {isComposerOpen ? (
                            <form
                              onSubmit={(event) => void handleAddItem(event)}
                              className="flex flex-col gap-2 rounded-lg border border-border bg-muted/20 p-3"
                            >
                              <div className="flex flex-wrap items-center gap-2">
                                <div className="min-w-0 basis-full sm:min-w-48 sm:basis-0 sm:flex-1">
                                  <MentionInput
                                    autoFocus
                                    size="sm"
                                    placeholder={
                                      activeTab === "tasks"
                                        ? gt`Add a task…`
                                        : gt`Note or decision title…`
                                    }
                                    value={newTitle}
                                    onValueChange={(value) => updateDraft({ title: value })}
                                  />
                                </div>
                                {activeTab === "tasks" ? (
                                  <div className="w-36">
                                    <Select
                                      value={newPriority ?? "none"}
                                      onValueChange={(value) => {
                                        updateDraft({
                                          priority: isWorkstreamTaskPriority(value) ? value : null,
                                        });
                                      }}
                                    >
                                      <SelectTrigger
                                        size="sm"
                                        data-workstream-new-task-priority="true"
                                        aria-label={gt`Task priority`}
                                      >
                                        <SelectValue>
                                          <span className="flex items-center gap-1.5">
                                            <TaskPriorityIcon priority={newPriority ?? "none"} />
                                            <TaskPriorityLabel priority={newPriority ?? "none"} />
                                          </span>
                                        </SelectValue>
                                      </SelectTrigger>
                                      <SelectPopup>
                                        <SelectItem value="none">
                                          <span className="flex items-center gap-1.5">
                                            <TaskPriorityIcon priority="none" />
                                            <TaskPriorityLabel priority="none" />
                                          </span>
                                        </SelectItem>
                                        {WORKSTREAM_TASK_PRIORITIES.map((option) => (
                                          <SelectItem key={option} value={option}>
                                            <span className="flex items-center gap-1.5">
                                              <TaskPriorityIcon priority={option} />
                                              <TaskPriorityLabel priority={option} />
                                            </span>
                                          </SelectItem>
                                        ))}
                                      </SelectPopup>
                                    </Select>
                                  </div>
                                ) : null}
                                <Button size="sm" type="submit" disabled={!canSubmitItem}>
                                  <PlusIcon />
                                  {activeTab === "tasks" ? <T>Add task</T> : <T>Post note</T>}
                                </Button>
                              </div>
                              {activeTab === "notes" || newTitle.trim().length > 0 ? (
                                <MentionTextarea
                                  size="sm"
                                  rows={activeTab === "notes" ? 2 : 1}
                                  placeholder={
                                    activeTab === "notes"
                                      ? gt`Share context, decisions, or handoff notes…`
                                      : gt`Optional details…`
                                  }
                                  value={newBody}
                                  onValueChange={(value) => updateDraft({ body: value })}
                                />
                              ) : null}
                              {activeTab === "tasks" ? (
                                <div className="flex flex-col gap-2 pt-0.5">
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    <TaskProjectsEditorPopover
                                      projectRepos={newProjectRepos}
                                      workstreamProjectRepos={workstreamProjectRepos}
                                      localProjectRepos={localRepoSlugs}
                                      triggerLabel="full"
                                      triggerTestId="draft"
                                      onChange={(nextRepos) =>
                                        updateDraft({ projectRepos: nextRepos })
                                      }
                                    />
                                    <TaskTagsEditorPopover
                                      tags={newTags}
                                      suggestedTags={suggestedWorkstreamTags}
                                      triggerLabel="full"
                                      triggerTestId="draft"
                                      onChange={(nextTags) => updateDraft({ tags: nextTags })}
                                    />
                                    <Button
                                      type="button"
                                      size="xs"
                                      variant="ghost-muted"
                                      data-toggle-task-schedule="true"
                                      onClick={() =>
                                        updateDraft({ showScheduleOptions: !showScheduleOptions })
                                      }
                                    >
                                      {showScheduleOptions ? (
                                        <ChevronDownIcon />
                                      ) : (
                                        <ChevronRightIcon />
                                      )}
                                      <CalendarClockIcon />
                                      <T>Runbook &amp; Schedule</T>
                                    </Button>
                                  </div>
                                  {newProjectRepos.length > 0 || newTags.length > 0 ? (
                                    <div className="flex flex-wrap items-center gap-1">
                                      {newProjectRepos.map((repo) => (
                                        <TaskProjectPill
                                          key={repo}
                                          repo={repo}
                                          onRemove={() =>
                                            updateDraft({
                                              projectRepos: newProjectRepos.filter(
                                                (entry) => entry !== repo,
                                              ),
                                            })
                                          }
                                        />
                                      ))}
                                      {newTags.map((tag) => (
                                        <TaskTagPill
                                          key={tag}
                                          tag={tag}
                                          onRemove={() =>
                                            updateDraft({
                                              tags: newTags.filter((entry) => entry !== tag),
                                            })
                                          }
                                        />
                                      ))}
                                    </div>
                                  ) : null}

                                  {showScheduleOptions ? (
                                    <div
                                      data-task-schedule-options="true"
                                      className="flex flex-col gap-2.5 rounded-md border border-border/70 bg-background/60 p-2.5 text-xs"
                                    >
                                      <div className="flex flex-col gap-1">
                                        <span className="text-2xs font-medium text-muted-foreground">
                                          <T>Prompt / Runbook</T>
                                        </span>
                                        <MentionTextarea
                                          size="sm"
                                          rows={2}
                                          placeholder={gt`Optional agent prompt or step-by-step runbook…`}
                                          value={newPrompt}
                                          onValueChange={(value) => updateDraft({ prompt: value })}
                                        />
                                      </div>

                                      <div className="flex flex-wrap items-end gap-2">
                                        <div className="flex w-full min-w-0 flex-col gap-1 sm:w-44">
                                          <span className="text-2xs font-medium text-muted-foreground">
                                            <T>Trigger</T>
                                          </span>
                                          <Select
                                            value={triggerKind}
                                            onValueChange={(value) => {
                                              if (value)
                                                updateDraft({
                                                  triggerKind: value as WorkstreamTaskTriggerKind,
                                                });
                                            }}
                                          >
                                            <SelectTrigger size="xs">
                                              <SelectValue>
                                                {triggerKind === "at_time" ? (
                                                  <T>At date &amp; time</T>
                                                ) : triggerKind === "after_task" ? (
                                                  <T>After task completes</T>
                                                ) : (
                                                  <T>Immediate</T>
                                                )}
                                              </SelectValue>
                                            </SelectTrigger>
                                            <SelectPopup>
                                              <SelectItem value="immediate">
                                                <T>Immediate</T>
                                              </SelectItem>
                                              <SelectItem value="at_time">
                                                <T>At date &amp; time</T>
                                              </SelectItem>
                                              <SelectItem value="after_task">
                                                <T>After task completes</T>
                                              </SelectItem>
                                            </SelectPopup>
                                          </Select>
                                        </div>

                                        {triggerKind === "at_time" ? (
                                          <div className="flex min-w-0 basis-full flex-col gap-1 sm:min-w-48 sm:basis-0 sm:flex-1">
                                            <span className="text-2xs font-medium text-muted-foreground">
                                              <T>Scheduled time</T>
                                            </span>
                                            <Input
                                              type="datetime-local"
                                              size="compact"
                                              aria-label={gt`Scheduled date and time`}
                                              value={scheduledAtInput}
                                              onChange={(event) =>
                                                updateDraft({
                                                  scheduledAtInput: event.target.value,
                                                })
                                              }
                                            />
                                          </div>
                                        ) : null}

                                        {triggerKind === "after_task" ? (
                                          <>
                                            <div className="flex min-w-0 basis-full flex-col gap-1 sm:min-w-44 sm:basis-0 sm:flex-1">
                                              <span className="text-2xs font-medium text-muted-foreground">
                                                <T>Upstream task</T>
                                              </span>
                                              <Select
                                                value={dependsOnTaskId}
                                                onValueChange={(value) =>
                                                  updateDraft({ dependsOnTaskId: value ?? "" })
                                                }
                                              >
                                                <SelectTrigger size="xs">
                                                  <SelectValue
                                                    placeholder={gt`Select upstream task…`}
                                                  >
                                                    {selectableUpstreamTasks.find(
                                                      (candidate) =>
                                                        candidate.id === dependsOnTaskId,
                                                    )?.title ?? gt`Select upstream task…`}
                                                  </SelectValue>
                                                </SelectTrigger>
                                                <SelectPopup>
                                                  {selectableUpstreamTasks.map((candidate) => (
                                                    <SelectItem
                                                      key={candidate.id}
                                                      value={candidate.id}
                                                    >
                                                      {candidate.title}
                                                    </SelectItem>
                                                  ))}
                                                </SelectPopup>
                                              </Select>
                                            </div>
                                            <div className="flex w-20 flex-col gap-1">
                                              <span className="text-2xs font-medium text-muted-foreground">
                                                <T>Delay</T>
                                              </span>
                                              <Input
                                                type="number"
                                                size="compact"
                                                min={0}
                                                aria-label={gt`Delay amount`}
                                                value={delayAmount}
                                                onChange={(event) =>
                                                  updateDraft({ delayAmount: event.target.value })
                                                }
                                              />
                                            </div>
                                            <div className="flex w-28 flex-col gap-1">
                                              <span className="text-2xs font-medium text-muted-foreground">
                                                <T>Unit</T>
                                              </span>
                                              <Select
                                                value={delayUnit}
                                                onValueChange={(value) => {
                                                  if (value)
                                                    updateDraft({ delayUnit: value as DelayUnit });
                                                }}
                                              >
                                                <SelectTrigger size="xs">
                                                  <SelectValue>
                                                    {delayUnit === "days" ? (
                                                      <T>Days</T>
                                                    ) : (
                                                      <T>Hours</T>
                                                    )}
                                                  </SelectValue>
                                                </SelectTrigger>
                                                <SelectPopup>
                                                  <SelectItem value="hours">
                                                    <T>Hours</T>
                                                  </SelectItem>
                                                  <SelectItem value="days">
                                                    <T>Days</T>
                                                  </SelectItem>
                                                </SelectPopup>
                                              </Select>
                                            </div>
                                          </>
                                        ) : null}
                                      </div>

                                      {triggerKind === "after_task" || triggerKind === "at_time" ? (
                                        <div className="flex flex-wrap items-center gap-4 pt-0.5">
                                          <button
                                            type="button"
                                            onClick={() =>
                                              updateDraft({ avoidWeekends: !avoidWeekends })
                                            }
                                            className="inline-flex cursor-pointer items-center gap-2 text-xs text-foreground"
                                          >
                                            <CheckboxMark checked={avoidWeekends} />
                                            <span>
                                              <T>Avoid weekends</T>
                                            </span>
                                          </button>
                                        </div>
                                      ) : null}
                                    </div>
                                  ) : null}
                                </div>
                              ) : null}
                            </form>
                          ) : null}

                          {activeTab === "tasks" ? (
                            tasks.length === 0 ? (
                              <p className="rounded-lg border border-dashed border-border p-6 text-center text-xs text-muted-foreground">
                                <T>No tasks yet. Click Add task to start tracking work together.</T>
                              </p>
                            ) : (
                              <div className="flex flex-col gap-3">
                                {filteredTasks.length === 0 ? (
                                  <div
                                    data-workstream-task-empty-filter="true"
                                    className="flex flex-col items-center gap-2 rounded-lg border border-dashed border-border p-6 text-center"
                                  >
                                    <p className="text-xs text-muted-foreground">
                                      <T>No tasks match the current filters.</T>
                                    </p>
                                    <Button
                                      type="button"
                                      size="xs"
                                      variant="outline"
                                      onClick={clearTaskFilters}
                                    >
                                      <T>Clear filters</T>
                                    </Button>
                                  </div>
                                ) : isFilteringDoneOnly ? (
                                  <div
                                    className="flex flex-col gap-2"
                                    data-workstream-done-tasks="true"
                                  >
                                    {doneTasks.map((item) => (
                                      <WorkstreamTaskRow
                                        focused={item.id === focusedItemId}
                                        key={item.id}
                                        workstream={workstream}
                                        item={item}
                                        allTasks={tasks}
                                        linkedThreadsById={linkedThreadsById}
                                        assignableThreads={assignableTaskThreads}
                                        suggestedTags={suggestedWorkstreamTags}
                                        localProjectRepos={localRepoSlugs}
                                        activeFilterTagsLower={selectedTaskTagsLower}
                                        activeFilterProjectsLower={selectedTaskProjectsLower}
                                        onToggleTagFilter={toggleTaskTagFilter}
                                        onToggleProjectFilter={toggleTaskProjectFilter}
                                        currentUserId={context?.user.userId ?? null}
                                        isAdmin={Boolean(context?.activeOrg.isAdmin)}
                                        isMutating={inFlightItemIds.has(item.id)}
                                        runItemMutation={runItemMutation}
                                        beginningTaskKey={beginningTaskKey}
                                        isBeginningAny={isBeginningAny}
                                        onBeginTask={(task) =>
                                          beginTask(task, {
                                            workstreamGoal: workstream.goal,
                                            workstreamProjectRepos: workstream.projectRepos,
                                            workstreamThreadDefaults: workstream.threadDefaults,
                                          })
                                        }
                                        onUninvitedMentions={(candidates) =>
                                          setUninvitedState({ workstreamId, candidates })
                                        }
                                      />
                                    ))}
                                  </div>
                                ) : (
                                  <>
                                    {activeTasks.length > 0 ? (
                                      <DndContext
                                        sensors={taskDragSensors}
                                        collisionDetection={closestCenter}
                                        modifiers={[
                                          restrictToVerticalAxis,
                                          restrictToParentElement,
                                        ]}
                                        onDragEnd={handleTaskDragEnd}
                                      >
                                        <SortableContext
                                          items={visibleActiveTaskIds}
                                          strategy={verticalListSortingStrategy}
                                        >
                                          <div
                                            className="flex flex-col gap-2"
                                            data-workstream-active-tasks="true"
                                          >
                                            {activeTasks.map((item) => {
                                              const orderIndex = visibleActiveIndexById.get(
                                                item.id,
                                              );
                                              return (
                                                <WorkstreamTaskRow
                                                  focused={item.id === focusedItemId}
                                                  key={item.id}
                                                  workstream={workstream}
                                                  item={item}
                                                  allTasks={tasks}
                                                  linkedThreadsById={linkedThreadsById}
                                                  assignableThreads={assignableTaskThreads}
                                                  suggestedTags={suggestedWorkstreamTags}
                                                  localProjectRepos={localRepoSlugs}
                                                  activeFilterTagsLower={selectedTaskTagsLower}
                                                  activeFilterProjectsLower={
                                                    selectedTaskProjectsLower
                                                  }
                                                  onToggleTagFilter={toggleTaskTagFilter}
                                                  onToggleProjectFilter={toggleTaskProjectFilter}
                                                  sortable
                                                  activeOrderIndex={orderIndex}
                                                  activeOrderCount={visibleActiveTaskIds.length}
                                                  onMoveOrder={
                                                    orderIndex !== undefined
                                                      ? (target) =>
                                                          void handleReorderActiveTasks(
                                                            planRelativeTaskMenuMove(
                                                              visibleActiveTaskIds,
                                                              item.id,
                                                              target,
                                                              hasActiveTaskFilters,
                                                            ),
                                                          )
                                                      : undefined
                                                  }
                                                  currentUserId={context?.user.userId ?? null}
                                                  isAdmin={Boolean(context?.activeOrg.isAdmin)}
                                                  isMutating={inFlightItemIds.has(item.id)}
                                                  runItemMutation={runItemMutation}
                                                  beginningTaskKey={beginningTaskKey}
                                                  isBeginningAny={isBeginningAny}
                                                  onBeginTask={(task) =>
                                                    beginTask(task, {
                                                      workstreamGoal: workstream.goal,
                                                      workstreamProjectRepos:
                                                        workstream.projectRepos,
                                                      workstreamThreadDefaults:
                                                        workstream.threadDefaults,
                                                    })
                                                  }
                                                  onUninvitedMentions={(candidates) =>
                                                    setUninvitedState({ workstreamId, candidates })
                                                  }
                                                />
                                              );
                                            })}
                                          </div>
                                        </SortableContext>
                                      </DndContext>
                                    ) : null}

                                    {doneTasks.length > 0 ? (
                                      <div
                                        className="flex flex-col gap-2 pt-1"
                                        data-workstream-done-tasks="true"
                                      >
                                        {hasActiveTaskFilters ? (
                                          <div className="flex w-fit items-center gap-1.5 text-xs font-medium text-muted-foreground">
                                            <CircleCheckIcon
                                              aria-hidden="true"
                                              className="size-3.5 text-success-foreground"
                                            />
                                            <T>Done</T>
                                            <span className="text-2xs tabular-nums">
                                              {doneTasks.length}
                                            </span>
                                          </div>
                                        ) : (
                                          <button
                                            type="button"
                                            aria-expanded={doneTasksExpanded}
                                            data-workstream-done-tasks-toggle="true"
                                            onClick={() =>
                                              setExpandedDoneWorkstreamId((current) =>
                                                current === workstreamId ? null : workstreamId,
                                              )
                                            }
                                            className="flex w-fit cursor-pointer items-center gap-1.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                                          >
                                            <CircleCheckIcon
                                              aria-hidden="true"
                                              className="size-3.5 text-success-foreground"
                                            />
                                            <T>Done</T>
                                            <span className="text-2xs tabular-nums">
                                              {doneTasks.length}
                                            </span>
                                            {doneTasksExpanded ? (
                                              <ChevronDownIcon
                                                aria-hidden="true"
                                                className="size-3.5"
                                              />
                                            ) : (
                                              <ChevronRightIcon
                                                aria-hidden="true"
                                                className="size-3.5"
                                              />
                                            )}
                                          </button>
                                        )}
                                        {doneTasksExpanded ? (
                                          <div className="flex flex-col gap-2">
                                            {doneTasks.map((item) => (
                                              <WorkstreamTaskRow
                                                focused={item.id === focusedItemId}
                                                key={item.id}
                                                workstream={workstream}
                                                item={item}
                                                allTasks={tasks}
                                                linkedThreadsById={linkedThreadsById}
                                                assignableThreads={assignableTaskThreads}
                                                suggestedTags={suggestedWorkstreamTags}
                                                localProjectRepos={localRepoSlugs}
                                                activeFilterTagsLower={selectedTaskTagsLower}
                                                activeFilterProjectsLower={
                                                  selectedTaskProjectsLower
                                                }
                                                onToggleTagFilter={toggleTaskTagFilter}
                                                onToggleProjectFilter={toggleTaskProjectFilter}
                                                currentUserId={context?.user.userId ?? null}
                                                isAdmin={Boolean(context?.activeOrg.isAdmin)}
                                                isMutating={inFlightItemIds.has(item.id)}
                                                runItemMutation={runItemMutation}
                                                beginningTaskKey={beginningTaskKey}
                                                isBeginningAny={isBeginningAny}
                                                onBeginTask={(task) =>
                                                  beginTask(task, {
                                                    workstreamGoal: workstream.goal,
                                                    workstreamProjectRepos: workstream.projectRepos,
                                                    workstreamThreadDefaults:
                                                      workstream.threadDefaults,
                                                  })
                                                }
                                                onUninvitedMentions={(candidates) =>
                                                  setUninvitedState({ workstreamId, candidates })
                                                }
                                              />
                                            ))}
                                          </div>
                                        ) : null}
                                      </div>
                                    ) : null}
                                  </>
                                )}
                              </div>
                            )
                          ) : notes.length === 0 ? (
                            <p className="rounded-lg border border-dashed border-border p-6 text-center text-xs text-muted-foreground">
                              <T>No notes or decisions yet. Post handoffs and decisions here.</T>
                            </p>
                          ) : filteredNotes.length === 0 ? (
                            <div
                              data-workstream-note-empty-filter="true"
                              className="flex flex-col items-center gap-2 rounded-lg border border-dashed border-border p-6 text-center"
                            >
                              <p className="text-xs text-muted-foreground">
                                <T>No notes match the current search or filters.</T>
                              </p>
                              <Button
                                type="button"
                                size="xs"
                                variant="outline"
                                onClick={clearNoteFilters}
                              >
                                <T>Clear filters</T>
                              </Button>
                            </div>
                          ) : (
                            <div className="flex flex-col gap-2.5" data-workstream-notes="true">
                              {filteredNotes.map((item) => (
                                <WorkstreamNoteRow
                                  key={item.id}
                                  workstreamId={workstreamId}
                                  item={item}
                                  isMutating={inFlightItemIds.has(item.id)}
                                  runItemMutation={runItemMutation}
                                />
                              ))}
                            </div>
                          )}
                        </>
                      )}
                    </div>

                    <WorkstreamThreadDefaultsDialog
                      open={threadDefaultsOpen}
                      workstream={workstream}
                      environmentId={(() => {
                        const target = resolveWorkstreamLaunchTarget();
                        return target?.kind === "project"
                          ? target.project.environmentId
                          : (target?.environmentId ?? primaryEnvironmentId);
                      })()}
                      onClose={() => setThreadDefaultsOpen(false)}
                    />
                  </>
                ) : null}
              </div>
            </ScrollArea>
          </div>
          {rightPanelRef !== null ? (
            <WorkstreamPullRequestPanel
              key={workstreamId}
              rightPanelRef={rightPanelRef}
              maximized={rightPanelMaximized}
              onToggleMaximized={toggleRightPanelMaximized}
              onMaximize={() => setMaximizedWorkstreamId(workstreamId)}
              onToggleRightPanel={toggleRightPanel}
              panelToggleControls={panelToggleControls}
            />
          ) : null}
        </div>
      </WorkstreamPanelRefContext>
    </SidebarInset>
  );
}
