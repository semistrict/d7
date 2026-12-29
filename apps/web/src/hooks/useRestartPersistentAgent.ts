import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  buildPersistentAgentRestartPrompt,
  buildWorkstreamCoordinatorPrompt,
  sanitizeWorkstreamCoordinatorModelSelection,
  type WorkstreamCoordinatorHandoff,
} from "@t3tools/client-runtime/workstreams";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";

import { setWorkstreamCoordinator } from "~/components/cloud/multiplayer/multiplayerApi";
import {
  applyWorkstreamThreadsUpdated,
  getThreadAccessSnapshot,
  getWorkstreamsSnapshot,
} from "~/components/cloud/multiplayer/multiplayerLiveStore";
import {
  resolveCoordinatorModelSelection,
  useLaunchOnTarget,
  type LaunchTarget,
} from "~/components/cloud/multiplayer/threadLaunchTarget";
import { toastManager } from "~/components/ui/toast";
import { newMessageId } from "~/lib/utils";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { readProjects } from "~/state/entities";
import { environmentPresentations } from "~/state/presentation";
import { environmentServerConfigsAtom } from "~/state/server";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";

export function useRestartPersistentAgent() {
  const gt = useGT();
  const navigate = useNavigate();
  const launchOnTarget = useLaunchOnTarget();
  const assumeIdentity = useAtomCommand(threadEnvironment.assumePersistentIdentity, {
    reportFailure: false,
  });
  const startTurn = useAtomCommand(threadEnvironment.startTurn, { reportFailure: false });
  const interruptTurn = useAtomCommand(threadEnvironment.interruptTurn, { reportFailure: false });
  const settleThread = useAtomCommand(threadEnvironment.settle, { reportFailure: false });

  return async (thread: EnvironmentThreadShell): Promise<boolean> => {
    const identity = thread.persistentIdentity;
    if (!identity) return false;

    const allWorkstreams = getWorkstreamsSnapshot();
    const coordinatedWorkstreams = allWorkstreams.filter(
      (ws) => ws.status !== "archived" && ws.coordinator?.threadId === thread.id,
    );
    const linkedWorkstreamIds = new Set(
      (getThreadAccessSnapshot(thread.id)?.linkedWorkstreams ?? []).map((ref) => ref.id),
    );
    // Unify standalone persistent agents with their linked workstream when that workstream has no active lease.
    const targetWorkstreams =
      coordinatedWorkstreams.length > 0
        ? coordinatedWorkstreams
        : allWorkstreams.filter(
            (ws) =>
              ws.status !== "archived" &&
              linkedWorkstreamIds.has(ws.id) &&
              (!ws.coordinator?.threadId || ws.coordinator.leaseState === "released"),
          );
    const primaryWorkstream = targetWorkstreams[0] ?? null;
    const project =
      primaryWorkstream !== null
        ? undefined
        : readProjects().find(
            (candidate) =>
              candidate.environmentId === thread.environmentId && candidate.id === thread.projectId,
          );
    const target: LaunchTarget =
      project && project.isScratch !== true
        ? { kind: "project", project }
        : { kind: "scratch", environmentId: thread.environmentId };
    const coordinatorModelSelection = primaryWorkstream
      ? resolveCoordinatorModelSelection(
          appAtomRegistry
            .get(environmentPresentations.providersByEnvironmentAtom)
            .get(thread.environmentId) ?? [],
          appAtomRegistry.get(environmentServerConfigsAtom).get(thread.environmentId),
          null,
          primaryWorkstream.threadDefaults,
          primaryWorkstream.coordinatorModelSelection,
          thread.modelSelection,
        )
      : null;

    const launched = await launchOnTarget(target, {
      title: identity.name,
      base: null,
      ...(primaryWorkstream !== null || thread.worktreePath === null
        ? { workspaceMode: "root" as const }
        : {}),
      ...(primaryWorkstream !== null ? { threadDefaults: primaryWorkstream.threadDefaults } : {}),
      ...(coordinatorModelSelection ? { modelSelection: coordinatorModelSelection } : {}),
    });
    if (!launched.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not restart persistent agent`,
        description: gt`Failed to start a new thread on this environment.`,
      });
      return false;
    }

    const assumed = await assumeIdentity({
      environmentId: launched.environmentId,
      input: {
        threadId: launched.threadId,
        sourceThreadId: thread.id,
      },
    });
    if (assumed._tag !== "Success") {
      toastManager.add({
        type: "error",
        title: gt`Could not transfer agent identity`,
        description: gt`The new thread started, but the persistent identity could not be moved.`,
      });
      return false;
    }

    const persistedModelSelection =
      sanitizeWorkstreamCoordinatorModelSelection(coordinatorModelSelection);
    let primaryHandoff: WorkstreamCoordinatorHandoff | null = null;
    for (const workstream of targetWorkstreams) {
      const updated = await setWorkstreamCoordinator(workstream.id, {
        threadId: launched.threadId,
        environmentId: launched.environmentId,
        title: identity.name,
        branch: launched.branch,
        avatarSeed: identity.avatarSeed,
        ...(!workstream.coordinatorModelSelection && persistedModelSelection
          ? { modelSelection: persistedModelSelection }
          : {}),
      });
      if (updated.ok) {
        applyWorkstreamThreadsUpdated(
          workstream.id,
          updated.data.threads,
          updated.data.workstream,
          updated.data.coordinatorThread,
        );
        if (primaryHandoff === null && updated.data.handoff) {
          primaryHandoff = updated.data.handoff;
        }
      }
    }

    const prompt = primaryWorkstream
      ? buildWorkstreamCoordinatorPrompt({
          workstream: primaryWorkstream,
          mode: "restart",
          previousThreadId: thread.id,
          handoff: primaryHandoff,
        })
      : buildPersistentAgentRestartPrompt({
          name: identity.name,
          description: identity.description,
          previousThreadId: thread.id,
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

    void interruptTurn({
      environmentId: thread.environmentId,
      input: { threadId: thread.id },
    });
    void settleThread({
      environmentId: thread.environmentId,
      input: { threadId: thread.id },
    });

    void navigate({
      to: "/$environmentId/$threadId",
      params: {
        environmentId: launched.environmentId,
        threadId: launched.threadId,
      },
    });
    return true;
  };
}
