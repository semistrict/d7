import { msg } from "gt-react";
import { useSyncExternalStore } from "react";
import { m } from "~/i18n/messages";
import type { CladefsSyncStats } from "./cladefsBlockDevice";
import type {
  UnkernelWorkerRequest,
  UnkernelWorkerResponse,
  UnkernelWorkerStage,
} from "../workers/unkernelSandbox.worker";

function formatWorkerStageDetail(stage: UnkernelWorkerStage, info?: string): string {
  switch (stage) {
    case "loading-kernel":
      return m(msg("Loading unkernel Wasm & cladefs disk…"));
    case "init-disk":
      return m(msg("Initializing ext4 cladefs disk…"));
    case "booting-linux":
      return m(msg("Booting Linux in browser…"));
    case "starting-init":
      return m(msg("Starting guest init…"));
    case "configuring-git":
      return m(msg("Configuring git & zero-secret gh…"));
    case "cloning-repo":
      return m(msg("Cloning repository into cladefs…"));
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
}

const IDLE_STATE: BrowserUnkernelState = {
  threadId: null,
  phase: "idle",
  stage: null,
  detail: "",
  cellId: null,
  sync: null,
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
  currentState = { ...currentState, ...patch };
  notify();
}

function postToWorker(msg: UnkernelWorkerRequest): void {
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Worker.postMessage takes no targetOrigin
  activeWorker?.postMessage(msg);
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

function detachBrowserUnkernel(): void {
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
 * Attaches a dedicated browser-side `unkernel` + `cladefs` Web Worker to a Dockyard thread
 * over `/api/dockyard/threads/:threadId/browser-sandbox/ws`.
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

  const announceReady = () => {
    sendWs({
      type: "ready",
      runnerId: activeRunnerId,
      cellId: activeCellId ?? cellId,
      workspaceDir: activeWorkspaceDir,
      capabilities: [
        "bash",
        "read",
        "write",
        "edit",
        "ls",
        "find",
        "grep",
        "gh",
        "git",
        "terminal",
      ],
    });
  };

  worker.addEventListener("message", (evt: MessageEvent<UnkernelWorkerResponse>) => {
    if (activeWorker !== worker) return;
    const msg = evt.data;
    if (msg.type === "status") {
      if (msg.cellId) activeCellId = msg.cellId;
      if (msg.workspaceDir) activeWorkspaceDir = msg.workspaceDir;
      setState({
        phase: msg.phase,
        stage: msg.stage,
        detail: formatWorkerStageDetail(msg.stage, msg.info),
        ...(msg.cellId ? { cellId: msg.cellId } : {}),
      });
      if (msg.phase === "ready") {
        workerReady = true;
        announceReady();
      }
      return;
    }
    if (msg.type === "sync") {
      setState({ sync: msg.stats });
      return;
    }
    if (msg.type === "tool.result" || msg.type === "terminal.event") {
      sendWs(msg);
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
            workspaceDir: activeWorkspaceDir,
            repoFullName: typeof frame.repoFullName === "string" ? frame.repoFullName : null,
            defaultBranch:
              typeof frame.defaultBranch === "string" && frame.defaultBranch
                ? frame.defaultBranch
                : "main",
            kernelUrl: `${window.location.origin}/_unkernel/kernel.wasm`,
            distroUrl: `${window.location.origin}/_unkernel/distros/alpine.erofs`,
            wispUrl,
          });
        }
        return;
      }
      if (type === "ping") {
        sendWs({ type: "pong" });
        return;
      }
      if (
        type === "tool.call" &&
        typeof frame.callId === "string" &&
        typeof frame.tool === "string"
      ) {
        postToWorker({
          type: "tool.call",
          callId: frame.callId,
          tool: frame.tool,
          args:
            frame.args && typeof frame.args === "object"
              ? (frame.args as Record<string, unknown>)
              : {},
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
      if (!booted && currentState.phase === "connecting") {
        setState({
          phase: "idle",
          stage: null,
          detail: m(msg("Thread does not use a Durable Pi / Browser Unkernel sandbox.")),
        });
        return;
      }
      // Keep the booted Linux VM alive and quietly reconnect the runner WebSocket.
      const delayMs = Math.min(5_000, 500 * Math.pow(2, reconnectAttempt));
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
