import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "vitest";
import type { DoSqlStorage } from "@t3tools/shared/doSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { BUILD_MIGRATION_HEAD } from "../persistence/Migrations.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { DoAgentLoop } from "./doAgentLoop.ts";
import { makeDoServerCoreRuntime } from "./doRuntime.ts";

function makeStrictDoSql(): DoSqlStorage {
  const db = new DatabaseSync(":memory:");
  return {
    exec(query: string, ...bindings: ReadonlyArray<unknown>) {
      if (/^\s*(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)\b/i.test(query)) {
        throw new Error(`DO SQLite forbids explicit transaction SQL: ${query}`);
      }
      if (/^\s*PRAGMA\s+(journal_mode|synchronous|busy_timeout|auto_vacuum|temp_store)\b/i.test(query)) {
        throw new Error(`DO SQLite forbids PRAGMA: ${query}`);
      }
      const stmt = db.prepare(query);
      const isQuery = /^\s*(SELECT|PRAGMA|WITH|EXPLAIN)/i.test(query) || /\bRETURNING\b/i.test(query);
      const rows = isQuery
        ? (stmt.all(...(bindings as any[])) as Array<Record<string, unknown>>).map((r) => ({ ...r }))
        : (stmt.run(...(bindings as any[])), []);
      return {
        toArray: () => rows,
        raw: () => rows.map((r) => Object.values(r)),
      };
    },
  };
}

describe("apps/server Cloudflare DO core runtime", () => {
  it("runs all 192 real statev2.sqlite migrations and initializes Orchestration V2 stores on DO SQLite", async () => {
    const sql = makeStrictDoSql();
    const runtime = makeDoServerCoreRuntime({ sql });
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

      assert.equal(result.latestMigration, BUILD_MIGRATION_HEAD);
      assert.equal(result.seq, 0);
      assert.equal(result.projectCount, 0);
      assert.equal(result.shellThreads, 0);
    } finally {
      await runtime.dispose();
    }
  });

  it("drives a multi-step unattended DoAgentLoop across alarm ticks using the bash tool", async () => {
    const sql = makeStrictDoSql();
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
          assert.equal(args[0], "-c");
          assert.match(args[1]!, /uname/);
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
                        function: { name: "bash", arguments: JSON.stringify({ command: "uname -a" }) },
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

    const created = loop.enqueueRun({ id: "run-1", threadId: "thr-1", prompt: "Check kernel version" });
    assert.equal(created.status, "queued");
    assert.equal(alarmScheduled, 1);

    // Step 1 executes tool call & schedules next alarm
    assert.equal(await loop.stepNext(), true);
    assert.equal(alarmScheduled, 2);

    // Step 2 completes the run
    assert.equal(await loop.stepNext(), false);
    const done = loop.getRun("run-1")!;
    assert.equal(done.status, "completed");
    assert.equal(done.step_count, 2);
    assert.match(done.messages_json, /Kernel is Linux 7\.4\.0/);
  });
});
