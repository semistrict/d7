import { DirectoryBackup, Files, type DirectoryBackupRecord } from "@cloudflare/sandbox";
import {
  ORCHESTRATION_PROTOCOL_HEADER,
  ORCHESTRATION_PROTOCOL_VERSION_TEXT,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import { DurableObject } from "cloudflare:workers";
import { runSqlMigrations, type SqlMigration } from "../db/migrate.ts";
import {
  orgMemberStub,
  type AppEnv,
  type SandboxBackendKind,
  type SandboxVmExports,
} from "../env.ts";
import { loadCloudflareAiModels, OPENCODE_CATALOG_VERSION } from "../lib/cloudflare-models.ts";
import {
  canReleaseSandbox,
  formatHotbedSessionId,
  HotbedClient,
  isHotbedProxyUnavailableStatus,
  isHotbedWorkspaceLive,
  isHotbedWorkspaceUnavailableError,
  isNotFoundError,
  parseHotbedSessionProjectMismatch,
  parseHotbedSnapshotKey,
  resolveHotbedConfig,
} from "../lib/hotbed-client.ts";
import { emitLog } from "../lib/observability.ts";
import { resolveOrgProviderCredential } from "../lib/org-credentials.ts";
import { resolveOrgSandboxBackend } from "../lib/org-sandbox-config.ts";
import { mintSandboxBrokerToken } from "../lib/sandbox-broker.ts";

export const PERSISTENT_STATE_DIR = "/var/lib/dockyard/state";
export const T3_BASE_DIR = "/var/lib/dockyard/t3";
export const DEFAULT_SCRATCH_WORKSPACE_DIR = "/workspace/scratch";
const HOTBED_HOME_DIR = "/work/.hotbed/home";

// sha256("antigravity") matching apps/server resolveAntigravityInstanceDirectories
const ANTIGRAVITY_INSTANCE_HASH =
  "ac0a3dfd6dddb20962cecff6ee5fe65e19d3923be20e52c5ab52ff877f7e4c32";
const T3_ANTIGRAVITY_ACP_DIR = `${T3_BASE_DIR}/userdata/providers/antigravity/${ANTIGRAVITY_INSTANCE_HASH}/antigravity-acp`;

const T3_DAEMON_PORT = 3773;
const T3_BIN = "/opt/t3-server/dist/bin.mjs";
const CONTAINER_INSTANCE = "standard-4" as const;
const CHECK_INTERVAL_MS = 60 * 1000;
const IDLE_LIMIT_MS = 5 * 60 * 1000;
const PREWARM_IDLE_LIMIT_MS = 90 * 1000;
const CHECKPOINT_INTERVAL_MS = 15 * 60 * 1000;
const CHECKPOINT_QUIET_MS = 2 * 60 * 1000;
const BROKER_RESYNC_INTERVAL_MS = 30 * 60 * 1000;
const INACTIVITY_TIMEOUT_MS = 5 * 60 * 1000;

const BASE_EXEC_ENV: Record<string, string> = {
  HOME: "/root",
  LANG: "C.UTF-8",
  XDG_DATA_HOME: `${PERSISTENT_STATE_DIR}/xdg-data`,
  XDG_STATE_HOME: `${PERSISTENT_STATE_DIR}/xdg-state`,
  CLAUDE_CONFIG_DIR: `${PERSISTENT_STATE_DIR}/claude`,
  CODEX_HOME: `${PERSISTENT_STATE_DIR}/codex`,
  OPENCODE_CONFIG: `${PERSISTENT_STATE_DIR}/opencode.json`,
};

const WORKSPACE_BACKUP_EXCLUDES: readonly string[] = [
  "node_modules/",
  "target/",
  ".venv/",
  "__pycache__/",
  ".next/",
  ".nuxt/",
  ".turbo/",
  "dist/",
  ".wrangler/",
  ".cloudflare/",
];

const MIGRATIONS: ReadonlyArray<SqlMigration> = [
  {
    id: "001_sandbox_vm_state",
    statements: [
      `CREATE TABLE IF NOT EXISTS vm_state (
        id TEXT PRIMARY KEY NOT NULL,
        snapshot_id TEXT,
        snapshot_image TEXT,
        state_backup_json TEXT,
        workspace_backup_json TEXT,
        workspace_dir TEXT,
        dirty INTEGER NOT NULL DEFAULT 0,
        last_activity_at INTEGER NOT NULL DEFAULT 0,
        last_saved_at INTEGER NOT NULL DEFAULT 0,
        last_restored_from TEXT,
        updated_at INTEGER NOT NULL DEFAULT 0
      )`,
    ],
  },
  {
    id: "002_headless_t3_daemon",
    statements: [
      `ALTER TABLE vm_state ADD COLUMN t3_backup_json TEXT`,
      `ALTER TABLE vm_state ADD COLUMN workspace_backups_json TEXT`,
      `ALTER TABLE vm_state ADD COLUMN daemon_token TEXT`,
      `ALTER TABLE vm_state ADD COLUMN cred_hash TEXT`,
    ],
  },
  {
    id: "003_vm_perf_events",
    statements: [
      `CREATE TABLE IF NOT EXISTS vm_perf_events (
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
    id: "004_per_thread_sandbox",
    statements: [
      `ALTER TABLE vm_state ADD COLUMN thread_id TEXT`,
      `ALTER TABLE vm_state ADD COLUMN environment_id TEXT`,
      `ALTER TABLE vm_state ADD COLUMN prewarmed_only INTEGER NOT NULL DEFAULT 0`,
      `ALTER TABLE vm_state ADD COLUMN base_snapshot_id TEXT`,
      `ALTER TABLE vm_state ADD COLUMN base_snapshot_image TEXT`,
    ],
  },
  {
    id: "005_hotbed_backend",
    statements: [
      `ALTER TABLE vm_state ADD COLUMN backend_kind TEXT`,
      `ALTER TABLE vm_state ADD COLUMN hotbed_session_id TEXT`,
      `ALTER TABLE vm_state ADD COLUMN hotbed_workspace_id TEXT`,
      `ALTER TABLE vm_state ADD COLUMN hotbed_server_cmd_id TEXT`,
      `ALTER TABLE vm_state ADD COLUMN hotbed_node TEXT`,
    ],
  },
  {
    id: "006_hotbed_project",
    statements: [
      `ALTER TABLE vm_state ADD COLUMN hotbed_project TEXT`,
      `ALTER TABLE vm_state ADD COLUMN hotbed_repo_dir TEXT`,
    ],
  },
  {
    id: "007_sandbox_org_id",
    statements: [`ALTER TABLE vm_state ADD COLUMN org_id TEXT`],
  },
  {
    id: "008_sandbox_workstream_id",
    statements: [`ALTER TABLE vm_state ADD COLUMN workstream_id TEXT`],
  },
];

type VmStateRow = {
  org_id: string | null;
  snapshot_id: string | null;
  snapshot_image: string | null;
  state_backup_json: string | null;
  t3_backup_json: string | null;
  workspace_backup_json: string | null;
  workspace_backups_json: string | null;
  workspace_dir: string | null;
  daemon_token: string | null;
  cred_hash: string | null;
  thread_id: string | null;
  workstream_id: string | null;
  environment_id: string | null;
  prewarmed_only: number;
  base_snapshot_id: string | null;
  base_snapshot_image: string | null;
  backend_kind: string | null;
  hotbed_session_id: string | null;
  hotbed_workspace_id: string | null;
  hotbed_server_cmd_id: string | null;
  hotbed_node: string | null;
  hotbed_project: string | null;
  hotbed_repo_dir: string | null;
  dirty: number;
  last_activity_at: number;
  last_saved_at: number;
  last_restored_from: string | null;
  updated_at: number;
};

export interface SandboxPersistenceStatus {
  readonly backendKind: SandboxBackendKind;
  readonly hotbedProject: string | null;
  readonly hotbedRepoDir: string | null;
  readonly hotbedWorkspaceId: string | null;
  readonly hotbedNode: string | null;
  readonly running: boolean;
  readonly daemonReady: boolean;
  readonly snapshotId: string | null;
  readonly snapshotImage: string | null;
  readonly currentImage: string | null;
  readonly t3Backup: DirectoryBackupRecord | null;
  readonly stateBackup: DirectoryBackupRecord | null;
  readonly workspaceBackup: DirectoryBackupRecord | null;
  readonly workspaceBackups: Readonly<Record<string, DirectoryBackupRecord>>;
  readonly workspaceDir: string | null;
  readonly dirty: boolean;
  readonly lastActivityAt: number;
  readonly lastSavedAt: number;
  readonly lastRestoredFrom: string | null;
}

export interface SandboxPersistResult {
  readonly snapshotId: string | null;
  readonly snapshotError: string | null;
  readonly backupErrors: ReadonlyArray<string>;
  readonly hasVerifiedCheckpoint: boolean;
  readonly t3Backup: DirectoryBackupRecord | null;
  readonly stateBackup: DirectoryBackupRecord | null;
  readonly workspaceBackup: DirectoryBackupRecord | null;
  readonly workspaceBackups: Readonly<Record<string, DirectoryBackupRecord>>;
  readonly savedAt: number;
}

export interface VmPerfEvent {
  readonly ts: number;
  readonly phase: string;
  readonly durationMs: number;
  readonly ok: boolean;
  readonly detail: string | null;
}

export interface SandboxPerfDiagnostics {
  readonly collectedAt: number;
  readonly status: SandboxPersistenceStatus;
  readonly perfEvents: ReadonlyArray<VmPerfEvent>;
  readonly container: {
    readonly uptime: string;
    readonly cpus: string;
    readonly memory: string;
    readonly disk: string;
    readonly processes: string;
    readonly traceSummary: string;
    readonly slowSpans: ReadonlyArray<{
      readonly name: string;
      readonly durationMs: number;
      readonly status?: string;
      readonly endTime?: string;
    }>;
    readonly antigravityLogTail: string;
  } | null;
}

export interface VmTerminalSnapshot {
  readonly id: string;
  readonly pid?: number;
  readonly cwd?: string;
  readonly status: "running" | "exited" | "error";
  readonly exit?: { readonly code: number | null; readonly signal?: string | number | null };
  readonly error?: { readonly message?: string };
}

export interface DaemonLaunchContext {
  readonly orgId: string;
  readonly userId: string;
  readonly brokerOrigin: string;
  readonly brokerToken: string;
  readonly environmentId?: string | null;
  readonly threadId?: string | null;
  readonly workstreamId?: string | null;
  readonly cachedSettingsJson?: string | null;
  readonly cachedKeybindingsJson?: string | null;
  readonly skipUserCredentials?: boolean;
}

function parseBackupRecord(raw: string | null | undefined): DirectoryBackupRecord | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as DirectoryBackupRecord;
    if (parsed && typeof parsed.id === "string" && typeof parsed.dir === "string") {
      return parsed;
    }
  } catch {
    // ignore malformed stored record
  }
  return null;
}

function parseBackupMap(raw: string | null | undefined): Record<string, DirectoryBackupRecord> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as Record<string, DirectoryBackupRecord>;
    if (!parsed || typeof parsed !== "object") return {};
    const out: Record<string, DirectoryBackupRecord> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (v && typeof v.id === "string" && typeof v.dir === "string") {
        out[k] = v;
      }
    }
    return out;
  } catch {
    return {};
  }
}

function isBackupableWorkspaceDir(dir: string | null | undefined): dir is string {
  if (!dir) return false;
  const trimmed = dir.replace(/\/+$/, "");
  return trimmed.startsWith("/workspace/") && trimmed.length > "/workspace/".length;
}

function shellSingleQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

async function buildWorkersAiOpenCodeConfig(
  brokerOrigin: string,
  brokerToken: string,
): Promise<string> {
  const brokerBase = `${brokerOrigin.replace(/\/+$/, "")}/_sandbox-broker/workers-ai/v1`;
  const catalog = await loadCloudflareAiModels();
  const models: Record<
    string,
    {
      readonly name: string;
      readonly tool_call: boolean;
      readonly reasoning: boolean;
      readonly limit: { readonly context: number; readonly output: number };
    }
  > = {};
  for (const m of catalog) {
    models[m.slug] = {
      name: m.name,
      tool_call: m.toolCall,
      reasoning: m.reasoning,
      limit: { context: m.context, output: m.output },
    };
  }
  return JSON.stringify({
    $schema: "https://opencode.ai/config.json",
    permission: "allow",
    model: "workers-ai/@cf/zai-org/glm-4.7-flash",
    provider: {
      "workers-ai": {
        npm: "@ai-sdk/openai-compatible",
        name: "Cloudflare Workers AI",
        options: {
          baseURL: brokerBase,
          apiKey: brokerToken || "dockyard-broker",
        },
        models,
      },
    },
  });
}

async function sha256Hex(input: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Persistent headless T3 Code VM: runs real `t3 serve` on :3773 on either
 * Cloudflare Containers (`schedulingPolicy: "durable-object"`) or a Hotbed VM fleet.
 */
export class SandboxVmDO extends DurableObject<AppEnv> {
  private backendKind: SandboxBackendKind;
  private readonly container: Container | null;
  private files: Files | null;
  private backups: DirectoryBackup | null;
  private hotbed: HotbedClient | null;
  private resolvedOrgBackendFor: string | null = null;

  private queue: Promise<unknown> = Promise.resolve();
  private busy = 0;
  private destroyed = false;
  private daemonProcess: ExecProcess | null = null;
  private daemonStartPromise: Promise<string> | null = null;
  private daemonVerifiedToken: string | null = null;
  private hotbedSleepRequested = false;
  private hotbedWorkspaceVerified = false;
  private hotbedRuntimeVerified = false;
  private readonly linkedHotbedRepos = new Set<string>();
  private readonly linkedThreadDirs = new Set<string>();
  private lastBrokerSyncAt = 0;
  private activeDaemonCredHash: string | null = null;
  private lastLaunchCtx: DaemonLaunchContext | null = null;
  private cachedForkSnapshot: {
    readonly snapshotId: string;
    readonly snapshotImage: string;
    readonly daemonToken: string | null;
  } | null = null;
  private forkSnapshotPromise: Promise<{
    readonly snapshotId: string;
    readonly snapshotImage: string;
    readonly daemonToken: string | null;
  } | null> | null = null;
  private readonly cloneInFlight = new Map<
    string,
    Promise<{ readonly workspaceRoot: string; readonly cloned: boolean }>
  >();

  constructor(ctx: DurableObjectState, env: AppEnv) {
    super(ctx, env);
    // Always default to isolated per-DO Cloudflare Containers; Hotbed is only enabled
    // explicitly per org inside configureBackendForOrg() after allowlist/BYO verification.
    this.backendKind = "cloudflare";
    this.hotbed = null;
    this.container = ctx.container ?? null;
    this.files = this.container ? new Files(this.container) : null;
    if (this.container) {
      const exportsObj = (ctx as unknown as { exports: SandboxVmExports }).exports;
      this.backups = new DirectoryBackup(this.container, exportsObj.DirectoryBackupGateway, {
        binding: "BACKUPS",
        prefix: "dockyard7/",
      });
    } else {
      this.backups = null;
    }

    ctx.blockConcurrencyWhile(async () => {
      runSqlMigrations(this.ctx.storage.sql, MIGRATIONS);
      const savedOrgId = this.readState().org_id;
      if (savedOrgId) {
        await this.configureBackendForOrg(savedOrgId);
      }
      if (this.isVmRunning()) {
        await this.runtimeKeepAlive();
        if ((await this.ctx.storage.getAlarm()) === null) {
          await this.scheduleCheck();
        }
      }
    });
  }

  private isHotbed(): boolean {
    return this.backendKind === "hotbed" && this.hotbed !== null;
  }

  private ensureCloudflareHelpers(): void {
    if (!this.container) {
      throw new Error("SandboxVmDO has no container configured.");
    }
    if (!this.files) {
      this.files = new Files(this.container);
    }
    if (!this.backups) {
      const exportsObj = (this.ctx as unknown as { exports: SandboxVmExports }).exports;
      this.backups = new DirectoryBackup(this.container, exportsObj.DirectoryBackupGateway, {
        binding: "BACKUPS",
        prefix: "dockyard7/",
      });
    }
  }

  private async configureBackendForOrg(orgId: string | null | undefined): Promise<void> {
    const state = this.readState();
    const trimmed = orgId?.trim() || state.org_id?.trim() || "";
    const existingHotbedThread =
      state.backend_kind === "hotbed" ||
      Boolean(
        state.hotbed_workspace_id ||
        state.hotbed_session_id ||
        state.hotbed_project ||
        state.snapshot_image?.startsWith("hotbed:"),
      );
    if (trimmed && state.org_id !== trimmed) {
      this.updateState({ orgId: trimmed });
    }
    if (!trimmed) {
      if (existingHotbedThread) {
        if (!this.hotbed && this.env.HOTBED_URL?.trim() && this.env.HOTBED_TOKEN?.trim()) {
          this.backendKind = "hotbed";
          this.hotbed = new HotbedClient(resolveHotbedConfig(this.env));
        }
        return;
      }
      if (this.container) {
        this.backendKind = "cloudflare";
        this.hotbed = null;
        this.ensureCloudflareHelpers();
      }
      return;
    }
    if (this.resolvedOrgBackendFor === trimmed) return;
    const resolved = await resolveOrgSandboxBackend(this.env, trimmed).catch(() => null);
    if (resolved?.backend === "hotbed" && resolved.hotbedConfig) {
      this.resolvedOrgBackendFor = trimmed;
      this.backendKind = "hotbed";
      this.hotbed = new HotbedClient(resolved.hotbedConfig);
      return;
    }
    // Preserve Hotbed for existing Hotbed-backed threads so transient org lookup failures
    // or org backend changes never silently boot an empty Cloudflare container.
    if (existingHotbedThread) {
      if (!this.hotbed && this.env.HOTBED_URL?.trim() && this.env.HOTBED_TOKEN?.trim()) {
        this.backendKind = "hotbed";
        this.hotbed = new HotbedClient(resolveHotbedConfig(this.env));
      }
      return;
    }
    if (resolved) {
      this.resolvedOrgBackendFor = trimmed;
    }
    if (this.container) {
      this.backendKind = "cloudflare";
      this.hotbed = null;
      this.ensureCloudflareHelpers();
    }
  }

  private getHomeDir(): string {
    return this.isHotbed() ? HOTBED_HOME_DIR : "/root";
  }

  private getT3Bin(): string {
    return this.isHotbed() ? this.env.HOTBED_T3_BIN?.trim() || T3_BIN : T3_BIN;
  }

  private getBaseExecEnv(): Record<string, string> {
    return {
      ...BASE_EXEC_ENV,
      HOME: this.getHomeDir(),
    };
  }

  private isVmRunning(): boolean {
    if (this.isHotbed()) {
      return Boolean(this.readState().hotbed_workspace_id);
    }
    return Boolean(this.container?.running);
  }

  private requireHotbedWorkspaceId(): string {
    const wsId = this.readState().hotbed_workspace_id;
    if (!wsId) {
      throw new Error("Hotbed workspace is not running.");
    }
    return wsId;
  }

  private async runtimeKeepAlive(): Promise<void> {
    if (!this.isHotbed() && this.container?.running) {
      await this.container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS).catch(() => {});
    }
  }

  private async runtimeExec(
    argv: ReadonlyArray<string>,
    options?: {
      readonly cwd?: string;
      readonly env?: Record<string, string>;
      readonly timeoutMs?: number;
      readonly signal?: AbortSignal;
    },
  ): Promise<{ readonly stdout: string; readonly stderr: string; readonly exitCode: number }> {
    if (this.isHotbed()) {
      const wsId = this.requireHotbedWorkspaceId();
      return this.hotbed!.execCommand({
        workspaceId: wsId,
        args: argv,
        ...(options?.cwd ? { cwd: options.cwd } : {}),
        ...(options?.env ? { env: options.env } : {}),
        ...(options?.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
      });
    }
    const abort = !options?.signal && options?.timeoutMs ? new AbortController() : null;
    const timer =
      abort && options?.timeoutMs
        ? setTimeout(() => abort.abort(new Error("Command timed out")), options.timeoutMs)
        : null;
    try {
      const signal = options?.signal ?? abort?.signal;
      const proc = await this.container!.exec([...argv], {
        ...(options?.cwd ? { cwd: options.cwd } : {}),
        ...(options?.env ? { env: options.env } : {}),
        ...(signal ? { signal } : {}),
      });
      const out = await proc.output();
      const decoder = new TextDecoder();
      return {
        stdout: decoder.decode(out.stdout),
        stderr: decoder.decode(out.stderr),
        exitCode: out.exitCode,
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async runtimeWriteFile(path: string, content: string | Uint8Array): Promise<void> {
    if (this.isHotbed()) {
      const wsId = this.requireHotbedWorkspaceId();
      await this.hotbed!.putFile({
        workspaceId: wsId,
        path,
        data: content,
        mkdirParents: true,
      });
      return;
    }
    await this.files!.writeFile(path, content);
  }

  private async runtimeRemoveFile(
    path: string,
    options?: { readonly recursive?: boolean; readonly force?: boolean },
  ): Promise<void> {
    if (this.isHotbed()) {
      const wsId = this.requireHotbedWorkspaceId();
      await this.hotbed!.deleteFile({
        workspaceId: wsId,
        path,
        recursive: options?.recursive ?? false,
        force: options?.force ?? true,
      });
      return;
    }
    await this.files!.remove(path, { force: options?.force ?? true });
  }

  private async runtimeMkdir(path: string): Promise<void> {
    if (this.isHotbed()) {
      const out = await this.runtimeExec(["mkdir", "-p", path], { timeoutMs: 15_000 });
      if (out.exitCode !== 0) {
        throw new Error(`mkdir -p ${path} failed (${out.exitCode}): ${out.stderr.trim()}`);
      }
      return;
    }
    await this.files!.mkdir(path, { recursive: true });
  }

  private async runtimeFetchPort(
    port: number,
    input: string | Request,
    init?: RequestInit,
  ): Promise<Response> {
    if (this.isHotbed()) {
      const wsId = this.requireHotbedWorkspaceId();
      const req = typeof input === "string" ? new Request(input, init) : input;
      return this.hotbed!.fetchProxy(wsId, port, req, init?.signal ?? req.signal);
    }
    return this.container!.getTcpPort(port).fetch(input, init);
  }

  // Run inside exclusive(). A detached EndSession can arrive after the next wake resumes this ID.
  private async finishHotbedSession(id: string): Promise<void> {
    try {
      await this.hotbed!.endSession(id);
    } catch {
      emitLog("warn", "dockyard.vm.lifecycle", {
        ...this.vmLogContext(),
        phase: "hotbed.end_failed",
      });
      await this.scheduleCheck();
    }
  }

  private async runtimeDestroy(reason: string): Promise<void> {
    if (this.isHotbed()) {
      const state = this.readState();
      this.hotbedWorkspaceVerified = false;
      this.daemonVerifiedToken = null;
      this.daemonStartPromise = null;
      if (state.hotbed_session_id) {
        await this.hotbed!.endSession(state.hotbed_session_id);
      } else if (state.hotbed_workspace_id) {
        await this.hotbed!.releaseWorkspace(state.hotbed_workspace_id);
      }
      this.updateState({
        hotbedWorkspaceId: null,
        hotbedServerCmdId: null,
        hotbedNode: null,
      });
      return;
    }
    if (this.container?.running) {
      await this.container.destroy(reason);
    }
  }

  private vmLogContext(): Record<string, unknown> {
    const state = this.readState();
    return {
      doId: this.ctx.id.toString().slice(0, 16),
      threadId: state.thread_id,
      environmentId: state.environment_id,
      backend: this.backendKind,
      hotbedProject: state.hotbed_project ?? this.hotbed?.config.project ?? null,
      hotbedSessionId: state.hotbed_session_id,
      hotbedWorkspaceId: state.hotbed_workspace_id,
      hotbedNode: state.hotbed_node,
      workspaceDir: state.workspace_dir,
    };
  }

  private async hotbedWorkspaceGone(err: unknown, workspaceId: string): Promise<boolean> {
    if (!isHotbedWorkspaceUnavailableError(err)) return false;
    // A controller outage or an offline node says nothing about the workspace's contents.
    const current = await this.hotbed!.getWorkspace(workspaceId);
    return (
      current === null ||
      current.state === "WORKSPACE_STATE_RELEASED" ||
      current.state === "WORKSPACE_STATE_FAILED"
    );
  }

  private invalidateHotbedWorkspace(reason: string): void {
    const state = this.readState();
    const deadWorkspaceId = state.hotbed_workspace_id;
    const deadNode = state.hotbed_node;
    this.hotbedWorkspaceVerified = false;
    this.hotbedRuntimeVerified = false;
    this.daemonProcess = null;
    this.daemonVerifiedToken = null;
    this.activeDaemonCredHash = null;
    this.linkedHotbedRepos.clear();
    this.linkedThreadDirs.clear();
    this.lastBrokerSyncAt = 0;
    this.updateState({
      hotbedWorkspaceId: null,
      hotbedServerCmdId: null,
      hotbedNode: null,
    });
    emitLog("warn", "dockyard.vm.lifecycle", {
      ...this.vmLogContext(),
      phase: "hotbed.workspace_invalidated",
      deadWorkspaceId,
      deadNode,
      reason,
    });
    if (deadWorkspaceId && this.hotbed) {
      this.ctx.waitUntil(
        this.hotbed.releaseWorkspace(deadWorkspaceId).catch((err) => {
          emitLog("warn", "dockyard.vm.lifecycle", {
            ...this.vmLogContext(),
            phase: "hotbed.workspace_release_failed",
            deadWorkspaceId,
            error: err instanceof Error ? err.message : String(err),
          });
        }),
      );
    }
  }

  private recordPerfEvent(phase: string, durationMs: number, ok: boolean, detail?: string): void {
    const rounded = Math.max(0, Math.round(durationMs));
    try {
      this.ctx.storage.sql.exec(
        `INSERT INTO vm_perf_events (ts, phase, duration_ms, ok, detail) VALUES (?, ?, ?, ?, ?)`,
        Date.now(),
        phase,
        rounded,
        ok ? 1 : 0,
        detail ?? null,
      );
      this.ctx.storage.sql.exec(
        `DELETE FROM vm_perf_events WHERE id <= (SELECT MAX(id) - 200 FROM vm_perf_events)`,
      );
    } catch {
      // ignore perf ring-buffer write errors
    }
    emitLog(ok ? "info" : "warn", "dockyard.vm.perf", {
      ...this.vmLogContext(),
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
        `SELECT ts, phase, duration_ms, ok, detail FROM vm_perf_events ORDER BY id DESC LIMIT ?`,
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

  private exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation);
    this.queue = result.catch(() => {});
    return result;
  }

  private readState(): VmStateRow {
    const existing = this.ctx.storage.sql
      .exec<VmStateRow>("SELECT * FROM vm_state WHERE id = 'primary'")
      .toArray()[0];
    if (existing) return existing;
    const now = Date.now();
    this.ctx.storage.sql.exec(
      `INSERT INTO vm_state (id, dirty, last_activity_at, last_saved_at, updated_at)
       VALUES ('primary', 0, ?, 0, ?)`,
      now,
      now,
    );
    return {
      org_id: null,
      snapshot_id: null,
      snapshot_image: null,
      state_backup_json: null,
      t3_backup_json: null,
      workspace_backup_json: null,
      workspace_backups_json: null,
      workspace_dir: null,
      daemon_token: null,
      cred_hash: null,
      thread_id: null,
      workstream_id: null,
      environment_id: null,
      prewarmed_only: 0,
      base_snapshot_id: null,
      base_snapshot_image: null,
      backend_kind: this.backendKind,
      hotbed_session_id: null,
      hotbed_workspace_id: null,
      hotbed_server_cmd_id: null,
      hotbed_node: null,
      hotbed_project: null,
      hotbed_repo_dir: null,
      dirty: 0,
      last_activity_at: now,
      last_saved_at: 0,
      last_restored_from: null,
      updated_at: now,
    };
  }

  private updateState(patch: {
    readonly orgId?: string | null;
    readonly snapshotId?: string | null;
    readonly snapshotImage?: string | null;
    readonly stateBackup?: DirectoryBackupRecord | null;
    readonly t3Backup?: DirectoryBackupRecord | null;
    readonly workspaceBackup?: DirectoryBackupRecord | null;
    readonly workspaceBackups?: Record<string, DirectoryBackupRecord>;
    readonly workspaceDir?: string | null;
    readonly daemonToken?: string | null;
    readonly credHash?: string | null;
    readonly threadId?: string | null;
    readonly workstreamId?: string | null;
    readonly environmentId?: string | null;
    readonly prewarmedOnly?: boolean;
    readonly baseSnapshotId?: string | null;
    readonly baseSnapshotImage?: string | null;
    readonly backendKind?: SandboxBackendKind | null;
    readonly hotbedSessionId?: string | null;
    readonly hotbedWorkspaceId?: string | null;
    readonly hotbedServerCmdId?: string | null;
    readonly hotbedNode?: string | null;
    readonly hotbedProject?: string | null;
    readonly hotbedRepoDir?: string | null;
    readonly dirty?: boolean;
    readonly lastActivityAt?: number;
    readonly lastSavedAt?: number;
    readonly lastRestoredFrom?: string | null;
  }): void {
    const prev = this.readState();
    const now = Date.now();
    this.ctx.storage.sql.exec(
      `UPDATE vm_state SET
         org_id = ?,
         snapshot_id = ?,
         snapshot_image = ?,
         state_backup_json = ?,
         t3_backup_json = ?,
         workspace_backup_json = ?,
         workspace_backups_json = ?,
         workspace_dir = ?,
         daemon_token = ?,
         cred_hash = ?,
         thread_id = ?,
         workstream_id = ?,
         environment_id = ?,
         prewarmed_only = ?,
         base_snapshot_id = ?,
         base_snapshot_image = ?,
         backend_kind = ?,
         hotbed_session_id = ?,
         hotbed_workspace_id = ?,
         hotbed_server_cmd_id = ?,
         hotbed_node = ?,
         hotbed_project = ?,
         hotbed_repo_dir = ?,
         dirty = ?,
         last_activity_at = ?,
         last_saved_at = ?,
         last_restored_from = ?,
         updated_at = ?
       WHERE id = 'primary'`,
      patch.orgId !== undefined ? patch.orgId : prev.org_id,
      patch.snapshotId !== undefined ? patch.snapshotId : prev.snapshot_id,
      patch.snapshotImage !== undefined ? patch.snapshotImage : prev.snapshot_image,
      patch.stateBackup !== undefined
        ? patch.stateBackup
          ? JSON.stringify(patch.stateBackup)
          : null
        : prev.state_backup_json,
      patch.t3Backup !== undefined
        ? patch.t3Backup
          ? JSON.stringify(patch.t3Backup)
          : null
        : prev.t3_backup_json,
      patch.workspaceBackup !== undefined
        ? patch.workspaceBackup
          ? JSON.stringify(patch.workspaceBackup)
          : null
        : prev.workspace_backup_json,
      patch.workspaceBackups !== undefined
        ? JSON.stringify(patch.workspaceBackups)
        : prev.workspace_backups_json,
      patch.workspaceDir !== undefined ? patch.workspaceDir : prev.workspace_dir,
      patch.daemonToken !== undefined ? patch.daemonToken : prev.daemon_token,
      patch.credHash !== undefined ? patch.credHash : prev.cred_hash,
      patch.threadId !== undefined ? patch.threadId : prev.thread_id,
      patch.workstreamId !== undefined ? patch.workstreamId : prev.workstream_id,
      patch.environmentId !== undefined ? patch.environmentId : prev.environment_id,
      patch.prewarmedOnly !== undefined ? (patch.prewarmedOnly ? 1 : 0) : prev.prewarmed_only,
      patch.baseSnapshotId !== undefined ? patch.baseSnapshotId : prev.base_snapshot_id,
      patch.baseSnapshotImage !== undefined ? patch.baseSnapshotImage : prev.base_snapshot_image,
      patch.backendKind !== undefined ? patch.backendKind : prev.backend_kind,
      patch.hotbedSessionId !== undefined ? patch.hotbedSessionId : prev.hotbed_session_id,
      patch.hotbedWorkspaceId !== undefined ? patch.hotbedWorkspaceId : prev.hotbed_workspace_id,
      patch.hotbedServerCmdId !== undefined ? patch.hotbedServerCmdId : prev.hotbed_server_cmd_id,
      patch.hotbedNode !== undefined ? patch.hotbedNode : prev.hotbed_node,
      patch.hotbedProject !== undefined ? patch.hotbedProject : prev.hotbed_project,
      patch.hotbedRepoDir !== undefined ? patch.hotbedRepoDir : prev.hotbed_repo_dir,
      patch.dirty !== undefined ? (patch.dirty ? 1 : 0) : prev.dirty,
      patch.lastActivityAt !== undefined ? patch.lastActivityAt : prev.last_activity_at,
      patch.lastSavedAt !== undefined ? patch.lastSavedAt : prev.last_saved_at,
      patch.lastRestoredFrom !== undefined ? patch.lastRestoredFrom : prev.last_restored_from,
      now,
    );
  }

  private activeHotbedProject(): string {
    return this.readState().hotbed_project || this.hotbed!.config.project;
  }

  private currentImageRef(): string {
    if (this.isHotbed()) {
      return `hotbed:${this.activeHotbedProject()}:${this.hotbed!.config.arch ?? "any"}`;
    }
    const images = this.container?.images;
    const ref = images?.workspace;
    if (!ref) {
      throw new Error("Container image 'workspace' is not configured in cloudflare.config.ts");
    }
    return ref;
  }

  private currentSnapshotKey(): string {
    if (this.isHotbed()) {
      return `hotbed:${this.activeHotbedProject()}:${this.hotbed!.config.arch ?? "any"}`;
    }
    return `${this.currentImageRef()}#${CONTAINER_INSTANCE}`;
  }

  private async ensurePersistentLayoutDirs(): Promise<void> {
    const homeDir = this.getHomeDir();
    const state = this.readState();
    const rootPrep = this.isHotbed()
      ? `if [ ! -w /workspace ] || [ ! -w /var/lib/dockyard ]; then sudo mkdir -p /workspace /var/lib/dockyard && sudo chown -R "$(id -u):$(id -g)" /workspace /var/lib/dockyard; fi`
      : `mkdir -p /workspace /var/lib/dockyard`;

    const settingsPath = `${T3_BASE_DIR}/userdata/settings.json`;
    const defaultSettingsJson = JSON.stringify(
      {
        providerInstances: {
          opencode: { driver: "opencode", enabled: true },
          claudeAgent: { driver: "claudeAgent", enabled: true },
          codex: { driver: "codex", enabled: true },
          antigravity: { driver: "antigravity", enabled: true },
        },
      },
      null,
      2,
    );

    const cmds: Array<string> = [
      rootPrep,
      `mkdir -p "${T3_BASE_DIR}/userdata" "${T3_ANTIGRAVITY_ACP_DIR}" "${PERSISTENT_STATE_DIR}/xdg-data/opencode" "${PERSISTENT_STATE_DIR}/xdg-state/opencode" "${PERSISTENT_STATE_DIR}/claude" "${PERSISTENT_STATE_DIR}/codex" "${PERSISTENT_STATE_DIR}/antigravity/antigravity-acp" "${homeDir}/.local/share" "${homeDir}/.local/state" "${homeDir}/.config" /workspace /workspace/threads`,
      `if [ ! -L "${homeDir}/.claude" ] && [ ! -e "${homeDir}/.claude" ]; then ln -s "${PERSISTENT_STATE_DIR}/claude" "${homeDir}/.claude"; fi`,
      `if [ ! -L "${homeDir}/.codex" ] && [ ! -e "${homeDir}/.codex" ]; then ln -s "${PERSISTENT_STATE_DIR}/codex" "${homeDir}/.codex"; fi`,
      `if [ ! -L "${homeDir}/.local/share/opencode" ] && [ ! -e "${homeDir}/.local/share/opencode" ]; then ln -s "${PERSISTENT_STATE_DIR}/xdg-data/opencode" "${homeDir}/.local/share/opencode"; fi`,
      `if [ ! -L "${homeDir}/.local/state/opencode" ] && [ ! -e "${homeDir}/.local/state/opencode" ]; then ln -s "${PERSISTENT_STATE_DIR}/xdg-state/opencode" "${homeDir}/.local/state/opencode"; fi`,
      `if [ ! -L "${homeDir}/.config/opencode" ] && [ ! -e "${homeDir}/.config/opencode" ]; then ln -s "${PERSISTENT_STATE_DIR}" "${homeDir}/.config/opencode"; fi`,
      `if [ ! -f ${shellSingleQuote(settingsPath)} ]; then printf '%s\\n' ${shellSingleQuote(defaultSettingsJson)} > ${shellSingleQuote(settingsPath)}; fi`,
    ];

    const workspaceDir = state.workspace_dir;
    const repoDir = state.hotbed_repo_dir;
    const linkRepo =
      this.isHotbed() &&
      Boolean(
        workspaceDir &&
        repoDir &&
        workspaceDir !== repoDir &&
        isBackupableWorkspaceDir(workspaceDir),
      );
    if (linkRepo && workspaceDir && repoDir) {
      cmds.push(
        `if [ -d ${shellSingleQuote(`${repoDir}/.git`)} ] && [ ! -d ${shellSingleQuote(`${workspaceDir}/.git`)} ]; then if [ -e ${shellSingleQuote(workspaceDir)} ]; then rm -rf ${shellSingleQuote(workspaceDir)}; fi; mkdir -p "$(dirname ${shellSingleQuote(workspaceDir)})" && ln -sfn ${shellSingleQuote(repoDir)} ${shellSingleQuote(workspaceDir)}; fi`,
      );
      cmds.push(
        `if [ -d ${shellSingleQuote(`${workspaceDir}/.git`)} ]; then echo "__HOTBED_REPO_LINKED__"; fi`,
      );
    }

    if (state.thread_id && workspaceDir) {
      const safeThreadLink = `/workspace/threads/${state.thread_id.replace(/[^a-zA-Z0-9._-]/g, "_")}`;
      cmds.push(
        `if [ -e ${shellSingleQuote(workspaceDir)} ]; then ln -sfn ${shellSingleQuote(workspaceDir)} ${shellSingleQuote(safeThreadLink)} && echo "__HOTBED_THREAD_LINKED__"; fi`,
      );
    }

    const out = await this.runtimeExec(["/bin/bash", "-lc", cmds.join(" && ")]);
    if (workspaceDir && out.stdout.includes("__HOTBED_REPO_LINKED__")) {
      this.linkedHotbedRepos.add(workspaceDir);
    }
    if (state.thread_id && out.stdout.includes("__HOTBED_THREAD_LINKED__")) {
      this.linkedThreadDirs.add(state.thread_id);
    }
  }

  private async seedT3SettingsIfMissing(): Promise<void> {
    const settingsPath = `${T3_BASE_DIR}/userdata/settings.json`;
    const check = await this.runtimeExec(["test", "-f", settingsPath]);
    if (check.exitCode === 0) return;
    const defaultSettings = {
      providerInstances: {
        opencode: { driver: "opencode", enabled: true },
        claudeAgent: { driver: "claudeAgent", enabled: true },
        codex: { driver: "codex", enabled: true },
        antigravity: { driver: "antigravity", enabled: true },
      },
    };
    await this.runtimeWriteFile(settingsPath, `${JSON.stringify(defaultSettings, null, 2)}\n`);
  }

  private async ensureHotbedRunningUnlocked(): Promise<void> {
    const hotbed = this.hotbed!;
    let state = this.readState();

    if (state.hotbed_workspace_id) {
      if (this.hotbedWorkspaceVerified) {
        if ((await this.ctx.storage.getAlarm()) === null) {
          await this.scheduleCheck();
        }
        return;
      }
      const existing = await hotbed.getWorkspace(state.hotbed_workspace_id);
      if (isHotbedWorkspaceLive(existing)) {
        this.hotbedWorkspaceVerified = true;
        if (
          state.workspace_dir &&
          state.hotbed_repo_dir &&
          !this.linkedHotbedRepos.has(state.workspace_dir)
        ) {
          if (await this.linkHotbedRepoDirIfPresent(state.workspace_dir)) {
            this.linkedHotbedRepos.add(state.workspace_dir);
          }
        }
        if ((await this.ctx.storage.getAlarm()) === null) {
          await this.scheduleCheck();
        }
        return;
      }
      this.updateState({
        hotbedWorkspaceId: null,
        hotbedServerCmdId: null,
        hotbedNode: null,
      });
      state = this.readState();
    }

    this.daemonProcess = null;
    this.daemonVerifiedToken = null;
    this.hotbedWorkspaceVerified = false;
    this.hotbedRuntimeVerified = false;
    this.linkedHotbedRepos.clear();
    this.linkedThreadDirs.clear();
    this.lastBrokerSyncAt = 0;
    this.activeDaemonCredHash = null;

    let hotbedProject = this.activeHotbedProject();
    const currentArch = hotbed.config.arch ?? "any";
    const savedSnapMeta = state.snapshot_id ? parseHotbedSnapshotKey(state.snapshot_image) : null;
    if (
      savedSnapMeta &&
      savedSnapMeta.arch === currentArch &&
      savedSnapMeta.project !== hotbedProject
    ) {
      emitLog("warn", "dockyard.vm.lifecycle", {
        ...this.vmLogContext(),
        phase: "hotbed.project_reconciled",
        previousProject: hotbedProject,
        restoredProject: savedSnapMeta.project,
        snapshotId: state.snapshot_id,
      });
      hotbedProject = savedSnapMeta.project;
      this.updateState({ hotbedProject });
      state = this.readState();
    }

    const resolveCandidateSnapshot = () => {
      const targetSnapshotKey = this.currentSnapshotKey();
      const id =
        state.snapshot_id && state.snapshot_image === targetSnapshotKey
          ? state.snapshot_id
          : state.base_snapshot_id && state.base_snapshot_image === targetSnapshotKey
            ? state.base_snapshot_id
            : null;
      return {
        candidateSnapshotId: id,
        isBaseFork: Boolean(id && id !== state.snapshot_id),
      };
    };

    let sessionId =
      state.hotbed_session_id ||
      formatHotbedSessionId(
        this.ctx.id.toString(),
        hotbedProject === hotbed.config.project ? undefined : hotbedProject,
      );

    try {
      await hotbed.startSession({
        id: sessionId,
        project: hotbedProject,
        t3codeThreadId: state.thread_id,
      });
    } catch (err) {
      const mismatch = parseHotbedSessionProjectMismatch(err);
      if (!mismatch) throw err;
      if (savedSnapMeta && savedSnapMeta.project === mismatch.existingProject) {
        emitLog("warn", "dockyard.vm.lifecycle", {
          ...this.vmLogContext(),
          phase: "hotbed.project_reconciled_on_mismatch",
          previousProject: hotbedProject,
          restoredProject: mismatch.existingProject,
          snapshotId: state.snapshot_id,
        });
        hotbedProject = mismatch.existingProject;
        this.updateState({ hotbedProject });
        state = this.readState();
      } else {
        const candidateSessionId = formatHotbedSessionId(this.ctx.id.toString(), hotbedProject);
        const nextSessionId =
          candidateSessionId !== sessionId
            ? candidateSessionId
            : formatHotbedSessionId(
                `${this.ctx.id.toString()}:${Date.now().toString(36)}`,
                hotbedProject,
              );
        emitLog("warn", "dockyard.vm.lifecycle", {
          ...this.vmLogContext(),
          phase: "hotbed.session_rotated",
          previousSessionId: sessionId,
          nextSessionId,
          existingProject: mismatch.existingProject,
          requestedProject: hotbedProject,
        });
        sessionId = nextSessionId;
      }
      await hotbed.startSession({
        id: sessionId,
        project: hotbedProject,
        t3codeThreadId: state.thread_id,
      });
    }

    this.updateState({ hotbedSessionId: sessionId });
    if ((await this.ctx.storage.getAlarm()) === null) await this.scheduleCheck();
    const { candidateSnapshotId, isBaseFork } = resolveCandidateSnapshot();

    let ws = null;
    let startedFromSnapshot = false;
    let restoredFrom = "fresh";
    if (candidateSnapshotId) {
      const maxAttempts = isBaseFork ? 1 : 2;
      let lastSnapErr: unknown = null;
      for (let snapAttempt = 0; snapAttempt < maxAttempts; snapAttempt++) {
        const snapStart = performance.now();
        try {
          ws = await hotbed.createWorkspace({
            sessionId,
            fromSnapshot: candidateSnapshotId,
          });
          startedFromSnapshot = true;
          restoredFrom = isBaseFork ? "hotbed-base-snapshot-fork" : "hotbed-snapshot";
          this.recordPerfEvent(
            "container.start",
            performance.now() - snapStart,
            true,
            `${restoredFrom}:${ws.node ?? ws.nodeId ?? "hotbed"}`,
          );
          break;
        } catch (err) {
          lastSnapErr = err;
          this.recordPerfEvent(
            "container.start",
            performance.now() - snapStart,
            false,
            `hotbed-snapshot-attempt-${snapAttempt + 1}:${err instanceof Error ? err.message : String(err)}`,
          );
          if (isBaseFork || isNotFoundError(err) || snapAttempt + 1 >= maxAttempts) {
            break;
          }
          await new Promise((r) => setTimeout(r, 1_500));
        }
      }
      if (!ws && !isBaseFork) {
        // Never silently boot an empty workspace for an existing thread snapshot; doing so
        // causes ProjectionStoreThreadNotFoundError and risks overwriting the real snapshot.
        const msg = lastSnapErr instanceof Error ? lastSnapErr.message : String(lastSnapErr);
        await this.finishHotbedSession(sessionId);
        throw new Error(`Failed to restore thread snapshot ${candidateSnapshotId}: ${msg}`);
      }
      if (!ws && isBaseFork && lastSnapErr) {
        console.warn(
          `[SandboxVmDO] Hotbed base snapshot fork (${candidateSnapshotId}) failed, falling back to fresh workspace:`,
          lastSnapErr instanceof Error ? lastSnapErr.message : String(lastSnapErr),
        );
      }
    }

    if (!ws) {
      const maxFreshAttempts = 2;
      let lastFreshErr: unknown = null;
      for (let freshAttempt = 0; freshAttempt < maxFreshAttempts; freshAttempt++) {
        const freshStart = performance.now();
        try {
          ws = await hotbed.createWorkspace({ sessionId });
          this.recordPerfEvent(
            "container.start",
            performance.now() - freshStart,
            true,
            `hotbed-fresh:${ws.node ?? ws.nodeId ?? "hotbed"}`,
          );
          restoredFrom = "hotbed-fresh";
          break;
        } catch (err) {
          lastFreshErr = err;
          this.recordPerfEvent(
            "container.start",
            performance.now() - freshStart,
            false,
            `hotbed-fresh-attempt-${freshAttempt + 1}:${err instanceof Error ? err.message : String(err)}`,
          );
          if (freshAttempt + 1 >= maxFreshAttempts) break;
          await new Promise((r) => setTimeout(r, 1_500));
        }
      }
      if (!ws) {
        await this.finishHotbedSession(sessionId);
        throw lastFreshErr ?? new Error("Failed to create fresh Hotbed workspace.");
      }
    }

    this.hotbedWorkspaceVerified = true;
    if (startedFromSnapshot && isBaseFork && state.workspace_dir) {
      this.linkedHotbedRepos.add(state.workspace_dir);
    }
    this.updateState({
      backendKind: "hotbed",
      hotbedWorkspaceId: ws.id,
      hotbedServerCmdId: null,
      hotbedNode: ws.node ?? ws.nodeId ?? null,
      lastRestoredFrom: restoredFrom,
      lastSavedAt: startedFromSnapshot ? Date.now() : state.last_saved_at,
      dirty: false,
    });

    if (!startedFromSnapshot) {
      await this.ensurePersistentLayoutDirs();
    }
  }

  private async ensureRunningUnlocked(): Promise<void> {
    if (this.isHotbed()) {
      await this.ensureHotbedRunningUnlocked();
      return;
    }
    const container = this.container!;
    const backups = this.backups!;
    if (!container.running) {
      this.daemonProcess = null;
      this.daemonVerifiedToken = null;
      this.lastBrokerSyncAt = 0;
      this.activeDaemonCredHash = null;
      const state = this.readState();
      const targetImage = this.currentImageRef();
      const targetSnapshotKey = this.currentSnapshotKey();
      let restoredFrom = "fresh";

      let startedFromSnapshot = false;
      const candidateSnapshotId =
        state.snapshot_id && state.snapshot_image === targetSnapshotKey
          ? state.snapshot_id
          : !state.t3_backup_json &&
              state.base_snapshot_id &&
              state.base_snapshot_image === targetSnapshotKey
            ? state.base_snapshot_id
            : null;
      const isBaseFork = Boolean(candidateSnapshotId && candidateSnapshotId !== state.snapshot_id);
      if (candidateSnapshotId) {
        const snapStart = performance.now();
        try {
          container.start({
            containerSnapshot: { id: candidateSnapshotId } as ContainerSnapshot,
            enableInternet: true,
            instance: CONTAINER_INSTANCE,
          });
          const probe = await container.exec(["true"]);
          if ((await probe.output()).exitCode === 0) {
            startedFromSnapshot = true;
            restoredFrom = isBaseFork ? "base-snapshot-fork" : "snapshot";
            this.recordPerfEvent(
              "container.start",
              performance.now() - snapStart,
              true,
              `${restoredFrom}:${CONTAINER_INSTANCE}`,
            );
          }
        } catch (err) {
          this.recordPerfEvent(
            "container.start",
            performance.now() - snapStart,
            false,
            `snapshot-fallback:${err instanceof Error ? err.message : String(err)}`,
          );
          console.warn(
            `[SandboxVmDO] Snapshot restore (${candidateSnapshotId}) failed, falling back to image + R2 backup:`,
            err instanceof Error ? err.message : String(err),
          );
          if (container.running) {
            await container.destroy("snapshot-fallback").catch(() => {});
          }
        }
      }

      if (!startedFromSnapshot) {
        const imgStart = performance.now();
        container.start({
          image: targetImage,
          enableInternet: true,
          instance: CONTAINER_INSTANCE,
        });
        const prep = await container.exec(["mkdir", "-p", "/workspace", "/var/lib/dockyard"]);
        await prep.output();
        this.recordPerfEvent(
          "container.start",
          performance.now() - imgStart,
          true,
          `image:${CONTAINER_INSTANCE}`,
        );

        const r2Start = performance.now();
        let restoredCount = 0;
        let restoredAnyR2 = false;
        const t3Backup = parseBackupRecord(state.t3_backup_json);
        if (t3Backup) {
          try {
            await backups.restore(t3Backup);
            restoredAnyR2 = true;
            restoredCount++;
          } catch (err) {
            console.warn(
              `[SandboxVmDO] T3 state R2 restore (${t3Backup.id}) failed:`,
              err instanceof Error ? err.message : String(err),
            );
          }
        }

        const stateBackup = parseBackupRecord(state.state_backup_json);
        if (stateBackup) {
          try {
            await backups.restore(stateBackup);
            restoredAnyR2 = true;
            restoredCount++;
          } catch (err) {
            console.warn(
              `[SandboxVmDO] Agent state R2 restore (${stateBackup.id}) failed:`,
              err instanceof Error ? err.message : String(err),
            );
          }
        }

        const wsBackups = parseBackupMap(state.workspace_backups_json);
        const legacyWsBackup = parseBackupRecord(state.workspace_backup_json);
        if (legacyWsBackup && !wsBackups[legacyWsBackup.dir]) {
          wsBackups[legacyWsBackup.dir] = legacyWsBackup;
        }
        for (const record of Object.values(wsBackups)) {
          try {
            await backups.restore(record);
            restoredAnyR2 = true;
            restoredCount++;
          } catch (err) {
            console.warn(
              `[SandboxVmDO] Workspace R2 restore (${record.dir}) failed:`,
              err instanceof Error ? err.message : String(err),
            );
          }
        }
        if (restoredCount > 0) {
          this.recordPerfEvent(
            "r2.restore",
            performance.now() - r2Start,
            true,
            `count=${restoredCount}`,
          );
        }
        restoredFrom = restoredAnyR2 ? "r2-backup" : "fresh";
      }

      if (!startedFromSnapshot) {
        await this.ensurePersistentLayoutDirs();
        await this.seedT3SettingsIfMissing();
      }
      this.updateState({
        backendKind: "cloudflare",
        lastRestoredFrom: restoredFrom,
        lastSavedAt: startedFromSnapshot ? Date.now() : state.last_saved_at,
        dirty: false,
      });
    }

    await this.runtimeKeepAlive();
    if ((await this.ctx.storage.getAlarm()) === null) {
      await this.scheduleCheck();
    }
  }

  private async ensureRunning(): Promise<void> {
    if (this.isHotbed()) {
      if (this.hotbedWorkspaceVerified && this.isVmRunning()) {
        if ((await this.ctx.storage.getAlarm()) === null) {
          await this.scheduleCheck();
        }
        return;
      }
      await this.exclusive(() => this.ensureRunningUnlocked());
      return;
    }
    if (this.container?.running) {
      await this.runtimeKeepAlive();
      if ((await this.ctx.storage.getAlarm()) === null) {
        await this.scheduleCheck();
      }
      return;
    }
    await this.exclusive(() => this.ensureRunningUnlocked());
  }

  private async probeDaemonSession(
    token: string | null,
  ): Promise<{ readonly reachable: boolean; readonly tokenValid: boolean }> {
    if (!this.isVmRunning()) return { reachable: false, tokenValid: false };
    try {
      if (token) {
        const res = await this.runtimeFetchPort(
          T3_DAEMON_PORT,
          "http://container/api/auth/session",
          {
            headers: { Authorization: `Bearer ${token}` },
            signal: AbortSignal.timeout(4_000),
          },
        );
        if (res.status === 200) {
          const parsed = (await res.json().catch(() => null)) as { authenticated?: boolean } | null;
          return { reachable: true, tokenValid: parsed?.authenticated === true };
        }
        if (res.status === 401 || res.status === 403) {
          return { reachable: true, tokenValid: false };
        }
        return { reachable: false, tokenValid: false };
      }
      const res = await this.runtimeFetchPort(
        T3_DAEMON_PORT,
        "http://container/.well-known/t3/environment",
        { signal: AbortSignal.timeout(4_000) },
      );
      return { reachable: res.status === 200, tokenValid: false };
    } catch {
      return { reachable: false, tokenValid: false };
    }
  }

  private async isDaemonReachable(): Promise<boolean> {
    if (!this.isVmRunning()) return false;
    try {
      const res = await this.runtimeFetchPort(
        T3_DAEMON_PORT,
        "http://container/.well-known/t3/environment",
        { signal: AbortSignal.timeout(4_000) },
      );
      return res.status === 200;
    } catch {
      return false;
    }
  }

  private async isDaemonTokenValid(token: string): Promise<boolean> {
    try {
      const res = await this.runtimeFetchPort(T3_DAEMON_PORT, "http://container/api/auth/session", {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(4_000),
      });
      if (!res.ok) return false;
      const parsed = (await res.json()) as { authenticated?: boolean };
      return parsed.authenticated === true;
    } catch {
      return false;
    }
  }

  private async issueDaemonToken(): Promise<string> {
    const out = await this.runtimeExec(
      [
        "node",
        this.getT3Bin(),
        "auth",
        "session",
        "issue",
        "--base-dir",
        T3_BASE_DIR,
        "--ttl",
        "3650d",
        "--label",
        "dockyard7-edge-proxy",
        "--token-only",
      ],
      { env: this.getBaseExecEnv(), timeoutMs: 20_000 },
    );
    const token = out.stdout.trim().split("\n").at(-1)?.trim() ?? "";
    if (out.exitCode !== 0 || !token) {
      throw new Error(
        `Failed to issue T3 daemon auth token (${out.exitCode}): ${out.stderr.trim()}`,
      );
    }
    this.updateState({ daemonToken: token });
    return token;
  }

  private async loadDaemonEnvAndSyncFiles(launchCtx: DaemonLaunchContext): Promise<{
    readonly env: Record<string, string>;
    readonly credHash: string;
  }> {
    const state = this.readState();
    const skipUserCreds = launchCtx.skipUserCredentials === true;
    const brokerBase = launchCtx.brokerOrigin.replace(/\/+$/, "");
    const effectiveThreadId = launchCtx.threadId ?? state.thread_id;
    const effectiveWorkstreamId =
      launchCtx.workstreamId !== undefined
        ? launchCtx.workstreamId?.trim() || null
        : state.workstream_id;
    const brokerEnvContent = skipUserCreds
      ? ""
      : [
          `export DOCKYARD_BROKER_URL=${shellSingleQuote(brokerBase)}`,
          `export DOCKYARD_BROKER_ORIGIN=${shellSingleQuote(brokerBase)}`,
          `export DOCKYARD_BROKER_TOKEN=${shellSingleQuote(launchCtx.brokerToken)}`,
          ...(effectiveThreadId
            ? [`export DOCKYARD_THREAD_ID=${shellSingleQuote(effectiveThreadId)}`]
            : []),
          ...(effectiveWorkstreamId
            ? [`export DOCKYARD_WORKSTREAM_ID=${shellSingleQuote(effectiveWorkstreamId)}`]
            : []),
          "",
        ].join("\n");
    const opencodeConfig = skipUserCreds
      ? null
      : await buildWorkersAiOpenCodeConfig(launchCtx.brokerOrigin, launchCtx.brokerToken);

    const [claudeCred, codexCred, agyCred, githubAuth] = skipUserCreds
      ? [null, null, null, null]
      : await Promise.all([
          resolveOrgProviderCredential(
            this.env,
            launchCtx.orgId,
            "claudeAgent",
            launchCtx.userId,
          ).catch(() => null),
          resolveOrgProviderCredential(this.env, launchCtx.orgId, "codex", launchCtx.userId).catch(
            () => null,
          ),
          resolveOrgProviderCredential(
            this.env,
            launchCtx.orgId,
            "antigravity",
            launchCtx.userId,
          ).catch(() => null),
          // Keep GIT_AUTHOR_* / GIT_COMMITTER_* tied to the acting user, not another org member.
          orgMemberStub(this.env, launchCtx.orgId, launchCtx.userId)
            .getFreshGitHubToken(launchCtx.userId)
            .catch(() => null),
        ]);

    const gitUserName = (githubAuth?.githubLogin || launchCtx.userId).trim();
    const gitUserEmail = githubAuth?.githubLogin
      ? `${githubAuth.githubLogin}@users.noreply.github.com`
      : `${launchCtx.userId}@users.noreply.d7.semistrict.com`;

    const internalBrokerSecret = await this.computeInternalBrokerSecret();
    const env: Record<string, string> = {
      ...this.getBaseExecEnv(),
      IS_SANDBOX: "1",
      T3CODE_SERVER_BROWSER_SANDBOX: "0",
      T3CODE_DISTRIBUTED_DELEGATE_URL: `${brokerBase}/_sandbox-broker/orchestrator`,
      T3CODE_DISTRIBUTED_INTERNAL_SECRET: internalBrokerSecret,
      ...(gitUserName ? { GIT_AUTHOR_NAME: gitUserName, GIT_COMMITTER_NAME: gitUserName } : {}),
      ...(gitUserEmail
        ? { GIT_AUTHOR_EMAIL: gitUserEmail, GIT_COMMITTER_EMAIL: gitUserEmail }
        : {}),
      ...(skipUserCreds
        ? {}
        : {
            DOCKYARD_BROKER_URL: brokerBase,
            DOCKYARD_BROKER_ORIGIN: brokerBase,
            DOCKYARD_BROKER_TOKEN: launchCtx.brokerToken,
            ...(effectiveThreadId ? { DOCKYARD_THREAD_ID: effectiveThreadId } : {}),
            ...(effectiveWorkstreamId ? { DOCKYARD_WORKSTREAM_ID: effectiveWorkstreamId } : {}),
            T3CODE_SHELL_SYNC_URL: `${brokerBase}/_sandbox-broker/orchestrator/shell-sync`,
            T3CODE_DISTRIBUTED_TOKEN: launchCtx.brokerToken,
            T3CODE_DISTRIBUTED_TOKEN_FILE: "/tmp/dockyard-broker.token",
          }),
      ...(opencodeConfig ? { OPENCODE_CONFIG_CONTENT: opencodeConfig } : {}),
      AGY_ACP_FORCE_FILE_STORAGE: "1",
      AGY_CLI_DISABLE_AUTO_UPDATE: "true",
      GEMINI_HOME: `${PERSISTENT_STATE_DIR}/antigravity`,
    };

    const effectiveEnvId = launchCtx.environmentId ?? state.environment_id;

    if (!this.isHotbed()) {
      await Promise.all([
        this.runtimeMkdir(PERSISTENT_STATE_DIR),
        this.runtimeMkdir(`${PERSISTENT_STATE_DIR}/codex`),
        this.runtimeMkdir(`${T3_BASE_DIR}/userdata`),
        this.runtimeMkdir(T3_ANTIGRAVITY_ACP_DIR),
      ]);
    }

    const writeOps: Array<Promise<void>> = [];
    if (!skipUserCreds) {
      writeOps.push(
        this.runtimeWriteFile("/tmp/dockyard-broker.env", brokerEnvContent),
        this.runtimeWriteFile("/tmp/dockyard-broker.token", `${launchCtx.brokerToken}\n`),
      );
      if (opencodeConfig) {
        writeOps.push(
          this.runtimeWriteFile(`${PERSISTENT_STATE_DIR}/opencode.json`, `${opencodeConfig}\n`),
        );
      }
      if (gitUserName || gitUserEmail) {
        const gitConfigLines = [
          "[user]",
          ...(gitUserName ? [`\tname = ${gitUserName.replace(/[\r\n]+/g, " ")}`] : []),
          ...(gitUserEmail ? [`\temail = ${gitUserEmail.replace(/[\r\n]+/g, " ")}`] : []),
          "[init]",
          "\tdefaultBranch = main",
          "[safe]",
          "\tdirectory = *",
          "",
        ];
        writeOps.push(
          this.runtimeWriteFile(`${this.getHomeDir()}/.gitconfig`, gitConfigLines.join("\n")),
        );
      }
    } else {
      writeOps.push(
        this.runtimeRemoveFile("/tmp/dockyard-broker.env", { force: true }).catch(() => {}),
        this.runtimeRemoveFile("/tmp/dockyard-broker.token", { force: true }).catch(() => {}),
        this.runtimeRemoveFile(`${PERSISTENT_STATE_DIR}/opencode.json`, { force: true }).catch(
          () => {},
        ),
      );
    }
    if (effectiveEnvId) {
      writeOps.push(
        this.runtimeWriteFile(`${T3_BASE_DIR}/userdata/environment-id`, `${effectiveEnvId}\n`),
      );
    }
    // Ensure textGenerationModelSelection never defaults to an unconnected CLI (e.g. Codex/Antigravity)
    // before provider probes finish, so branch renaming and auto-titles work immediately via OpenCode.
    const effectiveSettingsObj: Record<string, unknown> = (() => {
      if (launchCtx.cachedSettingsJson) {
        try {
          const parsed = JSON.parse(launchCtx.cachedSettingsJson);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            return { ...(parsed as Record<string, unknown>) };
          }
        } catch {
          // fall back to fresh object
        }
      }
      return {
        providerInstances: {
          opencode: { driver: "opencode", enabled: true },
          claudeAgent: { driver: "claudeAgent", enabled: true },
          codex: { driver: "codex", enabled: true },
          antigravity: { driver: "antigravity", enabled: true },
        },
      };
    })();
    if (
      !effectiveSettingsObj.providerInstances ||
      typeof effectiveSettingsObj.providerInstances !== "object"
    ) {
      effectiveSettingsObj.providerInstances = {
        opencode: { driver: "opencode", enabled: true },
        claudeAgent: { driver: "claudeAgent", enabled: true },
        codex: { driver: "codex", enabled: true },
        antigravity: { driver: "antigravity", enabled: true },
      };
    }
    const tg =
      effectiveSettingsObj.textGenerationModelSelection &&
      typeof effectiveSettingsObj.textGenerationModelSelection === "object"
        ? (effectiveSettingsObj.textGenerationModelSelection as Record<string, unknown>)
        : null;
    const tgInstance = typeof tg?.instanceId === "string" ? tg.instanceId : null;
    const tgMissingCreds =
      !tgInstance ||
      (tgInstance === "codex" && !codexCred) ||
      (tgInstance === "claudeAgent" && !claudeCred) ||
      (tgInstance === "antigravity" && !agyCred);
    if (tgMissingCreds) {
      effectiveSettingsObj.textGenerationModelSelection = codexCred
        ? { instanceId: "codex", model: "gpt-6-luna" }
        : claudeCred
          ? { instanceId: "claudeAgent", model: "claude-haiku-5-5" }
          : agyCred
            ? { instanceId: "antigravity", model: "gemini-3-flash" }
            : { instanceId: "opencode", model: "opencode/beam-free" };
    }
    if (agyCred?.authType === "api-key") {
      const pi = effectiveSettingsObj.providerInstances as Record<string, Record<string, unknown>>;
      const existingAgy = (pi.antigravity ?? {}) as Record<string, unknown>;
      const existingCfg = (existingAgy.config as Record<string, unknown> | undefined) ?? {};
      pi.antigravity = {
        ...existingAgy,
        driver: "antigravity",
        enabled: true,
        config: {
          ...existingCfg,
          authMethod: "gemini-api-key",
          apiKey: agyCred.accessToken,
        },
      };
    } else if (!agyCred) {
      const pi = effectiveSettingsObj.providerInstances as Record<string, Record<string, unknown>>;
      const existingAgy = pi.antigravity as { config?: Record<string, unknown> } | undefined;
      if (existingAgy?.config?.apiKey) {
        delete existingAgy.config.apiKey;
      }
    }

    if (launchCtx.cachedSettingsJson || tgMissingCreds || agyCred?.authType === "api-key") {
      writeOps.push(
        this.runtimeWriteFile(
          `${T3_BASE_DIR}/userdata/settings.json`,
          `${JSON.stringify(effectiveSettingsObj)}\n`,
        ),
      );
    }
    if (launchCtx.cachedKeybindingsJson) {
      writeOps.push(
        this.runtimeWriteFile(
          `${T3_BASE_DIR}/userdata/keybindings.json`,
          `${launchCtx.cachedKeybindingsJson}\n`,
        ),
      );
    }

    if (claudeCred) {
      if (claudeCred.authType === "api-key") {
        env.ANTHROPIC_API_KEY = claudeCred.accessToken;
      } else {
        env.CLAUDE_CODE_OAUTH_TOKEN = claudeCred.accessToken;
      }
    }

    if (codexCred) {
      if (codexCred.authType === "api-key") {
        env.OPENAI_API_KEY = codexCred.accessToken;
        writeOps.push(
          this.runtimeRemoveFile(`${PERSISTENT_STATE_DIR}/codex/auth.json`, { force: true }).catch(
            () => {},
          ),
        );
      } else {
        const authPayload = {
          auth_mode: "chatgpt",
          OPENAI_API_KEY: null,
          tokens: {
            id_token: codexCred.idToken ?? "",
            access_token: codexCred.accessToken,
            refresh_token: "",
            account_id: codexCred.accountId ?? "",
          },
          last_refresh: new Date().toISOString(),
        };
        writeOps.push(
          this.runtimeWriteFile(
            `${PERSISTENT_STATE_DIR}/codex/auth.json`,
            JSON.stringify(authPayload),
          ),
        );
      }
    } else {
      writeOps.push(
        this.runtimeRemoveFile(`${PERSISTENT_STATE_DIR}/codex/auth.json`, { force: true }).catch(
          () => {},
        ),
      );
    }

    if (agyCred) {
      const authType = agyCred.authType === "api-key" ? "gemini-api-key" : "oauth-personal";
      writeOps.push(
        this.runtimeWriteFile(
          `${T3_ANTIGRAVITY_ACP_DIR}/settings.json`,
          `${JSON.stringify({ auth: { type: authType } })}\n`,
        ),
      );
      if (agyCred.authType === "api-key") {
        env.GEMINI_API_KEY = agyCred.accessToken;
        writeOps.push(
          this.runtimeRemoveFile(`${T3_ANTIGRAVITY_ACP_DIR}/antigravity-oauth-token`, {
            force: true,
          }).catch(() => {}),
          this.runtimeRemoveFile(
            `${PERSISTENT_STATE_DIR}/antigravity/antigravity-acp/acp_token.json`,
            {
              force: true,
            },
          ).catch(() => {}),
        );
      } else {
        writeOps.push(
          this.runtimeWriteFile(
            `${T3_ANTIGRAVITY_ACP_DIR}/antigravity-oauth-token`,
            agyCred.accessToken,
          ),
        );
      }
    } else {
      writeOps.push(
        this.runtimeRemoveFile(`${T3_ANTIGRAVITY_ACP_DIR}/antigravity-oauth-token`, {
          force: true,
        }).catch(() => {}),
        this.runtimeRemoveFile(`${T3_ANTIGRAVITY_ACP_DIR}/settings.json`, { force: true }).catch(
          () => {},
        ),
        this.runtimeRemoveFile(
          `${PERSISTENT_STATE_DIR}/antigravity/antigravity-acp/acp_token.json`,
          {
            force: true,
          },
        ).catch(() => {}),
      );
    }

    await Promise.all(writeOps);

    const credHash = await sha256Hex(
      JSON.stringify({
        claude: claudeCred ? [claudeCred.authType, claudeCred.accessToken] : null,
        codex: codexCred ? [codexCred.authType, codexCred.accessToken, codexCred.accountId] : null,
        agy: agyCred ? [agyCred.authType, agyCred.accessToken] : null,
        opencodeCatalog: OPENCODE_CATALOG_VERSION,
      }),
    );

    return { env, credHash };
  }

  private async stopDaemonProcess(): Promise<void> {
    this.daemonVerifiedToken = null;
    if (this.daemonProcess) {
      try {
        this.daemonProcess.kill(15);
      } catch {
        // ignore
      }
      this.daemonProcess = null;
    }
    if (this.isHotbed()) {
      const state = this.readState();
      if (state.hotbed_server_cmd_id) {
        const stopId = state.hotbed_server_cmd_id;
        await this.hotbed!.stopCommand(stopId).catch(() => {});
        const stopDeadline = Date.now() + 3_500;
        while (Date.now() < stopDeadline) {
          const status = await this.hotbed!.queryCommandState(stopId);
          if (
            !status.state ||
            status.state === "COMMAND_STATE_SUCCEEDED" ||
            status.state === "COMMAND_STATE_FAILED" ||
            status.state === "COMMAND_STATE_CANCELLED"
          ) {
            break;
          }
          await new Promise((r) => setTimeout(r, 200));
        }
        this.updateState({ hotbedServerCmdId: null });
      }
      return;
    }
    if (this.container?.running) {
      const stop = await this.container.exec([
        "/bin/bash",
        "-lc",
        `pkill -TERM -f '/opt/t3-server/dist/bin.mjs serve' 2>/dev/null || true; for i in 1 2 3 4 5 6; do pgrep -f '/opt/t3-server/dist/bin.mjs serve' >/dev/null 2>&1 || break; sleep 0.3; done; pkill -KILL -f '/opt/t3-server/dist/bin.mjs serve' 2>/dev/null || true`,
      ]);
      await stop.output().catch(() => {});
    }
  }

  private async wipeEphemeralSecrets(): Promise<void> {
    if (!this.isVmRunning()) return;
    await Promise.all([
      this.runtimeRemoveFile(`${PERSISTENT_STATE_DIR}/codex/auth.json`, { force: true }).catch(
        () => {},
      ),
      this.runtimeRemoveFile(`${PERSISTENT_STATE_DIR}/opencode.json`, { force: true }).catch(
        () => {},
      ),
      this.runtimeRemoveFile(`${T3_ANTIGRAVITY_ACP_DIR}/antigravity-oauth-token`, {
        force: true,
      }).catch(() => {}),
      this.runtimeRemoveFile(`${T3_ANTIGRAVITY_ACP_DIR}/settings.json`, { force: true }).catch(
        () => {},
      ),
      this.runtimeRemoveFile(`${PERSISTENT_STATE_DIR}/antigravity/antigravity-acp/acp_token.json`, {
        force: true,
      }).catch(() => {}),
      this.runtimeRemoveFile("/tmp/dockyard-broker.env", { force: true }).catch(() => {}),
      this.runtimeRemoveFile("/tmp/dockyard-broker.token", { force: true }).catch(() => {}),
    ]);
  }

  private async ensureHotbedRuntimeInstalled(launchCtx: DaemonLaunchContext): Promise<void> {
    if (!this.isHotbed() || this.hotbedRuntimeVerified) return;
    // A restored snapshot can predate the deployed server. Only update between daemon runs.
    if (this.readState().hotbed_server_cmd_id) return;
    const bin = this.getT3Bin();
    const runtime =
      bin === T3_BIN ? await this.env.BACKUPS.head("system/hotbed-runtime/t3-server.tar.gz") : null;
    const check = await this.runtimeExec(
      [
        "/bin/bash",
        "-lc",
        `command -v node >/dev/null 2>&1 && test -x ${shellSingleQuote(bin)}` +
          (runtime ? " && cat /opt/t3-server/dist/.runtime-etag 2>/dev/null" : ""),
      ],
      { timeoutMs: 15_000 },
    );
    if (check.exitCode === 0 && (!runtime || check.stdout.trim() === runtime.etag)) {
      this.hotbedRuntimeVerified = true;
      return;
    }

    const brokerBase = launchCtx.brokerOrigin.replace(/\/+$/, "");
    const bootstrapStart = performance.now();
    const res = await this.runtimeExec(
      [
        "/bin/bash",
        "-lc",
        [
          "set -euo pipefail",
          'curl -fsSL -H "Authorization: Bearer $DOCKYARD_BROKER_TOKEN" "$DOCKYARD_BROKER_URL/_sandbox-broker/runtime-assets/provision.sh" -o /tmp/dockyard-provision.sh',
          'curl -fsSL -H "Authorization: Bearer $DOCKYARD_BROKER_TOKEN" "$DOCKYARD_BROKER_URL/_sandbox-broker/runtime-assets/t3-server.tar.gz" -o /tmp/dockyard-t3-server.tar.gz',
          'curl -fsSL -H "Authorization: Bearer $DOCKYARD_BROKER_TOKEN" "$DOCKYARD_BROKER_URL/_sandbox-broker/runtime-assets/git-credential-dockyard.sh" -o /tmp/git-credential-dockyard.sh',
          'curl -fsSL -H "Authorization: Bearer $DOCKYARD_BROKER_TOKEN" "$DOCKYARD_BROKER_URL/_sandbox-broker/runtime-assets/gh-shim.mjs" -o /tmp/gh-shim.mjs',
          "sudo bash /tmp/dockyard-provision.sh",
          ...(runtime
            ? [
                `echo ${shellSingleQuote(runtime.etag)} | sudo tee /opt/t3-server/dist/.runtime-etag >/dev/null`,
              ]
            : []),
        ].join(" && "),
      ],
      {
        env: {
          DOCKYARD_BROKER_URL: brokerBase,
          DOCKYARD_BROKER_TOKEN: launchCtx.brokerToken,
        },
        timeoutMs: 300_000,
      },
    );
    this.recordPerfEvent(
      "hotbed.runtime_bootstrap",
      performance.now() - bootstrapStart,
      res.exitCode === 0,
      res.exitCode === 0 ? this.activeHotbedProject() : res.stderr.slice(0, 200),
    );
    if (res.exitCode !== 0) {
      throw new Error(
        `Failed to bootstrap Dockyard runtime inside Hotbed project ${this.activeHotbedProject()}: ${res.stderr.trim().slice(-500)}`,
      );
    }
    this.hotbedRuntimeVerified = true;
  }

  private async ensureDaemonRunningInternal(
    launchCtx: DaemonLaunchContext,
    forceRestart = false,
  ): Promise<string> {
    this.busy++;
    try {
      let attempt = 0;
      while (true) {
        const existingWorkspaceId = this.isHotbed() ? this.readState().hotbed_workspace_id : null;
        try {
          return await this.ensureDaemonRunningAttempt(launchCtx, forceRestart);
        } catch (err) {
          if (
            attempt === 0 &&
            existingWorkspaceId &&
            (await this.hotbedWorkspaceGone(err, existingWorkspaceId)) &&
            this.readState().hotbed_workspace_id === existingWorkspaceId
          ) {
            attempt++;
            this.invalidateHotbedWorkspace(err instanceof Error ? err.message : String(err));
            continue;
          }
          throw err;
        }
      }
    } finally {
      this.busy--;
    }
  }

  private async ensureDaemonRunningAttempt(
    launchCtx: DaemonLaunchContext,
    forceRestart = false,
  ): Promise<string> {
    await this.ensureRunningUnlocked();
    await this.ensureHotbedRuntimeInstalled(launchCtx);
    this.lastLaunchCtx = launchCtx;

    const state = this.readState();
    const skipPreProbe = this.isHotbed() && !state.hotbed_server_cmd_id;
    const alreadyUp = skipPreProbe ? false : await this.isDaemonReachable();
    let token = state.daemon_token;

    // Never kill a healthy running daemon on routine HTTP requests or DO wakeups.
    // File-backed credentials/configs sync non-destructively; only explicit `forceRestart`
    // (provider connect/disconnect) restarts `t3 serve`.
    if (!forceRestart && alreadyUp && token && (await this.isDaemonTokenValid(token))) {
      this.daemonVerifiedToken = token;
      if (!this.activeDaemonCredHash && state.cred_hash) {
        this.activeDaemonCredHash = state.cred_hash;
      }
      if (
        this.lastBrokerSyncAt === 0 ||
        Date.now() - this.lastBrokerSyncAt > BROKER_RESYNC_INTERVAL_MS
      ) {
        const envSyncStart = performance.now();
        const { credHash } = await this.loadDaemonEnvAndSyncFiles(launchCtx);
        this.recordPerfEvent("daemon.env_sync", performance.now() - envSyncStart, true, "warm");
        this.activeDaemonCredHash = credHash;
        this.lastBrokerSyncAt = Date.now();
        this.updateState({ credHash });
      }
      return token;
    }

    const envSyncStart = performance.now();
    const { env: daemonEnv, credHash } = await this.loadDaemonEnvAndSyncFiles(launchCtx);
    const envSyncMs = performance.now() - envSyncStart;
    this.recordPerfEvent(
      "daemon.env_sync",
      envSyncMs,
      true,
      forceRestart ? "force-restart" : "cold",
    );
    this.lastBrokerSyncAt = Date.now();

    if (forceRestart && alreadyUp) {
      await this.stopDaemonProcess();
    }

    // Issue bearer token before starting serve (fast local SQLite write) if missing
    if (!token) {
      token = await this.issueDaemonToken();
    }

    if (skipPreProbe || !(await this.isDaemonReachable())) {
      const bootStart = performance.now();
      const serveArgs = [
        "node",
        this.getT3Bin(),
        "serve",
        "--base-dir",
        T3_BASE_DIR,
        "--host",
        "0.0.0.0",
        "--port",
        String(T3_DAEMON_PORT),
      ];

      let hotbedServeCmdId: string | null = null;
      let tokenValidFromBoot = false;
      const ephemeralSecretPaths = [
        `${PERSISTENT_STATE_DIR}/codex/auth.json`,
        `${PERSISTENT_STATE_DIR}/opencode.json`,
        `${T3_ANTIGRAVITY_ACP_DIR}/antigravity-oauth-token`,
        `${T3_ANTIGRAVITY_ACP_DIR}/settings.json`,
        `${PERSISTENT_STATE_DIR}/antigravity/antigravity-acp/acp_token.json`,
        "/tmp/dockyard-broker.env",
        "/tmp/dockyard-broker.token",
      ];
      const launchDaemonProcess = async (): Promise<void> => {
        if (this.isHotbed()) {
          const wsId = this.requireHotbedWorkspaceId();
          const curState = this.readState();
          // Reuse an already-queued or running t3-serve command instead of piling duplicates onto the node.
          if (!forceRestart && curState.hotbed_server_cmd_id) {
            const existingCmd = await this.hotbed!.queryCommandState(curState.hotbed_server_cmd_id);
            if (
              existingCmd.state === "COMMAND_STATE_QUEUED" ||
              existingCmd.state === "COMMAND_STATE_RUNNING"
            ) {
              hotbedServeCmdId = curState.hotbed_server_cmd_id;
              return;
            }
          } else if (forceRestart && curState.hotbed_server_cmd_id) {
            await this.hotbed!.stopCommand(curState.hotbed_server_cmd_id).catch(() => {});
            this.updateState({ hotbedServerCmdId: null });
          }

          const linkCmds: Array<string> = [];
          if (curState.workspace_dir && curState.hotbed_repo_dir) {
            linkCmds.push(
              `if [ ! -d ${shellSingleQuote(`${curState.workspace_dir}/.git`)} ] && [ -d ${shellSingleQuote(`${curState.hotbed_repo_dir}/.git`)} ]; then mkdir -p "$(dirname ${shellSingleQuote(curState.workspace_dir)})" && rm -rf ${shellSingleQuote(curState.workspace_dir)} && ln -sfn ${shellSingleQuote(curState.hotbed_repo_dir)} ${shellSingleQuote(curState.workspace_dir)}; fi`,
            );
            this.linkedHotbedRepos.add(curState.workspace_dir);
          }
          if (curState.thread_id && curState.workspace_dir) {
            const safeThreadLink = `/workspace/threads/${curState.thread_id.replace(/[^a-zA-Z0-9._-]/g, "_")}`;
            linkCmds.push(
              `mkdir -p /workspace/threads ${shellSingleQuote(curState.workspace_dir)} && ln -sfn ${shellSingleQuote(curState.workspace_dir)} ${shellSingleQuote(safeThreadLink)}`,
            );
            this.linkedThreadDirs.add(curState.thread_id);
          }
          // Trap SIGTERM/SIGINT inside the already-running t3-serve process so sleep/snapshot can
          // quiesce SQLite WAL and wipe ephemeral secrets via StopCommand without queuing a new RunCommand.
          const cleanupBody = [
            `if [ -n "\${_DY7_PID:-}" ]; then kill -TERM "$_DY7_PID" 2>/dev/null || true; for _i in 1 2 3 4 5 6 7 8; do kill -0 "$_DY7_PID" 2>/dev/null || break; sleep 0.2; done; kill -KILL "$_DY7_PID" 2>/dev/null || true; wait "$_DY7_PID" 2>/dev/null || true; fi`,
            `for _db in ${shellSingleQuote(`${T3_BASE_DIR}/userdata/statev2.sqlite`)} ${shellSingleQuote(`${PERSISTENT_STATE_DIR}/xdg-data/opencode/opencode.db`)}; do if [ -f "$_db" ] && command -v sqlite3 >/dev/null 2>&1; then sqlite3 "$_db" "PRAGMA wal_checkpoint(TRUNCATE);" >/dev/null 2>&1 || true; fi; done`,
            `rm -f ${ephemeralSecretPaths.map(shellSingleQuote).join(" ")}`,
            `exit 0`,
          ].join("; ");
          const scriptLines = [
            ...linkCmds,
            `_dy7_cleanup() { ${cleanupBody}; }`,
            `trap _dy7_cleanup TERM INT`,
            `${serveArgs.map(shellSingleQuote).join(" ")} &`,
            `_DY7_PID=$!`,
            `wait "$_DY7_PID"`,
          ];
          const cmd = await this.hotbed!.runCommand({
            workspaceId: wsId,
            args: ["/bin/bash", "-lc", scriptLines.join("\n")],
            // Use /work for Hotbed repos so ReviewService canonical workspace-root checks allow /work/<repo> symlinks.
            cwd: curState.hotbed_repo_dir ? "/work" : "/workspace",
            env: daemonEnv,
            kind: "server",
            port: T3_DAEMON_PORT,
            description: "t3-serve",
            tty: "TTY_MODE_OFF",
          });
          hotbedServeCmdId = cmd.id;
          this.updateState({ hotbedServerCmdId: cmd.id });
        } else {
          const proc = await this.container!.exec(serveArgs, {
            cwd: "/workspace",
            env: daemonEnv,
          });
          this.daemonProcess = proc;

          // Drain stdout/stderr so pipes never fill and surface errors to Cloudflare logs
          const drain = async (stream: ReadableStream<Uint8Array> | null, label: string) => {
            if (!stream) return;
            const reader = stream.getReader();
            const decoder = new TextDecoder();
            try {
              while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                const text = decoder.decode(value, { stream: true }).trim();
                if (text && label === "stderr") {
                  console.warn(`[t3-daemon:${label}]`, text.slice(0, 600));
                }
              }
            } catch {
              // ignore
            } finally {
              reader.releaseLock();
            }
          };
          this.ctx.waitUntil(
            Promise.all([drain(proc.stdout, "stdout"), drain(proc.stderr, "stderr")]),
          );
        }
      };

      await launchDaemonProcess();

      let retriedAfterBootstrap = false;
      const bootStartedAt = Date.now();
      const bootBudgetMs = this.isHotbed() ? 45_000 : 30_000;
      let deadline = bootStartedAt + bootBudgetMs;
      const maxQueuedDeadline = bootStartedAt + 90_000;
      let ready = false;
      let pollCount = 0;
      let crashLogs = "";
      let lastCmdState: string | null = null;
      let lastCmdReason: string | null = null;
      while (Date.now() < deadline && this.isVmRunning() && !this.destroyed) {
        const probe = await this.probeDaemonSession(token);
        if (probe.reachable) {
          ready = true;
          tokenValidFromBoot = probe.tokenValid;
          break;
        }
        pollCount++;
        if (this.isHotbed() && hotbedServeCmdId && pollCount % 8 === 0) {
          const cmdStatus = await this.hotbed!.queryCommandState(hotbedServeCmdId);
          lastCmdState = cmdStatus.state;
          lastCmdReason = cmdStatus.reason;
          if (cmdStatus.state === "COMMAND_STATE_QUEUED") {
            // Give queued commands extra headroom while waiting for Hotbed node memory/capacity,
            // while still enforcing a 30s boot budget once admitted.
            deadline = Math.min(maxQueuedDeadline, Date.now() + 25_000);
          } else if (
            cmdStatus.state === "COMMAND_STATE_FAILED" ||
            cmdStatus.state === "COMMAND_STATE_SUCCEEDED" ||
            cmdStatus.state === "COMMAND_STATE_CANCELLED"
          ) {
            crashLogs = (await this.hotbed!.getCommandLogs(hotbedServeCmdId, 40)).trim();
            this.updateState({ hotbedServerCmdId: null });
            if (
              !retriedAfterBootstrap &&
              /Cannot find module|ENOENT|not found|No such file/i.test(crashLogs)
            ) {
              retriedAfterBootstrap = true;
              this.hotbedRuntimeVerified = false;
              await this.ensureHotbedRuntimeInstalled(launchCtx);
              await launchDaemonProcess();
              pollCount = 0;
              crashLogs = "";
              deadline = Date.now() + bootBudgetMs;
              continue;
            }
            break;
          }
        }
        await new Promise((r) => setTimeout(r, this.isHotbed() ? 150 : 100));
      }
      const failureDetail =
        crashLogs.slice(-240) ||
        (lastCmdState === "COMMAND_STATE_QUEUED"
          ? `queued on Hotbed: ${lastCmdReason || "waiting for node capacity"}`
          : lastCmdReason || undefined);
      this.recordPerfEvent(
        "daemon.boot",
        performance.now() - bootStart,
        ready,
        ready ? undefined : failureDetail,
      );
      if (!ready) {
        if (this.isHotbed() && hotbedServeCmdId) {
          if (!crashLogs) {
            crashLogs = (await this.hotbed!.getCommandLogs(hotbedServeCmdId, 40)).trim();
          }
          // Cancel timed-out queued/stuck t3-serve commands so retries never pile up duplicates on the node.
          await this.hotbed!.stopCommand(hotbedServeCmdId).catch(() => {});
          this.updateState({ hotbedServerCmdId: null });
        }
        const reasonSuffix = crashLogs
          ? `: ${crashLogs.slice(-300)}`
          : lastCmdState === "COMMAND_STATE_QUEUED"
            ? ` (queued on Hotbed: ${lastCmdReason || "waiting for node capacity"})`
            : lastCmdReason
              ? `: ${lastCmdReason}`
              : ".";
        throw new Error(
          `Timed out waiting for headless T3 Code server on port 3773${reasonSuffix}`,
        );
      }
      if (!tokenValidFromBoot && !(await this.isDaemonTokenValid(token))) {
        token = await this.issueDaemonToken();
      }
    } else if (!(await this.isDaemonTokenValid(token))) {
      token = await this.issueDaemonToken();
    }

    this.daemonVerifiedToken = token;
    this.activeDaemonCredHash = credHash;
    this.updateState({ credHash, lastActivityAt: Date.now() });
    return token;
  }

  private async ensureDaemonRunning(
    launchCtx: DaemonLaunchContext,
    forceRestart = false,
  ): Promise<string> {
    await this.configureBackendForOrg(launchCtx.orgId);
    if (!forceRestart && this.isVmRunning() && this.daemonVerifiedToken) {
      this.lastLaunchCtx = launchCtx;
      if (Date.now() - this.lastBrokerSyncAt > BROKER_RESYNC_INTERVAL_MS) {
        this.lastBrokerSyncAt = Date.now();
        this.ctx.waitUntil(this.loadDaemonEnvAndSyncFiles(launchCtx).catch(() => {}));
      }
      return this.daemonVerifiedToken;
    }
    if (!forceRestart && this.daemonStartPromise) {
      return this.daemonStartPromise;
    }
    const run = this.exclusive(() =>
      this.ensureDaemonRunningInternal(launchCtx, forceRestart),
    ).finally(() => {
      if (this.daemonStartPromise === run) {
        this.daemonStartPromise = null;
      }
    });
    this.daemonStartPromise = run;
    return run;
  }

  private touchActivity(markDirty: boolean, workspaceDir?: string): void {
    const patch: {
      lastActivityAt: number;
      dirty?: boolean;
      workspaceDir?: string;
    } = { lastActivityAt: Date.now() };
    if (markDirty) {
      patch.dirty = true;
      this.cachedForkSnapshot = null;
    }
    if (isBackupableWorkspaceDir(workspaceDir)) {
      patch.workspaceDir = workspaceDir;
    }
    this.updateState(patch);
  }

  private async checkpointSqliteState(): Promise<void> {
    await this.runtimeExec(
      [
        "/bin/bash",
        "-lc",
        [
          `for DB in "${T3_BASE_DIR}/userdata/statev2.sqlite" "${PERSISTENT_STATE_DIR}/xdg-data/opencode/opencode.db"; do`,
          `  if [ -f "$DB" ] && command -v sqlite3 >/dev/null 2>&1; then sqlite3 "$DB" "PRAGMA wal_checkpoint(TRUNCATE);" >/dev/null 2>&1 || true; fi`,
          `done`,
        ].join("\n"),
      ],
      { timeoutMs: 20_000 },
    ).catch(() => {});
  }

  private async dirExists(dirPath: string): Promise<boolean> {
    const out = await this.runtimeExec(["test", "-d", dirPath], { timeoutMs: 10_000 });
    return out.exitCode === 0;
  }

  private async listWorkspaceSubdirs(): Promise<Array<string>> {
    const out = await this.runtimeExec(
      ["/bin/bash", "-lc", `for d in /workspace/*; do [ -d "$d" ] && printf '%s\\n' "$d"; done`],
      { timeoutMs: 10_000 },
    );
    if (out.exitCode !== 0) return [];
    return out.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((dir) => isBackupableWorkspaceDir(dir));
  }

  private async persistStateUnlocked(options?: {
    readonly workspaceDir?: string;
    readonly takeSnapshot?: boolean;
    readonly stopDaemonFirst?: boolean;
    readonly backgroundOnly?: boolean;
  }): Promise<SandboxPersistResult> {
    if (!this.isVmRunning() || this.busy > 0) {
      const state = this.readState();
      return {
        snapshotId: state.snapshot_id,
        snapshotError: null,
        backupErrors: [],
        hasVerifiedCheckpoint: !state.dirty,
        t3Backup: parseBackupRecord(state.t3_backup_json),
        stateBackup: parseBackupRecord(state.state_backup_json),
        workspaceBackup: parseBackupRecord(state.workspace_backup_json),
        workspaceBackups: parseBackupMap(state.workspace_backups_json),
        savedAt: state.last_saved_at,
      };
    }

    const startedAt = Date.now();
    const perfStart = performance.now();
    const prev = this.readState();

    if (this.isHotbed()) {
      const wsId = this.requireHotbedWorkspaceId();
      if (options?.backgroundOnly) {
        let snapshotError: string | null = null;
        if (options?.takeSnapshot !== false) {
          try {
            await this.hotbed!.prepareSnapshot(wsId);
            this.recordPerfEvent("hotbed.prepare_snapshot", performance.now() - perfStart, true);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            // EBUSY / already_exists means cladefs is already preparing or has promoted this dataset.
            const isBenignBusy = /already_exists|EBUSY|dataset is busy/i.test(msg);
            snapshotError = isBenignBusy ? null : msg;
            this.recordPerfEvent(
              "hotbed.prepare_snapshot",
              performance.now() - perfStart,
              isBenignBusy,
              msg,
            );
          }
        }
        // Advance lastSavedAt so background alarm pre-copy runs at CHECKPOINT_INTERVAL_MS,
        // while keeping dirty=1 so idle eviction performs the final quiesced SnapshotWorkspace.
        this.updateState({ lastSavedAt: startedAt });
        return {
          snapshotId: prev.snapshot_id,
          snapshotError,
          backupErrors: [],
          hasVerifiedCheckpoint: false,
          t3Backup: null,
          stateBackup: null,
          workspaceBackup: null,
          workspaceBackups: {},
          savedAt: prev.last_saved_at,
        };
      }

      const shouldRelease = options?.stopDaemonFirst === true;
      // Avoid priority-inversion deadlocks on memory-constrained Hotbed nodes: stop the running
      // t3-serve command via control-plane StopCommand (its SIGTERM trap checkpoints SQLite WAL
      // and removes ephemeral secrets without queuing a new RunCommand), then guarantee secret
      // deletion via control-plane DeleteFile RPCs before SnapshotWorkspace.
      this.daemonVerifiedToken = null;
      if (prev.hotbed_server_cmd_id) {
        const stopId = prev.hotbed_server_cmd_id;
        await this.hotbed!.stopCommand(stopId).catch(() => {});
        const stopDeadline = Date.now() + 3_500;
        while (Date.now() < stopDeadline) {
          const status = await this.hotbed!.queryCommandState(stopId);
          if (
            !status.state ||
            status.state === "COMMAND_STATE_SUCCEEDED" ||
            status.state === "COMMAND_STATE_FAILED" ||
            status.state === "COMMAND_STATE_CANCELLED"
          ) {
            break;
          }
          await new Promise((r) => setTimeout(r, 200));
        }
        this.updateState({ hotbedServerCmdId: null });
      }
      await Promise.all(
        [
          `${PERSISTENT_STATE_DIR}/codex/auth.json`,
          `${PERSISTENT_STATE_DIR}/opencode.json`,
          `${T3_ANTIGRAVITY_ACP_DIR}/antigravity-oauth-token`,
          `${T3_ANTIGRAVITY_ACP_DIR}/settings.json`,
          `${PERSISTENT_STATE_DIR}/antigravity/antigravity-acp/acp_token.json`,
          "/tmp/dockyard-broker.env",
          "/tmp/dockyard-broker.token",
        ].map((secretPath) =>
          this.hotbed!.deleteFile({ workspaceId: wsId, path: secretPath, force: true }).catch(
            () => {},
          ),
        ),
      );

      let snapshotId = prev.snapshot_id;
      let snapshotImage = prev.snapshot_image;
      let snapshotError: string | null = null;
      let tookNewSnapshot = false;
      let workspaceVanished = false;
      if (options?.takeSnapshot !== false) {
        try {
          const snap = await this.hotbed!.snapshotWorkspace({
            workspaceId: wsId,
            name: "auto",
            stopCommands: true,
            release: shouldRelease,
          });
          snapshotId = snap.id;
          snapshotImage = this.currentSnapshotKey();
          tookNewSnapshot = true;
        } catch (err) {
          snapshotError = err instanceof Error ? err.message : String(err);
          workspaceVanished = await this.hotbedWorkspaceGone(err, wsId).catch(() => false);
          console.warn("[SandboxVmDO] Hotbed snapshotWorkspace failed:", snapshotError);
        }
      }

      const released = (tookNewSnapshot || workspaceVanished) && shouldRelease;
      if (released) {
        this.hotbedWorkspaceVerified = false;
        this.daemonStartPromise = null;
        this.daemonVerifiedToken = null;
        this.lastBrokerSyncAt = 0;
        this.activeDaemonCredHash = null;
      }
      if (
        tookNewSnapshot &&
        prev.snapshot_id &&
        prev.snapshot_id !== snapshotId &&
        prev.snapshot_id !== prev.base_snapshot_id
      ) {
        this.ctx.waitUntil(this.hotbed!.deleteWorkspaceSnapshot(prev.snapshot_id).catch(() => {}));
      }

      const primaryWsDir =
        (isBackupableWorkspaceDir(options?.workspaceDir)
          ? options.workspaceDir
          : prev.workspace_dir) ?? null;

      this.updateState({
        snapshotId,
        snapshotImage,
        ...(primaryWsDir ? { workspaceDir: primaryWsDir } : {}),
        ...(released ? { hotbedWorkspaceId: null, hotbedServerCmdId: null, hotbedNode: null } : {}),
        dirty: !tookNewSnapshot && !workspaceVanished,
        lastSavedAt: tookNewSnapshot ? startedAt : prev.last_saved_at,
      });
      if (released && prev.hotbed_session_id) {
        await this.finishHotbedSession(prev.hotbed_session_id);
      }
      this.recordPerfEvent(
        "vm.persist",
        performance.now() - perfStart,
        tookNewSnapshot,
        `backend=hotbed,release=${shouldRelease ? 1 : 0},snap=${options?.takeSnapshot !== false ? 1 : 0}`,
      );

      if (!shouldRelease && this.lastLaunchCtx && this.isVmRunning()) {
        await this.loadDaemonEnvAndSyncFiles(this.lastLaunchCtx).catch(() => {});
      }

      return {
        snapshotId,
        snapshotError,
        backupErrors: [],
        hasVerifiedCheckpoint: tookNewSnapshot || options?.takeSnapshot === false,
        t3Backup: null,
        stateBackup: null,
        workspaceBackup: null,
        workspaceBackups: {},
        savedAt: tookNewSnapshot ? startedAt : prev.last_saved_at,
      };
    }

    const backups = this.backups!;
    const prevT3Backup = parseBackupRecord(prev.t3_backup_json);
    const prevStateBackup = parseBackupRecord(prev.state_backup_json);
    const prevWsBackups = parseBackupMap(prev.workspace_backups_json);
    const backupErrors: Array<string> = [];

    if (options?.stopDaemonFirst) {
      await this.stopDaemonProcess();
    }

    await this.checkpointSqliteState();
    // Only wipe live credential files when shutting down; R2 backups exclude secret paths directly.
    if (options?.stopDaemonFirst) {
      await this.wipeEphemeralSecrets();
    }

    let nextT3Backup = prevT3Backup;
    if (await this.dirExists(T3_BASE_DIR)) {
      try {
        nextT3Backup = await backups.backup({
          dir: T3_BASE_DIR,
          name: "t3-state",
          exclude: [
            "logs/",
            "caches/",
            "userdata/antigravity-tmp/",
            "userdata/providers/antigravity/*/antigravity-acp/antigravity-oauth-token",
          ],
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        backupErrors.push(`t3-state: ${msg}`);
        console.warn("[SandboxVmDO] T3 state R2 backup failed:", msg);
      }
    }

    let nextStateBackup = prevStateBackup;
    if (await this.dirExists(PERSISTENT_STATE_DIR)) {
      try {
        nextStateBackup = await backups.backup({
          dir: PERSISTENT_STATE_DIR,
          name: "agent-state",
          exclude: [
            "codex/auth.json",
            "opencode.json",
            "antigravity/antigravity-acp/acp_token.json",
          ],
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        backupErrors.push(`agent-state: ${msg}`);
        console.warn("[SandboxVmDO] Agent state R2 backup failed:", msg);
      }
    }

    const workspaceDirs = new Set<string>(await this.listWorkspaceSubdirs());
    if (isBackupableWorkspaceDir(options?.workspaceDir)) {
      workspaceDirs.add(options.workspaceDir);
    }

    const nextWsBackups: Record<string, DirectoryBackupRecord> = { ...prevWsBackups };
    const staleToDelete: Array<DirectoryBackupRecord> = [];

    for (const dir of workspaceDirs) {
      if (!(await this.dirExists(dir))) continue;
      try {
        const record = await backups.backup({
          dir,
          name: `workspace:${dir.replace(/^\/workspace\//, "")}`,
          exclude: WORKSPACE_BACKUP_EXCLUDES,
        });
        const old = prevWsBackups[dir];
        if (old && old.id !== record.id) {
          staleToDelete.push(old);
        }
        nextWsBackups[dir] = record;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        backupErrors.push(`workspace(${dir}): ${msg}`);
        console.warn(`[SandboxVmDO] Workspace R2 backup (${dir}) failed:`, msg);
      }
    }

    const primaryWsDir =
      (isBackupableWorkspaceDir(options?.workspaceDir)
        ? options.workspaceDir
        : prev.workspace_dir) ??
      [...workspaceDirs][0] ??
      null;
    const primaryWsBackup = (primaryWsDir ? nextWsBackups[primaryWsDir] : null) ?? null;

    let snapshotId = prev.snapshot_id;
    let snapshotImage = prev.snapshot_image;
    let snapshotError: string | null = null;
    let tookNewSnapshot = false;
    if (options?.takeSnapshot !== false) {
      try {
        const snap = await this.container!.snapshotContainer({ name: "auto" });
        snapshotId = snap.id;
        snapshotImage = this.currentSnapshotKey();
        tookNewSnapshot = true;
      } catch (err) {
        snapshotError = err instanceof Error ? err.message : String(err);
        console.warn("[SandboxVmDO] snapshotContainer failed:", snapshotError);
      }
    }

    const hasVerifiedCheckpoint = backupErrors.length === 0 || tookNewSnapshot;
    this.updateState({
      snapshotId,
      snapshotImage,
      t3Backup: nextT3Backup,
      stateBackup: nextStateBackup,
      workspaceBackup: primaryWsBackup,
      workspaceBackups: nextWsBackups,
      ...(primaryWsDir ? { workspaceDir: primaryWsDir } : {}),
      dirty: !hasVerifiedCheckpoint,
      lastSavedAt: hasVerifiedCheckpoint ? startedAt : prev.last_saved_at,
    });
    this.recordPerfEvent(
      "vm.persist",
      performance.now() - perfStart,
      hasVerifiedCheckpoint,
      `stop=${options?.stopDaemonFirst ? 1 : 0},snap=${options?.takeSnapshot !== false ? 1 : 0},bkErrs=${backupErrors.length}`,
    );

    if (prevT3Backup && nextT3Backup && prevT3Backup.id !== nextT3Backup.id) {
      staleToDelete.push(prevT3Backup);
    }
    if (prevStateBackup && nextStateBackup && prevStateBackup.id !== nextStateBackup.id) {
      staleToDelete.push(prevStateBackup);
    }
    for (const old of staleToDelete) {
      this.ctx.waitUntil(backups.delete(old).catch(() => {}));
    }

    // Re-hydrate ephemeral broker/provider tokens if the container is staying alive
    if (!options?.stopDaemonFirst && this.lastLaunchCtx) {
      await this.loadDaemonEnvAndSyncFiles(this.lastLaunchCtx).catch(() => {});
    }

    return {
      snapshotId,
      snapshotError,
      backupErrors,
      hasVerifiedCheckpoint,
      t3Backup: nextT3Backup,
      stateBackup: nextStateBackup,
      workspaceBackup: primaryWsBackup,
      workspaceBackups: nextWsBackups,
      savedAt: hasVerifiedCheckpoint ? startedAt : prev.last_saved_at,
    };
  }

  async heartbeatActivity(markDirty = false): Promise<void> {
    this.touchActivity(markDirty);
  }

  private scheduleCheck(delayMs = CHECK_INTERVAL_MS): Promise<void> {
    return this.ctx.storage.setAlarm(Date.now() + delayMs);
  }

  async requestHotbedSleep(): Promise<void> {
    if (!this.isHotbed() || !this.isVmRunning() || this.hotbedSleepRequested) return;
    // Allow the final command, shell sync and provider detach to drain before checking the VM.
    this.hotbedSleepRequested = true;
    await this.scheduleCheck(10_000);
  }

  private async hasActiveTurns(requireSettled = false): Promise<boolean> {
    if (!this.isVmRunning()) return false;
    const token = this.daemonVerifiedToken ?? this.readState().daemon_token;
    if (!token) return requireSettled;
    try {
      const res = await this.runtimeFetchPort(
        T3_DAEMON_PORT,
        new Request("http://container/api/orchestration/shell", {
          headers: {
            authorization: `Bearer ${token}`,
            [ORCHESTRATION_PROTOCOL_HEADER]: ORCHESTRATION_PROTOCOL_VERSION_TEXT,
          },
        }),
        { signal: AbortSignal.timeout(5_000) },
      );
      if (!res.ok) return requireSettled;
      const data = (await res.json()) as {
        threads: readonly OrchestrationV2ThreadShell[];
        archivedThreads: readonly OrchestrationV2ThreadShell[];
      };
      return !canReleaseSandbox([...data.threads, ...data.archivedThreads], requireSettled);
    } catch {
      return requireSettled;
    }
  }

  override async alarm(): Promise<void> {
    await this.configureBackendForOrg(null);
    const requested = this.hotbedSleepRequested;
    this.hotbedSleepRequested = false;
    if (!this.isVmRunning()) {
      if (this.isHotbed()) {
        await this.exclusive(async () => {
          const current = this.readState();
          if (!current.hotbed_workspace_id && current.hotbed_session_id) {
            await this.finishHotbedSession(current.hotbed_session_id);
          }
        });
      }
      return;
    }

    const state = this.readState();
    const now = Date.now();
    // Proactively renew broker token lease while container stays running
    if (
      this.lastLaunchCtx &&
      !this.lastLaunchCtx.skipUserCredentials &&
      now - this.lastBrokerSyncAt > BROKER_RESYNC_INTERVAL_MS
    ) {
      try {
        const freshBrokerToken = await mintSandboxBrokerToken(this.env, {
          orgId: this.lastLaunchCtx.orgId,
          userId: this.lastLaunchCtx.userId,
          threadId: this.lastLaunchCtx.threadId ?? state.thread_id ?? "sandbox",
          repoFullName: null,
        });
        this.lastLaunchCtx = { ...this.lastLaunchCtx, brokerToken: freshBrokerToken };
        this.lastBrokerSyncAt = now;
        await this.loadDaemonEnvAndSyncFiles(this.lastLaunchCtx);
      } catch {
        // retry on next alarm
      }
    }

    const quietMs = now - state.last_activity_at;
    // Unclaimed draft prewarms expire quickly (2 min) with zero persistence cost.
    if (state.prewarmed_only === 1 && this.busy === 0 && quietMs > PREWARM_IDLE_LIMIT_MS) {
      await this.exclusive(async () => {
        if (this.isVmRunning() && this.busy === 0 && this.readState().prewarmed_only === 1) {
          await this.stopDaemonProcess();
          await this.runtimeDestroy("prewarm-expired");
        }
      });
      return;
    }
    const isIdle = this.busy === 0 && quietMs > IDLE_LIMIT_MS;
    // Never run heavy R2 tar+zstd checkpoints while the user is actively interacting.
    const needsCheckpoint =
      this.busy === 0 &&
      state.dirty === 1 &&
      quietMs >= CHECKPOINT_QUIET_MS &&
      now - state.last_saved_at > CHECKPOINT_INTERVAL_MS;

    if (isIdle || (requested && this.busy === 0)) {
      if (await this.hasActiveTurns(!isIdle)) {
        if (isIdle) this.touchActivity(false);
        await this.runtimeKeepAlive();
        await this.scheduleCheck();
        return;
      }

      let persistResult: SandboxPersistResult | null;
      try {
        persistResult = await this.exclusive(async () => {
          if (this.busy > 0 || this.readState().last_activity_at !== state.last_activity_at) {
            return null;
          }
          return this.persistStateUnlocked({ takeSnapshot: true, stopDaemonFirst: true });
        });
        if (!persistResult) {
          await this.scheduleCheck();
          return;
        }
      } catch (err) {
        console.error("[SandboxVmDO] Alarm idle persistence save failed:", err);
        await this.runtimeKeepAlive();
        await this.scheduleCheck();
        return;
      }

      if (!persistResult.hasVerifiedCheckpoint) {
        console.error("[SandboxVmDO] Skipping idle eviction: checkpoint failed", {
          snapshotError: persistResult.snapshotError,
          backupErrors: persistResult.backupErrors,
        });
        await this.runtimeKeepAlive();
        await this.scheduleCheck();
        return;
      }

      // Hotbed releases atomically with the snapshot. A queued wake may already own a new VM.
      if (this.isHotbed()) return;
      const latest = this.readState();
      if (this.busy === 0 && latest.last_activity_at === state.last_activity_at) {
        await this.exclusive(async () => {
          if (this.isVmRunning() && this.busy === 0) {
            await this.runtimeDestroy("idle");
          }
        });
        return;
      }
    } else if (needsCheckpoint) {
      try {
        await this.exclusive(() =>
          this.persistStateUnlocked({
            takeSnapshot: true,
            stopDaemonFirst: false,
            backgroundOnly: true,
          }),
        );
      } catch (err) {
        console.error("[SandboxVmDO] Alarm checkpoint failed:", err);
      }
    }

    await this.runtimeKeepAlive();
    await this.scheduleCheck();
  }

  override async fetch(request: Request): Promise<Response> {
    try {
      return await this.handleFetchInternal(request);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const url = new URL(request.url);
      emitLog("error", "dockyard.vm.error", {
        ...this.vmLogContext(),
        method: request.method,
        path: url.pathname,
        orgId: request.headers.get("x-dockyard-org-id") ?? null,
        userId: request.headers.get("x-dockyard-user-id") ?? null,
        requestThreadId: request.headers.get("x-dockyard-thread-id") ?? null,
        error: message,
      });
      return Response.json({ error: message }, { status: 500 });
    }
  }

  private async handleFetchInternal(request: Request): Promise<Response> {
    await this.configureBackendForOrg(request.headers.get("x-dockyard-org-id"));
    const url = new URL(request.url);
    if (this.isHotbed() && request.headers.get("upgrade")?.toLowerCase() === "websocket") {
      const state = this.readState();
      if (
        !state.thread_id &&
        !state.hotbed_workspace_id &&
        !state.snapshot_id &&
        !state.base_snapshot_id
      ) {
        return Response.json(
          { error: "Sandbox has been deleted or not initialized." },
          { status: 410 },
        );
      }
    }
    const orgId = request.headers.get("x-dockyard-org-id") ?? "";
    const userId = request.headers.get("x-dockyard-user-id") ?? "";
    const orgName = request.headers.get("x-dockyard-org-name") ?? "";
    const environmentId = request.headers.get("x-dockyard-environment-id") ?? undefined;
    const threadId = request.headers.get("x-dockyard-thread-id") ?? undefined;
    const brokerOrigin = request.headers.get("x-dockyard-broker-origin") ?? url.origin;
    const brokerToken =
      request.headers.get("x-dockyard-broker-token") ??
      (await mintSandboxBrokerToken(this.env, {
        orgId,
        userId,
        threadId: threadId ?? "vm-daemon",
        repoFullName: null,
      }));

    if (environmentId || threadId) {
      const prev = this.readState();
      if (
        (environmentId && prev.environment_id !== environmentId) ||
        (threadId && prev.thread_id !== threadId)
      ) {
        this.updateState({
          ...(environmentId ? { environmentId } : {}),
          ...(threadId ? { threadId } : {}),
        });
      }
    }

    const launchCtx: DaemonLaunchContext = {
      orgId,
      userId,
      brokerOrigin,
      brokerToken,
      ...(environmentId ? { environmentId } : {}),
      ...(threadId ? { threadId } : {}),
    };
    const usedCachedToken = Boolean(this.isVmRunning() && this.daemonVerifiedToken);
    const daemonStart = performance.now();
    let token = await this.ensureDaemonRunning(launchCtx);
    const daemonMs = Math.round(performance.now() - daemonStart);

    const isTelemetry = url.pathname === "/api/observability/v1/traces";
    const isMutation =
      request.method !== "GET" && request.method !== "HEAD" && request.method !== "OPTIONS";
    const isWs = request.headers.get("upgrade")?.toLowerCase() === "websocket";
    if (!isTelemetry) {
      this.touchActivity(isMutation || isWs);
    }

    const buildProxiedRequest = (bearer: string) => {
      const headers = new Headers(request.headers);
      headers.delete("cookie");
      headers.delete("x-dockyard-org-id");
      headers.delete("x-dockyard-user-id");
      headers.delete("x-dockyard-org-name");
      headers.delete("x-dockyard-environment-id");
      headers.delete("x-dockyard-thread-id");
      headers.delete("x-dockyard-broker-origin");
      headers.delete("x-dockyard-broker-token");
      const isExternalMcpBearer =
        (url.pathname === "/mcp" || url.pathname.startsWith("/mcp/")) &&
        Boolean(request.headers.get("authorization"));
      if (!isExternalMcpBearer) {
        headers.set("authorization", `Bearer ${bearer}`);
      }
      headers.set("x-forwarded-host", url.host);
      headers.set("x-forwarded-proto", url.protocol.replace(":", ""));

      const targetUrl = `http://container${url.pathname}${url.search}`;
      const hasBody =
        !isWs && request.method !== "GET" && request.method !== "HEAD" && request.body !== null;
      return new Request(targetUrl, {
        method: request.method,
        headers,
        ...(hasBody ? { body: request.body } : {}),
      });
    };

    const isReplaySafe = isWs || request.method === "GET" || request.method === "HEAD";
    const proxyStart = performance.now();
    let response: Response;
    try {
      response = await this.runtimeFetchPort(T3_DAEMON_PORT, buildProxiedRequest(token));
    } catch (err) {
      const workspaceId = this.isHotbed() ? this.readState().hotbed_workspace_id : null;
      const hotbedDead =
        workspaceId &&
        (await this.hotbedWorkspaceGone(err, workspaceId)) &&
        this.readState().hotbed_workspace_id === workspaceId;
      if ((!usedCachedToken && !hotbedDead) || !isReplaySafe) throw err;
      if (hotbedDead) {
        this.invalidateHotbedWorkspace(err instanceof Error ? err.message : String(err));
      } else {
        this.daemonVerifiedToken = null;
        this.hotbedWorkspaceVerified = false;
      }
      token = await this.ensureDaemonRunning(launchCtx);
      response = await this.runtimeFetchPort(T3_DAEMON_PORT, buildProxiedRequest(token));
    }
    if (this.isHotbed() && isHotbedProxyUnavailableStatus(response.status) && isReplaySafe) {
      const errBody = await response.text().catch(() => "");
      const currentWsId = this.readState().hotbed_workspace_id;
      const liveWs = currentWsId ? await this.hotbed!.getWorkspace(currentWsId) : null;
      if (isHotbedWorkspaceLive(liveWs)) {
        // Workspace VM is still alive; only t3-serve needs to be checked/restarted in place
        // without destroying the VM or losing uncommitted workspace edits.
        this.daemonVerifiedToken = null;
        this.updateState({ hotbedServerCmdId: null });
        emitLog("warn", "dockyard.vm.lifecycle", {
          ...this.vmLogContext(),
          phase: "hotbed.proxy_daemon_restart",
          status: response.status,
          detail: errBody.slice(0, 300),
        });
      } else {
        this.invalidateHotbedWorkspace(
          `Hotbed proxy HTTP ${response.status}: ${errBody.slice(0, 300)}`,
        );
      }
      token = await this.ensureDaemonRunning(launchCtx);
      response = await this.runtimeFetchPort(T3_DAEMON_PORT, buildProxiedRequest(token));
    }
    if (response.status === 401 && usedCachedToken && isReplaySafe) {
      this.daemonVerifiedToken = null;
      token = await this.ensureDaemonRunning(launchCtx);
      response = await this.runtimeFetchPort(T3_DAEMON_PORT, buildProxiedRequest(token));
    }
    const proxyMs = Math.round(performance.now() - proxyStart);
    const serverTiming = `vm_daemon;dur=${daemonMs}, vm_proxy;dur=${proxyMs}`;

    // Customize environment label with Dockyard 7 + active org name on discovery endpoint
    if (url.pathname === "/.well-known/t3/environment" && response.status === 200) {
      try {
        const data = (await response.json()) as Record<string, unknown>;
        const appName = this.env.APP_DISPLAY_NAME ?? "dockyard 7";
        data.label = orgName ? `${appName} · ${orgName}` : appName;
        return Response.json(data, {
          status: 200,
          headers: {
            "Cache-Control": "no-store",
            "Server-Timing": serverTiming,
          },
        });
      } catch {
        return response;
      }
    }

    if (isWs || response.status === 101) {
      return response;
    }

    const resHeaders = new Headers(response.headers);
    resHeaders.append("Server-Timing", serverTiming);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: resHeaders,
    });
  }

  private async linkHotbedRepoDirIfPresent(targetDir: string): Promise<boolean> {
    if (!this.isHotbed()) return false;
    const repoDir = this.readState().hotbed_repo_dir;
    if (!repoDir || repoDir === targetDir) return false;
    const check = await this.runtimeExec(["test", "-d", `${repoDir}/.git`], { timeoutMs: 10_000 });
    if (check.exitCode !== 0) return false;
    await this.clearNonGitWorkspaceDir(targetDir);
    const linkOut = await this.runtimeExec(
      [
        "/bin/bash",
        "-lc",
        `mkdir -p "$(dirname ${shellSingleQuote(targetDir)})" && ln -sfn ${shellSingleQuote(repoDir)} ${shellSingleQuote(targetDir)}`,
      ],
      { timeoutMs: 10_000 },
    );
    return linkOut.exitCode === 0;
  }

  private async clearNonGitWorkspaceDir(targetDir: string): Promise<void> {
    if (!isBackupableWorkspaceDir(targetDir)) return;
    await this.runtimeExec(
      [
        "/bin/bash",
        "-lc",
        `if [ -e ${shellSingleQuote(targetDir)} ] && [ ! -d ${shellSingleQuote(`${targetDir}/.git`)} ]; then rm -rf ${shellSingleQuote(targetDir)}; fi`,
      ],
      { timeoutMs: 15_000 },
    ).catch(() => {});
  }

  async cloneAndRegisterRepo(input: {
    readonly orgId: string;
    readonly userId: string;
    readonly repoFullName: string;
    readonly title: string;
    readonly defaultBranch: string;
    readonly workspaceRoot: string;
    readonly githubToken: string | null;
    readonly brokerOrigin: string;
    readonly brokerToken: string;
    readonly registerProject?: boolean;
  }): Promise<{ readonly workspaceRoot: string; readonly cloned: boolean }> {
    const targetDir = input.workspaceRoot;
    const inflight = this.cloneInFlight.get(targetDir);
    if (inflight) {
      return inflight;
    }

    const work = (async (): Promise<{
      readonly workspaceRoot: string;
      readonly cloned: boolean;
    }> => {
      await this.ensureDaemonRunning({
        orgId: input.orgId,
        userId: input.userId,
        brokerOrigin: input.brokerOrigin,
        brokerToken: input.brokerToken,
      });

      this.busy++;
      this.touchActivity(true, targetDir);
      try {
        let hasGit =
          (await this.runtimeExec(["test", "-d", `${targetDir}/.git`], { timeoutMs: 10_000 }))
            .exitCode === 0;
        let cloned = false;

        if (!hasGit && (await this.linkHotbedRepoDirIfPresent(targetDir))) {
          hasGit = true;
        }

        if (!hasGit) {
          await this.clearNonGitWorkspaceDir(targetDir);
          const gitEnv: Record<string, string> = {
            ...this.getBaseExecEnv(),
            GIT_TERMINAL_PROMPT: "0",
            DOCKYARD_BROKER_URL: input.brokerOrigin,
            DOCKYARD_BROKER_TOKEN: input.brokerToken,
          };
          if (input.githubToken) {
            const authB64 = btoa(`x-access-token:${input.githubToken}`);
            gitEnv.GIT_CONFIG_COUNT = "1";
            gitEnv.GIT_CONFIG_KEY_0 = "http.https://github.com/.extraheader";
            gitEnv.GIT_CONFIG_VALUE_0 = `AUTHORIZATION: basic ${authB64}`;
          }
          const cloneOut = await this.runtimeExec(
            [
              "git",
              "clone",
              "--depth=50",
              "--branch",
              input.defaultBranch,
              `https://github.com/${input.repoFullName}.git`,
              targetDir,
            ],
            { env: gitEnv, timeoutMs: 120_000 },
          );
          if (cloneOut.exitCode !== 0) {
            await this.clearNonGitWorkspaceDir(targetDir);
            const retryOut = await this.runtimeExec(
              [
                "git",
                "clone",
                "--depth=50",
                `https://github.com/${input.repoFullName}.git`,
                targetDir,
              ],
              { env: gitEnv, timeoutMs: 120_000 },
            );
            if (retryOut.exitCode !== 0) {
              throw new Error(
                `git clone ${input.repoFullName} failed (${retryOut.exitCode}): ${retryOut.stderr.trim()}`,
              );
            }
          }
          cloned = true;
        }

        if (input.registerProject !== false) {
          // Register the cloned folder as a real T3 Code project in the running daemon
          const addOut = await this.runtimeExec(
            [
              "node",
              this.getT3Bin(),
              "project",
              "add",
              targetDir,
              "--title",
              input.title,
              "--base-dir",
              T3_BASE_DIR,
            ],
            { env: this.getBaseExecEnv(), timeoutMs: 20_000 },
          );
          if (addOut.exitCode !== 0) {
            const stderr = addOut.stderr.trim();
            // Ignore "already exists" errors when re-adding an existing repo
            if (!/already exists/i.test(stderr)) {
              console.warn(`[SandboxVmDO] t3 project add warning (${addOut.exitCode}):`, stderr);
            }
          }
        }

        return { workspaceRoot: targetDir, cloned };
      } finally {
        this.busy--;
        this.touchActivity(true, targetDir);
      }
    })();

    this.cloneInFlight.set(targetDir, work);
    try {
      return await work;
    } finally {
      if (this.cloneInFlight.get(targetDir) === work) {
        this.cloneInFlight.delete(targetDir);
      }
    }
  }

  async syncCredentialsAndRestart(input: {
    readonly orgId: string;
    readonly userId: string;
    readonly brokerOrigin: string;
    readonly brokerToken: string;
    readonly environmentId?: string | null;
    readonly threadId?: string | null;
  }): Promise<void> {
    if (!this.isVmRunning()) return;
    await this.ensureDaemonRunning(input, true);
  }

  /**
   * Eagerly forks a dedicated per-thread container from a repo base snapshot (or parent snapshot)
   * and boots headless `t3 serve` while the user is still typing in the new message box.
   */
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
    readonly brokerOrigin: string;
    readonly brokerToken: string;
    readonly workstreamId?: string | null;
    readonly branch?: string | null;
  }): Promise<{ readonly ready: boolean; readonly restoredFrom: string | null }> {
    this.destroyed = false;
    await this.configureBackendForOrg(input.orgId);
    const prev = this.readState();
    const savedSnapMeta = prev.snapshot_id ? parseHotbedSnapshotKey(prev.snapshot_image) : null;
    const baseSnapMeta = input.baseSnapshotId
      ? parseHotbedSnapshotKey(input.baseSnapshotImage)
      : null;
    let resolvedHotbedProject =
      prev.hotbed_project ??
      savedSnapMeta?.project ??
      baseSnapMeta?.project ??
      (prev.hotbed_session_id ? (this.hotbed?.config.project ?? null) : null);
    let resolvedHotbedRepoDir =
      prev.hotbed_repo_dir ??
      (baseSnapMeta?.project && input.repoFullName ? `/work/${baseSnapMeta.project}` : null);
    if (
      this.isHotbed() &&
      input.repoFullName &&
      (!resolvedHotbedProject || !resolvedHotbedRepoDir)
    ) {
      const resolved = await this.hotbed!.ensureRepoProject({
        repoFullName: input.repoFullName,
        defaultBranch: input.defaultBranch ?? null,
        preferredName: input.projectTitle ?? null,
      });
      if (!resolvedHotbedProject) {
        resolvedHotbedProject = resolved.projectName;
      }
      if (!resolvedHotbedRepoDir) {
        resolvedHotbedRepoDir = resolved.repoDir;
      }
    }

    const workstreamId =
      input.workstreamId !== undefined ? input.workstreamId?.trim() || null : undefined;

    this.updateState({
      threadId: input.threadId,
      ...(workstreamId !== undefined ? { workstreamId } : {}),
      environmentId: input.environmentId,
      prewarmedOnly: input.prewarmedOnly ?? false,
      ...(resolvedHotbedProject ? { hotbedProject: resolvedHotbedProject } : {}),
      ...(resolvedHotbedRepoDir ? { hotbedRepoDir: resolvedHotbedRepoDir } : {}),
      ...(input.baseSnapshotId && !prev.snapshot_id
        ? {
            baseSnapshotId: input.baseSnapshotId,
            baseSnapshotImage: input.baseSnapshotImage ?? this.currentSnapshotKey(),
            ...(input.baseDaemonToken && !prev.daemon_token
              ? { daemonToken: input.baseDaemonToken }
              : {}),
          }
        : {}),
      ...(input.workspaceRoot ? { workspaceDir: input.workspaceRoot } : {}),
      lastActivityAt: Date.now(),
    });

    const token = await this.ensureDaemonRunning({
      orgId: input.orgId,
      userId: input.userId,
      environmentId: input.environmentId,
      threadId: input.threadId,
      ...(workstreamId !== undefined ? { workstreamId } : {}),
      cachedSettingsJson: input.cachedSettingsJson ?? null,
      cachedKeybindingsJson: input.cachedKeybindingsJson ?? null,
      brokerOrigin: input.brokerOrigin,
      brokerToken: input.brokerToken,
    });

    if (!input.skipProjectBootstrap) {
      // If we didn't inherit the repo from a base snapshot (or link it during layout init), clone it now.
      if (
        input.repoFullName &&
        input.workspaceRoot &&
        !this.linkedHotbedRepos.has(input.workspaceRoot)
      ) {
        await this.cloneAndRegisterRepo({
          orgId: input.orgId,
          userId: input.userId,
          repoFullName: input.repoFullName,
          title: input.projectTitle ?? input.repoFullName.split("/")[1] ?? input.repoFullName,
          defaultBranch: input.defaultBranch ?? "main",
          workspaceRoot: input.workspaceRoot,
          githubToken: input.githubToken ?? null,
          brokerOrigin: input.brokerOrigin,
          brokerToken: input.brokerToken,
          registerProject: false,
        });
      }

      // Ensure the exact OrgDO projectId exists inside this thread's `t3 serve` instance.
      if (input.projectId && input.workspaceRoot) {
        const internalSecret = await this.computeInternalBrokerSecret();
        const syncRes = await this.runtimeFetchPort(
          T3_DAEMON_PORT,
          "http://container/api/internal/distributed-task/project-sync",
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${token}`,
              "x-t3-distributed-internal-secret": internalSecret,
            },
            body: JSON.stringify({
              projectId: input.projectId,
              title: input.projectTitle ?? "workspace",
              workspaceRoot: input.workspaceRoot,
            }),
          },
        );
        if (!syncRes.ok) {
          const body = await syncRes.text().catch(() => "");
          throw new Error(
            `Failed to sync project ${input.projectId} into thread sandbox (${syncRes.status}): ${body.slice(0, 300)}`,
          );
        }
      }
    }

    // Bind a deterministic per-thread workspace symlink (`/workspace/threads/<threadId>`)
    // so `cwd`-based RPCs (Files, Diff/Review, Git, Terminal) self-route unambiguously.
    if (input.threadId && input.workspaceRoot && !this.linkedThreadDirs.has(input.threadId)) {
      const safeThreadLink = `/workspace/threads/${input.threadId.replace(/[^a-zA-Z0-9._-]/g, "_")}`;
      await this.runtimeExec(
        [
          "/bin/bash",
          "-lc",
          `mkdir -p /workspace/threads ${shellSingleQuote(input.workspaceRoot)} && ln -sfn ${shellSingleQuote(input.workspaceRoot)} ${shellSingleQuote(safeThreadLink)}`,
        ],
        { timeoutMs: 10_000 },
      ).catch(() => {});
      this.linkedThreadDirs.add(input.threadId);
    }

    const latest = this.readState();
    return { ready: true, restoredFrom: latest.last_restored_from };
  }

  async setWorkstreamId(workstreamId: string | null): Promise<void> {
    this.updateState({ workstreamId: workstreamId?.trim() || null });
  }

  async isContainerRunning(): Promise<boolean> {
    return this.isVmRunning();
  }

  /** Tears down the per-thread sandbox and deletes its R2 backups/snapshots so deleted threads never leak compute or storage. */
  async destroyAndPurge(): Promise<{ readonly destroyed: boolean; readonly deletedKeys: number }> {
    this.destroyed = true;
    await this.configureBackendForOrg(null);
    // Cancel any queued/running Hotbed t3-serve immediately without waiting on this.exclusive()
    // so deleting a thread during a 75s node-queue wait aborts promptly.
    if (this.isHotbed()) {
      const preState = this.readState();
      if (preState.hotbed_server_cmd_id) {
        await this.hotbed!.stopCommand(preState.hotbed_server_cmd_id).catch(() => {});
      }
    }
    return this.exclusive(async () => {
      this.cachedForkSnapshot = null;
      await this.stopDaemonProcess().catch(() => {});
      const state = this.readState();

      if (this.isHotbed()) {
        let destroyed = false;
        let destroyFailed = false;
        if (state.hotbed_workspace_id || state.hotbed_session_id) {
          try {
            await this.runtimeDestroy("purge");
            destroyed = true;
          } catch (err) {
            destroyFailed = true;
            console.error("[SandboxVmDO] Hotbed destroy failed during purge:", err);
          }
        }
        let deletedKeys = 0;
        let snapshotDeleteFailed = false;
        if (state.snapshot_id && state.snapshot_id !== state.base_snapshot_id) {
          try {
            await this.hotbed!.deleteWorkspaceSnapshot(state.snapshot_id);
            deletedKeys++;
          } catch (err) {
            snapshotDeleteFailed = true;
            console.error(
              `[SandboxVmDO] Hotbed snapshot delete failed for ${state.snapshot_id}:`,
              err,
            );
          }
        }
        if (!destroyFailed && !snapshotDeleteFailed) {
          this.ctx.storage.sql.exec(`DELETE FROM vm_state WHERE id = 'primary'`);
          await this.ctx.storage.deleteAlarm().catch(() => {});
          return { destroyed, deletedKeys };
        }
        this.updateState({
          ...(snapshotDeleteFailed ? {} : { snapshotId: null, snapshotImage: null }),
          dirty: false,
        });
        throw new Error(
          `Hotbed sandbox purge incomplete (destroyFailed=${destroyFailed}, snapshotDeleteFailed=${snapshotDeleteFailed})`,
        );
      }

      const container = this.container!;
      const backups = this.backups!;
      let destroyed = false;
      let destroyFailed = false;
      if (container.running) {
        try {
          await container.destroy();
          destroyed = true;
        } catch (err) {
          destroyFailed = true;
          console.error("[SandboxVmDO] Container destroy failed during purge:", err);
        }
      }

      const t3Record = parseBackupRecord(state.t3_backup_json);
      const stateRecord = parseBackupRecord(state.state_backup_json);
      const wsRecord = parseBackupRecord(state.workspace_backup_json);
      const wsMap = parseBackupMap(state.workspace_backups_json);
      const allRecords = new Map<string, DirectoryBackupRecord>();
      for (const rec of [t3Record, stateRecord, wsRecord, ...Object.values(wsMap)]) {
        if (rec) allRecords.set(rec.id, rec);
      }

      let deletedKeys = 0;
      const failedIds = new Set<string>();
      await Promise.all(
        [...allRecords.values()].map(async (record) => {
          try {
            await backups.delete(record);
            deletedKeys++;
          } catch (err) {
            failedIds.add(record.id);
            console.error(`[SandboxVmDO] Backup delete failed for ${record.id}:`, err);
          }
        }),
      );

      if (!destroyFailed && failedIds.size === 0) {
        this.ctx.storage.sql.exec(`DELETE FROM vm_state WHERE id = 'primary'`);
        await this.ctx.storage.deleteAlarm().catch(() => {});
        return { destroyed, deletedKeys };
      }

      const remainingWsMap: Record<string, DirectoryBackupRecord> = {};
      for (const [dir, rec] of Object.entries(wsMap)) {
        if (failedIds.has(rec.id)) remainingWsMap[dir] = rec;
      }
      this.updateState({
        snapshotId: null,
        snapshotImage: null,
        t3Backup: t3Record && failedIds.has(t3Record.id) ? t3Record : null,
        stateBackup: stateRecord && failedIds.has(stateRecord.id) ? stateRecord : null,
        workspaceBackup: wsRecord && failedIds.has(wsRecord.id) ? wsRecord : null,
        workspaceBackups: remainingWsMap,
        dirty: false,
      });
      throw new Error(
        `Sandbox purge incomplete (destroyFailed=${destroyFailed}, remainingBackups=${failedIds.size})`,
      );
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
    if (!this.isVmRunning()) return { materialized: 0 };
    const attachmentsDir = `${T3_BASE_DIR}/userdata/attachments`;
    if (!this.isHotbed()) {
      await this.runtimeMkdir(attachmentsDir);
    }
    let count = 0;
    await Promise.all(
      items.map(async (item) => {
        const obj = await this.env.BACKUPS!.get(item.r2Key);
        if (!obj) return;
        const bytes = new Uint8Array(await obj.arrayBuffer());
        const targetPath = `${attachmentsDir}/${item.attachmentId}${item.ext}`;
        await this.runtimeWriteFile(targetPath, bytes);
        count++;
      }),
    );
    return { materialized: count };
  }

  async claimForThread(): Promise<void> {
    this.updateState({ prewarmedOnly: false, lastActivityAt: Date.now(), dirty: true });
  }

  async invalidateForkSnapshot(): Promise<void> {
    this.cachedForkSnapshot = null;
  }

  private captureLiveForkSnapshot(): Promise<{
    readonly snapshotId: string;
    readonly snapshotImage: string;
    readonly daemonToken: string | null;
  } | null> {
    if (this.forkSnapshotPromise) {
      return this.forkSnapshotPromise;
    }
    const run = this.exclusive(async () => {
      if (!this.isVmRunning()) {
        const state = this.readState();
        if (state.snapshot_id && state.snapshot_image === this.currentSnapshotKey()) {
          return {
            snapshotId: state.snapshot_id,
            snapshotImage: state.snapshot_image,
            daemonToken: state.daemon_token,
          };
        }
        return null;
      }
      const start = performance.now();
      if (this.isHotbed()) {
        const wsId = this.requireHotbedWorkspaceId();
        // Avoid queuing extra RunCommands before fork: StopCommand triggers t3-serve's SIGTERM trap
        // (SQLite WAL checkpoint + secret wipe), and control-plane DeleteFile guarantees secrets are
        // removed before SnapshotWorkspace. Leave the source daemon stopped until needed so the new
        // forked thread does not fight the source VM for Hotbed node memory.
        await this.stopDaemonProcess();
        await Promise.all(
          [
            `${PERSISTENT_STATE_DIR}/codex/auth.json`,
            `${PERSISTENT_STATE_DIR}/opencode.json`,
            `${T3_ANTIGRAVITY_ACP_DIR}/antigravity-oauth-token`,
            `${T3_ANTIGRAVITY_ACP_DIR}/settings.json`,
            `${PERSISTENT_STATE_DIR}/antigravity/antigravity-acp/acp_token.json`,
            "/tmp/dockyard-broker.env",
            "/tmp/dockyard-broker.token",
          ].map((secretPath) =>
            this.hotbed!.deleteFile({ workspaceId: wsId, path: secretPath, force: true }).catch(
              () => {},
            ),
          ),
        );
        const snap = await this.hotbed!.snapshotWorkspace({
          workspaceId: wsId,
          name: "fork",
          stopCommands: true,
          release: false,
        });
        const result = {
          snapshotId: snap.id,
          snapshotImage: this.currentSnapshotKey(),
          daemonToken: this.readState().daemon_token,
        };
        this.cachedForkSnapshot = result;
        this.recordPerfEvent("fork.snapshot", performance.now() - start, true, "hotbed");
        return result;
      }
      await this.checkpointSqliteState();
      const snap = await this.container!.snapshotContainer({ name: "fork" });
      const result = {
        snapshotId: snap.id,
        snapshotImage: this.currentSnapshotKey(),
        daemonToken: this.readState().daemon_token,
      };
      this.cachedForkSnapshot = result;
      this.recordPerfEvent("fork.snapshot", performance.now() - start, true);
      return result;
    }).finally(() => {
      if (this.forkSnapshotPromise === run) {
        this.forkSnapshotPromise = null;
      }
    });
    this.forkSnapshotPromise = run;
    return run;
  }

  async precacheForkSnapshot(): Promise<void> {
    if (!this.isVmRunning() || this.busy > 0 || this.cachedForkSnapshot) return;
    if (this.isHotbed()) {
      const wsId = this.readState().hotbed_workspace_id;
      if (wsId) {
        await this.hotbed!.prepareSnapshot(wsId).catch(() => {});
      }
      return;
    }
    await this.captureLiveForkSnapshot().catch(() => null);
  }

  async snapshotForFork(allowCached = true): Promise<{
    readonly snapshotId: string;
    readonly snapshotImage: string;
    readonly daemonToken: string | null;
  } | null> {
    if (allowCached && this.cachedForkSnapshot && this.isVmRunning()) {
      this.recordPerfEvent("fork.snapshot", 0, true, "cache-hit");
      return this.cachedForkSnapshot;
    }
    if (!allowCached) {
      this.cachedForkSnapshot = null;
    }
    return this.captureLiveForkSnapshot();
  }

  /**
   * Runs inside a dedicated per-repo builder `SandboxVmDO` (`vmIdForRepoBase`) to clone/update
   * a GitHub repo once, register its exact OrgDO `projectId`, take a base snapshot,
   * and immediately destroy/release the builder VM so new threads fork fast.
   */
  async buildRepoBaseSnapshot(input: {
    readonly orgId: string;
    readonly userId: string;
    readonly environmentId: string;
    readonly projectId: string;
    readonly repoFullName: string;
    readonly title: string;
    readonly defaultBranch: string;
    readonly workspaceRoot: string;
    readonly githubToken: string | null;
    readonly brokerOrigin: string;
    readonly brokerToken: string;
  }): Promise<{
    readonly snapshotId: string;
    readonly snapshotImage: string;
    readonly daemonToken: string;
  }> {
    await this.configureBackendForOrg(input.orgId);
    return this.exclusive(async () => {
      this.busy++;
      try {
        const prevSnapshotId = this.readState().snapshot_id;
        let resolvedHotbedProject: string | null = null;
        let resolvedHotbedRepoDir: string | null = null;
        if (this.isHotbed() && input.repoFullName) {
          const resolved = await this.hotbed!.ensureRepoProject({
            repoFullName: input.repoFullName,
            defaultBranch: input.defaultBranch,
            preferredName: input.title,
          });
          resolvedHotbedProject = resolved.projectName;
          resolvedHotbedRepoDir = resolved.repoDir;
        }
        this.updateState({
          environmentId: input.environmentId,
          workspaceDir: input.workspaceRoot,
          ...(resolvedHotbedProject ? { hotbedProject: resolvedHotbedProject } : {}),
          ...(resolvedHotbedRepoDir ? { hotbedRepoDir: resolvedHotbedRepoDir } : {}),
        });
        await this.ensureRunningUnlocked();
        const token = await this.ensureDaemonRunningInternal(
          {
            orgId: input.orgId,
            userId: input.userId,
            environmentId: input.environmentId,
            brokerOrigin: input.brokerOrigin,
            brokerToken: input.brokerToken,
            skipUserCredentials: true,
          },
          false,
        );

        let hasGit =
          (
            await this.runtimeExec(["test", "-d", `${input.workspaceRoot}/.git`], {
              timeoutMs: 10_000,
            })
          ).exitCode === 0;
        if (!hasGit && (await this.linkHotbedRepoDirIfPresent(input.workspaceRoot))) {
          hasGit = true;
        }
        const gitEnv: Record<string, string> = {
          ...this.getBaseExecEnv(),
          GIT_TERMINAL_PROMPT: "0",
          DOCKYARD_BROKER_URL: input.brokerOrigin,
          DOCKYARD_BROKER_TOKEN: input.brokerToken,
        };
        if (input.githubToken) {
          const authB64 = btoa(`x-access-token:${input.githubToken}`);
          gitEnv.GIT_CONFIG_COUNT = "1";
          gitEnv.GIT_CONFIG_KEY_0 = "http.https://github.com/.extraheader";
          gitEnv.GIT_CONFIG_VALUE_0 = `AUTHORIZATION: basic ${authB64}`;
        }

        if (!hasGit) {
          await this.clearNonGitWorkspaceDir(input.workspaceRoot);
          const cloneOut = await this.runtimeExec(
            [
              "git",
              "clone",
              "--depth=50",
              "--branch",
              input.defaultBranch,
              `https://github.com/${input.repoFullName}.git`,
              input.workspaceRoot,
            ],
            { env: gitEnv, timeoutMs: 120_000 },
          );
          if (cloneOut.exitCode !== 0) {
            await this.clearNonGitWorkspaceDir(input.workspaceRoot);
            const retryOut = await this.runtimeExec(
              [
                "git",
                "clone",
                "--depth=50",
                `https://github.com/${input.repoFullName}.git`,
                input.workspaceRoot,
              ],
              { env: gitEnv, timeoutMs: 120_000 },
            );
            if (retryOut.exitCode !== 0) {
              throw new Error(`git clone ${input.repoFullName} failed: ${retryOut.stderr.trim()}`);
            }
          }
        } else {
          await this.runtimeExec(
            ["git", "-C", input.workspaceRoot, "fetch", "--depth=50", "origin"],
            { env: gitEnv, timeoutMs: 60_000 },
          ).catch(() => {});
        }

        // Sync the exact OrgDO projectId into the base snapshot's T3 SQLite DB.
        const internalSecret = await this.computeInternalBrokerSecret();
        const baseSyncRes = await this.runtimeFetchPort(
          T3_DAEMON_PORT,
          "http://container/api/internal/distributed-task/project-sync",
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${token}`,
              "x-t3-distributed-internal-secret": internalSecret,
            },
            body: JSON.stringify({
              projectId: input.projectId,
              title: input.title,
              workspaceRoot: input.workspaceRoot,
            }),
          },
        );
        if (!baseSyncRes.ok) {
          const body = await baseSyncRes.text().catch(() => "");
          throw new Error(
            `Failed to sync project ${input.projectId} into repo base snapshot (${baseSyncRes.status}): ${body.slice(0, 300)}`,
          );
        }

        // Clean stop + wipe ephemeral secrets before taking the reusable repo base snapshot.
        await this.stopDaemonProcess();
        await this.checkpointSqliteState();
        await this.wipeEphemeralSecrets();

        const snapshotImage = this.currentSnapshotKey();
        let snapshotId: string;
        if (this.isHotbed()) {
          const wsId = this.requireHotbedWorkspaceId();
          const snap = await this.hotbed!.snapshotWorkspace({
            workspaceId: wsId,
            name: `repo-base-${input.projectId}`,
            stopCommands: true,
            release: true,
          });
          snapshotId = snap.id;
          this.hotbedWorkspaceVerified = false;
          const sessionId = this.readState().hotbed_session_id;
          if (prevSnapshotId && prevSnapshotId !== snapshotId) {
            this.ctx.waitUntil(
              this.hotbed!.deleteWorkspaceSnapshot(prevSnapshotId).catch(() => {}),
            );
          }
          this.updateState({
            snapshotId,
            snapshotImage,
            hotbedWorkspaceId: null,
            hotbedServerCmdId: null,
            hotbedNode: null,
            dirty: false,
            lastSavedAt: Date.now(),
          });
          if (sessionId) await this.finishHotbedSession(sessionId);
        } else {
          const snap = await this.container!.snapshotContainer({
            name: `repo-base-${input.projectId}`,
          });
          snapshotId = snap.id;
          this.updateState({
            snapshotId,
            snapshotImage,
            dirty: false,
            lastSavedAt: Date.now(),
          });
          await this.container!.destroy("repo-base-complete").catch(() => {});
        }
        this.daemonStartPromise = null;
        this.daemonVerifiedToken = null;
        this.lastBrokerSyncAt = 0;
        this.activeDaemonCredHash = null;
        return { snapshotId, snapshotImage, daemonToken: "" };
      } finally {
        this.busy--;
      }
    });
  }

  private async computeInternalBrokerSecret(): Promise<string> {
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(this.env.SESSION_SECRET),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const sig = await crypto.subtle.sign(
      "HMAC",
      key,
      new TextEncoder().encode(`dockyard-internal-v1:${this.ctx.id.toString()}`),
    );
    return Array.from(new Uint8Array(sig), (b) => b.toString(16).padStart(2, "0")).join("");
  }

  /**
   * Calls an authenticated HTTP endpoint on this sandbox's `t3 serve` daemon over port 3773,
   * waking the VM + daemon automatically if asleep.
   */
  async internalDaemonFetch(input: {
    readonly launchCtx: DaemonLaunchContext;
    readonly path: string;
    readonly method?: "GET" | "POST";
    readonly bodyJson?: string;
  }): Promise<{ readonly status: number; readonly bodyText: string }> {
    const [token, internalSecret] = await Promise.all([
      this.ensureDaemonRunning(input.launchCtx),
      this.computeInternalBrokerSecret(),
    ]);
    this.touchActivity(input.method === "POST");
    const res = await this.runtimeFetchPort(T3_DAEMON_PORT, `http://container${input.path}`, {
      method: input.method ?? "GET",
      headers: {
        authorization: `Bearer ${token}`,
        "x-t3-distributed-internal-secret": internalSecret,
        ...(input.bodyJson !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(input.bodyJson !== undefined ? { body: input.bodyJson } : {}),
    });
    return { status: res.status, bodyText: await res.text() };
  }

  async getPerfDiagnostics(): Promise<SandboxPerfDiagnostics> {
    const status = await this.getPersistenceStatus();
    const perfEvents = this.readPerfEvents(50);
    if (!this.isVmRunning()) {
      return { collectedAt: Date.now(), status, perfEvents, container: null };
    }

    const collectScript = `
const fs = require("node:fs");
const path = require("node:path");
const cp = require("node:child_process");
const run = (cmd) => {
  try {
    return cp.execSync(cmd, { encoding: "utf8", timeout: 8000, stdio: ["ignore", "pipe", "pipe"] }).trim();
  } catch (e) {
    return String(e.stdout || e.stderr || e.message || "").trim();
  }
};
const tracePath = ${JSON.stringify(`${T3_BASE_DIR}/userdata/logs/server.trace.ndjson`)};
const slowSpans = [];
if (fs.existsSync(tracePath)) {
  try {
    const lines = fs.readFileSync(tracePath, "utf8").split("\\n").slice(-4000);
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const s = JSON.parse(line);
        const dur = typeof s.durationMs === "number" ? s.durationMs : (typeof s.duration_ms === "number" ? s.duration_ms : null);
        if (dur !== null && dur >= 200) {
          slowSpans.push({
            name: String(s.name || s.spanName || "unknown"),
            durationMs: Math.round(dur),
            status: s.status?.code || s.exit?._tag || s.level || undefined,
            endTime: s.endTimeUnixNano ? new Date(Number(BigInt(s.endTimeUnixNano) / 1000000n)).toISOString() : s.timestamp,
          });
        }
      } catch {}
    }
  } catch {}
}
slowSpans.sort((a, b) => b.durationMs - a.durationMs);

let antigravityLogTail = "";
const provDir = ${JSON.stringify(`${T3_BASE_DIR}/userdata/logs/provider`)};
if (fs.existsSync(provDir)) {
  try {
    const files = fs.readdirSync(provDir)
      .map((f) => ({ f, p: path.join(provDir, f), st: fs.statSync(path.join(provDir, f)) }))
      .filter((x) => x.st.isFile())
      .sort((a, b) => b.st.mtimeMs - a.st.mtimeMs)
      .slice(0, 4);
    antigravityLogTail += files.map((x) => {
      const content = fs.readFileSync(x.p, "utf8");
      return "=== provider/" + x.f + " (" + x.st.size + "B) ===\\n" + content.slice(-3000);
    }).join("\\n\\n");
  } catch {}
}
const agyLogDir = ${JSON.stringify(`${T3_ANTIGRAVITY_ACP_DIR}/log`)};
if (fs.existsSync(agyLogDir)) {
  try {
    const files = fs.readdirSync(agyLogDir)
      .map((f) => ({ f, p: path.join(agyLogDir, f), st: fs.statSync(path.join(agyLogDir, f)) }))
      .filter((x) => x.st.isFile())
      .sort((a, b) => b.st.mtimeMs - a.st.mtimeMs)
      .slice(0, 3);
    const agyText = files.map((x) => {
      const lines = fs.readFileSync(x.p, "utf8").split("\\n").filter((l) => !l.includes("skipping empty or temp file"));
      return "=== agy-log/" + x.f + " (" + x.st.size + "B, filtered " + lines.length + " lines) ===\\n" + lines.slice(-120).join("\\n");
    }).join("\\n\\n");
    if (agyText) antigravityLogTail += "\\n\\n" + agyText;
  } catch {}
}
const traceSummary = run("node " + ${JSON.stringify(this.getT3Bin())} + " trace summary --base-dir " + ${JSON.stringify(T3_BASE_DIR)} + " --since 60m --limit 35 2>&1");
console.log(JSON.stringify({
  uptime: run("uptime"),
  cpus: run("nproc"),
  memory: run("free -m"),
  disk: run("df -h / /dev/shm /tmp /var/lib/dockyard 2>&1"),
  processes: run("ps -eo pid,ppid,%cpu,%mem,rss,etime,args --sort=-%cpu | head -n 25"),
  traceSummary,
  slowSpans: slowSpans.slice(0, 30),
  antigravityLogTail,
}));
`;

    try {
      const res = await this.execOutput(["node", "-e", collectScript], {
        timeoutMs: 6_000,
        markDirty: false,
        touchActivity: false,
      });
      const parsed = JSON.parse(res.stdout.trim()) as NonNullable<
        SandboxPerfDiagnostics["container"]
      >;
      return { collectedAt: Date.now(), status, perfEvents, container: parsed };
    } catch (err) {
      return {
        collectedAt: Date.now(),
        status,
        perfEvents,
        container: {
          uptime: "",
          cpus: "",
          memory: "",
          disk: "",
          processes: "",
          traceSummary: `Collector failed: ${err instanceof Error ? err.message : String(err)}`,
          slowSpans: [],
          antigravityLogTail: "",
        },
      };
    }
  }

  async getPersistenceStatus(): Promise<SandboxPersistenceStatus> {
    await this.configureBackendForOrg(null);
    const state = this.readState();
    let currentImage: string | null = null;
    try {
      currentImage = this.currentImageRef();
    } catch {
      currentImage = null;
    }
    const daemonReady = await this.isDaemonReachable();
    return {
      backendKind: this.backendKind,
      hotbedProject: state.hotbed_project,
      hotbedRepoDir: state.hotbed_repo_dir,
      hotbedWorkspaceId: state.hotbed_workspace_id,
      hotbedNode: state.hotbed_node,
      running: this.isVmRunning(),
      daemonReady,
      snapshotId: state.snapshot_id,
      snapshotImage: state.snapshot_image,
      currentImage,
      t3Backup: parseBackupRecord(state.t3_backup_json),
      stateBackup: parseBackupRecord(state.state_backup_json),
      workspaceBackup: parseBackupRecord(state.workspace_backup_json),
      workspaceBackups: parseBackupMap(state.workspace_backups_json),
      workspaceDir: state.workspace_dir,
      dirty: state.dirty === 1,
      lastActivityAt: state.last_activity_at,
      lastSavedAt: state.last_saved_at,
      lastRestoredFrom: state.last_restored_from,
    };
  }

  async persistState(options?: {
    readonly workspaceDir?: string;
    readonly takeSnapshot?: boolean;
  }): Promise<SandboxPersistResult> {
    await this.configureBackendForOrg(null);
    return this.exclusive(() => this.persistStateUnlocked(options));
  }

  async forceSnapshotAndDestroy(options?: {
    readonly workspaceDir?: string;
  }): Promise<SandboxPersistResult> {
    await this.configureBackendForOrg(null);
    return this.exclusive(async () => {
      const res = await this.persistStateUnlocked({
        ...(options?.workspaceDir ? { workspaceDir: options.workspaceDir } : {}),
        takeSnapshot: true,
        stopDaemonFirst: true,
      });
      this.daemonStartPromise = null;
      this.daemonVerifiedToken = null;
      this.lastBrokerSyncAt = 0;
      this.activeDaemonCredHash = null;
      if (res.hasVerifiedCheckpoint && this.isVmRunning() && this.busy === 0) {
        await this.runtimeDestroy("manual-snapshot-stop");
      }
      return res;
    });
  }

  async forceDestroyOnly(): Promise<void> {
    await this.configureBackendForOrg(null);
    await this.exclusive(async () => {
      await this.stopDaemonProcess();
      this.daemonStartPromise = null;
      this.daemonVerifiedToken = null;
      this.lastBrokerSyncAt = 0;
      this.activeDaemonCredHash = null;
      if (this.isVmRunning()) {
        await this.runtimeDestroy("manual-stop");
      }
    });
  }

  async clearSnapshotOnly(): Promise<void> {
    await this.exclusive(async () => {
      this.updateState({ snapshotId: null, snapshotImage: null });
    });
  }

  async writeFile(
    path: string,
    content: string,
    options?: { readonly orgId?: string },
  ): Promise<void> {
    await this.configureBackendForOrg(options?.orgId);
    await this.ensureRunning();
    this.busy++;
    this.touchActivity(true);
    try {
      await this.runtimeWriteFile(path, content);
    } finally {
      this.busy--;
      this.touchActivity(true);
    }
  }

  async removeFile(path: string, options?: { readonly orgId?: string }): Promise<void> {
    await this.configureBackendForOrg(options?.orgId);
    await this.ensureRunning();
    this.busy++;
    try {
      await this.runtimeRemoveFile(path, { force: true });
    } finally {
      this.busy--;
      this.touchActivity(false);
    }
  }

  async mkdir(path: string, options?: { readonly orgId?: string }): Promise<void> {
    await this.configureBackendForOrg(options?.orgId);
    await this.ensureRunning();
    this.busy++;
    this.touchActivity(true, path);
    try {
      await this.runtimeMkdir(path);
    } finally {
      this.busy--;
      this.touchActivity(true, path);
    }
  }

  /** Cleanly snapshots and releases an idle sandbox VM (refuses if an agent turn is active). */
  async sleepIfIdle(): Promise<{
    readonly slept: boolean;
    readonly reason: string;
    readonly snapshotId: string | null;
  }> {
    await this.configureBackendForOrg(null);
    if (!this.isVmRunning()) {
      return { slept: false, reason: "already-stopped", snapshotId: this.readState().snapshot_id };
    }
    if (this.busy > 0) {
      return { slept: false, reason: "busy", snapshotId: this.readState().snapshot_id };
    }
    if (await this.hasActiveTurns()) {
      return { slept: false, reason: "active-turn", snapshotId: this.readState().snapshot_id };
    }
    const persistResult = await this.exclusive(() =>
      this.persistStateUnlocked({ takeSnapshot: true, stopDaemonFirst: true }),
    );
    if (!persistResult.hasVerifiedCheckpoint) {
      return {
        slept: !this.isVmRunning(),
        reason: persistResult.snapshotError || "checkpoint-failed",
        snapshotId: persistResult.snapshotId,
      };
    }
    if (!this.isHotbed() && this.isVmRunning()) {
      await this.exclusive(async () => {
        if (this.isVmRunning() && this.busy === 0) {
          await this.runtimeDestroy("manual-sleep");
        }
      });
    }
    return { slept: !this.isVmRunning(), reason: "slept", snapshotId: persistResult.snapshotId };
  }

  async execOutput(
    argv: ReadonlyArray<string>,
    options?: {
      readonly orgId?: string;
      readonly cwd?: string;
      readonly env?: Record<string, string>;
      readonly timeoutMs?: number;
      readonly markDirty?: boolean;
      readonly touchActivity?: boolean;
    },
  ): Promise<{ readonly stdout: string; readonly stderr: string; readonly exitCode: number }> {
    await this.configureBackendForOrg(options?.orgId);
    await this.ensureRunning();
    const markDirty = options?.markDirty ?? true;
    const shouldTouch = options?.touchActivity ?? true;
    this.busy++;
    if (shouldTouch) {
      this.touchActivity(markDirty, options?.cwd);
    }
    try {
      return await this.runtimeExec(argv, {
        ...(options?.cwd ? { cwd: options.cwd } : {}),
        env: { ...this.getBaseExecEnv(), ...options?.env },
        ...(options?.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
      });
    } finally {
      this.busy--;
      if (shouldTouch) {
        this.touchActivity(markDirty, options?.cwd);
      }
    }
  }
}
