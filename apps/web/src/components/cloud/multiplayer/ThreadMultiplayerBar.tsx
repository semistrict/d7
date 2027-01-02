import { formatWorkstreamMarkdownLink } from "@t3tools/client-runtime/dockyard-references";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadStructure } from "@t3tools/client-runtime/state/shell";
import { isClosedWorkstreamStatus } from "@t3tools/client-runtime/workstreams";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { Link } from "@tanstack/react-router";
import { msg, part, plural, T, useGT, Var } from "gt-react";
import {
  CheckIcon,
  CopyIcon,
  EyeIcon,
  GlobeIcon,
  LayersIcon,
  LockIcon,
  LogOutIcon,
  Share2Icon,
  UsersIcon,
} from "lucide-react";
import { useEffect, useRef, useState, type RefObject } from "react";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { type DockyardContext } from "~/lib/dockyardApi";
import { cn } from "~/lib/utils";
import { useQuietThreadShellSelector } from "~/state/entities";
import { environmentThreadDetails } from "~/state/threads";
import { useLocalDockyardLinkState } from "../../settings/DockyardMachines";
import { DockyardMemberAvatar, formatDockyardMemberLabel } from "../DockyardMemberAvatar";
import { useDockyardContext } from "../DockyardOrgSwitcher";
import { DOCKYARD_SIGN_IN_TARGET, useDockyardSignInOffered } from "../DockyardSignInLink";
import { ThreadHoverCardPopup } from "../../ThreadHoverCard";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { CheckboxMark } from "../../ui/checkbox";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuItemDetail,
  MenuItemLabel,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../../ui/menu";
import { Popover, PopoverPopup, PopoverTrigger } from "../../ui/popover";
import { SharedTooltipTrigger } from "../../ui/shared-tooltip";
import { Spinner } from "../../ui/spinner";
import { toastManager } from "../../ui/toast";
import { Tooltip, TooltipTrigger } from "../../ui/tooltip";
import {
  linkWorkstreamThread,
  markMentionsRead,
  unlinkWorkstreamThread,
  updateThreadAccess,
  type ThreadAccessMode,
  type ThreadAccessSummary,
  type ThreadLinkedWorkstreamRef,
} from "./multiplayerApi";
import {
  applyMentionsRead,
  applyThreadAccessUpdated,
  applyWorkstreamThreadsUpdated,
  ensureThreadAccess,
  loadThreadPromptSuggestions,
  popActivePresence,
  pushActivePresence,
  startFollowingPeer,
  stopFollowingPeer,
  useFollowingUserId,
  useMentions,
  usePendingDraftWorkstream,
  useThreadAccess,
  useThreadPeers,
  useThreadTypingPeers,
  useWorkstreamById,
  useWorkstreams,
} from "./multiplayerLiveStore";
import { PeerAvatarStack } from "./PeerAvatarStack";
import { WorkstreamAvatar } from "./WorkstreamAvatar";
import { resolveDockyardShareOrigin, WorkstreamChipHoverCard } from "./WorkstreamContextChip";

const EMPTY_MESSAGES: NonNullable<EnvironmentThreadStructure["projection"]["messages"]> = [];

const selectThreadMessages = (thread: EnvironmentThreadStructure | null) =>
  thread?.projection.messages ?? EMPTY_MESSAGES;
const selectShellTitle = (shell: { readonly title: string } | null) => shell?.title ?? "";
const selectShellBranch = (shell: { readonly branch: string | null } | null) =>
  shell?.branch ?? null;

export function ThreadWorkstreamChip({
  linkedWorkstreams,
}: {
  readonly linkedWorkstreams: ReadonlyArray<ThreadLinkedWorkstreamRef> | undefined;
}) {
  const primary = linkedWorkstreams?.[0] ?? null;
  const workstream = useWorkstreamById(primary?.id ?? null);
  if (!linkedWorkstreams || !primary) {
    return null;
  }
  const extraCount = linkedWorkstreams.length - 1;
  const extraTitles = linkedWorkstreams
    .slice(1)
    .map((ws) => ws.title)
    .join(", ");
  const allTitles = linkedWorkstreams.map((ws) => ws.title).join(", ");
  const badge = (
    <Badge
      variant="outline"
      size="sm"
      data-thread-workstream-chip="true"
      render={<Link to="/workstreams/$workstreamId" params={{ workstreamId: primary.id }} />}
    >
      <WorkstreamAvatar workstream={primary} size={12} className="size-3" />
      <span className="max-w-24 truncate sm:max-w-36">{workstream?.title ?? primary.title}</span>
      {extraCount > 0 ? (
        <span className="tabular-nums text-muted-foreground">+{extraCount}</span>
      ) : null}
    </Badge>
  );

  if (workstream) {
    return (
      <Tooltip>
        <TooltipTrigger render={badge} />
        <ThreadHoverCardPopup side="bottom" align="end">
          <WorkstreamChipHoverCard workstream={workstream} />
          {extraCount > 0 ? (
            <div className="border-t border-border/60 px-1 pt-2 text-2xs text-muted-foreground">
              <T>
                Also linked: <Var>{extraTitles}</Var>
              </T>
            </div>
          ) : null}
        </ThreadHoverCardPopup>
      </Tooltip>
    );
  }

  return (
    <SharedTooltipTrigger
      label={
        extraCount > 0 ? (
          <T>
            Linked workstreams: <Var>{allTitles}</Var>
          </T>
        ) : (
          <T>
            Workstream: <Var>{primary.title}</Var>
          </T>
        )
      }
      render={badge}
    />
  );
}

