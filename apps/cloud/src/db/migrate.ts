export interface SqlMigration {
  readonly id: string;
  readonly statements: ReadonlyArray<string>;
}

/**
 * Runs idempotent SQL migrations synchronously on a Cloudflare SQLite Durable Object's
 * `ctx.storage.sql` inside `ctx.blockConcurrencyWhile(...)`.
 */
export function runSqlMigrations(sql: SqlStorage, migrations: ReadonlyArray<SqlMigration>): void {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS _dockyard_migrations (
      id TEXT PRIMARY KEY NOT NULL,
      applied_at INTEGER NOT NULL
    )
  `);

  const applied = new Set(
    sql
      .exec<{ id: string }>("SELECT id FROM _dockyard_migrations")
      .toArray()
      .map((row) => row.id),
  );

  for (const migration of migrations) {
    if (applied.has(migration.id)) continue;
    for (const statement of migration.statements) {
      sql.exec(statement);
    }
    sql.exec(
      "INSERT INTO _dockyard_migrations (id, applied_at) VALUES (?, ?)",
      migration.id,
      Date.now(),
    );
  }
}
