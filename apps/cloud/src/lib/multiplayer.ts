import {
  WORKSTREAM_TASK_PRIORITIES,
  isWorkstreamTaskPriority,
  validateWorkstreamTaskProjectRepos,
  validateWorkstreamTaskTags,
} from "@t3tools/contracts/workstreams";
import type {
  OrgPresencePeer,
  ThreadAccessMode,
  ThreadAccessRequestedRole,
  ThreadAccessRole,
  ThreadAccessSummary,
  WorkstreamAuthor,
  WorkstreamCheckStatus,
  WorkstreamItemKind,
  WorkstreamStatus,
  WorkstreamTaskAgentProvenance,
  WorkstreamTaskCheckoutSnapshot,
  WorkstreamTaskFilingState,
  WorkstreamTaskGateMode,
  WorkstreamTaskPriority,
  WorkstreamTaskProvenance,
  WorkstreamTaskScheduleState,
  WorkstreamTaskSourceProvenance,
  WorkstreamTaskStatus,
  WorkstreamTaskTriggerKind,
  WorkstreamTemplate,
} from "./multiplayer-types.ts";

export { WORKSTREAM_TASK_PRIORITIES, isWorkstreamTaskPriority };

export const WORKSTREAM_STATUSES = [
  "active",
  "paused",
  "completed",
  "archived",
] as const satisfies ReadonlyArray<WorkstreamStatus>;

export const WORKSTREAM_TEMPLATES = [
  "feature",
  "migration",
  "bug_sweep",
  "research",
  "custom",
] as const satisfies ReadonlyArray<WorkstreamTemplate>;

export const WORKSTREAM_ITEM_KINDS = [
  "task",
  "check",
  "note",
] as const satisfies ReadonlyArray<WorkstreamItemKind>;

export const WORKSTREAM_TASK_STATUSES = [
  "todo",
  "in_progress",
  "review",
  "done",
] as const satisfies ReadonlyArray<WorkstreamTaskStatus>;

export const WORKSTREAM_CHECK_STATUSES = [
  "pending",
  "passing",
  "failing",
] as const satisfies ReadonlyArray<WorkstreamCheckStatus>;

export const WORKSTREAM_TASK_FILING_STATES = [
  "pending",
  "filed",
] as const satisfies ReadonlyArray<WorkstreamTaskFilingState>;

export const WORKSTREAM_TASK_TRIGGER_KINDS = [
  "immediate",
  "at_time",
  "after_task",
] as const satisfies ReadonlyArray<WorkstreamTaskTriggerKind>;

export const WORKSTREAM_TASK_GATE_MODES = [
  "none",
  "warn_on_failing_checks",
] as const satisfies ReadonlyArray<WorkstreamTaskGateMode>;

export const WORKSTREAM_TASK_SCHEDULE_STATES = [
  "none",
  "waiting",
  "scheduled",
  "ready",
  "paused",
] as const satisfies ReadonlyArray<WorkstreamTaskScheduleState>;

export const THREAD_ACCESS_MODES = [
  "private",
  "org_view",
  "org_collaborate",
] as const satisfies ReadonlyArray<ThreadAccessMode>;

export const MAX_WORKSTREAM_TASK_PROMPT_CHARS = 16_000;
export const MAX_WORKSTREAM_TASK_CHECKOUTS = 8;
export const MAX_WORKSTREAM_TASK_DIRTY_FILES = 20;
export const MAX_WORKSTREAM_TASK_RELEVANT_PATHS = 20;
export const MAX_WORKSTREAM_TASK_OUTCOME_SUMMARY_CHARS = 4_000;

