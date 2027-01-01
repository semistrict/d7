import { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type McpEventWatch,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
  isOrchestrationV2WorkActive,
} from "@t3tools/contracts/orchestrationV2";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import {
  THREAD_HOLD_MAX_THREADS,
  type ThreadHold,
  type ThreadHoldThread,
} from "@t3tools/contracts/threadHold";
import { type ThreadWatch, threadWatchTargetKey } from "@t3tools/contracts/threadWatch";
import { parseWorkstreamWatchHoldId } from "@t3tools/contracts/workstreams";
import * as Predicate from "effect/Predicate";

import { resolveT3McpToolId } from "./t3McpToolPresentation.ts";

const BACKGROUND_TURN_ITEM_TYPES = new Set<OrchestrationV2TurnItem["type"]>([
  "command_execution",
  "dynamic_tool",
  "subagent",
]);

// Plans and text streams can stay open across tool calls without executing work.
const EXECUTION_TURN_ITEM_TYPES = new Set<OrchestrationV2TurnItem["type"]>([
  ...BACKGROUND_TURN_ITEM_TYPES,
  "file_change",
  "file_search",
  "web_search",
  "compaction",
]);

// waiting is completed work awaiting checkpoints. rolled_back passes rollbackEndedBackgroundWork first.
const SETTLED_FOR_BACKGROUND_WAIT_RUN_STATUSES = new Set<OrchestrationV2Run["status"]>([
  "cancelled",
  "completed",
  "failed",
  "interrupted",
  "rolled_back",
  "waiting",
]);

export type PendingBackgroundWorkTask = OrchestrationV2PendingBackgroundTask;

export function turnItemUpdateCanEndBackgroundWork(
  item: Pick<OrchestrationV2TurnItem, "type" | "status">,
): boolean {
  return BACKGROUND_TURN_ITEM_TYPES.has(item.type) && !isOrchestrationV2WorkActive(item.status);
}

export function deriveBlockedOnThreadWait(input: {
  readonly activeRun: Pick<OrchestrationV2Run, "id" | "status"> | null;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
}): boolean {
  if (input.activeRun?.status !== "running") return false;
  let hasWait = false;
  for (const item of input.turnItems) {
    if (
      item.runId !== input.activeRun.id ||
      !EXECUTION_TURN_ITEM_TYPES.has(item.type) ||
      (item.status !== "running" && item.status !== "waiting") ||
      // App-owned rows track the child, including the child a blocking delegate is waiting for.
      (item.type === "subagent" && item.origin === "app_owned")
    ) {
      continue;
    }
    if (item.type !== "dynamic_tool") return false;
    const tool = resolveT3McpToolId(item.toolName);
    if (
      tool !== "t3_thread_wait" &&
      !(
        tool === "delegate_task" &&
        Predicate.isObject(item.input) &&
        Reflect.get(item.input, "mode") === "wait"
      )
    ) {
      return false;
    }
    hasWait = true;
  }
  return hasWait;
}

/** A provider instance's background subagent outlives its run and still calls tools. */
export function hasPendingBackgroundSubagent(
  tasks: ReadonlyArray<PendingBackgroundWorkTask> | undefined,
  providerInstanceId: OrchestrationV2ProviderThread["providerInstanceId"] | undefined,
): boolean {
  return (
    tasks?.some(
      (task) => task.kind === "subagent" && task.providerInstanceId === providerInstanceId,
    ) ?? false
  );
}

export function backgroundWorkHoldsCompletion(
  tasks: ReadonlyArray<Pick<PendingBackgroundWorkTask, "kind" | "awaited">>,
): boolean {
  return tasks.some(
    (task) => task.awaited === true || backgroundWorkKindHoldsCompletion(task.kind),
  );
}

/** The agent waits on work only a person can finish, such as a sign-in link, so the thread asks for input. */
export function backgroundWorkNeedsUserAction(
  tasks: ReadonlyArray<Pick<PendingBackgroundWorkTask, "needsUserAction">>,
): boolean {
  return tasks.some((task) => task.needsUserAction === true);
}

// Commands and monitors are as often a dev server or its watchdog as a wait, so they hold
// only when the agent marks them awaited.
function backgroundWorkKindHoldsCompletion(kind: PendingBackgroundWorkTask["kind"]): boolean {
  switch (kind) {
    case "command":
    case "monitor":
      return false;
    case "subagent":
    case "background_task":
      return true;
  }
}

