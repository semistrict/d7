import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import type { CommandOutputView } from "@t3tools/client-runtime/state/command-output";
import { commandDisplayText } from "@t3tools/client-runtime/work-log/command-label";
import { formatSubagentDisplayTitle } from "@t3tools/client-runtime/state/subagent-display";
import {
  collectEmptyWatchedGroups,
  collectWatchedSelectEvents,
  collectWatchedThreads,
  watchedThreadStatusSummary,
  workstreamThreadStatusSummary,
} from "@t3tools/client-runtime/state/thread-execution";
import { EnvironmentId, ThreadId, type TurnItemId } from "@t3tools/contracts/baseSchemas";
import type {
  McpEventWatch,
  OrchestrationV2PendingBackgroundTask,
} from "@t3tools/contracts/orchestrationV2";
import { parseWorkstreamWatchHoldSummary } from "@t3tools/contracts/workstreams";
import {
  backgroundWorkHoldsCompletion,
  isMcpEventWatchTask,
  isPullRequestWatchTask,
  isThreadGroupWatchTask,
  isWatchedThreadOrWorkstreamTask,
  watchedThreadsFromTask,
  workstreamWatchHoldFromTask,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";
import { part, plural, T, useGT, useMessages } from "gt-react";
import { LockIcon } from "lucide-react";
import { useEffect, useId, useState, type ComponentProps } from "react";

import { getDockyardContextSnapshot } from "~/lib/dockyardApi";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { useSideThreadTrigger } from "../../hooks/useSideThreadTrigger";
import {
  useChildThreadInputs,
  useQuietThreadShell,
  useThreadStructureValue,
} from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import {
  loadWorkstreamDetail,
  useWorkstreamById,
  useWorkstreamDetail,
} from "../cloud/multiplayer/multiplayerLiveStore";
import { ThreadLink, WorkstreamLink } from "../entityLinks/EntityLink";
import { InlineButton } from "../ui/button";
import { BackgroundWorkStatus } from "./AgentElapsed";
import { CommandOutputPanel, useCommandOutputStreaming } from "./CommandOutputPanel";
import { ShellCommandBlock } from "./ShellCommandBlock";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { useThreadNowDisclosure } from "./ThreadNow";
import { threadRelationshipStatusLabel } from "./ThreadRelationshipIcon";
import { SubagentTurnItemLink } from "./V2LifecycleRow";
import { WatchedPullRequests } from "./WatchedPullRequests";
import {
  WatchedEmptyGroups,
  WatchedHotbedCommands,
  WatchedMcpEvents,
  WatchedTimers,
} from "./WatchedSelectEvents";

const EMPTY_MCP_EVENT_WATCHES: ReadonlyArray<McpEventWatch> = [];
const selectMcpEventWatches = (structure: ThreadStructure | null) =>
  structure?.thread.mcpEventWatches ?? EMPTY_MCP_EVENT_WATCHES;

interface BackgroundWorkCommonProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>;
  readonly turnItems: ThreadStructure["turnItems"];
  /** The single task's text as the line shows it; without it, Details is always offered. */
  readonly lineLabel: string | undefined;
}

export interface BackgroundWorkDetailsProps extends BackgroundWorkCommonProps {
  readonly locale?: string | undefined;
  readonly onOpenThread: ComponentProps<typeof SubagentTurnItemLink>["onOpenThread"];
  readonly onOpenWorkstream?: ((workstreamId: string) => void) | undefined;
}

