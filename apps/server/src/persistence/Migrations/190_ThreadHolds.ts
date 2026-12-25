import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Questions between threads moved to Dockyard 7, and a thread now holds for anything outside its
 * environment. The questions open at the update have nobody left to follow them up, so they become
 * holds that have already expired, which tells their agents to ask again.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    UPDATE orchestration_v2_projection_threads
    SET payload_json = json_remove(
      json_set(payload_json, '$.holds', json((
        SELECT json_group_array(json_object(
          'id', json_extract(question.value, '$.id'),
          'summary', 'Waiting for an answer from ' || substr(coalesce(
            json_extract(question.value, '$.title'), json_extract(question.value, '$.threadId')), 1, 200),
          'openedAt', json_extract(question.value, '$.askedAt'),
          'expiresAt', json_extract(question.value, '$.askedAt'),
          'expiredMessage', 'No answer to your question (' || json_extract(question.value, '$.id')
            || ') to T3 thread ' || json_extract(question.value, '$.threadId')
            || ' will arrive, because T3 Code was updated while you waited. Ask again if it is still worth it.'
        ))
        FROM json_each(payload_json, '$.openQuestions') question
      ))),
      '$.openQuestions'
    )
    WHERE deleted_at IS NULL AND archived_at IS NULL
      AND (CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.openQuestions[0]') END) IS NOT NULL
  `;
  yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_threads_open_questions_idx`;
  // ProjectionStore.getThreadsWithHolds walks this instead of scanning every thread.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_holds_idx
    ON orchestration_v2_projection_threads(thread_id)
    WHERE deleted_at IS NULL AND archived_at IS NULL
      AND (CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.holds[0]') END) IS NOT NULL
  `;
});
