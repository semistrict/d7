import { connect } from "cloudflare:sockets";
import { DurableObject } from "cloudflare:workers";
import {
  BaseDisk,
  CladefsCellStore,
  DATA_BLOCKS,
  DATA_DISK_SIZE_BYTES,
  DoSqliteBlockDevice,
  KERNEL_MODULE,
  STATIC_PROGRAMS,
  SparseBase,
  TOOLS_KWSPARSE_GZ_B64,
  WorkerLinuxVm,
  cladefsWasm,
  cladefsWasmMod,
  createDoSqlitePartCache,
  decodeKwsparse,
  gunzipIfNeeded,
  type CladefsCellStoreInstance,
  type CladefsR2Bucket,
  type DoSqliteBlockDeviceInstance,
  type SqlStorageLike,
  type WorkerLinuxVmInstance,
} from "virtual:d7-cloud-vm-guest";

import {
  cladefsCellPrefix,
  deriveCladefsHolderId,
  encodeGitHubRefPath,
  generateRandomCladefsCellId,
} from "./cell-id.ts";
import type { PiService, PiTurn } from "@t3tools/contracts/cloudPiProcess";
import { createPiCommand } from "./pi-command.ts";
import { streamExtractTarArchive } from "./tar.ts";

export interface LinuxVmEnv {
  readonly PI: PiService;
  readonly WORKSPACE_DISK?: R2Bucket;
  readonly CLADEFS_MASTER_KEY?: string;
  readonly HOTBED_URL?: string;
  readonly HOTBED_TOKEN?: string;
}

export interface LinuxVmExecOptions {
  readonly piRunId?: string;
  readonly cwd?: string;
  readonly env?: Record<string, string>;
  readonly timeout?: number;
  readonly input?: string | Uint8Array;
}

export interface LinuxVmExecResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
  readonly signal: number | null;
}

export interface LinuxVmStatus {
  readonly booted: boolean;
  readonly cellId: string | null;
  readonly cladefsBacked: boolean;
  readonly diskSizeBytes: number;
  readonly memoryMiB: number;
}

export interface LinuxVmReadFileResult {
  readonly exists: boolean;
  readonly isDirectory?: boolean;
  readonly contentBase64?: string;
  readonly sizeBytes?: number;
  readonly truncated?: boolean;
}

export interface MaterializeGitHubRepoInput {
  readonly owner: string;
  readonly repo: string;
  readonly ref?: string;
  readonly destinationPath: string;
  readonly token?: string | null;
  readonly apiBaseUrl?: string;
  readonly maxFiles?: number;
  readonly maxTotalBytes?: number;
  readonly maxCompressedBytes?: number;
  readonly maxUncompressedTarBytes?: number;
}

export interface MaterializeGitHubRepoResult {
  readonly status: "complete" | "partial" | "skipped_too_large";
  readonly fileCount: number;
  readonly byteCount: number;
  readonly skippedFiles: number;
  readonly detail?: string;
}

const WORKSPACE_BASE_DIR = "/home/agent/workspace";
const VM_MEMORY_MIB = 48;
const CLADEFS_L1_CACHE_BYTES = 4 * 1024 * 1024;
const MAX_WRITE_FILE_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_READ_BYTES = 1024 * 1024;
const DEFAULT_MAX_TAR_COMPRESSED_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_TAR_UNCOMPRESSED_BYTES = 24 * 1024 * 1024;
const DEFAULT_MAX_TAR_FILES = 1_500;
const DEFAULT_MAX_TAR_TOTAL_BYTES = 20 * 1024 * 1024;
const DEFAULT_MAX_TAR_SINGLE_FILE_BYTES = 2 * 1024 * 1024;
const GITHUB_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;

