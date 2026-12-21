import { errorDisplayMessage, thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthTerminalOperateScope,
  type ProjectId,
  type ScopedThreadRef,
  SidePanelPluginKey,
  type SidePanelSnapshot,
  type SidePanelWebMcpTool,
} from "@t3tools/contracts";
import {
  SIDE_PANEL_IFRAME_SANDBOX,
  SIDE_PANEL_THEME_TOKEN_NAMES,
  SIDE_PANEL_WEBMCP_PROTOCOL,
  type SidePanelFrameToHostMessage,
  type SidePanelHostToFrameMessage,
  type SidePanelThemeTokens,
} from "@t3tools/shared/sidePanelWebMcp";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  AlertCircleIcon,
  BlocksIcon,
  PlayIcon,
  RefreshCwIcon,
  RotateCwIcon,
  ShieldAlertIcon,
  SquareIcon,
  WrenchIcon,
} from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { useTheme } from "~/hooks/useTheme";
import { useOwnerWindow } from "~/lib/ownerWindow";
import {
  registerMountedSidePanelHost,
  type SidePanelFrameInvoker,
} from "~/sidePanels/sidePanelBridge";
import { useSidePanelSuggestionStore } from "~/sidePanels/sidePanelSuggestionStore";
import { useEnvironmentScope } from "~/state/session";
import {
  sidePanelsEnvironment,
  useEnvironmentHttpBaseUrl,
  useSidePanels,
} from "~/state/sidePanels";
import { useAtomCommand } from "~/state/use-atom-command";

import { PreviewPanelShell, type PreviewPanelMode } from "../preview/PreviewPanelShell";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Spinner } from "../ui/spinner";

interface SidePanelViewProps {
  readonly mode: PreviewPanelMode;
  readonly threadRef: ScopedThreadRef;
  readonly projectId: ProjectId | null | undefined;
  readonly pluginKey: string;
  readonly fallbackTitle: string;
  readonly visible: boolean;
}

