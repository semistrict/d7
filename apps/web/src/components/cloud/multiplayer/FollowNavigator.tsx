import {
  formatWorkstreamMarkdownLink,
  sharedThreadLink,
} from "@t3tools/client-runtime/dockyard-references";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { part, plural, T, useGT, Var } from "gt-react";
import { EyeIcon, XIcon } from "lucide-react";
import { useEffect, useEffectEvent, useRef } from "react";
import { DockyardMemberAvatar } from "../DockyardMemberAvatar";
import { useDockyardContext } from "../DockyardOrgSwitcher";
import { Button } from "../../ui/button";
import { toastManager } from "../../ui/toast";
import {
  markMentionsRead,
  respondAccessRequest,
  type OrgMentionNotification,
  type OrgPickupableTask,
  type OrgThreadAccessRequest,
  type OrgThreadPromptSuggestion,
} from "./multiplayerApi";
import {
  applyAccessRequestUpdated,
  applyMentionsRead,
  applyThreadAccessUpdated,
  getActivePresenceSnapshot,
  stopFollowingPeer,
  subscribeAccessRequestCreated,
  subscribeMentionCreated,
  subscribePromptSuggestionCreated,
  subscribeTaskDue,
  useFollowingPeer,
} from "./multiplayerLiveStore";

function resolvePeerTargetHref(peer: {
  readonly workstreamId: string | null;
  readonly environmentId: string | null;
  readonly threadId: string | null;
}):
  | { readonly kind: "workstream"; readonly workstreamId: string; readonly pathname: string }
  | {
      readonly kind: "thread";
      readonly environmentId: string;
      readonly threadId: string;
      readonly pathname: string;
    }
  | null {
  if (peer.workstreamId) {
    return {
      kind: "workstream",
      workstreamId: peer.workstreamId,
      pathname: `/workstreams/${encodeURIComponent(peer.workstreamId)}`,
    };
  }
  if (peer.environmentId && peer.threadId) {
    return {
      kind: "thread",
      environmentId: peer.environmentId,
      threadId: peer.threadId,
      pathname: `/${encodeURIComponent(peer.environmentId)}/${encodeURIComponent(peer.threadId)}`,
    };
  }
  return null;
}

