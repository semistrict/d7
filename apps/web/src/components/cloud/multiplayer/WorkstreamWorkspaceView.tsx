import { Link, useNavigate } from "@tanstack/react-router";
import { part, plural, T, useGT } from "gt-react";
import {
  CheckCircle2Icon,
  CircleAlertIcon,
  CircleDashedIcon,
  GitBranchIcon,
  LayersIcon,
  Link2Icon,
  LockIcon,
  LogOutIcon,
  MessageSquareIcon,
  PencilIcon,
  PlusIcon,
  StickyNoteIcon,
  Trash2Icon,
  UnlinkIcon,
  UserPlusIcon,
  UsersIcon,
} from "lucide-react";
import { useEffect, useState } from "react";
import { requestConfirmDialog } from "~/confirmDialog";
import { isElectron } from "~/env";
import type { DockyardContext } from "~/lib/dockyardApi";
import { useQuietThreadShells } from "~/state/entities";
import { cn } from "~/lib/utils";
import { DockyardMemberAvatar, formatDockyardMemberLabel } from "../DockyardMemberAvatar";
import { useDockyardContext } from "../DockyardOrgSwitcher";
import { WorkspacePageHeader } from "../../WorkspacePageHeader";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { CheckboxMark } from "../../ui/checkbox";
import { Popover, PopoverPopup, PopoverTrigger } from "../../ui/popover";
import { ScrollArea } from "../../ui/scroll-area";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../../ui/select";
import { SidebarInset } from "../../ui/sidebar";
import { Spinner } from "../../ui/spinner";
import { toastManager } from "../../ui/toast";
import { MentionInput, MentionTextarea } from "./MentionField";
import { extractMentionHandles } from "./mentions";
import {
  createMentions,
  createWorkstreamItem,
  deleteWorkstream,
  deleteWorkstreamItem,
  linkWorkstreamThread,
  markMentionsRead,
  unlinkWorkstreamThread,
  updateWorkstream,
  updateWorkstreamItem,
  updateWorkstreamParticipants,
  type OrgPresencePeer,
  type UninvitedMentionCandidate,
  type WorkstreamCheckStatus,
  type WorkstreamItemRecord,
  type WorkstreamStatus,
  type WorkstreamSummary,
  type WorkstreamTaskStatus,
} from "./multiplayerApi";
import {
  applyMentionsRead,
  applyWorkstreamDeleted,
  applyWorkstreamItemDeleted,
  applyWorkstreamItemUpserted,
  applyWorkstreamThreadsUpdated,
  applyWorkstreamUpserted,
  loadWorkstreamDetail,
  popActivePresence,
  pushActivePresence,
  startFollowingPeer,
  stopFollowingPeer,
  useFollowingUserId,
  useMentions,
  useWorkstreamDetail,
  useWorkstreamPeers,
} from "./multiplayerLiveStore";
import { PeerAvatarStack } from "./PeerAvatarStack";
import { RichMentionText } from "./RichMentionText";
import { UninvitedMentionsBanner } from "./UninvitedMentionsBanner";

type WorkstreamTab = "tasks" | "checks" | "notes";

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

