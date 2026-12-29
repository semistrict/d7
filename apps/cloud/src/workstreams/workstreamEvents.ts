import type { ReportedPullRequest } from "@t3tools/contracts/dockyardProtocol";
import type {
  WorkstreamEventPayload,
  WorkstreamEventRecord,
  WorkstreamEventType,
} from "@t3tools/contracts/workstreams";
import type { WorkstreamEventRow, WorkstreamShard, WorkstreamWriter } from "./lunora.ts";

const MAX_EVENTS_PER_WORKSTREAM = 200;
const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 200;
const MAX_SUMMARY_CHARS = 300;

export interface RecordWorkstreamEventInput {
  readonly workstreamId: string;
  readonly type: WorkstreamEventType;
  readonly summary: string;
  readonly actorUserId?: string | null | undefined;
  readonly actorDisplayName?: string | null | undefined;
  readonly sourceThreadId?: string | null | undefined;
  readonly itemId?: string | null | undefined;
  readonly threadId?: string | null | undefined;
  readonly prUrl?: string | null | undefined;
  readonly payload?: WorkstreamEventPayload | null | undefined;
  readonly createdAt?: number | undefined;
}

export interface PullRequestEventChange {
  readonly type:
    | "pr.opened"
    | "pr.state_changed"
    | "pr.checks_changed"
    | "pr.review_changed"
    | "pr.updated";
  readonly pullRequest: ReportedPullRequest;
  readonly summary: string;
  readonly deliverToThread: boolean;
  /** True for workstream-level milestones (opened, merged, closed, ready/draft) that always wake watchers even while the owning thread is open. */
  readonly notifyWatchers: boolean;
  readonly failed: boolean;
  readonly payload: WorkstreamEventPayload;
}

function prLabel(pr: ReportedPullRequest): string {
  return `${pr.repository}#${pr.number}`;
}

/**
 * Compares previous and current reported PRs of a linked workstream thread and produces
 * structured unified PR events, marking which external transitions should wake the owning thread
 * and which milestones should always wake workstream watchers.
 */
export function diffWorkstreamPullRequests(
  previous: ReadonlyArray<ReportedPullRequest>,
  current: ReadonlyArray<ReportedPullRequest>,
  hadPreviousReport: boolean,
): ReadonlyArray<PullRequestEventChange> {
  const prevByUrl = new Map(previous.map((pr) => [pr.url.toLowerCase(), pr] as const));
  const changes: PullRequestEventChange[] = [];

  for (const pr of current) {
    const key = pr.url.toLowerCase();
    const prev = prevByUrl.get(key);
    if (!prev) {
      if (!hadPreviousReport) continue;
      changes.push({
        type: "pr.opened",
        pullRequest: pr,
        summary: `PR opened: ${prLabel(pr)}${pr.title ? ` (${pr.title})` : ""}`,
        deliverToThread: false,
        notifyWatchers: true,
        failed: false,
        payload: {
          url: pr.url,
          repository: pr.repository,
          number: pr.number,
          title: pr.title,
          state: pr.state,
          isDraft: pr.isDraft,
        },
      });
      continue;
    }

    if (prev.state !== pr.state || prev.isDraft !== pr.isDraft) {
      // Skip initial state hydration (null -> open with unchanged draft) right after pr.opened.
      const isInitialOpenHydration =
        prev.state === null && pr.state === "open" && prev.isDraft === pr.isDraft;
      if (!isInitialOpenHydration) {
        const stateLabel =
          prev.state !== pr.state
            ? pr.state === "merged" || pr.state === "closed"
              ? pr.state
              : `${prev.state ?? "unknown"} → ${pr.state ?? "unknown"}`
            : pr.isDraft
              ? "marked draft"
              : "ready for review";
        const deliverToThread =
          prev.state !== null &&
          pr.state !== null &&
          (prev.state !== pr.state || prev.isDraft !== pr.isDraft);
        changes.push({
          type: "pr.state_changed",
          pullRequest: pr,
          summary: `PR ${prLabel(pr)} ${stateLabel}`,
          deliverToThread,
          notifyWatchers: true,
          failed: pr.state === "closed",
          payload: {
            url: pr.url,
            repository: pr.repository,
            number: pr.number,
            previousState: prev.state,
            state: pr.state,
            previousIsDraft: prev.isDraft,
            isDraft: pr.isDraft,
          },
        });
      }
    }

    if (prev.checks !== pr.checks) {
      const deliverToThread =
        pr.checks === "failing" || (pr.checks === "passing" && prev.checks !== null);
      changes.push({
        type: "pr.checks_changed",
        pullRequest: pr,
        summary: `PR ${prLabel(pr)} checks: ${pr.checks ?? "unknown"}`,
        deliverToThread,
        notifyWatchers: false,
        failed: pr.checks === "failing",
        payload: {
          url: pr.url,
          repository: pr.repository,
          number: pr.number,
          previousChecks: prev.checks,
          checks: pr.checks,
        },
      });
    }

    if (prev.review !== pr.review) {
      const deliverToThread = pr.review === "changes-requested" || pr.review === "approved";
      changes.push({
        type: "pr.review_changed",
        pullRequest: pr,
        summary: `PR ${prLabel(pr)} review: ${pr.review ?? "none"}`,
        deliverToThread,
        notifyWatchers: false,
        failed: pr.review === "changes-requested",
        payload: {
          url: pr.url,
          repository: pr.repository,
          number: pr.number,
          previousReview: prev.review,
          review: pr.review,
        },
      });
    }

    if (prev.title !== pr.title && prev.title !== null && pr.title !== null) {
      changes.push({
        type: "pr.updated",
        pullRequest: pr,
        summary: `PR ${prLabel(pr)} renamed to "${pr.title}"`,
        deliverToThread: false,
        notifyWatchers: false,
        failed: false,
        payload: {
          url: pr.url,
          repository: pr.repository,
          number: pr.number,
          previousTitle: prev.title,
          title: pr.title,
        },
      });
    }
  }

  return changes;
}