const WORKSTREAM_STATUS_SET = new Set<string>(WORKSTREAM_STATUSES);
const WORKSTREAM_TEMPLATE_SET = new Set<string>(WORKSTREAM_TEMPLATES);
const WORKSTREAM_ITEM_KIND_SET = new Set<string>(WORKSTREAM_ITEM_KINDS);
const WORKSTREAM_TASK_STATUS_SET = new Set<string>(WORKSTREAM_TASK_STATUSES);
const WORKSTREAM_CHECK_STATUS_SET = new Set<string>(WORKSTREAM_CHECK_STATUSES);
const WORKSTREAM_TASK_FILING_STATE_SET = new Set<string>(WORKSTREAM_TASK_FILING_STATES);
const WORKSTREAM_TASK_TRIGGER_KIND_SET = new Set<string>(WORKSTREAM_TASK_TRIGGER_KINDS);
const WORKSTREAM_TASK_GATE_MODE_SET = new Set<string>(WORKSTREAM_TASK_GATE_MODES);
const WORKSTREAM_TASK_SCHEDULE_STATE_SET = new Set<string>(WORKSTREAM_TASK_SCHEDULE_STATES);
const THREAD_ACCESS_MODE_SET = new Set<string>(THREAD_ACCESS_MODES);

export function isWorkstreamStatus(value: unknown): value is WorkstreamStatus {
  return typeof value === "string" && WORKSTREAM_STATUS_SET.has(value);
}

export function isWorkstreamTemplate(value: unknown): value is WorkstreamTemplate {
  return typeof value === "string" && WORKSTREAM_TEMPLATE_SET.has(value);
}

export function isWorkstreamItemKind(value: unknown): value is WorkstreamItemKind {
  return typeof value === "string" && WORKSTREAM_ITEM_KIND_SET.has(value);
}

export function isWorkstreamTaskFilingState(value: unknown): value is WorkstreamTaskFilingState {
  return typeof value === "string" && WORKSTREAM_TASK_FILING_STATE_SET.has(value);
}

export function isWorkstreamTaskTriggerKind(value: unknown): value is WorkstreamTaskTriggerKind {
  return typeof value === "string" && WORKSTREAM_TASK_TRIGGER_KIND_SET.has(value);
}

export function isWorkstreamTaskGateMode(value: unknown): value is WorkstreamTaskGateMode {
  return typeof value === "string" && WORKSTREAM_TASK_GATE_MODE_SET.has(value);
}

export function isWorkstreamTaskScheduleState(
  value: unknown,
): value is WorkstreamTaskScheduleState {
  return typeof value === "string" && WORKSTREAM_TASK_SCHEDULE_STATE_SET.has(value);
}

export function isThreadAccessMode(value: unknown): value is ThreadAccessMode {
  return typeof value === "string" && THREAD_ACCESS_MODE_SET.has(value);
}

export function isThreadAccessRequestedRole(value: unknown): value is ThreadAccessRequestedRole {
  return value === "view" || value === "collaborate";
}

export function validateWorkstreamItemStatus(
  kind: WorkstreamItemKind,
  status: unknown,
  options?: { readonly defaultWhenUndefined?: boolean },
):
  | { readonly ok: true; readonly status: WorkstreamTaskStatus | WorkstreamCheckStatus | null }
  | { readonly ok: false; readonly error: string } {
  const useDefault = options?.defaultWhenUndefined ?? true;
  if (kind === "task") {
    if (status === undefined && useDefault) return { ok: true, status: "todo" };
    if (typeof status === "string" && WORKSTREAM_TASK_STATUS_SET.has(status)) {
      return { ok: true, status: status as WorkstreamTaskStatus };
    }
    return {
      ok: false,
      error: `Invalid task status. Expected one of: ${WORKSTREAM_TASK_STATUSES.join(", ")}.`,
    };
  }
  if (kind === "check") {
    if (status === undefined && useDefault) return { ok: true, status: "pending" };
    if (typeof status === "string" && WORKSTREAM_CHECK_STATUS_SET.has(status)) {
      return { ok: true, status: status as WorkstreamCheckStatus };
    }
    return {
      ok: false,
      error: `Invalid check status. Expected one of: ${WORKSTREAM_CHECK_STATUSES.join(", ")}.`,
    };
  }
  if (status === undefined || status === null) {
    return { ok: true, status: null };
  }
  return { ok: false, error: "Note items must have a null status." };
}

