import { msg } from "gt-react";
import { useSyncExternalStore } from "react";
import { m } from "~/i18n/messages";
import type { CladefsSyncStats } from "./cladefsBlockDevice";
import type {
  BrowserUnkernelBootMode,
  BrowserUnkernelColdBootReason,
  UnkernelWorkerRequest,
  UnkernelWorkerResponse,
  UnkernelWorkerStage,
} from "../workers/unkernelSandbox.worker";

const DEFAULT_ROOTFS_CELL_ID = "dockyard-arm64-v1";
const DEFAULT_WARM_SNAPSHOT_ID = "dockyard-arm64-v1-warm-v1";

function formatWorkerStageDetail(stage: UnkernelWorkerStage, info?: string): string {
  switch (stage) {
    case "loading-kernel":
      return m(msg("Loading unkernel Wasm & cladefs disks…"));
    case "restoring-snapshot":
      return info || m(msg("Restoring warm VM snapshot…"));
    case "init-disk":
      return m(msg("Initializing ext4 cladefs disk…"));
    case "booting-linux":
      return m(msg("Booting Linux in browser…"));
    case "starting-init":
      return m(msg("Starting guest init…"));
    case "configuring-git":
      return m(msg("Configuring git & zero-secret gh…"));
    case "cloning-repo":
      if (info && info.includes(" ")) return info;
      return info
        ? m(msg("Unpacking repository into browser VM…")) + ` (${info})`
        : m(msg("Cloning repository into cladefs…"));
    case "starting-server":
      return m(msg("Starting t3-server inside browser VM…"));
    case "ready":
      return m(msg("Browser unkernel + cladefs ready"));
    case "unsupported":
      return info || m(msg("Browser lacks WebAssembly JSPI support required by unkernel."));
    case "disk-error":
      return info || m(msg("Cladefs disk sync error."));
    case "boot-error":
      return info || m(msg("Browser unkernel failed to boot."));
  }
}

export type BrowserUnkernelPhase =
  | "idle"
  | "connecting"
  | "booting"
  | "ready"
  | "unsupported"
  | "error";

export interface BrowserUnkernelState {
  readonly threadId: string | null;
  readonly phase: BrowserUnkernelPhase;
  readonly stage: UnkernelWorkerStage | null;
  readonly detail: string;
  readonly cellId: string | null;
  readonly sync: CladefsSyncStats | null;
  readonly bootStartedAt: number | null;
  readonly stageStartedAt: number | null;
  readonly syncStartedAt: number | null;
  readonly bootMode: BrowserUnkernelBootMode | null;
  readonly coldBootReason: BrowserUnkernelColdBootReason | null;
  readonly progressPct: number | null;
  readonly snapshotDownloading: boolean;
  readonly repoFullName: string | null;
}

const IDLE_STATE: BrowserUnkernelState = {
  threadId: null,
  phase: "idle",
  stage: null,
  detail: "",
  cellId: null,
  sync: null,
  bootStartedAt: null,
  stageStartedAt: null,
  syncStartedAt: null,
  bootMode: null,
  coldBootReason: null,
  progressPct: null,
  snapshotDownloading: false,
  repoFullName: null,
};

let currentState: BrowserUnkernelState = IDLE_STATE;
let activeWorker: Worker | null = null;
let activeWs: WebSocket | null = null;
let activeThreadId: string | null = null;
let activeRunnerId: string | null = null;
let activeWorkspaceDir = "/workspace/scratch";
let activeCellId: string | null = null;
let detachTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectAttempt = 0;
let lifecycleListenersInstalled = false;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) {
    listener();
  }
}

function setState(patch: Partial<BrowserUnkernelState>): void {
  const now = Date.now();
  const nextStage = patch.stage !== undefined ? patch.stage : currentState.stage;
  const nextPhase = patch.phase !== undefined ? patch.phase : currentState.phase;
  const nextSync = patch.sync !== undefined ? patch.sync : currentState.sync;
  const stageChanged = nextStage !== currentState.stage;
  const enteringBoot =
    (nextPhase === "connecting" || nextPhase === "booting") && currentState.bootStartedAt === null;
  const leavingBoot =
    nextPhase !== "connecting" && nextPhase !== "booting" && currentState.bootStartedAt !== null;
  const syncStartedAt = nextSync?.state === "syncing" ? (currentState.syncStartedAt ?? now) : null;
  currentState = {
    ...currentState,
    ...patch,
    bootStartedAt: leavingBoot
      ? null
      : enteringBoot
        ? now
        : (patch.bootStartedAt ?? currentState.bootStartedAt),
    stageStartedAt:
      nextStage === null || nextStage === "ready"
        ? null
        : stageChanged
          ? now
          : (patch.stageStartedAt ?? currentState.stageStartedAt),
    syncStartedAt,
  };
  notify();
}

