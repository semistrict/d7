import type {
  HotbedActiveCommandState,
  HotbedCommandProgress,
  HotbedCommandState,
  HotbedThreadCommand,
} from "@t3tools/contracts/hotbed";
import {
  formatDuration,
  formatWholeSecondsDuration,
} from "@t3tools/shared/orchestrationTimingCopy";
import { deadlineAfter } from "./clock.ts";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

/** Keep just-finished commands promoted in the top list long enough to outlast a 10s poll cycle. */
export const HOTBED_RECENTLY_COMPLETED_WINDOW_MS = 15_000;
export const HOTBED_COMPLETED_INITIAL_COUNT = 6;
export const HOTBED_COMPLETED_PAGE_COUNT = 12;

const MAX_CLOCK_SKEW_MS = 60_000;

const ACTIVE_STATE_PRIORITY: Record<HotbedActiveCommandState, number> = {
  running: 0,
  paused: 1,
  parked: 2,
  queued: 3,
};

export function isHotbedCommandActive(
  command: Pick<HotbedThreadCommand, "state">,
): command is Pick<HotbedThreadCommand, "state"> & { readonly state: HotbedActiveCommandState } {
  return (
    command.state === "running" ||
    command.state === "queued" ||
    command.state === "paused" ||
    command.state === "parked"
  );
}

function isHotbedCommandCompleted(command: Pick<HotbedThreadCommand, "state">): boolean {
  return !isHotbedCommandActive(command);
}

function isHotbedCommandRecentlyCompleted(
  command: Pick<HotbedThreadCommand, "state" | "endedAt">,
  nowMs: number | null,
  windowMs: number = HOTBED_RECENTLY_COMPLETED_WINDOW_MS,
): boolean {
  if (!isHotbedCommandCompleted(command)) return false;
  if (nowMs === null || !Number.isFinite(nowMs) || nowMs <= 0) return false;
  if (command.endedAt === undefined || !Number.isFinite(command.endedAt) || command.endedAt <= 0) {
    return false;
  }
  const ageMs = nowMs - command.endedAt;
  return ageMs < windowMs && -ageMs <= MAX_CLOCK_SKEW_MS;
}

function safeHttpUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.toString() : null;
  } catch {
    return null;
  }
}

export function hotbedCommandTitle(command: HotbedThreadCommand): string {
  const description = command.description?.trim();
  if (description) return description;
  const firstLine = command.argv
    ?.split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (firstLine) return firstLine;
  return command.id;
}

export function hotbedCommandStateLabel(state: HotbedCommandState, resolve: M = mSource): string {
  switch (state) {
    case "running":
      return resolve(msg({ context: "Hotbed command state" })`Running`);
    case "queued":
      return resolve(msg({ context: "Hotbed command state" })`Queued`);
    case "paused":
      return resolve(msg({ context: "Hotbed command state" })`Paused`);
    case "parked":
      return resolve(msg({ context: "Hotbed command state" })`Parked`);
    case "succeeded":
      return resolve(msg({ context: "Hotbed command state" })`Completed`);
    case "failed":
      return resolve(msg({ context: "Hotbed command state" })`Failed`);
    case "cancelled":
      return resolve(msg({ context: "Hotbed command state" })`Cancelled`);
  }
}

export interface HotbedCommandProgressBar {
  readonly percent: number;
  readonly roundedPercent: number;
  readonly label: string;
}

export function hotbedCommandProgressBar(
  progress: HotbedCommandProgress | undefined,
): HotbedCommandProgressBar | null {
  if (!progress) return null;
  if (progress.percent !== undefined && Number.isFinite(progress.percent)) {
    const percent = Math.max(0, Math.min(100, progress.percent));
    const roundedPercent = Math.round(percent);
    return { percent, roundedPercent, label: `${roundedPercent}%` };
  }
  if (
    progress.done !== undefined &&
    progress.total !== undefined &&
    Number.isFinite(progress.done) &&
    Number.isFinite(progress.total) &&
    progress.total > 0
  ) {
    const done = Math.max(0, progress.done);
    const percent = Math.max(0, Math.min(100, (done / progress.total) * 100));
    const roundedPercent = Math.round(percent);
    return {
      percent,
      roundedPercent,
      label: `${Math.round(done)}/${Math.round(progress.total)}`,
    };
  }
  return null;
}

export function hotbedCommandProgressSummary(
  progress: HotbedCommandProgress | undefined,
): string | null {
  if (!progress) return null;
  const status = progress.status?.trim();
  const bar = hotbedCommandProgressBar(progress);
  const parts = [status || null, bar?.label ?? null].filter(
    (part): part is string => part !== null,
  );
  return parts.length > 0 ? parts.join(" · ") : null;
}