function base64ToBytes(encoded: string): Uint8Array {
  const clean = encoded.replace(/\s+/g, "");
  const binary = atob(clean);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

let cachedDataBase: unknown | null = null;
function getDataBase(): unknown {
  if (!cachedDataBase) {
    const blocks = new Map<number, Uint8Array>();
    for (const [idx, b64] of DATA_BLOCKS) {
      blocks.set(idx, base64ToBytes(b64));
    }
    cachedDataBase = new SparseBase(DATA_DISK_SIZE_BYTES, blocks);
  }
  return cachedDataBase;
}

let cachedToolsKwsparse: unknown | null = null;
async function createToolsDisk(): Promise<unknown> {
  if (!cachedToolsKwsparse) {
    cachedToolsKwsparse = decodeKwsparse(
      await gunzipIfNeeded(base64ToBytes(TOOLS_KWSPARSE_GZ_B64)),
    );
  }
  return new BaseDisk(SparseBase.fromKwsparse(cachedToolsKwsparse));
}

function normalizeWorkspacePath(rawPath: string, allowRoot = false): string {
  const trimmed = rawPath.trim().replaceAll("\\", "/");
  if (!trimmed.startsWith("/")) {
    throw new Error(`Workspace path must be absolute: ${rawPath}`);
  }
  const segments: Array<string> = [];
  for (const segment of trimmed.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      throw new Error(`Workspace path cannot contain '..': ${rawPath}`);
    }
    if (segment.includes("\0") || segment.includes("\n") || segment.includes("\r")) {
      throw new Error(`Workspace path contains invalid control characters: ${rawPath}`);
    }
    segments.push(segment);
  }
  const normalized = `/${segments.join("/")}`;
  if (normalized === WORKSPACE_BASE_DIR) {
    if (allowRoot) return normalized;
    throw new Error(`Workspace path must be a child of ${WORKSPACE_BASE_DIR}`);
  }
  if (!normalized.startsWith(`${WORKSPACE_BASE_DIR}/`)) {
    throw new Error(`Workspace path must be inside ${WORKSPACE_BASE_DIR}: ${normalized}`);
  }
  return normalized;
}

async function deleteR2Prefix(bucket: R2Bucket, prefix: string): Promise<void> {
  let cursor: string | undefined;
  while (true) {
    const page = await bucket.list({
      prefix,
      limit: 1000,
      ...(cursor ? { cursor } : {}),
    });
    if (page.objects.length > 0) {
      await bucket.delete(page.objects.map((obj) => obj.key));
    }
    if (!page.truncated || !page.cursor) break;
    cursor = page.cursor;
  }
}

interface BootedVmHandle {
  readonly epoch: number;
  readonly vm: WorkerLinuxVmInstance;
  readonly dataDisk: DoSqliteBlockDeviceInstance;
  readonly backing: CladefsCellStoreInstance | null;
  readonly cellId: string | null;
}

export class LinuxVmDO extends DurableObject<LinuxVmEnv> {
  #lifecycleEpoch = 0;
  #bootPromise: Promise<BootedVmHandle> | null = null;
  #booted: BootedVmHandle | null = null;
  #flushInFlight: Promise<void> | null = null;
  #flushAgain = false;
  readonly #piSignals = new Map<string, AbortSignal>();
  readonly #piTurns = new Map<number, PiTurn>();

