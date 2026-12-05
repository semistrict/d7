import * as UnkernelWeb from "unkernel-web";
import {
  autoMemoryMiB,
  bundledBoot,
  checkSupport,
  createKernel,
  wispBackend,
  type CreateKernelOptions,
  type KernelInstance,
} from "unkernel-web";
import {
  CladefsBlockDevice,
  createHttpCladefsTransport,
  fetchSystemSnapshotManifest,
  loadSystemSnapshotBytes,
  type CladefsSyncStats,
  type CladefsSystemSnapshotManifest,
} from "../lib/cladefsBlockDevice";
import {
  openGuestWebSocket,
  type GuestSocketLike,
  type GuestWebSocketHandle,
} from "../lib/guestWebSocketClient";
import { createDockyardHostCommands, type BrokerTokenSnapshot } from "../lib/unkernelHostCommands";

export interface BootWorkerRequest {
  readonly type: "boot";
  readonly origin: string;
  readonly threadId: string;
  readonly cellId: string;
  readonly rootfsCellId: string;
  readonly warmSnapshotId?: string | null;
  readonly workspaceDir: string;
  readonly repoFullName: string | null;
  readonly defaultBranch: string;
  readonly kernelUrl: string;
  readonly wispUrl: string;
}

export interface RpcCallWorkerRequest {
  readonly type: "rpc.call";
  readonly callId: string;
  readonly method: string;
  readonly params: Record<string, unknown>;
}

export interface WsOpenWorkerRequest {
  readonly type: "ws.open";
  readonly tunnelId: string;
  readonly port: number;
  readonly path: string;
  readonly headers: Record<string, string>;
}

export interface WsMsgWorkerRequest {
  readonly type: "ws.msg";
  readonly tunnelId: string;
  readonly kind: "text" | "bin";
  readonly data: string;
}

export interface WsCloseWorkerRequest {
  readonly type: "ws.close";
  readonly tunnelId: string;
  readonly code?: number;
  readonly reason?: string;
}

export interface FlushWorkerRequest {
  readonly type: "flush";
  readonly reqId?: string;
}

export interface ServerReadyWorkerRequest {
  readonly type: "server.ready";
}

export interface StopWorkerRequest {
  readonly type: "stop";
}

export type UnkernelWorkerRequest =
  | BootWorkerRequest
  | RpcCallWorkerRequest
  | WsOpenWorkerRequest
  | WsMsgWorkerRequest
  | WsCloseWorkerRequest
  | FlushWorkerRequest
  | ServerReadyWorkerRequest
  | StopWorkerRequest;

export type UnkernelWorkerStage =
  | "loading-kernel"
  | "restoring-snapshot"
  | "init-disk"
  | "booting-linux"
  | "starting-init"
  | "configuring-git"
  | "cloning-repo"
  | "starting-server"
  | "ready"
  | "unsupported"
  | "disk-error"
  | "boot-error";

export type BrowserUnkernelBootMode = "warm-snapshot" | "cold-boot";
export type BrowserUnkernelColdBootReason =
  | "existing-disk"
  | "low-memory"
  | "no-snapshot"
  | "restore-failed";

export type UnkernelWorkerResponse =
  | {
      readonly type: "status";
      readonly phase: "booting" | "ready" | "error" | "unsupported";
      readonly stage: UnkernelWorkerStage;
      readonly info?: string;
      readonly cellId?: string;
      readonly workspaceDir?: string;
      readonly warmDaemonToken?: string;
      readonly bootMode?: BrowserUnkernelBootMode;
      readonly coldBootReason?: BrowserUnkernelColdBootReason;
      readonly progressPct?: number;
      readonly snapshotDownloading?: boolean;
      readonly repoFullName?: string | null;
    }
  | {
      readonly type: "sync";
      readonly stats: CladefsSyncStats;
    }
  | {
      readonly type: "rpc.result";
      readonly callId: string;
      readonly ok: true;
      readonly result: unknown;
    }
  | {
      readonly type: "rpc.result";
      readonly callId: string;
      readonly ok: false;
      readonly error: string;
    }
  | {
      readonly type: "ws.opened";
      readonly tunnelId: string;
    }
  | {
      readonly type: "ws.msg";
      readonly tunnelId: string;
      readonly kind: "text" | "bin";
      readonly data: string;
    }
  | {
      readonly type: "ws.close";
      readonly tunnelId: string;
      readonly code: number;
      readonly reason: string;
    }
  | {
      readonly type: "ws.error";
      readonly tunnelId: string;
      readonly error: string;
    }
  | {
      readonly type: "flushed";
      readonly reqId?: string;
      readonly ok: boolean;
      readonly error?: string;
    };

