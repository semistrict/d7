/** Max bytes retained for cached `thread:*` snapshots in one MachineDO SQLite database. */
export const MACHINE_HISTORY_THREAD_BUDGET_BYTES = 512 * 1024 * 1024;
/** Max bytes stored for a single cached `thread:*` snapshot. */
export const MACHINE_HISTORY_MAX_THREAD_BYTES = 8 * 1024 * 1024;
/** Bounded constructor prune so a full 10 GB DO recovers immediately without hitting CPU/memory limits. */
export const CONSTRUCTOR_HISTORY_PRUNE_MAX_BYTES = 128 * 1024 * 1024;
/** Background alarm prune budget per tick while draining an oversized history cache. */
export const ALARM_HISTORY_PRUNE_MAX_BYTES = 256 * 1024 * 1024;
export const HISTORY_PRUNE_ALARM_DELAY_MS = 2_000;
const HISTORY_DELETE_CHUNK_BATCH = 128;
const HISTORY_CANDIDATE_BATCH = 256;
const HISTORY_PRUNE_MAX_PASSES = 32;

const SQLITE_FULL_RE = /exceeded the maximum database size|sqlite_full|database or disk is full/i;

export function isSqliteStorageFullError(error: unknown): boolean {
  const message =
    error instanceof Error ? error.message : typeof error === "string" ? error : String(error);
  return SQLITE_FULL_RE.test(message);
}

function tableExists(sql: SqlStorage, tableName: string): boolean {
  return (
    sql
      .exec<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1",
        tableName,
      )
      .toArray().length > 0
  );
}

export function deleteHistoryEntryInChunks(
  sql: SqlStorage,
  name: string,
  chunkBatch = HISTORY_DELETE_CHUNK_BATCH,
): void {
  for (;;) {
    const parts = sql
      .exec<{ part: number }>(
        "SELECT part FROM history WHERE name = ? ORDER BY part DESC LIMIT ?",
        name,
        chunkBatch,
      )
      .toArray();
    if (parts.length === 0) return;
    const minPart = parts[parts.length - 1]!.part;
    sql.exec("DELETE FROM history WHERE name = ? AND part >= ?", name, minPart);
    if (parts.length < chunkBatch) return;
  }
}

export function totalThreadHistoryBytes(sql: SqlStorage, excludeName?: string): number {
  const row =
    excludeName !== undefined
      ? sql
          .exec<{ bytes: number }>(
            "SELECT COALESCE(SUM(LENGTH(content)), 0) AS bytes FROM history WHERE name <> 'shell' AND name <> ?",
            excludeName,
          )
          .toArray()[0]
      : sql
          .exec<{ bytes: number }>(
            "SELECT COALESCE(SUM(LENGTH(content)), 0) AS bytes FROM history WHERE name <> 'shell'",
          )
          .toArray()[0];
  return row && Number.isFinite(row.bytes) && row.bytes > 0 ? row.bytes : 0;
}

function selectOldestHistoryCandidates(
  sql: SqlStorage,
  hasRevisions: boolean,
  excludeName?: string,
): ReadonlyArray<{ readonly name: string; readonly bytes: number }> {
  if (hasRevisions) {
    try {
      return excludeName !== undefined
        ? sql
            .exec<{ name: string; bytes: number }>(
              `SELECT h.name AS name, COALESCE(SUM(LENGTH(h.content)), 0) AS bytes
               FROM history h
               LEFT JOIN revisions r ON r.name = h.name
               WHERE h.name <> 'shell' AND h.name <> ?
               GROUP BY h.name
               ORDER BY COALESCE(r.revision, '') ASC, h.name ASC
               LIMIT ?`,
              excludeName,
              HISTORY_CANDIDATE_BATCH,
            )
            .toArray()
        : sql
            .exec<{ name: string; bytes: number }>(
              `SELECT h.name AS name, COALESCE(SUM(LENGTH(h.content)), 0) AS bytes
               FROM history h
               LEFT JOIN revisions r ON r.name = h.name
               WHERE h.name <> 'shell'
               GROUP BY h.name
               ORDER BY COALESCE(r.revision, '') ASC, h.name ASC
               LIMIT ?`,
              HISTORY_CANDIDATE_BATCH,
            )
            .toArray();
    } catch {
      // Fall back to index-order scan when storage is completely full.
    }
  }
  return excludeName !== undefined
    ? sql
        .exec<{ name: string; bytes: number }>(
          `SELECT name, COALESCE(SUM(LENGTH(content)), 0) AS bytes
           FROM history
           WHERE name <> 'shell' AND name <> ?
           GROUP BY name
           LIMIT ?`,
          excludeName,
          HISTORY_CANDIDATE_BATCH,
        )
        .toArray()
    : sql
        .exec<{ name: string; bytes: number }>(
          `SELECT name, COALESCE(SUM(LENGTH(content)), 0) AS bytes
           FROM history
           WHERE name <> 'shell'
           GROUP BY name
           LIMIT ?`,
          HISTORY_CANDIDATE_BATCH,
        )
        .toArray();
}

export interface PruneThreadHistoryResult {
  readonly deletedBytes: number;
  readonly remainingBytes: number;
  readonly moreToPrune: boolean;
}

/**
 * Evicts oldest cached `thread:*` blobs from `history` without touching `revisions`, so
 * `hasThread()` keeps working and older desktop servers do not re-upload evicted threads.
 */
export function pruneThreadHistory(
  sql: SqlStorage,
  options: {
    readonly targetBytes: number;
    readonly maxDeleteBytes: number;
    readonly excludeName?: string | undefined;
    readonly chunkBatch?: number | undefined;
  },
): PruneThreadHistoryResult {
  if (!tableExists(sql, "history")) {
    return { deletedBytes: 0, remainingBytes: 0, moreToPrune: false };
  }
  const targetBytes = Math.max(0, options.targetBytes);
  let remainingBytes = totalThreadHistoryBytes(sql, options.excludeName);
  if (remainingBytes <= targetBytes) {
    return { deletedBytes: 0, remainingBytes, moreToPrune: false };
  }
  const hasRevisions = tableExists(sql, "revisions");
  const chunkBatch = options.chunkBatch ?? HISTORY_DELETE_CHUNK_BATCH;
  let deletedBytes = 0;

  for (let pass = 0; pass < HISTORY_PRUNE_MAX_PASSES; pass += 1) {
    if (remainingBytes <= targetBytes || deletedBytes >= options.maxDeleteBytes) break;
    const candidates = selectOldestHistoryCandidates(sql, hasRevisions, options.excludeName);
    if (candidates.length === 0) break;
    let deletedInPass = 0;
    for (const candidate of candidates) {
      deleteHistoryEntryInChunks(sql, candidate.name, chunkBatch);
      const bytes = Math.max(0, candidate.bytes);
      deletedBytes += bytes;
      deletedInPass += 1;
      remainingBytes = Math.max(0, remainingBytes - bytes);
      if (remainingBytes <= targetBytes || deletedBytes >= options.maxDeleteBytes) break;
    }
    if (deletedInPass === 0) break;
  }

  return {
    deletedBytes,
    remainingBytes,
    moreToPrune: remainingBytes > targetBytes,
  };
}