const PULL_REQUEST_WATCH_TASK_ID = "pull-request-watch:";
const THREAD_WATCH_TASK_ID = "thread-watch:";
const THREAD_WATCH_THREAD_PREFIX = `${THREAD_WATCH_TASK_ID}thread:`;
const THREAD_WATCH_GROUP_PREFIX = `${THREAD_WATCH_TASK_ID}group:`;
const THREAD_WATCH_HOLD_PREFIX = `${THREAD_WATCH_TASK_ID}hold:`;
const THREAD_WATCH_MCP_PREFIX = `${THREAD_WATCH_TASK_ID}mcp:`;

export const isPullRequestWatchTask = (task: Pick<PendingBackgroundWorkTask, "taskId">) =>
  task.taskId.startsWith(PULL_REQUEST_WATCH_TASK_ID);

export const isThreadWatchTask = (task: Pick<PendingBackgroundWorkTask, "taskId">) =>
  task.taskId.startsWith(THREAD_WATCH_TASK_ID);

export const isThreadGroupWatchTask = (task: Pick<PendingBackgroundWorkTask, "taskId">) =>
  task.taskId.startsWith(THREAD_WATCH_GROUP_PREFIX);

export const isMcpEventWatchTask = (task: Pick<PendingBackgroundWorkTask, "taskId">) =>
  task.taskId.startsWith(THREAD_WATCH_MCP_PREFIX);

function mcpEventWatchIdFromTask(task: Pick<PendingBackgroundWorkTask, "taskId">): string | null {
  if (!task.taskId.startsWith(THREAD_WATCH_MCP_PREFIX)) return null;
  const raw = task.taskId.slice(THREAD_WATCH_MCP_PREFIX.length);
  return raw.length > 0 ? raw : null;
}

export function threadGroupWatchIdFromTask(
  task: Pick<PendingBackgroundWorkTask, "taskId">,
): string | null {
  if (!task.taskId.startsWith(THREAD_WATCH_GROUP_PREFIX)) return null;
  const raw = task.taskId.slice(THREAD_WATCH_GROUP_PREFIX.length);
  return raw.length > 0 ? raw : null;
}

export function threadGroupWatchNameFromTask(
  task: Pick<PendingBackgroundWorkTask, "taskId" | "description">,
): string | null {
  if (!isThreadGroupWatchTask(task)) return null;
  const description = task.description?.trim();
  if (!description) return null;
  if (description.startsWith("Watching group ")) {
    const name = description.slice("Watching group ".length).trim();
    return name.length > 0 ? name : null;
  }
  return null;
}

export type WatchedSelectEvent =
  | {
      readonly kind: "hotbed";
      readonly taskId: string;
      readonly watchId: string;
      readonly commandId: string;
      readonly error?: string | undefined;
      readonly since?: number | undefined;
    }
  | {
      readonly kind: "timer";
      readonly taskId: string;
      readonly watchId: string;
      readonly at: string;
      readonly error?: string | undefined;
      readonly since?: number | undefined;
    }
  | {
      readonly kind: "mcp";
      readonly taskId: string;
      readonly watchId: string;
      readonly server: string;
      readonly event: string;
      readonly arguments?: Readonly<Record<string, unknown>> | undefined;
      readonly once: boolean;
      readonly background: boolean;
      readonly owner?: "thread" | "identity" | undefined;
      readonly error?: string | undefined;
      readonly since?: number | undefined;
    };

const ISO_TIMESTAMP_PREFIX = /^\d{4}-\d{2}-\d{2}T/;

