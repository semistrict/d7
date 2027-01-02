import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  WORKSTREAM_WATCH_PREFIX,
  type DescribedThread,
  type ThreadAbout,
  ThreadRecap,
  type ThreadState,
} from "@t3tools/contracts/dockyardProtocol";
import { ThreadHold } from "@t3tools/contracts/threadHold";
import {
  parseWorkstreamWatchHoldId,
  type WorkstreamThreadStatus,
} from "@t3tools/contracts/workstreams";
import * as Schema from "effect/Schema";

import type { SqlMigration } from "../db/migrate.ts";
import type { MachineLink, ThreadReport } from "./MachineLink.ts";

const RETRY_MS = 60_000;

const RecapJson = Schema.fromJsonString(ThreadRecap);
const encodeRecap = Schema.encodeSync(RecapJson);
const decodeRecap = Schema.decodeUnknownSync(RecapJson);
const HoldJson = Schema.fromJsonString(ThreadHold);
const encodeHold = Schema.encodeSync(HoldJson);
const decodeHold = Schema.decodeUnknownSync(HoldJson);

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

export const workstreamWatchHoldsMigration: SqlMigration = {
  id: "008_workstream_watch_holds",
  statements: [
    `CREATE TABLE IF NOT EXISTS workstream_watch_holds (
      org_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      hold_id TEXT NOT NULL,
      hold_json TEXT NOT NULL,
      PRIMARY KEY (org_id, thread_id, hold_id)
    )`,
    `CREATE TABLE IF NOT EXISTS workstream_watch_releases (
      org_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      hold_id TEXT NOT NULL,
      PRIMARY KEY (org_id, thread_id, hold_id)
    )`,
    `CREATE TABLE IF NOT EXISTS workstream_watch_holds_seq (
      id INTEGER PRIMARY KEY CHECK(id=1),
      seq INTEGER NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS machine_identity (
      id INTEGER PRIMARY KEY CHECK(id=1),
      machine_id TEXT NOT NULL
    )`,
  ],
};

/** What an organization is told of a thread in its workstreams. */
export interface WorkstreamThreadNews {
  readonly status: WorkstreamThreadStatus;
  readonly fromWatch?: boolean;
  /** A cloud forge tool merged a PR directly, without a local PR watch. */
  readonly mergedPullRequest?: boolean;
  /** Thread that initiated the latest lifecycle change (`settle`/`unsettle`/`archive`/`unarchive`). */
  readonly lifecycleActorThreadId?: string;
  /** Thread whose agent interrupted the latest turn, when a person did not. */
  readonly stoppedByThreadId?: string;
  /** Run id of the interrupted turn, so delayed recaps match the exact stopped turn. */
  readonly stoppedTurnId?: string;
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
  workstreamWatchHoldsOf?(
    owner: string,
    machineId: string,
  ): Promise<ReadonlyArray<{ readonly threadId: string; readonly hold: ThreadHold }>>;
  releaseWorkstreamWatchHold?(
    workstreamId: string,
    owner: string,
    machineId: string,
    threadId: string,
    holdGen: string,
  ): Promise<void>;
}

