import { isTaskBlocked } from "@t3tools/contracts/workstreams";
import { useNavigate } from "@tanstack/react-router";
import { part, plural, T, useGT, useMessages } from "gt-react";
import {
  AtSignIcon,
  BellRingIcon,
  CheckCheckIcon,
  CircleAlertIcon,
  LayersIcon,
  LockOpenIcon,
  MessageSquareIcon,
  MessageSquarePlusIcon,
  PlayIcon,
  XIcon,
} from "lucide-react";
import { useState } from "react";
import { cn } from "~/lib/utils";
import { formatRelativeElapsed } from "@t3tools/client-runtime/relative-time";
import { DockyardMemberAvatar } from "../DockyardMemberAvatar";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../../ui/popover";
import { Spinner } from "../../ui/spinner";
import { toastManager } from "../../ui/toast";
import {
  markMentionsRead,
  resolveThreadPromptSuggestion,
  respondAccessRequest,
  type OrgMentionNotification,
  type OrgPickupableTask,
  type OrgThreadAccessRequest,
  type OrgThreadPromptSuggestion,
} from "./multiplayerApi";
import {
  applyAccessRequestUpdated,
  applyMentionsRead,
  applyPromptSuggestionUpdated,
  applyThreadAccessUpdated,
  loadAccessRequests,
  loadMentions,
  loadOrgTasks,
  loadPromptSuggestions,
  useIncomingAccessRequests,
  useIncomingPromptSuggestions,
  useMentions,
  useOrgPickupTasks,
  useUnreadMentionCount,
} from "./multiplayerLiveStore";
import { RichMentionText } from "./RichMentionText";
import { useBeginWorkstreamTask } from "./taskExecution";
import { TaskProvenanceBadge } from "./TaskProvenanceDetails";
import { WorkstreamAvatar } from "./WorkstreamAvatar";

type InboxTab = "unread" | "all";

