import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(user_questions)`;
  if (!columns.some((column) => column.name === "waiting_reason")) {
    yield* sql`
      ALTER TABLE user_questions ADD COLUMN waiting_reason TEXT
    `;
  }
});
