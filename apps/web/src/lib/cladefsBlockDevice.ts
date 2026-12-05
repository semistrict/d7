import {
  F_DISCARD,
  F_FLUSH,
  F_RO,
  F_WRITE_ZEROES,
  decodeKwsparse,
  isZeroBlock,
  type BlockDevice,
  type DiskSnapshotState,
} from "unkernel-web";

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

export const CLADEFS_EXTENT_SIZE = 65_536;
const CLADEFS_BLOCK_SIZE = 4_096;
const CLADEFS_DEFAULT_DISK_SIZE = 4 * 1024 * 1024 * 1024;
const MAX_CLEAN_CACHE_EXTENTS = 512; // ~32 MiB clean cache in worker RAM
const UPLOAD_CONCURRENCY = 6;
const LEASE_RENEW_INTERVAL_MS = 45_000;

export interface CladefsCellSnapshot {
  readonly cellId: string;
  readonly parentCellId: string | null;
  readonly version: number;
  readonly epoch: number;
  readonly diskSize: number;
  readonly blockSize: number;
  readonly extentSize: number;
  readonly extents: Record<string, string>;
  readonly leaseExpiresAt: number;
}

export interface CladefsOpenResponse {
  readonly cell: CladefsCellSnapshot;
  readonly leaseId: string;
  readonly epoch: number;
  readonly leaseExpiresAt: number;
}

export interface CladefsCommitResponse {
  readonly ok: boolean;
  readonly code?: string;
  readonly error?: string;
  readonly cell: CladefsCellSnapshot | null;
}

export interface CladefsTransport {
  openCell(input: {
    readonly cellId: string;
    readonly parentCellId?: string | null;
    readonly diskSize?: number;
    readonly blockSize?: number;
    readonly extentSize?: number;
  }): Promise<CladefsOpenResponse>;
  renewLease(
    cellId: string,
    leaseId: string,
  ): Promise<{ readonly ok: boolean; readonly leaseExpiresAt?: number }>;
  commitCell(
    cellId: string,
    payload: {
      readonly leaseId: string;
      readonly expectedEpoch: number;
      readonly expectedVersion: number;
      readonly puts: Record<string, string>;
      readonly deletes: ReadonlyArray<number>;
    },
  ): Promise<CladefsCommitResponse>;
  getExtent(hash: string): Promise<Uint8Array>;
  putExtent(hash: string, gzipBytes: Uint8Array): Promise<void>;
}

export interface CladefsSyncStats {
  readonly state: "idle" | "syncing" | "fenced" | "error";
  readonly cellId: string;
  readonly version: number;
  readonly epoch: number;
  readonly extentCount: number;
  readonly dirtyCount: number;
  readonly lastSyncedAt: number | null;
  readonly error: string | null;
}

export function createHttpCladefsTransport(baseOrigin: string): CladefsTransport {
  const origin = baseOrigin.replace(/\/+$/, "");
  return {
    async openCell(input) {
      const res = await fetch(`${origin}/api/dockyard/cladefs/cells/open`, {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
      });
      if (!res.ok) {
        const text = await res.text().catch(() => `HTTP ${res.status}`);
        throw new Error(`cladefs openCell failed (${res.status}): ${text}`);
      }
      return (await res.json()) as CladefsOpenResponse;
    },
    async renewLease(cellId, leaseId) {
      const res = await fetch(
        `${origin}/api/dockyard/cladefs/cells/${encodeURIComponent(cellId)}/lease`,
        {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ leaseId }),
        },
      );
      if (!res.ok) return { ok: false };
      return (await res.json()) as { readonly ok: boolean; readonly leaseExpiresAt?: number };
    },
    async commitCell(cellId, payload) {
      const res = await fetch(
        `${origin}/api/dockyard/cladefs/cells/${encodeURIComponent(cellId)}/commit`,
        {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        },
      );
      return (await res.json()) as CladefsCommitResponse;
    },
    async getExtent(hash) {
      const res = await fetch(`${origin}/api/dockyard/cladefs/extents/${hash}`, {
        method: "GET",
        credentials: "same-origin",
      });
      if (!res.ok) {
        throw new Error(`cladefs getExtent(${hash.slice(0, 12)}) failed: HTTP ${res.status}`);
      }
      return new Uint8Array(await res.arrayBuffer());
    },
    async putExtent(hash, gzipBytes) {
      const res = await fetch(`${origin}/api/dockyard/cladefs/extents/${hash}`, {
        method: "PUT",
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/octet-stream",
          "X-Cladefs-Encoding": "gzip",
        },
        body: gzipBytes as unknown as BodyInit,
      });
      if (!res.ok) {
        const text = await res.text().catch(() => `HTTP ${res.status}`);
        throw new Error(`cladefs putExtent(${hash.slice(0, 12)}) failed (${res.status}): ${text}`);
      }
    },
  };
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const buf = bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer;
  const digest = await crypto.subtle.digest("SHA-256", buf);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

