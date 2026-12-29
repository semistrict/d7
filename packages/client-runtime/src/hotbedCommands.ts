import type {
  HotbedCommandProgress,
  HotbedCommandState,
  HotbedThreadCommand,
} from "@t3tools/contracts/hotbed";
import { formatWholeSecondsDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

const STATE_PRIORITY: Record<HotbedCommandState, number> = {
  running: 0,
  paused: 1,
  parked: 2,
  queued: 3,
};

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

export function hotbedCommandStaticSubtitle(
  command: HotbedThreadCommand,
  resolve: M = mSource,
  options?: { readonly includeProgressValue?: boolean },
): string {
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

export function sortHotbedThreadCommands(
  commands: ReadonlyArray<HotbedThreadCommand>,
): ReadonlyArray<HotbedThreadCommand> {
  if (commands.length <= 1) return commands;
  return [...commands].sort((left, right) => {
    const stateDiff = STATE_PRIORITY[left.state] - STATE_PRIORITY[right.state];
    if (stateDiff !== 0) return stateDiff;
    const leftAt = left.startedAt ?? left.queuedAt ?? Number.MAX_SAFE_INTEGER;
    const rightAt = right.startedAt ?? right.queuedAt ?? Number.MAX_SAFE_INTEGER;
    if (leftAt !== rightAt) return leftAt - rightAt;
    return left.id.localeCompare(right.id);
  });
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
