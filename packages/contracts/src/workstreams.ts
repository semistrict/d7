import type { IsoDateTime } from "./baseSchemas.ts";
import {
  WORKSTREAM_WATCH_PREFIX,
  type ReportedPullRequest,
  type ThreadRecap,
} from "./dockyardProtocol.ts";
import {
  THREAD_HOLD_MAX_THREADS,
  type ThreadHold,
  type ThreadHoldId,
  type ThreadHoldThread,
} from "./threadHold.ts";

export const WORKSTREAM_SYNC_BATCH = 8;
/** Sliding debounce window for coalescing workstream events before steering a coordinator or thread. */
export const WORKSTREAM_EVENT_DEBOUNCE_MS = 15_000;
/** Hard upper bound from the first un-flushed event so continuous bursts never starve delivery. */
export const WORKSTREAM_EVENT_MAX_WAIT_MS = 60_000;
/** Grace period after a coordinator's machine disconnects before its lease is released for takeover. */
export const WORKSTREAM_COORDINATOR_OFFLINE_GRACE_MS = 5 * 60 * 1000;

export const WORKSTREAM_WATCH_EVENT_CATEGORIES = ["pr", "lifecycle", "status", "items"] as const;
export type WorkstreamWatchEventCategory = (typeof WORKSTREAM_WATCH_EVENT_CATEGORIES)[number];
export const WORKSTREAM_WATCH_MAX_FILTER_THREADS = 50;

export const WORKSTREAM_TASK_PRIORITIES = ["urgent", "high", "medium", "low"] as const;
export type WorkstreamTaskPriority = (typeof WORKSTREAM_TASK_PRIORITIES)[number];

export const TASK_RELATIONS = ["blocks", "blocked_by", "related"] as const;
export type TaskRelation = (typeof TASK_RELATIONS)[number];

export interface TaskLinkInput {
  readonly taskId: string;
  readonly otherTaskId: string;
  readonly relation: TaskRelation;
  readonly remove?: boolean;
}

export function parseTaskLinkInput(
  input: Readonly<Record<string, unknown>> | null,
): TaskLinkInput | null {
  if (
    !input ||
    typeof input.taskId !== "string" ||
    typeof input.otherTaskId !== "string" ||
    (input.remove !== undefined && typeof input.remove !== "boolean")
  )
    return null;
  const relation = TASK_RELATIONS.find((value) => value === input.relation);
  if (!relation || !input.taskId.trim() || !input.otherTaskId.trim()) return null;
  return {
    taskId: input.taskId.trim(),
    otherTaskId: input.otherTaskId.trim(),
    relation,
    remove: input.remove === true,
  };
}

export interface WorkstreamTaskLink {
  readonly relation: TaskRelation | "mentions" | "mentioned_by";
  readonly taskId: string;
  readonly workstreamId: string;
  readonly title: string;
  readonly done: boolean;
}

export function isTaskBlocked(item: { readonly links?: readonly WorkstreamTaskLink[] }) {
  return item.links?.some((link) => link.relation === "blocked_by" && !link.done) ?? false;
}

export const MAX_WORKSTREAM_TASK_TAGS = 20;
const MAX_WORKSTREAM_TASK_TAG_CHARS = 64;
export const MAX_WORKSTREAM_TASK_PROJECT_REPOS = 12;
const MAX_WORKSTREAM_TASK_PROJECT_REPO_CHARS = 200;
export const MAX_WORKSTREAM_TASK_REORDER_IDS = 500;
export const MAX_WORKSTREAM_ITEM_MOVE_IDS = 100;
export const WORKSTREAM_ITEM_MOVE_DEPENDENCY_MODES = ["reject", "clear"] as const;
export type WorkstreamItemMoveDependencyMode =
  (typeof WORKSTREAM_ITEM_MOVE_DEPENDENCY_MODES)[number];

export interface ParsedWorkstreamTaskTag {
  readonly raw: string;
  readonly key: string | null;
  readonly value: string;
}

/**
 * Normalizes a single freeform (`"security"`) or key-value (`"severity:high"`) task tag.
 * Returns null if blank, malformed (`":val"`, `"key:"`, or reserved `"key:*"`), or over length.
 */
export function normalizeWorkstreamTaskTag(raw: string): string | null {
  const trimmed = raw.trim().replace(/\s+/g, " ");
  if (!trimmed) return null;
  const colonIndex = trimmed.indexOf(":");
  if (colonIndex === -1) {
    return trimmed.length <= MAX_WORKSTREAM_TASK_TAG_CHARS ? trimmed : null;
  }
  const key = trimmed.slice(0, colonIndex).trim();
  const value = trimmed.slice(colonIndex + 1).trim();
  if (!key || !value || value === "*") return null;
  const normalized = `${key}:${value}`;
  return normalized.length <= MAX_WORKSTREAM_TASK_TAG_CHARS ? normalized : null;
}

export function parseWorkstreamTaskTag(tag: string): ParsedWorkstreamTaskTag {
  const colonIndex = tag.indexOf(":");
  if (colonIndex <= 0 || colonIndex >= tag.length - 1) {
    return { raw: tag, key: null, value: tag };
  }
  const key = tag.slice(0, colonIndex).trim();
  const value = tag.slice(colonIndex + 1).trim();
  if (!key || !value) {
    return { raw: tag, key: null, value: tag };
  }
  return { raw: `${key}:${value}`, key, value };
}

export function sanitizeWorkstreamTaskTags(
  raw: ReadonlyArray<string> | null | undefined,
): Array<string> {
  if (!raw || raw.length === 0) return [];
  const seen = new Set<string>();
  const out: Array<string> = [];
  for (const entry of raw) {
    if (typeof entry !== "string") continue;
    const normalized = normalizeWorkstreamTaskTag(entry);
    if (!normalized) continue;
    const dedupeKey = normalized.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push(normalized);
    if (out.length >= MAX_WORKSTREAM_TASK_TAGS) break;
  }
  return out;
}

