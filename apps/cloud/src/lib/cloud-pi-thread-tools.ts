import { defineTool, type Extension } from "./cloud-pi-tool.ts";
import {
  arr,
  bool,
  int,
  lit,
  map,
  nullable,
  obj,
  opt,
  str,
  union,
  unknown,
} from "@earendil-works/pi-schema";
import { ThreadId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2UserInputQuestion } from "@t3tools/contracts/orchestrationV2";
import { orchestratorMcpSavedThreadCopy } from "@t3tools/contracts/orchestratorMcp";
import type { ProviderUserInputAnswers } from "@t3tools/contracts/providerPolicy";
import type { DoSqlStorage } from "@t3tools/shared/doSqliteClient";
import { deriveStableUserQuestionId } from "@t3tools/shared/questionAnswers";
import * as Effect from "effect/Effect";
import { userProfileStub, type AppEnv } from "../env.ts";
import { isCloudMachineId, machineStub, readViewableThread } from "../http/machines.ts";
import { randomToken } from "./crypto.ts";
import { resolveCloudWorkstreamOrgCaller } from "./cloud-pi-workstream-tools.ts";
import type { makeDoServerCoreRuntime } from "../../../server/src/cloudflare/doRuntime.ts";
import {
  dispatchCloudDoCommand,
  emitCloudUserInputQuestion,
  updateCloudUserInputQuestion,
  type DoWsRpcContext,
} from "../../../server/src/cloudflare/doWsRpc.ts";
import * as ProjectStore from "../../../server/src/orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../../../server/src/orchestration-v2/ProjectionStore.ts";

export interface CloudPiThreadHost {
  readonly env: AppEnv;
  readonly sql: DoSqlStorage;
  readonly getMachineInfo: () => {
    readonly owner: string;
    readonly environmentId: string;
    readonly label: string;
    readonly machineId: string;
  } | null;
  readonly getActiveThreadId: (conversationId?: string) => string | null;
  readonly getWorkstreamOrgId?: (threadId: string) => string | null;
  readonly canMutate?: (conversationId?: string) => boolean;
  readonly getDefaultModelSelection?: () => { readonly instanceId: string; readonly model: string };
  readonly getServerRuntime: () => ReturnType<typeof makeDoServerCoreRuntime>;
  readonly getRpcContext: () => DoWsRpcContext | null;
  readonly scheduleAlarm: (atMs: number | null) => Promise<void>;
  readonly onScheduledTasksChanged?: () => void;
  readonly waitForUserInputAnswer?: (
    threadId: string,
    requestId: string,
  ) => Promise<ProviderUserInputAnswers | null>;
  readonly waitUntil?: (promise: Promise<unknown>) => void;
  readonly onToolStart?: (call: {
    readonly conversationId?: string;
    readonly name: string;
    readonly input: string;
  }) => void;
  readonly onToolEnd?: (call: {
    readonly conversationId?: string;
    readonly name: string;
    readonly input: string;
    readonly output: string;
    readonly isError?: boolean;
  }) => void;
}

export interface CloudScheduledTaskRow {
  readonly id: string;
  readonly title: string;
  readonly prompt: string;
  readonly thread_id: string | null;
  readonly thread_mode?: "new_thread" | "continue" | "fresh_session" | null;
  readonly last_thread_id?: string | null;
  readonly project_id?: string | null;
  readonly model_selection_json?: string | null;
  readonly runtime_mode?: string | null;
  readonly interaction_mode?: string | null;
  readonly gate_script?: string | null;
  readonly active_occurrence_key?: string | null;
  readonly active_occurrence_thread_id?: string | null;
  readonly schedule_kind: "cron" | "interval" | "once";
  readonly cron_expression: string | null;
  readonly interval_minutes: number | null;
  readonly run_at_ms?: number | null;
  readonly enabled: number;
  readonly next_run_at: number | null;
  readonly last_run_at: number | null;
  readonly last_run_status: string | null;
  readonly last_run_error: string | null;
  readonly run_count: number;
  readonly created_at: number;
  readonly updated_at: number;
}

interface CloudDelegatedTaskRow {
  readonly task_id: string;
  readonly parent_thread_id: string;
  readonly child_thread_id: string;
  readonly title: string;
  readonly prompt: string;
  readonly work_state: "working" | "result_available" | "failed" | "cancelled";
  readonly summary: string | null;
  readonly delivered: number;
  readonly created_at: number;
  readonly updated_at: number;
}

interface CloudThreadQuestionRow {
  readonly question_id: string;
  readonly from_machine_id?: string | null;
  readonly from_environment_id?: string | null;
  readonly from_thread_id: string;
  readonly to_thread_id: string;
  readonly to_environment_id: string;
  readonly question: string;
  readonly status: "pending" | "answered" | "dismissed";
  readonly answer: string | null;
  readonly created_at: number;
  readonly updated_at: number;
}

export interface CloudUserQuestionRow {
  readonly question_id: string;
  readonly thread_id: string;
  readonly questions_json: string;
  readonly status: "open" | "answered" | "assumed" | "kept_open";
  readonly answers_json: string | null;
  readonly reasoning: string | null;
  readonly created_at: number;
  readonly updated_at: number;
}

