import type { Extension } from "../lib/cloud-pi-tool.ts";
import { createPiTurn } from "../lib/cloud-pi-turn.ts";
import {
  AuthAccessTokenType,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthStandardClientScopes,
  AuthTerminalOperateScope,
  authScopeResponse,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import {
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  ProjectId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { DOCKYARD_PROTOCOL_VERSION, type Delivery } from "@t3tools/contracts/dockyardProtocol";
import {
  OrchestrationV2ShellSnapshotJson,
  OrchestrationV2ThreadProjectionJson,
} from "@t3tools/contracts/orchestrationV2";
import { ProjectMutation } from "@t3tools/contracts/project";
import type {
  ProjectCloneSnapshot,
  ProjectCloneStartResult,
} from "@t3tools/contracts/projectClone";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ProviderInteractionMode,
  ProviderUserInputAnswers,
  RuntimeMode,
} from "@t3tools/contracts/providerPolicy";
import type { ProviderAuthMethod, ProviderAuthState } from "@t3tools/contracts/providerSetup";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { requiredScopesForProjectMutation } from "@t3tools/contracts/settings";
import type { SourceControlRepositoryInfo } from "@t3tools/contracts/sourceControl";
import type { DoSqlStorage } from "@t3tools/shared/doSqliteClient";
import { DurableObject } from "cloudflare:workers";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { requiredScopeForRpcMethod } from "../../../server/src/auth/RpcAuthorization.ts";
import { DoAgentLoop, type DoAgentToolExec } from "../../../server/src/cloudflare/doAgentLoop.ts";
import { makeDoServerCoreRuntime } from "../../../server/src/cloudflare/doRuntime.ts";
import {
  broadcastShellUpdate,
  CLOUD_DO_AUTH_DESCRIPTOR,
  dispatchCloudDoCommand,
  DoWsRpcHub,
  ensureCloudWorkspaceProject,
  executeCloudDoTurn,
  handleDoWsRpcMessage,
  makeCloudDoEnvironmentDescriptor,
  makeCloudDoServerConfig,
  reconcileCloudDoRunCompletion,
  type CloudDoTurnIntent,
  type DoWsRpcContext,
  type DoWsRpcProviderAuthHandler,
  type DoWsRpcSourceControlHandler,
  type DoWsRpcThreadLifecycleEvent,
  type DoWsRpcTurnInput,
  type DoWsRpcTurnResult,
} from "../../../server/src/cloudflare/doWsRpc.ts";
import * as EventStore from "../../../server/src/orchestration-v2/EventStore.ts";
import * as ProjectStore from "../../../server/src/orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../../../server/src/orchestration-v2/ProjectionStore.ts";
import { runSqlMigrations } from "../db/migrate.ts";
import { orgStub, userProfileStub, type AppEnv, type LinuxVmDoStub } from "../env.ts";
import { defaultCloudMachineId } from "../http/machines.ts";
import {
  clearCodexOAuthCredential,
  createCodexPkceFlow,
  exchangeCodexAuthorizationCode,
  parseCodexCallbackInput,
  pollCodexDeviceAuthOnce,
  readCodexAccountLabel,
  saveCodexOAuthCredential,
  startCodexDeviceAuth,
} from "../lib/cloud-codex-oauth.ts";
import {
  CLOUD_WORKSPACE_BASE_DIR,
  buildCloudRepositoryIdentity,
  cloneGitHubRepoIntoVm,
  deleteCloudProjectRepo,
  discoverCloudSourceControl,
  listCloudGitHubBranches,
  listCloudProjectRepos,
  lookupCloudGitHubRepository,
  normalizeCloudCloneDestinationPath,
  readCloudProjectRepoByProjectId,
  readCloudProjectRepoByWorkspaceRoot,
  readProjectGitHubToken,
  upsertCloudProjectRepo,
  type CloudProjectRepoRow,
  type ParsedGitHubRepoSpec,
} from "../lib/cloud-github-clone.ts";
import {
  buildCloudPiServerProvider,
  buildCloudPiServerSettings,
  CLOUD_PI_PROVIDER_INSTANCE_ID,
  createCloudPiModels,
  envVarNameForPiProvider,
  parseCloudPiModelSlug,
  resolveEnvApiKeyForPiProvider,
} from "../lib/cloud-pi-models.ts";
import {
  CloudBrowserSessionManager,
  createCloudPiBrowserExtension,
} from "../lib/cloud-pi-browser-tools.ts";
import { createCloudPiForgeExtension } from "../lib/cloud-pi-forge-tools.ts";
import {
  buildGithubWorkspaceContext,
  createCloudPiGithubWorkspaceExtension,
  decodeStrictUtf8OrThrowBinary,
  listGitHubDirectoryEntries,
  readGitHubFileContents,
  searchGitHubProjectEntries,
} from "../lib/cloud-pi-github-workspace-tools.ts";
import {
  CLOUD_THREAD_TOOLS_MIGRATIONS,
  createCloudPiThreadExtension,
  deleteCloudScheduledTaskRpc,
  listCloudScheduledTasks,
  nextCloudScheduledTaskWake,
  runCloudScheduledTaskNowRpc,
  runDueCloudScheduledTasks,
  setCloudScheduledTaskEnabledRpc,
  toContractScheduledTask,
  upsertCloudScheduledTaskRpc,
  type CloudScheduledTaskRpcDeps,
} from "../lib/cloud-pi-thread-tools.ts";
import { createCloudPiLinuxExtension } from "../lib/cloud-pi-tools.ts";
import { createCloudPiWorkstreamExtension } from "../lib/cloud-pi-workstream-tools.ts";
import { CLOUD_THREAD_MACHINES_MIGRATION, isMachineReset } from "../lib/cloud-thread-machines.ts";
import {
  CloudThreadWorkspaces,
  normalizeCloudWorkspacePath,
  repoInWorktree,
  worktreeOwner,
} from "../lib/cloud-thread-workspaces.ts";
import { decryptJson, encryptJson, randomToken } from "../lib/crypto.ts";
import { formatCollaboratorPromptText } from "../lib/message-author.ts";
import { verifyRequestDpop } from "../lib/session.ts";
import { cloudThreadNews, readCloudThreadFacts } from "../threads/cloudThreadReports.ts";
import type { WorkstreamOverviewsOrg } from "../threads/WorkstreamOverviews.ts";
import type { WorkstreamThreadNews, WorkstreamThreadsOrg } from "../threads/WorkstreamThreads.ts";

const encodeThreadProjectionJson = Schema.encodeSync(
  Schema.toCodecJson(OrchestrationV2ThreadProjectionJson),
);
const encodeShellSnapshotJson = Schema.encodeSync(
  Schema.toCodecJson(OrchestrationV2ShellSnapshotJson),
);

interface CloudMachineRow {
  readonly owner: string;
  readonly environment_id: string;
  readonly label: string;
}

interface BootstrapCredentialPayload {
  readonly nonce: string;
  readonly owner: string;
  readonly environmentId: string;
  readonly thumbprint: string;
  readonly expiresAt: number;
}

interface AccessTokenPayload {
  readonly owner: string;
  readonly environmentId: string;
  readonly thumbprint: string;
  readonly scope: string;
  readonly expiresAt: number;
}

interface WsTicketPayload {
  readonly nonce: string;
  readonly owner: string;
  readonly environmentId: string;
  readonly thumbprint: string;
  readonly scope: string;
  readonly use: "rpc" | "media" | "any";
  readonly expiresAt: number;
}

type QueuedTurnRow = {
  readonly run_id: string;
  readonly thread_id: string;
  readonly user_message_id: string | null;
  readonly assistant_msg_id: string | null;
  readonly assistant_item_id: string | null;
  readonly run_ordinal: number;
  readonly assistant_item_ordinal: number;
  readonly prompt_text: string;
  readonly model_selection_json: string | null;
  readonly runtime_mode: string;
  readonly interaction_mode: string;
  readonly delivery_id: string | null;
  readonly state: string;
  readonly created_at: number;
};

const BOOTSTRAP_TTL_MS = 120_000;
const ACCESS_TOKEN_TTL_MS = 3_600_000;
const WS_TICKET_TTL_MS = 60_000;
const DPOP_JTI_TTL_MS = 5 * 60_000;
const DEFAULT_SCOPE = AuthStandardClientScopes.join(" ");
const ALLOWED_SCOPES = new Set<string>(AuthStandardClientScopes);
const MAX_COLLAB_SOCKETS = 64;
const USER_QUESTION_WAIT_MS = 20_000;
/** For a command the user runs with `!`. */
const SHELL_COMMAND_TIMEOUT_MS = 10 * 60_000;
const PROJECT_REFRESH_INTERVAL_MS = 24 * 60 * 60_000;
/** How long the files of a deleted thread stay. Those with work that is nowhere else stay longer. */
const DELETED_WORKTREE_RETENTION_MS = 7 * 24 * 60 * 60_000;
const DESTROY_RETRY_MS = 10 * 60_000;

interface ThreadRow {
  readonly threadId: string;
  readonly projectId: string;
  readonly branch: string | null;
  readonly worktreePath: string | null;
  readonly deletedAt: number | null;
}

const isLiveThread = (thread: ThreadRow) => thread.deletedAt === null;

function parseValidatedScopes(
  rawScope: string,
  allowedSet: ReadonlySet<string> = ALLOWED_SCOPES,
): ReadonlyArray<AuthEnvironmentScope> | null {
  const trimmed = rawScope.trim();
  if (!trimmed) return [...AuthStandardClientScopes];
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return [...AuthStandardClientScopes];
  const unique: Array<AuthEnvironmentScope> = [];
  const seen = new Set<string>();
  for (const token of tokens) {
    if (!allowedSet.has(token)) return null;
    if (!seen.has(token)) {
      seen.add(token);
      unique.push(token as AuthEnvironmentScope);
    }
  }
  return unique;
}

const decodeProjectMutation = Schema.decodeUnknownSync(Schema.toCodecJson(ProjectMutation));

/** Null for a request that nobody may make. What a project mutation needs depends on what it changes. */
function requiredScopesForRpc(
  tag: string,
  payload: unknown,
): ReadonlyArray<AuthEnvironmentScope> | null {
  try {
    return tag === WS_METHODS.projectsMutate
      ? requiredScopesForProjectMutation(decodeProjectMutation(payload))
      : [requiredScopeForRpcMethod(tag)];
  } catch {
    return null;
  }
}

/** What becomes of a delegated task when its thread stops. */
const DELEGATED_TASK_STATES: Partial<Record<DoWsRpcThreadLifecycleEvent["status"], string>> = {
  idle: "result_available",
  failed: "failed",
  deleted: "cancelled",
};

type CollabRole = "owner" | "collaborate" | "view";
interface CollabSocketAttachment {
  readonly kind: "collab";
  readonly id: string;
  readonly threadId: string;
  readonly userId: string;
  readonly orgId: string;
  readonly sessionId?: string;
  readonly role: CollabRole;
  readonly ownerUserId: string;
  readonly ownerDisplayName: string;
}

function isCollabRole(value: string): value is CollabRole {
  return value === "owner" || value === "collaborate" || value === "view";
}

function isCollabAttachment(value: unknown): value is CollabSocketAttachment {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { kind?: unknown }).kind === "collab" &&
    typeof (value as { id?: unknown }).id === "string" &&
    typeof (value as { threadId?: unknown }).threadId === "string" &&
    typeof (value as { userId?: unknown }).userId === "string"
  );
}

