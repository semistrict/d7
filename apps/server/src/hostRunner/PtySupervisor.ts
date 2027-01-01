// oxlint-disable effecttsgo/node-builtin-import -- Host Runner supervises local interactive PTY sessions.
import * as NodeChildProcess from "node:child_process";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";

import type {
  ActivePtySummary,
  HostToCloudFrame,
  PtyAckParams,
  PtyId,
  PtyKillParams,
  PtyResizeParams,
  PtyResumeParams,
  PtyResumeResult,
  PtySpawnParams,
  PtySpawnResult,
  PtyWriteParams,
} from "@t3tools/contracts/hostRunner";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";

import type { WorkspaceAbilities } from "./WorkspaceAbilities.ts";

type PtyEventFrame = Extract<HostToCloudFrame, { type: "pty.output" | "pty.exit" }>;

type NodePtyModule = typeof import("node-pty");

export type NodePtyLoader = () => NodePtyModule | null;

interface BufferedPtyEntry {
  readonly seq: number;
  readonly bytes: number;
  readonly frame: PtyEventFrame;
}

interface PtyProcessHandle {
  readonly pid: number;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal?: NodeJS.Signals): void;
  dispose(): void;
}

interface SupervisedPty {
  readonly ptyId: PtyId;
  readonly threadId: ThreadId | null;
  readonly cwd: string;
  readonly handle: PtyProcessHandle;
  cols: number;
  rows: number;
  readonly buffer: Array<BufferedPtyEntry>;
  bufferedBytes: number;
  nextSeq: number;
  lastAckedSeq: number;
  truncated: boolean;
  exited: boolean;
  exitSeq: number | null;
  exitCode: number | null;
  signal: string | null;
}

const DEFAULT_MAX_BUFFER_BYTES = 8 * 1024 * 1024;
const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;

const requireForNodePty = NodeModule.createRequire(import.meta.url);

function defaultLoadNodePty(): NodePtyModule | null {
  try {
    return requireForNodePty("node-pty") as NodePtyModule;
  } catch {
    return null;
  }
}

function clampDimension(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.min(Math.trunc(value), 1000));
}

function defaultShell(): string {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone local daemon resolves the host's default shell.
  if (NodeOS.platform() === "win32") {
    return process.env.COMSPEC ?? "powershell.exe";
  }
  return process.env.SHELL ?? "/bin/sh";
}

function buildSpawnEnv(
  overrides: Readonly<Record<string, string>> | undefined,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) {
      env[key] = value;
    }
  }
  if (!env.TERM) {
    env.TERM = "xterm-256color";
  }
  if (overrides) {
    for (const [key, value] of Object.entries(overrides)) {
      env[key] = value;
    }
  }
  return env;
}

function spawnWithPipedFallback(input: {
  readonly shell: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly env: Record<string, string>;
  readonly onData: (chunk: string) => void;
  readonly onExit: (exitCode: number | null, signal: string | null) => void;
}): PtyProcessHandle {
  const child = NodeChildProcess.spawn(input.shell, [...input.args], {
    cwd: input.cwd,
    env: input.env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });

  const pid = child.pid;
  if (pid === undefined) {
    throw new Error(`Failed to spawn fallback shell "${input.shell}"`);
  }

  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");

  child.stdout.on("data", (chunk: string) => {
    if (chunk.length > 0) input.onData(chunk);
  });
  child.stderr.on("data", (chunk: string) => {
    if (chunk.length > 0) input.onData(chunk);
  });
  child.on("close", (code, signal) => {
    input.onExit(code, signal);
  });
  child.on("error", (error) => {
    input.onData(`PTY spawn error: ${error.message}\n`);
    input.onExit(1, null);
  });

  return {
    pid,
    write(data) {
      if (child.stdin.destroyed) {
        throw new Error("PTY stdin is closed");
      }
      child.stdin.write(data);
    },
    resize() {
      // Piped fallback has no real TTY ioctl; dimensions are tracked in SupervisedPty.
    },
    kill(signal) {
      child.kill(signal ?? "SIGTERM");
    },
    dispose() {
      child.stdout.removeAllListeners();
      child.stderr.removeAllListeners();
      child.removeAllListeners();
    },
  };
}

