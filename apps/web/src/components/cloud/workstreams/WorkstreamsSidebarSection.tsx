import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import { AlertTriangleIcon, EyeIcon, LayersIcon, PlusIcon, UsersIcon, XIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { isDockyardCloudMode } from "~/lib/dockyardApi";
import type { OrgPresencePeer, WorkstreamSummary } from "~/lib/workstreamsApi";
import { useConnectedEnvironmentIds, usePrimaryEnvironmentId } from "~/state/environments";
import { DockyardMemberAvatar } from "../DockyardMemberAvatar";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { SidebarGroup } from "../../ui/sidebar";
import { NewWorkstreamDialog } from "./NewWorkstreamDialog";
import { WorkstreamPeerAvatarStack } from "./WorkstreamPeerAvatarStack";
import {
  startFollowingPeer,
  stopFollowingPeer,
  useFollowingPeer,
  useNeedsHumanTracks,
  useOnlineOrgPeers,
  useWorkstreamsList,
  useWorkstreamViewers,
} from "./workstreamsLiveStore";

function resolvePeerTargetPath(
  peer: OrgPresencePeer,
  environmentId: EnvironmentId | null,
): string | null {
  if (peer.threadId && environmentId) {
    return `/${encodeURIComponent(environmentId)}/${encodeURIComponent(peer.threadId)}`;
  }
  if (peer.workstreamId) {
    return `/workstreams/${encodeURIComponent(peer.workstreamId)}`;
  }
  return null;
}

function FollowingBanner({ environmentId }: { readonly environmentId: EnvironmentId | null }) {
  const gt = useGT();
  const navigate = useNavigate();
  const location = useLocation();
  const followingPeer = useFollowingPeer();

  const lastFollowedTargetRef = useRef<string | null>(null);
  const prevPathnameRef = useRef<string>(location.pathname);

  const peerTargetPath = followingPeer ? resolvePeerTargetPath(followingPeer, environmentId) : null;
  const peerThreadId = followingPeer?.threadId ?? null;
  const peerWorkstreamId = followingPeer?.workstreamId ?? null;
  const followingUserId = followingPeer?.userId ?? null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follows the selected teammate across threads and workstreams via router navigation
  useEffect(() => {
    if (!followingUserId) {
      lastFollowedTargetRef.current = null;
      return;
    }
    if (!peerTargetPath) return;
    if (location.pathname === peerTargetPath) {
      lastFollowedTargetRef.current = peerTargetPath;
      return;
    }
    if (lastFollowedTargetRef.current === peerTargetPath) return;
    lastFollowedTargetRef.current = peerTargetPath;
    if (peerThreadId && environmentId) {
      void navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId, threadId: peerThreadId as ThreadId },
      });
    } else if (peerWorkstreamId) {
      void navigate({
        to: "/workstreams/$workstreamId",
        params: { workstreamId: peerWorkstreamId },
      });
    }
  }, [
    environmentId,
    followingUserId,
    location.pathname,
    navigate,
    peerTargetPath,
    peerThreadId,
    peerWorkstreamId,
  ]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ends Follow Mode when the user manually navigates away from the followed teammate's destination
  useEffect(() => {
    const prevPath = prevPathnameRef.current;
    prevPathnameRef.current = location.pathname;
    if (!followingUserId || prevPath === location.pathname) return;
    if (peerTargetPath && location.pathname === peerTargetPath) return;
    if (lastFollowedTargetRef.current && location.pathname === lastFollowedTargetRef.current) {
      return;
    }
    stopFollowingPeer();
  }, [followingUserId, location.pathname, peerTargetPath]);

  if (!followingPeer) return null;

  return (
    <div
      data-workstreams-following-banner="true"
      className="flex items-center justify-between gap-2 rounded-lg border border-primary/30 bg-primary/8 px-2.5 py-1.5"
    >
      <div className="flex min-w-0 items-center gap-1.5">
        <EyeIcon className="size-3.5 shrink-0 text-primary" />
        <DockyardMemberAvatar
          displayName={followingPeer.displayName}
          avatarUrl={followingPeer.avatarUrl}
          size="xs"
        />
        <span className="truncate text-xs font-medium text-foreground">
          <T>
            Following <Var>{followingPeer.displayName}</Var>
          </T>
        </span>
      </div>
      <Button
        size="micro"
        variant="outline"
        aria-label={gt`Unfollow ${{ name: followingPeer.displayName }}`}
        onClick={stopFollowingPeer}
      >
        <XIcon />
        <T>Unfollow</T>
      </Button>
    </div>
  );
}