function mapEventRow(row: WorkstreamEventRow): WorkstreamEventRecord {
  let payload: WorkstreamEventPayload | null = null;
  if (row.payload_json) {
    try {
      const parsed = JSON.parse(row.payload_json);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        payload = parsed as WorkstreamEventPayload;
      }
    } catch {
      payload = null;
    }
  }
  return {
    id: row.id,
    workstreamId: row.workstream_id,
    seq: row.seq,
    type: row.type as WorkstreamEventType,
    summary: row.summary,
    actorUserId: row.actor_user_id,
    actorDisplayName: row.actor_display_name,
    sourceThreadId: row.source_thread_id,
    itemId: row.item_id,
    threadId: row.thread_id,
    prUrl: row.pr_url,
    payload,
    createdAt: row.created_at,
  };
}

/** Durable, per-workstream unified event log backed by the Lunora workstream shard. */
export class WorkstreamEvents {
  private readonly sql: SqlStorage;
  private readonly shard: WorkstreamShard;

  constructor(sql: SqlStorage, shard: WorkstreamShard) {
    this.sql = sql;
    this.shard = shard;
  }

  latestSeq(workstreamId: string): number {
    return (
      this.sql
        .exec<{ seq: number | null }>(
          "SELECT MAX(seq) AS seq FROM org_workstream_events WHERE workstream_id = ?",
          workstreamId,
        )
        .toArray()[0]?.seq ?? 0
    );
  }

