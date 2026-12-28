import {
  buildWorkstreamCoordinatorIdentity,
  buildWorkstreamCoordinatorPrompt,
  workstreamCoordinatorAvatarSeed,
  type WorkstreamCoordinatorLeaseState,
  type WorkstreamLinkedThread,
  type WorkstreamSummary,
} from "@t3tools/client-runtime/workstreams";
import { EnvironmentId, ThreadId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import type { WorkstreamThreadStatus } from "@t3tools/contracts/workstreams";
import { Link, useNavigate } from "@tanstack/react-router";
import { part, plural, T, useGT, Var } from "gt-react";
import { ArrowRightLeftIcon, PlayIcon, RefreshCwIcon, SquareIcon } from "lucide-react";
import { useState } from "react";

import { newMessageId } from "~/lib/utils";
import { useProjects, useQuietThreadShells } from "~/state/entities";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { PersistentAgentAvatar } from "../../PersistentAgentAvatar";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { Spinner } from "../../ui/spinner";
import { toastManager } from "../../ui/toast";
import { DockyardMemberAvatar } from "../DockyardMemberAvatar";
import { clearWorkstreamCoordinator, setWorkstreamCoordinator } from "./multiplayerApi";
import { applyWorkstreamThreadsUpdated, applyWorkstreamUpserted } from "./multiplayerLiveStore";
import {
  matchLocalProjectByRepoSlug,
  useLaunchOnTarget,
  type LaunchTarget,
} from "./threadLaunchTarget";
import {
  useCoordinatorLaunchSelection,
  WorkstreamCoordinatorLaunchControls,
} from "./WorkstreamCoordinatorLaunchControls";

function CoordinatorStatusBadge({
  status,
  leaseState,
}: {
  readonly status: WorkstreamThreadStatus | null;
  readonly leaseState: WorkstreamCoordinatorLeaseState | null;
}) {
  if (leaseState === "offline_grace") {
    return (
      <Badge variant="warning" size="sm">
        <T>Offline</T>
      </Badge>
    );
  }
  if (leaseState === "released") {
    return (
      <Badge variant="secondary" size="sm">
        <T>Available</T>
      </Badge>
    );
  }
  switch (status) {
    case "working":
      return (
        <Badge variant="info" size="sm">
          <T>Working</T>
        </Badge>
      );
    case "needs-user":
      return (
        <Badge variant="warning" size="sm">
          <T>Waiting for an answer</T>
        </Badge>
      );
    case "failed":
      return (
        <Badge variant="error" size="sm">
          <T>Failed</T>
        </Badge>
      );
    case "settled":
    case "archived":
    case "deleted":
      return (
        <Badge variant="secondary" size="sm">
          <T>Stopped</T>
        </Badge>
      );
    default:
      return (
        <Badge variant="success" size="sm">
          <T>Watching</T>
        </Badge>
      );
  }
}

export function WorkstreamCoordinatorCard({
  workstream,
  threads,
  currentUserId,
  canWrite,
}: {
  readonly workstream: WorkstreamSummary;
  readonly threads: ReadonlyArray<WorkstreamLinkedThread>;
  readonly currentUserId: string | null;
  readonly canWrite: boolean;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const projects = useProjects();
  const localShells = useQuietThreadShells();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const launchOnTarget = useLaunchOnTarget();
  const setPersistentIdentity = useAtomCommand(threadEnvironment.setPersistentIdentity, {
    reportFailure: false,
  });
  const assumePersistentIdentity = useAtomCommand(threadEnvironment.assumePersistentIdentity, {
    reportFailure: false,
  });
  const startTurn = useAtomCommand(threadEnvironment.startTurn, { reportFailure: false });
  const settleThread = useAtomCommand(threadEnvironment.settle, { reportFailure: false });
  const [busyAction, setBusyAction] = useState<"start" | "restart" | "takeover" | "stop" | null>(
    null,
  );

  const coordinator = workstream.coordinator ?? null;
  const leaseState = coordinator?.leaseState ?? null;
  const isReleased = leaseState === "released";
  const isOfflineGrace = leaseState === "offline_grace";
  const unreadEventCount = coordinator?.unreadEventCount ?? 0;
  const leaseExpiryTime =
    isOfflineGrace && coordinator?.leaseExpiresAt
      ? new Date(coordinator.leaseExpiresAt).toLocaleTimeString(undefined, {
          hour: "2-digit",
          minute: "2-digit",
        })
      : null;
  const avatarSeed = coordinator?.avatarSeed || workstreamCoordinatorAvatarSeed(workstream.id);
  const identity = buildWorkstreamCoordinatorIdentity(workstream);
  const activeThreadId = isReleased ? null : (coordinator?.threadId ?? null);
  const linked = activeThreadId
    ? (threads.find((thread) => thread.threadId === activeThreadId) ?? null)
    : null;
  const status = linked?.report?.status ?? null;
  const threadGone = status === "settled" || status === "archived" || status === "deleted";
  const isOwner =
    activeThreadId !== null && currentUserId !== null && coordinator?.ownerUserId === currentUserId;
  const canOpen =
    activeThreadId !== null &&
    (linked ? linked.myRole !== "none" : isOwner) &&
    (linked?.environmentId ?? coordinator?.environmentId) != null;
  const openEnvironmentId = linked?.environmentId ?? coordinator?.environmentId ?? null;
  const isArchived = workstream.status === "archived";
  const launchSelection = useCoordinatorLaunchSelection({
    preferredEnvironmentId: openEnvironmentId
      ? EnvironmentId.make(openEnvironmentId)
      : primaryEnvironmentId,
  });

  const resolveLaunchTarget = (): LaunchTarget | null => {
    const chosenEnvId = launchSelection.selectedEnvironmentId ?? primaryEnvironmentId;
    const usableProjects = projects.filter(
      (project) => project.archivedAt == null && project.isScratch !== true,
    );
    if (chosenEnvId) {
      const envProjects = usableProjects.filter((project) => project.environmentId === chosenEnvId);
      for (const repo of workstream.projectRepos ?? []) {
        const matched = matchLocalProjectByRepoSlug(repo, envProjects, chosenEnvId);
        if (matched) return { kind: "project", project: matched };
      }
      if (envProjects[0]) return { kind: "project", project: envProjects[0] };
      return { kind: "scratch", environmentId: chosenEnvId };
    }
    for (const repo of workstream.projectRepos ?? []) {
      const matched = matchLocalProjectByRepoSlug(repo, usableProjects, primaryEnvironmentId);
      if (matched) return { kind: "project", project: matched };
    }
    const primaryProject =
      usableProjects.find(
        (project) =>
          primaryEnvironmentId !== null && project.environmentId === primaryEnvironmentId,
      ) ?? usableProjects[0];
    if (primaryProject) return { kind: "project", project: primaryProject };
    if (primaryEnvironmentId) return { kind: "scratch", environmentId: primaryEnvironmentId };
    return null;
  };

  const handleAssignCoordinator = async (mode: "start" | "restart" | "takeover") => {
    if (busyAction !== null || !canWrite || isArchived) return;
    const target = resolveLaunchTarget();
    if (!target) {
      toastManager.add({
        type: "info",
        title: gt`No connected environment available`,
        description: gt`Open Dockyard 7 on a connected computer to run the workstream coordinator.`,
      });
      return;
    }

    setBusyAction(mode);
    const launched = await launchOnTarget(target, {
      title: identity.name,
      base: null,
      threadDefaults: workstream.threadDefaults,
      ...(launchSelection.modelSelection ? { modelSelection: launchSelection.modelSelection } : {}),
    });
    if (!launched.ok) {
      setBusyAction(null);
      toastManager.add({
        type: "error",
        title: gt`Could not start coordinator`,
        description: gt`Open Dockyard 7 on a connected computer and make sure a provider is ready.`,
      });
      return;
    }

    const previousThreadId = activeThreadId;
    const previousLocalShell =
      mode === "restart" && previousThreadId
        ? localShells.find(
            (shell) =>
              shell.id === previousThreadId && shell.environmentId === launched.environmentId,
          )
        : undefined;

    if (previousLocalShell?.persistentIdentity) {
      const assumed = await assumePersistentIdentity({
        environmentId: launched.environmentId,
        input: {
          threadId: launched.threadId,
          sourceThreadId: previousLocalShell.id,
        },
      });
      if (assumed._tag !== "Success") {
        await setPersistentIdentity({
          environmentId: launched.environmentId,
          input: {
            threadId: launched.threadId,
            persistentIdentity: {
              name: TrimmedNonEmptyString.make(identity.name),
              description: TrimmedNonEmptyString.make(identity.description),
              avatarSeed: TrimmedNonEmptyString.make(identity.avatarSeed),
            },
          },
        });
      }
    } else {
      await setPersistentIdentity({
        environmentId: launched.environmentId,
        input: {
          threadId: launched.threadId,
          persistentIdentity: {
            name: TrimmedNonEmptyString.make(identity.name),
            description: TrimmedNonEmptyString.make(identity.description),
            avatarSeed: TrimmedNonEmptyString.make(identity.avatarSeed),
          },
        },
      });
    }

    const assigned = await setWorkstreamCoordinator(workstream.id, {
      threadId: launched.threadId,
      environmentId: launched.environmentId,
      title: identity.name,
      branch: launched.branch,
      avatarSeed: identity.avatarSeed,
    });
    setBusyAction(null);

    if (!assigned.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not assign coordinator`,
        description: assigned.error,
      });
      return;
    }

    applyWorkstreamThreadsUpdated(workstream.id, assigned.data.threads, assigned.data.workstream);

    if (previousLocalShell && previousLocalShell.id !== launched.threadId) {
      void settleThread({
        environmentId: previousLocalShell.environmentId,
        input: { threadId: previousLocalShell.id },
      });
    }

    const prompt = buildWorkstreamCoordinatorPrompt({
      workstream,
      mode: isReleased ? "takeover" : mode,
      previousThreadId: assigned.data.previousThreadId ?? previousThreadId,
      previousOwnerDisplayName:
        coordinator?.ownerDisplayName ?? coordinator?.previousOwnerDisplayName,
      handoff: assigned.data.handoff,
    });
    void startTurn({
      environmentId: launched.environmentId,
      input: {
        threadId: launched.threadId,
        message: {
          messageId: newMessageId(),
          role: "user",
          text: prompt,
          attachments: [],
        },
        runtimeMode: launched.runtimeMode,
        interactionMode: launched.interactionMode,
      },
    });

    void navigate({
      to: "/$environmentId/$threadId",
      params: {
        environmentId: launched.environmentId,
        threadId: launched.threadId,
      },
    });
  };

  const handleStopCoordinator = async () => {
    if (busyAction !== null || !canWrite || !activeThreadId) return;
    setBusyAction("stop");
    const result = await clearWorkstreamCoordinator(workstream.id);
    setBusyAction(null);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not stop coordinator`,
        description: result.error,
      });
      return;
    }
    applyWorkstreamUpserted(result.data.workstream);
    if (isOwner && openEnvironmentId) {
      const local = localShells.find(
        (shell) => shell.id === activeThreadId && shell.environmentId === openEnvironmentId,
      );
      if (local?.persistentIdentity) {
        void setPersistentIdentity({
          environmentId: local.environmentId,
          input: { threadId: ThreadId.make(activeThreadId), persistentIdentity: null },
        });
      }
    }
  };

  const coordinatorInfo = (
    <>
      <PersistentAgentAvatar
        seed={avatarSeed}
        name={identity.name}
        size={30}
        className="rounded-md"
      />
      <div className="flex min-w-0 flex-col gap-0.5">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-xs font-semibold text-foreground group-hover:underline">
            <T>Coordinator</T>
          </h2>
          {activeThreadId || isReleased ? (
            <CoordinatorStatusBadge status={status} leaseState={leaseState} />
          ) : null}
          {unreadEventCount > 0 && (isOfflineGrace || isReleased) ? (
            <Badge variant="outline" size="sm">
              {gt`${plural(
                { count: unreadEventCount },
                {
                  one: part`${{ count: unreadEventCount }} queued event`,
                  other: part`${{ count: unreadEventCount }} queued events`,
                },
              )}`}
            </Badge>
          ) : null}
        </div>
        {activeThreadId ? (
          <div className="flex flex-col gap-0.5">
            <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <DockyardMemberAvatar
                displayName={coordinator?.ownerDisplayName ?? gt`Member`}
                avatarUrl={coordinator?.ownerAvatarUrl}
                size="xs"
              />
              <span className="truncate">
                {leaseExpiryTime ? (
                  <T>
                    Run by <Var>{coordinator?.ownerDisplayName ?? gt`a teammate`}</Var> · offline
                    until <Var>{leaseExpiryTime}</Var>
                  </T>
                ) : (
                  <T>
                    Run by <Var>{coordinator?.ownerDisplayName ?? gt`a teammate`}</Var>
                  </T>
                )}
              </span>
            </div>
            {coordinator?.checkpoint?.currentFocus ? (
              <p className="truncate text-2xs text-muted-foreground">
                {coordinator.checkpoint.currentFocus}
              </p>
            ) : null}
          </div>
        ) : isReleased ? (
          <div className="flex flex-col gap-0.5">
            <p className="text-xs text-muted-foreground">
              {coordinator?.previousOwnerDisplayName ? (
                <T>
                  Previous machine offline (<Var>{coordinator.previousOwnerDisplayName}</Var>).
                  Ready to resume with saved state.
                </T>
              ) : (
                <T>Previous machine offline. Ready to resume with saved state.</T>
              )}
            </p>
            {coordinator?.checkpoint?.currentFocus ? (
              <p className="truncate text-2xs text-muted-foreground">
                {coordinator.checkpoint.currentFocus}
              </p>
            ) : null}
          </div>
        ) : (
          <p className="text-xs text-muted-foreground">
            <T>Keeps tasks, checks, and linked threads accurate and in flight.</T>
          </p>
        )}
      </div>
    </>
  );

  return (
    <section
      data-workstream-coordinator="true"
      className="flex flex-wrap items-center justify-between gap-2 overflow-hidden rounded-lg border border-border bg-card"
    >
      {canOpen && openEnvironmentId && activeThreadId ? (
        <Link
          to="/$environmentId/$threadId"
          params={{ environmentId: openEnvironmentId, threadId: activeThreadId }}
          data-workstream-coordinator-open="true"
          className="group flex min-w-0 flex-1 items-center gap-3 py-3 pl-4 pr-2 transition-colors hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          {coordinatorInfo}
        </Link>
      ) : (
        <div className="flex min-w-0 flex-1 items-center gap-3 py-3 pl-4 pr-2">
          {coordinatorInfo}
        </div>
      )}

      {!isArchived ? (
        <div className="flex flex-wrap items-center gap-1.5 py-3 pr-4 pl-2">
          {canWrite ? (
            <WorkstreamCoordinatorLaunchControls
              selection={launchSelection}
              disabled={busyAction !== null}
            />
          ) : null}
          {!activeThreadId ? (
            canWrite ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                data-workstream-coordinator-start="true"
                disabled={busyAction !== null}
                aria-busy={busyAction === "start"}
                onClick={() => void handleAssignCoordinator("start")}
              >
                {busyAction === "start" ? <Spinner size="xs" /> : <PlayIcon />}
                <T>Start coordinator</T>
              </Button>
            ) : null
          ) : (
            <>
              {canWrite ? (
                isOwner ? (
                  <Button
                    type="button"
                    size="xs"
                    variant={threadGone ? "outline" : "ghost-muted"}
                    data-workstream-coordinator-restart="true"
                    disabled={busyAction !== null}
                    aria-busy={busyAction === "restart"}
                    onClick={() => void handleAssignCoordinator("restart")}
                  >
                    {busyAction === "restart" ? (
                      <Spinner size="xs" />
                    ) : threadGone ? (
                      <PlayIcon />
                    ) : (
                      <RefreshCwIcon />
                    )}
                    {threadGone ? <T>Start coordinator</T> : <T>Restart fresh</T>}
                  </Button>
                ) : (
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    data-workstream-coordinator-takeover="true"
                    disabled={busyAction !== null}
                    aria-busy={busyAction === "takeover"}
                    onClick={() => void handleAssignCoordinator("takeover")}
                  >
                    {busyAction === "takeover" ? <Spinner size="xs" /> : <ArrowRightLeftIcon />}
                    <T>Take over</T>
                  </Button>
                )
              ) : null}
              {canWrite ? (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost-muted"
                  data-workstream-coordinator-stop="true"
                  disabled={busyAction !== null}
                  aria-busy={busyAction === "stop"}
                  onClick={() => void handleStopCoordinator()}
                >
                  {busyAction === "stop" ? <Spinner size="xs" /> : <SquareIcon />}
                  <T>Stop</T>
                </Button>
              ) : null}
            </>
          )}
        </div>
      ) : null}
    </section>
  );
}
