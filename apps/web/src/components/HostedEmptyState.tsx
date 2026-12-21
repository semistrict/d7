import { useAuth } from "@clerk/react";
import type { EnvironmentId } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { part, plural, T, useGT, Var } from "gt-react";
import {
  CheckIcon,
  CircleAlertIcon,
  LayersIcon,
  LaptopIcon,
  MessageSquareIcon,
  UsersIcon,
} from "lucide-react";
import { type ReactNode, useState } from "react";

import { APP_DISPLAY_NAME, DESKTOP_DOWNLOAD_URL } from "~/branding";
import { hasCloudPublicConfig, isDockyardCloud } from "~/cloud/publicConfig";
import type { DockyardContext } from "~/lib/dockyardApi";
import { cn } from "~/lib/utils";
import { isElectron } from "../env";
import { isLocalEnvironmentDisabled } from "../localEnvironment";
import { InstallT3Commands } from "./InstallT3Commands";
import { retryClerkLoad, useClerkLoadFailed } from "./clerk/clerkLoadFailure";
import { useT3ConnectAuthPrompt } from "./clerk/useT3ConnectAuthPrompt";
import { CloudEnvironmentConnectRows } from "./cloud/CloudEnvironmentConnectList";
import { DockyardMemberAvatar } from "./cloud/DockyardMemberAvatar";
import { useDockyardContext } from "./cloud/DockyardOrgSwitcher";
import {
  startFollowingPeer,
  stopFollowingPeer,
  useFollowingUserId,
  useOnlineOrgPeers,
  useSharedThreads,
  useThreadPeers,
  useWorkstreamPeers,
  useWorkstreams,
} from "./cloud/multiplayer/multiplayerLiveStore";
import type { ThreadAccessSummary, WorkstreamSummary } from "./cloud/multiplayer/multiplayerApi";
import { PeerAvatarStack } from "./cloud/multiplayer/PeerAvatarStack";
import { RichMentionText } from "./cloud/multiplayer/RichMentionText";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "./ui/empty";
import { ScrollArea } from "./ui/scroll-area";
import { SidebarInset } from "./ui/sidebar";
import { WorkspacePageHeader } from "./WorkspacePageHeader";

function OrgHubSharedThreadRow({ thread }: { readonly thread: ThreadAccessSummary }) {
  const peers = useThreadPeers(thread.threadId);
  const title = thread.title?.trim() || null;

  const content = (
    <div className="flex items-center justify-between gap-3 rounded-lg border border-border bg-card px-3.5 py-2.5 text-xs transition-colors hover:bg-accent/40">
      <div className="flex min-w-0 flex-1 items-center gap-2.5">
        <DockyardMemberAvatar
          displayName={thread.ownerDisplayName}
          avatarUrl={thread.ownerAvatarUrl ?? null}
          size="sm"
          tone="info"
        />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="truncate font-medium text-foreground">
              {title ?? <T>Shared thread</T>}
            </span>
            {thread.myRole === "owner" ? (
              <Badge variant="outline" size="sm">
                <T>Owner</T>
              </Badge>
            ) : thread.myRole === "collaborate" ? (
              <Badge variant="info" size="sm">
                <T>Can suggest</T>
              </Badge>
            ) : thread.myRole === "view" ? (
              <Badge variant="outline" size="sm">
                <T>View only</T>
              </Badge>
            ) : null}
          </div>
          <p className="truncate text-2xs text-muted-foreground">{thread.ownerDisplayName}</p>
        </div>
      </div>
      {peers.length > 0 ? (
        <PeerAvatarStack peers={peers} size="xs" maxVisible={3} surface="card" />
      ) : null}
    </div>
  );

  if (!thread.environmentId) {
    return content;
  }

  return (
    <Link
      to="/$environmentId/$threadId"
      params={{ environmentId: thread.environmentId, threadId: thread.threadId }}
      className="block rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      {content}
    </Link>
  );
}

