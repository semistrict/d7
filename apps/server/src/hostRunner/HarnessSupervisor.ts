// oxlint-disable effecttsgo/node-builtin-import -- Host Runner supervises local child harness processes.
import * as NodeChildProcess from "node:child_process";

import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  ActiveHarnessSummary,
  HarnessAckParams,
  HarnessId,
  HarnessKillParams,
  HarnessResumeParams,
  HarnessResumeResult,
  HarnessSendParams,
  HarnessSpawnParams,
  HarnessSpawnResult,
  HostToCloudFrame,
} from "@t3tools/contracts/hostRunner";

import type { LocalMcpProxy } from "./LocalMcpProxy.ts";
import type { WorkspaceAbilities } from "./WorkspaceAbilities.ts";

type HarnessEventFrame = Extract<HostToCloudFrame, { type: "harness.output" | "harness.exit" }>;

interface BufferedEntry {
  readonly seq: number;
  readonly bytes: number;
  readonly frame: HarnessEventFrame;
}

interface SupervisedHarness {
  readonly harnessId: HarnessId;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly child: NodeChildProcess.ChildProcessWithoutNullStreams;
  readonly buffer: Array<BufferedEntry>;
  bufferedBytes: number;
  nextSeq: number;
  lastAckedSeq: number;
  truncated: boolean;
  exited: boolean;
  exitSeq: number | null;
  exitCode: number | null;
  signal: string | null;
}

const DEFAULT_MAX_BUFFER_BYTES = 16 * 1024 * 1024;

export class HarnessSupervisor {
  readonly #harnesses = new Map<string, SupervisedHarness>();
  readonly #workspaceAbilities: WorkspaceAbilities;
  readonly #mcpProxy: LocalMcpProxy;
  readonly #emit: (frame: HarnessEventFrame) => void;
  readonly #maxBufferBytes: number;

  constructor(input: {
    readonly workspaceAbilities: WorkspaceAbilities;
    readonly mcpProxy: LocalMcpProxy;
    readonly emit: (frame: HarnessEventFrame) => void;
    readonly maxBufferBytes?: number;
  }) {
    this.#workspaceAbilities = input.workspaceAbilities;
    this.#mcpProxy = input.mcpProxy;
    this.#emit = input.emit;
    this.#maxBufferBytes = input.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES;
  }

  listActive(): ReadonlyArray<ActiveHarnessSummary> {
    const out: Array<ActiveHarnessSummary> = [];
    for (const h of this.#harnesses.values()) {
      out.push({
        harnessId: h.harnessId,
        threadId: h.threadId,
        runId: h.runId,
        lastSeq: h.nextSeq,
        exited: h.exited,
        exitCode: h.exitCode,
        signal: h.signal,
      });
    }
    return out;
  }

  #pushEvent(harness: SupervisedHarness, frame: HarnessEventFrame): void {
    const bytes = frame.type === "harness.output" ? Buffer.byteLength(frame.data, "utf8") : 64;
    harness.buffer.push({ seq: frame.seq, bytes, frame });
    harness.bufferedBytes += bytes;

    while (harness.bufferedBytes > this.#maxBufferBytes && harness.buffer.length > 1) {
      const dropped = harness.buffer.shift();
      if (!dropped) break;
      harness.bufferedBytes -= dropped.bytes;
      harness.truncated = true;
    }

