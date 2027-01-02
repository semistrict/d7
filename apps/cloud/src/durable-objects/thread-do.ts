import { DurableObject } from "cloudflare:workers";

import { runSqlMigrations } from "../db/migrate.ts";
import type { AppEnv } from "../env.ts";
import { MACHINE_HISTORY_CHUNK_BYTES } from "../lib/machine-history.ts";

/** Per-thread SQLite snapshot limit (32 MiB across 512 KiB chunks). */
export const THREAD_DO_SNAPSHOT_MAX_BYTES = 32 * 1024 * 1024;
export const THREAD_DO_SNAPSHOT_CHUNK_BYTES = MACHINE_HISTORY_CHUNK_BYTES;

/** Recorded on a thread's DO when it was moved to another environment while its source was offline. */
export interface ThreadOfflineHandoffRecord {
  readonly state: "departed";
  readonly handoffId: string;
  readonly environmentId: string;
  readonly label: string;
  readonly threadId: string;
  readonly movedAt: string;
  readonly fidelity: "full" | "partial";
}

export interface ThreadDoMeta {
  readonly owner: string;
  readonly machineId: string;
  readonly environmentId: string;
  readonly threadId: string;
  readonly revision: string;
  readonly byteLength: number;
  readonly updatedAt: string;
  readonly offlineHandoff: ThreadOfflineHandoffRecord | null;
}

type ThreadMetaRow = {
  readonly owner: string;
  readonly machine_id: string;
  readonly environment_id: string;
  readonly thread_id: string;
  readonly revision: string;
  readonly byte_length: number;
  readonly updated_at: string;
  readonly handoff_json: string | null;
};

function parseOfflineHandoff(raw: string | null): ThreadOfflineHandoffRecord | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<ThreadOfflineHandoffRecord> | null;
    if (
      parsed &&
      parsed.state === "departed" &&
      typeof parsed.handoffId === "string" &&
      typeof parsed.environmentId === "string" &&
      typeof parsed.label === "string" &&
      typeof parsed.threadId === "string" &&
      typeof parsed.movedAt === "string" &&
      (parsed.fidelity === "full" || parsed.fidelity === "partial")
    ) {
      return {
        state: "departed",
        handoffId: parsed.handoffId,
        environmentId: parsed.environmentId,
        label: parsed.label,
        threadId: parsed.threadId,
        movedAt: parsed.movedAt,
        fidelity: parsed.fidelity,
      };
    }
  } catch {
    // Ignore malformed handoff JSON.
  }
  return null;
}

/**
 * Lean per-thread Durable Object sharding synced thread snapshots and offline handoff state
 * out of `MachineDO` so individual threads never compete for one machine's SQLite quota.
 */
export class ThreadDO extends DurableObject<AppEnv> {
  constructor(ctx: DurableObjectState, env: AppEnv) {
    super(ctx, env);
    runSqlMigrations(ctx.storage.sql, [
      {
        id: "001_thread_snapshot",
        statements: [
          `CREATE TABLE IF NOT EXISTS thread_meta (
            id INTEGER PRIMARY KEY CHECK(id = 1),
            owner TEXT NOT NULL,
            machine_id TEXT NOT NULL,
            environment_id TEXT NOT NULL,
            thread_id TEXT NOT NULL,
            revision TEXT NOT NULL,
            byte_length INTEGER NOT NULL,
            updated_at TEXT NOT NULL,
            handoff_json TEXT
          )`,
          `CREATE TABLE IF NOT EXISTS snapshot_chunks (
            part INTEGER PRIMARY KEY,
            content BLOB NOT NULL
          )`,
        ],
      },
    ]);
  }

  private readMetaRow(): ThreadMetaRow | null {
    return (
      this.ctx.storage.sql
        .exec<ThreadMetaRow>(
          `SELECT owner, machine_id, environment_id, thread_id, revision, byte_length, updated_at, handoff_json
           FROM thread_meta WHERE id = 1`,
        )
        .toArray()[0] ?? null
    );
  }

