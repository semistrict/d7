import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  createContext,
  lazy,
  Suspense,
  useEffect,
  useEffectEvent,
  useRef,
  type ReactNode,
} from "react";

import { isCommandPaletteOpen } from "~/commandPaletteBus";
import { isElectron } from "~/env";
import { useActiveCopyReferenceReader } from "~/hooks/useActiveCopyReferenceTarget";
import { useRightPanelSheetLayout } from "~/hooks/useRightPanelSheetLayout";
import { resolveShortcutCommand, shortcutLabelForCommand } from "~/keybindings";
import { trackRequiredChunkLoad } from "~/lib/chunkReloadGuard";
import { copyActiveReference } from "~/lib/copyThreadReference";
import { isTerminalFocused } from "~/lib/terminalFocus";
import { usePanelAnimationSettings, usePanelPresence } from "~/panelAnimations";
import {
  isRightPanelOpen,
  selectSelectedRightPanelSurface,
  selectThreadRightPanelState,
  useRightPanelStore,
  type PullRequestSurface,
  type RightPanelSurface,
} from "~/rightPanelStore";
import { isRightPanelShortcutBlockedByContextMenu } from "~/shortcuts/rightPanelShortcuts";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { primaryServerKeybindingsAtom } from "~/state/server";
import { TYPE_TO_FOCUS_FLOATING_LAYER_SELECTOR } from "../../chat/composerFocusRedirect";
import { RightPanelMaximizeControl } from "../../chat/PanelLayoutControls";
import { loadPullRequestDetailPanel } from "../../chat/rightPanelSurfacePreload";
import { PullRequestDetailGhost } from "../../pullRequest/PullRequestGhosts";
import { PullRequestMarkdownPanelContext } from "../../pullRequest/PullRequestMarkdown";
import { RightPanelSheet } from "../../RightPanelSheet";
import { RightPanelTabs, type RightPanelTabsHandle } from "../../RightPanelTabs";

const PullRequestDetailPanel = lazy(() => trackRequiredChunkLoad(loadPullRequestDetailPanel));

const EMPTY_SET: ReadonlySet<string> = new Set();
const EMPTY_RECORD = {};
const EMPTY_MAP: ReadonlyMap<string, string> = new Map();

/** Provides the active workstream's inline right panel ref to workstream markdown and PR rows. */
export const WorkstreamPanelRefContext = createContext<ScopedThreadRef | null>(null);

function hasBlockingFloatingLayer(useSheetLayout: boolean): boolean {
  for (const layer of document.querySelectorAll(TYPE_TO_FOCUS_FLOATING_LAYER_SELECTOR)) {
    if (
      useSheetLayout &&
      layer.matches('[data-slot="sheet-popup"]') &&
      layer.querySelector('[data-preview-panel-mode="sheet"]') !== null
    ) {
      continue;
    }
    return true;
  }
  return false;
}

