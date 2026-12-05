import { Workspace, type DurableObjectStorageLike } from "@cloudflare/computer";
import { createGitClient } from "@cloudflare/computer/git";
import { Files } from "@cloudflare/sandbox";
import {
  createRegistry,
  Harness,
  type ConversationView,
  type EntryRecord,
  type LiveState,
} from "@earendil-works/pi-durable";
import {
  ORCHESTRATION_V2_WS_METHODS,
  retainedTerminalHistory,
  WS_METHODS,
} from "@t3tools/contracts";
import { PiHarness, ROOT_SESSION } from "agents/harness/pi";
import { Lifecycle } from "agents/lifecycle";
import { DurableObject } from "cloudflare:workers";
import { runSqlMigrations, type SqlMigration } from "../db/migrate.ts";
import { orgMemberStub, orgStub, workspaceHubStub, type AppEnv } from "../env.ts";
import {
  buildDurablePiServerConfig,
  createDurablePiModels,
  DURABLE_PI_DEFAULT_MODEL_SLUG,
  parseDurablePiModelSlug,
} from "../lib/durable-pi-models.ts";
import {
  buildDurablePiProjectionAndShell,
  extractLiveStateFromView,
  type DurablePiThreadMeta,
} from "../lib/durable-pi-protocol.ts";
import {
  createDurablePiExtension,
  isExcludedSyncPath,
  resolveWorkspacePath,
  runHybridBash,
  WORKSPACE_SYNC_EXCLUDES,
  type DurablePiToolHost,
} from "../lib/durable-pi-tools.ts";
import { emitLog } from "../lib/observability.ts";
import { mintSandboxBrokerToken } from "../lib/sandbox-broker.ts";
import { hubIdForUserOrg } from "../lib/sandbox-ids.ts";
import { handleWispWebSocketUpgrade } from "../lib/wisp-server.ts";
import type {
  DaemonLaunchContext,
  SandboxPerfDiagnostics,
  SandboxPersistenceStatus,
  SandboxPersistResult,
  VmPerfEvent,
} from "./sandbox-vm-do.ts";

const DEFAULT_SCRATCH_WORKSPACE_DIR = "/workspace/scratch";
const CONTAINER_INSTANCE = "standard-4" as const;
const CONTAINER_IDLE_LIMIT_MS = 5 * 60 * 1000;
const CONTAINER_INACTIVITY_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_CONTAINER_EXEC_TIMEOUT_MS = 120 * 1000;
const MAX_CONTAINER_EXEC_TIMEOUT_MS = 10 * 60 * 1000;
const CONTAINER_SYNC_TIMEOUT_MS = 15 * 1000;
const MAX_SYNC_FILE_BYTES = 8 * 1024 * 1024;
const MAX_CONTAINER_SYNC_FILES = 200;
const MAX_CONTAINER_SYNC_TOTAL_BYTES = 16 * 1024 * 1024;
const MAX_GIT_SYNC_TOTAL_BYTES = 16 * 1024 * 1024;
const MAX_GIT_SYNC_FILES = 400;
const SYNC_BATCH_CONCURRENCY = 8;
const CONTAINER_READ_BATCH_BYTES = 2 * 1024 * 1024;
const WATCH_PUSH_MIN_INTERVAL_MS = 120;

const MIGRATIONS: ReadonlyArray<SqlMigration> = [
  {
    id: "001_durable_pi_thread_init",
    statements: [
      `CREATE TABLE IF NOT EXISTS durable_pi_thread_state (
        id TEXT PRIMARY KEY NOT NULL,
        org_id TEXT,
        user_id TEXT,
        thread_id TEXT,
        environment_id TEXT,
        project_id TEXT,
        project_title TEXT,
        repo_full_name TEXT,
        default_branch TEXT NOT NULL DEFAULT 'main',
        workspace_dir TEXT NOT NULL DEFAULT '/workspace/scratch',
        title TEXT NOT NULL DEFAULT 'New thread',
        model_slug TEXT NOT NULL DEFAULT 'cloudflare/@cf/zai-org/glm-4.7-flash',
        runtime_mode TEXT NOT NULL DEFAULT 'auto-accept-edits',
        interaction_mode TEXT NOT NULL DEFAULT 'default',
        branch TEXT,
        worktree_path TEXT,
        broker_origin TEXT,
        broker_token TEXT,
        cached_settings_json TEXT,
        cached_keybindings_json TEXT,
        prewarmed_only INTEGER NOT NULL DEFAULT 0,
        repo_cloned INTEGER NOT NULL DEFAULT 0,
        seq INTEGER NOT NULL DEFAULT 0,
        container_last_used_at INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL DEFAULT 0,
        archived_at INTEGER,
        deleted_at INTEGER,
        pinned_at INTEGER,
        settled_at INTEGER,
        settled_override TEXT,
        last_visited_at INTEGER
      )`,
      `CREATE TABLE IF NOT EXISTS durable_pi_perf_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        phase TEXT NOT NULL,
        duration_ms INTEGER NOT NULL,
        ok INTEGER NOT NULL DEFAULT 1,
        detail TEXT
      )`,
    ],
  },
  {
    id: "002_durable_pi_user_message_ids",
    statements: [
      `CREATE TABLE IF NOT EXISTS durable_pi_user_message_ids (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        message_id TEXT NOT NULL UNIQUE
      )`,
    ],
  },
];

type DurablePiStateRow = {
  org_id: string | null;
  user_id: string | null;
  thread_id: string | null;
  environment_id: string | null;
  project_id: string | null;
  project_title: string | null;
  repo_full_name: string | null;
  default_branch: string;
  workspace_dir: string;
  title: string;
  model_slug: string;
  runtime_mode: string;
  interaction_mode: string;
  branch: string | null;
  worktree_path: string | null;
  broker_origin: string | null;
  broker_token: string | null;
  cached_settings_json: string | null;
  cached_keybindings_json: string | null;
  prewarmed_only: number;
  repo_cloned: number;
  seq: number;
  container_last_used_at: number;
  created_at: number;
  updated_at: number;
  archived_at: number | null;
  deleted_at: number | null;
  pinned_at: number | null;
  settled_at: number | null;
  settled_override: string | null;
  last_visited_at: number | null;
};

interface ConnectedWsClient {
  readonly ws: WebSocket;
  readonly threadSubReqIds: Set<number>;
  readonly vcsStatusSubReqIds: Map<number, string>;
  readonly vcsBranchSubReqIds: Map<number, string>;
  readonly terminalAttachSubReqIds: Map<number, string>;
  readonly terminalMetaSubReqIds: Set<number>;
}

interface BrowserTerminalSessionState {
  readonly threadId: string;
  readonly terminalId: string;
  cwd: string;
  cols: number;
  rows: number;
  status: "starting" | "running" | "exited" | "error";
  pid: number | null;
  history: string;
  sequence: number;
  exitCode: number | null;
  exitSignal: number | null;
  label: string;
  updatedAt: string;
  error?: string;
}

interface PendingBrowserSandboxCall {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface AttachedBrowserSandboxRunner {
  readonly ws: WebSocket;
  runnerId: string;
  cellId: string;
  workspaceDir: string;
  ready: boolean;
  readonly readyPromise: Promise<void>;
  readonly resolveReady: () => void;
  readonly rejectReady: (err: Error) => void;
  readonly attachedAt: number;
}

function normalizeRuntimeMode(
  raw: unknown,
): "approval-required" | "auto-accept-edits" | "auto" | "full-access" {
  if (
    raw === "approval-required" ||
    raw === "auto-accept-edits" ||
    raw === "auto" ||
    raw === "full-access"
  ) {
    return raw;
  }
  return "auto-accept-edits";
}

function normalizeInteractionMode(raw: unknown): "default" | "plan" {
  return raw === "plan" ? "plan" : "default";
}

function sendWsJson(ws: WebSocket, payload: unknown): void {
  if (ws.readyState !== 1) return;
  try {
    ws.send(JSON.stringify(payload));
  } catch {
    // ignore closed socket write
  }
}

function sendRpcSuccess(ws: WebSocket, requestId: number, value: unknown): void {
  sendWsJson(ws, {
    _tag: "Exit",
    requestId,
    exit: { _tag: "Success", value: value === undefined ? null : value },
  });
}

function sendRpcFailure(ws: WebSocket, requestId: number, message: string): void {
  sendWsJson(ws, {
    _tag: "Exit",
    requestId,
    exit: {
      _tag: "Failure",
      cause: [{ _tag: "Die", defect: message }],
    },
  });
}

function sendRpcChunk(ws: WebSocket, requestId: number, values: ReadonlyArray<unknown>): void {
  sendWsJson(ws, {
    _tag: "Chunk",
    requestId,
    values,
  });
}

function extractModelSlugFromSelection(selection: unknown): string | null {
  if (!selection || typeof selection !== "object") return null;
  const model = (selection as Record<string, unknown>).model;
  return typeof model === "string" && model.trim().length > 0 ? model.trim() : null;
}

function shellSingleQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * Durable Object-native T3 Code thread runtime powered by Cloudflare `PiHarness`
 * (`@earendil-works/pi-durable`), `@cloudflare/computer` (SQLite VFS + `isomorphic-git`),
 * `just-bash` fast-path execution inside the DO, and lazy on-demand Cloudflare Container
 * escalation when native Linux toolchains are required.
 */
export class DurablePiThreadDO extends DurableObject<AppEnv> {
  private readonly container: Container | null;
  private readonly containerFiles: Files | null;
  private readonly workspace: Workspace;
  private readonly harness: PiHarness;
  private readonly lifecycle: Lifecycle<AppEnv>;
  private readonly wsClients = new Set<ConnectedWsClient>();
  private browserSandboxRunner: AttachedBrowserSandboxRunner | null = null;
  private readonly browserAttachWaiters: Array<(runner: AttachedBrowserSandboxRunner) => void> = [];
  private readonly pendingBrowserCalls = new Map<string, PendingBrowserSandboxCall>();
  private readonly browserTerminals = new Map<string, BrowserTerminalSessionState>();
  private readonly syncedContainerHashes = new Map<string, string>();
  private watchAbort: AbortController | null = null;
  private watchRunning = false;
  private lastWatchBroadcastAt = 0;
  private pendingWatchView: ConversationView | null = null;
  private watchFlushTimer: ReturnType<typeof setTimeout> | null = null;
  private lastShellSyncSignature = "";
  private repoClonePromise: Promise<void> | null = null;
  private containerSyncLock: Promise<unknown> = Promise.resolve();
  private lastWorkspaceMutationAt = 0;
  private lastSyncedToContainerAt = 0;
  private modelsRegistry: ReturnType<typeof createDurablePiModels>["models"] | null = null;
  private readonly toolHost: DurablePiToolHost;

  constructor(ctx: DurableObjectState, env: AppEnv) {
    super(ctx, env);
    this.container = ctx.container ?? null;
    this.containerFiles = this.container ? new Files(this.container) : null;

    this.workspace = new Workspace({
      storage: ctx.storage as unknown as DurableObjectStorageLike,
      git: createGitClient({
        fetch: this.makeAuthenticatedGitFetch(),
      }),
      defaultGitIdentity: {
        name: "Dockyard 7",
        email: "dockyard7@users.noreply.d7.semistrict.com",
      },
    });

    const toolHost: DurablePiToolHost = {
      getWorkspace: () => this.workspace,
      getWorkspaceRoot: () => this.readState().workspace_dir || DEFAULT_SCRATCH_WORKSPACE_DIR,
      getRepoInfo: () => {
        const s = this.readState();
        return {
          repoFullName: s.repo_full_name,
          defaultBranch: s.default_branch || "main",
        };
      },
      hasContainerBackend: () => Boolean(this.container && this.containerFiles),
      hasBrowserSandbox: () => this.hasAttachedBrowserSandbox(),
      callBrowserSandbox: <T = unknown>(
        tool: string,
        args: Record<string, unknown>,
        timeoutMs?: number,
      ) => this.callBrowserSandbox<T>(tool, args, timeoutMs),
      execInContainer: (input) => this.execInEscalatedContainer(input),
      onWorkspaceMutated: () => {
        this.lastWorkspaceMutationAt = Date.now();
        this.updateState({ updatedAt: this.lastWorkspaceMutationAt });
      },
    };
    this.toolHost = toolHost;

    this.harness = new PiHarness({
      agentName: "dockyard7-durable-pi",
      defaults: {
        model: parseDurablePiModelSlug(DURABLE_PI_DEFAULT_MODEL_SLUG),
      },
      harness: async ({ storage, context, instrument }) => {
        const { models } = createDurablePiModels(this.env, () => {
          const s = this.readState();
          if (!s.org_id || !s.user_id) return null;
          return { orgId: s.org_id, userId: s.user_id };
        });
        this.modelsRegistry = models;
        const registry = createRegistry();
        registry.install(createDurablePiExtension(toolHost));
        return Harness.open(
          storage,
          instrument({
            models,
            registry,
          }),
          context,
        );
      },
    });

    this.lifecycle = new Lifecycle<AppEnv>(this).use(this.harness);

    ctx.blockConcurrencyWhile(async () => {
      runSqlMigrations(this.ctx.storage.sql, MIGRATIONS);
    });
  }

  private readState(): DurablePiStateRow {
    const existing = this.ctx.storage.sql
      .exec<DurablePiStateRow>("SELECT * FROM durable_pi_thread_state WHERE id = 'primary'")
      .toArray()[0];
    if (existing) return existing;
    const now = Date.now();
    this.ctx.storage.sql.exec(
      `INSERT INTO durable_pi_thread_state (id, created_at, updated_at) VALUES ('primary', ?, ?)`,
      now,
      now,
    );
    return this.ctx.storage.sql
      .exec<DurablePiStateRow>("SELECT * FROM durable_pi_thread_state WHERE id = 'primary'")
      .toArray()[0]!;
  }