function buildBackgroundSections(
  tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>,
  turnItems: ThreadStructure["turnItems"],
  streamsOutput: boolean,
  lineLabel: string | undefined,
  gt: ReturnType<typeof useGT>,
) {
  const kindLabel = (kind: string) => {
    switch (kind) {
      case "subagent":
        return gt({ context: "kind of background work" })`subagent`;
      case "command":
        return gt({ context: "kind of background work" })`command`;
      case "monitor":
        return gt({ context: "kind of background work" })`monitor`;
      case "background_task":
        return gt({ context: "kind of background work" })`background task`;
      default:
        return kind.replaceAll("_", " ");
    }
  };
  return tasks
    .filter(
      (task) =>
        !isPullRequestWatchTask(task) &&
        !isWatchedThreadOrWorkstreamTask(task) &&
        !isMcpEventWatchTask(task) &&
        !isThreadGroupWatchTask(task),
    )
    .map((task) => {
      const itemKey = task.nativeItemId ?? task.taskId;
      const item = turnItems.findLast((candidate) =>
        task.itemId === undefined
          ? candidate.id === itemKey ||
            candidate.nativeItemRef?.nativeId === itemKey ||
            (task.kind === "subagent" &&
              candidate.type === "subagent" &&
              candidate.subagentId === task.taskId)
          : candidate.id === task.itemId,
      );
      const command = task.command ?? (item?.type === "command_execution" ? item.input : undefined);
      const description = task.description?.trim();
      const describedApart = !!description && description !== command?.trim();
      const title = describedApart
        ? description
        : command
          ? gt({ context: "title of a background shell command" })`Command`
          : kindLabel(task.kind);
      const outputItemId =
        streamsOutput && item?.type === "command_execution" && item.status === "running"
          ? item.id
          : undefined;
      const agent = task.kind === "subagent" && item?.type === "subagent" ? item : undefined;
      const childThreadId =
        task.kind === "subagent" ? (task.childThreadId ?? agent?.childThreadId) : undefined;
      const addsToLine =
        (describedApart && description !== lineLabel) ||
        (!!command && command.trim() !== lineLabel) ||
        !!childThreadId ||
        !!agent;
      return {
        task,
        item,
        command,
        commandAsTitle: !!command && !describedApart,
        title,
        outputItemId,
        childThreadId,
        agent,
        addsToLine,
      };
    });
}

function BackgroundWorkBranchRow({
  isLast,
  children,
}: {
  readonly isLast: boolean;
  readonly children: React.ReactNode;
}) {
  return (
    <div className="relative ps-6">
      {/* One opacity group so the spine and rounded branch never double-darken where they meet. */}
      <span
        aria-hidden
        className="pointer-events-none absolute start-2.5 -top-px bottom-0 w-3 text-muted-foreground opacity-45"
      >
        {isLast ? null : <span className="absolute inset-y-0 start-0 border-s border-current" />}
        <span className="absolute start-0 top-0 h-[calc(50%+1px)] w-full rounded-es-md border-s border-b border-current" />
      </span>
      {children}
    </div>
  );
}

function PendingSubagentRow({
  environmentId,
  childThreadId,
  title,
  action,
  onOpenThread,
}: {
  environmentId: EnvironmentId;
  childThreadId: ThreadId | null | undefined;
  title: string;
  action: React.ReactNode;
  onOpenThread: ComponentProps<typeof SubagentTurnItemLink>["onOpenThread"];
}) {
  const m = useMessages();
  const trigger = useSideThreadTrigger();
  const child = useQuietThreadShell(
    childThreadId ? scopeThreadRef(environmentId, childThreadId) : null,
  )?.source;
  const status = child?.activityRunStatus ?? child?.status ?? null;
  const displayTitle = formatSubagentDisplayTitle(title);
  const control = (
    <ThreadDetailsControl
      part="backgroundAgent"
      {...(childThreadId
        ? trigger((intent) => {
            onOpenThread(childThreadId, undefined, intent);
          })
        : { render: <div /> })}
    >
      <span
        dir={textDirection(displayTitle)}
        className="min-w-0 flex-1 truncate text-left text-xs font-normal text-muted-foreground transition-colors group-hover/subagent:text-foreground"
      >
        {displayTitle}
      </span>
      {action ?? (
        <span className="shrink-0 text-xs font-normal text-muted-foreground/70">
          {threadRelationshipStatusLabel(status, m)}
        </span>
      )}
    </ThreadDetailsControl>
  );
  if (!childThreadId) return control;
  return (
    <ThreadLink
      environmentId={environmentId}
      threadId={childThreadId}
      title={displayTitle}
      render={control}
    />
  );
}

