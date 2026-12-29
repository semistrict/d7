import { createRegistry, Harness, type LiveState } from "@earendil-works/pi-durable";
import type { PiHarness } from "agents/harness/pi";
import type { Lifecycle } from "agents/lifecycle";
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
import {
  DOCKYARD_PROTOCOL_VERSION,
  WORKSTREAM_WATCH_PREFIX,
  type Delivery,
} from "@t3tools/contracts/dockyardProtocol";
import {
  OrchestrationV2ShellSnapshotJson,
  OrchestrationV2ThreadProjectionJson,
} from "@t3tools/contracts/orchestrationV2";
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
  buildCloudRepositoryIdentity,
  cloneGitHubRepoIntoVm,
  discoverCloudSourceControl,
  listCloudGitHubBranches,
  listCloudProjectRepos,
  lookupCloudGitHubRepository,
  normalizeCloudCloneDestinationPath,
  readCloudProjectRepoByProjectId,
  readCloudProjectRepoByWorkspaceRoot,
  upsertCloudProjectRepo,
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
import { createCloudPiBrowserExtension } from "../lib/cloud-pi-browser-tools.ts";
import { createCloudPiForgeExtension } from "../lib/cloud-pi-forge-tools.ts";
import {
  buildGithubWorkspaceContext,
  createCloudPiGithubWorkspaceExtension,
  decodeStrictUtf8OrThrowBinary,
  listGitHubDirectoryEntries,
  readGitHubFileContents,
  searchGitHubProjectEntries,
  type CloudGithubWorkspaceContext,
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
import { decryptJson, encryptJson, randomToken } from "../lib/crypto.ts";
import { formatCollaboratorPromptText } from "../lib/message-author.ts";
import { verifyRequestDpop } from "../lib/session.ts";
import type { WorkstreamThreadNews } from "../threads/WorkstreamThreads.ts";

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

interface ActiveTurnContext {
  readonly threadId: string;
  readonly runId: string;
  readonly piSessionId: string;
  readonly canMutate: boolean;
  readonly isLiveCaller: boolean;
  readonly workspaceRoot: string;
  readonly repoContext: CloudGithubWorkspaceContext | null;
  readonly onToolStart?: (call: { readonly name: string; readonly input: string }) => void;
  readonly onToolEnd?: (call: {
    readonly name: string;
    readonly input: string;
    readonly output: string;
    readonly exitCode?: number;
    readonly isError?: boolean;
  }) => void;
}

type DurablePiRunRow = {
  readonly run_id: string;
  readonly thread_id: string;
  readonly pi_session_id: string;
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

function requiredScopeForRpcTag(tag: string): AuthEnvironmentScope | null {
  try {
    return requiredScopeForRpcMethod(tag);
  } catch {
    return null;
  }
}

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

export interface CloudMachineVmFactory {
  (ctx: DurableObjectState, env: AppEnv): Promise<DoAgentToolExec>;
}

/** Optional runtime hook allowing deployments with bundled static `.wasm` guest artifacts to attach `WorkerLinuxVm`. */
let registeredVmFactory: CloudMachineVmFactory | null = null;

export function registerCloudMachineVmFactory(factory: CloudMachineVmFactory | null): void {
  registeredVmFactory = factory;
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

/** D7 Cloud Durable Object hosting `apps/server` Orchestration V2, PiDurable, and Linux 7.4 + CladeFS. */
export class CloudMachineDO extends DurableObject<AppEnv> {
  readonly #sql: DoSqlStorage;
  readonly #agentLoop: DoAgentLoop;
  readonly #wsHub = new DoWsRpcHub();
  #serverRuntime: ReturnType<typeof makeDoServerCoreRuntime> | null = null;
  #vmPromise: Promise<DoAgentToolExec> | null = null;
  readonly #ensuredWorkspaceDirs = new Set<string>();
  #piHarness: PiHarness | null = null;
  #lifecycle: Lifecycle<AppEnv> | null = null;
  #lifecycleStarted = false;
  #activeAuthFlow: {
    readonly flowId: string;
    readonly method: "device" | "browser";
    readonly verifier?: string;
    readonly state?: string;
    cancelled: boolean;
  } | null = null;
  #authState: ProviderAuthState | null = null;
  #enrollmentEpoch = 0;
  readonly #activeTurns = new Map<string, ActiveTurnContext>();
  readonly #activeSessionByThread = new Map<
    string,
    { readonly piSessionId: string; readonly runId: string }
  >();
  readonly #runningRunIds = new Set<string>();
  readonly #admittingRuns = new Map<string, Promise<void>>();
  readonly #pendingUserQuestions = new Map<
    string,
    { readonly runId: string | null; readonly resolve: (answers: ProviderUserInputAnswers) => void }
  >();
  readonly #projectClones = new Map<string, ProjectCloneSnapshot>();
  readonly #cloneAttemptTokens = new Map<string, number>();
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
    ]);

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
    source: "pi" | "agent_loop" | "scheduled_tasks" | "recovery",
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

  #resolveTurnContext(conversationId?: string): ActiveTurnContext | null {
    if (conversationId) {
      return this.#activeTurns.get(conversationId) ?? null;
    }
    if (this.#activeTurns.size === 1) {
      return this.#activeTurns.values().next().value ?? null;
    }
    return null;
  }

  #resolveThreadWorkspaceSync(threadId: string): {
    readonly workspaceRoot: string;
    readonly repoContext: CloudGithubWorkspaceContext | null;
  } {
    let workspaceRoot = "/home/agent/workspace";
    let projectId: string | null = null;
    let branch: string | null = null;
    try {
      const threadRow = this.ctx.storage.sql
        .exec<{ project_id: string; payload_json: string }>(
          "SELECT project_id, payload_json FROM orchestration_v2_projection_threads WHERE thread_id = ? LIMIT 1",
          threadId,
        )
        .toArray()[0];
      if (threadRow) {
        projectId = threadRow.project_id;
        try {
          const parsed = JSON.parse(threadRow.payload_json) as { branch?: unknown };
          if (typeof parsed.branch === "string" && parsed.branch.trim()) {
            branch = parsed.branch.trim();
          }
        } catch {
          // Ignore malformed thread payload JSON.
        }
      }
      if (projectId) {
        const projRow = this.ctx.storage.sql
          .exec<{ workspace_root: string }>(
            "SELECT workspace_root FROM projection_projects WHERE project_id = ? LIMIT 1",
            projectId,
          )
          .toArray()[0];
        if (projRow?.workspace_root) {
          workspaceRoot = projRow.workspace_root;
        }
      }
    } catch {
      // Orchestration V2 projection tables may not be initialized yet.
    }
    const repoRow =
      (projectId ? readCloudProjectRepoByProjectId(this.#sql, projectId) : null) ??
      readCloudProjectRepoByWorkspaceRoot(this.#sql, workspaceRoot);
    return {
      workspaceRoot,
      repoContext: repoRow ? buildGithubWorkspaceContext(repoRow, branch) : null,
    };
  }

  #canMutateSession(conversationId?: string): boolean {
    const turn = this.#resolveTurnContext(conversationId);
    return turn ? turn.canMutate : false;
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
      getServerRuntime: () => this.#ensureServerRuntime(),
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

  #linuxVmStub(): LinuxVmDoStub | null {
    if (!this.env.LINUX_VM_DO) return null;
    const vmKey = this.ctx.id
      ? this.ctx.id.toString()
      : (this.#machine?.environment_id ?? "default");
    return this.env.LINUX_VM_DO.get(this.env.LINUX_VM_DO.idFromName(vmKey));
  }

  #hasVm(): boolean {
    return registeredVmFactory !== null || this.env.LINUX_VM_DO !== undefined;
  }

  async #getVm(): Promise<DoAgentToolExec> {
    if (this.#vmPromise) return this.#vmPromise;
    if (registeredVmFactory) {
      const p = registeredVmFactory(this.ctx, this.env);
      this.#vmPromise = p;
      p.catch(() => {
        if (this.#vmPromise === p) this.#vmPromise = null;
      });
      return p;
    }
    const stub = this.#linuxVmStub();
    if (stub) {
      const p = Promise.resolve<DoAgentToolExec>({
        exec: async (cmd, args, opts) => {
          const res = await stub.exec(cmd, args, opts);
          return {
            exitCode: res.exitCode,
            stdout: res.stdout,
            stderr: res.stderr,
          };
        },
      });
      this.#vmPromise = p;
      return p;
    }
    throw new Error(
      "No Linux guest bundle registered on CloudMachineDO (bind LINUX_VM_DO or call registerCloudMachineVmFactory with WorkerLinuxVm).",
    );
  }

  async #ensureWorkspaceDir(workspaceRoot: string): Promise<void> {
    if (!this.#hasVm()) return;
    const normalized = workspaceRoot.trim().replace(/\/+$/, "");
    if (
      !normalized ||
      normalized === "/home/agent/workspace" ||
      !normalized.startsWith("/home/agent/workspace/") ||
      this.#ensuredWorkspaceDirs.has(normalized)
    ) {
      return;
    }
    const vm = await this.#getVm();
    const res = await vm.exec("mkdir", ["-p", normalized], { timeout: 10_000 }).catch(() => null);
    if (res && (res.exitCode ?? 1) === 0) {
      this.#ensuredWorkspaceDirs.add(normalized);
    }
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

  async #reportThreadToWorkstreamOrgs(event: DoWsRpcThreadLifecycleEvent): Promise<void> {
    const machine = this.#machine;
    if (!machine) return;
    const readOrgs = () =>
      Array.from(
        new Set([
          ...this.ctx.storage.sql
            .exec<{ org_id: string }>(
              "SELECT org_id FROM d7_cloud_do_coordinator_orgs WHERE thread_id = ?",
              event.threadId,
            )
            .toArray()
            .map((r) => r.org_id),
          ...this.ctx.storage.sql
            .exec<{ org_id: string }>(
              "SELECT org_id FROM d7_cloud_do_workstream_threads WHERE thread_id = ?",
              event.threadId,
            )
            .toArray()
            .map((r) => r.org_id),
        ]),
      );
    let orgIds = readOrgs();
    if (orgIds.length === 0) {
      await this.workstreamsChanged(machine.owner).catch(() => {});
      orgIds = readOrgs();
    }
    if (orgIds.length === 0) return;

    const runtime = this.#ensureServerRuntime();
    const projection = await runtime.runPromise(
      Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        return yield* projections.getThreadProjection(event.threadId);
      }),
    );
    const title = event.title ?? projection?.thread.title ?? "";
    const branch = event.branch ?? projection?.thread.branch ?? null;
    const news: WorkstreamThreadNews = {
      status: event.status,
      ...(event.deliveryId?.startsWith(WORKSTREAM_WATCH_PREFIX)
        ? { fromWatch: true as const }
        : {}),
      finishedAt: event.status === "idle" ? (event.finishedAt ?? Date.now()) : null,
      ...(title
        ? {
            about: {
              title,
              branch,
              pullRequests: [],
            },
          }
        : {}),
    };
    const machineId = await this.#resolveMachineId(machine.owner);
    await Promise.allSettled(
      orgIds.map((org_id) => {
        const org = orgStub(this.env, org_id) as unknown as {
          recordWorkstreamThread: (
            owner: string,
            threadId: string,
            news: WorkstreamThreadNews,
            machineId?: string,
          ) => Promise<void>;
        };
        return org.recordWorkstreamThread(machine.owner, event.threadId, news, machineId);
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
    const machineId = await this.#resolveMachineId(owner);
    await Promise.allSettled(
      linkedEntries.map(async ({ orgId, threadId }) => {
        const shellThread = threadById.get(threadId);
        if (!shellThread) return;
        const status: WorkstreamThreadNews["status"] =
          shellThread.deletedAt !== null
            ? "deleted"
            : shellThread.archivedAt !== null
              ? "archived"
              : shellThread.settledAt !== null
                ? "settled"
                : shellThread.status === "running" ||
                    shellThread.status === "queued" ||
                    shellThread.status === "preparing" ||
                    shellThread.status === "starting" ||
                    shellThread.status === "waiting"
                  ? "working"
                  : shellThread.status === "failed"
                    ? "failed"
                    : "idle";
        const news: WorkstreamThreadNews = {
          status,
          finishedAt: status === "idle" ? shellThread.updatedAt.epochMilliseconds : null,
          about: {
            title: shellThread.title,
            branch: shellThread.branch,
            pullRequests: [],
          },
        };
        const org = orgStub(this.env, orgId) as unknown as {
          recordWorkstreamThread: (
            owner: string,
            threadId: string,
            news: WorkstreamThreadNews,
            machineId?: string,
          ) => Promise<void>;
        };
        await org.recordWorkstreamThread(owner, threadId, news, machineId);
      }),
    );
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
        const orgIds = new Set<string>([
          ...this.ctx.storage.sql
            .exec<{ org_id: string }>(
              "SELECT org_id FROM d7_cloud_do_coordinator_orgs WHERE thread_id = ?",
              threadId,
            )
            .toArray()
            .map((r) => r.org_id),
          ...this.ctx.storage.sql
            .exec<{ org_id: string }>(
              "SELECT org_id FROM d7_cloud_do_workstream_threads WHERE thread_id = ?",
              threadId,
            )
            .toArray()
            .map((r) => r.org_id),
        ]);
        await Promise.allSettled(
          [...orgIds].map((org_id) => {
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
      const runtime = this.#ensureServerRuntime();
      const existingProj = await runtime.runPromise(
        Effect.gen(function* () {
          const store = yield* ProjectStore.ProjectStoreV2;
          const all = yield* store.list();
          return all[0]?.projectId ?? null;
        }),
      );
      const projectId = existingProj ?? "proj-cloud-workspace";
      if (!existingProj) {
        await dispatchCloudDoCommand(rpcCtx, {
          type: "project.create",
          commandId: `cmd-coord-proj-${crypto.randomUUID().slice(0, 12)}`,
          projectId,
          title: "Cloud Workspace",
          workspaceRoot: "/home/agent/workspace",
        });
      }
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

    const activePiRows = this.ctx.storage.sql
      .exec<{ run_id: string; pi_session_id: string }>(
        "SELECT run_id, pi_session_id FROM d7_cloud_do_active_pi_runs WHERE pi_session_id <> ''",
      )
      .toArray();
    if (this.#piHarness) {
      await Promise.allSettled(
        activePiRows.map((row) =>
          this.#piHarness!.session(row.pi_session_id)
            .abort(row.run_id)
            .catch(() => false),
        ),
      );
    }
    for (const run of this.#agentLoop.listRuns()) {
      if (run.status === "queued" || run.status === "running") {
        this.#agentLoop.stopRun(run.id);
      }
    }
    this.#activeTurns.clear();
    this.#activeSessionByThread.clear();
    this.#runningRunIds.clear();
    this.#projectClones.clear();
    this.#cloneAttemptTokens.clear();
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

    const oldLifecycle = this.#lifecycle;
    const oldRuntime = this.#serverRuntime;
    this.#serverRuntime = null;
    this.#piHarness = null;
    this.#lifecycle = null;
    this.#lifecycleStarted = false;
    this.#vmPromise = null;
    this.#ensuredWorkspaceDirs.clear();
    if (oldLifecycle) {
      await oldLifecycle.disableAlarms().catch(() => {});
      await oldLifecycle.dispose().catch(() => {});
    }
    if (oldRuntime) {
      await oldRuntime.dispose().catch(() => {});
    }
    if (!registeredVmFactory) {
      await this.#linuxVmStub()
        ?.destroy()
        .catch(() => {});
    }

    this.ctx.storage.transactionSync(() => {
      const tables = this.ctx.storage.sql
        .exec<{ name: string }>(
          `SELECT name FROM sqlite_master
           WHERE type = 'table'
             AND name NOT LIKE 'sqlite_%'
             AND name NOT LIKE '_cf_%'
             AND name <> '_dockyard_migrations'
             AND name <> 'effect_sql_migrations'`,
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
    });
    if (typeof this.ctx.storage.deleteAlarm === "function") {
      await this.ctx.storage.deleteAlarm();
    }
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

  #createLifecycleHost(): DurableObject<AppEnv> {
    const baseCtx = this.ctx;
    const baseStorage = baseCtx.storage;
    const setPiAlarm = (atMs: number | Date) => {
      const ms = typeof atMs === "number" ? atMs : atMs.getTime();
      return this.#setAlarmSource("pi", ms);
    };
    const deletePiAlarm = () => this.#setAlarmSource("pi", null);
    const wrappedStorage = new Proxy(baseStorage, {
      get(target, prop, receiver) {
        if (prop === "setAlarm") return setPiAlarm;
        if (prop === "deleteAlarm") return deletePiAlarm;
        const val = Reflect.get(target, prop, receiver);
        return typeof val === "function" ? val.bind(target) : val;
      },
    });
    const wrappedCtx = new Proxy(baseCtx, {
      get(target, prop, receiver) {
        if (prop === "storage") return wrappedStorage;
        const val = Reflect.get(target, prop, receiver);
        return typeof val === "function" ? val.bind(target) : val;
      },
    });
    return new Proxy(this, {
      get(target, prop, receiver) {
        if (prop === "ctx") return wrappedCtx;
        const val = Reflect.get(target, prop, receiver);
        return typeof val === "function" ? val.bind(target) : val;
      },
    });
  }

  async #ensurePiHarness(): Promise<PiHarness> {
    if (!this.#piHarness || !this.#lifecycle) {
      const [{ PiHarness: PiHarnessCtor }, { Lifecycle: LifecycleCtor }] = await Promise.all([
        import("agents/harness/pi"),
        import("agents/lifecycle"),
      ]);
      const defaultModel = parseCloudPiModelSlug(undefined, {
        env: this.env,
        hasCodexOAuth: readCodexAccountLabel(this.#sql) !== null,
      });
      const onToolStart = (call: {
        readonly conversationId?: string;
        readonly name: string;
        readonly input: string;
      }) => {
        this.#resolveTurnContext(call.conversationId)?.onToolStart?.(call);
      };
      const onToolEnd = (call: {
        readonly conversationId?: string;
        readonly name: string;
        readonly input: string;
        readonly output: string;
        readonly exitCode?: number;
        readonly isError?: boolean;
      }) => {
        this.#resolveTurnContext(call.conversationId)?.onToolEnd?.(call);
      };
      const getActiveThreadId = (conversationId?: string) =>
        this.#resolveTurnContext(conversationId)?.threadId ?? null;
      const canMutate = (conversationId?: string) => this.#canMutateSession(conversationId);

      this.#piHarness = new PiHarnessCtor({
        agentName: "d7-cloud-do-pi",
        defaults: {
          model: { provider: defaultModel.provider, id: defaultModel.id },
        },
        harness: async ({ storage, context, instrument }) => {
          const harnessEpoch = this.#enrollmentEpoch;
          const harnessEnrollmentId = this.#readMeta("enrollment_id");
          const models = createCloudPiModels(this.env, this.#sql, {
            shouldCommitCredential: this.#makeCredentialCommitGuard(
              harnessEpoch,
              harnessEnrollmentId,
            ),
          });
          const registry = createRegistry();
          if (this.#hasVm()) {
            registry.install(
              createCloudPiLinuxExtension({
                getVm: () => this.#getVm(),
                getWorkspaceRoot: (conversationId) =>
                  this.#resolveTurnContext(conversationId)?.workspaceRoot ??
                  "/home/agent/workspace",
                getExtraEnv: () => ({
                  ...(this.env.HOTBED_URL ? { HOTBED_URL: this.env.HOTBED_URL } : {}),
                  ...(this.env.HOTBED_TOKEN ? { HOTBED_TOKEN: this.env.HOTBED_TOKEN } : {}),
                }),
                canMutate,
                onToolStart,
                onToolEnd,
              }),
            );
            registry.install(
              createCloudPiGithubWorkspaceExtension({
                env: this.env,
                getOwner: () => this.#machine?.owner ?? null,
                getWorkspaceContext: (conversationId) =>
                  this.#resolveTurnContext(conversationId)?.repoContext ?? null,
                toolPrefix: "github_",
                onToolStart,
                onToolEnd,
              }),
            );
          } else {
            registry.install(
              createCloudPiGithubWorkspaceExtension({
                env: this.env,
                getOwner: () => this.#machine?.owner ?? null,
                getWorkspaceContext: (conversationId) =>
                  this.#resolveTurnContext(conversationId)?.repoContext ?? null,
                onToolStart,
                onToolEnd,
              }),
            );
          }
          registry.install(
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
          registry.install(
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
                    return Promise.resolve(
                      JSON.parse(existing.answers_json) as ProviderUserInputAnswers,
                    );
                  } catch {
                    // Fall through to live wait.
                  }
                }
                if (!this.#wsHub.hasThreadSubscriber(threadId)) {
                  return Promise.resolve(null);
                }
                const activeRunId = this.#activeSessionByThread.get(threadId)?.runId ?? null;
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
          registry.install(
            createCloudPiForgeExtension({
              env: this.env,
              getOwner: () => this.#machine?.owner ?? null,
              canMutate,
              onToolStart,
              onToolEnd,
            }),
          );
          registry.install(
            createCloudPiBrowserExtension({
              getBrowserBinding: () => this.env.BROWSER,
              ...(this.#hasVm() ? { getVm: () => this.#getVm() } : {}),
              onToolStart,
              onToolEnd,
            }),
          );
          return Harness.open(storage, instrument({ models, registry }), context);
        },
      });
      this.#lifecycle = new LifecycleCtor<AppEnv>(this.#createLifecycleHost()).use(this.#piHarness);
    }
    if (!this.#lifecycleStarted) {
      await this.#lifecycle.start();
      this.#lifecycleStarted = true;
    }
    return this.#piHarness;
  }

  #readPendingTurnRow(runId: string): DurablePiRunRow | null {
    if (!this.#machine) return null;
    const row = this.ctx.storage.sql
      .exec<DurablePiRunRow>("SELECT * FROM d7_cloud_do_active_pi_runs WHERE run_id = ?", runId)
      .toArray()[0];
    return row ?? null;
  }

  #canExecuteTurn(runId: string): boolean {
    const row = this.#readPendingTurnRow(runId);
    return row !== null && row.state !== "cancelling";
  }

  #rowToTurnIntent(row: DurablePiRunRow): CloudDoTurnIntent {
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
      .exec<DurablePiRunRow>(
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
    void this.#wsHub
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
  }

  async #runPiDurableTurn(input: DoWsRpcTurnInput): Promise<DoWsRpcTurnResult> {
    const trimmed = input.text.trim();
    const canMutate = input.interactionMode !== "plan" && input.runtimeMode !== "approval-required";
    const runIdStr = String(input.runId);
    const expectedEpoch = this.#enrollmentEpoch;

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
      if (!this.#hasVm()) {
        return {
          text: "Shell commands (`! <cmd>`) are unavailable because no Linux guest is attached to this cloud environment.",
          failed: true,
        };
      }
      const vm = await this.#getVm();
      const rowBeforeExec = this.#readPendingTurnRow(runIdStr);
      if (
        this.#enrollmentEpoch !== expectedEpoch ||
        !rowBeforeExec ||
        rowBeforeExec.state !== "pending"
      ) {
        return { text: "", aborted: true };
      }
      const threadWorkspace = this.#resolveThreadWorkspaceSync(input.threadId);
      await this.#ensureWorkspaceDir(threadWorkspace.workspaceRoot);
      const command = trimmed.replace(/^!\s*/, "");
      const t0 = performance.now();
      const res = await vm.exec("/bin/bash", ["-c", command], {
        cwd: threadWorkspace.workspaceRoot,
        timeout: 25_000,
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

    const harness = await this.#ensurePiHarness();
    const rowAfterHarness = this.#readPendingTurnRow(runIdStr);
    if (
      this.#enrollmentEpoch !== expectedEpoch ||
      !rowAfterHarness ||
      rowAfterHarness.state !== "pending"
    ) {
      return { text: "", aborted: true };
    }
    const existingRow = this.ctx.storage.sql
      .exec<{ pi_session_id: string }>(
        "SELECT pi_session_id FROM d7_cloud_do_pi_sessions WHERE thread_id = ?",
        input.threadId,
      )
      .toArray()[0];

    const session = existingRow
      ? harness.session(existingRow.pi_session_id)
      : await harness.sessions.create({
          agent: { model: { provider: target.provider, modelId: target.id } },
        });
    if (this.#enrollmentEpoch !== expectedEpoch || !this.#machine) {
      return { text: "", aborted: true };
    }
    if (!existingRow) {
      this.ctx.storage.sql.exec(
        "INSERT OR REPLACE INTO d7_cloud_do_pi_sessions (thread_id, pi_session_id) VALUES (?, ?)",
        input.threadId,
        session.id,
      );
    }

    await session.setModel({ provider: target.provider, id: target.id });

    let toolSeq = 0;
    const activeToolIds = new Map<string, string>();
    const workspace = this.#resolveThreadWorkspaceSync(String(input.threadId));
    if (!registeredVmFactory && this.#linuxVmStub()) {
      await this.#ensureWorkspaceDir(workspace.workspaceRoot).catch(() => {});
    }
    const turnCtx: ActiveTurnContext = {
      threadId: String(input.threadId),
      runId: runIdStr,
      piSessionId: session.id,
      canMutate,
      isLiveCaller: true,
      workspaceRoot: workspace.workspaceRoot,
      repoContext: workspace.repoContext,
      onToolStart: (call) => {
        const id = `${input.runId}-t${++toolSeq}`;
        activeToolIds.set(call.input, id);
        void input.onToolExecution?.({
          id,
          name: call.name,
          input: call.input,
          status: "running",
        });
      },
      onToolEnd: (call) => {
        const id = activeToolIds.get(call.input) ?? `${input.runId}-t${++toolSeq}`;
        void input.onToolExecution?.({
          id,
          name: call.name,
          input: call.input,
          output: call.output,
          ...(call.exitCode !== undefined ? { exitCode: call.exitCode } : {}),
          status: call.isError ? "failed" : "completed",
        });
      },
    };
    this.#activeTurns.set(session.id, turnCtx);
    this.#activeSessionByThread.set(String(input.threadId), {
      piSessionId: session.id,
      runId: runIdStr,
    });

    let lastStreamed = "";
    let lastFailureDetail = "";
    let watchHandle: Awaited<ReturnType<typeof session.watch>> | null = null;
    try {
      watchHandle = await session.watch({ min: 50, max: 100 });
      watchHandle.start(async (call) => {
        if (call.kind !== "value") return;
        const live = call.value.docs["pi.live"] as LiveState | undefined;
        const failure = live?.runFailure as
          | { reason?: string; detail?: string; error?: string }
          | undefined;
        if (failure?.detail || failure?.error) {
          lastFailureDetail = failure.detail || failure.error || "";
        }
        const text =
          live?.run &&
          typeof (live.run as { streaming?: { text?: string } }).streaming?.text === "string"
            ? (live.run as { streaming?: { text?: string } }).streaming!.text!
            : "";
        if (text && text !== lastStreamed) {
          lastStreamed = text;
          await input.onAssistantDelta?.(text);
        }
      });

      // Atomically persist session.id + 'admitting' BEFORE calling Pi submit so an interrupt
      // or restart during admission never treats an admitted operation as unstarted.
      const admittedClaim = this.ctx.storage.transactionSync(() => {
        if (this.#enrollmentEpoch !== expectedEpoch || !this.#machine) return false;
        const updated = this.ctx.storage.sql
          .exec<{ run_id: string }>(
            "UPDATE d7_cloud_do_active_pi_runs SET pi_session_id = ?, state = 'admitting' WHERE run_id = ? AND state = 'pending' RETURNING run_id",
            session.id,
            runIdStr,
          )
          .toArray();
        return updated.length > 0;
      });
      if (!admittedClaim) {
        return { text: "", aborted: true };
      }

      try {
        const admitPromise = session
          .submit(input.text, { operationId: runIdStr })
          .then(() => undefined);
        this.#admittingRuns.set(runIdStr, admitPromise);
        try {
          await admitPromise;
        } finally {
          if (this.#admittingRuns.get(runIdStr) === admitPromise) {
            this.#admittingRuns.delete(runIdStr);
          }
        }

        const transitioned = this.ctx.storage.transactionSync(() => {
          if (this.#enrollmentEpoch !== expectedEpoch || !this.#machine) return false;
          const updated = this.ctx.storage.sql
            .exec<{ run_id: string }>(
              "UPDATE d7_cloud_do_active_pi_runs SET state = 'submitted' WHERE run_id = ? AND state = 'admitting' RETURNING run_id",
              runIdStr,
            )
            .toArray();
          return updated.length > 0;
        });
        if (!transitioned) {
          await session.abort(runIdStr).catch(() => false);
          await this.#setAlarmSource("recovery", Date.now() + 2_000, {
            preserveRecovery: true,
          }).catch(() => {});
          return { text: "", deferred: true };
        }

        const response = await session.wait(runIdStr);
        if (response.status !== "done") {
          const detail = lastFailureDetail;
          const isAborted = response.reason === "aborted" || response.reason === "cancelled";
          if (!isAborted) {
            console.error("[CloudMachineDO] PiDurable turn failed:", {
              model: target.slug,
              status: response.status,
              reason: response.reason,
              detail,
            });
          }
          return {
            text:
              response.text ||
              (isAborted
                ? ""
                : `PiDurable turn ended (${response.reason ?? response.status})${detail ? `: ${detail}` : "."}`),
            failed: !isAborted,
            aborted: isAborted,
          };
        }
        return { text: response.text || lastStreamed || "(completed)" };
      } catch (err) {
        // Observation or admission errors do not prove Pi failed; keep the durable row at the
        // queue head and let recovery reconcile by operationId once Pi settles.
        console.error("[CloudMachineDO] Deferring PiDurable turn reconciliation:", err);
        await this.#setAlarmSource("recovery", Date.now() + 2_000, {
          preserveRecovery: true,
        }).catch(() => {});
        return { text: "", deferred: true };
      }
    } finally {
      if (this.#activeTurns.get(session.id)?.runId === runIdStr) {
        this.#activeTurns.delete(session.id);
      }
      const currentForThread = this.#activeSessionByThread.get(String(input.threadId));
      if (currentForThread?.runId === runIdStr) {
        this.#activeSessionByThread.delete(String(input.threadId));
      }
      await watchHandle?.stop().catch(() => {});
    }
  }

  #rehydrateActivePiTurns(): void {
    const rows = this.ctx.storage.sql
      .exec<DurablePiRunRow>(
        "SELECT * FROM d7_cloud_do_active_pi_runs WHERE state IN ('admitting', 'submitted') AND pi_session_id <> '' ORDER BY created_at ASC, rowid ASC",
      )
      .toArray();
    for (const row of rows) {
      if (this.#activeTurns.has(row.pi_session_id)) continue;
      const canMutate = row.interaction_mode !== "plan" && row.runtime_mode !== "approval-required";
      const workspace = this.#resolveThreadWorkspaceSync(row.thread_id);
      this.#activeTurns.set(row.pi_session_id, {
        threadId: row.thread_id,
        runId: row.run_id,
        piSessionId: row.pi_session_id,
        canMutate,
        isLiveCaller: false,
        workspaceRoot: workspace.workspaceRoot,
        repoContext: workspace.repoContext,
      });
      if (!this.#activeSessionByThread.has(row.thread_id)) {
        this.#activeSessionByThread.set(row.thread_id, {
          piSessionId: row.pi_session_id,
          runId: row.run_id,
        });
      }
    }
  }

  async #reconcileOrphanedPiRuns(machine: CloudMachineRow): Promise<void> {
    const rows = this.ctx.storage.sql
      .exec<DurablePiRunRow>(
        "SELECT * FROM d7_cloud_do_active_pi_runs ORDER BY created_at ASC, rowid ASC",
      )
      .toArray();
    if (rows.length === 0) return;
    const rpcCtx = this.#makeRpcContext(machine);
    const harness = await this.#ensurePiHarness();
    const blockedThreads = new Set<string>();

    for (const row of rows) {
      if (blockedThreads.has(row.thread_id)) continue;

      const liveEntry = row.pi_session_id ? this.#activeTurns.get(row.pi_session_id) : undefined;
      if (
        (liveEntry?.isLiveCaller && liveEntry.runId === row.run_id) ||
        this.#runningRunIds.has(row.run_id)
      ) {
        blockedThreads.add(row.thread_id);
        continue;
      }

      const assistantMessageId = row.assistant_msg_id
        ? MessageId.make(row.assistant_msg_id)
        : undefined;
      const assistantItemId = row.assistant_item_id
        ? TurnItemId.make(row.assistant_item_id)
        : undefined;

      try {
        if (row.state === "cancelling") {
          if (row.pi_session_id) {
            await harness
              .session(row.pi_session_id)
              .abort(row.run_id)
              .catch(() => false);
            const stillPending = await harness.pending({ session: row.pi_session_id });
            if (stillPending.some((op) => op.operationId === row.run_id)) {
              // Keep cancelling row and block later turns until Pi confirms operation stopped.
              blockedThreads.add(row.thread_id);
              continue;
            }
          }
          await reconcileCloudDoRunCompletion(rpcCtx, {
            threadId: ThreadId.make(row.thread_id),
            runId: RunId.make(row.run_id),
            text: "",
            status: "interrupted",
            ...(assistantMessageId ? { assistantMessageId } : {}),
            ...(assistantItemId ? { assistantItemId } : {}),
            assistantItemOrdinal: row.assistant_item_ordinal,
          });
          if (row.pi_session_id && this.#activeTurns.get(row.pi_session_id)?.runId === row.run_id) {
            this.#activeTurns.delete(row.pi_session_id);
          }
          if (this.#activeSessionByThread.get(row.thread_id)?.runId === row.run_id) {
            this.#activeSessionByThread.delete(row.thread_id);
          }
          continue;
        }

        if (row.state === "pending") {
          blockedThreads.add(row.thread_id);
          this.#pumpThreadQueue(row.thread_id, machine);
          continue;
        }

        if (!row.pi_session_id) {
          // Admitting/submitted row without session ID cannot have been admitted; reset to pending.
          this.ctx.storage.sql.exec(
            "UPDATE d7_cloud_do_active_pi_runs SET state = 'pending', pi_session_id = '' WHERE run_id = ? AND state IN ('admitting', 'submitted')",
            row.run_id,
          );
          blockedThreads.add(row.thread_id);
          this.#pumpThreadQueue(row.thread_id, machine);
          continue;
        }

        const pendingOps = await harness.pending({ session: row.pi_session_id });
        if (pendingOps.some((op) => op.operationId === row.run_id)) {
          // Still running inside PiDurable; block later turns on this thread until it finishes.
          blockedThreads.add(row.thread_id);
          continue;
        }
        const opResult = await harness
          .session(row.pi_session_id)
          .wait(row.run_id, AbortSignal.timeout(1_000));
        if (opResult.status === "unanswered" && opResult.reason === "not_found") {
          // Crash occurred before PiDurable admitted the operation; resume from persisted intent.
          this.ctx.storage.sql.exec(
            "UPDATE d7_cloud_do_active_pi_runs SET state = 'pending', pi_session_id = '' WHERE run_id = ? AND state IN ('admitting', 'submitted')",
            row.run_id,
          );
          if (this.#activeTurns.get(row.pi_session_id)?.runId === row.run_id) {
            this.#activeTurns.delete(row.pi_session_id);
          }
          if (this.#activeSessionByThread.get(row.thread_id)?.runId === row.run_id) {
            this.#activeSessionByThread.delete(row.thread_id);
          }
          blockedThreads.add(row.thread_id);
          this.#pumpThreadQueue(row.thread_id, machine);
          continue;
        }
        let status: "completed" | "failed" | "interrupted";
        let finalText = opResult.text ?? "";
        if (opResult.status === "done") {
          status = "completed";
        } else if (opResult.reason === "aborted" || opResult.reason === "cancelled") {
          status = "interrupted";
        } else {
          status = "failed";
          if (!finalText) {
            finalText = `PiDurable turn ended (${opResult.reason ?? opResult.status}).`;
          }
        }
        await reconcileCloudDoRunCompletion(rpcCtx, {
          threadId: ThreadId.make(row.thread_id),
          runId: RunId.make(row.run_id),
          text: finalText,
          status,
          ...(assistantMessageId ? { assistantMessageId } : {}),
          ...(assistantItemId ? { assistantItemId } : {}),
          assistantItemOrdinal: row.assistant_item_ordinal,
        });
        if (this.#activeTurns.get(row.pi_session_id)?.runId === row.run_id) {
          this.#activeTurns.delete(row.pi_session_id);
        }
        if (this.#activeSessionByThread.get(row.thread_id)?.runId === row.run_id) {
          this.#activeSessionByThread.delete(row.thread_id);
        }
      } catch {
        // Keep thread blocked and let the dedicated recovery alarm retry on the next tick.
        blockedThreads.add(row.thread_id);
      }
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
    const now = Date.now();
    const machine = this.#machine;
    if (!machine) return;

    const hasPiAlarm =
      this.ctx.storage.sql
        .exec<{ source: string }>(
          "SELECT source FROM d7_cloud_do_alarm_sources WHERE source = 'pi' AND due_at <= ?",
          now,
        )
        .toArray().length > 0;
    const hasActivePiRuns =
      this.ctx.storage.sql
        .exec<{ run_id: string }>("SELECT run_id FROM d7_cloud_do_active_pi_runs LIMIT 1")
        .toArray().length > 0;

    if (this.#lifecycle || hasPiAlarm || hasActivePiRuns) {
      this.ctx.storage.sql.exec("DELETE FROM d7_cloud_do_alarm_sources WHERE source = 'pi'");
      // Rehydrate active turn contexts BEFORE Lifecycle runs any resumed tools.
      this.#rehydrateActivePiTurns();
      await this.#ensurePiHarness();
      await this.#lifecycle!.alarm();
    }

    this.ctx.storage.sql.exec("DELETE FROM d7_cloud_do_alarm_sources WHERE source = 'agent_loop'");
    await this.#agentLoop.stepNext();

    this.ctx.storage.sql.exec("DELETE FROM d7_cloud_do_alarm_sources WHERE source = 'recovery'");
    if (hasActivePiRuns) {
      await this.#reconcileOrphanedPiRuns(machine);
    }
    await this.#reconcileUndeliveredUserAnswers(machine);
    await runDueCloudScheduledTasks({
      sql: this.#sql,
      runtime: this.#ensureServerRuntime(),
      rpcCtx: this.#makeRpcContext(machine),
      onScheduledTasksChanged: () => this.#broadcastScheduledTasks(),
    }).catch(() => null);

    await this.#syncNextAlarm();
  }

  async #notifyDelegatedTaskLifecycle(event: DoWsRpcThreadLifecycleEvent): Promise<void> {
    if (event.status !== "idle" && event.status !== "failed") return;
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
    const summary = lastAssistant?.text ?? (event.status === "failed" ? "(failed)" : "(completed)");
    const nextState = event.status === "failed" ? "failed" : "result_available";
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

  #runBackgroundVmClone(
    machine: CloudMachineRow,
    input: {
      readonly projectId: ProjectId;
      readonly attemptToken: number;
      readonly workspaceRoot: string;
      readonly destinationPath: string;
      readonly spec: ParsedGitHubRepoSpec;
      readonly defaultBranch: string | null;
      readonly repository: SourceControlRepositoryInfo;
      readonly startedAt: IsoDateTime;
      readonly cleanDestinationFirst?: boolean;
    },
  ): void {
    const projectIdStr = String(input.projectId);
    const expectedEpoch = this.#enrollmentEpoch;
    const prevTask = this.#inFlightCloneTasks.get(projectIdStr) ?? Promise.resolve();
    const isCurrentAttempt = () =>
      this.#enrollmentEpoch === expectedEpoch &&
      this.#machine !== undefined &&
      this.#cloneAttemptTokens.get(projectIdStr) === input.attemptToken;

    const cleanupPartialCheckout = async (vm: DoAgentToolExec) => {
      await vm
        .exec("rm", ["-rf", "--", input.destinationPath], { timeout: 15_000 })
        .catch(() => {});
    };

    const task = prevTask
      .catch(() => {})
      .then(async () => {
        if (!isCurrentAttempt()) return;
        let vm: DoAgentToolExec | null = null;
        try {
          vm = await this.#getVm();
          if (!isCurrentAttempt()) return;
          if (input.cleanDestinationFirst) {
            await cleanupPartialCheckout(vm);
            if (!isCurrentAttempt()) return;
          }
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
          const cloneRes = await cloneGitHubRepoIntoVm({
            vm,
            linuxVmStub: registeredVmFactory ? null : this.#linuxVmStub(),
            env: this.env,
            ownerUserId: machine.owner,
            httpsUrl: input.spec.httpsUrl,
            destinationPath: input.destinationPath,
            spec: input.spec,
            ref: input.defaultBranch,
          });
          if (!isCurrentAttempt()) {
            await cleanupPartialCheckout(vm);
            return;
          }
          upsertCloudProjectRepo(this.#sql, {
            projectId: projectIdStr,
            workspaceRoot: input.workspaceRoot,
            repoRoot: input.destinationPath,
            spec: input.spec,
            defaultBranch: input.defaultBranch,
          });
          this.#emitProjectCloneSnapshot({
            projectId: input.projectId,
            remoteUrl: TrimmedNonEmptyString.make(input.spec.httpsUrl),
            destinationPath: TrimmedNonEmptyString.make(input.destinationPath),
            repository: input.repository,
            phase: "done",
            stage: "checkout",
            percent: 100,
            detail: cloneRes.detail ?? null,
            error: null,
            startedAt: input.startedAt,
            endedAt: IsoDateTime.make(new Date().toISOString()),
            sequence: NonNegativeInt.make(++this.#projectCloneSeq),
          });
          await broadcastShellUpdate(this.#makeRpcContext(machine)).catch(() => {});
        } catch (err) {
          if (!isCurrentAttempt()) {
            if (vm) await cleanupPartialCheckout(vm);
            return;
          }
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
        if (this.#hasVm()) {
          const vm = await this.#getVm();
          await cloneGitHubRepoIntoVm({
            vm,
            linuxVmStub: registeredVmFactory ? null : this.#linuxVmStub(),
            env: this.env,
            ownerUserId: machine.owner,
            httpsUrl: lookedUp.spec.httpsUrl,
            destinationPath,
            spec: lookedUp.spec,
            ref: lookedUp.defaultBranch,
          });
        }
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
        const attemptToken = (this.#cloneAttemptTokens.get(projectIdStr) ?? 0) + 1;
        this.#cloneAttemptTokens.set(projectIdStr, attemptToken);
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
            attemptToken,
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
        // Invalidate the active attempt token so any in-flight VM clone discards its output and cleans up.
        this.#cloneAttemptTokens.set(projectId, (this.#cloneAttemptTokens.get(projectId) ?? 0) + 1);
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
        const attemptToken = (this.#cloneAttemptTokens.get(projectId) ?? 0) + 1;
        this.#cloneAttemptTokens.set(projectId, attemptToken);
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
            attemptToken,
            workspaceRoot: last.workspaceRoot,
            destinationPath: last.destinationPath,
            spec: last.spec,
            defaultBranch: last.defaultBranch,
            repository: last.repository,
            startedAt,
            cleanDestinationFirst: true,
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
        const stub = registeredVmFactory ? null : this.#linuxVmStub();
        if (
          stub &&
          relSegments.length > 0 &&
          !input.relativePath.startsWith("/") &&
          !relSegments.some((segment) => segment === "." || segment === "..")
        ) {
          const trimmedCwd = input.cwd.trim().replace(/\/+$/, "");
          const baseDir =
            trimmedCwd === "/home/agent/workspace"
              ? "/home/agent/workspace"
              : normalizeCloudCloneDestinationPath(trimmedCwd, "workspace");
          const cleanRel = relSegments.join("/");
          const fullPath = `${baseDir}/${cleanRel}`;
          const vmFile = await stub.readFile(fullPath).catch(() => null);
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
              readOnly: !stub,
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
        if (!this.#hasVm()) {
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
        const trimmedCwd = input.cwd.trim().replace(/\/+$/, "");
        const baseDir =
          trimmedCwd === "/home/agent/workspace"
            ? "/home/agent/workspace"
            : normalizeCloudCloneDestinationPath(trimmedCwd, "workspace");
        const cleanRel = relSegments.join("/");
        const fullPath = `${baseDir}/${cleanRel}`;
        const parentDir = fullPath.slice(0, fullPath.lastIndexOf("/")) || baseDir;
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
        const stub = registeredVmFactory ? null : this.#linuxVmStub();
        if (stub && typeof stub.writeFile === "function") {
          await stub.writeFile(fullPath, b64);
          return { relativePath: cleanRel };
        }
        const vm = await this.#getVm();
        const initRes = await vm.exec(
          "/bin/bash",
          ["-c", 'mkdir -p "$1" && : > "$2"', "--", parentDir, fullPath],
          { timeout: 15_000 },
        );
        if ((initRes.exitCode ?? 1) !== 0) {
          throw new Error(initRes.stderr?.trim() || `Failed to create ${cleanRel}.`);
        }
        // Chunk base64 writes below Linux MAX_ARG_STRLEN (128 KiB) so large files never hit E2BIG.
        const CHUNK_SIZE = 48_000;
        for (let offset = 0; offset < b64.length; offset += CHUNK_SIZE) {
          const chunk = b64.slice(offset, offset + CHUNK_SIZE);
          const res = await vm.exec(
            "/bin/bash",
            ["-c", 'printf %s "$2" | base64 -d >> "$1"', "--", fullPath, chunk],
            { timeout: 15_000 },
          );
          if ((res.exitCode ?? 1) !== 0) {
            throw new Error(res.stderr?.trim() || `Failed to write ${cleanRel}.`);
          }
        }
        return { relativePath: cleanRel };
      },
      runTurn: (turnInput) => this.#runPiDurableTurn(turnInput),
      canExecuteTurn: (runId) => this.#canExecuteTurn(String(runId)),
      isTurnAdmitted: (runId) => {
        const row = this.#readPendingTurnRow(String(runId));
        return (
          row !== null &&
          (row.state === "admitting" || row.state === "submitted" || row.state === "cancelling")
        );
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
                .exec<{ run_id: string; pi_session_id: string; state: string }>(
                  "SELECT run_id, pi_session_id, state FROM d7_cloud_do_active_pi_runs WHERE thread_id = ? AND run_id = ?",
                  String(threadId),
                  String(runId),
                )
                .toArray()[0]
            : this.ctx.storage.sql
                .exec<{ run_id: string; pi_session_id: string; state: string }>(
                  "SELECT run_id, pi_session_id, state FROM d7_cloud_do_active_pi_runs WHERE thread_id = ? ORDER BY created_at DESC LIMIT 1",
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

        if (claimed.state === "pending") {
          // Claimed before 'admitting'; #runPiDurableTurn cannot call session.submit().
          return true;
        }
        const inFlightAdmit = this.#admittingRuns.get(claimed.run_id);
        if (inFlightAdmit) {
          await inFlightAdmit.catch(() => {});
        }
        if (!claimed.pi_session_id) {
          return true;
        }
        const harness = await this.#ensurePiHarness();
        await harness
          .session(claimed.pi_session_id)
          .abort(claimed.run_id)
          .catch(() => false);
        const stillPending = await harness.pending({ session: claimed.pi_session_id });
        if (stillPending.some((op) => op.operationId === claimed.run_id)) {
          await this.#setAlarmSource("recovery", Date.now() + 2_000, {
            preserveRecovery: true,
          }).catch(() => {});
          return false;
        }
        return true;
      },
      onThreadLifecycle: (event) => {
        const work = Promise.allSettled([
          this.#reportThreadToWorkstreamOrgs(event),
          this.#notifyDelegatedTaskLifecycle(event),
        ]);
        if (typeof this.ctx.waitUntil === "function") {
          this.ctx.waitUntil(work);
        }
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
      checkRpcAccess: (ws, tag) => {
        if (typeof ws.deserializeAttachment !== "function") return true;
        const att = ws.deserializeAttachment() as { grantedScopes?: ReadonlyArray<string> } | null;
        if (!att || !Array.isArray(att.grantedScopes)) return true;
        const required = requiredScopeForRpcTag(tag);
        if (!required) return false;
        return att.grantedScopes.includes(required);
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
    // Speculatively pre-warm the Linux guest + CladeFS handle in the background while the user
    // types their prompt, without blocking the WebSocket handshake.
    if (this.#hasVm()) {
      const warm = this.#getVm()
        .then((vm) =>
          registeredVmFactory
            ? undefined
            : vm.exec("true", [], { timeout: 15_000 }).catch(() => {}),
        )
        .catch(() => {});
      if (typeof this.ctx.waitUntil === "function") {
        this.ctx.waitUntil(warm);
      }
    }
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