export function hotbedCommandElapsedMs(
  command: HotbedThreadCommand,
  nowMs: number | null,
): number | null {
  // Paused/parked payloads do not carry a pause timestamp, so wall-clock elapsed would be misleading.
  if (command.state !== "running" && command.state !== "queued") return null;
  if (nowMs === null || !Number.isFinite(nowMs) || nowMs <= 0) return null;
  const since =
    command.state === "queued" ? command.queuedAt : (command.startedAt ?? command.queuedAt);
  if (since === undefined || !Number.isFinite(since) || since <= 0) return null;
  return Math.max(0, nowMs - since);
}

export function hotbedCommandDurationMs(command: HotbedThreadCommand): number | null {
  if (!isHotbedCommandCompleted(command)) return null;
  if (command.endedAt === undefined || !Number.isFinite(command.endedAt) || command.endedAt <= 0) {
    return null;
  }
  const since = command.startedAt ?? command.queuedAt;
  if (since === undefined || !Number.isFinite(since) || since <= 0) return null;
  return Math.max(0, command.endedAt - since);
}

export function hotbedCommandStaticSubtitle(
  command: HotbedThreadCommand,
  resolve: M = mSource,
  options?: { readonly includeProgressValue?: boolean },
): string {
  if (isHotbedCommandCompleted(command)) {
    const durationMs = hotbedCommandDurationMs(command);
    return [
      hotbedCommandStateLabel(command.state, resolve),
      command.node?.trim() || null,
      durationMs !== null ? formatDuration(durationMs, resolve) : null,
    ]
      .filter((part): part is string => part !== null)
      .join(" · ");
  }
  const includeProgressValue = options?.includeProgressValue ?? true;
  const progressText = includeProgressValue
    ? hotbedCommandProgressSummary(command.progress)
    : command.progress?.status?.trim() || null;
  return [
    command.state === "running" ? null : hotbedCommandStateLabel(command.state, resolve),
    progressText,
    command.node?.trim() || null,
  ]
    .filter((part): part is string => part !== null)
    .join(" · ");
}

export function hotbedCommandSubtitle(
  command: HotbedThreadCommand,
  nowMs: number | null,
  resolve: M = mSource,
  options?: { readonly includeProgressValue?: boolean },
): string {
  const parts: string[] = [];
  const staticPart = hotbedCommandStaticSubtitle(command, resolve, options);
  if (staticPart) {
    parts.push(staticPart);
  }
  const elapsedMs = hotbedCommandElapsedMs(command, nowMs);
  if (elapsedMs !== null) {
    parts.push(formatWholeSecondsDuration(elapsedMs, resolve));
  }
  return parts.join(" · ");
}

function compareActiveCommands(
  left: HotbedThreadCommand & { readonly state: HotbedActiveCommandState },
  right: HotbedThreadCommand & { readonly state: HotbedActiveCommandState },
): number {
  const stateDiff = ACTIVE_STATE_PRIORITY[left.state] - ACTIVE_STATE_PRIORITY[right.state];
  if (stateDiff !== 0) return stateDiff;
  const leftAt = left.startedAt ?? left.queuedAt ?? Number.MAX_SAFE_INTEGER;
  const rightAt = right.startedAt ?? right.queuedAt ?? Number.MAX_SAFE_INTEGER;
  if (leftAt !== rightAt) return leftAt - rightAt;
  return left.id.localeCompare(right.id);
}

function compareCompletedCommands(left: HotbedThreadCommand, right: HotbedThreadCommand): number {
  const leftAt = left.endedAt ?? left.startedAt ?? left.queuedAt ?? 0;
  const rightAt = right.endedAt ?? right.startedAt ?? right.queuedAt ?? 0;
  if (rightAt !== leftAt) return rightAt - leftAt;
  return left.id.localeCompare(right.id);
}

export interface PartitionedHotbedThreadCommands {
  /** Active commands plus commands that finished within the recent grace window. */
  readonly current: ReadonlyArray<HotbedThreadCommand>;
  /** Older completed commands shown inside the collapsible Completed section, newest first. */
  readonly completed: ReadonlyArray<HotbedThreadCommand>;
  /** Milliseconds until the next recently-completed command ages into `completed`, or null. */
  readonly nextTransitionMs: number | null;
}

export function partitionHotbedThreadCommands(
  commands: ReadonlyArray<HotbedThreadCommand>,
  nowMs: number | null,
  windowMs: number = HOTBED_RECENTLY_COMPLETED_WINDOW_MS,
): PartitionedHotbedThreadCommands {
  const active: Array<HotbedThreadCommand & { readonly state: HotbedActiveCommandState }> = [];
  const recentlyCompleted: HotbedThreadCommand[] = [];
  const completed: HotbedThreadCommand[] = [];
  let nextTransitionMs: number | null = null;

  for (const command of commands) {
    if (isHotbedCommandActive(command)) {
      active.push(command);
    } else if (isHotbedCommandRecentlyCompleted(command, nowMs, windowMs)) {
      recentlyCompleted.push(command);
      if (nowMs !== null && command.endedAt !== undefined) {
        const remaining = Math.max(1, Math.ceil(command.endedAt + windowMs - nowMs));
        if (nextTransitionMs === null || remaining < nextTransitionMs) {
          nextTransitionMs = remaining;
        }
      }
    } else {
      completed.push(command);
    }
  }

  active.sort(compareActiveCommands);
  recentlyCompleted.sort(compareCompletedCommands);
  completed.sort(compareCompletedCommands);

  return {
    current: [...active, ...recentlyCompleted],
    completed,
    nextTransitionMs,
  };
}