export function validateWorkstreamTaskTags(
  raw: unknown,
):
  | { readonly ok: true; readonly tags: Array<string> }
  | { readonly ok: false; readonly error: string } {
  if (!Array.isArray(raw)) {
    return { ok: false, error: "tags must be an array of strings." };
  }
  const seen = new Set<string>();
  const out: Array<string> = [];
  for (const entry of raw) {
    if (typeof entry !== "string") {
      return { ok: false, error: "Each tag must be a string." };
    }
    const normalized = normalizeWorkstreamTaskTag(entry);
    if (!normalized) {
      return {
        ok: false,
        error: `Invalid tag "${entry}". Tags must be 1-${MAX_WORKSTREAM_TASK_TAG_CHARS} chars, either freeform ("security") or key:value ("severity:high").`,
      };
    }
    const dedupeKey = normalized.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push(normalized);
    if (out.length > MAX_WORKSTREAM_TASK_TAGS) {
      return {
        ok: false,
        error: `A task can have at most ${MAX_WORKSTREAM_TASK_TAGS} tags.`,
      };
    }
  }
  return { ok: true, tags: out };
}

/**
 * Evaluates a set of active tag filters against a task's tags:
 * OR within values of the same key (e.g. `severity:high` OR `severity:critical`),
 * AND across distinct keys, key-presence wildcards (`pr:*`), and freeform tags.
 */
export function matchesWorkstreamTaskTagFilters(
  taskTags: ReadonlyArray<string> | null | undefined,
  filters: Iterable<string>,
): boolean {
  const freeformFilters: Array<string> = [];
  const wildcardKeys: Array<string> = [];
  const kvGroups = new Map<string, Array<string>>();

  for (const rawFilter of filters) {
    const trimmed = rawFilter.trim().replace(/\s+/g, " ");
    if (!trimmed) continue;
    const colonIndex = trimmed.indexOf(":");
    if (colonIndex > 0) {
      const key = trimmed.slice(0, colonIndex).trim().toLowerCase();
      const value = trimmed
        .slice(colonIndex + 1)
        .trim()
        .toLowerCase();
      if (!key) continue;
      if (value === "" || value === "*") {
        wildcardKeys.push(key);
      } else {
        const group = kvGroups.get(key);
        if (group) group.push(value);
        else kvGroups.set(key, [value]);
      }
    } else {
      freeformFilters.push(trimmed.toLowerCase());
    }
  }

  if (freeformFilters.length === 0 && wildcardKeys.length === 0 && kvGroups.size === 0) {
    return true;
  }
  if (!taskTags || taskTags.length === 0) {
    return false;
  }

  const parsedTags = taskTags.map((tag) => {
    const parsed = parseWorkstreamTaskTag(tag);
    return {
      rawLower: tag.toLowerCase(),
      keyLower: parsed.key?.toLowerCase() ?? null,
      valueLower: parsed.value.toLowerCase(),
    };
  });

  for (const needed of freeformFilters) {
    if (!parsedTags.some((tag) => tag.rawLower === needed)) {
      return false;
    }
  }
  for (const keyLower of wildcardKeys) {
    if (!parsedTags.some((tag) => tag.keyLower === keyLower)) {
      return false;
    }
  }
  for (const [keyLower, allowedValues] of kvGroups) {
    if (
      !parsedTags.some((tag) => tag.keyLower === keyLower && allowedValues.includes(tag.valueLower))
    ) {
      return false;
    }
  }
  return true;
}

export function normalizeWorkstreamTaskProjectRepo(raw: string): string | null {
  const clean = raw
    .trim()
    .replace(/^\/+|\/+$/g, "")
    .slice(0, MAX_WORKSTREAM_TASK_PROJECT_REPO_CHARS);
  if (clean.length === 0 || clean.toLowerCase() === "none") return null;
  return clean;
}

export function sanitizeWorkstreamTaskProjectRepos(
  raw: ReadonlyArray<string> | null | undefined,
): Array<string> {
  if (!raw || raw.length === 0) return [];
  const seen = new Set<string>();
  const out: Array<string> = [];
  for (const entry of raw) {
    if (typeof entry !== "string") continue;
    const clean = normalizeWorkstreamTaskProjectRepo(entry);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= MAX_WORKSTREAM_TASK_PROJECT_REPOS) break;
  }
  return out;
}

export function validateWorkstreamTaskProjectRepos(
  raw: unknown,
):
  | { readonly ok: true; readonly projectRepos: Array<string> }
  | { readonly ok: false; readonly error: string } {
  if (!Array.isArray(raw)) {
    return { ok: false, error: "projectRepos must be an array of strings." };
  }
  const seen = new Set<string>();
  const out: Array<string> = [];
  for (const entry of raw) {
    if (typeof entry !== "string") {
      return { ok: false, error: "Each projectRepo must be a string." };
    }
    const clean = normalizeWorkstreamTaskProjectRepo(entry);
    if (!clean) {
      return {
        ok: false,
        error:
          entry.trim().toLowerCase() === "none"
            ? '"none" is reserved for filtering unassigned tasks.'
            : "projectRepos entries must be non-empty repo slugs.",
      };
    }
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length > MAX_WORKSTREAM_TASK_PROJECT_REPOS) {
      return {
        ok: false,
        error: `A task can be associated with at most ${MAX_WORKSTREAM_TASK_PROJECT_REPOS} projects.`,
      };
    }
  }
  return { ok: true, projectRepos: out };
}

