import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { previewPdfAssetUrl } from "@t3tools/shared/preview";
import { T, useGT } from "gt-react";
import { ChevronLeftIcon, ExternalLinkIcon, RefreshCwIcon } from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { BrowserSurfaceSlot } from "~/browser/BrowserSurfaceSlot";
import { resolveExternalServerUrl } from "~/browser/browserTargetResolver";
import { previewRuntimeTabId } from "~/browser/previewRuntimeTabId";
import { useRendersServerTabNatively } from "~/browser/previewRuntime";
import { ServerBrowserSurface, type ServerBrowserHandle } from "~/browser/ServerBrowserSurface";
import { Button } from "~/components/ui/button";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { Spinner } from "~/components/ui/spinner";
import { useRenderedAppearance } from "~/hooks/useTheme";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { cn } from "~/lib/utils";
import { ensureLocalApi } from "~/localApi";
import {
  previewNavStatus,
  updatePreviewServerSnapshot,
  useThreadPreviewState,
} from "~/previewStateStore";
import { useEnvironmentHttpBaseUrl } from "~/state/environments";
import { previewEnvironment } from "~/state/preview";
import { useAtomCommand } from "~/state/use-atom-command";
import { textDirection } from "~/textDirection";

import { previewBridge } from "./previewBridge";
import { subscribePreviewAction } from "./previewActionBus";
import { PreviewUnreachable } from "./PreviewUnreachable";
import { showPreviewPopup } from "./showPreviewPopup";
import { usePreviewSession } from "./usePreviewSession";

const localApi = typeof window === "undefined" ? null : ensureLocalApi();

function embeddedTitle(navStatus: ReturnType<typeof previewNavStatus>, fallback: string): string {
  if (navStatus._tag === "Idle") return fallback;
  const trimmed = navStatus.title.trim();
  if (trimmed.length > 0) return trimmed;
  try {
    return new URL(navStatus.url).host || fallback;
  } catch {
    return fallback;
  }
}

