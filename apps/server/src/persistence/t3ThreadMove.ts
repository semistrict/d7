// oxlint-disable effecttsgo/node-builtin-import -- Offline migration worker owns both native SQLite handles and their backup files.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeStreamPromises from "node:stream/promises";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { OrchestrationV2AppThreadJson } from "@t3tools/contracts/orchestrationV2";
import type { ThreadMoveProgress } from "@t3tools/contracts/server";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import {
  parseThreadSegmentFromAttachmentId,
  toSafeThreadAttachmentSegment,
} from "../attachmentStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ServerOwnership from "../serverOwnership.ts";
import { adoptT3MigrationHistory, planT3MigrationHistory } from "./adoptT3MigrationHistory.ts";
import * as DatabaseMigrationProgress from "./DatabaseMigrationProgress.ts";
import { BUILD_MIGRATION_HEAD } from "./Migrations.ts";
import { initializeV2Database } from "./initializeV2Database.ts";
import {
  advanceSnapshot,
  beginOfflineWrite,
  HISTORY_TABLES,
  keepOnlyThreads,
  selectMovingThreads,
  THREADS,
  TRANSFERS,
  writeWithoutThreads,
} from "./splitThreadHistory.ts";
import * as Sqlite from "./Sqlite.ts";

const transferFilter = "source_thread_id IN moving OR target_thread_id IN moving";
const decodeThread = Schema.decodeUnknownSync(Schema.fromJsonString(OrchestrationV2AppThreadJson));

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

/** Leaves everything in the main file, so that it can be copied and replaced like any other. */
function settleDatabaseFile(path: string) {
  using db = new NodeSqlite.DatabaseSync(path);
  if (Number(db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get()?.busy) !== 0) {
    throw new Error("Another program is reading the database");
  }
}

const fileStamp = (path: string) => {
  const { mtimeNs, size } = NodeFS.statSync(path, { bigint: true });
  return `${mtimeNs}:${size}`;
};

