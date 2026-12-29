import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { findHotbedPreviewTab } from "@t3tools/client-runtime/hotbed-commands";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { FILL_PREVIEW_VIEWPORT } from "@t3tools/contracts/preview";
import { useGT, useMessages } from "gt-react";

import { canOpenLinksInApp } from "../browser/browserLinkTarget";
import { openUrlInPreview } from "../browser/openFileInPreview";
import { getRenderedAppearance } from "../hooks/useTheme";
import { readLocalApi } from "../localApi";
import { previewNavStatus, readThreadPreviewState } from "../previewStateStore";
import { rightPanelHostRef, useRightPanelStore } from "../rightPanelStore";
import { previewEnvironment } from "../state/preview";
import { useAtomCommand } from "../state/use-atom-command";
import { stackedThreadToast, toastManager } from "../components/ui/toast";

export interface HotbedUrlClickEvent {
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
  readonly button: number;
}

/**
 * Opens a Hotbed Cockpit URL in the thread's right-side Browser surface (using ambient
 * Hotbed auth on desktop/server browsers), reusing any open tab already showing it, and
 * falling back to an external browser on modifier/middle clicks or unsupported contexts.
 */
export function useOpenHotbedUrl(threadRef: ScopedThreadRef | null) {
  const gt = useGT();
  const m = useMessages();
  const openPreview = useAtomCommand(previewEnvironment.open, {
    label: "hotbed cockpit preview",
  });

  const openExternalUrl = (url: string) => {
    void readLocalApi()
      ?.shell.openExternal(url)
      .catch((error: unknown) => {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Unable to open in browser`,
            description: thrownErrorMessage(error, m) ?? String(error),
          }),
        );
      });
  };

  const openHotbedUrl = async (url: string, event?: HotbedUrlClickEvent) => {
    const forceExternal =
      event !== undefined &&
      (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button === 1);
    if (threadRef === null || forceExternal || !canOpenLinksInApp(threadRef)) {
      openExternalUrl(url);
      return;
    }
    const hostRef = rightPanelHostRef(threadRef);
    const previewState = readThreadPreviewState(hostRef);
    const openTabs = Object.values(previewState.sessions)
      .filter((session) => !previewState.closingTabIds.has(session.tabId))
      .map((session) => ({
        tabId: session.tabId,
        navStatus: previewNavStatus(session, previewState.desktopByTabId[session.tabId] ?? null),
      }));
    const existingTab = findHotbedPreviewTab(openTabs, url);
    if (existingTab !== null) {
      useRightPanelStore.getState().openBrowser(hostRef, existingTab.tabId);
      return;
    }
    const outcome = await openUrlInPreview({
      threadRef,
      url,
      openPreview,
      presentation: "embedded",
      viewport: FILL_PREVIEW_VIEWPORT,
      colorScheme: getRenderedAppearance(),
    });
    if (outcome._tag === "Failure" && !isAtomCommandInterrupted(outcome)) {
      openExternalUrl(url);
    }
  };

  return { openHotbedUrl, openExternalUrl };
}
