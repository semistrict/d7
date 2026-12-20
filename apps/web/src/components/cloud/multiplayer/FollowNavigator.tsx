import { useLocation, useNavigate } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import { EyeIcon, XIcon } from "lucide-react";
import { useEffect, useRef } from "react";
import { DockyardMemberAvatar } from "../DockyardMemberAvatar";
import { useDockyardContext } from "../DockyardOrgSwitcher";
import { Button } from "../../ui/button";
import { stopFollowingPeer, useFollowingPeer } from "./multiplayerLiveStore";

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

  if (!followingPeer) return null;

  return (
    <div
      data-multiplayer-follow-banner="true"
      className="pointer-events-auto fixed bottom-4 left-1/2 z-50 flex -translate-x-1/2 items-center gap-2 rounded-full border border-primary/40 bg-popover/95 py-1 pr-1.5 pl-2.5 text-xs text-popover-foreground shadow-lg backdrop-blur-md"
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