interface KernelSubprocessHandle {
  readonly pid: number;
  readonly stdin: WritableStream<Uint8Array | string>;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  close(): Promise<void>;
  readonly ended: Promise<
    | { readonly type: "exit"; readonly code: number }
    | { readonly type: "signal"; readonly signal: number; readonly coreDumped: boolean }
    | { readonly type: "closed" }
    | { readonly type: "lost" }
  >;
}

interface FullKernelInstance extends KernelInstance {
  spawn(
    file: string,
    args: readonly string[] | undefined,
    opts: {
      readonly pty: false;
      readonly cwd?: string;
      readonly env?: Record<string, string>;
      readonly user?: string | number;
    },
  ): Promise<KernelSubprocessHandle>;
  connect(port: number): Promise<GuestSocketLike>;
  fetch(input: string | Request, init?: RequestInit): Promise<Response>;
}

let kernel: FullKernelInstance | null = null;
let rootfsDisk: CladefsBlockDevice | null = null;
let dataDisk: CladefsBlockDevice | null = null;
let activeOrigin = "";
let activeThreadId = "";
let activeWorkspaceDir = "/workspace/scratch";
let activeRepoFullName: string | null = null;
let cachedBrokerToken: BrokerTokenSnapshot | null = null;
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let pendingGitHydration: {
  readonly repoFullName: string;
  readonly workspaceDir: string;
  readonly branch: string;
} | null = null;
const wsTunnels = new Map<string, GuestWebSocketHandle>();

function post(msg: UnkernelWorkerResponse): void {
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- DedicatedWorkerGlobalScope.postMessage takes no targetOrigin
  self.postMessage(msg);
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.byteLength; i += chunk) {
    const slice = bytes.subarray(i, Math.min(i + chunk, bytes.byteLength));
    for (let j = 0; j < slice.byteLength; j++) {
      binary += String.fromCharCode(slice[j]!);
    }
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  if (!b64) return new Uint8Array(0);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

async function fetchBrokerToken(): Promise<BrokerTokenSnapshot> {
  if (cachedBrokerToken && cachedBrokerToken.expiresAt - Date.now() > 120_000) {
    return cachedBrokerToken;
  }
  const res = await fetch(`${activeOrigin}/api/dockyard/unkernel/broker-token`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      threadId: activeThreadId,
      repoFullName: activeRepoFullName,
    }),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => `HTTP ${res.status}`);
    throw new Error(`Failed to mint Dockyard broker token (${res.status}): ${text}`);
  }
  const data = (await res.json()) as BrokerTokenSnapshot;
  cachedBrokerToken = data;
  return data;
}

function scheduleCladefsFlush(): void {
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
  }
  flushTimer = setTimeout(() => {
    flushTimer = null;
    void syncAndFlushDisk().catch(() => {});
  }, 1_500);
}

async function syncAndFlushDisk(): Promise<void> {
  if (!kernel || !dataDisk) return;
  await kernel.requestSync().catch(() => {});
  await dataDisk.flush();
}

function closeAllWsTunnels(reason = "vm stopped"): void {
  for (const [, handle] of wsTunnels) {
    try {
      handle.close(1001, reason);
    } catch {
      // ignore
    }
  }
  wsTunnels.clear();
}

const DEFAULT_PATH = "/run/kw/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

async function execShell(
  command: string,
  options?: {
    readonly cwd?: string;
    readonly timeoutMs?: number;
    readonly input?: Uint8Array | string;
    readonly env?: Record<string, string>;
  },
): Promise<{ readonly stdout: string; readonly stderr: string; readonly exitCode: number }> {
  if (!kernel) {
    throw new Error("Browser unkernel VM is not running.");
  }
  const cwd = options?.cwd || activeWorkspaceDir;
  const timeoutMs = options?.timeoutMs ?? 120_000;
  const fullCmd = `mkdir -p ${shellQuote(cwd)} && cd ${shellQuote(cwd)} && ${command}`;
  const res = await kernel.exec("/bin/bash", ["-lc", fullCmd], {
    user: "root",
    timeout: timeoutMs,
    signal: AbortSignal.timeout(timeoutMs),
    ...(options?.input !== undefined ? { input: options.input } : {}),
    env: {
      HOME: "/root",
      PATH: DEFAULT_PATH,
      LANG: "C.UTF-8",
      ...(activeRepoFullName ? { DOCKYARD_REPO: activeRepoFullName } : {}),
      ...options?.env,
    },
  });
  return {
    stdout: res.stdout,
    stderr: res.stderr,
    exitCode: res.exitCode ?? (res.signal ? 128 + res.signal : 1),
  };
}

