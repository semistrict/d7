import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  hotbedCommandExternalUrl,
  hotbedCommandProgressBar,
  hotbedCommandTitle,
  hotbedSessionExternalUrl,
  isHotbedCommandActive,
} from "@t3tools/client-runtime/hotbed-commands";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  formatMcpWatchArguments,
  formatTimerRemaining,
  formatTimerTarget,
  type WatchedGroupEntry,
  type WatchedHotbedEntry,
  type WatchedMcpEventEntry,
  type WatchedTimerEntry,
} from "@t3tools/client-runtime/state/thread-execution";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { HotbedAnyThreadCommand, HotbedThreadCommandsResult } from "@t3tools/contracts/hotbed";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { part, plural, T, useGT, useMessages, Var } from "gt-react";
import { ArrowUpRightIcon, ClockIcon, RadioIcon, TerminalIcon, UsersIcon } from "lucide-react";
import { Fragment, type MouseEvent, use, useId, useState, useSyncExternalStore } from "react";

import { useOpenHotbedUrl } from "../../hooks/useOpenHotbedUrl";
import { isPageInView, subscribePageInView } from "../../lib/documentActivity";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { tickTextContent } from "../../lib/tickTextContent";
import { textDirection } from "~/textDirection";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { InlineButton } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { TooltipProvider } from "../ui/tooltip";
import { HiddenThreadContext } from "./backgroundThread";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { HotbedCommandRow } from "./ThreadHotbedCommandsPanel";

const IDLE_HOTBED_COMMANDS_ATOM = Atom.make(
  AsyncResult.initial<HotbedThreadCommandsResult, never>(),
).pipe(Atom.withLabel("background-work:hotbed:idle"));

function useThreadHotbedCommands(environmentId: EnvironmentId, threadId: ThreadId) {
  const hiddenThread = use(HiddenThreadContext);
  const view = useOwnerWindow();
  const inView = useSyncExternalStore(
    (listener) => subscribePageInView(listener, view),
    () => isPageInView(view),
  );
  const supportsHotbed = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities.hotbedCommands === true,
  );
  const connected = useAtomValue(
    environmentPresentations.presentationAtom(environmentId),
    (presentation) => presentation?.connection.phase === "connected",
  );
  const active = supportsHotbed && connected && !hiddenThread && inView;
  const queryAtom = serverEnvironment.hotbedThreadCommands({
    environmentId,
    input: { threadId },
  });
  const activeAtom = active ? queryAtom : IDLE_HOTBED_COMMANDS_ATOM;
  const result = useAtomValue(activeAtom);
  const refresh = useAtomRefresh(activeAtom);
  const data = supportsHotbed && connected ? Option.getOrNull(AsyncResult.value(result)) : null;
  const loading = supportsHotbed && connected && result._tag === "Initial";
  const failed = supportsHotbed && connected && result._tag === "Failure";
  const byId = new Map<string, HotbedAnyThreadCommand>();
  for (const command of data?.commands ?? []) byId.set(command.id, command);
  for (const command of data?.completedCommands ?? []) {
    if (!byId.has(command.id)) byId.set(command.id, command);
  }
  return { supportsHotbed, connected, data, byId, loading, failed, refresh };
}

/**
 * Single-line summary for a watched Hotbed command in `ThreadNow`. Upgrades to the live command
 * title, progress label, and Hotbed Cockpit link once Hotbed data is available.
 */
export function WatchedHotbedSummaryTitle({
  environmentId,
  threadId,
  commandId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly commandId: string;
}) {
  const { data, byId } = useThreadHotbedCommands(environmentId, threadId);
  const { openHotbedUrl, openExternalUrl } = useOpenHotbedUrl({ environmentId, threadId });
  const command = byId.get(commandId);
  const title = command ? hotbedCommandTitle(command) : commandId;
  const progress =
    command && isHotbedCommandActive(command)
      ? (hotbedCommandProgressBar(command.progress)?.label ?? null)
      : null;
  const url = command
    ? hotbedCommandExternalUrl(command)
    : hotbedSessionExternalUrl(data?.cockpitUrl);
  return (
    <>
      <T>
        Waiting · Hotbed ·{" "}
        <Var>
          {url ? (
            <InlineButton
              tone="muted"
              onClick={(event) => void openHotbedUrl(url, event)}
              onAuxClick={(event) => {
                if (event.button === 1) {
                  event.preventDefault();
                  openExternalUrl(url);
                }
              }}
            >
              {title}
            </InlineButton>
          ) : (
            title
          )}
        </Var>
      </T>
      {progress ? (
        <>
          {" "}
          <span className="tabular-nums text-muted-foreground/75">({progress})</span>
        </>
      ) : null}
    </>
  );
}

/** Live ticking countdown for a watched timer. */
function TimerCountdown({
  environmentId,
  at,
}: {
  readonly environmentId: EnvironmentId;
  readonly at: string;
}) {
  const m = useMessages();
  const targetMs = Date.parse(at);
  if (!Number.isFinite(targetMs)) return null;
  return (
    <span
      ref={tickTextContent((nowMs) => {
        const remaining = formatTimerRemaining(at, toServerClock(environmentId, nowMs), m);
        return remaining ?? "";
      }, true)}
      className="tabular-nums"
    />
  );
}

