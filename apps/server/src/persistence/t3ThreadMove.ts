// oxlint-disable effecttsgo/node-builtin-import -- Offline migration worker owns both native SQLite handles and their backup files.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { OrchestrationV2AppThreadJson } from "@t3tools/contracts/orchestrationV2";
import { MINI_ORB_THREAD_ID } from "@t3tools/contracts/realtimeVoice";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import {
  parseThreadSegmentFromAttachmentId,
  toSafeThreadAttachmentSegment,
} from "../attachmentStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ServerOwnership from "../serverOwnership.ts";
import { adoptT3MigrationHistory, planT3MigrationHistory } from "./adoptT3MigrationHistory.ts";
import { BUILD_MIGRATION_HEAD } from "./Migrations.ts";
import { initializeV2Database } from "./initializeV2Database.ts";
import * as Sqlite from "./Sqlite.ts";

const threads = "orchestration_v2_projection_threads";
// Counts and search are maintained by triggers. Never transplant queued effects, credentials,
// scheduled tasks, or environment state into the receiving server.
const historyTables = [
  threads,
  "orchestration_v2_projection_runs",
  "orchestration_v2_projection_run_attempts",
  "orchestration_v2_projection_nodes",
  "orchestration_v2_projection_provider_session_bindings",
  "orchestration_v2_projection_provider_threads",
  "orchestration_v2_projection_provider_turns",
  "orchestration_v2_projection_runtime_requests",
  "orchestration_v2_projection_messages",
  "orchestration_v2_projection_next_turn_messages",
  "orchestration_v2_projection_plans",
  "orchestration_v2_projection_turn_items",
  "orchestration_v2_turn_item_positions",
  "orchestration_v2_projection_subagents",
  "orchestration_v2_projection_checkpoint_scopes",
  "orchestration_v2_projection_checkpoints",
  "orchestration_v2_projection_context_handoffs",
  "orchestration_v2_legacy_imports",
  "projection_thread_messages",
  "projection_thread_pull_requests",
  "projection_thread_sessions",
  "projection_threads",
  "mcp_app_model_context",
];
const transfers = "orchestration_v2_projection_context_transfers";
const transferFilter = "source_thread_id IN moving OR target_thread_id IN moving";
const decodeThread = Schema.decodeUnknownSync(Schema.fromJsonString(OrchestrationV2AppThreadJson));

function checkDatabase(db: NodeSqlite.DatabaseSync) {
  if (db.prepare("PRAGMA quick_check(1)").get()?.quick_check !== "ok") {
    throw new Error("SQLite integrity check failed");
  }
}

function checkT3History(db: NodeSqlite.DatabaseSync) {
  const plan = planT3MigrationHistory(
    db
      .prepare("SELECT migration_id AS id, name FROM effect_sql_migrations")
      .all()
      .map((row) => ({ id: Number(row.id), name: String(row.name) })),
  );
  if (plan.reason !== undefined) throw new Error(plan.reason);
}

function checkDockyardHead(path: string) {
  using db = new NodeSqlite.DatabaseSync(path, { readOnly: true });
  const head = db
    .prepare("SELECT max(migration_id) AS head FROM effect_sql_migrations")
    .get()?.head;
  if (Number(head) > BUILD_MIGRATION_HEAD) throw new Error("Database is newer than this build");
}

async function snapshot(path: string, output: string) {
  using reader = new NodeSqlite.DatabaseSync(path, { readOnly: true });
  await NodeSqlite.backup(reader, output, { rate: 2048 });
  using saved = new NodeSqlite.DatabaseSync(output, { readOnly: true });
  checkDatabase(saved);
}

function copyAttachments(source: string, destination: string, backupDir: string, ids: string[]) {
  const from = NodePath.join(source, "attachments");
  if (!NodeFS.existsSync(from)) return;
  const segments = new Set(ids.map(toSafeThreadAttachmentSegment));
  const archived = NodePath.join(backupDir, "attachments");
  const to = NodePath.join(destination, "attachments");
  NodeFS.mkdirSync(archived);
  NodeFS.mkdirSync(to, { recursive: true });
  for (const entry of NodeFS.readdirSync(from, { withFileTypes: true })) {
    const segment = parseThreadSegmentFromAttachmentId(NodePath.parse(entry.name).name);
    if (segment === null || !segments.has(segment)) continue;
    if (!entry.isFile()) throw new Error("Unexpected attachment type");
    const saved = NodePath.join(archived, entry.name);
    const target = NodePath.join(to, entry.name);
    NodeFS.copyFileSync(NodePath.join(from, entry.name), saved, NodeFS.constants.COPYFILE_EXCL);
    if (!NodeFS.existsSync(target)) {
      NodeFS.copyFileSync(saved, target, NodeFS.constants.COPYFILE_EXCL);
    } else if (
      !NodeFS.lstatSync(target).isFile() ||
      !NodeFS.readFileSync(saved).equals(NodeFS.readFileSync(target))
    ) {
      throw new Error("Conflicting attachment");
    }
  }
}