function checkStatusBadgeVariant(status: WorkstreamCheckStatus) {
  switch (status) {
    case "passing":
      return "success" as const;
    case "failing":
      return "error" as const;
    case "pending":
      return "secondary" as const;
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

function WorkstreamTaskRow({
  workstreamId,
  item,
  onUninvitedMentions,
}: {
  readonly workstreamId: string;
  readonly item: WorkstreamItemRecord;
  readonly onUninvitedMentions: (candidates: ReadonlyArray<UninvitedMentionCandidate>) => void;
}) {
  const gt = useGT();
  const [busy, setBusy] = useState(false);
  const status: WorkstreamTaskStatus =
    item.status === "in_progress" || item.status === "review" || item.status === "done"
      ? item.status
      : "todo";
  const isDone = status === "done";

  const handleStatusChange = async (nextStatus: WorkstreamTaskStatus) => {
    if (busy || nextStatus === status) return;
    setBusy(true);
    const result = await updateWorkstreamItem(workstreamId, item.id, { status: nextStatus });
    setBusy(false);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not update task`,
        description: result.error,
      });
      return;
    }
    applyWorkstreamItemUpserted(workstreamId, result.data.item, result.data.workstream);
    if (result.data.mentions && result.data.mentions.uninvited.length > 0) {
      onUninvitedMentions(result.data.mentions.uninvited);
    }
  };

  const handleDelete = async () => {
    if (busy) return;
    setBusy(true);
    const result = await deleteWorkstreamItem(workstreamId, item.id);
    setBusy(false);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not delete task`,
        description: result.error,
      });
      return;
    }
    applyWorkstreamItemDeleted(workstreamId, item.id, result.data.workstream);
  };

  return (
    <div className="flex items-start justify-between gap-3 rounded-lg border border-border bg-card p-3">
      <div className="flex min-w-0 flex-1 items-start gap-2.5">
        <button
          type="button"
          disabled={busy}
          aria-label={isDone ? gt`Mark task incomplete` : gt`Mark task complete`}
          onClick={() => void handleStatusChange(isDone ? "todo" : "done")}
          className="mt-0.5 cursor-pointer rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <CheckboxMark checked={isDone} />
        </button>
        <div className="min-w-0 flex-1 space-y-1">
          <p
            className={cn(
              "text-sm font-medium text-foreground",
              isDone && "line-through text-muted-foreground",
            )}
          >
            <RichMentionText text={item.title} />
          </p>
          {item.body ? (
            <p className="text-xs whitespace-pre-wrap text-muted-foreground">
              <RichMentionText text={item.body} />
            </p>
          ) : null}
          <div className="flex items-center gap-1.5 text-2xs text-muted-foreground">
            <DockyardMemberAvatar
              displayName={item.author.displayName}
              avatarUrl={item.author.avatarUrl}
              size="xs"
            />
            <span>{item.author.displayName}</span>
          </div>
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        <div className="w-36">
          <Select
            value={status}
            disabled={busy}
            onValueChange={(value) => {
              if (value) void handleStatusChange(value as WorkstreamTaskStatus);
            }}
          >
            <SelectTrigger size="xs">
              <SelectValue>
                <Badge variant={taskStatusBadgeVariant(status)} size="sm">
                  {status === "todo" ? (
                    <T>To do</T>
                  ) : status === "in_progress" ? (
                    <T>In progress</T>
                  ) : status === "review" ? (
                    <T>In review</T>
                  ) : (
                    <T>Done</T>
                  )}
                </Badge>
              </SelectValue>
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value="todo">
                <T>To do</T>
              </SelectItem>
              <SelectItem value="in_progress">
                <T>In progress</T>
              </SelectItem>
              <SelectItem value="review">
                <T>In review</T>
              </SelectItem>
              <SelectItem value="done">
                <T>Done</T>
              </SelectItem>
            </SelectPopup>
          </Select>
        </div>
        <Button
          size="icon-xs"
          variant="ghost-destructive"
          disabled={busy}
          aria-label={gt`Delete task`}
          onClick={() => void handleDelete()}
        >
          <Trash2Icon />
        </Button>
      </div>
    </div>
  );
}

