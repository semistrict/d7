/** Stateless execution-host gateway DO: routes RPCs, harness streams, PTYs, and MCP calls with zero thread history. */
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  CloudToHostFrameJson,
  HostCapabilities,
  HostToCloudFrameJson,
  type ActiveHarnessSummary,
  type ActivePtySummary,
  type CloudToHostFrame,
  type DiscoveredHostProvider,
  type FsListEntry,
  type FsListParams,
  type FsReadParams,
  type FsSearchMatch,
  type FsSearchParams,
  type FsWriteParams,
  type GitBranchesParams,
  type GitCheckpointCaptureParams,
  type GitCheckpointRestoreParams,
  type GitDiffParams,
  type GitStatusParams,
  type GitWorktreeCreateParams,
  type GitWorktreeRemoveParams,
  type HarnessAckParams,
  type HarnessKillParams,
  type HarnessResumeParams,
  type HarnessResumeResult,
  type HarnessSendParams,
  type HarnessSpawnParams,
  type HarnessSpawnResult,
  type HostMigrationProgress,
  type HostRpcMethod,
  type HostToCloudFrame,
  type MigratePrioritizeResult,
  type PtyAckParams,
  type PtyKillParams,
  type PtyResizeParams,
  type PtyResumeParams,
  type PtyResumeResult,
  type PtySpawnParams,
  type PtySpawnResult,
  type PtyWriteParams,
} from "@t3tools/contracts/hostRunner";
import { DurableObject } from "cloudflare:workers";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { runSqlMigrations } from "../db/migrate.ts";
import type { AppEnv } from "../env.ts";
import { randomToken } from "../lib/crypto.ts";

const decodeHostFrame = Schema.decodeUnknownOption(HostToCloudFrameJson);
const encodeCloudFrame = Schema.encodeSync(CloudToHostFrameJson);
const decodeCapabilities = Schema.decodeUnknownOption(Schema.fromJsonString(HostCapabilities));
const encodeCapabilities = Schema.encodeSync(Schema.fromJsonString(HostCapabilities));

const DEFAULT_RPC_TIMEOUT_MS = 30_000;

type HostRegistrationRow = {
  readonly owner: string;
  readonly host_id: string;
  readonly label: string;
  readonly capabilities_json: string | null;
  readonly last_seen_at: string | null;
};

export interface HostDescription {
  readonly owner: string;
  readonly hostId: string;
  readonly label: string;
  readonly online: boolean;
  readonly lastSeenAt: string | null;
  readonly capabilities: HostCapabilities | null;
}

interface PendingRpc {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

export class HostDO extends DurableObject<AppEnv> {
  readonly #pending = new Map<string, PendingRpc>();
  readonly #streamQueues = new Map<string, Promise<void>>();

  constructor(ctx: DurableObjectState, env: AppEnv) {
    super(ctx, env);
    runSqlMigrations(ctx.storage.sql, [
      {
        id: "001_host_registration",
        statements: [
          `CREATE TABLE IF NOT EXISTS d7_host_registration (
            id INTEGER PRIMARY KEY CHECK(id = 1),
            owner TEXT NOT NULL,
            host_id TEXT NOT NULL,
            label TEXT NOT NULL,
            capabilities_json TEXT,
            last_seen_at TEXT
          )`,
        ],
      },
    ]);
  }

  #readRegistration(): HostRegistrationRow | null {
    const rows = this.ctx.storage.sql
      .exec<HostRegistrationRow>(
        "SELECT owner, host_id, label, capabilities_json, last_seen_at FROM d7_host_registration WHERE id = 1",
      )
      .toArray();
    return rows[0] ?? null;
  }

