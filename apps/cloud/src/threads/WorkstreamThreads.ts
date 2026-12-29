import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  WORKSTREAM_WATCH_PREFIX,
  type DescribedThread,
  type ThreadAbout,
  ThreadRecap,
  type ThreadState,
} from "@t3tools/contracts/dockyardProtocol";
import type { WorkstreamThreadStatus } from "@t3tools/contracts/workstreams";
import * as Schema from "effect/Schema";

import type { SqlMigration } from "../db/migrate.ts";
import type { MachineLink, ThreadReport } from "./MachineLink.ts";

const RETRY_MS = 60_000;

const RecapJson = Schema.fromJsonString(ThreadRecap);
const encodeRecap = Schema.encodeSync(RecapJson);
const decodeRecap = Schema.decodeUnknownSync(RecapJson);

export const workstreamThreadsMigration: SqlMigration = {
  id: "007_workstream_threads",
  statements: [
    // Threads of this machine in a workstream of an organization, and their latest news.
    `CREATE TABLE IF NOT EXISTS workstream_threads (
      org_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      recap TEXT,
      news TEXT,
      sent INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (org_id, thread_id)
    )`,
    `CREATE TABLE IF NOT EXISTS workstream_retries (kind TEXT PRIMARY KEY, at INTEGER NOT NULL)`,
  ],
};

/** What an organization is told of a thread in its workstreams. */
export interface WorkstreamThreadNews {
  readonly status: WorkstreamThreadStatus;
  readonly fromWatch?: boolean;
  /** When the last turn ended, for a thread at rest after one. */
  readonly finishedAt: number | null;
  /** Absent from a machine whose T3 Code is too old to describe its threads. */
  readonly about?: ThreadAbout;
}

/** The organization's record, which decides what is linked and who sees it. */
export interface WorkstreamThreadsOrg {
  /** The owner's threads in its workstreams. Without an environment, any machine may have it. */
  workstreamThreadsOf(owner: string): Promise<
    ReadonlyArray<{
      readonly threadId: string;
      readonly environmentId: string | null;
      readonly recap: ThreadRecap | null;
      /** False while the organization has no news of the thread. */
      readonly reported: boolean;
    }>
  >;
  recordWorkstreamThread(
    owner: string,
    threadId: string,
    news: WorkstreamThreadNews,
    machineId?: string,
  ): Promise<void>;
}

export interface WorkstreamThreadsHost {
  readonly owner: () => string | null;
  readonly environmentId: () => string | null;
  readonly machineId?: () => string | null;
  readonly hasThread: (threadId: string) => boolean;
  readonly orgIds: (owner: string) => Promise<ReadonlyArray<string>>;
  readonly org: (orgId: string) => WorkstreamThreadsOrg;
  /** Call after anything changed when to look again. */
  readonly wakeChanged: () => void;
}

const statusOf = (state: ThreadState): WorkstreamThreadStatus => {
  switch (state.type) {
    case "working":
      return "working";
    case "waiting-for-user":
      return "needs-user";
    case "gone":
      return state.reason;
    case "idle":
      if (state.backgroundWork === true) return "working";
      return state.lastTurn?.outcome === "failed" ? "failed" : "idle";
  }
};

const newsOf = ({ state, about }: ThreadReport): WorkstreamThreadNews => ({
  status: statusOf(state),
  ...(state.type === "idle" &&
  (state.lastTurn?.fromWatch === true ||
    state.lastTurn?.deliveryId?.startsWith(WORKSTREAM_WATCH_PREFIX))
    ? { fromWatch: true }
    : {}),
  finishedAt:
    state.type === "idle" && state.lastTurn !== null ? Date.parse(state.lastTurn.endedAt) : null,
  ...(about === undefined ? {} : { about }),
});

type Row = {
  org_id: string;
  thread_id: string;
  recap: string | null;
  news: string | null;
  sent: number;
};

/** Keeps the workstreams of the owner's organizations told of the threads on this machine. */
export class WorkstreamThreads {
  private readonly sql: SqlStorage;
  private readonly transaction: <A>(run: () => A) => A;
  private readonly host: WorkstreamThreadsHost;
  /** Set by the owner of both. */
  link!: MachineLink;
  constructor(ctx: DurableObjectState, host: WorkstreamThreadsHost) {
    this.sql = ctx.storage.sql;
    this.transaction = (run) => ctx.storage.transactionSync(run);
    this.host = host;
  }

  private rows(): ReadonlyArray<Row> {
    return this.sql
      .exec<Row>("SELECT org_id, thread_id, recap, news, sent FROM workstream_threads")
      .toArray();
  }

  followedThreads(): ReadonlyArray<string> {
    return [...new Set(this.rows().map(({ thread_id }) => thread_id))];
  }

  describedThreads(): ReadonlyArray<DescribedThread> {
    const recaps = new Map<string, ThreadRecap | null>();
    for (const { thread_id, recap } of this.rows()) {
      recaps.set(thread_id, recap === null ? (recaps.get(thread_id) ?? null) : decodeRecap(recap));
    }
    return [...recaps].map(([id, recap]) => ({ threadId: ThreadId.make(id), recap }));
  }