function NeedsHumanQueue({ environmentId }: { readonly environmentId: EnvironmentId | null }) {
  const navigate = useNavigate();
  const needsHumanTracks = useNeedsHumanTracks();

  if (needsHumanTracks.length === 0) return null;

  return (
    <div
      data-workstreams-needs-human="true"
      className="space-y-1 rounded-lg border border-warning/35 bg-warning/8 p-2"
    >
      <div className="flex items-center justify-between gap-1.5 px-0.5">
        <span className="inline-flex items-center gap-1 text-2xs font-semibold uppercase tracking-wide text-warning-foreground">
          <AlertTriangleIcon className="size-3 shrink-0" />
          <T>Needs Human</T>
        </span>
        <Badge variant="warning" size="sm">
          {needsHumanTracks.length}
        </Badge>
      </div>
      <ul className="space-y-0.5">
        {needsHumanTracks.map((track) => (
          <li key={track.threadId}>
            <button
              type="button"
              disabled={!environmentId}
              onClick={() => {
                if (!environmentId) return;
                void navigate({
                  to: "/$environmentId/$threadId",
                  params: {
                    environmentId,
                    threadId: track.threadId as ThreadId,
                  },
                });
              }}
              className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-1.5 py-1 text-left text-xs text-foreground transition-colors hover:bg-warning/15 disabled:cursor-not-allowed disabled:opacity-60"
            >
              <span className="truncate font-medium">{track.title}</span>
              {track.branch ? (
                <span className="max-w-20 shrink-0 truncate font-mono text-2xs text-muted-foreground">
                  {track.branch}
                </span>
              ) : null}
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

function WorkstreamSidebarRow({
  workstream,
  isActive,
  onSelect,
}: {
  readonly workstream: WorkstreamSummary;
  readonly isActive: boolean;
  readonly onSelect: (workstreamId: string) => void;
}) {
  const viewers = useWorkstreamViewers(workstream.id);

  return (
    <li>
      <div
        role="button"
        tabIndex={0}
        onClick={() => onSelect(workstream.id)}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            onSelect(workstream.id);
          }
        }}
        className={
          isActive
            ? "flex w-full cursor-pointer items-center justify-between gap-1.5 rounded-md bg-accent px-2 py-1.5 text-left text-accent-foreground transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            : "flex w-full cursor-pointer items-center justify-between gap-1.5 rounded-md px-2 py-1.5 text-left text-sidebar-foreground transition-colors hover:bg-sidebar-row-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        }
      >
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="truncate text-xs font-medium">{workstream.title}</span>
            {workstream.needsHumanCount > 0 ? (
              <span
                aria-label={`${workstream.needsHumanCount}`}
                className="inline-block size-1.5 shrink-0 rounded-full bg-warning"
              />
            ) : null}
          </div>
          <div className="mt-0.5 flex items-center gap-2 text-2xs text-sidebar-muted-foreground">
            <span>
              <T>
                <Var>{workstream.activeTrackCount}</Var> active
              </T>
            </span>
            {workstream.taskCounts.total > 0 ? (
              <span>
                {workstream.taskCounts.done}/{workstream.taskCounts.total}
              </span>
            ) : null}
          </div>
        </div>
        <WorkstreamPeerAvatarStack peers={viewers} size="xs" maxVisible={3} />
      </div>
    </li>
  );
}

function WorkstreamsListBlock({ onOpenNewDialog }: { readonly onOpenNewDialog: () => void }) {
  const gt = useGT();
  const navigate = useNavigate();
  const location = useLocation();
  const workstreams = useWorkstreamsList();
  const visibleWorkstreams = workstreams.filter((entry) => entry.status !== "archived");

  const openWorkstream = (workstreamId: string) => {
    void navigate({
      to: "/workstreams/$workstreamId",
      params: { workstreamId },
    });
  };

  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between px-1">
        <span className="inline-flex items-center gap-1.5 text-2xs font-semibold uppercase tracking-wide text-sidebar-muted-foreground">
          <LayersIcon className="size-3 shrink-0" />
          <T>Workstreams</T>
        </span>
        <Button
          size="icon-micro"
          variant="ghost-muted"
          aria-label={gt`New workstream`}
          onClick={onOpenNewDialog}
        >
          <PlusIcon />
        </Button>
      </div>

      {visibleWorkstreams.length === 0 ? (
        <button
          type="button"
          onClick={onOpenNewDialog}
          className="flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-md border border-dashed border-sidebar-border px-2 py-2 text-2xs text-sidebar-muted-foreground transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
        >
          <PlusIcon className="size-3" />
          <T>Start a workstream</T>
        </button>
      ) : (
        <ul className="space-y-0.5">
          {visibleWorkstreams.map((workstream) => (
            <WorkstreamSidebarRow
              key={workstream.id}
              workstream={workstream}
              isActive={location.pathname === `/workstreams/${encodeURIComponent(workstream.id)}`}
              onSelect={openWorkstream}
            />
          ))}
        </ul>
      )}
    </div>
  );
}

function OnlinePeersStrip() {
  const gt = useGT();
  const onlinePeers = useOnlineOrgPeers();
  const followingPeer = useFollowingPeer();

  if (onlinePeers.length === 0) return null;

  return (
    <div data-workstreams-online-peers="true" className="space-y-1">
      <div className="flex items-center justify-between px-1">
        <span className="inline-flex items-center gap-1.5 text-2xs font-semibold uppercase tracking-wide text-sidebar-muted-foreground">
          <UsersIcon className="size-3 shrink-0" />
          <T>Online Teammates</T>
        </span>
        <span className="text-2xs tabular-nums text-sidebar-muted-foreground">
          {onlinePeers.length}
        </span>
      </div>
      <ul className="space-y-0.5">
        {onlinePeers.map((peer) => {
          const isFollowing = followingPeer?.userId === peer.userId;
          return (
            <li
              key={peer.userId}
              className="flex items-center justify-between gap-2 rounded-md px-1.5 py-1 hover:bg-sidebar-row-hover"
            >
              <div className="flex min-w-0 items-center gap-1.5">
                <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-success" />
                <DockyardMemberAvatar
                  displayName={peer.displayName}
                  avatarUrl={peer.avatarUrl}
                  size="xs"
                />
                <span className="truncate text-xs text-sidebar-foreground">{peer.displayName}</span>
              </div>
              <Button
                size="micro"
                variant={isFollowing ? "secondary" : "ghost-muted"}
                aria-label={
                  isFollowing
                    ? gt`Stop following ${{ name: peer.displayName }}`
                    : gt`Follow ${{ name: peer.displayName }}`
                }
                onClick={() => {
                  if (isFollowing) {
                    stopFollowingPeer();
                  } else {
                    startFollowingPeer(peer.userId);
                  }
                }}
              >
                {isFollowing ? <T>Following</T> : <T>Follow</T>}
              </Button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

export function WorkstreamsSidebarSection() {
  const [newDialogOpen, setNewDialogOpen] = useState(false);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const connectedIds = useConnectedEnvironmentIds();

  if (!isDockyardCloudMode()) return null;

  const environmentId = primaryEnvironmentId ?? connectedIds[0] ?? null;

  return (
    <>
      <SidebarGroup>
        <div className="flex flex-col gap-2.5 border-b border-sidebar-border pb-3">
          <FollowingBanner environmentId={environmentId} />
          <NeedsHumanQueue environmentId={environmentId} />
          <WorkstreamsListBlock onOpenNewDialog={() => setNewDialogOpen(true)} />
          <OnlinePeersStrip />
        </div>
      </SidebarGroup>
      <NewWorkstreamDialog open={newDialogOpen} onOpenChange={setNewDialogOpen} />
    </>
  );
}