function FollowNavigatorActive() {
  const gt = useGT();
  const navigate = useNavigate();
  const pathname = useLocation({ select: (location) => location.pathname });
  const followingPeer = useFollowingPeer();
  const lastNavigatedKeyRef = useRef<string | null>(null);

  const target = followingPeer ? resolvePeerTargetHref(followingPeer) : null;
  const navigationKey =
    followingPeer && target ? `${followingPeer.userId}:${target.pathname}` : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drives router navigation in response to the followed peer's live presence updates
  useEffect(() => {
    if (!target || !navigationKey) {
      lastNavigatedKeyRef.current = null;
      return;
    }
    if (pathname === target.pathname) {
      lastNavigatedKeyRef.current = navigationKey;
      return;
    }
    if (lastNavigatedKeyRef.current === navigationKey) {
      return;
    }
    lastNavigatedKeyRef.current = navigationKey;
    if (target.kind === "workstream") {
      void navigate({
        to: "/workstreams/$workstreamId",
        params: { workstreamId: target.workstreamId },
      });
    } else {
      void navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId: target.environmentId, threadId: target.threadId },
      });
    }
  }, [navigate, navigationKey, pathname, target]);

  const onMentionCreated = useEffectEvent((mention: OrgMentionNotification) => {
    const activePresence = getActivePresenceSnapshot();
    const isViewingThread =
      mention.targetKind === "thread" &&
      Boolean(mention.threadId) &&
      (activePresence.threadId === mention.threadId ||
        pathname.endsWith(`/${encodeURIComponent(mention.threadId!)}`) ||
        pathname.endsWith(`/${mention.threadId!}`));
    const isViewingWorkstream =
      mention.targetKind === "workstream" &&
      Boolean(mention.workstreamId) &&
      (activePresence.workstreamId === mention.workstreamId ||
        pathname === `/workstreams/${encodeURIComponent(mention.workstreamId!)}` ||
        pathname === `/workstreams/${mention.workstreamId!}`);

    if (isViewingThread || isViewingWorkstream) {
      applyMentionsRead({ mentionId: mention.id });
      void markMentionsRead({ mentionId: mention.id }).then((result) => {
        if (result.ok) {
          applyMentionsRead({
            mentionId: mention.id,
            unreadCount: result.data.unreadCount,
          });
        }
      });
      return;
    }

    const targetTitle =
      mention.targetTitle.trim() ||
      (mention.targetKind === "workstream" ? gt`a workstream` : gt`a thread`);
    const canOpenWorkstream = mention.targetKind === "workstream" && Boolean(mention.workstreamId);
    const canOpenThread =
      mention.targetKind === "thread" &&
      Boolean(mention.environmentId) &&
      Boolean(mention.threadId);
    const canOpen = canOpenWorkstream || canOpenThread;
    const target =
      canOpenWorkstream && mention.workstreamId
        ? formatWorkstreamMarkdownLink({
            workstreamId: mention.workstreamId,
            title: targetTitle,
          })
        : sharedThreadLink(mention, targetTitle);

    toastManager.add({
      type: "info",
      title: gt`${{ actor: mention.actorDisplayName }} mentioned you in ${{ target }}`,
      // An excerpt: cut-off Markdown would not parse, and it must not load a picture by itself.
      description: mention.snippet || undefined,
      data: { literalDescription: true },
      timeout: 7_000,
      ...(canOpen
        ? {
            actionProps: {
              children: gt({ context: "verb, opens the mentioned thread or workstream" })`Open`,
              onClick: () => {
                if (mention.readAt === null) {
                  applyMentionsRead({ mentionId: mention.id });
                  void markMentionsRead({ mentionId: mention.id }).then((result) => {
                    if (result.ok) {
                      applyMentionsRead({
                        mentionId: mention.id,
                        unreadCount: result.data.unreadCount,
                      });
                    }
                  });
                }
                if (canOpenWorkstream && mention.workstreamId) {
                  void navigate({
                    to: "/workstreams/$workstreamId",
                    params: { workstreamId: mention.workstreamId },
                  });
                } else if (canOpenThread && mention.environmentId && mention.threadId) {
                  void navigate({
                    to: "/$environmentId/$threadId",
                    params: {
                      environmentId: mention.environmentId,
                      threadId: mention.threadId,
                    },
                  });
                }
              },
            },
          }
        : {}),
    });
  });

  const onAccessRequestCreated = useEffectEvent((request: OrgThreadAccessRequest) => {
    const title = request.threadTitle.trim() || gt`a thread`;
    toastManager.add({
      type: "info",
      title: gt`${{ name: request.requesterDisplayName }} requested access to ${{ title: sharedThreadLink(request, title) }}`,
      description:
        request.requestedRole === "collaborate"
          ? gt`Requested prompt suggestion access`
          : gt`Requested view-only access`,
      timeout: 10_000,
      actionProps: {
        children: gt({ context: "verb, approves a thread access request" })`Approve`,
        onClick: () => {
          void respondAccessRequest(request.id, { decision: "approve" }).then((result) => {
            if (!result.ok) {
              toastManager.add({
                type: "error",
                title: gt`Could not approve access request`,
                description: result.error,
              });
              return;
            }
            applyAccessRequestUpdated(result.data.request);
            if (result.data.access) {
              applyThreadAccessUpdated(result.data.access);
            }
            toastManager.add({
              type: "success",
              title: gt`Approved access for ${{ name: request.requesterDisplayName }}`,
            });
          });
        },
      },
    });
  });

  const onPromptSuggestionCreated = useEffectEvent((suggestion: OrgThreadPromptSuggestion) => {
    const activePresence = getActivePresenceSnapshot();
    const isViewingThread =
      activePresence.threadId === suggestion.threadId ||
      pathname.endsWith(`/${encodeURIComponent(suggestion.threadId)}`) ||
      pathname.endsWith(`/${suggestion.threadId}`);
    if (isViewingThread) return;

    const title = suggestion.threadTitle.trim() || gt`a thread`;
    const normalizedText = suggestion.text.trim().replace(/\s+/g, " ");
    const truncatedDescription =
      normalizedText.length > 140 ? `${normalizedText.slice(0, 139)}…` : normalizedText;
    const environmentId = suggestion.environmentId;

    toastManager.add({
      type: "info",
      title: gt`${{ author: suggestion.authorDisplayName }} suggested a prompt on ${{ title: sharedThreadLink(suggestion, title) }}`,
      description: truncatedDescription || undefined,
      data: { literalDescription: true },
      timeout: 8_000,
      ...(environmentId
        ? {
            actionProps: {
              children: gt({ context: "verb, opens the thread with a prompt suggestion" })`Open`,
              onClick: () => {
                void navigate({
                  to: "/$environmentId/$threadId",
                  params: {
                    environmentId,
                    threadId: suggestion.threadId,
                  },
                });
              },
            },
          }
        : {}),
    });
  });

  const onTaskDue = useEffectEvent((task: OrgPickupableTask) => {
    const workstreamLabel = task.workstreamTitle.trim() || gt`a workstream`;
    const workstreamLink = formatWorkstreamMarkdownLink({
      workstreamId: task.workstreamId,
      title: workstreamLabel,
    });
    const failingDescription =
      task.failingCheckCount > 0
        ? gt`${{ workstream: workstreamLink }} · ${plural(
            { count: task.failingCheckCount },
            {
              one: part`${{ count: task.failingCheckCount }} failing check`,
              other: part`${{ count: task.failingCheckCount }} failing checks`,
            },
          )}`
        : gt`Ready to pick up in ${{ workstream: workstreamLink }}`;

    toastManager.add({
      type: task.failingCheckCount > 0 ? "warning" : "info",
      title: gt`Task due: ${{ title: formatWorkstreamMarkdownLink({ workstreamId: task.workstreamId, itemId: task.item.id, title: task.item.title }) }}`,
      description: failingDescription,
      timeout: 10_000,
      actionProps: {
        children: gt({ context: "verb, opens the workstream for a due task" })`Open`,
        onClick: () => {
          void navigate({
            to: "/workstreams/$workstreamId",
            params: { workstreamId: task.workstreamId },
            search: { item: task.item.id },
          });
        },
      },
    });
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to real-time mention notifications to pop an actionable toast
  useEffect(() => subscribeMentionCreated((mention) => onMentionCreated(mention)), []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to real-time incoming access requests to pop a 1-click approve toast
  useEffect(() => subscribeAccessRequestCreated((request) => onAccessRequestCreated(request)), []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to real-time incoming prompt suggestions to pop an actionable toast
  useEffect(
    () => subscribePromptSuggestionCreated((suggestion) => onPromptSuggestionCreated(suggestion)),
    [],
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to real-time scheduled task due notifications to pop an actionable toast
  useEffect(() => subscribeTaskDue((task) => onTaskDue(task)), []);

  if (!followingPeer) return null;

  return (
    <div
      data-multiplayer-follow-banner="true"
      className="pointer-events-auto fixed top-14 left-1/2 z-50 flex -translate-x-1/2 items-center gap-2 rounded-full border border-primary/40 bg-popover/95 py-1 pr-1.5 pl-2.5 text-xs text-popover-foreground shadow-lg backdrop-blur-md"
    >
      <EyeIcon className="size-3.5 shrink-0 text-primary" />
      <DockyardMemberAvatar
        displayName={followingPeer.displayName}
        avatarUrl={followingPeer.avatarUrl}
        size="xs"
        tone="info"
      />
      <span className="max-w-52 truncate font-medium">
        <T>
          Following <Var>{followingPeer.displayName}</Var>
        </T>
      </span>
      <Button
        size="icon-xs-pill"
        variant="ghost-muted"
        aria-label={gt`Stop following`}
        onClick={stopFollowingPeer}
      >
        <XIcon />
      </Button>
    </div>
  );
}

export function FollowNavigator() {
  const context = useDockyardContext();
  if (!context) return null;
  return <FollowNavigatorActive />;
}