  private refreshes: Promise<void> = Promise.resolve();
  /**
   * Reads anew which threads are in workstreams. Tried again later if an organization fails. One
   * at a time, so an older answer never replaces a newer one.
   */
  refresh(): Promise<void> {
    this.refreshes = this.refreshes.then(() => this.refreshOnce()).catch(() => undefined);
    return this.refreshes;
  }

  private async refreshOnce(): Promise<void> {
    const owner = this.host.owner();
    const environmentId = this.host.environmentId();
    if (owner === null || environmentId === null) return;
    // Set first, so a refresh this object does not live to finish is made up for.
    this.retry("refresh", Date.now() + RETRY_MS);
    const before = this.followedThreads();
    const orgIds = await this.host.orgIds(owner);
    const linked = await Promise.all(
      orgIds.map(async (orgId) => ({
        orgId,
        threads: (await this.host.org(orgId).workstreamThreadsOf(owner)).filter((thread) =>
          thread.environmentId === null
            ? this.host.hasThread(thread.threadId)
            : thread.environmentId === environmentId,
        ),
      })),
    );
    this.transaction(() => {
      const rows = this.rows();
      const newsOfThread = new Map(rows.map(({ thread_id, news }) => [thread_id, news]));
      const unsent = new Set(
        rows
          .filter(({ sent }) => sent === 0)
          .map(({ org_id, thread_id }) => `${org_id} ${thread_id}`),
      );
      this.sql.exec("DELETE FROM workstream_threads");
      for (const { orgId, threads } of linked) {
        for (const { threadId, recap, reported } of threads) {
          this.sql.exec(
            "INSERT OR REPLACE INTO workstream_threads VALUES (?, ?, ?, ?, ?)",
            orgId,
            threadId,
            recap === null ? null : encodeRecap(recap),
            newsOfThread.get(threadId) ?? null,
            reported && !unsent.has(`${orgId} ${threadId}`) ? 1 : 0,
          );
        }
      }
    });
    this.retry("refresh", null);
    const after = this.followedThreads();
    const known = new Set(before);
    if (after.length !== known.size || after.some((id) => !known.has(id))) {
      this.link.followedChanged();
    }
    this.sendSoon();
  }

  reported(report: ThreadReport): void {
    const recap = report.about?.recap;
    const news = JSON.stringify(newsOf(report));
    this.sql.exec(
      `UPDATE workstream_threads SET news = ?, sent = 0, recap = COALESCE(?, recap)
       WHERE thread_id = ? AND news IS NOT ?`,
      news,
      recap === undefined ? null : encodeRecap(recap),
      report.threadId,
      news,
    );
    this.sendSoon();
  }

  private sending: Promise<void> | null = null;
  private sendSoon(): void {
    this.sending ??= this.send().finally(() => {
      this.sending = null;
    });
  }

  /** One organization at a time, so a thread's older news never overtakes its newer. */
  private async send(): Promise<void> {
    const owner = this.host.owner();
    if (owner === null) return;
    for (;;) {
      const [row] = this.sql
        .exec<Row & { news: string }>(
          `SELECT org_id, thread_id, recap, news, sent FROM workstream_threads
           WHERE news IS NOT NULL AND sent = 0 LIMIT 1`,
        )
        .toArray();
      if (row === undefined) {
        this.retry("send", null);
        return;
      }
      this.retry("send", Date.now() + RETRY_MS);
      try {
        const machineId = this.host.machineId?.() ?? undefined;
        await this.host
          .org(row.org_id)
          .recordWorkstreamThread(
            owner,
            row.thread_id,
            JSON.parse(row.news) as WorkstreamThreadNews,
            machineId,
          );
      } catch {
        return;
      }
      this.sql.exec(
        "UPDATE workstream_threads SET sent = 1 WHERE org_id = ? AND thread_id = ? AND news = ?",
        row.org_id,
        row.thread_id,
        row.news,
      );
    }
  }

  private retry(kind: "refresh" | "send", at: number | null): void {
    if (at === null) this.sql.exec("DELETE FROM workstream_retries WHERE kind = ?", kind);
    else this.sql.exec("INSERT OR REPLACE INTO workstream_retries VALUES (?, ?)", kind, at);
    this.host.wakeChanged();
  }

  async tick(): Promise<void> {
    const due = new Set(
      this.sql
        .exec<{ kind: string }>("SELECT kind FROM workstream_retries WHERE at <= ?", Date.now())
        .toArray()
        .map(({ kind }) => kind),
    );
    if (due.has("refresh")) await this.refresh();
    if (due.has("send")) {
      this.sendSoon();
      await this.sending;
    }
  }

  nextWake(): number | null {
    return (
      this.sql
        .exec<{ at: number | null }>("SELECT MIN(at) AS at FROM workstream_retries")
        .toArray()[0]?.at ?? null
    );
  }

  forget(): void {
    this.sql.exec("DELETE FROM workstream_threads");
    this.sql.exec("DELETE FROM workstream_retries");
  }
}