function splitSummaryParts(value: string): ReadonlyArray<string> {
  return value
    .split(" · ")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

/**
 * Classifies a `thread-watch:mcp:*` pending background task into Hotbed, timer, or MCP event
 * watch metadata. Prefers the full `McpEventWatch` record when available and falls back to the
 * summary description so shell-only views and older servers render the same sections.
 */
export function classifyMcpEventWatchTask(
  task: Pick<PendingBackgroundWorkTask, "taskId" | "description" | "awaited">,
  mcpEventWatches?: ReadonlyArray<McpEventWatch> | undefined,
): WatchedSelectEvent | null {
  const watchId = mcpEventWatchIdFromTask(task);
  if (watchId === null) return null;
  const watch = mcpEventWatches?.find((candidate) => candidate.id === watchId);
  if (watch !== undefined) {
    if ("source" in watch.subscription) {
      if (watch.subscription.source === "hotbed") {
        return {
          kind: "hotbed",
          taskId: task.taskId,
          watchId,
          commandId: watch.subscription.commandId,
          ...(watch.error ? { error: watch.error } : {}),
          since: watch.since,
        };
      }
      return {
        kind: "timer",
        taskId: task.taskId,
        watchId,
        at: watch.subscription.at,
        ...(watch.error ? { error: watch.error } : {}),
        since: watch.since,
      };
    }
    return {
      kind: "mcp",
      taskId: task.taskId,
      watchId,
      server: watch.subscription.server,
      event: watch.subscription.event,
      ...(watch.subscription.arguments !== undefined
        ? { arguments: watch.subscription.arguments }
        : {}),
      once: watch.once,
      background: watch.background ?? !watch.once,
      owner: watch.owner,
      ...(watch.error ? { error: watch.error } : {}),
      since: watch.since,
    };
  }
  const description = task.description?.trim() ?? "";
  if (description.startsWith("Hotbed · ")) {
    const [commandId, ...rest] = splitSummaryParts(description.slice("Hotbed · ".length));
    if (commandId) {
      const error = rest.join(" · ");
      return {
        kind: "hotbed",
        taskId: task.taskId,
        watchId,
        commandId,
        ...(error ? { error } : {}),
      };
    }
  }
  if (description.startsWith("Timer · ")) {
    const [at, ...rest] = splitSummaryParts(description.slice("Timer · ".length));
    if (at && Number.isFinite(Date.parse(at))) {
      const error = rest.join(" · ");
      return {
        kind: "timer",
        taskId: task.taskId,
        watchId,
        at,
        ...(error ? { error } : {}),
      };
    }
  }
  if (ISO_TIMESTAMP_PREFIX.test(description) && Number.isFinite(Date.parse(description))) {
    return {
      kind: "timer",
      taskId: task.taskId,
      watchId,
      at: description,
    };
  }
  const [server = "", event = "", ...rest] = splitSummaryParts(description);
  const error = rest.join(" · ");
  return {
    kind: "mcp",
    taskId: task.taskId,
    watchId,
    server: server || watchId,
    event,
    once: task.awaited === true,
    background: task.awaited !== true,
    ...(error ? { error } : {}),
  };
}

export function watchedThreadIdFromTask(
  task: Pick<PendingBackgroundWorkTask, "taskId">,
): ThreadId | null {
  if (!task.taskId.startsWith(THREAD_WATCH_THREAD_PREFIX)) return null;
  const raw = task.taskId.slice(THREAD_WATCH_THREAD_PREFIX.length);
  return raw.length > 0 ? ThreadId.make(raw) : null;
}

export function watchedThreadDisplayTitle(
  task: Pick<PendingBackgroundWorkTask, "taskId" | "description">,
): string | null {
  const threadId = watchedThreadIdFromTask(task);
  if (threadId === null) return null;
  const description = task.description?.trim();
  if (!description) return threadId;
  return description.startsWith("Watching thread ")
    ? description.slice("Watching thread ".length).trim() || threadId
    : description;
}

export function workstreamWatchHoldFromTask(
  task: Pick<PendingBackgroundWorkTask, "taskId">,
): { readonly workstreamId: string; readonly holdGen: string } | null {
  if (!task.taskId.startsWith(THREAD_WATCH_HOLD_PREFIX)) return null;
  return parseWorkstreamWatchHoldId(task.taskId.slice(THREAD_WATCH_HOLD_PREFIX.length));
}

/** Watched threads referenced by a thread watch, group watch, or hold task. */
export function watchedThreadsFromTask(
  task: Pick<PendingBackgroundWorkTask, "taskId" | "description"> & {
    readonly watchedThreads?: ReadonlyArray<ThreadHoldThread> | undefined;
  },
): ReadonlyArray<ThreadHoldThread> {
  if (task.watchedThreads && task.watchedThreads.length > 0) {
    return task.watchedThreads;
  }
  const threadId = watchedThreadIdFromTask(task);
  if (threadId === null) return [];
  const title = watchedThreadDisplayTitle(task);
  return [
    {
      threadId,
      ...(title && title !== threadId ? { title } : {}),
    },
  ];
}

export function isWatchedThreadOrWorkstreamTask(
  task: Pick<PendingBackgroundWorkTask, "taskId" | "description"> & {
    readonly watchedThreads?: ReadonlyArray<ThreadHoldThread> | undefined;
  },
): boolean {
  return watchedThreadsFromTask(task).length > 0 || workstreamWatchHoldFromTask(task) !== null;
}

/**
 * A monitor wakes the agent once per line, so a progress wake run's completion waits for the
 * monitor to end. Pull request and thread watches wake only on news and hold while active.
 */
export function monitorHoldsWakeCompletion(
  thread: Pick<OrchestrationV2ThreadShell, "latestRunBackgroundWake" | "pendingBackgroundTasks">,
): boolean {
  return (
    thread.latestRunBackgroundWake === true &&
    (thread.pendingBackgroundTasks ?? []).some(
      (task) =>
        task.kind === "monitor" && !isPullRequestWatchTask(task) && !isThreadWatchTask(task),
    )
  );
}

type PendingBackgroundWorkRun = Pick<OrchestrationV2Run, "id" | "ordinal" | "status">;

type PendingBackgroundWorkPullRequest = Pick<
  ThreadPullRequestLink,
  "host" | "repository" | "number" | "url" | "source" | "watch"
> & {
  readonly snapshot: Pick<NonNullable<ThreadPullRequestLink["snapshot"]>, "state"> | null;
};

type PendingBackgroundWorkProviderThread = Pick<
  OrchestrationV2ProviderThread,
  "id" | "pendingBackgroundTasks" | "rollbackKeptBackgroundWork"
> & { readonly providerInstanceId?: OrchestrationV2ProviderThread["providerInstanceId"] };

type PendingBackgroundWorkTurnItem = {
  readonly id: OrchestrationV2TurnItem["id"] | string;
  readonly type: OrchestrationV2TurnItem["type"];
  readonly status: OrchestrationV2TurnItem["status"];
  readonly title: string | null;
  /** Shell readers join the owner, even when its provider thread belongs to a child app thread. */
  readonly owningProviderInstanceId?: OrchestrationV2ProviderThread["providerInstanceId"];
  readonly runId?: OrchestrationV2Run["id"] | string | null;
  readonly nativeItemRef?: {
    readonly nativeId: string | null;
  } | null;
  readonly input?: unknown;
  readonly monitor?: boolean | undefined;
  readonly prompt?: string | undefined;
  readonly childThreadId?: ThreadId | null;
  readonly remoteChild?: { readonly environmentId: string; readonly threadId: string } | undefined;
  readonly origin?: string;
  readonly subagentId?: string;
};

/** Follow-ups sent to one child thread, here or on a linked environment, are one agent. */
function subagentChildKey(item: PendingBackgroundWorkTurnItem): string | null {
  if (item.childThreadId != null) return item.childThreadId;
  const remote = item.remoteChild;
  return remote === undefined ? null : `${remote.environmentId}:${remote.threadId}`;
}

function isPersistentDynamicToolInput(input: unknown): boolean {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    return false;
  }
  return Reflect.get(input, "persistent") === true;
}

