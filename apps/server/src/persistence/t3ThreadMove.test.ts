// oxlint-disable effecttsgo/node-builtin-import -- Exercise on-disk SQLite files, ownership locks and snapshots with real WAL handles.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { ClaudeProviderCapabilities } from "../orchestration-v2/Adapters/ClaudeAdapterSupport.ts";
import { DOCKYARD_ONLY_MIGRATION_IDS } from "./adoptT3MigrationHistory.ts";
import { migrationEntries } from "./Migrations.ts";
import { moveT3Threads } from "./t3ThreadMove.ts";
import * as Sqlite from "./Sqlite.ts";

const fixture = NodePath.resolve(
  import.meta.dirname,
  "../../../../scripts/fixtures/desktop-launch/statev2.sqlite",
);
const paths = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped();
  const source = NodePath.join(root, "source");
  const destination = NodePath.join(root, "destination");
  const backups = NodePath.join(root, "backups");
  const original = NodePath.join(source, "statev2.sqlite");
  const target = NodePath.join(destination, "statev2.sqlite");
  yield* fs.makeDirectory(source);
  yield* fs.copyFile(fixture, original);
  return { source, destination, backups, original, target };
});

function count(path: string, table: string) {
  using db = new NodeSqlite.DatabaseSync(path, { readOnly: true });
  return db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n;
}

function bindSession(db: NodeSqlite.DatabaseSync, threadId: string) {
  const updatedAt = "2026-12-01T00:00:00.000Z";
  const session = {
    id: "provider-session:provider-instance:claude:shared",
    driver: "claudeAgent",
    providerInstanceId: "claude",
    status: "stopped",
    cwd: "/tmp/project",
    model: null,
    capabilities: ClaudeProviderCapabilities,
    createdAt: updatedAt,
    updatedAt,
    lastError: null,
  };
  db.prepare(`INSERT INTO orchestration_v2_projection_provider_sessions
    (provider_session_id,thread_id,provider,status,updated_at,payload_json,driver,provider_instance_id)
    VALUES (?,?,'claude','stopped',?,?,'claudeAgent','claude')`).run(
    session.id,
    threadId,
    updatedAt,
    JSON.stringify(session),
  );
  db.prepare("INSERT INTO orchestration_v2_projection_provider_session_bindings VALUES (?,?)").run(
    session.id,
    threadId,
  );
}

