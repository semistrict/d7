import { useNavigate } from "@tanstack/react-router";
import { part, plural, T, useGT, useMessages } from "gt-react";
import { AtSignIcon, CheckCheckIcon, LayersIcon, MessageSquareIcon } from "lucide-react";
import { useState } from "react";
import { cn } from "~/lib/utils";
import { formatRelativeElapsed } from "~/timestampFormat";
import { DockyardMemberAvatar } from "../DockyardMemberAvatar";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../../ui/popover";
import { toastManager } from "../../ui/toast";
import { markMentionsRead, type OrgMentionNotification } from "./multiplayerApi";
import {
  applyMentionsRead,
  loadMentions,
  useMentions,
  useUnreadMentionCount,
} from "./multiplayerLiveStore";
import { RichMentionText } from "./RichMentionText";

type InboxTab = "unread" | "all";

export function MentionsInboxButton({ onNavigate }: { readonly onNavigate?: () => void }) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const mentions = useMentions();
  const unreadCount = useUnreadMentionCount();
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<InboxTab>("unread");
  const [markingAll, setMarkingAll] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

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
    }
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
    unreadCount > 0
      ? gt`Mentions inbox (${plural(
          { count: unreadCount },
          {
            one: part`${{ count: unreadCount }} unread`,
            other: part`${{ count: unreadCount }} unread`,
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
        {unreadCount > 0 ? (
          <span
            aria-hidden="true"
            data-mentions-unread-badge="true"
            className="pointer-events-none absolute -top-1 -right-1 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-primary px-1 text-3xs leading-none font-semibold text-primary-foreground tabular-nums"
          >
            {unreadCount > 99 ? "99+" : unreadCount}
          </span>
        ) : null}
      </span>
      <PopoverPopup align="start" width="lg" padding="compact" data-mentions-inbox-popover="true">
        <div className="flex flex-col gap-2">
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
                <Badge variant="secondary" size="sm">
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
                <Badge variant="secondary" size="sm">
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
            <div className="flex max-h-80 flex-col gap-1 overflow-y-auto">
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
                          <LayersIcon aria-hidden="true" className="size-3 shrink-0" />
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
