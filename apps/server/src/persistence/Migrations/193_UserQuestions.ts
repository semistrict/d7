import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS user_questions (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      project_id TEXT,
      run_id TEXT,
      node_id TEXT,
      request_id TEXT,
      status TEXT NOT NULL,
      questions_json TEXT NOT NULL,
      assumption_json TEXT,
      answer_json TEXT,
      accepted_at TEXT,
      dismissed_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS user_questions_thread_idx
    ON user_questions(thread_id, updated_at DESC)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS user_questions_status_idx
    ON user_questions(status, updated_at DESC)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS user_questions_request_idx
    ON user_questions(request_id)
    WHERE request_id IS NOT NULL
  `;
});