async function gzipBytes(raw: Uint8Array): Promise<Uint8Array> {
  const cs = new CompressionStream("gzip");
  const writer = cs.writable.getWriter();
  const writePromise = writer.write(raw as unknown as BufferSource).then(() => writer.close());
  const buf = await new Response(cs.readable).arrayBuffer();
  await writePromise;
  return new Uint8Array(buf);
}

async function gunzipBytes(compressed: Uint8Array): Promise<Uint8Array> {
  const ds = new DecompressionStream("gzip");
  const writer = ds.writable.getWriter();
  const writePromise = writer
    .write(compressed as unknown as BufferSource)
    .then(() => writer.close());
  const buf = await new Response(ds.readable).arrayBuffer();
  await writePromise;
  return new Uint8Array(buf);
}

interface OpfsExtentCache {
  get(hash: string): Promise<Uint8Array | null>;
  put(hash: string, gzipped: Uint8Array): Promise<void>;
}

async function tryOpenOpfsCache(): Promise<OpfsExtentCache | null> {
  try {
    if (typeof navigator === "undefined" || !navigator.storage?.getDirectory) return null;
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle("dockyard-cladefs-extents-v1", { create: true });
    return {
      async get(hash) {
        try {
          const fh = await dir.getFileHandle(`${hash}.gz`);
          const file = await fh.getFile();
          return new Uint8Array(await file.arrayBuffer());
        } catch {
          return null;
        }
      },
      async put(hash, gzipped) {
        try {
          const fh = await dir.getFileHandle(`${hash}.gz`, { create: true });
          const writable = await fh.createWritable();
          await writable.write(gzipped as unknown as BufferSource);
          await writable.close();
        } catch {
          // OPFS write failures are non-fatal; R2 remains authoritative.
        }
      },
    };
  } catch {
    return null;
  }
}

/**
 * `unkernel` `BlockDevice` backed by content-addressed 64 KiB `cladefs` extents
 * cached in OPFS and synced to Dockyard R2 with lease-fenced `OrgDO` manifests.
 */
export class CladefsBlockDevice implements BlockDevice {
  readonly size: number;
  readonly blockSize: number;
  readonly extentSize: number;
  readonly flags: number;
  readonly readOnly: boolean;
  readonly persistent: boolean;

  private readonly transport: CladefsTransport;
  private readonly opfs: OpfsExtentCache | null;
  private readonly onSyncState: ((stats: CladefsSyncStats) => void) | undefined;

  readonly cellId: string;
  private leaseId: string;
  private epoch: number;
  private version: number;
  private readonly manifest = new Map<number, string>();
  private readonly cleanCache = new Map<number, Uint8Array>();
  /** `null` marks an extent discarded or zeroed since the last commit. */
  private readonly dirtyExtents = new Map<number, Uint8Array | null>();
  private readonly inflightReads = new Map<string, Promise<Uint8Array>>();
  private readonly uploadedHashes = new Set<string>();