function postToWorker(payload: UnkernelWorkerRequest): void {
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Worker.postMessage takes no targetOrigin
  activeWorker?.postMessage(payload);
}

function sendWs(payload: unknown): void {
  if (!activeWs || activeWs.readyState !== WebSocket.OPEN) return;
  try {
    activeWs.send(JSON.stringify(payload));
  } catch {
    // socket closing
  }
}

function installPageLifecycleHooks(): void {
  if (lifecycleListenersInstalled || typeof window === "undefined") return;
  lifecycleListenersInstalled = true;
  const flushIfActive = () => {
    if (activeWorker && currentState.phase === "ready") {
      postToWorker({ type: "flush" });
    }
  };
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      flushIfActive();
    }
  });
  window.addEventListener("pagehide", flushIfActive);
}

function clearTimers(): void {
  if (detachTimer !== null) {
    clearTimeout(detachTimer);
    detachTimer = null;
  }
  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

export function detachBrowserUnkernel(): void {
  clearTimers();
  activeThreadId = null;
  activeRunnerId = null;
  activeCellId = null;
  activeWorkspaceDir = "/workspace/scratch";
  reconnectAttempt = 0;
  if (activeWs) {
    try {
      activeWs.close(1000, "detached");
    } catch {
      // ignore
    }
    activeWs = null;
  }
  if (activeWorker) {
    postToWorker({ type: "stop" });
    const w = activeWorker;
    activeWorker = null;
    setTimeout(() => w.terminate(), 1_500);
  }
  currentState = IDLE_STATE;
  notify();
}

/**
 * Schedules detaching the active VM after a short grace period so transient React
 * unmount/remount cycles for the same thread do not kill and reboot the running Linux VM.
 */
export function scheduleDetachBrowserUnkernel(threadId: string, graceMs = 1_500): void {
  if (activeThreadId !== threadId) return;
  if (detachTimer !== null) {
    clearTimeout(detachTimer);
  }
  detachTimer = setTimeout(() => {
    detachTimer = null;
    if (activeThreadId === threadId) {
      detachBrowserUnkernel();
    }
  }, graceMs);
}

export function flushBrowserUnkernelNow(): void {
  if (activeWorker) {
    postToWorker({ type: "flush" });
  }
}

function randomRunnerId(): string {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  return `br_${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/**
 * Attaches a dedicated browser-side full-stack `unkernel` + `cladefs` Web Worker to a Dockyard
 * thread over `/api/dockyard/threads/:threadId/browser-sandbox/ws`.
 */
export function attachBrowserUnkernelToThread(
  threadId: string,
  options?: { readonly forceRestart?: boolean },
): void {
  if (typeof window === "undefined") return;
  if (detachTimer !== null) {
    clearTimeout(detachTimer);
    detachTimer = null;
  }
  if (
    !options?.forceRestart &&
    activeThreadId === threadId &&
    activeWorker &&
    currentState.phase !== "error" &&
    currentState.phase !== "unsupported"
  ) {
    return;
  }
  detachBrowserUnkernel();
  installPageLifecycleHooks();

  if (!window.crossOriginIsolated) {
    setState({
      threadId,
      phase: "unsupported",
      stage: "unsupported",
      detail: m(msg("Page is not cross-origin isolated (reload to apply COOP/COEP headers).")),
      cellId: null,
      sync: null,
    });
    return;
  }

  activeThreadId = threadId;
  activeRunnerId = randomRunnerId();
  const cellId = `thread:${threadId}`;
  activeCellId = cellId;
  setState({
    threadId,
    phase: "connecting",
    stage: null,
    detail: m(msg("Connecting browser sandbox…")),
    cellId,
    sync: null,
  });

  const worker = new Worker(new URL("../workers/unkernelSandbox.worker.ts", import.meta.url), {
    type: "module",
    name: "dockyard-unkernel",
  });
  activeWorker = worker;

  const wsProtocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  const wsUrl = `${wsProtocol}//${window.location.host}/api/dockyard/threads/${encodeURIComponent(threadId)}/browser-sandbox/ws`;
  const wispUrl = `${wsProtocol}//${window.location.host}/api/dockyard/unkernel/wisp?threadId=${encodeURIComponent(threadId)}`;

  let booted = false;
  let workerReady = false;
  let workerFailed = false;
  let serverReady = false;
  let warmDaemonToken: string | undefined;

  const announceReady = () => {
    sendWs({
      type: "ready",
      runnerId: activeRunnerId,
      cellId: activeCellId ?? cellId,
      workspaceDir: activeWorkspaceDir,
      mode: "full-stack",
      ...(warmDaemonToken ? { warmDaemonToken } : {}),
    });
  };

  worker.addEventListener("message", (evt: MessageEvent<UnkernelWorkerResponse>) => {
    if (activeWorker !== worker) return;
    const data = evt.data;
    if (data.type === "status") {
      if (data.cellId) activeCellId = data.cellId;
      if (data.workspaceDir) activeWorkspaceDir = data.workspaceDir;
      if (data.warmDaemonToken) warmDaemonToken = data.warmDaemonToken;
      const effectiveStage: UnkernelWorkerStage =
        data.phase === "ready" && serverReady ? "ready" : data.stage;
      setState({
        phase: data.phase === "ready" && !serverReady ? "booting" : data.phase,
        stage: effectiveStage,
        detail: formatWorkerStageDetail(effectiveStage, data.info),
        ...(data.cellId ? { cellId: data.cellId } : {}),
        ...(data.bootMode ? { bootMode: data.bootMode } : {}),
        ...(data.coldBootReason ? { coldBootReason: data.coldBootReason } : {}),
        progressPct: data.progressPct ?? null,
        snapshotDownloading: data.snapshotDownloading ?? false,
        ...(data.repoFullName !== undefined ? { repoFullName: data.repoFullName } : {}),
      });
      if (data.phase === "ready") {
        workerReady = true;
        announceReady();
      }
      return;
    }
    if (data.type === "sync") {
      setState({ sync: data.stats });
      return;
    }
    if (
      data.type === "rpc.result" ||
      data.type === "ws.opened" ||
      data.type === "ws.msg" ||
      data.type === "ws.close" ||
      data.type === "ws.error"
    ) {
      sendWs(data);
    }
  });

  worker.addEventListener("error", (err) => {
    if (activeWorker !== worker) return;
    workerFailed = true;
    setState({
      phase: "error",
      stage: "boot-error",
      detail: err.message || m(msg("Browser unkernel worker crashed.")),
    });
  });

  const connectRunnerWs = () => {
    if (activeWorker !== worker || activeThreadId !== threadId || workerFailed) return;
    const ws = new WebSocket(wsUrl);
    activeWs = ws;

    ws.addEventListener("open", () => {
      if (activeWs !== ws) return;
      reconnectAttempt = 0;
    });

    ws.addEventListener("message", (evt) => {
      if (activeWs !== ws || typeof evt.data !== "string") return;
      let frame: Record<string, unknown>;
      try {
        frame = JSON.parse(evt.data) as Record<string, unknown>;
      } catch {
        return;
      }
      const type = typeof frame.type === "string" ? frame.type : "";
      if (type === "ack") {
        if (typeof frame.workspaceDir === "string" && frame.workspaceDir) {
          activeWorkspaceDir = frame.workspaceDir;
        }
        if (workerReady) {
          announceReady();
          return;
        }
        if (!booted && !workerFailed) {
          booted = true;
          const rootfsCellId =
            typeof frame.rootfsCellId === "string" && frame.rootfsCellId
              ? frame.rootfsCellId
              : DEFAULT_ROOTFS_CELL_ID;
          const warmSnapshotId =
            typeof frame.warmSnapshotId === "string" && frame.warmSnapshotId
              ? frame.warmSnapshotId
              : DEFAULT_WARM_SNAPSHOT_ID;
          setState({
            phase: "booting",
            stage: "loading-kernel",
            detail: m(msg("Starting unkernel VM…")),
          });
          postToWorker({
            type: "boot",
            origin: window.location.origin,
            threadId,
            cellId,
            rootfsCellId,
            warmSnapshotId,
            workspaceDir: activeWorkspaceDir,
            repoFullName: typeof frame.repoFullName === "string" ? frame.repoFullName : null,
            defaultBranch:
              typeof frame.defaultBranch === "string" && frame.defaultBranch
                ? frame.defaultBranch
                : "main",
            kernelUrl: `${window.location.origin}/_unkernel/kernel.wasm`,
            wispUrl,
          });
        }
        return;
      }
      if (type === "ping") {
        sendWs({ type: "pong" });
        return;
      }
      if (type === "flush") {
        postToWorker({ type: "flush" });
        return;
      }
      if (type === "daemon.stage") {
        const stage = typeof frame.stage === "string" ? frame.stage : "";
        if (stage === "starting-server") {
          setState({
            phase: "booting",
            stage: "starting-server",
            detail: formatWorkerStageDetail("starting-server"),
          });
        } else if (stage === "server-ready") {
          serverReady = true;
          postToWorker({ type: "server.ready" });
          setState({
            phase: "ready",
            stage: "ready",
            detail: formatWorkerStageDetail("ready"),
          });
        } else if (stage === "error") {
          setState({
            phase: "error",
            stage: "boot-error",
            detail:
              typeof frame.error === "string" && frame.error
                ? frame.error
                : formatWorkerStageDetail("boot-error"),
          });
        }
        return;
      }
      if (type === "rpc.call" && typeof frame.callId === "string") {
        const method =
          typeof frame.op === "string"
            ? frame.op
            : typeof frame.method === "string"
              ? frame.method
              : "";
        if (method) {
          const rawParams = frame.args ?? frame.params;
          postToWorker({
            type: "rpc.call",
            callId: frame.callId,
            method,
            params:
              rawParams && typeof rawParams === "object"
                ? (rawParams as Record<string, unknown>)
                : {},
          });
        }
        return;
      }
      if (
        type === "ws.open" &&
        typeof frame.tunnelId === "string" &&
        typeof frame.port === "number"
      ) {
        postToWorker({
          type: "ws.open",
          tunnelId: frame.tunnelId,
          port: frame.port,
          path: typeof frame.path === "string" ? frame.path : "/ws",
          headers:
            frame.headers && typeof frame.headers === "object"
              ? (frame.headers as Record<string, string>)
              : {},
        });
        return;
      }
      if (
        type === "ws.msg" &&
        typeof frame.tunnelId === "string" &&
        typeof frame.data === "string"
      ) {
        postToWorker({
          type: "ws.msg",
          tunnelId: frame.tunnelId,
          kind: frame.kind === "bin" ? "bin" : "text",
          data: frame.data,
        });
        return;
      }
      if (type === "ws.close" && typeof frame.tunnelId === "string") {
        postToWorker({
          type: "ws.close",
          tunnelId: frame.tunnelId,
          ...(typeof frame.code === "number" ? { code: frame.code } : {}),
          ...(typeof frame.reason === "string" ? { reason: frame.reason } : {}),
        });
      }
    });

    ws.addEventListener("close", (evt) => {
      if (activeWs !== ws) return;
      activeWs = null;
      if (activeWorker !== worker || activeThreadId !== threadId || workerFailed) return;
      if (evt.code === 1000 && evt.reason === "superseded") {
        return;
      }
      // If the thread is still being registered (e.g. draft prewarm in flight), retry briefly
      // before giving up; once booted, keep the Linux VM alive and quietly reconnect forever.
      if (!booted && reconnectAttempt >= 8) {
        setState({
          phase: "idle",
          stage: null,
          detail: m(msg("Thread does not use a Browser Unkernel sandbox.")),
        });
        return;
      }
      const delayMs = Math.min(5_000, 400 * Math.pow(2, reconnectAttempt));
      reconnectAttempt += 1;
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        connectRunnerWs();
      }, delayMs);
    });
  };

  connectRunnerWs();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useBrowserUnkernelState(threadId: string): BrowserUnkernelState {
  const snap = useSyncExternalStore(
    subscribe,
    () => currentState,
    () => IDLE_STATE,
  );
  return snap.threadId === threadId ? snap : IDLE_STATE;
}