  putSnapshot(input: {
    readonly owner: string;
    readonly machineId: string;
    readonly environmentId: string;
    readonly threadId: string;
    readonly revision: string;
    readonly body: ArrayBuffer;
  }): { readonly stored: boolean; readonly byteLength: number } {
    const existing = this.readMetaRow();
    const preservedHandoff = existing?.owner === input.owner ? existing.handoff_json : null;
    const now = new Date().toISOString();
    const storeBody =
      input.body.byteLength > 0 && input.body.byteLength <= THREAD_DO_SNAPSHOT_MAX_BYTES;

    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("DELETE FROM snapshot_chunks");
      if (storeBody) {
        for (
          let start = 0;
          start < input.body.byteLength;
          start += THREAD_DO_SNAPSHOT_CHUNK_BYTES
        ) {
          this.ctx.storage.sql.exec(
            "INSERT INTO snapshot_chunks (part, content) VALUES (?, ?)",
            start,
            input.body.slice(start, start + THREAD_DO_SNAPSHOT_CHUNK_BYTES),
          );
        }
      }
      this.ctx.storage.sql.exec(
        `INSERT OR REPLACE INTO thread_meta
          (id, owner, machine_id, environment_id, thread_id, revision, byte_length, updated_at, handoff_json)
         VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)`,
        input.owner,
        input.machineId,
        input.environmentId,
        input.threadId,
        input.revision,
        storeBody ? input.body.byteLength : 0,
        now,
        preservedHandoff,
      );
    });

    return { stored: storeBody, byteLength: input.body.byteLength };
  }

  async getSnapshot(owner: string): Promise<ArrayBuffer | null> {
    const meta = this.readMetaRow();
    if (!meta || meta.owner !== owner || meta.byte_length <= 0) return null;
    const rows = this.ctx.storage.sql
      .exec<{ part: number; content: ArrayBuffer }>(
        "SELECT part, content FROM snapshot_chunks ORDER BY part ASC",
      )
      .toArray();
    if (rows.length === 0 || rows[0]!.part !== 0) return null;
    return new Blob(rows.map((row) => row.content)).arrayBuffer();
  }

  getMeta(owner: string): ThreadDoMeta | null {
    const meta = this.readMetaRow();
    if (!meta || meta.owner !== owner) return null;
    return {
      owner: meta.owner,
      machineId: meta.machine_id,
      environmentId: meta.environment_id,
      threadId: meta.thread_id,
      revision: meta.revision,
      byteLength: meta.byte_length,
      updatedAt: meta.updated_at,
      offlineHandoff: parseOfflineHandoff(meta.handoff_json),
    };
  }

  getOfflineHandoff(owner: string): ThreadOfflineHandoffRecord | null {
    const meta = this.readMetaRow();
    if (!meta || meta.owner !== owner) return null;
    return parseOfflineHandoff(meta.handoff_json);
  }

  recordOfflineHandoff(input: {
    readonly owner: string;
    readonly machineId: string;
    readonly environmentId: string;
    readonly threadId: string;
    readonly handoff: ThreadOfflineHandoffRecord;
  }): boolean {
    const existing = this.readMetaRow();
    if (existing && existing.owner !== input.owner) return false;
    const serialized = JSON.stringify(input.handoff);
    const now = new Date().toISOString();
    this.ctx.storage.transactionSync(() => {
      if (existing) {
        this.ctx.storage.sql.exec(
          "UPDATE thread_meta SET handoff_json = ?, updated_at = ? WHERE id = 1",
          serialized,
          now,
        );
      } else {
        this.ctx.storage.sql.exec(
          `INSERT INTO thread_meta
            (id, owner, machine_id, environment_id, thread_id, revision, byte_length, updated_at, handoff_json)
           VALUES (1, ?, ?, ?, ?, '', 0, ?, ?)`,
          input.owner,
          input.machineId,
          input.environmentId,
          input.threadId,
          now,
          serialized,
        );
      }
    });
    return true;
  }

  async deleteThread(owner?: string): Promise<void> {
    if (owner !== undefined) {
      const existing = this.readMetaRow();
      if (existing && existing.owner !== owner) return;
    }
    if (typeof this.ctx.storage.deleteAll === "function") {
      await this.ctx.storage.deleteAll();
      return;
    }
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("DELETE FROM snapshot_chunks");
      this.ctx.storage.sql.exec("DELETE FROM thread_meta");
    });
  }
}
