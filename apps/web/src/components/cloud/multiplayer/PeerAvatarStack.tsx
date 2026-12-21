import { T, useGT, Var } from "gt-react";
import { DockyardMemberAvatar } from "../DockyardMemberAvatar";
import { SharedTooltipTrigger } from "../../ui/shared-tooltip";
import { cn } from "~/lib/utils";
import type { OrgPresencePeer } from "./multiplayerApi";
import { startFollowingPeer, stopFollowingPeer, useFollowingUserId } from "./multiplayerLiveStore";

const SURFACE_RING_CLASS = {
  background: {
    button: "bg-background ring-background",
    dot: "ring-background",
    overflow: "ring-background",
  },
  sidebar: {
    button: "bg-sidebar ring-sidebar",
    dot: "ring-sidebar",
    overflow: "ring-sidebar",
  },
  card: {
    button: "bg-card ring-card",
    dot: "ring-card",
    overflow: "ring-card",
  },
} as const;

export function PeerAvatarStack({
  peers,
  size = "sm",
  maxVisible = 5,
  surface = "background",
}: {
  readonly peers: ReadonlyArray<OrgPresencePeer>;
  readonly size?: "xs" | "sm";
  readonly maxVisible?: number;
  readonly surface?: keyof typeof SURFACE_RING_CLASS;
}) {
  const gt = useGT();
  const followingUserId = useFollowingUserId();
  if (peers.length === 0) return null;

  const visiblePeers = peers.slice(0, maxVisible);
  const overflowCount = peers.length - visiblePeers.length;
  const surfaceRing = SURFACE_RING_CLASS[surface];

  return (
    <div className="flex shrink-0 items-center -space-x-1.5" data-multiplayer-peers="true">
      {visiblePeers.map((peer) => {
        const isFollowing = followingUserId === peer.userId;
        const label = isFollowing
          ? gt`Stop following ${{ name: peer.displayName }}`
          : gt`Follow ${{ name: peer.displayName }}`;
        return (
          <SharedTooltipTrigger
            key={peer.userId}
            render={
              <button
                type="button"
                aria-label={label}
                aria-pressed={isFollowing}
                onClick={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  if (isFollowing) {
                    stopFollowingPeer();
                  } else {
                    startFollowingPeer(peer.userId);
                  }
                }}
                className={cn(
                  "relative inline-flex cursor-pointer items-center justify-center rounded-full ring-2 transition-transform hover:z-10 hover:scale-105 focus-visible:z-10 focus-visible:outline-none focus-visible:ring-ring",
                  isFollowing ? "z-10 bg-background ring-primary" : surfaceRing.button,
                )}
              />
            }
            label={
              isFollowing ? (
                <T>
                  Following <Var>{peer.displayName}</Var>. Click to stop.
                </T>
              ) : (
                <T>
                  Follow <Var>{peer.displayName}</Var>
                </T>
              )
            }
          >
            <DockyardMemberAvatar
              displayName={peer.displayName}
              avatarUrl={peer.avatarUrl}
              size={size}
              tone={isFollowing ? "info" : "primary"}
            />
            <span
              aria-hidden
              className={cn(
                "absolute right-0 bottom-0 size-1.5 rounded-full bg-success ring-1",
                surfaceRing.dot,
              )}
            />
          </SharedTooltipTrigger>
        );
      })}
      {overflowCount > 0 ? (
        <span
          className={cn(
            "relative inline-flex items-center justify-center rounded-full bg-muted font-medium text-muted-foreground ring-2 tabular-nums",
            surfaceRing.overflow,
            size === "xs" ? "size-4 text-3xs" : "size-5 text-3xs",
          )}
        >
          +{overflowCount}
        </span>
      ) : null}
    </div>
  );
}
