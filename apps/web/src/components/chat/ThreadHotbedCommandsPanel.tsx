import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  HOTBED_COMPLETED_INITIAL_COUNT,
  HOTBED_COMPLETED_PAGE_COUNT,
  createHotbedTransitionClock,
  hotbedCommandElapsedMs,
  hotbedCommandExternalUrl,
  hotbedCommandProgressBar,
  hotbedCommandProgressSummary,
  hotbedCommandStateLabel,
  hotbedCommandStaticSubtitle,
  hotbedCommandTitle,
  hotbedSessionExternalUrl,
  isHotbedCommandActive,
  partitionHotbedThreadCommands,
} from "@t3tools/client-runtime/hotbed-commands";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  HotbedAnyThreadCommand,
  HotbedCommandState,
  HotbedCompletedThreadCommand,
  HotbedThreadCommandsResult,
} from "@t3tools/contracts/hotbed";
import { formatWholeSecondsDuration } from "@t3tools/shared/orchestrationTimingCopy";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  ArrowUpRightIcon,
  BanIcon,
  CheckCircle2Icon,
  ChevronDownIcon,
  ChevronUpIcon,
  PlusIcon,
  SquareIcon,
  TerminalIcon,
  XCircleIcon,
} from "lucide-react";
import { memo, type MouseEvent, use, useRef, useState, useSyncExternalStore } from "react";

import { useOpenHotbedUrl } from "../../hooks/useOpenHotbedUrl";
import { isPageInView, subscribePageInView } from "../../lib/documentActivity";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { tickTextContent } from "../../lib/tickTextContent";
import { cn } from "../../lib/utils";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { textDirection } from "~/textDirection";
import { SectionHeaderStatus } from "../ui/collapsible-section-header";
import { Spinner } from "../ui/spinner";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipProvider, TooltipTrigger } from "../ui/tooltip";
import { HiddenThreadContext } from "./backgroundThread";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import {
  THREAD_DETAILS_PANEL_CHEVRON_CLASS,
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
  THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS,
} from "./threadDetailsPanelStyles";

const HOTBED_PAGE_COUNT = 4;
const EMPTY_COMPLETED_HOTBED_COMMANDS: ReadonlyArray<HotbedCompletedThreadCommand> = [];

const IDLE_HOTBED_COMMANDS_ATOM = Atom.make(
  AsyncResult.initial<HotbedThreadCommandsResult, never>(),
).pipe(Atom.withLabel("thread-details:hotbed:idle"));