function spawnWithNodePty(
  nodePty: NodePtyModule,
  input: {
    readonly shell: string;
    readonly args: ReadonlyArray<string>;
    readonly cwd: string;
    readonly cols: number;
    readonly rows: number;
    readonly env: Record<string, string>;
    readonly onData: (chunk: string) => void;
    readonly onExit: (exitCode: number | null, signal: string | null) => void;
  },
): PtyProcessHandle {
  const proc = nodePty.spawn(input.shell, [...input.args], {
    name: "xterm-256color",
    cols: input.cols,
    rows: input.rows,
    cwd: input.cwd,
    env: input.env,
  });

  const dataSub = proc.onData((data) => {
    if (data.length > 0) input.onData(data);
  });
  const exitSub = proc.onExit(({ exitCode, signal }) => {
    const normalizedSignal = typeof signal === "number" && signal > 0 ? String(signal) : null;
    input.onExit(Number.isInteger(exitCode) ? exitCode : null, normalizedSignal);
  });

  return {
    pid: proc.pid,
    write(data) {
      proc.write(data);
    },
    resize(cols, rows) {
      proc.resize(cols, rows);
    },
    kill(signal) {
      // oxlint-disable-next-line t3code/no-global-process-runtime -- Windows node-pty ignores POSIX signals.
      if (NodeOS.platform() === "win32") {
        proc.kill();
      } else {
        proc.kill(signal ?? "SIGTERM");
      }
    },
    dispose() {
      dataSub.dispose();
      exitSub.dispose();
    },
  };
}

export class PtySupervisor {
  readonly #ptys = new Map<string, SupervisedPty>();
  readonly #workspaceAbilities: WorkspaceAbilities;
  readonly #emit: (frame: PtyEventFrame) => void;
  readonly #maxBufferBytes: number;
  readonly #loadNodePty: NodePtyLoader;

  constructor(input: {
    readonly workspaceAbilities: WorkspaceAbilities;
    readonly emit: (frame: PtyEventFrame) => void;
    readonly maxBufferBytes?: number;
    readonly loadNodePty?: NodePtyLoader;
  }) {
    this.#workspaceAbilities = input.workspaceAbilities;
    this.#emit = input.emit;
    this.#maxBufferBytes = input.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES;
    this.#loadNodePty = input.loadNodePty ?? defaultLoadNodePty;
  }

  listActive(): ReadonlyArray<ActivePtySummary> {
    const out: Array<ActivePtySummary> = [];
    for (const pty of this.#ptys.values()) {
      out.push({
        ptyId: pty.ptyId,
        threadId: pty.threadId,
        cwd: pty.cwd,
        cols: pty.cols,
        rows: pty.rows,
        lastSeq: pty.nextSeq,
        exited: pty.exited,
        exitCode: pty.exitCode,
      });
    }
    return out;
  }

  #pushEvent(pty: SupervisedPty, frame: PtyEventFrame): void {
    const bytes = frame.type === "pty.output" ? Buffer.byteLength(frame.data, "utf8") : 64;
    pty.buffer.push({ seq: frame.seq, bytes, frame });
    pty.bufferedBytes += bytes;

    while (pty.bufferedBytes > this.#maxBufferBytes && pty.buffer.length > 1) {
      const dropped = pty.buffer.shift();
      if (!dropped) break;
      pty.bufferedBytes -= dropped.bytes;
      pty.truncated = true;
    }