/** Copies a settled database file, at once where the file system can share the data. */
async function copyDatabaseFile(from: string, to: string, onFraction?: (fraction: number) => void) {
  try {
    NodeFS.copyFileSync(
      from,
      to,
      NodeFS.constants.COPYFILE_EXCL | NodeFS.constants.COPYFILE_FICLONE_FORCE,
    );
    return;
  } catch {
    // Not every platform and file system can. A real problem fails the copy below as well.
    NodeFS.rmSync(to, { force: true });
  }
  const { size } = NodeFS.statSync(from);
  let copied = 0;
  await NodeStreamPromises.pipeline(
    NodeFS.createReadStream(from, { highWaterMark: 8 * 1024 * 1024 }),
    async function* (chunks) {
      for await (const chunk of chunks) {
        yield chunk;
        copied += chunk.length;
        onFraction?.(copied / size);
      }
    },
    NodeFS.createWriteStream(to, { flags: "wx", flush: true }),
  );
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

/** Checks that every moving thread is there, with its project. */
function checkThreads(db: NodeSqlite.DatabaseSync, expected: number) {
  let verified = 0;
  for (const row of db
    .prepare(`SELECT t.thread_id, t.project_id, t.payload_json, t.deleted_at
    FROM ${THREADS} t JOIN projection_projects p USING(project_id)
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
  if (verified !== expected) throw new Error("Incomplete import");
}

function importHistory(db: NodeSqlite.DatabaseSync, staged: string, ids: string[]) {
  db.prepare("ATTACH DATABASE ? AS incoming").run(staged);
  beginOfflineWrite(db, ids);
  db.exec(`
    CREATE TEMP TABLE projects AS
    SELECT p.project_id, coalesce((
      SELECT existing.project_id FROM projection_projects existing
      WHERE existing.workspace_root = p.workspace_root AND existing.deleted_at IS NULL
      ORDER BY existing.project_id = p.project_id DESC, existing.created_at LIMIT 1
    ), p.project_id) AS target
    FROM incoming.projection_projects p
    WHERE p.project_id IN (SELECT project_id FROM incoming.${THREADS} WHERE thread_id IN moving);
  `);
  if (
    db
      .prepare(`SELECT 1 FROM incoming.${THREADS} t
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
  for (const table of [...HISTORY_TABLES, TRANSFERS]) {
    const where = table === TRANSFERS ? transferFilter : "thread_id IN moving";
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
    UPDATE ${THREADS} SET project_id = p.target, payload_json = json_set(payload_json, '$.projectId', p.target)
      FROM projects p WHERE ${THREADS}.project_id = p.project_id AND p.project_id <> p.target AND thread_id IN moving;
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
      const where = table === TRANSFERS ? transferFilter : "thread_id IN moving";
      if (db.prepare(`SELECT count(*) AS n FROM main.${table} WHERE ${where}`).get()?.n !== count) {
        throw new Error("Incomplete thread history");
      }
    }
    checkThreads(db, ids.length);
  };
  verify();
  db.exec("COMMIT");
}

/** Moves a settled database to where an app reads it, in place of any that is there. */
function installDatabaseFile(from: string, path: string) {
  const file = NodeFS.openSync(from, "r+");
  NodeFS.fsyncSync(file);
  NodeFS.closeSync(file);
  // Empty once settled, and SQLite must not read them into the new file.
  for (const suffix of ["-wal", "-shm"]) NodeFS.rmSync(path + suffix, { force: true });
  NodeFS.renameSync(from, path);
}

export class ThreadMoveError extends Schema.TaggedError<ThreadMoveError>()("ThreadMoveError", {
  stage: Schema.String,
  cause: Schema.Defect(),
}) {}

// Each step's share of the whole, by the time it takes for a library of several gigabytes.
const STEP_SPANS = {
  backup: [0, 0.1],
  import: [0.1, 0.5],
  verify: [0.5, 0.85],
  remove: [0.85, 1],
} as const;

const migrateDatabase = Effect.fn("migrateDatabase")(
  function* (path: string, onFraction?: (fraction: number) => void) {
    const { current } = yield* DatabaseMigrationProgress.DatabaseMigrationProgress;
    yield* Ref.get(current).pipe(
      Effect.map((step) => step && onFraction?.((step.current - 1) / step.total)),
      Effect.repeat(Schedule.spaced("1 second")),
      Effect.forkScoped,
    );
    yield* Effect.void.pipe(Effect.provide(Sqlite.layerFromPath(path)));
  },
  Effect.scoped,
  Effect.provide(DatabaseMigrationProgress.layer),
);

/** The threads in a database that this build cannot show. */
export type FindUnreadableThreads = (
  path: string,
  onFraction: (fraction: number) => void,
) => Effect.Effect<ReadonlyArray<string>, ThreadMoveError>;

export const findUnreadableThreads = Effect.fn("findUnreadableThreads")(
  function* (
    _path: string,
    onFraction: (fraction: number) => void,
    stripe?: ProjectionStore.RowStripe,
  ) {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    return yield* projections.getUnreadableThreadIds({ stripe, onFraction });
  },
  (effect, path) =>
    effect.pipe(
      Effect.provide(
        ProjectionStore.layer.pipe(
          Layer.provide(
            Layer.merge(NodeCrypto.layerDigest, NodeSqliteClient.layer({ filename: path })),
          ),
        ),
      ),
      Effect.mapError((cause) => new ThreadMoveError({ stage: "verify", cause })),
    ),
);

export const moveT3Threads = Effect.fn("moveT3Threads")(function* (
  source: string,
  destination: string,
  backupDir: string,
  options: {
    readonly onProgress?: (progress: ThreadMoveProgress) => void;
    readonly findUnreadable?: FindUnreadableThreads;
  } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const sourcePath = NodePath.join(source, "statev2.sqlite");
  const destinationPath = NodePath.join(destination, "statev2.sqlite");
  const report = (step: ThreadMoveProgress["step"], within: number) => {
    const [start, end] = STEP_SPANS[step];
    options.onProgress?.({ step, fraction: start + (end - start) * within });
  };
  const attempt = <A>(stage: string, run: () => A | Promise<A>) =>
    Effect.tryPromise({
      try: async () => run(),
      catch: (cause) => new ThreadMoveError({ stage, cause }),
    });

  yield* ServerOwnership.holdServerOwnershipLock(NodePath.join(source, "server-runtime.json"));
  yield* ServerOwnership.holdServerOwnershipLock(NodePath.join(destination, "server-runtime.json"));
  yield* attempt("open", () => {
    if (!NodeFS.lstatSync(sourcePath).isFile()) throw new Error("Invalid source");
  });
  const ids = yield* attempt("select", () => {
    using db = new NodeSqlite.DatabaseSync(sourcePath, { readOnly: true });
    checkT3History(db);
    return selectMovingThreads(db);
  });
  if (ids.length === 0) return;

  report("backup", 0);
  yield* fs.makeDirectory(backupDir, { mode: 0o700 });
  const backupPath = NodePath.join(backupDir, "t3.sqlite");
  yield* initializeV2Database(destinationPath);
  const merging = NodeFS.existsSync(destinationPath);
  const sourceStamp = yield* attempt("backup", async () => {
    settleDatabaseFile(sourcePath);
    const stamp = fileStamp(sourcePath);
    await copyDatabaseFile(sourcePath, backupPath, (fraction) => report("backup", fraction));
    if (merging) {
      checkDockyardHead(destinationPath);
      settleDatabaseFile(destinationPath);
      await copyDatabaseFile(destinationPath, NodePath.join(backupDir, "dockyard.sqlite"));
    }
    return stamp;
  });

  report("import", 0);
  const workDir = yield* fs.makeTempDirectoryScoped({ directory: backupDir });
  const staged = NodePath.join(workDir, "staging.sqlite");
  yield* attempt("stage", () => copyDatabaseFile(backupPath, staged));
  yield* adoptT3MigrationHistory().pipe(
    Effect.provide(NodeSqliteClient.layer({ filename: staged })),
  );
  yield* migrateDatabase(staged, (fraction) => report("import", fraction / 2));
  if (merging) yield* migrateDatabase(destinationPath);
  report("import", 0.5);
  yield* attempt("import", () => {
    copyAttachments(source, destination, backupDir, ids);
    using db = new NodeSqlite.DatabaseSync(merging ? destinationPath : staged);
    if (merging) importHistory(db, staged, ids);
    else {
      keepOnlyThreads(db, ids);
      checkThreads(db, ids.length);
    }
  });

  report("verify", 0);
  const imported = merging ? destinationPath : staged;
  const unreadable = yield* (options.findUnreadable ?? findUnreadableThreads)(
    imported,
    (fraction) => report("verify", fraction),
  );
  const moved = new Set(ids);
  if (unreadable.some((id) => moved.has(id))) {
    return yield* new ThreadMoveError({
      stage: "verify",
      cause: new Error("Unreadable imported history"),
    });
  }

  report("remove", 0);
  yield* attempt("remove", () => {
    // Beside the original, as only a rename within one file system replaces it in one step.
    const remainder = `${sourcePath}.dockyard-move`;
    NodeFS.rmSync(remainder, { force: true });
    try {
      writeWithoutThreads(backupPath, remainder, ids);
      NodeFS.chmodSync(remainder, NodeFS.statSync(sourcePath).mode);
      settleDatabaseFile(sourcePath);
      if (fileStamp(sourcePath) !== sourceStamp) throw new Error("T3 Code changed during the move");
      if (!merging) {
        settleDatabaseFile(staged);
        installDatabaseFile(staged, destinationPath);
      }
      installDatabaseFile(remainder, sourcePath);
    } finally {
      NodeFS.rmSync(remainder, { force: true });
    }
  });
  report("remove", 1);
}, Effect.scoped);