function WatchedThreadRow({
  hostEnvironmentId,
  environmentId,
  watchedThreadId,
  fallbackTitle,
  fallbackStatus,
  isPrivate = false,
  onOpenThread,
}: {
  readonly hostEnvironmentId: EnvironmentId;
  readonly environmentId: EnvironmentId | null;
  readonly watchedThreadId: ThreadId;
  readonly fallbackTitle: string;
  readonly fallbackStatus?: { readonly label: string; readonly needsUser: boolean } | null;
  readonly isPrivate?: boolean;
  readonly onOpenThread: ComponentProps<typeof SubagentTurnItemLink>["onOpenThread"];
}) {
  const m = useMessages();
  const trigger = useSideThreadTrigger();
  const shell = useQuietThreadShell(
    !isPrivate && environmentId !== null ? scopeThreadRef(environmentId, watchedThreadId) : null,
  );
  const title = isPrivate ? fallbackTitle : shell?.title?.trim() || fallbackTitle;
  const status = isPrivate
    ? null
    : (watchedThreadStatusSummary(shell, m) ?? fallbackStatus ?? null);
  const canOpen = !isPrivate && environmentId !== null;
  const control = (
    <ThreadDetailsControl
      part="backgroundAgent"
      {...(canOpen
        ? trigger((intent) => {
            onOpenThread(
              watchedThreadId,
              environmentId,
              environmentId === hostEnvironmentId ? intent : undefined,
            );
          })
        : { render: <div />, className: "cursor-default" })}
    >
      {isPrivate ? (
        <LockIcon aria-hidden className="size-3 shrink-0 text-muted-foreground/75" />
      ) : null}
      <span
        dir={textDirection(title)}
        className={cn(
          "min-w-0 flex-1 truncate text-left text-xs font-normal text-muted-foreground",
          canOpen && "transition-colors group-hover/subagent:text-foreground",
        )}
      >
        {title}
      </span>
      {status ? (
        <span
          className={cn(
            "shrink-0 text-xs font-normal",
            status.needsUser
              ? "text-info-foreground group-hover/subagent:underline underline-offset-2"
              : "text-muted-foreground/70",
          )}
        >
          {status.label}
        </span>
      ) : null}
    </ThreadDetailsControl>
  );
  if (!canOpen) return control;
  return (
    <ThreadLink
      environmentId={environmentId}
      threadId={watchedThreadId}
      title={title}
      render={control}
    />
  );
}

