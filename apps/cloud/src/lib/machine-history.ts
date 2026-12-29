/** Chunk size used by MachineDO when splitting history payloads across rows. */
export const MACHINE_HISTORY_CHUNK_BYTES = 512 * 1024;
/** Max 512 KiB chunks retained for cached `thread:*` snapshots (~512 MiB worst case). */
export const MACHINE_HISTORY_MAX_THREAD_CHUNKS = 1_024;
/** Max bytes stored for a single cached `thread:*` snapshot (16 chunks). */
export const MACHINE_HISTORY_MAX_THREAD_BYTES = 8 * 1024 * 1024;
/** Strict constructor chunk delete cap so a 10 GB DO boots in milliseconds. */
export const CONSTRUCTOR_HISTORY_PRUNE_MAX_CHUNKS = 32;
/** Strict background alarm chunk delete cap per tick while draining an oversized cache. */
export const ALARM_HISTORY_PRUNE_MAX_CHUNKS = 128;
export const HISTORY_PRUNE_ALARM_DELAY_MS = 1_000;
const HISTORY_DELETE_CHUNK_BATCH = 64;
const HISTORY_CANDIDATE_BATCH = 64;
const HISTORY_PRUNE_MAX_PASSES = 16;

const SQLITE_FULL_RE = /exceeded the maximum database size|sqlite_full|database or disk is full/i;

export function isSqliteStorageFullError(error: unknown): boolean {
  const message =
    error instanceof Error ? error.message : typeof error === "string" ? error : String(error);
  return SQLITE_FULL_RE.test(message);
}

export function historyChunkCountForBytes(byteLength: number): number {
  if (byteLength <= 0) return 0;
  return Math.ceil(byteLength / MACHINE_HISTORY_CHUNK_BYTES);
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

/**
 * Deletes up to `maxChunks` chunks of one history entry starting from `part = 0`.
 * Deleting from `part = 0` upward ensures `MachineDO.history()` immediately treats a
 * partially-evicted giant thread as absent instead of returning truncated JSON.
 */
export function deleteHistoryChunks(
  sql: SqlStorage,
  name: string,
  maxChunks: number,
  chunkBatch = HISTORY_DELETE_CHUNK_BATCH,
): number {
  let deleted = 0;
  while (deleted < maxChunks) {
    const limit = Math.min(chunkBatch, maxChunks - deleted);
    const parts = sql
      .exec<{ part: number }>(
        "SELECT part FROM history WHERE name = ? ORDER BY part ASC LIMIT ?",
        name,
        limit,
      )
      .toArray();
    if (parts.length === 0) break;
    const maxPart = parts[parts.length - 1]!.part;
    sql.exec("DELETE FROM history WHERE name = ? AND part <= ?", name, maxPart);
    deleted += parts.length;
    if (parts.length < limit) break;
  }
  return deleted;
}

export function deleteHistoryEntryInChunks(
  sql: SqlStorage,
  name: string,
  chunkBatch = HISTORY_DELETE_CHUNK_BATCH,
): void {
  for (;;) {
    const deleted = deleteHistoryChunks(sql, name, chunkBatch, chunkBatch);
    if (deleted < chunkBatch) return;
  }
}

/**
 * Counts cached `thread:*` chunks using only the covering `PRIMARY KEY(name, part)` index,
 * never reading `content` blobs off overflow pages.
 */
export function totalThreadHistoryChunks(sql: SqlStorage, excludeName?: string): number {
  const row =
    excludeName !== undefined
      ? sql
          .exec<{ chunks: number }>(
            "SELECT COUNT(*) AS chunks FROM history WHERE name <> 'shell' AND name <> ?",
            excludeName,
          )
          .toArray()[0]
      : sql
          .exec<{ chunks: number }>("SELECT COUNT(*) AS chunks FROM history WHERE name <> 'shell'")
          .toArray()[0];
  return row && Number.isFinite(row.chunks) && row.chunks > 0 ? row.chunks : 0;
}

function selectOldestHistoryCandidates(
  sql: SqlStorage,
  hasRevisions: boolean,
  excludeName?: string,
): ReadonlyArray<{ readonly name: string; readonly chunks: number }> {
  if (hasRevisions) {
    try {
      return excludeName !== undefined
        ? sql
            .exec<{ name: string; chunks: number }>(
              `SELECT h.name AS name, COUNT(*) AS chunks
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
            .exec<{ name: string; chunks: number }>(
              `SELECT h.name AS name, COUNT(*) AS chunks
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
      // Fall back to covering index-order scan when storage is completely full.
    }
  }
  return excludeName !== undefined
    ? sql
        .exec<{ name: string; chunks: number }>(
          `SELECT name, COUNT(*) AS chunks
           FROM history
           WHERE name <> 'shell' AND name <> ?
           GROUP BY name
           LIMIT ?`,
          excludeName,
          HISTORY_CANDIDATE_BATCH,
        )
        .toArray()
    : sql
        .exec<{ name: string; chunks: number }>(
          `SELECT name, COUNT(*) AS chunks
           FROM history
           WHERE name <> 'shell'
           GROUP BY name
           LIMIT ?`,
          HISTORY_CANDIDATE_BATCH,
        )
        .toArray();
}

export interface PruneThreadHistoryResult {
  readonly deletedChunks: number;
  readonly remainingChunks: number;
  readonly moreToPrune: boolean;
}

/**
 * Evicts oldest cached `thread:*` chunks from `history` without touching `revisions` or reading
 * blob payloads, keeping work strictly bounded by `maxDeleteChunks` even for huge threads.
 */
export function pruneThreadHistory(
  sql: SqlStorage,
  options: {
    readonly targetChunks: number;
    readonly maxDeleteChunks: number;
    readonly excludeName?: string | undefined;
    readonly chunkBatch?: number | undefined;
  },
): PruneThreadHistoryResult {
  if (!tableExists(sql, "history")) {
    return { deletedChunks: 0, remainingChunks: 0, moreToPrune: false };
  }
  const targetChunks = Math.max(0, options.targetChunks);
  let remainingChunks = totalThreadHistoryChunks(sql, options.excludeName);
  if (remainingChunks <= targetChunks) {
    return { deletedChunks: 0, remainingChunks, moreToPrune: false };
  }
  const hasRevisions = tableExists(sql, "revisions");
  const chunkBatch = options.chunkBatch ?? HISTORY_DELETE_CHUNK_BATCH;
  let deletedChunks = 0;

  for (let pass = 0; pass < HISTORY_PRUNE_MAX_PASSES; pass += 1) {
    if (remainingChunks <= targetChunks || deletedChunks >= options.maxDeleteChunks) break;
    const candidates = selectOldestHistoryCandidates(sql, hasRevisions, options.excludeName);
    if (candidates.length === 0) break;
    let deletedInPass = 0;
    for (const candidate of candidates) {
      const budget = options.maxDeleteChunks - deletedChunks;
      if (budget <= 0 || remainingChunks <= targetChunks) break;
      const removed = deleteHistoryChunks(sql, candidate.name, budget, chunkBatch);
      deletedChunks += removed;
      deletedInPass += removed;
      remainingChunks = Math.max(0, remainingChunks - removed);
    }
    if (deletedInPass === 0) break;
  }

  return {
    deletedChunks,
    remainingChunks,
    moreToPrune: remainingChunks > targetChunks,
  };
}
