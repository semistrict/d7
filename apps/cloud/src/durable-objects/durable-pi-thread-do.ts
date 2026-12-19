import { Workspace, type DurableObjectStorageLike } from "@cloudflare/computer";
import { createGitClient } from "@cloudflare/computer/git";
import { Files } from "@cloudflare/sandbox";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  createRegistry,
  Harness,
  ROOT_CONVERSATION_ID,
  type ConversationView,
  type EntryRecord,
  type LiveState,
} from "@earendil-works/pi-durable";
import {
  MessageId,
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationMessageContext,
  OrchestrationV2LinkedSender,
  PersistentThreadIdentity,
  patchPersistentThreadIdentity,
  PersistentThreadIdentityPatch,
  RunId,
  ThreadId,
  WS_METHODS,
  type OrchestrationV2NextTurnMessage,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { PiHarness, ROOT_SESSION } from "agents/harness/pi";
import { Lifecycle } from "agents/lifecycle";
import { DurableObject } from "cloudflare:workers";
import { runSqlMigrations, type SqlMigration } from "../db/migrate.ts";
import { orgStub, workspaceHubStub, type AppEnv } from "../env.ts";
import { formatRecentTranscriptMarkdown, stripCollaboratorPrefix } from "../lib/message-author.ts";
import {
  buildDurablePiServerConfig,
  createDurablePiModels,
  DURABLE_PI_DEFAULT_MODEL_SLUG,
  parseDurablePiModelSlug,
} from "../lib/durable-pi-models.ts";
import {
  authorizeDurablePiDistributedMutation,
  buildDurablePiMcpThreadReadResult,
  buildDurablePiProjectionAndShell,
  encodeDurablePiMcpThreadInterruptResult,
  encodeDurablePiMcpThreadSendResult,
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
import { listOrgProviderStatuses } from "../lib/org-credentials.ts";
import { hubIdForOrg } from "../lib/sandbox-ids.ts";
import {
  createWorkstreamToolsExtension,
  type WorkstreamToolHost,
} from "../lib/workstream-tools.ts";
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
  {
    id: "003_durable_pi_identity_and_next_turn",
    statements: [
      `ALTER TABLE durable_pi_thread_state ADD COLUMN persistent_identity_json TEXT`,
      `CREATE TABLE IF NOT EXISTS durable_pi_next_turn_messages (
        message_id TEXT PRIMARY KEY NOT NULL,
        text TEXT NOT NULL,
        coalesce_key TEXT,
        created_by TEXT NOT NULL,
        creation_source TEXT NOT NULL,
        status TEXT NOT NULL,
        position INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
    ],
  },
  {
    id: "004_durable_pi_next_turn_v2",
    statements: [
      `ALTER TABLE durable_pi_next_turn_messages ADD COLUMN command_id TEXT`,
      `ALTER TABLE durable_pi_next_turn_messages ADD COLUMN sender_thread_id TEXT`,
      `ALTER TABLE durable_pi_next_turn_messages ADD COLUMN linked_sender_json TEXT`,
      `ALTER TABLE durable_pi_next_turn_messages ADD COLUMN delivered_operation_id TEXT`,
      `CREATE TABLE IF NOT EXISTS durable_pi_user_prompt_display (
        submitted_text TEXT PRIMARY KEY NOT NULL,
        display_text TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )`,
    ],
  },
  {
    id: "005_durable_pi_next_turn_receipts_and_identity",
    statements: [
      `ALTER TABLE durable_pi_thread_state ADD COLUMN self_identity_delivered INTEGER NOT NULL DEFAULT 0`,
      `CREATE TABLE IF NOT EXISTS durable_pi_next_turn_receipts (
        receipt_key TEXT PRIMARY KEY NOT NULL,
        target_message_id TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )`,
    ],
  },
  {
    id: "006_durable_pi_user_message_context",
    statements: [`ALTER TABLE durable_pi_user_prompt_display ADD COLUMN context_json TEXT`],
  },
  {
    id: "007_durable_pi_workstream_id",
    statements: [`ALTER TABLE durable_pi_thread_state ADD COLUMN workstream_id TEXT`],
  },
];

const decodePersistentIdentityOption = Schema.decodeUnknownOption(PersistentThreadIdentity);
const decodePersistentIdentityPatchOption = Schema.decodeUnknownOption(
  PersistentThreadIdentityPatch,
);
const decodeLinkedSenderOption = Schema.decodeUnknownOption(OrchestrationV2LinkedSender);
const decodeMessageContextOption = Schema.decodeUnknownOption(OrchestrationMessageContext);

function formatDurablePiSenderNote(
  text: string,
  senderThreadId: string | null,
  linkedSender: OrchestrationV2LinkedSender | null,
): string {
  if (linkedSender) {
    const label = linkedSender.title.trim() || linkedSender.threadId;
    return `[Message from another T3 thread "${label}" (threadId: ${linkedSender.threadId})]\n${text}`;
  }
  if (senderThreadId) {
    return `[Message from another T3 thread (threadId: ${senderThreadId})]\n${text}`;
  }
  return text;
}

function buildDurablePiSelfIdentityStartup(
  identity: PersistentThreadIdentity,
  threadId: string,
): string {
  return [
    "<your_persistent_identity>",
    `You are the persistent agent "${identity.name}" (threadId: ${threadId}).`,
    `Role: ${identity.description}`,
    "</your_persistent_identity>",
  ].join("\n");
}

function buildDurablePiSelfIdentityUpdate(
  update:
    | {
        readonly kind: "upsert";
        readonly identity: PersistentThreadIdentity;
        readonly threadId: string;
      }
    | { readonly kind: "cleared"; readonly previousName?: string },
): string {
  if (update.kind === "upsert") {
    return [
      "<your_persistent_identity_update>",
      `Your persistent agent identity is now "${update.identity.name}" (threadId: ${update.threadId}).`,
      `Role: ${update.identity.description}`,
      "</your_persistent_identity_update>",
    ].join("\n");
  }
  const label = update.previousName ? ` ("${update.previousName}")` : "";
  return [
    "<your_persistent_identity_update>",
    `Your persistent agent identity${label} has been cleared. You are now a normal thread.`,
    "</your_persistent_identity_update>",
  ].join("\n");
}

type DurablePiNextTurnRow = {
  message_id: string;
  text: string;
  coalesce_key: string | null;
  created_by: string;
  creation_source: string;
  status: string;
  position: number;
  created_at: number;
  updated_at: number;
  command_id: string | null;
  sender_thread_id: string | null;
  linked_sender_json: string | null;
  delivered_operation_id: string | null;
};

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
  persistent_identity_json: string | null;
  self_identity_delivered: number;
  workstream_id: string | null;
};

interface ConnectedWsClient {
  readonly ws: WebSocket;
  readonly threadSubReqIds: Set<number>;
  readonly vcsStatusSubReqIds: Map<number, string>;
  readonly vcsBranchSubReqIds: Map<number, string>;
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
    exit: { _tag: "Success", value },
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
  private readonly syncedContainerHashes = new Map<string, string>();
  private watchAbort: AbortController | null = null;
  private watchRunning = false;
  private lastWatchBroadcastAt = 0;
  private pendingWatchView: ConversationView | null = null;
  private watchFlushTimer: ReturnType<typeof setTimeout> | null = null;
  private lastShellSyncSignature = "";
  private repoClonePromise: Promise<void> | null = null;
  private containerSyncLock: Promise<unknown> = Promise.resolve();
  private mutationLock: Promise<unknown> = Promise.resolve();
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
        const resolveWorkstreamHub = () => {
          const s = this.readState();
          if (!s.org_id || !s.thread_id) {
            return null;
          }
          return {
            threadId: s.thread_id,
            hub: workspaceHubStub(this.env, hubIdForOrg(s.org_id)),
          };
        };
        const workstreamToolHost: WorkstreamToolHost = {
          getWorkstreamId: () => this.readState().workstream_id,
          getThreadId: () => this.readState().thread_id,
          listWorkstreams: async (input) => {
            const ctx = resolveWorkstreamHub();
            if (!ctx) return { error: "Thread identity is not initialized yet." };
            return ctx.hub.agentWorkstreamList(ctx.threadId, input);
          },
          getWorkstream: async (input) => {
            const ctx = resolveWorkstreamHub();
            if (!ctx) return { error: "Thread identity is not initialized yet." };
            return ctx.hub.agentWorkstreamGet(ctx.threadId, input);
          },
          createWorkstream: async (input) => {
            const ctx = resolveWorkstreamHub();
            if (!ctx) return { error: "Thread identity is not initialized yet." };
            const res = await ctx.hub.agentWorkstreamCreate(ctx.threadId, input);
            if (!("error" in res) && res.attachedThreadId === ctx.threadId) {
              this.updateState({ workstreamId: res.workstream.id });
            }
            return res;
          },
          updateWorkstream: async (input) => {
            const ctx = resolveWorkstreamHub();
            if (!ctx) return { error: "Thread identity is not initialized yet." };
            return ctx.hub.agentWorkstreamUpdate(ctx.threadId, input);
          },
          attachThread: async (input) => {
            const ctx = resolveWorkstreamHub();
            if (!ctx) return { error: "Thread identity is not initialized yet." };
            const res = await ctx.hub.agentWorkstreamAttachThread(ctx.threadId, input);
            if (!("error" in res) && res.threadId === ctx.threadId) {
              this.updateState({ workstreamId: res.workstreamId });
            }
            return res;
          },
          upsertTask: async (input) => {
            const ctx = resolveWorkstreamHub();
            if (!ctx) return { error: "Thread identity is not initialized yet." };
            return ctx.hub.agentWorkstreamUpsertTask(ctx.threadId, input);
          },
          upsertCheck: async (input) => {
            const ctx = resolveWorkstreamHub();
            if (!ctx) return { error: "Thread identity is not initialized yet." };
            return ctx.hub.agentWorkstreamUpsertCheck(ctx.threadId, input);
          },
          addNote: async (input) => {
            const ctx = resolveWorkstreamHub();
            if (!ctx) return { error: "Thread identity is not initialized yet." };
            return ctx.hub.agentWorkstreamAddNote(ctx.threadId, input);
          },
          spawnTrack: async (input) => {
            const ctx = resolveWorkstreamHub();
            if (!ctx) return { error: "Thread identity is not initialized yet." };
            return ctx.hub.agentWorkstreamSpawnTrack(ctx.threadId, input);
          },
          splitWorkstream: async (input) => {
            const ctx = resolveWorkstreamHub();
            if (!ctx) return { error: "Thread identity is not initialized yet." };
            const res = await ctx.hub.agentWorkstreamSplit(ctx.threadId, input);
            if (!("error" in res)) {
              const movedInto = res.created.find((entry) =>
                entry.movedThreadIds.includes(ctx.threadId),
              );
              if (movedInto) {
                this.updateState({ workstreamId: movedInto.workstream.id });
              }
            }
            return res;
          },
        };
        registry.install(createWorkstreamToolsExtension(workstreamToolHost));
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
    readonly persistentIdentityJson?: string | null;
    readonly selfIdentityDelivered?: boolean;
    readonly workstreamId?: string | null;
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
         last_visited_at = ?,
         persistent_identity_json = ?,
         self_identity_delivered = ?,
         workstream_id = ?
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
      patch.persistentIdentityJson !== undefined
        ? patch.persistentIdentityJson
        : prev.persistent_identity_json,
      patch.selfIdentityDelivered !== undefined
        ? patch.selfIdentityDelivered
          ? 1
          : 0
        : prev.self_identity_delivered,
      patch.workstreamId !== undefined ? patch.workstreamId : prev.workstream_id,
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
    const promptMeta = this.readUserPromptDisplayMeta();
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
      userDisplayTextByPrompt: promptMeta.displayTextByPrompt,
      userContextByPrompt: promptMeta.contextByPrompt,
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
      persistentIdentity: this.parsePersistentIdentity(row.persistent_identity_json),
      nextTurnMessages: this.readPendingNextTurnMessages(row.thread_id || "durable-pi-thread"),
    };
  }

  private parsePersistentIdentity(raw: string | null): PersistentThreadIdentity | null {
    if (!raw) return null;
    try {
      const decoded = decodePersistentIdentityOption(JSON.parse(raw));
      return decoded._tag === "Some" ? decoded.value : null;
    } catch {
      return null;
    }
  }

  private parseLinkedSender(raw: string | null): OrchestrationV2LinkedSender | null {
    if (!raw) return null;
    try {
      const decoded = decodeLinkedSenderOption(JSON.parse(raw));
      return decoded._tag === "Some" ? decoded.value : null;
    } catch {
      return null;
    }
  }

  private recordUserPromptDisplayText(
    submittedText: string,
    displayText: string,
    context?: OrchestrationMessageContext | null,
  ): void {
    const contextJson = context ? JSON.stringify(context) : null;
    if (submittedText === displayText && contextJson === null) return;
    try {
      this.ctx.storage.sql.exec(
        `INSERT OR REPLACE INTO durable_pi_user_prompt_display (submitted_text, display_text, context_json, created_at)
         VALUES (?, ?, ?, ?)`,
        submittedText,
        displayText,
        contextJson,
        Date.now(),
      );
    } catch {
      // ignore storage error
    }
  }

  private readUserPromptDisplayMeta(): {
    readonly displayTextByPrompt: ReadonlyMap<string, string>;
    readonly contextByPrompt: ReadonlyMap<string, OrchestrationMessageContext>;
  } {
    const displayTextByPrompt = new Map<string, string>();
    const contextByPrompt = new Map<string, OrchestrationMessageContext>();
    try {
      const rows = this.ctx.storage.sql
        .exec<{ submitted_text: string; display_text: string; context_json: string | null }>(
          `SELECT submitted_text, display_text, context_json FROM durable_pi_user_prompt_display`,
        )
        .toArray();
      for (const row of rows) {
        displayTextByPrompt.set(row.submitted_text, row.display_text);
        if (row.context_json) {
          try {
            const decoded = decodeMessageContextOption(JSON.parse(row.context_json));
            if (decoded._tag === "Some") {
              contextByPrompt.set(row.submitted_text, decoded.value);
            }
          } catch {
            // ignore malformed context json
          }
        }
      }
    } catch {
      // ignore
    }
    return { displayTextByPrompt, contextByPrompt };
  }

  private withMutationLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.mutationLock.then(fn, fn);
    this.mutationLock = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private recordNextTurnReceipt(receiptKey: string, targetMessageId: string, nowMs: number): void {
    this.ctx.storage.sql.exec(
      `INSERT OR IGNORE INTO durable_pi_next_turn_receipts (receipt_key, target_message_id, created_at)
       VALUES (?, ?, ?)`,
      receiptKey,
      targetMessageId,
      nowMs,
    );
  }

  private findNextTurnReceipt(receiptKey: string): string | null {
    return (
      this.ctx.storage.sql
        .exec<{ target_message_id: string }>(
          `SELECT target_message_id FROM durable_pi_next_turn_receipts WHERE receipt_key = ? LIMIT 1`,
          receiptKey,
        )
        .toArray()[0]?.target_message_id ?? null
    );
  }

  private async reconcileUnansweredNextTurnMessages(): Promise<void> {
    const delivered = this.ctx.storage.sql
      .exec<DurablePiNextTurnRow>(
        `SELECT * FROM durable_pi_next_turn_messages
         WHERE status = 'delivered' AND delivered_operation_id IS NOT NULL`,
      )
      .toArray();
    if (delivered.length === 0) return;
    await this.lifecycle.start();
    const storage = await this.harness.storage();
    const nowMs = Date.now();
    const pendingKeys = new Set(
      this.ctx.storage.sql
        .exec<{ created_by: string; coalesce_key: string }>(
          `SELECT created_by, coalesce_key FROM durable_pi_next_turn_messages
           WHERE status = 'pending' AND coalesce_key IS NOT NULL`,
        )
        .toArray()
        .map((r) => `${r.created_by}:${r.coalesce_key}`),
    );
    for (const row of delivered) {
      const opId = row.delivered_operation_id;
      if (!opId) continue;
      const record = await storage
        .submissionByRequest(ROOT_CONVERSATION_ID, opId, BACKGROUND_CONTEXT)
        .catch(() => undefined);
      if (!record) continue;
      if (record.status === "done") {
        this.ctx.storage.sql.exec(
          `UPDATE durable_pi_next_turn_messages SET delivered_operation_id = NULL WHERE message_id = ?`,
          row.message_id,
        );
      } else if (record.status === "unanswered") {
        const key = row.coalesce_key ? `${row.created_by}:${row.coalesce_key}` : null;
        if (key && pendingKeys.has(key)) {
          this.ctx.storage.sql.exec(
            `UPDATE durable_pi_next_turn_messages SET delivered_operation_id = NULL WHERE message_id = ?`,
            row.message_id,
          );
        } else {
          this.ctx.storage.sql.exec(
            `UPDATE durable_pi_next_turn_messages
             SET status = 'pending', delivered_operation_id = NULL, updated_at = ?
             WHERE message_id = ? AND status = 'delivered' AND delivered_operation_id = ?`,
            nowMs,
            row.message_id,
            opId,
          );
          if (key) pendingKeys.add(key);
        }
      }
    }
  }

  private enqueueNextTurnMessageInternal(input: {
    readonly commandId?: string | null;
    readonly messageId: string;
    readonly text: string;
    readonly createdBy: "user" | "agent" | "system";
    readonly creationSource: "web" | "mobile" | "mcp" | "provider" | "server";
    readonly coalesceKey?: string | null;
    readonly senderThreadId?: string | null;
    readonly linkedSender?: OrchestrationV2LinkedSender | null;
  }):
    | { readonly ok: true; readonly messageId: string; readonly sequence: number }
    | { readonly ok: false; readonly error: string } {
    if (this.readState().deleted_at !== null) {
      return { ok: false, error: "Thread is deleted." };
    }
    const msgId = input.messageId.trim();
    const text = input.text;
    const coalesceKey = input.coalesceKey?.trim() || null;
    const commandId = input.commandId?.trim() || null;
    if (!msgId || !text.trim()) {
      return { ok: false, error: "Next-turn message cannot be empty." };
    }
    if (input.createdBy !== "system" && coalesceKey?.startsWith("persistent-agent:")) {
      return { ok: false, error: "Reserved coalesceKey." };
    }
    if (commandId) {
      const receiptTarget = this.findNextTurnReceipt(`cmd:${commandId}`);
      if (receiptTarget) {
        return { ok: true, messageId: receiptTarget, sequence: this.readState().seq };
      }
      const existingByCmd = this.ctx.storage.sql
        .exec<DurablePiNextTurnRow>(
          `SELECT * FROM durable_pi_next_turn_messages WHERE command_id = ? LIMIT 1`,
          commandId,
        )
        .toArray()[0];
      if (existingByCmd) {
        return { ok: true, messageId: existingByCmd.message_id, sequence: this.readState().seq };
      }
    }
    const existingById = this.ctx.storage.sql
      .exec<DurablePiNextTurnRow>(
        `SELECT * FROM durable_pi_next_turn_messages WHERE message_id = ? LIMIT 1`,
        msgId,
      )
      .toArray()[0];
    if (existingById) {
      if (
        existingById.text === text &&
        existingById.created_by === input.createdBy &&
        (existingById.coalesce_key ?? null) === coalesceKey
      ) {
        return { ok: true, messageId: existingById.message_id, sequence: this.readState().seq };
      }
      return { ok: false, error: `Next-turn message ${msgId} already exists.` };
    }
    const msgReceiptTarget = this.findNextTurnReceipt(`msg:${msgId}`);
    if (msgReceiptTarget) {
      return { ok: true, messageId: msgReceiptTarget, sequence: this.readState().seq };
    }
    const nowMs = Date.now();
    const senderThreadId = input.senderThreadId?.trim() || null;
    const linkedSenderJson = input.linkedSender ? JSON.stringify(input.linkedSender) : null;
    if (coalesceKey) {
      const existing = this.ctx.storage.sql
        .exec<DurablePiNextTurnRow>(
          `SELECT * FROM durable_pi_next_turn_messages WHERE status = 'pending' AND coalesce_key = ? AND created_by = ? LIMIT 1`,
          coalesceKey,
          input.createdBy,
        )
        .toArray()[0];
      if (existing) {
        this.ctx.storage.sql.exec(
          `UPDATE durable_pi_next_turn_messages
           SET text = ?, command_id = COALESCE(?, command_id), sender_thread_id = ?, linked_sender_json = ?, updated_at = ?
           WHERE message_id = ?`,
          text,
          commandId,
          senderThreadId,
          linkedSenderJson,
          nowMs,
          existing.message_id,
        );
        if (commandId) this.recordNextTurnReceipt(`cmd:${commandId}`, existing.message_id, nowMs);
        this.recordNextTurnReceipt(`msg:${msgId}`, existing.message_id, nowMs);
        return { ok: true, messageId: existing.message_id, sequence: this.bumpSeq() };
      }
    }
    const maxPos =
      this.ctx.storage.sql
        .exec<{ max_pos: number }>(
          `SELECT COALESCE(MAX(position), 0) AS max_pos FROM durable_pi_next_turn_messages`,
        )
        .toArray()[0]?.max_pos ?? 0;
    this.ctx.storage.sql.exec(
      `INSERT INTO durable_pi_next_turn_messages
        (message_id, text, coalesce_key, created_by, creation_source, status, position, created_at, updated_at, command_id, sender_thread_id, linked_sender_json)
       VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?)`,
      msgId,
      text,
      coalesceKey,
      input.createdBy,
      input.creationSource,
      maxPos + 1,
      nowMs,
      nowMs,
      commandId,
      senderThreadId,
      linkedSenderJson,
    );
    if (commandId) this.recordNextTurnReceipt(`cmd:${commandId}`, msgId, nowMs);
    this.recordNextTurnReceipt(`msg:${msgId}`, msgId, nowMs);
    return { ok: true, messageId: msgId, sequence: this.bumpSeq() };
  }

  private stageSelfIdentityUpdateIfDelivered(
    nextIdentity: PersistentThreadIdentity | null,
    previousName?: string,
  ): void {
    const state = this.readState();
    // If self-identity was never delivered into the active context yet, the next eligible
    // turn will inject the current <your_persistent_identity> startup block directly.
    if (state.self_identity_delivered === 0) return;
    const threadId = state.thread_id || "durable-pi-thread";
    const text =
      nextIdentity !== null
        ? buildDurablePiSelfIdentityUpdate({ kind: "upsert", identity: nextIdentity, threadId })
        : buildDurablePiSelfIdentityUpdate({
            kind: "cleared",
            ...(previousName ? { previousName } : {}),
          });
    this.enqueueNextTurnMessageInternal({
      messageId: `ntm:persistent-agent:self:${Date.now()}:${crypto.randomUUID().slice(0, 8)}`,
      text,
      createdBy: "system",
      creationSource: "server",
      coalesceKey: "persistent-agent:self",
    });
  }

  private readPendingNextTurnMessages(
    threadIdStr: string,
  ): ReadonlyArray<OrchestrationV2NextTurnMessage> {
    const rows = this.ctx.storage.sql
      .exec<DurablePiNextTurnRow>(
        `SELECT * FROM durable_pi_next_turn_messages
         WHERE status = 'pending'
         ORDER BY position ASC, created_at ASC, message_id ASC`,
      )
      .toArray();
    const threadId = ThreadId.make(threadIdStr);
    return rows.map((row) => {
      const linkedSender = this.parseLinkedSender(row.linked_sender_json);
      return {
        id: MessageId.make(row.message_id),
        threadId,
        text: row.text,
        ...(row.coalesce_key ? { coalesceKey: row.coalesce_key } : {}),
        createdBy:
          row.created_by === "agent" || row.created_by === "system" ? row.created_by : "user",
        creationSource:
          row.creation_source === "mobile" ||
          row.creation_source === "mcp" ||
          row.creation_source === "provider" ||
          row.creation_source === "server"
            ? row.creation_source
            : "web",
        status: "pending",
        position: row.position,
        ...(row.sender_thread_id ? { senderThreadId: ThreadId.make(row.sender_thread_id) } : {}),
        ...(linkedSender ? { linkedSender } : {}),
        deliveredByRunId: null,
        deliveredAt: null,
        createdAt: DateTime.makeUnsafe(row.created_at),
        updatedAt: DateTime.makeUnsafe(row.updated_at),
      };
    });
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

  private async ensureWorkspaceDirAndRepo(): Promise<void> {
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

      const env: Record<string, string> = {
        HOME: "/root",
        LANG: "C.UTF-8",
        IS_SANDBOX: "1",
        ...(state.broker_origin ? { DOCKYARD_BROKER_URL: state.broker_origin } : {}),
        ...(state.broker_token ? { DOCKYARD_BROKER_TOKEN: state.broker_token } : {}),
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
    readonly projection: OrchestrationV2ThreadProjection;
    readonly shell: OrchestrationV2ThreadShell;
    readonly encodedProjection: Record<string, unknown>;
    readonly encodedShell: Record<string, unknown>;
    readonly live: LiveState | null;
    readonly entries: ReadonlyArray<EntryRecord>;
  }> {
    await this.lifecycle.start();
    await this.reconcileUnansweredNextTurnMessages();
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
      projection: built.projection,
      shell: built.shell,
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
    if (!state.org_id || !state.thread_id) return;
    const sig = JSON.stringify([
      encodedShell.status,
      encodedShell.itemCount,
      encodedShell.title,
      encodedShell.latestRunId,
      encodedShell.deletedAt ?? null,
      encodedShell.persistentIdentity ?? null,
      Boolean(live?.run),
    ]);
    if (sig === this.lastShellSyncSignature) return;
    this.lastShellSyncSignature = sig;

    const hub = workspaceHubStub(this.env, hubIdForOrg(state.org_id));
    this.ctx.waitUntil(
      hub
        .handleShellSync({
          orgId: state.org_id,
          userId: state.user_id ?? "",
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
      const creds = s.org_id
        ? await listOrgProviderStatuses(this.env, s.org_id, s.user_id).catch(() => [])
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
        ...(typeof obj.branch === "string" && obj.branch.trim()
          ? { branch: obj.branch.trim() }
          : {}),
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

        const dispatchError = await this.withMutationLock(async () => {
          if (this.readState().deleted_at !== null) {
            return "Thread is deleted.";
          }
          await this.reconcileUnansweredNextTurnMessages();
          if (obj.freshContext === true) {
            const storage = await this.harness.storage();
            const existingSub = opId
              ? await storage
                  .submissionByRequest(ROOT_CONVERSATION_ID, opId, BACKGROUND_CONTEXT)
                  .catch(() => undefined)
              : undefined;
            if (!existingSub) {
              this.clearClientUserMessageIds();
              await this.harness.session(ROOT_SESSION).reset();
              this.updateState({ selfIdentityDelivered: false });
            }
          }
          const latestState = this.readState();
          const curTitle = latestState.title;
          const titleSource = stripCollaboratorPrefix(text).trim();
          if (
            !this.parsePersistentIdentity(latestState.persistent_identity_json) &&
            (!curTitle || curTitle === "New thread") &&
            titleSource
          ) {
            const derivedTitle = titleSource.split("\n")[0]!.slice(0, 60);
            if (derivedTitle) this.updateState({ title: derivedTitle });
          }
          const isSlash = text.trimStart().startsWith("/");
          const canConsumeNextTurn = whenBusy !== "steer" && !isSlash;
          const pendingNextTurn = canConsumeNextTurn
            ? this.ctx.storage.sql
                .exec<DurablePiNextTurnRow>(
                  `SELECT * FROM durable_pi_next_turn_messages
                   WHERE status = 'pending'
                   ORDER BY position ASC, created_at ASC, message_id ASC`,
                )
                .toArray()
            : [];
          const selfIdentity = this.parsePersistentIdentity(latestState.persistent_identity_json);
          const needsSelfIdentityStartup =
            canConsumeNextTurn &&
            latestState.self_identity_delivered === 0 &&
            selfIdentity !== null;
          let promptText = text;
          if (canConsumeNextTurn) {
            const sections: Array<string> = [];
            if (needsSelfIdentityStartup && selfIdentity) {
              sections.push(
                buildDurablePiSelfIdentityStartup(
                  selfIdentity,
                  latestState.thread_id || "durable-pi-thread",
                ),
              );
            }
            const formattedPending = needsSelfIdentityStartup
              ? pendingNextTurn.filter((m) => !m.coalesce_key?.startsWith("persistent-agent:"))
              : pendingNextTurn;
            const sys = formattedPending
              .filter((m) => m.created_by === "system")
              .map((m) => m.text);
            const usr = formattedPending
              .filter((m) => m.created_by !== "system")
              .map((m) =>
                formatDurablePiSenderNote(
                  m.text,
                  m.sender_thread_id,
                  this.parseLinkedSender(m.linked_sender_json),
                ),
              );
            if (sys.length > 0) sections.push(sys.join("\n\n"));
            if (usr.length === 1) sections.push(`Queued context for this turn:\n${usr[0]!}`);
            else if (usr.length > 1) {
              sections.push(
                ["Queued context for this turn:", ...usr.map((t, i) => `[${i + 1}]\n${t}`)].join(
                  "\n\n",
                ),
              );
            }
            if (sections.length > 0) {
              promptText = `${sections.join("\n\n")}\n\nUser message:\n${text}`;
            }
          }
          const decodedContext =
            obj.context !== undefined
              ? decodeMessageContextOption(obj.context)
              : { _tag: "None" as const };
          const messageContext = decodedContext._tag === "Some" ? decodedContext.value : null;
          if (promptText !== text || messageContext !== null) {
            this.recordUserPromptDisplayText(promptText, text, messageContext);
          }

          const receipt = await this.harness.session(ROOT_SESSION).submit(promptText, {
            ...(opId ? { operationId: opId } : {}),
            whenBusy,
          });
          if (receipt.accepted !== false) {
            this.recordClientUserMessageId(clientMsgId);
            if (needsSelfIdentityStartup) {
              this.updateState({ selfIdentityDelivered: true });
            }
            if (pendingNextTurn.length > 0 && canConsumeNextTurn) {
              const nowMs = Date.now();
              for (const row of pendingNextTurn) {
                this.ctx.storage.sql.exec(
                  `UPDATE durable_pi_next_turn_messages
                   SET status = 'delivered', delivered_operation_id = ?, updated_at = ?
                   WHERE message_id = ? AND status = 'pending' AND updated_at = ?`,
                  receipt.operationId,
                  nowMs,
                  row.message_id,
                  row.updated_at,
                );
              }
            }
          }
          return null;
        });
        if (dispatchError) {
          sendRpcFailure(client.ws, requestId, dispatchError);
          return;
        }
        this.ensureSessionWatchRunning();
        await this.broadcastProjectionFromView();
        sendRpcSuccess(client.ws, requestId, { sequence: this.readState().seq });
        return;
      }

      if (cmdType === "thread.stop") {
        const pendingOps = await this.harness.pending({ session: ROOT_SESSION }).catch(() => []);
        for (const op of pendingOps) {
          await this.harness
            .session(ROOT_SESSION)
            .abort(op.operationId)
            .catch(() => {});
        }
        await this.harness.session(ROOT_SESSION).abort();
        await this.reconcileUnansweredNextTurnMessages();
        await this.broadcastProjectionFromView();
        sendRpcSuccess(client.ws, requestId, { sequence: this.readState().seq });
        return;
      }

      if (cmdType === "thread.delete") {
        const deleted = await this.withMutationLock(async () => {
          if (obj.onlyIfUnused === true) {
            await this.reconcileUnansweredNextTurnMessages();
            // Fail closed if Pi transcript or busy state cannot be verified.
            let entries: ReadonlyArray<EntryRecord>;
            let isBusy: boolean;
            try {
              await this.lifecycle.start();
              entries = await this.harness.session(ROOT_SESSION).messages();
              isBusy = await this.harness.session(ROOT_SESSION).busy();
            } catch {
              return false;
            }
            if (entries.length > 0 || isBusy) {
              return false;
            }
            // Re-read SQLite synchronously right before committing deletion with zero awaits in between.
            const curState = this.readState();
            const hasIdentity =
              this.parsePersistentIdentity(curState.persistent_identity_json) !== null;
            const hasNextTurnHistory =
              (this.ctx.storage.sql
                .exec<{ count: number }>(
                  `SELECT COUNT(*) AS count FROM durable_pi_next_turn_messages WHERE status IN ('pending', 'delivered')`,
                )
                .toArray()[0]?.count ?? 0) > 0;
            if (hasIdentity || hasNextTurnHistory || this.readClientUserMessageIds().length > 0) {
              return false;
            }
            this.updateState({ deletedAt: Date.now() });
            return true;
          }
          await this.harness
            .session(ROOT_SESSION)
            .abort()
            .catch(() => {});
          this.updateState({ deletedAt: Date.now() });
          return true;
        });
        if (deleted) {
          await this.broadcastProjectionFromView();
        }
        sendRpcSuccess(client.ws, requestId, { sequence: this.readState().seq });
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
        const existingIdentity = this.parsePersistentIdentity(
          this.readState().persistent_identity_json,
        );
        const syncedIdentity =
          nextTitle && existingIdentity
            ? {
                ...existingIdentity,
                name: nextTitle.slice(0, 80) || existingIdentity.name,
              }
            : null;
        const metaError = await this.withMutationLock(async () => {
          if (this.readState().deleted_at !== null) {
            return "Thread is deleted.";
          }
          this.updateState({
            ...(nextTitle ? { title: nextTitle } : {}),
            ...(nextBranch !== undefined ? { branch: nextBranch } : {}),
            ...(syncedIdentity !== null
              ? { persistentIdentityJson: JSON.stringify(syncedIdentity) }
              : {}),
          });
          if (syncedIdentity !== null && syncedIdentity.name !== existingIdentity?.name) {
            this.stageSelfIdentityUpdateIfDelivered(syncedIdentity, existingIdentity?.name);
          }
          return null;
        });
        if (metaError) {
          sendRpcFailure(client.ws, requestId, metaError);
          return;
        }
        await this.broadcastProjectionFromView();
        sendRpcSuccess(client.ws, requestId, { sequence: this.readState().seq });
        return;
      }

      if (cmdType === "thread.persistent-identity.set") {
        const existing = this.parsePersistentIdentity(this.readState().persistent_identity_json);
        let nextIdentity: PersistentThreadIdentity | null | undefined;
        if ("persistentIdentity" in obj && obj.persistentIdentity !== undefined) {
          if (obj.persistentIdentity === null) {
            nextIdentity = null;
          } else {
            const decoded = decodePersistentIdentityOption(obj.persistentIdentity);
            if (decoded._tag === "None") {
              sendRpcFailure(client.ws, requestId, "Invalid persistentIdentity payload.");
              return;
            }
            nextIdentity = decoded.value;
          }
        } else if ("patch" in obj && obj.patch !== undefined) {
          const decodedPatch = decodePersistentIdentityPatchOption(obj.patch);
          if (decodedPatch._tag === "None") {
            sendRpcFailure(client.ws, requestId, "Invalid persistentIdentity patch.");
            return;
          }
          nextIdentity = patchPersistentThreadIdentity(existing, decodedPatch.value);
          if (nextIdentity === undefined) {
            sendRpcFailure(
              client.ws,
              requestId,
              "Setting a persistent agent identity requires both name and description.",
            );
            return;
          }
        } else {
          sendRpcFailure(client.ws, requestId, "persistentIdentity or patch is required.");
          return;
        }
        const identityError = await this.withMutationLock(async () => {
          if (this.readState().deleted_at !== null) {
            return "Thread is deleted.";
          }
          this.updateState({
            persistentIdentityJson: nextIdentity ? JSON.stringify(nextIdentity) : null,
            ...(nextIdentity ? { title: nextIdentity.name } : {}),
          });
          if (
            JSON.stringify(existing) !== JSON.stringify(nextIdentity) &&
            (existing !== null || nextIdentity !== null)
          ) {
            this.stageSelfIdentityUpdateIfDelivered(nextIdentity, existing?.name);
          }
          return null;
        });
        if (identityError) {
          sendRpcFailure(client.ws, requestId, identityError);
          return;
        }
        await this.broadcastProjectionFromView();
        sendRpcSuccess(client.ws, requestId, { sequence: this.readState().seq });
        return;
      }

      if (cmdType === "next-turn-message.enqueue") {
        const msgId = typeof obj.messageId === "string" ? obj.messageId.trim() : "";
        const text = typeof obj.text === "string" ? obj.text : "";
        const commandId = typeof obj.commandId === "string" ? obj.commandId.trim() : null;
        const createdBy =
          obj.createdBy === "agent" || obj.createdBy === "system" ? obj.createdBy : "user";
        const creationSource =
          obj.creationSource === "mobile" ||
          obj.creationSource === "mcp" ||
          obj.creationSource === "provider" ||
          obj.creationSource === "server"
            ? obj.creationSource
            : "web";
        const coalesceKey =
          typeof obj.coalesceKey === "string" && obj.coalesceKey.trim()
            ? obj.coalesceKey.trim()
            : null;
        const senderThreadId =
          typeof obj.senderThreadId === "string" && obj.senderThreadId.trim()
            ? obj.senderThreadId.trim()
            : null;
        const linkedSenderDecoded =
          obj.linkedSender !== undefined
            ? decodeLinkedSenderOption(obj.linkedSender)
            : { _tag: "None" as const };
        const result = await this.withMutationLock(async () =>
          this.enqueueNextTurnMessageInternal({
            commandId,
            messageId: msgId,
            text,
            createdBy,
            creationSource,
            coalesceKey,
            senderThreadId,
            linkedSender: linkedSenderDecoded._tag === "Some" ? linkedSenderDecoded.value : null,
          }),
        );
        if (!result.ok) {
          sendRpcFailure(client.ws, requestId, result.error);
          return;
        }
        await this.broadcastProjectionFromView();
        sendRpcSuccess(client.ws, requestId, { sequence: result.sequence });
        return;
      }

      if (cmdType === "next-turn-message.edit") {
        const msgId = typeof obj.messageId === "string" ? obj.messageId.trim() : "";
        const text = typeof obj.text === "string" ? obj.text : "";
        const row = this.ctx.storage.sql
          .exec<DurablePiNextTurnRow>(
            `SELECT * FROM durable_pi_next_turn_messages WHERE message_id = ? AND status = 'pending' LIMIT 1`,
            msgId,
          )
          .toArray()[0];
        if (!row || !text.trim() || row.created_by === "system") {
          sendRpcFailure(client.ws, requestId, "Cannot edit next-turn message.");
          return;
        }
        this.ctx.storage.sql.exec(
          `UPDATE durable_pi_next_turn_messages SET text = ?, updated_at = ? WHERE message_id = ?`,
          text,
          Date.now(),
          msgId,
        );
        await this.broadcastProjectionFromView();
        sendRpcSuccess(client.ws, requestId, { sequence: this.bumpSeq() });
        return;
      }

      if (cmdType === "next-turn-message.cancel") {
        const msgId = typeof obj.messageId === "string" ? obj.messageId.trim() : "";
        const row = this.ctx.storage.sql
          .exec<DurablePiNextTurnRow>(
            `SELECT * FROM durable_pi_next_turn_messages WHERE message_id = ? AND status = 'pending' LIMIT 1`,
            msgId,
          )
          .toArray()[0];
        if (!row || row.created_by === "system") {
          sendRpcFailure(client.ws, requestId, "Cannot cancel next-turn message.");
          return;
        }
        this.ctx.storage.sql.exec(
          `UPDATE durable_pi_next_turn_messages SET status = 'cancelled', updated_at = ? WHERE message_id = ?`,
          Date.now(),
          msgId,
        );
        await this.broadcastProjectionFromView();
        sendRpcSuccess(client.ws, requestId, { sequence: this.bumpSeq() });
        return;
      }

      if (cmdType === "next-turn-message.reorder") {
        const msgId = typeof obj.messageId === "string" ? obj.messageId.trim() : "";
        const beforeId =
          typeof obj.beforeMessageId === "string" ? obj.beforeMessageId.trim() : null;
        const rows = this.ctx.storage.sql
          .exec<DurablePiNextTurnRow>(
            `SELECT * FROM durable_pi_next_turn_messages WHERE status = 'pending' AND created_by <> 'system' ORDER BY position ASC, created_at ASC, message_id ASC`,
          )
          .toArray();
        const moving = rows.find((r) => r.message_id === msgId);
        if (!moving) {
          sendRpcFailure(client.ws, requestId, "Cannot reorder next-turn message.");
          return;
        }
        const rest = rows.filter((r) => r.message_id !== msgId);
        const idx =
          beforeId === null ? rest.length : rest.findIndex((r) => r.message_id === beforeId);
        if (idx === -1) {
          sendRpcFailure(client.ws, requestId, "Queue reorder target is not pending.");
          return;
        }
        const slots = rows.map((r) => r.position).sort((a, b) => a - b);
        const reordered = [...rest.slice(0, idx), moving, ...rest.slice(idx)];
        const nowMs = Date.now();
        reordered.forEach((r, i) => {
          const pos = slots[i] ?? i + 1;
          if (r.position !== pos) {
            this.ctx.storage.sql.exec(
              `UPDATE durable_pi_next_turn_messages SET position = ?, updated_at = ? WHERE message_id = ?`,
              pos,
              nowMs,
              r.message_id,
            );
          }
        });
        await this.broadcastProjectionFromView();
        sendRpcSuccess(client.ws, requestId, { sequence: this.bumpSeq() });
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
      await this.reconcileUnansweredNextTurnMessages();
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
      sendRpcChunk(client.ws, requestId, [{ terminals: [] }]);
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
      const pair = new WebSocketPair();
      const [clientSocket, serverSocket] = Object.values(pair) as [WebSocket, WebSocket];
      serverSocket.accept();

      const client: ConnectedWsClient = {
        ws: serverSocket,
        threadSubReqIds: new Set(),
        vcsStatusSubReqIds: new Map(),
        vcsBranchSubReqIds: new Map(),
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
    readonly brokerOrigin: string;
    readonly brokerToken: string;
    readonly workstreamId?: string | null;
    readonly branch?: string | null;
  }): Promise<{ readonly ready: boolean; readonly restoredFrom: string | null }> {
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
      ...(input.workstreamId !== undefined ? { workstreamId: input.workstreamId } : {}),
      ...(input.branch !== undefined ? { branch: input.branch } : {}),
    });
    await this.lifecycle.start();

    await this.harness.root();
    await this.workspace.fs.mkdir(workspaceDir, { recursive: true }).catch(() => {});
    if (!input.prewarmedOnly && !input.skipProjectBootstrap && input.repoFullName) {
      // Kick off containerless shallow clone in DO SQLite; non-blocking if already cloned.
      await this.ensureWorkspaceDirAndRepo();
    }

    return { ready: true, restoredFrom: "durable-pi-sqlite" };
  }

  async setWorkstreamId(workstreamId: string | null): Promise<void> {
    this.updateState({ workstreamId: workstreamId?.trim() || null });
  }

  async getRecentTranscriptMarkdown(maxChars = 12_000): Promise<string> {
    const snap = await this.computeCurrentSnapshot();
    return formatRecentTranscriptMarkdown(snap.projection.messages, maxChars);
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
      await this.reconcileUnansweredNextTurnMessages();
      await this.broadcastProjectionFromView();
      return { status: 200, bodyText: JSON.stringify({ ok: true }) };
    }

    if (input.path === "/api/internal/distributed-mcp/invoke" && input.bodyJson) {
      const body = JSON.parse(input.bodyJson) as {
        method?: string;
        input?: Record<string, unknown>;
        senderThread?: unknown;
        callerThreadId?: string;
        callerScope?: Record<string, unknown>;
      };
      const method = body.method ?? "";
      const rpcInput = body.input && typeof body.input === "object" ? body.input : {};
      const state = this.readState();
      const threadId = ThreadId.make(
        state.thread_id || input.launchCtx.threadId || "durable-pi-thread",
      );
      const targetRuntimeMode = normalizeRuntimeMode(state.runtime_mode);
      const targetInteractionMode = normalizeInteractionMode(state.interaction_mode);
      const decodedSender =
        body.senderThread !== undefined
          ? decodeLinkedSenderOption(body.senderThread)
          : { _tag: "None" as const };
      const linkedSender = decodedSender._tag === "Some" ? decodedSender.value : null;
      const senderThreadId = linkedSender?.threadId ?? body.callerThreadId ?? null;

      if (method === "sendToThread") {
        const auth = authorizeDurablePiDistributedMutation({
          callerScope: body.callerScope,
          targetRuntimeMode,
          targetInteractionMode,
        });
        if (!auth.ok) {
          return {
            status: 200,
            bodyText: JSON.stringify({ code: auth.code, error: auth.error }),
          };
        }
        const message = typeof rpcInput.message === "string" ? rpcInput.message : "";
        if (!message.trim()) {
          return {
            status: 200,
            bodyText: JSON.stringify({
              code: "invalid_request",
              error: "Message cannot be empty.",
            }),
          };
        }
        if (rpcInput.outputSchema !== undefined) {
          return {
            status: 200,
            bodyText: JSON.stringify({
              code: "invalid_request",
              error: "outputSchema is not supported on Durable Pi threads.",
            }),
          };
        }
        const rawMode =
          typeof rpcInput.mode === "string"
            ? rpcInput.mode
            : typeof rpcInput.deliveryMode === "string"
              ? rpcInput.deliveryMode
              : "auto";
        if (
          rawMode !== "auto" &&
          rawMode !== "queue" &&
          rawMode !== "steer" &&
          rawMode !== "restart" &&
          rawMode !== "on_next_turn"
        ) {
          return {
            status: 200,
            bodyText: JSON.stringify({
              code: "invalid_request",
              error: `Unsupported send mode '${rawMode}'.`,
            }),
          };
        }
        if (rawMode === "restart") {
          return {
            status: 200,
            bodyText: JSON.stringify({
              code: "invalid_request",
              error: "restart mode is not supported on Durable Pi threads.",
            }),
          };
        }
        const freshContext = rpcInput.freshContext === true;
        if (freshContext && (rawMode === "on_next_turn" || rawMode === "steer")) {
          return {
            status: 200,
            bodyText: JSON.stringify({
              code: "invalid_request",
              error: `freshContext cannot be combined with mode '${rawMode}'.`,
            }),
          };
        }
        const clientReqId =
          typeof rpcInput.clientRequestId === "string" && rpcInput.clientRequestId.trim()
            ? rpcInput.clientRequestId.trim()
            : crypto.randomUUID();
        const messageId = MessageId.make(`msg:mcp:${clientReqId}`);
        if (rawMode === "on_next_turn") {
          const enqueued = await this.withMutationLock(async () =>
            this.enqueueNextTurnMessageInternal({
              commandId: `cmd:mcp:ntm:${clientReqId}`,
              messageId,
              text: message,
              createdBy: "agent",
              creationSource: "mcp",
              senderThreadId,
              linkedSender,
            }),
          );
          if (!enqueued.ok) {
            return {
              status: 200,
              bodyText: JSON.stringify({ code: "invalid_request", error: enqueued.error }),
            };
          }
          await this.broadcastProjectionFromView();
          return {
            status: 200,
            bodyText: JSON.stringify(
              encodeDurablePiMcpThreadSendResult({
                threadId,
                messageId: MessageId.make(enqueued.messageId),
                runId: null,
                status: "pending",
                delivery: "on_next_turn",
              }),
            ),
          };
        }
        await this.ensureWorkspaceDirAndRepo();
        const sendOutcome = await this.withMutationLock(async () => {
          if (this.readState().deleted_at !== null) {
            return { error: "Thread is deleted." as const };
          }
          await this.reconcileUnansweredNextTurnMessages();
          if (freshContext) {
            const storage = await this.harness.storage();
            const existingSub = await storage
              .submissionByRequest(ROOT_CONVERSATION_ID, messageId, BACKGROUND_CONTEXT)
              .catch(() => undefined);
            if (!existingSub) {
              this.clearClientUserMessageIds();
              await this.harness.session(ROOT_SESSION).reset();
              this.updateState({ selfIdentityDelivered: false });
            }
          }
          const latestState = this.readState();
          const wasBusy = await this.harness
            .session(ROOT_SESSION)
            .busy()
            .catch(() => false);
          const whenBusy = rawMode === "steer" ? ("steer" as const) : ("followUp" as const);
          const isSlash = message.trimStart().startsWith("/");
          const canConsumeNextTurn = whenBusy !== "steer" && !isSlash;
          const pendingNextTurn = canConsumeNextTurn
            ? this.ctx.storage.sql
                .exec<DurablePiNextTurnRow>(
                  `SELECT * FROM durable_pi_next_turn_messages
                   WHERE status = 'pending'
                   ORDER BY position ASC, created_at ASC, message_id ASC`,
                )
                .toArray()
            : [];
          const selfIdentity = this.parsePersistentIdentity(latestState.persistent_identity_json);
          const needsSelfIdentityStartup =
            canConsumeNextTurn &&
            latestState.self_identity_delivered === 0 &&
            selfIdentity !== null;
          const attributedMessage = formatDurablePiSenderNote(
            message,
            senderThreadId,
            linkedSender,
          );
          let promptText = attributedMessage;
          if (canConsumeNextTurn) {
            const sections: Array<string> = [];
            if (needsSelfIdentityStartup && selfIdentity) {
              sections.push(buildDurablePiSelfIdentityStartup(selfIdentity, threadId));
            }
            const formattedPending = needsSelfIdentityStartup
              ? pendingNextTurn.filter((m) => !m.coalesce_key?.startsWith("persistent-agent:"))
              : pendingNextTurn;
            const sys = formattedPending
              .filter((m) => m.created_by === "system")
              .map((m) => m.text);
            const usr = formattedPending
              .filter((m) => m.created_by !== "system")
              .map((m) =>
                formatDurablePiSenderNote(
                  m.text,
                  m.sender_thread_id,
                  this.parseLinkedSender(m.linked_sender_json),
                ),
              );
            if (sys.length > 0) sections.push(sys.join("\n\n"));
            if (usr.length === 1) sections.push(`Queued context for this turn:\n${usr[0]!}`);
            else if (usr.length > 1) {
              sections.push(
                ["Queued context for this turn:", ...usr.map((t, i) => `[${i + 1}]\n${t}`)].join(
                  "\n\n",
                ),
              );
            }
            if (sections.length > 0) {
              promptText = `${sections.join("\n\n")}\n\nUser message:\n${attributedMessage}`;
            }
          }
          if (promptText !== message) {
            this.recordUserPromptDisplayText(promptText, message);
          }
          const receipt = await this.harness.session(ROOT_SESSION).submit(promptText, {
            operationId: messageId,
            whenBusy,
            ...(whenBusy === "followUp" ? { onAbort: "keep" as const } : {}),
          });
          if (receipt.accepted !== false) {
            this.recordClientUserMessageId(messageId);
            if (needsSelfIdentityStartup) {
              this.updateState({ selfIdentityDelivered: true });
            }
            if (pendingNextTurn.length > 0 && canConsumeNextTurn) {
              const nowMs = Date.now();
              for (const row of pendingNextTurn) {
                this.ctx.storage.sql.exec(
                  `UPDATE durable_pi_next_turn_messages
                   SET status = 'delivered', delivered_operation_id = ?, updated_at = ?
                   WHERE message_id = ? AND status = 'pending' AND updated_at = ?`,
                  receipt.operationId,
                  nowMs,
                  row.message_id,
                  row.updated_at,
                );
              }
            }
          }
          return { error: null, wasBusy, whenBusy };
        });
        if (sendOutcome.error) {
          return {
            status: 200,
            bodyText: JSON.stringify({ code: "thread_not_found", error: sendOutcome.error }),
          };
        }
        this.ensureSessionWatchRunning();
        await this.broadcastProjectionFromView();
        const snap = await this.computeCurrentSnapshot();
        const delivery =
          sendOutcome.whenBusy === "steer" && sendOutcome.wasBusy
            ? ("steered" as const)
            : sendOutcome.wasBusy
              ? ("queued" as const)
              : ("started" as const);
        const boundRun =
          delivery === "queued"
            ? null
            : delivery === "steered"
              ? (snap.projection.runs.find((r) => r.status === "running") ?? null)
              : (snap.projection.runs.find((r) => r.userMessageId === messageId) ?? null);
        return {
          status: 200,
          bodyText: JSON.stringify(
            encodeDurablePiMcpThreadSendResult({
              threadId,
              messageId,
              runId: boundRun ? boundRun.id : null,
              status: delivery === "queued" ? "queued" : "running",
              delivery,
            }),
          ),
        };
      }

      if (method === "interruptThread") {
        const auth = authorizeDurablePiDistributedMutation({
          callerScope: body.callerScope,
          targetRuntimeMode,
          targetInteractionMode,
        });
        if (!auth.ok) {
          return {
            status: 200,
            bodyText: JSON.stringify({ code: auth.code, error: auth.error }),
          };
        }
        const stopThread = rpcInput.stop === true;
        const requestedRunId =
          typeof rpcInput.runId === "string" && rpcInput.runId.trim()
            ? RunId.make(rpcInput.runId.trim())
            : undefined;
        const snap = await this.computeCurrentSnapshot();
        const activeRun = snap.projection.runs.find((r) => r.status === "running") ?? null;
        if (stopThread) {
          const pendingOps = await this.harness.pending({ session: ROOT_SESSION }).catch(() => []);
          for (const op of pendingOps) {
            await this.harness
              .session(ROOT_SESSION)
              .abort(op.operationId)
              .catch(() => {});
          }
          await this.harness.session(ROOT_SESSION).abort();
          await this.reconcileUnansweredNextTurnMessages();
          await this.broadcastProjectionFromView();
          return {
            status: 200,
            bodyText: JSON.stringify(
              encodeDurablePiMcpThreadInterruptResult({
                threadId,
                runId: activeRun ? activeRun.id : null,
                status: "interrupt_requested",
              }),
            ),
          };
        }
        if (requestedRunId !== undefined) {
          const matchedRun = snap.projection.runs.find((r) => r.id === requestedRunId);
          if (
            matchedRun &&
            (matchedRun.status === "completed" ||
              matchedRun.status === "failed" ||
              matchedRun.status === "cancelled" ||
              matchedRun.status === "interrupted" ||
              matchedRun.status === "rolled_back")
          ) {
            return {
              status: 200,
              bodyText: JSON.stringify(
                encodeDurablePiMcpThreadInterruptResult({
                  threadId,
                  runId: matchedRun.id,
                  status: matchedRun.status,
                }),
              ),
            };
          }
          if (!activeRun || activeRun.id !== requestedRunId) {
            return {
              status: 200,
              bodyText: JSON.stringify(
                encodeDurablePiMcpThreadInterruptResult({
                  threadId,
                  runId: null,
                  status: "no_active_run",
                }),
              ),
            };
          }
          // Abort only the operation bound to requestedRunId; if it already settled, Pi returns false
          // without interrupting a newer run, and independent follow-ups submitted with onAbort:"keep" survive.
          const aborted = await this.harness
            .session(ROOT_SESSION)
            .abort(activeRun.userMessageId)
            .catch(() => false);
          await this.reconcileUnansweredNextTurnMessages();
          await this.broadcastProjectionFromView();
          return {
            status: 200,
            bodyText: JSON.stringify(
              encodeDurablePiMcpThreadInterruptResult({
                threadId,
                runId: aborted ? activeRun.id : null,
                status: aborted ? "interrupt_requested" : "no_active_run",
              }),
            ),
          };
        }
        if (!activeRun && !snap.live?.run) {
          return {
            status: 200,
            bodyText: JSON.stringify(
              encodeDurablePiMcpThreadInterruptResult({
                threadId,
                runId: null,
                status: "no_active_run",
              }),
            ),
          };
        }
        const aborted = activeRun
          ? await this.harness
              .session(ROOT_SESSION)
              .abort(activeRun.userMessageId)
              .catch(() => false)
          : await this.harness
              .session(ROOT_SESSION)
              .abort()
              .then(() => true)
              .catch(() => false);
        await this.reconcileUnansweredNextTurnMessages();
        await this.broadcastProjectionFromView();
        return {
          status: 200,
          bodyText: JSON.stringify(
            encodeDurablePiMcpThreadInterruptResult({
              threadId,
              runId: aborted && activeRun ? activeRun.id : null,
              status: aborted ? "interrupt_requested" : "no_active_run",
            }),
          ),
        };
      }

      if (method === "readThread") {
        const snap = await this.computeCurrentSnapshot();
        return {
          status: 200,
          bodyText: JSON.stringify(
            buildDurablePiMcpThreadReadResult({
              projection: snap.projection,
              shell: snap.shell,
              rpcInput,
            }),
          ),
        };
      }

      if (method === "updateThreadMetadata") {
        const action = rpcInput.action === "regenerate_title" ? "regenerate_title" : "rename";
        const existingIdentity = this.parsePersistentIdentity(state.persistent_identity_json);
        const auth = authorizeDurablePiDistributedMutation({
          callerScope: body.callerScope,
          targetRuntimeMode,
          targetInteractionMode,
          ownerOnly: action === "rename" && existingIdentity !== null,
        });
        if (!auth.ok) {
          return {
            status: 200,
            bodyText: JSON.stringify({ code: auth.code, error: auth.error }),
          };
        }
        const nextTitle =
          action === "rename" && typeof rpcInput.title === "string" && rpcInput.title.trim()
            ? rpcInput.title.trim().split("\n")[0]!.trim()
            : undefined;
        const syncedIdentity =
          nextTitle && existingIdentity
            ? { ...existingIdentity, name: nextTitle.slice(0, 80) || existingIdentity.name }
            : null;
        const updated = await this.withMutationLock(async () => {
          if (this.readState().deleted_at !== null) {
            return null;
          }
          const nextState = this.updateState({
            ...(nextTitle ? { title: nextTitle } : {}),
            ...(syncedIdentity ? { persistentIdentityJson: JSON.stringify(syncedIdentity) } : {}),
          });
          if (syncedIdentity !== null && syncedIdentity.name !== existingIdentity?.name) {
            this.stageSelfIdentityUpdateIfDelivered(syncedIdentity, existingIdentity?.name);
          }
          return nextState;
        });
        if (!updated) {
          return {
            status: 200,
            bodyText: JSON.stringify({ code: "thread_not_found", error: "Thread is deleted." }),
          };
        }
        await this.broadcastProjectionFromView();
        return {
          status: 200,
          bodyText: JSON.stringify({
            threadId,
            action,
            commandId: `cmd:mcp:meta:${crypto.randomUUID()}`,
            sequence: updated.seq,
            title: updated.title,
            titleRegeneration: null,
            linkedPullRequest: null,
            updatedAt: new Date(updated.updated_at).toISOString(),
          }),
        };
      }

      return {
        status: 200,
        bodyText: JSON.stringify({
          code: "invalid_request",
          error: `Unsupported distributed MCP method '${method}' for Durable Pi.`,
        }),
      };
    }

    return {
      status: 404,
      bodyText: JSON.stringify({
        code: "not_found",
        error: `Unsupported internal path: ${input.path}`,
      }),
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