  private _flushSeq = 0;
  private _saving: Promise<void> | null = null;
  private commitChain: Promise<void> = Promise.resolve();
  private readonly flushWaiters = new Set<{
    readonly after: number;
    readonly resolve: () => void;
  }>();
  private leaseTimer: ReturnType<typeof setInterval> | null = null;
  private fenced = false;
  private lastSyncedAt: number | null = null;
  private lastError: string | null = null;
  private snapshotName: string;
  private snapshotIdentity: string;
  private snapshotGen = 0;

  private constructor(input: {
    readonly transport: CladefsTransport;
    readonly opfs: OpfsExtentCache | null;
    readonly opened: CladefsOpenResponse;
    readonly readOnly?: boolean;
    readonly onSyncState?: ((stats: CladefsSyncStats) => void) | undefined;
  }) {
    this.transport = input.transport;
    this.opfs = input.opfs;
    this.onSyncState = input.onSyncState;
    this.readOnly = Boolean(input.readOnly);
    this.flags = this.readOnly ? F_RO : F_FLUSH | F_DISCARD | F_WRITE_ZEROES;
    this.persistent = !this.readOnly;
    this.cellId = input.opened.cell.cellId;
    this.leaseId = input.opened.leaseId;
    this.epoch = input.opened.epoch;
    this.version = input.opened.cell.version;
    this.size = input.opened.cell.diskSize;
    this.blockSize = input.opened.cell.blockSize;
    this.extentSize = input.opened.cell.extentSize;
    this.snapshotName = this.cellId;
    this.snapshotIdentity = this.readOnly
      ? `cladefs-ro:${this.cellId}`
      : `cladefs-rw:${this.cellId}`;

    for (const [k, hash] of Object.entries(input.opened.cell.extents)) {
      const idx = Number(k);
      if (Number.isInteger(idx) && idx >= 0) {
        this.manifest.set(idx, hash);
        this.uploadedHashes.add(hash);
      }
    }

    if (!this.readOnly) {
      this.leaseTimer = setInterval(() => {
        if (this.fenced) return;
        void this.transport.renewLease(this.cellId, this.leaseId).then((res) => {
          if (!res.ok) {
            this.fenced = true;
            this.lastError = "Cell lease fenced by another tab or device.";
            this.emitState("fenced");
          }
        });
      }, LEASE_RENEW_INTERVAL_MS);
    }
  }

  /**
   * Opens a shared read-only `cladefs` system rootfs cell (e.g. `dockyard-arm64-v1`)
   * with OPFS extent caching and zero lease traffic.
   */
  static async openReadOnly(input: {
    readonly origin: string;
    readonly systemCellId: string;
    readonly useOpfs?: boolean;
  }): Promise<CladefsBlockDevice> {
    const base = input.origin.replace(/\/+$/, "");
    const [manifestRes, opfs] = await Promise.all([
      fetch(`${base}/api/dockyard/cladefs/system/${encodeURIComponent(input.systemCellId)}`, {
        credentials: "same-origin",
      }),
      input.useOpfs === false ? Promise.resolve(null) : tryOpenOpfsCache(),
    ]);
    if (!manifestRes.ok) {
      const text = await manifestRes.text().catch(() => `HTTP ${manifestRes.status}`);
      throw new Error(`Failed to open system cladefs cell (${manifestRes.status}): ${text}`);
    }
    const manifest = (await manifestRes.json()) as {
      readonly cellId: string;
      readonly diskSize: number;
      readonly blockSize: number;
      readonly extentSize: number;
      readonly extents: Record<string, string>;
      readonly version: number;
    };
    const roTransport: CladefsTransport = {
      openCell: () => Promise.reject(new Error("Read-only system cell")),
      renewLease: () => Promise.resolve({ ok: true }),
      commitCell: () => Promise.reject(new Error("Read-only system cell")),
      putExtent: () => Promise.reject(new Error("Read-only system cell")),
      async getExtent(hash: string): Promise<Uint8Array> {
        const res = await fetch(
          `${base}/api/dockyard/cladefs/system-extents/${encodeURIComponent(hash)}`,
          { credentials: "same-origin" },
        );
        if (!res.ok) {
          throw new Error(`system cladefs getExtent(${hash}) failed (${res.status})`);
        }
        return new Uint8Array(await res.arrayBuffer());
      },
    };
    return new CladefsBlockDevice({
      transport: roTransport,
      opfs,
      readOnly: true,
      opened: {
        cell: {
          cellId: manifest.cellId,
          parentCellId: null,
          version: manifest.version,
          epoch: 1,
          diskSize: manifest.diskSize,
          blockSize: manifest.blockSize,
          extentSize: manifest.extentSize,
          extents: manifest.extents,
          leaseExpiresAt: Number.MAX_SAFE_INTEGER,
        },
        leaseId: "ro",
        epoch: 1,
        leaseExpiresAt: Number.MAX_SAFE_INTEGER,
      },
    });
  }