  private updateState(patch: {
    readonly orgId?: string | null;
    readonly userId?: string | null;
    readonly threadId?: string | null;
    readonly environmentId?: string | null;
    readonly projectId?: string | null;
    readonly projectTitle?: string | null;
    readonly repoFullName?: string | null;
    readonly defaultBranch?: string;
    readonly workspaceDir?: string;
    readonly title?: string;
    readonly modelSlug?: string;
    readonly runtimeMode?: string;
    readonly interactionMode?: string;
    readonly branch?: string | null;
    readonly worktreePath?: string | null;
    readonly brokerOrigin?: string | null;
    readonly brokerToken?: string | null;
    readonly cachedSettingsJson?: string | null;
    readonly cachedKeybindingsJson?: string | null;
    readonly prewarmedOnly?: boolean;
    readonly repoCloned?: boolean;
    readonly seq?: number;
    readonly containerLastUsedAt?: number;
    readonly updatedAt?: number;
    readonly archivedAt?: number | null;
    readonly deletedAt?: number | null;
    readonly pinnedAt?: number | null;
    readonly settledAt?: number | null;
    readonly settledOverride?: "settled" | "active" | null;
    readonly lastVisitedAt?: number | null;
  }): DurablePiStateRow {
    const prev = this.readState();
    const now = patch.updatedAt ?? Date.now();
    this.ctx.storage.sql.exec(
      `UPDATE durable_pi_thread_state SET
         org_id = ?,
         user_id = ?,
         thread_id = ?,
         environment_id = ?,
         project_id = ?,
         project_title = ?,
         repo_full_name = ?,
         default_branch = ?,
         workspace_dir = ?,
         title = ?,
         model_slug = ?,
         runtime_mode = ?,
         interaction_mode = ?,
         branch = ?,
         worktree_path = ?,
         broker_origin = ?,
         broker_token = ?,
         cached_settings_json = ?,
         cached_keybindings_json = ?,
         prewarmed_only = ?,
         repo_cloned = ?,
         seq = ?,
         container_last_used_at = ?,
         updated_at = ?,
         archived_at = ?,
         deleted_at = ?,
         pinned_at = ?,
         settled_at = ?,
         settled_override = ?,
         last_visited_at = ?
       WHERE id = 'primary'`,
      patch.orgId !== undefined ? patch.orgId : prev.org_id,
      patch.userId !== undefined ? patch.userId : prev.user_id,
      patch.threadId !== undefined ? patch.threadId : prev.thread_id,
      patch.environmentId !== undefined ? patch.environmentId : prev.environment_id,
      patch.projectId !== undefined ? patch.projectId : prev.project_id,
      patch.projectTitle !== undefined ? patch.projectTitle : prev.project_title,
      patch.repoFullName !== undefined ? patch.repoFullName : prev.repo_full_name,
      patch.defaultBranch !== undefined ? patch.defaultBranch : prev.default_branch,
      patch.workspaceDir !== undefined ? patch.workspaceDir : prev.workspace_dir,
      patch.title !== undefined ? patch.title : prev.title,
      patch.modelSlug !== undefined ? patch.modelSlug : prev.model_slug,
      patch.runtimeMode !== undefined ? patch.runtimeMode : prev.runtime_mode,
      patch.interactionMode !== undefined ? patch.interactionMode : prev.interaction_mode,
      patch.branch !== undefined ? patch.branch : prev.branch,
      patch.worktreePath !== undefined ? patch.worktreePath : prev.worktree_path,
      patch.brokerOrigin !== undefined ? patch.brokerOrigin : prev.broker_origin,
      patch.brokerToken !== undefined ? patch.brokerToken : prev.broker_token,
      patch.cachedSettingsJson !== undefined ? patch.cachedSettingsJson : prev.cached_settings_json,
      patch.cachedKeybindingsJson !== undefined
        ? patch.cachedKeybindingsJson
        : prev.cached_keybindings_json,
      patch.prewarmedOnly !== undefined ? (patch.prewarmedOnly ? 1 : 0) : prev.prewarmed_only,
      patch.repoCloned !== undefined ? (patch.repoCloned ? 1 : 0) : prev.repo_cloned,
      patch.seq !== undefined ? patch.seq : prev.seq,
      patch.containerLastUsedAt !== undefined
        ? patch.containerLastUsedAt
        : prev.container_last_used_at,
      now,
      patch.archivedAt !== undefined ? patch.archivedAt : prev.archived_at,
      patch.deletedAt !== undefined ? patch.deletedAt : prev.deleted_at,
      patch.pinnedAt !== undefined ? patch.pinnedAt : prev.pinned_at,
      patch.settledAt !== undefined ? patch.settledAt : prev.settled_at,
      patch.settledOverride !== undefined ? patch.settledOverride : prev.settled_override,
      patch.lastVisitedAt !== undefined ? patch.lastVisitedAt : prev.last_visited_at,
    );
    return this.readState();
  }

  private bumpSeq(): number {
    const next = this.readState().seq + 1;
    this.updateState({ seq: next });
    return next;
  }

  private recordPerfEvent(phase: string, durationMs: number, ok: boolean, detail?: string): void {
    const rounded = Math.max(0, Math.round(durationMs));
    try {
      this.ctx.storage.sql.exec(
        `INSERT INTO durable_pi_perf_events (ts, phase, duration_ms, ok, detail) VALUES (?, ?, ?, ?, ?)`,
        Date.now(),
        phase,
        rounded,
        ok ? 1 : 0,
        detail ?? null,
      );
      this.ctx.storage.sql.exec(
        `DELETE FROM durable_pi_perf_events WHERE id <= (SELECT MAX(id) - 200 FROM durable_pi_perf_events)`,
      );
    } catch {
      // ignore perf ring-buffer write errors
    }
    const s = this.readState();
    emitLog(ok ? "info" : "warn", "dockyard.durable_pi.perf", {
      doId: this.ctx.id.toString().slice(0, 16),
      threadId: s.thread_id,
      orgId: s.org_id,
      phase,
      durationMs: rounded,
      ok,
      ...(detail ? { detail } : {}),
    });
  }

  private readPerfEvents(limit = 50): Array<VmPerfEvent> {
    return this.ctx.storage.sql
      .exec<{
        ts: number;
        phase: string;
        duration_ms: number;
        ok: number;
        detail: string | null;
      }>(
        `SELECT ts, phase, duration_ms, ok, detail FROM durable_pi_perf_events ORDER BY id DESC LIMIT ?`,
        limit,
      )
      .toArray()
      .map((row) => ({
        ts: row.ts,
        phase: row.phase,
        durationMs: row.duration_ms,
        ok: row.ok === 1,
        detail: row.detail,
      }));
  }