export function validateWorkstreamItemPriority(
  kind: WorkstreamItemKind,
  priority: unknown,
):
  | { readonly ok: true; readonly priority: WorkstreamTaskPriority | null }
  | { readonly ok: false; readonly error: string } {
  if (priority === undefined || priority === null) {
    return { ok: true, priority: null };
  }
  if (kind !== "task") {
    return { ok: false, error: "Only task items can have a priority." };
  }
  if (isWorkstreamTaskPriority(priority)) {
    return { ok: true, priority };
  }
  return {
    ok: false,
    error: `Invalid task priority. Expected one of: ${WORKSTREAM_TASK_PRIORITIES.join(", ")}, or null.`,
  };
}

export function validateWorkstreamItemTags(
  kind: WorkstreamItemKind,
  tags: unknown,
):
  | { readonly ok: true; readonly tags: Array<string> }
  | { readonly ok: false; readonly error: string } {
  if (tags === undefined || tags === null) {
    return { ok: true, tags: [] };
  }
  if (kind !== "task") {
    return { ok: false, error: "Only task items can have tags." };
  }
  return validateWorkstreamTaskTags(tags);
}

export function validateWorkstreamItemProjectRepos(
  kind: WorkstreamItemKind,
  projectRepos: unknown,
):
  | { readonly ok: true; readonly projectRepos: Array<string> }
  | { readonly ok: false; readonly error: string } {
  if (projectRepos === undefined || projectRepos === null) {
    return { ok: true, projectRepos: [] };
  }
  if (kind !== "task") {
    return { ok: false, error: "Only task items can have project associations." };
  }
  return validateWorkstreamTaskProjectRepos(projectRepos);
}

export function createMultiplayerForbiddenError(
  message = "Only the thread owner can update access settings.",
): Error {
  return new Error(message.startsWith("Forbidden:") ? message : `Forbidden: ${message}`);
}

export function isMultiplayerForbiddenError(error: unknown): boolean {
  if (typeof error === "object" && error !== null) {
    const maybeStatus = (error as { status?: unknown }).status;
    if (maybeStatus === 403) return true;
    const maybeMessage = (error as { message?: unknown }).message;
    if (typeof maybeMessage === "string" && maybeMessage.startsWith("Forbidden:")) return true;
  }
  return false;
}

export function resolveThreadAccessRole(
  record: {
    readonly ownerUserId: string;
    readonly accessMode: ThreadAccessMode;
    readonly collaboratorUserIds: ReadonlyArray<string>;
    readonly collaboratorTeamIds: ReadonlyArray<string>;
  },
  viewer: {
    readonly viewerUserId: string;
    readonly viewerTeamIds: ReadonlySet<string>;
    readonly viewerCanWrite: boolean;
  },
): ThreadAccessRole {
  if (viewer.viewerUserId === record.ownerUserId) {
    return "owner";
  }
  const isExplicitCollaborator =
    record.collaboratorUserIds.includes(viewer.viewerUserId) ||
    record.collaboratorTeamIds.some((teamId) => viewer.viewerTeamIds.has(teamId));
  if (isExplicitCollaborator) {
    return viewer.viewerCanWrite ? "collaborate" : "view";
  }
  if (record.accessMode === "private") {
    return "none";
  }
  if (record.accessMode === "org_collaborate") {
    return viewer.viewerCanWrite ? "collaborate" : "view";
  }
  return "view";
}

export function maskedThreadAccessSummary(threadId: string): ThreadAccessSummary {
  return {
    threadId,
    environmentId: null,
    ownerUserId: null,
    ownerDisplayName: null,
    accessMode: "private",
    collaboratorUserIds: [],
    collaboratorTeamIds: [],
    myRole: "none",
  };
}