    this.#emit(frame);
  }

  async spawn(params: HarnessSpawnParams): Promise<HarnessSpawnResult> {
    if (this.#harnesses.has(params.harnessId)) {
      throw new Error(`Harness "${params.harnessId}" already exists`);
    }
    const cwd = await this.#workspaceAbilities.resolveWorkspaceRoot(params.workspacePath);
    const { mcpUrl, token } = this.#mcpProxy.registerHarness({
      harnessId: params.harnessId,
      threadId: params.threadId,
      runId: params.runId,
    });

    const child = NodeChildProcess.spawn(params.command, [...params.args], {
      cwd,
      env: {
        ...process.env,
        ...params.env,
        D7_MCP_URL: mcpUrl,
        D7_MCP_TOKEN: token,
        D7_THREAD_ID: params.threadId,
        D7_RUN_ID: params.runId,
        D7_HARNESS_ID: params.harnessId,
      },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    const pid = child.pid;
    if (pid === undefined) {
      this.#mcpProxy.unregisterHarness(params.harnessId);
      throw new Error(`Failed to spawn harness command "${params.command}"`);
    }

    const harness: SupervisedHarness = {
      harnessId: params.harnessId,
      threadId: params.threadId,
      runId: params.runId,
      child,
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
    this.#harnesses.set(params.harnessId, harness);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");

    child.stdout.on("data", (chunk: string) => {
      if (chunk.length === 0) return;
      harness.nextSeq += 1;
      this.#pushEvent(harness, {
        type: "harness.output",
        harnessId: harness.harnessId,
        threadId: harness.threadId,
        runId: harness.runId,
        seq: harness.nextSeq,
        stream: "stdout",
        data: chunk,
      });
    });

    child.stderr.on("data", (chunk: string) => {
      if (chunk.length === 0) return;
      harness.nextSeq += 1;
      this.#pushEvent(harness, {
        type: "harness.output",
        harnessId: harness.harnessId,
        threadId: harness.threadId,
        runId: harness.runId,
        seq: harness.nextSeq,
        stream: "stderr",
        data: chunk,
      });
    });

    const recordExit = (exitCode: number | null, signal: NodeJS.Signals | null) => {
      if (harness.exited) return;
      harness.exited = true;
      harness.exitCode = exitCode;
      harness.signal = signal;
      harness.nextSeq += 1;
      harness.exitSeq = harness.nextSeq;
      this.#mcpProxy.unregisterHarness(harness.harnessId);
      this.#pushEvent(harness, {
        type: "harness.exit",
        harnessId: harness.harnessId,
        threadId: harness.threadId,
        runId: harness.runId,
        seq: harness.nextSeq,
        exitCode,
        signal,
      });
    };

    child.on("close", (code, signal) => {
      recordExit(code, signal);
    });

    child.on("error", (error) => {
      harness.nextSeq += 1;
      this.#pushEvent(harness, {
        type: "harness.output",
        harnessId: harness.harnessId,
        threadId: harness.threadId,
        runId: harness.runId,
        seq: harness.nextSeq,
        stream: "stderr",
        data: `Spawn error: ${error.message}\n`,
      });
      recordExit(1, null);
    });

    if (params.initialStdin !== undefined && params.initialStdin.length > 0) {
      child.stdin.write(params.initialStdin);
    }

    return {
      harnessId: params.harnessId,
      pid,
      mcpUrl,
    };
  }

  send(params: HarnessSendParams): { readonly ok: true } {
    const harness = this.#harnesses.get(params.harnessId);
    if (!harness) throw new Error(`Unknown harness "${params.harnessId}"`);
    if (harness.exited || harness.child.stdin.destroyed) {
      throw new Error(`Harness "${params.harnessId}" stdin is closed`);
    }
    harness.child.stdin.write(params.data);
    return { ok: true };
  }

  resume(params: HarnessResumeParams): HarnessResumeResult {
    const harness = this.#harnesses.get(params.harnessId);
    if (!harness) throw new Error(`Unknown harness "${params.harnessId}"`);
    let replayedCount = 0;
    for (const entry of harness.buffer) {
      if (entry.seq > params.fromSeq) {
        this.#emit(entry.frame);
        replayedCount += 1;
      }
    }
    return {
      harnessId: harness.harnessId,
      replayedCount,
      lastSeq: harness.nextSeq,
      exited: harness.exited,
      exitCode: harness.exitCode,
      signal: harness.signal,
      truncated: harness.truncated,
    };
  }

  ack(params: HarnessAckParams): { readonly trimmedToSeq: number } {
    const harness = this.#harnesses.get(params.harnessId);
    if (!harness) return { trimmedToSeq: params.seq };
    harness.lastAckedSeq = Math.max(harness.lastAckedSeq, params.seq);
    while (harness.buffer.length > 0 && harness.buffer[0]!.seq <= harness.lastAckedSeq) {
      const removed = harness.buffer.shift();
      if (removed) harness.bufferedBytes -= removed.bytes;
    }
    if (harness.exited && harness.exitSeq !== null && harness.lastAckedSeq >= harness.exitSeq) {
      this.#harnesses.delete(harness.harnessId);
    }
    return { trimmedToSeq: harness.lastAckedSeq };
  }

  kill(params: HarnessKillParams): { readonly ok: true } {
    const harness = this.#harnesses.get(params.harnessId);
    if (!harness) return { ok: true };
    if (!harness.exited) {
      harness.child.kill(params.signal ?? "SIGTERM");
    }
    return { ok: true };
  }

  async shutdown(): Promise<void> {
    for (const harness of this.#harnesses.values()) {
      if (!harness.exited) {
        try {
          harness.child.kill("SIGKILL");
        } catch {
          // Ignore already-dead children.
        }
      }
      this.#mcpProxy.unregisterHarness(harness.harnessId);
    }
    this.#harnesses.clear();
  }
}
