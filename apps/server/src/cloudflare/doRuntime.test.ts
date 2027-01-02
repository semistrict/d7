import * as NodeAssert from "node:assert/strict";
import * as NodeSqlite from "node:sqlite";
import { describe, it } from "vite-plus/test";
import type { DoSqlStorage } from "@t3tools/shared/doSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { BUILD_MIGRATION_HEAD } from "../persistence/Migrations.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { DoAgentLoop } from "./doAgentLoop.ts";
import { makeDoServerCoreRuntime } from "./doRuntime.ts";
import {
  type CloudDoTurnIntent,
  type DoWsRpcContext,
  dispatchCloudDoCommand,
  ensureCloudWorkspaceProject,
  executeCloudDoTurn,
} from "./doWsRpc.ts";

function makeStrictDoSql(): {
  readonly sql: DoSqlStorage;
  readonly transactionSync: <A>(fn: () => A) => A;
} {
  // The limits workerd sets on a Durable Object's database; Node's defaults are far higher.
  const options: NodeSqlite.DatabaseSyncOptions & { readonly limits: Record<string, number> } = {
    limits: {
      sqlLength: 100_000,
      column: 100,
      exprDepth: 100,
      compoundSelect: 5,
      functionArg: 127,
      likePatternLength: 50,
      variableNumber: 100,
    },
  };
  const db = new NodeSqlite.DatabaseSync(":memory:", options);
  let inTx = false;
  const sql: DoSqlStorage = {
    exec(query: string, ...bindings: ReadonlyArray<unknown>) {
      if (/^\s*(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)\b/i.test(query)) {
        throw new Error(`DO SQLite forbids explicit transaction SQL: ${query}`);
      }
      if (
        /^\s*PRAGMA\s+(journal_mode|synchronous|busy_timeout|auto_vacuum|temp_store)\b/i.test(query)
      ) {
        throw new Error(`DO SQLite forbids PRAGMA: ${query}`);
      }
      const stmt = db.prepare(query);
      const isQuery =
        /^\s*(SELECT|PRAGMA|WITH|EXPLAIN)/i.test(query) || /\bRETURNING\b/i.test(query);
      const rows = isQuery
        ? (stmt.all(...(bindings as any[])) as Array<Record<string, unknown>>).map((r) => ({
            ...r,
          }))
        : (stmt.run(...(bindings as any[])), []);
      return {
        toArray: () => rows,
        raw: () => rows.map((r) => Object.values(r)),
      };
    },
  };
  const transactionSync = <A>(fn: () => A): A => {
    if (inTx) return fn();
    inTx = true;
    db.exec("BEGIN");
    try {
      const res = fn();
      db.exec("COMMIT");
      return res;
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    } finally {
      inTx = false;
    }
  };
  return { sql, transactionSync };
}