export interface HotbedTransitionTimers<Handle = ReturnType<typeof setTimeout>> {
  readonly setTimeout: (handler: () => void, timeout: number) => Handle;
  readonly clearTimeout: (handle: Handle) => void;
}

export interface HotbedTransitionClock {
  readonly snapshot: () => number;
  readonly subscribe: <Handle = ReturnType<typeof setTimeout>>(
    commands: ReadonlyArray<HotbedThreadCommand>,
    toServerNow: (localMs: number) => number,
    onChange: () => void,
    timers?: HotbedTransitionTimers<Handle>,
  ) => () => void;
}

/**
 * External-store clock that wakes subscribers only when a recently completed Hotbed command
 * ages past the grace window (or when incoming commands make the previous snapshot stale).
 */
export function createHotbedTransitionClock(
  now: () => number = () => deadlineAfter(0),
): HotbedTransitionClock {
  let snapshotMs = now();
  return {
    snapshot: () => snapshotMs,
    subscribe: <Handle = ReturnType<typeof setTimeout>>(
      commands: ReadonlyArray<HotbedThreadCommand>,
      toServerNow: (localMs: number) => number,
      onChange: () => void,
      timers?: HotbedTransitionTimers<Handle>,
    ) => {
      const resolvedTimers = timers ?? (globalThis as unknown as HotbedTransitionTimers<Handle>);
      let timer: Handle | null = null;
      let disposed = false;
      const currentNow = now();
      const liveServerNow = toServerNow(currentNow);
      const staleServerNow = toServerNow(snapshotMs);
      const stale = commands.some(
        (cmd) =>
          isHotbedCommandRecentlyCompleted(cmd, liveServerNow) !==
          isHotbedCommandRecentlyCompleted(cmd, staleServerNow),
      );
      if (stale) {
        snapshotMs = currentNow;
        onChange();
      }
      const arm = () => {
        if (disposed) return;
        const { nextTransitionMs } = partitionHotbedThreadCommands(commands, toServerNow(now()));
        if (nextTransitionMs === null) return;
        timer = resolvedTimers.setTimeout(() => {
          timer = null;
          if (disposed) return;
          snapshotMs = now();
          onChange();
          arm();
        }, nextTransitionMs);
      };
      arm();
      return () => {
        disposed = true;
        if (timer !== null) {
          resolvedTimers.clearTimeout(timer);
          timer = null;
        }
      };
    },
  };
}

export function sortHotbedThreadCommands(
  commands: ReadonlyArray<HotbedThreadCommand>,
): ReadonlyArray<HotbedThreadCommand> {
  if (commands.length <= 1) return commands;
  const active: Array<HotbedThreadCommand & { readonly state: HotbedActiveCommandState }> = [];
  const completed: HotbedThreadCommand[] = [];
  for (const command of commands) {
    if (isHotbedCommandActive(command)) {
      active.push(command);
    } else {
      completed.push(command);
    }
  }
  active.sort(compareActiveCommands);
  completed.sort(compareCompletedCommands);
  return [...active, ...completed];
}

export function hotbedCommandExternalUrl(command: HotbedThreadCommand): string | null {
  return safeHttpUrl(command.cockpitUrl) ?? safeHttpUrl(command.url);
}

export function hotbedSessionExternalUrl(cockpitUrl: string | null | undefined): string | null {
  return safeHttpUrl(cockpitUrl);
}

function normalizedComparableUrl(raw: string): string | null {
  const safe = safeHttpUrl(raw);
  if (safe === null) return null;
  const parsed = new URL(safe);
  const pathname = parsed.pathname.replace(/\/+$/, "") || "/";
  return `${parsed.origin}${pathname}${parsed.search}${parsed.hash}`;
}

/** Finds an open preview tab already showing `url`, ignoring trailing slashes. */
export function findHotbedPreviewTab<
  Tab extends {
    readonly navStatus: { readonly _tag: string; readonly url?: string };
  },
>(tabs: ReadonlyArray<Tab>, url: string): Tab | null {
  const target = normalizedComparableUrl(url);
  if (target === null) return null;
  for (const tab of tabs) {
    if (tab.navStatus._tag !== "Loading" && tab.navStatus._tag !== "Success") continue;
    if (tab.navStatus.url && normalizedComparableUrl(tab.navStatus.url) === target) {
      return tab;
    }
  }
  return null;
}