function selectThreads(db: NodeSqlite.DatabaseSync) {
  // Run forks read through their parents, even after the parent was deleted.
  db.exec("CREATE TEMP TABLE moving(thread_id TEXT PRIMARY KEY)");
  db.prepare(`
    INSERT INTO moving
    WITH RECURSIVE history(id) AS (
      SELECT thread_id FROM ${threads} WHERE deleted_at IS NULL AND thread_id <> ?
      UNION
      SELECT parent.thread_id FROM history
      JOIN ${threads} child ON child.thread_id = history.id
      JOIN ${threads} parent ON parent.thread_id = json_extract(child.payload_json, '$.forkedFrom.threadId')
      WHERE json_extract(child.payload_json, '$.forkedFrom.type') = 'run'
    ) SELECT id FROM history
  `).run(MINI_ORB_THREAD_ID);
  return db
    .prepare("SELECT thread_id FROM moving")
    .all()
    .map((row) => String(row.thread_id));
}

function advanceSnapshot(db: NodeSqlite.DatabaseSync) {
  // Reconnecting clients need a fresh snapshot across an offline bulk change.
  db.exec(`
    INSERT INTO orchestration_v2_projection_metadata(projection_name, schema_version, last_sequence, updated_at)
    SELECT 'event-log-pruned-through', schema_version, (SELECT max(sequence) FROM orchestration_events), datetime('now')
    FROM orchestration_v2_projection_metadata WHERE projection_name = 'thread-projections'
    ON CONFLICT(projection_name) DO UPDATE SET last_sequence = excluded.last_sequence, updated_at = excluded.updated_at;
    UPDATE orchestration_v2_projection_metadata SET last_sequence = (SELECT max(sequence) FROM orchestration_events)
    WHERE projection_name = 'thread-projections';
  `);
}

