import type { WorkstreamWriter, WorkstreamReportRow } from "./lunora.ts";
import type { ReportedPullRequest, ThreadRecap } from "@t3tools/contracts/dockyardProtocol";
import type {
  WorkstreamThreadFacts,
  WorkstreamThreadOverview,
  WorkstreamThreadReport,
  WorkstreamThreadStatus,
} from "@t3tools/contracts/workstreams";
import { threadOverviewOf } from "@t3tools/shared/workstreamThreadOverview";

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
      .exec<WorkstreamReportRow>(
        `SELECT *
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
      overview: row.overview_json
        ? (JSON.parse(row.overview_json) as WorkstreamThreadOverview)
        : null,
    };
  }

  /** News without a description or a recap leaves the ones from before. */
  async record(
    db: WorkstreamWriter,
    threadId: string,
    { status, finishedAt, about }: WorkstreamThreadNews,
  ) {
    const id = "report:" + threadId;
    const previous = this.get(threadId);
    const news = {
      status,
      finishedAt: finishedAt ?? previous?.finishedAt ?? null,
      recap: about?.recap ? boundedRecap(about.recap) : (previous?.recap ?? null),
    };
    const fields = {
      status,
      finished_at: news.finishedAt,
      pull_requests_json: JSON.stringify(
        about ? boundedPullRequests(about.pullRequests) : (previous?.pullRequests ?? []),
      ),
      recap_json: news.recap === null ? null : JSON.stringify(news.recap),
      overview_json: JSON.stringify(threadOverviewOf(news, previous?.overview)),
    };
    if (previous) await db.patch("workstreamReports", id, fields);
    else
      await db.insert(
        "workstreamReports",
        { _id: id, thread_id: threadId, ...fields },
        { allowExplicitId: true },
      );
  }

  /** False when nothing was reported of the thread, or when this says nothing new. */
  async recordFacts(
    db: WorkstreamWriter,
    threadId: string,
    facts: WorkstreamThreadFacts,
  ): Promise<boolean> {
    const report = this.get(threadId);
    if (report === null) return false;
    const overview = JSON.stringify(threadOverviewOf(report, facts));
    if (overview === JSON.stringify(report.overview)) return false;
    await db.patch("workstreamReports", "report:" + threadId, { overview_json: overview });
    return true;
  }

  async prune(db: WorkstreamWriter) {
    const orphans = this.sql
      .exec<{ thread_id: string }>(
        "SELECT thread_id FROM org_thread_reports WHERE thread_id NOT IN (SELECT thread_id FROM org_workstream_threads)",
      )
      .toArray();
    for (const row of orphans) await db.delete("workstreamReports", "report:" + row.thread_id);
  }
}