interface PendingFrameCall {
  readonly resolve: (outcome: {
    readonly ok: boolean;
    readonly result?: unknown;
    readonly error?: string;
  }) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

const FRAME_CALL_TIMEOUT_MS = 28_000;
const FRAME_NAVIGATION_HANDSHAKE_TIMEOUT_MS = 1_500;

function makeChannelId(): string {
  return `${Math.random().toString(36).slice(2)}-${Date.now().toString(36)}`;
}

function readSidePanelThemeTokens(win: Window): SidePanelThemeTokens {
  const root = win.document?.documentElement;
  if (!root) return {};
  const styles = win.getComputedStyle(root);
  const tokens: Record<string, string> = {};
  for (const name of SIDE_PANEL_THEME_TOKEN_NAMES) {
    const value = styles.getPropertyValue(`--${name}`).trim();
    if (value && !value.includes("var(")) {
      tokens[name] = value;
    }
  }
  if (!tokens["font-sans"]) {
    const fontFamily = styles.fontFamily.trim();
    if (fontFamily) tokens["font-sans"] = fontFamily;
  }
  return tokens;
}

function resolveProxyUrl(httpBaseUrl: string, relativeUrl: string): string | null {
  try {
    return new URL(relativeUrl, httpBaseUrl).toString();
  } catch {
    return null;
  }
}

function isFrameMessage(value: unknown): value is SidePanelFrameToHostMessage {
  return (
    typeof value === "object" &&
    value !== null &&
    "protocol" in value &&
    (value as { protocol?: unknown }).protocol === SIDE_PANEL_WEBMCP_PROTOCOL &&
    "type" in value &&
    typeof (value as { type?: unknown }).type === "string"
  );
}

function postToFrame(frame: HTMLIFrameElement | null, message: SidePanelHostToFrameMessage): void {
  const target = frame?.contentWindow;
  if (!target) return;
  // Sandboxed frames have an opaque origin ("null"), so targetOrigin "*" is required while
  // the per-mount random channelId and frame.contentWindow isolate messages to this frame.
  target.postMessage(message, "*");
}

export function SidePanelView({
  mode,
  threadRef,
  projectId,
  pluginKey,
  fallbackTitle,
  visible,
}: SidePanelViewProps) {
  const gt = useGT();
  const m = useMessages();
  const ownerWindow = useOwnerWindow();
  const { resolvedTheme } = useTheme();
  const themeMode: "dark" | "light" = resolvedTheme === "light" ? "light" : "dark";
  const typedPluginKey = SidePanelPluginKey.make(pluginKey);

  const canOperateProcess = useEnvironmentScope(threadRef.environmentId, AuthTerminalOperateScope);
  const httpBaseUrl = useEnvironmentHttpBaseUrl(threadRef.environmentId);
  const { panels, loaded } = useSidePanels(threadRef.environmentId, projectId);
  const panel: SidePanelSnapshot | null =
    panels.find((entry) => entry.pluginKey === typedPluginKey) ?? null;

  const startCommand = useAtomCommand(sidePanelsEnvironment.start, { reportFailure: false });
  const stopCommand = useAtomCommand(sidePanelsEnvironment.stop, { reportFailure: false });
  const restartCommand = useAtomCommand(sidePanelsEnvironment.restart, { reportFailure: false });
  const createProxyUrlCommand = useAtomCommand(sidePanelsEnvironment.createProxyUrl, {
    reportFailure: false,
  });

  const [busyAction, setBusyAction] = useState<"start" | "stop" | "restart" | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [proxyState, setProxyState] = useState<{
    readonly forNonce: number;
    readonly url: string;
  } | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [tools, setTools] = useState<ReadonlyArray<SidePanelWebMcpTool>>([]);
  const [stoppedManually, setStoppedManually] = useState(false);
  const [navigatedAway, setNavigatedAway] = useState(false);

  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const channelIdRef = useRef<string>(makeChannelId());
  const pendingCallsRef = useRef<Map<string, PendingFrameCall>>(new Map());
  const bridgeHostRef = useRef<ReturnType<typeof registerMountedSidePanelHost> | null>(null);
  const hasHandshakenRef = useRef(false);
  const lastReadyAtRef = useRef(0);
  const navigationGuardTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const panelStatus = panel?.status ?? "stopped";
  const panelRequiresApproval = panel?.requiresApproval ?? false;
  const panelSource = panel?.source ?? "settings";
  const displayName = panel?.name ?? fallbackTitle;

  const formatFailure = (error: unknown): string =>
    errorDisplayMessage(error, m) ?? thrownErrorMessage(error) ?? gt`Side panel operation failed.`;

  const startPanel = async (approveRepoPlugin: boolean) => {
    setBusyAction("start");
    setActionError(null);
    setStoppedManually(false);
    const result = await startCommand({
      environmentId: threadRef.environmentId,
      input: {
        pluginKey: typedPluginKey,
        ...(projectId ? { projectId } : {}),
        ...(approveRepoPlugin ? { approveRepoPlugin: true } : {}),
      },
    });
    setBusyAction(null);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      setActionError(formatFailure(squashAtomCommandFailure(result)));
    }
  };