  static async open(input: {
    readonly transport: CladefsTransport;
    readonly cellId: string;
    readonly parentCellId?: string | null;
    readonly diskSize?: number;
    readonly useOpfs?: boolean;
    readonly onSyncState?: (stats: CladefsSyncStats) => void;
  }): Promise<CladefsBlockDevice> {
    const [opened, opfs] = await Promise.all([
      input.transport.openCell({
        cellId: input.cellId,
        ...(input.parentCellId ? { parentCellId: input.parentCellId } : {}),
        diskSize: input.diskSize ?? CLADEFS_DEFAULT_DISK_SIZE,
        blockSize: CLADEFS_BLOCK_SIZE,
        extentSize: CLADEFS_EXTENT_SIZE,
      }),
      input.useOpfs === false ? Promise.resolve(null) : tryOpenOpfsCache(),
    ]);
    const dev = new CladefsBlockDevice({
      transport: input.transport,
      opfs,
      opened,
      onSyncState: input.onSyncState,
    });
    dev.emitState("idle");
    return dev;
  }

  get flushSeq(): number {
    return this._flushSeq;
  }

  get saving(): Promise<void> | null {
    return this._saving;
  }

  get isEmpty(): boolean {
    return this.version === 0 && this.manifest.size === 0 && this.dirtyExtents.size === 0;
  }

  getStats(): CladefsSyncStats {
    return {
      state: this.fenced ? "fenced" : this._saving ? "syncing" : this.lastError ? "error" : "idle",
      cellId: this.cellId,
      version: this.version,
      epoch: this.epoch,
      extentCount: this.manifest.size,
      dirtyCount: this.dirtyExtents.size,
      lastSyncedAt: this.lastSyncedAt,
      error: this.lastError,
    };
  }

  private emitState(overrideState?: CladefsSyncStats["state"]): void {
    if (!this.onSyncState) return;
    const stats = this.getStats();
    this.onSyncState(overrideState ? { ...stats, state: overrideState } : stats);
  }