export function deduplicatePresencePeers(
  entries: ReadonlyArray<OrgPresencePeer>,
): Array<OrgPresencePeer> {
  const byUser = new Map<string, OrgPresencePeer>();
  for (const entry of entries) {
    const existing = byUser.get(entry.userId);
    if (!existing) {
      byUser.set(entry.userId, entry);
      continue;
    }
    const existingHasLocation = existing.workstreamId !== null || existing.threadId !== null;
    const candidateHasLocation = entry.workstreamId !== null || entry.threadId !== null;
    if (candidateHasLocation && !existingHasLocation) {
      byUser.set(entry.userId, entry);
      continue;
    }
    if (!candidateHasLocation && existingHasLocation) {
      continue;
    }
    if (entry.updatedAt >= existing.updatedAt) {
      byUser.set(entry.userId, entry);
    }
  }
  return [...byUser.values()].toSorted(
    (a, b) => a.displayName.localeCompare(b.displayName) || a.userId.localeCompare(b.userId),
  );
}

export function maskPresencePeersForViewer(
  peers: ReadonlyArray<OrgPresencePeer>,
  canViewThread: (threadId: string) => boolean,
): Array<OrgPresencePeer> {
  return peers.map((peer) => {
    const hideThread = peer.threadId !== null && !canViewThread(peer.threadId);
    const hideTyping = peer.typingThreadId !== null && !canViewThread(peer.typingThreadId);
    if (!hideThread && !hideTyping) return peer;
    return {
      ...peer,
      ...(hideThread ? { threadId: null, environmentId: null } : {}),
      ...(hideTyping ? { typingThreadId: null } : {}),
    };
  });
}

function cleanShortString(value: unknown, maxLen: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed.slice(0, maxLen) : null;
}

function cleanNonNegativeInt(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return 0;
  return Math.floor(value);
}

export function stripRemoteUrlCredentials(raw: unknown): string | null {
  const trimmed = cleanShortString(raw, 1024);
  if (!trimmed) return null;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      parsed.username = "";
      parsed.password = "";
      return parsed.toString().slice(0, 512);
    } catch {
      return trimmed.replace(/^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^/@\s]+@/, "$1").slice(0, 512);
    }
  }
  // SCP-style git URL: strip any embedded `:password` before `@` while preserving standard `git@host:repo`.
  return trimmed.replace(/^([^:@/\s]+):[^@/\s]+@/, "$1@").slice(0, 512);
}

export function sanitizeWorkstreamTaskPrompt(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  return trimmed.slice(0, MAX_WORKSTREAM_TASK_PROMPT_CHARS);
}