export function matchesWorkstreamTaskProjectFilter(
  taskProjectRepos: ReadonlyArray<string> | null | undefined,
  filterProject: string,
): boolean {
  const rawFilter = filterProject
    .trim()
    .replace(/^\/+|\/+$/g, "")
    .toLowerCase();
  if (!rawFilter) return true;
  if (rawFilter === "none") {
    return !taskProjectRepos || taskProjectRepos.length === 0;
  }
  const normalizedFilter = rawFilter;
  if (!taskProjectRepos || taskProjectRepos.length === 0) return false;
  return taskProjectRepos.some((repo) => {
    const repoLower = normalizeWorkstreamTaskProjectRepo(repo)?.toLowerCase();
    if (!repoLower) return false;
    if (repoLower === normalizedFilter) return true;
    // Allow matching short repo name (e.g. "d7") against "semistrict/d7" when filter has no slash.
    if (!normalizedFilter.includes("/") && repoLower.endsWith(`/${normalizedFilter}`)) {
      return true;
    }
    return false;
  });
}

/** Completed and archived workstreams are closed: hidden from active lists, with no live coordinator or watches. */
export function isClosedWorkstreamStatus(status: string | null | undefined): boolean {
  return status === "completed" || status === "archived";
}

/** Terminal task statuses that do not block closing a workstream. */
export function isWorkstreamTaskClosedStatus(status: string | null | undefined): boolean {
  return status === "done";
}

/** Thread statuses that are already closed/settled and do not need to be settled on workstream close. */
export function isWorkstreamThreadClosedStatus(status: string | null | undefined): boolean {
  return (
    status === "settled" || status === "archived" || status === "moved" || status === "deleted"
  );
}

export interface WorkstreamCloseBlockerTask {
  readonly id: string;
  readonly title: string;
  readonly status: string;
  readonly filingState?: string | undefined;
}

export interface WorkstreamCloseBlockerThread {
  readonly threadId: string;
  readonly title: string;
}

export interface WorkstreamCloseSuggestion {
  readonly workstreamId: string;
  readonly title: string;
  readonly summary?: string | undefined;
  readonly completedTaskCount?: number | undefined;
  readonly openThreadCount?: number | undefined;
}

export function buildWorkstreamCoordinatorResponsibilities(input: {
  readonly workstreamId: string;
  readonly autoStarted?: boolean | undefined;
  readonly isPersistentAgent?: boolean | undefined;
}): ReadonlyArray<string> {
  const { workstreamId, autoStarted = false, isPersistentAgent = false } = input;
  const lines: string[] = [
    autoStarted
      ? `Call \`d7_get_workstream\` and \`d7_list_workstream_events\` with \`workstreamId: ${JSON.stringify(workstreamId)}\` right now to inspect all tasks, checks, notes, pull requests, recent events, and linked threads.`
      : `Call \`d7_get_workstream\` with \`workstreamId: ${JSON.stringify(workstreamId)}\` right now to inspect all tasks, checks, notes, pull requests, and linked threads.`,
    autoStarted
      ? 'Act on the triggering event and maintain the task list: keep tasks accurate as scope evolves (add, update, reprioritize, or remove tasks that will not be done), close out completed tasks with `d7_task_action` (`action: "complete"`) once their linked threads or PRs finish, update check statuses, and settle finished threads you own so stale blockers do not linger.'
      : 'Maintain the task list and close out completed work: keep tasks accurate as scope evolves (add, update, reprioritize, or remove tasks that will not be done), close out completed tasks with `d7_task_action` (`action: "complete"`) once their linked threads or PRs finish, update check statuses, and settle finished threads you own so stale blockers do not linger.',
    "Keep the task list moving by starting threads for ready tasks: triage newly filed tasks, launch new threads (`t3_thread_launch`) for unblocked, unclaimed tasks within the goal, nudge stalled threads, follow up on failing checks, and surface real blockers that need a human decision concisely. By default, keep at least one thread running whenever there are outstanding tasks that can start (respecting task blockers/dependencies and schedules).",
  ];
  if (!isPersistentAgent) {
    lines.push(
      "Suggest closing the workstream when it is done: once the goal is complete, every task is completed (or removed if won't do), and no other threads are working, call `d7_suggest_close_workstream` so the user can close the workstream and settle all its threads in one click (do not close it directly with `d7_update_workstream` unless the user asks).",
    );
  }
  lines.push(
    'Persist durable domain knowledge, architecture maps, runbooks, and decisions in workstream notes (`d7_add_workstream_item` / `d7_update_workstream_item` with `kind: "note"`) and save a brief running-state checkpoint with `d7_save_coordinator_state` whenever your focus, plan, or pending questions shift so another machine or fresh thread can take over seamlessly.',
    "Your workstream watch is already active. After acting on the current state, end your turn without polling and wait for the next workstream wake. On wakes where nothing actionable changed, finish briefly without noise.",
  );
  return lines.map((line, index) => `${index + 1}. ${line}`);
}

export function isWorkstreamTaskPriority(value: unknown): value is WorkstreamTaskPriority {
  return value === "urgent" || value === "high" || value === "medium" || value === "low";
}

export function workstreamTaskPriorityRank(
  priority: WorkstreamTaskPriority | null | undefined,
): number {
  switch (priority) {
    case "urgent":
      return 0;
    case "high":
      return 1;
    case "medium":
      return 2;
    case "low":
      return 3;
    default:
      return 4;
  }
}

export interface WorkstreamWatchFilter {
  readonly threadIds?: ReadonlyArray<string> | undefined;
  readonly events?: ReadonlyArray<WorkstreamWatchEventCategory> | undefined;
}

export function isWorkstreamWatchEventCategory(
  value: unknown,
): value is WorkstreamWatchEventCategory {
  return value === "pr" || value === "lifecycle" || value === "status" || value === "items";
}