const suite = it.layer(NodeServices.layer);
suite("T3 Code thread move", (it) => {
  it.effect(
    "backs up committed WAL data and merges history into an existing workspace before removing the source",
    () =>
      Effect.gen(function* () {
        const { source, destination, backups, original, target } = yield* paths;
        yield* Effect.void.pipe(Effect.provide(Sqlite.layerFromPath(target)));
        {
          using existing = new NodeSqlite.DatabaseSync(target);
          bindSession(existing, "local");
          existing.exec(`INSERT INTO projection_projects(project_id,title,workspace_root,scripts_json,created_at,updated_at)
          VALUES ('existing','Keep my title','/tmp/t3-launch-check-workspace','[]','2026-01-01','2026-01-01')`);
        }
        const file = "launch-check-other-01234567-89ab-4def-8123-456789abcdef.png";
        NodeFS.mkdirSync(NodePath.join(source, "attachments"));
        NodeFS.writeFileSync(NodePath.join(source, "attachments", file), "pixels");
        using writer = new NodeSqlite.DatabaseSync(original);
        bindSession(writer, "launch-check-other");
        writer.exec(`PRAGMA journal_mode=WAL;
        UPDATE orchestration_v2_projection_threads SET archived_at='2026-12-01T00:00:00.000Z',
          payload_json=json_set(payload_json,'$.archivedAt','2026-12-01T00:00:00.000Z') WHERE thread_id='launch-check-other'`);
        yield* moveT3Threads(source, destination, backups);
        assert.equal(count(original, "orchestration_v2_projection_threads"), 0);
        assert.equal(count(original, "projection_threads"), 0);
        assert.equal(count(original, "orchestration_v2_projection_messages"), 0);
        assert.equal(count(original, "projection_projects"), 1);
        assert.equal(
          count(
            NodePath.join(backups, "t3.sqlite"),
            "orchestration_v2_projection_threads WHERE archived_at IS NOT NULL",
          ),
          1,
        );
        assert.equal(count(NodePath.join(backups, "dockyard.sqlite"), "projection_projects"), 1);
        assert.equal(count(target, "projection_projects WHERE title='Keep my title'"), 1);
        assert.equal(
          count(
            target,
            "orchestration_v2_projection_threads WHERE project_id='existing' AND json_extract(payload_json,'$.projectId')='existing'",
          ),
          2,
        );
        assert.equal(count(target, "orchestration_v2_projection_messages"), 3);
        assert.equal(count(target, "orchestration_v2_projection_turn_items"), 3);
        assert.equal(
          count(target, "orchestration_v2_projection_provider_sessions WHERE thread_id='local'"),
          1,
        );
        assert.equal(count(target, "orchestration_v2_projection_provider_session_bindings"), 2);
        assert.equal(
          count(
            target,
            "orchestration_events WHERE event_type='thread.created' AND json_extract(payload_json,'$.projectId')='existing'",
          ),
          2,
        );
        for (const dir of [backups, destination]) {
          assert.equal(
            NodeFS.readFileSync(NodePath.join(dir, "attachments", file), "utf8"),
            "pixels",
          );
        }
        yield* moveT3Threads(source, destination, backups);
        assert.equal(count(target, "orchestration_v2_projection_threads"), 2);
      }),
  );

  it.effect(
    "leaves the source intact on lock contention, backup failure, or a conflicting thread",
    () =>
      Effect.gen(function* () {
        const { source, destination, backups, original, target } = yield* paths;
        {
          using owner = new NodeSqlite.DatabaseSync(NodePath.join(source, "server-owner.sqlite"));
          owner.exec("BEGIN EXCLUSIVE");
          const busy = yield* Effect.flip(moveT3Threads(source, destination, backups));
          assert.equal(busy._tag, "ServerAlreadyRunningError");
          assert.isFalse(NodeFS.existsSync(target));
        }
        yield* Effect.flip(moveT3Threads(source, destination, original));
        assert.equal(count(original, "orchestration_v2_projection_threads"), 2);
        NodeFS.copyFileSync(fixture, target);
        const conflict = yield* Effect.flip(moveT3Threads(source, destination, backups));
        assert.equal(conflict._tag, "ThreadMoveError");
        assert.equal(count(original, "orchestration_v2_projection_messages"), 3);
        assert.equal(count(target, "orchestration_v2_projection_messages"), 3);
      }),
  );

  it.effect("moves threads from a database T3 Code migrated further with its own numbering", () =>
    Effect.gen(function* () {
      const { source, destination, backups, original, target } = yield* paths;
      yield* Effect.void.pipe(Effect.provide(Sqlite.layerFromPath(original)));
      const dockyardOnly = [...DOCKYARD_ONLY_MIGRATION_IDS].join(",");
      const t3Migrations = migrationEntries.length - DOCKYARD_ONLY_MIGRATION_IDS.size;
      {
        // Leave the file as T3 Code does: no Dockyard tables, and ids without theirs in between.
        using db = new NodeSqlite.DatabaseSync(original);
        db.exec(`DROP TABLE orchestration_v2_projection_next_turn_messages;
          DROP TABLE side_panel_approvals;
          DROP INDEX orchestration_v2_projection_threads_thread_watches_idx;
          DROP INDEX orchestration_v2_mcp_event_watches_idx;
          DROP INDEX orchestration_v2_projection_threads_holds_idx;
          DELETE FROM effect_sql_migrations WHERE migration_id IN (${dockyardOnly});`);
        const renumber = db.prepare(
          "UPDATE effect_sql_migrations SET migration_id = ? WHERE migration_id = ?",
        );
        for (const [id] of migrationEntries) {
          if (DOCKYARD_ONLY_MIGRATION_IDS.has(id)) continue;
          const added = [...DOCKYARD_ONLY_MIGRATION_IDS].filter((own) => own < id).length;
          if (added > 0) renumber.run(id - added, id);
        }
        assert.equal(
          db.prepare("SELECT max(migration_id) AS id FROM effect_sql_migrations").get()?.id,
          t3Migrations,
        );
        db.exec("INSERT INTO effect_sql_migrations(migration_id,name) VALUES (999,'Newer')");
      }
      const newer = yield* Effect.flip(moveT3Threads(source, destination, backups));
      assert.equal(newer._tag === "ThreadMoveError" && newer.stage, "select");
      assert.isFalse(NodeFS.existsSync(backups));
      {
        using db = new NodeSqlite.DatabaseSync(original);
        db.exec("DELETE FROM effect_sql_migrations WHERE migration_id = 999");
      }
      yield* moveT3Threads(source, destination, backups);
      assert.equal(count(original, "orchestration_v2_projection_threads"), 0);
      assert.equal(count(original, "effect_sql_migrations"), t3Migrations);
      assert.equal(count(target, "orchestration_v2_projection_threads"), 2);
      assert.equal(count(target, "orchestration_v2_projection_messages"), 3);
      assert.equal(count(target, "effect_sql_migrations"), migrationEntries.length);
    }),
  );

  it.effect("splits a whole database between a new Dockyard database and T3 Code", () =>
    Effect.gen(function* () {
      const { source, destination, backups, original, target } = yield* paths;
      {
        using db = new NodeSqlite.DatabaseSync(original);
        bindSession(db, "launch-check-other");
        // A deleted thread keeps its rows in T3 Code, which still has its worktree to clean up.
        db.exec(`UPDATE orchestration_v2_projection_threads SET deleted_at='2026-12-01T00:00:00.000Z',
            payload_json=json_set(payload_json,'$.deletedAt','2026-12-01T00:00:00.000Z')
            WHERE thread_id='launch-check-other';
          INSERT INTO auth_pairing_links(id,credential,method,scopes,subject,created_at,expires_at)
            VALUES ('link','secret','one-time-token','[]','owner','2026-12-01','2026-12-02')`);
      }
      const steps: Array<string> = [];
      let last = 0;
      yield* moveT3Threads(source, destination, backups, {
        onProgress: ({ step, fraction }) => {
          assert.isAtLeast(fraction, last);
          last = fraction;
          if (steps.at(-1) !== step) steps.push(step);
        },
      });
      assert.deepEqual(steps, ["backup", "import", "verify", "remove"]);
      assert.equal(last, 1);

      const backup = NodePath.join(backups, "t3.sqlite");
      using saved = new NodeSqlite.DatabaseSync(backup, { readOnly: true });
      // Dockyard's own migrations can add columns.
      const rows = (path: string, table: string, threads: string) => {
        const columns = saved.prepare("SELECT name FROM pragma_table_info(?)").all(table);
        using db = new NodeSqlite.DatabaseSync(path, { readOnly: true });
        return db
          .prepare(
            `SELECT ${columns.map(({ name }) => name).join()} FROM ${table} WHERE ${threads} ORDER BY rowid`,
          )
          .all();
      };
      const stays = "thread_id = 'launch-check-other'";
      const moves = "thread_id <> 'launch-check-other'";
      for (const table of [
        "orchestration_v2_projection_threads",
        "orchestration_v2_projection_messages",
        "orchestration_v2_projection_turn_items",
        "orchestration_v2_projection_provider_session_bindings",
        "orchestration_v2_projection_provider_sessions",
      ]) {
        assert.deepEqual(rows(original, table, "true"), rows(backup, table, stays), table);
        assert.deepEqual(rows(target, table, "true"), rows(backup, table, moves), table);
      }
      assert.equal(count(original, "auth_pairing_links"), 1);
      assert.equal(count(target, "auth_pairing_links"), 0);
      assert.equal(
        count(
          original,
          "orchestration_events WHERE event_type = 'thread.deleted' AND stream_version = 0",
        ),
        1,
      );
    }),
  );

  it.effect("retains every original if Dockyard cannot decode an imported message", () =>
    Effect.gen(function* () {
      const { source, destination, backups, original } = yield* paths;
      {
        using db = new NodeSqlite.DatabaseSync(original);
        db.exec(
          "UPDATE orchestration_v2_projection_messages SET payload_json='{}' WHERE thread_id='launch-check-other'",
        );
      }
      const failure = yield* Effect.flip(moveT3Threads(source, destination, backups));
      assert.equal(failure._tag === "ThreadMoveError" && failure.stage, "verify");
      assert.equal(count(original, "orchestration_v2_projection_threads"), 2);
      assert.equal(count(original, "orchestration_v2_projection_messages"), 3);
    }),
  );

  it.effect("keeps T3 Code's database, and adds none, if removal fails", () =>
    Effect.gen(function* () {
      const { source, destination, backups, original, target } = yield* paths;
      {
        using db = new NodeSqlite.DatabaseSync(original);
        db.exec(`CREATE TRIGGER stop_removal BEFORE INSERT ON orchestration_events
          WHEN new.event_type = 'thread.deleted' BEGIN SELECT RAISE(ABORT,'cannot remove'); END`);
      }
      const failure = yield* Effect.flip(moveT3Threads(source, destination, backups));
      assert.equal(failure._tag === "ThreadMoveError" && failure.stage, "remove");
      assert.isFalse(NodeFS.existsSync(target));
      assert.deepEqual(
        NodeFS.readdirSync(source).filter((name) => name.includes("dockyard-move")),
        [],
      );
      for (const file of [original, NodePath.join(backups, "t3.sqlite")]) {
        assert.equal(count(file, "orchestration_v2_projection_messages"), 3);
        assert.equal(count(file, "orchestration_v2_projection_threads"), 2);
      }
    }),
  );
});
