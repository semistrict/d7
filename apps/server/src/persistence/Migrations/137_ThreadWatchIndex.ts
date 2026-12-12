import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // ProjectionStore.getThreadsWithThreadWatches walks this instead of scanning every thread.
  // Keep the WHERE identical to that query's; archived_at lets active sweeps filter here.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_thread_watches_idx
    ON orchestration_v2_projection_threads(updated_at, thread_id, archived_at)
    WHERE deleted_at IS NULL
      AND (CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.threadWatches[0]') END) IS NOT NULL
  `;
});
