export const CLADEFS_DEFAULT_DISK_SIZE = 4 * 1024 * 1024 * 1024; // 4 GiB (matches unkernel kwdata ext4)
export const CLADEFS_DEFAULT_BLOCK_SIZE = 4096;
export const CLADEFS_DEFAULT_EXTENT_SIZE = 65536; // 64 KiB
export const CLADEFS_DEFAULT_LEASE_TTL_MS = 90_000;
export const CLADEFS_MAX_EXTENT_UPLOAD_BYTES = 192 * 1024;
export const CLADEFS_SYSTEM_MAX_EXTENT_UPLOAD_BYTES = 1024 * 1024;
export const CLADEFS_MAX_MANIFEST_EXTENTS = 65_536;
export const CLADEFS_DEFAULT_ROOTFS_CELL_ID = "dockyard-arm64-v1";
export const CLADEFS_DEFAULT_WARM_SNAPSHOT_ID = "dockyard-arm64-v1-warm-v1";

export interface CladefsSystemSnapshotManifest {
  readonly snapshotId: string;
  readonly rootfsCellId: string;
  readonly dataCellId: string;
  readonly dataDiskIdentity: string;
  readonly dataDiskGen: number;
  readonly memoryMiB: number;
  readonly cpus: number;
  readonly daemonToken: string;
  readonly rawBytes: number;
  readonly chunkSize: number;
  readonly chunks: ReadonlyArray<string>;
  readonly updatedAt: number;
}

export const CLADEFS_EXTENT_HASH_RE = /^[a-f0-9]{64}$/;
export const CLADEFS_CELL_ID_RE = /^[a-zA-Z0-9._:-]{1,128}$/;

export interface CladefsSystemCellManifest {
  readonly cellId: string;
  readonly diskSize: number;
  readonly blockSize: number;
  readonly extentSize: number;
  readonly extents: Record<string, string>;
  readonly version: number;
  readonly updatedAt: number;
}

export interface CladefsCellRecord {
  readonly cellId: string;
  readonly parentCellId: string | null;
  readonly version: number;
  readonly epoch: number;
  readonly diskSize: number;
  readonly blockSize: number;
  readonly extentSize: number;
  readonly extents: Record<string, string>;
  readonly leaseId: string | null;
  readonly leaseHolderUserId: string | null;
  readonly leaseExpiresAt: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface CladefsOpenResult {
  readonly cell: CladefsCellRecord;
  readonly leaseId: string;
  readonly epoch: number;
  readonly leaseExpiresAt: number;
}

export type CladefsCommitResult =
  | { readonly ok: true; readonly cell: CladefsCellRecord }
  | {
      readonly ok: false;
      readonly code: "not_found" | "lease_fenced" | "version_conflict" | "invalid_delta";
      readonly error: string;
      readonly cell: CladefsCellRecord | null;
    };

export function isValidCladefsHash(hash: string): boolean {
  return CLADEFS_EXTENT_HASH_RE.test(hash);
}

export function isValidCladefsCellId(cellId: string): boolean {
  return CLADEFS_CELL_ID_RE.test(cellId);
}

export function cladefsThreadCellId(threadId: string): string {
  return `thread:${threadId}`;
}

export function cladefsExtentR2Key(orgId: string, hash: string): string {
  return `cladefs/${orgId}/extents/${hash}.gz`;
}

export function cladefsSystemExtentR2Key(hash: string): string {
  return `cladefs/system/extents/${hash}.gz`;
}

export function cladefsSystemCellR2Key(cellId: string): string {
  return `cladefs/system/cells/${cellId}.json`;
}

export function cladefsSystemSnapshotR2Key(snapshotId: string): string {
  return `cladefs/system/snapshots/${snapshotId}.json`;
}

export function applyCladefsExtentDelta(input: {
  readonly baseExtents: Record<string, string>;
  readonly diskSize: number;
  readonly extentSize: number;
  readonly puts?: Record<string, string>;
  readonly deletes?: ReadonlyArray<string | number>;
}):
  | { readonly ok: true; readonly extents: Record<string, string> }
  | { readonly ok: false; readonly error: string } {
  const maxIndex = Math.ceil(input.diskSize / input.extentSize);
  const next: Record<string, string> = { ...input.baseExtents };

  if (input.deletes) {
    for (const rawIdx of input.deletes) {
      const idx = typeof rawIdx === "number" ? rawIdx : Number(rawIdx);
      if (!Number.isInteger(idx) || idx < 0 || idx >= maxIndex) {
        return { ok: false, error: `Invalid delete extent index: ${String(rawIdx)}` };
      }
      delete next[String(idx)];
    }
  }

  if (input.puts) {
    for (const [rawIdx, hash] of Object.entries(input.puts)) {
      const idx = Number(rawIdx);
      if (!Number.isInteger(idx) || idx < 0 || idx >= maxIndex) {
        return { ok: false, error: `Invalid extent index: ${rawIdx}` };
      }
      if (typeof hash !== "string" || !isValidCladefsHash(hash)) {
        return { ok: false, error: `Invalid extent hash for index ${rawIdx}` };
      }
      next[String(idx)] = hash;
    }
  }

  if (Object.keys(next).length > CLADEFS_MAX_MANIFEST_EXTENTS) {
    return {
      ok: false,
      error: `Cell manifest exceeds maximum extent limit (${CLADEFS_MAX_MANIFEST_EXTENTS})`,
    };
  }

  return { ok: true, extents: next };
}