function descriptionFromTurnItem(item: PendingBackgroundWorkTurnItem): string | undefined {
  if (typeof item.title === "string" && item.title.trim().length > 0) {
    return item.title.trim();
  }
  if (item.type === "command_execution" && typeof item.input === "string") {
    const command = item.input.trim();
    return command.length > 0 ? command : undefined;
  }
  if (item.type === "dynamic_tool") {
    const toolName = Reflect.get(item, "toolName");
    if (typeof toolName === "string" && toolName.trim().length > 0) {
      return toolName.trim();
    }
  }
  if (item.type === "subagent" && typeof item.prompt === "string") {
    const prompt = item.prompt.trim();
    return prompt.length > 0 ? prompt : undefined;
  }
  return undefined;
}

function pendingTaskFromTurnItem(
  taskId: string,
  item: PendingBackgroundWorkTurnItem,
): PendingBackgroundWorkTask {
  const description = descriptionFromTurnItem(item);
  const named = {
    taskId,
    ...(item.runId == null ? {} : { runId: RunId.make(item.runId) }),
    ...(description === undefined ? {} : { description }),
    // Clients find the turn item by this key when the task id is not the item's.
    ...(taskId === (item.nativeItemRef?.nativeId || String(item.id))
      ? {}
      : { nativeItemId: String(item.id) }),
  };
  switch (item.type) {
    case "subagent":
      return {
        ...named,
        kind: "subagent",
        ...(item.owningProviderInstanceId === undefined
          ? {}
          : { providerInstanceId: item.owningProviderInstanceId }),
        ...(item.childThreadId == null ? {} : { childThreadId: item.childThreadId }),
      };
    case "command_execution":
      return { ...named, kind: item.monitor === true ? "monitor" : "command" };
    default:
      return { ...named, kind: "background_task" };
  }
}

