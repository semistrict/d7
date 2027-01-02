/** Lightweight per-account sidebar, project, and FTS5 search index DO (headers only, never tool payloads). */
import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  HostId,
  MigrationShellBatchRequest,
  MigrationShellBatchResponse,
  ShellClientEvent,
  ShellProjectRecord,
  ShellThreadHeader,
  ShellThreadStatus,
} from "@t3tools/contracts/hostRunner";
import { DurableObject } from "cloudflare:workers";

import { runSqlMigrations } from "../db/migrate.ts";
import type { AppEnv } from "../env.ts";

type ShellProjectRow = {
  readonly project_id: string;
  readonly host_id: string;
  readonly title: string;
  readonly workspace_root: string;
  readonly scripts_json: string;
  readonly default_model_selection_json: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly archived_at: string | null;
  readonly deleted_at: string | null;
};

type ShellThreadRow = {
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

function rowToProject(row: ShellProjectRow): ShellProjectRecord {
  return {
    projectId: row.project_id as ProjectId,
    hostId: row.host_id as HostId,
    title: row.title,
    workspaceRoot: row.workspace_root,
    scriptsJson: row.scripts_json,
    defaultModelSelectionJson: row.default_model_selection_json,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    archivedAt: row.archived_at,
    deletedAt: row.deleted_at,
  };
}

function rowToHeader(row: ShellThreadRow): ShellThreadHeader {
  return {
    threadId: row.thread_id as ThreadId,
    projectId: row.project_id as ProjectId,
    hostId: row.host_id as HostId,
    workspacePath: row.workspace_path,
    title: row.title,
    status: row.status,
    unreadCount: row.unread_count,
    lastMessagePreview: row.last_message_preview,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    archivedAt: row.archived_at,
    deletedAt: row.deleted_at,
    migrationState: row.migration_state,
  };
}

function buildFtsMatchQuery(raw: string): string | null {
  const tokens = raw
    .trim()
    .split(/\s+/)
    .map((token) => token.replaceAll('"', "").trim())
    .filter((token) => token.length > 0);
  if (tokens.length === 0) return null;
  return tokens.map((token) => `"${token}"*`).join(" AND ");
}

export interface ShellMigrationCounts {
  readonly projects: number;
  readonly totalThreads: number;
  readonly nativeThreads: number;
  readonly pendingThreads: number;
  readonly migratedThreads: number;
}

export class ShellDO extends DurableObject<AppEnv> {
  constructor(ctx: DurableObjectState, env: AppEnv) {
    super(ctx, env);
    runSqlMigrations(ctx.storage.sql, [
      {
        id: "001_shell_threads",
        statements: [
          `CREATE TABLE IF NOT EXISTS d7_shell_threads (
            thread_id TEXT PRIMARY KEY,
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
          `CREATE INDEX IF NOT EXISTS d7_shell_threads_updated_idx
           ON d7_shell_threads (deleted_at, archived_at, updated_at DESC)`,
          `CREATE VIRTUAL TABLE IF NOT EXISTS d7_shell_threads_fts USING fts5(
            thread_id UNINDEXED,
            title,
            last_message_preview
          )`,
        ],
      },
      {
        id: "002_shell_projects_and_migration_state",
        statements: [
          `ALTER TABLE d7_shell_threads ADD COLUMN migration_state TEXT NOT NULL DEFAULT 'native'`,
          `CREATE TABLE IF NOT EXISTS d7_shell_projects (
            project_id TEXT PRIMARY KEY,
            host_id TEXT NOT NULL,
            title TEXT NOT NULL,
            workspace_root TEXT NOT NULL,
            scripts_json TEXT NOT NULL DEFAULT '[]',
            default_model_selection_json TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            archived_at TEXT,
            deleted_at TEXT
          )`,
        ],
      },
    ]);
  }

  #broadcast(event: ShellClientEvent): void {
    const payload = JSON.stringify(event);
    for (const ws of this.ctx.getWebSockets("client")) {
      if (ws.readyState !== 1) continue;
      try {
        ws.send(payload);
      } catch {
        // Ignore broken sockets; close handler cleans them up.
      }
    }
  }

  #upsertProjectRow(project: ShellProjectRecord): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO d7_shell_projects (
         project_id, host_id, title, workspace_root, scripts_json,
         default_model_selection_json, created_at, updated_at, archived_at, deleted_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(project_id) DO UPDATE SET
         host_id = excluded.host_id,
         title = excluded.title,
         workspace_root = excluded.workspace_root,
         scripts_json = excluded.scripts_json,
         default_model_selection_json = excluded.default_model_selection_json,
         updated_at = excluded.updated_at,
         archived_at = excluded.archived_at,
         deleted_at = excluded.deleted_at`,
      project.projectId,
      project.hostId,
      project.title,
      project.workspaceRoot,
      project.scriptsJson,
      project.defaultModelSelectionJson,
      project.createdAt,
      project.updatedAt,
      project.archivedAt,
      project.deletedAt,
    );
  }

  #upsertThreadRow(header: ShellThreadHeader): void {
    const migrationState = header.migrationState ?? "native";
    this.ctx.storage.sql.exec(
      `INSERT INTO d7_shell_threads (
         thread_id, project_id, host_id, workspace_path, title, status,
         unread_count, last_message_preview, created_at, updated_at, archived_at, deleted_at,
         migration_state
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(thread_id) DO UPDATE SET
         project_id = excluded.project_id,
         host_id = excluded.host_id,
         workspace_path = excluded.workspace_path,
         title = excluded.title,
         status = excluded.status,
         unread_count = excluded.unread_count,
         last_message_preview = excluded.last_message_preview,
         updated_at = excluded.updated_at,
         archived_at = excluded.archived_at,
         deleted_at = excluded.deleted_at,
         migration_state = CASE
           WHEN d7_shell_threads.migration_state = 'migrated' AND excluded.migration_state = 'pending'
             THEN 'migrated'
           ELSE excluded.migration_state
         END`,
      header.threadId,
      header.projectId,
      header.hostId,
      header.workspacePath,
      header.title,
      header.status,
      header.unreadCount,
      header.lastMessagePreview,
      header.createdAt,
      header.updatedAt,
      header.archivedAt,
      header.deletedAt,
      migrationState,
    );
    this.ctx.storage.sql.exec(
      "DELETE FROM d7_shell_threads_fts WHERE thread_id = ?",
      header.threadId,
    );
    if (header.deletedAt === null) {
      this.ctx.storage.sql.exec(
        "INSERT INTO d7_shell_threads_fts (thread_id, title, last_message_preview) VALUES (?, ?, ?)",
        header.threadId,
        header.title,
        header.lastMessagePreview,
      );
    }
  }

  upsertProject(project: ShellProjectRecord): ShellProjectRecord {
    this.ctx.storage.transactionSync(() => {
      this.#upsertProjectRow(project);
    });
    this.#broadcast({ type: "shell.project.upserted", project });
    return project;
  }

  listProjects(options?: {
    readonly includeArchived?: boolean;
    readonly hostId?: string;
  }): ReadonlyArray<ShellProjectRecord> {
    const clauses: Array<string> = ["deleted_at IS NULL"];
    const bindings: Array<string> = [];
    if (!options?.includeArchived) {
      clauses.push("archived_at IS NULL");
    }
    if (options?.hostId) {
      clauses.push("host_id = ?");
      bindings.push(options.hostId);
    }
    const rows = this.ctx.storage.sql
      .exec<ShellProjectRow>(
        `SELECT project_id, host_id, title, workspace_root, scripts_json,
                default_model_selection_json, created_at, updated_at, archived_at, deleted_at
         FROM d7_shell_projects
         WHERE ${clauses.join(" AND ")}
         ORDER BY updated_at DESC`,
        ...bindings,
      )
      .toArray();
    return rows.map(rowToProject);
  }

  upsertThreadHeader(header: ShellThreadHeader): ShellThreadHeader {
    this.ctx.storage.transactionSync(() => {
      this.#upsertThreadRow(header);
    });
    this.#broadcast({ type: "shell.thread.upserted", thread: header });
    return header;
  }

  importShellBatch(batch: MigrationShellBatchRequest): MigrationShellBatchResponse {
    this.ctx.storage.transactionSync(() => {
      for (const project of batch.projects) {
        this.#upsertProjectRow(project);
      }
      for (const thread of batch.threads) {
        this.#upsertThreadRow({
          ...thread,
          migrationState: thread.migrationState ?? "pending",
        });
      }
    });
    for (const project of batch.projects) {
      this.#broadcast({ type: "shell.project.upserted", project });
    }
    for (const thread of batch.threads) {
      this.#broadcast({
        type: "shell.thread.upserted",
        thread: { ...thread, migrationState: thread.migrationState ?? "pending" },
      });
    }
    return {
      importedProjects: batch.projects.length,
      importedThreads: batch.threads.length,
    };
  }

  getMigrationCounts(): ShellMigrationCounts {
    const projectRow = this.ctx.storage.sql
      .exec<{ readonly cnt: number }>(
        "SELECT COUNT(*) AS cnt FROM d7_shell_projects WHERE deleted_at IS NULL",
      )
      .toArray()[0];
    const counts = this.ctx.storage.sql
      .exec<{ readonly migration_state: string; readonly cnt: number }>(
        `SELECT migration_state, COUNT(*) AS cnt
         FROM d7_shell_threads
         WHERE deleted_at IS NULL
         GROUP BY migration_state`,
      )
      .toArray();
    let nativeThreads = 0;
    let pendingThreads = 0;
    let migratedThreads = 0;
    for (const row of counts) {
      if (row.migration_state === "pending") pendingThreads = row.cnt;
      else if (row.migration_state === "migrated") migratedThreads = row.cnt;
      else nativeThreads += row.cnt;
    }
    return {
      projects: projectRow?.cnt ?? 0,
      totalThreads: nativeThreads + pendingThreads + migratedThreads,
      nativeThreads,
      pendingThreads,
      migratedThreads,
    };
  }

  getThreadHeader(threadId: ThreadId): ShellThreadHeader | null {
    const rows = this.ctx.storage.sql
      .exec<ShellThreadRow>(
        `SELECT thread_id, project_id, host_id, workspace_path, title, status,
                unread_count, last_message_preview, created_at, updated_at, archived_at, deleted_at,
                migration_state
         FROM d7_shell_threads
         WHERE thread_id = ? AND deleted_at IS NULL
         LIMIT 1`,
        threadId,
      )
      .toArray();
    return rows[0] ? rowToHeader(rows[0]) : null;
  }

  deleteThreadHeader(threadId: ThreadId): boolean {
    let existed = false;
    this.ctx.storage.transactionSync(() => {
      const existing = this.ctx.storage.sql
        .exec<{ readonly thread_id: string }>(
          "SELECT thread_id FROM d7_shell_threads WHERE thread_id = ?",
          threadId,
        )
        .toArray();
      existed = existing.length > 0;
      this.ctx.storage.sql.exec("DELETE FROM d7_shell_threads WHERE thread_id = ?", threadId);
      this.ctx.storage.sql.exec("DELETE FROM d7_shell_threads_fts WHERE thread_id = ?", threadId);
    });
    if (existed) {
      this.#broadcast({ type: "shell.thread.deleted", threadId });
    }
    return existed;
  }

  listShell(options?: {
    readonly includeArchived?: boolean;
    readonly hostId?: string;
    readonly projectId?: string;
    readonly limit?: number;
  }): ReadonlyArray<ShellThreadHeader> {
    const clauses: Array<string> = ["deleted_at IS NULL"];
    const bindings: Array<string | number> = [];
    if (!options?.includeArchived) {
      clauses.push("archived_at IS NULL");
    }
    if (options?.hostId) {
      clauses.push("host_id = ?");
      bindings.push(options.hostId);
    }
    if (options?.projectId) {
      clauses.push("project_id = ?");
      bindings.push(options.projectId);
    }
    const limit = Math.max(1, Math.min(options?.limit ?? 500, 2_000));
    bindings.push(limit);
    const rows = this.ctx.storage.sql
      .exec<ShellThreadRow>(
        `SELECT thread_id, project_id, host_id, workspace_path, title, status,
                unread_count, last_message_preview, created_at, updated_at, archived_at, deleted_at,
                migration_state
         FROM d7_shell_threads
         WHERE ${clauses.join(" AND ")}
         ORDER BY updated_at DESC
         LIMIT ?`,
        ...bindings,
      )
      .toArray();
    return rows.map(rowToHeader);
  }

  searchThreads(query: string, limit = 50): ReadonlyArray<ShellThreadHeader> {
    const ftsQuery = buildFtsMatchQuery(query);
    if (!ftsQuery) return [];
    const capped = Math.max(1, Math.min(limit, 200));
    const rows = this.ctx.storage.sql
      .exec<ShellThreadRow>(
        `SELECT t.thread_id, t.project_id, t.host_id, t.workspace_path, t.title, t.status,
                t.unread_count, t.last_message_preview, t.created_at, t.updated_at, t.archived_at,
                t.deleted_at, t.migration_state
         FROM d7_shell_threads_fts f
         JOIN d7_shell_threads t ON t.thread_id = f.thread_id
         WHERE d7_shell_threads_fts MATCH ? AND t.deleted_at IS NULL
         ORDER BY bm25(d7_shell_threads_fts), t.updated_at DESC
         LIMIT ?`,
        ftsQuery,
        capped,
      )
      .toArray();
    return rows.map(rowToHeader);
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/ws" && request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
      const pair = new WebSocketPair();
      const [client, server] = [pair[0], pair[1]];
      this.ctx.acceptWebSocket(server, ["client"]);
      const snapshot: ShellClientEvent = {
        type: "shell.snapshot",
        projects: [...this.listProjects()],
        threads: [...this.listShell()],
      };
      server.send(JSON.stringify(snapshot));
      return new Response(null, { status: 101, webSocket: client });
    }

    if (url.pathname === "/projects" && request.method === "GET") {
      return Response.json({
        projects: this.listProjects({
          includeArchived: url.searchParams.get("includeArchived") === "true",
          ...(url.searchParams.get("hostId") ? { hostId: url.searchParams.get("hostId")! } : {}),
        }),
      });
    }

    if (url.pathname === "/threads" && request.method === "GET") {
      const query = url.searchParams.get("q");
      if (query && query.trim().length > 0) {
        return Response.json({ threads: this.searchThreads(query) });
      }
      return Response.json({
        threads: this.listShell({
          includeArchived: url.searchParams.get("includeArchived") === "true",
          ...(url.searchParams.get("hostId") ? { hostId: url.searchParams.get("hostId")! } : {}),
          ...(url.searchParams.get("projectId")
            ? { projectId: url.searchParams.get("projectId")! }
            : {}),
        }),
      });
    }

    return new Response("Not Found", { status: 404 });
  }
}