describe("apps/server Cloudflare DO core runtime", () => {
  it("runs all 192 real statev2.sqlite migrations and initializes Orchestration V2 stores on DO SQLite", async () => {
    const { sql, transactionSync } = makeStrictDoSql();
    const runtime = makeDoServerCoreRuntime({ sql, transactionSync });
    try {
      const result = await runtime.runPromise(
        Effect.gen(function* () {
          const client = yield* SqlClient.SqlClient;
          const eventStore = yield* EventStore.EventStoreV2;
          const projectStore = yield* ProjectStore.ProjectStoreV2;
          const projectionStore = yield* ProjectionStore.ProjectionStoreV2;

          const latestRow = yield* client<{ latest: number }>`
            SELECT MAX(migration_id) AS latest FROM effect_sql_migrations
          `;
          const seq = yield* eventStore.latestSequence();
          const projects = yield* projectStore.list();
          const snapshot = yield* projectionStore.getShellSnapshot();
          return {
            latestMigration: Number(latestRow[0]?.latest ?? 0),
            seq,
            projectCount: projects.length,
            shellThreads: snapshot.threads.length,
          };
        }),
      );

      NodeAssert.equal(result.latestMigration, BUILD_MIGRATION_HEAD);
      NodeAssert.equal(result.seq, 0);
      NodeAssert.equal(result.projectCount, 0);
      NodeAssert.equal(result.shellThreads, 0);
    } finally {
      await runtime.dispose();
    }
  });

  it("runs a cloud thread's messages within Durable Object SQLite limits until the thread and its project are removed", async () => {
    const { sql, transactionSync } = makeStrictDoSql();
    const runtime = makeDoServerCoreRuntime({ sql, transactionSync });
    const turns: Array<CloudDoTurnIntent> = [];
    const aborted: Array<string | undefined> = [];
    const lifecycle: Array<string> = [];
    const ctx: DoWsRpcContext = {
      environmentId: "env-cloud",
      label: "Cloud",
      runtime,
      agentLoop: new DoAgentLoop({
        sql,
        scheduleAlarm: async () => {},
        getApiKey: () => undefined,
        getVm: () => Promise.reject(new Error("This turn needs no VM.")),
      }),
      enqueueDurableTurn: (intent) => turns.push(intent),
      abortRun: async (_threadId, runId) => {
        aborted.push(runId);
        return true;
      },
      onThreadLifecycle: (event) => lifecycle.push(event.status),
      runTurn: async (input) => {
        await input.onToolExecution?.({
          id: "tool-1",
          name: "bash",
          input: "ls",
          output: "README.md",
          status: "completed",
        });
        return { text: "Done." };
      },
    };
    try {
      await dispatchCloudDoCommand(ctx, {
        type: "project.create",
        commandId: "cmd-project",
        projectId: "project-1",
        title: "Project",
        workspaceRoot: "/home/agent/workspace",
      });
      await dispatchCloudDoCommand(ctx, {
        type: "thread.create",
        commandId: "cmd-thread",
        threadId: "thread-1",
        projectId: "project-1",
      });
      await dispatchCloudDoCommand(ctx, {
        type: "message.dispatch",
        commandId: "cmd-message",
        threadId: "thread-1",
        text: "list recent changes",
      });
      NodeAssert.equal(turns.length, 1);
      await executeCloudDoTurn(ctx, turns[0]!);

      const projection = await runtime.runPromise(
        Effect.gen(function* () {
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          return yield* projections.getThreadProjection(turns[0]!.threadId);
        }),
      );
      NodeAssert.deepEqual(
        projection.runs.map((run) => run.status),
        ["completed"],
      );
      NodeAssert.deepEqual(
        projection.messages.map((message) => [message.role, message.text]),
        [
          ["user", "list recent changes"],
          ["assistant", "Done."],
        ],
      );

      // A running and a waiting turn end with their thread, and what the running one still says does not count.
      const send = (commandId: string) =>
        dispatchCloudDoCommand(ctx, {
          type: "message.dispatch",
          commandId,
          threadId: "thread-1",
          text: "go on",
        });
      await send("cmd-running");
      await send("cmd-waiting");
      const [, running, waiting] = turns;
      lifecycle.length = 0;
      await dispatchCloudDoCommand(ctx, {
        type: "thread.delete",
        commandId: "cmd-delete-thread",
        threadId: "thread-1",
      });
      await executeCloudDoTurn(ctx, running!);
      NodeAssert.deepEqual(aborted, [waiting!.runId, running!.runId]);
      NodeAssert.deepEqual(lifecycle, ["deleted"]);
      const deleted = await runtime.runPromise(
        Effect.gen(function* () {
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          return yield* projections.getThreadProjection(turns[0]!.threadId);
        }),
      );
      NodeAssert.deepEqual(
        deleted.runs.map((run) => run.status),
        ["completed", "interrupted", "interrupted"],
      );
      await NodeAssert.rejects(send("cmd-late"), /was deleted/);

      const removeProject = (projectId: string) =>
        dispatchCloudDoCommand(ctx, {
          type: "project.delete",
          commandId: `cmd-delete-${projectId}`,
          projectId,
        });
      await removeProject("project-1");
      await NodeAssert.rejects(
        dispatchCloudDoCommand(ctx, {
          type: "thread.create",
          commandId: "cmd-late-thread",
          threadId: "thread-2",
          projectId: "project-1",
        }),
        /was removed/,
      );
      // Threads without a project get one, however often that was removed.
      const first = await ensureCloudWorkspaceProject(ctx);
      NodeAssert.equal(await ensureCloudWorkspaceProject(ctx), first);
      await removeProject(first);
      NodeAssert.notEqual(await ensureCloudWorkspaceProject(ctx), first);
    } finally {
      await runtime.dispose();
    }
  });

  it("drives a multi-step unattended DoAgentLoop across alarm ticks using the bash tool", async () => {
    const { sql } = makeStrictDoSql();
    let alarmScheduled = 0;
    let llmTurn = 0;

    const loop = new DoAgentLoop({
      sql,
      scheduleAlarm: async () => {
        alarmScheduled++;
      },
      getApiKey: () => "sk-test",
      getVm: async () => ({
        async exec(_cmd, args) {
          NodeAssert.equal(args[0], "-c");
          NodeAssert.match(args[1]!, /uname/);
          return { exitCode: 0, stdout: "Linux worker 7.4.0\n", stderr: "" };
        },
      }),
      fetch: async () => {
        llmTurn++;
        if (llmTurn === 1) {
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    role: "assistant",
                    content: null,
                    tool_calls: [
                      {
                        id: "call_1",
                        type: "function",
                        function: {
                          name: "bash",
                          arguments: JSON.stringify({ command: "uname -a" }),
                        },
                      },
                    ],
                  },
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: "assistant",
                  content: "Kernel is Linux 7.4.0.",
                },
              },
            ],
          }),
          { status: 200 },
        );
      },
    });

    const created = loop.enqueueRun({
      id: "run-1",
      threadId: "thr-1",
      prompt: "Check kernel version",
    });
    NodeAssert.equal(created.status, "queued");
    NodeAssert.equal(alarmScheduled, 1);

    // Step 1 executes tool call & schedules next alarm
    NodeAssert.equal(await loop.stepNext(), true);
    NodeAssert.equal(alarmScheduled, 2);

    // Step 2 completes the run
    NodeAssert.equal(await loop.stepNext(), false);
    const done = loop.getRun("run-1")!;
    NodeAssert.equal(done.status, "completed");
    NodeAssert.equal(done.step_count, 2);
    NodeAssert.match(done.messages_json, /Kernel is Linux 7\.4\.0/);

    // Stopping an in-flight run while awaiting the model prevents tool invocation and status overwrite.
    let toolCalledAfterStop = false;
    const stopLoop = new DoAgentLoop({
      sql,
      scheduleAlarm: async () => {},
      getApiKey: () => "sk-test",
      hasVm: () => true,
      getVm: async () => ({
        exec: async () => {
          toolCalledAfterStop = true;
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      }),
      fetch: async () => {
        stopLoop.stopRun("run-stop");
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: "call_stop",
                      type: "function",
                      function: { name: "bash", arguments: JSON.stringify({ command: "echo no" }) },
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200 },
        );
      },
    });
    stopLoop.enqueueRun({ id: "run-stop", threadId: "thr-stop", prompt: "Run command" });
    await stopLoop.stepNext();
    NodeAssert.equal(toolCalledAfterStop, false);
    NodeAssert.equal(stopLoop.getRun("run-stop")?.status, "stopped");
  });
});
