import { connect } from "cloudflare:sockets";
import { DurableObject } from "cloudflare:workers";
import {
  BaseDisk,
  CladefsCellStore,
  DoSqliteBlockDevice,
  KERNEL_MODULE,
  STATIC_PROGRAMS,
  SparseBase,
  SqliteSwapDevice,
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
  generateRandomCladefsCellId,
} from "./cell-id.ts";
import type { PiService, PiTurn } from "@t3tools/contracts/cloudPiProcess";
import { base64ToBytes } from "./base64.ts";
import { dataDiskTemplate } from "./data-disk-template.ts";
import { DATA_DISK_SIZE_BYTES, openDataDiskTemplate } from "./data-disk.ts";
import { authorizeGitHub, type GitHubTokenLookup } from "./git-auth.ts";
import { OutgoingTcp } from "./outgoing-tcp.ts";
import { createPiCommand } from "./pi-command.ts";
import { finishProgram, runCommand } from "./run-command.ts";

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
  /** In ms. Then the program is killed, with everything it started. */
  readonly timeout?: number;
  readonly input?: string | Uint8Array;
  /** Kills the program, with everything it started. */
  readonly signal?: AbortSignal;
  /** Asked when git contacts github.com while the command runs. The guest does not see the token. */
  readonly githubToken?: GitHubTokenLookup;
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

interface LinuxVmExports {
  readonly LinuxVmDO: DurableObjectNamespace<LinuxVmDO>;
}

const WORKSPACE_BASE_DIR = "/home/agent/workspace";
/** Where a thread's own machine has its project. */
const WORKTREES_BASE_DIR = "/home/agent/worktrees";
const VM_MEMORY_MIB = 48;
const SWAP_SIZE_BYTES = 512 * 1024 * 1024;
/** How much of the disk stays in SQLite, which is far faster than R2. An object may have 10 GB. */
const DISK_CACHE_BYTES = 4 * 1024 ** 3;
/**
 * And how much of what was read from R2, in MiB before compression. What git reads of a repository
 * with 42,000 files is some 400, and a fork has that of every project ready for its thread.
 */