function WorkstreamCheckRow({
  workstreamId,
  item,
  onUninvitedMentions,
}: {
  readonly workstreamId: string;
  readonly item: WorkstreamItemRecord;
  readonly onUninvitedMentions: (candidates: ReadonlyArray<UninvitedMentionCandidate>) => void;
}) {
  const gt = useGT();
  const [busy, setBusy] = useState(false);
  const status: WorkstreamCheckStatus =
    item.status === "passing" || item.status === "failing" ? item.status : "pending";

  const handleStatusChange = async (nextStatus: WorkstreamCheckStatus) => {
    if (busy || nextStatus === status) return;
    setBusy(true);
    const result = await updateWorkstreamItem(workstreamId, item.id, { status: nextStatus });
    setBusy(false);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not update check`,
        description: result.error,
      });
      return;
    }
    applyWorkstreamItemUpserted(workstreamId, result.data.item, result.data.workstream);
    if (result.data.mentions && result.data.mentions.uninvited.length > 0) {
      onUninvitedMentions(result.data.mentions.uninvited);
    }
  };

  const handleDelete = async () => {
    if (busy) return;
    setBusy(true);
    const result = await deleteWorkstreamItem(workstreamId, item.id);
    setBusy(false);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not delete check`,
        description: result.error,
      });
      return;
    }
    applyWorkstreamItemDeleted(workstreamId, item.id, result.data.workstream);
  };

  return (
    <div className="flex items-start justify-between gap-3 rounded-lg border border-border bg-card p-3">
      <div className="flex min-w-0 flex-1 items-start gap-2.5">
        {status === "passing" ? (
          <CheckCircle2Icon className="mt-0.5 size-4 shrink-0 text-success" />
        ) : status === "failing" ? (
          <CircleAlertIcon className="mt-0.5 size-4 shrink-0 text-destructive" />
        ) : (
          <CircleDashedIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        )}
        <div className="min-w-0 flex-1 space-y-1">
          <p className="text-sm font-medium text-foreground">
            <RichMentionText text={item.title} />
          </p>
          {item.body ? (
            <p className="text-xs whitespace-pre-wrap text-muted-foreground">
              <RichMentionText text={item.body} />
            </p>
          ) : null}
          <div className="flex items-center gap-1.5 text-2xs text-muted-foreground">
            <DockyardMemberAvatar
              displayName={item.author.displayName}
              avatarUrl={item.author.avatarUrl}
              size="xs"
            />
            <span>{item.author.displayName}</span>
          </div>
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        <div className="w-36">
          <Select
            value={status}
            disabled={busy}
            onValueChange={(value) => {
              if (value) void handleStatusChange(value as WorkstreamCheckStatus);
            }}
          >
            <SelectTrigger size="xs">
              <SelectValue>
                <Badge variant={checkStatusBadgeVariant(status)} size="sm">
                  {status === "passing" ? (
                    <T>Passing</T>
                  ) : status === "failing" ? (
                    <T>Failing</T>
                  ) : (
                    <T>Pending</T>
                  )}
                </Badge>
              </SelectValue>
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value="pending">
                <T>Pending</T>
              </SelectItem>
              <SelectItem value="passing">
                <T>Passing</T>
              </SelectItem>
              <SelectItem value="failing">
                <T>Failing</T>
              </SelectItem>
            </SelectPopup>
          </Select>
        </div>
        <Button
          size="icon-xs"
          variant="ghost-destructive"
          disabled={busy}
          aria-label={gt`Delete check`}
          onClick={() => void handleDelete()}
        >
          <Trash2Icon />
        </Button>
      </div>
    </div>
  );
}