  whenFlushed(after: number): Promise<void> {
    if (this._flushSeq > after && !this._saving) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.flushWaiters.add({ after, resolve });
    });
  }

  /**
   * Seeds a brand-new empty cell with `unkernel`'s bundled `kwdata` ext4 kwsparse template
   * so the guest initramfs mounts `LABEL=kwdata` immediately on first boot.
   */
  async seedFromKwsparse(rawOrGzip: Uint8Array): Promise<void> {
    if (!this.isEmpty) return;
    const isGzip = rawOrGzip.length >= 2 && rawOrGzip[0] === 0x1f && rawOrGzip[1] === 0x8b;
    const decodedBytes = isGzip ? await gunzipBytes(rawOrGzip) : rawOrGzip;
    const img = decodeKwsparse(decodedBytes);
    for (let i = 0; i < img.indices.length; i++) {
      const blockIdx = img.indices[i]!;
      const blockData = img.block(i);
      const byteOff = blockIdx * img.blockSize;
      const extIdx = Math.floor(byteOff / this.extentSize);
      const inExtOff = byteOff % this.extentSize;
      let extBuf = this.dirtyExtents.get(extIdx);
      if (!extBuf) {
        extBuf = new Uint8Array(this.extentSize);
        this.dirtyExtents.set(extIdx, extBuf);
      }
      extBuf.set(blockData, inExtOff);
    }
    this.emitState("idle");
  }

  /**
   * Seeds a brand-new empty cell from a shared system cell (e.g. a golden warm `kwdata` cell)
   * using the OPFS extent cache, and sets the disk's snapshot identity/generation so `unkernel`
   * accepts it when restoring the paired VM memory snapshot.
   */
  async seedFromSystemCell(input: {
    readonly origin: string;
    readonly systemCellId: string;
    readonly snapshotIdentity: string;
    readonly snapshotGen: number;
  }): Promise<void> {
    if (!this.isEmpty) return;
    const base = input.origin.replace(/\/+$/, "");
    const manifestRes = await fetch(
      `${base}/api/dockyard/cladefs/system/${encodeURIComponent(input.systemCellId)}`,
      { credentials: "same-origin" },
    );
    if (!manifestRes.ok) {
      throw new Error(
        `Failed to fetch system data cell '${input.systemCellId}' (HTTP ${manifestRes.status})`,
      );
    }
    const manifest = (await manifestRes.json()) as {
      readonly diskSize: number;
      readonly extentSize: number;
      readonly extents: Record<string, string>;
    };
    if (manifest.extentSize !== this.extentSize) {
      throw new Error(
        `System data cell '${input.systemCellId}' extentSize ${manifest.extentSize} does not match ${this.extentSize}`,
      );
    }
    const entries = Object.entries(manifest.extents);
    const uniqueHashes = [...new Set(entries.map(([, hash]) => hash))];
    const hashData = new Map<string, Uint8Array>();

    let cursor = 0;
    const worker = async (): Promise<void> => {
      while (true) {
        const i = cursor++;
        if (i >= uniqueHashes.length) return;
        const hash = uniqueHashes[i]!;
        let compressed = this.opfs ? await this.opfs.get(hash) : null;
        if (!compressed) {
          const res = await fetch(`${base}/api/dockyard/cladefs/system-extents/${hash}`, {
            credentials: "same-origin",
          });
          if (!res.ok) {
            throw new Error(`Failed to fetch system extent ${hash} (HTTP ${res.status})`);
          }
          compressed = new Uint8Array(await res.arrayBuffer());
          if (this.opfs) {
            void this.opfs.put(hash, compressed);
          }
        }
        const raw = await gunzipBytes(compressed);
        if (raw.byteLength === this.extentSize) {
          hashData.set(hash, raw);
        } else {
          const normalized = new Uint8Array(this.extentSize);
          normalized.set(raw.subarray(0, Math.min(raw.byteLength, this.extentSize)));
          hashData.set(hash, normalized);
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(12, Math.max(1, uniqueHashes.length)) }, worker),
    );

    for (const [k, hash] of entries) {
      const extIdx = Number(k);
      const raw = hashData.get(hash);
      if (Number.isInteger(extIdx) && extIdx >= 0 && raw) {
        this.dirtyExtents.set(extIdx, raw.slice());
      }
    }
    this.snapshotName = input.systemCellId;
    this.snapshotIdentity = input.snapshotIdentity;
    this.snapshotGen = input.snapshotGen;
    this.emitState("idle");
  }

  snapshotState(): DiskSnapshotState {
    const gen = this.readOnly ? 0 : this.snapshotGen;
    // unkernel-web's runtime checks `gen`, while its bundled .d.mts declares `generation`.
    return {
      name: this.snapshotName,
      identity: this.snapshotIdentity,
      gen,
      generation: gen,
    } as DiskSnapshotState;
  }

  snapshotSeal(): { state: DiskSnapshotState; done: Promise<void> } {
    if (this.readOnly) {
      return { state: this.snapshotState(), done: Promise.resolve() };
    }
    return { state: this.snapshotState(), done: this.flush() };
  }

  private cacheCleanExtent(extIdx: number, data: Uint8Array): void {
    if (this.cleanCache.has(extIdx)) {
      this.cleanCache.delete(extIdx);
    } else if (this.cleanCache.size >= MAX_CLEAN_CACHE_EXTENTS) {
      const oldestKey = this.cleanCache.keys().next().value;
      if (oldestKey !== undefined) {
        this.cleanCache.delete(oldestKey);
      }
    }
    this.cleanCache.set(extIdx, data);
  }

  private async loadCleanExtent(extIdx: number): Promise<Uint8Array | null> {
    const cached = this.cleanCache.get(extIdx);
    if (cached) {
      this.cleanCache.delete(extIdx);
      this.cleanCache.set(extIdx, cached);
      return cached;
    }
    const hash = this.manifest.get(extIdx);
    if (!hash) return null;

    let inflight = this.inflightReads.get(hash);
    if (!inflight) {
      inflight = (async () => {
        let compressed = this.opfs ? await this.opfs.get(hash) : null;
        if (!compressed) {
          compressed = await this.transport.getExtent(hash);
          if (this.opfs) {
            void this.opfs.put(hash, compressed);
          }
        }
        const raw = await gunzipBytes(compressed);
        if (raw.byteLength === this.extentSize) return raw;
        const normalized = new Uint8Array(this.extentSize);
        normalized.set(raw.subarray(0, Math.min(raw.byteLength, this.extentSize)));
        return normalized;
      })();
      this.inflightReads.set(hash, inflight);
      void inflight.finally(() => {
        this.inflightReads.delete(hash);
      });
    }
    const data = await inflight;
    this.cacheCleanExtent(extIdx, data);
    return data;
  }

  async read(off: number, views: Uint8Array[]): Promise<void> {
    let curOff = off;
    for (const view of views) {
      let viewPos = 0;
      while (viewPos < view.byteLength) {
        const extIdx = Math.floor(curOff / this.extentSize);
        const inExtOff = curOff % this.extentSize;
        const chunkLen = Math.min(view.byteLength - viewPos, this.extentSize - inExtOff);

        if (this.dirtyExtents.has(extIdx)) {
          const dirty = this.dirtyExtents.get(extIdx);
          if (dirty) {
            view.set(dirty.subarray(inExtOff, inExtOff + chunkLen), viewPos);
          } else {
            view.fill(0, viewPos, viewPos + chunkLen);
          }
        } else {
          const clean = await this.loadCleanExtent(extIdx);
          if (clean) {
            view.set(clean.subarray(inExtOff, inExtOff + chunkLen), viewPos);
          } else {
            view.fill(0, viewPos, viewPos + chunkLen);
          }
        }
        curOff += chunkLen;
        viewPos += chunkLen;
      }
    }
  }

  async write(off: number, views: Uint8Array[]): Promise<void> {
    if (this.fenced) {
      throw new Error("cladefs disk is fenced by a newer session");
    }
    this.snapshotGen++;
    // Snapshot views synchronously before any async RMW awaits (BlockDevice contract).
    const copies = views.map((v) => v.slice());
    let curOff = off;
    for (const src of copies) {
      let srcPos = 0;
      while (srcPos < src.byteLength) {
        const extIdx = Math.floor(curOff / this.extentSize);
        const inExtOff = curOff % this.extentSize;
        const chunkLen = Math.min(src.byteLength - srcPos, this.extentSize - inExtOff);

        let target = this.dirtyExtents.get(extIdx);
        if (!target) {
          target = new Uint8Array(this.extentSize);
          // Only read-modify-write when writing a partial extent over an existing committed extent.
          if (chunkLen < this.extentSize && !this.dirtyExtents.has(extIdx)) {
            const clean = await this.loadCleanExtent(extIdx);
            if (clean) target.set(clean);
          }
          this.dirtyExtents.set(extIdx, target);
        }
        target.set(src.subarray(srcPos, srcPos + chunkLen), inExtOff);
        curOff += chunkLen;
        srcPos += chunkLen;
      }
    }
  }

  async discard(off: number, len: number): Promise<void> {
    if (this.fenced || len <= 0) return;
    this.snapshotGen++;
    let curOff = off;
    let remaining = len;
    while (remaining > 0) {
      const extIdx = Math.floor(curOff / this.extentSize);
      const inExtOff = curOff % this.extentSize;
      const chunkLen = Math.min(remaining, this.extentSize - inExtOff);
      if (inExtOff === 0 && chunkLen === this.extentSize) {
        this.dirtyExtents.set(extIdx, null);
        this.cleanCache.delete(extIdx);
      } else {
        let target = this.dirtyExtents.get(extIdx);
        if (target === undefined) {
          const clean = await this.loadCleanExtent(extIdx);
          if (clean) {
            target = clean.slice();
            this.dirtyExtents.set(extIdx, target);
          }
        }
        if (target) {
          target.fill(0, inExtOff, inExtOff + chunkLen);
        }
      }
      curOff += chunkLen;
      remaining -= chunkLen;
    }
  }

  async writeZeroes(off: number, len: number): Promise<void> {
    await this.discard(off, len);
  }

  flush(): Promise<void> {
    const seq = ++this._flushSeq;
    const run = this.commitChain.then(() => this.performCommit());
    this._saving = run;
    this.commitChain = run
      .catch(() => {})
      .then(() => {
        if (this._saving === run) {
          this._saving = null;
        }
        for (const w of this.flushWaiters) {
          if (seq > w.after) {
            this.flushWaiters.delete(w);
            w.resolve();
          }
        }
      });
    return run;
  }

  private async performCommit(): Promise<void> {
    if (this.fenced) {
      throw new Error("cladefs disk is fenced by a newer session");
    }
    if (this.dirtyExtents.size === 0) {
      return;
    }

    this.emitState("syncing");
    // Snapshot dirty entries so concurrent writes during upload stay dirty for the next flush.
    const snapshot = new Map<number, Uint8Array | null>();
    for (const [extIdx, data] of this.dirtyExtents.entries()) {
      snapshot.set(extIdx, data ? data.slice() : null);
    }

    const puts: Record<string, string> = {};
    const deletes: number[] = [];
    const pendingUploads: Array<{ readonly hash: string; readonly raw: Uint8Array }> = [];

    for (const [extIdx, data] of snapshot.entries()) {
      if (!data || isZeroBlock(data)) {
        if (this.manifest.has(extIdx)) {
          deletes.push(extIdx);
        }
        continue;
      }
      const hash = await sha256Hex(data);
      if (this.manifest.get(extIdx) === hash) {
        continue;
      }
      puts[String(extIdx)] = hash;
      if (!this.uploadedHashes.has(hash)) {
        pendingUploads.push({ hash, raw: data });
      }
    }

    // Deduplicate identical hashes within the same commit batch and upload with bounded concurrency.
    const uniqueUploads = new Map<string, Uint8Array>();
    for (const item of pendingUploads) {
      if (!uniqueUploads.has(item.hash)) {
        uniqueUploads.set(item.hash, item.raw);
      }
    }

    const queue = [...uniqueUploads.entries()];
    let cursor = 0;
    const workers = Array.from({ length: Math.min(UPLOAD_CONCURRENCY, queue.length) }, async () => {
      while (cursor < queue.length) {
        const current = queue[cursor++];
        if (!current) break;
        const [hash, raw] = current;
        const compressed = await gzipBytes(raw);
        await this.transport.putExtent(hash, compressed);
        this.uploadedHashes.add(hash);
        if (this.opfs) {
          void this.opfs.put(hash, compressed);
        }
      }
    });
    await Promise.all(workers);

    if (Object.keys(puts).length > 0 || deletes.length > 0) {
      const committed = await this.transport.commitCell(this.cellId, {
        leaseId: this.leaseId,
        expectedEpoch: this.epoch,
        expectedVersion: this.version,
        puts,
        deletes,
      });
      if (!committed.ok || !committed.cell) {
        if (committed.code === "lease_fenced") {
          this.fenced = true;
          this.lastError = committed.error ?? "Cladefs lease fenced.";
          this.emitState("fenced");
        } else {
          this.lastError = committed.error ?? "Cladefs commit failed.";
          this.emitState("error");
        }
        throw new Error(this.lastError);
      }
      this.version = committed.cell.version;
      this.epoch = committed.cell.epoch;
      for (const [k, hash] of Object.entries(puts)) {
        this.manifest.set(Number(k), hash);
      }
      for (const idx of deletes) {
        this.manifest.delete(idx);
      }
    }

    // Clear dirty entries that were not overwritten while the commit was in flight.
    for (const [extIdx, snapped] of snapshot.entries()) {
      const current = this.dirtyExtents.get(extIdx);
      if (snapped === null) {
        if (current === null) {
          this.dirtyExtents.delete(extIdx);
        }
      } else if (current && bytesEqual(current, snapped)) {
        this.cacheCleanExtent(extIdx, snapped);
        this.dirtyExtents.delete(extIdx);
      }
    }

    this.lastSyncedAt = Date.now();
    this.lastError = null;
    this.emitState("idle");
  }

  close(): void {
    if (this.leaseTimer !== null) {
      clearInterval(this.leaseTimer);
      this.leaseTimer = null;
    }
  }
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export async function fetchSystemSnapshotManifest(input: {
  readonly origin: string;
  readonly snapshotId: string;
}): Promise<CladefsSystemSnapshotManifest | null> {
  const base = input.origin.replace(/\/+$/, "");
  const res = await fetch(
    `${base}/api/dockyard/cladefs/system-snapshots/${encodeURIComponent(input.snapshotId)}`,
    { credentials: "same-origin" },
  );
  if (res.status === 404) return null;
  if (!res.ok) {
    throw new Error(
      `Failed to fetch VM snapshot manifest '${input.snapshotId}' (HTTP ${res.status})`,
    );
  }
  return (await res.json()) as CladefsSystemSnapshotManifest;
}

