import * as NodeOS from "node:os";

import {
  CloudToHostFrameJson,
  FsListParams,
  FsReadParams,
  FsWriteParams,
  GitDiffParams,
  GitStatusParams,
  HOST_RUNNER_PROTOCOL_VERSION,
  HarnessAckParams,
  HarnessKillParams,
  HarnessResumeParams,
  HarnessSendParams,
  HarnessSpawnParams,
  HostToCloudFrameJson,
  type CloudToHostFrame,
  type HostCapabilities,
  type HostId,
  type HostToCloudFrame,
  type HostWorkspaceRoot,
} from "@t3tools/contracts/hostRunner";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { HarnessSupervisor } from "./HarnessSupervisor.ts";
import { LocalMcpProxy, type TunneledMcpCall } from "./LocalMcpProxy.ts";
import { WorkspaceAbilities } from "./WorkspaceAbilities.ts";

const decodeCloudFrame = Schema.decodeUnknownOption(CloudToHostFrameJson);
const encodeHostFrame = Schema.encodeSync(HostToCloudFrameJson);

const decodeHarnessSpawn = Schema.decodeUnknownSync(HarnessSpawnParams);
const decodeHarnessSend = Schema.decodeUnknownSync(HarnessSendParams);
const decodeHarnessResume = Schema.decodeUnknownSync(HarnessResumeParams);
const decodeHarnessAck = Schema.decodeUnknownSync(HarnessAckParams);
const decodeHarnessKill = Schema.decodeUnknownSync(HarnessKillParams);
const decodeFsList = Schema.decodeUnknownSync(FsListParams);
const decodeFsRead = Schema.decodeUnknownSync(FsReadParams);
const decodeFsWrite = Schema.decodeUnknownSync(FsWriteParams);
const decodeGitStatus = Schema.decodeUnknownSync(GitStatusParams);
const decodeGitDiff = Schema.decodeUnknownSync(GitDiffParams);

export interface HostRunnerTransport {
  send(encodedFrame: string): void;
}

export interface HostRunnerConfig {
  readonly hostId: HostId;
  readonly label: string;
  readonly workspaces: ReadonlyArray<HostWorkspaceRoot>;
  readonly os?: HostCapabilities["os"];
  readonly arch?: string;
  readonly harnesses?: ReadonlyArray<string>;
  readonly maxBufferBytes?: number;
  readonly mcpTimeoutMs?: number;
}

interface PendingMcpCall {
  readonly resolve: (result: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly abort: () => void;
}

function normalizeOs(platform: string): HostCapabilities["os"] {
  if (platform === "darwin" || platform === "win32") return platform;
  return "linux";
}

/**
 * Stateless local Host Runner daemon.
 *
 * Maintains supervised harness subprocesses across Cloud disconnects/deploys, exposes
 * workspace-scoped FS/Git RPCs, and proxies localhost MCP HTTP requests from local harnesses
 * straight into `ThreadDO`.
 */
export { startHostRunnerTunnel, type HostRunnerTunnelOptions } from "./HostRunnerTunnel.ts";

export class HostRunner {
  readonly #config: HostRunnerConfig;
  readonly #workspaceAbilities: WorkspaceAbilities;
  readonly #mcpProxy: LocalMcpProxy;
  readonly #supervisor: HarnessSupervisor;
  readonly #pendingMcp = new Map<string, PendingMcpCall>();
  readonly #mcpTimeoutMs: number;
  #transport: HostRunnerTransport | null = null;

