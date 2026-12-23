import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { MessageAuthorAttribution } from "@t3tools/contracts/composerContext";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import { isPluginSidePanel } from "@t3tools/contracts/sidePanel";
import { useNavigate, useRouter } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { useRef } from "react";
import { useComposerDraftStore } from "~/composerDraftStore";
import { useStableCallback } from "~/hooks/useStableCallback";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useProjects, waitForThreadShell } from "~/state/entities";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { environmentServerConfigsAtom } from "~/state/server";
import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { buildThreadRouteParams } from "~/threadRoutes";
import { toastManager } from "../../ui/toast";
import { getThreadForkSource } from "./multiplayerApi";
import { parseSyncedThreadSnapshot, type SharedThreadStreamState } from "./SharedThreadView.logic";
import { buildSharedThreadFork } from "./sharedThreadFork.logic";
import {
  matchLocalProjectByRepoSlug,
  useLaunchOnTarget,
  type LaunchTarget,
} from "./threadLaunchTarget";

/**
 * Forks a teammate's thread from one of its messages into the viewer's own thread. The thread
 * runs on its owner's machine, so the conversation is copied and the fork runs on the viewer's.
 */
export function useForkSharedThread(source: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly title: string;
  readonly owner: MessageAuthorAttribution;
  readonly stream: SharedThreadStreamState;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const router = useRouter();
  const projects = useProjects();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const launchOnTarget = useLaunchOnTarget();
  const setSidePanel = useOrchestrationCommand(threadEnvironment.setSidePanel, {
    reportFailure: false,
  });
  const inFlightRef = useRef(false);

  /** Resolves to why the fork failed, or null once it exists. */
  const fork = async (target: OrchestrationV2ProjectedTurnItem): Promise<string | null> => {
    const { projection, partial } = source.stream;
    if (projection === null) return gt`This thread is still loading.`;
    const configs = appAtomRegistry.get(environmentServerConfigsAtom);
    if (configs.size === 0) return gt`Open Dockyard 7 on your computer, then fork again.`;
    const supported = [...configs].flatMap(([id, config]) =>
      config.environment.capabilities.threadLaunchHistory === true ? [id] : [],
    );
    const fallbackEnvironmentId =
      supported.find((id) => id === primaryEnvironmentId) ?? supported[0];
    if (fallbackEnvironmentId === undefined) {
      return gt`Update Dockyard 7 on your computer, then fork again.`;
    }

    const synced = await getThreadForkSource(source.threadId, source.environmentId);
    const notSynced = gt`Part of this conversation has not synced to Dockyard 7 yet. Try again in a moment.`;
    // Until the owner's machine first syncs the thread, nothing says which repository it works on.
    if (!synced.ok) return synced.status === 404 ? notSynced : synced.error;
    const forked = buildSharedThreadFork({
      target,
      live: projection,
      liveIsWhole: partial === null,
      synced: parseSyncedThreadSnapshot(synced.data.snapshot)?.projection ?? null,
      owner: source.owner,
    });
    if (forked === null) return notSynced;

    const { repository } = synced.data;
    const project = matchLocalProjectByRepoSlug(
      repository,
      projects.filter((candidate) => supported.includes(candidate.environmentId)),
      primaryEnvironmentId,
    );
    const launchTarget: LaunchTarget = project
      ? { kind: "project", project }
      : { kind: "scratch", environmentId: fallbackEnvironmentId };
    const { branch } = projection.thread;
    const sourcePathname = router.latestLocation.pathname;
    const launched = await launchOnTarget(launchTarget, {
      title: gt`${{ title: source.title }} fork`,
      base: branch === null ? null : { branch, fromOrigin: true },
      history: forked.history,
    });
    if (!launched.ok) {
      return gt`Dockyard 7 on your computer could not start the thread. Check that it is running and has a provider set up.`;
    }

    const threadRef = scopeThreadRef(launched.environmentId, launched.threadId);
    if (forked.prompt !== null) {
      useComposerDraftStore.getState().setPrompt(threadRef, forked.prompt);
    }
    if (project === null && repository !== null) {
      toastManager.add({
        type: "info",
        title: gt`Forked without a project`,
        description: gt`None of your projects uses ${{ repository }}. Add it to work on the code.`,
      });
    } else if (project !== null && branch !== null && !launched.startedFromBase) {
      toastManager.add({
        type: "info",
        title: gt`Branch not found`,
        description: gt`The fork starts from your current commit because ${{ branch }} is not in your checkout or on its remote.`,
      });
    }
    if (!(await waitForThreadShell(threadRef))) {
      return gt`The fork was created, but it has not reached this window yet. Open it from the sidebar.`;
    }
    if (configs.get(launched.environmentId)?.environment.capabilities.sidePanels === true) {
      for (const panel of projection.thread.sidePanels ?? []) {
        // The other thread's local pages are on its owner's machine.
        if (isPluginSidePanel(panel)) continue;
        const { id, name, url } = panel;
        const added = await setSidePanel({
          environmentId: launched.environmentId,
          input: {
            threadId: launched.threadId,
            panelId: id,
            panel: { name, url, copyPending: true },
          },
        });
        if (added._tag === "Failure") {
          toastManager.add({ type: "warning", title: gt`Could not add ${{ panel: name }}` });
        }
      }
    }
    if (router.latestLocation.pathname === sourcePathname) {
      await navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(threadRef),
      });
    }
    return null;
  };

  return useStableCallback(async (target: OrchestrationV2ProjectedTurnItem) => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    const failure = await fork(target);
    inFlightRef.current = false;
    if (failure !== null) {
      toastManager.add({ type: "error", title: gt`Could not fork thread`, description: failure });
    }
  });
}
