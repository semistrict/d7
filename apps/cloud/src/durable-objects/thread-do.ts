/** Per-thread authority DO running `orchestration-v2` on isolated DO SQLite with seq-acked harness/PTY resume and migration import. */
import type { ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  ActiveHarnessSummary,
  ActivePtySummary,
  HarnessId,
  HostId,
  MigrationSqlRow,
  MigrationThreadBundle,
  MigrationThreadImportResult,
  MigrationThreadVerifySummary,
  PtyId,
  ShellThreadHeader,
  ShellThreadStatus,
  ThreadClientEvent,
} from "@t3tools/contracts/hostRunner";
import type { DoSqlStorage } from "@t3tools/shared/doSqliteClient";
import { DurableObject } from "cloudflare:workers";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { makeDoServerCoreRuntime } from "../../../server/src/cloudflare/doRuntime.ts";
import { runSqlMigrations } from "../db/migrate.ts";
import type { AppEnv } from "../env.ts";
import { randomToken } from "../lib/crypto.ts";

type ThreadMetaRow = {
  readonly owner: string;
  readonly shell_id: string;
  readonly thread_id: string;
  readonly project_id: string;
  readonly host_id: string;
  readonly workspace_path: string;
  readonly title: string;
  readonly status: ShellThreadStatus;
  readonly unread_count: number;
  readonly last_message_preview: string;
  readonly created_at: string;
  readonly updated_at: string;
  readonly archived_at: string | null;
  readonly deleted_at: string | null;
  readonly migration_state: "native" | "pending" | "migrated";
};

type ThreadHarnessRunRow = {
  readonly harness_id: string;
  readonly run_id: string;
  readonly host_id: string;
  readonly command: string;
  readonly status: "running" | "completed" | "failed";
  readonly last_acked_seq: number;
  readonly exit_code: number | null;
  readonly signal: string | null;
  readonly started_at: string;
  readonly finished_at: string | null;
};

type ThreadHarnessChunkRow = {
  readonly harness_id: string;
  readonly seq: number;
  readonly stream: "stdout" | "stderr";
  readonly data: string;
  readonly created_at: string;
};

type ThreadPtyRow = {
  readonly pty_id: string;
  readonly host_id: string;
  readonly cwd: string;
  readonly cols: number;
  readonly rows: number;
  readonly status: "running" | "exited";
  readonly last_acked_seq: number;
  readonly exit_code: number | null;
  readonly started_at: string;
  readonly finished_at: string | null;
};

type ThreadMcpAuditRow = {
  readonly call_id: string;
  readonly run_id: string;
  readonly method: string;
  readonly params_json: string;
  readonly result_json: string | null;
  readonly error: string | null;
  readonly created_at: string;
};

type ThreadMigrationRow = {
  readonly digest: string;
  readonly compacted_old_steps: number;
  readonly imported_at: string;
};

type TableInfoRow = {
  readonly name: string;
};

export interface CreateThreadInput {
  readonly owner: string;
  readonly shellId: string;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly hostId: HostId;
  readonly workspacePath: string;
  readonly title: string;
}

export interface StartHarnessTurnInput {
  readonly runId?: RunId;
  readonly harnessId?: HarnessId;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env?: Record<string, string>;
  readonly initialStdin?: string;
}

export interface StartPtyInput {
  readonly ptyId?: PtyId;
  readonly shell?: string;
  readonly args?: ReadonlyArray<string>;
  readonly cols?: number;
  readonly rows?: number;
  readonly env?: Record<string, string>;
}

export interface ThreadSnapshot {
  readonly header: ShellThreadHeader;
  readonly runs: ReadonlyArray<{
    readonly harnessId: HarnessId;
    readonly runId: RunId;
    readonly hostId: HostId;
    readonly command: string;
    readonly status: "running" | "completed" | "failed";
    readonly lastAckedSeq: number;
    readonly exitCode: number | null;
    readonly signal: string | null;
    readonly startedAt: string;
    readonly finishedAt: string | null;
  }>;
  readonly chunks: ReadonlyArray<{
    readonly harnessId: HarnessId;
    readonly seq: number;
    readonly stream: "stdout" | "stderr";
    readonly data: string;
    readonly createdAt: string;
  }>;
  readonly ptys: ReadonlyArray<{
    readonly ptyId: PtyId;
    readonly hostId: HostId;
    readonly cwd: string;
    readonly cols: number;
    readonly rows: number;
    readonly status: "running" | "exited";
    readonly lastAckedSeq: number;
    readonly exitCode: number | null;
  }>;
  readonly mcpCalls: ReadonlyArray<{
    readonly callId: string;
    readonly runId: RunId;
    readonly method: string;
    readonly params: unknown;
    readonly result: unknown;
    readonly error: string | null;
    readonly createdAt: string;
  }>;
}

const ALLOWED_MIGRATION_TABLES = new Set([
  "projection_projects",
  "orchestration_v2_projection_threads",
  "orchestration_v2_projection_provider_sessions",
  "orchestration_v2_projection_runs",
  "orchestration_v2_projection_nodes",
  "orchestration_v2_projection_messages",
  "orchestration_v2_projection_turn_items",
  "orchestration_v2_projection_checkpoints",
  "orchestration_v2_projection_plans",
]);

function previewSnippet(text: string): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  return collapsed.length > 160 ? `${collapsed.slice(0, 157)}...` : collapsed;
}