function nativeTaskIdFromTurnItem(item: PendingBackgroundWorkTurnItem): string {
  // A delegated task is addressed by its task id, the one task_status and task_cancel take.
  if (item.type === "subagent" && item.origin === "app_owned" && item.subagentId) {
    return item.subagentId;
  }
  const nativeId = item.nativeItemRef?.nativeId;
  if (typeof nativeId === "string" && nativeId.length > 0) {
    return nativeId;
  }
  return String(item.id);
}

/** Items Stop ends, without the pending list's settled-run gate. */
export function pendingBackgroundTurnItems<Item extends PendingBackgroundWorkTurnItem>(input: {
  readonly turnItems: ReadonlyArray<Item>;
  readonly runs?: ReadonlyArray<PendingBackgroundWorkRun>;
}): ReadonlyArray<Item> {
  const rolledBackRunIds = new Set(
    (input.runs ?? []).filter((run) => run.status === "rolled_back").map((run) => String(run.id)),
  );
  return input.turnItems.filter(
    (item) =>
      BACKGROUND_TURN_ITEM_TYPES.has(item.type) &&
      isOrchestrationV2WorkActive(item.status) &&
      !(item.type === "dynamic_tool" && isPersistentDynamicToolInput(item.input)) &&
      (item.runId === undefined ||
        item.runId === null ||
        !rolledBackRunIds.has(String(item.runId))),
  );
}

/** Rosters are not run-tied, so after a rollback only the provider can say its work still runs. */
function rollbackEndedBackgroundWork(input: {
  readonly latestRun?: PendingBackgroundWorkRun | null | undefined;
  readonly providerThreads: ReadonlyArray<PendingBackgroundWorkProviderThread>;
  readonly activeProviderThreadId?: string | null;
}): boolean {
  return (
    input.latestRun?.status === "rolled_back" &&
    input.providerThreads.find((thread) => thread.id === input.activeProviderThreadId)
      ?.rollbackKeptBackgroundWork !== true
  );
}