  const stopPanel = async () => {
    setBusyAction("stop");
    setActionError(null);
    setStoppedManually(true);
    setTools([]);
    const result = await stopCommand({
      environmentId: threadRef.environmentId,
      input: { pluginKey: typedPluginKey },
    });
    setBusyAction(null);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      setActionError(formatFailure(squashAtomCommandFailure(result)));
    }
  };

  const restartPanel = async () => {
    setBusyAction("restart");
    setActionError(null);
    setStoppedManually(false);
    setTools([]);
    const result = await restartCommand({
      environmentId: threadRef.environmentId,
      input: {
        pluginKey: typedPluginKey,
        ...(projectId ? { projectId } : {}),
      },
    });
    setBusyAction(null);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      setActionError(formatFailure(squashAtomCommandFailure(result)));
    }
  };

  const triggerAutoStart = useEffectEvent(() => {
    void startPanel(false);
  });

  // Auto-start trusted settings plugins on first open; never auto-start repo (t3.json) or unapproved agent ones.
  const autoStartAttemptedRef = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- launches a trusted settings plugin process once when its panel tab mounts
  useEffect(() => {
    if (
      !loaded ||
      !panel ||
      panelStatus !== "stopped" ||
      panelRequiresApproval ||
      panelSource === "repo" ||
      stoppedManually ||
      !canOperateProcess ||
      autoStartAttemptedRef.current
    ) {
      return;
    }
    autoStartAttemptedRef.current = true;
    triggerAutoStart();
  }, [
    loaded,
    panel,
    panelStatus,
    panelRequiresApproval,
    panelSource,
    stoppedManually,
    canOperateProcess,
  ]);

  const mintProxyUrl = useEffectEvent(
    (
      environmentId: ScopedThreadRef["environmentId"],
      key: SidePanelPluginKey,
      nonce: number,
      isCancelled: () => boolean,
    ) => {
      void createProxyUrlCommand({
        environmentId,
        input: { pluginKey: key },
      }).then((result) => {
        if (isCancelled()) return;
        if (result._tag === "Success") {
          channelIdRef.current = makeChannelId();
          hasHandshakenRef.current = false;
          lastReadyAtRef.current = 0;
          if (navigationGuardTimerRef.current !== null) {
            clearTimeout(navigationGuardTimerRef.current);
            navigationGuardTimerRef.current = null;
          }
          setNavigatedAway(false);
          setProxyState({ forNonce: nonce, url: result.value.url });
          setActionError(null);
        } else if (!isAtomCommandInterrupted(result)) {
          setActionError(formatFailure(squashAtomCommandFailure(result)));
        }
      });
    },
  );

  // Mint a signed proxy URL whenever the panel enters running state or the user reloads.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mints a signed environment-relative proxy URL for the running panel iframe
  useEffect(() => {
    if (panelStatus !== "running") return;
    let cancelled = false;
    mintProxyUrl(threadRef.environmentId, typedPluginKey, reloadNonce, () => cancelled);
    return () => {
      cancelled = true;
    };
  }, [panelStatus, reloadNonce, threadRef.environmentId, typedPluginKey]);

  // Register this mounted panel iframe with the environment WebMCP bridge.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- synchronizes mounted iframe registration and WebMCP tool calls with the bridge
  useEffect(() => {
    const invoke: SidePanelFrameInvoker = (requestId, tool, argumentsObj) =>
      new Promise((resolve) => {
        const frame = iframeRef.current;
        if (!frame?.contentWindow) {
          // oxlint-disable-next-line t3code/no-untranslated-copy -- MCP tool error returned to the agent on the server
          resolve({ ok: false, error: "Side panel iframe is not ready." });
          return;
        }
        const timer = setTimeout(() => {
          pendingCallsRef.current.delete(requestId);
          // oxlint-disable-next-line t3code/no-untranslated-copy -- MCP tool error returned to the agent on the server
          resolve({ ok: false, error: `WebMCP tool "${tool}" timed out.` });
        }, FRAME_CALL_TIMEOUT_MS);
        pendingCallsRef.current.set(requestId, { resolve, timer });
        postToFrame(frame, {
          protocol: SIDE_PANEL_WEBMCP_PROTOCOL,
          type: "call",
          channelId: channelIdRef.current,
          requestId,
          name: tool,
          arguments: argumentsObj,
        });
      });

    const host = registerMountedSidePanelHost({
      environmentId: threadRef.environmentId,
      threadId: threadRef.threadId,
      pluginKey: typedPluginKey,
      invoke,
    });
    bridgeHostRef.current = host;

    return () => {
      bridgeHostRef.current = null;
      host.unregister();
      for (const [reqId, pending] of pendingCallsRef.current) {
        clearTimeout(pending.timer);
        // oxlint-disable-next-line t3code/no-untranslated-copy -- MCP tool error returned to the agent on the server
        pending.resolve({ ok: false, error: "Side panel closed before the tool finished." });
        pendingCallsRef.current.delete(reqId);
      }
    };
  }, [threadRef.environmentId, threadRef.threadId, typedPluginKey]);

  const handleFrameMessage = useEffectEvent((event: MessageEvent) => {
    const frame = iframeRef.current;
    if (!frame?.contentWindow || event.source !== frame.contentWindow) return;
    if (!isFrameMessage(event.data)) return;
    const msg = event.data;

    if (msg.type === "ready") {
      if (msg.pluginKey !== typedPluginKey) return;
      hasHandshakenRef.current = true;
      lastReadyAtRef.current = Date.now();
      if (navigationGuardTimerRef.current !== null) {
        clearTimeout(navigationGuardTimerRef.current);
        navigationGuardTimerRef.current = null;
      }
      setNavigatedAway(false);
      postToFrame(frame, {
        protocol: SIDE_PANEL_WEBMCP_PROTOCOL,
        type: "init",
        channelId: channelIdRef.current,
        threadId: threadRef.threadId,
        theme: themeMode,
        themeTokens: readSidePanelThemeTokens(ownerWindow),
      });
      return;
    }

    if (msg.channelId !== channelIdRef.current) return;

    if (msg.type === "tools-changed") {
      const nextTools = Array.isArray(msg.tools) ? msg.tools : [];
      setTools(nextTools);
      bridgeHostRef.current?.updateTools(nextTools);
      return;
    }

    if (msg.type === "call-result") {
      const pending = pendingCallsRef.current.get(msg.requestId);
      if (!pending) return;
      pendingCallsRef.current.delete(msg.requestId);
      clearTimeout(pending.timer);
      pending.resolve({
        ok: msg.ok,
        ...(msg.ok
          ? { result: msg.result }
          : // oxlint-disable-next-line t3code/no-untranslated-copy -- MCP tool error returned to the agent on the server
            { error: msg.error ?? "Tool execution failed." }),
      });
      return;
    }

    if (msg.type === "suggest-prompt" && typeof msg.prompt === "string") {
      useSidePanelSuggestionStore.getState().suggest(threadRef, {
        pluginKey: typedPluginKey,
        panelName: displayName,
        prompt: msg.prompt,
        ...(typeof msg.label === "string" ? { label: msg.label } : {}),
      });
    }
  });

  // Listen for WebMCP postMessages from this panel's iframe on the owner window (pop-out safe).
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to window postMessage events from the sandboxed side panel iframe
  useEffect(() => {
    const onMessage = (event: MessageEvent) => handleFrameMessage(event);
    ownerWindow.addEventListener("message", onMessage);
    return () => {
      ownerWindow.removeEventListener("message", onMessage);
    };
  }, [ownerWindow]);

  const postThemeUpdate = useEffectEvent((mode: "dark" | "light") => {
    if (panelStatus !== "running") return;
    postToFrame(iframeRef.current, {
      protocol: SIDE_PANEL_WEBMCP_PROTOCOL,
      type: "theme",
      channelId: channelIdRef.current,
      theme: mode,
      themeTokens: readSidePanelThemeTokens(ownerWindow),
    });
  });

  // Sync host theme & live CSS tokens to the running iframe whenever appearance or palette changes.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- notifies the sandboxed iframe when host appearance or CSS theme tokens change
  useEffect(() => {
    if (panelStatus !== "running") return;
    postThemeUpdate(themeMode);
    const root = ownerWindow.document?.documentElement;
    if (!root || typeof MutationObserver === "undefined") return;
    const observer = new MutationObserver(() => {
      postThemeUpdate(themeMode);
    });
    observer.observe(root, {
      attributes: true,
      attributeFilter: ["class", "style", "data-theme-id"],
    });
    return () => {
      observer.disconnect();
    };
  }, [ownerWindow, panelStatus, themeMode]);

  // Clean up any pending navigation guard timer on unmount.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears iframe navigation guard timeout on unmount
  useEffect(() => {
    return () => {
      if (navigationGuardTimerRef.current !== null) {
        clearTimeout(navigationGuardTimerRef.current);
        navigationGuardTimerRef.current = null;
      }
    };
  }, []);

  const handleFrameLoad = () => {
    if (!hasHandshakenRef.current) return;
    // A legitimate in-panel navigation runs our injected bootstrap and sends `ready` before `load`.
    const loadTimestamp = Date.now();
    if (loadTimestamp - lastReadyAtRef.current < FRAME_NAVIGATION_HANDSHAKE_TIMEOUT_MS) return;
    if (navigationGuardTimerRef.current !== null) {
      clearTimeout(navigationGuardTimerRef.current);
    }
    navigationGuardTimerRef.current = setTimeout(() => {
      navigationGuardTimerRef.current = null;
      if (lastReadyAtRef.current < loadTimestamp) {
        setTools([]);
        bridgeHostRef.current?.updateTools([]);
        setNavigatedAway(true);
      }
    }, FRAME_NAVIGATION_HANDSHAKE_TIMEOUT_MS);
  };

  const activeProxyUrl =
    panelStatus === "running" && proxyState?.forNonce === reloadNonce ? proxyState.url : null;
  const iframeSrc =
    activeProxyUrl && httpBaseUrl ? resolveProxyUrl(httpBaseUrl, activeProxyUrl) : null;
  const liveTools = panelStatus === "running" ? tools : [];

  const statusTone =
    panelStatus === "running"
      ? "bg-success"
      : panelStatus === "starting"
        ? "bg-warning"
        : panelStatus === "error"
          ? "bg-destructive"
          : "bg-muted-foreground/50";

  const errorBannerText = actionError ?? panel?.error ?? null;

  return (
    <PreviewPanelShell mode={mode} workspaceLabel={displayName}>
      <div className="flex h-full min-h-0 flex-col bg-background">
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-3 py-1.5">
          <div className="flex min-w-0 items-center gap-2">
            <span className={`size-2 shrink-0 rounded-full ${statusTone}`} />
            <span className="truncate text-xs font-medium text-foreground">{displayName}</span>
            {panel?.source === "repo" ? (
              <Badge variant="outline" size="sm">
                <T>Repo</T>
              </Badge>
            ) : null}
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {panelStatus === "running" ? (
              <Popover>
                <PopoverTrigger
                  render={
                    <Button variant="ghost" size="xs" aria-label={gt`Inspect WebMCP tools`}>
                      <WrenchIcon className="size-3.5" />
                      <span>
                        <T>
                          <Var>{liveTools.length}</Var> tools
                        </T>
                      </span>
                    </Button>
                  }
                />
                <PopoverPopup side="bottom" align="end" className="w-80">
                  <div className="flex flex-col gap-2">
                    <div className="text-xs font-medium text-foreground">
                      <T>Registered WebMCP tools</T>
                    </div>
                    {liveTools.length === 0 ? (
                      <p className="text-xs text-muted-foreground">
                        <T>
                          No tools registered yet. Expose tools via
                          document.modelContext.registerTool().
                        </T>
                      </p>
                    ) : (
                      <div className="flex max-h-64 flex-col gap-2 overflow-y-auto">
                        {liveTools.map((tool) => (
                          <div
                            key={tool.name}
                            className="rounded-md border border-border/70 bg-muted/30 p-2"
                          >
                            <div className="font-mono text-xs font-medium text-foreground">
                              {tool.name}
                            </div>
                            {tool.description ? (
                              <p className="mt-0.5 text-xs text-muted-foreground">
                                {tool.description}
                              </p>
                            ) : null}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </PopoverPopup>
              </Popover>
            ) : null}

            {panelStatus === "running" ? (
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label={gt`Reload side panel`}
                onClick={() => {
                  setTools([]);
                  setNavigatedAway(false);
                  setReloadNonce((count) => count + 1);
                }}
              >
                <RefreshCwIcon className="size-3.5" />
              </Button>
            ) : null}

            {canOperateProcess && (panelStatus === "running" || panelStatus === "error") ? (
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label={gt`Restart side panel`}
                disabled={busyAction !== null}
                onClick={() => void restartPanel()}
              >
                <RotateCwIcon className="size-3.5" />
              </Button>
            ) : null}

            {canOperateProcess && (panelStatus === "running" || panelStatus === "starting") ? (
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label={gt`Stop side panel`}
                disabled={busyAction !== null}
                onClick={() => void stopPanel()}
              >
                <SquareIcon className="size-3.5" />
              </Button>
            ) : null}
          </div>
        </div>

        <div className="relative flex min-h-0 flex-1 flex-col">
          {!loaded ? (
            <div className="flex flex-1 items-center justify-center p-6">
              <Spinner className="size-5" />
            </div>
          ) : !panel ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center">
              <BlocksIcon className="size-7 text-muted-foreground/60" />
              <p className="text-sm font-medium text-foreground">
                <T>Side panel not found</T>
              </p>
              <p className="max-w-sm text-xs text-muted-foreground">
                <T>This side panel plugin is no longer configured in t3.json or server settings.</T>
              </p>
            </div>
          ) : panel.requiresApproval ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-4 p-6 text-center">
              <ShieldAlertIcon className="size-8 text-warning" />
              <div className="flex max-w-md flex-col gap-1.5">
                <h3 className="text-sm font-semibold text-foreground">
                  {panel.addedByAgent ? (
                    <T>Approve side panel added by an agent</T>
                  ) : (
                    <T>Approve repository side panel</T>
                  )}
                </h3>
                <p className="text-xs text-muted-foreground">
                  {panel.addedByAgent ? (
                    <T>
                      An agent added <Var>{panel.name}</Var> to this project. It will run a local
                      web server process on the host environment.
                    </T>
                  ) : (
                    <T>
                      <Var>{panel.name}</Var> is defined in this repository&apos;s t3.json and will
                      run a local web server process on the host environment.
                    </T>
                  )}
                </p>
              </div>
              <div className="w-full max-w-md rounded-md border border-border bg-muted/40 p-3 text-left font-mono text-xs text-foreground">
                <div className="break-all">{panel.command}</div>
                {panel.cwd ? (
                  <div className="mt-1 text-muted-foreground">
                    <T>
                      cwd: <Var>{panel.cwd}</Var>
                    </T>
                  </div>
                ) : null}
              </div>
              {errorBannerText ? (
                <p className="max-w-md text-xs text-destructive">{errorBannerText}</p>
              ) : null}
              <Button
                size="sm"
                disabled={!canOperateProcess || busyAction !== null}
                onClick={() => void startPanel(true)}
              >
                {busyAction === "start" ? (
                  <Spinner className="size-3.5" />
                ) : (
                  <PlayIcon className="size-3.5" />
                )}
                <T>Trust &amp; launch</T>
              </Button>
            </div>
          ) : panelStatus === "starting" ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
              <Spinner className="size-5" />
              <p className="text-xs text-muted-foreground">
                <T>
                  Starting <Var>{panel.name}</Var>…
                </T>
              </p>
              {panel.recentLogs.length > 0 ? (
                <pre className="max-h-48 w-full max-w-lg overflow-auto rounded-md border border-border bg-muted/40 p-2.5 text-left font-mono text-2xs text-muted-foreground">
                  {panel.recentLogs.join("\n")}
                </pre>
              ) : null}
            </div>
          ) : panelStatus === "error" || (panelStatus === "stopped" && errorBannerText) ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
              <AlertCircleIcon className="size-7 text-destructive" />
              <div className="flex max-w-md flex-col gap-1">
                <p className="text-sm font-medium text-foreground">
                  <T>Side panel failed to run</T>
                </p>
                {errorBannerText ? (
                  <p className="text-xs text-muted-foreground">{errorBannerText}</p>
                ) : null}
              </div>
              {panel.recentLogs.length > 0 ? (
                <pre className="max-h-56 w-full max-w-lg overflow-auto rounded-md border border-border bg-muted/40 p-2.5 text-left font-mono text-2xs text-muted-foreground">
                  {panel.recentLogs.join("\n")}
                </pre>
              ) : null}
              <Button
                size="sm"
                variant="outline"
                disabled={!canOperateProcess || busyAction !== null}
                onClick={() => void startPanel(false)}
              >
                <RotateCwIcon className="size-3.5" />
                <T>Retry</T>
              </Button>
            </div>
          ) : panelStatus === "stopped" ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
              <BlocksIcon className="size-7 text-muted-foreground/60" />
              <div className="flex max-w-sm flex-col gap-1">
                <p className="text-sm font-medium text-foreground">{panel.name}</p>
                {panel.description ? (
                  <p className="text-xs text-muted-foreground">{panel.description}</p>
                ) : null}
              </div>
              <Button
                size="sm"
                disabled={!canOperateProcess || busyAction !== null}
                onClick={() => void startPanel(false)}
              >
                <PlayIcon className="size-3.5" />
                <T>Start panel</T>
              </Button>
            </div>
          ) : navigatedAway ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
              <ShieldAlertIcon className="size-7 text-warning" />
              <div className="flex max-w-sm flex-col gap-1">
                <p className="text-sm font-medium text-foreground">
                  <T>Side panel left its sandbox and was stopped</T>
                </p>
                <p className="text-xs text-muted-foreground">
                  <T>Side panels are isolated from the rest of T3 Code and external websites.</T>
                </p>
              </div>
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  setTools([]);
                  setNavigatedAway(false);
                  setReloadNonce((count) => count + 1);
                }}
              >
                <RefreshCwIcon className="size-3.5" />
                <T>Reload</T>
              </Button>
            </div>
          ) : iframeSrc ? (
            <iframe
              key={`${typedPluginKey}:${reloadNonce}`}
              ref={iframeRef}
              src={iframeSrc}
              title={displayName}
              // Opaque origin + no popups/top-navigation/modals/downloads; paired with proxy CSP
              // so the panel cannot touch T3 Code or directly contact external websites.
              sandbox={SIDE_PANEL_IFRAME_SANDBOX}
              allow=""
              referrerPolicy="no-referrer"
              style={{ colorScheme: themeMode }}
              onLoad={handleFrameLoad}
              className="block min-h-0 w-full flex-1 border-0 bg-background"
              aria-hidden={!visible}
            />
          ) : (
            <div className="flex flex-1 items-center justify-center p-6">
              <Spinner className="size-5" />
            </div>
          )}
        </div>
      </div>
    </PreviewPanelShell>
  );
}