function importHistory(db: NodeSqlite.DatabaseSync, staged: string, ids: string[]) {
  db.prepare("ATTACH DATABASE ? AS incoming").run(staged);
  db.exec(
    "PRAGMA synchronous = FULL; PRAGMA fullfsync = ON; PRAGMA cache_size = -65536; BEGIN IMMEDIATE",
  );
  db.exec("CREATE TEMP TABLE moving(thread_id TEXT PRIMARY KEY)");
  const select = db.prepare("INSERT INTO moving VALUES (?)");
  for (const id of ids) select.run(id);
  db.exec(`
    CREATE TEMP TABLE projects AS
    SELECT p.project_id, coalesce((
      SELECT existing.project_id FROM projection_projects existing
      WHERE existing.workspace_root = p.workspace_root AND existing.deleted_at IS NULL
      ORDER BY existing.project_id = p.project_id DESC, existing.created_at LIMIT 1
    ), p.project_id) AS target
    FROM incoming.projection_projects p
    WHERE p.project_id IN (SELECT project_id FROM incoming.${threads} WHERE thread_id IN moving);
  `);
  if (
    db
      .prepare(`SELECT 1 FROM incoming.${threads} t
    LEFT JOIN projects p USING(project_id) LEFT JOIN projection_projects existing ON existing.project_id = p.target
    JOIN incoming.projection_projects original ON original.project_id = t.project_id
    WHERE t.thread_id IN moving AND existing.project_id IS NOT NULL
      AND (existing.workspace_root <> original.workspace_root OR existing.deleted_at IS NOT NULL) LIMIT 1`)
      .get()
  ) {
    throw new Error("Conflicting project");
  }
  db.exec(`
    CREATE TEMP TABLE new_projects AS SELECT target FROM projects WHERE target NOT IN (SELECT project_id FROM projection_projects);
    INSERT INTO projection_projects SELECT * FROM incoming.projection_projects WHERE project_id IN new_projects;
  `);
  // Sessions belong to provider instances. Many threads in both homes can bind the same session.
  db.exec(`
    INSERT INTO orchestration_v2_projection_provider_sessions
    SELECT * FROM incoming.orchestration_v2_projection_provider_sessions
    WHERE thread_id IN moving OR provider_session_id IN (
      SELECT provider_session_id FROM incoming.orchestration_v2_projection_provider_session_bindings WHERE thread_id IN moving
    )
    ON CONFLICT(provider_session_id) DO NOTHING;
  `);
  const counts = new Map<string, number>();
  for (const table of [...historyTables, transfers]) {
    const where = table === transfers ? transferFilter : "thread_id IN moving";
    const expected = db
      .prepare(`SELECT count(*) AS n FROM incoming.${table} WHERE ${where}`)
      .get()?.n;
    const inserted = db
      .prepare(`INSERT INTO main.${table} SELECT * FROM incoming.${table} WHERE ${where}`)
      .run().changes;
    if (inserted !== expected) throw new Error("Incomplete history copy");
    counts.set(table, Number(expected));
  }
  db.exec(`
    UPDATE ${threads} SET project_id = p.target, payload_json = json_set(payload_json, '$.projectId', p.target)
      FROM projects p WHERE ${threads}.project_id = p.project_id AND p.project_id <> p.target AND thread_id IN moving;
    UPDATE projection_threads SET project_id = p.target FROM projects p
      WHERE projection_threads.project_id = p.project_id AND p.project_id <> p.target AND thread_id IN moving;
  `);
  // Preserve gaps in the pruned event stream and rebase its stored prompt references.
  const offset = Number(
    db.prepare("SELECT coalesce(max(sequence),0) AS n FROM orchestration_events").get()?.n,
  );
  db.prepare(`
    INSERT INTO orchestration_events(sequence, event_id, aggregate_kind, stream_id, stream_version, event_type,
      occurred_at, command_id, causation_event_id, correlation_id, actor_kind, payload_json, metadata_json, application_event_version)
    SELECT sequence + ?1, event_id, aggregate_kind, stream_id, stream_version, event_type,
      occurred_at, command_id, causation_event_id, correlation_id, actor_kind,
      CASE WHEN event_type IN ('subagent.updated','turn-item.updated') AND json_type(payload_json,'$.promptSequence') = 'integer'
        THEN json_set(payload_json,'$.promptSequence',json_extract(payload_json,'$.promptSequence') + ?1)
      WHEN event_type LIKE 'thread.%' AND json_extract(payload_json,'$.projectId') IN (SELECT project_id FROM projects WHERE target <> project_id)
        THEN json_set(payload_json,'$.projectId',(SELECT target FROM projects WHERE project_id = json_extract(payload_json,'$.projectId')))
      ELSE payload_json END, metadata_json, application_event_version
    FROM incoming.orchestration_events WHERE application_event_version = 2 AND
      ((aggregate_kind = 'thread' AND stream_id IN moving) OR (aggregate_kind = 'project' AND stream_id IN new_projects))
    ORDER BY sequence
  `).run({ "1": offset });
  advanceSnapshot(db);
  const verify = () => {
    for (const [table, count] of counts) {
      const where = table === transfers ? transferFilter : "thread_id IN moving";
      if (db.prepare(`SELECT count(*) AS n FROM main.${table} WHERE ${where}`).get()?.n !== count) {
        throw new Error("Incomplete thread history");
      }
    }
    let verified = 0;
    for (const row of db
      .prepare(`SELECT t.thread_id, t.project_id, t.payload_json, t.deleted_at
      FROM ${threads} t JOIN projection_projects p USING(project_id)
      WHERE t.thread_id IN moving AND (p.deleted_at IS NULL OR t.deleted_at IS NOT NULL)`)
      .iterate()) {
      const thread = decodeThread(row.payload_json);
      if (
        thread.id !== row.thread_id ||
        thread.projectId !== row.project_id ||
        (thread.deletedAt === null) !== (row.deleted_at === null)
      ) {
        throw new Error("Inconsistent imported thread");
      }
      verified++;
    }
    if (verified !== ids.length) throw new Error("Incomplete import");
  };
  verify();
  db.exec("COMMIT");
  checkDatabase(db);
  verify();
}

function removeHistory(db: NodeSqlite.DatabaseSync) {
  // T3's cleanup considers deleted projections permission to remove worktrees and checkpoint
  // refs. Leave only deletion events for reconnecting clients, never ownership tombstones.
  db.exec(`
    DELETE FROM orchestration_events WHERE aggregate_kind = 'thread' AND stream_id IN moving;
    INSERT INTO orchestration_events(event_id, aggregate_kind, stream_id, stream_version, event_type,
      occurred_at, actor_kind, payload_json, metadata_json, application_event_version)
    SELECT lower(hex(randomblob(16))), 'thread', thread_id, 0, 'thread.deleted',
      strftime('%Y-%m-%dT%H:%M:%fZ','now'), 'server',
      json_remove(json_set(payload_json, '$.deletedAt', strftime('%Y-%m-%dT%H:%M:%fZ','now'), '$.title', 'Deleted thread'), '$.guestShare'),
      '{}', 2 FROM ${threads} WHERE thread_id IN moving;
    DELETE FROM orchestration_command_receipts WHERE aggregate_kind = 'thread' AND aggregate_id IN moving;
    DELETE FROM ${transfers} WHERE ${transferFilter};
  `);
  const exists = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name = ?");
  for (const table of [
    ...historyTables.toReversed(),
    "orchestration_v2_thread_launch_workflows",
    "orchestration_v2_effect_outbox",
    "orchestration_v2_events",
    "orchestration_v2_command_receipts",
    "provider_session_runtime",
    "pending_settle_scripts",
  ]) {
    if (exists.get(table)) db.exec(`DELETE FROM ${table} WHERE thread_id IN moving`);
  }
  db.exec(`
    DELETE FROM orchestration_v2_projection_provider_sessions WHERE thread_id IN moving AND NOT EXISTS (
      SELECT 1 FROM orchestration_v2_projection_provider_session_bindings b
      WHERE b.provider_session_id = orchestration_v2_projection_provider_sessions.provider_session_id
    );
  `);
  if (db.prepare(`SELECT 1 FROM ${threads} WHERE thread_id IN moving LIMIT 1`).get()) {
    throw new Error("Incomplete source cleanup");
  }
  advanceSnapshot(db);
  db.exec("COMMIT");
}