export function derivePendingBackgroundWork(input: {
  readonly latestRun: PendingBackgroundWorkRun | null | undefined;
  readonly providerThreads: ReadonlyArray<PendingBackgroundWorkProviderThread>;
  readonly turnItems: ReadonlyArray<PendingBackgroundWorkTurnItem>;
  readonly activeProviderThreadId?: string | null;
  readonly hasActiveRun?: boolean;
  /** Excludes rolled-back runs; optional only when the caller already filtered them, as SQL shell reads do. */
  readonly runs?: ReadonlyArray<PendingBackgroundWorkRun>;
  readonly pullRequests?: ReadonlyArray<PendingBackgroundWorkPullRequest> | undefined;
  readonly mcpEventWatches?: ReadonlyArray<McpEventWatch> | undefined;
  readonly threadWatches?:
    | ReadonlyArray<
        Pick<ThreadWatch, "target" | "background"> & {
          readonly observed?: ThreadWatch["observed"] | undefined;
        }
      >
    | undefined;
  readonly holds?: ReadonlyArray<ThreadHold> | undefined;
}): ReadonlyArray<PendingBackgroundWorkTask> {
  const hasActiveRun =
    input.hasActiveRun ??
    input.runs?.some(
      (run) => run.status === "preparing" || run.status === "starting" || run.status === "running",
    ) ??
    false;
  if (hasActiveRun) {
    return [];
  }
  const watches = [
    ...pullRequestWatchTasks(input.pullRequests),
    ...threadWatchTasks(input.threadWatches),
    ...holdTasks(input.holds),
    ...(input.mcpEventWatches ?? []).map((watch): PendingBackgroundWorkTask => ({
      taskId: `${THREAD_WATCH_MCP_PREFIX}${watch.id}`,
      description:
        "source" in watch.subscription
          ? watch.subscription.source === "timer"
            ? `Timer · ${watch.subscription.at}${watch.error ? " · " + watch.error : ""}`
            : `Hotbed · ${watch.subscription.commandId}${watch.error ? " · " + watch.error : ""}`
          : `${watch.subscription.server} · ${watch.subscription.event}${watch.error ? " · " + watch.error : ""}`,
      kind: "monitor",
      ...((watch.background === undefined ? watch.once : !watch.background)
        ? { awaited: true }
        : {}),
    })),
  ];
  // A rewind leaves subscriptions and holds in place.
  if (input.latestRun == null || rollbackEndedBackgroundWork(input)) {
    return watches;
  }
  if (!SETTLED_FOR_BACKGROUND_WAIT_RUN_STATUSES.has(input.latestRun.status)) {
    return [];
  }

  const byTaskId = new Map<string, PendingBackgroundWorkTask>();

  const providerThreads =
    input.activeProviderThreadId === undefined || input.activeProviderThreadId === null
      ? input.providerThreads
      : input.providerThreads.filter((thread) => thread.id === input.activeProviderThreadId);

  for (const providerThread of providerThreads) {
    for (const task of providerThread.pendingBackgroundTasks ?? []) {
      if (task.taskId.length === 0) {
        continue;
      }
      const existing = byTaskId.get(task.taskId);
      if (existing !== undefined) {
        if (
          existing.kind === "subagent" &&
          task.kind === "subagent" &&
          existing.childThreadId === undefined &&
          task.childThreadId != null
        ) {
          byTaskId.set(task.taskId, { ...existing, childThreadId: task.childThreadId });
        }
        continue;
      }
      const { description: rawDescription, ...named } = task;
      const description = rawDescription?.trim();
      byTaskId.set(task.taskId, {
        ...named,
        ...(task.kind === "subagent"
          ? { providerInstanceId: providerThread.providerInstanceId }
          : {}),
        ...(description === undefined || description.length === 0 ? {} : { description }),
      });
    }
  }

  const remoteChildKeyByTaskId = new Map<string, string>();
  for (const item of pendingBackgroundTurnItems(input)) {
    const taskId = nativeTaskIdFromTurnItem(item);
    const existing = byTaskId.get(taskId);
    if (existing !== undefined) {
      if (
        existing.kind === "subagent" &&
        item.type === "subagent" &&
        existing.childThreadId === undefined &&
        !remoteChildKeyByTaskId.has(taskId)
      ) {
        if (item.childThreadId != null) {
          byTaskId.set(taskId, { ...existing, childThreadId: item.childThreadId });
        } else {
          const childKey = subagentChildKey(item);
          if (childKey !== null) {
            remoteChildKeyByTaskId.set(taskId, childKey);
          }
        }
      }
      continue;
    }

    byTaskId.set(taskId, pendingTaskFromTurnItem(taskId, item));
    const childKey = item.type === "subagent" ? subagentChildKey(item) : null;
    if (childKey !== null && item.childThreadId == null) {
      remoteChildKeyByTaskId.set(taskId, childKey);
    }
  }

  for (const task of watches) byTaskId.set(task.taskId, task);

  // Follow-up tasks can share a child thread; the pending list counts agents, not messages.
  const childKeys = new Set<string>();
  return Array.from(byTaskId.values()).filter((task) => {
    if (task.kind !== "subagent") return true;
    const childKey = task.childThreadId ?? remoteChildKeyByTaskId.get(task.taskId);
    if (childKey === undefined) return true;
    if (childKeys.has(childKey)) return false;
    childKeys.add(childKey);
    return true;
  });
}

