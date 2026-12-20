import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useNavigate, useParams } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import { AlertTriangleIcon, EyeIcon, LayersIcon, PlusIcon, UsersIcon, XIcon } from "lucide-react";
import { useState } from "react";
import { useNewThreadHandler } from "~/hooks/useHandleNewThread";
import { useScratchProject } from "~/hooks/useScratchProject";
import { isDockyardCloudMode, type DockyardTeam } from "~/lib/dockyardApi";
import type { WorkstreamSummary } from "~/lib/workstreamsApi";
import { useConnectedEnvironmentIds, usePrimaryEnvironmentId } from "~/state/environments";
import { DockyardMemberAvatar } from "../DockyardMemberAvatar";
import { useDockyardContext } from "../DockyardOrgSwitcher";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { SidebarGroup } from "../../ui/sidebar";
import { Spinner } from "../../ui/spinner";
import { toastManager } from "../../ui/toast";
import { WorkstreamPeerAvatarStack } from "./WorkstreamPeerAvatarStack";
import {
  startFollowingPeer,
  stopFollowingPeer,
  useFollowingPeer,
  useNeedsHumanTracks,
  useOnlineOrgPeers,
  useThreadAccessMap,
  useWorkstreamsList,
  useWorkstreamViewers,
} from "./workstreamsLiveStore";