function toSqlValue(value: unknown): string | number | null | ArrayBuffer {
  if (value === null || value === undefined) return null;
  if (typeof value === "string" || typeof value === "number") return value;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (value instanceof ArrayBuffer) return value;
  return JSON.stringify(value);
}

export class ThreadDO extends DurableObject<AppEnv> {
  readonly #sql: DoSqlStorage;
  #serverRuntime: ReturnType<typeof makeDoServerCoreRuntime> | null = null;
  #orchestrationReady = false;

  constructor(ctx: DurableObjectState, env: AppEnv) {
    super(ctx, env);
    this.#sql = ctx.storage.sql as unknown as DoSqlStorage;
    runSqlMigrations(ctx.storage.sql, [
      {
        id: "001_thread_do_meta",
        statements: [
          `CREATE TABLE IF NOT EXISTS d7_thread_meta (
            id INTEGER PRIMARY KEY CHECK(id = 1),
            owner TEXT NOT NULL,
            shell_id TEXT NOT NULL,
            thread_id TEXT NOT NULL,
            project_id TEXT NOT NULL,
            host_id TEXT NOT NULL,
            workspace_path TEXT NOT NULL,
            title TEXT NOT NULL,
            status TEXT NOT NULL,
            unread_count INTEGER NOT NULL DEFAULT 0,
            last_message_preview TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            archived_at TEXT,
            deleted_at TEXT
          )`,
          `CREATE TABLE IF NOT EXISTS d7_thread_harness_runs (
            harness_id TEXT PRIMARY KEY,
            run_id TEXT NOT NULL,
            host_id TEXT NOT NULL,
            command TEXT NOT NULL,
            status TEXT NOT NULL,
            last_acked_seq INTEGER NOT NULL DEFAULT 0,
            exit_code INTEGER,
            signal TEXT,
            started_at TEXT NOT NULL,
            finished_at TEXT
          )`,
          `CREATE TABLE IF NOT EXISTS d7_thread_harness_chunks (
            harness_id TEXT NOT NULL,
            seq INTEGER NOT NULL,
            stream TEXT NOT NULL,
            data TEXT NOT NULL,
            created_at TEXT NOT NULL,
            PRIMARY KEY (harness_id, seq)
          )`,
          `CREATE TABLE IF NOT EXISTS d7_thread_mcp_audit (
            call_id TEXT PRIMARY KEY,
            run_id TEXT NOT NULL,
            method TEXT NOT NULL,
            params_json TEXT NOT NULL,
            result_json TEXT,
            error TEXT,
            created_at TEXT NOT NULL
          )`,
        ],
      },
      {
        id: "002_thread_do_pty_and_migration",
        statements: [
          `ALTER TABLE d7_thread_meta ADD COLUMN migration_state TEXT NOT NULL DEFAULT 'native'`,
          `CREATE TABLE IF NOT EXISTS d7_thread_migration (
            id INTEGER PRIMARY KEY CHECK(id = 1),
            digest TEXT NOT NULL,
            compacted_old_steps INTEGER NOT NULL DEFAULT 0,
            imported_at TEXT NOT NULL
          )`,
          `CREATE TABLE IF NOT EXISTS d7_thread_ptys (
            pty_id TEXT PRIMARY KEY,
            host_id TEXT NOT NULL,
            cwd TEXT NOT NULL,
            cols INTEGER NOT NULL,
            rows INTEGER NOT NULL,
            status TEXT NOT NULL,
            last_acked_seq INTEGER NOT NULL DEFAULT 0,
            exit_code INTEGER,
            started_at TEXT NOT NULL,
            finished_at TEXT
          )`,
        ],
      },
    ]);
  }