/** Active subagents currently running on a thread, whether or not the parent run is still active. */
export function deriveRunningSubagentCount(input: {
  readonly latestRun?: PendingBackgroundWorkRun | null | undefined;
  readonly providerThreads: ReadonlyArray<PendingBackgroundWorkProviderThread>;
  readonly turnItems: ReadonlyArray<PendingBackgroundWorkTurnItem>;
  readonly activeProviderThreadId?: string | null;
  /** Excludes rolled-back runs; optional only when the caller already filtered them, as SQL shell reads do. */
  readonly runs?: ReadonlyArray<PendingBackgroundWorkRun>;
}): number {
  if (rollbackEndedBackgroundWork(input)) {
    return 0;
  }

  const byTaskId = new Map<string, string | null>();
  const providerThreads =
    input.activeProviderThreadId === undefined || input.activeProviderThreadId === null
      ? input.providerThreads
      : input.providerThreads.filter((thread) => thread.id === input.activeProviderThreadId);

  for (const providerThread of providerThreads) {
    for (const task of providerThread.pendingBackgroundTasks ?? []) {
      if (task.kind !== "subagent" || task.taskId.length === 0) {
        continue;
      }
      const existing = byTaskId.get(task.taskId);
      if (existing === undefined) {
        byTaskId.set(task.taskId, task.childThreadId ?? null);
      } else if (existing === null && task.childThreadId != null) {
        byTaskId.set(task.taskId, task.childThreadId);
      }
    }
  }

  for (const item of pendingBackgroundTurnItems(input)) {
    if (item.type !== "subagent") {
      continue;
    }
    const taskId = nativeTaskIdFromTurnItem(item);
    const existing = byTaskId.get(taskId);
    const childKey = subagentChildKey(item);
    if (existing === undefined || (existing === null && childKey !== null)) {
      byTaskId.set(taskId, childKey);
    }
  }

  const childKeys = new Set<string>();
  let count = 0;
  for (const childKey of byTaskId.values()) {
    if (childKey !== null) {
      if (childKeys.has(childKey)) continue;
      childKeys.add(childKey);
    }
    count += 1;
  }
  return count;
}

export function pullRequestWatchTaskId(
  link: Pick<ThreadPullRequestLink, "host" | "repository" | "number">,
) {
  return `${PULL_REQUEST_WATCH_TASK_ID}${link.host.toLowerCase()}/${link.repository.toLowerCase()}#${link.number}`;
}

function pullRequestWatchTasks(
  pullRequests: ReadonlyArray<PendingBackgroundWorkPullRequest> | undefined,
): Array<PendingBackgroundWorkTask> {
  return (pullRequests ?? []).flatMap((link) =>
    link.watch === undefined || link.source === "stack-dismissed"
      ? []
      : [
          {
            // Links store their normalized identity, and this id only has to be unique within the
            // thread, so it reads those fields instead of parsing the URL.
            taskId: pullRequestWatchTaskId(link),
            description: `Watching pull request #${link.number}`,
            kind: "monitor" as const,
            // Once every check finished, a person moves the PR next: the watch stays on but holds
            // nothing, unless the agent said it acts on the PR itself. A merged PR's watch holds
            // until its read wakes the agent, so settling on merge waits.
            ...(link.watch.checksPending === false &&
            link.watch.until !== "merged" &&
            link.snapshot?.state !== "merged"
              ? {}
              : { awaited: true as const }),
          },
        ],
  );
}

function threadWatchTasks(
  threadWatches:
    | ReadonlyArray<
        Pick<ThreadWatch, "target" | "background"> & {
          readonly observed?: ThreadWatch["observed"] | undefined;
        }
      >
    | undefined,
): Array<PendingBackgroundWorkTask> {
  return (threadWatches ?? []).map((watch) => {
    const watchedThreads: Array<ThreadHoldThread> =
      watch.target.kind === "thread"
        ? [
            {
              threadId: watch.target.threadId,
              ...(watch.target.title ? { title: watch.target.title } : {}),
            },
          ]
        : (watch.observed ?? []).slice(0, THREAD_HOLD_MAX_THREADS).map((observed) => ({
            threadId: observed.threadId,
          }));
    return {
      taskId: `${THREAD_WATCH_TASK_ID}${threadWatchTargetKey(watch.target)}`,
      description:
        watch.target.kind === "thread"
          ? `Watching thread ${watch.target.title ?? watch.target.threadId}`
          : watch.target.groupName
            ? `Watching group ${watch.target.groupName}`
            : "Watching thread group",
      kind: "monitor" as const,
      ...(!watch.background && { awaited: true as const }),
      ...(watchedThreads.length > 0 ? { watchedThreads } : {}),
    };
  });
}

/** Uses the thread-watch task ID, by which clients know a thread waits on another. */
function holdTasks(holds: ReadonlyArray<ThreadHold> | undefined): Array<PendingBackgroundWorkTask> {
  return (holds ?? []).map((hold) => ({
    taskId: `${THREAD_WATCH_TASK_ID}hold:${hold.id}`,
    description: hold.summary,
    kind: "monitor" as const,
    awaited: true as const,
    ...(hold.threads && hold.threads.length > 0 ? { watchedThreads: hold.threads } : {}),
  }));
}