async function handleRpcCall(method: string, params: Record<string, unknown>): Promise<unknown> {
  if (!kernel) {
    throw new Error("Browser unkernel VM is not booted.");
  }

  if (method === "exec") {
    const argv = Array.isArray(params.argv) ? params.argv.map(String) : [];
    if (argv.length === 0) {
      throw new Error("exec requires non-empty argv.");
    }
    const cwd = typeof params.cwd === "string" && params.cwd ? params.cwd : "/workspace";
    const env =
      params.env && typeof params.env === "object"
        ? (params.env as Record<string, string>)
        : undefined;
    const timeoutMs =
      typeof params.timeoutMs === "number" && params.timeoutMs > 0 ? params.timeoutMs : 120_000;
    const res = await kernel.exec(argv[0]!, argv.slice(1), {
      cwd,
      user: "root",
      timeout: timeoutMs,
      signal: AbortSignal.timeout(timeoutMs),
      env: {
        HOME: "/root",
        PATH: DEFAULT_PATH,
        LANG: "C.UTF-8",
        ...env,
      },
    });
    scheduleCladefsFlush();
    return {
      stdout: res.stdout,
      stderr: res.stderr,
      exitCode: res.exitCode ?? (res.signal ? 128 + res.signal : 1),
    };
  }

  if (method === "writeFile") {
    const targetPath = String(params.path ?? "");
    if (!targetPath) throw new Error("writeFile requires path.");
    const data = base64ToBytes(String(params.dataBase64 ?? ""));
    const parent = targetPath.slice(0, targetPath.lastIndexOf("/")) || "/";
    const res = await kernel.exec(
      "/bin/bash",
      ["-c", `mkdir -p ${shellQuote(parent)} && cat > ${shellQuote(targetPath)}`],
      {
        cwd: "/",
        user: "root",
        input: data,
        timeout: 30_000,
        signal: AbortSignal.timeout(30_000),
      },
    );
    if ((res.exitCode ?? 1) !== 0) {
      throw new Error(res.stderr.trim() || `writeFile failed for ${targetPath}`);
    }
    scheduleCladefsFlush();
    return { ok: true };
  }

  if (method === "removeFile") {
    const targetPath = String(params.path ?? "");
    if (!targetPath) throw new Error("removeFile requires path.");
    const recursive = params.recursive === true;
    const force = params.force !== false;
    const flags = `${recursive ? "r" : ""}${force ? "f" : ""}`;
    const args = flags ? [`-${flags}`, "--", targetPath] : ["--", targetPath];
    const res = await kernel.exec("/bin/rm", args, {
      cwd: "/",
      user: "root",
      timeout: 15_000,
      signal: AbortSignal.timeout(15_000),
    });
    if ((res.exitCode ?? 1) !== 0 && !force) {
      throw new Error(res.stderr.trim() || `removeFile failed for ${targetPath}`);
    }
    scheduleCladefsFlush();
    return { ok: true };
  }

  if (method === "mkdir") {
    const targetPath = String(params.path ?? "");
    if (!targetPath) throw new Error("mkdir requires path.");
    const res = await kernel.exec("/bin/mkdir", ["-p", targetPath], {
      cwd: "/",
      user: "root",
      timeout: 15_000,
      signal: AbortSignal.timeout(15_000),
    });
    if ((res.exitCode ?? 1) !== 0) {
      throw new Error(res.stderr.trim() || `mkdir failed for ${targetPath}`);
    }
    scheduleCladefsFlush();
    return { ok: true };
  }

  if (method === "daemon.start") {
    const args = Array.isArray(params.args) ? params.args.map(String) : [];
    if (args.length === 0) throw new Error("daemon.start requires args.");
    const cwd = typeof params.cwd === "string" && params.cwd ? params.cwd : "/workspace";
    const env =
      params.env && typeof params.env === "object" ? (params.env as Record<string, string>) : {};
    const cmdLine = args.map(shellQuote).join(" ");
    // Launch detached with closed stdio so `kernel.exec` returns immediately while `t3 serve` runs.
    // Use a PID file instead of `pgrep -f` so the `/bin/bash -c` command line never matches itself.
    const script = [
      `mkdir -p ${shellQuote(cwd)} /var/lib/dockyard/t3/userdata`,
      `if [ -f /tmp/t3-server.pid ] && kill -0 "$(cat /tmp/t3-server.pid 2>/dev/null)" 2>/dev/null; then exit 0; fi`,
      `rm -f /var/lib/dockyard/t3/userdata/server-owner.sqlite /var/lib/dockyard/t3/userdata/server-owner.sqlite-wal /var/lib/dockyard/t3/userdata/server-owner.sqlite-shm`,
      `setsid ${cmdLine} >/tmp/t3-server.log 2>&1 </dev/null &`,
      `echo $! > /tmp/t3-server.pid`,
    ].join("\n");
    const res = await kernel.exec("/bin/bash", ["-c", script], {
      cwd,
      user: "root",
      timeout: 15_000,
      signal: AbortSignal.timeout(15_000),
      env: {
        HOME: "/root",
        PATH: DEFAULT_PATH,
        LANG: "C.UTF-8",
        ...env,
      },
    });
    if ((res.exitCode ?? 1) !== 0) {
      throw new Error(res.stderr.trim() || `daemon.start failed (${res.exitCode})`);
    }
    scheduleCladefsFlush();
    return { ok: true };
  }

  if (method === "http") {
    const port = Number(params.port ?? 3773);
    const httpMethod = String(params.method ?? "GET").toUpperCase();
    const rawPath = String(params.path ?? "/");
    const path = rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
    const headers =
      params.headers && typeof params.headers === "object"
        ? (params.headers as Record<string, string>)
        : {};
    const bodyBase64 = typeof params.bodyBase64 === "string" ? params.bodyBase64 : null;
    const reqHeaders = new Headers();
    for (const [k, v] of Object.entries(headers)) {
      const lower = k.toLowerCase();
      if (lower === "host" || lower === "content-length" || lower === "connection") continue;
      reqHeaders.set(k, v);
    }
    let bodyInit: ArrayBuffer | undefined;
    if (bodyBase64 && httpMethod !== "GET" && httpMethod !== "HEAD") {
      const raw = base64ToBytes(bodyBase64);
      bodyInit = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength) as ArrayBuffer;
    }
    const res = await kernel.fetch(`http://127.0.0.1:${port}${path}`, {
      method: httpMethod,
      headers: reqHeaders,
      ...(bodyInit !== undefined ? { body: bodyInit } : {}),
    });
    const outHeaders: Record<string, string> = {};
    res.headers.forEach((v, k) => {
      outHeaders[k] = v;
    });
    const outBytes = new Uint8Array(await res.arrayBuffer());
    return {
      status: res.status,
      headers: outHeaders,
      bodyBase64: bytesToBase64(outBytes),
    };
  }

  throw new Error(`Unsupported browser unkernel RPC method: ${method}`);
}