export function sanitizeWorkstreamTaskProvenance(
  raw: unknown,
  fallbackControllingUser: WorkstreamAuthor,
  options?: {
    readonly forceControllingUser?: boolean;
    readonly defaultFiledByKind?: "agent" | "human";
  },
): WorkstreamTaskProvenance | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;

  const filedByKind: "agent" | "human" =
    obj.filedByKind === "agent"
      ? "agent"
      : obj.filedByKind === "human"
        ? "human"
        : (options?.defaultFiledByKind ?? "human");

  const forceOwner = options?.forceControllingUser === true;
  const controllingUserId = forceOwner
    ? fallbackControllingUser.userId
    : (cleanShortString(obj.controllingUserId, 256) ?? fallbackControllingUser.userId);
  const controllingUserDisplayName = forceOwner
    ? fallbackControllingUser.displayName || fallbackControllingUser.userId
    : (cleanShortString(obj.controllingUserDisplayName, 128) ??
      (fallbackControllingUser.displayName || fallbackControllingUser.userId));
  const controllingUserAvatarUrl = forceOwner
    ? fallbackControllingUser.avatarUrl
    : obj.controllingUserAvatarUrl === null
      ? null
      : (cleanShortString(obj.controllingUserAvatarUrl, 2048) ?? fallbackControllingUser.avatarUrl);

  let agent: WorkstreamTaskAgentProvenance | null = null;
  if (obj.agent && typeof obj.agent === "object" && !Array.isArray(obj.agent)) {
    const rawAgent = obj.agent as Record<string, unknown>;
    const provider = cleanShortString(rawAgent.provider, 128) ?? "";
    const model = cleanShortString(rawAgent.model, 256) ?? "";
    if (provider.length > 0 || model.length > 0) {
      agent = {
        provider,
        providerInstanceId: cleanShortString(rawAgent.providerInstanceId, 256),
        model,
        effort: cleanShortString(rawAgent.effort, 64),
        runtimeMode: cleanShortString(rawAgent.runtimeMode, 64),
        interactionMode: cleanShortString(rawAgent.interactionMode, 64),
        persistentAgentName: cleanShortString(rawAgent.persistentAgentName, 128),
      };
    }
  }

  let source: WorkstreamTaskSourceProvenance | null = null;
  if (obj.source && typeof obj.source === "object" && !Array.isArray(obj.source)) {
    const rawSource = obj.source as Record<string, unknown>;
    const threadId = cleanShortString(rawSource.threadId, 256);
    const environmentId = cleanShortString(rawSource.environmentId, 256);
    if (threadId && environmentId) {
      source = {
        threadId,
        environmentId,
        machineLabel: cleanShortString(rawSource.machineLabel, 128),
        threadTitle: cleanShortString(rawSource.threadTitle, 300),
        turnId: cleanShortString(rawSource.turnId, 256),
      };
    }
  }

  const checkouts: WorkstreamTaskCheckoutSnapshot[] = [];
  if (Array.isArray(obj.checkouts)) {
    for (const entry of obj.checkouts) {
      if (checkouts.length >= MAX_WORKSTREAM_TASK_CHECKOUTS) break;
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const rawCheckout = entry as Record<string, unknown>;
      const dirtyFiles: string[] = [];
      if (Array.isArray(rawCheckout.dirtyFiles)) {
        for (const file of rawCheckout.dirtyFiles) {
          if (dirtyFiles.length >= MAX_WORKSTREAM_TASK_DIRTY_FILES) break;
          const clean = cleanShortString(file, 512);
          if (clean) dirtyFiles.push(clean);
        }
      }
      checkouts.push({
        repoFullName: cleanShortString(rawCheckout.repoFullName, 256),
        remoteUrl: stripRemoteUrlCredentials(rawCheckout.remoteUrl),
        branch: cleanShortString(rawCheckout.branch, 256),
        headSha: cleanShortString(rawCheckout.headSha, 128),
        upstreamBranch: cleanShortString(rawCheckout.upstreamBranch, 256),
        aheadCount: cleanNonNegativeInt(rawCheckout.aheadCount),
        behindCount: cleanNonNegativeInt(rawCheckout.behindCount),
        isDirty: rawCheckout.isDirty === true,
        stagedCount: cleanNonNegativeInt(rawCheckout.stagedCount),
        unstagedCount: cleanNonNegativeInt(rawCheckout.unstagedCount),
        untrackedCount: cleanNonNegativeInt(rawCheckout.untrackedCount),
        dirtyFiles,
        isWorktree: rawCheckout.isWorktree === true,
      });
    }
  }

  const relevantPaths: string[] = [];
  const seenPaths = new Set<string>();
  if (Array.isArray(obj.relevantPaths)) {
    for (const entry of obj.relevantPaths) {
      if (relevantPaths.length >= MAX_WORKSTREAM_TASK_RELEVANT_PATHS) break;
      const clean = cleanShortString(entry, 512);
      if (clean && !seenPaths.has(clean)) {
        seenPaths.add(clean);
        relevantPaths.push(clean);
      }
    }
  }

  return {
    filedByKind,
    controllingUserId,
    controllingUserDisplayName,
    controllingUserAvatarUrl,
    agent,
    source,
    checkouts,
    relevantPaths,
  };
}

export interface WorkstreamTaskSchedulePatch {
  readonly triggerKind?: WorkstreamTaskTriggerKind;
  readonly state?: WorkstreamTaskScheduleState;
  readonly scheduledAt?: number | null;
  readonly dependsOnTaskId?: string | null;
  readonly delayMs?: number | null;
  readonly avoidWeekends?: boolean;
  readonly timezone?: string | null;
  readonly gateMode?: WorkstreamTaskGateMode;
  readonly snoozedUntil?: number | null;
}