function WorkstreamNoteRow({
  workstreamId,
  item,
}: {
  readonly workstreamId: string;
  readonly item: WorkstreamItemRecord;
}) {
  const gt = useGT();
  const [busy, setBusy] = useState(false);

  const handleDelete = async () => {
    if (busy) return;
    setBusy(true);
    const result = await deleteWorkstreamItem(workstreamId, item.id);
    setBusy(false);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not delete note`,
        description: result.error,
      });
      return;
    }
    applyWorkstreamItemDeleted(workstreamId, item.id, result.data.workstream);
  };

  return (
    <div className="rounded-lg border border-border bg-card p-3.5">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="flex items-center gap-2">
            <StickyNoteIcon className="size-3.5 shrink-0 text-muted-foreground" />
            <h3 className="text-sm font-medium text-foreground">
              <RichMentionText text={item.title} />
            </h3>
          </div>
          {item.body ? (
            <p className="text-sm leading-relaxed whitespace-pre-wrap text-foreground/90">
              <RichMentionText text={item.body} />
            </p>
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
          disabled={busy}
          aria-label={gt`Delete note`}
          onClick={() => void handleDelete()}
        >
          <Trash2Icon />
        </Button>
      </div>
    </div>
  );
}

export function WorkstreamWorkspaceView({ workstreamId }: { readonly workstreamId: string }) {
  const gt = useGT();
  const navigate = useNavigate();
  const context = useDockyardContext();
  const activeOrgId = context?.activeOrg.orgId ?? null;
  const detailState = useWorkstreamDetail(workstreamId);
  const peers = useWorkstreamPeers(workstreamId);
  const mentions = useMentions();
  const allThreads = useQuietThreadShells();

  const [activeTab, setActiveTab] = useState<WorkstreamTab>("tasks");
  const [newTitle, setNewTitle] = useState("");
  const [newBody, setNewBody] = useState("");
  const [newCheckStatus, setNewCheckStatus] = useState<WorkstreamCheckStatus>("pending");
  const [addingItem, setAddingItem] = useState(false);
  const [updatingStatus, setUpdatingStatus] = useState(false);
  const [editingGoal, setEditingGoal] = useState(false);
  const [goalDraft, setGoalDraft] = useState("");
  const [savingGoal, setSavingGoal] = useState(false);
  const [uninvitedState, setUninvitedState] = useState<{
    readonly workstreamId: string;
    readonly candidates: ReadonlyArray<UninvitedMentionCandidate>;
  } | null>(null);
  const [addingUninvited, setAddingUninvited] = useState(false);
  const [linkPopoverOpen, setLinkPopoverOpen] = useState(false);
  const [shareWithWorkstream, setShareWithWorkstream] = useState(true);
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
    if (!activeOrgId) return;
    void loadWorkstreamDetail(workstreamId);
  }, [workstreamId, activeOrgId]);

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

  const detail = detailState.detail;
  const workstream = detail?.workstream ?? null;
  const items = detail?.items ?? [];
  const linkedThreads = detail?.threads ?? [];

  const tasks = items.filter((item) => item.kind === "task");
  const checks = items.filter((item) => item.kind === "check");
  const notes = items.filter((item) => item.kind === "note");
  const passingChecks = checks.filter((item) => item.status === "passing").length;

  const linkedThreadIds = new Set(linkedThreads.map((thread) => thread.threadId));
  const linkableThreads = allThreads
    .filter((thread) => !linkedThreadIds.has(thread.id))
    .slice(0, 20);

  const canSubmitItem =
    activeTab === "notes"
      ? newTitle.trim().length > 0 || newBody.trim().length > 0
      : newTitle.trim().length > 0;

  const handleAddItem = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmedTitle = newTitle.trim();
    const trimmedBody = newBody.trim();
    const kind = activeTab === "tasks" ? "task" : activeTab === "checks" ? "check" : "note";
    if (addingItem || (kind === "note" ? !trimmedTitle && !trimmedBody : !trimmedTitle)) return;
    setAddingItem(true);
    const result = await createWorkstreamItem(workstreamId, {
      kind,
      title: trimmedTitle,
      body: trimmedBody || undefined,
      ...(kind === "check" ? { status: newCheckStatus } : {}),
    });
    setAddingItem(false);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not add item`,
        description: result.error,
      });
      return;
    }
    applyWorkstreamItemUpserted(workstreamId, result.data.item, result.data.workstream);
    if (result.data.mentions && result.data.mentions.uninvited.length > 0) {
      setUninvitedState({
        workstreamId,
        candidates: result.data.mentions.uninvited,
      });
    }
    setNewTitle("");
    setNewBody("");
    setNewCheckStatus("pending");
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
      gt`Delete workstream "${{ title: workstream.title }}"? Its tasks, checks, and notes will be permanently removed.`,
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
      shareWithWorkstream,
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

  return (
    <SidebarInset className="flex h-dvh min-w-0 flex-col">
      <WorkspacePageHeader electron={isElectron} className="border-b border-border/60">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <LayersIcon className="size-4 shrink-0 text-muted-foreground" />
          <h1 className="min-w-0 truncate text-sm font-semibold text-foreground">
            {workstream?.title ?? gt`Workstream`}
          </h1>
          {workstream?.teamSlug ? (
            <Badge variant="secondary" size="sm">
              @{workstream.teamSlug}
            </Badge>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <PeerAvatarStack peers={peers} size="sm" />
          {context && workstream ? (
            <WorkstreamParticipantsPopover
              context={context}
              workstream={workstream}
              peers={peers}
            />
          ) : null}
          {workstream ? (
            <>
              <div className="w-36">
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
              <Button
                size="icon-xs"
                variant="ghost-destructive"
                aria-label={gt`Delete workstream`}
                onClick={() => void handleDeleteWorkstream()}
              >
                <Trash2Icon />
              </Button>
            </>
          ) : null}
        </div>
      </WorkspacePageHeader>

      <ScrollArea className="min-h-0 flex-1">
        <div className="mx-auto flex w-full max-w-4xl flex-col gap-6 px-6 py-6">
          {detailState.loading && !detail ? (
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
                    <Button type="submit" size="xs" disabled={savingGoal} aria-busy={savingGoal}>
                      {savingGoal ? <Spinner size="xs" /> : null}
                      <T>Save goal</T>
                    </Button>
                  </div>
                </form>
              ) : (
                <div className="group flex items-start justify-between gap-2">
                  {workstream.goal ? (
                    <p className="min-w-0 flex-1 text-sm leading-relaxed whitespace-pre-wrap text-muted-foreground">
                      <RichMentionText text={workstream.goal} />
                    </p>
                  ) : (
                    <p className="min-w-0 flex-1 text-xs text-muted-foreground/70">
                      <T>No goal yet.</T>
                    </p>
                  )}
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
              )}

              {activeUninvitedCandidates.length > 0 ? (
                <UninvitedMentionsBanner
                  targetKind="workstream"
                  candidates={activeUninvitedCandidates}
                  busy={addingUninvited}
                  onAddAll={(candidates) => void handleAddUninvitedParticipants(candidates)}
                  onAddSingle={(candidate) => void handleAddUninvitedParticipants([candidate])}
                  onDismiss={() => setUninvitedState(null)}
                />
              ) : null}

              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-2">
                <div
                  role="tablist"
                  aria-label={gt`Workstream sections`}
                  className="flex items-center gap-1"
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activeTab === "tasks"}
                    onClick={() => setActiveTab("tasks")}
                    className={cn(
                      "inline-flex cursor-pointer items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                      activeTab === "tasks"
                        ? "bg-secondary text-foreground"
                        : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                    )}
                  >
                    <span>
                      <T>Tasks</T>
                    </span>
                    <Badge variant={activeTab === "tasks" ? "outline" : "secondary"} size="sm">
                      {tasks.length}
                    </Badge>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activeTab === "checks"}
                    onClick={() => setActiveTab("checks")}
                    className={cn(
                      "inline-flex cursor-pointer items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                      activeTab === "checks"
                        ? "bg-secondary text-foreground"
                        : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                    )}
                  >
                    <span>
                      <T>Checks</T>
                    </span>
                    <Badge variant={activeTab === "checks" ? "outline" : "secondary"} size="sm">
                      {checks.length > 0 ? `${passingChecks}/${checks.length}` : 0}
                    </Badge>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activeTab === "notes"}
                    onClick={() => setActiveTab("notes")}
                    className={cn(
                      "inline-flex cursor-pointer items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                      activeTab === "notes"
                        ? "bg-secondary text-foreground"
                        : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                    )}
                  >
                    <span>
                      <T>Notes &amp; Decisions</T>
                    </span>
                    <Badge variant={activeTab === "notes" ? "outline" : "secondary"} size="sm">
                      {notes.length}
                    </Badge>
                  </button>
                </div>
              </div>

              <div role="tabpanel" className="flex flex-col gap-4">
                <form
                  onSubmit={(event) => void handleAddItem(event)}
                  className="flex flex-col gap-2 rounded-lg border border-border bg-muted/20 p-3"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <div className="min-w-48 flex-1">
                      <MentionInput
                        size="sm"
                        placeholder={
                          activeTab === "tasks"
                            ? gt`Add a task…`
                            : activeTab === "checks"
                              ? gt`Add a verification check…`
                              : gt`Note or decision title…`
                        }
                        value={newTitle}
                        onValueChange={setNewTitle}
                      />
                    </div>
                    {activeTab === "checks" ? (
                      <div className="w-36">
                        <Select
                          value={newCheckStatus}
                          onValueChange={(value) => {
                            if (value) setNewCheckStatus(value as WorkstreamCheckStatus);
                          }}
                        >
                          <SelectTrigger size="sm">
                            <SelectValue>
                              {newCheckStatus === "passing" ? (
                                <T>Passing</T>
                              ) : newCheckStatus === "failing" ? (
                                <T>Failing</T>
                              ) : (
                                <T>Pending</T>
                              )}
                            </SelectValue>
                          </SelectTrigger>
                          <SelectPopup>
                            <SelectItem value="pending">
                              <T>Pending</T>
                            </SelectItem>
                            <SelectItem value="passing">
                              <T>Passing</T>
                            </SelectItem>
                            <SelectItem value="failing">
                              <T>Failing</T>
                            </SelectItem>
                          </SelectPopup>
                        </Select>
                      </div>
                    ) : null}
                    <Button
                      size="sm"
                      type="submit"
                      disabled={addingItem || !canSubmitItem}
                      aria-busy={addingItem}
                    >
                      {addingItem ? <Spinner size="xs" /> : <PlusIcon />}
                      {activeTab === "tasks" ? (
                        <T>Add task</T>
                      ) : activeTab === "checks" ? (
                        <T>Add check</T>
                      ) : (
                        <T>Post note</T>
                      )}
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
                      onValueChange={setNewBody}
                    />
                  ) : null}
                </form>

                {activeTab === "tasks" ? (
                  tasks.length === 0 ? (
                    <p className="rounded-lg border border-dashed border-border p-6 text-center text-xs text-muted-foreground">
                      <T>No tasks yet. Add one above to start tracking work together.</T>
                    </p>
                  ) : (
                    <div className="flex flex-col gap-2">
                      {tasks.map((item) => (
                        <WorkstreamTaskRow
                          key={item.id}
                          workstreamId={workstreamId}
                          item={item}
                          onUninvitedMentions={(candidates) =>
                            setUninvitedState({ workstreamId, candidates })
                          }
                        />
                      ))}
                    </div>
                  )
                ) : activeTab === "checks" ? (
                  checks.length === 0 ? (
                    <p className="rounded-lg border border-dashed border-border p-6 text-center text-xs text-muted-foreground">
                      <T>No checks yet. Add verification checks to track readiness.</T>
                    </p>
                  ) : (
                    <div className="flex flex-col gap-2">
                      {checks.map((item) => (
                        <WorkstreamCheckRow
                          key={item.id}
                          workstreamId={workstreamId}
                          item={item}
                          onUninvitedMentions={(candidates) =>
                            setUninvitedState({ workstreamId, candidates })
                          }
                        />
                      ))}
                    </div>
                  )
                ) : notes.length === 0 ? (
                  <p className="rounded-lg border border-dashed border-border p-6 text-center text-xs text-muted-foreground">
                    <T>No notes or decisions yet. Post handoffs and decisions here.</T>
                  </p>
                ) : (
                  <div className="flex flex-col gap-2.5">
                    {notes.map((item) => (
                      <WorkstreamNoteRow key={item.id} workstreamId={workstreamId} item={item} />
                    ))}
                  </div>
                )}
              </div>

              <section className="flex flex-col gap-2.5 border-t border-border pt-5">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <h2 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                      <T>Linked threads</T>
                    </h2>
                    <Badge variant="secondary" size="sm">
                      {linkedThreads.length}
                    </Badge>
                  </div>
                  <Popover open={linkPopoverOpen} onOpenChange={setLinkPopoverOpen}>
                    <PopoverTrigger
                      render={
                        <Button size="xs" variant="outline">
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
                        <button
                          type="button"
                          onClick={() => setShareWithWorkstream((value) => !value)}
                          className="flex w-full cursor-pointer items-center gap-2 rounded-md border border-border/70 bg-muted/25 px-2 py-1.5 text-left text-xs transition-colors hover:bg-accent/40"
                        >
                          <CheckboxMark checked={shareWithWorkstream} />
                          <span className="min-w-0 flex-1 text-foreground">
                            <T>Share with workstream participants</T>
                          </span>
                        </button>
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
                </div>

                {linkedThreads.length === 0 ? (
                  <p className="text-xs text-muted-foreground">
                    <T>No threads linked to this workstream yet.</T>
                  </p>
                ) : (
                  <div className="flex flex-col gap-1.5">
                    {linkedThreads.map((thread) => {
                      const title = thread.title?.trim() || thread.threadId;
                      const isPrivateThread =
                        thread.myRole === "none" || thread.accessMode === "private";
                      const canUnlink =
                        thread.myRole !== "none" || Boolean(context?.activeOrg.isAdmin);
                      return (
                        <div
                          key={thread.threadId}
                          className="flex items-center justify-between gap-2 rounded-md border border-border bg-card px-3 py-2 text-xs"
                        >
                          <div className="flex min-w-0 flex-1 items-center gap-2">
                            <MessageSquareIcon className="size-3.5 shrink-0 text-muted-foreground" />
                            {thread.environmentId ? (
                              <Link
                                to="/$environmentId/$threadId"
                                params={{
                                  environmentId: thread.environmentId,
                                  threadId: thread.threadId,
                                }}
                                className="min-w-0 truncate font-medium text-foreground hover:underline"
                              >
                                {title}
                              </Link>
                            ) : (
                              <span className="min-w-0 truncate font-medium text-foreground">
                                {title}
                              </span>
                            )}
                            {isPrivateThread ? (
                              <Badge variant="outline" size="sm">
                                <LockIcon />
                                <T>Private</T>
                              </Badge>
                            ) : null}
                            {thread.branch ? (
                              <Badge variant="outline" size="sm">
                                <GitBranchIcon />
                                {thread.branch}
                              </Badge>
                            ) : null}
                          </div>
                          {canUnlink ? (
                            <Button
                              size="icon-xs"
                              variant="ghost-muted"
                              disabled={linkingThreadId === thread.threadId}
                              aria-label={gt`Unlink thread`}
                              onClick={() => void handleUnlinkThread(thread.threadId)}
                            >
                              <UnlinkIcon />
                            </Button>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                )}

                <p className="text-2xs text-muted-foreground">
                  {gt`${plural(
                    { count: peers.length },
                    {
                      "=0": "Only you are viewing this workstream right now.",
                      one: part`${{ count: peers.length }} teammate viewing now.`,
                      other: part`${{ count: peers.length }} teammates viewing now.`,
                    },
                  )}`}
                </p>
              </section>
            </>
          ) : null}
        </div>
      </ScrollArea>
    </SidebarInset>
  );
}