export function MentionsInboxButton({ onNavigate }: { readonly onNavigate?: () => void }) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const mentions = useMentions();
  const unreadCount = useUnreadMentionCount();
  const incomingRequests = useIncomingAccessRequests();
  const incomingPromptSuggestions = useIncomingPromptSuggestions();
  const pickupTasks = useOrgPickupTasks();
  const { beginTask, beginningTaskKey, isBeginningAny } = useBeginWorkstreamTask();
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<InboxTab>("unread");
  const [markingAll, setMarkingAll] = useState(false);
  const [respondingRequestId, setRespondingRequestId] = useState<string | null>(null);
  const [dismissingSuggestionId, setDismissingSuggestionId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const dueTasks = pickupTasks.filter(
    (task) =>
      task.item.status !== "done" &&
      !isTaskBlocked(task.item) &&
      task.item.schedule?.state === "ready",
  );
  const totalUnreadBadgeCount =
    unreadCount + incomingRequests.length + incomingPromptSuggestions.length + dueTasks.length;
  const unreadMentions = mentions.filter((mention) => mention.readAt === null);
  const visibleMentions = tab === "unread" ? unreadMentions : mentions;

  const handleOpenChange = (nextOpen: boolean) => {
    setOpen(nextOpen);
    if (nextOpen) {
      setNowMs(Date.now());
      if (unreadCount === 0 && mentions.length > 0) {
        setTab("all");
      } else if (unreadCount > 0) {
        setTab("unread");
      }
      void loadMentions();
      void loadAccessRequests();
      void loadPromptSuggestions();
      void loadOrgTasks();
    }
  };

  const handleOpenDueTaskWorkstream = (task: OrgPickupableTask) => {
    setOpen(false);
    onNavigate?.();
    void navigate({
      to: "/workstreams/$workstreamId",
      params: { workstreamId: task.workstreamId },
    });
  };

  const handleRespondAccessRequest = async (
    request: OrgThreadAccessRequest,
    decision: "approve" | "decline",
  ) => {
    if (respondingRequestId !== null) return;
    setRespondingRequestId(request.id);
    const result = await respondAccessRequest(request.id, { decision });
    setRespondingRequestId(null);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title:
          decision === "approve"
            ? gt`Could not approve access request`
            : gt`Could not decline access request`,
        description: result.error,
      });
      return;
    }
    applyAccessRequestUpdated(result.data.request);
    if (result.data.access) {
      applyThreadAccessUpdated(result.data.access);
    }
    toastManager.add({
      type: decision === "approve" ? "success" : "info",
      title:
        decision === "approve"
          ? gt`Approved access for ${{ name: request.requesterDisplayName }}`
          : gt`Declined access request`,
    });
  };

  const handleDismissPromptSuggestion = async (suggestion: OrgThreadPromptSuggestion) => {
    if (dismissingSuggestionId !== null) return;
    setDismissingSuggestionId(suggestion.id);
    const result = await resolveThreadPromptSuggestion(suggestion.threadId, suggestion.id, {
      action: "dismissed",
    });
    setDismissingSuggestionId(null);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not dismiss suggestion`,
        description: result.error,
      });
      return;
    }
    applyPromptSuggestionUpdated(result.data.suggestion);
  };

  const handleOpenPromptSuggestion = (suggestion: OrgThreadPromptSuggestion) => {
    if (!suggestion.environmentId) return;
    setOpen(false);
    onNavigate?.();
    void navigate({
      to: "/$environmentId/$threadId",
      params: {
        environmentId: suggestion.environmentId,
        threadId: suggestion.threadId,
      },
    });
  };

  const handleMarkAllRead = async () => {
    if (markingAll || unreadCount === 0) return;
    setMarkingAll(true);
    applyMentionsRead({ all: true, unreadCount: 0 });
    const result = await markMentionsRead({ all: true });
    setMarkingAll(false);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not mark mentions as read`,
        description: result.error,
      });
      void loadMentions({ force: true });
      return;
    }
    applyMentionsRead({ all: true, unreadCount: result.data.unreadCount });
  };

  const handleOpenMention = (mention: OrgMentionNotification) => {
    if (mention.readAt === null) {
      applyMentionsRead({ mentionId: mention.id });
      void markMentionsRead({ mentionId: mention.id }).then((result) => {
        if (result.ok) {
          applyMentionsRead({ mentionId: mention.id, unreadCount: result.data.unreadCount });
        }
      });
    }
    setOpen(false);
    onNavigate?.();
    if (mention.targetKind === "workstream" && mention.workstreamId) {
      void navigate({
        to: "/workstreams/$workstreamId",
        params: { workstreamId: mention.workstreamId },
      });
      return;
    }
    if (mention.targetKind === "thread" && mention.environmentId && mention.threadId) {
      void navigate({
        to: "/$environmentId/$threadId",
        params: {
          environmentId: mention.environmentId,
          threadId: mention.threadId,
        },
      });
    }
  };

  const triggerAriaLabel =
    totalUnreadBadgeCount > 0
      ? gt`Mentions inbox (${plural(
          { count: totalUnreadBadgeCount },
          {
            one: part`${{ count: totalUnreadBadgeCount }} unread`,
            other: part`${{ count: totalUnreadBadgeCount }} unread`,
          },
        )})`
      : gt`Mentions inbox`;

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <span className="relative inline-flex shrink-0">
        <PopoverTrigger
          render={
            <Button
              size="icon-micro"
              variant="ghost-muted"
              data-mentions-inbox-trigger="true"
              aria-label={triggerAriaLabel}
            >
              <AtSignIcon />
            </Button>
          }
        />
        {totalUnreadBadgeCount > 0 ? (
          <span
            aria-hidden="true"
            data-mentions-unread-badge="true"
            className="pointer-events-none absolute -top-1.5 -right-1.5 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-primary px-1 text-3xs leading-none font-semibold text-primary-foreground ring-1 ring-sidebar tabular-nums"
          >
            {totalUnreadBadgeCount > 99 ? "99+" : totalUnreadBadgeCount}
          </span>
        ) : null}
      </span>
      <PopoverPopup align="start" width="lg" padding="compact" data-mentions-inbox-popover="true">
        <div className="flex flex-col gap-2">
          {dueTasks.length > 0 ? (
            <div
              data-due-tasks-section="true"
              className="flex flex-col gap-1.5 border-b border-border pb-2"
            >
              <div className="flex items-center gap-1.5 px-1">
                <BellRingIcon aria-hidden="true" className="size-3.5 text-warning-foreground" />
                <span className="text-xs font-semibold text-foreground">
                  <T>Due tasks</T>
                </span>
                <Badge variant="warning" size="sm">
                  {dueTasks.length}
                </Badge>
              </div>
              <div className="flex max-h-44 flex-col gap-1 overflow-y-auto">
                {dueTasks.map((task) => {
                  const key = `${task.workstreamId}:${task.item.id}`;
                  const isBeginning = beginningTaskKey === key;
                  return (
                    <div
                      key={key}
                      data-due-task-row={task.item.id}
                      className="flex flex-col gap-1.5 rounded-md border border-warning/35 bg-warning/8 px-2 py-2 text-xs"
                    >
                      <button
                        type="button"
                        onClick={() => handleOpenDueTaskWorkstream(task)}
                        className="flex min-w-0 flex-col gap-0.5 text-left hover:underline"
                      >
                        <span className="truncate font-medium text-foreground">
                          {task.item.title}
                        </span>
                        <span className="inline-flex items-center gap-1 text-2xs text-muted-foreground">
                          <WorkstreamAvatar
                            workstreamId={task.workstreamId}
                            size={12}
                            className="size-3"
                          />
                          <span className="truncate">{task.workstreamTitle}</span>
                        </span>
                      </button>
                      {task.item.provenance ? (
                        <TaskProvenanceBadge provenance={task.item.provenance} />
                      ) : null}
                      <div className="flex items-center justify-between gap-2">
                        {task.failingCheckCount > 0 ? (
                          <Badge variant="error" size="sm">
                            <CircleAlertIcon />
                            {gt`${plural(
                              { count: task.failingCheckCount },
                              {
                                one: part`${{ count: task.failingCheckCount }} failing check`,
                                other: part`${{ count: task.failingCheckCount }} failing checks`,
                              },
                            )}`}
                          </Badge>
                        ) : (
                          <span />
                        )}
                        <div className="flex shrink-0 items-center gap-1">
                          <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            onClick={() => handleOpenDueTaskWorkstream(task)}
                          >
                            <T context="verb, opens a workstream">Open</T>
                          </Button>
                          <Button
                            type="button"
                            size="xs"
                            variant="default"
                            disabled={isBeginningAny}
                            aria-busy={isBeginning}
                            onClick={() =>
                              void beginTask(task, {
                                onStarted: () => {
                                  setOpen(false);
                                  onNavigate?.();
                                },
                              })
                            }
                          >
                            {isBeginning ? <Spinner size="xs" /> : <PlayIcon />}
                            <T>Begin</T>
                          </Button>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          ) : null}

          {incomingRequests.length > 0 ? (
            <div
              data-access-requests-section="true"
              className="flex flex-col gap-1.5 border-b border-border pb-2"
            >
              <div className="flex items-center gap-1.5 px-1">
                <LockOpenIcon aria-hidden="true" className="size-3.5 text-muted-foreground" />
                <span className="text-xs font-semibold text-foreground">
                  <T>Access requests</T>
                </span>
                <Badge variant="default" size="sm">
                  {incomingRequests.length}
                </Badge>
              </div>
              <div className="flex max-h-40 flex-col gap-1 overflow-y-auto">
                {incomingRequests.map((request) => {
                  const busy = respondingRequestId === request.id;
                  const threadTitle = request.threadTitle.trim() || gt`Shared thread`;
                  const relativeTime = formatRelativeElapsed(
                    Math.max(0, nowMs - request.createdAt),
                    m,
                  ).label;
                  return (
                    <div
                      key={request.id}
                      data-access-request-row={request.id}
                      className="flex flex-col gap-2 rounded-md border border-border/70 bg-muted/25 px-2 py-2 text-xs"
                    >
                      <div className="flex items-start gap-2">
                        <DockyardMemberAvatar
                          displayName={request.requesterDisplayName}
                          avatarUrl={request.requesterAvatarUrl}
                          size="sm"
                          tone="info"
                        />
                        <div className="min-w-0 flex-1 space-y-0.5">
                          <div className="flex items-center justify-between gap-2">
                            <span className="truncate font-medium text-foreground">
                              {request.requesterDisplayName}
                            </span>
                            <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">
                              {relativeTime}
                            </span>
                          </div>
                          <div className="flex items-center gap-1.5 text-2xs text-muted-foreground">
                            <MessageSquareIcon aria-hidden="true" className="size-3 shrink-0" />
                            <span className="min-w-0 flex-1 truncate">{threadTitle}</span>
                            <Badge variant="outline" size="sm">
                              {request.requestedRole === "collaborate" ? (
                                <T>Can suggest</T>
                              ) : (
                                <T>View</T>
                              )}
                            </Badge>
                          </div>
                        </div>
                      </div>
                      <div className="flex items-center justify-end gap-1.5">
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          disabled={respondingRequestId !== null}
                          onClick={() => void handleRespondAccessRequest(request, "decline")}
                        >
                          <T>Decline</T>
                        </Button>
                        <Button
                          type="button"
                          size="xs"
                          variant="default"
                          disabled={respondingRequestId !== null}
                          aria-busy={busy}
                          onClick={() => void handleRespondAccessRequest(request, "approve")}
                        >
                          <T>Approve</T>
                        </Button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          ) : null}

          {incomingPromptSuggestions.length > 0 ? (
            <div
              data-prompt-suggestions-section="true"
              className="flex flex-col gap-1.5 border-b border-border pb-2"
            >
              <div className="flex items-center gap-1.5 px-1">
                <MessageSquarePlusIcon
                  aria-hidden="true"
                  className="size-3.5 text-muted-foreground"
                />
                <span className="text-xs font-semibold text-foreground">
                  <T>Prompt suggestions</T>
                </span>
                <Badge variant="default" size="sm">
                  {incomingPromptSuggestions.length}
                </Badge>
              </div>
              <div className="flex max-h-40 flex-col gap-1 overflow-y-auto">
                {incomingPromptSuggestions.map((suggestion) => {
                  const busy = dismissingSuggestionId === suggestion.id;
                  const threadTitle = suggestion.threadTitle.trim() || gt`Shared thread`;
                  const relativeTime = formatRelativeElapsed(
                    Math.max(0, nowMs - suggestion.createdAt),
                    m,
                  ).label;
                  const canNavigate = Boolean(suggestion.environmentId);
                  return (
                    <div
                      key={suggestion.id}
                      data-prompt-suggestion-row={suggestion.id}
                      className="flex items-start gap-1.5 rounded-md border border-border/70 bg-primary/5 px-2 py-2 text-xs transition-colors hover:bg-accent/60"
                    >
                      <button
                        type="button"
                        disabled={!canNavigate}
                        onClick={() => handleOpenPromptSuggestion(suggestion)}
                        className="flex min-w-0 flex-1 cursor-pointer items-start gap-2 text-left disabled:cursor-default"
                      >
                        <DockyardMemberAvatar
                          displayName={suggestion.authorDisplayName}
                          avatarUrl={suggestion.authorAvatarUrl}
                          size="sm"
                          tone="info"
                        />
                        <div className="min-w-0 flex-1 space-y-0.5">
                          <div className="flex items-center justify-between gap-2">
                            <span className="truncate font-medium text-foreground">
                              {suggestion.authorDisplayName}
                            </span>
                            <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">
                              {relativeTime}
                            </span>
                          </div>
                          <div className="flex items-center gap-1 text-2xs text-muted-foreground">
                            <MessageSquareIcon aria-hidden="true" className="size-3 shrink-0" />
                            <span className="truncate">{threadTitle}</span>
                          </div>
                          <p className="line-clamp-2 text-xs text-foreground/90">
                            <RichMentionText text={suggestion.text} />
                          </p>
                        </div>
                      </button>
                      <Button
                        type="button"
                        size="icon-xs"
                        variant="ghost-muted"
                        disabled={dismissingSuggestionId !== null}
                        aria-busy={busy}
                        aria-label={gt`Dismiss suggestion`}
                        onClick={() => void handleDismissPromptSuggestion(suggestion)}
                      >
                        <XIcon />
                      </Button>
                    </div>
                  );
                })}
              </div>
            </div>
          ) : null}

          <div className="flex items-center justify-between gap-2 px-1">
            <div className="flex items-center gap-1.5">
              <AtSignIcon aria-hidden="true" className="size-3.5 text-muted-foreground" />
              <span className="text-xs font-semibold text-foreground">
                <T>Mentions</T>
              </span>
              {unreadCount > 0 ? (
                <Badge variant="default" size="sm">
                  {unreadCount}
                </Badge>
              ) : null}
            </div>
            <Button
              type="button"
              size="xs"
              variant="ghost-muted"
              disabled={markingAll || unreadCount === 0}
              onClick={() => void handleMarkAllRead()}
            >
              <CheckCheckIcon />
              <T>Mark all read</T>
            </Button>
          </div>

          <div
            role="tablist"
            aria-label={gt`Filter mentions`}
            className="flex items-center gap-1 border-b border-border pb-1.5"
          >
            <button
              type="button"
              role="tab"
              aria-selected={tab === "unread"}
              onClick={() => setTab("unread")}
              className={cn(
                "inline-flex cursor-pointer items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium transition-colors",
                tab === "unread"
                  ? "bg-secondary text-foreground"
                  : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
              )}
            >
              <span>
                <T>Unread</T>
              </span>
              {unreadMentions.length > 0 ? (
                <Badge variant={tab === "unread" ? "outline" : "secondary"} size="sm">
                  {unreadMentions.length}
                </Badge>
              ) : null}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "all"}
              onClick={() => setTab("all")}
              className={cn(
                "inline-flex cursor-pointer items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium transition-colors",
                tab === "all"
                  ? "bg-secondary text-foreground"
                  : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
              )}
            >
              <span>
                <T>All</T>
              </span>
              {mentions.length > 0 ? (
                <Badge variant={tab === "all" ? "outline" : "secondary"} size="sm">
                  {mentions.length}
                </Badge>
              ) : null}
            </button>
          </div>

          {visibleMentions.length === 0 ? (
            <p className="px-2 py-6 text-center text-xs text-muted-foreground">
              {tab === "unread" ? (
                <T>You&apos;re all caught up.</T>
              ) : (
                <T>No mentions yet. Tag teammates with @ in threads or workstreams.</T>
              )}
            </p>
          ) : (
            <div className="flex max-h-64 flex-col gap-1 overflow-y-auto">
              {visibleMentions.map((mention) => {
                const unread = mention.readAt === null;
                const relativeTime = formatRelativeElapsed(
                  Math.max(0, nowMs - mention.createdAt),
                  m,
                ).label;
                const targetTitle =
                  mention.targetTitle.trim() ||
                  (mention.targetKind === "workstream" ? gt`Workstream` : gt`Thread`);
                return (
                  <button
                    key={mention.id}
                    type="button"
                    onClick={() => handleOpenMention(mention)}
                    className={cn(
                      "flex w-full cursor-pointer items-start gap-2.5 rounded-md px-2 py-2 text-left text-xs transition-colors hover:bg-accent/60",
                      unread && "bg-primary/5",
                    )}
                  >
                    <div className="relative mt-0.5 shrink-0">
                      <DockyardMemberAvatar
                        displayName={mention.actorDisplayName}
                        avatarUrl={mention.actorAvatarUrl}
                        size="sm"
                        tone="info"
                      />
                      {unread ? (
                        <span
                          aria-hidden="true"
                          className="absolute -top-0.5 -right-0.5 size-2 rounded-full bg-primary ring-1 ring-popover"
                        />
                      ) : null}
                    </div>
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate font-medium text-foreground">
                          {mention.actorDisplayName}
                        </span>
                        <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">
                          {relativeTime}
                        </span>
                      </div>
                      <div className="flex items-center gap-1 text-2xs text-muted-foreground">
                        {mention.targetKind === "workstream" ? (
                          mention.workstreamId ? (
                            <WorkstreamAvatar
                              workstreamId={mention.workstreamId}
                              size={12}
                              className="size-3"
                            />
                          ) : (
                            <LayersIcon aria-hidden="true" className="size-3 shrink-0" />
                          )
                        ) : (
                          <MessageSquareIcon aria-hidden="true" className="size-3 shrink-0" />
                        )}
                        <span className="truncate">{targetTitle}</span>
                      </div>
                      {mention.snippet ? (
                        <p className="line-clamp-2 text-xs text-foreground/90">
                          <RichMentionText text={mention.snippet} />
                        </p>
                      ) : null}
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </PopoverPopup>
    </Popover>
  );
}