  private recordClientUserMessageId(messageId: string | undefined): void {
    const trimmed = messageId?.trim();
    if (!trimmed) return;
    try {
      this.ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO durable_pi_user_message_ids (message_id) VALUES (?)`,
        trimmed,
      );
    } catch {
      // ignore duplicate or storage error
    }
  }

  private clearClientUserMessageIds(): void {
    try {
      this.ctx.storage.sql.exec(`DELETE FROM durable_pi_user_message_ids`);
    } catch {
      // ignore
    }
  }

  private readClientUserMessageIds(): Array<string> {
    try {
      return this.ctx.storage.sql
        .exec<{ message_id: string }>(
          `SELECT message_id FROM durable_pi_user_message_ids ORDER BY seq ASC`,
        )
        .toArray()
        .map((row) => row.message_id);
    } catch {
      return [];
    }
  }

  private toThreadMeta(row = this.readState()): DurablePiThreadMeta {
    return {
      threadId: row.thread_id ?? `thr_${this.ctx.id.toString().slice(0, 16)}`,
      projectId: row.project_id ?? "prj_scratch",
      title: row.title || "New thread",
      modelSlug: row.model_slug || DURABLE_PI_DEFAULT_MODEL_SLUG,
      runtimeMode: normalizeRuntimeMode(row.runtime_mode),
      interactionMode: normalizeInteractionMode(row.interaction_mode),
      branch: row.branch,
      worktreePath: row.worktree_path,
      workspaceDir: row.workspace_dir || DEFAULT_SCRATCH_WORKSPACE_DIR,
      userMessageIds: this.readClientUserMessageIds(),
      createdAt: row.created_at || Date.now(),
      updatedAt: row.updated_at || Date.now(),
      archivedAt: row.archived_at,
      deletedAt: row.deleted_at,
      pinnedAt: row.pinned_at,
      settledAt: row.settled_at,
      settledOverride:
        row.settled_override === "settled" || row.settled_override === "active"
          ? row.settled_override
          : null,
      lastVisitedAt: row.last_visited_at,
    };
  }

  // ── Git Auth & Workspace Repo Bootstrap ──────────────────────────────────

  private makeAuthenticatedGitFetch(): typeof globalThis.fetch {
    return async (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      if (url.hostname.toLowerCase() === "github.com" && !req.headers.has("authorization")) {
        const s = this.readState();
        if (s.org_id && s.repo_full_name) {
          const leased = await orgStub(this.env, s.org_id)
            .mintGitToken({
              repoFullName: s.repo_full_name,
              ...(s.user_id ? { fallbackUserId: s.user_id } : {}),
            })
            .catch(() => null);
          if (leased?.token) {
            const headers = new Headers(req.headers);
            headers.set(
              "Authorization",
              `Basic ${btoa(`${leased.username || "x-access-token"}:${leased.token}`)}`,
            );
            return fetch(new Request(req, { headers }));
          }
        }
      }
      return fetch(req);
    };
  }

  private async workspaceExists(path: string): Promise<boolean> {
    try {
      await this.workspace.fs.stat(path);
      return true;
    } catch {
      return false;
    }
  }

  private async workspaceStatOrNull(path: string) {
    try {
      return await this.workspace.fs.stat(path);
    } catch {
      return null;
    }
  }

  private hasAttachedBrowserSandbox(): boolean {
    return Boolean(this.browserSandboxRunner && this.browserSandboxRunner.ws.readyState === 1);
  }

  private async waitForBrowserRunnerAttachment(
    maxWaitMs = 15_000,
  ): Promise<AttachedBrowserSandboxRunner | null> {
    if (this.browserSandboxRunner && this.browserSandboxRunner.ws.readyState === 1) {
      return this.browserSandboxRunner;
    }
    return new Promise<AttachedBrowserSandboxRunner | null>((resolve) => {
      const onAttach = (runner: AttachedBrowserSandboxRunner) => {
        clearTimeout(timer);
        resolve(runner);
      };
      const timer = setTimeout(() => {
        const idx = this.browserAttachWaiters.indexOf(onAttach);
        if (idx >= 0) this.browserAttachWaiters.splice(idx, 1);
        resolve(null);
      }, maxWaitMs);
      this.browserAttachWaiters.push(onAttach);
    });
  }

  private async waitForBrowserSandboxReady(
    runner: AttachedBrowserSandboxRunner,
    maxWaitMs = 90_000,
  ): Promise<void> {
    if (runner.ready) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      await Promise.race([
        runner.readyPromise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("Timed out waiting for browser unkernel VM to finish booting.")),
            maxWaitMs,
          );
        }),
      ]);
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  private rejectAllPendingBrowserCalls(reason: string): void {
    for (const [callId, pending] of this.pendingBrowserCalls.entries()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(reason));
      this.pendingBrowserCalls.delete(callId);
    }
  }

  private buildBrowserTerminalSnapshot(term: BrowserTerminalSessionState) {
    return {
      threadId: term.threadId,
      terminalId: term.terminalId,
      cwd: term.cwd,
      worktreePath: null,
      status: term.status,
      pid: term.pid,
      history: term.history,
      exitCode: term.exitCode,
      exitSignal: term.exitSignal,
      label: term.label,
      updatedAt: term.updatedAt,
      sequence: term.sequence,
      cols: term.cols,
      rows: term.rows,
      ...(term.error ? { error: term.error } : {}),
    };
  }

  private buildBrowserTerminalSummary(term: BrowserTerminalSessionState) {
    return {
      threadId: term.threadId,
      terminalId: term.terminalId,
      cwd: term.cwd,
      worktreePath: null,
      status: term.status,
      pid: term.pid,
      exitCode: term.exitCode,
      exitSignal: term.exitSignal,
      hasRunningSubprocess: false,
      label: term.label,
      updatedAt: term.updatedAt,
    };
  }

  private listBrowserTerminalSummaries() {
    return [...this.browserTerminals.values()].map((t) => this.buildBrowserTerminalSummary(t));
  }

  private broadcastBrowserTerminalEvent(terminalId: string, event: Record<string, unknown>): void {
    for (const client of this.wsClients) {
      if (client.ws.readyState !== 1) continue;
      for (const [reqId, subTerminalId] of client.terminalAttachSubReqIds.entries()) {
        if (subTerminalId === terminalId) {
          sendRpcChunk(client.ws, reqId, [event]);
        }
      }
    }
  }

  private broadcastBrowserTerminalMetadata(event: Record<string, unknown>): void {
    for (const client of this.wsClients) {
      if (client.ws.readyState !== 1) continue;
      for (const reqId of client.terminalMetaSubReqIds) {
        sendRpcChunk(client.ws, reqId, [event]);
      }
    }
  }

  private handleBrowserTerminalWorkerEvent(msg: Record<string, unknown>): void {
    const terminalId = typeof msg.terminalId === "string" ? msg.terminalId : "";
    const kind = typeof msg.kind === "string" ? msg.kind : "";
    if (!terminalId || !kind) return;
    const term = this.browserTerminals.get(terminalId);
    if (!term) return;

    term.sequence += 1;
    term.updatedAt = new Date().toISOString();

    if (kind === "output") {
      const data = typeof msg.data === "string" ? msg.data : "";
      if (!data) return;
      term.history = retainedTerminalHistory(term.history + data, 256 * 1024);
      this.broadcastBrowserTerminalEvent(terminalId, {
        type: "output",
        threadId: term.threadId,
        terminalId: term.terminalId,
        sequence: term.sequence,
        data,
      });
      return;
    }

    if (kind === "exited") {
      term.status = "exited";
      term.exitCode = typeof msg.exitCode === "number" ? msg.exitCode : 0;
      term.exitSignal = typeof msg.exitSignal === "number" ? msg.exitSignal : null;
      this.broadcastBrowserTerminalEvent(terminalId, {
        type: "exited",
        threadId: term.threadId,
        terminalId: term.terminalId,
        sequence: term.sequence,
        exitCode: term.exitCode,
        exitSignal: term.exitSignal,
      });
      this.broadcastBrowserTerminalMetadata({
        type: "upsert",
        terminal: this.buildBrowserTerminalSummary(term),
      });
    }
  }

  private async ensureBrowserTerminal(input: {
    readonly threadId: string;
    readonly terminalId: string;
    readonly cwd?: string;
    readonly cols?: number;
    readonly rows?: number;
    readonly restartIfNotRunning?: boolean;
  }): Promise<BrowserTerminalSessionState> {
    const existing = this.browserTerminals.get(input.terminalId);
    if (
      existing &&
      existing.status === "running" &&
      this.browserSandboxRunner?.ready &&
      this.browserSandboxRunner.ws.readyState === 1
    ) {
      if (
        typeof input.cols === "number" &&
        typeof input.rows === "number" &&
        (existing.cols !== input.cols || existing.rows !== input.rows)
      ) {
        existing.cols = input.cols;
        existing.rows = input.rows;
        void this.callBrowserSandbox("terminal.resize", {
          terminalId: input.terminalId,
          cols: input.cols,
          rows: input.rows,
        }).catch(() => {});
      }
      return existing;
    }
    if (existing && existing.status === "exited" && !input.restartIfNotRunning) {
      return existing;
    }

    const runner = await this.waitForBrowserRunnerAttachment(15_000);
    if (!runner) {
      throw new Error(
        "No browser unkernel VM is attached to this thread (switch org sandbox backend to Browser Unkernel, Cloudflare Container, or Hotbed for interactive terminals).",
      );
    }
    await this.waitForBrowserSandboxReady(runner, 90_000);

    const state = this.readState();
    const cwd = input.cwd || state.workspace_dir || DEFAULT_SCRATCH_WORKSPACE_DIR;
    const cols = typeof input.cols === "number" && input.cols > 0 ? input.cols : 80;
    const rows = typeof input.rows === "number" && input.rows > 0 ? input.rows : 24;

    const spawned = await this.callBrowserSandbox<{
      readonly pid: number;
      readonly cols: number;
      readonly rows: number;
      readonly cwd: string;
      readonly label?: string;
    }>("terminal.open", {
      terminalId: input.terminalId,
      cwd,
      cols,
      rows,
    });

    const term: BrowserTerminalSessionState = {
      threadId: input.threadId || state.thread_id || "thread",
      terminalId: input.terminalId,
      cwd: spawned.cwd || cwd,
      cols: spawned.cols || cols,
      rows: spawned.rows || rows,
      status: "running",
      pid: typeof spawned.pid === "number" && spawned.pid > 0 ? spawned.pid : 1,
      history: existing?.history ?? "",
      sequence: (existing?.sequence ?? 0) + 1,
      exitCode: null,
      exitSignal: null,
      label: spawned.label || "sh",
      updatedAt: new Date().toISOString(),
    };
    this.browserTerminals.set(input.terminalId, term);
    this.broadcastBrowserTerminalMetadata({
      type: "upsert",
      terminal: this.buildBrowserTerminalSummary(term),
    });
    return term;
  }

  private async callBrowserSandbox<T>(
    tool: string,
    args: Record<string, unknown>,
    timeoutMs = 120_000,
  ): Promise<T> {
    const runner = this.browserSandboxRunner;
    if (!runner || runner.ws.readyState !== 1) {
      throw new Error("Browser unkernel sandbox is not attached.");
    }
    if (!runner.ready) {
      await this.waitForBrowserSandboxReady(runner, 90_000);
    }
    if (this.browserSandboxRunner !== runner || !runner.ready || runner.ws.readyState !== 1) {
      throw new Error("Browser unkernel sandbox disconnected before becoming ready.");
    }
    const callId = `bs_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
    const clampedTimeout = Math.min(Math.max(2_000, timeoutMs), MAX_CONTAINER_EXEC_TIMEOUT_MS);
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingBrowserCalls.delete(callId);
        reject(
          new Error(
            `Browser sandbox tool '${tool}' timed out after ${Math.round(clampedTimeout / 1000)}s.`,
          ),
        );
      }, clampedTimeout);
      this.pendingBrowserCalls.set(callId, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });
      try {
        runner.ws.send(JSON.stringify({ type: "tool.call", callId, tool, args }));
      } catch (err) {
        clearTimeout(timer);
        this.pendingBrowserCalls.delete(callId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private handleBrowserSandboxWsUpgrade(): Response {
    const pair = new WebSocketPair();
    const [clientSocket, serverSocket] = Object.values(pair) as [WebSocket, WebSocket];
    serverSocket.accept();

    if (this.browserSandboxRunner && this.browserSandboxRunner.ws !== serverSocket) {
      this.browserSandboxRunner.rejectReady(
        new Error("Browser sandbox session superseded by a newer tab."),
      );
      try {
        this.browserSandboxRunner.ws.close(1000, "superseded");
      } catch {
        // ignore
      }
      this.rejectAllPendingBrowserCalls("Browser sandbox session superseded by a newer tab.");
    }

    const s = this.readState();
    let resolveReady!: () => void;
    let rejectReady!: (err: Error) => void;
    const readyPromise = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    readyPromise.catch(() => {});

    const runner: AttachedBrowserSandboxRunner = {
      ws: serverSocket,
      runnerId: `runner_${crypto.randomUUID().slice(0, 8)}`,
      cellId: s.thread_id ? `thread:${s.thread_id}` : "",
      workspaceDir: s.workspace_dir || DEFAULT_SCRATCH_WORKSPACE_DIR,
      ready: false,
      readyPromise,
      resolveReady,
      rejectReady,
      attachedAt: Date.now(),
    };
    this.browserSandboxRunner = runner;
    for (const waiter of this.browserAttachWaiters.splice(0)) {
      waiter(runner);
    }

    sendWsJson(serverSocket, {
      type: "ack",
      threadId: s.thread_id,
      workspaceDir: runner.workspaceDir,
      repoFullName: s.repo_full_name,
      defaultBranch: s.default_branch || "main",
    });

    serverSocket.addEventListener("message", (evt) => {
      if (typeof evt.data !== "string") return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(evt.data) as Record<string, unknown>;
      } catch {
        return;
      }
      const msgType = typeof msg.type === "string" ? msg.type : "";
      if (msgType === "ready") {
        runner.ready = true;
        if (typeof msg.runnerId === "string" && msg.runnerId) runner.runnerId = msg.runnerId;
        if (typeof msg.cellId === "string" && msg.cellId) runner.cellId = msg.cellId;
        if (typeof msg.workspaceDir === "string" && msg.workspaceDir) {
          runner.workspaceDir = msg.workspaceDir;
        }
        runner.resolveReady();
        emitLog("info", "dockyard.durable_pi.browser_sandbox_attached", {
          threadId: this.readState().thread_id,
          runnerId: runner.runnerId,
          cellId: runner.cellId,
        });
        return;
      }
      if (msgType === "ping") {
        sendWsJson(serverSocket, { type: "pong" });
        return;
      }
      if (msgType === "terminal.event") {
        this.handleBrowserTerminalWorkerEvent(msg);
        return;
      }
      if (msgType === "tool.result") {
        const callId = typeof msg.callId === "string" ? msg.callId : "";
        const pending = this.pendingBrowserCalls.get(callId);
        if (!pending) return;
        this.pendingBrowserCalls.delete(callId);
        clearTimeout(pending.timer);
        if (msg.ok === true) {
          pending.resolve(msg.result);
        } else {
          pending.reject(
            new Error(typeof msg.error === "string" ? msg.error : "Browser sandbox tool failed."),
          );
        }
      }
    });

    const onDisconnect = () => {
      runner.rejectReady(new Error("Browser unkernel sandbox disconnected."));
      if (this.browserSandboxRunner === runner) {
        this.browserSandboxRunner = null;
        this.rejectAllPendingBrowserCalls("Browser unkernel sandbox disconnected.");
        for (const term of this.browserTerminals.values()) {
          if (term.status === "running") {
            term.status = "exited";
            term.sequence += 1;
            term.updatedAt = new Date().toISOString();
            this.broadcastBrowserTerminalEvent(term.terminalId, {
              type: "exited",
              threadId: term.threadId,
              terminalId: term.terminalId,
              sequence: term.sequence,
              exitCode: null,
              exitSignal: null,
            });
          }
        }
      }
    };
    serverSocket.addEventListener("close", onDisconnect);
    serverSocket.addEventListener("error", onDisconnect);

    return new Response(null, { status: 101, webSocket: clientSocket });
  }

  private async ensureWorkspaceDirAndRepo(): Promise<void> {
    if (this.hasAttachedBrowserSandbox()) {
      return;
    }
    const state = this.readState();
    const root = state.workspace_dir || DEFAULT_SCRATCH_WORKSPACE_DIR;
    await this.workspace.fs.mkdir(root, { recursive: true }).catch(() => {});

    if (!state.repo_full_name || state.repo_cloned === 1) {
      return;
    }
    if (this.repoClonePromise) {
      return this.repoClonePromise;
    }

    const work = (async () => {
      const hasGit = await this.workspaceExists(`${root}/.git`);
      if (hasGit) {
        this.updateState({ repoCloned: true });
        return;
      }
      const cloneStart = performance.now();
      try {
        const repoUrl = `https://github.com/${state.repo_full_name}.git`;
        await this.workspace.git.clone({
          url: repoUrl,
          dir: root,
          ref: state.default_branch || "main",
          depth: 1,
          singleBranch: true,
        });
        const branch =
          (await this.workspace.git.currentBranch({ dir: root }).catch(() => undefined)) ??
          state.default_branch ??
          "main";
        this.updateState({ repoCloned: true, branch });
        this.lastWorkspaceMutationAt = Date.now();
        this.recordPerfEvent(
          "durable_pi.git_clone",
          performance.now() - cloneStart,
          true,
          state.repo_full_name ?? undefined,
        );
      } catch (err) {
        this.recordPerfEvent(
          "durable_pi.git_clone",
          performance.now() - cloneStart,
          false,
          err instanceof Error ? err.message.slice(0, 200) : String(err),
        );
      }
    })().finally(() => {
      this.repoClonePromise = null;
    });

    this.repoClonePromise = work;
    return work;
  }

  // ── On-Demand Cloudflare Container Escalation & Bidirectional File Sync ──

  private async ensureEscalatedContainerRunning(): Promise<{
    readonly container: Container;
    readonly files: Files;
  }> {
    if (!this.container || !this.containerFiles) {
      throw new Error("Container backend is not configured on DurablePiThreadDO.");
    }
    if (!this.container.running) {
      const startMs = performance.now();
      const imageRef = this.container.images?.workspace;
      if (!imageRef) {
        throw new Error("Container image 'workspace' is not configured in cloudflare.config.ts.");
      }
      this.container.start({
        image: imageRef,
        enableInternet: true,
        instance: CONTAINER_INSTANCE,
      });
      const prep = await this.container.exec(["mkdir", "-p", "/workspace", "/var/lib/dockyard"]);
      await prep.output();
      this.syncedContainerHashes.clear();
      this.lastSyncedToContainerAt = 0;
      this.recordPerfEvent(
        "durable_pi.container_escalate",
        performance.now() - startMs,
        true,
        CONTAINER_INSTANCE,
      );
    }
    await this.container.setInactivityTimeout(CONTAINER_INACTIVITY_TIMEOUT_MS).catch(() => {});
    this.updateState({ containerLastUsedAt: Date.now() });
    await this.ensureContainerIdleAlarm();
    return { container: this.container, files: this.containerFiles };
  }

  private async ensureContainerIdleAlarm(): Promise<void> {
    const existing = await this.ctx.storage.getAlarm();
    const target = Date.now() + CONTAINER_IDLE_LIMIT_MS;
    if (existing === null || existing > target) {
      await this.ctx.storage.setAlarm(target).catch(() => {});
    }
  }

  private async hashBytes(bytes: Uint8Array): Promise<string> {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const digest = await crypto.subtle.digest("SHA-256", copy);
    return [...new Uint8Array(digest)]
      .slice(0, 12)
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  }

  private async syncWorkspaceToContainer(
    container: Container,
    files: Files,
    root: string,
  ): Promise<void> {
    if (
      this.lastSyncedToContainerAt > 0 &&
      this.lastWorkspaceMutationAt <= this.lastSyncedToContainerAt
    ) {
      return;
    }
    await (await container.exec(["mkdir", "-p", root])).output();
    const excludeGlobs = [...WORKSPACE_SYNC_EXCLUDES].map((dir) => `${dir}/**`);
    const entries = await this.workspace.fs.find(root, undefined, {
      limit: 5_000,
      exclude: excludeGlobs,
    });
    const currentPaths = new Set<string>();
    const pendingWrites: Array<{
      readonly absPath: string;
      readonly bytes: Uint8Array;
      readonly hash: string;
      readonly executable: boolean;
    }> = [];
    let gitSyncedFiles = 0;
    let gitSyncedBytes = 0;

    for (const entry of entries) {
      if (entry.type !== "file") continue;
      const rel = entry.path.startsWith(`${root}/`)
        ? entry.path.slice(root.length + 1)
        : entry.path.replace(/^\/+/, "");
      if (!rel || isExcludedSyncPath(rel)) continue;
      const isGitFile = rel === ".git" || rel.startsWith(".git/");
      if (isGitFile && gitSyncedFiles >= MAX_GIT_SYNC_FILES) continue;
      const absPath = entry.path.startsWith("/") ? entry.path : `${root}/${rel}`;
      currentPaths.add(absPath);

      const stat = await this.workspaceStatOrNull(absPath);
      if (!stat || !stat.isFile || stat.size > MAX_SYNC_FILE_BYTES) continue;
      if (isGitFile) {
        if (gitSyncedBytes + stat.size > MAX_GIT_SYNC_TOTAL_BYTES) continue;
        gitSyncedFiles += 1;
        gitSyncedBytes += stat.size;
      }
      const stream = await this.workspace.fs.readFile(absPath);
      const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
      const hash = await this.hashBytes(bytes);
      if (this.syncedContainerHashes.get(absPath) === hash) continue;

      const hasShebang = bytes.length >= 2 && bytes[0] === 0x23 && bytes[1] === 0x21;
      const executable = !isGitFile && (((stat.mode ?? 0) & 0o111) !== 0 || hasShebang);
      pendingWrites.push({ absPath, bytes, hash, executable });
    }

    const createdDirs = new Set<string>([root]);
    const executablePaths: Array<string> = [];
    for (let i = 0; i < pendingWrites.length; i += SYNC_BATCH_CONCURRENCY) {
      const chunk = pendingWrites.slice(i, i + SYNC_BATCH_CONCURRENCY);
      await Promise.all(
        chunk.map(async (item) => {
          const parent = item.absPath.slice(0, item.absPath.lastIndexOf("/")) || "/";
          if (parent !== "/" && !createdDirs.has(parent)) {
            createdDirs.add(parent);
            await files.mkdir(parent, { recursive: true }).catch(() => {});
          }
          await files.writeFile(item.absPath, item.bytes);
          this.syncedContainerHashes.set(item.absPath, item.hash);
          if (item.executable) {
            executablePaths.push(item.absPath);
          }
        }),
      );
    }

    if (executablePaths.length > 0) {
      await (await container.exec(["chmod", "+x", ...executablePaths])).output().catch(() => {});
    }

    for (const oldPath of this.syncedContainerHashes.keys()) {
      if (!currentPaths.has(oldPath)) {
        await files.remove(oldPath, { force: true }).catch(() => {});
        this.syncedContainerHashes.delete(oldPath);
      }
    }
    this.lastSyncedToContainerAt = Date.now();
  }

  private async syncContainerToWorkspace(container: Container, root: string): Promise<void> {
    const syncAbort = new AbortController();
    const syncTimer = setTimeout(
      () => syncAbort.abort(new Error("Container sync timed out")),
      CONTAINER_SYNC_TIMEOUT_MS,
    );
    try {
      const scanScript = `
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const root = ${JSON.stringify(root)};
const excludes = new Set(${JSON.stringify([...WORKSPACE_SYNC_EXCLUDES, ".git"])});
const out = {};
let count = 0;
function walk(dir) {
  if (count >= 5000) return;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (count >= 5000) return;
    if (excludes.has(e.name)) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full);
    else if (e.isFile()) {
      try {
        const st = fs.statSync(full);
        if (st.size > ${MAX_SYNC_FILE_BYTES}) continue;
        const buf = fs.readFileSync(full);
        out[full] = {
          h: crypto.createHash("sha256").update(buf).digest("hex").slice(0, 24),
          s: st.size,
          x: (st.mode & 0o111) !== 0,
        };
        count += 1;
      } catch {}
    }
  }
}
walk(root);
process.stdout.write(JSON.stringify(out));
`;
      const scanProc = await container.exec(["node", "-e", scanScript], {
        signal: syncAbort.signal,
      });
      const scanOut = await scanProc.output();
      if (scanOut.exitCode !== 0) return;

      let remoteMeta: Record<
        string,
        { readonly h: string; readonly s: number; readonly x?: boolean }
      > = {};
      try {
        remoteMeta = JSON.parse(new TextDecoder().decode(scanOut.stdout)) as Record<
          string,
          { readonly h: string; readonly s: number; readonly x?: boolean }
        >;
      } catch {
        return;
      }

      const changed: Array<{
        readonly absPath: string;
        readonly hash: string;
        readonly size: number;
        readonly exec: boolean;
      }> = [];
      let plannedBytes = 0;
      for (const [absPath, info] of Object.entries(remoteMeta)) {
        if (this.syncedContainerHashes.get(absPath) === info.h) continue;
        if (changed.length >= MAX_CONTAINER_SYNC_FILES) break;
        if (plannedBytes + info.s > MAX_CONTAINER_SYNC_TOTAL_BYTES) continue;
        plannedBytes += info.s;
        changed.push({ absPath, hash: info.h, size: info.s, exec: Boolean(info.x) });
      }

      // Read changed files in batched node executions instead of one container.exec per file.
      let idx = 0;
      while (idx < changed.length) {
        const batch: typeof changed = [];
        let batchBytes = 0;
        while (idx < changed.length) {
          const item = changed[idx]!;
          if (batch.length > 0 && batchBytes + item.size > CONTAINER_READ_BATCH_BYTES) break;
          batch.push(item);
          batchBytes += item.size;
          idx += 1;
        }
        const paths = batch.map((b) => b.absPath);
        const readScript = `
const fs = require("node:fs");
const paths = ${JSON.stringify(paths)};
const out = {};
for (const p of paths) {
  try { out[p] = fs.readFileSync(p).toString("base64"); } catch {}
}
process.stdout.write(JSON.stringify(out));
`;
        const readProc = await container.exec(["node", "-e", readScript], {
          signal: syncAbort.signal,
        });
        const readOut = await readProc.output();
        if (readOut.exitCode !== 0) continue;
        let payload: Record<string, string> = {};
        try {
          payload = JSON.parse(new TextDecoder().decode(readOut.stdout)) as Record<string, string>;
        } catch {
          continue;
        }
        for (const item of batch) {
          const b64 = payload[item.absPath];
          if (typeof b64 !== "string") continue;
          const binary = atob(b64);
          const bytes = new Uint8Array(binary.length);
          for (let j = 0; j < binary.length; j += 1) {
            bytes[j] = binary.charCodeAt(j);
          }
          const parent = item.absPath.slice(0, item.absPath.lastIndexOf("/")) || "/";
          if (parent !== "/") {
            await this.workspace.fs.mkdir(parent, { recursive: true }).catch(() => {});
          }
          await this.workspace.fs.writeFile(item.absPath, bytes);
          if (item.exec) {
            await this.workspace.fs.chmod(item.absPath, 0o755).catch(() => {});
          }
          this.syncedContainerHashes.set(item.absPath, item.hash);
        }
      }

      for (const oldPath of this.syncedContainerHashes.keys()) {
        if (oldPath.includes("/.git/") || oldPath.endsWith("/.git")) continue;
        if (!(oldPath in remoteMeta)) {
          await this.workspace.fs.rm(oldPath, { force: true }).catch(() => {});
          this.syncedContainerHashes.delete(oldPath);
        }
      }
      this.lastSyncedToContainerAt = Date.now();
    } catch (err) {
      emitLog("warn", "dockyard.durable_pi.container_sync_skipped", {
        doId: this.ctx.id.toString().slice(0, 16),
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      clearTimeout(syncTimer);
    }
  }

  private execInEscalatedContainer(input: {
    readonly command: string;
    readonly cwd: string;
    readonly timeoutMs?: number;
  }): Promise<{ readonly stdout: string; readonly stderr: string; readonly exitCode: number }> {
    const run = this.containerSyncLock.then(async () => {
      const state = this.readState();
      const root = state.workspace_dir || DEFAULT_SCRATCH_WORKSPACE_DIR;
      const { container, files } = await this.ensureEscalatedContainerRunning();
      await this.syncWorkspaceToContainer(container, files, root);

      const freshBrokerToken =
        state.org_id && state.user_id
          ? await mintSandboxBrokerToken(
              this.env,
              {
                orgId: state.org_id,
                userId: state.user_id,
                threadId: state.thread_id || "durable-pi",
                repoFullName: state.repo_full_name ?? null,
              },
              15 * 60 * 1000,
            ).catch(() => state.broker_token)
          : state.broker_token;
      const env: Record<string, string> = {
        HOME: "/root",
        LANG: "C.UTF-8",
        IS_SANDBOX: "1",
        ...(state.broker_origin ? { DOCKYARD_BROKER_URL: state.broker_origin } : {}),
        ...(freshBrokerToken ? { DOCKYARD_BROKER_TOKEN: freshBrokerToken } : {}),
        ...(state.repo_full_name ? { DOCKYARD_REPO: state.repo_full_name } : {}),
      };
      const effectiveTimeoutMs = Math.min(
        Math.max(1_000, input.timeoutMs ?? DEFAULT_CONTAINER_EXEC_TIMEOUT_MS),
        MAX_CONTAINER_EXEC_TIMEOUT_MS,
      );
      const abort = new AbortController();
      const timer = setTimeout(
        () => abort.abort(new Error(`Container command timed out after ${effectiveTimeoutMs}ms`)),
        effectiveTimeoutMs,
      );
      try {
        const proc = await container.exec(
          [
            "/bin/bash",
            "-lc",
            `mkdir -p ${shellSingleQuote(input.cwd)} && cd ${shellSingleQuote(input.cwd)} && ${input.command}`,
          ],
          {
            env,
            signal: abort.signal,
          },
        );
        const out = await proc.output();
        const decoder = new TextDecoder();
        await this.syncContainerToWorkspace(container, root);
        return {
          stdout: decoder.decode(out.stdout),
          stderr: decoder.decode(out.stderr),
          exitCode: out.exitCode,
        };
      } catch (err) {
        if (abort.signal.aborted) {
          return {
            stdout: "",
            stderr: `Command timed out after ${Math.round(effectiveTimeoutMs / 1000)}s.`,
            exitCode: 124,
          };
        }
        throw err;
      } finally {
        clearTimeout(timer);
      }
    });
    this.containerSyncLock = run.catch(() => {});
    return run;
  }

  // ── Live PiHarness Watch & Hub Shell Sync ────────────────────────────────

  private async computeCurrentSnapshot(): Promise<{
    readonly encodedProjection: Record<string, unknown>;
    readonly encodedShell: Record<string, unknown>;
    readonly live: LiveState | null;
    readonly entries: ReadonlyArray<EntryRecord>;
  }> {
    await this.lifecycle.start();
    const session = this.harness.session(ROOT_SESSION);
    let entries: ReadonlyArray<EntryRecord> = [];
    let live: LiveState | null = null;
    try {
      const handle = await session.watch({ min: 200, max: 400 });
      try {
        live = extractLiveStateFromView(handle.value);
        entries = handle.value.entries;
      } finally {
        await handle.stop().catch(() => {});
      }
    } catch {
      // root session may not be created yet
    }
    const built = buildDurablePiProjectionAndShell({
      meta: this.toThreadMeta(),
      entries,
      live,
    });
    return {
      encodedProjection: built.encodedProjection,
      encodedShell: built.encodedShell,
      live,
      entries,
    };
  }

  private async broadcastProjectionFromView(view?: ConversationView | null): Promise<void> {
    let entries: ReadonlyArray<EntryRecord>;
    let live: LiveState | null;
    if (view) {
      entries = view.entries;
      live = extractLiveStateFromView(view);
    } else {
      const snap = await this.computeCurrentSnapshot();
      entries = snap.entries;
      live = snap.live;
    }

    const built = buildDurablePiProjectionAndShell({
      meta: this.toThreadMeta(),
      entries,
      live,
    });
    const seq = this.bumpSeq();
    const snapshotFrame = {
      kind: "snapshot",
      snapshotSequence: seq,
      projection: built.encodedProjection,
    };

    for (const client of this.wsClients) {
      if (client.ws.readyState !== 1) continue;
      for (const reqId of client.threadSubReqIds) {
        sendRpcChunk(client.ws, reqId, [snapshotFrame]);
      }
    }

    this.scheduleHubShellSync(built.encodedShell, live);
  }

  private scheduleHubShellSync(
    encodedShell: Record<string, unknown>,
    live: LiveState | null,
  ): void {
    const state = this.readState();
    if (!state.org_id || !state.user_id || !state.thread_id) return;
    const sig = JSON.stringify([
      encodedShell.status,
      encodedShell.itemCount,
      encodedShell.title,
      encodedShell.latestRunId,
      Boolean(live?.run),
    ]);
    if (sig === this.lastShellSyncSignature) return;
    this.lastShellSyncSignature = sig;

    const hub = workspaceHubStub(this.env, hubIdForUserOrg(state.org_id, state.user_id));
    this.ctx.waitUntil(
      hub
        .handleShellSync({
          orgId: state.org_id,
          userId: state.user_id,
          brokerOrigin: state.broker_origin ?? "https://d7.semistrict.com",
          threadId: state.thread_id,
          shell: encodedShell,
        })
        .catch(() => {}),
    );
  }

  private clearPendingWatchFlush(): void {
    if (this.watchFlushTimer) {
      clearTimeout(this.watchFlushTimer);
      this.watchFlushTimer = null;
    }
    this.pendingWatchView = null;
  }

  private ensureSessionWatchRunning(): void {
    if (this.watchRunning) return;
    this.watchRunning = true;
    const abort = new AbortController();
    this.watchAbort = abort;

    this.ctx.waitUntil(
      (async () => {
        try {
          await this.lifecycle.start();
          await this.harness.root();
          const handle = await this.harness.session(ROOT_SESSION).watch({ min: 200, max: 400 });
          const onAbort = () => {
            this.clearPendingWatchFlush();
            void handle.stop().catch(() => {});
          };
          abort.signal.addEventListener("abort", onAbort, { once: true });
          try {
            handle.start(async (call) => {
              if (abort.signal.aborted || call.kind !== "value") return;
              const currentView = call.value;
              const now = Date.now();
              const live = extractLiveStateFromView(currentView);
              const isSettled = !live?.run;
              const elapsed = now - this.lastWatchBroadcastAt;
              if (isSettled || elapsed >= WATCH_PUSH_MIN_INTERVAL_MS) {
                this.clearPendingWatchFlush();
                this.lastWatchBroadcastAt = now;
                await this.broadcastProjectionFromView(currentView);
              } else {
                // Schedule a trailing flush so tool-call transitions right after a token chunk are never dropped.
                this.pendingWatchView = currentView;
                if (!this.watchFlushTimer) {
                  this.watchFlushTimer = setTimeout(
                    () => {
                      this.watchFlushTimer = null;
                      const viewToFlush = this.pendingWatchView;
                      this.pendingWatchView = null;
                      if (!abort.signal.aborted && viewToFlush) {
                        this.lastWatchBroadcastAt = Date.now();
                        void this.broadcastProjectionFromView(viewToFlush);
                      }
                    },
                    Math.max(10, WATCH_PUSH_MIN_INTERVAL_MS - elapsed),
                  );
                }
              }
              if (this.wsClients.size === 0 && isSettled) {
                await handle.stop().catch(() => {});
              }
            });
            await handle.closed;
          } finally {
            this.clearPendingWatchFlush();
            abort.signal.removeEventListener("abort", onAbort);
            await handle.stop().catch(() => {});
          }
        } catch (err) {
          emitLog("warn", "dockyard.durable_pi.watch_error", {
            doId: this.ctx.id.toString().slice(0, 16),
            error: err instanceof Error ? err.message : String(err),
          });
        } finally {
          this.clearPendingWatchFlush();
          this.watchRunning = false;
          if (this.watchAbort === abort) {
            this.watchAbort = null;
          }
        }
      })(),
    );
  }

  private async ensureModelConfigured(rawModelSlug: string | null | undefined): Promise<string> {
    await this.lifecycle.start();
    const target = parseDurablePiModelSlug(rawModelSlug, this.modelsRegistry ?? undefined);
    await this.harness.root();
    await this.harness.session(ROOT_SESSION).setModel({
      provider: target.provider,
      id: target.id,
    });
    this.updateState({ modelSlug: target.slug });
    return target.slug;
  }

  // ── Workspace File & Git RPC Helpers (Zero Container!) ───────────────────

  private async handleProjectsListEntries(payload: Record<string, unknown>): Promise<unknown> {
    if (this.hasAttachedBrowserSandbox()) {
      const root = this.readState().workspace_dir || DEFAULT_SCRATCH_WORKSPACE_DIR;
      const sub = typeof payload.directoryPath === "string" ? payload.directoryPath.trim() : "";
      return this.callBrowserSandbox("projects.listEntries", { root, directoryPath: sub }, 30_000);
    }
    await this.ensureWorkspaceDirAndRepo();
    const root = this.readState().workspace_dir || DEFAULT_SCRATCH_WORKSPACE_DIR;
    const sub = typeof payload.directoryPath === "string" ? payload.directoryPath.trim() : "";
    const targetDir = sub ? resolveWorkspacePath(root, sub) : root;
    const dirents = await this.workspace.fs.readdir(targetDir).catch(() => []);
    const entries = dirents
      .filter((d) => d.name !== ".git")
      .map((d) => {
        const rel = sub ? `${sub.replace(/\/+$/, "")}/${d.name}` : d.name;
        return {
          path: rel,
          kind: d.isDirectory ? ("directory" as const) : ("file" as const),
        };
      })
      .sort((a, b) => a.path.localeCompare(b.path));
    return { entries, truncated: false };
  }

  private async handleProjectsReadFile(payload: Record<string, unknown>): Promise<unknown> {
    if (this.hasAttachedBrowserSandbox()) {
      const root = this.readState().workspace_dir || DEFAULT_SCRATCH_WORKSPACE_DIR;
      return this.callBrowserSandbox(
        "projects.readFile",
        {
          root,
          relativePath: String(payload.relativePath ?? ""),
          allowMissing: Boolean(payload.allowMissing),
        },
        30_000,
      );
    }
    await this.ensureWorkspaceDirAndRepo();
    const root = this.readState().workspace_dir || DEFAULT_SCRATCH_WORKSPACE_DIR;
    const relPath = String(payload.relativePath ?? "");
    const allowMissing = Boolean(payload.allowMissing);
    const absPath = resolveWorkspacePath(root, relPath);
    const exists = await this.workspaceExists(absPath);
    if (!exists) {
      if (allowMissing) {
        return {
          relativePath: relPath,
          contents: "",
          byteLength: 0,
          truncated: false,
          exists: false,
        };
      }
      throw new Error(`File not found: ${relPath}`);
    }
    const content = await this.workspace.fs.readFile(absPath, "utf8");
    const bytes = new TextEncoder().encode(content).byteLength;
    return {
      relativePath: relPath,
      contents: content,
      byteLength: bytes,
      truncated: false,
      exists: true,
    };
  }

  private async handleProjectsWriteFile(payload: Record<string, unknown>): Promise<unknown> {
    if (this.hasAttachedBrowserSandbox()) {
      const root = this.readState().workspace_dir || DEFAULT_SCRATCH_WORKSPACE_DIR;
      const res = await this.callBrowserSandbox(
        "projects.writeFile",
        {
          root,
          relativePath: String(payload.relativePath ?? ""),
          contents: String(payload.contents ?? ""),
        },
        30_000,
      );
      this.lastWorkspaceMutationAt = Date.now();
      return res;
    }
    await this.ensureWorkspaceDirAndRepo();
    const root = this.readState().workspace_dir || DEFAULT_SCRATCH_WORKSPACE_DIR;
    const relPath = String(payload.relativePath ?? "");
    const contents = String(payload.contents ?? "");
    const absPath = resolveWorkspacePath(root, relPath);
    const parent = absPath.slice(0, absPath.lastIndexOf("/")) || "/";
    if (parent !== "/") {
      await this.workspace.fs.mkdir(parent, { recursive: true });
    }
    await this.workspace.fs.writeFile(absPath, contents);
    this.lastWorkspaceMutationAt = Date.now();
    return { relativePath: relPath };
  }

  private async handleProjectsSearchEntries(payload: Record<string, unknown>): Promise<unknown> {
    if (this.hasAttachedBrowserSandbox()) {
      const root = this.readState().workspace_dir || DEFAULT_SCRATCH_WORKSPACE_DIR;
      return this.callBrowserSandbox(
        "projects.searchEntries",
        {
          root,
          query: String(payload.query ?? ""),
          limit: typeof payload.limit === "number" ? Math.min(payload.limit, 200) : 100,
        },
        30_000,
      );
    }
    await this.ensureWorkspaceDirAndRepo();
    const root = this.readState().workspace_dir || DEFAULT_SCRATCH_WORKSPACE_DIR;
    const query = String(payload.query ?? "")
      .trim()
      .toLowerCase();
    const limit = typeof payload.limit === "number" ? Math.min(payload.limit, 200) : 100;
    const found = await this.workspace.fs.find(root, undefined, {
      limit: 1000,
      exclude: [".git/**", "node_modules/**", "target/**", ".venv/**", "dist/**"],
    });
    const matched = found
      .map((f) => ({
        path: f.path.startsWith(`${root}/`) ? f.path.slice(root.length + 1) : f.path,
        kind: f.type === "dir" ? ("directory" as const) : ("file" as const),
      }))
      .filter((e) => !query || e.path.toLowerCase().includes(query));
    return {
      entries: matched.slice(0, limit),
      truncated: matched.length > limit,
    };
  }

  private async handleProjectsSearchContents(payload: Record<string, unknown>): Promise<unknown> {
    if (this.hasAttachedBrowserSandbox()) {
      const root = this.readState().workspace_dir || DEFAULT_SCRATCH_WORKSPACE_DIR;
      return this.callBrowserSandbox(
        "projects.searchContents",
        {
          root,
          query: String(payload.query ?? ""),
          caseSensitive: Boolean(payload.caseSensitive),
          useRegex: Boolean(payload.useRegex),
          limit: typeof payload.limit === "number" ? Math.min(payload.limit, 200) : 100,
        },
        30_000,
      );
    }
    await this.ensureWorkspaceDirAndRepo();
    const root = this.readState().workspace_dir || DEFAULT_SCRATCH_WORKSPACE_DIR;
    const query = String(payload.query ?? "");
    const limit = typeof payload.limit === "number" ? Math.min(payload.limit, 200) : 100;
    const matches = await this.workspace.fs.grep(query, root, {
      ignoreCase: !payload.caseSensitive,
      regex: Boolean(payload.useRegex),
      limit: limit + 1,
      exclude: [".git/**", "node_modules/**", "target/**", ".venv/**", "dist/**"],
    });
    const truncated = matches.length > limit;
    return {
      matches: matches.slice(0, limit).map((m) => {
        const rel = m.path.startsWith(`${root}/`) ? m.path.slice(root.length + 1) : m.path;
        const idx = m.text.toLowerCase().indexOf(query.toLowerCase());
        return {
          path: rel,
          lineNumber: Math.max(1, m.line),
          lineContent: m.text,
          matchRanges: idx >= 0 ? [{ start: idx, end: idx + query.length }] : [],
        };
      }),
      truncated,
    };
  }

  private async computeVcsLocalStatus(): Promise<Record<string, unknown>> {
    if (this.hasAttachedBrowserSandbox()) {
      const state = this.readState();
      const root = state.workspace_dir || DEFAULT_SCRATCH_WORKSPACE_DIR;
      try {
        return await this.callBrowserSandbox<Record<string, unknown>>(
          "vcs.localStatus",
          {
            root,
            defaultBranch: state.default_branch || "main",
            hasPrimaryRemote: Boolean(state.repo_full_name),
          },
          30_000,
        );
      } catch {
        // Fall through to DO state on transient disconnect
      }
    }
    await this.ensureWorkspaceDirAndRepo();
    const state = this.readState();
    const root = state.workspace_dir || DEFAULT_SCRATCH_WORKSPACE_DIR;
    const isRepo = await this.workspaceExists(`${root}/.git`);
    if (!isRepo) {
      return {
        isRepo: false,
        hasPrimaryRemote: false,
        isDefaultRef: true,
        refName: null,
        hasWorkingTreeChanges: false,
        workingTree: { rootPath: root, files: [], insertions: 0, deletions: 0 },
      };
    }
    const branch =
      (await this.workspace.git.currentBranch({ dir: root }).catch(() => undefined)) ??
      state.branch ??
      state.default_branch ??
      "main";
    const statusEntries = await this.workspace.git.status({ dir: root }).catch(() => []);
    const dirty = statusEntries.filter((e) => e.worktree !== " " || e.index !== " ");
    const files = dirty.map((e) => ({
      path: e.path,
      insertions: 0,
      deletions: 0,
    }));
    return {
      isRepo: true,
      hasPrimaryRemote: Boolean(state.repo_full_name),
      isDefaultRef: branch === (state.default_branch || "main"),
      refName: branch,
      hasWorkingTreeChanges: files.length > 0,
      workingTree: {
        rootPath: root,
        files,
        insertions: 0,
        deletions: 0,
      },
    };
  }

  private async computeVcsStatus(): Promise<Record<string, unknown>> {
    const local = await this.computeVcsLocalStatus();
    return {
      ...local,
      hasUpstream: Boolean(local.hasPrimaryRemote),
      aheadCount: 0,
      behindCount: 0,
      pr: null,
    };
  }

  // ── WebSocket RPC Protocol (OrchestrationV2 + WS_METHODS) ────────────────

  private async handleWsRpcRequest(
    client: ConnectedWsClient,
    requestId: number,
    tag: string,
    payload: unknown,
  ): Promise<void> {
    const obj = (payload && typeof payload === "object" ? payload : {}) as Record<string, unknown>;

    if (tag === WS_METHODS.serverGetConfig || tag === WS_METHODS.serverRefreshProviders) {
      const s = this.readState();
      const creds =
        s.org_id && s.user_id
          ? await orgMemberStub(this.env, s.org_id, s.user_id)
              .listProviderStatuses(s.user_id)
              .catch(() => [])
          : [];
      const config = await buildDurablePiServerConfig({
        environmentId: s.environment_id ?? "env_durable_pi",
        label: this.env.APP_DISPLAY_NAME ?? "dockyard 7",
        connectedCredentials: creds,
        cachedSettingsJson: s.cached_settings_json,
        keybindingsJson: s.cached_keybindings_json,
      });
      sendRpcSuccess(client.ws, requestId, config);
      return;
    }

    if (tag === ORCHESTRATION_V2_WS_METHODS.launchThread) {
      await this.lifecycle.start();
      const threadId =
        typeof obj.threadId === "string" && obj.threadId.trim()
          ? obj.threadId.trim()
          : (this.readState().thread_id ??
            `thr_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`);
      const projectId =
        typeof obj.projectId === "string" && obj.projectId.trim()
          ? obj.projectId.trim()
          : (this.readState().project_id ?? "prj_scratch");
      const title =
        typeof obj.title === "string" && obj.title.trim()
          ? obj.title.trim()
          : this.readState().title;
      const modelSlug = await this.ensureModelConfigured(
        extractModelSlugFromSelection(obj.modelSelection) ?? this.readState().model_slug,
      );

      this.updateState({
        threadId,
        projectId,
        title,
        modelSlug,
        runtimeMode: normalizeRuntimeMode(obj.runtimeMode),
        interactionMode: normalizeInteractionMode(obj.interactionMode),
        prewarmedOnly: false,
      });

      await this.ensureWorkspaceDirAndRepo();

      const initialMessage =
        obj.initialMessage && typeof obj.initialMessage === "object"
          ? (obj.initialMessage as Record<string, unknown>)
          : null;
      if (initialMessage && typeof initialMessage.text === "string" && initialMessage.text.trim()) {
        const clientMsgId =
          typeof initialMessage.messageId === "string" && initialMessage.messageId.trim()
            ? initialMessage.messageId.trim()
            : undefined;
        const opId =
          clientMsgId ??
          (typeof obj.commandId === "string" && obj.commandId.trim()
            ? obj.commandId.trim()
            : undefined);
        this.recordClientUserMessageId(clientMsgId);
        await this.harness
          .session(ROOT_SESSION)
          .submit(initialMessage.text, opId ? { operationId: opId } : undefined);
        this.ensureSessionWatchRunning();
      }

      const snap = await this.computeCurrentSnapshot();
      const seq = this.bumpSeq();
      this.scheduleHubShellSync(snap.encodedShell, snap.live);
      sendRpcSuccess(client.ws, requestId, {
        threadId,
        projection: snap.encodedProjection,
        resumed: false,
        sequence: seq,
      });
      return;
    }

    if (tag === ORCHESTRATION_V2_WS_METHODS.dispatchCommand) {
      await this.lifecycle.start();
      const cmdType = typeof obj.type === "string" ? obj.type : "";

      if (cmdType === "thread.create") {
        const threadId =
          typeof obj.threadId === "string" && obj.threadId.trim()
            ? obj.threadId.trim()
            : (this.readState().thread_id ??
              `thr_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`);
        const projectId =
          typeof obj.projectId === "string" && obj.projectId.trim()
            ? obj.projectId.trim()
            : (this.readState().project_id ?? "prj_scratch");
        const title =
          typeof obj.title === "string" && obj.title.trim() ? obj.title.trim() : "New thread";
        const modelSlug = await this.ensureModelConfigured(
          extractModelSlugFromSelection(obj.modelSelection) ?? this.readState().model_slug,
        );
        this.updateState({
          threadId,
          projectId,
          title,
          modelSlug,
          runtimeMode: normalizeRuntimeMode(obj.runtimeMode),
          interactionMode: normalizeInteractionMode(obj.interactionMode),
          branch: typeof obj.branch === "string" ? obj.branch : this.readState().branch,
          worktreePath:
            typeof obj.worktreePath === "string"
              ? obj.worktreePath
              : this.readState().worktree_path,
          prewarmedOnly: false,
        });
        await this.ensureWorkspaceDirAndRepo();
        const initialMessage =
          obj.initialMessage && typeof obj.initialMessage === "object"
            ? (obj.initialMessage as Record<string, unknown>)
            : null;
        if (
          initialMessage &&
          typeof initialMessage.text === "string" &&
          initialMessage.text.trim()
        ) {
          const clientMsgId =
            typeof initialMessage.messageId === "string" && initialMessage.messageId.trim()
              ? initialMessage.messageId.trim()
              : undefined;
          this.recordClientUserMessageId(clientMsgId);
          await this.harness
            .session(ROOT_SESSION)
            .submit(initialMessage.text, clientMsgId ? { operationId: clientMsgId } : undefined);
          this.ensureSessionWatchRunning();
        }
        await this.broadcastProjectionFromView();
        sendRpcSuccess(client.ws, requestId, { sequence: this.readState().seq });
        return;
      }

      if (cmdType === "message.dispatch") {
        const text = typeof obj.text === "string" ? obj.text : "";
        const nextModel = extractModelSlugFromSelection(obj.modelSelection);
        if (nextModel) {
          await this.ensureModelConfigured(nextModel);
        } else {
          await this.ensureModelConfigured(this.readState().model_slug);
        }
        await this.ensureWorkspaceDirAndRepo();

        if (obj.freshContext === true) {
          this.clearClientUserMessageIds();
          await this.harness.session(ROOT_SESSION).reset();
        }

        const dispatchMode =
          obj.dispatchMode && typeof obj.dispatchMode === "object"
            ? (obj.dispatchMode as Record<string, unknown>).type
            : null;
        const whenBusy =
          dispatchMode === "steer_active" || obj.deliveryIntent === "steer"
            ? ("steer" as const)
            : ("followUp" as const);
        const clientMsgId =
          typeof obj.messageId === "string" && obj.messageId.trim()
            ? obj.messageId.trim()
            : undefined;
        const opId =
          clientMsgId ??
          (typeof obj.commandId === "string" && obj.commandId.trim()
            ? obj.commandId.trim()
            : undefined);

        const curTitle = this.readState().title;
        if ((!curTitle || curTitle === "New thread") && text.trim()) {
          const derivedTitle = text.trim().split("\n")[0]!.slice(0, 60);
          if (derivedTitle) this.updateState({ title: derivedTitle });
        }

        this.recordClientUserMessageId(clientMsgId);
        await this.harness.session(ROOT_SESSION).submit(text, {
          ...(opId ? { operationId: opId } : {}),
          whenBusy,
        });
        this.ensureSessionWatchRunning();
        await this.broadcastProjectionFromView();
        sendRpcSuccess(client.ws, requestId, { sequence: this.readState().seq });
        return;
      }

      if (cmdType === "thread.stop") {
        await this.harness.session(ROOT_SESSION).abort();
        await this.broadcastProjectionFromView();
        sendRpcSuccess(client.ws, requestId, { sequence: this.readState().seq });
        return;
      }

      if (cmdType === "thread.delete") {
        await this.harness
          .session(ROOT_SESSION)
          .abort()
          .catch(() => {});
        this.updateState({ deletedAt: Date.now() });
        sendRpcSuccess(client.ws, requestId, { sequence: this.bumpSeq() });
        return;
      }

      if (cmdType === "thread.archive") {
        this.updateState({ archivedAt: Date.now() });
        await this.broadcastProjectionFromView();
        sendRpcSuccess(client.ws, requestId, { sequence: this.readState().seq });
        return;
      }

      if (cmdType === "thread.unarchive") {
        this.updateState({ archivedAt: null });
        await this.broadcastProjectionFromView();
        sendRpcSuccess(client.ws, requestId, { sequence: this.readState().seq });
        return;
      }

      if (cmdType === "thread.settle" || cmdType === "thread.auto-settle") {
        this.updateState({ settledAt: Date.now(), settledOverride: "settled" });
        await this.broadcastProjectionFromView();
        sendRpcSuccess(client.ws, requestId, { sequence: this.readState().seq });
        return;
      }

      if (cmdType === "thread.unsettle") {
        this.updateState({ settledAt: null, settledOverride: "active" });
        await this.broadcastProjectionFromView();
        sendRpcSuccess(client.ws, requestId, { sequence: this.readState().seq });
        return;
      }

      if (cmdType === "thread.pin") {
        this.updateState({ pinnedAt: Date.now() });
        await this.broadcastProjectionFromView();
        sendRpcSuccess(client.ws, requestId, { sequence: this.readState().seq });
        return;
      }

      if (cmdType === "thread.unpin") {
        this.updateState({ pinnedAt: null });
        await this.broadcastProjectionFromView();
        sendRpcSuccess(client.ws, requestId, { sequence: this.readState().seq });
        return;
      }

      if (cmdType === "thread.visit") {
        this.updateState({ lastVisitedAt: Date.now() });
        sendRpcSuccess(client.ws, requestId, { sequence: this.bumpSeq() });
        return;
      }

      if (cmdType === "thread.metadata.update") {
        const nextTitle =
          typeof obj.title === "string" && obj.title.trim() ? obj.title.trim() : undefined;
        const nextBranch = typeof obj.branch === "string" ? obj.branch : undefined;
        this.updateState({
          ...(nextTitle ? { title: nextTitle } : {}),
          ...(nextBranch !== undefined ? { branch: nextBranch } : {}),
        });
        await this.broadcastProjectionFromView();
        sendRpcSuccess(client.ws, requestId, { sequence: this.readState().seq });
        return;
      }

      if (cmdType === "thread.model-selection.set") {
        const nextModel = extractModelSlugFromSelection(obj.modelSelection);
        if (nextModel) {
          await this.ensureModelConfigured(nextModel);
        }
        await this.broadcastProjectionFromView();
        sendRpcSuccess(client.ws, requestId, { sequence: this.readState().seq });
        return;
      }

      if (cmdType === "thread.runtime-mode.set") {
        this.updateState({ runtimeMode: normalizeRuntimeMode(obj.runtimeMode) });
        await this.broadcastProjectionFromView();
        sendRpcSuccess(client.ws, requestId, { sequence: this.readState().seq });
        return;
      }

      if (cmdType === "thread.interaction-mode.set") {
        this.updateState({ interactionMode: normalizeInteractionMode(obj.interactionMode) });
        await this.broadcastProjectionFromView();
        sendRpcSuccess(client.ws, requestId, { sequence: this.readState().seq });
        return;
      }

      // Accept benign/auxiliary thread commands cleanly so clients never hard-fail.
      sendRpcSuccess(client.ws, requestId, { sequence: this.bumpSeq() });
      return;
    }

    if (tag === ORCHESTRATION_V2_WS_METHODS.subscribeThread) {
      client.threadSubReqIds.add(requestId);
      const snap = await this.computeCurrentSnapshot();
      sendRpcChunk(client.ws, requestId, [
        {
          kind: "snapshot",
          snapshotSequence: this.readState().seq,
          projection: snap.encodedProjection,
        },
        { kind: "synchronized" },
      ]);
      this.ensureSessionWatchRunning();
      return;
    }

    if (tag === ORCHESTRATION_V2_WS_METHODS.getThreadProjection) {
      const snap = await this.computeCurrentSnapshot();
      sendRpcSuccess(client.ws, requestId, snap.encodedProjection);
      return;
    }

    if (tag === ORCHESTRATION_V2_WS_METHODS.forceStopThread) {
      await this.lifecycle.start();
      await this.harness.session(ROOT_SESSION).abort();
      await this.broadcastProjectionFromView();
      sendRpcSuccess(client.ws, requestId, { stopped: true });
      return;
    }

    if (tag === ORCHESTRATION_V2_WS_METHODS.getTurnItem) {
      const snap = await this.computeCurrentSnapshot();
      const itemId = typeof obj.itemId === "string" ? obj.itemId : "";
      const items = Array.isArray(snap.encodedProjection.turnItems)
        ? (snap.encodedProjection.turnItems as Array<Record<string, unknown>>)
        : [];
      const found = items.find((i) => i.id === itemId) ?? null;
      sendRpcSuccess(client.ws, requestId, found);
      return;
    }

    if (
      tag === ORCHESTRATION_V2_WS_METHODS.getTurnDiff ||
      tag === ORCHESTRATION_V2_WS_METHODS.getFullThreadDiff
    ) {
      await this.ensureWorkspaceDirAndRepo();
      const root = this.readState().workspace_dir || DEFAULT_SCRATCH_WORKSPACE_DIR;
      const diff = await this.workspace.git.diff({ dir: root }).catch(() => "");
      sendRpcSuccess(client.ws, requestId, {
        threadId: this.readState().thread_id ?? "",
        diff,
      });
      return;
    }

    if (tag === ORCHESTRATION_V2_WS_METHODS.subscribePromptSuggestion) {
      sendRpcChunk(client.ws, requestId, [null]);
      return;
    }

    if (tag === ORCHESTRATION_V2_WS_METHODS.subscribeCommandOutput) {
      sendRpcChunk(client.ws, requestId, [
        { kind: "replace", text: "", truncated: false, running: false },
      ]);
      return;
    }

    // ── Workspace Files (Zero Container!) ────────────────────────────────
    if (tag === WS_METHODS.projectsListEntries) {
      sendRpcSuccess(client.ws, requestId, await this.handleProjectsListEntries(obj));
      return;
    }
    if (tag === WS_METHODS.projectsListIgnoredFiles) {
      sendRpcSuccess(client.ws, requestId, { files: [], truncated: false });
      return;
    }
    if (tag === WS_METHODS.projectsReadFile) {
      sendRpcSuccess(client.ws, requestId, await this.handleProjectsReadFile(obj));
      return;
    }
    if (tag === WS_METHODS.projectsWriteFile) {
      sendRpcSuccess(client.ws, requestId, await this.handleProjectsWriteFile(obj));
      return;
    }
    if (tag === WS_METHODS.projectsSearchEntries) {
      sendRpcSuccess(client.ws, requestId, await this.handleProjectsSearchEntries(obj));
      return;
    }
    if (tag === WS_METHODS.projectsSearchContents) {
      sendRpcSuccess(client.ws, requestId, await this.handleProjectsSearchContents(obj));
      return;
    }
    if (tag === WS_METHODS.filesystemGetMetadata) {
      await this.ensureWorkspaceDirAndRepo();
      const root = this.readState().workspace_dir || DEFAULT_SCRATCH_WORKSPACE_DIR;
      const rawPaths = Array.isArray(obj.paths) ? obj.paths : [];
      const entries = await Promise.all(
        rawPaths.map(async (rawPath) => {
          if (typeof rawPath !== "string" || !rawPath.trim()) return null;
          let absPath: string;
          try {
            absPath = resolveWorkspacePath(root, rawPath);
          } catch {
            return null;
          }
          const stat = await this.workspaceStatOrNull(absPath);
          if (!stat) return null;
          if (stat.isDirectory) return { kind: "directory" as const };
          if (stat.isFile) return { kind: "file" as const, byteLength: Number(stat.size) };
          return { kind: "other" as const };
        }),
      );
      sendRpcSuccess(client.ws, requestId, { entries });
      return;
    }

    // ── VCS / Git / Diff Review (Zero Container via isomorphic-git!) ─────
    if (tag === WS_METHODS.vcsRefreshStatus) {
      sendRpcSuccess(client.ws, requestId, await this.computeVcsStatus());
      return;
    }
    if (tag === WS_METHODS.vcsRefreshBranch) {
      const st = await this.computeVcsLocalStatus();
      sendRpcSuccess(client.ws, requestId, {
        isRepo: st.isRepo,
        refName: st.refName,
      });
      return;
    }
    if (tag === WS_METHODS.vcsListRefs) {
      await this.ensureWorkspaceDirAndRepo();
      const root = this.readState().workspace_dir || DEFAULT_SCRATCH_WORKSPACE_DIR;
      const isRepo = await this.workspaceExists(`${root}/.git`);
      const branches = isRepo
        ? await this.workspace.git.branchList({ dir: root }).catch(() => [])
        : [];
      const current = isRepo
        ? await this.workspace.git.currentBranch({ dir: root }).catch(() => undefined)
        : undefined;
      const refs = branches.map((name) => ({
        name,
        kind: "local" as const,
        current: name === current,
        isDefault: name === (this.readState().default_branch || "main"),
      }));
      sendRpcSuccess(client.ws, requestId, {
        isAtRepositoryRoot: true,
        refs,
        isRepo,
        hasPrimaryRemote: Boolean(this.readState().repo_full_name),
        nextCursor: null,
        totalCount: refs.length,
      });
      return;
    }
    if (tag === WS_METHODS.subscribeVcsStatus) {
      client.vcsStatusSubReqIds.set(requestId, String(obj.cwd ?? ""));
      const local = await this.computeVcsLocalStatus();
      sendRpcChunk(client.ws, requestId, [{ _tag: "snapshot", local, remote: null }]);
      return;
    }
    if (tag === WS_METHODS.subscribeVcsBranch) {
      client.vcsBranchSubReqIds.set(requestId, String(obj.cwd ?? ""));
      const local = await this.computeVcsLocalStatus();
      sendRpcChunk(client.ws, requestId, [{ isRepo: local.isRepo, refName: local.refName }]);
      return;
    }
    if (tag === WS_METHODS.reviewGetDiffPreview) {
      if (this.hasAttachedBrowserSandbox()) {
        const root = this.readState().workspace_dir || DEFAULT_SCRATCH_WORKSPACE_DIR;
        const diff = await this.callBrowserSandbox<string>("vcs.diff", { root }, 30_000).catch(
          () => "",
        );
        sendRpcSuccess(client.ws, requestId, { diff, files: [] });
        return;
      }
      await this.ensureWorkspaceDirAndRepo();
      const root = this.readState().workspace_dir || DEFAULT_SCRATCH_WORKSPACE_DIR;
      const diff = await this.workspace.git.diff({ dir: root }).catch(() => "");
      sendRpcSuccess(client.ws, requestId, { diff, files: [] });
      return;
    }
    if (tag === WS_METHODS.reviewGetDiffFileContents) {
      const read = (await this.handleProjectsReadFile({
        relativePath: obj.filePath ?? obj.path ?? "",
        allowMissing: true,
      })) as { contents?: string };
      sendRpcSuccess(client.ws, requestId, {
        oldContents: "",
        newContents: read.contents ?? "",
      });
      return;
    }

    // ── Benign empty/quiet RPCs (Preview / Terminal / Diagnostics) ───────
    if (
      tag === WS_METHODS.subscribePreviewEvents ||
      tag === WS_METHODS.subscribeDiscoveredLocalServers
    ) {
      return;
    }
    if (tag === WS_METHODS.previewList) {
      sendRpcSuccess(client.ws, requestId, { sessions: [] });
      return;
    }
    if (tag === WS_METHODS.previewReportProfiles || tag === WS_METHODS.previewReportStatus) {
      sendRpcSuccess(client.ws, requestId, undefined);
      return;
    }
    if (tag === WS_METHODS.subscribeTerminalMetadata) {
      client.terminalMetaSubReqIds.add(requestId);
      sendRpcChunk(client.ws, requestId, [
        { type: "snapshot", terminals: this.listBrowserTerminalSummaries() },
      ]);
      return;
    }

    if (tag === WS_METHODS.terminalOpen) {
      const obj = (payload ?? {}) as Record<string, unknown>;
      const terminalId =
        typeof obj.terminalId === "string" && obj.terminalId ? obj.terminalId : "term-1";
      const threadId =
        typeof obj.threadId === "string" && obj.threadId
          ? obj.threadId
          : (this.readState().thread_id ?? "thread");
      const term = await this.ensureBrowserTerminal({
        threadId,
        terminalId,
        ...(typeof obj.cwd === "string" && obj.cwd ? { cwd: obj.cwd } : {}),
        ...(typeof obj.cols === "number" ? { cols: obj.cols } : {}),
        ...(typeof obj.rows === "number" ? { rows: obj.rows } : {}),
        restartIfNotRunning: true,
      });
      sendRpcSuccess(client.ws, requestId, this.buildBrowserTerminalSnapshot(term));
      return;
    }

    if (tag === WS_METHODS.terminalAttach || tag === WS_METHODS.terminalObserve) {
      const obj = (payload ?? {}) as Record<string, unknown>;
      const terminalId =
        typeof obj.terminalId === "string" && obj.terminalId ? obj.terminalId : "term-1";
      const threadId =
        typeof obj.threadId === "string" && obj.threadId
          ? obj.threadId
          : (this.readState().thread_id ?? "thread");
      client.terminalAttachSubReqIds.set(requestId, terminalId);
      try {
        const existing = this.browserTerminals.get(terminalId);
        const term =
          tag === WS_METHODS.terminalObserve && existing
            ? existing
            : await this.ensureBrowserTerminal({
                threadId,
                terminalId,
                ...(typeof obj.cwd === "string" && obj.cwd ? { cwd: obj.cwd } : {}),
                ...(typeof obj.cols === "number" ? { cols: obj.cols } : {}),
                ...(typeof obj.rows === "number" ? { rows: obj.rows } : {}),
                restartIfNotRunning: Boolean(obj.restartIfNotRunning ?? true),
              });
        const maxHistoryBytes =
          typeof obj.maxHistoryBytes === "number" && obj.maxHistoryBytes >= 0
            ? obj.maxHistoryBytes
            : 256 * 1024;
        const snap = this.buildBrowserTerminalSnapshot(term);
        sendRpcChunk(client.ws, requestId, [
          {
            type: "snapshot",
            snapshot: {
              ...snap,
              history: retainedTerminalHistory(snap.history, maxHistoryBytes),
            },
          },
        ]);
      } catch (err) {
        client.terminalAttachSubReqIds.delete(requestId);
        sendRpcFailure(client.ws, requestId, err instanceof Error ? err.message : String(err));
      }
      return;
    }

    if (tag === WS_METHODS.terminalWrite) {
      const obj = (payload ?? {}) as Record<string, unknown>;
      const terminalId = typeof obj.terminalId === "string" ? obj.terminalId : "";
      const data = typeof obj.data === "string" ? obj.data : "";
      if (terminalId && data.length > 0 && this.browserSandboxRunner?.ready) {
        await this.callBrowserSandbox("terminal.write", {
          terminalId,
          data,
          binary: Boolean(obj.binary),
        });
      }
      sendRpcSuccess(client.ws, requestId, undefined);
      return;
    }

    if (tag === WS_METHODS.terminalResize) {
      const obj = (payload ?? {}) as Record<string, unknown>;
      const terminalId = typeof obj.terminalId === "string" ? obj.terminalId : "";
      const cols = typeof obj.cols === "number" ? obj.cols : 80;
      const rows = typeof obj.rows === "number" ? obj.rows : 24;
      const term = this.browserTerminals.get(terminalId);
      if (term) {
        term.cols = cols;
        term.rows = rows;
      }
      if (terminalId && this.browserSandboxRunner?.ready) {
        await this.callBrowserSandbox("terminal.resize", { terminalId, cols, rows }).catch(
          () => {},
        );
      }
      sendRpcSuccess(client.ws, requestId, undefined);
      return;
    }

    if (tag === WS_METHODS.terminalClear) {
      const obj = (payload ?? {}) as Record<string, unknown>;
      const terminalId = typeof obj.terminalId === "string" ? obj.terminalId : "";
      const term = this.browserTerminals.get(terminalId);
      if (term) {
        term.history = "";
        term.sequence += 1;
        term.updatedAt = new Date().toISOString();
        this.broadcastBrowserTerminalEvent(terminalId, {
          type: "cleared",
          threadId: term.threadId,
          terminalId: term.terminalId,
          sequence: term.sequence,
        });
      }
      sendRpcSuccess(client.ws, requestId, undefined);
      return;
    }

    if (tag === WS_METHODS.terminalClose) {
      const obj = (payload ?? {}) as Record<string, unknown>;
      const terminalId = typeof obj.terminalId === "string" ? obj.terminalId : "";
      const targets = terminalId
        ? [this.browserTerminals.get(terminalId)].filter((t): t is BrowserTerminalSessionState =>
            Boolean(t),
          )
        : [...this.browserTerminals.values()];
      for (const term of targets) {
        this.browserTerminals.delete(term.terminalId);
        if (this.browserSandboxRunner?.ready) {
          await this.callBrowserSandbox("terminal.close", { terminalId: term.terminalId }).catch(
            () => {},
          );
        }
        this.broadcastBrowserTerminalEvent(term.terminalId, {
          type: "closed",
          threadId: term.threadId,
          terminalId: term.terminalId,
          sequence: term.sequence + 1,
        });
        this.broadcastBrowserTerminalMetadata({
          type: "remove",
          threadId: term.threadId,
          terminalId: term.terminalId,
        });
      }
      sendRpcSuccess(client.ws, requestId, undefined);
      return;
    }

    sendRpcFailure(
      client.ws,
      requestId,
      `RPC '${tag}' is not supported by DurablePiThreadDO (switch org sandbox backend to Cloudflare Container or Hotbed for full VM features).`,
    );
  }

  // ── HTTP, WebSocket & Alarm Entrypoints ──────────────────────────────────

  override async alarm(): Promise<void> {
    await this.lifecycle.alarm();
    const state = this.readState();
    if (
      this.container?.running &&
      state.container_last_used_at > 0 &&
      Date.now() - state.container_last_used_at >= CONTAINER_IDLE_LIMIT_MS
    ) {
      const busy = await this.harness
        .session(ROOT_SESSION)
        .busy()
        .catch(() => false);
      if (!busy) {
        await this.container.destroy("durable-pi-container-idle").catch(() => {});
        this.syncedContainerHashes.clear();
        this.lastSyncedToContainerAt = 0;
      } else {
        await this.ensureContainerIdleAlarm();
      }
    }
  }

  override async fetch(request: Request): Promise<Response> {
    await this.lifecycle.start();
    const url = new URL(request.url);
    const orgId = request.headers.get("x-dockyard-org-id") ?? undefined;
    const userId = request.headers.get("x-dockyard-user-id") ?? undefined;
    const environmentId = request.headers.get("x-dockyard-environment-id") ?? undefined;
    const threadId = request.headers.get("x-dockyard-thread-id") ?? undefined;
    const brokerOrigin = request.headers.get("x-dockyard-broker-origin") ?? undefined;
    const brokerToken = request.headers.get("x-dockyard-broker-token") ?? undefined;

    if (orgId || userId || environmentId || threadId || brokerOrigin || brokerToken) {
      this.updateState({
        ...(orgId ? { orgId } : {}),
        ...(userId ? { userId } : {}),
        ...(environmentId ? { environmentId } : {}),
        ...(threadId ? { threadId } : {}),
        ...(brokerOrigin ? { brokerOrigin } : {}),
        ...(brokerToken ? { brokerToken } : {}),
      });
    }

    if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
      if (url.pathname === "/_unkernel/wisp") {
        const s = this.readState();
        const resolvedThreadId = threadId || s.thread_id || "";
        return handleWispWebSocketUpgrade({
          orgId: orgId ?? s.org_id ?? "",
          userId: userId ?? s.user_id ?? "",
          ...(resolvedThreadId ? { threadId: resolvedThreadId } : {}),
        });
      }
      if (url.pathname === "/_browser-sandbox/ws") {
        return this.handleBrowserSandboxWsUpgrade();
      }
      const pair = new WebSocketPair();
      const [clientSocket, serverSocket] = Object.values(pair) as [WebSocket, WebSocket];
      serverSocket.accept();

      const client: ConnectedWsClient = {
        ws: serverSocket,
        threadSubReqIds: new Set(),
        vcsStatusSubReqIds: new Map(),
        vcsBranchSubReqIds: new Map(),
        terminalAttachSubReqIds: new Map(),
        terminalMetaSubReqIds: new Set(),
      };
      this.wsClients.add(client);

      serverSocket.addEventListener("message", (evt) => {
        if (typeof evt.data !== "string") return;
        let frame: Record<string, unknown>;
        try {
          frame = JSON.parse(evt.data) as Record<string, unknown>;
        } catch {
          return;
        }
        const tag = frame._tag;
        if (tag === "Ping") {
          sendWsJson(serverSocket, { _tag: "Pong" });
          return;
        }
        if (tag === "Pong" || tag === "Ack") {
          return;
        }
        if (tag === "Interrupt") {
          const reqId = Number(frame.requestId);
          client.threadSubReqIds.delete(reqId);
          client.vcsStatusSubReqIds.delete(reqId);
          client.vcsBranchSubReqIds.delete(reqId);
          client.terminalAttachSubReqIds.delete(reqId);
          client.terminalMetaSubReqIds.delete(reqId);
          return;
        }
        if (tag === "Request") {
          const reqId = typeof frame.id === "number" ? frame.id : Number(frame.id);
          const rpcTag = typeof frame.tag === "string" ? frame.tag : "";
          void this.handleWsRpcRequest(client, reqId, rpcTag, frame.payload).catch((err) => {
            sendRpcFailure(serverSocket, reqId, err instanceof Error ? err.message : String(err));
          });
        }
      });

      const onClose = () => {
        this.wsClients.delete(client);
      };
      serverSocket.addEventListener("close", onClose);
      serverSocket.addEventListener("error", onClose);

      return new Response(null, { status: 101, webSocket: clientSocket });
    }

    if (url.pathname === "/.well-known/t3/environment") {
      const s = this.readState();
      return Response.json({
        environmentId: s.environment_id ?? "env_durable_pi",
        label: this.env.APP_DISPLAY_NAME ?? "dockyard 7",
        orchestrationProtocolVersion: 2,
        backend: "durable-pi",
      });
    }

    if (url.pathname === "/api/orchestration/shell") {
      const snap = await this.computeCurrentSnapshot();
      return Response.json({
        schemaVersion: 2,
        snapshotSequence: this.readState().seq,
        projects: [],
        threads: [snap.encodedShell],
        archivedThreads: [],
      });
    }

    return Response.json({ error: "Not found on DurablePiThreadDO" }, { status: 404 });
  }

  // ── DO RPC Methods (1:1 Compatible with SandboxVmDO) ─────────────────────

  async prepareThreadSandbox(input: {
    readonly orgId: string;
    readonly userId: string;
    readonly threadId: string;
    readonly environmentId: string;
    readonly projectId?: string | null;
    readonly projectTitle?: string | null;
    readonly repoFullName?: string | null;
    readonly defaultBranch?: string | null;
    readonly workspaceRoot?: string | null;
    readonly githubToken?: string | null;
    readonly baseSnapshotId?: string | null;
    readonly baseSnapshotImage?: string | null;
    readonly baseDaemonToken?: string | null;
    readonly cachedSettingsJson?: string | null;
    readonly cachedKeybindingsJson?: string | null;
    readonly skipProjectBootstrap?: boolean;
    readonly prewarmedOnly?: boolean;
    readonly backend?: string | null;
    readonly brokerOrigin: string;
    readonly brokerToken: string;
  }): Promise<{ readonly ready: boolean; readonly restoredFrom: string | null }> {
    await this.lifecycle.start();
    const workspaceDir = input.workspaceRoot?.trim() || DEFAULT_SCRATCH_WORKSPACE_DIR;
    this.updateState({
      orgId: input.orgId,
      userId: input.userId,
      threadId: input.threadId,
      environmentId: input.environmentId,
      ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
      ...(input.projectTitle !== undefined ? { projectTitle: input.projectTitle } : {}),
      ...(input.repoFullName !== undefined ? { repoFullName: input.repoFullName } : {}),
      ...(input.defaultBranch ? { defaultBranch: input.defaultBranch } : {}),
      workspaceDir,
      ...(input.cachedSettingsJson !== undefined
        ? { cachedSettingsJson: input.cachedSettingsJson }
        : {}),
      ...(input.cachedKeybindingsJson !== undefined
        ? { cachedKeybindingsJson: input.cachedKeybindingsJson }
        : {}),
      prewarmedOnly: input.prewarmedOnly ?? false,
      brokerOrigin: input.brokerOrigin,
      brokerToken: input.brokerToken,
    });

    await this.harness.root();
    await this.workspace.fs.mkdir(workspaceDir, { recursive: true }).catch(() => {});
    if (!input.prewarmedOnly && !input.skipProjectBootstrap && input.repoFullName) {
      // Kick off containerless shallow clone in DO SQLite; non-blocking if already cloned.
      await this.ensureWorkspaceDirAndRepo();
    }

    return { ready: true, restoredFrom: "durable-pi-sqlite" };
  }

  async claimForThread(): Promise<void> {
    this.updateState({ prewarmedOnly: false });
  }

  async heartbeatActivity(_markDirty = false): Promise<void> {
    this.updateState({ updatedAt: Date.now() });
  }

  async isContainerRunning(): Promise<boolean> {
    return Boolean(this.container?.running);
  }

  async invalidateForkSnapshot(): Promise<void> {}

  async precacheForkSnapshot(): Promise<void> {}

  async snapshotForFork(_allowCached = true): Promise<{
    readonly snapshotId: string;
    readonly snapshotImage: string;
    readonly daemonToken: string | null;
  } | null> {
    return null;
  }

  async syncCredentialsAndRestart(input: {
    readonly orgId: string;
    readonly userId: string;
    readonly brokerOrigin: string;
    readonly brokerToken: string;
    readonly environmentId?: string | null;
    readonly threadId?: string | null;
  }): Promise<void> {
    this.updateState({
      orgId: input.orgId,
      userId: input.userId,
      brokerOrigin: input.brokerOrigin,
      brokerToken: input.brokerToken,
      ...(input.environmentId ? { environmentId: input.environmentId } : {}),
      ...(input.threadId ? { threadId: input.threadId } : {}),
    });
  }

  async materializeR2Attachments(
    items: ReadonlyArray<{
      readonly r2Key: string;
      readonly attachmentId: string;
      readonly ext: string;
    }>,
  ): Promise<{ readonly materialized: number }> {
    if (items.length === 0 || !this.env.BACKUPS) return { materialized: 0 };
    const attachDir = "/workspace/.attachments";
    await this.workspace.fs.mkdir(attachDir, { recursive: true }).catch(() => {});
    let count = 0;
    for (const item of items) {
      const obj = await this.env.BACKUPS.get(item.r2Key);
      if (!obj) continue;
      const bytes = new Uint8Array(await obj.arrayBuffer());
      await this.workspace.fs.writeFile(`${attachDir}/${item.attachmentId}${item.ext}`, bytes);
      count++;
    }
    return { materialized: count };
  }

  async sleepIfIdle(): Promise<{
    readonly slept: boolean;
    readonly reason: string;
    readonly snapshotId: string | null;
  }> {
    if (this.container?.running) {
      const busy = await this.harness
        .session(ROOT_SESSION)
        .busy()
        .catch(() => false);
      if (busy) {
        return { slept: false, reason: "active-turn", snapshotId: null };
      }
      await this.container.destroy("manual-sleep").catch(() => {});
      this.syncedContainerHashes.clear();
      this.lastSyncedToContainerAt = 0;
      return { slept: true, reason: "container-stopped", snapshotId: null };
    }
    return { slept: true, reason: "durable-object-idle", snapshotId: null };
  }

  async destroyAndPurge(): Promise<{ readonly destroyed: boolean; readonly deletedKeys: number }> {
    this.watchAbort?.abort();
    await this.harness
      .session(ROOT_SESSION)
      .abort()
      .catch(() => {});
    let destroyed = false;
    if (this.container?.running) {
      await this.container.destroy("purge").catch(() => {});
      destroyed = true;
    }
    this.syncedContainerHashes.clear();
    await this.lifecycle.disableAlarms().catch(() => {});
    await this.lifecycle.dispose().catch(() => {});
    await this.ctx.storage.deleteAll().catch(() => {});
    return { destroyed, deletedKeys: 0 };
  }

  async persistState(_options?: {
    readonly workspaceDir?: string;
    readonly takeSnapshot?: boolean;
  }): Promise<SandboxPersistResult> {
    return {
      snapshotId: null,
      snapshotError: null,
      backupErrors: [],
      hasVerifiedCheckpoint: true,
      t3Backup: null,
      stateBackup: null,
      workspaceBackup: null,
      workspaceBackups: {},
      savedAt: Date.now(),
    };
  }

  async forceSnapshotAndDestroy(_options?: {
    readonly workspaceDir?: string;
  }): Promise<SandboxPersistResult> {
    await this.sleepIfIdle();
    return this.persistState();
  }

  async forceDestroyOnly(): Promise<void> {
    if (this.container?.running) {
      await this.container.destroy("manual-stop").catch(() => {});
      this.syncedContainerHashes.clear();
      this.lastSyncedToContainerAt = 0;
    }
  }

  async clearSnapshotOnly(): Promise<void> {}

  async getPersistenceStatus(): Promise<SandboxPersistenceStatus> {
    const s = this.readState();
    return {
      backendKind: "cloudflare",
      hotbedProject: null,
      hotbedRepoDir: null,
      hotbedWorkspaceId: null,
      hotbedNode: null,
      running: Boolean(this.container?.running),
      daemonReady: true,
      snapshotId: null,
      snapshotImage: "durable-pi:sqlite",
      currentImage: "durable-pi:sqlite",
      t3Backup: null,
      stateBackup: null,
      workspaceBackup: null,
      workspaceBackups: {},
      workspaceDir: s.workspace_dir,
      dirty: false,
      lastActivityAt: s.updated_at,
      lastSavedAt: s.updated_at,
      lastRestoredFrom: "durable-pi-sqlite",
    };
  }

  async getPerfDiagnostics(): Promise<SandboxPerfDiagnostics> {
    return {
      collectedAt: Date.now(),
      status: await this.getPersistenceStatus(),
      perfEvents: this.readPerfEvents(50),
      container: null,
    };
  }

  async internalDaemonFetch(input: {
    readonly launchCtx: DaemonLaunchContext;
    readonly path: string;
    readonly method?: "GET" | "POST";
    readonly bodyJson?: string;
  }): Promise<{ readonly status: number; readonly bodyText: string }> {
    await this.lifecycle.start();
    if (input.path === "/api/internal/distributed-task/launch" && input.bodyJson) {
      const body = JSON.parse(input.bodyJson) as Record<string, unknown>;
      const prompt =
        typeof body.task === "string"
          ? body.task
          : typeof body.prompt === "string"
            ? body.prompt
            : "";
      const modelSlug = await this.ensureModelConfigured(
        extractModelSlugFromSelection(body.modelSelection) ?? this.readState().model_slug,
      );
      this.updateState({
        orgId: input.launchCtx.orgId,
        userId: input.launchCtx.userId,
        ...(input.launchCtx.threadId ? { threadId: input.launchCtx.threadId } : {}),
        ...(input.launchCtx.environmentId ? { environmentId: input.launchCtx.environmentId } : {}),
        ...(typeof body.projectId === "string" ? { projectId: body.projectId } : {}),
        ...(typeof body.title === "string" ? { title: body.title } : {}),
        modelSlug,
        brokerOrigin: input.launchCtx.brokerOrigin,
        brokerToken: input.launchCtx.brokerToken,
      });
      await this.ensureWorkspaceDirAndRepo();
      if (prompt) {
        await this.harness.session(ROOT_SESSION).submit(prompt);
        this.ensureSessionWatchRunning();
      }
      const snap = await this.computeCurrentSnapshot();
      const latestRun = Array.isArray(snap.encodedProjection.runs)
        ? (snap.encodedProjection.runs.at(-1) as Record<string, unknown> | undefined)
        : undefined;
      return {
        status: 200,
        bodyText: JSON.stringify({
          threadId: this.readState().thread_id,
          runId: latestRun?.id ?? null,
          shell: snap.encodedShell,
        }),
      };
    }

    if (input.path.startsWith("/api/internal/distributed-task/status")) {
      const snap = await this.computeCurrentSnapshot();
      const busy = await this.harness
        .session(ROOT_SESSION)
        .busy()
        .catch(() => false);
      const msgs = Array.isArray(snap.encodedProjection.messages)
        ? (snap.encodedProjection.messages as Array<Record<string, unknown>>)
        : [];
      const lastAsst = [...msgs].reverse().find((m) => m.role === "assistant");
      return {
        status: 200,
        bodyText: JSON.stringify({
          status: busy ? "running" : "completed",
          summary: typeof lastAsst?.text === "string" ? lastAsst.text.slice(0, 4000) : "",
        }),
      };
    }

    if (input.path === "/api/internal/distributed-task/cancel") {
      await this.harness.session(ROOT_SESSION).abort();
      await this.broadcastProjectionFromView();
      return { status: 200, bodyText: JSON.stringify({ ok: true }) };
    }

    return {
      status: 200,
      bodyText: JSON.stringify({ ok: true }),
    };
  }

  async execOutput(
    argv: readonly [string, ...string[]],
    options?: {
      readonly orgId?: string;
      readonly cwd?: string;
      readonly env?: Record<string, string>;
      readonly timeoutMs?: number;
      readonly markDirty?: boolean;
    },
  ): Promise<{ readonly stdout: string; readonly stderr: string; readonly exitCode: number }> {
    await this.ensureWorkspaceDirAndRepo();
    const quoted = argv.map((arg) => `'${arg.replaceAll("'", "'\\''")}'`).join(" ");
    const res = await runHybridBash(this.toolHost, {
      command: quoted,
      ...(options?.cwd ? { cwd: options.cwd } : {}),
      ...(options?.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
    });
    return {
      stdout: res.stdout,
      stderr: res.stderr,
      exitCode: res.exitCode,
    };
  }
}