export function WorkstreamPullRequestPanel({
  rightPanelRef,
  maximized,
  onToggleMaximized,
  onMaximize,
  onToggleRightPanel,
  panelToggleControls,
}: {
  readonly rightPanelRef: ScopedThreadRef;
  readonly maximized: boolean;
  readonly onToggleMaximized: () => void;
  readonly onMaximize: () => void;
  readonly onToggleRightPanel: () => void;
  readonly panelToggleControls: ReactNode;
}) {
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const useSheetLayout = useRightPanelSheetLayout();
  const rightPanelTabsRef = useRef<RightPanelTabsHandle>(null);

  const rightPanelState = useRightPanelStore((state) =>
    selectThreadRightPanelState(state.byThreadKey, rightPanelRef),
  );
  const selectedSurface = useRightPanelStore((state) =>
    selectSelectedRightPanelSurface(state.byThreadKey, rightPanelRef),
  );
  const selectedPullRequestSurface: PullRequestSurface | null =
    selectedSurface?.kind === "pull-request" ? selectedSurface : null;
  const activePullRequestSurface = rightPanelState.isOpen ? selectedPullRequestSurface : null;

  const { active: panelAnimationsActive, durationMs } = usePanelAnimationSettings();
  const presenceValue = {
    activeSurface: selectedPullRequestSurface,
    surfaces: rightPanelState.surfaces,
  };
  const presence = usePanelPresence(
    rightPanelState.isOpen && selectedPullRequestSurface !== null,
    presenceValue,
    panelAnimationsActive,
    rightPanelRef.threadId,
    durationMs,
  );
  const renderedSurface = presence.value?.activeSurface ?? null;
  const renderedSurfaces = presence.value?.surfaces ?? [];
  const panelEnvironmentId =
    (renderedSurface?.environmentId as EnvironmentId | undefined) ?? primaryEnvironmentId;

  const getShortcutContext = () => ({
    terminalFocus: isTerminalFocused(),
    terminalOpen: false,
    previewFocus: false,
    previewOpen: false,
    rightPanelOpen: isRightPanelOpen(rightPanelRef),
    modelPickerOpen: false,
    isWeb: !isElectron,
    isDesktop: isElectron,
  });

  const readActiveCopyTarget = useActiveCopyReferenceReader({
    panelRef: rightPanelRef,
    fallbackEnvironmentId: panelEnvironmentId,
    thread: null,
  });

  const closeSurfaces = (surfaces: readonly RightPanelSurface[]) => {
    useRightPanelStore.getState().closeSurfaces(
      rightPanelRef,
      surfaces.map((surface) => surface.id),
    );
  };

  const onRightPanelKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (event.defaultPrevented || isCommandPaletteOpen() || selectedPullRequestSurface === null) {
      return;
    }
    const command = resolveShortcutCommand(event, keybindings, {
      context: getShortcutContext(),
    });
    if (command === "thread.copyReference") {
      const target = readActiveCopyTarget();
      if (target === null) return;
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) void copyActiveReference(target, { notifySuccess: true });
      return;
    }
    if (command === "rightPanel.close" && !rightPanelState.isOpen) return;
    if (
      command !== "rightPanel.toggle" &&
      command !== "rightPanel.toggleMaximized" &&
      command !== "rightPanel.close"
    ) {
      return;
    }
    if (isRightPanelShortcutBlockedByContextMenu(command)) return;
    if (hasBlockingFloatingLayer(useSheetLayout)) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.repeat) return;
    if (command === "rightPanel.close") {
      if (!rightPanelTabsRef.current?.closeSelectedTabs()) {
        closeSurfaces([selectedPullRequestSurface]);
      }
    } else if (command === "rightPanel.toggleMaximized") {
      onToggleMaximized();
    } else {
      onToggleRightPanel();
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to document right panel shortcuts for the workstream view
  useEffect(() => {
    document.addEventListener("keydown", onRightPanelKeyDown);
    return () => document.removeEventListener("keydown", onRightPanelKeyDown);
  }, []);

  if (!presence.present || renderedSurface === null || panelEnvironmentId === null) {
    return null;
  }

  const layoutControls = (
    <div className="flex shrink-0 items-center gap-1 [-webkit-app-region:no-drag]">
      {useSheetLayout ? null : (
        <RightPanelMaximizeControl
          maximized={maximized}
          onToggle={onToggleMaximized}
          shortcutLabel={shortcutLabelForCommand(keybindings, "rightPanel.toggleMaximized")}
        />
      )}
      {panelToggleControls}
    </div>
  );

  const tabs = (
    <RightPanelTabs
      ref={rightPanelTabsRef}
      mode={useSheetLayout ? "sheet" : "inline"}
      open={rightPanelState.isOpen}
      maximized={useSheetLayout ? false : maximized}
      layoutControls={layoutControls}
      keybindings={keybindings}
      getShortcutContext={getShortcutContext}
      widthStorageKey="t3code:workstream-panel-width"
      defaultWidth={typeof window === "undefined" ? 640 : Math.floor(window.innerWidth / 2)}
      surfaces={renderedSurfaces}
      environmentId={panelEnvironmentId}
      activeSurfaceId={renderedSurface.id}
      pendingSurfaceIds={EMPTY_SET}
      previewSessions={EMPTY_RECORD}
      desktopByTabId={EMPTY_RECORD}
      terminalLabelsById={EMPTY_MAP}
      onActivate={(surface) => {
        useRightPanelStore.getState().activateSurface(rightPanelRef, surface.id);
      }}
      onCloseSurface={(surface) => closeSurfaces([surface])}
      onCloseSelectedSurfaces={closeSurfaces}
      onCloseOtherSurfaces={(surface) => {
        useRightPanelStore.getState().closeOtherSurfaces(rightPanelRef, surface.id);
      }}
      onCloseSurfacesToRight={(surface) => {
        useRightPanelStore.getState().closeSurfacesToRight(rightPanelRef, surface.id);
      }}
      onCloseAllSurfaces={() => {
        useRightPanelStore.getState().closeAllSurfaces(rightPanelRef);
      }}
      onMoveSurfaces={(surfaceIds, targetId) => {
        useRightPanelStore.getState().moveSurfaces(rightPanelRef, surfaceIds, targetId);
      }}
      onCopyFilePath={() => undefined}
      onAddBrowser={() => undefined}
      onAddBrowserInProfile={() => undefined}
      onAddTerminal={() => undefined}
      onAddDiff={() => undefined}
      onAddFiles={() => undefined}
      onAddPullRequest={() => undefined}
      onAddPullRequests={() => undefined}
      onAddDevice={() => undefined}
      browserAvailable={false}
      terminalAvailable={false}
      diffAvailable={false}
      filesAvailable={false}
      pullRequestAvailable={false}
      pullRequestsAvailable={false}
      deviceAvailable={false}
    >
      <PullRequestMarkdownPanelContext value={rightPanelRef}>
        <Suspense fallback={<PullRequestDetailGhost />}>
          <PullRequestDetailPanel
            key={`${scopedThreadKey(rightPanelRef)}:${renderedSurface.id}`}
            getShortcutContext={getShortcutContext}
            shortcutsEnabled={activePullRequestSurface?.id === renderedSurface.id}
            environmentId={panelEnvironmentId}
            revealUrl={renderedSurface.revealUrl}
            onRevealSettled={(revealUrl) => {
              useRightPanelStore
                .getState()
                .settlePullRequestReveal(rightPanelRef, renderedSurface.id, revealUrl);
            }}
            onSelectPullRequest={(reference) => {
              useRightPanelStore.getState().openPullRequest(rightPanelRef, {
                projectId: reference.projectId,
                repository: reference.repository,
                number: reference.number,
                ...(reference.host === undefined ? {} : { host: reference.host }),
                environmentId: panelEnvironmentId,
              });
            }}
            onGuideShown={useSheetLayout ? undefined : onMaximize}
            initialTab={renderedSurface.detailTab ?? "summary"}
            onTabChange={(tab) => {
              useRightPanelStore
                .getState()
                .setPullRequestDetailTab(rightPanelRef, renderedSurface.id, tab);
            }}
            reference={{
              projectId: renderedSurface.projectId as ProjectId,
              repository: renderedSurface.repository,
              number: renderedSurface.number,
              ...(renderedSurface.host === undefined ? {} : { host: renderedSurface.host }),
            }}
          />
        </Suspense>
      </PullRequestMarkdownPanelContext>
    </RightPanelTabs>
  );

  if (useSheetLayout) {
    return (
      <RightPanelSheet
        animationDurationMs={panelAnimationsActive ? durationMs : 0}
        open={rightPanelState.isOpen}
        onClose={() => useRightPanelStore.getState().close(rightPanelRef)}
      >
        {tabs}
      </RightPanelSheet>
    );
  }

  return tabs;
}
