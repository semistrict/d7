import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { MINI_ORB_THREAD_ID } from "@t3tools/contracts/realtimeVoice";
import type { PersistentAgentContextEntry } from "@t3tools/provider-core/server/persistentAgentInstructions";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

interface PersistentAgentRow {
  readonly thread_id: string;
  readonly name: string | null;
  readonly description: string | null;
  readonly project_title: string | null;
  readonly workspace_root: string | null;
}

interface StartedActiveThreadRow {
  readonly thread_id: string;
}

/** Loads all active (non-archived, non-deleted) persistent-identity threads across every project. */
export const listActivePersistentAgents = Effect.fn("PersistentAgentContext.listActive")(function* (
  sql: SqlClient.SqlClient,
) {
  const rows = yield* sql<PersistentAgentRow>`
    SELECT
      t.thread_id,
      json_extract(t.payload_json, '$.persistentIdentity.name') AS name,
      json_extract(t.payload_json, '$.persistentIdentity.description') AS description,
      p.title AS project_title,
      p.workspace_root AS workspace_root
    FROM orchestration_v2_projection_threads AS t
    LEFT JOIN projection_projects AS p
      ON p.project_id = t.project_id
      AND p.deleted_at IS NULL
    WHERE t.deleted_at IS NULL
      AND t.archived_at IS NULL
      AND t.thread_id <> ${MINI_ORB_THREAD_ID}
      AND json_valid(t.payload_json)
      AND json_type(t.payload_json, '$.persistentIdentity') = 'object'
    ORDER BY t.thread_id ASC
  `.pipe(NodeSqliteClient.readOnly);

  const entries: Array<PersistentAgentContextEntry> = [];
  for (const row of rows) {
    const name = typeof row.name === "string" ? row.name.trim() : "";
    const description = typeof row.description === "string" ? row.description.trim() : "";
    if (name.length === 0 || description.length === 0) continue;
    entries.push({
      threadId: ThreadId.make(row.thread_id),
      name,
      description,
      projectTitle: row.project_title?.trim() || "Project",
      workspaceRoot: row.workspace_root?.trim() || "",
    });
  }
  return entries;
});

/**
 * Loads all active (non-archived, non-deleted) threads across every project that have already
 * started at least one run or provider thread. Unstarted threads receive the full roster on their
 * first turn instead.
 */
export const listStartedActiveThreads = Effect.fn("PersistentAgentContext.listStartedActive")(
  function* (sql: SqlClient.SqlClient) {
    const rows = yield* sql<StartedActiveThreadRow>`
      SELECT t.thread_id
      FROM orchestration_v2_projection_threads AS t
      WHERE t.deleted_at IS NULL
        AND t.archived_at IS NULL
        AND t.thread_id <> ${MINI_ORB_THREAD_ID}
        AND (
          EXISTS (
            SELECT 1
            FROM orchestration_v2_projection_provider_threads AS pt
            WHERE pt.thread_id = t.thread_id
          )
          OR EXISTS (
            SELECT 1
            FROM orchestration_v2_projection_runs AS r
            WHERE r.thread_id = t.thread_id
          )
        )
      ORDER BY t.thread_id ASC
    `.pipe(NodeSqliteClient.readOnly);

    return rows.map((row) => ThreadId.make(row.thread_id));
  },
);
