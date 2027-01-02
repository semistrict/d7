import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import { resolveUserMessagePresentation } from "@t3tools/client-runtime/user-message";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2GetTurnItemResult } from "@t3tools/contracts/orchestrationV2";
import type { SidePanelId } from "@t3tools/contracts/sidePanel";
import type { WaitingPrompt } from "@t3tools/contracts/waitingPrompts";
import { Link } from "@tanstack/react-router";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { part, plural, T, useGT, Var } from "gt-react";
import {
  ArrowUpIcon,
  EyeIcon,
  LockIcon,
  LogOutIcon,
  MonitorUpIcon,
  UsersIcon,
  WifiOffIcon,
} from "lucide-react";
import { useEffect, useReducer, useState, type FormEvent, type KeyboardEvent } from "react";
import { RichText } from "../../RichText";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { useHasSoftwareKeyboard, useSoftwareKeyboardOpen } from "~/hooks/useSoftwareKeyboardOpen";
import type { DockyardTeam } from "~/lib/dockyardApi";
import { withDockyardSocketUrl } from "~/lib/dockyardTransport";
import { canMoveOfflineThreadsAtom, openThreadHandoffDialog } from "~/state/threadHandoff";
import { cn } from "~/lib/utils";
import { COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS } from "~/workspaceTitlebar";
import { markdownProseDirection, textDirection } from "~/textDirection";
import { ReadOnlyThreadTimeline } from "../../chat/ReadOnlyThreadTimeline";
import { OwnerMessageAuthorContext } from "../../chat/TimelineRowParts";
import type { TurnItemSource } from "../../chat/timelineRowContext";
import { DockyardMemberAvatar } from "../DockyardMemberAvatar";
import { useDockyardContext } from "../DockyardOrgSwitcher";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "../../ui/empty";
import { Popover, PopoverPopup, PopoverTrigger } from "../../ui/popover";
import { Spinner } from "../../ui/spinner";
import { toastManager } from "../../ui/toast";
import { MentionTextarea } from "./MentionField";
import {
  cancelWaitingPrompt,
  createMentions,
  createThreadPromptSuggestion,
  markMentionsRead,
  requestThreadAccess,
  sendSharedThreadPrompt,
  updateThreadAccess,
  type ThreadAccessRequestedRole,
  type UninvitedMentionCandidate,
} from "./multiplayerApi";
import {
  applyAccessRequestUpdated,
  applyMentionsRead,
  applyPromptSuggestionUpdated,
  applyThreadAccessUpdated,
  clearComposerTyping,
  ensureThreadAccess,
  loadAccessRequests,
  loadThreadPromptSuggestions,
  popActivePresence,
  pushActivePresence,
  reportComposerTyping,
  startFollowingPeer,
  stopFollowingPeer,
  useFollowingUserId,
  useMentions,
  useOutgoingAccessRequestForThread,
  useThreadAccess,
  useThreadPeers,
} from "./multiplayerLiveStore";
import { PeerAvatarStack } from "./PeerAvatarStack";
import {
  applySharedThreadStreamAction,
  collectSharedThreadParticipants,
  initialSharedThreadStreamState,
  isSharedThreadPrivateBlocked,
  parseSharedThreadServerFrame,
  resolveEffectiveSharedThreadRole,
  SHARED_THREAD_HEARTBEAT_INTERVAL_MS,
  sharedThreadSocketPath,
  sharedThreadReconnectDelayMs,
  shouldConnectSharedThreadSocket,
  shouldReconnectSharedThreadClose,
  type SharedThreadParticipant,
  type SharedThreadStreamAction,
} from "./SharedThreadView.logic";
import { SharedThreadSidePanel, SharedThreadSidePanelMenu } from "./SharedThreadSidePanels";
import {
  ThreadAccessSharePopover,
  ThreadTypingIndicator,
  ThreadWorkstreamChip,
} from "./ThreadMultiplayerBar";
import { ThreadPromptSuggestionsTray } from "./ThreadPromptSuggestionsTray";
import { useForkSharedThread } from "./useForkSharedThread";
import { UninvitedMentionsBanner } from "./UninvitedMentionsBanner";

const EMPTY_ATTACHMENT_URLS: ReadonlyMap<string, string> = new Map();
const noAttachmentUrls = () => EMPTY_ATTACHMENT_URLS;
const ignore = () => {};
const renderNoHtmlRender = () => null;
const EMPTY_MESSAGES: ReadonlyArray<never> = [];
const EMPTY_SIDE_PANELS: ReadonlyArray<never> = [];

const EMPTY_TURN_ITEM_DETAIL_ATOM = Atom.make(
  AsyncResult.success<OrchestrationV2GetTurnItemResult, unknown>({ item: null }),
);

const NOOP_TURN_ITEM_SOURCE: TurnItemSource = {
  detail: () => EMPTY_TURN_ITEM_DETAIL_ATOM,
};