export function validateWorkstreamTaskSchedulePatch(
  raw: unknown,
):
  | { readonly ok: true; readonly patch: WorkstreamTaskSchedulePatch }
  | { readonly ok: false; readonly error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "schedule must be an object." };
  }
  const obj = raw as Record<string, unknown>;
  let triggerKind: WorkstreamTaskTriggerKind | undefined;
  if (obj.triggerKind !== undefined) {
    if (!isWorkstreamTaskTriggerKind(obj.triggerKind)) {
      return {
        ok: false,
        error: `Invalid triggerKind. Expected one of: ${WORKSTREAM_TASK_TRIGGER_KINDS.join(", ")}.`,
      };
    }
    triggerKind = obj.triggerKind;
  }

  let state: WorkstreamTaskScheduleState | undefined;
  if (obj.state !== undefined) {
    if (!isWorkstreamTaskScheduleState(obj.state)) {
      return {
        ok: false,
        error: `Invalid schedule state. Expected one of: ${WORKSTREAM_TASK_SCHEDULE_STATES.join(", ")}.`,
      };
    }
    state = obj.state;
  }

  let scheduledAt: number | null | undefined;
  if (obj.scheduledAt !== undefined) {
    if (obj.scheduledAt === null) {
      scheduledAt = null;
    } else if (
      typeof obj.scheduledAt === "number" &&
      Number.isFinite(obj.scheduledAt) &&
      obj.scheduledAt > 0
    ) {
      scheduledAt = Math.floor(obj.scheduledAt);
    } else {
      return { ok: false, error: "schedule.scheduledAt must be a positive timestamp or null." };
    }
  }

  let dependsOnTaskId: string | null | undefined;
  if (obj.dependsOnTaskId !== undefined) {
    if (obj.dependsOnTaskId === null) {
      dependsOnTaskId = null;
    } else if (typeof obj.dependsOnTaskId === "string") {
      const trimmed = obj.dependsOnTaskId.trim();
      dependsOnTaskId = trimmed.length > 0 ? trimmed.slice(0, 256) : null;
    } else {
      return { ok: false, error: "schedule.dependsOnTaskId must be a string or null." };
    }
  }

  let delayMs: number | null | undefined;
  if (obj.delayMs !== undefined) {
    if (obj.delayMs === null) {
      delayMs = null;
    } else if (
      typeof obj.delayMs === "number" &&
      Number.isFinite(obj.delayMs) &&
      obj.delayMs >= 0
    ) {
      delayMs = Math.floor(obj.delayMs);
    } else {
      return { ok: false, error: "schedule.delayMs must be a non-negative number or null." };
    }
  }

  let avoidWeekends: boolean | undefined;
  if (obj.avoidWeekends !== undefined) {
    if (typeof obj.avoidWeekends !== "boolean") {
      return { ok: false, error: "schedule.avoidWeekends must be a boolean." };
    }
    avoidWeekends = obj.avoidWeekends;
  }

  let timezone: string | null | undefined;
  if (obj.timezone !== undefined) {
    if (obj.timezone === null) {
      timezone = null;
    } else if (typeof obj.timezone === "string") {
      timezone = cleanShortString(obj.timezone, 128);
    } else {
      return { ok: false, error: "schedule.timezone must be a string or null." };
    }
  }

  let gateMode: WorkstreamTaskGateMode | undefined;
  if (obj.gateMode !== undefined) {
    if (!isWorkstreamTaskGateMode(obj.gateMode)) {
      return {
        ok: false,
        error: `Invalid gateMode. Expected one of: ${WORKSTREAM_TASK_GATE_MODES.join(", ")}.`,
      };
    }
    gateMode = obj.gateMode;
  }

  let snoozedUntil: number | null | undefined;
  if (obj.snoozedUntil !== undefined) {
    if (obj.snoozedUntil === null) {
      snoozedUntil = null;
    } else if (
      typeof obj.snoozedUntil === "number" &&
      Number.isFinite(obj.snoozedUntil) &&
      obj.snoozedUntil > 0
    ) {
      snoozedUntil = Math.floor(obj.snoozedUntil);
    } else {
      return { ok: false, error: "schedule.snoozedUntil must be a positive timestamp or null." };
    }
  }

  return {
    ok: true,
    patch: {
      ...(triggerKind !== undefined ? { triggerKind } : {}),
      ...(state !== undefined ? { state } : {}),
      ...(scheduledAt !== undefined ? { scheduledAt } : {}),
      ...(dependsOnTaskId !== undefined ? { dependsOnTaskId } : {}),
      ...(delayMs !== undefined ? { delayMs } : {}),
      ...(avoidWeekends !== undefined ? { avoidWeekends } : {}),
      ...(timezone !== undefined ? { timezone } : {}),
      ...(gateMode !== undefined ? { gateMode } : {}),
      ...(snoozedUntil !== undefined ? { snoozedUntil } : {}),
    },
  };
}