  /** Lazily boots the real `apps/server` Orchestration V2 core on this thread's isolated SQLite DB. */
  async ensureOrchestrationCore(): Promise<{
    readonly latestMigration: number;
    readonly pageCount: number;
  }> {
    if (!this.#serverRuntime) {
      this.#serverRuntime = makeDoServerCoreRuntime({
        sql: this.#sql,
        transactionSync: (fn) => this.ctx.storage.transactionSync(fn),
      });
    }
    const result = await this.#serverRuntime.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const migrationRows = yield* sql<{ readonly latest: number }>`
          SELECT MAX(migration_id) AS latest FROM effect_sql_migrations
        `;
        const pageRows = yield* sql<{ readonly page_count: number }>`PRAGMA page_count`;
        return {
          latestMigration: Number(migrationRows[0]?.latest ?? 0),
          pageCount: Number(pageRows[0]?.page_count ?? 0),
        };
      }),
    );
    this.#orchestrationReady = true;
    return result;
  }

  #insertDynamicRows(tableName: string, rows: ReadonlyArray<MigrationSqlRow>): number {
    if (rows.length === 0) return 0;
    if (!ALLOWED_MIGRATION_TABLES.has(tableName)) {
      throw new Error(`Disallowed migration target table: ${tableName}`);
    }
    const tableCols = this.ctx.storage.sql
      .exec<TableInfoRow>(`PRAGMA table_info(${tableName})`)
      .toArray()
      .map((row) => row.name);
    const allowedSet = new Set(tableCols);
    if (allowedSet.size === 0) return 0;

    let inserted = 0;
    for (const row of rows) {
      const cols: Array<string> = [];
      const values: Array<string | number | null | ArrayBuffer> = [];
      for (const [key, val] of Object.entries(row)) {
        if (!allowedSet.has(key)) continue;
        cols.push(key);
        values.push(toSqlValue(val));
      }
      if (cols.length === 0) continue;
      const placeholders = cols.map(() => "?").join(", ");
      this.ctx.storage.sql.exec(
        `INSERT OR REPLACE INTO ${tableName} (${cols.join(", ")}) VALUES (${placeholders})`,
        ...values,
      );
      inserted += 1;
    }
    return inserted;
  }

  #readMeta(): ThreadMetaRow | null {
    const rows = this.ctx.storage.sql
      .exec<ThreadMetaRow>(
        `SELECT owner, shell_id, thread_id, project_id, host_id, workspace_path, title, status,
                unread_count, last_message_preview, created_at, updated_at, archived_at, deleted_at,
                migration_state
         FROM d7_thread_meta WHERE id = 1`,
      )
      .toArray();
    return rows[0] ?? null;
  }

  #toHeader(meta: ThreadMetaRow): ShellThreadHeader {
    return {
      threadId: meta.thread_id as ThreadId,
      projectId: meta.project_id as ProjectId,
      hostId: meta.host_id as HostId,
      workspacePath: meta.workspace_path,
      title: meta.title,
      status: meta.status,
      unreadCount: meta.unread_count,
      lastMessagePreview: meta.last_message_preview,
      createdAt: meta.created_at,
      updatedAt: meta.updated_at,
      archivedAt: meta.archived_at,
      deletedAt: meta.deleted_at,
      migrationState: meta.migration_state,
    };
  }

  #broadcast(event: ThreadClientEvent): void {
    const payload = JSON.stringify(event);
    for (const ws of this.ctx.getWebSockets("client")) {
      if (ws.readyState !== 1) continue;
      try {
        ws.send(payload);
      } catch {
        // Ignore broken sockets.
      }
    }
  }

  async #syncShellHeader(): Promise<ShellThreadHeader | null> {
    const meta = this.#readMeta();
    if (!meta) return null;
    const header = this.#toHeader(meta);
    const shellNamespace = this.env.SHELL_DO;
    if (shellNamespace) {
      await Promise.resolve(shellNamespace.getByName(meta.shell_id).upsertThreadHeader(header));
    }
    return header;
  }

  async create(input: CreateThreadInput): Promise<ShellThreadHeader> {
    const now = new Date().toISOString();
    this.ctx.storage.sql.exec(
      `INSERT INTO d7_thread_meta (
         id, owner, shell_id, thread_id, project_id, host_id, workspace_path,
         title, status, unread_count, last_message_preview, created_at, updated_at, migration_state
       ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, 'idle', 0, '', ?, ?, 'native')
       ON CONFLICT(id) DO UPDATE SET
         host_id = excluded.host_id,
         workspace_path = excluded.workspace_path,
         title = excluded.title,
         updated_at = excluded.updated_at`,
      input.owner,
      input.shellId,
      input.threadId,
      input.projectId,
      input.hostId,
      input.workspacePath,
      input.title,
      now,
      now,
    );
    const header = await this.#syncShellHeader();
    if (!header) throw new Error("Failed to create thread metadata");
    return header;
  }

  /**
   * Idempotently imports a thread's full `statev2.sqlite` projection rows into this thread's
   * isolated DO SQLite database and marks the thread `migrated` in `ShellDO`.
   */
  async importMigratedThread(
    bundle: MigrationThreadBundle,
    owner: string,
    shellId: string,
  ): Promise<MigrationThreadImportResult> {
    const existingMeta = this.#readMeta();
    if (existingMeta && existingMeta.owner !== owner) {
      throw new Error("Thread belongs to another account");
    }

    const existingMigration = this.ctx.storage.sql
      .exec<ThreadMigrationRow>(
        "SELECT digest, compacted_old_steps, imported_at FROM d7_thread_migration WHERE id = 1",
      )
      .toArray()[0];

    if (existingMigration && existingMigration.digest === bundle.digest) {
      return {
        threadId: bundle.threadId,
        status: "already_current",
        digest: bundle.digest,
        counts: {
          runs: bundle.runs.length,
          nodes: bundle.nodes.length,
          messages: bundle.messages.length,
          turnItems: bundle.turnItems.length,
          checkpoints: bundle.checkpoints.length,
          plans: bundle.plans.length,
        },
      };
    }

    await this.ensureOrchestrationCore();
    const now = new Date().toISOString();

    const counts = this.ctx.storage.transactionSync(() => {
      // Ensure parent project row exists for FK satisfaction when `PRAGMA foreign_keys = ON`.
      this.#insertDynamicRows("projection_projects", [
        {
          project_id: bundle.projectId,
          title: bundle.workspacePath.split("/").pop() || bundle.projectId,
          workspace_root: bundle.workspacePath,
          scripts_json: "[]",
          created_at: bundle.createdAt,
          updated_at: bundle.updatedAt,
        },
      ]);
      this.#insertDynamicRows("orchestration_v2_projection_threads", [bundle.threadRow]);
      this.#insertDynamicRows(
        "orchestration_v2_projection_provider_sessions",
        bundle.providerSessions,
      );
      const runs = this.#insertDynamicRows("orchestration_v2_projection_runs", bundle.runs);
      const nodes = this.#insertDynamicRows("orchestration_v2_projection_nodes", bundle.nodes);
      const messages = this.#insertDynamicRows(
        "orchestration_v2_projection_messages",
        bundle.messages,
      );
      const turnItems = this.#insertDynamicRows(
        "orchestration_v2_projection_turn_items",
        bundle.turnItems,
      );
      const checkpoints = this.#insertDynamicRows(
        "orchestration_v2_projection_checkpoints",
        bundle.checkpoints,
      );
      const plans = this.#insertDynamicRows("orchestration_v2_projection_plans", bundle.plans);

      this.ctx.storage.sql.exec(
        `INSERT INTO d7_thread_meta (
           id, owner, shell_id, thread_id, project_id, host_id, workspace_path,
           title, status, unread_count, last_message_preview, created_at, updated_at,
           archived_at, deleted_at, migration_state
         ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, 'migrated')
         ON CONFLICT(id) DO UPDATE SET
           project_id = excluded.project_id,
           host_id = excluded.host_id,
           workspace_path = excluded.workspace_path,
           title = excluded.title,
           status = excluded.status,
           last_message_preview = excluded.last_message_preview,
           updated_at = excluded.updated_at,
           archived_at = excluded.archived_at,
           deleted_at = excluded.deleted_at,
           migration_state = 'migrated'`,
        owner,
        shellId,
        bundle.threadId,
        bundle.projectId,
        bundle.hostId,
        bundle.workspacePath,
        bundle.title,
        bundle.status,
        bundle.lastMessagePreview,
        bundle.createdAt,
        bundle.updatedAt,
        bundle.archivedAt,
        bundle.deletedAt,
      );

      this.ctx.storage.sql.exec(
        `INSERT INTO d7_thread_migration (id, digest, compacted_old_steps, imported_at)
         VALUES (1, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           digest = excluded.digest,
           compacted_old_steps = excluded.compacted_old_steps,
           imported_at = excluded.imported_at`,
        bundle.digest,
        bundle.compactedOldSteps ? 1 : 0,
        now,
      );

      return { runs, nodes, messages, turnItems, checkpoints, plans };
    });

    await this.#syncShellHeader();

    return {
      threadId: bundle.threadId,
      status: "imported",
      digest: bundle.digest,
      counts,
    };
  }

  getMigrationVerifySummary(expectedThreadId: ThreadId): MigrationThreadVerifySummary {
    const meta = this.#readMeta();
    if (!meta) {
      return {
        threadId: expectedThreadId,
        present: false,
        digest: null,
        messageCount: 0,
        turnItemCount: 0,
        runCount: 0,
      };
    }
    const migration = this.ctx.storage.sql
      .exec<ThreadMigrationRow>(
        "SELECT digest, compacted_old_steps, imported_at FROM d7_thread_migration WHERE id = 1",
      )
      .toArray()[0];

    const countTable = (table: string): number => {
      try {
        const row = this.ctx.storage.sql
          .exec<{ readonly cnt: number }>(`SELECT COUNT(*) AS cnt FROM ${table}`)
          .toArray()[0];
        return row?.cnt ?? 0;
      } catch {
        return 0;
      }
    };

    return {
      threadId: meta.thread_id as ThreadId,
      present: true,
      digest: migration?.digest ?? null,
      messageCount: countTable("orchestration_v2_projection_messages"),
      turnItemCount: countTable("orchestration_v2_projection_turn_items"),
      runCount: countTable("orchestration_v2_projection_runs"),
    };
  }

  async setTitle(title: string): Promise<ShellThreadHeader> {
    const meta = this.#readMeta();
    if (!meta) throw new Error("Thread not initialized");
    const now = new Date().toISOString();
    this.ctx.storage.sql.exec(
      "UPDATE d7_thread_meta SET title = ?, updated_at = ? WHERE id = 1",
      title,
      now,
    );
    const header = await this.#syncShellHeader();
    if (!header) throw new Error("Thread not initialized");
    return header;
  }

  async startHarnessTurn(input: StartHarnessTurnInput): Promise<{
    readonly harnessId: HarnessId;
    readonly runId: RunId;
    readonly pid: number;
    readonly mcpUrl: string;
  }> {
    const meta = this.#readMeta();
    if (!meta) throw new Error("Thread not initialized");
    const hostNamespace = this.env.HOST_DO;
    if (!hostNamespace) throw new Error("HOST_DO binding unavailable");

    const runId = (input.runId ?? `run_${randomToken(8)}`) as RunId;
    const harnessId = (input.harnessId ?? `hrn_${randomToken(8)}`) as HarnessId;
    const now = new Date().toISOString();

    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        `INSERT INTO d7_thread_harness_runs (
           harness_id, run_id, host_id, command, status, last_acked_seq, started_at
         ) VALUES (?, ?, ?, ?, 'running', 0, ?)`,
        harnessId,
        runId,
        meta.host_id,
        input.command,
        now,
      );
      this.ctx.storage.sql.exec(
        "UPDATE d7_thread_meta SET status = 'working', updated_at = ? WHERE id = 1",
        now,
      );
    });
    await this.#syncShellHeader();

    const host = hostNamespace.getByName(meta.host_id);
    try {
      const spawned = await host.spawnHarness({
        harnessId,
        threadId: meta.thread_id as ThreadId,
        runId,
        workspacePath: meta.workspace_path,
        command: input.command,
        args: [...input.args],
        ...(input.env ? { env: input.env } : {}),
        ...(input.initialStdin !== undefined ? { initialStdin: input.initialStdin } : {}),
      });
      return {
        harnessId,
        runId,
        pid: spawned.pid,
        mcpUrl: spawned.mcpUrl,
      };
    } catch (error) {
      const failedAt = new Date().toISOString();
      this.ctx.storage.transactionSync(() => {
        this.ctx.storage.sql.exec(
          "UPDATE d7_thread_harness_runs SET status = 'failed', finished_at = ? WHERE harness_id = ?",
          failedAt,
          harnessId,
        );
        this.ctx.storage.sql.exec(
          "UPDATE d7_thread_meta SET status = 'failed', updated_at = ? WHERE id = 1",
          failedAt,
        );
      });
      await this.#syncShellHeader();
      throw error;
    }
  }

  async sendHarnessInput(harnessId: HarnessId, data: string): Promise<{ readonly ok: true }> {
    const meta = this.#readMeta();
    if (!meta) throw new Error("Thread not initialized");
    const hostNamespace = this.env.HOST_DO;
    if (!hostNamespace) throw new Error("HOST_DO binding unavailable");
    return await hostNamespace.getByName(meta.host_id).sendHarnessInput({ harnessId, data });
  }

  async startPty(input: StartPtyInput = {}): Promise<{
    readonly ptyId: PtyId;
    readonly pid: number;
    readonly cols: number;
    readonly rows: number;
  }> {
    const meta = this.#readMeta();
    if (!meta) throw new Error("Thread not initialized");
    const hostNamespace = this.env.HOST_DO;
    if (!hostNamespace) throw new Error("HOST_DO binding unavailable");

    const ptyId = (input.ptyId ?? `pty_${randomToken(8)}`) as PtyId;
    const spawned = await hostNamespace.getByName(meta.host_id).ptySpawn({
      ptyId,
      threadId: meta.thread_id as ThreadId,
      workspacePath: meta.workspace_path,
      ...(input.shell ? { shell: input.shell } : {}),
      ...(input.args ? { args: [...input.args] } : {}),
      ...(input.cols !== undefined ? { cols: input.cols } : {}),
      ...(input.rows !== undefined ? { rows: input.rows } : {}),
      ...(input.env ? { env: input.env } : {}),
    });

    this.ctx.storage.sql.exec(
      `INSERT OR REPLACE INTO d7_thread_ptys (
         pty_id, host_id, cwd, cols, rows, status, last_acked_seq, exit_code, started_at, finished_at
       ) VALUES (?, ?, ?, ?, ?, 'running', 0, NULL, ?, NULL)`,
      ptyId,
      meta.host_id,
      meta.workspace_path,
      spawned.cols,
      spawned.rows,
      new Date().toISOString(),
    );
    return spawned;
  }

  async writePty(ptyId: PtyId, data: string): Promise<{ readonly ok: true }> {
    const meta = this.#readMeta();
    if (!meta) throw new Error("Thread not initialized");
    const hostNamespace = this.env.HOST_DO;
    if (!hostNamespace) throw new Error("HOST_DO binding unavailable");
    return await hostNamespace.getByName(meta.host_id).ptyWrite({ ptyId, data });
  }

  async resizePty(ptyId: PtyId, cols: number, rows: number): Promise<{ readonly ok: true }> {
    const meta = this.#readMeta();
    if (!meta) throw new Error("Thread not initialized");
    const hostNamespace = this.env.HOST_DO;
    if (!hostNamespace) throw new Error("HOST_DO binding unavailable");
    this.ctx.storage.sql.exec(
      "UPDATE d7_thread_ptys SET cols = ?, rows = ? WHERE pty_id = ?",
      cols,
      rows,
      ptyId,
    );
    return await hostNamespace.getByName(meta.host_id).ptyResize({ ptyId, cols, rows });
  }

  async killPty(ptyId: PtyId): Promise<{ readonly ok: true }> {
    const meta = this.#readMeta();
    if (!meta) throw new Error("Thread not initialized");
    const hostNamespace = this.env.HOST_DO;
    if (!hostNamespace) throw new Error("HOST_DO binding unavailable");
    return await hostNamespace.getByName(meta.host_id).ptyKill({ ptyId });
  }

  async onPtyOutput(frame: {
    readonly ptyId: PtyId;
    readonly threadId: ThreadId;
    readonly seq: number;
    readonly data: string;
  }): Promise<void> {
    const meta = this.#readMeta();
    if (!meta) return;
    this.ctx.storage.sql.exec(
      `UPDATE d7_thread_ptys SET last_acked_seq = MAX(last_acked_seq, ?) WHERE pty_id = ?`,
      frame.seq,
      frame.ptyId,
    );
    this.#broadcast({
      type: "thread.pty.output",
      threadId: frame.threadId,
      ptyId: frame.ptyId,
      seq: frame.seq,
      data: frame.data,
    });
    const hostNamespace = this.env.HOST_DO;
    if (hostNamespace) {
      this.ctx.waitUntil(
        hostNamespace
          .getByName(meta.host_id)
          .ptyAck({ ptyId: frame.ptyId, seq: frame.seq })
          .catch(() => undefined),
      );
    }
  }

  async onPtyExit(frame: {
    readonly ptyId: PtyId;
    readonly threadId: ThreadId;
    readonly seq: number;
    readonly exitCode: number | null;
    readonly signal: string | null;
  }): Promise<void> {
    const meta = this.#readMeta();
    if (!meta) return;
    this.ctx.storage.sql.exec(
      `UPDATE d7_thread_ptys
       SET status = 'exited',
           last_acked_seq = MAX(last_acked_seq, ?),
           exit_code = ?,
           finished_at = COALESCE(finished_at, ?)
       WHERE pty_id = ?`,
      frame.seq,
      frame.exitCode,
      new Date().toISOString(),
      frame.ptyId,
    );
    this.#broadcast({
      type: "thread.pty.exit",
      threadId: frame.threadId,
      ptyId: frame.ptyId,
      seq: frame.seq,
      exitCode: frame.exitCode,
      signal: frame.signal,
    });
    const hostNamespace = this.env.HOST_DO;
    if (hostNamespace) {
      this.ctx.waitUntil(
        hostNamespace
          .getByName(meta.host_id)
          .ptyAck({ ptyId: frame.ptyId, seq: frame.seq })
          .catch(() => undefined),
      );
    }
  }

  async onHostPtyReconnected(
    hostId: HostId,
    summary: ActivePtySummary,
  ): Promise<{ readonly resumed: boolean; readonly fromSeq: number }> {
    const row = this.ctx.storage.sql
      .exec<ThreadPtyRow>(
        `SELECT pty_id, host_id, cwd, cols, rows, status, last_acked_seq, exit_code, started_at, finished_at
         FROM d7_thread_ptys WHERE pty_id = ?`,
        summary.ptyId,
      )
      .toArray()[0];
    if (!row || row.status !== "running") {
      return { resumed: false, fromSeq: row?.last_acked_seq ?? 0 };
    }
    const hostNamespace = this.env.HOST_DO;
    if (!hostNamespace) return { resumed: false, fromSeq: row.last_acked_seq };
    await hostNamespace.getByName(hostId).ptyResume({
      ptyId: summary.ptyId,
      fromSeq: row.last_acked_seq,
    });
    return { resumed: true, fromSeq: row.last_acked_seq };
  }

  async onHarnessOutput(frame: {
    readonly harnessId: HarnessId;
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly seq: number;
    readonly stream: "stdout" | "stderr";
    readonly data: string;
  }): Promise<void> {
    const meta = this.#readMeta();
    if (!meta) return;
    const now = new Date().toISOString();
    let inserted = false;
    this.ctx.storage.transactionSync(() => {
      const existing = this.ctx.storage.sql
        .exec<{ readonly seq: number }>(
          "SELECT seq FROM d7_thread_harness_chunks WHERE harness_id = ? AND seq = ?",
          frame.harnessId,
          frame.seq,
        )
        .toArray();
      if (existing.length === 0) {
        inserted = true;
        this.ctx.storage.sql.exec(
          `INSERT INTO d7_thread_harness_chunks (harness_id, seq, stream, data, created_at)
           VALUES (?, ?, ?, ?, ?)`,
          frame.harnessId,
          frame.seq,
          frame.stream,
          frame.data,
          now,
        );
      }
      this.ctx.storage.sql.exec(
        `UPDATE d7_thread_harness_runs
         SET last_acked_seq = MAX(last_acked_seq, ?)
         WHERE harness_id = ?`,
        frame.seq,
        frame.harnessId,
      );
      const snippet = previewSnippet(frame.data);
      if (snippet.length > 0) {
        this.ctx.storage.sql.exec(
          `UPDATE d7_thread_meta
           SET last_message_preview = ?, updated_at = ?
           WHERE id = 1`,
          snippet,
          now,
        );
      }
    });

    if (inserted) {
      this.#broadcast({
        type: "thread.output",
        threadId: frame.threadId,
        runId: frame.runId,
        harnessId: frame.harnessId,
        seq: frame.seq,
        stream: frame.stream,
        data: frame.data,
      });
    }

    const hostNamespace = this.env.HOST_DO;
    if (hostNamespace) {
      this.ctx.waitUntil(
        hostNamespace
          .getByName(meta.host_id)
          .ackHarness({ harnessId: frame.harnessId, seq: frame.seq })
          .catch(() => undefined),
      );
    }
  }

  async onHarnessExit(frame: {
    readonly harnessId: HarnessId;
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly seq: number;
    readonly exitCode: number | null;
    readonly signal: string | null;
  }): Promise<void> {
    const meta = this.#readMeta();
    if (!meta) return;
    const now = new Date().toISOString();
    const succeeded = frame.exitCode === 0 && frame.signal === null;
    const runStatus = succeeded ? "completed" : "failed";
    const threadStatus: ShellThreadStatus = succeeded ? "idle" : "failed";

    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        `UPDATE d7_thread_harness_runs
         SET status = ?,
             last_acked_seq = MAX(last_acked_seq, ?),
             exit_code = ?,
             signal = ?,
             finished_at = COALESCE(finished_at, ?)
         WHERE harness_id = ?`,
        runStatus,
        frame.seq,
        frame.exitCode,
        frame.signal,
        now,
        frame.harnessId,
      );
      this.ctx.storage.sql.exec(
        `UPDATE d7_thread_meta
         SET status = ?, unread_count = unread_count + 1, updated_at = ?
         WHERE id = 1`,
        threadStatus,
        now,
      );
    });

    this.#broadcast({
      type: "thread.run.completed",
      threadId: frame.threadId,
      runId: frame.runId,
      harnessId: frame.harnessId,
      exitCode: frame.exitCode,
      signal: frame.signal,
    });
    await this.#syncShellHeader();

    const hostNamespace = this.env.HOST_DO;
    if (hostNamespace) {
      this.ctx.waitUntil(
        hostNamespace
          .getByName(meta.host_id)
          .ackHarness({ harnessId: frame.harnessId, seq: frame.seq })
          .catch(() => undefined),
      );
    }
  }

  /** Resumes an in-flight local harness from `last_acked_seq` persisted in DO SQLite after reconnect/deploy. */
  async onHostReconnected(
    hostId: HostId,
    summary: ActiveHarnessSummary,
  ): Promise<{
    readonly resumed: boolean;
    readonly fromSeq: number;
  }> {
    const runRows = this.ctx.storage.sql
      .exec<ThreadHarnessRunRow>(
        `SELECT harness_id, run_id, host_id, command, status, last_acked_seq, exit_code, signal, started_at, finished_at
         FROM d7_thread_harness_runs
         WHERE harness_id = ?`,
        summary.harnessId,
      )
      .toArray();
    const run = runRows[0];
    if (!run || run.status !== "running") {
      return { resumed: false, fromSeq: run?.last_acked_seq ?? 0 };
    }
    const hostNamespace = this.env.HOST_DO;
    if (!hostNamespace) {
      return { resumed: false, fromSeq: run.last_acked_seq };
    }
    await hostNamespace.getByName(hostId).resumeHarness({
      harnessId: summary.harnessId,
      fromSeq: run.last_acked_seq,
    });
    return { resumed: true, fromSeq: run.last_acked_seq };
  }

  /** Executes Cloud-owned MCP tools tunneled from a local harness via `LocalMcpProxy`. */
  async onMcpRequest(frame: {
    readonly callId: string;
    readonly harnessId: HarnessId;
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly method: string;
    readonly params: unknown;
  }): Promise<unknown> {
    const meta = this.#readMeta();
    if (!meta) throw new Error("Thread not initialized");
    const now = new Date().toISOString();
    this.#broadcast({
      type: "thread.mcp.call",
      threadId: frame.threadId,
      runId: frame.runId,
      method: frame.method,
    });

    try {
      let result: unknown;
      switch (frame.method) {
        case "d7_thread_status": {
          result = {
            threadId: meta.thread_id,
            title: meta.title,
            status: meta.status,
            hostId: meta.host_id,
            workspacePath: meta.workspace_path,
            migrationState: meta.migration_state,
          };
          break;
        }
        case "d7_set_title": {
          const title =
            typeof frame.params === "object" &&
            frame.params !== null &&
            "title" in frame.params &&
            typeof (frame.params as { readonly title?: unknown }).title === "string"
              ? (frame.params as { readonly title: string }).title.trim()
              : "";
          if (!title) throw new Error("d7_set_title requires a non-empty string title");
          const updated = await this.setTitle(title);
          result = { title: updated.title, updatedAt: updated.updatedAt };
          break;
        }
        case "d7_list_shell_threads": {
          const shellNamespace = this.env.SHELL_DO;
          const threads = shellNamespace
            ? await Promise.resolve(shellNamespace.getByName(meta.shell_id).listShell())
            : [];
          result = { threads };
          break;
        }
        case "d7_search_threads": {
          const query =
            typeof frame.params === "object" &&
            frame.params !== null &&
            "query" in frame.params &&
            typeof (frame.params as { readonly query?: unknown }).query === "string"
              ? (frame.params as { readonly query: string }).query
              : "";
          const shellNamespace = this.env.SHELL_DO;
          const threads = shellNamespace
            ? await Promise.resolve(shellNamespace.getByName(meta.shell_id).searchThreads(query))
            : [];
          result = { threads };
          break;
        }
        case "d7_workspace_read": {
          const relativePath =
            typeof frame.params === "object" &&
            frame.params !== null &&
            "path" in frame.params &&
            typeof (frame.params as { readonly path?: unknown }).path === "string"
              ? (frame.params as { readonly path: string }).path
              : "";
          if (!relativePath) throw new Error("d7_workspace_read requires a path");
          const hostNamespace = this.env.HOST_DO;
          if (!hostNamespace) throw new Error("HOST_DO binding unavailable");
          result = await hostNamespace.getByName(meta.host_id).fsRead({
            workspacePath: meta.workspace_path,
            relativePath,
          });
          break;
        }
        case "d7_workspace_git_status": {
          const hostNamespace = this.env.HOST_DO;
          if (!hostNamespace) throw new Error("HOST_DO binding unavailable");
          result = await hostNamespace.getByName(meta.host_id).gitStatus({
            workspacePath: meta.workspace_path,
          });
          break;
        }
        default:
          throw new Error(`Unknown cloud MCP tool: ${frame.method}`);
      }

      this.ctx.storage.sql.exec(
        `INSERT OR REPLACE INTO d7_thread_mcp_audit (
           call_id, run_id, method, params_json, result_json, error, created_at
         ) VALUES (?, ?, ?, ?, ?, NULL, ?)`,
        frame.callId,
        frame.runId,
        frame.method,
        JSON.stringify(frame.params ?? null),
        JSON.stringify(result),
        now,
      );
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.ctx.storage.sql.exec(
        `INSERT OR REPLACE INTO d7_thread_mcp_audit (
           call_id, run_id, method, params_json, result_json, error, created_at
         ) VALUES (?, ?, ?, ?, NULL, ?, ?)`,
        frame.callId,
        frame.runId,
        frame.method,
        JSON.stringify(frame.params ?? null),
        message,
        now,
      );
      throw error;
    }
  }

  isOwnedBy(owner: string): boolean {
    const meta = this.#readMeta();
    return meta !== null && meta.owner === owner;
  }

  getSnapshot(): ThreadSnapshot | null {
    const meta = this.#readMeta();
    if (!meta) return null;
    const runs = this.ctx.storage.sql
      .exec<ThreadHarnessRunRow>(
        `SELECT harness_id, run_id, host_id, command, status, last_acked_seq, exit_code, signal, started_at, finished_at
         FROM d7_thread_harness_runs
         ORDER BY started_at ASC`,
      )
      .toArray();
    const chunks = this.ctx.storage.sql
      .exec<ThreadHarnessChunkRow>(
        `SELECT harness_id, seq, stream, data, created_at
         FROM d7_thread_harness_chunks
         ORDER BY harness_id ASC, seq ASC`,
      )
      .toArray();
    const ptys = this.ctx.storage.sql
      .exec<ThreadPtyRow>(
        `SELECT pty_id, host_id, cwd, cols, rows, status, last_acked_seq, exit_code, started_at, finished_at
         FROM d7_thread_ptys
         ORDER BY started_at ASC`,
      )
      .toArray();
    const mcpCalls = this.ctx.storage.sql
      .exec<ThreadMcpAuditRow>(
        `SELECT call_id, run_id, method, params_json, result_json, error, created_at
         FROM d7_thread_mcp_audit
         ORDER BY created_at ASC`,
      )
      .toArray();

    return {
      header: this.#toHeader(meta),
      runs: runs.map((r) => ({
        harnessId: r.harness_id as HarnessId,
        runId: r.run_id as RunId,
        hostId: r.host_id as HostId,
        command: r.command,
        status: r.status,
        lastAckedSeq: r.last_acked_seq,
        exitCode: r.exit_code,
        signal: r.signal,
        startedAt: r.started_at,
        finishedAt: r.finished_at,
      })),
      chunks: chunks.map((c) => ({
        harnessId: c.harness_id as HarnessId,
        seq: c.seq,
        stream: c.stream,
        data: c.data,
        createdAt: c.created_at,
      })),
      ptys: ptys.map((p) => ({
        ptyId: p.pty_id as PtyId,
        hostId: p.host_id as HostId,
        cwd: p.cwd,
        cols: p.cols,
        rows: p.rows,
        status: p.status,
        lastAckedSeq: p.last_acked_seq,
        exitCode: p.exit_code,
      })),
      mcpCalls: mcpCalls.map((m) => ({
        callId: m.call_id,
        runId: m.run_id as RunId,
        method: m.method,
        params: JSON.parse(m.params_json),
        result: m.result_json !== null ? JSON.parse(m.result_json) : null,
        error: m.error,
        createdAt: m.created_at,
      })),
    };
  }

  getMigratedMessages(limit = 200): ReadonlyArray<Record<string, unknown>> {
    if (!this.#orchestrationReady) {
      const hasTable = this.ctx.storage.sql
        .exec<{ readonly name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'orchestration_v2_projection_messages'",
        )
        .toArray();
      if (hasTable.length === 0) return [];
    }
    const capped = Math.max(1, Math.min(limit, 1_000));
    return this.ctx.storage.sql
      .exec<Record<string, SqlStorageValue>>(
        "SELECT * FROM orchestration_v2_projection_messages ORDER BY created_at ASC LIMIT ?",
        capped,
      )
      .toArray();
  }

  async deleteThread(): Promise<void> {
    const meta = this.#readMeta();
    if (meta) {
      const hostNamespace = this.env.HOST_DO;
      if (hostNamespace) {
        const activeRuns = this.ctx.storage.sql
          .exec<{ readonly harness_id: string }>(
            "SELECT harness_id FROM d7_thread_harness_runs WHERE status = 'running'",
          )
          .toArray();
        for (const row of activeRuns) {
          await hostNamespace
            .getByName(meta.host_id)
            .killHarness({ harnessId: row.harness_id as HarnessId })
            .catch(() => undefined);
        }
        const activePtys = this.ctx.storage.sql
          .exec<{ readonly pty_id: string }>(
            "SELECT pty_id FROM d7_thread_ptys WHERE status = 'running'",
          )
          .toArray();
        for (const row of activePtys) {
          await hostNamespace
            .getByName(meta.host_id)
            .ptyKill({ ptyId: row.pty_id as PtyId })
            .catch(() => undefined);
        }
      }
      const shellNamespace = this.env.SHELL_DO;
      if (shellNamespace) {
        await Promise.resolve(
          shellNamespace.getByName(meta.shell_id).deleteThreadHeader(meta.thread_id as ThreadId),
        ).catch(() => undefined);
      }
    }
    if (this.#serverRuntime) {
      await this.#serverRuntime.dispose().catch(() => undefined);
      this.#serverRuntime = null;
    }
    if (typeof this.ctx.storage.deleteAll === "function") {
      await this.ctx.storage.deleteAll();
    }
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/ws" && request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
      const pair = new WebSocketPair();
      const [client, server] = [pair[0], pair[1]];
      this.ctx.acceptWebSocket(server, ["client"]);
      const snapshot = this.getSnapshot();
      if (snapshot) {
        server.send(JSON.stringify({ type: "thread.snapshot", snapshot }));
      }
      return new Response(null, { status: 101, webSocket: client });
    }

    if (url.pathname === "/snapshot" && request.method === "GET") {
      const snapshot = this.getSnapshot();
      if (!snapshot) return new Response("Not Found", { status: 404 });
      return Response.json(snapshot, { headers: { "Cache-Control": "no-store" } });
    }

    return new Response("Not Found", { status: 404 });
  }
}