    this.#emit(frame);
  }

  async spawn(params: PtySpawnParams): Promise<PtySpawnResult> {
    if (this.#ptys.has(params.ptyId)) {
      throw new Error(`PTY "${params.ptyId}" already exists`);
    }
    const cwd = await this.#workspaceAbilities.resolveWorkspaceRoot(params.workspacePath);
    const cols = clampDimension(params.cols, DEFAULT_COLS);
    const rows = clampDimension(params.rows, DEFAULT_ROWS);
    const shell = params.shell ?? defaultShell();
    const args = params.args ?? [];
    const env = buildSpawnEnv(params.env);
    const threadId = params.threadId ?? null;

    let supervised: SupervisedPty | null = null;
    const pendingBeforeAttach: Array<
      | { readonly kind: "data"; readonly chunk: string }
      | { readonly kind: "exit"; readonly exitCode: number | null; readonly signal: string | null }
    > = [];

    const handleData = (chunk: string) => {
      if (!supervised) {
        pendingBeforeAttach.push({ kind: "data", chunk });
        return;
      }
      supervised.nextSeq += 1;
      this.#pushEvent(supervised, {
        type: "pty.output",
        ptyId: supervised.ptyId,
        threadId: supervised.threadId,
        seq: supervised.nextSeq,
        data: chunk,
      });
    };

    const handleExit = (exitCode: number | null, signal: string | null) => {
      if (!supervised) {
        pendingBeforeAttach.push({ kind: "exit", exitCode, signal });
        return;
      }
      if (supervised.exited) return;
      supervised.exited = true;
      supervised.exitCode = exitCode;
      supervised.signal = signal;
      supervised.nextSeq += 1;
      supervised.exitSeq = supervised.nextSeq;
      this.#pushEvent(supervised, {
        type: "pty.exit",
        ptyId: supervised.ptyId,
        threadId: supervised.threadId,
        seq: supervised.nextSeq,
        exitCode,
        signal,
      });
    };

    const nodePty = this.#loadNodePty();
    let handle: PtyProcessHandle;
    if (nodePty) {
      try {
        handle = spawnWithNodePty(nodePty, {
          shell,
          args,
          cwd,
          cols,
          rows,
          env,
          onData: handleData,
          onExit: handleExit,
        });
      } catch {
        // Fall back to a piped child shell when node-pty cannot allocate a PTY (e.g., headless containers).
        handle = spawnWithPipedFallback({
          shell,
          args,
          cwd,
          env,
          onData: handleData,
          onExit: handleExit,
        });
      }
    } else {
      handle = spawnWithPipedFallback({
        shell,
        args,
        cwd,
        env,
        onData: handleData,
        onExit: handleExit,
      });
    }

    supervised = {
      ptyId: params.ptyId,
      threadId,
      cwd,
      handle,
      cols,
      rows,
      buffer: [],
      bufferedBytes: 0,
      nextSeq: 0,
      lastAckedSeq: 0,
      truncated: false,
      exited: false,
      exitSeq: null,
      exitCode: null,
      signal: null,
    };
    this.#ptys.set(params.ptyId, supervised);

    for (const item of pendingBeforeAttach) {
      if (item.kind === "data") {
        handleData(item.chunk);
      } else {
        handleExit(item.exitCode, item.signal);
      }
    }

    return {
      ptyId: params.ptyId,
      pid: handle.pid,
      cols,
      rows,
    };
  }

  write(params: PtyWriteParams): { readonly ok: true } {
    const pty = this.#ptys.get(params.ptyId);
    if (!pty) throw new Error(`Unknown PTY "${params.ptyId}"`);
    if (pty.exited) throw new Error(`PTY "${params.ptyId}" has already exited`);
    pty.handle.write(params.data);
    return { ok: true };
  }

  resize(params: PtyResizeParams): {
    readonly ok: true;
    readonly cols: number;
    readonly rows: number;
  } {
    const pty = this.#ptys.get(params.ptyId);
    if (!pty) throw new Error(`Unknown PTY "${params.ptyId}"`);
    if (pty.exited) throw new Error(`PTY "${params.ptyId}" has already exited`);
    const cols = clampDimension(params.cols, pty.cols);
    const rows = clampDimension(params.rows, pty.rows);
    pty.cols = cols;
    pty.rows = rows;
    pty.handle.resize(cols, rows);
    return { ok: true, cols, rows };
  }

  resume(params: PtyResumeParams): PtyResumeResult {
    const pty = this.#ptys.get(params.ptyId);
    if (!pty) throw new Error(`Unknown PTY "${params.ptyId}"`);
    let replayedCount = 0;
    for (const entry of pty.buffer) {
      if (entry.seq > params.fromSeq) {
        this.#emit(entry.frame);
        replayedCount += 1;
      }
    }
    return {
      ptyId: pty.ptyId,
      replayedCount,
      lastSeq: pty.nextSeq,
      exited: pty.exited,
      exitCode: pty.exitCode,
      truncated: pty.truncated,
    };
  }

  ack(params: PtyAckParams): { readonly trimmedToSeq: number } {
    const pty = this.#ptys.get(params.ptyId);
    if (!pty) return { trimmedToSeq: params.seq };
    pty.lastAckedSeq = Math.max(pty.lastAckedSeq, params.seq);
    while (pty.buffer.length > 0 && pty.buffer[0]!.seq <= pty.lastAckedSeq) {
      const removed = pty.buffer.shift();
      if (removed) pty.bufferedBytes -= removed.bytes;
    }
    if (pty.exited && pty.exitSeq !== null && pty.lastAckedSeq >= pty.exitSeq) {
      pty.handle.dispose();
      this.#ptys.delete(pty.ptyId);
    }
    return { trimmedToSeq: pty.lastAckedSeq };
  }

  kill(params: PtyKillParams): { readonly ok: true } {
    const pty = this.#ptys.get(params.ptyId);
    if (!pty) return { ok: true };
    if (!pty.exited) {
      pty.handle.kill(params.signal ?? "SIGTERM");
    }
    return { ok: true };
  }

  async shutdown(): Promise<void> {
    for (const pty of this.#ptys.values()) {
      if (!pty.exited) {
        try {
          pty.handle.kill("SIGKILL");
        } catch {
          // Ignore already-dead PTYs.
        }
      }
      try {
        pty.handle.dispose();
      } catch {
        // Ignore dispose errors on shutdown.
      }
    }
    this.#ptys.clear();
  }
}