function FollowingBanner() {
  const gt = useGT();
  const followingPeer = useFollowingPeer();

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
  const threadAccessById = useThreadAccessMap();
  const actionableTracks = needsHumanTracks.filter((track) => {
    const role = threadAccessById[track.threadId]?.myRole ?? track.myRole;
    return role === undefined || role === "owner" || role === "collaborate";
  });

  if (actionableTracks.length === 0) return null;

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
          {actionableTracks.length}
        </Badge>
      </div>
      <ul className="space-y-0.5">
        {actionableTracks.map((track) => (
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
    <li
      className={
        isActive
          ? "flex items-center gap-1.5 rounded-md bg-accent pr-1.5 text-accent-foreground transition-colors"
          : "flex items-center gap-1.5 rounded-md pr-1.5 text-sidebar-foreground transition-colors hover:bg-sidebar-row-hover"
      }
    >
      <button
        type="button"
        onClick={() => onSelect(workstream.id)}
        aria-current={isActive ? "page" : undefined}
        className="min-w-0 flex-1 cursor-pointer rounded-md px-2 py-1.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <div className="flex items-center gap-1.5">
          <span className="truncate text-xs font-medium">{workstream.title}</span>
          {workstream.needsHumanCount > 0 ? (
            <span
              aria-label={`${workstream.needsHumanCount}`}
              className="inline-block size-1.5 shrink-0 rounded-full bg-warning"
            />
          ) : null}
        </div>
        <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-2xs text-sidebar-muted-foreground">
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
          {workstream.teamSlug ? (
            <Badge variant="secondary" size="sm">
              @{workstream.teamSlug}
            </Badge>
          ) : null}
        </div>
      </button>
      <WorkstreamPeerAvatarStack peers={viewers} size="xs" maxVisible={3} />
    </li>
  );
}

function sortSidebarTeams(teams: ReadonlyArray<DockyardTeam>): ReadonlyArray<DockyardTeam> {
  return [...teams].toSorted((a, b) => {
    if (a.isMember !== b.isMember) return a.isMember ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

function WorkstreamsListBlock({
  starting,
  teams,
  selectedTeamId,
  onSelectTeamId,
  onStartWorkstream,
}: {
  readonly starting: boolean;
  readonly teams: ReadonlyArray<DockyardTeam>;
  readonly selectedTeamId: string | null;
  readonly onSelectTeamId: (teamId: string | null) => void;
  readonly onStartWorkstream: () => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const activeWorkstreamId = useParams({
    strict: false,
    select: (params) => params.workstreamId ?? null,
  });
  const workstreams = useWorkstreamsList();
  const selectedTeam = selectedTeamId
    ? (teams.find((team) => team.teamId === selectedTeamId) ?? null)
    : null;
  const visibleWorkstreams = workstreams.filter((entry) => {
    if (entry.status === "archived") return false;
    if (!selectedTeam) return true;
    return entry.teamId === selectedTeam.teamId || entry.teamSlug === selectedTeam.slug;
  });

  const openWorkstream = (workstreamId: string) => {
    void navigate({
      to: "/workstreams/$workstreamId",
      params: { workstreamId },
    });
  };

  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between px-1">
        <span className="inline-flex items-center gap-1.5 text-2xs font-semibold uppercase tracking-wide text-sidebar-muted-foreground">
          <LayersIcon className="size-3 shrink-0" />
          <T>Workstreams</T>
        </span>
        <Button
          size="icon-micro"
          variant="ghost-muted"
          disabled={starting}
          aria-label={gt`New workstream`}
          onClick={onStartWorkstream}
        >
          {starting ? <Spinner size="xs" /> : <PlusIcon />}
        </Button>
      </div>

      {teams.length > 0 ? (
        <div
          data-workstreams-team-filters="true"
          className="flex flex-wrap items-center gap-1 px-1"
        >
          <Button
            size="micro"
            variant={selectedTeam === null ? "secondary" : "ghost-muted"}
            onClick={() => onSelectTeamId(null)}
          >
            <T>All</T>
          </Button>
          {teams.map((team) => (
            <Button
              key={team.teamId}
              size="micro"
              variant={selectedTeam?.teamId === team.teamId ? "secondary" : "ghost-muted"}
              onClick={() => onSelectTeamId(team.teamId)}
            >
              @{team.slug}
            </Button>
          ))}
        </div>
      ) : null}

      {visibleWorkstreams.length === 0 ? (
        <button
          type="button"
          disabled={starting}
          onClick={onStartWorkstream}
          className="flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-md border border-dashed border-sidebar-border px-2 py-2 text-2xs text-sidebar-muted-foreground transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground disabled:cursor-not-allowed disabled:opacity-60"
        >
          {starting ? <Spinner size="xs" /> : <PlusIcon className="size-3" />}
          <T>Start a workstream</T>
        </button>
      ) : (
        <ul className="space-y-0.5">
          {visibleWorkstreams.map((workstream) => (
            <WorkstreamSidebarRow
              key={workstream.id}
              workstream={workstream}
              isActive={activeWorkstreamId === workstream.id}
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
  const gt = useGT();
  const [starting, setStarting] = useState(false);
  const [selectedTeamId, setSelectedTeamId] = useState<string | null>(null);
  const dockyardContext = useDockyardContext();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const connectedIds = useConnectedEnvironmentIds();
  const { openScratchProject } = useScratchProject();
  const handleNewThread = useNewThreadHandler();

  if (!isDockyardCloudMode()) return null;

  const environmentId = primaryEnvironmentId ?? connectedIds[0] ?? null;
  const teams = sortSidebarTeams(dockyardContext?.teams ?? []);
  const activeSelectedTeam = selectedTeamId
    ? (teams.find((team) => team.teamId === selectedTeamId) ?? null)
    : null;

  const handleStartWorkstream = async () => {
    if (starting) return;
    if (!environmentId) {
      toastManager.add({
        type: "error",
        title: gt`Workspace is still connecting`,
        description: gt`Wait a moment and try again.`,
      });
      return;
    }
    setStarting(true);
    try {
      const project = await openScratchProject(environmentId, gt`Could not start a workstream`);
      if (project) {
        const prompt = activeSelectedTeam
          ? gt`Help me start a new workstream. Ask any quick clarifying questions you need if I haven't described the goal yet, then call workstream_create to set up its title, goal, brief, starter tasks, and validation checks.\n\nTeam: @${{ teamSlug: activeSelectedTeam.slug }}\nGoal: `
          : gt`Help me start a new workstream. Ask any quick clarifying questions you need if I haven't described the goal yet, then call workstream_create to set up its title, goal, brief, starter tasks, and validation checks.\n\nGoal: `;
        await handleNewThread(scopeProjectRef(project.environmentId, project.id), {
          prompt,
        });
      }
    } catch (error) {
      toastManager.add({
        type: "error",
        title: gt`Could not start a workstream`,
        description: error instanceof Error ? error.message : undefined,
      });
    }
    setStarting(false);
  };

  return (
    <SidebarGroup>
      <div className="flex flex-col gap-2.5 border-b border-sidebar-border pb-3">
        <FollowingBanner />
        <NeedsHumanQueue environmentId={environmentId} />
        <WorkstreamsListBlock
          starting={starting}
          teams={teams}
          selectedTeamId={activeSelectedTeam?.teamId ?? null}
          onSelectTeamId={setSelectedTeamId}
          onStartWorkstream={() => void handleStartWorkstream()}
        />
        <OnlinePeersStrip />
      </div>
    </SidebarGroup>
  );
}
