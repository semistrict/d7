import type { DoSqlStorage } from "@t3tools/shared/doSqliteClient";
import * as DateTime from "effect/DateTime";

const nowMs = () => DateTime.nowUnsafe().epochMilliseconds;

export interface DoAgentToolExec {
  exec(
    cmd: string,
    args: string[],
    opts?: {
      cwd?: string;
      env?: Record<string, string>;
      timeout?: number;
      signal?: AbortSignal;
      /** For git's requests to github.com while the command runs. */
      githubToken?: (repository: string) => Promise<string | null>;
    },
  ): Promise<{ exitCode: number | null; stdout: string; stderr: string }>;
}

export interface DoAgentLoopConfig {
  readonly sql: DoSqlStorage;
  readonly scheduleAlarm: (atMs: number) => Promise<void>;
  readonly getApiKey: () => string | undefined;
  readonly getBaseUrl?: () => string;
  readonly getModel?: () => string;
  readonly getVm: () => Promise<DoAgentToolExec>;
  readonly hasVm?: () => boolean;
  readonly getHotbedEnv?: () => Record<string, string>;
  readonly onEvent?: (event: DoAgentRunEvent) => void;
  readonly fetch?: typeof globalThis.fetch;
}

export interface DoAgentRunRow {
  readonly id: string;
  readonly thread_id: string;
  readonly status: "queued" | "running" | "completed" | "failed" | "stopped";
  readonly model: string;
  readonly system_prompt: string;
  readonly messages_json: string;
  readonly step_count: number;
  readonly max_steps: number;
  readonly last_error: string | null;
  readonly updated_at: number;
}

export type DoAgentRunEvent =
  | { type: "step_started"; runId: string; threadId: string; step: number }
  | { type: "assistant_text"; runId: string; threadId: string; text: string }
  | {
      type: "tool_call";
      runId: string;
      threadId: string;
      name: string;
      input: Record<string, unknown>;
    }
  | {
      type: "tool_result";
      runId: string;
      threadId: string;
      name: string;
      output: string;
      exitCode: number;
    }
  | { type: "completed"; runId: string; threadId: string; finalText: string }
  | { type: "failed"; runId: string; threadId: string; error: string };

interface OpenAiMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
  tool_call_id?: string;
}

const DEFAULT_SYSTEM_PROMPT =
  "You are a coding agent running inside a durable Cloudflare Durable Object Linux workspace (/home/agent/workspace). " +
  "You have real GNU bash (with fork, pipes, subshells, coreutils, grep, sed, diff, patch, jq, tar, git) and the `hotbed` CLI " +
  "for remote builds, tests, CI, and board coordination. Use the `bash` tool to inspect, edit, and run commands.";

const AGENT_TOOLS = [
  {
    type: "function",
    function: {
      name: "bash",
      description:
        "Execute a command in real GNU bash inside the persistent Linux workspace (/home/agent/workspace). Supports pipes, fork, subshells, and `hotbed`.",
      parameters: {
        type: "object",
        properties: {
          command: {
            type: "string",
            description: "Bash command string to run via `/bin/bash -c`.",
          },
          cwd: {
            type: "string",
            description: "Optional working directory (default /home/agent/workspace).",
          },
          timeoutMs: { type: "number", description: "Optional timeout in ms (default 30000)." },
        },
        required: ["command"],
      },
    },
  },
] as const;

/**
 * Durable DO-native multi-step agent loop backed by DO SQLite + DO Alarms + in-DO Linux VM.
 *
 * Each step persists its updated message list to DO SQLite before scheduling the next step via
 * `ctx.storage.setAlarm()`, so unattended agent runs survive DO evictions, hibernation, and
 * laptop sleep with zero VMs or Containers.
 */
export class DoAgentLoop {
  readonly #cfg: DoAgentLoopConfig;