const MAX_CACHED_PARTS = 2048;
const CLADEFS_L1_CACHE_BYTES = 4 * 1024 * 1024;
const MAX_WRITE_FILE_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_READ_BYTES = 1024 * 1024;
/** A running kernel never lets the object sleep, so a machine that nobody uses has to stop. */
const IDLE_STOP_MS = 10 * 60_000;
/** What commands left running, such as a server: every program but init, its exec daemon and this. */
const LIST_BACKGROUND_PROGRAMS = `for dir in /proc/[0-9]*; do
  pid=\${dir#/proc/}
  [ "$pid" = 1 ] || [ "$pid" = $$ ] && continue
  IFS= read -r -d "" program < "$dir/cmdline" 2>/dev/null || continue
  case "$program" in */kwexecd|kwexecd) ;; *) echo "$program" ;; esac
done`;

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
  if (![WORKSPACE_BASE_DIR, WORKTREES_BASE_DIR].some((dir) => normalized.startsWith(`${dir}/`))) {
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
  #destroying: Promise<void> | null = null;
  #forking: Promise<void> | null = null;
  #stopping: Promise<void> | null = null;
  #uses = 0;
  #idleTimer: ReturnType<typeof setTimeout> | undefined;
  #flushInFlight: Promise<void> | null = null;
  #flushAgain = false;
  readonly #piSignals = new Map<string, AbortSignal>();
  readonly #piTurns = new Map<number, PiTurn>();
  /** Of the commands that are running. They all belong to the owner of this machine. */
  readonly #githubTokens = new Set<GitHubTokenLookup>();
  readonly #outgoingTcp = new OutgoingTcp(connect);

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

  /** Written before the disk is, for afterwards every disk exists. */
  #resolveDataDiskTemplate() {
    const diskExists =
      this.ctx.storage.sql
        .exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'rk_blk_meta'")
        .toArray().length > 0;
    const template = dataDiskTemplate(this.#readMeta("data_disk_template"), diskExists);
    this.#writeMeta("data_disk_template", template);
    return template;
  }

  /** Keeps the machine running for as long as `run` takes, and a while longer. */
  async #use<T>(run: (handle: BootedVmHandle) => Promise<T>): Promise<T> {
    this.#uses += 1;
    clearTimeout(this.#idleTimer);
    try {
      return await run(await this.#ensureVm());
    } finally {
      this.#uses -= 1;
      if (this.#uses === 0) this.#stopWhenIdle();
    }
  }

  #stopWhenIdle(): void {
    clearTimeout(this.#idleTimer);
    this.#idleTimer = setTimeout(() => {
      const handle = this.#booted;
      if (!handle || this.#uses > 0) return;
      if (this.#flushInFlight) return this.#stopWhenIdle();
      this.#stopping = this.#stopIdle(handle)
        .catch((error) => console.warn("[dockyard7-vm] Could not stop an idle machine:", error))
        .finally(() => {
          this.#stopping = null;
          if (this.#booted && this.#uses === 0) this.#stopWhenIdle();
        });
      this.ctx.waitUntil(this.#stopping);
    }, IDLE_STOP_MS);
  }

  async #stopIdle(handle: BootedVmHandle): Promise<void> {
    const programs = await runCommand(handle.vm, "/bin/bash", ["-c", LIST_BACKGROUND_PROGRAMS], {
      timeout: 15_000,
    });
    if (programs.exitCode !== 0 || programs.stdout.trim()) return;
    await handle.vm.sync(10_000);
    await handle.dataDisk.flushBacking();
    if (this.#booted !== handle) return;
    this.#booted = null;
    this.#bootPromise = null;
    await handle.vm.stop("idle");
    await handle.backing?.close();
  }

  /**
   * The object's storage. Once the object was reset, as after a deployment, every use of it throws.
   * The guest would only see a broken disk and its commands hang, so the whole object ends instead.
   */
  #diskSql(): SqlStorageLike {
    const sql = this.ctx.storage.sql as unknown as SqlStorageLike;
    return {
      exec: (query, ...bindings) => {
        try {
          return sql.exec(query, ...bindings);
        } catch (error) {
          if (/Durable Object (was )?reset|code was updated/i.test(String(error))) {
            this.ctx.abort(String(error));
          }
          throw error;
        }
      },
    } as SqlStorageLike;
  }

  async #ensureVm(): Promise<BootedVmHandle> {
    await this.#destroying;
    await this.#stopping;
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
    const rawSql = this.#diskSql();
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
        partCache: createDoSqlitePartCache(rawSql, { maxParts: MAX_CACHED_PARTS }),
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

    const base = await openDataDiskTemplate(this.#resolveDataDiskTemplate());
    const toolsDisk = await createToolsDisk();
    if (this.#lifecycleEpoch !== epoch) {
      await backing?.close().catch(() => {});
      throw new Error("Linux VM was destroyed during boot.");
    }

    const dataDisk = new DoSqliteBlockDevice({
      sql: rawSql,
      diskId: "cloud-do-root",
      size: DATA_DISK_SIZE_BYTES,
      ...(backing ? { backing } : {}),
      base,
      deferBackingFlush: true,
      maxCacheBytes: DISK_CACHE_BYTES,
    });

    const vm: WorkerLinuxVmInstance = new WorkerLinuxVm({
      commands: { pi: createPiCommand(this.env.PI, () => vm, this.#piTurns) },
      kernel: KERNEL_MODULE,
      staticPrograms: STATIC_PROGRAMS,
      disks: [dataDisk, toolsDisk],
      swap: new SqliteSwapDevice({ sql: rawSql, size: SWAP_SIZE_BYTES }),
      git: { authorize: (url) => authorizeGitHub(url, this.#githubTokens) },
      memoryMiB: VM_MEMORY_MIB,
      memoryFallbackMiB: [40, 32],
      net: { connect: this.#outgoingTcp.connect },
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

  runPi(cwd: string, turn: PiTurn): Promise<LinuxVmExecResult> {
    return this.#use(({ vm }) => this.#runPi(vm, cwd, turn));
  }

  async #runPi(vm: WorkerLinuxVmInstance, cwd: string, turn: PiTurn): Promise<LinuxVmExecResult> {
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
      return await finishProgram(child);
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
    const { piRunId, githubToken, signal, ...options } = opts ?? {};
    const piSignal = piRunId ? this.#piSignals.get(piRunId) : undefined;
    if (piRunId && !piSignal) throw new Error("Pi process exited");
    const signals = [signal, piSignal].filter((s) => s !== undefined);
    if (githubToken) this.#githubTokens.add(githubToken);
    try {
      return await this.#use(({ vm }) =>
        this.#outgoingTcp.explainRefusals(() =>
          runCommand(vm, cmd, args, {
            ...options,
            ...(signals.length > 0 ? { signal: AbortSignal.any(signals) } : {}),
          }),
        ),
      );
    } finally {
      if (githubToken) this.#githubTokens.delete(githubToken);
      this.#scheduleBackgroundFlush();
    }
  }

  async writeFile(path: string, contentBase64: string): Promise<void> {
    const absPath = normalizeWorkspacePath(path);
    const bytes = base64ToBytes(contentBase64);
    if (bytes.byteLength > MAX_WRITE_FILE_BYTES) {
      throw new Error(`File exceeds maximum size of ${MAX_WRITE_FILE_BYTES} bytes.`);
    }
    const parentDir = absPath.slice(0, absPath.lastIndexOf("/")) || WORKSPACE_BASE_DIR;
    const res = await this.#use(async ({ vm }) => {
      const written = await vm.exec(
        "/bin/bash",
        ["-c", 'mkdir -p "$1" && cat > "$2"', "--", parentDir, absPath],
        { input: bytes, timeout: 30_000 },
      );
      // Commit ext4 dirty pages into DO SQLite synchronously before acknowledging writeFile.
      await vm.sync(3_000).catch(() => {});
      return written;
    });
    if ((res.exitCode ?? 1) !== 0) {
      throw new Error(
        res.stderr.trim() || `Failed to write ${absPath} (exit ${res.exitCode ?? 1})`,
      );
    }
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
    const res = await this.#use(({ vm }) =>
      vm.exec(
        "/bin/bash",
        [
          "-c",
          'if [ -d "$1" ]; then exit 21; fi; if [ ! -e "$1" ]; then exit 2; fi; if [ ! -f "$1" ]; then exit 22; fi; size=$(wc -c < "$1" | tr -d "[:space:]"); printf "%s\\n" "$size"; head -c "$2" "$1" | base64',
          "--",
          absPath,
          String(maxBytes),
        ],
        { timeout: 15_000 },
      ),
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

  /**
   * Gives this machine, which has no disk yet, a fork of the disk of the machine named `parent`.
   * False if it has to start with a blank one, because disks are not in CladeFS here.
   */
  async forkFrom(parent: string): Promise<boolean> {
    await this.#destroying;
    if (!this.env.WORKSPACE_DISK || !this.env.CLADEFS_MASTER_KEY?.trim()) return false;
    this.#forking ??= this.#forkFrom(parent, this.#lifecycleEpoch).finally(() => {
      this.#forking = null;
    });
    await this.#forking;
    return true;
  }

  async #forkFrom(parent: string, epoch: number): Promise<void> {
    if (this.#readMeta("cladefs_cell_id")) return;
    const cellId = generateRandomCladefsCellId();
    // First, for a reset can cut this off after the fork exists. `#destroy` removes those too.
    this.#writeMeta("cladefs_fork_cell_ids", [...this.#readForkCellIds(), cellId].join(" "));
    const machines = (this.ctx.exports as unknown as LinuxVmExports).LinuxVmDO;
    await machines.getByName(parent).forkDisk(cellId);
    if (this.#lifecycleEpoch !== epoch) {
      await deleteR2Prefix(this.env.WORKSPACE_DISK!, cladefsCellPrefix(cellId));
      throw new Error("Linux VM was destroyed while its disk was forked.");
    }
    this.#writeMeta("cladefs_cell_id", cellId);
  }

  #readForkCellIds(): string[] {
    return this.#readMeta("cladefs_fork_cell_ids")?.split(" ") ?? [];
  }

  /** Forks the disk, with all files as they are now, to the new CladeFS cell `cellId`. */
  async forkDisk(cellId: string): Promise<void> {
    await this.#use(async ({ vm, dataDisk, backing }) => {
      if (!backing) throw new Error("A disk that is not in CladeFS cannot be forked.");
      await vm.sync(10_000);
      await dataDisk.cut(async () => {
        const version = await backing.makeVersion();
        await backing.forkVersion(version.id, cellId);
      });
    });
  }

  async destroy(): Promise<void> {
    this.#destroying ??= this.#destroy().finally(() => {
      this.#destroying = null;
    });
    await this.#destroying;
  }

  async #destroy(): Promise<void> {
    // Fence any concurrent boot or background flush before tearing down storage or R2 state.
    this.#lifecycleEpoch += 1;
    this.#flushAgain = false;
    clearTimeout(this.#idleTimer);
    await this.#stopping;

    const existingCellId = this.#booted?.cellId ?? this.#readMeta("cladefs_cell_id");
    const cellIds = new Set(this.#readForkCellIds());
    if (existingCellId) cellIds.add(existingCellId);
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

    for (const cellId of this.env.WORKSPACE_DISK ? cellIds : []) {
      await deleteR2Prefix(this.env.WORKSPACE_DISK!, cladefsCellPrefix(cellId)).catch((err) => {
        console.warn(
          "[dockyard7-vm] Failed to delete CladeFS cell objects on destroy:",
          err instanceof Error ? err.message : String(err),
        );
      });
    }

    // With the disk, its swap and its identity. The next machine here starts with a blank disk.
    await this.ctx.storage.deleteAll();
  }
}