export async function loadSystemSnapshotBytes(input: {
  readonly origin: string;
  readonly manifest: CladefsSystemSnapshotManifest;
  readonly onProgress?: (progress: {
    readonly done: number;
    readonly total: number;
    readonly downloadedCount: number;
    readonly downloadedBytes: number;
  }) => void;
}): Promise<Uint8Array> {
  const base = input.origin.replace(/\/+$/, "");
  const { manifest } = input;
  const opfs = await tryOpenOpfsCache();
  const out = new Uint8Array(manifest.rawBytes);
  const total = manifest.chunks.length;
  let cursor = 0;
  let completed = 0;
  let downloadedCount = 0;
  let downloadedBytes = 0;

  const worker = async (): Promise<void> => {
    while (true) {
      const i = cursor++;
      if (i >= total) return;
      const hash = manifest.chunks[i]!;
      let compressed = opfs ? await opfs.get(hash) : null;
      if (!compressed) {
        downloadedCount++;
        const res = await fetch(`${base}/api/dockyard/cladefs/system-extents/${hash}`, {
          credentials: "same-origin",
        });
        if (!res.ok) {
          throw new Error(`Failed to fetch snapshot chunk ${i}/${total} (HTTP ${res.status})`);
        }
        compressed = new Uint8Array(await res.arrayBuffer());
        downloadedBytes += compressed.byteLength;
        if (opfs) {
          void opfs.put(hash, compressed);
        }
      }
      const raw = await gunzipBytes(compressed);
      const offset = i * manifest.chunkSize;
      const expectedLen = Math.min(manifest.chunkSize, manifest.rawBytes - offset);
      out.set(raw.subarray(0, expectedLen), offset);
      completed++;
      if (completed % 24 === 0 || completed === total) {
        input.onProgress?.({ done: completed, total, downloadedCount, downloadedBytes });
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(12, Math.max(1, total)) }, worker));
  return out;
}