function OrgHubWorkstreamCard({ workstream }: { readonly workstream: WorkstreamSummary }) {
  const gt = useGT();
  const peers = useWorkstreamPeers(workstream.id);
  const totalTasks = workstream.taskCount ?? 0;
  const doneTasks = workstream.doneTaskCount ?? 0;
  const totalChecks = workstream.checkCount ?? 0;
  const passingChecks = workstream.passingCheckCount ?? 0;
  const failingChecks = workstream.failingCheckCount ?? 0;
  const allChecksPassing = totalChecks > 0 && passingChecks === totalChecks && failingChecks === 0;
  const participantCount =
    new Set(workstream.participantUserIds ?? []).size +
    new Set(workstream.participantTeamIds ?? []).size;

  return (
    <Link
      to="/workstreams/$workstreamId"
      params={{ workstreamId: workstream.id }}
      className="flex flex-col justify-between gap-2 rounded-lg border border-border bg-card p-3.5 text-xs transition-colors hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      <div className="space-y-1">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1.5">
            <LayersIcon className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="truncate font-medium text-foreground">{workstream.title}</span>
          </div>
          {workstream.teamSlug ? (
            <Badge variant="secondary" size="sm">
              @{workstream.teamSlug}
            </Badge>
          ) : null}
        </div>
        {workstream.goal ? (
          <p className="line-clamp-2 text-2xs text-muted-foreground">
            <RichMentionText text={workstream.goal} />
          </p>
        ) : null}
      </div>
      <div className="flex items-center justify-between gap-2 pt-1 text-2xs text-muted-foreground">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
          <span className="tabular-nums">
            {totalTasks > 0 ? (
              <T>
                <Var>{doneTasks}</Var>/<Var>{totalTasks}</Var> tasks done
              </T>
            ) : (
              <T>Active workstream</T>
            )}
          </span>
          {totalChecks > 0 ? (
            <span
              data-workstream-checks-health="true"
              className={cn(
                "inline-flex items-center gap-1 tabular-nums",
                allChecksPassing
                  ? "text-success"
                  : failingChecks > 0
                    ? "text-destructive"
                    : "text-muted-foreground",
              )}
            >
              {allChecksPassing ? (
                <CheckIcon aria-hidden="true" className="size-3 shrink-0" />
              ) : failingChecks > 0 ? (
                <CircleAlertIcon aria-hidden="true" className="size-3 shrink-0" />
              ) : null}
              {gt`${plural(
                { count: totalChecks },
                {
                  one: part`${{ passing: passingChecks }}/${{ count: totalChecks }} check`,
                  other: part`${{ passing: passingChecks }}/${{ count: totalChecks }} checks`,
                },
              )}`}
            </span>
          ) : null}
          {participantCount > 0 ? (
            <span
              data-workstream-participant-count="true"
              className="inline-flex items-center gap-1 tabular-nums text-muted-foreground"
              aria-label={gt`${plural(
                { count: participantCount },
                {
                  one: part`${{ count: participantCount }} participant`,
                  other: part`${{ count: participantCount }} participants`,
                },
              )}`}
            >
              <UsersIcon aria-hidden="true" className="size-3 shrink-0" />
              <span>{participantCount}</span>
            </span>
          ) : null}
        </div>
        {peers.length > 0 ? (
          <PeerAvatarStack peers={peers} size="xs" maxVisible={3} surface="card" />
        ) : null}
      </div>
    </Link>
  );
}