function connectSharedThreadSocket(
  threadId: ThreadId,
  environmentId: EnvironmentId,
  dispatch: (action: SharedThreadStreamAction) => void,
): () => void {
  if (typeof WebSocket === "undefined") {
    dispatch({ type: "connection", status: "closed" });
    return () => {};
  }

  let disposed = false;
  let stopped = false;
  let reconnectAttempt = 0;
  let socket: WebSocket | null = null;
  let attempt = 0;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  const clearHeartbeat = () => {
    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  };

  const clearReconnect = () => {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  };

  const closeCurrentSocket = () => {
    clearHeartbeat();
    const existing = socket;
    socket = null;
    if (!existing) return;
    existing.onopen = null;
    existing.onmessage = null;
    existing.onerror = null;
    existing.onclose = null;
    try {
      existing.close();
    } catch {
      // ignore close errors on already-closed sockets
    }
  };

  const scheduleReconnect = () => {
    if (disposed || stopped || reconnectTimer !== null) return;
    const delayMs = sharedThreadReconnectDelayMs(reconnectAttempt);
    reconnectAttempt += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, delayMs);
  };

  const connect = () => {
    if (disposed || stopped) return;
    closeCurrentSocket();
    dispatch({
      type: "connection",
      status: reconnectAttempt === 0 ? "connecting" : "reconnecting",
    });
    attempt += 1;
    const thisAttempt = attempt;
    withDockyardSocketUrl(sharedThreadSocketPath(threadId, environmentId), (url) => {
      if (disposed || stopped || attempt !== thisAttempt) return;
      openSocket(url);
    });
  };

  const openSocket = (url: string | null) => {
    let nextSocket: WebSocket;
    try {
      if (url === null) throw new Error("No live socket address");
      nextSocket = new WebSocket(url);
    } catch {
      dispatch({ type: "connection", status: "reconnecting" });
      scheduleReconnect();
      return;
    }

    socket = nextSocket;

    nextSocket.onopen = () => {
      if (disposed || socket !== nextSocket) return;
      reconnectAttempt = 0;
      dispatch({ type: "connection", status: "connected" });
      clearHeartbeat();
      heartbeatTimer = setInterval(() => {
        if (socket !== nextSocket || nextSocket.readyState !== WebSocket.OPEN) return;
        try {
          nextSocket.send(JSON.stringify({ type: "ping" }));
        } catch {
          // close handler manages recovery
        }
      }, SHARED_THREAD_HEARTBEAT_INTERVAL_MS);
    };

    nextSocket.onmessage = (event) => {
      if (disposed || socket !== nextSocket || typeof event.data !== "string") return;
      const frame = parseSharedThreadServerFrame(event.data);
      if (frame === null) return;
      dispatch(frame);
      if (frame.type === "revoked") {
        stopped = true;
        clearReconnect();
        closeCurrentSocket();
      }
    };

    nextSocket.onerror = () => {
      // onclose handles state transition and reconnect backoff
    };

    nextSocket.onclose = (event) => {
      if (socket !== nextSocket) return;
      clearHeartbeat();
      socket = null;
      if (disposed || stopped) return;
      dispatch({ type: "close", code: event.code, reason: event.reason });
      if (shouldReconnectSharedThreadClose(event.code)) {
        scheduleReconnect();
      } else {
        stopped = true;
        clearReconnect();
      }
    };
  };

  connect();

  return () => {
    disposed = true;
    stopped = true;
    clearReconnect();
    closeCurrentSocket();
  };
}

