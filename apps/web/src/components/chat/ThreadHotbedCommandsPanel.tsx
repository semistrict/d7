import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  findHotbedPreviewTab,
  hotbedCommandElapsedMs,
  hotbedCommandExternalUrl,
  hotbedCommandProgressBar,
  hotbedCommandProgressSummary,
  hotbedCommandStateLabel,
  hotbedCommandStaticSubtitle,
  hotbedCommandTitle,
  hotbedSessionExternalUrl,
  sortHotbedThreadCommands,
} from "@t3tools/client-runtime/hotbed-commands";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  HotbedCommandState,
  HotbedThreadCommand,
  HotbedThreadCommandsResult,
} from "@t3tools/contracts/hotbed";
import { formatWholeSecondsDuration } from "@t3tools/shared/orchestrationTimingCopy";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  ArrowUpRightIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  SquareIcon,
  TerminalIcon,
} from "lucide-react";
import { memo, use, useState, useSyncExternalStore } from "react";

import { canOpenLinksInApp } from "../../browser/browserLinkTarget";
import { openUrlInPreview } from "../../browser/openFileInPreview";
import { isPageInView, subscribePageInView } from "../../lib/documentActivity";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { tickTextContent } from "../../lib/tickTextContent";
import { cn } from "../../lib/utils";
import { readLocalApi } from "../../localApi";
import { previewNavStatus, readThreadPreviewState } from "../../previewStateStore";
import { rightPanelHostRef, useRightPanelStore } from "../../rightPanelStore";
import { environmentPresentations } from "../../state/presentation";
import { previewEnvironment } from "../../state/preview";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { textDirection } from "~/textDirection";
import { Spinner } from "../ui/spinner";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipProvider, TooltipTrigger } from "../ui/tooltip";
import { HiddenThreadContext } from "./backgroundThread";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { THREAD_DETAILS_PANEL_ICON_CLASS } from "./threadDetailsPanelStyles";

const HOTBED_PAGE_COUNT = 4;

const IDLE_HOTBED_COMMANDS_ATOM = Atom.make(
  AsyncResult.initial<HotbedThreadCommandsResult, never>(),
).pipe(Atom.withLabel("thread-details:hotbed:idle"));

const STATE_DOT_CLASS: Record<HotbedCommandState, string> = {
  running: "bg-emerald-500",
  queued: "bg-amber-500",
  paused: "bg-muted-foreground/60",
  parked: "bg-muted-foreground/60",
};

interface ThreadHotbedCommandsPanelProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}

function HotbedCommandElapsed({
  environmentId,
  command,
}: {
  readonly environmentId: EnvironmentId;
  readonly command: HotbedThreadCommand;
}) {
  const m = useMessages();
  const live = command.state === "running" || command.state === "queued";
  const hasTimestamp =
    live &&
    (command.state === "queued" ? command.queuedAt : (command.startedAt ?? command.queuedAt)) !==
      undefined;
  if (!hasTimestamp) return null;
  return (
    <span
      ref={tickTextContent((nowMs) => {
        const elapsedMs = hotbedCommandElapsedMs(command, toServerClock(environmentId, nowMs));
        return elapsedMs === null ? "" : formatWholeSecondsDuration(elapsedMs, m);
      }, live)}
      className="tabular-nums"
    />
  );
}

/**
 * Live Hotbed commands for the current thread. Hidden while none run or when the environment has
 * no Hotbed CLI. Memoized: the details card builds this inside a render prop.
 */
export const ThreadHotbedCommandsPanel = memo(function ThreadHotbedCommandsPanel(
  props: ThreadHotbedCommandsPanelProps,
) {
  const supportsHotbed = useAtomValue(
    serverEnvironment.configValueAtom(props.environmentId),
    (config) => config?.environment.capabilities.hotbedCommands === true,
  );
  if (!supportsHotbed) return null;
  return (
    <TooltipProvider>
      <ThreadHotbedCommandsList key={`${props.environmentId}:${props.threadId}`} {...props} />
    </TooltipProvider>
  );
});