function OrgLiveHub({
  context,
  forgeName,
}: {
  readonly context: DockyardContext;
  readonly forgeName: string;
}) {
  const onlinePeers = useOnlineOrgPeers();
  const sharedThreads = useSharedThreads();
  const workstreams = useWorkstreams();
  const followingUserId = useFollowingUserId();
  const [showAllThreads, setShowAllThreads] = useState(false);

  const activeWorkstreams = workstreams.filter((item) => item.status !== "archived");
  const visibleSharedThreads = showAllThreads ? sharedThreads : sharedThreads.slice(0, 6);
  const workstreamsById = new Map(workstreams.map((ws) => [ws.id, ws] as const));
  const sharedThreadsById = new Map(sharedThreads.map((t) => [t.threadId, t] as const));

  return (
    <ScrollArea className="min-h-0 flex-1">
      <div
        data-org-live-hub="true"
        className="mx-auto flex w-full max-w-4xl flex-col gap-6 px-6 py-6"
      >
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <h1 className="truncate text-lg font-semibold text-foreground">
              {context.activeOrg.name}
            </h1>
            <p className="text-xs text-muted-foreground">
              <T>Workspace overview</T>
            </p>
          </div>
        </div>

        <section data-org-hub-online="true" className="flex flex-col gap-2.5">
          <div className="flex items-center gap-2">
            <UsersIcon className="size-3.5 text-muted-foreground" />
            <h2 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              <T>Online now</T>
            </h2>
            <Badge variant="secondary" size="sm">
              {onlinePeers.length}
            </Badge>
          </div>
          {onlinePeers.length === 0 ? (
            <p className="rounded-lg border border-dashed border-border px-3.5 py-3 text-xs text-muted-foreground">
              <T>No teammates online right now.</T>
            </p>
          ) : (
            <div className="flex flex-wrap gap-2">
              {onlinePeers.map((peer) => {
                const isFollowing = followingUserId === peer.userId;
                const peerWorkstream = peer.workstreamId
                  ? workstreamsById.get(peer.workstreamId)
                  : undefined;
                const peerThread = peer.threadId ? sharedThreadsById.get(peer.threadId) : undefined;
                const locationLabel = peerWorkstream
                  ? peerWorkstream.title
                  : peerThread?.title?.trim() || null;
                return (
                  <div
                    key={peer.userId}
                    className="flex items-center gap-2.5 rounded-lg border border-border bg-card px-3 py-2 text-xs"
                  >
                    <div className="relative shrink-0">
                      <DockyardMemberAvatar
                        displayName={peer.displayName}
                        avatarUrl={peer.avatarUrl}
                        size="sm"
                        tone="info"
                      />
                      <span
                        aria-hidden="true"
                        className="absolute right-0 bottom-0 size-2 rounded-full bg-success ring-1 ring-card"
                      />
                    </div>
                    <div className="min-w-0">
                      <div className="max-w-36 truncate font-medium text-foreground">
                        {peer.displayName}
                      </div>
                      {locationLabel ? (
                        <div className="max-w-40 truncate text-2xs text-muted-foreground">
                          {locationLabel}
                        </div>
                      ) : peer.threadId ? (
                        <div className="text-2xs text-muted-foreground">
                          <T>In a thread</T>
                        </div>
                      ) : peer.workstreamId ? (
                        <div className="text-2xs text-muted-foreground">
                          <T>In a workstream</T>
                        </div>
                      ) : (
                        <div className="text-2xs text-muted-foreground">
                          <T>Online</T>
                        </div>
                      )}
                    </div>
                    <Button
                      size="xs"
                      variant={isFollowing ? "secondary" : "outline"}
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
                  </div>
                );
              })}
            </div>
          )}
        </section>

        <section data-org-hub-workstreams="true" className="flex flex-col gap-2.5">
          <div className="flex items-center gap-2">
            <LayersIcon className="size-3.5 text-muted-foreground" />
            <h2 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              <T>Workstreams</T>
            </h2>
            <Badge variant="secondary" size="sm">
              {activeWorkstreams.length}
            </Badge>
          </div>
          {activeWorkstreams.length === 0 ? (
            <p className="rounded-lg border border-dashed border-border px-3.5 py-3 text-xs text-muted-foreground">
              <T>No active workstreams yet.</T>
            </p>
          ) : (
            <div className="grid gap-2.5 sm:grid-cols-2">
              {activeWorkstreams.map((ws) => (
                <OrgHubWorkstreamCard key={ws.id} workstream={ws} />
              ))}
            </div>
          )}
        </section>

        <section data-org-hub-shared-threads="true" className="flex flex-col gap-2.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <MessageSquareIcon className="size-3.5 text-muted-foreground" />
              <h2 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                <T>Shared Threads</T>
              </h2>
              <Badge variant="secondary" size="sm">
                {sharedThreads.length}
              </Badge>
            </div>
            {sharedThreads.length > 6 ? (
              <Button
                size="xs"
                variant="ghost-muted"
                onClick={() => setShowAllThreads((value) => !value)}
              >
                {showAllThreads ? (
                  <T>Show fewer</T>
                ) : (
                  <T>
                    Show all (<Var>{sharedThreads.length}</Var>)
                  </T>
                )}
              </Button>
            ) : null}
          </div>
          {sharedThreads.length === 0 ? (
            <p className="rounded-lg border border-dashed border-border px-3.5 py-3 text-xs text-muted-foreground">
              <T>No shared threads yet.</T>
            </p>
          ) : (
            <div className="flex flex-col gap-2">
              {visibleSharedThreads.map((thread) => (
                <OrgHubSharedThreadRow key={thread.threadId} thread={thread} />
              ))}
            </div>
          )}
        </section>

        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border/80 bg-muted/25 px-4 py-3 text-xs">
          <div className="flex min-w-0 items-center gap-2.5">
            <LaptopIcon className="size-4 shrink-0 text-muted-foreground" />
            <p className="text-muted-foreground">
              <T>
                No computer connected yet · Sign in with <Var>{forgeName}</Var> when you open D7 on
                a computer.
              </T>
            </p>
          </div>
          <Button render={<Link to="/settings/connections" />} size="xs" variant="outline">
            <T>Open Environments</T>
          </Button>
        </div>
      </div>
    </ScrollArea>
  );
}