export function parseWorkstreamWatchFilter(
  raw: Readonly<Record<string, unknown>>,
  allowedKeys: ReadonlySet<string> = new Set(["threadIds", "events"]),
):
  | { readonly ok: true; readonly filter: WorkstreamWatchFilter | undefined }
  | { readonly ok: false; readonly error: string } {
  for (const key of Object.keys(raw)) {
    if (!allowedKeys.has(key)) {
      return { ok: false, error: `Unexpected argument: ${key}.` };
    }
  }
  let threadIds: ReadonlyArray<string> | undefined;
  if (raw.threadIds !== undefined) {
    if (
      !Array.isArray(raw.threadIds) ||
      raw.threadIds.length === 0 ||
      raw.threadIds.length > WORKSTREAM_WATCH_MAX_FILTER_THREADS ||
      raw.threadIds.some((id) => typeof id !== "string" || id.trim().length === 0)
    ) {
      return {
        ok: false,
        error: `threadIds must be a non-empty array of up to ${WORKSTREAM_WATCH_MAX_FILTER_THREADS} thread id strings.`,
      };
    }
    threadIds = [...new Set(raw.threadIds.map((id: string) => id.trim()))];
  }
  let events: WorkstreamWatchFilter["events"];
  if (raw.events !== undefined) {
    if (
      !Array.isArray(raw.events) ||
      raw.events.length === 0 ||
      raw.events.some((item) => !isWorkstreamWatchEventCategory(item))
    ) {
      return {
        ok: false,
        error: `events must be a non-empty subset of: ${WORKSTREAM_WATCH_EVENT_CATEGORIES.join(", ")}.`,
      };
    }
    events = [...new Set(raw.events.filter(isWorkstreamWatchEventCategory))];
  }
  const filter: WorkstreamWatchFilter | undefined =
    threadIds || events
      ? { ...(threadIds ? { threadIds } : {}), ...(events ? { events } : {}) }
      : undefined;
  return { ok: true, filter };
}

export function sanitizeWorkstreamWatchFilter(raw: unknown): WorkstreamWatchFilter | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const threadIds = Array.isArray(obj.threadIds)
    ? [
        ...new Set(
          obj.threadIds
            .filter((item): item is string => typeof item === "string")
            .map((id) => id.trim())
            .filter(Boolean),
        ),
      ].slice(0, WORKSTREAM_WATCH_MAX_FILTER_THREADS)
    : undefined;
  const events = Array.isArray(obj.events)
    ? [...new Set(obj.events.filter(isWorkstreamWatchEventCategory))]
    : undefined;
  const result: WorkstreamWatchFilter = {
    ...(threadIds && threadIds.length > 0 ? { threadIds } : {}),
    ...(events && events.length > 0 ? { events } : {}),
  };
  return Object.keys(result).length > 0 ? result : undefined;
}

const WORKSTREAM_HOLD_SUMMARY_MAX_CHARS = 300;
const WORKSTREAM_HOLD_ID_MAX_CHARS = 128;
export const WORKSTREAM_WATCH_LEGACY_GEN = "legacy";

export function workstreamWatchHoldId(workstreamId: string, holdGen: string): ThreadHoldId {
  return `${WORKSTREAM_WATCH_PREFIX}${workstreamId.trim()}:${holdGen.trim()}`.slice(
    0,
    WORKSTREAM_HOLD_ID_MAX_CHARS,
  ) as ThreadHoldId;
}

export function parseWorkstreamWatchHoldId(
  holdId: string,
): { readonly workstreamId: string; readonly holdGen: string } | null {
  if (!holdId.startsWith(WORKSTREAM_WATCH_PREFIX)) return null;
  const rest = holdId.slice(WORKSTREAM_WATCH_PREFIX.length);
  const sep = rest.indexOf(":");
  if (sep <= 0) {
    const workstreamId = rest.trim();
    return workstreamId.length > 0 ? { workstreamId, holdGen: WORKSTREAM_WATCH_LEGACY_GEN } : null;
  }
  const workstreamId = rest.slice(0, sep).trim();
  const holdGen = rest.slice(sep + 1).trim();
  if (workstreamId.length === 0 || holdGen.length === 0) return null;
  return { workstreamId, holdGen };
}

function formatWorkstreamWatchHoldSummary(input: {
  readonly workstreamId: string;
  readonly title?: string | null | undefined;
  readonly ongoing: boolean;
  readonly filterThreadIds?: ReadonlyArray<string> | null | undefined;
  readonly launchCount?: number | undefined;
}): string {
  const name = input.title?.trim() || input.workstreamId.trim() || "workstream";
  const filteredCount = input.filterThreadIds?.length ?? 0;
  const launchCount = input.launchCount ?? 0;
  const prefix = input.ongoing
    ? filteredCount > 0
      ? `Watching ${filteredCount} ${filteredCount === 1 ? "thread" : "threads"} in `
      : "Watching workstream "
    : launchCount > 0
      ? `Watching ${launchCount} launched ${launchCount === 1 ? "thread" : "threads"} in `
      : "Watching workstream ";
  const full = `${prefix}${name}`;
  if (full.length <= WORKSTREAM_HOLD_SUMMARY_MAX_CHARS) return full;
  return `${full.slice(0, WORKSTREAM_HOLD_SUMMARY_MAX_CHARS - 1).trimEnd()}…`;
}

export interface ParsedWorkstreamWatchHoldSummary {
  readonly kind: "launched" | "filtered" | "workstream";
  readonly count: number | null;
  readonly workstreamName: string;
}

const WORKSTREAM_WATCH_LAUNCHED_RE = /^Watching (\d+) launched threads? in (.+)$/u;
const WORKSTREAM_WATCH_FILTERED_RE = /^Watching (\d+) threads? in (.+)$/u;
const WORKSTREAM_WATCH_WHOLE_RE = /^Watching workstream (.+)$/u;

