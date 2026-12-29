import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Function from "effect/Function";
import * as Layer from "effect/Layer";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as Scheduler from "effect/Scheduler";
import * as Client from "effect/sql/SqlClient";
import type * as SqlConnection from "effect/sql/SqlConnection";
import * as SqlError from "effect/sql/SqlError";
import * as Statement from "effect/sql/Statement";
import * as Stream from "effect/Stream";

/** Minimal subset of Cloudflare Durable Object `SqlStorage` (and trivially mockable in tests). */
export interface DoSqlCursor {
  toArray(): Array<Record<string, unknown>>;
  raw(): Iterable<unknown[]>;
  readonly columnNames?: ReadonlyArray<string>;
}

export interface DoSqlStorage {
  exec(query: string, ...bindings: ReadonlyArray<unknown>): DoSqlCursor;
}

export interface DoSqliteClientConfig {
  readonly sql: DoSqlStorage;
  /** Optional `ctx.storage.transactionSync` wrapper for multi-statement atomicity. */
  readonly transactionSync?: <A>(fn: () => A) => A;
  readonly spanAttributes?: Record<string, unknown> | undefined;
}

// Cloudflare DO SQLite manages journaling, vacuuming, and WAL internally and rejects these PRAGMAs.
const IGNORED_DO_PRAGMAS =
  /^\s*PRAGMA\s+(journal_mode|synchronous|busy_timeout|wal_autocheckpoint|auto_vacuum|checkpoint_fullfsync|journal_size_limit|temp_store|cache_size|mmap_size)\b/i;

// Cloudflare DO SQLite rejects explicit SQL transaction control statements on `sql.exec()`.
const IGNORED_DO_TX_STMTS =
  /^\s*(BEGIN(\s+(DEFERRED|IMMEDIATE|EXCLUSIVE))?(\s+TRANSACTION)?|COMMIT(\s+TRANSACTION)?|END(\s+TRANSACTION)?|ROLLBACK(\s+TRANSACTION)?(\s+TO\s+(SAVEPOINT\s+)?\w+)?|SAVEPOINT\s+\w+|RELEASE(\s+SAVEPOINT)?\s+\w+)\s*;?\s*$/i;

function normalizeParam(value: unknown): unknown {
  if (value === undefined) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (value instanceof Date) return value.toISOString();
  return value;
}

/**
 * Split a multi-statement SQL string into individual statements while respecting single/double
 * quotes, `--` line comments, and `/* ... *\/` block comments (needed for raw migration DDL).
 */
function splitSqlStatements(sql: string): string[] {
  const out: string[] = [];
  let start = 0;
  let inSingle = false;
  let inDouble = false;
  let inLineComment = false;
  let inBlockComment = false;
  let beginDepth = 0;

  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i]!;
    const next = sql[i + 1];

    if (inLineComment) {
      if (ch === "\n") inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i++;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'") {
        if (next === "'") i++;
        else inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      if (ch === '"') {
        if (next === '"') i++;
        else inDouble = false;
      }
      continue;
    }

    if (ch === "-" && next === "-") {
      inLineComment = true;
      i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i++;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }

    // Track CREATE TRIGGER ... BEGIN ... END; blocks so inner semicolons don't split the trigger.
    if (/[A-Za-z_]/.test(ch) && (i === 0 || !/[A-Za-z0-9_]/.test(sql[i - 1]!))) {
      let end = i + 1;
      while (end < sql.length && /[A-Za-z0-9_]/.test(sql[end]!)) end++;
      const word = sql.slice(i, end).toUpperCase();
      if (word === "BEGIN") {
        // Only treat BEGIN as a trigger body opener when preceded by CREATE TRIGGER in current stmt
        const prefix = sql.slice(start, i);
        if (/\bCREATE\s+(?:TEMP\s+|TEMPORARY\s+)?TRIGGER\b/i.test(prefix)) {
          beginDepth++;
        }
      } else if (word === "CASE" && beginDepth > 0) {
        beginDepth++;
      } else if (word === "END" && beginDepth > 0) {
        beginDepth--;
      }
      i = end - 1;
      continue;
    }

    if (ch === ";" && beginDepth === 0) {
      const stmt = sql.slice(start, i).trim();
      if (stmt.length > 0) out.push(stmt);
      start = i + 1;
    }
  }

  const tail = sql.slice(start).trim();
  if (tail.length > 0) out.push(tail);
  return out;
}

function wrapSqlError(operation: string, cause: unknown): SqlError.SqlError {
  return new SqlError.SqlError({
    reason: new SqlError.UnknownError({
      cause,
      operation,
      message: cause instanceof Error ? cause.message : String(cause),
    }),
  });
}

/**
 * Create an Effect `SqlClient` backed directly by Cloudflare Durable Object `ctx.storage.sql`.
 * Plugs directly into `apps/server`'s `SqlitePersistence.SqliteClientLayer` to run the real
 * `statev2.sqlite` migrations and `OrchestrationV2` stores natively inside a SQLite DO.
 */