async function handleWsOpen(req: WsOpenWorkerRequest): Promise<void> {
  if (!kernel) {
    post({ type: "ws.error", tunnelId: req.tunnelId, error: "vm_not_booted" });
    return;
  }
  try {
    const socket = await kernel.connect(req.port);
    const handle = openGuestWebSocket({
      socket,
      host: `127.0.0.1:${req.port}`,
      path: req.path,
      headers: req.headers,
      callbacks: {
        onOpen: () => {
          post({ type: "ws.opened", tunnelId: req.tunnelId });
        },
        onMessage: (data) => {
          if (typeof data === "string") {
            post({ type: "ws.msg", tunnelId: req.tunnelId, kind: "text", data });
          } else {
            post({
              type: "ws.msg",
              tunnelId: req.tunnelId,
              kind: "bin",
              data: bytesToBase64(data),
            });
          }
        },
        onClose: (code, reason) => {
          wsTunnels.delete(req.tunnelId);
          post({ type: "ws.close", tunnelId: req.tunnelId, code, reason });
        },
        onError: (err) => {
          post({ type: "ws.error", tunnelId: req.tunnelId, error: err.message });
        },
      },
    });
    wsTunnels.set(req.tunnelId, handle);
  } catch (err) {
    post({
      type: "ws.error",
      tunnelId: req.tunnelId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

async function hydrateGitMetadataInBackground(
  repoFullName: string,
  workspaceDir: string,
  branch: string,
): Promise<void> {
  const k = kernel;
  if (!k) return;
  try {
    const cloneUrl = `https://github.com/${repoFullName}.git`;
    await execShell(
      `if [ ! -d .git ]; then ` +
        `git init -q -b ${shellQuote(branch)} && ` +
        `git remote add origin ${shellQuote(cloneUrl)} 2>/dev/null || true && ` +
        `git fetch --depth 1 origin ${shellQuote(branch)} >/dev/null 2>&1 && ` +
        `git read-tree FETCH_HEAD >/dev/null 2>&1 && ` +
        `git update-ref HEAD FETCH_HEAD >/dev/null 2>&1 || true; fi`,
      { cwd: workspaceDir, timeoutMs: 180_000 },
    );
    if (kernel === k) {
      scheduleCladefsFlush();
    }
  } catch {
    // Non-fatal: working tree files are already present via tarball bootstrap.
  }
}

async function bootVm(req: BootWorkerRequest): Promise<void> {
  const support = await checkSupport();
  if (!support.ok) {
    post({
      type: "status",
      phase: "unsupported",
      stage: "unsupported",
      ...(support.problems.length > 0 ? { info: support.problems.join("; ") } : {}),
    });
    return;
  }

  closeAllWsTunnels("rebooting");
  if (kernel) {
    await syncAndFlushDisk().catch(() => {});
    await kernel.stop().catch(() => {});
    kernel = null;
  }
  if (dataDisk) {
    dataDisk.close();
    dataDisk = null;
  }
  if (rootfsDisk) {
    rootfsDisk.close();
    rootfsDisk = null;
  }

  activeOrigin = req.origin;
  activeThreadId = req.threadId;
  activeWorkspaceDir = req.workspaceDir || "/workspace/scratch";
  activeRepoFullName = req.repoFullName;
  cachedBrokerToken = null;

  post({ type: "status", phase: "booting", stage: "loading-kernel" });

  const repoBaseCellId = req.repoFullName
    ? `repo-base:${req.repoFullName.replace(/[^a-zA-Z0-9._-]/g, "_")}:${(req.defaultBranch || "main").replace(/[^a-zA-Z0-9._-]/g, "_")}`.slice(
        0,
        120,
      )
    : null;

  const transport = createHttpCladefsTransport(req.origin);
  const [wasmModule, openedRootfs, openedData, warmSnapshotManifest] = await Promise.all([
    fetch(req.kernelUrl, { credentials: "same-origin" }).then(async (res) => {
      if (!res.ok) throw new Error(`Failed to fetch kernel.wasm (HTTP ${res.status})`);
      return typeof WebAssembly.compileStreaming === "function"
        ? WebAssembly.compileStreaming(res)
        : WebAssembly.compile(await res.arrayBuffer());
    }),
    CladefsBlockDevice.openReadOnly({
      origin: req.origin,
      systemCellId: req.rootfsCellId,
    }),
    CladefsBlockDevice.open({
      transport,
      cellId: req.cellId,
      // When a warm VM snapshot is configured, keep brand-new cells empty so they restore in <1s
      // instead of pre-forking repoBaseCellId (which forces a ~40s cold t3-server boot).
      parentCellId: req.warmSnapshotId ? null : repoBaseCellId,
      onSyncState: (stats) => post({ type: "sync", stats }),
    }),
    req.warmSnapshotId
      ? fetchSystemSnapshotManifest({
          origin: req.origin,
          snapshotId: req.warmSnapshotId,
        }).catch(() => null)
      : Promise.resolve<CladefsSystemSnapshotManifest | null>(null),
  ]);

  rootfsDisk = openedRootfs;
  dataDisk = openedData;

  const hostCommands = createDockyardHostCommands({
    getBrokerToken: fetchBrokerToken,
    getDefaultRepo: () => activeRepoFullName,
  });

  const onDiskError = (_idx: number, err: unknown) => {
    post({
      type: "status",
      phase: "error",
      stage: "disk-error",
      info: err instanceof Error ? err.message : String(err),
    });
  };

  let restoredWarmDaemonToken: string | undefined;
  let bootMode: BrowserUnkernelBootMode = "cold-boot";
  let coldBootReason: BrowserUnkernelColdBootReason | undefined;
  const availableMemMiB = autoMemoryMiB().mib;
  if (!dataDisk.isEmpty) {
    coldBootReason = "existing-disk";
  } else if (!warmSnapshotManifest || warmSnapshotManifest.rootfsCellId !== req.rootfsCellId) {
    coldBootReason = "no-snapshot";
  } else if (availableMemMiB < warmSnapshotManifest.memoryMiB) {
    coldBootReason = "low-memory";
  }
  const canTryWarmRestore = coldBootReason === undefined && warmSnapshotManifest !== null;

  if (canTryWarmRestore && warmSnapshotManifest) {
    try {
      post({
        type: "status",
        phase: "booting",
        stage: "restoring-snapshot",
        bootMode: "warm-snapshot",
        progressPct: 0,
        repoFullName: activeRepoFullName,
      });
      const [, rawSnapBytes] = await Promise.all([
        dataDisk.seedFromSystemCell({
          origin: req.origin,
          systemCellId: warmSnapshotManifest.dataCellId,
          snapshotIdentity: warmSnapshotManifest.dataDiskIdentity,
          snapshotGen: warmSnapshotManifest.dataDiskGen,
        }),
        loadSystemSnapshotBytes({
          origin: req.origin,
          manifest: warmSnapshotManifest,
          onProgress: ({ done, total, downloadedCount, downloadedBytes }) => {
            const pct = Math.round((done / Math.max(1, total)) * 100);
            const isDownloading = downloadedCount > 0;
            const mb = (downloadedBytes / 1_048_576).toFixed(1);
            post({
              type: "status",
              phase: "booting",
              stage: "restoring-snapshot",
              bootMode: "warm-snapshot",
              progressPct: pct,
              snapshotDownloading: isDownloading,
              repoFullName: activeRepoFullName,
              info: isDownloading
                ? `Downloading warm VM snapshot (${pct}% · ${mb} MB). Cached in your browser for future threads.`
                : `Restoring cached VM snapshot from browser storage (${pct}%)…`,
            });
          },
        }),
      ]);
      post({
        type: "status",
        phase: "booting",
        stage: "restoring-snapshot",
        bootMode: "warm-snapshot",
        progressPct: 100,
        snapshotDownloading: false,
        repoFullName: activeRepoFullName,
        info: "Resuming pre-warmed Linux + t3-server memory snapshot…",
      });
      const decodeSnapshotFn = (
        UnkernelWeb as unknown as { readonly decodeSnapshot?: (bytes: Uint8Array) => unknown }
      ).decodeSnapshot;
      if (typeof decodeSnapshotFn !== "function") {
        throw new Error("unkernel-web build does not export decodeSnapshot");
      }
      const decodedSnapshot = decodeSnapshotFn(rawSnapBytes);
      const restoreOpts = {
        worker: false as const,
        kernel: wasmModule,
        distro: rootfsDisk,
        disks: [dataDisk],
        net: wispBackend(req.wispUrl),
        commands: hostCommands,
        vsock: true,
        jit: true,
        cpus: warmSnapshotManifest.cpus,
        restore: decodedSnapshot,
        onDiskError,
      } as CreateKernelOptions;
      kernel = (await createKernel(restoreOpts)) as FullKernelInstance;
      const healthRes = await kernel
        .fetch("http://127.0.0.1:3773/.well-known/t3/environment", {
          signal: AbortSignal.timeout(5_000),
        })
        .catch(() => null);
      if (healthRes?.ok) {
        restoredWarmDaemonToken = warmSnapshotManifest.daemonToken;
        bootMode = "warm-snapshot";
      } else {
        coldBootReason = "restore-failed";
      }
    } catch (err) {
      console.warn(
        "[browser-unkernel] warm snapshot restore failed; falling back to cold boot:",
        err,
      );
      coldBootReason = "restore-failed";
      if (kernel) {
        await kernel.stop().catch(() => {});
        kernel = null;
      }
      dataDisk.close();
      dataDisk = await CladefsBlockDevice.open({
        transport,
        cellId: req.cellId,
        parentCellId: repoBaseCellId,
        onSyncState: (stats) => post({ type: "sync", stats }),
      });
    }
  }

  if (!kernel) {
    bootMode = "cold-boot";
    // Seed empty per-thread cladefs data cells from the bundled ext4 `kwdata` template.
    if (dataDisk.isEmpty) {
      const bundled = bundledBoot(wasmModule);
      if (bundled.datadisk) {
        post({
          type: "status",
          phase: "booting",
          stage: "init-disk",
          bootMode,
          ...(coldBootReason ? { coldBootReason } : {}),
          repoFullName: activeRepoFullName,
        });
        await dataDisk.seedFromKwsparse(bundled.datadisk);
      }
    }

    post({
      type: "status",
      phase: "booting",
      stage: "booting-linux",
      bootMode,
      ...(coldBootReason ? { coldBootReason } : {}),
      repoFullName: activeRepoFullName,
    });

    kernel = (await createKernel({
      worker: false,
      kernel: wasmModule,
      distro: rootfsDisk,
      disks: [dataDisk],
      net: wispBackend(req.wispUrl),
      commands: hostCommands,
      vsock: true,
      jit: true,
      cpus: 1,
      memoryMiB: Math.min(availableMemMiB, 1536),
      onProgress: (p) => {
        if (p.stage === "start") {
          post({
            type: "status",
            phase: "booting",
            stage: "starting-init",
            bootMode,
            ...(coldBootReason ? { coldBootReason } : {}),
            repoFullName: activeRepoFullName,
          });
        }
      },
      onDiskError,
    })) as FullKernelInstance;
  }

  // Configure zero-secret git credential helper + workspace directory inside the guest.
  post({ type: "status", phase: "booting", stage: "configuring-git" });
  await execShell(
    `mkdir -p ${shellQuote(activeWorkspaceDir)} /var/lib/dockyard/t3/userdata /etc && ` +
      `cat > /etc/gitconfig <<'EOF'\n` +
      `[user]\n` +
      `\tname = Dockyard 7\n` +
      `\temail = dockyard7@users.noreply.d7.semistrict.com\n` +
      `[safe]\n` +
      `\tdirectory = *\n` +
      `[credential]\n` +
      `\thelper = !git-credential-dockyard\n` +
      `\tuseHttpPath = true\n` +
      `EOF\n`,
    { cwd: "/" },
  );

  // Fast repo bootstrap on first boot: stream GitHub tarball through native browser
  // DecompressionStream("gzip") straight into `tar -xf -` (zero Wasm gunzip CPU bottleneck).
  let needsBackgroundGit = false;
  let freshlyUnpackedRepo = false;
  if (activeRepoFullName) {
    const hasFiles = await execShell(
      `[ -n "$(ls -A -- ${shellQuote(activeWorkspaceDir)} 2>/dev/null | head -n 1)" ]`,
      { cwd: "/" },
    );
    if (hasFiles.exitCode !== 0) {
      post({
        type: "status",
        phase: "booting",
        stage: "cloning-repo",
        info: activeRepoFullName,
      });
      const tarballUrl = `${activeOrigin}/api/dockyard/unkernel/repo-tarball?threadId=${encodeURIComponent(req.threadId)}&ref=${encodeURIComponent(req.defaultBranch || "main")}`;
      let unpackedViaTarball = false;
      const unpackDir = "/workspace/.d7_unpack";
      try {
        const res = await fetch(tarballUrl, { credentials: "same-origin" });
        if (res.ok && res.body) {
          await execShell(
            `mkdir -p ${shellQuote(activeWorkspaceDir)} && rm -rf ${shellQuote(unpackDir)} && mkdir -p ${shellQuote(unpackDir)}`,
            { cwd: "/" },
          );
          const canNativeGunzip = typeof DecompressionStream === "function";
          const tarArgs = [
            canNativeGunzip ? "-xf" : "-xzf",
            "-",
            "-C",
            unpackDir,
            "--exclude=*/.repos/*",
          ];
          const proc = await kernel.spawn("/usr/bin/tar", tarArgs, {
            pty: false,
            cwd: "/",
            user: "root",
          });
          void proc.stdout.cancel().catch(() => {});
          void proc.stderr.cancel().catch(() => {});
          const stream = canNativeGunzip
            ? res.body.pipeThrough(new DecompressionStream("gzip"))
            : res.body;
          let extractedBytes = 0;
          let lastProgressAt = 0;
          const progressStream = stream.pipeThrough(
            new TransformStream<Uint8Array, Uint8Array>({
              transform(chunk, controller) {
                extractedBytes += chunk.byteLength;
                const now = Date.now();
                if (now - lastProgressAt >= 400) {
                  lastProgressAt = now;
                  const mb = (extractedBytes / 1_048_576).toFixed(1);
                  post({
                    type: "status",
                    phase: "booting",
                    stage: "cloning-repo",
                    bootMode,
                    ...(coldBootReason ? { coldBootReason } : {}),
                    repoFullName: activeRepoFullName,
                    info: `Extracting ${activeRepoFullName} into browser VM disk (${mb} MB unpacked)…`,
                  });
                }
                controller.enqueue(chunk);
              },
            }),
          );
          await progressStream.pipeTo(proc.stdin);
          const end = await proc.ended;
          if (end.type === "exit" && end.code === 0) {
            const moved = await execShell(
              `root=$(find ${shellQuote(unpackDir)} -mindepth 1 -maxdepth 1 -type d | head -n 1) && ` +
                `if [ -n "$root" ]; then ` +
                `for entry in "$root"/* "$root"/.[!.]* "$root"/..?*; do ` +
                `[ -e "$entry" ] || [ -L "$entry" ] || continue; ` +
                `mv "$entry" ${shellQuote(activeWorkspaceDir)}/; ` +
                `done; fi && ` +
                `rm -rf ${shellQuote(unpackDir)}`,
              { cwd: "/", timeoutMs: 60_000 },
            );
            unpackedViaTarball = moved.exitCode === 0;
          } else {
            await execShell(`rm -rf ${shellQuote(unpackDir)}`, { cwd: "/" }).catch(() => {});
          }
        }
      } catch {
        unpackedViaTarball = false;
        await execShell(`rm -rf ${shellQuote(unpackDir)}`, { cwd: "/" }).catch(() => {});
      }

      if (unpackedViaTarball) {
        needsBackgroundGit = true;
        freshlyUnpackedRepo = true;
      } else {
        const cloneUrl = `https://github.com/${activeRepoFullName}.git`;
        await execShell(
          `git clone --depth 1 --branch ${shellQuote(req.defaultBranch || "main")} ${shellQuote(cloneUrl)} ${shellQuote(activeWorkspaceDir)} || git clone --depth 1 ${shellQuote(cloneUrl)} ${shellQuote(activeWorkspaceDir)}`,
          { cwd: "/workspace", timeoutMs: 180_000 },
        );
      }
    } else {
      const hasGitDir = await execShell(`test -d ${shellQuote(`${activeWorkspaceDir}/.git`)}`, {
        cwd: "/",
      });
      needsBackgroundGit = hasGitDir.exitCode !== 0;
    }
  }

  post({
    type: "status",
    phase: "ready",
    stage: "starting-server",
    cellId: req.cellId,
    workspaceDir: activeWorkspaceDir,
    bootMode,
    ...(coldBootReason ? { coldBootReason } : {}),
    repoFullName: activeRepoFullName,
    ...(restoredWarmDaemonToken ? { warmDaemonToken: restoredWarmDaemonToken } : {}),
  });

  void syncAndFlushDisk()
    .then(async () => {
      // Seed the org-wide repo base cladefs cell once so future threads O(1)-fork in <100ms.
      if (freshlyUnpackedRepo && repoBaseCellId) {
        await transport
          .openCell({ cellId: repoBaseCellId, parentCellId: req.cellId })
          .catch(() => {});
      }
    })
    .catch(() => {});

  if (needsBackgroundGit && activeRepoFullName) {
    // Defer background `git fetch` until `t3-server` finishes booting so Node gets 100% of guest CPU.
    pendingGitHydration = {
      repoFullName: activeRepoFullName,
      workspaceDir: activeWorkspaceDir,
      branch: req.defaultBranch || "main",
    };
  } else {
    pendingGitHydration = null;
  }
}

self.addEventListener("message", (evt: MessageEvent<UnkernelWorkerRequest>) => {
  const msg = evt.data;
  if (!msg) return;

  if (msg.type === "boot") {
    void bootVm(msg).catch((err) => {
      post({
        type: "status",
        phase: "error",
        stage: "boot-error",
        info: err instanceof Error ? err.message : String(err),
      });
    });
    return;
  }

  if (msg.type === "rpc.call") {
    void handleRpcCall(msg.method, msg.params).then(
      (result) => {
        post({ type: "rpc.result", callId: msg.callId, ok: true, result });
      },
      (err) => {
        post({
          type: "rpc.result",
          callId: msg.callId,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      },
    );
    return;
  }

  if (msg.type === "ws.open") {
    void handleWsOpen(msg);
    return;
  }

  if (msg.type === "ws.msg") {
    const handle = wsTunnels.get(msg.tunnelId);
    if (!handle) return;
    if (msg.kind === "bin") {
      handle.sendBinary(base64ToBytes(msg.data));
    } else {
      handle.sendText(msg.data);
    }
    return;
  }

  if (msg.type === "ws.close") {
    const handle = wsTunnels.get(msg.tunnelId);
    if (handle) {
      wsTunnels.delete(msg.tunnelId);
      handle.close(msg.code ?? 1000, msg.reason ?? "");
    }
    return;
  }

  if (msg.type === "flush") {
    void syncAndFlushDisk().then(
      () => post({ type: "flushed", ...(msg.reqId ? { reqId: msg.reqId } : {}), ok: true }),
      (err) =>
        post({
          type: "flushed",
          ...(msg.reqId ? { reqId: msg.reqId } : {}),
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        }),
    );
    return;
  }

  if (msg.type === "server.ready") {
    const task = pendingGitHydration;
    pendingGitHydration = null;
    if (task) {
      void hydrateGitMetadataInBackground(task.repoFullName, task.workspaceDir, task.branch);
    }
    return;
  }

  if (msg.type === "stop") {
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    closeAllWsTunnels("stopped");
    void syncAndFlushDisk()
      .catch(() => {})
      .finally(() => {
        const k = kernel;
        kernel = null;
        if (dataDisk) {
          dataDisk.close();
          dataDisk = null;
        }
        if (rootfsDisk) {
          rootfsDisk.close();
          rootfsDisk = null;
        }
        if (k) {
          void k.stop().catch(() => {});
        }
      });
  }
});