export function parseWorkstreamWatchHoldSummary(
  summary: string,
): ParsedWorkstreamWatchHoldSummary | null {
  const trimmed = summary.trim();
  const launched = WORKSTREAM_WATCH_LAUNCHED_RE.exec(trimmed);
  if (launched) {
    return {
      kind: "launched",
      count: Number.parseInt(launched[1]!, 10),
      workstreamName: launched[2]!,
    };
  }
  const filtered = WORKSTREAM_WATCH_FILTERED_RE.exec(trimmed);
  if (filtered) {
    return {
      kind: "filtered",
      count: Number.parseInt(filtered[1]!, 10),
      workstreamName: filtered[2]!,
    };
  }
  const whole = WORKSTREAM_WATCH_WHOLE_RE.exec(trimmed);
  if (whole) {
    return {
      kind: "workstream",
      count: null,
      workstreamName: whole[1]!,
    };
  }
  return null;
}

export function workstreamSelection(hold: ThreadHold) {
  const watch = parseWorkstreamWatchHoldId(hold.id);
  return watch && !hold.launchOnly
    ? [{ source: "workstream" as const, workstreamId: watch.workstreamId, summary: hold.summary }]
    : [];
}

export function buildWorkstreamWatchHold(input: {
  readonly workstreamId: string;
  readonly holdGen: string;
  readonly title?: string | null | undefined;
  readonly ongoing: boolean;
  readonly filterThreadIds?: ReadonlyArray<string> | null | undefined;
  readonly launchCount?: number | undefined;
  readonly threads?: ReadonlyArray<ThreadHoldThread> | null | undefined;
  readonly openedAt: IsoDateTime;
}): ThreadHold {
  const threads = input.threads?.slice(0, THREAD_HOLD_MAX_THREADS);
  return {
    id: workstreamWatchHoldId(input.workstreamId, input.holdGen),
    summary: formatWorkstreamWatchHoldSummary(input),
    ...(!input.ongoing && { launchOnly: true }),
    openedAt: input.openedAt,
    ...(threads && threads.length > 0 ? { threads } : {}),
  };
}

export type WorkstreamEventType =
  | "workstream.created"
  | "workstream.updated"
  | "workstream.participants_updated"
  | "workstream.merged"
  | "workstream.coordinator_assigned"
  | "workstream.coordinator_cleared"
  | "workstream.coordinator_lease_released"
  | "workstream.coordinator_checkpoint_updated"
  | "task.created"
  | "task.updated"
  | "task.reordered"
  | "task.claimed"
  | "task.released"
  | "task.completed"
  | "task.ready"
  | "task.snoozed"
  | "task.paused"
  | "task.resumed"
  | "task.moved_in"
  | "task.moved_out"
  | "task.deleted"
  | "check.created"
  | "check.updated"
  | "check.moved_in"
  | "check.moved_out"
  | "check.deleted"
  | "note.created"
  | "note.updated"
  | "note.moved_in"
  | "note.moved_out"
  | "note.deleted"
  | "thread.linked"
  | "thread.unlinked"
  | "thread.status_changed"
  | "thread.recap_updated"
  | "pr.opened"
  | "pr.state_changed"
  | "pr.checks_changed"
  | "pr.review_changed"
  | "pr.updated";

export type WorkstreamEventPayloadPrimitive = string | number | boolean | null | undefined;
export type WorkstreamEventPayloadValue =
  | WorkstreamEventPayloadPrimitive
  | ReadonlyArray<WorkstreamEventPayloadPrimitive>
  | {
      readonly [key: string]:
        | WorkstreamEventPayloadPrimitive
        | ReadonlyArray<WorkstreamEventPayloadPrimitive>;
    };

export type WorkstreamEventPayload = { readonly [key: string]: WorkstreamEventPayloadValue };

export interface WorkstreamEventRecord {
  readonly id: string;
  readonly workstreamId: string;
  readonly seq: number;
  readonly type: WorkstreamEventType;
  readonly summary: string;
  readonly actorUserId: string | null;
  readonly actorDisplayName: string | null;
  readonly sourceThreadId: string | null;
  readonly itemId: string | null;
  readonly threadId: string | null;
  readonly prUrl: string | null;
  readonly payload: WorkstreamEventPayload | null;
  readonly createdAt: number;
}

export interface WorkstreamRevision {
  readonly syncRevision?: number;
}

const WORKSTREAM_COORDINATOR_AVATAR_SEED_PREFIX = "workstream-coordinator:";
const WORKSTREAM_COORDINATOR_THREAD_ID_PREFIX = "d7:coordinator:";

/** Stable avatar seed for a workstream's coordinator across restarts and takeovers. */
export const workstreamCoordinatorAvatarSeed = (workstreamId: string): string =>
  `${WORKSTREAM_COORDINATOR_AVATAR_SEED_PREFIX}${workstreamId}`;

export const isWorkstreamCoordinatorAvatarSeed = (avatarSeed: string | null | undefined): boolean =>
  typeof avatarSeed === "string" &&
  avatarSeed.startsWith(WORKSTREAM_COORDINATOR_AVATAR_SEED_PREFIX);

export const isWorkstreamCoordinatorThreadId = (threadId: string | null | undefined): boolean =>
  typeof threadId === "string" && threadId.startsWith(WORKSTREAM_COORDINATOR_THREAD_ID_PREFIX);

const WORKSTREAM_COORDINATOR_NAME_MAX_CHARS = 80;
const WORKSTREAM_COORDINATOR_DESCRIPTION_MAX_CHARS = 500;
export const WORKSTREAM_PERSISTENT_AGENT_SLUG_MAX_CHARS = 64;
const WORKSTREAM_PERSISTENT_AGENT_DESCRIPTION_MAX_CHARS = 1_000;
const WORKSTREAM_PERSISTENT_AGENT_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** Opt-in persistent-agent roster identity for a workstream. */
export interface WorkstreamPersistentAgent {
  readonly slug: string;
  readonly description: string;
}

/** Input patch for enabling, updating, or disabling a workstream's persistent-agent roster entry. */
export interface WorkstreamPersistentAgentInput {
  readonly slug?: string | undefined;
  readonly description?: string | undefined;
}