/** Compact label for a watched timer when listed alongside other background tasks. */
export function WatchedTimerCompactLabel({
  environmentId,
  at,
  locale,
}: {
  readonly environmentId: EnvironmentId;
  readonly at: string;
  readonly locale: string | undefined;
}) {
  const [mountedAtMs] = useState(() => Date.now());
  const target = formatTimerTarget(at, toServerClock(environmentId, mountedAtMs), locale);
  return (
    <T>
      Timer · <Var>{target}</Var>
    </T>
  );
}

/** Single-line summary for a watched timer in `ThreadNow`. */
export function WatchedTimerSummaryTitle({
  environmentId,
  at,
  locale,
}: {
  readonly environmentId: EnvironmentId;
  readonly at: string;
  readonly locale: string | undefined;
}) {
  const [mountedAtMs] = useState(() => Date.now());
  const target = formatTimerTarget(at, toServerClock(environmentId, mountedAtMs), locale);
  return (
    <>
      <T>
        Waiting · Timer · <Var>{target}</Var>
      </T>{" "}
      <span className="text-muted-foreground/75">
        (<TimerCountdown environmentId={environmentId} at={at} />)
      </span>
    </>
  );
}

/** Details panel section for Hotbed commands watched via `d7_select`. */
export function WatchedHotbedCommands({
  environmentId,
  threadId,
  entries,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly entries: ReadonlyArray<WatchedHotbedEntry>;
}) {
  const gt = useGT();
  const m = useMessages();
  const headingId = useId();
  const { data, byId, loading, failed, refresh } = useThreadHotbedCommands(environmentId, threadId);
  const canStop = useAtomValue(serverEnvironment.stopHotbedCommand.permissionAtom(environmentId));
  const stopCommand = useAtomCommand(serverEnvironment.stopHotbedCommand, {
    label: "hotbed command stop",
  });
  const { openHotbedUrl, openExternalUrl } = useOpenHotbedUrl({ environmentId, threadId });
  const [stoppingId, setStoppingId] = useState<string | null>(null);
  const sessionUrl = hotbedSessionExternalUrl(data?.cockpitUrl);

  const handleOpenHotbedUrl = (url: string, event: MouseEvent<HTMLElement>) => {
    void openHotbedUrl(url, event);
  };

  const stop = async (command: HotbedAnyThreadCommand) => {
    if (stoppingId !== null) return;
    setStoppingId(command.id);
    const outcome = await stopCommand({
      environmentId,
      input: {
        commandId: command.id,
        ...(data?.sessionId ? { sessionId: data.sessionId } : {}),
      },
    });
    setStoppingId(null);
    if (outcome._tag === "Failure" && !isAtomCommandInterrupted(outcome)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not stop Hotbed command`,
          description: thrownErrorMessage(squashAtomCommandFailure(outcome), m) ?? "",
        }),
      );
      return;
    }
    refresh();
  };

  const count = entries.length;
  return (
    <TooltipProvider>
      <section aria-labelledby={headingId} className="ps-6">
        <div className="flex min-h-6 items-center justify-between gap-2 px-1.5">
          <h3 id={headingId} className="text-xs font-medium text-muted-foreground/75">
            {gt`${plural(
              { count },
              {
                one: part`Watching ${{ count }} Hotbed command`,
                other: part`Watching ${{ count }} Hotbed commands`,
              },
            )}`}
          </h3>
          {data?.sessionId && sessionUrl ? (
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
              <span className="max-w-32 truncate">{data.sessionId}</span>
              <ArrowUpRightIcon aria-hidden className="size-3 shrink-0" />
            </ThreadDetailsControl>
          ) : null}
        </div>
        <ul className="m-0 list-none p-0">
          {entries.map((entry) => {
            const command = byId.get(entry.commandId);
            if (command !== undefined) {
              return (
                <Fragment key={entry.taskId}>
                  <HotbedCommandRow
                    environmentId={environmentId}
                    command={command}
                    canStop={canStop}
                    stoppingId={stoppingId}
                    tooltipSide="top"
                    onOpenHotbedUrl={handleOpenHotbedUrl}
                    onOpenExternalUrl={openExternalUrl}
                    onStop={(cmd) => void stop(cmd)}
                  />
                  {entry.error ? (
                    <li className="px-2 pb-1 text-xs text-destructive">{entry.error}</li>
                  ) : null}
                </Fragment>
              );
            }
            return (
              <li key={entry.taskId} className="px-1.5 py-1 text-xs">
                <div className="flex items-center gap-2">
                  <TerminalIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                  <span
                    dir={textDirection(entry.commandId)}
                    className="min-w-0 flex-1 truncate font-mono text-foreground/85"
                  >
                    {entry.commandId}
                  </span>
                  <span className="shrink-0 text-muted-foreground/75">
                    {loading
                      ? gt`Loading…`
                      : failed
                        ? gt`Status unavailable`
                        : gt({ context: "status of background work" })`Waiting`}
                  </span>
                </div>
                {entry.error ? (
                  <p className="ps-5.5 pt-0.5 text-destructive">{entry.error}</p>
                ) : null}
              </li>
            );
          })}
        </ul>
      </section>
    </TooltipProvider>
  );
}

/** Details panel section for timers watched via `d7_select`. */
export function WatchedTimers({
  environmentId,
  entries,
  locale,
}: {
  readonly environmentId: EnvironmentId;
  readonly entries: ReadonlyArray<WatchedTimerEntry>;
  readonly locale: string | undefined;
}) {
  const gt = useGT();
  const headingId = useId();
  const [mountedAtMs] = useState(() => Date.now());
  const nowMs = toServerClock(environmentId, mountedAtMs);
  const count = entries.length;
  return (
    <section aria-labelledby={headingId} className="ps-6">
      <h3
        id={headingId}
        className="flex min-h-5 items-center px-1.5 text-xs font-medium text-muted-foreground/75"
      >
        {gt`${plural(
          { count },
          {
            one: part`Watching ${{ count }} timer`,
            other: part`Watching ${{ count }} timers`,
          },
        )}`}
      </h3>
      <ul className="m-0 list-none p-0">
        {entries.map((entry) => (
          <li key={entry.taskId} className="px-1.5 py-1 text-xs">
            <div className="flex items-center gap-2">
              <ClockIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate font-medium text-foreground/85">
                {formatTimerTarget(entry.at, nowMs, locale)}
              </span>
              <span className="shrink-0 text-muted-foreground/75">
                <TimerCountdown environmentId={environmentId} at={entry.at} />
              </span>
            </div>
            {entry.error ? <p className="ps-5.5 pt-0.5 text-destructive">{entry.error}</p> : null}
          </li>
        ))}
      </ul>
    </section>
  );
}

/** Details panel section for MCP event subscriptions watched via `d7_select`. */
export function WatchedMcpEvents({
  entries,
}: {
  readonly entries: ReadonlyArray<WatchedMcpEventEntry>;
}) {
  const gt = useGT();
  const headingId = useId();
  const count = entries.length;
  return (
    <section aria-labelledby={headingId} className="ps-6">
      <h3
        id={headingId}
        className="flex min-h-5 items-center px-1.5 text-xs font-medium text-muted-foreground/75"
      >
        {gt`${plural(
          { count },
          {
            one: part`Watching ${{ count }} MCP event`,
            other: part`Watching ${{ count }} MCP events`,
          },
        )}`}
      </h3>
      <ul className="m-0 list-none p-0">
        {entries.map((entry) => {
          const title = entry.event ? `${entry.server} · ${entry.event}` : entry.server;
          const args = formatMcpWatchArguments(entry.arguments);
          const modeParts = [
            entry.background
              ? gt({ context: "watch mode" })`Background`
              : gt({ context: "status of background work" })`Waiting`,
            entry.once === undefined
              ? null
              : entry.once
                ? gt({ context: "watch mode" })`One-shot`
                : gt({ context: "watch mode" })`Repeating`,
            entry.owner === "identity" ? gt({ context: "watch owner" })`Inherited` : null,
          ].filter((part): part is string => part !== null);
          return (
            <li key={entry.taskId} className="px-1.5 py-1 text-xs">
              <div className="flex items-center gap-2">
                <RadioIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                <span
                  dir={textDirection(title)}
                  className="min-w-0 flex-1 truncate font-medium text-foreground/85"
                >
                  {title}
                </span>
                <span className="shrink-0 text-muted-foreground/75">{modeParts.join(" · ")}</span>
              </div>
              {args ? (
                <p className="truncate ps-5.5 pt-0.5 font-mono text-2xs text-muted-foreground">
                  {args}
                </p>
              ) : null}
              {entry.error ? <p className="ps-5.5 pt-0.5 text-destructive">{entry.error}</p> : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** Details panel section for watched thread groups that do not have observed threads yet. */
export function WatchedEmptyGroups({
  entries,
}: {
  readonly entries: ReadonlyArray<WatchedGroupEntry>;
}) {
  const gt = useGT();
  const headingId = useId();
  const count = entries.length;
  return (
    <section aria-labelledby={headingId} className="ps-6">
      <h3
        id={headingId}
        className="flex min-h-5 items-center px-1.5 text-xs font-medium text-muted-foreground/75"
      >
        {gt`${plural(
          { count },
          {
            one: part`Watching ${{ count }} thread group`,
            other: part`Watching ${{ count }} thread groups`,
          },
        )}`}
      </h3>
      <ul className="m-0 list-none p-0">
        {entries.map((entry) => (
          <li key={entry.taskId} className="px-1.5 py-1 text-xs">
            <div className="flex items-center gap-2">
              <UsersIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
              <span
                dir={textDirection(entry.name ?? entry.groupId)}
                className="min-w-0 flex-1 truncate font-medium text-foreground/85"
              >
                {entry.name ?? entry.groupId}
              </span>
              <span className="shrink-0 text-muted-foreground/75">{gt`Waiting for threads`}</span>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