  constructor(cfg: DoAgentLoopConfig) {
    this.#cfg = cfg;
    this.#cfg.sql.exec(`
      CREATE TABLE IF NOT EXISTS d7_do_agent_runs (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        status TEXT NOT NULL,
        model TEXT NOT NULL,
        system_prompt TEXT NOT NULL,
        messages_json TEXT NOT NULL,
        step_count INTEGER NOT NULL DEFAULT 0,
        max_steps INTEGER NOT NULL DEFAULT 64,
        last_error TEXT,
        updated_at INTEGER NOT NULL
      )
    `);
    this.#cfg.sql.exec(`
      CREATE INDEX IF NOT EXISTS d7_do_agent_runs_status_idx
      ON d7_do_agent_runs (status, updated_at)
    `);
  }

  enqueueRun(input: {
    readonly id: string;
    readonly threadId: string;
    readonly prompt: string;
    readonly model?: string;
    readonly systemPrompt?: string;
    readonly maxSteps?: number;
  }): DoAgentRunRow {
    const now = nowMs();
    const model = input.model ?? this.#cfg.getModel?.() ?? "gpt-4.1";
    const systemPrompt = input.systemPrompt ?? DEFAULT_SYSTEM_PROMPT;
    const messages: OpenAiMessage[] = [
      { role: "system", content: systemPrompt },
      { role: "user", content: input.prompt },
    ];
    const maxSteps = Math.max(1, Math.min(input.maxSteps ?? 64, 256));
    this.#cfg.sql.exec(
      `INSERT INTO d7_do_agent_runs (id, thread_id, status, model, system_prompt, messages_json, step_count, max_steps, last_error, updated_at)
       VALUES (?, ?, 'queued', ?, ?, ?, 0, ?, NULL, ?)`,
      input.id,
      input.threadId,
      model,
      systemPrompt,
      JSON.stringify(messages),
      maxSteps,
      now,
    );
    void this.#cfg.scheduleAlarm(now + 10);
    return this.getRun(input.id)!;
  }

  getRun(id: string): DoAgentRunRow | null {
    const rows = this.#cfg.sql
      .exec(`SELECT * FROM d7_do_agent_runs WHERE id = ?`, id)
      .toArray() as unknown as DoAgentRunRow[];
    return rows[0] ?? null;
  }

  listRuns(threadId?: string): DoAgentRunRow[] {
    if (threadId) {
      return this.#cfg.sql
        .exec(
          `SELECT * FROM d7_do_agent_runs WHERE thread_id = ? ORDER BY updated_at DESC`,
          threadId,
        )
        .toArray() as unknown as DoAgentRunRow[];
    }
    return this.#cfg.sql
      .exec(`SELECT * FROM d7_do_agent_runs ORDER BY updated_at DESC LIMIT 50`)
      .toArray() as unknown as DoAgentRunRow[];
  }

  stopRun(id: string): void {
    this.#cfg.sql.exec(
      `UPDATE d7_do_agent_runs SET status = 'stopped', updated_at = ? WHERE id = ? AND status IN ('queued', 'running')`,
      nowMs(),
      id,
    );
  }

  hasPendingRuns(): boolean {
    const rows = this.#cfg.sql
      .exec(`SELECT 1 FROM d7_do_agent_runs WHERE status IN ('queued', 'running') LIMIT 1`)
      .toArray();
    return rows.length > 0;
  }

  #isRunActive(id: string): boolean {
    const rows = this.#cfg.sql
      .exec(`SELECT status FROM d7_do_agent_runs WHERE id = ?`, id)
      .toArray() as unknown as Array<{ status: string }>;
    return rows[0]?.status === "running" || rows[0]?.status === "queued";
  }

  /** Called from the Durable Object `alarm()` handler (or directly in tests) to advance one step. */
  async stepNext(): Promise<boolean> {
    const active = this.#cfg.sql
      .exec(
        `SELECT * FROM d7_do_agent_runs WHERE status IN ('queued', 'running') ORDER BY updated_at ASC LIMIT 1`,
      )
      .toArray() as unknown as DoAgentRunRow[];
    const run = active[0];
    if (!run) return false;

    const scheduleIfMorePending = async (): Promise<boolean> => {
      if (!this.hasPendingRuns()) return false;
      await this.#cfg.scheduleAlarm(nowMs() + 25);
      return true;
    };

    const nextStep = run.step_count + 1;
    if (nextStep > run.max_steps) {
      this.#finish(run.id, "failed", run.messages_json, run.step_count, "max_steps exceeded");
      this.#cfg.onEvent?.({
        type: "failed",
        runId: run.id,
        threadId: run.thread_id,
        error: "max_steps exceeded",
      });
      return scheduleIfMorePending();
    }

    this.#cfg.sql.exec(
      `UPDATE d7_do_agent_runs SET status = 'running', step_count = ?, updated_at = ? WHERE id = ? AND status IN ('queued', 'running')`,
      nextStep,
      nowMs(),
      run.id,
    );
    if (!this.#isRunActive(run.id)) return scheduleIfMorePending();
    this.#cfg.onEvent?.({
      type: "step_started",
      runId: run.id,
      threadId: run.thread_id,
      step: nextStep,
    });

    const apiKey = this.#cfg.getApiKey();
    if (!apiKey) {
      const msg = "missing OPENAI_API_KEY for DO agent loop";
      this.#finish(run.id, "failed", run.messages_json, nextStep, msg);
      this.#cfg.onEvent?.({ type: "failed", runId: run.id, threadId: run.thread_id, error: msg });
      return scheduleIfMorePending();
    }

    const messages = JSON.parse(run.messages_json) as OpenAiMessage[];
    const baseUrl = (this.#cfg.getBaseUrl?.() ?? "https://api.openai.com/v1").replace(/\/+$/, "");
    const fetchFn = this.#cfg.fetch ?? globalThis.fetch.bind(globalThis);
    const vmAvailable = this.#cfg.hasVm ? this.#cfg.hasVm() : true;

    try {
      const res = await fetchFn(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: run.model,
          messages,
          ...(vmAvailable ? { tools: AGENT_TOOLS } : {}),
        }),
      });
      if (!this.#isRunActive(run.id)) return scheduleIfMorePending();
      if (!res.ok) {
        const errText = await res.text().catch(() => `HTTP ${res.status}`);
        throw new Error(`LLM request failed (${res.status}): ${errText.slice(0, 400)}`);
      }
      const data = (await res.json()) as {
        choices?: Array<{ message?: OpenAiMessage }>;
      };
      if (!this.#isRunActive(run.id)) return scheduleIfMorePending();
      const assistant = data.choices?.[0]?.message;
      if (!assistant) throw new Error("LLM returned no choices");
      messages.push(assistant);

      if (assistant.content) {
        this.#cfg.onEvent?.({
          type: "assistant_text",
          runId: run.id,
          threadId: run.thread_id,
          text: assistant.content,
        });
      }

      const toolCalls = assistant.tool_calls ?? [];
      if (toolCalls.length === 0) {
        if (this.#finish(run.id, "completed", JSON.stringify(messages), nextStep, null)) {
          this.#cfg.onEvent?.({
            type: "completed",
            runId: run.id,
            threadId: run.thread_id,
            finalText: assistant.content ?? "",
          });
        }
        return scheduleIfMorePending();
      }

      const vm = vmAvailable ? await this.#cfg.getVm() : null;
      const hotbedEnv = this.#cfg.getHotbedEnv?.() ?? {};
      for (const tc of toolCalls) {
        if (!this.#isRunActive(run.id)) return scheduleIfMorePending();
        const parsedArgs = JSON.parse(tc.function.arguments || "{}") as Record<string, unknown>;
        this.#cfg.onEvent?.({
          type: "tool_call",
          runId: run.id,
          threadId: run.thread_id,
          name: tc.function.name,
          input: parsedArgs,
        });

        let output = "";
        let exitCode = 0;
        if (tc.function.name === "bash" && vm) {
          const command = String(parsedArgs.command ?? "");
          const cwd = typeof parsedArgs.cwd === "string" ? parsedArgs.cwd : "/home/agent/workspace";
          const timeout = typeof parsedArgs.timeoutMs === "number" ? parsedArgs.timeoutMs : 30_000;
          const r = await vm.exec("/bin/bash", ["-c", command], { cwd, env: hotbedEnv, timeout });
          exitCode = r.exitCode ?? 1;
          output = (r.stdout + (r.stderr ? `\n[stderr]\n${r.stderr}` : "")).slice(0, 64 * 1024);
        } else if (tc.function.name === "bash") {
          exitCode = 127;
          output = "Linux guest is not available on this cloud environment.";
        } else {
          exitCode = 127;
          output = `unknown tool: ${tc.function.name}`;
        }

        if (!this.#isRunActive(run.id)) return scheduleIfMorePending();

        this.#cfg.onEvent?.({
          type: "tool_result",
          runId: run.id,
          threadId: run.thread_id,
          name: tc.function.name,
          output,
          exitCode,
        });

        messages.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({ exitCode, output }),
        });
      }

      // Persist tool results before scheduling the next durable alarm turn.
      this.#cfg.sql.exec(
        `UPDATE d7_do_agent_runs SET messages_json = ?, updated_at = ? WHERE id = ? AND status IN ('queued', 'running')`,
        JSON.stringify(messages),
        nowMs(),
        run.id,
      );
      return scheduleIfMorePending();
    } catch (err) {
      if (!this.#isRunActive(run.id)) return scheduleIfMorePending();
      const message = err instanceof Error ? err.message : String(err);
      if (this.#finish(run.id, "failed", JSON.stringify(messages), nextStep, message)) {
        this.#cfg.onEvent?.({
          type: "failed",
          runId: run.id,
          threadId: run.thread_id,
          error: message,
        });
      }
      return scheduleIfMorePending();
    }
  }

  #finish(
    id: string,
    status: "completed" | "failed",
    messagesJson: string,
    stepCount: number,
    lastError: string | null,
  ): boolean {
    const updated = this.#cfg.sql
      .exec(
        `UPDATE d7_do_agent_runs SET status = ?, messages_json = ?, step_count = ?, last_error = ?, updated_at = ? WHERE id = ? AND status IN ('queued', 'running') RETURNING id`,
        status,
        messagesJson,
        stepCount,
        lastError,
        nowMs(),
        id,
      )
      .toArray();
    return updated.length > 0;
  }
}
