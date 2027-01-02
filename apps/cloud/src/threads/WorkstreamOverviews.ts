import type { WorkstreamThreadFacts } from "@t3tools/contracts/workstreams";

import type { SqlMigration } from "../db/migrate.ts";
import { parseSyncedShell, type SyncedShell } from "../lib/synced-shell.ts";
import {
  shellFactsOf,
  snapshotFactsOf,
  threadFactsOf,
  type ShellFacts,
  type SnapshotFacts,
  type UploadedThread,
} from "./threadFacts.ts";

/** Lets the thread's own upload, which follows the thread list, go out with it. */
const SETTLE_MS = 2_000;
/** A working thread says something new every few seconds, and each telling writes and broadcasts. */
const WORKING_INTERVAL_MS = 30_000;
const RETRY_MS = 60_000;
/** Each thread whose upload was never read costs a parse of up to a megabyte. */
const MAX_THREADS_AT_ONCE = 8;

export const workstreamThreadFactsMigration: SqlMigration = {
  id: "009_workstream_thread_facts",
  statements: [
    // What the uploads say of each thread in a workstream, or NULL while that was not read yet.
    `CREATE TABLE IF NOT EXISTS workstream_thread_facts (
      thread_id TEXT PRIMARY KEY,
      shell TEXT,
      snapshot TEXT,
      told_at INTEGER NOT NULL DEFAULT 0,
      due INTEGER
    )`,
  ],
};

/** The last upload with this name, if it is still kept. */
type Upload = (name: string) => Promise<ArrayBuffer | null>;

export interface WorkstreamOverviewsOrg {
  recordWorkstreamThreadFacts(
    owner: string,
    entries: ReadonlyArray<{ readonly threadId: string; readonly facts: WorkstreamThreadFacts }>,
  ): Promise<void>;
}

export interface WorkstreamOverviewsHost {
  readonly owner: () => string | null;
  /** The organizations with this thread in a workstream. */
  readonly orgIdsOf: (threadId: string) => ReadonlyArray<string>;
  readonly org: (orgId: string) => WorkstreamOverviewsOrg;
  readonly upload: Upload;
  readonly wakeChanged: () => void;
}

type Row = { thread_id: string; shell: string | null; snapshot: string | null };

/** Null for what cannot be read, since an overview is never worth refusing an upload. */
function attempt<A>(read: () => A): A | null {
  try {
    return read();
  } catch {
    return null;
  }
}

export const readUploadedThreadFacts = (body: ArrayBuffer | null): SnapshotFacts | null =>
  body === null
    ? null
    : attempt(() => snapshotFactsOf(JSON.parse(new TextDecoder().decode(body)) as UploadedThread));

const readSnapshot = readUploadedThreadFacts;

const readShell = (
  shell: SyncedShell | null,
  wanted: { readonly has: (threadId: string) => boolean },
) =>
  new Map(
    [...(shell?.threads ?? []), ...(shell?.archivedThreads ?? [])]
      .filter(({ id }) => wanted.has(id))
      .map((thread) => [thread.id, attempt(() => shellFactsOf(thread))]),
  );

async function readShellOf(upload: Upload, threadIds: ReadonlySet<string>) {
  const body = await upload("shell");
  return readShell(body === null ? null : attempt(() => parseSyncedShell(body)), threadIds);
}

const readSnapshotOf = async (upload: Upload, threadId: string) =>
  readSnapshot(await upload(`thread:${threadId}`));

/**
 * Keeps what the machine's uploads say of its threads in workstreams, and tells their
 * organizations. Their news go ahead through `WorkstreamThreads`, which knows the status at once.
 */
export class WorkstreamOverviews {
  private readonly sql: SqlStorage;
  private readonly host: WorkstreamOverviewsHost;
  constructor(sql: SqlStorage, host: WorkstreamOverviewsHost) {
    this.sql = sql;
    this.host = host;
  }

  /** Call with all threads in workstreams whenever those were read anew. */
  follow(threadIds: ReadonlyArray<string>): void {
    const followed = new Set(threadIds);
    for (const { thread_id } of this.sql
      .exec<{ thread_id: string }>("SELECT thread_id FROM workstream_thread_facts")
      .toArray()) {
      if (!followed.has(thread_id)) {
        this.sql.exec("DELETE FROM workstream_thread_facts WHERE thread_id = ?", thread_id);
      }
    }
    for (const threadId of followed) {
      this.sql.exec(
        "INSERT OR IGNORE INTO workstream_thread_facts (thread_id, due) VALUES (?, ?)",
        threadId,
        Date.now() + SETTLE_MS,
      );
    }
    this.host.wakeChanged();
  }

  /** An organization without news of a thread takes no facts, and news can outdate them. */
  newsTaken(threadId: string): void {
    this.tellAt(threadId, Date.now() + SETTLE_MS);
    this.host.wakeChanged();
  }

  uploadedShell(shell: SyncedShell): void {
    const kept = new Map(
      this.sql
        .exec<{ thread_id: string; shell: string | null }>(
          "SELECT thread_id, shell FROM workstream_thread_facts",
        )
        .toArray()
        .map((row) => [row.thread_id, row.shell]),
    );
    if (kept.size === 0) return;
    let changed = false;
    for (const [threadId, read] of readShell(shell, kept)) {
      const facts = JSON.stringify(read);
      if (facts === kept.get(threadId)) continue;
      this.sql.exec(
        "UPDATE workstream_thread_facts SET shell = ? WHERE thread_id = ?",
        facts,
        threadId,
      );
      this.tellAt(threadId, Date.now() + SETTLE_MS);
      changed = true;
    }
    if (changed) this.host.wakeChanged();
  }

