// oxlint-disable effecttsgo/global-console, effecttsgo/global-fetch -- standalone CI script with no Effect runtime: fetches one file and prints its verdict
import { t3MigrationManifest } from "../apps/server/src/persistence/adoptT3MigrationHistory.ts";

// "Move from T3" reads databases written by T3 Code, so its real ids are the only valid reference.
const source =
  "https://raw.githubusercontent.com/pingdotgg/t3code/main/apps/server/src/persistence/Migrations.ts";

const response = await fetch(source, { signal: AbortSignal.timeout(30_000) });
if (!response.ok) throw new Error(`Could not read T3 Code's migrations: HTTP ${response.status}`);
const upstream = new Map(
  [...(await response.text()).matchAll(/^ {2}\[\s*(\d+),\s*"(\w+)"/gm)].map(([, id, name]) => [
    Number(id),
    name,
  ]),
);
if (upstream.size < 100) {
  throw new Error(
    `Found only ${upstream.size} T3 Code migrations; has the manifest's shape changed?`,
  );
}

const mismatches = t3MigrationManifest.filter(([id, name]) => upstream.get(id) !== name);
if (mismatches.length > 0) {
  console.error(
    [
      "Moving threads from T3 Code would refuse or corrupt its databases. These ids differ:",
      ...mismatches.map(
        ([id, name]) =>
          `  ${id}: this build expects ${name}, T3 Code has ${upstream.get(id) ?? "nothing"}`,
      ),
      "List every Dockyard-only migration in DOCKYARD_ONLY_MIGRATION_IDS (adoptT3MigrationHistory.ts),",
      "and keep T3 Code's own migrations in its order.",
    ].join("\n"),
  );
  process.exit(1);
}

const known = new Set(t3MigrationManifest.map(([id]) => id));
const newer = [...upstream].filter(([id]) => !known.has(id));
console.log(`All ${known.size} T3 Code migrations match.`);
if (newer.length > 0) {
  // Not a defect in this change: T3 Code moved on, and the next upstream merge catches up.
  console.log(
    `::notice::T3 Code has ${newer.length} newer migration(s). Databases it has upgraded cannot be moved until the next upstream merge: ${newer.map(([id, name]) => `${id}_${name}`).join(", ")}`,
  );
}