  #hostSocket(): WebSocket | null {
    const sockets = this.ctx.getWebSockets("host");
    for (let i = sockets.length - 1; i >= 0; i -= 1) {
      const ws = sockets[i];
      if (ws && ws.readyState === 1) return ws;
    }
    return null;
  }

  #sendFrame(ws: WebSocket, frame: CloudToHostFrame): void {
    ws.send(encodeCloudFrame(frame));
  }

  enroll(owner: string, hostId: string, label: string): boolean {
    const existing = this.#readRegistration();
    if (existing && existing.owner !== owner) return false;
    this.ctx.storage.sql.exec(
      `INSERT INTO d7_host_registration (id, owner, host_id, label, last_seen_at)
       VALUES (1, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         host_id = excluded.host_id,
         label = excluded.label`,
      owner,
      hostId,
      label,
      new Date().toISOString(),
    );
    return true;
  }

  describe(owner?: string): HostDescription | null {
    const row = this.#readRegistration();
    if (!row) return null;
    if (owner !== undefined && row.owner !== owner) return null;
    const capabilities =
      row.capabilities_json !== null
        ? Option.getOrNull(decodeCapabilities(row.capabilities_json))
        : null;
    return {
      owner: row.owner,
      hostId: row.host_id,
      label: row.label,
      online: this.#hostSocket() !== null,
      lastSeenAt: row.last_seen_at,
      capabilities,
    };
  }

  isOnline(): boolean {
    return this.#hostSocket() !== null;
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/ws" && request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
      const reg = this.#readRegistration();
      if (!reg) return new Response("Host not enrolled", { status: 404 });

      for (const stale of this.ctx.getWebSockets("host")) {
        try {
          stale.close(1012, "Replaced by newer Host Runner connection");
        } catch {
          // Ignore already-closed sockets.
        }
      }

      const pair = new WebSocketPair();
      const [client, server] = [pair[0], pair[1]];
      this.ctx.acceptWebSocket(server, ["host"]);
      server.serializeAttachment({ hostId: reg.host_id, owner: reg.owner });
      this.ctx.storage.sql.exec(
        "UPDATE d7_host_registration SET last_seen_at = ? WHERE id = 1",
        new Date().toISOString(),
      );
      return new Response(null, { status: 101, webSocket: client });
    }

    if (url.pathname === "/status" && request.method === "GET") {
      const desc = this.describe();
      if (!desc) return new Response("Not Found", { status: 404 });
      return Response.json(desc, { headers: { "Cache-Control": "no-store" } });
    }

    return new Response("Not Found", { status: 404 });
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const raw = typeof message === "string" ? message : new TextDecoder().decode(message);
    const decoded = decodeHostFrame(raw);
    if (Option.isNone(decoded)) return;
    await this.#handleHostFrame(ws, decoded.value);
  }

  override async webSocketClose(ws: WebSocket): Promise<void> {
    if (this.#hostSocket() === null || this.#hostSocket() === ws) {
      this.#rejectAllPending("Host Runner disconnected");
    }
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    await this.webSocketClose(ws);
  }

  #rejectAllPending(reason: string): void {
    for (const [id, entry] of this.#pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
      this.#pending.delete(id);
    }
  }

  #enqueueStreamEvent(key: string, run: () => Promise<void>): Promise<void> {
    const prev = this.#streamQueues.get(key) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(run);
    this.#streamQueues.set(key, next);
    void next.finally(() => {
      if (this.#streamQueues.get(key) === next) {
        this.#streamQueues.delete(key);
      }
    });
    return next;
  }

  async #handleHostFrame(ws: WebSocket, frame: HostToCloudFrame): Promise<void> {
    switch (frame.type) {
      case "host.hello": {
        const now = new Date().toISOString();
        this.ctx.storage.sql.exec(
          `UPDATE d7_host_registration
           SET host_id = ?, label = ?, capabilities_json = ?, last_seen_at = ?
           WHERE id = 1`,
          frame.capabilities.hostId,
          frame.capabilities.label,
          encodeCapabilities(frame.capabilities),
          now,
        );
        const threadNamespace = this.env.THREAD_DO;
        if (threadNamespace) {
          const wakeups: Array<Promise<unknown>> = [];
          for (const summary of frame.capabilities
            .activeHarnesses as ReadonlyArray<ActiveHarnessSummary>) {
            wakeups.push(
              threadNamespace
                .getByName(summary.threadId)
                .onHostReconnected(frame.capabilities.hostId, summary),
            );
          }
          for (const pty of (frame.capabilities.activePtys ??
            []) as ReadonlyArray<ActivePtySummary>) {
            if (pty.threadId !== null) {
              wakeups.push(
                threadNamespace
                  .getByName(pty.threadId)
                  .onHostPtyReconnected(frame.capabilities.hostId, pty),
              );
            }
          }
          if (wakeups.length > 0) {
            this.ctx.waitUntil(Promise.allSettled(wakeups));
          }
        }
        return;
      }

      case "host.rpc.response": {
        const entry = this.#pending.get(frame.requestId);
        if (!entry) return;
        this.#pending.delete(frame.requestId);
        clearTimeout(entry.timer);
        if (frame.ok) {
          entry.resolve(frame.result);
        } else {
          entry.reject(new Error(frame.error));
        }
        return;
      }

      case "harness.output": {
        const threadNamespace = this.env.THREAD_DO;
        if (!threadNamespace) return;
        await this.#enqueueStreamEvent(`harness:${frame.harnessId}`, () =>
          threadNamespace.getByName(frame.threadId).onHarnessOutput(frame),
        );
        return;
      }

      case "harness.exit": {
        const threadNamespace = this.env.THREAD_DO;
        if (!threadNamespace) return;
        await this.#enqueueStreamEvent(`harness:${frame.harnessId}`, () =>
          threadNamespace.getByName(frame.threadId).onHarnessExit(frame),
        );
        return;
      }

      case "pty.output": {
        const threadNamespace = this.env.THREAD_DO;
        if (!threadNamespace || frame.threadId === null) return;
        const threadId = frame.threadId;
        await this.#enqueueStreamEvent(`pty:${frame.ptyId}`, () =>
          threadNamespace.getByName(threadId).onPtyOutput({
            ptyId: frame.ptyId,
            threadId,
            seq: frame.seq,
            data: frame.data,
          }),
        );
        return;
      }

      case "pty.exit": {
        const threadNamespace = this.env.THREAD_DO;
        if (!threadNamespace || frame.threadId === null) return;
        const threadId = frame.threadId;
        await this.#enqueueStreamEvent(`pty:${frame.ptyId}`, () =>
          threadNamespace.getByName(threadId).onPtyExit({
            ptyId: frame.ptyId,
            threadId,
            seq: frame.seq,
            exitCode: frame.exitCode,
            signal: frame.signal,
          }),
        );
        return;
      }

      case "host.mcp.request": {
        const threadNamespace = this.env.THREAD_DO;
        if (!threadNamespace) {
          this.#sendFrame(ws, {
            type: "host.mcp.response",
            callId: frame.callId,
            ok: false,
            error: "THREAD_DO binding unavailable",
          });
          return;
        }
        try {
          const result = await threadNamespace.getByName(frame.threadId).onMcpRequest(frame);
          this.#sendFrame(ws, {
            type: "host.mcp.response",
            callId: frame.callId,
            ok: true,
            result,
          });
        } catch (error) {
          this.#sendFrame(ws, {
            type: "host.mcp.response",
            callId: frame.callId,
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          });
        }
        return;
      }
    }
  }

  async call<T = unknown>(
    method: HostRpcMethod,
    params: unknown,
    timeoutMs = DEFAULT_RPC_TIMEOUT_MS,
  ): Promise<T> {
    const ws = this.#hostSocket();
    if (!ws) {
      throw new Error("Host Runner is offline");
    }
    const requestId = `rpc_${randomToken(12)}`;
    return await new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(requestId);
        reject(new Error(`Host RPC "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.#pending.set(requestId, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });
      try {
        this.#sendFrame(ws, {
          type: "host.rpc.request",
          requestId,
          method,
          params,
        });
      } catch (error) {
        this.#pending.delete(requestId);
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  spawnHarness(params: HarnessSpawnParams): Promise<HarnessSpawnResult> {
    return this.call<HarnessSpawnResult>("harness.spawn", params);
  }

  sendHarnessInput(params: HarnessSendParams): Promise<{ readonly ok: true }> {
    return this.call<{ readonly ok: true }>("harness.send", params);
  }

  resumeHarness(params: HarnessResumeParams): Promise<HarnessResumeResult> {
    return this.call<HarnessResumeResult>("harness.resume", params);
  }

  ackHarness(params: HarnessAckParams): Promise<{ readonly trimmedToSeq: number }> {
    return this.call<{ readonly trimmedToSeq: number }>("harness.ack", params);
  }

  killHarness(params: HarnessKillParams): Promise<{ readonly ok: true }> {
    return this.call<{ readonly ok: true }>("harness.kill", params);
  }

  ptySpawn(params: PtySpawnParams): Promise<PtySpawnResult> {
    return this.call<PtySpawnResult>("pty.spawn", params);
  }

  ptyWrite(params: PtyWriteParams): Promise<{ readonly ok: true }> {
    return this.call<{ readonly ok: true }>("pty.write", params);
  }

  ptyResize(params: PtyResizeParams): Promise<{ readonly ok: true }> {
    return this.call<{ readonly ok: true }>("pty.resize", params);
  }

  ptyResume(params: PtyResumeParams): Promise<PtyResumeResult> {
    return this.call<PtyResumeResult>("pty.resume", params);
  }

  ptyAck(params: PtyAckParams): Promise<{ readonly trimmedToSeq: number }> {
    return this.call<{ readonly trimmedToSeq: number }>("pty.ack", params);
  }

  ptyKill(params: PtyKillParams): Promise<{ readonly ok: true }> {
    return this.call<{ readonly ok: true }>("pty.kill", params);
  }

  ptyList(): Promise<{ readonly ptys: ReadonlyArray<ActivePtySummary> }> {
    return this.call<{ readonly ptys: ReadonlyArray<ActivePtySummary> }>("pty.list", {});
  }

  fsList(params: FsListParams): Promise<{ readonly entries: ReadonlyArray<FsListEntry> }> {
    return this.call<{ readonly entries: ReadonlyArray<FsListEntry> }>("fs.list", params);
  }

  fsRead(params: FsReadParams): Promise<{
    readonly content: string;
    readonly truncated: boolean;
    readonly byteLength: number;
  }> {
    return this.call("fs.read", params);
  }

  fsWrite(params: FsWriteParams): Promise<{ readonly byteLength: number }> {
    return this.call("fs.write", params);
  }

  fsSearch(params: FsSearchParams): Promise<{
    readonly matches: ReadonlyArray<FsSearchMatch>;
    readonly truncated: boolean;
  }> {
    return this.call("fs.search", params);
  }

  gitStatus(params: GitStatusParams): Promise<{
    readonly branch: string;
    readonly clean: boolean;
    readonly files: ReadonlyArray<{ readonly path: string; readonly status: string }>;
  }> {
    return this.call("git.status", params);
  }

  gitDiff(params: GitDiffParams): Promise<{
    readonly diff: string;
    readonly truncated: boolean;
  }> {
    return this.call("git.diff", params);
  }

  gitBranches(params: GitBranchesParams): Promise<{
    readonly current: string;
    readonly branches: ReadonlyArray<string>;
  }> {
    return this.call("git.branches", params);
  }

  gitWorktreeCreate(params: GitWorktreeCreateParams): Promise<{
    readonly worktreePath: string;
    readonly branch: string;
  }> {
    return this.call("git.worktreeCreate", params);
  }

  gitWorktreeRemove(params: GitWorktreeRemoveParams): Promise<{ readonly removed: true }> {
    return this.call("git.worktreeRemove", params);
  }

  gitCheckpointCapture(params: GitCheckpointCaptureParams): Promise<{
    readonly commitSha: string;
    readonly refName: string;
  }> {
    return this.call("git.checkpointCapture", params);
  }

  gitCheckpointRestore(params: GitCheckpointRestoreParams): Promise<{ readonly restored: true }> {
    return this.call("git.checkpointRestore", params);
  }

  discoverProviders(): Promise<{ readonly providers: ReadonlyArray<DiscoveredHostProvider> }> {
    return this.call("host.discoverProviders", {});
  }

  prioritizeMigration(threadId: ThreadId): Promise<MigratePrioritizeResult> {
    return this.call<MigratePrioritizeResult>("migrate.prioritize", { threadId });
  }

  getMigrationStatus(): Promise<HostMigrationProgress | null> {
    return this.call<HostMigrationProgress | null>("migrate.status", {});
  }
}