const make = Effect.fn("DoSqliteClient.make")(function* (config: DoSqliteClientConfig) {
  const compiler = Statement.makeCompilerSqlite();

  const runOne = (
    sqlText: string,
    params: ReadonlyArray<unknown>,
    values: boolean,
  ): ReadonlyArray<any> => {
    const trimmed = sqlText.trim();
    if (!trimmed) return [];
    if (IGNORED_DO_PRAGMAS.test(trimmed) || IGNORED_DO_TX_STMTS.test(trimmed)) {
      return [];
    }
    const bound = params.map(normalizeParam);
    // Single statement with bindings executes directly; parameterless multi-statement DDL splits cleanly.
    if (bound.length > 0) {
      const cursor = config.sql.exec(trimmed, ...bound);
      return values ? Array.from(cursor.raw()) : cursor.toArray();
    }
    const stmts = splitSqlStatements(trimmed);
    let last: ReadonlyArray<any> = [];
    for (const stmt of stmts) {
      if (IGNORED_DO_PRAGMAS.test(stmt) || IGNORED_DO_TX_STMTS.test(stmt)) continue;
      const cursor = config.sql.exec(stmt);
      last = values ? Array.from(cursor.raw()) : cursor.toArray();
    }
    return last;
  };

  const execEffect = (
    sqlText: string,
    params: ReadonlyArray<unknown>,
    values: boolean,
    operation: string,
  ): Effect.Effect<ReadonlyArray<any>, SqlError.SqlError> =>
    Effect.try({
      try: () => runOne(sqlText, params, values),
      catch: (cause) => wrapSqlError(operation, cause),
    });

  const connection = Function.identity<SqlConnection.Connection>({
    execute(sql, params, rowTransform) {
      const eff = execEffect(sql, params, false, "execute");
      return rowTransform ? Effect.map(eff, rowTransform) : eff;
    },
    executeRaw(sql, params) {
      return execEffect(sql, params, false, "executeRaw");
    },
    executeValues(sql, params) {
      return execEffect(sql, params, true, "executeValues");
    },
    executeValuesUnprepared(sql, params) {
      return execEffect(sql, params ?? [], true, "executeValuesUnprepared");
    },
    executeUnprepared(sql, params, rowTransform) {
      const eff = execEffect(sql, params ?? [], false, "executeUnprepared");
      return rowTransform ? Effect.map(eff, rowTransform) : eff;
    },
    executeBatch(statements) {
      return Effect.try({
        try: () => {
          const runAll = () => statements.map(([sql, params]) => runOne(sql, params, false));
          return config.transactionSync ? config.transactionSync(runAll) : runAll();
        },
        catch: (cause) => wrapSqlError("executeBatch", cause),
      });
    },
    executeStream(sql, params) {
      return Stream.fromEffect(execEffect(sql, params, false, "executeStream")).pipe(
        Stream.flatMap(Stream.fromIterable),
      );
    },
  });

  const acquirer = Effect.succeed(connection);
  const borrower: SqlConnection.Borrower = (use) => use(connection);

  const baseClient = yield* Client.make({
    driver: "cloudflare:do-sqlite",
    acquirer,
    borrower,
    compiler,
    transactionAcquirer: acquirer,
    beginTransaction: "BEGIN",
    onCommitFailure: () => Effect.void,
    spanAttributes: [
      ...(config.spanAttributes ? Object.entries(config.spanAttributes) : []),
      ["db.system.name", "sqlite"],
    ],
  });

  if (!config.transactionSync) {
    return baseClient;
  }

  const transactionSync = config.transactionSync;
  const ROLLBACK_SENTINEL = Symbol("do-sqlite-rollback");
  let txDepth = 0;

  const atomicWithTransaction = <A, E, R>(
    self: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E | SqlError.SqlError, R> =>
    Effect.context<R>().pipe(
      Effect.flatMap((services): Effect.Effect<A, E | SqlError.SqlError, R> => {
        if (txDepth > 0) {
          return self;
        }
        const outcome: { value: Exit.Exit<A, E> | null } = { value: null };
        let suspendedAsync = false;
        const syncServices = Context.add(
          Context.add(services, Scheduler.Scheduler, new Scheduler.MixedScheduler("sync")),
          Scheduler.PreventSchedulerYield,
          true,
        );
        const runFork = Effect.runForkWith(syncServices);
        try {
          transactionSync(() => {
            txDepth += 1;
            try {
              const fiber = runFork(self);
              const exit = fiber.pollUnsafe();
              if (exit === undefined) {
                fiber.interruptUnsafe();
                suspendedAsync = true;
                throw ROLLBACK_SENTINEL;
              }
              outcome.value = exit;
              if (Exit.isFailure(exit)) {
                throw ROLLBACK_SENTINEL;
              }
            } finally {
              txDepth -= 1;
            }
          });
        } catch (err) {
          if (err !== ROLLBACK_SENTINEL) {
            return Effect.fail(wrapSqlError("withTransaction", err));
          }
          if (suspendedAsync) {
            return Effect.fail(
              wrapSqlError(
                "withTransaction",
                new Error(
                  "Asynchronous effect suspended inside DO SQLite transactionSync; preload async work before entering withTransaction.",
                ),
              ),
            );
          }
        }
        if (outcome.value === null) {
          return Effect.fail(
            wrapSqlError("withTransaction", new Error("Missing transaction exit")),
          );
        }
        return Exit.isSuccess(outcome.value)
          ? Effect.succeed(outcome.value.value)
          : Effect.failCause(outcome.value.cause);
      }),
    );

  return Object.assign((...args: Parameters<Client.SqlClient>) => baseClient(...args), baseClient, {
    withTransaction: atomicWithTransaction,
  }) as Client.SqlClient;
});

export const layer = (
  config: DoSqliteClientConfig,
): Layer.Layer<Client.SqlClient, SqlError.SqlError> =>
  Layer.effect(Client.SqlClient, make(config)).pipe(Layer.provide(Reactivity.layer));