/** Home screen for the hosted app before any computer is added. */
export function HostedEmptyState() {
  const cloudEnabled = hasCloudPublicConfig();
  const dockyardCloud = isDockyardCloud();
  const localEnvironmentOff = isLocalEnvironmentDisabled();
  const dockyardContext = useDockyardContext();
  const forgeName = dockyardContext?.forge.displayName || "GitHub";

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden bg-background">
        <WorkspacePageHeader electron={isElectron} className="border-b border-border">
          <div className="flex items-center gap-2">
            <span className="text-sm font-medium text-foreground md:text-muted-foreground/60">
              {dockyardCloud && dockyardContext ? dockyardContext.activeOrg.name : APP_DISPLAY_NAME}
            </span>
          </div>
        </WorkspacePageHeader>

        {!localEnvironmentOff && dockyardCloud && dockyardContext ? (
          <OrgLiveHub context={dockyardContext} forgeName={forgeName} />
        ) : (
          <Empty className="flex-1">
            <EmptyHeader>
              <EmptyTitle>
                {localEnvironmentOff ? <T>This computer is off</T> : <T>No computer connected</T>}
              </EmptyTitle>
              <EmptyDescription>
                {localEnvironmentOff ? (
                  <T>Turn it back on, or connect a different computer.</T>
                ) : dockyardCloud ? (
                  <T>
                    Sign in with <Var>{forgeName}</Var> when you open D7 on a computer. Your threads
                    and projects sync automatically.
                  </T>
                ) : cloudEnabled ? (
                  <T>Your agents run on your computer.</T>
                ) : (
                  <T>Your agents run on your computer. Start T3 Code there first.</T>
                )}
              </EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              {localEnvironmentOff || dockyardCloud ? (
                <Button render={<Link to="/settings/connections" />} size="sm">
                  <T>Open Environments</T>
                </Button>
              ) : (
                <ol className="w-full space-y-4 text-left">
                  {cloudEnabled ? <T3ConnectSteps /> : <PairingSteps />}
                </ol>
              )}
            </EmptyContent>
          </Empty>
        )}
      </div>
    </SidebarInset>
  );
}

function T3ConnectSteps() {
  const { isLoaded, isSignedIn } = useAuth({ treatPendingAsSignedOut: false });
  const loadFailed = useClerkLoadFailed();
  const { openAuthPrompt } = useT3ConnectAuthPrompt();
  // The connection runtime adds compatible computers by itself, which unmounts this screen.
  // A checkbox adds one it left out: a computer removed on this device earlier.
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<EnvironmentId>>(() => new Set());
  return (
    <>
      <SetupStep number={1}>
        {loadFailed ? (
          <Button size="sm" onClick={retryClerkLoad}>
            <T>Retry sign-in</T>
          </Button>
        ) : isSignedIn ? (
          <p className="flex items-center gap-1.5 text-muted-foreground">
            <CheckIcon className="size-4" />
            <T>Signed in</T>
          </p>
        ) : (
          <Button size="sm" disabled={!isLoaded} onClick={openAuthPrompt}>
            <T>Sign in</T>
          </Button>
        )}
      </SetupStep>
      <SetupStep number={2}>
        <RunOnComputer command="t3 connect" />
        {isSignedIn ? (
          <div className="mt-4 space-y-1.5">
            <CloudEnvironmentConnectRows
              primaryEnvironmentId={null}
              savedEnvironments={[]}
              refreshWhileEmpty
              selection={{
                selectedIds,
                onChange: (environmentId, selected) =>
                  setSelectedIds((current) => {
                    const next = new Set(current);
                    if (selected) next.add(environmentId);
                    else next.delete(environmentId);
                    return next;
                  }),
              }}
              empty={
                <p className="text-xs text-muted-foreground">
                  <T>Waiting for your computer…</T>
                </p>
              }
            />
          </div>
        ) : null}
      </SetupStep>
    </>
  );
}

function PairingSteps() {
  return (
    <>
      <SetupStep number={1}>
        <RunOnComputer command="t3 pair" />
      </SetupStep>
      <SetupStep number={2}>
        <Button render={<Link to="/settings/connections" />} size="sm">
          <T>Add pairing link</T>
        </Button>
      </SetupStep>
    </>
  );
}

function SetupStep({
  number,
  children,
}: {
  readonly number: number;
  readonly children: ReactNode;
}) {
  return (
    <li className="flex gap-3">
      <span className="w-2 shrink-0 pt-1 text-muted-foreground">{number}</span>
      <div className="min-w-0 flex-1">{children}</div>
    </li>
  );
}

function RunOnComputer({ command }: { readonly command: string }) {
  return (
    <>
      <p>
        <T>Run on your computer:</T>
      </p>
      <InstallT3Commands command={command} className="mt-2" />
      <a
        className="mt-2 inline-block text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground"
        href={DESKTOP_DOWNLOAD_URL}
        target="_blank"
        rel="noreferrer noopener"
      >
        <T>Or download the desktop app</T>
      </a>
    </>
  );
}
