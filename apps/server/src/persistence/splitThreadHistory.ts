import * as NodeSqlite from "node:sqlite";

import { MINI_ORB_THREAD_ID } from "@t3tools/contracts/realtimeVoice";

export const THREADS = "orchestration_v2_projection_threads";
export const TRANSFERS = "orchestration_v2_projection_context_transfers";
const PROVIDER_SESSIONS = "orchestration_v2_projection_provider_sessions";

// Rows of one thread, parents before the rows whose triggers read them. Never add queued effects,
// credentials, scheduled tasks, or environment state: they must not reach the receiving server.
export const HISTORY_TABLES = [
  THREADS,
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

// Queued work of one thread. It ends with the thread rather than moving with it.
const THREAD_WORK_TABLES = [
  "orchestration_v2_thread_launch_workflows",
  "orchestration_v2_effect_outbox",
  "orchestration_v2_events",
  "orchestration_v2_command_receipts",
  "provider_session_runtime",
  "pending_settle_scripts",
];

// Triggers fill these from the history tables, as they do the message search.
const DERIVED_TABLES = [
  "orchestration_v2_projection_turn_item_counts",
  "orchestration_v2_projection_thread_item_counts",
  "orchestration_v2_projection_turn_item_ordinal_buckets",
];

const OFFLINE_WRITE =
  "PRAGMA synchronous = FULL; PRAGMA fullfsync = ON; PRAGMA cache_size = -262144;";

export function beginOfflineWrite(db: NodeSqlite.DatabaseSync, movingIds: ReadonlyArray<string>) {
  db.exec(`${OFFLINE_WRITE} BEGIN IMMEDIATE; CREATE TEMP TABLE moving(thread_id TEXT PRIMARY KEY)`);
  const insert = db.prepare("INSERT INTO moving VALUES (?)");
  for (const id of movingIds) insert.run(id);
}

export function selectMovingThreads(db: NodeSqlite.DatabaseSync): string[] {
  // Run forks read through their parents, even after the parent was deleted.
  return db
    .prepare(`
      WITH RECURSIVE history(id) AS (
        SELECT thread_id FROM ${THREADS} WHERE deleted_at IS NULL AND thread_id <> ?
        UNION
        SELECT parent.thread_id FROM history
        JOIN ${THREADS} child ON child.thread_id = history.id
        JOIN ${THREADS} parent ON parent.thread_id = json_extract(child.payload_json, '$.forkedFrom.threadId')
        WHERE json_extract(child.payload_json, '$.forkedFrom.type') = 'run'
      ) SELECT id FROM history
    `)
    .all(MINI_ORB_THREAD_ID)
    .map((row) => String(row.id));
}

/** Makes reconnecting clients take a fresh snapshot, as they missed an offline bulk change. */
export function advanceSnapshot(db: NodeSqlite.DatabaseSync) {
  db.exec(`
    INSERT INTO orchestration_v2_projection_metadata(projection_name, schema_version, last_sequence, updated_at)
    SELECT 'event-log-pruned-through', schema_version, (SELECT coalesce(max(sequence), 0) FROM orchestration_events), datetime('now')
    FROM orchestration_v2_projection_metadata WHERE projection_name = 'thread-projections'
    ON CONFLICT(projection_name) DO UPDATE SET last_sequence = excluded.last_sequence, updated_at = excluded.updated_at;
    UPDATE orchestration_v2_projection_metadata SET last_sequence = (SELECT coalesce(max(sequence), 0) FROM orchestration_events)
    WHERE projection_name = 'thread-projections';
  `);
}

/** Tables with rows of their own: neither virtual, nor behind a virtual one, nor SQLite's. */
function ordinaryTables(db: NodeSqlite.DatabaseSync, schema: string): string[] {
  return db
    .prepare(
      "SELECT name FROM pragma_table_list WHERE schema = ? AND type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'",
    )
    .all(schema)
    .map((row) => String(row.name));
}

/**
 * Reduces a copy of a whole database to the history of the moving threads, so that it can become
 * another server's database. That spares inserting gigabytes of rows into two dozen indexes.
 */
export function keepOnlyThreads(db: NodeSqlite.DatabaseSync, movingIds: ReadonlyArray<string>) {
  beginOfflineWrite(db, movingIds);
  const kept = new Set([
    ...HISTORY_TABLES,
    ...DERIVED_TABLES,
    TRANSFERS,
    PROVIDER_SESSIONS,
    "projection_projects",
    "orchestration_events",
    "orchestration_v2_projection_metadata",
    "effect_sql_migrations",
  ]);
  for (const table of ordinaryTables(db, "main")) {
    if (!kept.has(table)) db.exec(`DELETE FROM ${table}`);
  }
  // The subquery reads one small index; the rows themselves are gigabytes.
  for (const table of HISTORY_TABLES.toReversed()) {
    db.exec(
      `DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE (thread_id IN moving) IS NOT TRUE)`,
    );
  }
  db.exec(`
    DELETE FROM ${TRANSFERS} WHERE (source_thread_id IN moving OR target_thread_id IN moving) IS NOT TRUE;
    DELETE FROM ${PROVIDER_SESSIONS} WHERE (thread_id IN moving) IS NOT TRUE AND provider_session_id NOT IN (
      SELECT provider_session_id FROM orchestration_v2_projection_provider_session_bindings
    );
    DELETE FROM projection_projects WHERE project_id NOT IN (SELECT project_id FROM ${THREADS});
    DELETE FROM orchestration_events WHERE application_event_version <> 2;
    DELETE FROM orchestration_events WHERE sequence IN (
      SELECT sequence FROM orchestration_events WHERE (
        (aggregate_kind = 'thread' AND stream_id IN moving)
        OR (aggregate_kind = 'project' AND stream_id IN (SELECT project_id FROM projection_projects))
      ) IS NOT TRUE
    );
    DELETE FROM orchestration_v2_projection_metadata WHERE projection_name <> 'thread-projections';
  `);
  advanceSnapshot(db);
  db.exec("COMMIT");
}

/**
 * Writes a database holding everything in `sourcePath` except the moving threads. It is small, so
 * this is far quicker than deleting them in place, and the space they took is freed too.
 */
export function writeWithoutThreads(
  sourcePath: string,
  outputPath: string,
  movingIds: ReadonlyArray<string>,
) {
  // Rows are copied table by table, so a child can come before its parent.
  using db = new NodeSqlite.DatabaseSync(outputPath, { enableForeignKeyConstraints: false });
  db.exec("PRAGMA auto_vacuum = INCREMENTAL");
  db.prepare("ATTACH DATABASE ? AS source").run(sourcePath);
  beginOfflineWrite(db, movingIds);
  const schema = db
    .prepare(`
      SELECT sql FROM source.sqlite_schema
      WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'
        AND name NOT IN (SELECT name FROM pragma_table_list WHERE schema = 'source' AND type = 'shadow')
      ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 ELSE 2 END, rowid
    `)
    .all();
  for (const { sql } of schema) db.exec(String(sql));

  const tables = ordinaryTables(db, "source");
  const threadTables = new Set([...HISTORY_TABLES, ...THREAD_WORK_TABLES]);
  const movingRows = new Map([
    ["orchestration_events", "aggregate_kind = 'thread' AND stream_id IN moving"],
    ["orchestration_command_receipts", "aggregate_kind = 'thread' AND aggregate_id IN moving"],
    [TRANSFERS, "source_thread_id IN moving OR target_thread_id IN moving"],
    // Kept while a staying thread is bound to it. The bindings are copied before this.
    [
      PROVIDER_SESSIONS,
      `thread_id IN moving AND provider_session_id NOT IN (
        SELECT provider_session_id FROM main.orchestration_v2_projection_provider_session_bindings)`,
    ],
  ]);
  const historyFirst = [...HISTORY_TABLES, ...tables.filter((t) => !HISTORY_TABLES.includes(t))];
  for (const table of historyFirst) {
    // T3 Code may lack a table this build knows.
    if (!tables.includes(table) || DERIVED_TABLES.includes(table)) continue;
    const moving = threadTables.has(table) ? "thread_id IN moving" : movingRows.get(table);
    db.exec(
      moving === undefined
        ? `INSERT INTO main.${table} SELECT * FROM source.${table}`
        : `INSERT INTO main.${table} SELECT * FROM source.${table} WHERE rowid IN (
            SELECT rowid FROM source.${table} WHERE (${moving}) IS NOT TRUE)`,
    );
  }
  // T3's cleanup considers deleted projections permission to remove worktrees and checkpoint
  // refs. Leave only deletion events for reconnecting clients, never ownership tombstones.
  db.exec(`
    DELETE FROM main.sqlite_sequence;
    INSERT INTO main.sqlite_sequence SELECT * FROM source.sqlite_sequence;
    INSERT INTO main.orchestration_events(event_id, aggregate_kind, stream_id, stream_version, event_type,
      occurred_at, actor_kind, payload_json, metadata_json, application_event_version)
    SELECT lower(hex(randomblob(16))), 'thread', thread_id, 0, 'thread.deleted',
      strftime('%Y-%m-%dT%H:%M:%fZ','now'), 'server',
      json_remove(json_set(payload_json, '$.deletedAt', strftime('%Y-%m-%dT%H:%M:%fZ','now'), '$.title', 'Deleted thread'), '$.guestShare'),
      '{}', 2 FROM source.${THREADS} WHERE thread_id IN moving;
  `);
  advanceSnapshot(db);
  db.exec("COMMIT");
}