  hasTrackedThread(threadId: string): boolean {
    return (
      this.sql
        .exec<{ thread_id: string }>(
          "SELECT thread_id FROM workstream_thread_facts WHERE thread_id = ? LIMIT 1",
          threadId,
        )
        .toArray().length > 0
    );
  }

  uploadedThreadFacts(threadId: string, snapshotFacts: SnapshotFacts | null): void {
    const [row] = this.sql
      .exec<Row & { told_at: number }>(
        "SELECT thread_id, shell, snapshot, told_at FROM workstream_thread_facts WHERE thread_id = ?",
        threadId,
      )
      .toArray();
    if (row === undefined) return;
    const facts = JSON.stringify(snapshotFacts);
    if (facts === row.snapshot) return;
    this.sql.exec(
      "UPDATE workstream_thread_facts SET snapshot = ? WHERE thread_id = ?",
      facts,
      threadId,
    );
    const shell = row.shell === null ? null : (JSON.parse(row.shell) as ShellFacts | null);
    this.tellAt(
      threadId,
      Math.max(
        Date.now() + SETTLE_MS,
        shell?.state === "working" ? row.told_at + WORKING_INTERVAL_MS : 0,
      ),
    );
    this.host.wakeChanged();
  }

  uploadedThread(threadId: string, body: ArrayBuffer): void {
    if (!this.hasTrackedThread(threadId)) return;
    this.uploadedThreadFacts(threadId, readSnapshot(body));
  }

  private tellAt(threadId: string, at: number): void {
    this.sql.exec(
      "UPDATE workstream_thread_facts SET due = MIN(COALESCE(due, ?), ?) WHERE thread_id = ?",
      at,
      at,
      threadId,
    );
  }

  /** Reads uploads from before the thread was in a workstream, or before this was kept. */
  private async readMissing(rows: ReadonlyArray<Row>): Promise<void> {
    const withoutShell = new Set(
      rows.filter(({ shell }) => shell === null).map(({ thread_id }) => thread_id),
    );
    if (withoutShell.size > 0) {
      const read = await readShellOf(this.host.upload, withoutShell);
      for (const threadId of withoutShell) this.fill("shell", threadId, read.get(threadId) ?? null);
    }
    for (const { thread_id, snapshot } of rows) {
      if (snapshot !== null) continue;
      this.fill("snapshot", thread_id, await readSnapshotOf(this.host.upload, thread_id));
    }
  }

  /** An upload that came in the meantime is newer. */
  private fill(
    column: "shell" | "snapshot",
    threadId: string,
    facts: ShellFacts | SnapshotFacts | null,
  ): void {
    this.sql.exec(
      `UPDATE workstream_thread_facts SET ${column} = ? WHERE thread_id = ? AND ${column} IS NULL`,
      JSON.stringify(facts),
      threadId,
    );
  }

  async tick(): Promise<void> {
    const owner = this.host.owner();
    const now = Date.now();
    const due = this.sql
      .exec<Row>(
        `SELECT thread_id, shell, snapshot FROM workstream_thread_facts
         WHERE due <= ? ORDER BY due LIMIT ?`,
        now,
        MAX_THREADS_AT_ONCE,
      )
      .toArray();
    if (owner === null || due.length === 0) return;
    // Set first, so that telling this object does not live to finish is made up for.
    const retryAt = now + RETRY_MS;
    for (const { thread_id } of due) {
      this.sql.exec(
        "UPDATE workstream_thread_facts SET due = ? WHERE thread_id = ?",
        retryAt,
        thread_id,
      );
    }
    this.host.wakeChanged();
    await this.readMissing(due);

    const byOrg = new Map<string, Array<{ threadId: string; facts: WorkstreamThreadFacts }>>();
    for (const { thread_id: threadId } of due) {
      const [row] = this.sql
        .exec<Row>(
          "SELECT thread_id, shell, snapshot FROM workstream_thread_facts WHERE thread_id = ?",
          threadId,
        )
        .toArray();
      const facts = threadFactsOf(
        JSON.parse(row?.shell ?? "null") as ShellFacts | null,
        JSON.parse(row?.snapshot ?? "null") as SnapshotFacts | null,
      );
      if (facts === null) continue;
      for (const orgId of this.host.orgIdsOf(threadId)) {
        byOrg.set(orgId, [...(byOrg.get(orgId) ?? []), { threadId, facts }]);
      }
    }
    const untold = new Set<string>();
    await Promise.all(
      [...byOrg].map(([orgId, entries]) =>
        this.host
          .org(orgId)
          .recordWorkstreamThreadFacts(owner, entries)
          .catch(() => {
            for (const { threadId } of entries) untold.add(threadId);
          }),
      ),
    );
    for (const { thread_id } of due) {
      if (untold.has(thread_id)) continue;
      // Anything that changed in the meantime is due earlier than the retry, and stays so.
      this.sql.exec(
        `UPDATE workstream_thread_facts SET told_at = ?, due = NULLIF(due, ?) WHERE thread_id = ?`,
        now,
        retryAt,
        thread_id,
      );
    }
    this.host.wakeChanged();
  }

  nextWake(): number | null {
    return (
      this.sql
        .exec<{ at: number | null }>("SELECT MIN(due) AS at FROM workstream_thread_facts")
        .toArray()[0]?.at ?? null
    );
  }

  forget(): void {
    this.sql.exec("DELETE FROM workstream_thread_facts");
  }
}