export interface WorkstreamThreadsHost {
  readonly owner: () => string | null;
  readonly environmentId: () => string | null;
  readonly machineId?: () => string | null;
  readonly hasThread: (threadId: string) => boolean;
  readonly orgIds: (owner: string) => Promise<ReadonlyArray<string>>;
  readonly org: (orgId: string) => WorkstreamThreadsOrg;
  /** Called with all followed threads once they were read anew. */
  readonly followed: (threadIds: ReadonlyArray<string>) => void;
  /** Called each time an organization took the news of a thread. */
  readonly newsTaken: (threadId: string) => void;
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

const newsOf = ({ state, about, lifecycleActorThreadId }: ThreadReport): WorkstreamThreadNews => ({
  status: statusOf(state),
  ...(state.type === "idle" &&
  (state.lastTurn?.fromWatch === true ||
    state.lastTurn?.deliveryId?.startsWith(WORKSTREAM_WATCH_PREFIX))
    ? { fromWatch: true }
    : {}),
  ...(lifecycleActorThreadId !== undefined ? { lifecycleActorThreadId } : {}),
  ...(state.type === "idle" && state.lastTurn?.stoppedByThreadId !== undefined
    ? {
        stoppedByThreadId: state.lastTurn.stoppedByThreadId,
        stoppedTurnId: state.lastTurn.id,
      }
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

  orgIdsOf(threadId: string): ReadonlyArray<string> {
    return this.sql
      .exec<{ org_id: string }>(
        "SELECT org_id FROM workstream_threads WHERE thread_id = ?",
        threadId,
      )
      .toArray()
      .map(({ org_id }) => org_id);
  }

  describedThreads(): ReadonlyArray<DescribedThread> {
    const recaps = new Map<string, ThreadRecap | null>();
    for (const { thread_id, recap } of this.rows()) {
      recaps.set(thread_id, recap === null ? (recaps.get(thread_id) ?? null) : decodeRecap(recap));
    }
    return [...recaps].map(([id, recap]) => ({ threadId: ThreadId.make(id), recap }));
  }

  private holdRows(): ReadonlyArray<{
    readonly org_id: string;
    readonly thread_id: string;
    readonly hold_id: string;
    readonly hold_json: string;
  }> {
    return this.sql
      .exec<{
        org_id: string;
        thread_id: string;
        hold_id: string;
        hold_json: string;
      }>(
        "SELECT org_id, thread_id, hold_id, hold_json FROM workstream_watch_holds ORDER BY thread_id, hold_id",
      )
      .toArray();
  }

  holdsSeq(): number {
    return (
      this.sql
        .exec<{ seq: number }>("SELECT seq FROM workstream_watch_holds_seq WHERE id = 1")
        .toArray()[0]?.seq ?? 0
    );
  }

  private bumpHoldsSeq(): number {
    const next = this.holdsSeq() + 1;
    this.sql.exec("INSERT OR REPLACE INTO workstream_watch_holds_seq VALUES (1, ?)", next);
    return next;
  }

  syncHolds(): ReadonlyArray<{
    readonly threadId: string;
    readonly holds: ReadonlyArray<ThreadHold>;
  }> {
    const byThread = new Map<string, Map<string, ThreadHold>>();
    for (const row of this.holdRows()) {
      let threadMap = byThread.get(row.thread_id);
      if (threadMap === undefined) {
        threadMap = new Map();
        byThread.set(row.thread_id, threadMap);
      }
      threadMap.set(row.hold_id, decodeHold(row.hold_json));
    }
    return [...byThread].map(([threadId, holds]) => ({ threadId, holds: [...holds.values()] }));
  }

  released(threadId: string, holdIds: ReadonlyArray<string>): void {
    const parsed = holdIds
      .map((holdId) => ({ holdId, target: parseWorkstreamWatchHoldId(holdId) }))
      .filter(
        (
          entry,
        ): entry is {
          readonly holdId: string;
          readonly target: { readonly workstreamId: string; readonly holdGen: string };
        } => entry.target !== null,
      );
    if (parsed.length === 0) return;
    let changed = false;
    this.transaction(() => {
      for (const { holdId } of parsed) {
        const orgIds = this.sql
          .exec<{ org_id: string }>(
            "SELECT DISTINCT org_id FROM workstream_watch_holds WHERE thread_id = ? AND hold_id = ?",
            threadId,
            holdId,
          )
          .toArray()
          .map(({ org_id }) => org_id);
        const deleted = this.sql
          .exec(
            "DELETE FROM workstream_watch_holds WHERE thread_id = ? AND hold_id = ? RETURNING hold_id",
            threadId,
            holdId,
          )
          .toArray();
        if (deleted.length > 0) changed = true;
        const targets = orgIds.length > 0 ? orgIds : [""];
        for (const orgId of targets) {
          this.sql.exec(
            "INSERT OR IGNORE INTO workstream_watch_releases VALUES (?, ?, ?)",
            orgId,
            threadId,
            holdId,
          );
        }
        this.link.recallByHoldId(threadId, holdId);
      }
      if (changed) this.bumpHoldsSeq();
    });
    if (changed) this.link.holdsChanged();
    this.releaseSoon();
  }

  private refreshes: Promise<boolean> = Promise.resolve(true);
  /**
   * Reads anew which threads are in workstreams. Tried again later if an organization fails. One
   * at a time, so an older answer never replaces a newer one. Returns true iff the refresh succeeded.
   */
  refresh(): Promise<boolean> {
    const next = this.refreshes.then(
      () => this.refreshOnce().catch(() => false),
      () => this.refreshOnce().catch(() => false),
    );
    this.refreshes = next;
    return next;
  }

  private async refreshOnce(): Promise<boolean> {
    const owner = this.host.owner();
    const environmentId = this.host.environmentId();
    if (owner === null || environmentId === null) return false;
    const machineId = this.host.machineId?.() ?? null;
    // Set first, so a refresh this object does not live to finish is made up for.
    this.retry("refresh", Date.now() + RETRY_MS);
    const before = this.followedThreads();
    const beforeHoldsKey = JSON.stringify(
      this.holdRows().map(({ thread_id, hold_id, hold_json }) => [thread_id, hold_id, hold_json]),
    );
    const orgIds = await this.host.orgIds(owner);
    const linked = await Promise.all(
      orgIds.map(async (orgId) => {
        const org = this.host.org(orgId);
        const [threads, holds] = await Promise.all([
          org.workstreamThreadsOf(owner),
          machineId !== null && org.workstreamWatchHoldsOf
            ? org.workstreamWatchHoldsOf(owner, machineId)
            : Promise.resolve([]),
        ]);
        return {
          orgId,
          threads: threads.filter((thread) =>
            thread.environmentId === null
              ? this.host.hasThread(thread.threadId)
              : thread.environmentId === environmentId,
          ),
          holds,
        };
      }),
    );
    this.transaction(() => {
      const rows = this.rows();
      const newsOfThread = new Map(rows.map(({ thread_id, news }) => [thread_id, news]));
      const unsent = new Set(
        rows
          .filter(({ sent }) => sent === 0)
          .map(({ org_id, thread_id }) => `${org_id} ${thread_id}`),
      );
      const pendingReleases = new Set(
        this.sql
          .exec<{ org_id: string; thread_id: string; hold_id: string }>(
            "SELECT org_id, thread_id, hold_id FROM workstream_watch_releases",
          )
          .toArray()
          .map(({ org_id, thread_id, hold_id }) => `${org_id}:${thread_id}:${hold_id}`),
      );
      this.sql.exec("DELETE FROM workstream_threads");
      this.sql.exec("DELETE FROM workstream_watch_holds");
      for (const { orgId, threads, holds } of linked) {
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
        for (const { threadId, hold } of holds) {
          if (
            pendingReleases.has(`${orgId}:${threadId}:${hold.id}`) ||
            pendingReleases.has(`:${threadId}:${hold.id}`)
          ) {
            continue;
          }
          this.sql.exec(
            "INSERT OR REPLACE INTO workstream_watch_holds VALUES (?, ?, ?, ?)",
            orgId,
            threadId,
            hold.id,
            encodeHold(hold),
          );
        }
      }
    });
    this.retry("refresh", null);
    const after = this.followedThreads();
    this.host.followed(after);
    const known = new Set(before);
    if (after.length !== known.size || after.some((id) => !known.has(id))) {
      this.link.followedChanged();
    }
    const afterHoldsKey = JSON.stringify(
      this.holdRows().map(({ thread_id, hold_id, hold_json }) => [thread_id, hold_id, hold_json]),
    );
    if (afterHoldsKey !== beforeHoldsKey) {
      this.bumpHoldsSeq();
      this.link.holdsChanged();
    }
    this.sendSoon();
    this.releaseSoon();
    return true;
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
      this.host.newsTaken(row.thread_id);
    }
  }

  private releasing: Promise<void> | null = null;
  private releaseSoon(): void {
    this.releasing ??= this.flushReleases().finally(() => {
      this.releasing = null;
    });
  }

  private async flushReleases(): Promise<void> {
    const owner = this.host.owner();
    const machineId = this.host.machineId?.() ?? null;
    if (owner === null || machineId === null) return;
    for (;;) {
      const [row] = this.sql
        .exec<{ org_id: string; thread_id: string; hold_id: string }>(
          "SELECT org_id, thread_id, hold_id FROM workstream_watch_releases LIMIT 1",
        )
        .toArray();
      if (row === undefined) {
        this.retry("release", null);
        return;
      }
      const parsed = parseWorkstreamWatchHoldId(row.hold_id);
      if (parsed === null) {
        this.sql.exec(
          "DELETE FROM workstream_watch_releases WHERE org_id = ? AND thread_id = ? AND hold_id = ?",
          row.org_id,
          row.thread_id,
          row.hold_id,
        );
        continue;
      }
      this.retry("release", Date.now() + RETRY_MS);
      try {
        const targetOrgs = row.org_id.length > 0 ? [row.org_id] : await this.host.orgIds(owner);
        await Promise.all(
          targetOrgs.map((orgId) =>
            this.host
              .org(orgId)
              .releaseWorkstreamWatchHold?.(
                parsed.workstreamId,
                owner,
                machineId,
                row.thread_id,
                parsed.holdGen,
              ),
          ),
        );
      } catch {
        return;
      }
      this.sql.exec(
        "DELETE FROM workstream_watch_releases WHERE org_id = ? AND thread_id = ? AND hold_id = ?",
        row.org_id,
        row.thread_id,
        row.hold_id,
      );
    }
  }

  private retry(kind: "refresh" | "send" | "release", at: number | null): void {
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
    if (due.has("release")) {
      this.releaseSoon();
      await this.releasing;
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
    this.sql.exec("DELETE FROM workstream_watch_holds");
    this.sql.exec("DELETE FROM workstream_watch_releases");
    this.sql.exec("DELETE FROM workstream_retries");
  }
}