const ACTIVE_STATE_DOT_CLASS: Record<HotbedCommandState, string> = {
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
  readonly command: HotbedAnyThreadCommand;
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

function HotbedCommandStatusIcon({ command }: { readonly command: HotbedAnyThreadCommand }) {
  if (isHotbedCommandActive(command)) {
    return (
      <span className="relative inline-flex size-4 shrink-0 items-center justify-center">
        <TerminalIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
        <span
          className={cn(
            "absolute -right-0.5 -top-0.5 size-1.5 rounded-full",
            ACTIVE_STATE_DOT_CLASS[command.state],
          )}
          aria-hidden
        />
      </span>
    );
  }
  if (command.state === "succeeded") {
    return <CheckCircle2Icon aria-hidden className="size-4 shrink-0 text-success" />;
  }
  if (command.state === "failed") {
    return <XCircleIcon aria-hidden className="size-4 shrink-0 text-destructive" />;
  }
  return <BanIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />;
}

export function HotbedCommandRow({
  environmentId,
  command,
  overflow,
  canStop,
  stoppingId,
  tooltipSide = "left",
  onOpenHotbedUrl,
  onOpenExternalUrl,
  onStop,
}: {
  readonly environmentId: EnvironmentId;
  readonly command: HotbedAnyThreadCommand;
  readonly overflow?: boolean;
  readonly canStop: boolean;
  readonly stoppingId: string | null;
  readonly tooltipSide?: "left" | "top";
  readonly onOpenHotbedUrl: (url: string, event: MouseEvent<HTMLElement>) => void;
  readonly onOpenExternalUrl: (url: string) => void;
  readonly onStop: (command: HotbedAnyThreadCommand) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const active = isHotbedCommandActive(command);
  const title = hotbedCommandTitle(command);
  const url = hotbedCommandExternalUrl(command);
  const progressBar = active ? hotbedCommandProgressBar(command.progress) : null;
  const progress = active ? hotbedCommandProgressSummary(command.progress) : null;
  const staticSubtitle = hotbedCommandStaticSubtitle(command, m, {
    includeProgressValue: false,
  });
  const hasTimestamp =
    (command.state === "running" || command.state === "queued") &&
    (command.state === "queued" ? command.queuedAt : (command.startedAt ?? command.queuedAt)) !==
      undefined;
  const stoppable = canStop && active;
  const tooltipState =
    command.state === "failed" && command.exitCode !== undefined
      ? gt`Failed (exit ${{ code: command.exitCode }})`
      : hotbedCommandStateLabel(command.state, m);

  return (
    <li
      data-thread-details-hotbed-overflow={overflow || undefined}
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
                if (url) onOpenHotbedUrl(url, event);
              }}
              onAuxClick={(event) => {
                if (url && event.button === 1) {
                  event.preventDefault();
                  onOpenExternalUrl(url);
                }
              }}
            />
          }
        >
          <HotbedCommandStatusIcon command={command} />
          <span
            className={cn(
              "flex min-w-0 flex-1 flex-col gap-0.5",
              stoppable &&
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
              <span
                className={cn(
                  "flex min-w-0 items-center gap-1 text-2xs font-normal leading-4",
                  command.state === "failed" ? "text-destructive" : "text-muted-foreground",
                )}
              >
                {staticSubtitle ? <span className="min-w-0 truncate">{staticSubtitle}</span> : null}
                {hasTimestamp ? (
                  <span className="shrink-0 tabular-nums">
                    {staticSubtitle ? "· " : null}
                    <HotbedCommandElapsed environmentId={environmentId} command={command} />
                  </span>
                ) : null}
              </span>
            ) : null}
            {progressBar && active ? (
              <span data-hotbed-progress-bar className="mt-0.5 flex min-w-0 items-center gap-2">
                <span
                  aria-hidden
                  className="relative h-1 min-w-0 flex-1 overflow-hidden rounded-full bg-muted-foreground/25 dark:bg-muted-foreground/20 forced-colors:outline"
                >
                  {progressBar.percent > 0 ? (
                    <span
                      className={cn(
                        "absolute inset-y-0 start-0 rounded-full transition-[width] duration-200 motion-reduce:transition-none forced-colors:bg-[Highlight]",
                        ACTIVE_STATE_DOT_CLASS[command.state],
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
        <TooltipPopup side={tooltipSide}>
          <span className="block font-medium" dir={textDirection(title)}>
            {title}
          </span>
          <span className="block text-muted-foreground">
            {[command.id, tooltipState, command.node, progress].filter(Boolean).join(" · ")}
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
      {stoppable ? (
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
                onClick={() => onStop(command)}
              />
            }
            label={
              <>
                <T>Stop command</T>
              </>
            }
            side={tooltipSide}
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
}

/**
 * Hotbed commands for the current thread. Active and recently completed commands show directly,
 * and older completed commands tuck into a collapsible Completed section. Memoized: the details
 * card builds this inside a render prop.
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
      <ThreadHotbedCommandsList
        key={`commands:${props.environmentId}:${props.threadId}`}
        {...props}
      />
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
  const { openHotbedUrl, openExternalUrl } = useOpenHotbedUrl({
    environmentId: props.environmentId,
    threadId: props.threadId,
  });
  const [stoppingId, setStoppingId] = useState<string | null>(null);
  const [visibleCount, setVisibleCount] = useState(HOTBED_PAGE_COUNT);
  const [completedExpanded, setCompletedExpanded] = useState(false);
  const [completedVisibleCount, setCompletedVisibleCount] = useState(
    HOTBED_COMPLETED_INITIAL_COUNT,
  );
  const [hotbedClock] = useState(createHotbedTransitionClock);
  const completedListRef = useRef<HTMLUListElement>(null);

  const data = connected ? Option.getOrNull(AsyncResult.value(result)) : null;
  const completedCommands = data?.completedCommands ?? EMPTY_COMPLETED_HOTBED_COMMANDS;
  const nowMs = useSyncExternalStore(
    (listener) =>
      hotbedClock.subscribe(
        completedCommands,
        (localMs) => toServerClock(props.environmentId, localMs),
        listener,
        view,
      ),
    hotbedClock.snapshot,
  );
  const { current, completed } = partitionHotbedThreadCommands(
    data,
    toServerClock(props.environmentId, nowMs),
  );

  if (!connected) return null;
  if (data === null || current.length + completed.length === 0) return null;
  const refreshFailed = result._tag === "Failure";

  const sessionUrl = hotbedSessionExternalUrl(data.cockpitUrl);
  const hiddenCount = Math.max(0, current.length - visibleCount);
  const completedHiddenCount = Math.max(0, completed.length - completedVisibleCount);
  const completedNextPageCount = Math.min(completedHiddenCount, HOTBED_COMPLETED_PAGE_COUNT);
  const failedCompletedCount = completed.filter((cmd) => cmd.state === "failed").length;

  const reportFailure = (title: string, error: unknown) => {
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title,
        description: thrownErrorMessage(error, m) ?? String(error),
      }),
    );
  };

  const stop = async (command: HotbedAnyThreadCommand) => {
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

  const handleOpenHotbedUrl = (url: string, event: MouseEvent<HTMLElement>) => {
    void openHotbedUrl(url, event);
  };

  const showMoreCompleted = () => {
    const exhausting = completedHiddenCount <= HOTBED_COMPLETED_PAGE_COUNT;
    setCompletedVisibleCount((count) => count + HOTBED_COMPLETED_PAGE_COUNT);
    // The button unmounts on the final page; focus the list so focus isn't dropped.
    if (exhausting) completedListRef.current?.focus({ preventScroll: true });
  };

  return (
    <ThreadDetailsSection
      headingId="thread-details-hotbed-heading"
      title={gt`Hotbed Commands`}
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
      {current.length > 0 ? (
        <>
          <ul className="m-0 max-h-[15.5rem] list-none overflow-y-auto p-0">
            {current.slice(0, visibleCount).map((command, index) => (
              <HotbedCommandRow
                key={command.id}
                environmentId={props.environmentId}
                command={command}
                overflow={index >= HOTBED_PAGE_COUNT}
                canStop={canStop}
                stoppingId={stoppingId}
                onOpenHotbedUrl={handleOpenHotbedUrl}
                onOpenExternalUrl={openExternalUrl}
                onStop={(cmd) => void stop(cmd)}
              />
            ))}
          </ul>
          {current.length > HOTBED_PAGE_COUNT ? (
            <ThreadDetailsControl
              variant="ghost"
              size="sm"
              onClick={() =>
                setVisibleCount(
                  hiddenCount > 0 ? visibleCount + HOTBED_PAGE_COUNT : HOTBED_PAGE_COUNT,
                )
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
        </>
      ) : null}
      {completed.length > 0 ? (
        <div>
          <ThreadDetailsControl
            aria-expanded={completedExpanded}
            onClick={() => setCompletedExpanded((expanded) => !expanded)}
          >
            <TerminalIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
            <span className={cn(THREAD_DETAILS_PANEL_LABEL_CLASS, "min-w-0 flex-1 truncate")}>
              <T>Completed</T>
            </span>
            {failedCompletedCount > 0 ? (
              <SectionHeaderStatus>
                <T>
                  <Var>{failedCompletedCount}</Var> failed
                </T>
              </SectionHeaderStatus>
            ) : null}
            {completedExpanded ? null : (
              <span className="shrink-0 text-xs font-normal tabular-nums text-muted-foreground">
                {completed.length}
              </span>
            )}
            <ChevronDownIcon
              aria-hidden
              className={cn(
                THREAD_DETAILS_PANEL_CHEVRON_CLASS,
                "transition-transform",
                !completedExpanded && "-rotate-90",
              )}
            />
          </ThreadDetailsControl>
          {completedExpanded ? (
            <>
              <ul
                ref={completedListRef}
                tabIndex={-1}
                aria-label={gt`Completed Hotbed commands`}
                className="m-0 max-h-[18rem] list-none overflow-y-auto p-0 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
              >
                {completed.slice(0, completedVisibleCount).map((command) => (
                  <HotbedCommandRow
                    key={command.id}
                    environmentId={props.environmentId}
                    command={command}
                    canStop={false}
                    stoppingId={null}
                    onOpenHotbedUrl={handleOpenHotbedUrl}
                    onOpenExternalUrl={openExternalUrl}
                    onStop={() => {}}
                  />
                ))}
              </ul>
              {completedHiddenCount > 0 ? (
                <button
                  type="button"
                  onClick={showMoreCompleted}
                  className={`flex h-8 w-full cursor-pointer items-center rounded-lg ${THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS} text-sm font-medium text-muted-foreground/70 hover:bg-black/[0.055] hover:text-foreground/80 dark:hover:bg-white/[0.075]`}
                >
                  <PlusIcon aria-hidden className="size-4 shrink-0" />
                  <T>
                    Show <Var>{completedNextPageCount}</Var> more
                  </T>
                </button>
              ) : null}
            </>
          ) : null}
        </div>
      ) : null}
      {refreshFailed ? (
        <p className="px-2.5 pt-1 text-2xs text-muted-foreground">
          <T>Could not refresh Hotbed status.</T>
        </p>
      ) : null}
    </ThreadDetailsSection>
  );
}
