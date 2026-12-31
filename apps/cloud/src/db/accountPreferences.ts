import { defineSchema, defineTable, v } from "@lunora/server";
import {
  createShardCtxDb,
  runShardMigrations,
  type SchemaLike,
  type SqlExec,
} from "@lunora/shard-engine";
import { CloudPreferences } from "@t3tools/contracts/settings";
import { runSqlMigrations } from "./migrate.ts";

const schema = defineSchema({
  accountPreferences: defineTable({ value_json: v.string() }).commitOrdered(),
}) as unknown as SchemaLike;

const importedKeys = [...Object.keys(CloudPreferences.fields), "cloud_machine_opt_out"];

export function migrateAccountPreferences(storage: DurableObjectStorage) {
  storage.transactionSync(() => {
    runShardMigrations(storage.sql as unknown as SqlExec, schema);
    runSqlMigrations(storage.sql, [
      {
        id: "010_lunora_account_preferences",
        statements: [
          "ALTER TABLE client_preferences RENAME TO client_preferences_pre_lunora",
          `INSERT INTO accountPreferences (id, _creationTime, __doc__)
           SELECT name, 0, json_object('_id', name, '_creationTime', 0, '_commitSeq', 0, 'value_json', value_json)
           FROM client_preferences_pre_lunora WHERE name IN ('${importedKeys.join("','")}')`,
        ],
      },
    ]);
  });
}

export function accountPreferences(
  storage: DurableObjectStorage,
  patch: Record<string, unknown>,
  seed: CloudPreferences,
) {
  const read = () =>
    Object.fromEntries(
      storage.sql
        .exec<{ id: string; value_json: string }>(
          "SELECT id, json_extract(__doc__, '$.value_json') AS value_json FROM accountPreferences",
        )
        .toArray()
        .map(({ id, value_json }) => [id, JSON.parse(value_json) as unknown]),
    );
  if (!Object.keys(patch).length && !Object.keys(seed).length) return read();

  return storage.transaction(async () => {
    const db = createShardCtxDb({
      sql: storage.sql as unknown as SqlExec,
      schema,
      inTransaction: () => true,
    });
    const current = read();
    for (const [id, value] of Object.entries({ ...seed, ...patch })) {
      const fields = { value_json: JSON.stringify(value) };
      if (!Object.hasOwn(current, id)) {
        await db.insert("accountPreferences", { _id: id, ...fields }, { allowExplicitId: true });
      } else if (Object.hasOwn(patch, id)) {
        await db.patch("accountPreferences", id, fields);
      } else {
        continue;
      }
      current[id] = value;
    }
    return current;
  });
}