/** Org-wide persistent-agent roster entry delivered to threads via workstream-context. */
export interface WorkstreamPersistentAgentRosterEntry {
  readonly workstreamId: string;
  readonly title: string;
  readonly slug: string;
  readonly description: string;
  readonly projectRepos: ReadonlyArray<string>;
  readonly coordinatorThreadId: string | null;
  readonly coordinatorEnvironmentId: string | null;
  readonly coordinatorStatus: WorkstreamThreadStatus | null;
  readonly coordinatorLeaseState: WorkstreamCoordinatorLeaseState | "stopped" | null;
  readonly isCurrentThreadCoordinator: boolean;
}

function clipCodePoints(text: string, maxChars: number): string {
  const chars = Array.from(text);
  return chars.length > maxChars ? chars.slice(0, maxChars).join("") : text;
}

export function slugifyWorkstreamTitle(title: string): string {
  const base = title
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, WORKSTREAM_PERSISTENT_AGENT_SLUG_MAX_CHARS - 8)
    .replace(/-+$/g, "");
  return base || "agent";
}

export function sanitizeWorkstreamPersistentAgent(raw: unknown): WorkstreamPersistentAgent | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const slug = typeof record.slug === "string" ? record.slug.trim().toLowerCase() : "";
  const description =
    typeof record.description === "string"
      ? clipCodePoints(record.description.trim(), WORKSTREAM_PERSISTENT_AGENT_DESCRIPTION_MAX_CHARS)
      : "";
  if (!WORKSTREAM_PERSISTENT_AGENT_SLUG_RE.test(slug) || !description) return null;
  return { slug, description };
}

export function validateWorkstreamPersistentAgentInput(
  raw: unknown,
  fallback: {
    readonly title: string;
    readonly goal: string;
    readonly existing?: WorkstreamPersistentAgent | null | undefined;
  },
):
  | {
      readonly ok: true;
      readonly value: WorkstreamPersistentAgent | null;
      readonly explicitSlug: boolean;
    }
  | { readonly ok: false; readonly error: string } {
  if (raw === null) {
    return { ok: true, value: null, explicitSlug: false };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "persistentAgent must be an object or null." };
  }
  const record = raw as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== "slug" && key !== "description") {
      return { ok: false, error: `Unexpected persistentAgent field: ${key}.` };
    }
  }
  let slug = "";
  let explicitSlug = false;
  if (record.slug !== undefined) {
    if (typeof record.slug !== "string") {
      return { ok: false, error: "persistentAgent.slug must be a string." };
    }
    const trimmed = record.slug.trim().toLowerCase();
    if (trimmed.length > 0) {
      if (!WORKSTREAM_PERSISTENT_AGENT_SLUG_RE.test(trimmed)) {
        return {
          ok: false,
          error: `persistentAgent.slug "${record.slug}" must be lowercase kebab-case (letters, digits, dashes; max ${WORKSTREAM_PERSISTENT_AGENT_SLUG_MAX_CHARS} chars).`,
        };
      }
      slug = trimmed;
      explicitSlug = true;
    }
  }
  if (!slug) {
    slug = fallback.existing?.slug || slugifyWorkstreamTitle(fallback.title);
  }

  let description = "";
  if (record.description !== undefined) {
    if (typeof record.description !== "string") {
      return { ok: false, error: "persistentAgent.description must be a string." };
    }
    description = record.description.trim();
    if (Array.from(description).length > WORKSTREAM_PERSISTENT_AGENT_DESCRIPTION_MAX_CHARS) {
      return {
        ok: false,
        error: `persistentAgent.description exceeds ${WORKSTREAM_PERSISTENT_AGENT_DESCRIPTION_MAX_CHARS} characters.`,
      };
    }
  }
  if (!description) {
    description = clipCodePoints(
      fallback.existing?.description || fallback.goal.trim(),
      WORKSTREAM_PERSISTENT_AGENT_DESCRIPTION_MAX_CHARS,
    );
  }
  if (!description) {
    return {
      ok: false,
      error:
        "Provide persistentAgent.description or set the workstream goal so other threads know when to file tasks here.",
    };
  }
  return { ok: true, value: { slug, description }, explicitSlug };
}

export function formatWorkstreamCoordinatorName(workstreamTitle: string): string {
  const cleanTitle = workstreamTitle.trim() || "Workstream";
  const suffix = " Coordinator";
  const maxTitleChars = Math.max(1, WORKSTREAM_COORDINATOR_NAME_MAX_CHARS - suffix.length);
  return cleanTitle.length > maxTitleChars
    ? `${cleanTitle.slice(0, maxTitleChars - 1).trimEnd()}…${suffix}`
    : `${cleanTitle}${suffix}`;
}

export function formatWorkstreamCoordinatorDescription(
  workstreamId: string,
  workstreamTitle: string,
  routingDescription?: string | null,
): string {
  const cleanTitle = workstreamTitle.trim() || "Workstream";
  const cleanRouting = routingDescription?.trim() ?? "";
  if (cleanRouting) {
    return clipCodePoints(
      `${cleanRouting} (Workstream "${cleanTitle}", ${workstreamId})`,
      WORKSTREAM_COORDINATOR_DESCRIPTION_MAX_CHARS,
    );
  }
  return clipCodePoints(
    `Coordinates workstream "${cleanTitle}" (${workstreamId}): keeps tasks, checks, notes, and linked thread states accurate and drives work forward.`,
    WORKSTREAM_COORDINATOR_DESCRIPTION_MAX_CHARS,
  );
}

export type WorkstreamCoordinatorLeaseState = "active" | "offline_grace" | "released";

/** Structured running-state checkpoint persisted by a coordinator for seamless takeover. */
export interface WorkstreamCoordinatorCheckpoint {
  readonly summary: string;
  readonly currentFocus: string | null;
  readonly nextSteps: ReadonlyArray<string>;
  readonly openQuestions: ReadonlyArray<string>;
  readonly updatedAt: number;
  readonly updatedByThreadId: string | null;
}