function ThreadHotbedCommandsList(props: ThreadHotbedCommandsPanelProps) {
  const gt = useGT();
  const m = useMessages();
  const hiddenThread = use(HiddenThreadContext);
  const view = useOwnerWindow();
  const inView = useSyncExternalStore(
    (listener) => subscribePageInView(listener, view),
    () => isPageInView(view),
  );
  const presentationAtom = environmentPresentations.presentationAtom(props.environmentId);
  const connected = useAtomValue(
    presentationAtom,
    (presentation) => presentation?.connection.phase === "connected",
  );
  const canStop = useAtomValue(
    serverEnvironment.stopHotbedCommand.permissionAtom(props.environmentId),
  );
  const pollingActive = connected && !hiddenThread && inView;
  const queryAtom = serverEnvironment.hotbedThreadCommands({
    environmentId: props.environmentId,
    input: { threadId: props.threadId },
  });
  const activeQueryAtom = pollingActive ? queryAtom : IDLE_HOTBED_COMMANDS_ATOM;
  const result = useAtomValue(activeQueryAtom);
  const refreshHotbedCommands = useAtomRefresh(activeQueryAtom);
  const stopCommand = useAtomCommand(serverEnvironment.stopHotbedCommand, {
    label: "hotbed command stop",
  });
  const openPreview = useAtomCommand(previewEnvironment.open, {
    label: "hotbed cockpit preview",
  });
  const [stoppingId, setStoppingId] = useState<string | null>(null);
  const [visibleCount, setVisibleCount] = useState(HOTBED_PAGE_COUNT);

  if (!connected) return null;
  const data = Option.getOrNull(AsyncResult.value(result));
  if (data === null || data.commands.length === 0) return null;
  const refreshFailed = result._tag === "Failure";

  const commands = sortHotbedThreadCommands(data.commands);
  const sessionUrl = hotbedSessionExternalUrl(data.cockpitUrl);
  const hiddenCount = Math.max(0, commands.length - visibleCount);

  const reportFailure = (title: string, error: unknown) => {
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title,
        description: thrownErrorMessage(error, m) ?? String(error),
      }),
    );
  };

  const openExternalUrl = (url: string) => {
    void readLocalApi()
      ?.shell.openExternal(url)
      .catch((error: unknown) => reportFailure(gt`Unable to open in browser`, error));
  };

  const openHotbedUrl = async (
    url: string,
    event?: {
      readonly metaKey: boolean;
      readonly ctrlKey: boolean;
      readonly shiftKey: boolean;
      readonly altKey: boolean;
      readonly button: number;
    },
  ) => {
    const forceExternal =
      event !== undefined &&
      (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button === 1);
    const threadRef = { environmentId: props.environmentId, threadId: props.threadId };
    if (forceExternal || !canOpenLinksInApp(threadRef)) {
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
    });
    if (outcome._tag === "Failure" && !isAtomCommandInterrupted(outcome)) {
      openExternalUrl(url);
    }
  };

  const stop = async (command: HotbedThreadCommand) => {
    if (stoppingId !== null) return;
    setStoppingId(command.id);
    const outcome = await stopCommand({
      environmentId: props.environmentId,
      input: {
        commandId: command.id,
        ...(data.sessionId ? { sessionId: data.sessionId } : {}),
      },
    });
    setStoppingId(null);
    if (outcome._tag === "Failure" && !isAtomCommandInterrupted(outcome)) {
      reportFailure(gt`Could not stop Hotbed command`, squashAtomCommandFailure(outcome));
      return;
    }
    refreshHotbedCommands();
  };

  return (
    <ThreadDetailsSection
      headingId="thread-details-hotbed-heading"
      title={gt`Hotbed`}
      data-thread-hotbed-commands-panel
      actions={
        data.sessionId && sessionUrl ? (
          <SharedTooltipTrigger
            render={
              <ThreadDetailsControl
                size="xs"
                variant="ghost"
                part="meta"
                aria-label={gt`Open Hotbed session ${{ session: data.sessionId }} in Cockpit`}
                onClick={(event) => void openHotbedUrl(sessionUrl, event)}
                onAuxClick={(event) => {
                  if (event.button === 1) {
                    event.preventDefault();
                    openExternalUrl(sessionUrl);
                  }
                }}
              >
                <span className="max-w-28 truncate">{data.sessionId}</span>
                <ArrowUpRightIcon aria-hidden className="size-3 shrink-0" />
              </ThreadDetailsControl>
            }
            label={
              <T>
                Open session <Var>{data.sessionId}</Var> in Hotbed Cockpit
              </T>
            }
            side="left"
          />
        ) : null
      }
    >
      <ul className="m-0 max-h-[15.5rem] list-none overflow-y-auto p-0">
        {commands.slice(0, visibleCount).map((command, index) => {
          const title = hotbedCommandTitle(command);
          const url = hotbedCommandExternalUrl(command);
          const progressBar = hotbedCommandProgressBar(command.progress);
          const progress = hotbedCommandProgressSummary(command.progress);
          const staticSubtitle = hotbedCommandStaticSubtitle(command, m, {
            includeProgressValue: false,
          });
          const hasTimestamp =
            (command.state === "running" || command.state === "queued") &&
            (command.state === "queued"
              ? command.queuedAt
              : (command.startedAt ?? command.queuedAt)) !== undefined;

          return (
            <li
              key={command.id}
              data-thread-details-hotbed-overflow={index >= HOTBED_PAGE_COUNT || undefined}
              className="group relative flex items-center rounded-lg"
            >
              <Tooltip>
                <TooltipTrigger
                  delay={200}
                  render={
                    <ThreadDetailsControl
                      size="sm"
                      variant="ghost"
                      part="row"
                      multiline
                      disabled={url === null}
                      onClick={(event) => {
                        if (url) void openHotbedUrl(url, event);
                      }}
                      onAuxClick={(event) => {
                        if (url && event.button === 1) {
                          event.preventDefault();
                          openExternalUrl(url);
                        }
                      }}
                    />
                  }
                >
                  <span className="relative inline-flex size-4 shrink-0 items-center justify-center">
                    <TerminalIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
                    <span
                      className={cn(
                        "absolute -right-0.5 -top-0.5 size-1.5 rounded-full",
                        STATE_DOT_CLASS[command.state],
                      )}
                      aria-hidden
                    />
                  </span>
                  <span
                    className={cn(
                      "flex min-w-0 flex-1 flex-col gap-0.5",
                      canStop &&
                        "group-hover:pe-6 group-focus-within:pe-6 pointer-coarse:pe-6 [@media(hover:none)]:pe-6",
                    )}
                  >
                    <span
                      className="truncate text-sm font-medium leading-4 text-foreground/85"
                      dir={textDirection(title)}
                    >
                      {title}
                    </span>
                    {staticSubtitle || hasTimestamp ? (
                      <span className="flex min-w-0 items-center gap-1 text-2xs font-normal leading-4 text-muted-foreground">
                        {staticSubtitle ? (
                          <span className="min-w-0 truncate">{staticSubtitle}</span>
                        ) : null}
                        {hasTimestamp ? (
                          <span className="shrink-0 tabular-nums">
                            {staticSubtitle ? "· " : null}
                            <HotbedCommandElapsed
                              environmentId={props.environmentId}
                              command={command}
                            />
                          </span>
                        ) : null}
                      </span>
                    ) : null}
                    {progressBar ? (
                      <span
                        data-hotbed-progress-bar
                        className="mt-0.5 flex min-w-0 items-center gap-2"
                      >
                        <span
                          aria-hidden
                          className="relative h-1 min-w-0 flex-1 overflow-hidden rounded-full bg-muted-foreground/25 dark:bg-muted-foreground/20 forced-colors:outline"
                        >
                          {progressBar.percent > 0 ? (
                            <span
                              className={cn(
                                "absolute inset-y-0 start-0 rounded-full transition-[width] duration-200 motion-reduce:transition-none forced-colors:bg-[Highlight]",
                                STATE_DOT_CLASS[command.state],
                              )}
                              style={{ width: `max(${progressBar.percent}%, 4px)` }}
                            />
                          ) : null}
                        </span>
                        <span className="shrink-0 text-2xs font-normal leading-3 text-muted-foreground tabular-nums">
                          {progressBar.label}
                        </span>
                      </span>
                    ) : null}
                  </span>
                </TooltipTrigger>
                <TooltipPopup side="left">
                  <span className="block font-medium" dir={textDirection(title)}>
                    {title}
                  </span>
                  <span className="block text-muted-foreground">
                    {[command.id, hotbedCommandStateLabel(command.state, m), command.node, progress]
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                  {command.reason ? (
                    <span className="block text-muted-foreground">{command.reason}</span>
                  ) : null}
                  {url ? (
                    <span className="block text-muted-foreground">
                      <T>Open in Hotbed Cockpit</T>
                    </span>
                  ) : null}
                </TooltipPopup>
              </Tooltip>
              {canStop ? (
                <div className="pointer-events-none absolute right-1 top-1/2 flex -translate-y-1/2 items-center opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100">
                  <SharedTooltipTrigger
                    render={
                      <ThreadDetailsControl
                        size="icon-xs"
                        variant="ghost"
                        part="icon"
                        tone="destructive"
                        aria-label={gt`Stop Hotbed command ${{ id: command.id }}`}
                        disabled={stoppingId !== null}
                        onClick={() => void stop(command)}
                      />
                    }
                    label={
                      <>
                        <T>Stop command</T>
                      </>
                    }
                    side="left"
                  >
                    {stoppingId === command.id ? (
                      <Spinner aria-hidden size="xs" />
                    ) : (
                      <SquareIcon aria-hidden className="size-3 fill-current" />
                    )}
                  </SharedTooltipTrigger>
                </div>
              ) : null}
            </li>
          );
        })}
      </ul>
      {commands.length > HOTBED_PAGE_COUNT ? (
        <ThreadDetailsControl
          variant="ghost"
          size="sm"
          onClick={() =>
            setVisibleCount(hiddenCount > 0 ? visibleCount + HOTBED_PAGE_COUNT : HOTBED_PAGE_COUNT)
          }
          part="row"
          tone="muted"
          className="w-full active:scale-100"
        >
          {hiddenCount > 0 ? (
            <ChevronDownIcon aria-hidden className="size-4 shrink-0" />
          ) : (
            <ChevronUpIcon aria-hidden className="size-4 shrink-0" />
          )}
          {hiddenCount > 0 ? (
            <T>
              Show <Var>{Math.min(hiddenCount, HOTBED_PAGE_COUNT)}</Var> more
            </T>
          ) : (
            <T>Show less</T>
          )}
        </ThreadDetailsControl>
      ) : null}
      {refreshFailed ? (
        <p className="px-2.5 pt-1 text-2xs text-muted-foreground">
          <T>Could not refresh Hotbed status.</T>
        </p>
      ) : null}
    </ThreadDetailsSection>
  );
}
