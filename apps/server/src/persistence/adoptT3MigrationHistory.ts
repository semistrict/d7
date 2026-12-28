import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

import { migrationEntries } from "./Migrations.ts";

type MigrationRow = { readonly id: number; readonly name: string };

// Migrations T3 Code does not have. T3 Code numbers everything after them lower than this build
// does, so a new Dockyard-only migration must be listed here. Each must be safe to run late.
export const DOCKYARD_ONLY_MIGRATION_IDS: ReadonlySet<number> = new Set([
  136, 137, 138, 173, 174, 175, 188, 190, 193, 194,
]);
const FIRST_DIVERGENT_ID = Math.min(...DOCKYARD_ONLY_MIGRATION_IDS);

const dockyardOnly = migrationEntries.filter(([id]) => DOCKYARD_ONLY_MIGRATION_IDS.has(id));
const dockyardOnlyNames = new Set<string>(dockyardOnly.map(([, name]) => name));
const t3Migrations = new Map(
  migrationEntries
    .filter(([id]) => !DOCKYARD_ONLY_MIGRATION_IDS.has(id))
    .map(([id, name]) => [
      id - dockyardOnly.filter(([other]) => other < id).length,
      { id, name: name as string },
    ]),
);

/** The migrations this build shares with T3 Code, under T3 Code's own ids. */
export const t3MigrationManifest = [...t3Migrations].map(([id, { name }]) => [id, name] as const);

/** Where each of T3 Code's recorded migrations sits in this build, or why the history is refused. */
export function planT3MigrationHistory(recorded: ReadonlyArray<MigrationRow>) {
  const moves: Array<{ readonly from: number; readonly to: number }> = [];
  // A home Dockyard already migrated uses this build's ids.
  if (recorded.some(({ name }) => dockyardOnlyNames.has(name))) return { moves };
  for (const { id, name } of recorded) {
    if (id < FIRST_DIVERGENT_ID) continue;
    const known = t3Migrations.get(id);
    if (known?.name !== name) {
      return {
        reason: `This Dockyard 7 build does not support T3 Code database migration ${id}_${name}. Update Dockyard 7 and try again.`,
      };
    }
    moves.push({ from: id, to: known.id });
  }
  return { moves };
}

/** Rewrites a copied T3 Code database's history to this build's ids, so startup migrations can finish it. */
export const adoptT3MigrationHistory = Effect.fn("adoptT3MigrationHistory")(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      const plan = planT3MigrationHistory(
        yield* sql<MigrationRow>`SELECT migration_id AS id, name FROM effect_sql_migrations`,
      );
      if (plan.reason !== undefined) {
        return yield* new Migrator.MigrationError({ kind: "BadState", message: plan.reason });
      }
      // Highest first: every id moves up, into a slot the previous move left free.
      const moves = plan.moves.toSorted((a, b) => b.from - a.from);
      for (const { from, to } of moves) {
        yield* sql`UPDATE effect_sql_migrations SET migration_id = ${to} WHERE migration_id = ${from}`;
      }
      const head = moves[0]?.to ?? 0;
      for (const [id, name, load] of dockyardOnly) {
        if (id > head) continue;
        yield* (yield* Effect.promise(load)).default;
        yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (${id}, ${name})`;
      }
    }),
  );
});
