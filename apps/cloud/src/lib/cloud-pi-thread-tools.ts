import { defineExtension, defineTool, section, type Extension } from "@earendil-works/pi-durable";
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
import type { DoSqlStorage } from "@t3tools/shared/doSqliteClient";
import * as Effect from "effect/Effect";
import { orgStub, userProfileStub, type AppEnv } from "../env.ts";
import { isCloudMachineId, machineStub } from "../http/machines.ts";
import type { makeDoServerCoreRuntime } from "../../../server/src/cloudflare/doRuntime.ts";
import {
  dispatchCloudDoCommand,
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
  readonly getActiveThreadId: () => string | null;
  readonly getServerRuntime: () => ReturnType<typeof makeDoServerCoreRuntime>;
  readonly getRpcContext: () => DoWsRpcContext | null;
  readonly scheduleAlarm: (atMs: number) => Promise<void>;
  readonly waitUntil?: (promise: Promise<unknown>) => void;
  readonly onToolStart?: (call: { readonly name: string; readonly input: string }) => void;
  readonly onToolEnd?: (call: {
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
  readonly schedule_kind: "cron" | "interval" | "once";
  readonly cron_expression: string | null;
  readonly interval_minutes: number | null;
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

export function nextCloudScheduledTaskWake(sql: DoSqlStorage): number | null {
  const rows = sql
    .exec(
      "SELECT MIN(next_run_at) AS next_at FROM d7_cloud_do_scheduled_tasks WHERE enabled = 1 AND next_run_at IS NOT NULL",
    )
    .toArray() as unknown as Array<{ next_at: number | null }>;
  const val = rows[0]?.next_at;
  return typeof val === "number" && Number.isFinite(val) ? val : null;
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
): Promise<{ readonly threadId: string; readonly nextRunAt: number | null }> {
  const projectId = await ensureDefaultProjectId(runtime, rpcCtx);
  let threadId = task.thread_id;
  if (!threadId) {
    threadId = `sched-${crypto.randomUUID().slice(0, 12)}`;
    await dispatchCloudDoCommand(rpcCtx, {
      type: "thread.create",
      commandId: `cmd-sched-create-${crypto.randomUUID().slice(0, 12)}`,
      threadId,
      projectId,
      title: task.title,
      runtimeMode: "full-access",
      interactionMode: "default",
    });
  }
  await dispatchCloudDoCommand(rpcCtx, {
    type: "message.dispatch",
    commandId: `cmd-sched-msg-${crypto.randomUUID().slice(0, 12)}`,
    threadId,
    text: task.prompt,
  });

  let nextRunAt: number | null = null;
  let enabled = task.enabled;
  if (task.enabled === 1) {
    if (task.schedule_kind === "cron" && task.cron_expression) {
      nextRunAt = computeNextCronRunAt(task.cron_expression, nowMs);
    } else if (task.schedule_kind === "interval" && task.interval_minutes) {
      nextRunAt = nowMs + task.interval_minutes * 60_000;
    } else if (task.schedule_kind === "once") {
      enabled = 0;
      nextRunAt = null;
    }
  }
  sql.exec(
    `UPDATE d7_cloud_do_scheduled_tasks
     SET thread_id = ?, enabled = ?, next_run_at = ?, last_run_at = ?, last_run_status = 'started', last_run_error = NULL, run_count = run_count + 1, updated_at = ?
     WHERE id = ?`,
    threadId,
    enabled,
    nextRunAt,
    nowMs,
    nowMs,
    task.id,
  );
  return { threadId, nextRunAt };
}

/** Runs all due enabled scheduled tasks and returns the next wake timestamp (if any). */
export async function runDueCloudScheduledTasks(input: {
  readonly sql: DoSqlStorage;
  readonly runtime: ReturnType<typeof makeDoServerCoreRuntime>;
  readonly rpcCtx: DoWsRpcContext;
  readonly nowMs?: number;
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
      input.sql.exec(
        "UPDATE d7_cloud_do_scheduled_tasks SET last_run_at = ?, last_run_status = 'failed', last_run_error = ?, updated_at = ? WHERE id = ?",
        now,
        msg,
        now,
        task.id,
      );
    }
  }
  return nextCloudScheduledTaskWake(input.sql);
}

function formatJson(value: unknown): string {
  const text = JSON.stringify(value, null, 2);
  if (text.length <= 24_000) return text;
  return `${text.slice(0, 24_000)}\n... [truncated ${text.length - 24_000} chars]`;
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

  const runTool = async <T>(name: string, args: unknown, fn: () => Promise<T>) => {
    const inputSummary = JSON.stringify(args);
    host.onToolStart?.({ name, input: inputSummary });
    try {
      const result = await fn();
      const text = formatJson(result);
      host.onToolEnd?.({ name, input: inputSummary, output: text, isError: false });
      return { output: [{ type: "text" as const, text }] };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      host.onToolEnd?.({ name, input: inputSummary, output: message, isError: true });
      return { output: [{ type: "text" as const, text: `Error: ${message}` }], isError: true };
    }
  };

  const environmentLinks = defineTool({
    name: "t3_environment_links",
    description:
      "List linked machines/environments on the user's Dockyard 7 account, including this cloud environment and desktop machines.",
    replay: "safe",
    parameters: obj({}),
    execute: (args) =>
      runTool("t3_environment_links", args, async () => {
        const info = requireMachine();
        const environments = await listOwnerMachines(host.env, info.owner);
        return {
          currentEnvironmentId: info.environmentId,
          environments,
        };
      }),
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
    execute: (args) =>
      runTool("t3_thread_list", args, async () => {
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
            currentThreadId: host.getActiveThreadId(),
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
                : (t.latestRunStatus ?? "idle"),
            updatedAt: t.updatedAt ?? null,
            link: `t3-thread://v2/${targetEnvId}/${t.id}`,
          }));
        return { environmentId: targetEnvId, threads };
      }),
  });

  const threadRead = defineTool({
    name: "t3_thread_read",
    description:
      "Read messages or activity of a thread on this cloud environment or a linked machine (`environmentId`).",
    replay: "safe",
    parameters: obj({
      threadId: str({ description: "Thread ID to read." }),
      environmentId: opt(str({ description: "Optional linked environment ID." })),
      limit: opt(int({ minimum: 1, maximum: 100 })),
    }),
    execute: (args) =>
      runTool("t3_thread_read", args, async () => {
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
          const messages = proj.messages.slice(-limit).map((m) => ({
            id: String(m.id),
            role: m.role,
            text: m.text.slice(0, 8000),
            createdAt: m.createdAt.epochMilliseconds,
          }));
          return {
            threadId: args.threadId,
            environmentId: info.environmentId,
            title: proj.thread.title,
            link: `t3-thread://v2/${info.environmentId}/${args.threadId}`,
            messages,
          };
        }

        const machines = await listOwnerMachines(host.env, info.owner);
        const remote = machines.find((m) => m.environmentId === targetEnvId);
        if (!remote) throw new Error(`Linked environment ${targetEnvId} not found.`);
        const raw = await machineStub(host.env, remote.machineId).history(
          info.owner,
          `thread:${args.threadId}`,
        );
        if (!raw) throw new Error(`Thread ${args.threadId} not found on ${targetEnvId}.`);
        const parsed = JSON.parse(new TextDecoder().decode(raw)) as {
          thread?: { title?: string };
          messages?: Array<{ id?: string; role?: string; text?: string; createdAt?: string }>;
        };
        const messages = (parsed.messages ?? []).slice(-limit).map((m) => ({
          id: m.id ?? "",
          role: m.role ?? "unknown",
          text: (m.text ?? "").slice(0, 8000),
          createdAt: m.createdAt ?? null,
        }));
        return {
          threadId: args.threadId,
          environmentId: targetEnvId,
          title: parsed.thread?.title ?? "",
          link: `t3-thread://v2/${targetEnvId}/${args.threadId}`,
          messages,
        };
      }),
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
    execute: (args) =>
      runTool("t3_thread_send", args, async () => {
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
      }),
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
    execute: (args) =>
      runTool("t3_thread_launch", args, async () => {
        const info = requireMachine();
        const rpcCtx = requireRpcContext();
        const projectId = await ensureDefaultProjectId(host.getServerRuntime(), rpcCtx);
        const threadId = `thr-${crypto.randomUUID().slice(0, 12)}`;
        const title = args.title?.trim() || args.prompt.trim().slice(0, 64) || "New Thread";
        await dispatchCloudDoCommand(rpcCtx, {
          type: "thread.create",
          commandId: `cmd-launch-create-${crypto.randomUUID().slice(0, 12)}`,
          threadId,
          projectId,
          title,
          ...(args.model ? { modelSelection: { instanceId: "pi", model: args.model } } : {}),
          runtimeMode: "full-access",
          interactionMode: "default",
        });
        if (args.workstreamId) {
          const profileStub = userProfileStub(host.env, info.owner);
          const [profile, activeOrgId, cachedOrgs] = await Promise.all([
            profileStub.getProfile().catch(() => null),
            profileStub.getActiveOrgId().catch(() => null),
            profileStub.listCachedOrgs().catch(() => []),
          ]);
          const orgId =
            activeOrgId || cachedOrgs.find((o) => !o.isPersonal)?.orgId || cachedOrgs[0]?.orgId;
          if (orgId) {
            const login = profile?.login?.trim() || info.owner;
            const displayName = profile?.displayName?.trim() || login;
            await orgStub(host.env, orgId)
              .linkWorkstreamThread(
                args.workstreamId,
                {
                  threadId,
                  environmentId: info.environmentId,
                  ownerUserId: info.owner,
                  ownerDisplayName: displayName,
                },
                { userId: info.owner, userLogin: login, canWrite: true },
              )
              .catch(() => {});
          }
        }
        await dispatchCloudDoCommand(rpcCtx, {
          type: "message.dispatch",
          commandId: `cmd-launch-msg-${crypto.randomUUID().slice(0, 12)}`,
          threadId,
          text: args.prompt,
          ...(args.model ? { modelSelection: { instanceId: "pi", model: args.model } } : {}),
        });
        return {
          threadId,
          environmentId: info.environmentId,
          title,
          link: `t3-thread://v2/${info.environmentId}/${threadId}`,
        };
      }),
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
    execute: (args) =>
      runTool("t3_thread_ask", args, async () => {
        const info = requireMachine();
        const fromThreadId = host.getActiveThreadId() ?? `cloud-thread-${info.environmentId}`;
        const targetEnvId = args.environmentId?.trim() || info.environmentId;
        const questionId = `tq-${crypto.randomUUID().slice(0, 12)}`;
        const now = Date.now();
        host.sql.exec(
          `INSERT INTO d7_cloud_do_thread_questions
           (question_id, from_thread_id, to_thread_id, to_environment_id, question, status, answer, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'pending', NULL, ?, ?)`,
          questionId,
          fromThreadId,
          args.threadId,
          targetEnvId,
          args.question,
          now,
          now,
        );
        const promptText = `[Question ${questionId} from thread ${fromThreadId}]\n${args.question}\n\nReply using \`t3_thread_answer\` with questionId "${questionId}".`;
        if (targetEnvId === info.environmentId) {
          const rpcCtx = requireRpcContext();
          await dispatchCloudDoCommand(rpcCtx, {
            type: "message.dispatch",
            commandId: `cmd-ask-${crypto.randomUUID().slice(0, 12)}`,
            threadId: args.threadId,
            text: promptText,
          });
        } else {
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
            text: promptText,
          });
          if (!res.ok) throw new Error(res.error);
        }
        return {
          questionId,
          status: "pending",
          targetThreadId: args.threadId,
          targetEnvironmentId: targetEnvId,
        };
      }),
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
    execute: (args) =>
      runTool("t3_thread_answer", args, async () => {
        const rows = host.sql
          .exec("SELECT * FROM d7_cloud_do_thread_questions WHERE question_id = ?", args.questionId)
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
        const rpcCtx = requireRpcContext();
        await dispatchCloudDoCommand(rpcCtx, {
          type: "message.dispatch",
          commandId: `cmd-ans-${crypto.randomUUID().slice(0, 12)}`,
          threadId: row.from_thread_id,
          text: `[Answer to ${args.questionId} from ${row.to_thread_id} (${status})]\n${answerText}`,
        });
        return { questionId: args.questionId, status, deliveredTo: row.from_thread_id };
      }),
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
    execute: (args) =>
      runTool("t3_thread_organize", args, async () => {
        const threadId = args.threadId?.trim() || host.getActiveThreadId();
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
      }),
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
    execute: (args) =>
      runTool("t3_thread_identity", args, async () => {
        const threadId = args.threadId?.trim() || host.getActiveThreadId();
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
      }),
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
      "Ask the user 1-6 structured questions. Records the prompt on the cloud thread; if unattended, follow up with `record_question_assumption` or `keep_question_open`.",
    replay: "unsafe",
    parameters: obj({
      questions: arr(questionItemSchema),
    }),
    execute: (args) =>
      runTool("ask_user_question", args, async () => {
        const threadId = host.getActiveThreadId() ?? "cloud-thread";
        const questionId = `uq-${crypto.randomUUID().slice(0, 12)}`;
        const now = Date.now();
        host.sql.exec(
          `INSERT INTO d7_cloud_do_user_questions
           (question_id, thread_id, questions_json, status, answers_json, reasoning, created_at, updated_at)
           VALUES (?, ?, ?, 'open', NULL, NULL, ?, ?)`,
          questionId,
          threadId,
          JSON.stringify(args.questions),
          now,
          now,
        );
        return {
          status: "user_inactive",
          questionId,
          threadId,
          message:
            "Question recorded on the thread. Call `record_question_assumption` to proceed autonomously with your best choice, or `keep_question_open` and end your turn to wait for the user.",
        };
      }),
  });

  const recordQuestionAssumption = defineTool({
    name: "record_question_assumption",
    description:
      "Record the assumption and selected option(s) you are proceeding with on this cloud thread.",
    replay: "unsafe",
    parameters: obj({
      questionId: opt(str()),
      questions: opt(arr(questionItemSchema)),
      selections: map(unknown()),
      reasoning: str(),
    }),
    execute: (args) =>
      runTool("record_question_assumption", args, async () => {
        const threadId = host.getActiveThreadId() ?? "cloud-thread";
        const now = Date.now();
        const questionId = args.questionId?.trim() || `uq-${crypto.randomUUID().slice(0, 12)}`;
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
        return { ok: true, questionId, status: "assumed", selections: args.selections };
      }),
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
    execute: (args) =>
      runTool("keep_question_open", args, async () => {
        const now = Date.now();
        host.sql.exec(
          "UPDATE d7_cloud_do_user_questions SET status = 'kept_open', reasoning = COALESCE(?, reasoning), updated_at = ? WHERE question_id = ?",
          args.reason ?? null,
          now,
          args.questionId,
        );
        return { ok: true, questionId: args.questionId, status: "kept_open" };
      }),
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
    execute: (args) =>
      runTool("delegate_task", args, async () => {
        const info = requireMachine();
        const rpcCtx = requireRpcContext();
        const parentThreadId = host.getActiveThreadId() ?? `cloud-thread-${info.environmentId}`;
        const projectId = await ensureDefaultProjectId(host.getServerRuntime(), rpcCtx);
        const taskId = `task-${crypto.randomUUID().slice(0, 12)}`;
        const childThreadId = `sub-${crypto.randomUUID().slice(0, 12)}`;
        const title = args.title?.trim() || args.task.trim().slice(0, 64) || "Subagent Task";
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
          ...(args.model ? { modelSelection: { instanceId: "pi", model: args.model } } : {}),
          runtimeMode: "full-access",
          interactionMode: "default",
        });

        await dispatchCloudDoCommand(rpcCtx, {
          type: "message.dispatch",
          commandId: `cmd-del-msg-${crypto.randomUUID().slice(0, 12)}`,
          threadId: childThreadId,
          text: args.task,
          ...(args.model ? { modelSelection: { instanceId: "pi", model: args.model } } : {}),
        });

        return {
          taskId,
          childThreadId,
          environmentId: info.environmentId,
          workState: "working",
          link: `t3-thread://v2/${info.environmentId}/${childThreadId}`,
        };
      }),
  });

  const taskStatus = defineTool({
    name: "task_status",
    description: "Read the current status and latest output of a delegated child task by `taskId`.",
    replay: "safe",
    parameters: obj({
      taskId: str(),
    }),
    execute: (args) =>
      runTool("task_status", args, async () => {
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
            workState = latestRun.status === "failed" ? "failed" : "result_available";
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
      }),
  });

  const taskCancel = defineTool({
    name: "task_cancel",
    description: "Cancel a delegated child task by `taskId`.",
    replay: "unsafe",
    parameters: obj({
      taskId: str(),
    }),
    execute: (args) =>
      runTool("task_cancel", args, async () => {
        const rows = host.sql
          .exec("SELECT * FROM d7_cloud_do_delegated_tasks WHERE task_id = ?", args.taskId)
          .toArray() as unknown as Array<CloudDelegatedTaskRow>;
        const row = rows[0];
        if (!row) throw new Error(`Delegated task ${args.taskId} not found.`);
        host.sql.exec(
          "UPDATE d7_cloud_do_delegated_tasks SET work_state = 'cancelled', updated_at = ? WHERE task_id = ?",
          Date.now(),
          row.task_id,
        );
        const rpcCtx = host.getRpcContext();
        if (rpcCtx) {
          await dispatchCloudDoCommand(rpcCtx, {
            type: "thread.settle",
            commandId: `cmd-del-cancel-${crypto.randomUUID().slice(0, 12)}`,
            threadId: row.child_thread_id,
          }).catch(() => {});
        }
        return { taskId: row.task_id, cancelled: true };
      }),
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
    execute: (args) =>
      runTool("schedule_task", args, async () => {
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

        let scheduleKind: "cron" | "interval" | "once" = existing?.schedule_kind ?? "interval";
        let cronExpression: string | null = existing?.cron_expression ?? null;
        let intervalMinutes: number | null = existing?.interval_minutes ?? null;
        let nextRunAt: number | null = existing?.next_run_at ?? null;

        if (args.cronExpression) {
          const next = computeNextCronRunAt(args.cronExpression, now);
          if (next === null) throw new Error(`Invalid cron expression: ${args.cronExpression}`);
          scheduleKind = "cron";
          cronExpression = args.cronExpression.trim();
          intervalMinutes = null;
          nextRunAt = enabled ? next : null;
        } else if (args.intervalMinutes !== undefined) {
          scheduleKind = "interval";
          cronExpression = null;
          intervalMinutes = args.intervalMinutes;
          nextRunAt = enabled ? now + args.intervalMinutes * 60_000 : null;
        } else if (args.runAtIso) {
          const parsed = Date.parse(args.runAtIso);
          if (!Number.isFinite(parsed)) throw new Error(`Invalid runAtIso: ${args.runAtIso}`);
          scheduleKind = "once";
          cronExpression = null;
          intervalMinutes = null;
          nextRunAt = enabled ? Math.max(parsed, now + 1_000) : null;
        } else if (!existing) {
          throw new Error("Provide cronExpression, intervalMinutes, or runAtIso.");
        } else if (enabled === 0) {
          nextRunAt = null;
        }

        if (existing) {
          host.sql.exec(
            `UPDATE d7_cloud_do_scheduled_tasks
             SET title = ?, prompt = ?, thread_id = ?, schedule_kind = ?, cron_expression = ?, interval_minutes = ?, enabled = ?, next_run_at = ?, updated_at = ?
             WHERE id = ?`,
            title,
            prompt,
            threadId,
            scheduleKind,
            cronExpression,
            intervalMinutes,
            enabled,
            nextRunAt,
            now,
            id,
          );
        } else {
          host.sql.exec(
            `INSERT INTO d7_cloud_do_scheduled_tasks
             (id, title, prompt, thread_id, schedule_kind, cron_expression, interval_minutes, enabled, next_run_at, last_run_at, last_run_status, last_run_error, run_count, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, 0, ?, ?)`,
            id,
            title,
            prompt,
            threadId,
            scheduleKind,
            cronExpression,
            intervalMinutes,
            enabled,
            nextRunAt,
            now,
            now,
          );
        }

        const wake = nextCloudScheduledTaskWake(host.sql);
        if (wake !== null) {
          await host.scheduleAlarm(wake);
        }
        return {
          scheduledTaskId: id,
          title,
          scheduleKind,
          cronExpression,
          intervalMinutes,
          enabled: enabled === 1,
          nextRunAt: nextRunAt ? new Date(nextRunAt).toISOString() : null,
        };
      }),
  });

  const listScheduledTasks = defineTool({
    name: "list_scheduled_tasks",
    description: "List scheduled tasks registered on this CloudMachineDO.",
    replay: "safe",
    parameters: obj({}),
    execute: (args) =>
      runTool("list_scheduled_tasks", args, async () => {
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
      }),
  });

  const deleteScheduledTask = defineTool({
    name: "delete_scheduled_task",
    description: "Delete a scheduled task on this CloudMachineDO.",
    replay: "unsafe",
    parameters: obj({
      scheduledTaskId: str(),
    }),
    execute: (args) =>
      runTool("delete_scheduled_task", args, async () => {
        host.sql.exec("DELETE FROM d7_cloud_do_scheduled_tasks WHERE id = ?", args.scheduledTaskId);
        return { scheduledTaskId: args.scheduledTaskId, deleted: true };
      }),
  });

  const runScheduledTaskNow = defineTool({
    name: "run_scheduled_task_now",
    description: "Trigger one scheduled task immediately on this CloudMachineDO.",
    replay: "unsafe",
    parameters: obj({
      taskId: str({ description: "Scheduled task ID." }),
    }),
    execute: (args) =>
      runTool("run_scheduled_task_now", args, async () => {
        const rows = host.sql
          .exec("SELECT * FROM d7_cloud_do_scheduled_tasks WHERE id = ?", args.taskId)
          .toArray() as unknown as Array<CloudScheduledTaskRow>;
        const task = rows[0];
        if (!task) throw new Error(`Scheduled task ${args.taskId} not found.`);
        const rpcCtx = requireRpcContext();
        const res = await triggerCloudScheduledTask(
          host.sql,
          host.getServerRuntime(),
          rpcCtx,
          task,
          Date.now(),
        );
        const wake = nextCloudScheduledTaskWake(host.sql);
        if (wake !== null) {
          await host.scheduleAlarm(wake);
        }
        return {
          taskId: task.id,
          threadId: res.threadId,
          lastRunStatus: "started",
          runCount: task.run_count + 1,
          nextRunAt: res.nextRunAt ? new Date(res.nextRunAt).toISOString() : null,
        };
      }),
  });

  return defineExtension({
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
      section(
        "dockyard-threads",
        () =>
          "You have full D7 thread orchestration tools (`t3_environment_links`, `t3_thread_list`, `t3_thread_read`, `t3_thread_send`, `t3_thread_launch`, `t3_thread_ask`, `t3_thread_answer`, `t3_thread_organize`, `t3_thread_identity`), interactive question tools (`ask_user_question`, `record_question_assumption`, `keep_question_open`), subagent delegation (`delegate_task`, `task_status`, `task_cancel`), and DO-alarm cron schedules (`schedule_task`, `list_scheduled_tasks`, `delete_scheduled_task`, `run_scheduled_task_now`).",
      ),
    ],
  });
}