export function EmbeddedPreviewView({
  threadRef,
  tabId: requestedTabId,
  visible,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly tabId?: string | null;
  readonly visible: boolean;
}) {
  const gt = useGT();
  const previewState = useThreadPreviewState(threadRef);
  const environmentHttpBaseUrl = useEnvironmentHttpBaseUrl(threadRef.environmentId);
  const adjust = useAtomCommand(previewEnvironment.adjust, {
    label: "embedded preview theme sync",
    reportFailure: false,
  });
  const renderedAppearance = useRenderedAppearance();

  usePreviewSession(threadRef);

  const tabId = requestedTabId ?? previewState.activeTabId;
  const runtimeTabId = tabId
    ? previewRuntimeTabId(threadRef, previewState.serverEpoch, tabId)
    : null;
  const snapshot = tabId ? (previewState.sessions[tabId] ?? null) : null;
  const nativeServerTab = useRendersServerTabNatively(threadRef.environmentId, snapshot);
  const isServerTab = snapshot?.runtime === "server" && !nativeServerTab;
  const serverOwnsRendering = snapshot?.runtime === "server";
  const serverSurfaceRef = useRef<ServerBrowserHandle | null>(null);
  const [serverController, setServerController] = useState<
    "agent" | "you" | "another-viewer" | "unclaimed" | null
  >(null);
  const [serverControlledTabId, setServerControlledTabId] = useState<string | null>(null);
  const serverInputDisabled = isServerTab && serverControlledTabId !== runtimeTabId;
  const [serverStreamSettledTabId, setServerStreamSettledTabId] = useState<string | null>(null);
  const desktopOverlay =
    tabId && !isServerTab ? (previewState.desktopByTabId[tabId] ?? null) : null;
  const navStatus = previewNavStatus(snapshot, desktopOverlay);
  const url = navStatus._tag === "Idle" ? "" : navStatus.url;
  const loading = desktopOverlay?.loading ?? navStatus._tag === "Loading";
  const canGoBack = desktopOverlay?.canGoBack ?? snapshot?.canGoBack ?? false;
  const isUnreachable = navStatus._tag === "LoadFailed";
  const showEmptyState = navStatus._tag === "Idle";
  const serverStreamPending =
    isServerTab && !showEmptyState && !isUnreachable && serverStreamSettledTabId !== runtimeTabId;
  const title = embeddedTitle(navStatus, gt`Embedded page`);
  const activeColorScheme = serverOwnsRendering
    ? (snapshot?.colorScheme ?? "system")
    : (desktopOverlay?.colorScheme ?? snapshot?.colorScheme ?? "system");

  const hasSnapshot = snapshot !== null;
  // On shared server tabs, avoid background viewers contending over the active controller's theme.
  const canDriveTheme =
    !isServerTab || serverController === "you" || serverController === "unclaimed";
  const inFlightThemeRef = useRef<string | null>(null);
  const [inFlightThemeKey, setInFlightThemeKey] = useState<string | null>(null);

  const runThemeSync = useEffectEvent(
    (targetTabId: string, targetRuntimeTabId: string, appearance: "dark" | "light") => {
      const syncKey = `${targetRuntimeTabId}:${appearance}`;
      if (inFlightThemeRef.current === syncKey) return;
      inFlightThemeRef.current = syncKey;
      setInFlightThemeKey(syncKey);
      const finish = () => {
        if (inFlightThemeRef.current === syncKey) {
          inFlightThemeRef.current = null;
        }
        setInFlightThemeKey((current) => (current === syncKey ? null : current));
      };
      if (serverOwnsRendering) {
        void adjust({
          environmentId: threadRef.environmentId,
          input: {
            threadId: threadRef.threadId,
            tabId: targetTabId,
            colorScheme: appearance,
          },
        }).then((result) => {
          if (result._tag === "Success") {
            updatePreviewServerSnapshot(threadRef, result.value);
          }
          finish();
        }, finish);
      } else if (previewBridge) {
        void previewBridge.setColorScheme(targetRuntimeTabId, appearance).then(finish, finish);
      } else {
        finish();
      }
    },
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps embedded pages synchronized with the app's active light/dark theme
  useEffect(() => {
    if (!tabId || !runtimeTabId || !hasSnapshot || !canDriveTheme) return;
    if (activeColorScheme === renderedAppearance) return;
    if (inFlightThemeKey === `${runtimeTabId}:${renderedAppearance}`) return;
    runThemeSync(tabId, runtimeTabId, renderedAppearance);
  }, [
    activeColorScheme,
    canDriveTheme,
    hasSnapshot,
    inFlightThemeKey,
    renderedAppearance,
    runtimeTabId,
    tabId,
  ]);

  const handleRefresh = () => {
    if (isServerTab) serverSurfaceRef.current?.reload();
    else if (previewBridge && runtimeTabId) void previewBridge.refresh(runtimeTabId);
  };

  const handleBack = () => {
    if (isServerTab) serverSurfaceRef.current?.history(-1);
    else if (previewBridge && runtimeTabId) void previewBridge.goBack(runtimeTabId);
  };

  const handleForward = () => {
    if (isServerTab) serverSurfaceRef.current?.history(1);
    else if (previewBridge && runtimeTabId) void previewBridge.goForward(runtimeTabId);
  };

  const handleOpenExternal = () => {
    if (!localApi || !url) return;
    const externalUrl = isServerTab ? url : resolveExternalServerUrl(threadRef.environmentId, url);
    void localApi.shell.openExternal(externalUrl).catch(() => undefined);
  };

  const view = useOwnerWindow();
  const onPreviewAction = useEffectEvent(
    (action: Parameters<Parameters<typeof subscribePreviewAction>[0]>[0]) => {
      switch (action) {
        case "refresh":
          handleRefresh();
          return;
        case "back":
          handleBack();
          return;
        case "forward":
          handleForward();
          return;
        default:
          return;
      }
    },
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- handles refresh and history shortcuts while this embedded surface is visible
  useEffect(() => {
    if (!visible) return;
    return subscribePreviewAction((action) => onPreviewAction(action), view);
  }, [visible, view]);

  return (
    <div
      className="flex min-h-0 flex-1 flex-col bg-background"
      data-thread-key={scopedThreadKey(threadRef)}
      data-embedded-preview-view
    >
      <div className="flex shrink-0 items-center gap-1 border-b border-border px-2.5 py-1">
        {canGoBack ? (
          <SharedTooltipTrigger
            render={
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label={gt`Back`}
                disabled={serverInputDisabled}
                onClick={handleBack}
              />
            }
            label={gt`Back`}
          >
            <ChevronLeftIcon className="size-3.5" />
          </SharedTooltipTrigger>
        ) : null}
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <span
            className="min-w-0 truncate text-xs font-medium text-foreground"
            dir={textDirection(title)}
          >
            {title}
          </span>
          {loading || serverStreamPending ? <Spinner size="xs" /> : null}
        </div>
        <SharedTooltipTrigger
          render={
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={gt`Reload`}
              disabled={showEmptyState || serverInputDisabled}
              onClick={handleRefresh}
            />
          }
          label={gt`Reload`}
        >
          <RefreshCwIcon className="size-3.5" />
        </SharedTooltipTrigger>
        {localApi && url ? (
          <SharedTooltipTrigger
            render={
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label={gt`Open in external browser`}
                onClick={handleOpenExternal}
              />
            }
            label={gt`Open in external browser`}
          >
            <ExternalLinkIcon className="size-3.5" />
          </SharedTooltipTrigger>
        ) : null}
      </div>

      <div className="relative min-h-0 flex-1 overflow-hidden">
        {runtimeTabId && snapshot && isServerTab ? (
          <div className={cn("absolute inset-0", (showEmptyState || isUnreachable) && "invisible")}>
            <ServerBrowserSurface
              key={runtimeTabId}
              ref={serverSurfaceRef}
              environmentId={threadRef.environmentId}
              threadId={threadRef.threadId}
              tabId={snapshot.tabId}
              hideControlBar={snapshot.automationOwner === undefined}
              pdfUrl={
                navStatus._tag === "Success"
                  ? previewPdfAssetUrl(url, environmentHttpBaseUrl)
                  : null
              }
              visible={visible}
              onFirstFrame={() => setServerStreamSettledTabId(runtimeTabId)}
              onNoFrames={() => setServerStreamSettledTabId(runtimeTabId)}
              onControl={(control) => {
                setServerController(control?.controller ?? null);
                setServerControlledTabId(control?.controller === "you" ? runtimeTabId : null);
              }}
              onPopup={(popupTabId) => showPreviewPopup(threadRef, popupTabId, "panel")}
              className="absolute inset-0 h-full w-full"
            />
          </div>
        ) : runtimeTabId && snapshot && !showEmptyState ? (
          previewBridge ? (
            <BrowserSurfaceSlot
              key={runtimeTabId}
              tabId={runtimeTabId}
              visible={visible && !isUnreachable}
              className="absolute inset-0 h-full w-full"
            />
          ) : (
            <div className="flex h-full items-center justify-center p-8 text-center">
              <p className="max-w-sm text-sm text-muted-foreground">
                <T>This page is open in the D7 desktop app.</T>
              </p>
            </div>
          )
        ) : null}
        {navStatus._tag === "LoadFailed" ? (
          <div className="absolute inset-0 z-10 bg-background">
            <PreviewUnreachable
              url={navStatus.url}
              code={navStatus.code}
              description={navStatus.description}
              onReload={handleRefresh}
            />
          </div>
        ) : null}
      </div>
    </div>
  );
}
