import type { IsoDateTime } from "./baseSchemas.ts";
import {
  WORKSTREAM_WATCH_PREFIX,
  type ReportedPullRequest,
  type ThreadRecap,
} from "./dockyardProtocol.ts";
import type { ThreadHold, ThreadHoldId } from "./threadHold.ts";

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

/** Completed and archived workstreams are closed: hidden from active lists, with no live coordinator or watches. */
export function isClosedWorkstreamStatus(status: string | null | undefined): boolean {
  return status === "completed" || status === "archived";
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

export function buildWorkstreamWatchHold(input: {
  readonly workstreamId: string;
  readonly holdGen: string;
  readonly title?: string | null | undefined;
  readonly ongoing: boolean;
  readonly filterThreadIds?: ReadonlyArray<string> | null | undefined;
  readonly launchCount?: number | undefined;
  readonly openedAt: IsoDateTime;
}): ThreadHold {
  return {
    id: workstreamWatchHoldId(input.workstreamId, input.holdGen),
    summary: formatWorkstreamWatchHoldSummary(input),
    openedAt: input.openedAt,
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
  | "task.claimed"
  | "task.released"
  | "task.completed"
  | "task.ready"
  | "task.snoozed"
  | "task.paused"
  | "task.resumed"
  | "task.deleted"
  | "check.created"
  | "check.updated"
  | "check.deleted"
  | "note.created"
  | "note.updated"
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

/** The latest news a machine sent of a thread, shown only to people who may open the thread. */
export interface WorkstreamThreadReport {
  readonly status: WorkstreamThreadStatus;
  /** When its last turn ended, for a thread at rest after one. */
  readonly finishedAt: number | null;
  readonly pullRequests: ReadonlyArray<ReportedPullRequest>;
  readonly recap: ThreadRecap | null;
}