function resolveSafeTimezone(timezone: string | null | undefined): string {
  const trimmed = timezone?.trim();
  if (!trimmed) return "UTC";
  try {
    Intl.DateTimeFormat("en-US", { timeZone: trimmed }).resolvedOptions();
    return trimmed;
  } catch {
    return "UTC";
  }
}

function getZonedDateParts(
  timestampMs: number,
  timeZone: string,
): {
  readonly weekday: string;
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
} {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "short",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const parts = formatter.formatToParts(new Date(timestampMs));
  let weekday = "";
  let year = 1970;
  let month = 1;
  let day = 1;
  let hour = 0;
  let minute = 0;
  let second = 0;
  for (const part of parts) {
    if (part.type === "weekday") weekday = part.value;
    else if (part.type === "year") year = Number(part.value);
    else if (part.type === "month") month = Number(part.value);
    else if (part.type === "day") day = Number(part.value);
    else if (part.type === "hour") hour = Number(part.value) === 24 ? 0 : Number(part.value);
    else if (part.type === "minute") minute = Number(part.value);
    else if (part.type === "second") second = Number(part.value);
  }
  return { weekday, year, month, day, hour, minute, second };
}

export function computeChainedDueAt(
  baseMs: number,
  delayMs: number,
  avoidWeekends: boolean,
  timezone: string | null,
): number {
  const safeDelay = Number.isFinite(delayMs) ? Math.max(0, Math.floor(delayMs)) : 0;
  const candidate = Math.floor(baseMs) + safeDelay;
  if (!avoidWeekends) {
    return candidate;
  }

  const tz = resolveSafeTimezone(timezone);
  const zoned = getZonedDateParts(candidate, tz);
  const daysToMonday = zoned.weekday === "Sat" ? 2 : zoned.weekday === "Sun" ? 1 : 0;
  if (daysToMonday === 0) {
    return candidate;
  }

  const mondayCalendar = new Date(
    Date.UTC(zoned.year, zoned.month - 1, zoned.day + daysToMonday, 9, 0, 0, 0),
  );
  const targetYear = mondayCalendar.getUTCFullYear();
  const targetMonth = mondayCalendar.getUTCMonth() + 1;
  const targetDay = mondayCalendar.getUTCDate();
  const targetAsUtc = Date.UTC(targetYear, targetMonth - 1, targetDay, 9, 0, 0, 0);

  let guess = targetAsUtc;
  for (let i = 0; i < 3; i += 1) {
    const observed = getZonedDateParts(guess, tz);
    const observedAsUtc = Date.UTC(
      observed.year,
      observed.month - 1,
      observed.day,
      observed.hour,
      observed.minute,
      observed.second,
      0,
    );
    const diff = targetAsUtc - observedAsUtc;
    if (diff === 0) break;
    guess += diff;
  }
  return guess;
}
