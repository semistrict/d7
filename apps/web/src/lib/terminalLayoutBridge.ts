import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  TerminalLayout,
  TerminalLayoutAction,
  TerminalLayoutGroup,
  TerminalLayoutRequest,
} from "@t3tools/contracts/terminalLayout";

import {
  rightPanelHostRef,
  selectThreadRightPanelState,
  useRightPanelStore,
} from "../rightPanelStore";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { terminalEnvironment } from "../state/terminal";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "../terminalUiStateStore";
import { MAX_TERMINALS_PER_GROUP } from "../types";
import { createServerRequestBridge, WEB_CLIENT_ID } from "./serverRequestBridge";

const shownThreads = new Map<string, number>();

const drawerOf = (ref: ScopedThreadRef) =>
  selectThreadTerminalUiState(useTerminalUiStateStore.getState().terminalUiStateByThreadKey, ref);

const panelOf = (ref: ScopedThreadRef) =>
  selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ref);

const panelGroupsOf = (ref: ScopedThreadRef) =>
  panelOf(ref).surfaces.flatMap((surface) => (surface.kind === "terminal" ? [surface] : []));

const panelGroupWith = (ref: ScopedThreadRef, terminalId: string) =>
  panelGroupsOf(ref).find((group) => group.terminalIds.includes(terminalId));

function layoutGroup(
  terminalIds: readonly string[],
  activeTerminalId: string | null,
  direction: "horizontal" | "vertical" | undefined,
): TerminalLayoutGroup {
  return {
    terminalIds,
    activeTerminalId,
    ...(terminalIds.length > 1
      ? { split: direction === "vertical" ? ("down" as const) : ("right" as const) }
      : {}),
  };
}

function terminalLayout(ref: ScopedThreadRef): TerminalLayout {
  const drawer = drawerOf(ref);
  const panel = panelOf(ref);
  const shownPanelGroup = panel.isOpen
    ? panelGroupsOf(ref).find((group) => group.id === panel.activeSurfaceId)
    : undefined;
  return {
    viewing: shownThreads.has(scopedThreadKey(ref)) && document.visibilityState === "visible",
    drawerOpen: drawer.terminalOpen,
    activeTerminalId:
      (drawer.terminalOpen ? drawer.activeTerminalId : shownPanelGroup?.activeTerminalId) || null,
    drawer: drawer.terminalGroups.map((group) =>
      layoutGroup(
        group.terminalIds,
        group.terminalIds.includes(drawer.activeTerminalId)
          ? drawer.activeTerminalId
          : (group.terminalIds[0] ?? null),
        group.splitDirection,
      ),
    ),
    panel: panelGroupsOf(ref).map((group) =>
      layoutGroup(group.terminalIds, group.activeTerminalId, group.splitDirection),
    ),
  };
}

function placeTerminal(
  ref: ScopedThreadRef,
  { terminalId, placement, besideTerminalId }: Extract<TerminalLayoutAction, { _tag: "place" }>,
) {
  const panels = useRightPanelStore.getState();
  const drawer = useTerminalUiStateStore.getState();
  // A side chat borrows its parent's panel, which would run the terminal in the parent's thread.
  const hasPanel = rightPanelHostRef(ref) === ref;
  const direction = placement === "split-down" ? "vertical" : "horizontal";

  const splits = placement === "split-right" || placement === "split-down";
  const panelGroup =
    splits && besideTerminalId !== undefined ? panelGroupWith(ref, besideTerminalId) : undefined;

  if (panelGroup || (placement === "panel" && hasPanel)) {
    drawer.closeTerminal(ref, terminalId);
    if (panelGroup && panelGroup.terminalIds.length < MAX_TERMINALS_PER_GROUP) {
      panels.splitTerminal(ref, panelGroup.id, terminalId, direction, true);
    } else {
      panels.openTerminal(ref, terminalId, true);
    }
    return;
  }
  if (splits) {
    if (besideTerminalId !== undefined) {
      drawer.ensureTerminal(ref, besideTerminalId, { open: true, active: true });
    }
    const { terminalGroups, activeTerminalGroupId } = drawerOf(ref);
    const neighbours =
      terminalGroups
        .find((group) => group.id === activeTerminalGroupId)
        ?.terminalIds.filter((id) => id !== terminalId) ?? [];
    if (neighbours.length > 0 && neighbours.length < MAX_TERMINALS_PER_GROUP) {
      if (direction === "vertical") drawer.splitTerminalVertical(ref, terminalId);
      else drawer.splitTerminal(ref, terminalId);
      return;
    }
  }
  drawer.ensureTerminal(ref, terminalId, { open: true, active: true });
}

/** Never moves keyboard focus: the user may be typing somewhere else. */
export function applyTerminalLayoutAction(
  ref: ScopedThreadRef,
  action: TerminalLayoutAction,
): TerminalLayout {
  const panels = useRightPanelStore.getState();
  const drawer = useTerminalUiStateStore.getState();
  switch (action._tag) {
    case "inspect":
      break;
    case "place":
      placeTerminal(ref, action);
      break;
    case "show": {
      const { terminalId } = action;
      if (terminalId === undefined) {
        // An empty drawer would open with a terminal of its own.
        if (drawerOf(ref).terminalIds.length > 0) drawer.setTerminalOpen(ref, true);
        else {
          const [group] = panelGroupsOf(ref);
          if (group) panels.revealSurface(ref, group.id);
        }
        break;
      }
      const panelGroup = panelGroupWith(ref, terminalId);
      if (panelGroup) {
        panels.activateTerminal(ref, panelGroup.id, terminalId, true);
        panels.revealSurface(ref, panelGroup.id);
      } else {
        drawer.ensureTerminal(ref, terminalId, { open: true, active: true });
      }
      break;
    }
    case "hide":
      drawer.setTerminalOpen(ref, false);
      break;
  }
  return terminalLayout(ref);
}

const retainTerminalLayoutRequests = createServerRequestBridge({
  messages: (environmentId) =>
    terminalEnvironment.layoutRequests({ environmentId, input: { clientId: WEB_CLIENT_ID } }),
  requestsIn: (request: TerminalLayoutRequest) => [request],
  handle: (environmentId, { requestId, threadId, action }) => {
    const layout = applyTerminalLayoutAction(scopeThreadRef(environmentId, threadId), action);
    void runAtomCommand(
      appAtomRegistry,
      terminalEnvironment.respondLayout,
      { environmentId, input: { clientId: WEB_CLIENT_ID, requestId, layout } },
      { reportFailure: false },
    );
  },
});

/** Lets agents arrange terminals here while a chat is mounted, and tells them `ref` is on screen. */
export function retainTerminalLayoutBridge(ref: ScopedThreadRef): () => void {
  const threadKey = scopedThreadKey(ref);
  shownThreads.set(threadKey, (shownThreads.get(threadKey) ?? 0) + 1);
  const release = retainTerminalLayoutRequests(ref.environmentId);
  return () => {
    release();
    const shown = (shownThreads.get(threadKey) ?? 1) - 1;
    if (shown > 0) shownThreads.set(threadKey, shown);
    else shownThreads.delete(threadKey);
  };
}