function SharedThreadParticipantsPopover({
  open,
  onOpenChange,
  participants,
  collaboratorTeams,
  canLeave,
  leaving,
  onLeave,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly participants: ReadonlyArray<SharedThreadParticipant>;
  readonly collaboratorTeams: ReadonlyArray<DockyardTeam>;
  readonly canLeave: boolean;
  readonly leaving: boolean;
  readonly onLeave: () => void;
}) {
  const gt = useGT();
  const followingUserId = useFollowingUserId();
  const totalCount = participants.length + collaboratorTeams.length;
  if (totalCount === 0) return null;

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger
        render={
          <Button
            size="xs"
            variant="ghost-muted"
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
      <PopoverPopup align="end" width="md" padding="compact">
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2 px-1">
            <div className="flex items-center gap-1.5">
              <span className="text-xs font-semibold text-foreground">
                <T>Thread participants</T>
              </span>
              <Badge variant="secondary" size="sm">
                {totalCount}
              </Badge>
            </div>
            {canLeave ? (
              <Button size="xs" variant="outline" disabled={leaving} onClick={onLeave}>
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
  );
}

function WaitingPromptRow({
  environmentId,
  threadId,
  prompt,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly prompt: WaitingPrompt;
}) {
  const gt = useGT();
  const [removing, setRemoving] = useState(false);
  const failure = (() => {
    switch (prompt.failure) {
      case null:
        return null;
      case "expired":
        return gt`Your machine did not come back online within 24 hours.`;
      case "moved":
        return gt`This thread moved to another machine.`;
      case "refused":
        return gt`This thread no longer takes messages.`;
    }
  })();

  const remove = async () => {
    setRemoving(true);
    const result = await cancelWaitingPrompt(threadId, { promptId: prompt.id, environmentId });
    setRemoving(false);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not cancel prompt`,
        description: result.error,
      });
    }
  };

  return (
    <div data-shared-thread-waiting-prompt={prompt.id} className="flex items-start gap-2 text-xs">
      <div className="min-w-0 flex-1">
        <Badge variant={failure === null ? "secondary" : "error"} size="sm">
          {failure === null ? <T>Queued</T> : <T>Not delivered</T>}
        </Badge>
        <RichText
          text={prompt.text}
          typed
          className={cn(
            "mt-0.5 text-xs text-muted-foreground",
            failure === null ? "line-clamp-2" : "max-h-40 overflow-y-auto",
          )}
        />
        {failure === null ? null : <p className="mt-0.5 text-destructive">{failure}</p>}
      </div>
      <Button size="xs" variant="ghost" disabled={removing} onClick={() => void remove()}>
        {failure === null ? <T>Cancel</T> : <T>Dismiss</T>}
      </Button>
    </div>
  );
}

function SharedThreadOwnerComposer({
  environmentId,
  threadId,
  threadTitle,
  reconnecting,
  onSent,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly threadTitle: string;
  readonly reconnecting: boolean;
  readonly onSent: () => void;
}) {
  const gt = useGT();
  const isMobileViewport = useMediaQuery("max-sm");
  const isSoftwareKeyboardOpen = useSoftwareKeyboardOpen();
  const hasSoftwareKeyboard = useHasSoftwareKeyboard();
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [uninvitedPrompt, setUninvitedPrompt] = useState<{
    readonly text: string;
    readonly candidates: ReadonlyArray<UninvitedMentionCandidate>;
  } | null>(null);
  const [addingUninvited, setAddingUninvited] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears composer typing presence when unmounting or changing shared threads
  useEffect(() => {
    return () => {
      clearComposerTyping(threadId);
    };
  }, [threadId]);

  const placeholder = gt`Send a prompt to your machine…`;

  const submitPrompt = async (options?: { readonly fromHardwareKeyboard?: boolean }) => {
    const trimmed = draft.trim();
    if (trimmed === "" || sending || reconnecting) return;
    if (
      isSoftwareKeyboardOpen ||
      (hasSoftwareKeyboard && (isMobileViewport || !options?.fromHardwareKeyboard))
    ) {
      const activeElement = document.activeElement;
      if (activeElement instanceof HTMLElement) {
        activeElement.blur();
      }
    }
    const previousDraft = draft;
    setSending(true);
    setDraft("");
    clearComposerTyping(threadId);
    const result = await sendSharedThreadPrompt(threadId, {
      text: trimmed,
      environmentId,
    });
    setSending(false);
    if (!result.ok) {
      setDraft((current) => (current.trim() === "" ? previousDraft : current));
      toastManager.add({
        type: "error",
        title: gt`Could not send prompt`,
        description: result.error,
      });
      return;
    }
    if (result.data.mentions?.access) {
      applyThreadAccessUpdated(result.data.mentions.access);
    }
    if (result.data.mentions && result.data.mentions.uninvited.length > 0) {
      setUninvitedPrompt({
        text: trimmed,
        candidates: result.data.mentions.uninvited,
      });
    }
    onSent();
  };

  const handleAddUninvited = async (candidatesToAdd: ReadonlyArray<UninvitedMentionCandidate>) => {
    if (!uninvitedPrompt || addingUninvited || candidatesToAdd.length === 0) return;
    const addParticipantUserIds = candidatesToAdd
      .filter((candidate) => candidate.kind === "user")
      .map((candidate) => candidate.id);
    const addParticipantTeamIds = candidatesToAdd
      .filter((candidate) => candidate.kind === "team")
      .map((candidate) => candidate.id);
    setAddingUninvited(true);
    const result = await createMentions({
      targetKind: "thread",
      threadId,
      environmentId,
      targetTitle: threadTitle,
      text: uninvitedPrompt.text,
      respectThreadAccess: true,
      ...(addParticipantUserIds.length > 0 ? { addParticipantUserIds } : {}),
      ...(addParticipantTeamIds.length > 0 ? { addParticipantTeamIds } : {}),
    });
    setAddingUninvited(false);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not add teammates`,
        description: result.error,
      });
      return;
    }
    if (result.data.access) {
      applyThreadAccessUpdated(result.data.access);
    }
    const addedKeys = new Set(
      candidatesToAdd.map((candidate) => `${candidate.kind}:${candidate.id}`),
    );
    setUninvitedPrompt((current) => {
      if (!current) return null;
      const remaining = current.candidates.filter(
        (candidate) => !addedKeys.has(`${candidate.kind}:${candidate.id}`),
      );
      return remaining.length > 0 ? { ...current, candidates: remaining } : null;
    });
    toastManager.add({
      type: "success",
      title: candidatesToAdd.some((candidate) => !candidate.hasAccess)
        ? gt`Added to thread and notified`
        : gt`Added to thread`,
      data: { about: formatThreadLink({ environmentId, threadId }, threadTitle) },
    });
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void submitPrompt();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (
      event.key === "Enter" &&
      !event.shiftKey &&
      !event.altKey &&
      !event.nativeEvent.isComposing
    ) {
      event.preventDefault();
      if (!event.repeat) {
        void submitPrompt({ fromHardwareKeyboard: event.code !== "" });
      }
    }
  };

  return (
    <form
      data-shared-thread-composer="true"
      onSubmit={handleSubmit}
      className="flex flex-col gap-1.5"
    >
      {uninvitedPrompt ? (
        <UninvitedMentionsBanner
          targetKind="thread"
          candidates={uninvitedPrompt.candidates}
          busy={addingUninvited}
          canAdd
          onAddAll={(candidates) => void handleAddUninvited(candidates)}
          onAddSingle={(candidate) => void handleAddUninvited([candidate])}
          onDismiss={() => setUninvitedPrompt(null)}
        />
      ) : null}
      <div className="flex items-end gap-2">
        <div className="min-w-0 flex-1">
          <MentionTextarea
            aria-label={placeholder}
            placeholder={placeholder}
            rows={2}
            menuSide="top"
            dir={markdownProseDirection(draft)}
            value={draft}
            disabled={sending}
            onValueChange={(nextValue) => {
              setDraft(nextValue);
              if (nextValue.trim() === "") {
                clearComposerTyping(threadId);
              } else {
                reportComposerTyping(threadId);
              }
            }}
            onKeyDown={handleKeyDown}
          />
        </div>
        <Button
          type="submit"
          size="icon"
          variant="default"
          disabled={sending || reconnecting || draft.trim() === ""}
          aria-label={gt({ context: "verb, sends the message" })`Send`}
        >
          {sending ? <Spinner size="sm" /> : <ArrowUpIcon />}
        </Button>
      </div>
      {reconnecting ? (
        <p
          data-shared-thread-reconnecting-hint="true"
          className="px-1 text-2xs text-muted-foreground"
        >
          <T>Reconnecting to live session… Sending will resume once reconnected.</T>
        </p>
      ) : null}
    </form>
  );
}