export const CLOUD_THREAD_TOOLS_MIGRATIONS = [
  {
    id: "007_cloud_machine_thread_tools",
    statements: [
      `CREATE TABLE IF NOT EXISTS d7_cloud_do_thread_questions (
        question_id TEXT PRIMARY KEY,
        from_thread_id TEXT NOT NULL,
        to_thread_id TEXT NOT NULL,
        to_environment_id TEXT NOT NULL,
        question TEXT NOT NULL,
        status TEXT NOT NULL,
        answer TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS d7_cloud_do_user_questions (
        question_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        questions_json TEXT NOT NULL,
        status TEXT NOT NULL,
        answers_json TEXT,
        reasoning TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS d7_cloud_do_delegated_tasks (
        task_id TEXT PRIMARY KEY,
        parent_thread_id TEXT NOT NULL,
        child_thread_id TEXT NOT NULL,
        title TEXT NOT NULL,
        prompt TEXT NOT NULL,
        work_state TEXT NOT NULL,
        summary TEXT,
        delivered INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS d7_cloud_do_scheduled_tasks (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        prompt TEXT NOT NULL,
        thread_id TEXT,
        schedule_kind TEXT NOT NULL,
        cron_expression TEXT,
        interval_minutes INTEGER,
        enabled INTEGER NOT NULL DEFAULT 1,
        next_run_at INTEGER,
        last_run_at INTEGER,
        last_run_status TEXT,
        last_run_error TEXT,
        run_count INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
    ],
  },
  {
    id: "008_cloud_machine_thread_tools_v2",
    statements: [
      `ALTER TABLE d7_cloud_do_scheduled_tasks ADD COLUMN run_at_ms INTEGER`,
      `ALTER TABLE d7_cloud_do_thread_questions ADD COLUMN from_machine_id TEXT`,
      `ALTER TABLE d7_cloud_do_thread_questions ADD COLUMN from_environment_id TEXT`,
    ],
  },
  {
    id: "010_cloud_machine_thread_tools_v3",
    statements: [
      `ALTER TABLE d7_cloud_do_scheduled_tasks ADD COLUMN thread_mode TEXT NOT NULL DEFAULT 'new_thread'`,
      `ALTER TABLE d7_cloud_do_scheduled_tasks ADD COLUMN last_thread_id TEXT`,
      `UPDATE d7_cloud_do_scheduled_tasks SET thread_mode = 'continue' WHERE thread_id IS NOT NULL`,
    ],
  },
  {
    id: "012_cloud_machine_scheduled_task_options",
    statements: [
      `ALTER TABLE d7_cloud_do_scheduled_tasks ADD COLUMN project_id TEXT`,
      `ALTER TABLE d7_cloud_do_scheduled_tasks ADD COLUMN model_selection_json TEXT`,
      `ALTER TABLE d7_cloud_do_scheduled_tasks ADD COLUMN runtime_mode TEXT NOT NULL DEFAULT 'full-access'`,
      `ALTER TABLE d7_cloud_do_scheduled_tasks ADD COLUMN interaction_mode TEXT NOT NULL DEFAULT 'default'`,
      `ALTER TABLE d7_cloud_do_scheduled_tasks ADD COLUMN gate_script TEXT`,
      `ALTER TABLE d7_cloud_do_scheduled_tasks ADD COLUMN active_occurrence_key TEXT`,
      `ALTER TABLE d7_cloud_do_scheduled_tasks ADD COLUMN active_occurrence_thread_id TEXT`,
      `ALTER TABLE d7_cloud_do_user_questions ADD COLUMN delivered INTEGER NOT NULL DEFAULT 1`,
    ],
  },
  {
    id: "013_cloud_machine_question_live_run",
    statements: [`ALTER TABLE d7_cloud_do_user_questions ADD COLUMN live_run_id TEXT`],
  },
] as const;

function parseCronField(field: string, min: number, max: number): Set<number> | null {
  const out = new Set<number>();
  for (const part of field.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) return null;
    const [rangePart, stepPart] = trimmed.split("/");
    const step = stepPart !== undefined ? Number.parseInt(stepPart, 10) : 1;
    if (!Number.isInteger(step) || step <= 0) return null;
    if (rangePart === "*") {
      for (let v = min; v <= max; v += step) out.add(v);
      continue;
    }
    const dash = rangePart!.indexOf("-");
    if (dash >= 0) {
      const start = Number.parseInt(rangePart!.slice(0, dash), 10);
      const end = Number.parseInt(rangePart!.slice(dash + 1), 10);
      if (
        !Number.isInteger(start) ||
        !Number.isInteger(end) ||
        start < min ||
        end > max ||
        start > end
      ) {
        return null;
      }
      for (let v = start; v <= end; v += step) out.add(v);
      continue;
    }
    const value = Number.parseInt(rangePart!, 10);
    if (!Number.isInteger(value) || value < min || value > max) return null;
    out.add(value);
  }
  return out.size > 0 ? out : null;
}

/** Computes the next UTC epoch ms matching a standard 5-field cron expression after `afterMs`. */
export function computeNextCronRunAt(expr: string, afterMs: number): number | null {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) return null;
  const minutes = parseCronField(fields[0]!, 0, 59);
  const hours = parseCronField(fields[1]!, 0, 23);
  const daysOfMonth = parseCronField(fields[2]!, 1, 31);
  const months = parseCronField(fields[3]!, 1, 12);
  const daysOfWeek = parseCronField(fields[4]!, 0, 7);
  if (!minutes || !hours || !daysOfMonth || !months || !daysOfWeek) return null;
  if (daysOfWeek.has(7)) daysOfWeek.add(0);

  const cursor = new Date(Math.floor(afterMs / 60_000) * 60_000 + 60_000);
  const maxMs = afterMs + 366 * 24 * 60 * 60_000;
  while (cursor.getTime() <= maxMs) {
    if (!months.has(cursor.getUTCMonth() + 1)) {
      cursor.setUTCMonth(cursor.getUTCMonth() + 1, 1);
      cursor.setUTCHours(0, 0, 0, 0);
      continue;
    }
    if (!daysOfMonth.has(cursor.getUTCDate()) || !daysOfWeek.has(cursor.getUTCDay())) {
      cursor.setUTCDate(cursor.getUTCDate() + 1);
      cursor.setUTCHours(0, 0, 0, 0);
      continue;
    }
    if (!hours.has(cursor.getUTCHours())) {
      cursor.setUTCHours(cursor.getUTCHours() + 1, 0, 0, 0);
      continue;
    }
    if (!minutes.has(cursor.getUTCMinutes())) {
      cursor.setUTCMinutes(cursor.getUTCMinutes() + 1, 0, 0);
      continue;
    }
    return cursor.getTime();
  }
  return null;
}

export function listCloudScheduledTasks(sql: DoSqlStorage): Array<CloudScheduledTaskRow> {
  return sql
    .exec("SELECT * FROM d7_cloud_do_scheduled_tasks ORDER BY created_at DESC")
    .toArray() as unknown as Array<CloudScheduledTaskRow>;
}

function cronToContractSchedule(expr: string | null):
  | {
      readonly type: "fixed_time";
      readonly timeOfDay: string;
      readonly weekdays?: ReadonlyArray<number>;
    }
  | { readonly type: "interval"; readonly everyMs: number }
  | null {
  const fields = (expr ?? "").trim().split(/\s+/);
  if (fields.length !== 5) return null;
  const [fMin, fHour, fDom, fMon, fDow] = fields as [string, string, string, string, string];
  if (fDom !== "*" || fMon !== "*") return null;

  if (fHour === "*" && fDow === "*") {
    if (fMin === "*") {
      return { type: "interval", everyMs: 60_000 };
    }
    const stepMatch = /^\*\/(\d+)$/.exec(fMin);
    if (stepMatch?.[1]) {
      const step = Number.parseInt(stepMatch[1], 10);
      if (Number.isInteger(step) && step >= 1 && step <= 59 && 60 % step === 0) {
        return { type: "interval", everyMs: step * 60_000 };
      }
    }
    return null;
  }

  if (fMin === "0" && fDow === "*") {
    const hourStepMatch = /^\*\/(\d+)$/.exec(fHour);
    if (hourStepMatch?.[1]) {
      const step = Number.parseInt(hourStepMatch[1], 10);
      if (Number.isInteger(step) && step >= 1 && step <= 23 && 24 % step === 0) {
        return { type: "interval", everyMs: step * 3_600_000 };
      }
      return null;
    }
  }

  if (/^\d+$/.test(fMin) && /^\d+$/.test(fHour)) {
    const min = Number.parseInt(fMin, 10);
    const hour = Number.parseInt(fHour, 10);
    if (min >= 0 && min <= 59 && hour >= 0 && hour <= 23) {
      const timeOfDay = `${String(hour).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
      if (fDow === "*") {
        return { type: "fixed_time", timeOfDay };
      }
      const dow = parseCronField(fDow, 0, 7);
      if (dow) {
        if (dow.has(7)) {
          dow.delete(7);
          dow.add(0);
        }
        return { type: "fixed_time", timeOfDay, weekdays: [...dow].toSorted((a, b) => a - b) };
      }
    }
  }
  return null;
}

/** Projects a `d7_cloud_do_scheduled_tasks` row into a schema-valid `ScheduledTask` wire record. */
export function toContractScheduledTask(
  row: CloudScheduledTaskRow,
  options: {
    readonly defaultProjectId: string;
    readonly defaultModelSelection: { readonly instanceId: string; readonly model: string };
  },
): Record<string, unknown> {
  const schedule =
    row.schedule_kind === "interval"
      ? { type: "interval", everyMs: Math.max(1, row.interval_minutes ?? 60) * 60_000 }
      : row.schedule_kind === "once"
        ? {
            type: "once",
            runAt: new Date(row.run_at_ms ?? row.next_run_at ?? row.created_at).toISOString(),
          }
        : (cronToContractSchedule(row.cron_expression) ?? { type: "interval", everyMs: 3_600_000 });
  const lastRunStatus =
    row.last_run_status === "started" || row.last_run_status === "succeeded"
      ? "succeeded"
      : row.last_run_status === "failed"
        ? "failed"
        : row.last_run_status === "running"
          ? "running"
          : "never";
  const threadMode =
    row.thread_mode === "continue" ||
    row.thread_mode === "fresh_session" ||
    row.thread_mode === "new_thread"
      ? row.thread_mode
      : row.thread_id
        ? "continue"
        : "new_thread";
  let modelSelection = options.defaultModelSelection;
  if (row.model_selection_json) {
    try {
      const parsed = JSON.parse(row.model_selection_json) as {
        instanceId?: string;
        model?: string;
      };
      if (parsed.instanceId && parsed.model) {
        modelSelection = { instanceId: parsed.instanceId, model: parsed.model };
      }
    } catch {
      // Fall back to default model selection.
    }
  }
  const runtimeMode =
    row.runtime_mode === "full-access" ||
    row.runtime_mode === "auto" ||
    row.runtime_mode === "auto-accept-edits" ||
    row.runtime_mode === "approval-required"
      ? row.runtime_mode
      : "full-access";
  const interactionMode = row.interaction_mode === "plan" ? "plan" : "default";
  return {
    id: row.id,
    title: row.title.trim() || "Scheduled Task",
    prompt: row.prompt.trim() || "Run scheduled task",
    enabled: row.enabled === 1,
    schedule,
    projectId: row.project_id?.trim() || options.defaultProjectId,
    threadId: threadMode === "new_thread" ? null : row.thread_id,
    threadMode,
    sendMode: "queue",
    workspaceStrategy: { type: "root" },
    modelSelection,
    runtimeMode,
    interactionMode,
    ...(row.gate_script?.trim() ? { gateScript: row.gate_script.trim() } : {}),
    createdBy: "agent",
    creationSource: "mcp",
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
    nextRunAt: row.next_run_at ? new Date(row.next_run_at).toISOString() : null,
    lastRunAt: row.last_run_at ? new Date(row.last_run_at).toISOString() : null,
    lastRunStatus,
    lastRunError: row.last_run_error,
    runCount: Math.max(0, row.run_count),
  };
}

export function nextCloudScheduledTaskWake(sql: DoSqlStorage): number | null {
  const rows = sql
    .exec(
      "SELECT MIN(next_run_at) AS next_at FROM d7_cloud_do_scheduled_tasks WHERE enabled = 1 AND next_run_at IS NOT NULL",
    )
    .toArray() as unknown as Array<{ next_at: number | null }>;
  const val = rows[0]?.next_at;
  return typeof val === "number" && Number.isFinite(val) ? val : null;
}

function computeScheduledTaskNextRun(
  task: Pick<
    CloudScheduledTaskRow,
    "schedule_kind" | "cron_expression" | "interval_minutes" | "run_at_ms"
  >,
  nowMs: number,
  forFailure = false,
): { readonly enabled: number; readonly nextRunAt: number | null } {
  if (task.schedule_kind === "cron" && task.cron_expression) {
    const next = computeNextCronRunAt(task.cron_expression, nowMs);
    return { enabled: 1, nextRunAt: next ?? nowMs + 60_000 };
  }
  if (task.schedule_kind === "interval") {
    const mins = Math.max(1, task.interval_minutes ?? 1);
    return { enabled: 1, nextRunAt: nowMs + mins * 60_000 };
  }
  if (forFailure) {
    return { enabled: 0, nextRunAt: null };
  }
  const target = task.run_at_ms ?? nowMs + 1_000;
  return { enabled: 1, nextRunAt: Math.max(target, nowMs + 1_000) };
}

async function ensureDefaultProjectId(
  runtime: ReturnType<typeof makeDoServerCoreRuntime>,
  rpcCtx: DoWsRpcContext,
): Promise<string> {
  const existing = await runtime.runPromise(
    Effect.gen(function* () {
      const store = yield* ProjectStore.ProjectStoreV2;
      const all = yield* store.list();
      return all[0]?.projectId ?? null;
    }),
  );
  if (existing) return existing;
  const projectId = "proj-cloud-workspace";
  await dispatchCloudDoCommand(rpcCtx, {
    type: "project.create",
    commandId: `cmd-proj-${crypto.randomUUID().slice(0, 12)}`,
    projectId,
    title: "Cloud Workspace",
    workspaceRoot: "/home/agent/workspace",
  });
  return projectId;
}

async function triggerCloudScheduledTask(
  sql: DoSqlStorage,
  runtime: ReturnType<typeof makeDoServerCoreRuntime>,
  rpcCtx: DoWsRpcContext,
  task: CloudScheduledTaskRow,
  nowMs: number,
  occurrenceKeyOverride?: string,
): Promise<{ readonly threadId: string; readonly nextRunAt: number | null }> {
  const occKey = occurrenceKeyOverride ?? `${task.id}:${task.next_run_at ?? nowMs}`;

  if (task.gate_script?.trim()) {
    if (!rpcCtx.getVm) {
      throw new Error("Scheduled task gateScript requires an attached Linux guest.");
    }
    const vm = await rpcCtx.getVm();
    const gateRes = await vm.exec("/bin/bash", ["-c", task.gate_script.trim()], {
      cwd: "/home/agent/workspace",
      timeout: 25_000,
    });
    if ((gateRes.exitCode ?? 1) !== 0) {
      let nextRunAt: number | null = null;
      let enabled = task.enabled;
      if (task.enabled === 1) {
        if (task.schedule_kind === "cron" && task.cron_expression) {
          nextRunAt = computeNextCronRunAt(task.cron_expression, nowMs);
        } else if (task.schedule_kind === "interval" && task.interval_minutes) {
          nextRunAt = nowMs + Math.max(1, task.interval_minutes) * 60_000;
        } else if (task.schedule_kind === "once") {
          enabled = 0;
          nextRunAt = null;
        }
      }
      sql.exec(
        `UPDATE d7_cloud_do_scheduled_tasks
         SET active_occurrence_key = NULL, active_occurrence_thread_id = NULL, enabled = ?, next_run_at = ?, last_run_at = ?, last_run_status = 'succeeded', last_run_error = NULL, updated_at = ?
         WHERE id = ?`,
        enabled,
        nextRunAt,
        nowMs,
        nowMs,
        task.id,
      );
      return { threadId: task.thread_id ?? task.last_thread_id ?? "", nextRunAt };
    }
  }

  const projectId = task.project_id?.trim() || (await ensureDefaultProjectId(runtime, rpcCtx));
  let modelSelection = rpcCtx.getDefaultModelSelection?.();
  if (task.model_selection_json) {
    try {
      const parsed = JSON.parse(task.model_selection_json) as {
        instanceId?: string;
        model?: string;
      };
      if (parsed.instanceId && parsed.model) {
        modelSelection = { instanceId: parsed.instanceId, model: parsed.model };
      }
    } catch {
      // Fall back to default model selection.
    }
  }
  const runtimeMode = task.runtime_mode?.trim() || "full-access";
  const interactionMode = task.interaction_mode === "plan" ? "plan" : "default";
  const threadMode =
    task.thread_mode === "continue" ||
    task.thread_mode === "fresh_session" ||
    task.thread_mode === "new_thread"
      ? task.thread_mode
      : task.thread_id
        ? "continue"
        : "new_thread";

  // Persist stable occurrence target before dispatch so alarm retries reuse the exact thread & receipt.
  let threadId =
    task.active_occurrence_key === occKey && task.active_occurrence_thread_id
      ? task.active_occurrence_thread_id
      : threadMode === "new_thread"
        ? null
        : task.thread_id;
  const needsCreate = !threadId || task.active_occurrence_key === occKey;
  if (!threadId) {
    threadId = `sched-${crypto.randomUUID().slice(0, 12)}`;
  }
  if (task.active_occurrence_key !== occKey || task.active_occurrence_thread_id !== threadId) {
    sql.exec(
      "UPDATE d7_cloud_do_scheduled_tasks SET active_occurrence_key = ?, active_occurrence_thread_id = ? WHERE id = ?",
      occKey,
      threadId,
      task.id,
    );
  }
  if (needsCreate && (threadMode === "new_thread" || !task.thread_id)) {
    await dispatchCloudDoCommand(rpcCtx, {
      type: "thread.create",
      commandId: `cmd-sched-create-${occKey}`,
      threadId,
      projectId,
      title: task.title,
      ...(modelSelection ? { modelSelection } : {}),
      runtimeMode,
      interactionMode,
    });
  }
  await dispatchCloudDoCommand(rpcCtx, {
    type: "message.dispatch",
    commandId: `cmd-sched-msg-${occKey}`,
    threadId,
    text: task.prompt,
    ...(modelSelection ? { modelSelection } : {}),
    runtimeMode,
    interactionMode,
  });

  let nextRunAt: number | null = null;
  let enabled = task.enabled;
  if (task.enabled === 1) {
    if (task.schedule_kind === "cron" && task.cron_expression) {
      nextRunAt = computeNextCronRunAt(task.cron_expression, nowMs);
    } else if (task.schedule_kind === "interval" && task.interval_minutes) {
      nextRunAt = nowMs + Math.max(1, task.interval_minutes) * 60_000;
    } else if (task.schedule_kind === "once") {
      enabled = 0;
      nextRunAt = null;
    }
  }
  const storedThreadId = threadMode === "new_thread" ? null : threadId;
  sql.exec(
    `UPDATE d7_cloud_do_scheduled_tasks
     SET thread_id = ?, last_thread_id = ?, active_occurrence_key = NULL, active_occurrence_thread_id = NULL, enabled = ?, next_run_at = ?, last_run_at = ?, last_run_status = 'succeeded', last_run_error = NULL, run_count = run_count + 1, updated_at = ?
     WHERE id = ?`,
    storedThreadId,
    threadId,
    enabled,
    nextRunAt,
    nowMs,
    nowMs,
    task.id,
  );
  return { threadId, nextRunAt };
}

export interface CloudScheduledTaskRpcDeps {
  readonly sql: DoSqlStorage;
  readonly getServerRuntime: () => ReturnType<typeof makeDoServerCoreRuntime>;
  readonly getRpcContext: () => DoWsRpcContext;
  readonly defaultProjectId: string;
  readonly getDefaultModelSelection: () => { readonly instanceId: string; readonly model: string };
  readonly hasVm?: () => boolean;
  readonly scheduleAlarm: (atMs: number | null) => Promise<void>;
  readonly onScheduledTasksChanged?: () => void;
}

function readCloudScheduledTaskRow(sql: DoSqlStorage, id: string): CloudScheduledTaskRow | null {
  return (
    (
      sql
        .exec("SELECT * FROM d7_cloud_do_scheduled_tasks WHERE id = ?", id)
        .toArray() as unknown as Array<CloudScheduledTaskRow>
    )[0] ?? null
  );
}

/** Shared RPC handler for `scheduledTasks.upsert` (contract `ScheduledTaskUpsertInput`). */
export async function upsertCloudScheduledTaskRpc(
  deps: CloudScheduledTaskRpcDeps,
  payload: Record<string, unknown>,
): Promise<{ readonly task: Record<string, unknown> }> {
  const now = Date.now();
  const rawId = typeof payload.id === "string" && payload.id.trim() ? payload.id.trim() : null;
  const existing = rawId ? readCloudScheduledTaskRow(deps.sql, rawId) : null;
  if (payload.requireExisting === true && !existing) {
    throw new Error(`Scheduled task ${rawId ?? "(missing id)"} not found.`);
  }
  const id = existing?.id ?? rawId ?? `schedtask-${crypto.randomUUID().slice(0, 12)}`;
  const prompt = typeof payload.prompt === "string" ? payload.prompt.trim() : "";
  if (!prompt) throw new Error("Scheduled task prompt is required.");
  const title =
    typeof payload.title === "string" && payload.title.trim()
      ? payload.title.trim()
      : existing?.title || prompt.slice(0, 64);
  const enabled = payload.enabled === false ? 0 : 1;

  const schedule = payload.schedule as Record<string, unknown> | undefined;
  let scheduleKind: "cron" | "interval" | "once";
  let cronExpression: string | null = null;
  let intervalMinutes: number | null = null;
  let runAtMs: number | null = null;
  let nextRunAt: number | null = null;

  if (schedule?.type === "interval") {
    const everyMs = Number(schedule.everyMs);
    if (!Number.isFinite(everyMs) || everyMs < 60_000) {
      throw new Error("Interval schedule requires everyMs >= 60000.");
    }
    scheduleKind = "interval";
    intervalMinutes = Math.max(1, Math.round(everyMs / 60_000));
    nextRunAt = enabled ? now + intervalMinutes * 60_000 : null;
  } else if (schedule?.type === "fixed_time") {
    const timeOfDay = typeof schedule.timeOfDay === "string" ? schedule.timeOfDay.trim() : "";
    const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(timeOfDay);
    if (!match) throw new Error(`Invalid fixed_time timeOfDay: ${timeOfDay}`);
    const hour = Number.parseInt(match[1]!, 10);
    const min = Number.parseInt(match[2]!, 10);
    const weekdays = Array.isArray(schedule.weekdays)
      ? schedule.weekdays.filter((d): d is number => Number.isInteger(d) && d >= 0 && d <= 6)
      : [];
    const dowField = weekdays.length > 0 ? weekdays.join(",") : "*";
    cronExpression = `${min} ${hour} * * ${dowField}`;
    const next = computeNextCronRunAt(cronExpression, now);
    if (next === null) throw new Error(`Invalid fixed_time schedule: ${cronExpression}`);
    scheduleKind = "cron";
    nextRunAt = enabled ? next : null;
  } else if (schedule?.type === "once") {
    const runAt = typeof schedule.runAt === "string" ? Date.parse(schedule.runAt) : Number.NaN;
    if (!Number.isFinite(runAt)) throw new Error("Invalid once schedule runAt timestamp.");
    scheduleKind = "once";
    runAtMs = runAt;
    nextRunAt = enabled ? Math.max(runAt, now + 1_000) : null;
  } else if (schedule?.type === "webhook") {
    throw new Error("Webhook scheduled tasks are not supported on CloudMachineDO.");
  } else {
    throw new Error("Unsupported scheduled task schedule.");
  }

  const rawThreadId =
    payload.unbindThread === true
      ? null
      : typeof payload.threadId === "string" && payload.threadId.trim()
        ? payload.threadId.trim()
        : (existing?.thread_id ?? null);
  const rawThreadMode =
    payload.threadMode === "new_thread" ||
    payload.threadMode === "continue" ||
    payload.threadMode === "fresh_session"
      ? payload.threadMode
      : rawThreadId
        ? "continue"
        : (existing?.thread_mode ?? "new_thread");
  const threadId = rawThreadMode === "new_thread" ? null : rawThreadId;

  const runtimeMode =
    typeof payload.runtimeMode === "string"
      ? payload.runtimeMode
      : (existing?.runtime_mode ?? "full-access");
  if (runtimeMode !== "full-access") {
    throw new Error(
      `Unsupported runtimeMode "${runtimeMode}" on CloudMachineDO (only "full-access" is supported; use interactionMode "plan" for read-only runs).`,
    );
  }
  const interactionMode =
    payload.interactionMode === "plan" || payload.interactionMode === "default"
      ? payload.interactionMode
      : (existing?.interaction_mode ?? "default");

  const projectId =
    typeof payload.projectId === "string" && payload.projectId.trim()
      ? payload.projectId.trim()
      : (existing?.project_id ?? deps.defaultProjectId);

  let modelSelectionJson = existing?.model_selection_json ?? null;
  if (payload.modelSelection && typeof payload.modelSelection === "object") {
    const rawSel = payload.modelSelection as { instanceId?: unknown; model?: unknown };
    if (typeof rawSel.instanceId === "string" && typeof rawSel.model === "string") {
      modelSelectionJson = JSON.stringify({
        instanceId: rawSel.instanceId,
        model: rawSel.model,
      });
    }
  }

  let gateScript: string | null = existing?.gate_script ?? null;
  if (payload.gateScript === null) {
    gateScript = null;
  } else if (typeof payload.gateScript === "string") {
    const trimmedGate = payload.gateScript.trim();
    if (trimmedGate) {
      if (deps.hasVm && !deps.hasVm()) {
        throw new Error(
          "Scheduled task gateScript is not supported on CloudMachineDO without an attached Linux guest.",
        );
      }
      gateScript = trimmedGate;
    } else {
      gateScript = null;
    }
  }

  if (existing) {
    deps.sql.exec(
      `UPDATE d7_cloud_do_scheduled_tasks
       SET title = ?, prompt = ?, thread_id = ?, thread_mode = ?, project_id = ?, model_selection_json = ?, runtime_mode = ?, interaction_mode = ?, gate_script = ?, schedule_kind = ?, cron_expression = ?, interval_minutes = ?, run_at_ms = ?, enabled = ?, next_run_at = ?, updated_at = ?
       WHERE id = ?`,
      title,
      prompt,
      threadId,
      rawThreadMode,
      projectId,
      modelSelectionJson,
      runtimeMode,
      interactionMode,
      gateScript,
      scheduleKind,
      cronExpression,
      intervalMinutes,
      runAtMs,
      enabled,
      nextRunAt,
      now,
      id,
    );
  } else {
    deps.sql.exec(
      `INSERT INTO d7_cloud_do_scheduled_tasks
       (id, title, prompt, thread_id, thread_mode, last_thread_id, project_id, model_selection_json, runtime_mode, interaction_mode, gate_script, active_occurrence_key, active_occurrence_thread_id, schedule_kind, cron_expression, interval_minutes, run_at_ms, enabled, next_run_at, last_run_at, last_run_status, last_run_error, run_count, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, 0, ?, ?)`,
      id,
      title,
      prompt,
      threadId,
      rawThreadMode,
      projectId,
      modelSelectionJson,
      runtimeMode,
      interactionMode,
      gateScript,
      scheduleKind,
      cronExpression,
      intervalMinutes,
      runAtMs,
      enabled,
      nextRunAt,
      now,
      now,
    );
  }

  await deps.scheduleAlarm(nextCloudScheduledTaskWake(deps.sql));
  deps.onScheduledTasksChanged?.();
  const saved = readCloudScheduledTaskRow(deps.sql, id)!;
  return {
    task: toContractScheduledTask(saved, {
      defaultProjectId: deps.defaultProjectId,
      defaultModelSelection: deps.getDefaultModelSelection(),
    }),
  };
}

/** Shared RPC handler for `scheduledTasks.setEnabled`. */
export async function setCloudScheduledTaskEnabledRpc(
  deps: CloudScheduledTaskRpcDeps,
  payload: Record<string, unknown>,
): Promise<{ readonly task: Record<string, unknown> }> {
  const id = typeof payload.id === "string" ? payload.id.trim() : "";
  const existing = id ? readCloudScheduledTaskRow(deps.sql, id) : null;
  if (!existing) throw new Error(`Scheduled task ${id || "(missing id)"} not found.`);
  const enabled = payload.enabled === true ? 1 : 0;
  const now = Date.now();
  const nextRunAt = enabled === 1 ? computeScheduledTaskNextRun(existing, now).nextRunAt : null;
  deps.sql.exec(
    "UPDATE d7_cloud_do_scheduled_tasks SET enabled = ?, next_run_at = ?, updated_at = ? WHERE id = ?",
    enabled,
    nextRunAt,
    now,
    id,
  );
  await deps.scheduleAlarm(nextCloudScheduledTaskWake(deps.sql));
  deps.onScheduledTasksChanged?.();
  const saved = readCloudScheduledTaskRow(deps.sql, id)!;
  return {
    task: toContractScheduledTask(saved, {
      defaultProjectId: deps.defaultProjectId,
      defaultModelSelection: deps.getDefaultModelSelection(),
    }),
  };
}

/** Shared RPC handler for `scheduledTasks.delete`. */
export async function deleteCloudScheduledTaskRpc(
  deps: CloudScheduledTaskRpcDeps,
  payload: Record<string, unknown>,
): Promise<{ readonly id: string }> {
  const id = typeof payload.id === "string" ? payload.id.trim() : "";
  if (!id) throw new Error("Scheduled task id is required.");
  deps.sql.exec("DELETE FROM d7_cloud_do_scheduled_tasks WHERE id = ?", id);
  await deps.scheduleAlarm(nextCloudScheduledTaskWake(deps.sql));
  deps.onScheduledTasksChanged?.();
  return { id };
}

/** Shared RPC handler for `scheduledTasks.runNow`. */
export async function runCloudScheduledTaskNowRpc(
  deps: CloudScheduledTaskRpcDeps,
  payload: Record<string, unknown>,
): Promise<{ readonly task: Record<string, unknown> }> {
  const id = typeof payload.id === "string" ? payload.id.trim() : "";
  const task = id ? readCloudScheduledTaskRow(deps.sql, id) : null;
  if (!task) throw new Error(`Scheduled task ${id || "(missing id)"} not found.`);
  const now = Date.now();
  await triggerCloudScheduledTask(
    deps.sql,
    deps.getServerRuntime(),
    deps.getRpcContext(),
    task,
    now,
    `${task.id}:manual:${now}`,
  );
  await deps.scheduleAlarm(nextCloudScheduledTaskWake(deps.sql));
  deps.onScheduledTasksChanged?.();
  const saved = readCloudScheduledTaskRow(deps.sql, id)!;
  return {
    task: toContractScheduledTask(saved, {
      defaultProjectId: deps.defaultProjectId,
      defaultModelSelection: deps.getDefaultModelSelection(),
    }),
  };
}

/** Runs all due enabled scheduled tasks and returns the next wake timestamp (if any). */
export async function runDueCloudScheduledTasks(input: {
  readonly sql: DoSqlStorage;
  readonly runtime: ReturnType<typeof makeDoServerCoreRuntime>;
  readonly rpcCtx: DoWsRpcContext;
  readonly nowMs?: number;
  readonly onScheduledTasksChanged?: () => void;
}): Promise<number | null> {
  const now = input.nowMs ?? Date.now();
  const due = input.sql
    .exec(
      "SELECT * FROM d7_cloud_do_scheduled_tasks WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY next_run_at ASC",
      now,
    )
    .toArray() as unknown as Array<CloudScheduledTaskRow>;
  for (const task of due) {
    try {
      await triggerCloudScheduledTask(input.sql, input.runtime, input.rpcCtx, task, now);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const next = computeScheduledTaskNextRun(task, now, true);
      input.sql.exec(
        "UPDATE d7_cloud_do_scheduled_tasks SET enabled = ?, next_run_at = ?, last_run_at = ?, last_run_status = 'failed', last_run_error = ?, updated_at = ? WHERE id = ?",
        next.enabled,
        next.nextRunAt,
        now,
        msg,
        now,
        task.id,
      );
    }
  }
  if (due.length > 0) {
    input.onScheduledTasksChanged?.();
  }
  return nextCloudScheduledTaskWake(input.sql);
}

const MAX_RESULT_CHARS = 24_000;
const MAX_MESSAGE_CHARS = 8_000;
/** Leaves room in a result for the thread's own fields and the indentation of its messages. */
const MAX_MESSAGE_PAGE_CHARS = 18_000;

function formatJson(value: unknown): string {
  const text = JSON.stringify(value, null, 2);
  if (text.length <= MAX_RESULT_CHARS) return text;
  return `${text.slice(0, MAX_RESULT_CHARS)}\n... [truncated ${text.length - MAX_RESULT_CHARS} chars]`;
}

/**
 * The newest messages before `beforePosition`, oldest first, that fit a tool result uncut.
 * `earlierPosition` is the `beforePosition` of the page before this one.
 */
function messagePage(
  messages: ReadonlyArray<{
    readonly id: string;
    readonly role: string;
    readonly text: string;
    readonly createdAt: string | number;
  }>,
  limit: number,
  beforePosition = messages.length,
) {
  const end = Math.min(beforePosition, messages.length);
  const page = [];
  let size = 0;
  let start = end;
  for (; start > 0 && page.length < limit; start -= 1) {
    const { id, role, text, createdAt } = messages[start - 1]!;
    const message = {
      id,
      role,
      text: text.slice(0, MAX_MESSAGE_CHARS),
      ...(text.length > MAX_MESSAGE_CHARS ? { textTruncated: true } : {}),
      createdAt,
    };
    size += JSON.stringify(message, null, 2).length;
    if (size > MAX_MESSAGE_PAGE_CHARS && page.length > 0) break;
    page.unshift(message);
  }
  return { ...(start > 0 ? { earlierPosition: start } : {}), messages: page };
}

async function listOwnerMachines(env: AppEnv, owner: string) {
  const rows = await userProfileStub(env, owner)
    .machineList()
    .catch(() => []);
  const described = await Promise.all(
    rows.map(async (row) => {
      const stub = machineStub(env, row.id);
      const desc = await Promise.resolve(stub.describe(owner)).catch(() => null);
      if (!desc?.environmentId) return null;
      return {
        machineId: row.id,
        environmentId: desc.environmentId,
        label: desc.label ?? desc.environmentId,
        online: Boolean(desc.online),
        isCloud: isCloudMachineId(row.id),
      };
    }),
  );
  return described.filter((item): item is NonNullable<typeof item> => item !== null);
}

/** Registers cross-thread, user-question, subagent delegation, and DO-alarm cron tools on CloudMachineDO. */
export function createCloudPiThreadExtension(host: CloudPiThreadHost): Extension {
  const requireMachine = () => {
    const info = host.getMachineInfo();
    if (!info) throw new Error("Cloud environment is not enrolled with a Dockyard 7 account.");
    return info;
  };

  const requireRpcContext = () => {
    const rpcCtx = host.getRpcContext();
    if (!rpcCtx) throw new Error("Cloud environment RPC context is unavailable.");
    return rpcCtx;
  };

  const runTool = async <T>(
    name: string,
    args: unknown,
    fn: (conversationId?: string) => Promise<T>,
    options?: { readonly conversationId?: string | number; readonly mutating?: boolean },
  ) => {
    const inputSummary = JSON.stringify(args);
    const conversationId =
      options?.conversationId !== undefined ? String(options.conversationId) : undefined;
    if (options?.mutating && host.canMutate && !host.canMutate(conversationId)) {
      return {
        output: [
          {
            type: "text" as const,
            text: "Error: Mutating tools are disabled in plan / read-only mode.",
          },
        ],
        isError: true,
      };
    }
    host.onToolStart?.({
      ...(conversationId ? { conversationId } : {}),
      name,
      input: inputSummary,
    });
    try {
      const result = await fn(conversationId);
      const text = formatJson(result);
      host.onToolEnd?.({
        ...(conversationId ? { conversationId } : {}),
        name,
        input: inputSummary,
        output: text,
        isError: false,
      });
      return { output: [{ type: "text" as const, text }] };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      host.onToolEnd?.({
        ...(conversationId ? { conversationId } : {}),
        name,
        input: inputSummary,
        output: message,
        isError: true,
      });
      return { output: [{ type: "text" as const, text: `Error: ${message}` }], isError: true };
    }
  };

  const environmentLinks = defineTool({
    name: "t3_environment_links",
    description:
      "List linked machines/environments on the user's Dockyard 7 account, including this cloud environment and desktop machines.",
    replay: "safe",
    parameters: obj({}),
    execute: (args, api) =>
      runTool(
        "t3_environment_links",
        args,
        async () => {
          const info = requireMachine();
          const environments = await listOwnerMachines(host.env, info.owner);
          return {
            currentEnvironmentId: info.environmentId,
            environments,
          };
        },
        { conversationId: api?.conversationId },
      ),
  });

  const threadList = defineTool({
    name: "t3_thread_list",
    description:
      "List threads in this cloud environment or on a linked machine (`environmentId`), newest first.",
    replay: "safe",
    parameters: obj({
      environmentId: opt(
        str({ description: "Target environment ID (defaults to this cloud DO)." }),
      ),
      allProjects: opt(bool()),
      threadIds: opt(arr(str())),
      limit: opt(int({ minimum: 1, maximum: 100 })),
    }),
    execute: (args, api) =>
      runTool(
        "t3_thread_list",
        args,
        async (conversationId) => {
          const info = requireMachine();
          const targetEnvId = args.environmentId?.trim() || info.environmentId;
          const filterIds = args.threadIds ? new Set(args.threadIds) : null;
          const limit = Math.min(args.limit ?? 50, 100);

          if (targetEnvId === info.environmentId) {
            const runtime = host.getServerRuntime();
            const shell = await runtime.runPromise(
              Effect.gen(function* () {
                const projections = yield* ProjectionStore.ProjectionStoreV2;
                return yield* projections.getShellSnapshot();
              }),
            );
            const threads = shell.threads
              .filter((t) => t.deletedAt === null && (!filterIds || filterIds.has(String(t.id))))
              .slice(0, limit)
              .map((t) => ({
                threadId: String(t.id),
                environmentId: info.environmentId,
                title: t.title,
                branch: t.branch,
                status:
                  t.archivedAt !== null ? "archived" : t.settledAt !== null ? "settled" : t.status,
                updatedAt: t.updatedAt.epochMilliseconds,
                link: `t3-thread://v2/${info.environmentId}/${String(t.id)}`,
              }));
            return {
              environmentId: info.environmentId,
              currentThreadId: host.getActiveThreadId(conversationId),
              threads,
            };
          }

          const machines = await listOwnerMachines(host.env, info.owner);
          const remote = machines.find((m) => m.environmentId === targetEnvId);
          if (!remote) throw new Error(`Linked environment ${targetEnvId} not found.`);
          const raw = await machineStub(host.env, remote.machineId).history(info.owner, "shell");
          if (!raw) return { environmentId: targetEnvId, threads: [] };
          const parsed = JSON.parse(new TextDecoder().decode(raw)) as {
            threads?: Array<{
              id?: string;
              title?: string;
              branch?: string | null;
              status?: string | null;
              latestRunStatus?: string | null;
              settledAt?: string | null;
              archivedAt?: string | null;
              deletedAt?: string | null;
              updatedAt?: string;
            }>;
          };
          const threads = (parsed.threads ?? [])
            .filter((t) => !t.deletedAt && t.id && (!filterIds || filterIds.has(t.id)))
            .slice(0, limit)
            .map((t) => ({
              threadId: t.id!,
              environmentId: targetEnvId,
              title: t.title ?? "",
              branch: t.branch ?? null,
              status: t.archivedAt
                ? "archived"
                : t.settledAt
                  ? "settled"
                  : (t.status ?? t.latestRunStatus ?? "idle"),
              updatedAt: t.updatedAt ?? null,
              link: `t3-thread://v2/${targetEnvId}/${t.id}`,
            }));
          return { environmentId: targetEnvId, threads };
        },
        { conversationId: api?.conversationId },
      ),
  });

  const threadRead = defineTool({
    name: "t3_thread_read",
    description:
      "Read the newest messages of a thread on this cloud environment, a linked machine, or a teammate's machine if it is shared with you (`environmentId`). Threads elsewhere come from a saved copy: `savedCopy` says how recent it is and whether it is partial.",
    replay: "safe",
    parameters: obj({
      threadId: str({ description: "Thread ID to read." }),
      environmentId: opt(str({ description: "The thread's environment ID, when not this one." })),
      limit: opt(int({ minimum: 1, maximum: 100 })),
      beforePosition: opt(
        int({
          minimum: 0,
          description: "Read the messages before this: pass a result's `earlierPosition`.",
        }),
      ),
    }),
    execute: (args, api) =>
      runTool(
        "t3_thread_read",
        args,
        async (conversationId) => {
          const info = requireMachine();
          const targetEnvId = args.environmentId?.trim() || info.environmentId;
          const limit = Math.min(args.limit ?? 30, 100);

          if (targetEnvId === info.environmentId) {
            const runtime = host.getServerRuntime();
            const proj = await runtime.runPromise(
              Effect.gen(function* () {
                const projections = yield* ProjectionStore.ProjectionStoreV2;
                return yield* projections.getThreadProjection(ThreadId.make(args.threadId));
              }),
            );
            if (!proj) throw new Error(`Thread ${args.threadId} not found.`);
            const messages = proj.messages.map((m) => ({
              id: String(m.id),
              role: m.role,
              text: m.text,
              createdAt: m.createdAt.epochMilliseconds,
            }));
            return {
              threadId: args.threadId,
              environmentId: info.environmentId,
              title: proj.thread.title,
              link: `t3-thread://v2/${info.environmentId}/${args.threadId}`,
              ...messagePage(messages, limit, args.beforePosition),
            };
          }

          const { org, viewer } = await resolveCloudWorkstreamOrgCaller(host, conversationId);
          const source = await readViewableThread(
            host.env,
            org,
            viewer,
            args.threadId,
            targetEnvId,
          );
          if (!source) throw new Error(`Thread ${args.threadId} not found on ${targetEnvId}.`);
          const saved = JSON.parse(new TextDecoder().decode(source.snapshot)) as {
            readonly projection: {
              readonly thread: { readonly title: string };
              readonly messages: ReadonlyArray<{
                readonly id: string;
                readonly role: string;
                readonly text: string;
                readonly createdAt: string;
              }>;
              readonly updatedAt: string;
            };
            readonly hasMoreHistory?: boolean;
          };
          const { thread, messages, updatedAt } = saved.projection;
          return {
            threadId: args.threadId,
            environmentId: targetEnvId,
            title: thread.title,
            link: `t3-thread://v2/${targetEnvId}/${args.threadId}`,
            savedCopy: orchestratorMcpSavedThreadCopy({
              partial: saved.hasMoreHistory === true,
              asOf: updatedAt,
            }),
            ...messagePage(messages, limit, args.beforePosition),
          };
        },
        { conversationId: api?.conversationId },
      ),
  });

  const threadSend = defineTool({
    name: "t3_thread_send",
    description:
      "Send a message to a thread in this cloud environment or on a linked machine (`environmentId`).",
    replay: "unsafe",
    parameters: obj({
      threadId: str({ description: "Destination thread ID." }),
      message: str({ description: "Message text to send." }),
      environmentId: opt(str({ description: "Optional linked environment ID." })),
    }),
    execute: (args, api) =>
      runTool(
        "t3_thread_send",
        args,
        async () => {
          const info = requireMachine();
          const targetEnvId = args.environmentId?.trim() || info.environmentId;
          if (targetEnvId === info.environmentId) {
            const rpcCtx = requireRpcContext();
            await dispatchCloudDoCommand(rpcCtx, {
              type: "message.dispatch",
              commandId: `cmd-send-${crypto.randomUUID().slice(0, 12)}`,
              threadId: args.threadId,
              text: args.message,
            });
            return {
              ok: true,
              threadId: args.threadId,
              environmentId: info.environmentId,
              link: `t3-thread://v2/${info.environmentId}/${args.threadId}`,
            };
          }

          const machines = await listOwnerMachines(host.env, info.owner);
          const remote = machines.find((m) => m.environmentId === targetEnvId);
          if (!remote) throw new Error(`Linked environment ${targetEnvId} not found.`);
          const profile = await userProfileStub(host.env, info.owner)
            .getProfile()
            .catch(() => null);
          const displayName = profile?.displayName?.trim() || profile?.login?.trim() || info.owner;
          const res = await machineStub(host.env, remote.machineId).dispatchCollaboratorPrompt({
            ownerUserId: info.owner,
            ownerDisplayName: displayName,
            threadId: args.threadId,
            actingUserId: info.owner,
            actingDisplayName: displayName,
            actingLogin: profile?.login ?? null,
            actingAvatarUrl: profile?.avatarUrl ?? null,
            text: args.message,
          });
          if (!res.ok) throw new Error(res.error);
          return {
            ok: true,
            waiting: res.waiting,
            threadId: args.threadId,
            environmentId: targetEnvId,
            link: `t3-thread://v2/${targetEnvId}/${args.threadId}`,
          };
        },
        { conversationId: api?.conversationId, mutating: true },
      ),
  });

  const threadLaunch = defineTool({
    name: "t3_thread_launch",
    description:
      "Launch a new top-level thread in this cloud environment, optionally linking it to a workstream.",
    replay: "unsafe",
    parameters: obj({
      prompt: str({ description: "Initial prompt for the new thread." }),
      title: opt(str({ description: "Optional thread title." })),
      model: opt(str({ description: "Optional model slug override." })),
      workstreamId: opt(str({ description: "Optional workstream ID to link the thread into." })),
    }),
    execute: (args, api) =>
      runTool(
        "t3_thread_launch",
        args,
        async (conversationId) => {
          const info = requireMachine();
          const rpcCtx = requireRpcContext();
          let workstreamCaller: Awaited<ReturnType<typeof resolveCloudWorkstreamOrgCaller>> | null =
            null;
          if (args.workstreamId) {
            workstreamCaller = await resolveCloudWorkstreamOrgCaller(
              {
                env: host.env,
                getMachineInfo: host.getMachineInfo,
                getActiveThreadId: host.getActiveThreadId,
                ...(host.getWorkstreamOrgId ? { getWorkstreamOrgId: host.getWorkstreamOrgId } : {}),
              },
              conversationId,
            );
            if (!workstreamCaller.canWrite) {
              throw new Error(
                "Your organization role does not permit linking threads to a workstream (missing threads:write).",
              );
            }
          }
          const projectId = await ensureDefaultProjectId(host.getServerRuntime(), rpcCtx);
          const threadId = `thr-${crypto.randomUUID().slice(0, 12)}`;
          const title = args.title?.trim() || args.prompt.trim().slice(0, 64) || "New Thread";
          const defaultSel = host.getDefaultModelSelection?.();
          const modelSelection = args.model
            ? { instanceId: defaultSel?.instanceId ?? "pi", model: args.model }
            : defaultSel;
          await dispatchCloudDoCommand(rpcCtx, {
            type: "thread.create",
            commandId: `cmd-launch-create-${crypto.randomUUID().slice(0, 12)}`,
            threadId,
            projectId,
            title,
            ...(modelSelection ? { modelSelection } : {}),
            runtimeMode: "full-access",
            interactionMode: "default",
          });
          if (args.workstreamId && workstreamCaller) {
            const linked = await workstreamCaller.org.linkWorkstreamThread(
              args.workstreamId,
              {
                threadId,
                environmentId: info.environmentId,
                ownerUserId: info.owner,
                ownerDisplayName: workstreamCaller.displayName,
              },
              workstreamCaller.viewer,
              workstreamCaller.watcher,
            );
            if (!linked) {
              throw new Error(`Workstream ${args.workstreamId} not found.`);
            }
          }
          await dispatchCloudDoCommand(rpcCtx, {
            type: "message.dispatch",
            commandId: `cmd-launch-msg-${crypto.randomUUID().slice(0, 12)}`,
            threadId,
            text: args.prompt,
            ...(modelSelection ? { modelSelection } : {}),
          });
          return {
            threadId,
            environmentId: info.environmentId,
            title,
            link: `t3-thread://v2/${info.environmentId}/${threadId}`,
          };
        },
        { conversationId: api?.conversationId, mutating: true },
      ),
  });

  const threadAsk = defineTool({
    name: "t3_thread_ask",
    description: "Ask another thread a question and wait for its reply via `t3_thread_answer`.",
    replay: "unsafe",
    parameters: obj({
      threadId: str({ description: "Target thread ID." }),
      question: str({ description: "Question text to ask." }),
      environmentId: opt(str({ description: "Optional linked environment ID." })),
    }),
    execute: (args, api) =>
      runTool(
        "t3_thread_ask",
        args,
        async (conversationId) => {
          const info = requireMachine();
          const fromThreadId =
            host.getActiveThreadId(conversationId) ?? `cloud-thread-${info.environmentId}`;
          const targetEnvId = args.environmentId?.trim() || info.environmentId;
          const questionId = `tq_${randomToken(12)}`;
          const now = Date.now();

          if (targetEnvId !== info.environmentId) {
            const machines = await listOwnerMachines(host.env, info.owner);
            const remote = machines.find((m) => m.environmentId === targetEnvId);
            if (!remote) throw new Error(`Linked environment ${targetEnvId} not found.`);
            if (!remote.isCloud) {
              throw new Error(
                `Cross-machine t3_thread_ask is only supported between Dockyard Cloud environments (use t3_thread_send for desktop environment ${targetEnvId}).`,
              );
            }
            const delivered = await host.env.CLOUD_MACHINE_DO.getByName(
              remote.machineId,
            ).receiveThreadQuestion({
              owner: info.owner,
              questionId,
              fromMachineId: info.machineId,
              fromEnvironmentId: info.environmentId,
              fromThreadId,
              toThreadId: args.threadId,
              question: args.question,
            });
            if (!delivered.ok) throw new Error(delivered.error);
          }

          host.sql.exec(
            `INSERT INTO d7_cloud_do_thread_questions
             (question_id, from_machine_id, from_environment_id, from_thread_id, to_thread_id, to_environment_id, question, status, answer, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, ?)`,
            questionId,
            info.machineId,
            info.environmentId,
            fromThreadId,
            args.threadId,
            targetEnvId,
            args.question,
            now,
            now,
          );

          if (targetEnvId === info.environmentId) {
            const rpcCtx = requireRpcContext();
            const promptText = `[Question ${questionId} from thread ${fromThreadId}]\n${args.question}\n\nReply using \`t3_thread_answer\` with questionId "${questionId}".`;
            await dispatchCloudDoCommand(rpcCtx, {
              type: "message.dispatch",
              commandId: `cmd-ask-${crypto.randomUUID().slice(0, 12)}`,
              threadId: args.threadId,
              text: promptText,
            });
          }

          return {
            questionId,
            status: "pending",
            targetThreadId: args.threadId,
            targetEnvironmentId: targetEnvId,
          };
        },
        { conversationId: api?.conversationId, mutating: true },
      ),
  });

  const threadAnswer = defineTool({
    name: "t3_thread_answer",
    description: "Answer or dismiss a question sent by another thread via `t3_thread_ask`.",
    replay: "unsafe",
    parameters: obj({
      questionId: str({ description: "Question ID to answer." }),
      answer: opt(str({ description: "Answer text." })),
      dismissed: opt(bool({ description: "Set true to dismiss the question." })),
    }),
    execute: (args, api) =>
      runTool(
        "t3_thread_answer",
        args,
        async () => {
          const info = requireMachine();
          const rows = host.sql
            .exec(
              "SELECT * FROM d7_cloud_do_thread_questions WHERE question_id = ?",
              args.questionId,
            )
            .toArray() as unknown as Array<CloudThreadQuestionRow>;
          const row = rows[0];
          if (!row) throw new Error(`Question ${args.questionId} not found.`);
          const status = args.dismissed ? "dismissed" : "answered";
          const answerText = args.answer ?? (args.dismissed ? "Dismissed." : "");
          host.sql.exec(
            "UPDATE d7_cloud_do_thread_questions SET status = ?, answer = ?, updated_at = ? WHERE question_id = ?",
            status,
            answerText,
            Date.now(),
            args.questionId,
          );
          if (row.from_machine_id && row.from_machine_id !== info.machineId) {
            const delivered = await host.env.CLOUD_MACHINE_DO.getByName(
              row.from_machine_id,
            ).deliverThreadAnswer({
              owner: info.owner,
              questionId: args.questionId,
              fromThreadId: row.from_thread_id,
              toThreadId: row.to_thread_id,
              status,
              answer: answerText,
            });
            if (!delivered.ok) throw new Error(delivered.error);
          } else {
            const rpcCtx = requireRpcContext();
            await dispatchCloudDoCommand(rpcCtx, {
              type: "message.dispatch",
              commandId: `cmd-ans-${crypto.randomUUID().slice(0, 12)}`,
              threadId: row.from_thread_id,
              text: `[Answer to ${args.questionId} from ${row.to_thread_id} (${status})]\n${answerText}`,
            });
          }
          return { questionId: args.questionId, status, deliveredTo: row.from_thread_id };
        },
        { conversationId: api?.conversationId, mutating: true },
      ),
  });

  const threadOrganize = defineTool({
    name: "t3_thread_organize",
    description:
      "Organize a thread: settle, unsettle, archive, unarchive, pin, unpin, snooze, unsnooze, or mark_unread.",
    replay: "unsafe",
    parameters: obj({
      action: union([
        lit("pin"),
        lit("unpin"),
        lit("snooze"),
        lit("unsnooze"),
        lit("settle"),
        lit("unsettle"),
        lit("archive"),
        lit("unarchive"),
        lit("mark_unread"),
      ]),
      threadId: opt(str({ description: "Defaults to this thread." })),
      snoozedUntil: opt(str()),
    }),
    execute: (args, api) =>
      runTool(
        "t3_thread_organize",
        args,
        async (conversationId) => {
          const threadId = args.threadId?.trim() || host.getActiveThreadId(conversationId);
          if (!threadId) throw new Error("No active thread ID.");
          const rpcCtx = requireRpcContext();
          const commandMap: Record<string, string> = {
            settle: "thread.settle",
            unsettle: "thread.unsettle",
            archive: "thread.archive",
            unarchive: "thread.unarchive",
            pin: "thread.pin",
            unpin: "thread.unpin",
            snooze: "thread.snooze",
            unsnooze: "thread.unsnooze",
            mark_unread: "thread.visit",
          };
          const type = commandMap[args.action] ?? "thread.visit";
          const res = await dispatchCloudDoCommand(rpcCtx, {
            type,
            commandId: `cmd-org-${crypto.randomUUID().slice(0, 12)}`,
            threadId,
            ...(args.snoozedUntil ? { snoozedUntil: args.snoozedUntil } : {}),
          });
          return { threadId, action: args.action, sequence: res.sequence };
        },
        { conversationId: api?.conversationId, mutating: true },
      ),
  });

  const threadIdentity = defineTool({
    name: "t3_thread_identity",
    description: "Get, set, update, or clear a thread's persistent agent identity.",
    replay: "unsafe",
    parameters: obj({
      action: union([lit("get"), lit("set"), lit("update"), lit("clear")]),
      threadId: opt(str({ description: "Defaults to this thread." })),
      name: opt(str()),
      description: opt(str()),
      avatarSeed: opt(str()),
    }),
    execute: (args, api) =>
      runTool(
        "t3_thread_identity",
        args,
        async (conversationId) => {
          const threadId = args.threadId?.trim() || host.getActiveThreadId(conversationId);
          if (!threadId) throw new Error("No active thread ID.");
          if (args.action === "get") {
            const proj = await host.getServerRuntime().runPromise(
              Effect.gen(function* () {
                const projections = yield* ProjectionStore.ProjectionStoreV2;
                return yield* projections.getThreadProjection(ThreadId.make(threadId));
              }),
            );
            return { threadId, persistentIdentity: proj?.thread.persistentIdentity ?? null };
          }
          const rpcCtx = requireRpcContext();
          if (args.action === "clear") {
            await dispatchCloudDoCommand(rpcCtx, {
              type: "thread.persistent-identity.set",
              commandId: `cmd-id-clear-${crypto.randomUUID().slice(0, 12)}`,
              threadId,
              persistentIdentity: null,
            });
            return { threadId, persistentIdentity: null };
          }
          if (args.action === "update") {
            await dispatchCloudDoCommand(rpcCtx, {
              type: "thread.persistent-identity.set",
              commandId: `cmd-id-patch-${crypto.randomUUID().slice(0, 12)}`,
              threadId,
              patch: {
                ...(args.name ? { name: TrimmedNonEmptyString.make(args.name) } : {}),
                ...(args.description
                  ? { description: TrimmedNonEmptyString.make(args.description) }
                  : {}),
                ...(args.avatarSeed
                  ? { avatarSeed: TrimmedNonEmptyString.make(args.avatarSeed) }
                  : {}),
              },
            });
            return { threadId, updated: true };
          }
          if (!args.name?.trim())
            throw new Error("name is required when setting persistent identity.");
          const persistentIdentity = {
            name: TrimmedNonEmptyString.make(args.name.trim()),
            description: TrimmedNonEmptyString.make(args.description?.trim() || args.name.trim()),
            avatarSeed: TrimmedNonEmptyString.make(args.avatarSeed?.trim() || threadId),
          };
          await dispatchCloudDoCommand(rpcCtx, {
            type: "thread.persistent-identity.set",
            commandId: `cmd-id-set-${crypto.randomUUID().slice(0, 12)}`,
            threadId,
            persistentIdentity,
          });
          return { threadId, persistentIdentity };
        },
        { conversationId: api?.conversationId, mutating: args.action !== "get" },
      ),
  });

  const questionItemSchema = obj({
    id: opt(str()),
    header: str(),
    question: str(),
    body: opt(str()),
    multiSelect: opt(bool()),
    options: arr(
      obj({
        label: str(),
        description: str(),
        recommended: opt(bool()),
      }),
    ),
  });

  const askUserQuestion = defineTool({
    name: "ask_user_question",
    description:
      "Ask the user 1-6 structured questions. Emits an interactive question prompt on the thread; waits briefly if a client is viewing the thread, otherwise returns `user_inactive` so you can call `record_question_assumption` or `keep_question_open`.",
    replay: "safe",
    parameters: obj({
      questions: arr(questionItemSchema),
    }),
    execute: (args, api) =>
      runTool(
        "ask_user_question",
        args,
        async (conversationId) => {
          const threadId = host.getActiveThreadId(conversationId) ?? "cloud-thread";
          const legacyQuestionId = api?.callId ? `uq-${api.callId}` : null;
          const legacyRow = legacyQuestionId
            ? (host.sql
                .exec(
                  "SELECT question_id, status, answers_json FROM d7_cloud_do_user_questions WHERE question_id = ? AND thread_id = ?",
                  legacyQuestionId,
                  threadId,
                )
                .toArray()[0] as
                | { question_id?: string; status?: string; answers_json?: string | null }
                | undefined)
            : undefined;
          const questionId =
            legacyRow?.question_id ??
            (api?.callId
              ? deriveStableUserQuestionId(`${threadId}:${api.callId}`)
              : `uq_${randomToken(12)}`);
          const existing =
            legacyRow ??
            (host.sql
              .exec(
                "SELECT status, answers_json FROM d7_cloud_do_user_questions WHERE question_id = ?",
                questionId,
              )
              .toArray()[0] as { status?: string; answers_json?: string | null } | undefined);
          if (existing?.status === "answered" && existing.answers_json) {
            try {
              const answers = JSON.parse(existing.answers_json) as ProviderUserInputAnswers;
              return { status: "answered", questionId, threadId, answers };
            } catch {
              // Fall through to re-check via waiter.
            }
          }
          if (!existing) {
            const now = Date.now();
            host.sql.exec(
              `INSERT INTO d7_cloud_do_user_questions
               (question_id, thread_id, questions_json, status, answers_json, reasoning, delivered, created_at, updated_at)
               VALUES (?, ?, ?, 'open', NULL, NULL, 0, ?, ?)`,
              questionId,
              threadId,
              JSON.stringify(args.questions),
              now,
              now,
            );
            const rpcCtx = host.getRpcContext();
            if (rpcCtx) {
              const normalizedQuestions: Array<OrchestrationV2UserInputQuestion> =
                args.questions.map((q, index) => ({
                  id: TrimmedNonEmptyString.make(
                    q.id?.trim() || q.header.trim() || `q-${index + 1}`,
                  ),
                  header: TrimmedNonEmptyString.make(q.header.trim() || "Question"),
                  question: TrimmedNonEmptyString.make(
                    q.question.trim() || q.header.trim() || "Question",
                  ),
                  ...(q.body ? { body: q.body } : {}),
                  ...(q.multiSelect !== undefined ? { multiSelect: q.multiSelect } : {}),
                  options: q.options.map((o) => ({
                    label: TrimmedNonEmptyString.make(o.label.trim() || "Option"),
                    description: TrimmedNonEmptyString.make(
                      o.description.trim() || o.label.trim() || "Option",
                    ),
                    ...(o.recommended !== undefined ? { recommended: o.recommended } : {}),
                  })),
                }));
              await emitCloudUserInputQuestion(rpcCtx, {
                threadId: ThreadId.make(threadId),
                requestId: questionId,
                questions: normalizedQuestions,
              });
            }
          }
          if (host.waitForUserInputAnswer) {
            const answers = await host.waitForUserInputAnswer(threadId, questionId);
            if (answers) {
              return { status: "answered", questionId, threadId, answers };
            }
          }
          return {
            status: "user_inactive",
            questionId,
            threadId,
            message:
              "Question posted to the thread. Call `record_question_assumption` to proceed autonomously with your best choice, or `keep_question_open` and end your turn to wait for the user.",
          };
        },
        { conversationId: api?.conversationId },
      ),
  });

  const recordQuestionAssumption = defineTool({
    name: "record_question_assumption",
    description:
      "Record the assumption and selected option(s) you are proceeding with on this cloud thread and clear the pending prompt.",
    replay: "unsafe",
    parameters: obj({
      questionId: opt(str()),
      questions: opt(arr(questionItemSchema)),
      selections: map(unknown()),
      reasoning: str(),
    }),
    execute: (args, api) =>
      runTool(
        "record_question_assumption",
        args,
        async (conversationId) => {
          const threadId = host.getActiveThreadId(conversationId) ?? "cloud-thread";
          const now = Date.now();
          const questionId = args.questionId?.trim() || `uq_${randomToken(12)}`;
          const existing = host.sql
            .exec(
              "SELECT question_id FROM d7_cloud_do_user_questions WHERE question_id = ?",
              questionId,
            )
            .toArray();
          if (existing.length > 0) {
            host.sql.exec(
              "UPDATE d7_cloud_do_user_questions SET status = 'assumed', answers_json = ?, reasoning = ?, updated_at = ? WHERE question_id = ?",
              JSON.stringify(args.selections),
              args.reasoning,
              now,
              questionId,
            );
          } else {
            host.sql.exec(
              `INSERT INTO d7_cloud_do_user_questions
               (question_id, thread_id, questions_json, status, answers_json, reasoning, created_at, updated_at)
               VALUES (?, ?, ?, 'assumed', ?, ?, ?, ?)`,
              questionId,
              threadId,
              JSON.stringify(args.questions ?? []),
              JSON.stringify(args.selections),
              args.reasoning,
              now,
              now,
            );
          }
          const rpcCtx = host.getRpcContext();
          if (rpcCtx) {
            await updateCloudUserInputQuestion(rpcCtx, {
              threadId: ThreadId.make(threadId),
              requestId: questionId,
              action: "resolve",
              answers: args.selections as ProviderUserInputAnswers,
            });
            rpcCtx.onUserInputRequestChanged?.(ThreadId.make(threadId));
          }
          return { ok: true, questionId, status: "assumed", selections: args.selections };
        },
        { conversationId: api?.conversationId },
      ),
  });

  const keepQuestionOpen = defineTool({
    name: "keep_question_open",
    description:
      "Keep an unanswered `ask_user_question` open on this thread when the user's answer is required before continuing.",
    replay: "safe",
    parameters: obj({
      questionId: str(),
      reason: opt(str()),
    }),
    execute: (args, api) =>
      runTool(
        "keep_question_open",
        args,
        async (conversationId) => {
          const threadId = host.getActiveThreadId(conversationId) ?? "cloud-thread";
          const now = Date.now();
          host.sql.exec(
            "UPDATE d7_cloud_do_user_questions SET status = 'kept_open', reasoning = COALESCE(?, reasoning), updated_at = ? WHERE question_id = ?",
            args.reason ?? null,
            now,
            args.questionId,
          );
          const rpcCtx = host.getRpcContext();
          if (rpcCtx) {
            await updateCloudUserInputQuestion(rpcCtx, {
              threadId: ThreadId.make(threadId),
              requestId: args.questionId,
              action: "keep_open",
            });
          }
          return { ok: true, questionId: args.questionId, status: "kept_open" };
        },
        { conversationId: api?.conversationId },
      ),
  });

  const delegateTask = defineTool({
    name: "delegate_task",
    description:
      "Start an isolated child subagent thread in this CloudMachineDO with `task`. Returns `taskId` and `childThreadId` for `task_status` and `task_cancel`.",
    replay: "unsafe",
    parameters: obj({
      task: str({ description: "Self-contained instructions for the child agent." }),
      title: opt(str()),
      model: opt(str({ description: "Optional model slug for the child agent." })),
    }),
    execute: (args, api) =>
      runTool(
        "delegate_task",
        args,
        async (conversationId) => {
          const info = requireMachine();
          const rpcCtx = requireRpcContext();
          const parentThreadId =
            host.getActiveThreadId(conversationId) ?? `cloud-thread-${info.environmentId}`;
          const projectId = await ensureDefaultProjectId(host.getServerRuntime(), rpcCtx);
          const taskId = `task-${crypto.randomUUID().slice(0, 12)}`;
          const childThreadId = `sub-${crypto.randomUUID().slice(0, 12)}`;
          const title = args.title?.trim() || args.task.trim().slice(0, 64) || "Subagent Task";
          const defaultSel = host.getDefaultModelSelection?.();
          const modelSelection = args.model
            ? { instanceId: defaultSel?.instanceId ?? "pi", model: args.model }
            : defaultSel;
          const now = Date.now();

          host.sql.exec(
            `INSERT INTO d7_cloud_do_delegated_tasks
             (task_id, parent_thread_id, child_thread_id, title, prompt, work_state, summary, delivered, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, 'working', NULL, 0, ?, ?)`,
            taskId,
            parentThreadId,
            childThreadId,
            title,
            args.task,
            now,
            now,
          );

          await dispatchCloudDoCommand(rpcCtx, {
            type: "thread.create",
            commandId: `cmd-del-create-${crypto.randomUUID().slice(0, 12)}`,
            threadId: childThreadId,
            projectId,
            title,
            ...(modelSelection ? { modelSelection } : {}),
            runtimeMode: "full-access",
            interactionMode: "default",
          });

          await dispatchCloudDoCommand(rpcCtx, {
            type: "message.dispatch",
            commandId: `cmd-del-msg-${crypto.randomUUID().slice(0, 12)}`,
            threadId: childThreadId,
            text: args.task,
            ...(modelSelection ? { modelSelection } : {}),
          });

          return {
            taskId,
            childThreadId,
            environmentId: info.environmentId,
            workState: "working",
            link: `t3-thread://v2/${info.environmentId}/${childThreadId}`,
          };
        },
        { conversationId: api?.conversationId, mutating: true },
      ),
  });

  const taskStatus = defineTool({
    name: "task_status",
    description: "Read the current status and latest output of a delegated child task by `taskId`.",
    replay: "safe",
    parameters: obj({
      taskId: str(),
    }),
    execute: (args, api) =>
      runTool(
        "task_status",
        args,
        async () => {
          const info = requireMachine();
          const rows = host.sql
            .exec("SELECT * FROM d7_cloud_do_delegated_tasks WHERE task_id = ?", args.taskId)
            .toArray() as unknown as Array<CloudDelegatedTaskRow>;
          const row = rows[0];
          if (!row) throw new Error(`Delegated task ${args.taskId} not found.`);

          let workState = row.work_state;
          let summary = row.summary;
          if (workState === "working") {
            const proj = await host.getServerRuntime().runPromise(
              Effect.gen(function* () {
                const projections = yield* ProjectionStore.ProjectionStoreV2;
                return yield* projections.getThreadProjection(ThreadId.make(row.child_thread_id));
              }),
            );
            const latestRun = proj?.runs.at(-1);
            if (latestRun && latestRun.status !== "running" && latestRun.status !== "queued") {
              const lastAssistant = [...(proj?.messages ?? [])]
                .reverse()
                .find((m) => m.role === "assistant");
              workState =
                latestRun.status === "interrupted"
                  ? "cancelled"
                  : latestRun.status === "failed"
                    ? "failed"
                    : "result_available";
              summary = lastAssistant?.text ?? "(completed)";
              host.sql.exec(
                "UPDATE d7_cloud_do_delegated_tasks SET work_state = ?, summary = ?, delivered = 1, updated_at = ? WHERE task_id = ?",
                workState,
                summary,
                Date.now(),
                row.task_id,
              );
            }
          }
          return {
            taskId: row.task_id,
            childThreadId: row.child_thread_id,
            title: row.title,
            workState,
            summary,
            link: `t3-thread://v2/${info.environmentId}/${row.child_thread_id}`,
          };
        },
        { conversationId: api?.conversationId },
      ),
  });

  const taskCancel = defineTool({
    name: "task_cancel",
    description: "Cancel a delegated child task by `taskId`.",
    replay: "unsafe",
    parameters: obj({
      taskId: str(),
    }),
    execute: (args, api) =>
      runTool(
        "task_cancel",
        args,
        async () => {
          const rows = host.sql
            .exec("SELECT * FROM d7_cloud_do_delegated_tasks WHERE task_id = ?", args.taskId)
            .toArray() as unknown as Array<CloudDelegatedTaskRow>;
          const row = rows[0];
          if (!row) throw new Error(`Delegated task ${args.taskId} not found.`);
          const rpcCtx = host.getRpcContext();
          if (rpcCtx) {
            await dispatchCloudDoCommand(rpcCtx, {
              type: "run.interrupt",
              commandId: `cmd-del-int-${crypto.randomUUID().slice(0, 12)}`,
              threadId: row.child_thread_id,
            });
            await dispatchCloudDoCommand(rpcCtx, {
              type: "thread.settle",
              commandId: `cmd-del-cancel-${crypto.randomUUID().slice(0, 12)}`,
              threadId: row.child_thread_id,
            }).catch(() => {});
          }
          host.sql.exec(
            "UPDATE d7_cloud_do_delegated_tasks SET work_state = 'cancelled', updated_at = ? WHERE task_id = ?",
            Date.now(),
            row.task_id,
          );
          return { taskId: row.task_id, cancelled: true };
        },
        { conversationId: api?.conversationId, mutating: true },
      ),
  });

  const scheduleTask = defineTool({
    name: "schedule_task",
    description:
      "Create or update a DO-alarm scheduled task (cron, intervalMinutes, or runAtIso) that runs unattended inside this CloudMachineDO.",
    replay: "unsafe",
    parameters: obj({
      scheduledTaskId: opt(str({ description: "Existing task ID to update." })),
      title: opt(str()),
      prompt: opt(str()),
      threadId: opt(nullable(str())),
      cronExpression: opt(str({ description: "5-field UTC cron expression (e.g. '0 * * * *')." })),
      intervalMinutes: opt(int({ minimum: 1 })),
      runAtIso: opt(str({ description: "One-shot ISO-8601 timestamp." })),
      enabled: opt(bool()),
    }),
    execute: (args, api) =>
      runTool(
        "schedule_task",
        args,
        async () => {
          const now = Date.now();
          const existing = args.scheduledTaskId
            ? ((
                host.sql
                  .exec(
                    "SELECT * FROM d7_cloud_do_scheduled_tasks WHERE id = ?",
                    args.scheduledTaskId,
                  )
                  .toArray() as unknown as Array<CloudScheduledTaskRow>
              )[0] ?? null)
            : null;
          if (args.scheduledTaskId && !existing) {
            throw new Error(`Scheduled task ${args.scheduledTaskId} not found.`);
          }
          const id = existing?.id ?? `schedtask-${crypto.randomUUID().slice(0, 12)}`;
          const prompt = args.prompt ?? existing?.prompt;
          if (!prompt?.trim()) throw new Error("prompt is required.");
          const title = args.title?.trim() || existing?.title || prompt.trim().slice(0, 64);
          const enabled =
            args.enabled !== undefined ? (args.enabled ? 1 : 0) : (existing?.enabled ?? 1);
          const threadId =
            args.threadId !== undefined ? args.threadId : (existing?.thread_id ?? null);
          const threadMode: "new_thread" | "continue" | "fresh_session" = threadId
            ? "continue"
            : args.threadId === null
              ? "new_thread"
              : (existing?.thread_mode ?? "new_thread");

          let scheduleKind: "cron" | "interval" | "once" = existing?.schedule_kind ?? "interval";
          let cronExpression: string | null = existing?.cron_expression ?? null;
          let intervalMinutes: number | null = existing?.interval_minutes ?? null;
          let runAtMs: number | null = existing?.run_at_ms ?? null;
          let nextRunAt: number | null = existing?.next_run_at ?? null;

          if (args.cronExpression) {
            const trimmedCron = args.cronExpression.trim();
            if (!cronToContractSchedule(trimmedCron)) {
              throw new Error(
                `Unsupported cron expression "${trimmedCron}". Use a daily/weekday UTC schedule (e.g. "30 9 * * 1-5"), uniform minute/hour step (e.g. "*/5 * * * *", "0 */2 * * *"), or pass intervalMinutes / runAtIso.`,
              );
            }
            const next = computeNextCronRunAt(trimmedCron, now);
            if (next === null) throw new Error(`Invalid cron expression: ${args.cronExpression}`);
            scheduleKind = "cron";
            cronExpression = trimmedCron;
            intervalMinutes = null;
            runAtMs = null;
            nextRunAt = enabled ? next : null;
          } else if (args.intervalMinutes !== undefined) {
            scheduleKind = "interval";
            cronExpression = null;
            intervalMinutes = args.intervalMinutes;
            runAtMs = null;
            nextRunAt = enabled ? now + args.intervalMinutes * 60_000 : null;
          } else if (args.runAtIso) {
            const parsed = Date.parse(args.runAtIso);
            if (!Number.isFinite(parsed)) throw new Error(`Invalid runAtIso: ${args.runAtIso}`);
            scheduleKind = "once";
            cronExpression = null;
            intervalMinutes = null;
            runAtMs = parsed;
            nextRunAt = enabled ? Math.max(parsed, now + 1_000) : null;
          } else if (!existing) {
            throw new Error("Provide cronExpression, intervalMinutes, or runAtIso.");
          } else if (enabled === 0) {
            nextRunAt = null;
          } else if (nextRunAt === null) {
            nextRunAt = computeScheduledTaskNextRun(
              {
                schedule_kind: scheduleKind,
                cron_expression: cronExpression,
                interval_minutes: intervalMinutes,
                run_at_ms: runAtMs,
              },
              now,
            ).nextRunAt;
          }

          if (existing) {
            host.sql.exec(
              `UPDATE d7_cloud_do_scheduled_tasks
               SET title = ?, prompt = ?, thread_id = ?, thread_mode = ?, schedule_kind = ?, cron_expression = ?, interval_minutes = ?, run_at_ms = ?, enabled = ?, next_run_at = ?, updated_at = ?
               WHERE id = ?`,
              title,
              prompt,
              threadId,
              threadMode,
              scheduleKind,
              cronExpression,
              intervalMinutes,
              runAtMs,
              enabled,
              nextRunAt,
              now,
              id,
            );
          } else {
            host.sql.exec(
              `INSERT INTO d7_cloud_do_scheduled_tasks
               (id, title, prompt, thread_id, thread_mode, last_thread_id, schedule_kind, cron_expression, interval_minutes, run_at_ms, enabled, next_run_at, last_run_at, last_run_status, last_run_error, run_count, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, 0, ?, ?)`,
              id,
              title,
              prompt,
              threadId,
              threadMode,
              scheduleKind,
              cronExpression,
              intervalMinutes,
              runAtMs,
              enabled,
              nextRunAt,
              now,
              now,
            );
          }

          await host.scheduleAlarm(nextCloudScheduledTaskWake(host.sql));
          host.onScheduledTasksChanged?.();
          return {
            scheduledTaskId: id,
            title,
            threadMode,
            scheduleKind,
            cronExpression,
            intervalMinutes,
            enabled: enabled === 1,
            nextRunAt: nextRunAt ? new Date(nextRunAt).toISOString() : null,
          };
        },
        { conversationId: api?.conversationId, mutating: true },
      ),
  });

  const listScheduledTasks = defineTool({
    name: "list_scheduled_tasks",
    description: "List scheduled tasks registered on this CloudMachineDO.",
    replay: "safe",
    parameters: obj({}),
    execute: (args, api) =>
      runTool(
        "list_scheduled_tasks",
        args,
        async () => {
          const tasks = listCloudScheduledTasks(host.sql).map((row) => ({
            scheduledTaskId: row.id,
            title: row.title,
            prompt: row.prompt,
            threadId: row.thread_id,
            scheduleKind: row.schedule_kind,
            cronExpression: row.cron_expression,
            intervalMinutes: row.interval_minutes,
            enabled: row.enabled === 1,
            nextRunAt: row.next_run_at ? new Date(row.next_run_at).toISOString() : null,
            lastRunAt: row.last_run_at ? new Date(row.last_run_at).toISOString() : null,
            lastRunStatus: row.last_run_status,
            lastRunError: row.last_run_error,
            runCount: row.run_count,
          }));
          return { tasks };
        },
        { conversationId: api?.conversationId },
      ),
  });

  const deleteScheduledTask = defineTool({
    name: "delete_scheduled_task",
    description: "Delete a scheduled task on this CloudMachineDO.",
    replay: "unsafe",
    parameters: obj({
      scheduledTaskId: str(),
    }),
    execute: (args, api) =>
      runTool(
        "delete_scheduled_task",
        args,
        async () => {
          host.sql.exec(
            "DELETE FROM d7_cloud_do_scheduled_tasks WHERE id = ?",
            args.scheduledTaskId,
          );
          await host.scheduleAlarm(nextCloudScheduledTaskWake(host.sql));
          host.onScheduledTasksChanged?.();
          return { scheduledTaskId: args.scheduledTaskId, deleted: true };
        },
        { conversationId: api?.conversationId, mutating: true },
      ),
  });

  const runScheduledTaskNow = defineTool({
    name: "run_scheduled_task_now",
    description: "Trigger one scheduled task immediately on this CloudMachineDO.",
    replay: "unsafe",
    parameters: obj({
      taskId: str({ description: "Scheduled task ID." }),
    }),
    execute: (args, api) =>
      runTool(
        "run_scheduled_task_now",
        args,
        async () => {
          const rows = host.sql
            .exec("SELECT * FROM d7_cloud_do_scheduled_tasks WHERE id = ?", args.taskId)
            .toArray() as unknown as Array<CloudScheduledTaskRow>;
          const task = rows[0];
          if (!task) throw new Error(`Scheduled task ${args.taskId} not found.`);
          const rpcCtx = requireRpcContext();
          const now = Date.now();
          const res = await triggerCloudScheduledTask(
            host.sql,
            host.getServerRuntime(),
            rpcCtx,
            task,
            now,
            `${task.id}:manual:${now}`,
          );
          await host.scheduleAlarm(nextCloudScheduledTaskWake(host.sql));
          host.onScheduledTasksChanged?.();
          return {
            taskId: task.id,
            threadId: res.threadId,
            lastRunStatus: "succeeded",
            runCount: task.run_count + 1,
            nextRunAt: res.nextRunAt ? new Date(res.nextRunAt).toISOString() : null,
          };
        },
        { conversationId: api?.conversationId, mutating: true },
      ),
  });

  return {
    name: "d7-cloud-threads",
    tools: [
      environmentLinks,
      threadList,
      threadRead,
      threadSend,
      threadLaunch,
      threadAsk,
      threadAnswer,
      threadOrganize,
      threadIdentity,
      askUserQuestion,
      recordQuestionAssumption,
      keepQuestionOpen,
      delegateTask,
      taskStatus,
      taskCancel,
      scheduleTask,
      listScheduledTasks,
      deleteScheduledTask,
      runScheduledTaskNow,
    ],
    sections: [
      () =>
        "You have full D7 thread orchestration tools (`t3_environment_links`, `t3_thread_list`, `t3_thread_read`, `t3_thread_send`, `t3_thread_launch`, `t3_thread_ask`, `t3_thread_answer`, `t3_thread_organize`, `t3_thread_identity`), interactive question tools (`ask_user_question`, `record_question_assumption`, `keep_question_open`), subagent delegation (`delegate_task`, `task_status`, `task_cancel`), and DO-alarm cron schedules (`schedule_task`, `list_scheduled_tasks`, `delete_scheduled_task`, `run_scheduled_task_now`).",
    ],
  };
}