const THREAD_LINK_COPY_TARGET = {
  target: "thread link",
  unavailableMessage: msg("Clipboard API is unavailable while copying thread link."),
  failureMessage: msg("Failed to copy thread link to the clipboard."),
} as const;

function buildThreadShareUrl(
  context: DockyardContext,
  linkOrigin: string | null | undefined,
  environmentId: EnvironmentId,
  threadId: ThreadId,
): string {
  const shareOrigin = resolveDockyardShareOrigin(context, linkOrigin);
  return `${shareOrigin.replace(/\/+$/g, "")}/${encodeURIComponent(environmentId)}/${encodeURIComponent(threadId)}`;
}

export function ThreadAccessSharePopover({
  context,
  environmentId,
  threadId,
  threadTitle,
  access,
  onLeft,
  open: controlledOpen,
  onOpenChange: controlledOnOpenChange,
  anchor,
  hideTrigger = false,
}: {
  readonly context: DockyardContext;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly threadTitle?: string | null | undefined;
  readonly access: ThreadAccessSummary | null | undefined;
  readonly onLeft?: () => void;
  readonly open?: boolean | undefined;
  readonly onOpenChange?: ((open: boolean) => void) | undefined;
  readonly anchor?: RefObject<HTMLElement | null> | undefined;
  readonly hideTrigger?: boolean | undefined;
}) {
  const gt = useGT();
  const linkState = useLocalDockyardLinkState(environmentId);
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const open = controlledOpen ?? uncontrolledOpen;
  const setOpen = controlledOnOpenChange ?? setUncontrolledOpen;
  const [savingAccess, setSavingAccess] = useState(false);

  const { copyToClipboard, isCopied } = useCopyToClipboard({
    target: THREAD_LINK_COPY_TARGET,
  });

  const effectiveAccessMode: ThreadAccessMode = access?.accessMode ?? "private";
  const isOwner = access ? access.myRole === "owner" : true;
  const collaboratorUserIds = access?.collaboratorUserIds ?? [];
  const collaboratorTeamIds = access?.collaboratorTeamIds ?? [];
  const collaboratorUserIdSet = new Set(collaboratorUserIds);
  const collaboratorTeamIdSet = new Set(collaboratorTeamIds);
  const canLeaveThread = !isOwner && collaboratorUserIdSet.has(context.user.userId);
  const ownerUserId = access?.ownerUserId ?? context.user.userId;
  const normalizedTitle = threadTitle?.trim() || null;

  const shareUrl = buildThreadShareUrl(context, linkState?.origin, environmentId, threadId);

  const saveAccess = async (patch: {
    readonly accessMode?: ThreadAccessMode;
    readonly collaboratorUserIds?: ReadonlyArray<string>;
    readonly collaboratorTeamIds?: ReadonlyArray<string>;
  }) => {
    if (!isOwner || savingAccess) return;
    setSavingAccess(true);
    const result = await updateThreadAccess(threadId, {
      environmentId,
      ...(normalizedTitle ? { title: normalizedTitle } : {}),
      accessMode: patch.accessMode ?? effectiveAccessMode,
      collaboratorUserIds: patch.collaboratorUserIds ?? collaboratorUserIds,
      collaboratorTeamIds: patch.collaboratorTeamIds ?? collaboratorTeamIds,
    });
    setSavingAccess(false);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not update thread access`,
        description: result.error,
        data: { about: formatThreadLink({ environmentId, threadId }, threadTitle ?? undefined) },
      });
      return;
    }
    applyThreadAccessUpdated(result.data.access);
  };

  const handleLeaveThread = async () => {
    if (!canLeaveThread || savingAccess) return;
    setOpen(false);
    setSavingAccess(true);
    const result = await updateThreadAccess(threadId, {
      removeCollaboratorUserIds: [context.user.userId],
    });
    setSavingAccess(false);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not leave thread`,
        description: result.error,
        data: { about: formatThreadLink({ environmentId, threadId }, threadTitle ?? undefined) },
      });
      return;
    }
    applyThreadAccessUpdated(result.data.access);
    onLeft?.();
    toastManager.add({
      type: "info",
      title: gt`Left thread`,
      data: { about: formatThreadLink({ environmentId, threadId }, threadTitle ?? undefined) },
    });
  };

  const toggleMemberCollaborator = (userId: string) => {
    const next = collaboratorUserIdSet.has(userId)
      ? collaboratorUserIds.filter((id) => id !== userId)
      : [...collaboratorUserIds, userId];
    void saveAccess({ collaboratorUserIds: next });
  };

  const toggleTeamCollaborator = (teamId: string) => {
    const next = collaboratorTeamIdSet.has(teamId)
      ? collaboratorTeamIds.filter((id) => id !== teamId)
      : [...collaboratorTeamIds, teamId];
    void saveAccess({ collaboratorTeamIds: next });
  };

  const selectableMembers = context.members.filter((member) => member.userId !== ownerUserId);

  const accessButtonLabel =
    effectiveAccessMode === "org_collaborate"
      ? gt`Org: Suggest`
      : effectiveAccessMode === "org_view"
        ? gt`Org: View`
        : gt`Private`;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      {hideTrigger ? null : (
        <PopoverTrigger
          render={
            <Button
              size="xs"
              variant={effectiveAccessMode === "private" ? "ghost-muted" : "outline"}
              data-thread-access-trigger="true"
              aria-label={gt`Share and thread access`}
            >
              {effectiveAccessMode === "org_collaborate" ? (
                <GlobeIcon />
              ) : effectiveAccessMode === "org_view" ? (
                <EyeIcon />
              ) : (
                <LockIcon />
              )}
              <span className="hidden sm:inline">{accessButtonLabel}</span>
            </Button>
          }
        />
      )}
      <PopoverPopup align="end" width="md" padding="compact" anchor={anchor}>
        <div className="flex flex-col gap-3">
          <div className="flex items-center justify-between gap-2 px-1">
            <div className="flex items-center gap-1.5">
              <Share2Icon className="size-3.5 text-muted-foreground" />
              <span className="text-xs font-semibold text-foreground">
                <T>Share &amp; access</T>
              </span>
              {savingAccess ? <Spinner size="xs" tone="muted" /> : null}
            </div>
            <Button
              size="xs"
              variant="outline"
              onClick={() => copyToClipboard(shareUrl, undefined)}
            >
              {isCopied ? <CheckIcon /> : <CopyIcon />}
              {isCopied ? <T>Copied</T> : <T>Copy link</T>}
            </Button>
          </div>

          {isOwner ? (
            <div className="flex flex-col gap-1">
              {(
                [
                  {
                    mode: "private" as const,
                    icon: LockIcon,
                    title: gt`Private`,
                    description: gt`Only you and invited people or teams`,
                  },
                  {
                    mode: "org_view" as const,
                    icon: EyeIcon,
                    title: gt`Org: View only`,
                    description: gt`Everyone in ${{ org: context.activeOrg.name }} can view`,
                  },
                  {
                    mode: "org_collaborate" as const,
                    icon: GlobeIcon,
                    title: gt`Org: Suggest`,
                    description: gt`Everyone in ${{ org: context.activeOrg.name }} can watch and suggest prompts`,
                  },
                ] as const
              ).map((option) => {
                const Icon = option.icon;
                const selected = effectiveAccessMode === option.mode;
                return (
                  <button
                    key={option.mode}
                    type="button"
                    disabled={savingAccess}
                    onClick={() => {
                      if (!selected) void saveAccess({ accessMode: option.mode });
                    }}
                    className={cn(
                      "flex w-full cursor-pointer items-start gap-2 rounded-md border px-2.5 py-2 text-left text-xs transition-colors",
                      selected
                        ? "border-primary/40 bg-primary/8 text-foreground"
                        : "border-transparent hover:bg-accent/50",
                    )}
                  >
                    <Icon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
                    <div className="min-w-0 flex-1">
                      <div className="font-medium text-foreground">{option.title}</div>
                      <div className="text-2xs text-muted-foreground">{option.description}</div>
                    </div>
                    {selected ? (
                      <CheckIcon className="mt-0.5 size-3.5 shrink-0 text-primary" />
                    ) : null}
                  </button>
                );
              })}
            </div>
          ) : (
            <div className="flex flex-col gap-2 rounded-md border border-border bg-muted/30 px-2.5 py-2 text-xs text-muted-foreground">
              <div>
                <p>
                  <T>
                    Owned by <Var>{access?.ownerDisplayName ?? ""}</Var>.
                  </T>
                </p>
                <p className="mt-0.5 text-2xs">
                  {access?.myRole === "collaborate" ? (
                    <T>You can view and suggest prompts on this thread.</T>
                  ) : (
                    <T>You have view-only access to this thread.</T>
                  )}
                </p>
              </div>
              {canLeaveThread ? (
                <div>
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={savingAccess}
                    onClick={() => void handleLeaveThread()}
                  >
                    <LogOutIcon />
                    <T>Leave thread</T>
                  </Button>
                </div>
              ) : null}
            </div>
          )}

          {isOwner && effectiveAccessMode !== "org_collaborate" && context.teams.length > 0 ? (
            <div className="flex flex-col gap-1 border-t border-border pt-2">
              <span className="px-1 text-2xs font-semibold uppercase tracking-wide text-muted-foreground">
                <T>Teams who can suggest prompts</T>
              </span>
              <div className="flex max-h-32 flex-col gap-0.5 overflow-y-auto">
                {context.teams.map((team) => {
                  const checked = collaboratorTeamIdSet.has(team.teamId);
                  return (
                    <button
                      key={team.teamId}
                      type="button"
                      disabled={savingAccess}
                      onClick={() => toggleTeamCollaborator(team.teamId)}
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

          {isOwner && effectiveAccessMode !== "org_collaborate" && selectableMembers.length > 0 ? (
            <div className="flex flex-col gap-1 border-t border-border pt-2">
              <span className="px-1 text-2xs font-semibold uppercase tracking-wide text-muted-foreground">
                <T>People who can suggest prompts</T>
              </span>
              <div className="flex max-h-36 flex-col gap-0.5 overflow-y-auto">
                {selectableMembers.map((member) => {
                  const checked = collaboratorUserIdSet.has(member.userId);
                  const label = formatDockyardMemberLabel(member);
                  return (
                    <button
                      key={member.userId}
                      type="button"
                      disabled={savingAccess}
                      onClick={() => toggleMemberCollaborator(member.userId)}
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

interface ThreadParticipantItem {
  readonly userId: string;
  readonly displayName: string;
  readonly avatarUrl: string | null;
  readonly login: string | null;
  readonly isOwner: boolean;
  readonly isCollaborator: boolean;
  readonly isSelf: boolean;
  readonly isGuest: boolean;
  readonly isLive: boolean;
  readonly isTyping: boolean;
  readonly hasContributed: boolean;
}

function ThreadMultiplayerBarConnected({
  context,
  environmentId,
  threadId,
  compact = false,
}: {
  readonly context: DockyardContext;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly compact?: boolean;
}) {
  const gt = useGT();
  const threadRef = scopeThreadRef(environmentId, threadId);
  const messages = useAtomValue(
    environmentThreadDetails.quietThreadAtom(threadRef),
    selectThreadMessages,
  );
  const threadTitle = useQuietThreadShellSelector(threadRef, selectShellTitle);
  const threadBranch = useQuietThreadShellSelector(threadRef, selectShellBranch);
  const threadPeers = useThreadPeers(threadId);
  const access = useThreadAccess(threadId);
  const pendingDraftWorkstream = usePendingDraftWorkstream(threadId);
  const workstreams = useWorkstreams();
  const mentions = useMentions();
  const followingUserId = useFollowingUserId();
  const linkState = useLocalDockyardLinkState(environmentId);
  const overflowTriggerRef = useRef<HTMLButtonElement>(null);
  const [participantsOpen, setParticipantsOpen] = useState(false);
  const [savingLeave, setSavingLeave] = useState(false);
  const [linkWorkstreamOpen, setLinkWorkstreamOpen] = useState(false);
  const [linkingWorkstreamId, setLinkingWorkstreamId] = useState<string | null>(null);
  const [shareOpen, setShareOpen] = useState(false);
  const { copyToClipboard } = useCopyToClipboard({
    target: THREAD_LINK_COPY_TARGET,
  });

  const visibleWorkstreams = workstreams.filter((item) => !isClosedWorkstreamStatus(item.status));
  const hasUnreadThreadMentions = mentions.some(
    (mention) =>
      mention.readAt === null && mention.targetKind === "thread" && mention.threadId === threadId,
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers active thread presence with the live WebSocket store
  useEffect(() => {
    const token = pushActivePresence({
      workstreamId: null,
      environmentId,
      threadId,
    });
    return () => {
      popActivePresence(token);
    };
  }, [environmentId, threadId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads thread access summary and pending prompt suggestions for the active thread
  useEffect(() => {
    void ensureThreadAccess(threadId);
    void loadThreadPromptSuggestions(threadId);
  }, [threadId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- auto-marks unread mentions for the currently viewed thread as read
  useEffect(() => {
    if (!hasUnreadThreadMentions) return;
    applyMentionsRead({ threadId });
    void markMentionsRead({ threadId }).then((result) => {
      if (result.ok) {
        applyMentionsRead({ threadId, unreadCount: result.data.unreadCount });
      }
    });
  }, [hasUnreadThreadMentions, threadId]);

  const membersById = new Map(context.members.map((member) => [member.userId, member] as const));

  const participantsById = new Map<string, ThreadParticipantItem>();
  const upsertParticipant = (
    userId: string,
    patch: {
      readonly displayName: string;
      readonly avatarUrl?: string | null | undefined;
      readonly isOwner?: boolean;
      readonly isCollaborator?: boolean;
      readonly isGuest?: boolean;
      readonly isLive?: boolean;
      readonly isTyping?: boolean;
      readonly hasContributed?: boolean;
    },
  ) => {
    const existing = participantsById.get(userId);
    const member = membersById.get(userId);
    const isSelf = userId === context.user.userId;
    const resolvedAvatar =
      patch.avatarUrl ??
      existing?.avatarUrl ??
      member?.avatarUrl ??
      (isSelf ? context.user.avatarUrl : null);
    const resolvedName =
      patch.displayName.trim() ||
      existing?.displayName ||
      (member ? formatDockyardMemberLabel(member) : userId);
    participantsById.set(userId, {
      userId,
      displayName: resolvedName,
      avatarUrl: resolvedAvatar,
      login: member?.login ?? (isSelf ? context.user.login : (existing?.login ?? null)),
      isOwner: Boolean(existing?.isOwner || patch.isOwner),
      isCollaborator: Boolean(existing?.isCollaborator || patch.isCollaborator),
      isSelf,
      isGuest: Boolean(existing?.isGuest || patch.isGuest),
      isLive: Boolean(existing?.isLive || patch.isLive),
      isTyping: Boolean(existing?.isTyping || patch.isTyping),
      hasContributed: Boolean(existing?.hasContributed || patch.hasContributed),
    });
  };

  // 1. Thread owner
  if (access) {
    upsertParticipant(access.ownerUserId, {
      displayName: access.ownerDisplayName,
      isOwner: true,
    });
  } else {
    upsertParticipant(context.user.userId, {
      displayName: formatDockyardMemberLabel(context.user),
      avatarUrl: context.user.avatarUrl,
      isOwner: true,
      isLive: true,
    });
  }

  // 2. Current viewer is live in this thread
  upsertParticipant(context.user.userId, {
    displayName: formatDockyardMemberLabel(context.user),
    avatarUrl: context.user.avatarUrl,
    isLive: true,
  });

  // 3. All past human contributors from timeline messages
  for (const message of messages) {
    if (message.role !== "user") continue;
    const author = message.context?.author;
    if (author) {
      upsertParticipant(author.userId, {
        displayName: author.displayName,
        avatarUrl: author.avatarUrl ?? null,
        hasContributed: true,
      });
      continue;
    }
    const guest = message.context?.guest;
    if (guest) {
      upsertParticipant(`guest:${guest.name}`, {
        displayName: guest.name,
        isGuest: true,
        hasContributed: true,
      });
    }
  }

  // 4. Explicit collaborators invited to this thread
  for (const collaboratorUserId of access?.collaboratorUserIds ?? []) {
    const member = membersById.get(collaboratorUserId);
    upsertParticipant(collaboratorUserId, {
      displayName: member ? formatDockyardMemberLabel(member) : collaboratorUserId,
      avatarUrl: member?.avatarUrl ?? null,
      isCollaborator: true,
    });
  }

  // 5. Live teammates viewing this thread
  for (const peer of threadPeers) {
    upsertParticipant(peer.userId, {
      displayName: peer.displayName,
      avatarUrl: peer.avatarUrl,
      isLive: true,
      isTyping: peer.typingThreadId === threadId,
    });
  }

  const participants = Array.from(participantsById.values()).toSorted((a, b) => {
    if (a.isLive !== b.isLive) return a.isLive ? -1 : 1;
    if (a.isOwner !== b.isOwner) return a.isOwner ? -1 : 1;
    if (a.isSelf !== b.isSelf) return a.isSelf ? -1 : 1;
    return a.displayName.localeCompare(b.displayName);
  });

  const isOwner = access ? access.myRole === "owner" : true;
  const collaboratorUserIds = access?.collaboratorUserIds ?? [];
  const collaboratorTeamIds = access?.collaboratorTeamIds ?? [];
  const collaboratorUserIdSet = new Set(collaboratorUserIds);
  const collaboratorTeamIdSet = new Set(collaboratorTeamIds);
  const collaboratorTeams = context.teams.filter((team) => collaboratorTeamIdSet.has(team.teamId));
  const totalParticipantCount = participants.length + collaboratorTeams.length;
  const canLeaveThread = !isOwner && collaboratorUserIdSet.has(context.user.userId);

  const handleLeaveThread = async () => {
    if (!canLeaveThread || savingLeave) return;
    setParticipantsOpen(false);
    setSavingLeave(true);
    const result = await updateThreadAccess(threadId, {
      removeCollaboratorUserIds: [context.user.userId],
    });
    setSavingLeave(false);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not leave thread`,
        description: result.error,
        data: { about: formatThreadLink({ environmentId, threadId }, threadTitle ?? undefined) },
      });
      return;
    }
    applyThreadAccessUpdated(result.data.access);
    toastManager.add({
      type: "info",
      title: gt`Left thread`,
      data: { about: formatThreadLink({ environmentId, threadId }, threadTitle ?? undefined) },
    });
  };

  const linkedWorkstreamIds = new Set((access?.linkedWorkstreams ?? []).map((ws) => ws.id));

  const handleToggleWorkstreamLink = async (workstream: {
    readonly id: string;
    readonly title: string;
  }) => {
    if (linkingWorkstreamId !== null) return;
    const isLinked = linkedWorkstreamIds.has(workstream.id);
    setLinkingWorkstreamId(workstream.id);
    if (isLinked) {
      const result = await unlinkWorkstreamThread(workstream.id, threadId);
      setLinkingWorkstreamId(null);
      if (!result.ok) {
        toastManager.add({
          type: "error",
          title: gt`Could not unlink thread from workstream`,
          description: result.error,
          data: {
            about: formatWorkstreamMarkdownLink({
              workstreamId: workstream.id,
              title: workstream.title,
            }),
          },
        });
        return;
      }
      applyWorkstreamThreadsUpdated(workstream.id, result.data.threads, result.data.workstream);
      toastManager.add({
        type: "info",
        title: gt`Unlinked from ${{ workstream: formatWorkstreamMarkdownLink({ workstreamId: workstream.id, title: workstream.title }) }}`,
      });
      return;
    }

    const result = await linkWorkstreamThread(workstream.id, {
      threadId,
      environmentId,
      title: threadTitle.trim() || null,
      branch: threadBranch,
    });
    setLinkingWorkstreamId(null);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not link thread to workstream`,
        description: result.error,
        data: {
          about: formatWorkstreamMarkdownLink({
            workstreamId: workstream.id,
            title: workstream.title,
          }),
        },
      });
      return;
    }
    applyWorkstreamThreadsUpdated(workstream.id, result.data.threads, result.data.workstream);
    if (!access) {
      void ensureThreadAccess(threadId, { force: true });
    }
    setLinkWorkstreamOpen(false);
    toastManager.add({
      type: "success",
      title: gt`Linked to ${{ workstream: formatWorkstreamMarkdownLink({ workstreamId: workstream.id, title: workstream.title }) }}`,
    });
  };

  const effectiveLinkedWorkstreams =
    access?.linkedWorkstreams && access.linkedWorkstreams.length > 0
      ? access.linkedWorkstreams
      : pendingDraftWorkstream
        ? [pendingDraftWorkstream]
        : undefined;

  const effectiveAccessMode: ThreadAccessMode = access?.accessMode ?? "private";
  const accessLabel =
    effectiveAccessMode === "org_collaborate"
      ? gt`Org: Suggest`
      : effectiveAccessMode === "org_view"
        ? gt`Org: View`
        : gt`Private`;
  const shareUrl = buildThreadShareUrl(context, linkState?.origin, environmentId, threadId);
  const popoverAnchor = compact ? overflowTriggerRef : undefined;

  return (
    <div
      className="flex shrink-0 items-center gap-1.5 [-webkit-app-region:no-drag]"
      data-thread-multiplayer-bar="true"
    >
      {compact ? (
        <Menu>
          <SharedTooltipTrigger
            render={
              <MenuTrigger
                render={
                  <Button
                    ref={overflowTriggerRef}
                    size="xs"
                    variant={effectiveAccessMode === "private" ? "ghost-muted" : "outline"}
                    data-thread-multiplayer-overflow-trigger="true"
                    aria-label={gt`Thread collaboration and sharing`}
                  />
                }
              />
            }
            label={gt`Thread collaboration and sharing`}
            side="bottom"
          >
            <UsersIcon />
            <span className="tabular-nums">{totalParticipantCount}</span>
            {threadPeers.length > 0 ? (
              <span aria-hidden className="size-1.5 rounded-full bg-success" />
            ) : null}
          </SharedTooltipTrigger>
          <MenuPopup align="end">
            {effectiveLinkedWorkstreams && effectiveLinkedWorkstreams.length > 0 ? (
              <>
                <MenuGroup>
                  <MenuGroupLabel>
                    <T>Workstreams</T>
                  </MenuGroupLabel>
                  {effectiveLinkedWorkstreams.map((ws) => (
                    <MenuItem
                      key={ws.id}
                      render={
                        <Link to="/workstreams/$workstreamId" params={{ workstreamId: ws.id }} />
                      }
                    >
                      <WorkstreamAvatar workstream={ws} size={16} className="size-4" />
                      <MenuItemLabel>{ws.title}</MenuItemLabel>
                    </MenuItem>
                  ))}
                </MenuGroup>
                <MenuSeparator />
              </>
            ) : null}
            {threadPeers.length > 0 ? (
              <>
                <MenuGroup>
                  <MenuGroupLabel>
                    <T>Viewing now</T>
                  </MenuGroupLabel>
                  {threadPeers.map((peer) => {
                    const isFollowing = followingUserId === peer.userId;
                    return (
                      <MenuItem
                        key={peer.userId}
                        onClick={() => {
                          if (isFollowing) stopFollowingPeer();
                          else startFollowingPeer(peer.userId);
                        }}
                      >
                        <DockyardMemberAvatar
                          displayName={peer.displayName}
                          avatarUrl={peer.avatarUrl}
                          size="xs"
                          tone="info"
                        />
                        <MenuItemLabel>{peer.displayName}</MenuItemLabel>
                        <MenuItemDetail>
                          {isFollowing ? <T>Following</T> : <T>Follow</T>}
                        </MenuItemDetail>
                      </MenuItem>
                    );
                  })}
                </MenuGroup>
                <MenuSeparator />
              </>
            ) : null}
            <MenuItem onClick={() => setParticipantsOpen(true)}>
              <UsersIcon />
              <MenuItemLabel>
                <T>Participants</T>
              </MenuItemLabel>
              <MenuItemDetail>{totalParticipantCount}</MenuItemDetail>
            </MenuItem>
            {visibleWorkstreams.length > 0 ? (
              <MenuItem onClick={() => setLinkWorkstreamOpen(true)}>
                <LayersIcon />
                <MenuItemLabel>
                  <T>Link to workstream</T>
                </MenuItemLabel>
              </MenuItem>
            ) : null}
            <MenuItem onClick={() => setShareOpen(true)}>
              {effectiveAccessMode === "org_collaborate" ? (
                <GlobeIcon />
              ) : effectiveAccessMode === "org_view" ? (
                <EyeIcon />
              ) : (
                <LockIcon />
              )}
              <MenuItemLabel>
                <T>Share &amp; access</T>
              </MenuItemLabel>
              <MenuItemDetail>{accessLabel}</MenuItemDetail>
            </MenuItem>
            <MenuItem onClick={() => copyToClipboard(shareUrl, undefined)}>
              <CopyIcon />
              <MenuItemLabel>
                <T>Copy thread link</T>
              </MenuItemLabel>
            </MenuItem>
          </MenuPopup>
        </Menu>
      ) : (
        <>
          <ThreadWorkstreamChip linkedWorkstreams={effectiveLinkedWorkstreams} />
          <PeerAvatarStack peers={threadPeers} size="sm" />
        </>
      )}

      <Popover open={participantsOpen} onOpenChange={setParticipantsOpen}>
        {compact ? null : (
          <PopoverTrigger
            render={
              <Button
                size="xs"
                variant="ghost-muted"
                aria-label={gt`${plural(
                  { count: totalParticipantCount },
                  {
                    one: part`${{ count: totalParticipantCount }} participant`,
                    other: part`${{ count: totalParticipantCount }} participants`,
                  },
                )}`}
              >
                <UsersIcon />
                <span className="tabular-nums">{totalParticipantCount}</span>
              </Button>
            }
          />
        )}
        <PopoverPopup align="end" width="md" padding="compact" anchor={popoverAnchor}>
          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2 px-1">
              <div className="flex items-center gap-1.5">
                <span className="text-xs font-semibold text-foreground">
                  <T>Thread participants</T>
                </span>
                <Badge variant="secondary" size="sm">
                  {totalParticipantCount}
                </Badge>
              </div>
              {canLeaveThread ? (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={savingLeave}
                  onClick={() => void handleLeaveThread()}
                >
                  <LogOutIcon />
                  <T>Leave thread</T>
                </Button>
              ) : null}
            </div>
            <div className="flex max-h-72 flex-col gap-1 overflow-y-auto">
              {participants.map((participant) => {
                const isFollowing = followingUserId === participant.userId;
                const canFollow = participant.isLive && !participant.isSelf && !participant.isGuest;
                return (
                  <div
                    key={participant.userId}
                    className="flex items-center justify-between gap-2 rounded-md px-1.5 py-1.5 text-xs hover:bg-accent/40"
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <div className="relative shrink-0">
                        <DockyardMemberAvatar
                          displayName={participant.displayName}
                          avatarUrl={participant.avatarUrl}
                          size="sm"
                          tone={participant.isSelf ? "primary" : "info"}
                        />
                        {participant.isLive ? (
                          <span
                            aria-hidden
                            className="absolute right-0 bottom-0 size-2 rounded-full bg-success ring-1 ring-popover"
                          />
                        ) : null}
                      </div>
                      <div className="flex min-w-0 flex-col">
                        <div className="flex items-center gap-1">
                          <span className="truncate font-medium text-foreground">
                            {participant.displayName}
                          </span>
                          {participant.isSelf ? (
                            <Badge variant="secondary" size="sm">
                              <T>You</T>
                            </Badge>
                          ) : null}
                          {participant.isOwner ? (
                            <Badge variant="outline" size="sm">
                              <T>Owner</T>
                            </Badge>
                          ) : participant.isCollaborator ? (
                            <Badge variant="info" size="sm">
                              <T>Can suggest</T>
                            </Badge>
                          ) : null}
                          {participant.isGuest ? (
                            <Badge variant="outline" size="sm">
                              <T>Guest</T>
                            </Badge>
                          ) : null}
                        </div>
                        <span className="truncate text-2xs text-muted-foreground">
                          {participant.isTyping ? (
                            <T>Typing…</T>
                          ) : participant.isLive ? (
                            <T>Viewing now</T>
                          ) : participant.hasContributed ? (
                            <T>Contributor</T>
                          ) : participant.isCollaborator ? (
                            <T>Can suggest</T>
                          ) : (
                            <T>Participant</T>
                          )}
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
                            startFollowingPeer(participant.userId);
                          }
                        }}
                      >
                        {isFollowing ? <T>Following</T> : <T>Follow</T>}
                      </Button>
                    ) : null}
                  </div>
                );
              })}
              {collaboratorTeams.map((team) => (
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
                  <Badge variant="info" size="sm">
                    <T>Can suggest</T>
                  </Badge>
                </div>
              ))}
            </div>
          </div>
        </PopoverPopup>
      </Popover>

      {visibleWorkstreams.length > 0 ? (
        <Popover open={linkWorkstreamOpen} onOpenChange={setLinkWorkstreamOpen}>
          {compact ? null : (
            <PopoverTrigger
              render={
                <Button
                  size="xs"
                  variant="ghost-muted"
                  data-thread-link-workstream-trigger="true"
                  aria-label={gt`Link to workstream`}
                >
                  <LayersIcon />
                </Button>
              }
            />
          )}
          <PopoverPopup align="end" width="md" padding="compact" anchor={popoverAnchor}>
            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2 px-1">
                <div className="flex items-center gap-1.5">
                  <LayersIcon className="size-3.5 text-muted-foreground" />
                  <span className="text-xs font-semibold text-foreground">
                    <T>Link to workstream</T>
                  </span>
                </div>
                {linkingWorkstreamId !== null ? <Spinner size="xs" tone="muted" /> : null}
              </div>
              <p className="px-1 text-2xs text-muted-foreground">
                <T>Linked threads are always shared with all workstream participants.</T>
              </p>
              <div className="flex max-h-56 flex-col gap-0.5 overflow-y-auto">
                {visibleWorkstreams.map((workstream) => {
                  const isLinked = linkedWorkstreamIds.has(workstream.id);
                  return (
                    <button
                      key={workstream.id}
                      type="button"
                      disabled={linkingWorkstreamId !== null}
                      onClick={() => void handleToggleWorkstreamLink(workstream)}
                      className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors hover:bg-accent/50"
                    >
                      <WorkstreamAvatar workstream={workstream} size={16} className="size-4" />
                      <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                        {workstream.title}
                      </span>
                      {workstream.teamSlug ? (
                        <span className="shrink-0 font-mono text-3xs text-muted-foreground">
                          @{workstream.teamSlug}
                        </span>
                      ) : null}
                      {isLinked ? <CheckIcon className="size-3.5 shrink-0 text-primary" /> : null}
                    </button>
                  );
                })}
              </div>
            </div>
          </PopoverPopup>
        </Popover>
      ) : null}

      <ThreadAccessSharePopover
        context={context}
        environmentId={environmentId}
        threadId={threadId}
        threadTitle={threadTitle}
        access={access}
        open={shareOpen}
        onOpenChange={setShareOpen}
        anchor={popoverAnchor}
        hideTrigger={compact}
      />
    </div>
  );
}

export function ThreadMultiplayerBar({
  environmentId,
  threadId,
  compact = false,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly compact?: boolean;
}) {
  const gt = useGT();
  const context = useDockyardContext();
  const signInOffered = useDockyardSignInOffered();
  if (!context) {
    if (!signInOffered) return null;
    return (
      <Button
        size={compact ? "icon-xs" : "xs"}
        variant="ghost-muted"
        aria-label={gt`Sign in to Dockyard 7 to share this thread`}
        render={<Link {...DOCKYARD_SIGN_IN_TARGET} />}
      >
        <Share2Icon />
        {compact ? null : (
          <span className="hidden sm:inline">
            <T>Sign in to share</T>
          </span>
        )}
      </Button>
    );
  }
  return (
    <ThreadMultiplayerBarConnected
      key={context.activeOrg.orgId}
      context={context}
      environmentId={environmentId}
      threadId={threadId}
      compact={compact}
    />
  );
}

function ThreadTypingIndicatorConnected({ threadId }: { readonly threadId: ThreadId }) {
  const typingPeers = useThreadTypingPeers(threadId);
  if (typingPeers.length === 0) return null;

  const first = typingPeers[0]!;
  const second = typingPeers[1];

  return (
    <div
      data-thread-typing-indicator="true"
      aria-live="polite"
      className="flex items-center gap-1.5 px-2 pb-1 text-xs text-muted-foreground"
    >
      <div className="flex items-center -space-x-1">
        {typingPeers.slice(0, 3).map((peer) => (
          <DockyardMemberAvatar
            key={peer.userId}
            displayName={peer.displayName}
            avatarUrl={peer.avatarUrl}
            size="xs"
            tone="info"
          />
        ))}
      </div>
      <span className="truncate">
        {typingPeers.length === 1 ? (
          <T>
            <Var>{first.displayName}</Var> is typing…
          </T>
        ) : typingPeers.length === 2 && second ? (
          <T>
            <Var>{first.displayName}</Var> and <Var>{second.displayName}</Var> are typing…
          </T>
        ) : (
          <T>
            <Var>{typingPeers.length}</Var> people are typing…
          </T>
        )}
      </span>
    </div>
  );
}

export function ThreadTypingIndicator({ threadId }: { readonly threadId: ThreadId | null }) {
  const context = useDockyardContext();
  if (!context || !threadId) return null;
  return <ThreadTypingIndicatorConnected threadId={threadId} />;
}