  async recordInTx(
    db: WorkstreamWriter,
    input: RecordWorkstreamEventInput,
  ): Promise<WorkstreamEventRecord> {
    const now = input.createdAt ?? Date.now();
    const id = `evt_${crypto.randomUUID()}`;
    const summary = input.summary.trim().slice(0, MAX_SUMMARY_CHARS) || input.type;
    const payloadJson = input.payload ? JSON.stringify(input.payload) : null;
    const seq = this.latestSeq(input.workstreamId) + 1;

    await db.insert(
      "workstreamEvents",
      {
        _id: id,
        _creationTime: now,
        workstream_id: input.workstreamId,
        seq,
        type: input.type,
        summary,
        actor_user_id: input.actorUserId ?? null,
        actor_display_name: input.actorDisplayName ?? null,
        source_thread_id: input.sourceThreadId ?? null,
        item_id: input.itemId ?? null,
        thread_id: input.threadId ?? null,
        pr_url: input.prUrl ?? null,
        payload_json: payloadJson,
        created_at: now,
      },
      { allowExplicitId: true },
    );

    const cutoff = seq - MAX_EVENTS_PER_WORKSTREAM;
    if (cutoff > 0) {
      const stale = this.sql
        .exec<{ id: string }>(
          "SELECT id FROM org_workstream_events WHERE workstream_id = ? AND seq <= ?",
          input.workstreamId,
          cutoff,
        )
        .toArray();
      for (const row of stale) {
        await db.delete("workstreamEvents", row.id);
      }
    }

    return {
      id,
      workstreamId: input.workstreamId,
      seq,
      type: input.type,
      summary,
      actorUserId: input.actorUserId ?? null,
      actorDisplayName: input.actorDisplayName ?? null,
      sourceThreadId: input.sourceThreadId ?? null,
      itemId: input.itemId ?? null,
      threadId: input.threadId ?? null,
      prUrl: input.prUrl ?? null,
      payload: input.payload ?? null,
      createdAt: now,
    };
  }

  async record(input: RecordWorkstreamEventInput): Promise<WorkstreamEventRecord> {
    let recorded!: WorkstreamEventRecord;
    await this.shard.write(async (db) => {
      recorded = await this.recordInTx(db, input);
    });
    return recorded;
  }

  list(
    workstreamId: string,
    options?: {
      readonly sinceSeq?: number | undefined;
      readonly limit?: number | undefined;
      readonly visibleThread?: ((threadId: string) => boolean) | undefined;
    },
  ): { readonly events: ReadonlyArray<WorkstreamEventRecord>; readonly latestSeq: number } {
    const limit = Math.max(
      1,
      Math.min(MAX_LIST_LIMIT, Math.floor(options?.limit ?? DEFAULT_LIST_LIMIT)),
    );
    const sinceSeq =
      options?.sinceSeq !== undefined && Number.isFinite(options.sinceSeq)
        ? Math.max(0, Math.floor(options.sinceSeq))
        : undefined;

    const rawRows =
      sinceSeq !== undefined
        ? this.sql
            .exec<WorkstreamEventRow>(
              `SELECT * FROM org_workstream_events
               WHERE workstream_id = ? AND seq > ?
               ORDER BY seq ASC`,
              workstreamId,
              sinceSeq,
            )
            .toArray()
        : this.sql
            .exec<WorkstreamEventRow>(
              `SELECT * FROM org_workstream_events
               WHERE workstream_id = ?
               ORDER BY seq DESC`,
              workstreamId,
            )
            .toArray();

    const visibleThread = options?.visibleThread;
    const filtered: WorkstreamEventRecord[] = [];
    for (const row of rawRows) {
      if (row.thread_id !== null && visibleThread && !visibleThread(row.thread_id)) {
        continue;
      }
      const mapped = mapEventRow(row);
      const redacted =
        mapped.sourceThreadId !== null && visibleThread && !visibleThread(mapped.sourceThreadId)
          ? { ...mapped, sourceThreadId: null }
          : mapped;
      filtered.push(redacted);
      if (filtered.length >= limit) break;
    }

    const events = sinceSeq !== undefined ? filtered : filtered.reverse();
    const latestSeq = events.at(-1)?.seq ?? sinceSeq ?? 0;
    return { events, latestSeq };
  }

  async deleteForWorkstream(db: WorkstreamWriter, workstreamId: string): Promise<void> {
    const rows = this.sql
      .exec<{ id: string }>(
        "SELECT id FROM org_workstream_events WHERE workstream_id = ?",
        workstreamId,
      )
      .toArray();
    for (const row of rows) {
      await db.delete("workstreamEvents", row.id);
    }
  }
}