function WatchedWorkstreamSection({
  hostEnvironmentId,
  threadId,
  task,
  workstreamId,
  isLastSection,
  onOpenThread,
  onOpenWorkstream,
}: {
  readonly hostEnvironmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly task: OrchestrationV2PendingBackgroundTask;
  readonly workstreamId: string;
  readonly isLastSection: boolean;
  readonly onOpenThread: ComponentProps<typeof SubagentTurnItemLink>["onOpenThread"];
  readonly onOpenWorkstream?: ((workstreamId: string) => void) | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const sectionId = useId();
  const workstream = useWorkstreamById(workstreamId);
  const detailState = useWorkstreamDetail(workstreamId);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads workstream detail once when the Details panel expands
  useEffect(() => {
    if (getDockyardContextSnapshot() === null) return;
    void loadWorkstreamDetail(workstreamId);
  }, [workstreamId]);

  const parsed = task.description ? parseWorkstreamWatchHoldSummary(task.description) : null;
  const workstreamTitle =
    detailState.detail?.workstream.title?.trim() ||
    workstream?.title?.trim() ||
    parsed?.workstreamName ||
    workstreamId;

  const detailThreads = detailState.detail?.threads ?? [];
  const detailById = new Map(detailThreads.map((entry) => [entry.threadId, entry]));
  const explicitThreads = watchedThreadsFromTask(task);
  const useLiveWorkstreamThreads = parsed?.kind === "workstream" || explicitThreads.length === 0;
  const rows = useLiveWorkstreamThreads
    ? detailThreads
        .filter((entry) => entry.threadId !== threadId)
        .map((entry) => {
          const isPrivate = entry.myRole === "none";
          return {
            threadId: ThreadId.make(entry.threadId),
            environmentId:
              !isPrivate && entry.environmentId ? EnvironmentId.make(entry.environmentId) : null,
            fallbackTitle: isPrivate ? gt`Private thread` : entry.title?.trim() || entry.threadId,
            fallbackStatus: isPrivate
              ? null
              : workstreamThreadStatusSummary(entry.report?.status, m),
            isPrivate,
          };
        })
    : explicitThreads.map((entry) => {
        const detailThread = detailById.get(entry.threadId);
        const isPrivate = detailThread?.myRole === "none";
        return {
          threadId: entry.threadId,
          environmentId: isPrivate
            ? null
            : (entry.environmentId ??
              (detailThread?.environmentId
                ? EnvironmentId.make(detailThread.environmentId)
                : null)),
          fallbackTitle: isPrivate
            ? gt`Private thread`
            : detailThread?.title?.trim() || entry.title || entry.threadId,
          fallbackStatus: isPrivate
            ? null
            : workstreamThreadStatusSummary(detailThread?.report?.status, m),
          isPrivate,
        };
      });

  const count =
    parsed?.kind === "launched" || parsed?.kind === "filtered"
      ? (parsed.count ?? rows.length)
      : rows.length;
  const heading =
    parsed?.kind === "launched" && count > 0
      ? gt`${plural(
          { count },
          {
            one: part`Watching ${{ count }} launched thread`,
            other: part`Watching ${{ count }} launched threads`,
          },
        )}`
      : count > 0
        ? gt`${plural(
            { count },
            {
              one: part`Watching ${{ count }} thread`,
              other: part`Watching ${{ count }} threads`,
            },
          )}`
        : gt`Watching workstream`;

  return (
    <section aria-labelledby={sectionId}>
      <div className="flex min-h-5 items-baseline gap-1.5 ps-6 pe-1.5 text-xs font-medium text-muted-foreground/75">
        <h3 id={sectionId} className="shrink-0">
          {heading}
        </h3>
        <span aria-hidden className="shrink-0 text-muted-foreground/50">
          ·
        </span>
        {onOpenWorkstream ? (
          <WorkstreamLink
            workstreamId={workstreamId}
            render={
              <InlineButton
                tone="muted"
                className="min-w-0"
                onClick={() => onOpenWorkstream(workstreamId)}
              />
            }
          >
            <span dir={textDirection(workstreamTitle)} className="min-w-0 truncate">
              {workstreamTitle}
            </span>
          </WorkstreamLink>
        ) : (
          <span dir={textDirection(workstreamTitle)} className="min-w-0 truncate">
            {workstreamTitle}
          </span>
        )}
      </div>
      {rows.length > 0 ? (
        rows.map((row, index) => (
          <BackgroundWorkBranchRow
            key={`${row.environmentId ?? ""}:${row.threadId}`}
            isLast={isLastSection && index === rows.length - 1}
          >
            <WatchedThreadRow
              hostEnvironmentId={hostEnvironmentId}
              environmentId={row.environmentId}
              watchedThreadId={row.threadId}
              fallbackTitle={row.fallbackTitle}
              fallbackStatus={row.fallbackStatus}
              isPrivate={row.isPrivate}
              onOpenThread={onOpenThread}
            />
          </BackgroundWorkBranchRow>
        ))
      ) : detailState.loading ? (
        <BackgroundWorkBranchRow isLast={isLastSection}>
          <div className="px-1.5 py-0.5 text-xs text-muted-foreground/70">
            {gt`Loading threads…`}
          </div>
        </BackgroundWorkBranchRow>
      ) : onOpenWorkstream ? (
        <BackgroundWorkBranchRow isLast={isLastSection}>
          <ThreadDetailsControl
            part="backgroundAgent"
            onClick={() => onOpenWorkstream(workstreamId)}
          >
            <span
              dir={textDirection(workstreamTitle)}
              className="min-w-0 flex-1 truncate text-left text-xs font-normal text-muted-foreground transition-colors group-hover/subagent:text-foreground"
            >
              {workstreamTitle}
            </span>
            <span className="shrink-0 text-xs font-normal text-muted-foreground/70">
              {gt`Open workstream`}
            </span>
          </ThreadDetailsControl>
        </BackgroundWorkBranchRow>
      ) : null}
    </section>
  );
}

export function BackgroundWorkDetailsTrigger(props: BackgroundWorkCommonProps) {
  const gt = useGT();
  const { open, setOpen, panelId } = useThreadNowDisclosure();
  const streamsOutput = useCommandOutputStreaming(props.environmentId);
  const sections = buildBackgroundSections(
    props.tasks,
    props.turnItems,
    streamsOutput,
    props.lineLabel,
    gt,
  );
  const [only] = props.tasks.length === 1 ? sections : [];
  const [outputSeenFor, setOutputSeenFor] = useState<TurnItemId | null>(null);
  // Only the output says whether a running command has printed anything, so watch it until the
  // first text arrives, then stop. A silent command sends nothing after the first frame.
  const probedItemId =
    !open && only && !only.addsToLine && only.outputItemId !== outputSeenFor
      ? only.outputItemId
      : undefined;
  const probe = useEnvironmentQuery<CommandOutputView, unknown>(
    only && probedItemId
      ? orchestrationEnvironment.v2.commandOutput({
          environmentId: props.environmentId,
          input: {
            threadId: only.task.sourceThreadId ?? only.item?.threadId ?? props.threadId,
            itemId: probedItemId,
          },
        })
      : null,
  );
  if (probedItemId && probe.data && probe.data.output.text.length > 0) {
    setOutputSeenFor(probedItemId);
  }
  const repeatsLine =
    !!only && !only.addsToLine && (!only.outputItemId || only.outputItemId !== outputSeenFor);
  return (
    <InlineButton
      aria-expanded={open}
      aria-controls={panelId}
      // Expanding details that only repeat the line is noise, unless the line is cut off or already open.
      className={!open && repeatsLine ? "hidden in-data-text-cut-off:inline-flex" : undefined}
      onClick={() => setOpen(!open)}
    >
      {open ? <T>Hide</T> : <T>Details</T>}
    </InlineButton>
  );
}

function BackgroundWorkDetailsContent(
  props: BackgroundWorkDetailsProps & { readonly panelId: string },
) {
  const gt = useGT();
  const subagentsId = useId();
  const watchedThreadsId = useId();
  const streamsOutput = useCommandOutputStreaming(props.environmentId);
  const parentRef = scopeThreadRef(props.environmentId, props.threadId);
  const requests = useChildThreadInputs(parentRef);
  const mcpEventWatches = useThreadStructureValue(parentRef, selectMcpEventWatches);
  const watches = props.tasks.filter(isPullRequestWatchTask);
  const selectEvents = collectWatchedSelectEvents(props.tasks, mcpEventWatches);
  const emptyGroups = collectEmptyWatchedGroups(props.tasks);
  const workstreamWatches = props.tasks.flatMap((task) => {
    const workstreamWatch = workstreamWatchHoldFromTask(task);
    return workstreamWatch === null ? [] : [{ task, workstreamId: workstreamWatch.workstreamId }];
  });
  const watchedThreads = collectWatchedThreads(
    props.tasks.filter(
      (task) => !isPullRequestWatchTask(task) && workstreamWatchHoldFromTask(task) === null,
    ),
    props.environmentId,
  );
  const hasTrailingSelectSections =
    emptyGroups.length > 0 ||
    selectEvents.hotbed.length > 0 ||
    selectEvents.timers.length > 0 ||
    selectEvents.mcpEvents.length > 0 ||
    watches.length > 0;
  const sections = buildBackgroundSections(
    props.tasks,
    props.turnItems,
    streamsOutput,
    props.lineLabel,
    gt,
  );
  const agents = sections
    .filter((row) => row.task.kind === "subagent")
    .map((row) => {
      const remote = row.agent?.remoteChild;
      const request = requests.find(
        (child) =>
          child.environmentId === (remote?.environmentId ?? props.environmentId) &&
          child.id === (remote?.threadId ?? row.childThreadId),
      );
      const action = request ? (
        <span className="text-info-foreground group-hover/subagent:underline underline-offset-2">
          {request.hasPendingApprovals ? <T>Open approval</T> : <T>Open question</T>}
        </span>
      ) : null;
      return { ...row, action };
    })
    .sort((a, b) => Number(!!b.action) - Number(!!a.action));
  const other = sections.filter((row) => row.task.kind !== "subagent");
  const showSubagentsHeading =
    other.length > 0 ||
    workstreamWatches.length > 0 ||
    watchedThreads.length > 0 ||
    hasTrailingSelectSections;
  const showWatchedThreadsHeading =
    agents.length > 0 ||
    other.length > 0 ||
    workstreamWatches.length > 0 ||
    hasTrailingSelectSections;
  return (
    <div
      id={props.panelId}
      role="region"
      aria-label={gt`Background work`}
      className="grid grid-rows-[1fr] opacity-100 transition-[grid-template-rows,opacity] duration-200 ease-out starting:grid-rows-[0fr] starting:opacity-0 motion-reduce:transition-none"
    >
      <div className="min-h-0 overflow-hidden">
        <div className="relative mb-1.5 max-h-96 overflow-y-auto pe-0.5 [&>section:not(:first-child)]:pt-1">
          {agents.length > 0 ? (
            <section aria-labelledby={subagentsId}>
              <h3
                id={subagentsId}
                className={cn(
                  "flex min-h-5 items-center ps-6 text-xs font-medium text-muted-foreground/75",
                  !showSubagentsHeading && "sr-only",
                )}
              >
                {gt`Subagents`}
              </h3>
              {agents.map(({ task, agent, title, childThreadId, action }, index) => {
                const isLast =
                  index === agents.length - 1 &&
                  other.length === 0 &&
                  workstreamWatches.length === 0 &&
                  watchedThreads.length === 0 &&
                  !hasTrailingSelectSections;
                const row = !agent ? (
                  <PendingSubagentRow
                    environmentId={props.environmentId}
                    childThreadId={childThreadId}
                    title={title}
                    action={action}
                    onOpenThread={props.onOpenThread}
                  />
                ) : (
                  <SubagentTurnItemLink
                    parentRef={parentRef}
                    item={agent}
                    onOpenThread={props.onOpenThread}
                    background={{
                      action,
                      fallbackTitle: title,
                      childThreadId,
                    }}
                  />
                );
                return (
                  <BackgroundWorkBranchRow key={task.taskId} isLast={isLast}>
                    {row}
                  </BackgroundWorkBranchRow>
                );
              })}
            </section>
          ) : null}
          {other.length > 0 ? (
            <section
              aria-label={
                other.every((row) => row.task.kind === "command") ? gt`Commands` : gt`Tasks`
              }
            >
              {other.map(({ task, title, command, commandAsTitle, outputItemId, item }, index) => {
                const isLast =
                  index === other.length - 1 &&
                  workstreamWatches.length === 0 &&
                  watchedThreads.length === 0 &&
                  !hasTrailingSelectSections;
                const waiting = item?.status === "waiting" || backgroundWorkHoldsCompletion([task]);
                const status = (
                  <BackgroundWorkStatus
                    environmentId={props.environmentId}
                    label={
                      waiting
                        ? gt({ context: "status of background work" })`Waiting`
                        : gt({ context: "status of background work" })`Running`
                    }
                    timing={
                      item?.startedAt
                        ? {
                            status: waiting && item.status === "running" ? "waiting" : item.status,
                            startedAt: DateTime.formatIso(item.startedAt),
                            completedAt: null,
                          }
                        : null
                    }
                  />
                );
                return (
                  <BackgroundWorkBranchRow key={task.taskId} isLast={isLast}>
                    <div className="space-y-1 px-1.5 py-0.5 text-xs">
                      {!commandAsTitle ? (
                        <div className="flex items-baseline gap-2">
                          <span className="font-medium text-muted-foreground wrap-anywhere">
                            {title}
                          </span>
                          {status}
                        </div>
                      ) : null}
                      {command || outputItemId ? (
                        <ShellCommandBlock
                          command={command && commandDisplayText(command)}
                          status={commandAsTitle ? status : null}
                        >
                          {outputItemId ? (
                            <CommandOutputPanel
                              environmentId={props.environmentId}
                              threadId={task.sourceThreadId ?? item?.threadId ?? props.threadId}
                              itemId={outputItemId}
                              resizable={props.tasks.length > 1 ? "compact" : "full"}
                            />
                          ) : null}
                        </ShellCommandBlock>
                      ) : null}
                    </div>
                  </BackgroundWorkBranchRow>
                );
              })}
            </section>
          ) : null}
          {workstreamWatches.map(({ task, workstreamId }, index) => (
            <WatchedWorkstreamSection
              key={task.taskId}
              hostEnvironmentId={props.environmentId}
              threadId={props.threadId}
              task={task}
              workstreamId={workstreamId}
              isLastSection={
                index === workstreamWatches.length - 1 &&
                watchedThreads.length === 0 &&
                !hasTrailingSelectSections
              }
              onOpenThread={props.onOpenThread}
              onOpenWorkstream={props.onOpenWorkstream}
            />
          ))}
          {watchedThreads.length > 0 ? (
            <section aria-labelledby={watchedThreadsId}>
              <h3
                id={watchedThreadsId}
                className={cn(
                  "flex min-h-5 items-center ps-6 text-xs font-medium text-muted-foreground/75",
                  !showWatchedThreadsHeading && "sr-only",
                )}
              >
                {gt`${plural(
                  { count: watchedThreads.length },
                  {
                    one: part`Watching ${{ count: watchedThreads.length }} thread`,
                    other: part`Watching ${{ count: watchedThreads.length }} threads`,
                  },
                )}`}
              </h3>
              {watchedThreads.map((entry, index) => (
                <BackgroundWorkBranchRow
                  key={entry.key}
                  isLast={index === watchedThreads.length - 1 && !hasTrailingSelectSections}
                >
                  <WatchedThreadRow
                    hostEnvironmentId={props.environmentId}
                    environmentId={entry.environmentId}
                    watchedThreadId={entry.threadId}
                    fallbackTitle={entry.fallbackTitle}
                    onOpenThread={props.onOpenThread}
                  />
                </BackgroundWorkBranchRow>
              ))}
            </section>
          ) : null}
          {emptyGroups.length > 0 ? <WatchedEmptyGroups entries={emptyGroups} /> : null}
          {selectEvents.hotbed.length > 0 ? (
            <WatchedHotbedCommands
              environmentId={props.environmentId}
              threadId={props.threadId}
              entries={selectEvents.hotbed}
            />
          ) : null}
          {selectEvents.timers.length > 0 ? (
            <WatchedTimers
              environmentId={props.environmentId}
              entries={selectEvents.timers}
              locale={props.locale}
            />
          ) : null}
          {selectEvents.mcpEvents.length > 0 ? (
            <WatchedMcpEvents entries={selectEvents.mcpEvents} />
          ) : null}
          {watches.length > 0 ? (
            <div className="ps-6">
              <WatchedPullRequests threadRef={parentRef} tasks={watches} />
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

export function BackgroundWorkDetailsPanel(props: BackgroundWorkDetailsProps) {
  const { open, panelId } = useThreadNowDisclosure();
  if (!open) return null;
  return <BackgroundWorkDetailsContent {...props} panelId={panelId} />;
}
