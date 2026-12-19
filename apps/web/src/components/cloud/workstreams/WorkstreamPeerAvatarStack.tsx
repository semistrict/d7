import { T, useGT, Var } from "gt-react";
import type { OrgPresencePeer } from "~/lib/workstreamsApi";
import { DockyardMemberAvatar } from "../DockyardMemberAvatar";
import { SharedTooltipTrigger } from "../../ui/shared-tooltip";
import { startFollowingPeer, stopFollowingPeer, useFollowingPeer } from "./workstreamsLiveStore";

export function WorkstreamPeerAvatarStack({
  peers,
  size = "xs",
  maxVisible = 4,
}: {
  readonly peers: ReadonlyArray<OrgPresencePeer>;
  readonly size?: "xs" | "sm";
  readonly maxVisible?: number;
}) {
  const gt = useGT();
  const followingPeer = useFollowingPeer();

  if (peers.length === 0) return null;

  const visible = peers.slice(0, maxVisible);
  const overflow = peers.length - visible.length;

  return (
    <div className="flex shrink-0 items-center -space-x-1">
      {visible.map((peer) => {
        const isFollowing = followingPeer?.userId === peer.userId;
        const label = isFollowing ? (
          <T>
            Following <Var>{peer.displayName}</Var> (click to unfollow)
          </T>
        ) : (
          <T>
            <Var>{peer.displayName}</Var> (click to follow)
          </T>
        );
        return (
          <SharedTooltipTrigger
            key={peer.userId}
            label={label}
            render={
              <button
                type="button"
                aria-label={
                  isFollowing
                    ? gt`Stop following ${{ name: peer.displayName }}`
                    : gt`Follow ${{ name: peer.displayName }}`
                }
                aria-pressed={isFollowing}
                onClick={(event) => {
                  event.stopPropagation();
                  if (isFollowing) {
                    stopFollowingPeer();
                  } else {
                    startFollowingPeer(peer.userId);
                  }
                }}
                className={
                  isFollowing
                    ? "relative inline-flex cursor-pointer rounded-full ring-2 ring-inset ring-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    : "relative inline-flex cursor-pointer rounded-full ring-1 ring-inset ring-background transition-transform hover:z-10 hover:scale-105 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                }
              />
            }
          >
            <DockyardMemberAvatar
              displayName={peer.displayName}
              avatarUrl={peer.avatarUrl}
              size={size}
            />
          </SharedTooltipTrigger>
        );
      })}
      {overflow > 0 ? (
        <span className="inline-flex size-5 items-center justify-center rounded-full border border-border bg-muted text-3xs font-medium text-muted-foreground">
          +{overflow}
        </span>
      ) : null}
    </div>
  );
}