function SharedThreadSuggestionComposer({
  environmentId,
  threadId,
  threadTitle,
  ownerDisplayName,
  isLive,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly threadTitle: string;
  readonly ownerDisplayName: string;
  readonly isLive: boolean;
}) {
  const gt = useGT();
  const isMobileViewport = useMediaQuery("max-sm");
  const isSoftwareKeyboardOpen = useSoftwareKeyboardOpen();
  const hasSoftwareKeyboard = useHasSoftwareKeyboard();
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [uninvitedCandidates, setUninvitedCandidates] = useState<
    ReadonlyArray<UninvitedMentionCandidate>
  >([]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears composer typing presence when unmounting or changing shared threads
  useEffect(() => {
    return () => {
      clearComposerTyping(threadId);
    };
  }, [threadId]);

  const ownerLabel = ownerDisplayName.trim() || gt`the owner`;
  const placeholder = gt`Suggest a prompt for ${{ owner: ownerLabel }}…`;

  const submitSuggestion = async (options?: { readonly fromHardwareKeyboard?: boolean }) => {
    const trimmed = draft.trim();
    if (trimmed === "" || sending) return;
    if (
      isSoftwareKeyboardOpen ||
      (hasSoftwareKeyboard && (isMobileViewport || !options?.fromHardwareKeyboard))
    ) {
      const activeElement = document.activeElement;
      if (activeElement instanceof HTMLElement) {
        activeElement.blur();
      }
    }
    const previousDraft = draft;
    setSending(true);
    setDraft("");
    clearComposerTyping(threadId);
    const result = await createThreadPromptSuggestion(threadId, {
      text: trimmed,
      environmentId,
      threadTitle,
    });
    setSending(false);
    if (!result.ok) {
      setDraft((current) => (current.trim() === "" ? previousDraft : current));
      toastManager.add({
        type: "error",
        title: gt`Could not send prompt suggestion`,
        description: result.error,
      });
      return;
    }
    applyPromptSuggestionUpdated(result.data.suggestion);
    if (result.data.mentions?.access) {
      applyThreadAccessUpdated(result.data.mentions.access);
    }
    if (result.data.mentions && result.data.mentions.uninvited.length > 0) {
      setUninvitedCandidates(result.data.mentions.uninvited);
    }
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void submitSuggestion();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (
      event.key === "Enter" &&
      !event.shiftKey &&
      !event.altKey &&
      !event.nativeEvent.isComposing
    ) {
      event.preventDefault();
      if (!event.repeat) {
        void submitSuggestion({ fromHardwareKeyboard: event.code !== "" });
      }
    }
  };

  return (
    <form
      data-shared-thread-suggestion-composer="true"
      onSubmit={handleSubmit}
      className="flex flex-col gap-1.5"
    >
      {uninvitedCandidates.length > 0 ? (
        <UninvitedMentionsBanner
          targetKind="thread"
          candidates={uninvitedCandidates}
          canAdd={false}
          onDismiss={() => setUninvitedCandidates([])}
        />
      ) : null}
      {!isLive ? (
        <div
          data-shared-thread-offline-hint="true"
          className="flex items-center gap-1.5 px-1 text-2xs text-muted-foreground"
        >
          <WifiOffIcon aria-hidden="true" className="size-3 shrink-0" />
          <span>
            <T>
              Showing last synced snapshot. You can still suggest prompts for{" "}
              <Var>{ownerLabel}</Var>.
            </T>
          </span>
        </div>
      ) : null}
      <div className="flex items-end gap-2">
        <div className="min-w-0 flex-1">
          <MentionTextarea
            aria-label={placeholder}
            placeholder={placeholder}
            rows={2}
            menuSide="top"
            dir={markdownProseDirection(draft)}
            value={draft}
            disabled={sending}
            onValueChange={(nextValue) => {
              setDraft(nextValue);
              if (nextValue.trim() === "") {
                clearComposerTyping(threadId);
              } else {
                reportComposerTyping(threadId);
              }
            }}
            onKeyDown={handleKeyDown}
          />
        </div>
        <Button
          type="submit"
          size="icon"
          variant="default"
          disabled={sending || draft.trim() === ""}
          aria-label={gt({ context: "verb, submits a prompt suggestion" })`Suggest`}
        >
          {sending ? <Spinner size="sm" /> : <ArrowUpIcon />}
        </Button>
      </div>
      <p className="px-1 text-2xs text-muted-foreground">
        <T>
          Sent as a suggestion. <Var>{ownerLabel}</Var> can edit or send it with one click.
        </T>
      </p>
    </form>
  );
}

function SharedThreadViewSession({
  environmentId,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const context = useDockyardContext();
  const access = useThreadAccess(threadId);
  const threadPeers = useThreadPeers(threadId);
  const mentions = useMentions();
  const outgoingRequest = useOutgoingAccessRequestForThread(threadId);
  const [stream, dispatch] = useReducer(
    applySharedThreadStreamAction,
    initialSharedThreadStreamState,
  );
  const sidePanels = stream.projection?.thread.sidePanels ?? EMPTY_SIDE_PANELS;
  const canMoveOffline = useAtomValue(canMoveOfflineThreadsAtom(environmentId));
  const [openSidePanelId, setOpenSidePanelId] = useState<SidePanelId | null>(null);
  const [participantsOpen, setParticipantsOpen] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [hasLeft, setHasLeft] = useState(false);
  const [requestingAccess, setRequestingAccess] = useState(false);

  const shouldConnect = shouldConnectSharedThreadSocket({
    access,
    meta: stream.meta,
    hasLeft,
  });
  const hasUnreadThreadMentions = mentions.some(
    (mention) =>
      mention.readAt === null && mention.targetKind === "thread" && mention.threadId === threadId,
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens and maintains the shared thread live WebSocket stream, stopping when private/revoked and reconnecting live when granted
  useEffect(() => {
    if (!shouldConnect) return;
    dispatch({ type: "reset" });
    return connectSharedThreadSocket(threadId, environmentId, dispatch);
  }, [environmentId, shouldConnect, threadId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers live presence so the owner and teammates see this viewer in the thread bar
  useEffect(() => {
    if (hasLeft) return;
    const token = pushActivePresence({
      workstreamId: null,
      environmentId,
      threadId,
    });
    return () => {
      popActivePresence(token);
    };
  }, [environmentId, hasLeft, threadId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads live thread access summary, pending access requests, and prompt suggestions so updates apply immediately
  useEffect(() => {
    void ensureThreadAccess(threadId);
    void loadAccessRequests();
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

  const effectiveRole = resolveEffectiveSharedThreadRole(access, stream.meta);
  const isPrivateBlocked = isSharedThreadPrivateBlocked({
    access,
    meta: stream.meta,
    terminalError: stream.terminalError,
    hasLeft,
  });
  const isNotFound = !hasLeft && stream.terminalError?.kind === "not-found";
  const isRevoked =
    !hasLeft &&
    !isPrivateBlocked &&
    !isNotFound &&
    (stream.terminalError?.kind === "revoked" || effectiveRole === "none");
  const isBlockedState = hasLeft || isPrivateBlocked || isRevoked || isNotFound;

  const ownerUserId = stream.meta?.ownerUserId ?? access?.ownerUserId ?? null;
  const ownerDisplayName = stream.meta?.ownerDisplayName ?? access?.ownerDisplayName ?? "";
  const ownerLabel = ownerDisplayName.trim() || gt`the owner`;
  const threadTitle =
    stream.projection?.thread.title.trim() || access?.title?.trim() || gt`Shared thread`;
  const forkFromMessage = useForkSharedThread({
    environmentId,
    threadId,
    title: threadTitle,
    owner: {
      userId: ownerUserId ?? ownerLabel,
      displayName: ownerLabel,
      avatarUrl: context?.members.find((member) => member.userId === ownerUserId)?.avatarUrl,
    },
    stream,
  });
  const machineLabel = stream.meta?.machineLabel?.trim() || null;
  const subtitle =
    ownerDisplayName.trim() !== "" && machineLabel !== null
      ? `${ownerDisplayName.trim()} · ${machineLabel}`
      : ownerDisplayName.trim() || machineLabel;

  const collaboratorTeamIdSet = new Set(access?.collaboratorTeamIds ?? []);
  const collaboratorTeams = (context?.teams ?? []).filter((team) =>
    collaboratorTeamIdSet.has(team.teamId),
  );
  const isOwner = effectiveRole === "owner";
  const canLeave =
    !isOwner &&
    !hasLeft &&
    context !== null &&
    (access?.collaboratorUserIds ?? []).includes(context.user.userId);

  const handleLeaveThread = async () => {
    if (!canLeave || !context || leaving) return;
    setParticipantsOpen(false);
    setLeaving(true);
    const result = await updateThreadAccess(threadId, {
      removeCollaboratorUserIds: [context.user.userId],
    });
    setLeaving(false);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not leave thread`,
        description: result.error,
        data: { about: formatThreadLink({ environmentId, threadId }, threadTitle) },
      });
      return;
    }
    setHasLeft(true);
    applyThreadAccessUpdated(result.data.access);
    toastManager.add({
      type: "info",
      title: gt`Left thread`,
      data: { about: formatThreadLink({ environmentId, threadId }, threadTitle) },
    });
  };

  const handleRequestAccess = async (requestedRole: ThreadAccessRequestedRole) => {
    if (requestingAccess || outgoingRequest !== null) return;
    setRequestingAccess(true);
    const result = await requestThreadAccess(threadId, {
      environmentId,
      requestedRole,
    });
    setRequestingAccess(false);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not request access`,
        description: result.error,
      });
      return;
    }
    applyAccessRequestUpdated(result.data.request);
    toastManager.add({
      type: "success",
      title: gt`Access requested`,
    });
  };

  const handleSendOwnerSuggestion = async (
    text: string,
    scrollToEnd: () => void,
  ): Promise<boolean> => {
    if (!isOwner || stream.connectionStatus !== "connected") {
      return false;
    }
    const result = await sendSharedThreadPrompt(threadId, {
      text,
      environmentId,
    });
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not send prompt`,
        description: result.error,
      });
      return false;
    }
    if (result.data.mentions?.access) {
      applyThreadAccessUpdated(result.data.mentions.access);
    }
    scrollToEnd();
    return true;
  };

  const participants = collectSharedThreadParticipants({
    context,
    threadId,
    ownerUserId,
    ownerDisplayName: ownerDisplayName.trim() || null,
    messages: stream.projection?.messages ?? EMPTY_MESSAGES,
    peers: threadPeers,
    collaboratorUserIds: access?.collaboratorUserIds ?? [],
  });

  const canSuggest = effectiveRole === "collaborate";
  const queuedMessages = (() => {
    const projection = stream.projection;
    if (!projection) return [];
    const queuedRunIds = new Set(
      projection.runs.filter((run) => run.status === "queued").map((run) => run.id),
    );
    if (queuedRunIds.size === 0) return [];
    const currentUserId = context?.user.userId ?? null;
    return projection.messages
      .filter(
        (message) =>
          message.role === "user" && message.runId !== null && queuedRunIds.has(message.runId),
      )
      .map((message) => {
        const presentation = resolveUserMessagePresentation(message, { currentUserId });
        return {
          id: message.id,
          text: presentation.text,
          authorName: presentation.author?.displayName ?? ownerLabel,
          avatarUrl: presentation.author?.avatarUrl ?? null,
        };
      });
  })();

  return (
    <div
      data-shared-thread-view="true"
      className="flex h-full min-h-0 flex-1 flex-col bg-background text-foreground"
    >
      <header
        className={cn(
          "@container/shared-thread-header flex min-h-[var(--workspace-topbar-height)] shrink-0 items-center justify-between gap-2 border-b border-border/70 py-2 pl-(--workspace-gutter-start) pr-(--workspace-gutter-end) sm:gap-3",
          COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS,
        )}
      >
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <h1
              className="min-w-0 max-w-full truncate text-sm font-medium text-foreground"
              dir={textDirection(threadTitle)}
            >
              {threadTitle}
            </h1>
            {!isBlockedState ? (
              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                {stream.meta?.live && stream.connectionStatus === "connected" ? (
                  <Badge variant="success" size="sm">
                    <span aria-hidden className="size-1.5 rounded-full bg-success" />
                    <T context="live shared thread connection status">Live</T>
                  </Badge>
                ) : stream.connectionStatus === "reconnecting" ? (
                  <Badge variant="warning" size="sm">
                    <T>Reconnecting…</T>
                  </Badge>
                ) : stream.meta && !stream.meta.live ? (
                  <Badge variant="secondary" size="sm">
                    <T>Offline snapshot</T>
                  </Badge>
                ) : null}
                {effectiveRole === "owner" ? (
                  <Badge variant="outline" size="sm">
                    <T>Owner</T>
                  </Badge>
                ) : effectiveRole === "collaborate" ? (
                  <Badge variant="info" size="sm">
                    <T>Can suggest</T>
                  </Badge>
                ) : effectiveRole === "view" ? (
                  <Badge variant="outline" size="sm">
                    <T>View only</T>
                  </Badge>
                ) : null}
                <ThreadWorkstreamChip linkedWorkstreams={access?.linkedWorkstreams} />
              </div>
            ) : null}
          </div>
          {subtitle && !isBlockedState ? (
            <p className="truncate text-xs text-muted-foreground">{subtitle}</p>
          ) : null}
        </div>
        {!isBlockedState ? (
          <div className="flex shrink-0 items-center gap-1 sm:gap-1.5">
            <SharedThreadSidePanelMenu panels={sidePanels} onOpen={setOpenSidePanelId} />
            <span className="hidden @[34rem]/shared-thread-header:inline-flex">
              <PeerAvatarStack peers={threadPeers} size="sm" />
            </span>
            <SharedThreadParticipantsPopover
              open={participantsOpen}
              onOpenChange={setParticipantsOpen}
              participants={participants}
              collaboratorTeams={collaboratorTeams}
              canLeave={canLeave}
              leaving={leaving}
              onLeave={() => void handleLeaveThread()}
            />
            {isOwner && context ? (
              <ThreadAccessSharePopover
                context={context}
                environmentId={environmentId}
                threadId={threadId}
                threadTitle={stream.projection?.thread.title ?? access?.title ?? null}
                access={access}
              />
            ) : null}
          </div>
        ) : null}
      </header>

      {hasLeft ? (
        <Empty className="flex-1" data-shared-thread-left="true">
          <EmptyMedia variant="icon">
            <LogOutIcon />
          </EmptyMedia>
          <EmptyHeader>
            <EmptyTitle>
              <T>You left this thread</T>
            </EmptyTitle>
            <EmptyDescription>
              <T>You are no longer a participant on this thread.</T>
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button render={<Link to="/" />} size="sm">
              <T>Back to home</T>
            </Button>
          </EmptyContent>
        </Empty>
      ) : isPrivateBlocked ? (
        <Empty className="flex-1" data-shared-thread-private="true">
          <EmptyMedia variant="icon">
            <LockIcon />
          </EmptyMedia>
          <EmptyHeader>
            <EmptyTitle>
              <T>Private thread</T>
            </EmptyTitle>
            <EmptyDescription>
              <T>
                You don&apos;t have access to this thread yet. Request access from the thread owner
                to view and suggest prompts.
              </T>
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <div className="flex items-center gap-2">
              {outgoingRequest !== null ? (
                <Button size="sm" disabled>
                  <T>Access requested</T>
                </Button>
              ) : (
                <Button
                  size="sm"
                  disabled={requestingAccess}
                  onClick={() => void handleRequestAccess("collaborate")}
                >
                  {requestingAccess ? <Spinner size="xs" /> : null}
                  <T>Request access</T>
                </Button>
              )}
              <Button render={<Link to="/" />} size="sm" variant="outline">
                <T>Back to home</T>
              </Button>
            </div>
          </EmptyContent>
        </Empty>
      ) : isRevoked || isNotFound ? (
        <Empty className="flex-1">
          <EmptyMedia variant="icon">
            <LockIcon />
          </EmptyMedia>
          <EmptyHeader>
            <EmptyTitle>{isNotFound ? <T>Thread not found</T> : <T>Access revoked</T>}</EmptyTitle>
            <EmptyDescription>
              {stream.terminalError?.reason ? (
                stream.terminalError.reason
              ) : isNotFound ? (
                <T>This shared thread does not exist or is no longer available.</T>
              ) : (
                <T>You no longer have access to this shared thread.</T>
              )}
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button render={<Link to="/" />} size="sm">
              <T>Back to home</T>
            </Button>
          </EmptyContent>
        </Empty>
      ) : stream.projection === null ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-sm text-muted-foreground">
          <Spinner size="md" tone="muted" />
          <p>
            <T>Connecting to shared thread…</T>
          </p>
          {stream.lastError ? (
            <p role="alert" className="max-w-sm text-xs text-destructive">
              {stream.lastError}
            </p>
          ) : null}
        </div>
      ) : (
        <div className="relative flex min-h-0 flex-1">
          <div className="flex min-w-0 flex-1 flex-col">
            <OwnerMessageAuthorContext value={ownerDisplayName.trim() || undefined}>
              <ReadOnlyThreadTimeline
                // No ":" so the timeline finds no local environment thread behind the key.
                threadKey={`shared-${environmentId}-${threadId}`}
                projection={stream.projection}
                historyControls={undefined}
                turnItemSource={NOOP_TURN_ITEM_SOURCE}
                attachmentUrls={noAttachmentUrls}
                onImageExpand={ignore}
                onFileOpen={ignore}
                renderHtmlRender={renderNoHtmlRender}
                onForkFromMessage={forkFromMessage}
              >
                {({ scrollToEnd }) => (
                  <div className="chat-content-lane shrink-0 px-4 pt-2 pb-4">
                    {queuedMessages.length > 0 ? (
                      <div
                        data-shared-thread-queued="true"
                        className="mb-2 flex flex-col gap-1.5 rounded-lg border border-border/70 bg-muted/35 px-3 py-2"
                      >
                        {queuedMessages.map((queued) => (
                          <div key={queued.id} className="flex items-start gap-2 text-xs">
                            <DockyardMemberAvatar
                              displayName={queued.authorName}
                              avatarUrl={queued.avatarUrl}
                              size="xs"
                              tone="info"
                            />
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1.5">
                                <span className="truncate font-medium text-foreground">
                                  {queued.authorName}
                                </span>
                                <Badge variant="secondary" size="sm">
                                  <T>Queued</T>
                                </Badge>
                              </div>
                              <RichText
                                text={queued.text}
                                typed
                                className="mt-0.5 line-clamp-2 text-xs text-muted-foreground"
                              />
                            </div>
                          </div>
                        ))}
                      </div>
                    ) : null}
                    <ThreadTypingIndicator threadId={threadId} />
                    {stream.lastError ? (
                      <p role="alert" className="mb-2 px-1 text-xs text-destructive">
                        {stream.lastError}
                      </p>
                    ) : null}
                    {isOwner ? (
                      <>
                        <div className="mb-2 empty:hidden">
                          <ThreadPromptSuggestionsTray
                            threadId={threadId}
                            isOwner
                            disabledSend={stream.connectionStatus !== "connected"}
                            onSendSuggestion={(text) =>
                              handleSendOwnerSuggestion(text, scrollToEnd)
                            }
                          />
                        </div>
                        {stream.waitingPrompts.length > 0 ? (
                          <div
                            data-shared-thread-waiting="true"
                            className="mb-2 flex flex-col gap-1.5 rounded-lg border border-border/70 bg-muted/35 px-3 py-2"
                          >
                            {stream.waitingPrompts.map((prompt) => (
                              <WaitingPromptRow
                                key={prompt.id}
                                environmentId={environmentId}
                                threadId={threadId}
                                prompt={prompt}
                              />
                            ))}
                          </div>
                        ) : null}
                        {stream.meta?.live ? null : (
                          <div
                            data-shared-thread-offline="true"
                            className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/40 px-3.5 py-2.5 text-xs text-muted-foreground"
                          >
                            <div className="flex min-w-0 items-center gap-2">
                              <WifiOffIcon aria-hidden className="size-3.5 shrink-0" />
                              <span>
                                <T>
                                  Your machine is offline, so this is the thread as last synced.
                                  Prompts you send now wait up to 24 hours for it.
                                </T>
                              </span>
                            </div>
                            {canMoveOffline ? (
                              <Button
                                size="xs"
                                variant="outline"
                                onClick={() =>
                                  openThreadHandoffDialog(scopeThreadRef(environmentId, threadId))
                                }
                              >
                                <MonitorUpIcon className="size-3" />
                                <T>Move to another machine…</T>
                              </Button>
                            ) : null}
                          </div>
                        )}
                        <SharedThreadOwnerComposer
                          environmentId={environmentId}
                          threadId={threadId}
                          threadTitle={threadTitle}
                          reconnecting={stream.connectionStatus !== "connected"}
                          onSent={scrollToEnd}
                        />
                      </>
                    ) : canSuggest ? (
                      <>
                        <div className="mb-2 empty:hidden">
                          <ThreadPromptSuggestionsTray
                            threadId={threadId}
                            isOwner={false}
                            ownerLabel={ownerLabel}
                          />
                        </div>
                        <SharedThreadSuggestionComposer
                          environmentId={environmentId}
                          threadId={threadId}
                          threadTitle={threadTitle}
                          ownerDisplayName={ownerDisplayName}
                          isLive={Boolean(stream.meta?.live)}
                        />
                      </>
                    ) : effectiveRole === "view" ? (
                      <div
                        data-shared-thread-readonly="true"
                        className="flex items-center justify-between gap-3 rounded-lg border border-border/70 bg-muted/40 px-3.5 py-2.5 text-xs text-muted-foreground"
                      >
                        <div className="flex min-w-0 items-center gap-2">
                          <EyeIcon aria-hidden className="size-3.5 shrink-0" />
                          <span>
                            <T>
                              View-only access: ask <Var>{ownerLabel}</Var> to allow prompt
                              suggestions on this thread.
                            </T>
                          </span>
                        </div>
                        {outgoingRequest !== null ? (
                          <Button size="xs" variant="outline" disabled>
                            <T>Access requested</T>
                          </Button>
                        ) : (
                          <Button
                            size="xs"
                            variant="outline"
                            disabled={requestingAccess}
                            onClick={() => void handleRequestAccess("collaborate")}
                          >
                            {requestingAccess ? <Spinner size="xs" /> : null}
                            <T>Request suggest access</T>
                          </Button>
                        )}
                      </div>
                    ) : null}
                  </div>
                )}
              </ReadOnlyThreadTimeline>
            </OwnerMessageAuthorContext>
          </div>
          {openSidePanelId === null ? null : (
            <SharedThreadSidePanel
              key={openSidePanelId}
              threadRef={{ environmentId, threadId }}
              threadTitle={threadTitle}
              panel={sidePanels.find((panel) => panel.id === openSidePanelId)}
              pageUrl={
                stream.sidePanelPages.find(({ panelId }) => panelId === openSidePanelId)?.url
              }
              onClose={() => setOpenSidePanelId(null)}
            />
          )}
        </div>
      )}
    </div>
  );
}

export function SharedThreadView({
  environmentId,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  return (
    <SharedThreadViewSession
      key={`${environmentId}:${threadId}`}
      environmentId={environmentId}
      threadId={threadId}
    />
  );
}