function decodeHeaderValue(value: string | null): string {
  if (!value) return "";
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function unauthorized(reason = "invalid_credential"): Response {
  return Response.json(
    { code: "auth_invalid", reason },
    {
      status: 401,
      headers: {
        "WWW-Authenticate": "DPoP",
        "Cache-Control": "no-store",
        Pragma: "no-cache",
      },
    },
  );
}

/** D7 Cloud Durable Object hosting `apps/server` Orchestration V2, and Linux 7.4 + CladeFS. */
export class CloudMachineDO extends DurableObject<AppEnv> {
  readonly #sql: DoSqlStorage;
  readonly #agentLoop: DoAgentLoop;
  readonly #wsHub = new DoWsRpcHub();
  #serverRuntime: ReturnType<typeof makeDoServerCoreRuntime> | null = null;
  /** Null without Linux machines. */
  #workspaces: CloudThreadWorkspaces | null = null;
  #activeAuthFlow: {
    readonly flowId: string;
    readonly method: "device" | "browser";
    readonly verifier?: string;
    readonly state?: string;
    cancelled: boolean;
  } | null = null;
  #authState: ProviderAuthState | null = null;
  #enrollmentEpoch = 0;
  readonly #browser = new CloudBrowserSessionManager(() => this.env.BROWSER);
  readonly #turnControllers = new Map<string, AbortController>();
  readonly #runningRunIds = new Set<string>();
  readonly #pendingUserQuestions = new Map<
    string,
    { readonly runId: string | null; readonly resolve: (answers: ProviderUserInputAnswers) => void }
  >();
  readonly #threadFactsDue = new Set<string>();
  #tellingThreadFacts = false;
  /** `${orgId} ${threadId}` of each link whose organization has the thread's latest facts. */
  readonly #threadFactsTold = new Set<string>();
  readonly #projectClones = new Map<string, ProjectCloneSnapshot>();
  /** Of each project's latest clone. Aborting one cancels it. */
  readonly #cloneAttempts = new Map<string, AbortController>();
  readonly #inFlightCloneTasks = new Map<string, Promise<void>>();
  readonly #lastCloneRequests = new Map<
    string,
    {
      readonly workspaceRoot: string;
      readonly destinationPath: string;
      readonly spec: ParsedGitHubRepoSpec;
      readonly defaultBranch: string | null;
      readonly repository: SourceControlRepositoryInfo;
    }
  >();
  #projectCloneSeq = 0;

  constructor(ctx: DurableObjectState, env: AppEnv) {
    super(ctx, env);
    this.#sql = ctx.storage.sql as unknown as DoSqlStorage;
    runSqlMigrations(ctx.storage.sql, [
      {
        id: "001_cloud_machine",
        statements: [
          `CREATE TABLE IF NOT EXISTS d7_cloud_machine (
            id INTEGER PRIMARY KEY CHECK(id = 1),
            owner TEXT NOT NULL,
            environment_id TEXT NOT NULL,
            label TEXT NOT NULL
          )`,
        ],
      },
      {
        id: "002_cloud_machine_auth",
        statements: [
          `CREATE TABLE IF NOT EXISTS d7_cloud_do_bootstrap (
            nonce TEXT PRIMARY KEY,
            expires_at INTEGER NOT NULL
          )`,
          `CREATE TABLE IF NOT EXISTS d7_cloud_do_dpop_jti (
            jti_key TEXT PRIMARY KEY,
            expires_at INTEGER NOT NULL
          )`,
        ],
      },
      {
        id: "003_cloud_machine_ws",
        statements: [
          `CREATE TABLE IF NOT EXISTS d7_cloud_do_ws_ticket (
            nonce TEXT PRIMARY KEY,
            expires_at INTEGER NOT NULL
          )`,
        ],
      },
      {
        id: "004_cloud_machine_pi_sessions",
        statements: [
          `CREATE TABLE IF NOT EXISTS d7_cloud_do_pi_sessions (
            thread_id TEXT PRIMARY KEY,
            pi_session_id TEXT NOT NULL
          )`,
        ],
      },
      {
        id: "005_cloud_machine_provider_credentials",
        statements: [
          `CREATE TABLE IF NOT EXISTS d7_cloud_do_provider_credentials (
            provider_id TEXT PRIMARY KEY,
            ciphertext TEXT NOT NULL,
            account_label TEXT,
            updated_at INTEGER NOT NULL
          )`,
        ],
      },
      {
        id: "006_cloud_machine_workstreams",
        statements: [
          `CREATE TABLE IF NOT EXISTS d7_cloud_do_meta (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
          )`,
          `CREATE TABLE IF NOT EXISTS d7_cloud_do_workstream_threads (
            org_id TEXT NOT NULL,
            thread_id TEXT NOT NULL,
            PRIMARY KEY (org_id, thread_id)
          )`,
        ],
      },
      ...CLOUD_THREAD_TOOLS_MIGRATIONS,
      {
        id: "009_cloud_machine_durability",
        statements: [
          `CREATE TABLE IF NOT EXISTS d7_cloud_do_active_pi_runs (
            run_id TEXT PRIMARY KEY,
            thread_id TEXT NOT NULL,
            pi_session_id TEXT NOT NULL,
            created_at INTEGER NOT NULL
          )`,
          `CREATE TABLE IF NOT EXISTS d7_cloud_do_seen_deliveries (
            delivery_id TEXT PRIMARY KEY,
            seen_at INTEGER NOT NULL
          )`,
          `CREATE TABLE IF NOT EXISTS d7_cloud_do_alarm_sources (
            source TEXT PRIMARY KEY,
            due_at INTEGER NOT NULL
          )`,
        ],
      },
      {
        id: "011_cloud_machine_durable_runs",
        statements: [
          `ALTER TABLE d7_cloud_do_active_pi_runs ADD COLUMN user_message_id TEXT`,
          `ALTER TABLE d7_cloud_do_active_pi_runs ADD COLUMN assistant_msg_id TEXT`,
          `ALTER TABLE d7_cloud_do_active_pi_runs ADD COLUMN assistant_item_id TEXT`,
          `ALTER TABLE d7_cloud_do_active_pi_runs ADD COLUMN run_ordinal INTEGER NOT NULL DEFAULT 1`,
          `ALTER TABLE d7_cloud_do_active_pi_runs ADD COLUMN assistant_item_ordinal INTEGER NOT NULL DEFAULT 2`,
          `ALTER TABLE d7_cloud_do_active_pi_runs ADD COLUMN prompt_text TEXT NOT NULL DEFAULT ''`,
          `ALTER TABLE d7_cloud_do_active_pi_runs ADD COLUMN model_selection_json TEXT`,
          `ALTER TABLE d7_cloud_do_active_pi_runs ADD COLUMN runtime_mode TEXT NOT NULL DEFAULT 'full-access'`,
          `ALTER TABLE d7_cloud_do_active_pi_runs ADD COLUMN interaction_mode TEXT NOT NULL DEFAULT 'default'`,
          `ALTER TABLE d7_cloud_do_active_pi_runs ADD COLUMN delivery_id TEXT`,
          `ALTER TABLE d7_cloud_do_active_pi_runs ADD COLUMN state TEXT NOT NULL DEFAULT 'submitted'`,
          `CREATE TABLE IF NOT EXISTS d7_cloud_do_coordinator_orgs (
            thread_id TEXT PRIMARY KEY,
            org_id TEXT NOT NULL,
            workstream_id TEXT NOT NULL
          )`,
        ],
      },
      {
        id: "014_cloud_machine_project_repos",
        statements: [
          `CREATE TABLE IF NOT EXISTS d7_cloud_do_project_repos (
            project_id TEXT PRIMARY KEY,
            workspace_root TEXT NOT NULL,
            repo_root TEXT NOT NULL,
            canonical_key TEXT NOT NULL,
            provider TEXT NOT NULL DEFAULT 'github',
            owner TEXT NOT NULL,
            name TEXT NOT NULL,
            remote_url TEXT NOT NULL,
            web_url TEXT NOT NULL,
            default_branch TEXT,
            created_at INTEGER NOT NULL
          )`,
          `CREATE INDEX IF NOT EXISTS idx_d7_cloud_do_project_repos_root
           ON d7_cloud_do_project_repos(workspace_root)`,
        ],
      },
      {
        id: "015_linux_pi_steps",
        statements: [
          `CREATE TABLE IF NOT EXISTS d7_cloud_pi_steps (
            run_id TEXT NOT NULL, kind TEXT NOT NULL, step INTEGER NOT NULL,
            call_id TEXT NOT NULL, result TEXT,
            PRIMARY KEY(run_id,kind,step,call_id)
          )`,
          "DELETE FROM d7_cloud_do_alarm_sources WHERE source='pi'",
        ],
      },
      CLOUD_THREAD_MACHINES_MIGRATION,
    ]);
    this.#workspaces = this.#makeWorkspaces();

    if (typeof ctx.getWebSockets === "function") {
      this.#wsHub.hydrateFromSockets(ctx.getWebSockets("rpc"));
    }

    this.#agentLoop = new DoAgentLoop({
      sql: this.#sql,
      scheduleAlarm: (atMs) => this.#setAlarmSource("agent_loop", atMs),
      getApiKey: () => this.env.OPENAI_API_KEY,
      ...(this.env.OPENAI_BASE_URL ? { getBaseUrl: () => this.env.OPENAI_BASE_URL! } : {}),
      hasVm: () => this.#hasVm(),
      getVm: () => this.#getVm(),
      getHotbedEnv: () => ({
        ...(this.env.HOTBED_URL ? { HOTBED_URL: this.env.HOTBED_URL } : {}),
        ...(this.env.HOTBED_TOKEN ? { HOTBED_TOKEN: this.env.HOTBED_TOKEN } : {}),
      }),
    });

    if (this.#machine && this.#hasRecoverableWork()) {
      const repair = () => this.#syncNextAlarm().catch(() => {});
      if (typeof ctx.blockConcurrencyWhile === "function") {
        void ctx.blockConcurrencyWhile(repair);
      } else {
        void repair();
      }
    }
  }

  async #setAlarmSource(
    source: "agent_loop" | "scheduled_tasks" | "recovery" | "projects",
    atMs: number | null,
    options?: { readonly preserveRecovery?: boolean },
  ): Promise<void> {
    if (!this.#machine) return;
    if (atMs === null || !Number.isFinite(atMs)) {
      this.ctx.storage.sql.exec("DELETE FROM d7_cloud_do_alarm_sources WHERE source = ?", source);
    } else {
      this.ctx.storage.sql.exec(
        "INSERT OR REPLACE INTO d7_cloud_do_alarm_sources (source, due_at) VALUES (?, ?)",
        source,
        Math.floor(atMs),
      );
    }
    await this.#syncNextAlarm(options);
  }

  /** Every day, next to what threads do when they start. Also cleans up after deleted ones. */
  async #scheduleProjectRefresh(): Promise<void> {
    const scheduled = this.#sql
      .exec("SELECT 1 FROM d7_cloud_do_alarm_sources WHERE source = 'projects'")
      .toArray();
    if (scheduled.length > 0 || !this.#workspaces?.needsMaintenance) return;
    await this.#setAlarmSource("projects", Date.now() + PROJECT_REFRESH_INTERVAL_MS);
  }

  #hasRecoverableWork(): boolean {
    const hasActiveRuns =
      this.ctx.storage.sql
        .exec<{ run_id: string }>("SELECT run_id FROM d7_cloud_do_active_pi_runs LIMIT 1")
        .toArray().length > 0;
    if (hasActiveRuns) return true;
    return (
      this.ctx.storage.sql
        .exec<{ question_id: string }>(
          "SELECT question_id FROM d7_cloud_do_user_questions WHERE status = 'answered' AND delivered = 0 LIMIT 1",
        )
        .toArray().length > 0
    );
  }

  async #syncNextAlarm(options?: { readonly preserveRecovery?: boolean }): Promise<void> {
    if (!this.#machine) {
      if (typeof this.ctx.storage.deleteAlarm === "function") {
        await this.ctx.storage.deleteAlarm();
      }
      return;
    }
    if (this.#hasRecoverableWork()) {
      const now = Date.now();
      const existing = this.ctx.storage.sql
        .exec<{ due_at: number }>(
          "SELECT due_at FROM d7_cloud_do_alarm_sources WHERE source = 'recovery'",
        )
        .toArray()[0];
      if (!existing || existing.due_at <= now) {
        this.ctx.storage.sql.exec(
          "INSERT OR REPLACE INTO d7_cloud_do_alarm_sources (source, due_at) VALUES ('recovery', ?)",
          now + 10_000,
        );
      }
    } else if (!options?.preserveRecovery) {
      this.ctx.storage.sql.exec("DELETE FROM d7_cloud_do_alarm_sources WHERE source = 'recovery'");
    }
    const scheduledWake = nextCloudScheduledTaskWake(this.#sql);
    if (scheduledWake !== null) {
      this.ctx.storage.sql.exec(
        "INSERT OR REPLACE INTO d7_cloud_do_alarm_sources (source, due_at) VALUES ('scheduled_tasks', ?)",
        Math.floor(scheduledWake),
      );
    } else {
      this.ctx.storage.sql.exec(
        "DELETE FROM d7_cloud_do_alarm_sources WHERE source = 'scheduled_tasks'",
      );
    }
    const row = this.ctx.storage.sql
      .exec<{ next_due: number | null }>(
        "SELECT MIN(due_at) AS next_due FROM d7_cloud_do_alarm_sources",
      )
      .toArray()[0];
    const nextDue = row?.next_due;
    if (typeof nextDue === "number" && Number.isFinite(nextDue)) {
      await this.ctx.storage.setAlarm(nextDue);
    } else if (typeof this.ctx.storage.deleteAlarm === "function") {
      await this.ctx.storage.deleteAlarm();
    }
  }

  #readThreadRows(where: string, threadId: string): ThreadRow[] {
    try {
      return this.#sql
        .exec(
          `SELECT thread_id, project_id, json_extract(payload_json, '$.branch') AS branch,
             json_extract(payload_json, '$.worktreePath') AS worktree_path,
             json_extract(payload_json, '$.deletedAt') AS deleted_at
           FROM orchestration_v2_projection_threads WHERE ${where}`,
          threadId,
        )
        .toArray()
        .map((row) => ({
          threadId: String(row.thread_id),
          projectId: String(row.project_id),
          branch: row.branch ? String(row.branch).trim() || null : null,
          worktreePath: row.worktree_path ? String(row.worktree_path) : null,
          deletedAt: row.deleted_at ? Date.parse(String(row.deleted_at)) : null,
        }));
    } catch {
      return []; // The tables of the server come with its runtime.
    }
  }

  /** Null if there is no such thread, also because it was deleted. */
  #readThreadRow(threadId: string): ThreadRow | null {
    return this.#readThreadRows("thread_id = ?", threadId).find(isLiveThread) ?? null;
  }

  /** The thread that a worktree was made for, and those that joined it. Also if they were deleted. */
  #readWorktreeThreads(owner: string): ThreadRow[] {
    return this.#readThreadRows("thread_id = ? OR worktree_path IS NOT NULL", owner).filter(
      ({ threadId, worktreePath }) =>
        threadId === owner || (worktreePath !== null && worktreeOwner(worktreePath) === owner),
    );
  }

  /** Where the thread's commands run. */
  #workspaceRootOf(threadId: string): string {
    const thread = this.#readThreadRow(threadId);
    if (thread?.worktreePath) return thread.worktreePath;
    const project =
      thread &&
      this.#sql
        .exec(
          "SELECT workspace_root FROM projection_projects WHERE project_id = ?",
          thread.projectId,
        )
        .toArray()[0];
    return project ? String(project.workspace_root) : CLOUD_WORKSPACE_BASE_DIR;
  }

  /** Null if its project, or every thread in the worktree, was deleted. */
  #worktreeOf(
    owner: string,
  ): { readonly repo: CloudProjectRepoRow; readonly branch: string | null } | null {
    const thread =
      this.#readThreadRow(owner) ?? this.#readWorktreeThreads(owner).find(isLiveThread);
    const repo = thread && readCloudProjectRepoByProjectId(this.#sql, thread.projectId);
    return repo ? { repo, branch: thread.branch } : null;
  }

  /** Whether the last thread of the worktree was deleted long ago. */
  #isWorktreeAbandoned(owner: string): boolean {
    const wasDeleted = ({ deletedAt }: ThreadRow) =>
      deletedAt !== null && deletedAt < Date.now() - DELETED_WORKTREE_RETENTION_MS;
    const thread = this.#readThreadRows("thread_id = ?", owner)[0];
    return (
      thread !== undefined &&
      wasDeleted(thread) &&
      this.#readWorktreeThreads(owner).every(wasDeleted)
    );
  }

  #getWorkstreamOrgId(threadId: string): string | null {
    const pinned = this.ctx.storage.sql
      .exec<{ org_id: string }>(
        "SELECT org_id FROM d7_cloud_do_coordinator_orgs WHERE thread_id = ? LIMIT 1",
        threadId,
      )
      .toArray()[0]?.org_id;
    if (pinned) return pinned;
    return (
      this.ctx.storage.sql
        .exec<{ org_id: string }>(
          "SELECT org_id FROM d7_cloud_do_workstream_threads WHERE thread_id = ? LIMIT 1",
          threadId,
        )
        .toArray()[0]?.org_id ?? null
    );
  }

  #scheduledTaskRpcDeps(machine: CloudMachineRow): CloudScheduledTaskRpcDeps {
    return {
      sql: this.#sql,
      getRpcContext: () => this.#makeRpcContext(machine),
      defaultProjectId: "cloud-do-workspace",
      getDefaultModelSelection: () => this.#defaultModelSelection(),
      hasVm: () => this.#hasVm(),
      scheduleAlarm: (atMs) => this.#setAlarmSource("scheduled_tasks", atMs),
      onScheduledTasksChanged: () => this.#broadcastScheduledTasks(),
    };
  }

  #makeCredentialCommitGuard(
    expectedEpoch: number,
    expectedEnrollmentId: string | null,
    flow?: { readonly cancelled: boolean },
  ): () => boolean {
    return () =>
      this.#enrollmentEpoch === expectedEpoch &&
      this.#machine !== undefined &&
      this.#readMeta("enrollment_id") === expectedEnrollmentId &&
      (!flow || (!flow.cancelled && this.#activeAuthFlow === flow));
  }

  #defaultModelSelection(): { readonly instanceId: string; readonly model: string } {
    const parsed = parseCloudPiModelSlug(undefined, {
      env: this.env,
      hasCodexOAuth: readCodexAccountLabel(this.#sql) !== null,
    });
    return { instanceId: CLOUD_PI_PROVIDER_INSTANCE_ID, model: parsed.slug };
  }

  #listContractScheduledTasks(): Array<Record<string, unknown>> {
    const defaultModelSelection = this.#defaultModelSelection();
    return listCloudScheduledTasks(this.#sql).map((row) =>
      toContractScheduledTask(row, {
        defaultProjectId: "cloud-do-workspace",
        defaultModelSelection,
      }),
    );
  }

  #broadcastScheduledTasks(): void {
    this.#wsHub.broadcastScheduledTasks(this.#listContractScheduledTasks());
  }

  get #machine(): CloudMachineRow | undefined {
    const rows = this.ctx.storage.sql
      .exec("SELECT owner, environment_id, label FROM d7_cloud_machine WHERE id = 1")
      .toArray() as unknown as CloudMachineRow[];
    return rows[0];
  }

  #ensureServerRuntime(): ReturnType<typeof makeDoServerCoreRuntime> {
    if (!this.#serverRuntime) {
      this.#serverRuntime = makeDoServerCoreRuntime({
        sql: this.#sql,
        transactionSync: (fn) => this.ctx.storage.transactionSync(fn),
      });
    }
    return this.#serverRuntime;
  }

  #makeWorkspaces(): CloudThreadWorkspaces | null {
    if (!this.env.LINUX_VM_DO) return null;
    return new CloudThreadWorkspaces({
      sql: this.#sql,
      env: this.env,
      machines: this.env.LINUX_VM_DO,
      rootName: this.#readMeta("root_machine") ?? this.ctx.id.toString(),
      owner: () => {
        const owner = this.#machine?.owner;
        if (!owner) throw new Error("The machine was unlinked.");
        return owner;
      },
      exec: (machine) => this.#linuxVmExec(machine),
      worktreeOf: (threadId) => this.#worktreeOf(threadId),
      isAbandoned: (threadId) => this.#isWorktreeAbandoned(threadId),
      background: (work) => this.ctx.waitUntil(work),
    });
  }

  /** Runs commands in the guest, whose git may read this machine's projects on GitHub. */
  #linuxVmExec(
    stub: LinuxVmDoStub,
    turn?: { readonly workspaceRoot: string; readonly piRunId: string },
  ): DoAgentToolExec {
    const expectedEpoch = this.#enrollmentEpoch;
    const githubToken = async (repository: string) => {
      const owner = this.#machine?.owner;
      return owner ? readProjectGitHubToken(this.env, owner, this.#sql, repository) : null;
    };
    return {
      exec: async (cmd, args, opts) => {
        // A command after either would start a new guest, which nobody would ever remove.
        if (this.#enrollmentEpoch !== expectedEpoch) throw new Error("The machine was unlinked.");
        if (turn && !this.#workspaces?.has(turn.workspaceRoot)) {
          throw new Error("The thread was deleted.");
        }
        return stub.exec(cmd, args, {
          githubToken,
          ...opts,
          ...(turn ? { piRunId: turn.piRunId } : {}),
        });
      },
    };
  }

  #hasVm(): boolean {
    return this.#workspaces !== null;
  }

  #requireWorkspaces(): CloudThreadWorkspaces {
    if (!this.#workspaces) throw new Error("No Linux guest is attached to this cloud environment.");
    return this.#workspaces;
  }

  /** The root machine, for what belongs to no thread. */
  async #getVm(): Promise<DoAgentToolExec> {
    return this.#linuxVmExec(this.#requireWorkspaces().root);
  }

  #consumeDpopJti(thumbprint: string, jti: string): boolean {
    const now = Date.now();
    const key = `${thumbprint}:${jti}`;
    return this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("DELETE FROM d7_cloud_do_dpop_jti WHERE expires_at <= ?", now);
      const inserted = this.ctx.storage.sql
        .exec(
          "INSERT OR IGNORE INTO d7_cloud_do_dpop_jti (jti_key, expires_at) VALUES (?, ?) RETURNING jti_key",
          key,
          now + DPOP_JTI_TTL_MS,
        )
        .toArray();
      return inserted.length > 0;
    });
  }

  async #authenticateApiRequest(
    request: Request,
    machine: CloudMachineRow,
  ): Promise<AccessTokenPayload | null> {
    const authHeader = request.headers.get("Authorization") ?? "";
    if (!authHeader.startsWith("DPoP ")) return null;
    const rawToken = authHeader.slice("DPoP ".length).trim();
    if (!rawToken) return null;

    const payload = await decryptJson<AccessTokenPayload>(
      this.env.SESSION_SECRET,
      "d7-cloud-do-access",
      rawToken,
    );
    if (!payload || payload.expiresAt <= Date.now()) return null;
    if (payload.owner !== machine.owner || payload.environmentId !== machine.environment_id) {
      return null;
    }

    const proof = verifyRequestDpop(request, {
      expectedThumbprint: payload.thumbprint,
      expectedAccessToken: rawToken,
    });
    if (!proof.ok) return null;
    if (!this.#consumeDpopJti(proof.thumbprint, proof.jti)) return null;
    return payload;
  }

  #readMeta(key: string): string | null {
    const rows = this.ctx.storage.sql
      .exec<{ value: string }>("SELECT value FROM d7_cloud_do_meta WHERE key = ?", key)
      .toArray();
    return rows[0]?.value ?? null;
  }

  #writeMeta(key: string, value: string): void {
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO d7_cloud_do_meta (key, value) VALUES (?, ?)",
      key,
      value,
    );
  }

  async #resolveMachineId(owner: string): Promise<string> {
    const stored = this.#readMeta("machine_id");
    if (stored) return stored;
    const derived = await defaultCloudMachineId(owner);
    this.#writeMeta("machine_id", derived);
    return derived;
  }

  enroll(
    owner: string,
    label = "Dockyard Cloud",
    environmentId?: string,
    machineId?: string,
  ): boolean {
    return this.ctx.storage.transactionSync(() => {
      if (this.#machine) return false;
      this.#enrollmentEpoch += 1;
      const envId = environmentId ?? `cloud-do-${crypto.randomUUID().slice(0, 12)}`;
      this.ctx.storage.sql.exec(
        "INSERT INTO d7_cloud_machine (id, owner, environment_id, label) VALUES (1, ?, ?, ?)",
        owner,
        envId,
        label,
      );
      this.#writeMeta("enrollment_id", randomToken());
      if (machineId) {
        this.#writeMeta("machine_id", machineId);
      }
      return true;
    });
  }

  describe(owner: string) {
    const machine = this.#machine;
    return machine?.owner === owner
      ? {
          environmentId: machine.environment_id,
          label: machine.label,
          online: true,
          lastSeenAt: new Date().toISOString(),
          protocol: DOCKYARD_PROTOCOL_VERSION,
          statusSeq: 1,
          peerAccess: "off" as const,
        }
      : null;
  }

  linkedOwner(environmentId: string): string | null {
    const machine = this.#machine;
    if (!machine) return null;
    return machine.environment_id === environmentId ? machine.owner : null;
  }

  linked(environmentId: string): boolean {
    return Boolean(this.linkedOwner(environmentId));
  }

  async history(owner: string, name: string): Promise<ArrayBuffer | null> {
    const machine = this.#machine;
    if (!machine || machine.owner !== owner) return null;
    const runtime = this.#ensureServerRuntime();
    if (name === "shell") {
      const result = await runtime.runPromise(
        Effect.gen(function* () {
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const projectStore = yield* ProjectStore.ProjectStoreV2;
          const shell = yield* projections.getShellSnapshot();
          const projects = yield* projectStore.listShells();
          return { ...shell, projects };
        }),
      );
      const projects = result.projects.map((project) => {
        const identity = this.#getProjectRepositoryIdentity(
          String(project.id),
          project.workspaceRoot,
        );
        return identity ? { ...project, repositoryIdentity: identity } : project;
      });
      const bytes = new TextEncoder().encode(
        JSON.stringify(encodeShellSnapshotJson({ ...result, projects })),
      );
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    }
    if (name.startsWith("thread:")) {
      const rawId = name.slice("thread:".length).trim();
      if (!rawId) return null;
      const result = await runtime.runPromise(
        Effect.gen(function* () {
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const eventStore = yield* EventStore.EventStoreV2;
          const projection = yield* projections.getThreadProjection(ThreadId.make(rawId));
          const seq = yield* eventStore.latestSequence();
          return { projection, seq };
        }),
      );
      if (!result.projection) return null;
      const bytes = new TextEncoder().encode(
        JSON.stringify({
          snapshotSequence: result.seq,
          projection: encodeThreadProjectionJson(result.projection),
        }),
      );
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    }
    return null;
  }

  async locate(
    owner: string,
    target: string | { readonly environmentId?: string | undefined; readonly threadId: string },
  ): Promise<string | null> {
    const machine = this.#machine;
    if (!machine || machine.owner !== owner) return null;
    if (typeof target !== "string") {
      if (target.environmentId !== undefined && target.environmentId !== machine.environment_id) {
        return null;
      }
      if (target.environmentId === machine.environment_id) {
        return machine.environment_id;
      }
    }
    const threadId = typeof target === "string" ? target : target.threadId;
    const runtime = this.#ensureServerRuntime();
    const projection = await runtime.runPromise(
      Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        return yield* projections.getThreadProjection(ThreadId.make(threadId));
      }),
    );
    return projection ? machine.environment_id : null;
  }

  /** The organizations with this thread in a workstream. */
  #workstreamOrgIdsOf(threadId: string): ReadonlyArray<string> {
    return this.ctx.storage.sql
      .exec<{ org_id: string }>(
        `SELECT org_id FROM d7_cloud_do_coordinator_orgs WHERE thread_id = ?
         UNION SELECT org_id FROM d7_cloud_do_workstream_threads WHERE thread_id = ?`,
        threadId,
        threadId,
      )
      .toArray()
      .map(({ org_id }) => org_id);
  }

  #threadShell(threadId: string) {
    return this.#ensureServerRuntime().runPromise(
      Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        return yield* projections.getThreadShell(ThreadId.make(threadId));
      }),
    );
  }

  async #reportThreadToWorkstreamOrgs(
    threadId: ThreadId,
    event?: DoWsRpcThreadLifecycleEvent | "merged",
  ): Promise<void> {
    const machine = this.#machine;
    if (!machine) return;
    let orgIds = this.#workstreamOrgIdsOf(threadId);
    if (orgIds.length === 0) {
      await this.workstreamsChanged(machine.owner).catch(() => {});
      orgIds = this.#workstreamOrgIdsOf(threadId);
    }
    if (orgIds.length === 0) return;
    const news = cloudThreadNews(await this.#threadShell(threadId), event);
    await Promise.allSettled(
      orgIds.map((orgId) => this.#tellThreadNews(machine.owner, orgId, threadId, news)),
    );
    this.#tellThreadFactsSoon([threadId]);
  }

  async #tellThreadNews(
    owner: string,
    orgId: string,
    threadId: string,
    news: WorkstreamThreadNews,
  ): Promise<void> {
    const org = orgStub(this.env, orgId) as unknown as WorkstreamThreadsOrg;
    await org.recordWorkstreamThread(owner, threadId, news, await this.#resolveMachineId(owner));
  }

  /** Call once the organizations have the news of these threads, without which they take no facts. */
  #tellThreadFactsSoon(threadIds: Iterable<string>): void {
    for (const threadId of threadIds) this.#threadFactsDue.add(threadId);
    if (!this.#tellingThreadFacts) this.ctx.waitUntil(this.#tellThreadFacts());
  }

  /** One thread at a time, since each costs a read of its whole conversation. */
  async #tellThreadFacts(): Promise<void> {
    this.#tellingThreadFacts = true;
    try {
      // Also reaches the threads that are added in the meantime.
      for (const threadId of this.#threadFactsDue) {
        this.#threadFactsDue.delete(threadId);
        await this.#tellFactsOfThread(threadId).catch(() => {});
      }
    } finally {
      this.#tellingThreadFacts = false;
    }
  }

  async #tellFactsOfThread(threadId: string): Promise<void> {
    const owner = this.#machine?.owner;
    const thread = owner === undefined ? null : await this.#threadShell(threadId);
    if (owner === undefined || thread === null) return;
    const facts = await this.#ensureServerRuntime().runPromise(readCloudThreadFacts(thread));
    if (facts === null) return;
    await Promise.all(
      this.#workstreamOrgIdsOf(threadId).map(async (orgId) => {
        const org = orgStub(this.env, orgId) as unknown as WorkstreamOverviewsOrg;
        const link = `${orgId} ${threadId}`;
        try {
          await org.recordWorkstreamThreadFacts(owner, [{ threadId, facts }]);
          this.#threadFactsTold.add(link);
        } catch {
          this.#threadFactsTold.delete(link);
        }
      }),
    );
  }

  async workstreamsChanged(owner: string, _machineId?: string): Promise<void> {
    const machine = this.#machine;
    if (!machine || machine.owner !== owner) return;
    const cachedOrgs = await userProfileStub(this.env, owner)
      .listCachedOrgs()
      .catch(() => []);
    if (cachedOrgs.length === 0) return;
    const runtime = this.#ensureServerRuntime();
    const shell = await runtime.runPromise(
      Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        return yield* projections.getShellSnapshot();
      }),
    );
    const threadById = new Map(shell.threads.map((thread) => [String(thread.id), thread]));
    const linkedEntries: Array<{ readonly orgId: string; readonly threadId: string }> = [];
    for (const { orgId } of cachedOrgs) {
      const threads = await orgStub(this.env, orgId)
        .workstreamThreadsOf(owner)
        .catch(() => []);
      for (const entry of threads) {
        const belongsHere =
          entry.environmentId === machine.environment_id ||
          (entry.environmentId === null && threadById.has(entry.threadId));
        if (belongsHere) {
          linkedEntries.push({ orgId, threadId: entry.threadId });
        }
      }
    }
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("DELETE FROM d7_cloud_do_workstream_threads");
      for (const { orgId, threadId } of linkedEntries) {
        this.ctx.storage.sql.exec(
          "INSERT OR REPLACE INTO d7_cloud_do_workstream_threads (org_id, thread_id) VALUES (?, ?)",
          orgId,
          threadId,
        );
      }
    });
    // A thread linked again later starts without facts.
    const links = new Set(linkedEntries.map(({ orgId, threadId }) => `${orgId} ${threadId}`));
    for (const link of this.#threadFactsTold) {
      if (!links.has(link)) this.#threadFactsTold.delete(link);
    }
    const untold = new Set<string>();
    await Promise.allSettled(
      linkedEntries.map(async ({ orgId, threadId }) => {
        const thread = threadById.get(threadId);
        if (!thread) return;
        await this.#tellThreadNews(owner, orgId, threadId, cloudThreadNews(thread));
        if (!this.#threadFactsTold.has(`${orgId} ${threadId}`)) untold.add(threadId);
      }),
    );
    this.#tellThreadFactsSoon(untold);
  }

  async refreshWorkstreamThreads(owner: string): Promise<void> {
    await this.workstreamsChanged(owner);
  }

  async queueWorkstreamNotice(
    owner: string,
    workstreamId: string,
    delivery: Delivery,
  ): Promise<boolean> {
    const machine = this.#machine;
    if (!machine || machine.owner !== owner) return false;
    const threadId = String(delivery.threadId);
    const located = await this.locate(owner, threadId);
    if (!located) return false;

    const rpcCtx = this.#makeRpcContext(machine);
    await dispatchCloudDoCommand(rpcCtx, {
      type: "message.dispatch",
      commandId: `cmd-ws-${delivery.id}`,
      threadId,
      text: delivery.text,
      deliveryId: delivery.id,
    });

    const seqMatch = /:seq:(\d+)$/.exec(delivery.id);
    if (seqMatch?.[1]) {
      const upToSeq = Number.parseInt(seqMatch[1], 10);
      if (Number.isFinite(upToSeq)) {
        await Promise.allSettled(
          this.#workstreamOrgIdsOf(threadId).map((org_id) => {
            const org = orgStub(this.env, org_id) as unknown as {
              acknowledgeCoordinatorEvents?: (
                wsId: string,
                thrId: string,
                seq: number,
              ) => Promise<void>;
            };
            return typeof org.acknowledgeCoordinatorEvents === "function"
              ? org.acknowledgeCoordinatorEvents(workstreamId, threadId, upToSeq)
              : Promise.resolve();
          }),
        );
      }
    }
    return true;
  }

  recallWorkstreamNotice(_owner: string, _threadId: string, _workstream: string): void {
    // CloudMachineDO dispatches deliveries immediately inside the DO with no buffered queue.
  }

  /** Receives a cross-cloud `t3_thread_ask` with return routing metadata so `t3_thread_answer` replies back. */
  async receiveThreadQuestion(input: {
    readonly owner: string;
    readonly questionId: string;
    readonly fromMachineId: string;
    readonly fromEnvironmentId: string;
    readonly fromThreadId: string;
    readonly toThreadId: string;
    readonly question: string;
  }): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }> {
    const machine = this.#machine;
    if (!machine || machine.owner !== input.owner) {
      return { ok: false, error: "Cloud environment not found or unauthorized." };
    }
    const located = await this.locate(input.owner, input.toThreadId);
    if (!located) {
      return { ok: false, error: `Thread ${input.toThreadId} not found on cloud environment.` };
    }
    const now = Date.now();
    this.ctx.storage.sql.exec(
      `INSERT OR REPLACE INTO d7_cloud_do_thread_questions
       (question_id, from_machine_id, from_environment_id, from_thread_id, to_thread_id, to_environment_id, question, status, answer, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, ?)`,
      input.questionId,
      input.fromMachineId,
      input.fromEnvironmentId,
      input.fromThreadId,
      input.toThreadId,
      machine.environment_id,
      input.question,
      now,
      now,
    );
    const rpcCtx = this.#makeRpcContext(machine);
    const promptText = `[Question ${input.questionId} from thread ${input.fromThreadId} on ${input.fromEnvironmentId}]\n${input.question}\n\nReply using \`t3_thread_answer\` with questionId "${input.questionId}".`;
    await dispatchCloudDoCommand(rpcCtx, {
      type: "message.dispatch",
      commandId: `cmd-ask-in-${input.questionId}`,
      threadId: input.toThreadId,
      text: promptText,
    });
    return { ok: true };
  }

  /** Delivers a cross-cloud `t3_thread_answer` back to the originating thread. */
  async deliverThreadAnswer(input: {
    readonly owner: string;
    readonly questionId: string;
    readonly fromThreadId: string;
    readonly toThreadId: string;
    readonly status: "answered" | "dismissed";
    readonly answer: string;
  }): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }> {
    const machine = this.#machine;
    if (!machine || machine.owner !== input.owner) {
      return { ok: false, error: "Cloud environment not found or unauthorized." };
    }
    this.ctx.storage.sql.exec(
      "UPDATE d7_cloud_do_thread_questions SET status = ?, answer = ?, updated_at = ? WHERE question_id = ?",
      input.status,
      input.answer,
      Date.now(),
      input.questionId,
    );
    const rpcCtx = this.#makeRpcContext(machine);
    await dispatchCloudDoCommand(rpcCtx, {
      type: "message.dispatch",
      commandId: `cmd-ans-in-${input.questionId}`,
      threadId: input.fromThreadId,
      text: `[Answer to ${input.questionId} from ${input.toThreadId} (${input.status})]\n${input.answer}`,
    });
    return { ok: true };
  }

  async retireWorkstreamCoordinator(
    owner: string,
    threadId: string,
    _workstreamId: string,
  ): Promise<void> {
    const machine = this.#machine;
    if (!machine || machine.owner !== owner) return;
    const rpcCtx = this.#makeRpcContext(machine);
    await dispatchCloudDoCommand(rpcCtx, {
      type: "thread.persistent-identity.set",
      commandId: `cmd-retire-id-${crypto.randomUUID().slice(0, 12)}`,
      threadId,
      persistentIdentity: null,
    }).catch(() => {});
    await dispatchCloudDoCommand(rpcCtx, {
      type: "thread.settle",
      commandId: `cmd-retire-settle-${crypto.randomUUID().slice(0, 12)}`,
      threadId,
    }).catch(() => {});
  }

  async settleWorkstreamThread(
    owner: string,
    threadId: string,
    _workstreamId: string,
    options?: { readonly requestedAt?: string },
  ): Promise<{ readonly queued: boolean; readonly reason?: string }> {
    const machine = this.#machine;
    if (!machine || machine.owner !== owner) {
      return { queued: false, reason: "owner_mismatch" };
    }
    try {
      const runtime = this.#ensureServerRuntime();
      const shell = await runtime.runPromise(
        Effect.gen(function* () {
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          return yield* projections.getThreadShell(ThreadId.make(threadId));
        }),
      );
      if (
        !shell ||
        shell.deletedAt !== null ||
        shell.archivedAt !== null ||
        shell.settledAt !== null
      ) {
        return { queued: true };
      }
      if (shell.activeRunId !== null) {
        return { queued: false, reason: "thread_working" };
      }
      const requestedAtMs =
        options?.requestedAt !== undefined ? Date.parse(options.requestedAt) : Number.NaN;
      if (Number.isFinite(requestedAtMs)) {
        const latestActivityMs = Math.max(
          shell.latestRunRequestedAt?.epochMilliseconds ?? 0,
          shell.latestRunStartedAt?.epochMilliseconds ?? 0,
          shell.latestRunCompletedAt?.epochMilliseconds ?? 0,
          shell.latestUserMessageAt?.epochMilliseconds ?? 0,
          shell.unsettledAt?.epochMilliseconds ?? 0,
        );
        if (latestActivityMs > requestedAtMs) {
          return { queued: false, reason: "thread_resumed" };
        }
      }
      const rpcCtx = this.#makeRpcContext(machine);
      await dispatchCloudDoCommand(rpcCtx, {
        type: "thread.settle",
        commandId: `cmd-close-ws-settle-${crypto.randomUUID().slice(0, 12)}`,
        threadId,
      });
      return { queued: true };
    } catch {
      return { queued: false, reason: "dispatch_failed" };
    }
  }

  async startWorkstreamCoordinator(
    owner: string,
    input: {
      readonly threadId: string;
      readonly workstreamId: string;
      readonly orgId?: string;
      readonly title: string;
      readonly goal: string;
      readonly projectRepos: ReadonlyArray<string>;
      readonly avatarSeed: string;
      readonly prompt: string;
      readonly modelSelection?: { readonly instanceId: string; readonly model: string };
    },
  ): Promise<
    { readonly started: true; readonly environmentId: string | null } | { readonly started: false }
  > {
    const machine = this.#machine;
    if (!machine || machine.owner !== owner) return { started: false };
    try {
      const rpcCtx = this.#makeRpcContext(machine);
      const projectId = await ensureCloudWorkspaceProject(rpcCtx);
      const defaultModel = parseCloudPiModelSlug(input.modelSelection?.model, {
        env: this.env,
        hasCodexOAuth: readCodexAccountLabel(this.#sql) !== null,
      });
      const modelSelection = {
        instanceId: input.modelSelection?.instanceId || String(CLOUD_PI_PROVIDER_INSTANCE_ID),
        model: defaultModel.slug,
      };
      await dispatchCloudDoCommand(rpcCtx, {
        type: "thread.create",
        commandId: `cmd-coord-create-${crypto.randomUUID().slice(0, 12)}`,
        threadId: input.threadId,
        projectId,
        title: input.title,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      await dispatchCloudDoCommand(rpcCtx, {
        type: "thread.persistent-identity.set",
        commandId: `cmd-coord-id-${crypto.randomUUID().slice(0, 12)}`,
        threadId: input.threadId,
        persistentIdentity: {
          name: TrimmedNonEmptyString.make(input.title),
          description: TrimmedNonEmptyString.make(
            input.goal.trim() || `Coordinates workstream ${input.workstreamId}.`,
          ),
          avatarSeed: TrimmedNonEmptyString.make(input.avatarSeed),
        },
      });
      await this.workstreamsChanged(owner).catch(() => {});
      const cachedOrgs = await userProfileStub(this.env, owner)
        .listCachedOrgs()
        .catch(() => []);
      let pinnedOrgId = input.orgId?.trim() || this.#getWorkstreamOrgId(input.threadId);
      if (!pinnedOrgId) {
        for (const { orgId } of cachedOrgs) {
          const exists = await orgStub(this.env, orgId)
            .getWorkstream(input.workstreamId, {
              userId: owner,
              userLogin: owner,
              canWrite: false,
            })
            .catch(() => null);
          if (exists) {
            pinnedOrgId = orgId;
            break;
          }
        }
      }
      if (pinnedOrgId) {
        this.ctx.storage.sql.exec(
          "INSERT OR REPLACE INTO d7_cloud_do_coordinator_orgs (thread_id, org_id, workstream_id) VALUES (?, ?, ?)",
          input.threadId,
          pinnedOrgId,
          input.workstreamId,
        );
      }
      await dispatchCloudDoCommand(rpcCtx, {
        type: "message.dispatch",
        commandId: `cmd-coord-msg-${crypto.randomUUID().slice(0, 12)}`,
        threadId: input.threadId,
        text: input.prompt,
        modelSelection,
      });
      const ackOrgs = pinnedOrgId ? [{ orgId: pinnedOrgId }] : cachedOrgs;
      await Promise.allSettled(
        ackOrgs.map(({ orgId }) => {
          const org = orgStub(this.env, orgId) as unknown as {
            handleCoordinatorStartAccepted?: (wsId: string, thrId: string) => Promise<void>;
          };
          return typeof org.handleCoordinatorStartAccepted === "function"
            ? org.handleCoordinatorStartAccepted(input.workstreamId, input.threadId)
            : Promise.resolve();
        }),
      );
      return { started: true, environmentId: machine.environment_id };
    } catch {
      return { started: false };
    }
  }

  /**
   * Mints a single-use DPoP-bound bootstrap credential for `POST /v1/environments/:id/connect`,
   * matching `MachineDO.issueCredential(owner, thumbprint)`.
   */
  async issueCredential(owner: string, thumbprint: string) {
    const machine = this.#machine;
    if (!machine || machine.owner !== owner || !thumbprint) return null;
    const now = Date.now();
    const expiresAt = now + BOOTSTRAP_TTL_MS;
    const nonce = randomToken();
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("DELETE FROM d7_cloud_do_bootstrap WHERE expires_at <= ?", now);
      this.ctx.storage.sql.exec(
        "INSERT INTO d7_cloud_do_bootstrap (nonce, expires_at) VALUES (?, ?)",
        nonce,
        expiresAt,
      );
    });
    const credential = await encryptJson(this.env.SESSION_SECRET, "d7-cloud-do-bootstrap", {
      nonce,
      owner,
      environmentId: machine.environment_id,
      thumbprint,
      expiresAt,
    } satisfies BootstrapCredentialPayload);
    return {
      status: 200,
      credential,
      expiresAt: new Date(expiresAt).toISOString(),
    };
  }

  async revoke(owner: string): Promise<void> {
    const machine = this.#machine;
    if (!machine || machine.owner !== owner) return;
    const machineId = await this.#resolveMachineId(owner);

    // Signal offline to all orgs before removing enrollment so coordinator leases release cleanly.
    const profileStub = this.env.USER_PROFILE_DO
      ? (userProfileStub(this.env, owner) as {
          listCachedOrgs?: () => Promise<ReadonlyArray<{ readonly orgId: string }>>;
        })
      : null;
    const cachedOrgs =
      typeof profileStub?.listCachedOrgs === "function"
        ? await profileStub.listCachedOrgs().catch(() => [])
        : [];
    if (this.env.ORG_DO) {
      await Promise.allSettled(
        cachedOrgs.map(({ orgId }) => {
          const org = orgStub(this.env, orgId) as {
            handleMachineConnectivityChanged?: (
              owner: string,
              machineId: string,
              online: boolean,
            ) => Promise<void>;
          };
          return typeof org.handleMachineConnectivityChanged === "function"
            ? org.handleMachineConnectivityChanged(owner, machineId, false)
            : Promise.resolve();
        }),
      );
    }

    // Fence any in-flight OAuth / refresh writes and quiesce active flows & sockets.
    this.#enrollmentEpoch += 1;
    if (this.#activeAuthFlow) {
      this.#activeAuthFlow.cancelled = true;
      this.#activeAuthFlow = null;
    }
    this.#authState = null;
    this.#pendingUserQuestions.clear();

    for (const controller of this.#turnControllers.values()) controller.abort();
    this.#turnControllers.clear();
    this.#browser.closeAll();
    for (const run of this.#agentLoop.listRuns()) {
      if (run.status === "queued" || run.status === "running") {
        this.#agentLoop.stopRun(run.id);
      }
    }
    this.#runningRunIds.clear();
    this.#projectClones.clear();
    for (const attempt of this.#cloneAttempts.values()) attempt.abort();
    this.#cloneAttempts.clear();
    this.#inFlightCloneTasks.clear();
    this.#lastCloneRequests.clear();

    for (const ws of this.ctx.getWebSockets()) {
      this.#wsHub.removeSocket(ws);
      try {
        ws.close(4003, "Unlinked");
      } catch {
        // Ignore already-closed sockets.
      }
    }

    const oldRuntime = this.#serverRuntime;
    this.#serverRuntime = null;
    if (oldRuntime) {
      await oldRuntime.dispose().catch(() => {});
    }
    await this.#workspaces?.unlink();

    this.ctx.storage.transactionSync(() => {
      const tables = this.ctx.storage.sql
        .exec<{ name: string }>(
          `SELECT name FROM sqlite_master
           WHERE type = 'table'
             AND name NOT LIKE 'sqlite_%'
             AND name NOT LIKE '_cf_%'
             AND name <> '_dockyard_migrations'
             AND name <> 'effect_sql_migrations'
             AND name <> 'd7_cloud_do_thread_machines'`,
        )
        .toArray()
        .map((r) => r.name);
      let remaining = tables;
      for (let pass = 0; pass < 3 && remaining.length > 0; pass++) {
        const failed: Array<string> = [];
        for (const name of remaining) {
          const quoted = `"${name.replaceAll('"', '""')}"`;
          try {
            this.ctx.storage.sql.exec(`DELETE FROM ${quoted}`);
          } catch {
            failed.push(name);
          }
        }
        remaining = failed;
      }
      this.#writeMeta("root_machine", `${this.ctx.id.toString()}/${crypto.randomUUID()}`);
    });
    this.#workspaces = this.#makeWorkspaces();
    if (typeof this.ctx.storage.deleteAlarm === "function") {
      await this.ctx.storage.deleteAlarm();
    }
    await this.#destroyLeftovers();
  }

  /** Of a machine that was unlinked. */
  async #destroyLeftovers(): Promise<void> {
    if (!this.#workspaces || (await this.#workspaces.destroyDeleted())) return;
    await this.ctx.storage.setAlarm(Date.now() + DESTROY_RETRY_MS);
  }

  #codexAuthMethods(): ReadonlyArray<ProviderAuthMethod> {
    const label = readCodexAccountLabel(this.#sql);
    return [
      {
        id: "openai-codex-device",
        name: "OpenAI Codex (Device code)",
        description: "Sign in with ChatGPT Plus/Pro using a one-time code at auth.openai.com.",
        type: "agent",
        ...(label ? { accountEmail: label } : {}),
      },
      {
        id: "openai-codex-browser",
        name: "OpenAI Codex (Browser OAuth)",
        description: "Sign in in your browser and paste the localhost:1455 callback URL.",
        type: "agent",
        ...(label ? { accountEmail: label } : {}),
      },
    ];
  }

  #idleAuthState(instanceId = String(CLOUD_PI_PROVIDER_INSTANCE_ID)): ProviderAuthState {
    return {
      instanceId: ProviderInstanceId.make(instanceId),
      phase: "idle",
      flowId: null,
      authorizationUrl: null,
      expiresAt: null,
      message: null,
      methods: this.#codexAuthMethods(),
      interaction: null,
      credentialOwner: "t3",
    };
  }

  #publishAuthState(state: ProviderAuthState): ProviderAuthState {
    this.#authState = state;
    this.#wsHub.broadcastProviderAuth(String(state.instanceId), state);
    return state;
  }

  #broadcastUpdatedServerConfig(): void {
    const machine = this.#machine;
    if (!machine) return;
    const cfg = makeCloudDoServerConfig(machine.environment_id, machine.label, {
      providers: [
        buildCloudPiServerProvider(this.env, {
          sql: this.#sql,
          hasVm: this.#hasVm(),
        }),
      ],
      settings: buildCloudPiServerSettings(),
    });
    this.#wsHub.broadcastServerConfig(cfg);
  }

  #providerAuthHandler(): DoWsRpcProviderAuthHandler {
    const encryptionSecret = this.env.CREDENTIAL_ENCRYPTION_KEY || this.env.SESSION_SECRET;
    return {
      getState: (instanceId) =>
        this.#authState && String(this.#authState.instanceId) === instanceId
          ? { ...this.#authState, methods: this.#codexAuthMethods() }
          : this.#idleAuthState(instanceId),

      start: async ({ instanceId, methodId }) => {
        if (this.#activeAuthFlow) {
          this.#activeAuthFlow.cancelled = true;
          this.#activeAuthFlow = null;
        }
        const flowId = `codex-oauth-${crypto.randomUUID().slice(0, 12)}`;
        const useBrowser = methodId === "openai-codex-browser";

        try {
          if (useBrowser) {
            const pkce = await createCodexPkceFlow();
            const expiresAt = new Date(Date.now() + 10 * 60_000).toISOString() as IsoDateTime;
            this.#activeAuthFlow = {
              flowId,
              method: "browser",
              verifier: pkce.verifier,
              state: pkce.state,
              cancelled: false,
            };
            return this.#publishAuthState({
              instanceId: ProviderInstanceId.make(instanceId),
              phase: "waiting",
              flowId,
              authorizationUrl: pkce.url,
              expiresAt,
              message:
                "Finish signing in with ChatGPT, then paste the localhost:1455 redirect URL.",
              methods: this.#codexAuthMethods(),
              interaction: {
                type: "browser",
                id: `${flowId}:browser`,
                url: pkce.url,
                requiresConsent: false,
                acceptsCallback: true,
                callbackKind: "url",
              },
              credentialOwner: "t3",
            });
          }

          // Default: OpenAI Codex Device Code flow (zero localhost callback required).
          const device = await startCodexDeviceAuth();
          const deadlineMs = Date.now() + 15 * 60_000;
          const expiresAt = new Date(deadlineMs).toISOString() as IsoDateTime;
          const flow = {
            flowId,
            method: "device" as const,
            cancelled: false,
          };
          this.#activeAuthFlow = flow;
          const waiting = this.#publishAuthState({
            instanceId: ProviderInstanceId.make(instanceId),
            phase: "waiting",
            flowId,
            authorizationUrl: device.verificationUrl,
            expiresAt,
            message: `Enter code ${device.userCode} at ${device.verificationUrl}`,
            methods: this.#codexAuthMethods(),
            interaction: {
              type: "deviceCode",
              id: `${flowId}:device`,
              url: device.verificationUrl,
              userCode: device.userCode,
            },
            credentialOwner: "t3",
          });

          const pollEpoch = this.#enrollmentEpoch;
          const pollEnrollmentId = this.#readMeta("enrollment_id");
          const shouldCommitPoll = this.#makeCredentialCommitGuard(
            pollEpoch,
            pollEnrollmentId,
            flow,
          );
          const pollLoop = (async () => {
            let intervalMs = device.intervalSeconds * 1000;
            while (!flow.cancelled && Date.now() < deadlineMs) {
              await new Promise((resolve) => setTimeout(resolve, intervalMs));
              if (!shouldCommitPoll()) return;
              try {
                const res = await pollCodexDeviceAuthOnce({
                  deviceAuthId: device.deviceAuthId,
                  userCode: device.userCode,
                });
                if (!shouldCommitPoll()) return;
                if (res.status === "pending") continue;
                if (res.status === "slow_down") {
                  intervalMs = Math.min(intervalMs + 5_000, 30_000);
                  continue;
                }
                if (res.status === "failed") {
                  this.#activeAuthFlow = null;
                  this.#publishAuthState({
                    instanceId: ProviderInstanceId.make(instanceId),
                    phase: "failed",
                    flowId,
                    authorizationUrl: null,
                    expiresAt: null,
                    message: res.message,
                    methods: this.#codexAuthMethods(),
                    interaction: null,
                    credentialOwner: "t3",
                  });
                  return;
                }
                const saved = await saveCodexOAuthCredential(
                  this.#sql,
                  encryptionSecret,
                  res.credential,
                  { shouldCommit: shouldCommitPoll },
                );
                if (!saved) return;
                this.#activeAuthFlow = null;
                this.#publishAuthState({
                  instanceId: ProviderInstanceId.make(instanceId),
                  phase: "succeeded",
                  flowId,
                  authorizationUrl: null,
                  expiresAt: null,
                  message: `Signed in as ${res.credential.email ?? res.credential.accountId}`,
                  methods: this.#codexAuthMethods(),
                  interaction: null,
                  credentialOwner: "t3",
                });
                this.#broadcastUpdatedServerConfig();
                return;
              } catch (err) {
                if (flow.cancelled) return;
                this.#activeAuthFlow = null;
                this.#publishAuthState({
                  instanceId: ProviderInstanceId.make(instanceId),
                  phase: "failed",
                  flowId,
                  authorizationUrl: null,
                  expiresAt: null,
                  message: err instanceof Error ? err.message : String(err),
                  methods: this.#codexAuthMethods(),
                  interaction: null,
                  credentialOwner: "t3",
                });
                return;
              }
            }
            if (!flow.cancelled) {
              this.#activeAuthFlow = null;
              this.#publishAuthState({
                instanceId: ProviderInstanceId.make(instanceId),
                phase: "failed",
                flowId,
                authorizationUrl: null,
                expiresAt: null,
                message: "OpenAI Codex device sign-in timed out.",
                methods: this.#codexAuthMethods(),
                interaction: null,
                credentialOwner: "t3",
              });
            }
          })();

          if (typeof this.ctx.waitUntil === "function") {
            this.ctx.waitUntil(pollLoop);
          }
          return waiting;
        } catch (err) {
          return this.#publishAuthState({
            instanceId: ProviderInstanceId.make(instanceId),
            phase: "failed",
            flowId,
            authorizationUrl: null,
            expiresAt: null,
            message: err instanceof Error ? err.message : String(err),
            methods: this.#codexAuthMethods(),
            interaction: null,
            credentialOwner: "t3",
          });
        }
      },

      complete: async ({ instanceId, flowId, callbackUrl }) => {
        const flow = this.#activeAuthFlow;
        if (!flow || flow.flowId !== flowId || flow.method !== "browser" || !flow.verifier) {
          return this.#publishAuthState({
            instanceId: ProviderInstanceId.make(instanceId),
            phase: "failed",
            flowId,
            authorizationUrl: null,
            expiresAt: null,
            message: "Sign-in session expired. Start sign-in again.",
            methods: this.#codexAuthMethods(),
            interaction: null,
            credentialOwner: "t3",
          });
        }
        const parsed = parseCodexCallbackInput(callbackUrl);
        if (parsed.state && flow.state && parsed.state !== flow.state) {
          return this.#publishAuthState({
            instanceId: ProviderInstanceId.make(instanceId),
            phase: "failed",
            flowId,
            authorizationUrl: null,
            expiresAt: null,
            message: "OAuth state mismatch. Start sign-in again.",
            methods: this.#codexAuthMethods(),
            interaction: null,
            credentialOwner: "t3",
          });
        }
        if (!parsed.code) {
          return this.#publishAuthState({
            instanceId: ProviderInstanceId.make(instanceId),
            phase: "failed",
            flowId,
            authorizationUrl: null,
            expiresAt: null,
            message: "No authorization code found in callback URL.",
            methods: this.#codexAuthMethods(),
            interaction: null,
            credentialOwner: "t3",
          });
        }
        const completeEpoch = this.#enrollmentEpoch;
        const completeEnrollmentId = this.#readMeta("enrollment_id");
        const shouldCommitComplete = this.#makeCredentialCommitGuard(
          completeEpoch,
          completeEnrollmentId,
          flow,
        );
        try {
          const cred = await exchangeCodexAuthorizationCode({
            code: parsed.code,
            verifier: flow.verifier,
          });
          const saved = await saveCodexOAuthCredential(this.#sql, encryptionSecret, cred, {
            shouldCommit: shouldCommitComplete,
          });
          if (!saved) {
            return this.#idleAuthState(instanceId);
          }
          this.#activeAuthFlow = null;
          const done = this.#publishAuthState({
            instanceId: ProviderInstanceId.make(instanceId),
            phase: "succeeded",
            flowId,
            authorizationUrl: null,
            expiresAt: null,
            message: `Signed in as ${cred.email ?? cred.accountId}`,
            methods: this.#codexAuthMethods(),
            interaction: null,
            credentialOwner: "t3",
          });
          this.#broadcastUpdatedServerConfig();
          return done;
        } catch (err) {
          this.#activeAuthFlow = null;
          return this.#publishAuthState({
            instanceId: ProviderInstanceId.make(instanceId),
            phase: "failed",
            flowId,
            authorizationUrl: null,
            expiresAt: null,
            message: err instanceof Error ? err.message : String(err),
            methods: this.#codexAuthMethods(),
            interaction: null,
            credentialOwner: "t3",
          });
        }
      },

      cancel: async ({ instanceId, flowId }) => {
        if (this.#activeAuthFlow && (!flowId || this.#activeAuthFlow.flowId === flowId)) {
          this.#activeAuthFlow.cancelled = true;
          this.#activeAuthFlow = null;
        }
        return this.#publishAuthState({
          instanceId: ProviderInstanceId.make(instanceId),
          phase: "cancelled",
          flowId: flowId || null,
          authorizationUrl: null,
          expiresAt: null,
          message: null,
          methods: this.#codexAuthMethods(),
          interaction: null,
          credentialOwner: "t3",
        });
      },

      logout: async ({ instanceId }) => {
        if (this.#activeAuthFlow) {
          this.#activeAuthFlow.cancelled = true;
          this.#activeAuthFlow = null;
        }
        clearCodexOAuthCredential(this.#sql);
        const idle = this.#publishAuthState(this.#idleAuthState(instanceId));
        this.#broadcastUpdatedServerConfig();
        return idle;
      },
    };
  }

  #turnExtensions(
    input: DoWsRpcTurnInput,
    workspaceRoot: string,
    vm: LinuxVmDoStub,
    canMutate: () => boolean,
  ): Extension[] {
    const extensions: Extension[] = [];
    const getActiveThreadId = () => String(input.threadId);
    const activeRunId = String(input.runId);
    const repo = this.#findRepoByCwd(workspaceRoot);
    const branch = this.#readThreadRow(getActiveThreadId())?.branch ?? null;
    const repoContext = repo && buildGithubWorkspaceContext(repo, branch);
    const getVm = async () => this.#linuxVmExec(vm, { workspaceRoot, piRunId: activeRunId });
    let sequence = 0;
    const activeToolIds = new Map<string, string>();
    const onToolStart = (call: { name: string; input: string }) => {
      const id = `${activeRunId}-t${++sequence}`;
      activeToolIds.set(call.input, id);
      void input.onToolExecution?.({ id, name: call.name, input: call.input, status: "running" });
    };
    const onToolEnd = (call: {
      name: string;
      input: string;
      output: string;
      exitCode?: number;
      isError?: boolean;
    }) => {
      const id = activeToolIds.get(call.input) ?? `${activeRunId}-t${++sequence}`;
      activeToolIds.delete(call.input);
      void input.onToolExecution?.({
        id,
        name: call.name,
        input: call.input,
        output: call.output,
        ...(call.exitCode !== undefined ? { exitCode: call.exitCode } : {}),
        status: call.isError ? "failed" : "completed",
      });
    };
    extensions.push(
      createCloudPiLinuxExtension({
        getVm,
        getWorkspaceRoot: () => workspaceRoot,
        getExtraEnv: () => ({
          ...(this.env.HOTBED_URL ? { HOTBED_URL: this.env.HOTBED_URL } : {}),
          ...(this.env.HOTBED_TOKEN ? { HOTBED_TOKEN: this.env.HOTBED_TOKEN } : {}),
        }),
        canMutate,
        onToolStart,
        onToolEnd,
      }),
    );
    extensions.push(
      createCloudPiGithubWorkspaceExtension({
        env: this.env,
        getOwner: () => this.#machine?.owner ?? null,
        getWorkspaceContext: () => repoContext,
        toolPrefix: "github_",
        onToolStart,
        onToolEnd,
      }),
    );
    extensions.push(
      createCloudPiWorkstreamExtension({
        env: this.env,
        getMachineInfo: () => {
          const m = this.#machine;
          if (!m) return null;
          return {
            owner: m.owner,
            environmentId: m.environment_id,
            machineId: this.#readMeta("machine_id") ?? m.environment_id,
          };
        },
        getActiveThreadId,
        getWorkstreamOrgId: (threadId) => this.#getWorkstreamOrgId(threadId),
        canMutate,
        onToolStart,
        onToolEnd,
      }),
    );
    extensions.push(
      createCloudPiThreadExtension({
        env: this.env,
        sql: this.#sql,
        getMachineInfo: () => {
          const m = this.#machine;
          if (!m) return null;
          return {
            owner: m.owner,
            environmentId: m.environment_id,
            label: m.label,
            machineId: this.#readMeta("machine_id") ?? m.environment_id,
          };
        },
        getActiveThreadId,
        getWorkstreamOrgId: (threadId) => this.#getWorkstreamOrgId(threadId),
        canMutate,
        getWorktreePath: (id) => this.#readThreadRow(id)?.worktreePath ?? null,
        getDefaultModelSelection: () => this.#defaultModelSelection(),
        getServerRuntime: () => this.#ensureServerRuntime(),
        getRpcContext: () => {
          const m = this.#machine;
          return m ? this.#makeRpcContext(m) : null;
        },
        scheduleAlarm: (atMs) => this.#setAlarmSource("scheduled_tasks", atMs),
        onScheduledTasksChanged: () => this.#broadcastScheduledTasks(),
        waitForUserInputAnswer: (threadId, requestId) => {
          const existing = this.ctx.storage.sql
            .exec<{ status: string; answers_json: string | null }>(
              "SELECT status, answers_json FROM d7_cloud_do_user_questions WHERE question_id = ?",
              requestId,
            )
            .toArray()[0];
          if (existing?.status === "answered" && existing.answers_json) {
            try {
              return Promise.resolve(JSON.parse(existing.answers_json) as ProviderUserInputAnswers);
            } catch {
              // Fall through to live wait.
            }
          }
          if (!this.#wsHub.hasThreadSubscriber(threadId)) {
            return Promise.resolve(null);
          }

          return new Promise<ProviderUserInputAnswers | null>((resolve) => {
            const timer = setTimeout(() => {
              this.#pendingUserQuestions.delete(requestId);
              resolve(null);
            }, USER_QUESTION_WAIT_MS);
            this.#pendingUserQuestions.set(requestId, {
              runId: activeRunId,
              resolve: (answers) => {
                clearTimeout(timer);
                this.#pendingUserQuestions.delete(requestId);
                resolve(answers);
              },
            });
          });
        },
        ...(typeof this.ctx.waitUntil === "function"
          ? { waitUntil: (promise: Promise<unknown>) => this.ctx.waitUntil(promise) }
          : {}),
        onToolStart,
        onToolEnd,
      }),
    );
    extensions.push(
      createCloudPiForgeExtension({
        env: this.env,
        onPullRequestMerged: () => {
          this.ctx.waitUntil(this.#reportThreadToWorkstreamOrgs(input.threadId, "merged"));
        },
        getOwner: () => this.#machine?.owner ?? null,
        canMutate,
        onToolStart,
        onToolEnd,
      }),
    );
    extensions.push(
      createCloudPiBrowserExtension(
        {
          getBrowserBinding: () => this.env.BROWSER,
          getVm,
          onToolStart,
          onToolEnd,
        },
        this.#browser,
      ),
    );
    return extensions;
  }

  #readPendingTurnRow(runId: string): QueuedTurnRow | null {
    if (!this.#machine) return null;
    const row = this.ctx.storage.sql
      .exec<QueuedTurnRow>("SELECT * FROM d7_cloud_do_active_pi_runs WHERE run_id = ?", runId)
      .toArray()[0];
    return row ?? null;
  }

  #canExecuteTurn(runId: string): boolean {
    const row = this.#readPendingTurnRow(runId);
    return row !== null && row.state !== "cancelling";
  }

  #rowToTurnIntent(row: QueuedTurnRow): CloudDoTurnIntent {
    const defaultSel = this.#defaultModelSelection();
    let parsedSel: CloudDoTurnIntent["modelSelection"] = {
      instanceId: ProviderInstanceId.make(defaultSel.instanceId),
      model: defaultSel.model,
    };
    if (row.model_selection_json) {
      try {
        const raw = JSON.parse(row.model_selection_json) as {
          instanceId?: string;
          model?: string;
          options?: ReadonlyArray<{ readonly id: string; readonly value: string | boolean }>;
        };
        if (raw.model) {
          parsedSel = {
            instanceId: ProviderInstanceId.make(raw.instanceId || defaultSel.instanceId),
            model: raw.model,
            ...(raw.options ? { options: raw.options } : {}),
          };
        }
      } catch {
        // Fall back to default model selection.
      }
    }
    return {
      threadId: ThreadId.make(row.thread_id),
      runId: RunId.make(row.run_id),
      runOrdinal: row.run_ordinal,
      assistantItemOrdinal: row.assistant_item_ordinal,
      userMessageId: MessageId.make(row.user_message_id ?? `msg-usr-${row.run_id}`),
      assistantMessageId: MessageId.make(row.assistant_msg_id ?? `msg-asst-${row.run_id}`),
      assistantItemId: TurnItemId.make(row.assistant_item_id ?? `item-asst-${row.run_id}`),
      text: row.prompt_text,
      modelSelection: parsedSel,
      runtimeMode: row.runtime_mode as RuntimeMode,
      interactionMode: row.interaction_mode as ProviderInteractionMode,
      deliveryId: row.delivery_id,
    };
  }

  /** Drives the oldest pending durable turn for `threadId` so live & recovered turns never overlap. */
  #pumpThreadQueue(threadId: string, machine?: CloudMachineRow): void {
    const activeMachine = machine ?? this.#machine;
    if (!activeMachine) return;
    const head = this.ctx.storage.sql
      .exec<QueuedTurnRow>(
        "SELECT * FROM d7_cloud_do_active_pi_runs WHERE thread_id = ? ORDER BY created_at ASC, rowid ASC LIMIT 1",
        threadId,
      )
      .toArray()[0];
    if (!head || head.state !== "pending") return;
    if (this.#runningRunIds.has(head.run_id)) return;

    this.#runningRunIds.add(head.run_id);
    const intent = this.#rowToTurnIntent(head);
    const rpcCtx = this.#makeRpcContext(activeMachine);
    const expectedEpoch = this.#enrollmentEpoch;
    const work = this.#wsHub
      .enqueueThreadWork(threadId, async () => {
        try {
          if (this.#enrollmentEpoch !== expectedEpoch || !this.#machine) return;
          await executeCloudDoTurn(rpcCtx, intent);
        } catch (err) {
          if (this.#enrollmentEpoch === expectedEpoch && this.#machine) {
            console.error("[CloudMachineDO] Unhandled error in turn queue:", err);
          }
        } finally {
          this.#runningRunIds.delete(head.run_id);
          if (this.#enrollmentEpoch === expectedEpoch && this.#machine) {
            this.#pumpThreadQueue(threadId);
          }
        }
      })
      .catch(() => {});
    this.ctx.waitUntil(work);
  }

  async #runLinuxTurn(input: DoWsRpcTurnInput): Promise<DoWsRpcTurnResult> {
    const trimmed = input.text.trim();
    const canMutate = input.interactionMode !== "plan" && input.runtimeMode !== "approval-required";
    const runIdStr = String(input.runId);
    const expectedEpoch = this.#enrollmentEpoch;
    const workspaces = this.#workspaces;

    const initialRow = this.#readPendingTurnRow(runIdStr);
    if (!initialRow || initialRow.state !== "pending") {
      return { text: "", aborted: true };
    }

    // Explicit `! <cmd>` shortcut runs directly in Linux 7.4 bash when available and mutable.
    if (trimmed.startsWith("!")) {
      if (!canMutate) {
        return {
          text: "Shell commands (`! <cmd>`) are disabled in plan / read-only mode.",
          failed: true,
        };
      }
      if (!workspaces) {
        return {
          text: "Shell commands (`! <cmd>`) are unavailable because no Linux guest is attached to this cloud environment.",
          failed: true,
        };
      }
      const workspaceRoot = this.#workspaceRootOf(input.threadId);
      const vm = this.#linuxVmExec(await workspaces.open(workspaceRoot));
      const rowBeforeExec = this.#readPendingTurnRow(runIdStr);
      if (
        this.#enrollmentEpoch !== expectedEpoch ||
        !rowBeforeExec ||
        rowBeforeExec.state !== "pending"
      ) {
        return { text: "", aborted: true };
      }
      const command = trimmed.replace(/^!\s*/, "");
      const t0 = performance.now();
      const res = await vm.exec("/bin/bash", ["-c", command], {
        cwd: workspaceRoot,
        timeout: SHELL_COMMAND_TIMEOUT_MS,
      });
      const elapsedMs = Math.round(performance.now() - t0);
      const parts: Array<string> = [];
      parts.push(
        `Ran in **Linux 7.4 (\`--mode separate\`, CladeFS DO)** (exit \`${res.exitCode ?? 0}\`, ${elapsedMs} ms):`,
      );
      if (res.stdout) parts.push("```\n" + res.stdout.trimEnd() + "\n```");
      if (res.stderr) parts.push("**stderr:**\n```\n" + res.stderr.trimEnd() + "\n```");
      if (!res.stdout && !res.stderr) parts.push("_(no output)_");
      return { text: parts.join("\n\n") };
    }

    const hasCodexOAuth = readCodexAccountLabel(this.#sql) !== null;
    const target = parseCloudPiModelSlug(input.modelSelection.model, {
      env: this.env,
      hasCodexOAuth,
    });
    const hasCredentialForTarget =
      target.provider === "cloudflare"
        ? Boolean(this.env.AI)
        : target.provider === "openai-codex"
          ? hasCodexOAuth
          : resolveEnvApiKeyForPiProvider(this.env, target.provider) !== undefined;

    if (!hasCredentialForTarget) {
      return {
        text: `Model ${target.slug} requires ${envVarNameForPiProvider(target.provider)} (or Cloudflare Workers AI binding) to run agent turns. Sign in or configure provider credentials first.`,
        failed: true,
      };
    }

    if (!workspaces) return { text: "Cloud chat requires a Linux guest.", failed: true };
    const models = createCloudPiModels(this.env, this.#sql, {
      shouldCommitCredential: this.#makeCredentialCommitGuard(
        expectedEpoch,
        this.#readMeta("enrollment_id"),
      ),
    });
    const model = models.getModel(target.provider, target.id);
    if (!model) return { text: `Unknown Cloud model: ${target.slug}`, failed: true };
    const workspaceRoot = this.#workspaceRootOf(input.threadId);
    const vm = await workspaces.open(workspaceRoot);
    const projection = await this.#ensureServerRuntime().runPromise(
      Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        return yield* projections.getThreadProjection(input.threadId);
      }),
    );
    if (
      this.#enrollmentEpoch !== expectedEpoch ||
      !this.#machine ||
      this.#readPendingTurnRow(runIdStr)?.state !== "pending"
    )
      return { text: "", aborted: true };
    const controller = new AbortController();
    this.#turnControllers.set(runIdStr, controller);
    const active = () =>
      this.#enrollmentEpoch === expectedEpoch &&
      !controller.signal.aborted &&
      this.#readPendingTurnRow(runIdStr)?.state === "linux";
    const assertActive = () => {
      if (!active()) throw new Error("Cloud turn interrupted");
    };
    try {
      this.ctx.storage.sql.exec(
        "UPDATE d7_cloud_do_active_pi_runs SET state='linux' WHERE run_id=? AND state='pending'",
        runIdStr,
      );
      const turn = createPiTurn({
        input,
        sql: this.#sql,
        model,
        models,
        messages: projection?.messages ?? [],
        userId: initialRow.user_message_id,
        extensions: this.#turnExtensions(input, workspaceRoot, vm, () => canMutate && active()),
        signal: controller.signal,
        assertActive,
      });
      const result = await vm.runPi(workspaceRoot, turn);
      if (!active()) return { text: "", aborted: true };
      if (result.exitCode !== 0)
        return {
          text:
            result.stderr ||
            `Linux Pi exited with ${result.signal !== null ? "signal " + result.signal : "status " + result.exitCode}.`,
          failed: true,
        };
      return { text: result.stdout || "(completed)" };
    } catch (error) {
      if (!active()) return { text: "", aborted: true };
      if (isMachineReset(error)) throw error; // The turn goes on in a new one (`#recoverTurns`).
      return { text: error instanceof Error ? error.message : String(error), failed: true };
    } finally {
      controller.abort();
      this.#turnControllers.delete(runIdStr);
    }
  }

  async #recoverTurns(machine: CloudMachineRow): Promise<void> {
    const rows = this.ctx.storage.sql
      .exec<QueuedTurnRow>("SELECT * FROM d7_cloud_do_active_pi_runs ORDER BY created_at, rowid")
      .toArray();
    const blocked = new Set<string>();
    for (const row of rows) {
      if (blocked.has(row.thread_id)) continue;
      blocked.add(row.thread_id);
      if (this.#runningRunIds.has(row.run_id)) continue;
      const cancelled = row.state === "cancelling";
      const uncertain =
        this.#sql
          .exec(
            "SELECT 1 FROM d7_cloud_pi_steps WHERE run_id=? AND result IS NULL LIMIT 1",
            row.run_id,
          )
          .toArray().length > 0;
      if (!uncertain && (row.state === "pending" || row.state === "linux")) {
        this.ctx.storage.sql.exec(
          "UPDATE d7_cloud_do_active_pi_runs SET state='pending' WHERE run_id=?",
          row.run_id,
        );
      } else {
        // An old submission or a tool with an unknown outcome must never be run twice.
        await reconcileCloudDoRunCompletion(this.#makeRpcContext(machine), {
          threadId: ThreadId.make(row.thread_id),
          runId: RunId.make(row.run_id),
          text: cancelled
            ? ""
            : "Cloud execution was interrupted. Check the last action before retrying.",
          status: cancelled ? "interrupted" : "failed",
          ...(row.assistant_msg_id
            ? { assistantMessageId: MessageId.make(row.assistant_msg_id) }
            : {}),
          ...(row.assistant_item_id
            ? { assistantItemId: TurnItemId.make(row.assistant_item_id) }
            : {}),
          assistantItemOrdinal: row.assistant_item_ordinal,
        });
      }
      this.#pumpThreadQueue(row.thread_id, machine);
    }
  }

  async #reconcileUndeliveredUserAnswers(machine: CloudMachineRow): Promise<void> {
    const rows = this.ctx.storage.sql
      .exec<{
        question_id: string;
        thread_id: string;
        answers_json: string | null;
        live_run_id: string | null;
      }>(
        "SELECT question_id, thread_id, answers_json, live_run_id FROM d7_cloud_do_user_questions WHERE status = 'answered' AND delivered = 0 ORDER BY updated_at ASC",
      )
      .toArray();
    if (rows.length === 0) return;
    const rpcCtx = this.#makeRpcContext(machine);
    for (const row of rows) {
      if (row.live_run_id) {
        const liveRunStillActive =
          this.ctx.storage.sql
            .exec<{ run_id: string }>(
              "SELECT run_id FROM d7_cloud_do_active_pi_runs WHERE run_id = ? LIMIT 1",
              row.live_run_id,
            )
            .toArray().length > 0;
        if (liveRunStillActive) {
          // Wait for the live run (or its Pi replay of replay-safe ask_user_question) to settle.
          continue;
        }
      }
      try {
        const answers = row.answers_json
          ? (JSON.parse(row.answers_json) as Record<string, unknown>)
          : {};
        const summary = Object.entries(answers)
          .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(", ") : String(v)}`)
          .join("\n");
        if (summary) {
          await dispatchCloudDoCommand(rpcCtx, {
            type: "message.dispatch",
            commandId: `cmd-req-ans-${row.question_id}`,
            threadId: row.thread_id,
            text: `[Answer to question ${row.question_id}]\n${summary}`,
          });
        }
        this.ctx.storage.sql.exec(
          "UPDATE d7_cloud_do_user_questions SET delivered = 1 WHERE question_id = ?",
          row.question_id,
        );
      } catch {
        // Retry on next recovery alarm tick.
      }
    }
  }

  override async alarm(): Promise<void> {
    const machine = this.#machine;
    if (!machine) return this.#destroyLeftovers();

    this.ctx.storage.sql.exec("DELETE FROM d7_cloud_do_alarm_sources WHERE source = 'agent_loop'");
    await this.#agentLoop.stepNext();

    this.ctx.storage.sql.exec("DELETE FROM d7_cloud_do_alarm_sources WHERE source = 'recovery'");
    await this.#recoverTurns(machine);
    await this.#reconcileUndeliveredUserAnswers(machine);
    await runDueCloudScheduledTasks({
      sql: this.#sql,
      rpcCtx: this.#makeRpcContext(machine),
      onScheduledTasksChanged: () => this.#broadcastScheduledTasks(),
    }).catch(() => null);

    const refreshDue =
      this.ctx.storage.sql
        .exec(
          "DELETE FROM d7_cloud_do_alarm_sources WHERE source = 'projects' AND due_at <= ? RETURNING source",
          Date.now(),
        )
        .toArray().length > 0;
    if (refreshDue) await this.#scheduleProjectRefresh();
    await this.#syncNextAlarm();
    if (refreshDue) {
      await this.#workspaces?.refresh();
      this.#workspaces?.prepareSpare();
    }
  }

  async #notifyDelegatedTaskLifecycle(event: DoWsRpcThreadLifecycleEvent): Promise<void> {
    const nextState = DELEGATED_TASK_STATES[event.status];
    if (nextState === undefined) return;
    const rows = this.ctx.storage.sql
      .exec<{
        task_id: string;
        parent_thread_id: string;
        child_thread_id: string;
        title: string;
        work_state: string;
      }>(
        "SELECT task_id, parent_thread_id, child_thread_id, title, work_state FROM d7_cloud_do_delegated_tasks WHERE child_thread_id = ? AND work_state = 'working'",
        String(event.threadId),
      )
      .toArray();
    const row = rows[0];
    if (!row) return;
    const runtime = this.#ensureServerRuntime();
    const proj = await runtime.runPromise(
      Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        return yield* projections.getThreadProjection(event.threadId);
      }),
    );
    const lastAssistant = [...(proj?.messages ?? [])].reverse().find((m) => m.role === "assistant");
    const summary =
      lastAssistant?.text ?? `(${event.status === "idle" ? "completed" : event.status})`;
    this.ctx.storage.sql.exec(
      "UPDATE d7_cloud_do_delegated_tasks SET work_state = ?, summary = ?, updated_at = ? WHERE task_id = ?",
      nextState,
      summary,
      Date.now(),
      row.task_id,
    );
    const machine = this.#machine;
    if (!machine) return;
    const rpcCtx = this.#makeRpcContext(machine);
    await dispatchCloudDoCommand(rpcCtx, {
      type: "message.dispatch",
      commandId: `cmd-del-done-${crypto.randomUUID().slice(0, 12)}`,
      threadId: row.parent_thread_id,
      text: `[Delegated task ${row.task_id} (${row.title}) finished with state ${nextState}]\n\n${summary.slice(0, 8000)}`,
    }).catch(() => {});
  }

  #broadcastCollabSnapshot(threadId: string, snapshot: unknown): void {
    const payload = JSON.stringify({ type: "cached-snapshot", snapshot });
    for (const ws of this.ctx.getWebSockets(`collab-thread:${threadId}`)) {
      const att: unknown = ws.deserializeAttachment();
      if (!isCollabAttachment(att)) continue;
      try {
        ws.send(payload);
      } catch {
        // Ignore closed collaborator sockets.
      }
    }
  }

  async dispatchCollaboratorPrompt(input: {
    ownerUserId: string;
    ownerDisplayName: string;
    threadId: string;
    actingUserId: string;
    actingDisplayName: string;
    actingLogin: string | null;
    actingAvatarUrl: string | null;
    text: string;
  }) {
    if (input.actingUserId !== input.ownerUserId) {
      return {
        ok: false as const,
        status: 403,
        error: "Only the thread owner can send prompts to this session.",
      };
    }
    const machine = this.#machine;
    if (!machine || machine.owner !== input.ownerUserId) {
      return { ok: false as const, status: 404, error: "Machine not found." };
    }
    const formatted = formatCollaboratorPromptText({
      rawText: input.text,
      isOwner: true,
      displayName: input.actingDisplayName,
      login: input.actingLogin,
      ownerDisplayName: input.ownerDisplayName,
    });
    if (!formatted) {
      return {
        ok: false as const,
        status: 400,
        error: "Prompt text must be non-empty and under 32,000 characters.",
      };
    }
    const located = await this.locate(input.ownerUserId, input.threadId);
    if (!located) {
      return { ok: false as const, status: 404, error: "Thread not found on cloud machine." };
    }
    const rpcCtx = this.#makeRpcContext(machine);
    await dispatchCloudDoCommand(rpcCtx, {
      type: "message.dispatch",
      commandId: `cmd-collab-${crypto.randomUUID().slice(0, 12)}`,
      threadId: input.threadId,
      text: formatted.agentText,
    });
    return { ok: true as const, waiting: false };
  }

  cancelPrompt(_owner: string, _threadId: string, _promptId: string): boolean {
    return false;
  }

  async listThreadProjectBindings(owner: string): Promise<{
    readonly environmentId: string | null;
    readonly bindings: ReadonlyArray<{
      readonly threadId: string;
      readonly localProjectId: string | null;
      readonly repoCanonicalKey: string | null;
      readonly repoFullName: string | null;
    }>;
  } | null> {
    const machine = this.#machine;
    if (!machine || machine.owner !== owner) return null;
    const reposByProjectId = new Map(
      listCloudProjectRepos(this.#sql).map((row) => [row.project_id, row]),
    );
    const runtime = this.#ensureServerRuntime();
    const shell = await runtime.runPromise(
      Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        return yield* projections.getShellSnapshot();
      }),
    );
    const bindings = shell.threads.map((thread) => {
      const localProjectId = thread.projectId ? String(thread.projectId) : null;
      const repo = localProjectId ? (reposByProjectId.get(localProjectId) ?? null) : null;
      return {
        threadId: String(thread.id),
        localProjectId,
        repoCanonicalKey: repo?.canonical_key ?? null,
        repoFullName: repo ? `${repo.owner}/${repo.name}` : null,
      };
    });
    return { environmentId: machine.environment_id, bindings };
  }

  revokeCollabSessionSockets(sessionId: string, userId: string): void {
    for (const ws of this.ctx.getWebSockets(`collab-session:${sessionId}`)) {
      const att: unknown = ws.deserializeAttachment();
      if (!isCollabAttachment(att)) continue;
      if (userId && att.userId !== userId) continue;
      try {
        ws.close(4401, "Session revoked");
      } catch {
        // Ignore close errors on already-closing sockets.
      }
    }
  }

  revokeCollabThreadAccess(input: {
    ownerUserId: string;
    threadId: string;
    allowedUserIds?: ReadonlyArray<string> | null;
    revokeAll?: boolean;
  }): void {
    if (this.#machine?.owner !== input.ownerUserId) return;
    for (const ws of this.ctx.getWebSockets(`collab-thread:${input.threadId}`)) {
      const att: unknown = ws.deserializeAttachment();
      if (!isCollabAttachment(att)) continue;
      if (att.userId === input.ownerUserId) continue;
      const shouldRevoke =
        Boolean(input.revokeAll) ||
        (Array.isArray(input.allowedUserIds) && !input.allowedUserIds.includes(att.userId));
      if (!shouldRevoke) continue;
      try {
        ws.send(
          JSON.stringify({
            type: "revoked",
            reason: "Thread access was revoked by the owner.",
          }),
        );
      } catch {
        // Ignore send errors on closing sockets.
      }
      try {
        ws.close(4003, "Access revoked");
      } catch {
        // Ignore close errors.
      }
    }
  }

  #getProjectRepositoryIdentity(projectId: string, workspaceRoot: string) {
    const row =
      readCloudProjectRepoByProjectId(this.#sql, projectId) ??
      readCloudProjectRepoByWorkspaceRoot(this.#sql, workspaceRoot);
    return row ? buildCloudRepositoryIdentity(row) : null;
  }

  #findRepoByCwd(cwd: string) {
    const normalized = cwd.trim().replace(/\/+$/, "");
    if (!normalized) return null;
    const owner = worktreeOwner(normalized);
    if (owner !== null) {
      const repo = this.#worktreeOf(owner)?.repo;
      return repo ? repoInWorktree(repo, owner) : null;
    }
    const direct = readCloudProjectRepoByWorkspaceRoot(this.#sql, normalized);
    if (direct) return direct;
    return (
      listCloudProjectRepos(this.#sql).find(
        (row) =>
          normalized === row.workspace_root || normalized.startsWith(`${row.workspace_root}/`),
      ) ?? null
    );
  }

  #emitProjectCloneSnapshot(snapshot: ProjectCloneSnapshot): void {
    this.#projectClones.set(String(snapshot.projectId), snapshot);
    this.#wsHub.broadcastProjectClones([...this.#projectClones.values()]);
  }

  #forgetProjectRepo(projectId: string): void {
    this.#cloneAttempts.get(projectId)?.abort();
    this.#cloneAttempts.delete(projectId);
    this.#lastCloneRequests.delete(projectId);
    const repo = readCloudProjectRepoByProjectId(this.#sql, projectId);
    deleteCloudProjectRepo(this.#sql, projectId);
    if (repo && this.#workspaces) {
      this.ctx.waitUntil(this.#workspaces.removeCheckout(repo).catch(() => {}));
    }
    if (this.#projectClones.delete(projectId)) {
      this.#wsHub.broadcastProjectClones([...this.#projectClones.values()]);
    }
  }

  #startCloneAttempt(projectId: string): AbortController {
    this.#cloneAttempts.get(projectId)?.abort();
    const attempt = new AbortController();
    this.#cloneAttempts.set(projectId, attempt);
    return attempt;
  }

  #runBackgroundVmClone(
    machine: CloudMachineRow,
    input: {
      readonly projectId: ProjectId;
      readonly signal: AbortSignal;
      readonly workspaceRoot: string;
      readonly destinationPath: string;
      readonly spec: ParsedGitHubRepoSpec;
      readonly defaultBranch: string | null;
      readonly repository: SourceControlRepositoryInfo;
      readonly startedAt: IsoDateTime;
    },
  ): void {
    const projectIdStr = String(input.projectId);
    const { signal } = input;
    const prevTask = this.#inFlightCloneTasks.get(projectIdStr) ?? Promise.resolve();

    const task = prevTask
      .catch(() => {})
      .then(async () => {
        if (signal.aborted) return;
        try {
          this.#emitProjectCloneSnapshot({
            projectId: input.projectId,
            remoteUrl: TrimmedNonEmptyString.make(input.spec.httpsUrl),
            destinationPath: TrimmedNonEmptyString.make(input.destinationPath),
            repository: input.repository,
            phase: "running",
            stage: "receiving",
            percent: 50,
            detail: "Cloning from GitHub over HTTPS…",
            error: null,
            startedAt: input.startedAt,
            endedAt: null,
            sequence: NonNegativeInt.make(++this.#projectCloneSeq),
          });
          await this.#requireWorkspaces().changeRoot(async (vm) => {
            if (signal.aborted) return;
            const head = await cloneGitHubRepoIntoVm({
              vm,
              env: this.env,
              ownerUserId: machine.owner,
              destinationPath: input.destinationPath,
              spec: input.spec,
              ref: input.defaultBranch,
              signal,
            });
            if (signal.aborted) return;
            upsertCloudProjectRepo(this.#sql, {
              projectId: projectIdStr,
              workspaceRoot: input.workspaceRoot,
              repoRoot: input.destinationPath,
              spec: input.spec,
              defaultBranch: input.defaultBranch,
              head,
            });
            await this.#scheduleProjectRefresh();
          });
          if (signal.aborted) return;
          this.#emitProjectCloneSnapshot({
            projectId: input.projectId,
            remoteUrl: TrimmedNonEmptyString.make(input.spec.httpsUrl),
            destinationPath: TrimmedNonEmptyString.make(input.destinationPath),
            repository: input.repository,
            phase: "done",
            stage: "checkout",
            percent: 100,
            detail: null,
            error: null,
            startedAt: input.startedAt,
            endedAt: IsoDateTime.make(new Date().toISOString()),
            sequence: NonNegativeInt.make(++this.#projectCloneSeq),
          });
          await broadcastShellUpdate(this.#makeRpcContext(machine)).catch(() => {});
        } catch (err) {
          if (signal.aborted) return;
          const message = (err instanceof Error ? err.message : String(err)).slice(0, 1000);
          this.#emitProjectCloneSnapshot({
            projectId: input.projectId,
            remoteUrl: TrimmedNonEmptyString.make(input.spec.httpsUrl),
            destinationPath: TrimmedNonEmptyString.make(input.destinationPath),
            repository: input.repository,
            phase: "failed",
            stage: "receiving",
            percent: null,
            detail: null,
            error: message,
            startedAt: input.startedAt,
            endedAt: IsoDateTime.make(new Date().toISOString()),
            sequence: NonNegativeInt.make(++this.#projectCloneSeq),
          });
        }
      })
      .finally(() => {
        if (this.#inFlightCloneTasks.get(projectIdStr) === task) {
          this.#inFlightCloneTasks.delete(projectIdStr);
        }
      });

    this.#inFlightCloneTasks.set(projectIdStr, task);
    if (typeof this.ctx.waitUntil === "function") {
      this.ctx.waitUntil(task);
    }
  }

  #sourceControlHandler(machine: CloudMachineRow): DoWsRpcSourceControlHandler {
    return {
      discover: () => discoverCloudSourceControl(this.env, machine.owner),
      lookupRepository: async (input) => {
        if (input.provider && input.provider !== "github") {
          throw new Error("Dockyard Cloud currently supports cloning GitHub repositories.");
        }
        const lookedUp = await lookupCloudGitHubRepository(this.env, machine.owner, {
          repository: input.repository,
        });
        return lookedUp.repository;
      },
      checkAppAccess: async () => {
        const discovery = await discoverCloudSourceControl(this.env, machine.owner);
        const github = discovery.sourceControlProviders.find((p) => p.kind === "github");
        return {
          status: github?.auth.status === "authenticated" ? "covered" : "signed-out",
        };
      },
      cloneRepository: async (input) => {
        if (input.provider && input.provider !== "github") {
          throw new Error("Dockyard Cloud currently supports cloning GitHub repositories.");
        }
        const lookedUp = await lookupCloudGitHubRepository(this.env, machine.owner, {
          repository: input.repository,
          remoteUrl: input.remoteUrl,
        });
        const destinationPath = normalizeCloudCloneDestinationPath(
          input.destinationPath,
          lookedUp.spec.name,
        );
        await this.#workspaces?.changeRoot((vm) =>
          cloneGitHubRepoIntoVm({
            vm,
            env: this.env,
            ownerUserId: machine.owner,
            destinationPath,
            spec: lookedUp.spec,
            ref: lookedUp.defaultBranch,
          }),
        );
        return {
          cwd: destinationPath,
          remoteUrl: lookedUp.spec.httpsUrl,
          repository: lookedUp.repository,
        };
      },
      listProjectClones: () => [...this.#projectClones.values()],
      startProjectClone: async (input): Promise<ProjectCloneStartResult> => {
        if (input.provider && input.provider !== "github") {
          throw new Error("Dockyard Cloud currently supports cloning GitHub repositories.");
        }
        const lookedUp = await lookupCloudGitHubRepository(this.env, machine.owner, {
          repository: input.repository,
          remoteUrl: input.remoteUrl,
        });
        const destinationPath = normalizeCloudCloneDestinationPath(
          input.destinationPath,
          lookedUp.spec.name,
        );
        let workspaceRoot = destinationPath;
        if (input.subdirectory && input.subdirectory.trim().length > 0) {
          const subSegments = input.subdirectory
            .trim()
            .replaceAll("\\", "/")
            .split("/")
            .filter(Boolean);
          if (subSegments.some((segment) => segment === "." || segment === "..")) {
            throw new Error("Subdirectory cannot contain '.' or '..' segments.");
          }
          if (subSegments.length > 0) {
            workspaceRoot = `${destinationPath}/${subSegments.join("/")}`;
          }
        }

        const runtime = this.#ensureServerRuntime();
        const existingOwner = await runtime.runPromise(
          Effect.gen(function* () {
            const store = yield* ProjectStore.ProjectStoreV2;
            return yield* store.findActiveByWorkspaceRoot(workspaceRoot);
          }),
        );
        const resolvedProjectId = Option.isSome(existingOwner)
          ? existingOwner.value.projectId
          : ProjectId.make(input.projectId || `proj-cloud-${crypto.randomUUID().slice(0, 12)}`);
        const projectIdStr = String(resolvedProjectId);
        const existingRepo = readCloudProjectRepoByProjectId(this.#sql, projectIdStr);
        if (existingRepo && existingRepo.canonical_key !== lookedUp.spec.canonicalKey) {
          throw new Error(
            `Folder ${workspaceRoot} already belongs to ${existingRepo.owner}/${existingRepo.name}. Choose a different folder.`,
          );
        }
        const title = input.title.trim() || lookedUp.spec.name;
        const rpcCtx = this.#makeRpcContext(machine);

        if (Option.isNone(existingOwner)) {
          await dispatchCloudDoCommand(rpcCtx, {
            type: "project.create",
            commandId: `cmd-clone-proj-${crypto.randomUUID().slice(0, 12)}`,
            projectId: resolvedProjectId,
            title,
            workspaceRoot,
            defaultModelSelection: this.#defaultModelSelection(),
          });
        }

        const startedAt = IsoDateTime.make(new Date().toISOString());
        const { signal } = this.#startCloneAttempt(projectIdStr);
        this.#lastCloneRequests.set(projectIdStr, {
          workspaceRoot,
          destinationPath,
          spec: lookedUp.spec,
          defaultBranch: lookedUp.defaultBranch,
          repository: lookedUp.repository,
        });

        if (this.#hasVm()) {
          this.#emitProjectCloneSnapshot({
            projectId: resolvedProjectId,
            remoteUrl: TrimmedNonEmptyString.make(lookedUp.spec.httpsUrl),
            destinationPath: TrimmedNonEmptyString.make(destinationPath),
            repository: lookedUp.repository,
            phase: "running",
            stage: "connecting",
            percent: 10,
            detail: "Connecting to GitHub over HTTPS…",
            error: null,
            startedAt,
            endedAt: null,
            sequence: NonNegativeInt.make(++this.#projectCloneSeq),
          });
          await broadcastShellUpdate(rpcCtx).catch(() => {});
          this.#runBackgroundVmClone(machine, {
            projectId: resolvedProjectId,
            signal,
            workspaceRoot,
            destinationPath,
            spec: lookedUp.spec,
            defaultBranch: lookedUp.defaultBranch,
            repository: lookedUp.repository,
            startedAt,
          });
        } else {
          upsertCloudProjectRepo(this.#sql, {
            projectId: projectIdStr,
            workspaceRoot,
            repoRoot: destinationPath,
            spec: lookedUp.spec,
            defaultBranch: lookedUp.defaultBranch,
          });
          this.#emitProjectCloneSnapshot({
            projectId: resolvedProjectId,
            remoteUrl: TrimmedNonEmptyString.make(lookedUp.spec.httpsUrl),
            destinationPath: TrimmedNonEmptyString.make(destinationPath),
            repository: lookedUp.repository,
            phase: "done",
            stage: "checkout",
            percent: 100,
            detail: null,
            error: null,
            startedAt,
            endedAt: IsoDateTime.make(new Date().toISOString()),
            sequence: NonNegativeInt.make(++this.#projectCloneSeq),
          });
          await broadcastShellUpdate(rpcCtx).catch(() => {});
        }

        return {
          projectId: resolvedProjectId,
          cwd: TrimmedNonEmptyString.make(destinationPath),
          remoteUrl: TrimmedNonEmptyString.make(lookedUp.spec.httpsUrl),
          repository: lookedUp.repository,
        };
      },
      cancelProjectClone: async (projectId) => {
        const current = this.#projectClones.get(projectId);
        if (!current || current.phase !== "running") {
          return { applied: false };
        }
        this.#cloneAttempts.get(projectId)?.abort();
        this.#emitProjectCloneSnapshot({
          ...current,
          phase: "cancelled",
          detail: null,
          error: null,
          endedAt: IsoDateTime.make(new Date().toISOString()),
          sequence: NonNegativeInt.make(++this.#projectCloneSeq),
        });
        return { applied: true };
      },
      retryProjectClone: async (projectId) => {
        const current = this.#projectClones.get(projectId);
        const last = this.#lastCloneRequests.get(projectId);
        if (!current || !last || current.phase === "running") {
          return { applied: false };
        }
        const resolvedProjectId = ProjectId.make(projectId);
        const startedAt = IsoDateTime.make(new Date().toISOString());
        const { signal } = this.#startCloneAttempt(projectId);
        if (this.#hasVm()) {
          this.#emitProjectCloneSnapshot({
            projectId: resolvedProjectId,
            remoteUrl: TrimmedNonEmptyString.make(last.spec.httpsUrl),
            destinationPath: TrimmedNonEmptyString.make(last.destinationPath),
            repository: last.repository,
            phase: "running",
            stage: "connecting",
            percent: 10,
            detail: "Retrying GitHub HTTPS clone…",
            error: null,
            startedAt,
            endedAt: null,
            sequence: NonNegativeInt.make(++this.#projectCloneSeq),
          });
          this.#runBackgroundVmClone(machine, {
            projectId: resolvedProjectId,
            signal,
            workspaceRoot: last.workspaceRoot,
            destinationPath: last.destinationPath,
            spec: last.spec,
            defaultBranch: last.defaultBranch,
            repository: last.repository,
            startedAt,
          });
        } else {
          upsertCloudProjectRepo(this.#sql, {
            projectId,
            workspaceRoot: last.workspaceRoot,
            repoRoot: last.destinationPath,
            spec: last.spec,
            defaultBranch: last.defaultBranch,
          });
          this.#emitProjectCloneSnapshot({
            projectId: resolvedProjectId,
            remoteUrl: TrimmedNonEmptyString.make(last.spec.httpsUrl),
            destinationPath: TrimmedNonEmptyString.make(last.destinationPath),
            repository: last.repository,
            phase: "done",
            stage: "checkout",
            percent: 100,
            detail: null,
            error: null,
            startedAt,
            endedAt: IsoDateTime.make(new Date().toISOString()),
            sequence: NonNegativeInt.make(++this.#projectCloneSeq),
          });
        }
        return { applied: true };
      },
    };
  }

  #makeRpcContext(machine: CloudMachineRow): DoWsRpcContext {
    return {
      environmentId: machine.environment_id,
      label: machine.label,
      runtime: this.#ensureServerRuntime(),
      agentLoop: this.#agentLoop,
      getVm: () => this.#getVm(),
      getApiKey: () => this.env.OPENAI_API_KEY,
      getProviders: () => [
        buildCloudPiServerProvider(this.env, {
          sql: this.#sql,
          hasVm: this.#hasVm(),
        }),
      ],
      getDefaultModelSelection: () => this.#defaultModelSelection(),
      getSettings: () => buildCloudPiServerSettings(),
      providerAuth: this.#providerAuthHandler(),
      sourceControl: this.#sourceControlHandler(machine),
      getProjectRepositoryIdentity: (projectId, workspaceRoot) =>
        this.#getProjectRepositoryIdentity(projectId, workspaceRoot),
      onProjectDeleted: (projectId) => this.#forgetProjectRepo(projectId),
      getVcsStatus: async (cwd) => {
        const repo = this.#findRepoByCwd(cwd);
        if (!repo) {
          return { isRepo: false, refName: null, isDefaultRef: true, hasPrimaryRemote: false };
        }
        return {
          isRepo: true,
          refName: repo.default_branch ?? "main",
          isDefaultRef: true,
          hasPrimaryRemote: true,
        };
      },
      listVcsRefs: async (cwd, query) => {
        const repo = this.#findRepoByCwd(cwd);
        if (!repo) {
          return { refs: [], isRepo: false, hasPrimaryRemote: false };
        }
        const listed = await listCloudGitHubBranches(this.env, machine.owner, repo);
        const q = query?.trim().toLowerCase() ?? "";
        const refs = q
          ? listed.branches.filter((b) => b.name.toLowerCase().includes(q))
          : listed.branches;
        return {
          refs,
          isRepo: listed.isRepo,
          hasPrimaryRemote: listed.hasOriginRemote,
        };
      },
      listProjectEntries: async (input) => {
        const repo = this.#findRepoByCwd(input.cwd);
        if (!repo) {
          return { entries: [], truncated: false };
        }
        const ctx = buildGithubWorkspaceContext(repo);
        const normalizedCwd = input.cwd.trim().replaceAll("\\", "/").replace(/\/+$/, "");
        const effectiveSub = normalizedCwd.startsWith(`${ctx.repoRoot}/`)
          ? normalizedCwd.slice(ctx.repoRoot.length + 1)
          : ctx.subdirectory;
        const result = await listGitHubDirectoryEntries({
          env: this.env,
          ownerUserId: machine.owner,
          owner: ctx.owner,
          repo: ctx.name,
          ref: ctx.ref,
          ...(input.directoryPath !== undefined ? { directoryPath: input.directoryPath } : {}),
          subdirectory: effectiveSub,
          workspaceRoot: normalizedCwd || ctx.workspaceRoot,
          repoRoot: ctx.repoRoot,
        });
        return {
          entries: result.entries.map(({ path, kind }) => ({ path, kind })),
          truncated: result.truncated,
        };
      },
      searchProjectEntries: async (input) => {
        const repo = this.#findRepoByCwd(input.cwd);
        if (!repo) {
          return { entries: [], truncated: false };
        }
        const ctx = buildGithubWorkspaceContext(repo);
        const normalizedCwd = input.cwd.trim().replaceAll("\\", "/").replace(/\/+$/, "");
        const effectiveSub = normalizedCwd.startsWith(`${ctx.repoRoot}/`)
          ? normalizedCwd.slice(ctx.repoRoot.length + 1)
          : ctx.subdirectory;
        return searchGitHubProjectEntries({
          env: this.env,
          ownerUserId: machine.owner,
          owner: ctx.owner,
          repo: ctx.name,
          ref: ctx.ref,
          query: input.query,
          limit: input.limit,
          ...(input.kind ? { kind: input.kind } : {}),
          subdirectory: effectiveSub,
        });
      },
      readProjectFile: async (input) => {
        const relSegments = input.relativePath
          .trim()
          .replaceAll("\\", "/")
          .split("/")
          .filter(Boolean);
        const workspaces = this.#workspaces;
        if (
          workspaces &&
          relSegments.length > 0 &&
          !input.relativePath.startsWith("/") &&
          !relSegments.some((segment) => segment === "." || segment === "..")
        ) {
          const cleanRel = relSegments.join("/");
          const fullPath = `${normalizeCloudWorkspacePath(input.cwd)}/${cleanRel}`;
          const vmFile = await workspaces.readFile(fullPath).catch(() => null);
          if (vmFile?.exists) {
            if (vmFile.isDirectory) {
              throw new Error(`Path "${cleanRel}" is a directory, not a file.`);
            }
            const b64 = vmFile.contentBase64 ?? "";
            if (input.encoding === "base64") {
              return {
                relativePath: cleanRel,
                exists: true,
                contents: b64,
                byteLength: vmFile.sizeBytes ?? 0,
                truncated: vmFile.truncated ?? false,
                readOnly: false,
              };
            }
            const bin = atob(b64);
            const bytes = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
            const truncated = vmFile.truncated ?? false;
            const contents = decodeStrictUtf8OrThrowBinary(bytes, truncated);
            return {
              relativePath: cleanRel,
              exists: true,
              contents,
              byteLength: vmFile.sizeBytes ?? bytes.byteLength,
              truncated,
              readOnly: false,
            };
          }
        }
        const repo = this.#findRepoByCwd(input.cwd);
        if (!repo) {
          if (input.allowMissing) {
            return {
              relativePath: relSegments.join("/") || input.relativePath,
              exists: false,
              contents: "",
              byteLength: 0,
              truncated: false,
              readOnly: !workspaces,
            };
          }
          throw new Error(`No repository found for workspace ${input.cwd}.`);
        }
        const ctx = buildGithubWorkspaceContext(repo);
        const normalizedCwd = input.cwd.trim().replaceAll("\\", "/").replace(/\/+$/, "");
        const effectiveSub = normalizedCwd.startsWith(`${ctx.repoRoot}/`)
          ? normalizedCwd.slice(ctx.repoRoot.length + 1)
          : ctx.subdirectory;
        const res = await readGitHubFileContents({
          env: this.env,
          ownerUserId: machine.owner,
          owner: ctx.owner,
          repo: ctx.name,
          ref: ctx.ref,
          relativePath: input.relativePath,
          subdirectory: effectiveSub,
          workspaceRoot: normalizedCwd || ctx.workspaceRoot,
          repoRoot: ctx.repoRoot,
          ...(input.allowMissing ? { allowMissing: true } : {}),
          ...(input.encoding ? { encoding: input.encoding } : {}),
        });
        // GitHub-fetched file reads are always read-only so saving never overwrites a VM working copy.
        return {
          ...res,
          readOnly: true,
        };
      },
      writeProjectFile: async (input) => {
        const workspaces = this.#workspaces;
        if (!workspaces) {
          throw new Error(
            "Writing local files is not available on this Dockyard Cloud environment without an attached Linux workspace.",
          );
        }
        const relSegments = input.relativePath
          .trim()
          .replaceAll("\\", "/")
          .split("/")
          .filter(Boolean);
        if (
          relSegments.length === 0 ||
          input.relativePath.startsWith("/") ||
          relSegments.some((segment) => segment === "." || segment === "..")
        ) {
          throw new Error("Invalid relativePath for projects.writeFile.");
        }
        const cleanRel = relSegments.join("/");
        const fullPath = `${normalizeCloudWorkspacePath(input.cwd)}/${cleanRel}`;
        let b64: string;
        if (input.encoding === "base64") {
          b64 = input.contents.replace(/\s+/g, "");
        } else {
          const bytes = new TextEncoder().encode(input.contents);
          let binary = "";
          for (let i = 0; i < bytes.length; i += 0x8000) {
            binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
          }
          b64 = btoa(binary);
        }
        await workspaces.writeFile(fullPath, b64);
        return { relativePath: cleanRel };
      },
      runTurn: (turnInput) => this.#runLinuxTurn(turnInput),
      canExecuteTurn: (runId) => this.#canExecuteTurn(String(runId)),
      isTurnAdmitted: (runId) => {
        const row = this.#readPendingTurnRow(String(runId));
        return row !== null && (row.state === "linux" || row.state === "cancelling");
      },
      enqueueDurableTurn: (intent) => this.#pumpThreadQueue(String(intent.threadId), machine),
      onTurnCommitted: (intent) => {
        this.ctx.storage.sql.exec(
          `INSERT OR REPLACE INTO d7_cloud_do_active_pi_runs
           (run_id, thread_id, pi_session_id, user_message_id, assistant_msg_id, assistant_item_id, run_ordinal, assistant_item_ordinal, prompt_text, model_selection_json, runtime_mode, interaction_mode, delivery_id, state, created_at)
           VALUES (?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
          String(intent.runId),
          String(intent.threadId),
          String(intent.userMessageId),
          String(intent.assistantMessageId),
          String(intent.assistantItemId),
          intent.runOrdinal,
          intent.assistantItemOrdinal,
          intent.text,
          JSON.stringify(intent.modelSelection),
          intent.runtimeMode,
          intent.interactionMode,
          intent.deliveryId ?? null,
          Date.now(),
        );
      },
      onTurnFinalized: (runId, status) => {
        const runIdStr = String(runId);
        this.ctx.storage.sql.exec(
          "DELETE FROM d7_cloud_do_active_pi_runs WHERE run_id = ?",
          runIdStr,
        );
        if (status === "completed") {
          this.ctx.storage.sql.exec(
            "UPDATE d7_cloud_do_user_questions SET delivered = 1 WHERE live_run_id = ? AND status = 'answered'",
            runIdStr,
          );
        } else {
          this.ctx.storage.sql.exec(
            "UPDATE d7_cloud_do_user_questions SET live_run_id = NULL WHERE live_run_id = ? AND delivered = 0",
            runIdStr,
          );
        }
      },
      ensureRecoveryAlarm: () =>
        this.#setAlarmSource("recovery", Date.now() + 10_000, { preserveRecovery: true }),
      abortRun: async (threadId, runId) => {
        const claimed = this.ctx.storage.transactionSync(() => {
          const row = runId
            ? this.ctx.storage.sql
                .exec<{ run_id: string }>(
                  "SELECT run_id FROM d7_cloud_do_active_pi_runs WHERE thread_id = ? AND run_id = ?",
                  String(threadId),
                  String(runId),
                )
                .toArray()[0]
            : this.ctx.storage.sql
                .exec<{ run_id: string }>(
                  "SELECT run_id FROM d7_cloud_do_active_pi_runs WHERE thread_id = ? ORDER BY created_at DESC LIMIT 1",
                  String(threadId),
                )
                .toArray()[0];
          if (!row) return null;
          this.ctx.storage.sql.exec(
            "UPDATE d7_cloud_do_active_pi_runs SET state = 'cancelling' WHERE run_id = ?",
            row.run_id,
          );
          return row;
        });
        if (!claimed) return false;

        this.#turnControllers.get(claimed.run_id)?.abort();
        return true;
      },
      worktreePathFor: (projectId, threadId) => {
        const repo = this.#workspaces && readCloudProjectRepoByProjectId(this.#sql, projectId);
        return repo ? repoInWorktree(repo, threadId).workspace_root : null;
      },
      onWorktreeCreated: (threadId, baseRef) => this.#workspaces?.createWorktree(threadId, baseRef),
      onThreadOpened: (threadId) => this.#workspaces?.wake(this.#workspaceRootOf(threadId)),
      onThreadLifecycle: (event) => {
        const work = Promise.allSettled([
          this.#reportThreadToWorkstreamOrgs(event.threadId, event),
          this.#notifyDelegatedTaskLifecycle(event),
        ]);
        if (typeof this.ctx.waitUntil === "function") {
          this.ctx.waitUntil(work);
        }
      },
      onUserInputRequestChanged: (threadId) => {
        this.ctx.waitUntil(this.#reportThreadToWorkstreamOrgs(threadId).catch(() => {}));
      },
      onThreadProjectionUpdated: (threadId, snapshot) => {
        this.#broadcastCollabSnapshot(String(threadId), snapshot);
      },
      onRuntimeRequestResolved: (threadId, requestId, answers) => {
        const now = Date.now();
        const existing = this.ctx.storage.sql
          .exec<{ question_id: string }>(
            "SELECT question_id FROM d7_cloud_do_user_questions WHERE question_id = ?",
            requestId,
          )
          .toArray();
        if (existing.length > 0) {
          this.ctx.storage.sql.exec(
            "UPDATE d7_cloud_do_user_questions SET status = 'answered', answers_json = ?, delivered = 0, updated_at = ? WHERE question_id = ?",
            JSON.stringify(answers),
            now,
            requestId,
          );
        } else {
          this.ctx.storage.sql.exec(
            `INSERT INTO d7_cloud_do_user_questions
             (question_id, thread_id, questions_json, status, answers_json, reasoning, delivered, created_at, updated_at)
             VALUES (?, ?, '[]', 'answered', ?, NULL, 0, ?, ?)`,
            requestId,
            String(threadId),
            JSON.stringify(answers),
            now,
            now,
          );
        }
      },
      onRuntimeRequestResponded: (_threadId, requestId, answers) => {
        const waiter = this.#pendingUserQuestions.get(requestId);
        if (waiter) {
          if (waiter.runId) {
            this.ctx.storage.sql.exec(
              "UPDATE d7_cloud_do_user_questions SET live_run_id = ? WHERE question_id = ?",
              waiter.runId,
              requestId,
            );
          }
          waiter.resolve(answers);
          return true;
        }
        return false;
      },
      onRuntimeRequestDelivered: (requestId) => {
        this.ctx.storage.sql.exec(
          "UPDATE d7_cloud_do_user_questions SET delivered = 1 WHERE question_id = ?",
          requestId,
        );
      },
      isDeliverySeen: (deliveryId) => {
        return (
          this.ctx.storage.sql
            .exec<{ delivery_id: string }>(
              "SELECT delivery_id FROM d7_cloud_do_seen_deliveries WHERE delivery_id = ?",
              deliveryId,
            )
            .toArray().length > 0
        );
      },
      markDeliverySeen: (deliveryId) => {
        this.ctx.storage.sql.exec(
          "INSERT OR REPLACE INTO d7_cloud_do_seen_deliveries (delivery_id, seen_at) VALUES (?, ?)",
          deliveryId,
          Date.now(),
        );
      },
      checkRpcAccess: (ws, tag, payload) => {
        if (typeof ws.deserializeAttachment !== "function") return true;
        const att = ws.deserializeAttachment() as { grantedScopes?: ReadonlyArray<string> } | null;
        if (!att || !Array.isArray(att.grantedScopes)) return true;
        const { grantedScopes } = att;
        const required = requiredScopesForRpc(tag, payload);
        return required !== null && required.every((scope) => grantedScopes.includes(scope));
      },
      getScheduledTasks: () => this.#listContractScheduledTasks(),
      scheduledTasks: {
        list: () => this.#listContractScheduledTasks(),
        upsert: (payload) =>
          upsertCloudScheduledTaskRpc(this.#scheduledTaskRpcDeps(machine), payload),
        setEnabled: (payload) =>
          setCloudScheduledTaskEnabledRpc(this.#scheduledTaskRpcDeps(machine), payload),
        delete: (payload) =>
          deleteCloudScheduledTaskRpc(this.#scheduledTaskRpcDeps(machine), payload),
        runNow: (payload) =>
          runCloudScheduledTaskNowRpc(this.#scheduledTaskRpcDeps(machine), payload),
      },
      hub: this.#wsHub,
    };
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const attachment: unknown =
      typeof ws.deserializeAttachment === "function" ? ws.deserializeAttachment() : null;
    if (isCollabAttachment(attachment)) {
      if (typeof message === "string") {
        if (message === '{"type":"ping"}') {
          ws.send('{"type":"pong"}');
        } else {
          try {
            const parsed = JSON.parse(message) as { type?: unknown };
            if (parsed?.type === "ping") {
              ws.send('{"type":"pong"}');
            }
          } catch {
            // Ignore malformed collaborator frames.
          }
        }
      }
      return;
    }
    const machine = this.#machine;
    if (!machine) {
      ws.close(4003, "Unenrolled");
      return;
    }
    await handleDoWsRpcMessage(ws, message, this.#makeRpcContext(machine));
  }

  override webSocketClose(ws: WebSocket): void {
    this.#wsHub.removeSocket(ws);
  }

  override webSocketError(ws: WebSocket): void {
    this.#wsHub.removeSocket(ws);
  }

  async #handleTokenExchange(request: Request, machine: CloudMachineRow): Promise<Response> {
    const proof = verifyRequestDpop(request);
    if (!proof.ok || !this.#consumeDpopJti(proof.thumbprint, proof.jti)) {
      return unauthorized("invalid_dpop");
    }

    const contentType = request.headers.get("Content-Type") ?? "";
    let subjectToken = "";
    let subjectTokenType = "";
    let requestedScope = "";
    if (contentType.includes("application/json")) {
      const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
      subjectToken = typeof body?.subject_token === "string" ? body.subject_token : "";
      subjectTokenType =
        typeof body?.subject_token_type === "string" ? body.subject_token_type : "";
      requestedScope = typeof body?.scope === "string" ? body.scope : "";
    } else {
      const form = new URLSearchParams(await request.text());
      subjectToken = form.get("subject_token") ?? "";
      subjectTokenType = form.get("subject_token_type") ?? "";
      requestedScope = form.get("scope") ?? "";
    }
    if (!subjectToken) return unauthorized("missing_subject_token");

    const now = Date.now();
    let grantedScope = DEFAULT_SCOPE;

    if (subjectTokenType === AuthAccessTokenType) {
      const existing = await decryptJson<AccessTokenPayload>(
        this.env.SESSION_SECRET,
        "d7-cloud-do-access",
        subjectToken,
      );
      if (
        !existing ||
        existing.expiresAt <= now ||
        existing.owner !== machine.owner ||
        existing.environmentId !== machine.environment_id ||
        existing.thumbprint !== proof.thumbprint
      ) {
        return unauthorized("invalid_access_token");
      }
      const existingScopes = parseValidatedScopes(existing.scope);
      if (!existingScopes) return unauthorized("invalid_access_token");
      if (requestedScope.trim()) {
        const narrowed = parseValidatedScopes(requestedScope, new Set(existingScopes));
        if (!narrowed) {
          return Response.json(
            {
              error: "invalid_scope",
              error_description: "Requested scope exceeds existing grant.",
            },
            { status: 400, headers: { "Cache-Control": "no-store" } },
          );
        }
        grantedScope = narrowed.join(" ");
      } else {
        grantedScope = existingScopes.join(" ");
      }
    } else {
      const validated = parseValidatedScopes(requestedScope);
      if (!validated) {
        return Response.json(
          { error: "invalid_scope", error_description: "Unsupported scope requested." },
          { status: 400, headers: { "Cache-Control": "no-store" } },
        );
      }
      grantedScope = validated.join(" ");
      const bootstrap = await decryptJson<BootstrapCredentialPayload>(
        this.env.SESSION_SECRET,
        "d7-cloud-do-bootstrap",
        subjectToken,
      );
      if (
        !bootstrap ||
        bootstrap.expiresAt <= now ||
        bootstrap.owner !== machine.owner ||
        bootstrap.environmentId !== machine.environment_id ||
        bootstrap.thumbprint !== proof.thumbprint
      ) {
        return unauthorized("invalid_bootstrap_credential");
      }
      const consumed = this.ctx.storage.transactionSync(() => {
        this.ctx.storage.sql.exec("DELETE FROM d7_cloud_do_bootstrap WHERE expires_at <= ?", now);
        const rows = this.ctx.storage.sql
          .exec(
            "DELETE FROM d7_cloud_do_bootstrap WHERE nonce = ? RETURNING nonce",
            bootstrap.nonce,
          )
          .toArray();
        return rows.length > 0;
      });
      if (!consumed) return unauthorized("bootstrap_already_used");
    }

    const expiresAt = now + ACCESS_TOKEN_TTL_MS;
    const accessToken = await encryptJson(this.env.SESSION_SECRET, "d7-cloud-do-access", {
      owner: machine.owner,
      environmentId: machine.environment_id,
      thumbprint: proof.thumbprint,
      scope: grantedScope,
      expiresAt,
    } satisfies AccessTokenPayload);

    return Response.json(
      {
        access_token: accessToken,
        issued_token_type: AuthAccessTokenType,
        token_type: "DPoP",
        expires_in: Math.floor(ACCESS_TOKEN_TTL_MS / 1000),
        scope: grantedScope,
      },
      {
        headers: {
          "Cache-Control": "no-store",
          Pragma: "no-cache",
        },
      },
    );
  }

  async #handleWebSocketUpgrade(
    request: Request,
    url: URL,
    machine: CloudMachineRow,
  ): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Upgrade required", { status: 426 });
    }
    const rawTicket = url.searchParams.get("wsTicket")?.trim() ?? "";
    const dpopProof = request.headers.get("DPoP") ?? url.searchParams.get("dpop")?.trim() ?? "";
    if (!rawTicket || !dpopProof) return unauthorized("missing_ws_ticket");

    const ticket = await decryptJson<WsTicketPayload>(
      this.env.SESSION_SECRET,
      "d7-cloud-do-ws-ticket",
      rawTicket,
    );
    const now = Date.now();
    if (
      !ticket ||
      ticket.expiresAt <= now ||
      ticket.owner !== machine.owner ||
      ticket.environmentId !== machine.environment_id ||
      (ticket.use !== "rpc" && ticket.use !== "any")
    ) {
      return unauthorized("invalid_ws_ticket");
    }

    const proof = verifyRequestDpop(request, {
      proofOverride: dpopProof,
      expectedThumbprint: ticket.thumbprint,
      expectedAccessToken: rawTicket,
    });
    if (!proof.ok || !this.#consumeDpopJti(proof.thumbprint, proof.jti)) {
      return unauthorized("invalid_ws_dpop");
    }

    const consumed = this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("DELETE FROM d7_cloud_do_ws_ticket WHERE expires_at <= ?", now);
      const rows = this.ctx.storage.sql
        .exec("DELETE FROM d7_cloud_do_ws_ticket WHERE nonce = ? RETURNING nonce", ticket.nonce)
        .toArray();
      return rows.length > 0;
    });
    if (!consumed) return unauthorized("ws_ticket_already_used");

    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1], ["rpc"]);
    const grantedScopes = parseValidatedScopes(ticket.scope ?? DEFAULT_SCOPE) ?? [
      ...AuthStandardClientScopes,
    ];
    if (typeof pair[1].serializeAttachment === "function") {
      pair[1].serializeAttachment({ kind: "rpc", grantedScopes });
    }
    // While the user types their prompt, a machine gets ready for it.
    this.#workspaces?.prepareSpare();
    this.ctx.waitUntil(this.#scheduleProjectRefresh());
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const machine = this.#machine;
    if (!machine) return new Response("Not enrolled", { status: 404 });

    if (url.hostname === "collab.internal") {
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return new Response(null, { status: 426 });
      }
      const threadId = request.headers.get("X-D7-Thread-Id")?.trim() ?? "";
      const ownerUserId = request.headers.get("X-D7-Owner-User-Id")?.trim() ?? "";
      const ownerDisplayName =
        decodeHeaderValue(request.headers.get("X-D7-Owner-Display-Name")).trim() || ownerUserId;
      const rawRole = request.headers.get("X-D7-Role")?.trim() ?? "";
      const userId = request.headers.get("X-D7-User-Id")?.trim() ?? "";
      const orgId = request.headers.get("X-D7-Org-Id")?.trim() ?? "";
      const sessionId = request.headers.get("X-D7-Session-Id")?.trim() || undefined;
      if (!threadId || !ownerUserId || !userId || !orgId || !isCollabRole(rawRole)) {
        return new Response(null, { status: 400 });
      }
      if (machine.owner !== ownerUserId) {
        return new Response(null, { status: 403 });
      }
      if (this.ctx.getWebSockets("collab").length >= MAX_COLLAB_SOCKETS) {
        return new Response(null, { status: 429 });
      }
      const pair = new WebSocketPair();
      const collabId = randomToken();
      const attachment: CollabSocketAttachment = {
        kind: "collab",
        id: collabId,
        threadId,
        userId,
        orgId,
        ...(sessionId ? { sessionId } : {}),
        role: rawRole,
        ownerUserId,
        ownerDisplayName,
      };
      const tags = ["collab", collabId, `collab-thread:${threadId}`];
      if (sessionId) tags.push(`collab-session:${sessionId}`);
      this.ctx.acceptWebSocket(pair[1], tags);
      pair[1].serializeAttachment(attachment);
      pair[1].send(
        JSON.stringify({
          type: "meta",
          live: true,
          threadId,
          environmentId: machine.environment_id,
          machineLabel: machine.label,
          ownerUserId,
          ownerDisplayName,
          role: rawRole,
        }),
      );
      if (userId === ownerUserId) {
        pair[1].send(JSON.stringify({ type: "waiting-prompts", prompts: [] }));
      }
      const cached = await this.history(ownerUserId, `thread:${threadId}`);
      if (cached) {
        try {
          const snapshot = JSON.parse(new TextDecoder().decode(cached)) as unknown;
          pair[1].send(JSON.stringify({ type: "cached-snapshot", snapshot }));
        } catch {
          // Ignore malformed snapshot JSON.
        }
      }
      return new Response(null, { status: 101, webSocket: pair[0] });
    }

    if (url.pathname === "/.well-known/t3/environment" && request.method === "GET") {
      return Response.json(makeCloudDoEnvironmentDescriptor(machine.environment_id, machine.label));
    }

    if (url.pathname === "/oauth/token" && request.method === "POST") {
      return this.#handleTokenExchange(request, machine);
    }

    if (url.pathname === "/ws" && request.method === "GET") {
      return this.#handleWebSocketUpgrade(request, url, machine);
    }

    if (!url.pathname.startsWith("/api/")) {
      return new Response("Not found", { status: 404 });
    }

    const auth = await this.#authenticateApiRequest(request, machine);
    if (!auth) return unauthorized();
    const grantedScopes = parseValidatedScopes(auth.scope) ?? [];
    const hasScope = (scope: AuthEnvironmentScope) => grantedScopes.includes(scope);

    if (url.pathname === "/api/auth/session" && request.method === "GET") {
      return Response.json({
        authenticated: true,
        auth: CLOUD_DO_AUTH_DESCRIPTOR,
        ...authScopeResponse(grantedScopes),
        sessionMethod: "dpop-access-token",
        expiresAt: new Date(auth.expiresAt).toISOString(),
      });
    }

    const wsTicketMatch = /^\/api\/auth\/websocket-ticket(?:\/(rpc|media))?$/.exec(url.pathname);
    if (wsTicketMatch && request.method === "POST") {
      const use = (wsTicketMatch[1] as "rpc" | "media" | undefined) ?? "any";
      const now = Date.now();
      const expiresAt = now + WS_TICKET_TTL_MS;
      const nonce = randomToken();
      this.ctx.storage.transactionSync(() => {
        this.ctx.storage.sql.exec("DELETE FROM d7_cloud_do_ws_ticket WHERE expires_at <= ?", now);
        this.ctx.storage.sql.exec(
          "INSERT INTO d7_cloud_do_ws_ticket (nonce, expires_at) VALUES (?, ?)",
          nonce,
          expiresAt,
        );
      });
      const ticket = await encryptJson(this.env.SESSION_SECRET, "d7-cloud-do-ws-ticket", {
        nonce,
        owner: machine.owner,
        environmentId: machine.environment_id,
        thumbprint: auth.thumbprint,
        scope: grantedScopes.join(" "),
        use,
        expiresAt,
      } satisfies WsTicketPayload);
      return Response.json(
        { ticket, expiresAt: new Date(expiresAt).toISOString() },
        { headers: { "Cache-Control": "no-store", Pragma: "no-cache" } },
      );
    }

    if (url.pathname === "/api/do/status" && request.method === "GET") {
      if (!hasScope(AuthOrchestrationReadScope)) {
        return Response.json({ error: "insufficient_scope" }, { status: 403 });
      }
      const runtime = this.#ensureServerRuntime();
      const status = await runtime.runPromise(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const eventStore = yield* EventStore.EventStoreV2;
          const projectStore = yield* ProjectStore.ProjectStoreV2;
          const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
          const latestRow = yield* sql<{ latest: number }>`
            SELECT MAX(migration_id) AS latest FROM effect_sql_migrations
          `;
          const seq = yield* eventStore.latestSequence();
          const projects = yield* projectStore.list();
          const shell = yield* projectionStore.getShellSnapshot();
          return {
            migrationHead: Number(latestRow[0]?.latest ?? 0),
            latestSequence: seq,
            projectCount: projects.length,
            threadCount: shell.threads.length,
          };
        }),
      );
      return Response.json({
        environmentId: machine.environment_id,
        label: machine.label,
        online: true,
        ...status,
        runs: this.#agentLoop.listRuns(),
      });
    }

    if (url.pathname === "/api/do/exec" && request.method === "POST") {
      if (!hasScope(AuthTerminalOperateScope) && !hasScope(AuthOrchestrationOperateScope)) {
        return Response.json({ error: "insufficient_scope" }, { status: 403 });
      }
      if (!this.#hasVm()) {
        return Response.json(
          {
            error: "linux_guest_unavailable",
            message: "No Linux guest bundle is attached to this cloud environment.",
          },
          { status: 503 },
        );
      }
      const body = (await request.json().catch(() => null)) as {
        cmd?: string;
        args?: string[];
        cwd?: string;
        env?: Record<string, string>;
        timeout?: number;
      } | null;
      if (!body?.cmd) return Response.json({ error: "missing cmd" }, { status: 400 });
      const vm = await this.#getVm();
      const res = await vm.exec(body.cmd, body.args ?? [], {
        ...(body.cwd !== undefined ? { cwd: body.cwd } : {}),
        ...(body.env !== undefined ? { env: body.env } : {}),
        ...(body.timeout !== undefined ? { timeout: body.timeout } : {}),
      });
      return Response.json(res);
    }

    if (url.pathname === "/api/do/runs" && request.method === "GET") {
      if (!hasScope(AuthOrchestrationReadScope)) {
        return Response.json({ error: "insufficient_scope" }, { status: 403 });
      }
      const threadId = url.searchParams.get("threadId") ?? undefined;
      return Response.json({ runs: this.#agentLoop.listRuns(threadId) });
    }

    if (url.pathname === "/api/do/runs" && request.method === "POST") {
      if (!hasScope(AuthOrchestrationOperateScope)) {
        return Response.json({ error: "insufficient_scope" }, { status: 403 });
      }
      const body = (await request.json().catch(() => null)) as {
        id?: string;
        threadId?: string;
        prompt?: string;
        model?: string;
        maxSteps?: number;
      } | null;
      if (!body?.prompt) return Response.json({ error: "missing prompt" }, { status: 400 });
      const run = this.#agentLoop.enqueueRun({
        id: body.id ?? `run-${crypto.randomUUID().slice(0, 12)}`,
        threadId: body.threadId ?? `thr-${crypto.randomUUID().slice(0, 12)}`,
        prompt: body.prompt,
        ...(body.model ? { model: body.model } : {}),
        ...(typeof body.maxSteps === "number" ? { maxSteps: body.maxSteps } : {}),
      });
      return Response.json({ run }, { status: 201 });
    }

    const stopMatch = /^\/api\/do\/runs\/([^/]+)\/stop$/.exec(url.pathname);
    if (stopMatch && request.method === "POST") {
      if (!hasScope(AuthOrchestrationOperateScope)) {
        return Response.json({ error: "insufficient_scope" }, { status: 403 });
      }
      this.#agentLoop.stopRun(stopMatch[1]!);
      return Response.json({ ok: true });
    }

    return new Response("Not found", { status: 404 });
  }
}