  #ensureMetaTable(): void {
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS d7_linux_vm_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      )
    `);
  }

  #readMeta(key: string): string | null {
    this.#ensureMetaTable();
    const row = this.ctx.storage.sql
      .exec<{ value: string }>("SELECT value FROM d7_linux_vm_meta WHERE key = ? LIMIT 1", key)
      .toArray()[0];
    return row?.value ?? null;
  }

  #writeMeta(key: string, value: string): void {
    this.#ensureMetaTable();
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO d7_linux_vm_meta (key, value) VALUES (?, ?)",
      key,
      value,
    );
  }

  async #resolveCladefsIdentity(
    expectedEpoch: number,
  ): Promise<{ readonly cellId: string; readonly holderId: string }> {
    const existingCellId = this.#readMeta("cladefs_cell_id");
    const existingHolderId = this.#readMeta("cladefs_holder_id");
    if (existingCellId && existingHolderId) {
      return { cellId: existingCellId, holderId: existingHolderId };
    }
    const doId = this.ctx.id.toString();
    const cellId = existingCellId ?? generateRandomCladefsCellId();
    const holderId = existingHolderId ?? (await deriveCladefsHolderId(doId));
    if (this.#lifecycleEpoch !== expectedEpoch) {
      throw new Error("Linux VM was destroyed during initialization.");
    }
    this.#writeMeta("cladefs_cell_id", cellId);
    this.#writeMeta("cladefs_holder_id", holderId);
    return { cellId, holderId };
  }

  async #ensureVm(): Promise<BootedVmHandle> {
    const epoch = this.#lifecycleEpoch;
    if (this.#booted && this.#booted.epoch === epoch) return this.#booted;
    if (this.#bootPromise) {
      const handle = await this.#bootPromise;
      if (this.#lifecycleEpoch !== handle.epoch) {
        throw new Error("Linux VM was destroyed while booting.");
      }
      return handle;
    }

    const promise = this.#bootVm(epoch)
      .then(async (handle) => {
        if (this.#lifecycleEpoch !== epoch) {
          await handle.vm.stop("destroyed").catch(() => {});
          await handle.backing?.close().catch(() => {});
          throw new Error("Linux VM was destroyed while booting.");
        }
        this.#booted = handle;
        return handle;
      })
      .catch((err) => {
        if (this.#bootPromise === promise) this.#bootPromise = null;
        throw err;
      });
    this.#bootPromise = promise;
    return promise;
  }

  async #bootVm(epoch: number): Promise<BootedVmHandle> {
    const rawSql = this.ctx.storage.sql as unknown as SqlStorageLike;
    const masterKey = this.env.CLADEFS_MASTER_KEY?.trim() || "";
    let backing: CladefsCellStoreInstance | null = null;
    let cellId: string | null = null;

    if (this.env.WORKSPACE_DISK && masterKey) {
      const identity = await this.#resolveCladefsIdentity(epoch);
      cellId = identity.cellId;
      backing = CladefsCellStore.openLazy({
        wasm: cladefsWasm,
        wasmModule: cladefsWasmMod,
        bucket: this.env.WORKSPACE_DISK as unknown as CladefsR2Bucket,
        masterKeysText: masterKey,
        partCache: createDoSqlitePartCache(rawSql),
        cellId: identity.cellId,
        sizeBytes: DATA_DISK_SIZE_BYTES,
        holder: identity.holderId,
        token: String(Date.now()),
        l1CacheBytes: CLADEFS_L1_CACHE_BYTES,
      });
    } else if (this.env.WORKSPACE_DISK && !masterKey) {
      console.warn(
        "[dockyard7-vm] CLADEFS_MASTER_KEY is not configured; falling back to DO SQLite-only disk persistence.",
      );
    }

    if (this.#lifecycleEpoch !== epoch) {
      await backing?.close().catch(() => {});
      throw new Error("Linux VM was destroyed during boot.");
    }

    const dataDisk = new DoSqliteBlockDevice({
      sql: rawSql,
      diskId: "cloud-do-root",
      size: DATA_DISK_SIZE_BYTES,
      ...(backing ? { backing } : {}),
      base: getDataBase(),
      deferBackingFlush: true,
    });
    const toolsDisk = await createToolsDisk();
    if (this.#lifecycleEpoch !== epoch) {
      await backing?.close().catch(() => {});
      throw new Error("Linux VM was destroyed during boot.");
    }

    const vm: WorkerLinuxVmInstance = new WorkerLinuxVm({
      commands: { pi: createPiCommand(this.env.PI, () => vm, this.#piTurns) },
      kernel: KERNEL_MODULE,
      staticPrograms: STATIC_PROGRAMS,
      disks: [dataDisk, toolsDisk],
      memoryMiB: VM_MEMORY_MIB,
      memoryFallbackMiB: [40, 32],
      net: { connect },
      hotbed: this.env.HOTBED_URL
        ? {
            baseUrl: this.env.HOTBED_URL,
            ...(this.env.HOTBED_TOKEN ? { token: this.env.HOTBED_TOKEN } : {}),
          }
        : {},
    });

    await vm.boot();
    if (this.#lifecycleEpoch !== epoch) {
      await vm.stop("destroyed").catch(() => {});
      await backing?.close().catch(() => {});
      throw new Error("Linux VM was destroyed during boot.");
    }
    await vm.exec("mkdir", ["-p", WORKSPACE_BASE_DIR], { timeout: 10_000 }).catch(() => {});

    return {
      epoch,
      vm,
      dataDisk,
      backing,
      cellId,
    };
  }

  async #flushNow(expectedEpoch: number, skipGuestSync = false): Promise<void> {
    const handle = this.#booted;
    if (
      !handle?.backing ||
      this.#lifecycleEpoch !== expectedEpoch ||
      handle.epoch !== expectedEpoch
    ) {
      return;
    }
    if (!skipGuestSync) {
      await handle.vm.sync(3_000).catch(() => {});
    }
    if (this.#lifecycleEpoch !== expectedEpoch || this.#booted !== handle) {
      return;
    }
    await handle.dataDisk.flushBacking();
  }

  #scheduleBackgroundFlush(skipInitialGuestSync = false): void {
    const handle = this.#booted;
    if (!handle?.backing) return;
    const epoch = handle.epoch;
    if (this.#lifecycleEpoch !== epoch) return;
    if (this.#flushInFlight) {
      this.#flushAgain = true;
      return;
    }
    let firstPass = true;
    let runLoop: Promise<void> | null = null;
    runLoop = (async () => {
      try {
        do {
          this.#flushAgain = false;
          if (this.#lifecycleEpoch !== epoch) break;
          const skipSync = firstPass && skipInitialGuestSync;
          firstPass = false;
          await this.#flushNow(epoch, skipSync).catch((err) => {
            console.warn(
              "[dockyard7-vm] Background CladeFS flush failed:",
              err instanceof Error ? err.message : String(err),
            );
          });
        } while (this.#flushAgain && this.#lifecycleEpoch === epoch && this.#booted?.backing);
      } finally {
        if (this.#flushInFlight === runLoop) {
          this.#flushInFlight = null;
        }
      }
    })();
    this.#flushInFlight = runLoop;
    this.ctx.waitUntil(runLoop);
  }

  async runPi(cwd: string, turn: PiTurn): Promise<LinuxVmExecResult> {
    const { vm } = await this.#ensureVm();
    const controller = new AbortController();
    void turn.cancelled().then(
      () => controller.abort(),
      () => controller.abort(),
    );
    const child = await vm.spawn("/run/kw/bin/pi", ["--mode", "d7"], {
      cwd,
      signal: controller.signal,
    });
    const kill = () => child.kill("SIGKILL");
    controller.signal.addEventListener("abort", kill, { once: true });
    this.#piTurns.set(child.pid, turn);
    this.#piSignals.set(turn.runId, controller.signal);
    try {
      if (controller.signal.aborted) kill();
      const [end, stdout, stderr] = await Promise.all([
        child.ended,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.stdin.close(),
      ]);
      return {
        stdout,
        stderr,
        exitCode: end.type === "exit" ? end.code : null,
        signal: end.type === "signal" ? end.signal : null,
      };
    } finally {
      controller.signal.removeEventListener("abort", kill);
      controller.abort();
      if (this.#piSignals.get(turn.runId) === controller.signal) this.#piSignals.delete(turn.runId);
      this.#piTurns.delete(child.pid);
      await child.close();
      this.#scheduleBackgroundFlush();
    }
  }

  async exec(
    cmd: string,
    args: ReadonlyArray<string> = [],
    opts?: LinuxVmExecOptions,
  ): Promise<LinuxVmExecResult> {
    const handle = await this.#ensureVm();
    const signal = opts?.piRunId ? this.#piSignals.get(opts.piRunId) : undefined;
    if (opts?.piRunId && !signal) throw new Error("Pi process exited");
    const res = await handle.vm.exec(cmd, args, {
      ...(signal ? { signal } : {}),
      ...(opts?.cwd !== undefined ? { cwd: opts.cwd } : {}),
      ...(opts?.env !== undefined ? { env: opts.env } : {}),
      ...(opts?.timeout !== undefined ? { timeout: opts.timeout } : {}),
      ...(opts?.input !== undefined ? { input: opts.input } : {}),
    });
    this.#scheduleBackgroundFlush();
    return {
      stdout: res.stdout,
      stderr: res.stderr,
      exitCode: res.exitCode,
      signal: res.signal,
    };
  }

  async writeFile(path: string, contentBase64: string): Promise<void> {
    const absPath = normalizeWorkspacePath(path);
    const bytes = base64ToBytes(contentBase64);
    if (bytes.byteLength > MAX_WRITE_FILE_BYTES) {
      throw new Error(`File exceeds maximum size of ${MAX_WRITE_FILE_BYTES} bytes.`);
    }
    const parentDir = absPath.slice(0, absPath.lastIndexOf("/")) || WORKSPACE_BASE_DIR;
    const handle = await this.#ensureVm();
    const res = await handle.vm.exec(
      "/bin/bash",
      ["-c", 'mkdir -p "$1" && cat > "$2"', "--", parentDir, absPath],
      {
        input: bytes,
        timeout: 30_000,
      },
    );
    if ((res.exitCode ?? 1) !== 0) {
      throw new Error(
        res.stderr.trim() || `Failed to write ${absPath} (exit ${res.exitCode ?? 1})`,
      );
    }
    // Commit ext4 dirty pages into DO SQLite synchronously before acknowledging writeFile.
    await handle.vm.sync(3_000).catch(() => {});
    this.#scheduleBackgroundFlush(true);
  }

  async readFile(
    path: string,
    opts?: { readonly maxBytes?: number },
  ): Promise<LinuxVmReadFileResult> {
    const absPath = normalizeWorkspacePath(path);
    const maxBytes = Math.min(
      Math.max(opts?.maxBytes ?? DEFAULT_MAX_READ_BYTES, 1),
      MAX_WRITE_FILE_BYTES,
    );
    const handle = await this.#ensureVm();
    const res = await handle.vm.exec(
      "/bin/bash",
      [
        "-c",
        'if [ -d "$1" ]; then exit 21; fi; if [ ! -e "$1" ]; then exit 2; fi; if [ ! -f "$1" ]; then exit 22; fi; size=$(wc -c < "$1" | tr -d "[:space:]"); printf "%s\\n" "$size"; head -c "$2" "$1" | base64',
        "--",
        absPath,
        String(maxBytes),
      ],
      { timeout: 15_000 },
    );
    if (res.exitCode === 2) {
      return { exists: false };
    }
    if (res.exitCode === 21) {
      return { exists: true, isDirectory: true };
    }
    if ((res.exitCode ?? 1) !== 0) {
      throw new Error(res.stderr.trim() || `Failed to read ${absPath} (exit ${res.exitCode ?? 1})`);
    }
    const nl = res.stdout.indexOf("\n");
    const sizeStr = nl >= 0 ? res.stdout.slice(0, nl).trim() : res.stdout.trim();
    const sizeBytes = Number.parseInt(sizeStr, 10);
    const contentBase64 = (nl >= 0 ? res.stdout.slice(nl + 1) : "").replace(/\s+/g, "");
    const resolvedSize = Number.isFinite(sizeBytes) ? sizeBytes : 0;
    return {
      exists: true,
      isDirectory: false,
      contentBase64,
      sizeBytes: resolvedSize,
      truncated: resolvedSize > maxBytes,
    };
  }

  async materializeGitHubRepo(
    input: MaterializeGitHubRepoInput,
  ): Promise<MaterializeGitHubRepoResult> {
    if (!GITHUB_SEGMENT_RE.test(input.owner) || !GITHUB_SEGMENT_RE.test(input.repo)) {
      throw new Error("Invalid GitHub repository owner or name.");
    }
    const destinationPath = normalizeWorkspacePath(input.destinationPath);
    const handle = await this.#ensureVm();
    const epoch = handle.epoch;

    const mkDest = await handle.vm.exec("mkdir", ["-p", destinationPath], { timeout: 10_000 });
    if ((mkDest.exitCode ?? 1) !== 0) {
      throw new Error(mkDest.stderr.trim() || `Failed to create ${destinationPath}`);
    }

    const apiBase = (input.apiBaseUrl ?? "https://api.github.com").replace(/\/+$/, "");
    const encodedRef = input.ref?.trim() ? encodeGitHubRefPath(input.ref) : "";
    const refPart = encodedRef ? `/${encodedRef}` : "";
    const url = `${apiBase}/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}/tarball${refPart}`;
    const headers: Record<string, string> = {
      Accept: "application/vnd.github+json",
      "User-Agent": "Dockyard7-Cloud-VM",
    };
    if (input.token?.trim()) {
      headers.Authorization = `Bearer ${input.token.trim()}`;
    }

    const response = await fetch(url, { headers, redirect: "follow" });
    if (!response.ok) {
      throw new Error(
        `GitHub archive download failed (${response.status} ${response.statusText}).`,
      );
    }

    const maxCompressed = input.maxCompressedBytes ?? DEFAULT_MAX_TAR_COMPRESSED_BYTES;
    const contentLengthHeader = response.headers.get("content-length");
    if (contentLengthHeader) {
      const contentLength = Number.parseInt(contentLengthHeader, 10);
      if (Number.isFinite(contentLength) && contentLength > maxCompressed) {
        await response.body?.cancel().catch(() => {});
        await handle.vm.sync(3_000).catch(() => {});
        this.#scheduleBackgroundFlush(true);
        return {
          status: "skipped_too_large",
          fileCount: 0,
          byteCount: 0,
          skippedFiles: 0,
          detail: `Repository archive (${Math.round(contentLength / (1024 * 1024))} MiB compressed) exceeds the in-DO workspace materialization limit.`,
        };
      }
    }

    if (!response.body) {
      throw new Error("GitHub archive response had no body.");
    }

    const maxUncompressed = input.maxUncompressedTarBytes ?? DEFAULT_MAX_TAR_UNCOMPRESSED_BYTES;
    const decompressedStream = response.body.pipeThrough(new DecompressionStream("gzip"));

    // Stream entries directly into bounded batches to keep DO isolate peak RAM well under 128 MiB.
    const SMALL_FILE_THRESHOLD = 48 * 1024;
    const BATCH_MAX_CHARS = 128 * 1024;
    const DIR_BATCH_LIMIT = 80;
    let pendingDirs: Array<string> = [];
    let batchLines: Array<string> = [];
    let batchChars = 0;

    const flushDirs = async () => {
      if (pendingDirs.length === 0) return;
      const dirs = pendingDirs;
      pendingDirs = [];
      const res = await handle.vm.exec("mkdir", ["-p", "--", ...dirs], {
        cwd: destinationPath,
        timeout: 15_000,
      });
      if ((res.exitCode ?? 1) !== 0) {
        throw new Error(res.stderr.trim() || "Failed to create repository directories in VM.");
      }
    };

    const flushFiles = async () => {
      if (batchLines.length === 0) return;
      await flushDirs();
      const payload = `${batchLines.join("\n")}\n`;
      batchLines = [];
      batchChars = 0;
      const res = await handle.vm.exec(
        "/bin/bash",
        [
          "-c",
          'set -e; cd "$1"; while IFS= read -r rel && IFS= read -r mode && IFS= read -r b64; do printf "%s" "$b64" | base64 -d > "$rel"; if [ "$mode" = "x" ]; then chmod +x "$rel"; fi; done',
          "--",
          destinationPath,
        ],
        {
          input: payload,
          timeout: 60_000,
        },
      );
      if ((res.exitCode ?? 1) !== 0) {
        throw new Error(res.stderr.trim() || "Failed to materialize files into Linux VM.");
      }
    };

    const streamed = await streamExtractTarArchive(
      decompressedStream,
      {
        maxFiles: input.maxFiles ?? DEFAULT_MAX_TAR_FILES,
        maxTotalBytes: input.maxTotalBytes ?? DEFAULT_MAX_TAR_TOTAL_BYTES,
        maxSingleFileBytes: DEFAULT_MAX_TAR_SINGLE_FILE_BYTES,
        maxArchiveBytes: maxUncompressed,
        stripLeadingComponents: 1,
      },
      {
        onDirectory: async (dir) => {
          pendingDirs.push(dir);
          if (pendingDirs.length >= DIR_BATCH_LIMIT) {
            await flushDirs();
          }
        },
        onFile: async (file) => {
          if (this.#lifecycleEpoch !== epoch) {
            throw new Error("Linux VM was destroyed during repository materialization.");
          }
          if (file.bytes.byteLength > SMALL_FILE_THRESHOLD) {
            await flushFiles();
            await flushDirs();
            const res = await handle.vm.exec(
              "/bin/bash",
              [
                "-c",
                'set -e; cd "$1"; cat > "$2"; if [ "$3" = "x" ]; then chmod +x "$2"; fi',
                "--",
                destinationPath,
                file.path,
                file.executable ? "x" : "f",
              ],
              {
                input: file.bytes,
                timeout: 30_000,
              },
            );
            if ((res.exitCode ?? 1) !== 0) {
              throw new Error(res.stderr.trim() || `Failed to write ${file.path} in Linux VM.`);
            }
            return;
          }
          const b64 = bytesToBase64(file.bytes);
          const modeTag = file.executable ? "x" : "f";
          const entryLen = file.path.length + b64.length + 4;
          if (batchChars + entryLen > BATCH_MAX_CHARS && batchLines.length > 0) {
            await flushFiles();
          }
          batchLines.push(file.path, modeTag, b64);
          batchChars += entryLen;
        },
      },
    );

    if (streamed.exceededArchiveLimit && streamed.fileCount === 0) {
      await handle.vm.sync(3_000).catch(() => {});
      this.#scheduleBackgroundFlush(true);
      return {
        status: "skipped_too_large",
        fileCount: 0,
        byteCount: 0,
        skippedFiles: streamed.skippedFiles,
        detail: `Repository archive exceeds the ${Math.round(maxUncompressed / (1024 * 1024))} MiB in-DO workspace materialization limit.`,
      };
    }

    await flushDirs();
    await flushFiles();
    await this.#flushNow(epoch).catch(() => {});

    if (streamed.exceededArchiveLimit || streamed.truncated || streamed.skippedFiles > 0) {
      return {
        status: streamed.exceededArchiveLimit ? "skipped_too_large" : "partial",
        fileCount: streamed.fileCount,
        byteCount: streamed.totalBytes,
        skippedFiles: streamed.skippedFiles,
        detail: `Materialized ${streamed.fileCount} files from GitHub archive (working tree only, no .git; ${streamed.skippedFiles} skipped due to workspace size limits).`,
      };
    }

    return {
      status: "complete",
      fileCount: streamed.fileCount,
      byteCount: streamed.totalBytes,
      skippedFiles: 0,
      detail: `Materialized ${streamed.fileCount} files from GitHub archive (working tree only, no .git).`,
    };
  }

  async flush(): Promise<void> {
    await this.#flushNow(this.#lifecycleEpoch);
  }

  async status(): Promise<LinuxVmStatus> {
    const existingCellId = this.#booted?.cellId ?? this.#readMeta("cladefs_cell_id");
    return {
      booted: this.#booted?.vm.booted ?? false,
      cellId: existingCellId,
      cladefsBacked: Boolean(this.env.WORKSPACE_DISK && this.env.CLADEFS_MASTER_KEY?.trim()),
      diskSizeBytes: DATA_DISK_SIZE_BYTES,
      memoryMiB: VM_MEMORY_MIB,
    };
  }

  async destroy(): Promise<void> {
    // Fence any concurrent boot or background flush before tearing down storage or R2 state.
    this.#lifecycleEpoch += 1;
    this.#flushAgain = false;

    const existingCellId = this.#booted?.cellId ?? this.#readMeta("cladefs_cell_id");
    const inFlightFlush = this.#flushInFlight;
    const inFlightBoot = this.#bootPromise;
    const handle = this.#booted;

    this.#booted = null;
    this.#bootPromise = null;
    this.#flushInFlight = null;

    if (inFlightFlush) {
      await inFlightFlush.catch(() => {});
    }
    if (inFlightBoot) {
      const bootedDuringDestroy = await inFlightBoot.catch(() => null);
      if (bootedDuringDestroy && bootedDuringDestroy !== handle) {
        await bootedDuringDestroy.vm.stop("destroy").catch(() => {});
        await bootedDuringDestroy.backing?.close().catch(() => {});
      }
    }
    if (handle) {
      await handle.vm.stop("destroy").catch(() => {});
      if (handle.backing) {
        await handle.backing.close().catch(() => {});
      }
    }

    if (existingCellId && this.env.WORKSPACE_DISK) {
      await deleteR2Prefix(this.env.WORKSPACE_DISK, cladefsCellPrefix(existingCellId)).catch(
        (err) => {
          console.warn(
            "[dockyard7-vm] Failed to delete CladeFS cell objects on destroy:",
            err instanceof Error ? err.message : String(err),
          );
        },
      );
    }

    const tables = ["block_cache", "block_meta", "cladefs_part_cache", "d7_linux_vm_meta"];
    for (const table of tables) {
      try {
        this.ctx.storage.sql.exec(`DROP TABLE IF EXISTS ${table}`);
      } catch {
        // Ignore missing tables.
      }
    }
  }
}
