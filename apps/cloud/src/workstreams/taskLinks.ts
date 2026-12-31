import type { TaskLinkInput, WorkstreamTaskLink } from "@t3tools/contracts/workstreams";
import { workstreamTaskMentions } from "@t3tools/shared/workstreamTaskMentions";
import type { WorkstreamItemRow, WorkstreamShard } from "./lunora.ts";

export const BLOCKED_SQL = `EXISTS (
  SELECT 1 FROM org_task_links l JOIN org_workstream_items b ON b.id = l.source
  WHERE l.target = i.id AND l.kind = 'blocks' AND b.status IS NOT 'done'
)`;

type TaskText = Pick<WorkstreamItemRow, "id" | "title" | "body" | "prompt" | "outcome_summary">;

export class TaskLinks {
  private readonly sql: SqlStorage;
  constructor(sql: SqlStorage) {
    this.sql = sql;
  }

  async migrate(shard: WorkstreamShard) {
    if (
      this.sql
        .exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'org_task_links'")
        .toArray().length
    )
      return;
    await shard.write(async (db) => {
      this.sql.exec(`CREATE TABLE org_task_links (
      source TEXT NOT NULL REFERENCES workstreamItems(id) ON DELETE CASCADE,
      target TEXT NOT NULL REFERENCES workstreamItems(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      PRIMARY KEY (source, target, kind)
    )`);
      this.sql.exec("CREATE INDEX task_links_target ON org_task_links(target, kind)");
      for (const row of this.sql.exec<TaskText>(
        `SELECT id, title, body, prompt, outcome_summary FROM org_workstream_items
       WHERE kind = 'task' AND filing_state = 'filed' AND
         (instr(title, '/workstreams/') OR instr(body, '/workstreams/') OR
          instr(prompt, '/workstreams/') OR instr(outcome_summary, '/workstreams/'))`,
      ))
        this.indexText(row);
      // Invalidate cached details on both ends without reordering the workstreams.
      const affected = this.sql
        .exec<{ id: string; updated_at: number }>(`
        SELECT id, updated_at FROM org_workstreams WHERE id IN (
          SELECT workstream_id FROM org_workstream_items WHERE id IN (
            SELECT source FROM org_task_links UNION SELECT target FROM org_task_links
          )
        )`)
        .toArray();
      for (const row of affected)
        await db.patch("workstreams", row.id, { updated_at: row.updated_at });
    });
  }

  indexText(row: TaskText) {
    this.sql.exec("DELETE FROM org_task_links WHERE source = ? AND kind = 'mentions'", row.id);
    // Task IDs survive moves, even when the link still names the old workstream.
    for (const id of workstreamTaskMentions([
      row.title,
      row.body,
      row.prompt,
      row.outcome_summary,
    ])) {
      if (id === row.id) continue;
      this.sql.exec(
        `INSERT OR IGNORE INTO org_task_links
         SELECT ?, id, 'mentions' FROM org_workstream_items
         WHERE id = ? AND kind = 'task' AND filing_state = 'filed'`,
        row.id,
        id,
      );
    }
  }

  read(ids: readonly string[]) {
    const byTask = new Map<string, WorkstreamTaskLink[]>();
    if (!ids.length) return byTask;
    const rows = this.sql.exec<{
      owner: string;
      relation: WorkstreamTaskLink["relation"];
      id: string;
      title: string;
      workstream_id: string;
      status: string | null;
    }>(
      `WITH ids AS (SELECT value FROM json_each(?))
        SELECT l.source AS owner, l.kind AS relation, i.id, i.title, i.workstream_id, i.status
        FROM org_task_links l JOIN org_workstream_items i ON i.id = l.target
        WHERE l.source IN ids
        UNION ALL
        SELECT l.target, CASE l.kind WHEN 'blocks' THEN 'blocked_by' WHEN 'mentions' THEN 'mentioned_by' ELSE 'related' END,
          i.id, i.title, i.workstream_id, i.status
        FROM org_task_links l JOIN org_workstream_items i ON i.id = l.source
        WHERE l.target IN ids`,
      JSON.stringify(ids),
    );
    for (const row of rows) {
      const links = byTask.get(row.owner) ?? [];
      links.push({
        relation: row.relation,
        taskId: row.id,
        workstreamId: row.workstream_id,
        title: row.title,
        done: row.status === "done",
      });
      byTask.set(row.owner, links);
    }
    return byTask;
  }

  // A schedule may have come due while the task was blocked. Capture those
  // tasks before a blocker is completed, deleted or unlinked.
  deferred(ids: readonly string[]) {
    return new Set(
      this.sql
        .exec<{ id: string }>(
          `SELECT i.id FROM org_task_links l
      JOIN org_workstream_items i ON i.id = l.target
      JOIN org_workstream_items b ON b.id = l.source
      WHERE l.source IN (SELECT value FROM json_each(?)) AND l.kind = 'blocks'
        AND b.status IS NOT 'done' AND i.schedule_state = 'ready'`,
          JSON.stringify(ids),
        )
        .toArray()
        .map((row) => row.id),
    );
  }

  // A scheduled "after task" edge and an explicit blocker can form a cycle together.
  wouldCycle(blocker: string, blocked: string) {
    return (
      this.sql
        .exec(
          `WITH RECURSIVE prerequisites(id) AS (
         SELECT ?
         UNION SELECT source FROM org_task_links JOIN prerequisites ON target = id WHERE kind = 'blocks'
         UNION SELECT i.depends_on_task_id FROM org_workstream_items i JOIN prerequisites p ON p.id = i.id
           WHERE i.depends_on_task_id IS NOT NULL
       ) SELECT 1 FROM prerequisites WHERE id = ? LIMIT 1`,
          blocker,
          blocked,
        )
        .toArray().length > 0
    );
  }

  set(input: TaskLinkInput) {
    const { taskId, otherTaskId, relation, remove } = input;
    const reverse = relation === "blocked_by" || (relation === "related" && taskId > otherTaskId);
    const [source, target] = reverse ? [otherTaskId, taskId] : [taskId, otherTaskId];
    const kind = relation === "related" ? "related" : "blocks";
    if (!remove && kind === "blocks" && this.wouldCycle(source, target)) return false;
    this.sql.exec(
      remove
        ? "DELETE FROM org_task_links WHERE source = ? AND target = ? AND kind = ?"
        : "INSERT OR IGNORE INTO org_task_links VALUES (?, ?, ?)",
      source,
      target,
      kind,
    );
    return true;
  }
}