  constructor(config: HostRunnerConfig) {
    this.#config = config;
    this.#mcpTimeoutMs = config.mcpTimeoutMs ?? 30_000;
    this.#workspaceAbilities = new WorkspaceAbilities(config.workspaces);
    this.#mcpProxy = new LocalMcpProxy((call) => this.#forwardMcpCall(call));
    this.#supervisor = new HarnessSupervisor({
      workspaceAbilities: this.#workspaceAbilities,
      mcpProxy: this.#mcpProxy,
      emit: (frame) => this.#trySend(frame),
      ...(config.maxBufferBytes !== undefined ? { maxBufferBytes: config.maxBufferBytes } : {}),
    });
  }

  async start(): Promise<void> {
    await this.#mcpProxy.start();
  }

  async stop(): Promise<void> {
    this.detachTransport("Host Runner stopping");
    await this.#supervisor.shutdown();
    await this.#mcpProxy.stop();
  }

  capabilities(): HostCapabilities {
    // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone local daemon reports its host OS/arch unless overridden in config.
    const hostOs = this.#config.os ?? normalizeOs(NodeOS.platform());
    // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone local daemon reports its host OS/arch unless overridden in config.
    const hostArch = this.#config.arch ?? NodeOS.arch();
    return {
      protocolVersion: HOST_RUNNER_PROTOCOL_VERSION,
      hostId: this.#config.hostId,
      label: this.#config.label,
      os: hostOs,
      arch: hostArch,
      workspaces: [...this.#config.workspaces],
      harnesses: [
        ...(this.#config.harnesses ?? ["claude", "codex", "antigravity", "acp", "shell"]),
      ],
      activeHarnesses: [...this.#supervisor.listActive()],
    };
  }

  attachTransport(transport: HostRunnerTransport): void {
    this.#transport = transport;
    this.#trySend({
      type: "host.hello",
      capabilities: this.capabilities(),
    });
  }

  detachTransport(reason = "Cloud tunnel disconnected"): void {
    this.#transport = null;
    for (const [callId, entry] of this.#pendingMcp) {
      entry.abort();
      entry.reject(new Error(reason));
      this.#pendingMcp.delete(callId);
    }
  }

  #trySend(frame: HostToCloudFrame): boolean {
    const transport = this.#transport;
    if (!transport) return false;
    try {
      transport.send(encodeHostFrame(frame));
      return true;
    } catch {
      return false;
    }
  }

  #forwardMcpCall(call: TunneledMcpCall): Promise<unknown> {
    if (!this.#transport) {
      return Promise.reject(new Error("Host Runner is not connected to Cloud"));
    }
    return new Promise((resolve, reject) => {
      const timeoutSignal = AbortSignal.timeout(this.#mcpTimeoutMs);
      const onTimeout = () => {
        this.#pendingMcp.delete(call.callId);
        reject(
          new Error(`Cloud MCP call "${call.method}" timed out after ${this.#mcpTimeoutMs}ms`),
        );
      };
      timeoutSignal.addEventListener("abort", onTimeout, { once: true });
      const abort = () => timeoutSignal.removeEventListener("abort", onTimeout);
      this.#pendingMcp.set(call.callId, { resolve, reject, abort });
      const sent = this.#trySend({
        type: "host.mcp.request",
        callId: call.callId,
        harnessId: call.harnessId,
        threadId: call.threadId,
        runId: call.runId,
        method: call.method,
        params: call.params,
      });
      if (!sent) {
        this.#pendingMcp.delete(call.callId);
        abort();
        reject(new Error("Failed to send MCP request over Cloud tunnel"));
      }
    });
  }

  async handleRawCloudFrame(raw: string): Promise<void> {
    const decoded = decodeCloudFrame(raw);
    if (Option.isNone(decoded)) return;
    await this.handleCloudFrame(decoded.value);
  }

  async handleCloudFrame(frame: CloudToHostFrame): Promise<void> {
    if (frame.type === "host.mcp.response") {
      const pending = this.#pendingMcp.get(frame.callId);
      if (!pending) return;
      this.#pendingMcp.delete(frame.callId);
      pending.abort();
      if (frame.ok) {
        pending.resolve(frame.result);
      } else {
        pending.reject(new Error(frame.error));
      }
      return;
    }

    try {
      const result = await this.#dispatchRpc(frame.method, frame.params);
      this.#trySend({
        type: "host.rpc.response",
        requestId: frame.requestId,
        ok: true,
        result,
      });
    } catch (error) {
      this.#trySend({
        type: "host.rpc.response",
        requestId: frame.requestId,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async #dispatchRpc(
    method: Extract<CloudToHostFrame, { type: "host.rpc.request" }>["method"],
    params: unknown,
  ): Promise<unknown> {
    switch (method) {
      case "harness.spawn":
        return await this.#supervisor.spawn(decodeHarnessSpawn(params));
      case "harness.send":
        return this.#supervisor.send(decodeHarnessSend(params));
      case "harness.resume":
        return this.#supervisor.resume(decodeHarnessResume(params));
      case "harness.ack":
        return this.#supervisor.ack(decodeHarnessAck(params));
      case "harness.kill":
        return this.#supervisor.kill(decodeHarnessKill(params));
      case "fs.list":
        return await this.#workspaceAbilities.fsList(decodeFsList(params));
      case "fs.read":
        return await this.#workspaceAbilities.fsRead(decodeFsRead(params));
      case "fs.write":
        return await this.#workspaceAbilities.fsWrite(decodeFsWrite(params));
      case "git.status":
        return await this.#workspaceAbilities.gitStatus(decodeGitStatus(params));
      case "git.diff":
        return await this.#workspaceAbilities.gitDiff(decodeGitDiff(params));
    }
  }
}