export interface WorkstreamCoordinatorHandoffMessage {
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly createdAt: string | null;
}

/** Hybrid handoff snapshot delivered to a newly started or taking-over coordinator. */
export interface WorkstreamCoordinatorHandoff {
  readonly previousThreadId: string | null;
  readonly previousOwnerDisplayName: string | null;
  readonly previousStatus: WorkstreamThreadStatus | null;
  readonly disconnectedMidTurn: boolean;
  readonly checkpoint: WorkstreamCoordinatorCheckpoint | null;
  readonly recap: ThreadRecap | null;
  readonly recentMessages: ReadonlyArray<WorkstreamCoordinatorHandoffMessage>;
  readonly unreadEvents: ReadonlyArray<WorkstreamEventRecord>;
  readonly lastAckedEventSeq: number;
  readonly latestEventSeq: number;
}

/** The active (or recently released) coordinator persistent agent lease for a workstream. */
export interface WorkstreamCoordinator {
  readonly avatarSeed: string;
  readonly threadId: string | null;
  readonly environmentId: string | null;
  readonly ownerUserId: string | null;
  readonly ownerDisplayName: string | null;
  readonly ownerAvatarUrl: string | null;
  readonly assignedAt: number | null;
  readonly leaseState?: WorkstreamCoordinatorLeaseState;
  readonly leaseGeneration?: number;
  readonly offlineSince?: number | null;
  readonly leaseExpiresAt?: number | null;
  readonly lastAckedEventSeq?: number;
  readonly unreadEventCount?: number;
  readonly previousOwnerDisplayName?: string | null;
  readonly checkpoint?: WorkstreamCoordinatorCheckpoint | null;
}

/** How a thread is shared within its Dockyard 7 organization. */
export type ThreadAccessMode = "private" | "org_view" | "org_collaborate";
export type ThreadAccessRole = "owner" | "collaborate" | "view" | "none";
/** New threads are visible and open to prompt suggestions across the org unless set otherwise. */
export const DEFAULT_THREAD_ACCESS_MODE: ThreadAccessMode = "org_collaborate";

export type WorkstreamThreadEnvMode = "local" | "worktree";
export type WorkstreamThreadRuntimeMode = "approval-required" | "auto-accept-edits" | "full-access";

export interface WorkstreamThreadDefaultsModelSelection {
  readonly instanceId: string;
  readonly model: string;
  readonly effort?: string | undefined;
}

export interface WorkstreamCoordinatorModelOption {
  readonly id: string;
  readonly value: string | boolean;
}

export interface WorkstreamCoordinatorModelSelection {
  readonly instanceId: string;
  readonly model: string;
  readonly options?: ReadonlyArray<WorkstreamCoordinatorModelOption> | undefined;
}

const MAX_COORDINATOR_MODEL_OPTIONS = 32;
const COORDINATOR_INSTANCE_ID_MAX_CHARS = 64;
const COORDINATOR_INSTANCE_ID_PATTERN = /^[a-zA-Z][a-zA-Z0-9_-]*$/;

export function sanitizeWorkstreamCoordinatorModelSelection(
  raw: unknown,
): WorkstreamCoordinatorModelSelection | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const rawInstanceId =
    typeof obj.instanceId === "string"
      ? obj.instanceId
      : typeof obj.provider === "string"
        ? obj.provider
        : "";
  const instanceId = rawInstanceId.trim();
  const model = typeof obj.model === "string" ? obj.model.trim().slice(0, 256) : "";
  if (
    !instanceId ||
    instanceId.length > COORDINATOR_INSTANCE_ID_MAX_CHARS ||
    !COORDINATOR_INSTANCE_ID_PATTERN.test(instanceId) ||
    !model
  ) {
    return null;
  }

  const options: Array<WorkstreamCoordinatorModelOption> = [];
  const seenIds = new Set<string>();
  const pushOption = (rawId: unknown, rawValue: unknown) => {
    if (options.length >= MAX_COORDINATOR_MODEL_OPTIONS) return;
    const id = typeof rawId === "string" ? rawId.trim().slice(0, 128) : "";
    if (!id || seenIds.has(id)) return;
    if (typeof rawValue === "boolean") {
      seenIds.add(id);
      options.push({ id, value: rawValue });
    } else if (typeof rawValue === "string") {
      const value = rawValue.trim().slice(0, 256);
      if (value.length > 0) {
        seenIds.add(id);
        options.push({ id, value });
      }
    }
  };

  if (Array.isArray(obj.options)) {
    for (const entry of obj.options) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const record = entry as Record<string, unknown>;
      pushOption(record.id, record.value);
    }
  } else if (obj.options && typeof obj.options === "object") {
    for (const [id, value] of Object.entries(obj.options as Record<string, unknown>)) {
      pushOption(id, value);
    }
  }

  return options.length > 0 ? { instanceId, model, options } : { instanceId, model };
}

export function parseWorkstreamCoordinatorModelSelectionInput(
  raw: unknown,
  fieldName = "coordinatorModelSelection",
):
  | { readonly ok: true; readonly value: WorkstreamCoordinatorModelSelection | null }
  | { readonly ok: false; readonly error: string } {
  if (raw === null) {
    return { ok: true, value: null };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: `${fieldName} must be an object or null.` };
  }
  const sanitized = sanitizeWorkstreamCoordinatorModelSelection(raw);
  if (!sanitized) {
    return {
      ok: false,
      error: `${fieldName} must include a valid instanceId and non-empty model.`,
    };
  }
  return { ok: true, value: sanitized };
}

