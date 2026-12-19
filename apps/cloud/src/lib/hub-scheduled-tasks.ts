import { MIN_SCHEDULED_TASK_INTERVAL_MS } from "@t3tools/contracts";

export interface StoredScheduledTask {
  readonly id: string;
  readonly title: string;
  readonly prompt: string;
  readonly enabled: boolean;
  readonly schedule:
    | { readonly type: "interval"; readonly everyMs: number }
    | {
        readonly type: "fixed_time";
        readonly timeOfDay: string;
        readonly weekdays?: ReadonlyArray<number>;
      }
    | { readonly type: "once"; readonly runAt: string }
    | {
        readonly type: "webhook";
        readonly signature?: unknown;
        readonly maxDeliveryAgeMinutes?: number | null;
        readonly dedupe?: unknown;
        readonly filters?: unknown;
      };
  readonly projectId: string;
  readonly threadId: string | null;
  readonly threadMode: "new_thread" | "continue" | "fresh_session";
  readonly workspaceStrategy: Record<string, unknown>;
  readonly modelSelection: Record<string, unknown>;
  readonly runtimeMode: string;
  readonly interactionMode: string;
  readonly createdBy: "user" | "agent" | "system";
  readonly createdByUserId?: string | null;
  readonly creationSource: "web" | "mobile" | "mcp" | "provider" | "server";
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly nextRunAt: string | null;
  readonly lastRunAt: string | null;
  readonly lastRunStatus: "never" | "running" | "succeeded" | "failed";
  readonly lastRunError: string | null;
  readonly runCount: number;
  readonly webhook?: {
    readonly path: string;
    readonly url: string | null;
    readonly hasSecret: boolean;
  };
}

export function computeNextRunAtMs(
  schedule: StoredScheduledTask["schedule"],
  nowMs: number,
): number | null {
  if (schedule.type === "webhook") {
    return null;
  }
  if (schedule.type === "interval") {
    const everyMs = Math.max(MIN_SCHEDULED_TASK_INTERVAL_MS, Math.floor(schedule.everyMs));
    return nowMs + everyMs;
  }
  if (schedule.type === "once") {
    const parsed = Date.parse(schedule.runAt);
    if (!Number.isFinite(parsed) || parsed <= nowMs) {
      return null;
    }
    return parsed;
  }
  // fixed_time (HH:MM in UTC, optional weekdays 0=Sun..6=Sat)
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(schedule.timeOfDay.trim());
  if (!match) return null;
  const targetHour = Number(match[1]);
  const targetMinute = Number(match[2]);
  const allowedWeekdays =
    schedule.weekdays && schedule.weekdays.length > 0 ? new Set(schedule.weekdays) : null;

  const base = new Date(nowMs);
  for (let dayOffset = 0; dayOffset <= 8; dayOffset++) {
    const candidate = new Date(
      Date.UTC(
        base.getUTCFullYear(),
        base.getUTCMonth(),
        base.getUTCDate() + dayOffset,
        targetHour,
        targetMinute,
        0,
        0,
      ),
    );
    if (candidate.getTime() <= nowMs) continue;
    if (allowedWeekdays && !allowedWeekdays.has(candidate.getUTCDay())) continue;
    return candidate.getTime();
  }
  return null;
}

export function buildScheduledTaskFromUpsert(input: {
  readonly payload: Record<string, unknown>;
  readonly existing: StoredScheduledTask | null;
  readonly nowMs: number;
  readonly createdByUserId?: string | null;
}): StoredScheduledTask {
  const { payload, existing, nowMs } = input;
  const nowIso = new Date(nowMs).toISOString();
  const id =
    (typeof payload.id === "string" && payload.id.trim()) ||
    existing?.id ||
    `task_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;

  const title =
    typeof payload.title === "string" && payload.title.trim()
      ? payload.title.trim()
      : existing?.title || "Scheduled task";
  const prompt =
    typeof payload.prompt === "string" && payload.prompt.trim()
      ? payload.prompt.trim()
      : existing?.prompt || "";
  const enabled =
    typeof payload.enabled === "boolean" ? payload.enabled : (existing?.enabled ?? true);
  const rawSchedule = (payload.schedule ??
    existing?.schedule ?? {
      type: "interval",
      everyMs: 3_600_000,
    }) as StoredScheduledTask["schedule"];

  const projectId =
    typeof payload.projectId === "string" && payload.projectId.trim()
      ? payload.projectId.trim()
      : existing?.projectId || "";

  let threadId: string | null = existing?.threadId ?? null;
  if (payload.unbindThread === true) {
    threadId = null;
  } else if (typeof payload.threadId === "string" && payload.threadId.trim()) {
    threadId = payload.threadId.trim();
  }

  const rawThreadMode = payload.threadMode;
  const threadMode: StoredScheduledTask["threadMode"] =
    rawThreadMode === "new_thread" ||
    rawThreadMode === "continue" ||
    rawThreadMode === "fresh_session"
      ? rawThreadMode
      : (existing?.threadMode ?? (threadId ? "continue" : "new_thread"));

  const nextRunMs = enabled ? computeNextRunAtMs(rawSchedule, nowMs) : null;
  if (rawSchedule.type === "webhook") {
    throw new Error("Webhook-triggered scheduled tasks are not yet supported in cloud mode.");
  }
  const webhook = undefined;

  return {
    id,
    title,
    prompt,
    enabled,
    schedule: rawSchedule,
    projectId,
    threadId,
    threadMode,
    workspaceStrategy:
      payload.workspaceStrategy && typeof payload.workspaceStrategy === "object"
        ? (payload.workspaceStrategy as Record<string, unknown>)
        : (existing?.workspaceStrategy ?? { type: "root" }),
    modelSelection:
      payload.modelSelection && typeof payload.modelSelection === "object"
        ? (payload.modelSelection as Record<string, unknown>)
        : (existing?.modelSelection ?? {}),
    runtimeMode:
      typeof payload.runtimeMode === "string"
        ? payload.runtimeMode
        : (existing?.runtimeMode ?? "auto"),
    interactionMode:
      typeof payload.interactionMode === "string"
        ? payload.interactionMode
        : (existing?.interactionMode ?? "default"),
    createdBy:
      payload.createdBy === "user" ||
      payload.createdBy === "agent" ||
      payload.createdBy === "system"
        ? payload.createdBy
        : (existing?.createdBy ?? "user"),
    ...(existing?.createdByUserId || input.createdByUserId
      ? { createdByUserId: existing?.createdByUserId ?? input.createdByUserId ?? null }
      : {}),
    creationSource:
      payload.creationSource === "web" ||
      payload.creationSource === "mobile" ||
      payload.creationSource === "mcp" ||
      payload.creationSource === "provider" ||
      payload.creationSource === "server"
        ? payload.creationSource
        : (existing?.creationSource ?? "web"),
    createdAt: existing?.createdAt ?? nowIso,
    updatedAt: nowIso,
    nextRunAt: nextRunMs ? new Date(nextRunMs).toISOString() : null,
    lastRunAt: existing?.lastRunAt ?? null,
    lastRunStatus: existing?.lastRunStatus ?? "never",
    lastRunError: existing?.lastRunError ?? null,
    runCount: existing?.runCount ?? 0,
    ...(webhook ? { webhook } : {}),
  };
}
