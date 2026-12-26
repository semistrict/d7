import type { ReportedPullRequest, ThreadRecap } from "@t3tools/contracts/dockyardProtocol";
import type {
  WorkstreamThreadReport,
  WorkstreamThreadStatus,
} from "@t3tools/contracts/workstreams";

import type { SqlMigration } from "../db/migrate.ts";
import type { WorkstreamThreadNews } from "../threads/WorkstreamThreads.ts";

const MAX_PULL_REQUESTS = 50;
const MAX_LINE_CHARS = 600;

export const threadReportsMigration: SqlMigration = {
  id: "017_thread_reports",
  statements: [
    `CREATE TABLE IF NOT EXISTS org_thread_reports (
      thread_id TEXT PRIMARY KEY NOT NULL,
      status TEXT NOT NULL,
      finished_at INTEGER,
      pull_requests_json TEXT NOT NULL DEFAULT '[]',
      recap_json TEXT
    )`,
  ],
};

type ReportRow = {
  status: string;
  finished_at: number | null;
  pull_requests_json: string;
  recap_json: string | null;
};

const clip = (text: string | null) => (text === null ? null : text.trim().slice(0, MAX_LINE_CHARS));

/** Other members see these, and the machine they come from is not theirs. */
const boundedPullRequests = (pullRequests: ReadonlyArray<ReportedPullRequest>) =>
  pullRequests
    .filter(({ url }) => /^https?:\/\//i.test(url))
    .slice(0, MAX_PULL_REQUESTS)
    .map((pullRequest) => ({ ...pullRequest, title: clip(pullRequest.title) }));

const boundedRecap = (recap: ThreadRecap): ThreadRecap => ({
  turnId: recap.turnId,
  done: clip(recap.done),
  next: clip(recap.next),
  blocked: clip(recap.blocked),
  needsUser: clip(recap.needsUser),
});

/** The latest news of each linked thread. Whether a viewer may see it is the caller's to check. */
export class ThreadReports {
  private readonly sql: SqlStorage;
  constructor(sql: SqlStorage) {
    this.sql = sql;
  }

  get(threadId: string): WorkstreamThreadReport | null {
    const [row] = this.sql
      .exec<ReportRow>(
        `SELECT status, finished_at, pull_requests_json, recap_json
         FROM org_thread_reports WHERE thread_id = ?`,
        threadId,
      )
      .toArray();
    if (row === undefined) return null;
    return {
      status: row.status as WorkstreamThreadStatus,
      finishedAt: row.finished_at,
      pullRequests: JSON.parse(row.pull_requests_json) as ReadonlyArray<ReportedPullRequest>,
      recap: row.recap_json === null ? null : (JSON.parse(row.recap_json) as ThreadRecap),
    };
  }

  /** News without a description or a recap leaves the ones from before. */
  record(threadId: string, { status, finishedAt, about }: WorkstreamThreadNews): void {
    this.sql.exec(
      `INSERT INTO org_thread_reports (thread_id, status, finished_at, pull_requests_json, recap_json)
       VALUES (?1, ?2, ?3, COALESCE(?4, '[]'), ?5)
       ON CONFLICT(thread_id) DO UPDATE SET
         status = ?2,
         finished_at = COALESCE(?3, finished_at),
         pull_requests_json = COALESCE(?4, pull_requests_json),
         recap_json = COALESCE(?5, recap_json)`,
      threadId,
      status,
      finishedAt,
      about === undefined ? null : JSON.stringify(boundedPullRequests(about.pullRequests)),
      about?.recap === undefined ? null : JSON.stringify(boundedRecap(about.recap)),
    );
  }

  /** Forgets threads that left their last workstream. */
  prune(): void {
    this.sql.exec(
      "DELETE FROM org_thread_reports WHERE thread_id NOT IN (SELECT thread_id FROM org_workstream_threads)",
    );
  }
}