/** Per-workstream defaults applied when starting new threads or running workstream tasks. */
export interface WorkstreamThreadDefaults {
  readonly accessMode?: ThreadAccessMode | undefined;
  readonly envMode?: WorkstreamThreadEnvMode | undefined;
  readonly runtimeMode?: WorkstreamThreadRuntimeMode | undefined;
  readonly modelSelection?: WorkstreamThreadDefaultsModelSelection | undefined;
  readonly baseBranch?: string | null | undefined;
  readonly startFromOrigin?: boolean | undefined;
}

export function sanitizeWorkstreamThreadDefaults(raw: unknown): WorkstreamThreadDefaults | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const accessMode =
    obj.accessMode === "private" ||
    obj.accessMode === "org_view" ||
    obj.accessMode === "org_collaborate"
      ? obj.accessMode
      : undefined;
  const envMode = obj.envMode === "local" || obj.envMode === "worktree" ? obj.envMode : undefined;
  const runtimeMode =
    obj.runtimeMode === "approval-required" ||
    obj.runtimeMode === "auto-accept-edits" ||
    obj.runtimeMode === "full-access"
      ? obj.runtimeMode
      : undefined;
  let modelSelection: WorkstreamThreadDefaultsModelSelection | undefined;
  if (
    obj.modelSelection &&
    typeof obj.modelSelection === "object" &&
    !Array.isArray(obj.modelSelection)
  ) {
    const rawSelection = obj.modelSelection as Record<string, unknown>;
    const instanceId =
      typeof rawSelection.instanceId === "string"
        ? rawSelection.instanceId.trim().slice(0, 256)
        : "";
    const model =
      typeof rawSelection.model === "string" ? rawSelection.model.trim().slice(0, 256) : "";
    const effort =
      typeof rawSelection.effort === "string" && rawSelection.effort.trim().length > 0
        ? rawSelection.effort.trim().slice(0, 64)
        : undefined;
    if (instanceId && model) {
      modelSelection = {
        instanceId,
        model,
        ...(effort !== undefined ? { effort } : {}),
      };
    }
  }
  const baseBranch =
    typeof obj.baseBranch === "string" && obj.baseBranch.trim().length > 0
      ? obj.baseBranch.trim().slice(0, 256)
      : undefined;
  const startFromOrigin =
    typeof obj.startFromOrigin === "boolean" ? obj.startFromOrigin : undefined;

  const result: WorkstreamThreadDefaults = {
    ...(accessMode !== undefined ? { accessMode } : {}),
    ...(envMode !== undefined ? { envMode } : {}),
    ...(runtimeMode !== undefined ? { runtimeMode } : {}),
    ...(modelSelection !== undefined ? { modelSelection } : {}),
    ...(baseBranch !== undefined ? { baseBranch } : {}),
    ...(startFromOrigin !== undefined ? { startFromOrigin } : {}),
  };
  return Object.keys(result).length > 0 ? result : null;
}

/** What a thread in a workstream is doing. The last four are threads nobody works in anymore. */
export type WorkstreamThreadStatus =
  | "working"
  | "needs-user"
  | "idle"
  | "failed"
  | "settled"
  | "archived"
  | "moved"
  | "deleted";

/**
 * A status said more precisely, for one badge. Each of these belongs to one or more statuses, which
 * `threadOverviewOf` in `@t3tools/shared/workstreamThreadOverview` checks.
 */
export type WorkstreamThreadState =
  | WorkstreamThreadStatus
  /** Its turn ended, and background work will start the next. */
  | "waiting"
  | "usage-limit"
  | "question"
  | "approval"
  /** Background work goes on only once a person acts elsewhere, such as at a sign-in link. */
  | "needs-action"
  | "plan-ready"
  | "stopped"
  /** At rest, and its recap asks something, names what blocks it, or says what is left. */
  | "asks"
  | "blocked"
  | "paused";

export interface WorkstreamThreadTodo {
  readonly done: number;
  readonly total: number;
  /** The first ones of a long list, or none for a thread nobody works in anymore. */
  readonly steps: ReadonlyArray<{
    readonly text: string;
    readonly status: "pending" | "running" | "completed";
  }>;
}

/** What the last uploads of a thread say about it. Every text is an excerpt. */
export interface WorkstreamThreadFacts {
  readonly state: WorkstreamThreadState;
  /** When it got into this state. */
  readonly since: number | null;
  /** What it asks of its user, in `question` or `approval`. */
  readonly request: { readonly text: string; readonly options: ReadonlyArray<string> } | null;
  readonly waitingOn: ReadonlyArray<{
    readonly kind: "pull-request" | "subagent" | "command" | "other";
    readonly text: string;
    readonly needsUser: boolean;
  }>;
  readonly limit: { readonly resetsAt: number; readonly resumes: boolean } | null;
  readonly error: string | null;
  readonly todo: WorkstreamThreadTodo | null;
  /** The last finished message of its agent, as Markdown. */
  readonly lastMessage: { readonly text: string; readonly at: number } | null;
  /** The last message a person wrote to it. */
  readonly asked: { readonly text: string; readonly at: number } | null;
  /** What its last turn with changes did to the files. */
  readonly changes: {
    readonly files: number;
    readonly additions: number;
    readonly deletions: number;
  } | null;
  readonly model: string | null;
  readonly subagents: number;
}

/** The cloud prepares this for every linked thread, so that clients only show it. */
export interface WorkstreamThreadOverview extends WorkstreamThreadFacts {
  /** The one line that matters most now, or null when nothing is known beyond the state. */
  readonly headline: string | null;
}

/** The latest news a machine sent of a thread, shown only to people who may open the thread. */
export interface WorkstreamThreadReport {
  readonly status: WorkstreamThreadStatus;
  /** When its last turn ended, for a thread at rest after one. */
  readonly finishedAt: number | null;
  readonly pullRequests: ReadonlyArray<ReportedPullRequest>;
  readonly recap: ThreadRecap | null;
  /** Left out for agents, and absent from reports stored before it existed. */
  readonly overview?: WorkstreamThreadOverview | null;
}
