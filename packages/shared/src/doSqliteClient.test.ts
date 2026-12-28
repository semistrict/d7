import * as NodeAssert from "node:assert/strict";
import * as NodeSqlite from "node:sqlite";
import { describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as DoSqliteClient from "./doSqliteClient.ts";

/** Simulates Cloudflare DO `ctx.storage.sql` (including rejecting BEGIN/COMMIT and WAL PRAGMA). */
function makeSimulatedDoSql() {
  const db = new NodeSqlite.DatabaseSync(":memory:");
  let inTx = false;
  const sql: DoSqliteClient.DoSqlStorage = {
    exec(query: string, ...bindings: ReadonlyArray<unknown>) {
      if (/^\s*(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)\b/i.test(query)) {
        throw new Error(`Cloudflare DO SQLite forbids explicit transaction SQL: ${query}`);
      }
      if (/^\s*PRAGMA\s+journal_mode\b/i.test(query)) {
        throw new Error(`Cloudflare DO SQLite forbids PRAGMA journal_mode`);
      }
      const stmt = db.prepare(query);
      const isQuery =
        /^\s*(SELECT|PRAGMA|WITH|EXPLAIN)/i.test(query) || /\bRETURNING\b/i.test(query);
      const rows = isQuery
        ? (stmt.all(...(bindings as any[])) as Array<Record<string, unknown>>).map((r) => ({
            ...r,
          }))
        : (stmt.run(...(bindings as any[])), []);
      return {
        toArray: () => rows,
        raw: () => rows.map((r) => Object.values(r)),
      };
    },
  };
  const transactionSync = <A>(fn: () => A): A => {
    if (inTx) return fn();
    inTx = true;
    db.exec("BEGIN");
    try {
      const res = fn();
      db.exec("COMMIT");
      return res;
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    } finally {
      inTx = false;
    }
  };
  return { sql, transactionSync };
}

describe("DoSqliteClient", () => {
  it.effect(
    "runs queries, atomic rollback transactions, multi-statement trigger DDL, and ignores DO-forbidden PRAGMAs",
    () => {
      const { sql, transactionSync } = makeSimulatedDoSql();
      return Effect.gen(function* () {
        const client = yield* SqlClient.SqlClient;
        yield* client`PRAGMA journal_mode = WAL;`;
        yield* client`PRAGMA busy_timeout = 5000;`;
        yield* client.unsafe(`
        CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, flag INTEGER NOT NULL);
        CREATE TABLE audit (msg TEXT NOT NULL);
        CREATE TRIGGER items_ai AFTER INSERT ON items BEGIN
          INSERT INTO audit (msg) VALUES (NEW.name);
        END;
      `);

        yield* client.withTransaction(
          Effect.gen(function* () {
            yield* client`INSERT INTO items (name, flag) VALUES (${"alpha"}, ${true})`;
            yield* client`INSERT INTO items (name, flag) VALUES (${"beta"}, ${false})`;
          }),
        );

        // Failing midway inside withTransaction must atomically roll back earlier writes.
        const failed = yield* Effect.exit(
          client.withTransaction(
            Effect.gen(function* () {
              yield* client`INSERT INTO items (name, flag) VALUES (${"rolled_back"}, ${true})`;
              return yield* Effect.fail("boom");
            }),
          ),
        );
        NodeAssert.equal(failed._tag, "Failure");

        // Async suspension inside withTransaction must fail closed and roll back prior writes.
        const asyncFailed = yield* Effect.exit(
          client.withTransaction(
            Effect.gen(function* () {
              yield* client`INSERT INTO items (name, flag) VALUES (${"async_rolled_back"}, ${true})`;
              yield* Effect.promise(() => Promise.resolve("async-step"));
            }),
          ),
        );
        NodeAssert.equal(asyncFailed._tag, "Failure");

        const items = yield* client<{ id: number; name: string; flag: number }>`
        SELECT id, name, flag FROM items ORDER BY id ASC
      `;
        const audit = yield* client<{ msg: string }>`SELECT msg FROM audit ORDER BY rowid ASC`;
        NodeAssert.deepEqual(items, [
          { id: 1, name: "alpha", flag: 1 },
          { id: 2, name: "beta", flag: 0 },
        ]);
        NodeAssert.deepEqual(audit, [{ msg: "alpha" }, { msg: "beta" }]);
      }).pipe(Effect.provide(DoSqliteClient.layer({ sql, transactionSync })));
    },
  );
});