export class ThreadMoveError extends Schema.TaggedError<ThreadMoveError>()("ThreadMoveError", {
  stage: Schema.String,
  cause: Schema.Defect(),
}) {}

export const moveT3Threads = Effect.fn("moveT3Threads")(function* (
  source: string,
  destination: string,
  backupDir: string,
  progress?: (step: "import" | "verify" | "remove") => void,
) {
  const fs = yield* FileSystem.FileSystem;
  const sourcePath = NodePath.join(source, "statev2.sqlite");
  const destinationPath = NodePath.join(destination, "statev2.sqlite");
  yield* ServerOwnership.holdServerOwnershipLock(NodePath.join(source, "server-runtime.json"));
  yield* ServerOwnership.holdServerOwnershipLock(NodePath.join(destination, "server-runtime.json"));
  const db = yield* Effect.acquireRelease(
    Effect.try({
      try: () => {
        if (!NodeFS.lstatSync(sourcePath).isFile()) throw new Error("Invalid source");
        return new NodeSqlite.DatabaseSync(sourcePath);
      },
      catch: (cause) => new ThreadMoveError({ stage: "open", cause }),
    }),
    (db) => Effect.sync(() => db.close()),
  );
  const ids = yield* Effect.try({
    try: () => {
      db.exec(
        "PRAGMA synchronous = FULL; PRAGMA fullfsync = ON; PRAGMA cache_size = -65536; BEGIN IMMEDIATE",
      );
      checkT3History(db);
      return selectThreads(db);
    },
    catch: (cause) => new ThreadMoveError({ stage: "select", cause }),
  });
  if (ids.length === 0) return;
  yield* fs.makeDirectory(backupDir, { mode: 0o700 });
  const backupPath = NodePath.join(backupDir, "t3.sqlite");
  yield* initializeV2Database(destinationPath);
  yield* Effect.tryPromise({
    try: async () => {
      await snapshot(sourcePath, backupPath);
      if (NodeFS.existsSync(destinationPath)) {
        checkDockyardHead(destinationPath);
        await snapshot(destinationPath, NodePath.join(backupDir, "dockyard.sqlite"));
      }
    },
    catch: (cause) => new ThreadMoveError({ stage: "backup", cause }),
  });
  progress?.("import");
  const workDir = yield* fs.makeTempDirectoryScoped({ directory: backupDir });
  const staged = NodePath.join(workDir, "staging.sqlite");
  yield* Effect.try({
    try: () => NodeFS.copyFileSync(backupPath, staged, NodeFS.constants.COPYFILE_FICLONE),
    catch: (cause) => new ThreadMoveError({ stage: "stage", cause }),
  });
  yield* adoptT3MigrationHistory().pipe(
    Effect.provide(NodeSqliteClient.layer({ filename: staged })),
  );
  for (const path of [staged, destinationPath]) {
    yield* Effect.void.pipe(Effect.provide(Sqlite.layerFromPath(path)));
  }
  yield* Effect.try({
    try: () => {
      copyAttachments(source, destination, backupDir, ids);
      using target = new NodeSqlite.DatabaseSync(destinationPath);
      importHistory(target, staged, ids);
    },
    catch: (cause) => new ThreadMoveError({ stage: "import", cause }),
  });
  progress?.("verify");
  const unreadable = yield* Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    return yield* projections.getUnreadableThreadIds();
  }).pipe(
    Effect.provide(
      ProjectionStore.layer.pipe(
        Layer.provide(Layer.merge(NodeCrypto.layerDigest, Sqlite.layerFromPath(destinationPath))),
      ),
    ),
  );
  const moved = new Set(ids);
  if (unreadable.some((id) => moved.has(id))) {
    return yield* new ThreadMoveError({
      stage: "verify",
      cause: new Error("Unreadable imported history"),
    });
  }
  progress?.("remove");
  yield* Effect.try({
    try: () => removeHistory(db),
    catch: (cause) => new ThreadMoveError({ stage: "remove", cause }),
  });
}, Effect.scoped);
