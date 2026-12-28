import { createRegistry, Harness, type LiveState } from "@earendil-works/pi-durable";
import type { PiHarness } from "agents/harness/pi";
import type { Lifecycle } from "agents/lifecycle";
import {
  AuthAccessTokenType,
  AuthStandardClientScopes,
  authScopeResponse,
} from "@t3tools/contracts/auth";
import { ThreadId, TrimmedNonEmptyString, type IsoDateTime } from "@t3tools/contracts/baseSchemas";
import {
  DOCKYARD_PROTOCOL_VERSION,
  WORKSTREAM_WATCH_PREFIX,
  type Delivery,
} from "@t3tools/contracts/dockyardProtocol";
import {
  OrchestrationV2ShellSnapshotJson,
  OrchestrationV2ThreadProjectionJson,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderAuthMethod, ProviderAuthState } from "@t3tools/contracts/providerSetup";
import type { DoSqlStorage } from "@t3tools/shared/doSqliteClient";
import { DurableObject } from "cloudflare:workers";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { DoAgentLoop, type DoAgentToolExec } from "../../../server/src/cloudflare/doAgentLoop.ts";
import { makeDoServerCoreRuntime } from "../../../server/src/cloudflare/doRuntime.ts";
import {
  CLOUD_DO_AUTH_DESCRIPTOR,
  dispatchCloudDoCommand,
  DoWsRpcHub,
  handleDoWsRpcMessage,
  makeCloudDoEnvironmentDescriptor,
  makeCloudDoServerConfig,
  type DoWsRpcContext,
  type DoWsRpcProviderAuthHandler,
  type DoWsRpcThreadLifecycleEvent,
  type DoWsRpcTurnInput,
  type DoWsRpcTurnResult,
} from "../../../server/src/cloudflare/doWsRpc.ts";
import * as EventStore from "../../../server/src/orchestration-v2/EventStore.ts";
import * as ProjectStore from "../../../server/src/orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../../../server/src/orchestration-v2/ProjectionStore.ts";
import { runSqlMigrations } from "../db/migrate.ts";
import { orgStub, userProfileStub, type AppEnv } from "../env.ts";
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
  CLOUD_THREAD_TOOLS_MIGRATIONS,
  createCloudPiThreadExtension,
  listCloudScheduledTasks,
  runDueCloudScheduledTasks,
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
  readonly use: "rpc" | "media" | "any";
  readonly expiresAt: number;
}

const BOOTSTRAP_TTL_MS = 120_000;
const ACCESS_TOKEN_TTL_MS = 3_600_000;
const WS_TICKET_TTL_MS = 60_000;
const DPOP_JTI_TTL_MS = 5 * 60_000;
const DEFAULT_SCOPE = AuthStandardClientScopes.join(" ");
const MAX_COLLAB_SOCKETS = 64;

type CollabRole = "owner" | "collaborate" | "view";
interface CollabSocketAttachment {
  readonly kind: "collab";
  readonly id: string;
  readonly threadId: string;
  readonly userId: string;
  readonly orgId: string;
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
  #activeThreadId: string | null = null;
  #activeToolCallbacks: {
    onToolStart?: (call: { readonly name: string; readonly input: string }) => void;
    onToolEnd?: (call: {
      readonly name: string;
      readonly input: string;
      readonly output: string;
      readonly exitCode?: number;
      readonly isError?: boolean;
    }) => void;
  } | null = null;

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
    ]);

    this.#agentLoop = new DoAgentLoop({
      sql: this.#sql,
      scheduleAlarm: (atMs) => this.ctx.storage.setAlarm(atMs),
      getApiKey: () => this.env.OPENAI_API_KEY,
      ...(this.env.OPENAI_BASE_URL ? { getBaseUrl: () => this.env.OPENAI_BASE_URL! } : {}),
      getVm: () => this.#getVm(),
      getHotbedEnv: () => ({
        ...(this.env.HOTBED_URL ? { HOTBED_URL: this.env.HOTBED_URL } : {}),
        ...(this.env.HOTBED_TOKEN ? { HOTBED_TOKEN: this.env.HOTBED_TOKEN } : {}),
      }),
    });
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

  async #getVm(): Promise<DoAgentToolExec> {
    if (this.#vmPromise) return this.#vmPromise;
    if (!registeredVmFactory) {
      throw new Error(
        "No Linux guest bundle registered on CloudMachineDO (call registerCloudMachineVmFactory with WorkerLinuxVm).",
      );
    }
    const p = registeredVmFactory(this.ctx, this.env);
    this.#vmPromise = p;
    p.catch(() => {
      if (this.#vmPromise === p) this.#vmPromise = null;
    });
    return p;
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
      const envId = environmentId ?? `cloud-do-${crypto.randomUUID().slice(0, 12)}`;
      this.ctx.storage.sql.exec(
        "INSERT INTO d7_cloud_machine (id, owner, environment_id, label) VALUES (1, ?, ?, ?)",
        owner,
        envId,
        label,
      );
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
          protocol: DOCKYARD_PROTOCOL_VERSION,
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
      const bytes = new TextEncoder().encode(JSON.stringify(encodeShellSnapshotJson(result)));
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    }
    if (name.startsWith("thread:")) {
      const rawId = name.slice("thread:".length).trim();
      if (!rawId) return null;
      const projection = await runtime.runPromise(
        Effect.gen(function* () {
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          return yield* projections.getThreadProjection(ThreadId.make(rawId));
        }),
      );
      if (!projection) return null;
      const bytes = new TextEncoder().encode(
        JSON.stringify(encodeThreadProjectionJson(projection)),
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
    let orgRows = this.ctx.storage.sql
      .exec<{ org_id: string }>(
        "SELECT org_id FROM d7_cloud_do_workstream_threads WHERE thread_id = ?",
        event.threadId,
      )
      .toArray();
    if (orgRows.length === 0) {
      await this.workstreamsChanged(machine.owner).catch(() => {});
      orgRows = this.ctx.storage.sql
        .exec<{ org_id: string }>(
          "SELECT org_id FROM d7_cloud_do_workstream_threads WHERE thread_id = ?",
          event.threadId,
        )
        .toArray();
    }
    if (orgRows.length === 0) return;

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
      orgRows.map(({ org_id }) => {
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

  async workstreamsChanged(owner: string): Promise<void> {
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
      commandId: `cmd-ws-${crypto.randomUUID().slice(0, 12)}`,
      threadId,
      text: delivery.text,
      deliveryId: delivery.id,
    });

    // If this is a sequenced coordinator wake (`workstream:<wsId>:...:seq:<N>`), acknowledge it on OrgDO.
    const seqMatch = /:seq:(\d+)$/.exec(delivery.id);
    if (seqMatch?.[1]) {
      const upToSeq = Number.parseInt(seqMatch[1], 10);
      if (Number.isFinite(upToSeq)) {
        const orgRows = this.ctx.storage.sql
          .exec<{ org_id: string }>(
            "SELECT org_id FROM d7_cloud_do_workstream_threads WHERE thread_id = ?",
            threadId,
          )
          .toArray();
        await Promise.allSettled(
          orgRows.map(({ org_id }) => {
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
      await dispatchCloudDoCommand(rpcCtx, {
        type: "message.dispatch",
        commandId: `cmd-coord-msg-${crypto.randomUUID().slice(0, 12)}`,
        threadId: input.threadId,
        text: input.prompt,
        modelSelection,
      });
      const cachedOrgs = await userProfileStub(this.env, owner)
        .listCachedOrgs()
        .catch(() => []);
      await Promise.allSettled(
        cachedOrgs.map(({ orgId }) => {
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
    if (this.#machine?.owner !== owner) return;
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.close(4003, "Unlinked");
      } catch {
        // Ignore already-closed sockets.
      }
    }
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("DELETE FROM d7_cloud_machine");
      this.ctx.storage.sql.exec("DELETE FROM d7_cloud_do_bootstrap");
      this.ctx.storage.sql.exec("DELETE FROM d7_cloud_do_dpop_jti");
      this.ctx.storage.sql.exec("DELETE FROM d7_cloud_do_ws_ticket");
    });
    await this.ctx.storage.deleteAlarm();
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
      providers: [buildCloudPiServerProvider(this.env, { sql: this.#sql })],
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

          const pollLoop = (async () => {
            let intervalMs = device.intervalSeconds * 1000;
            while (!flow.cancelled && Date.now() < deadlineMs) {
              await new Promise((resolve) => setTimeout(resolve, intervalMs));
              if (flow.cancelled) return;
              try {
                const res = await pollCodexDeviceAuthOnce({
                  deviceAuthId: device.deviceAuthId,
                  userCode: device.userCode,
                });
                if (flow.cancelled) return;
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
                await saveCodexOAuthCredential(this.#sql, encryptionSecret, res.credential);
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
        try {
          const cred = await exchangeCodexAuthorizationCode({
            code: parsed.code,
            verifier: flow.verifier,
          });
          await saveCodexOAuthCredential(this.#sql, encryptionSecret, cred);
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
      this.#piHarness = new PiHarnessCtor({
        agentName: "d7-cloud-do-pi",
        defaults: {
          model: { provider: defaultModel.provider, id: defaultModel.id },
        },
        harness: async ({ storage, context, instrument }) => {
          const models = createCloudPiModels(this.env, this.#sql);
          const registry = createRegistry();
          registry.install(
            createCloudPiLinuxExtension({
              getVm: () => this.#getVm(),
              getExtraEnv: () => ({
                ...(this.env.HOTBED_URL ? { HOTBED_URL: this.env.HOTBED_URL } : {}),
                ...(this.env.HOTBED_TOKEN ? { HOTBED_TOKEN: this.env.HOTBED_TOKEN } : {}),
              }),
              onToolStart: (call) => this.#activeToolCallbacks?.onToolStart?.(call),
              onToolEnd: (call) => this.#activeToolCallbacks?.onToolEnd?.(call),
            }),
          );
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
              getActiveThreadId: () => this.#activeThreadId,
              onToolStart: (call) => this.#activeToolCallbacks?.onToolStart?.(call),
              onToolEnd: (call) => this.#activeToolCallbacks?.onToolEnd?.(call),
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
              getActiveThreadId: () => this.#activeThreadId,
              getServerRuntime: () => this.#ensureServerRuntime(),
              getRpcContext: () => {
                const m = this.#machine;
                return m ? this.#makeRpcContext(m) : null;
              },
              scheduleAlarm: (atMs) => this.ctx.storage.setAlarm(atMs),
              ...(typeof this.ctx.waitUntil === "function"
                ? { waitUntil: (promise: Promise<unknown>) => this.ctx.waitUntil(promise) }
                : {}),
              onToolStart: (call) => this.#activeToolCallbacks?.onToolStart?.(call),
              onToolEnd: (call) => this.#activeToolCallbacks?.onToolEnd?.(call),
            }),
          );
          registry.install(
            createCloudPiForgeExtension({
              env: this.env,
              getOwner: () => this.#machine?.owner ?? null,
              onToolStart: (call) => this.#activeToolCallbacks?.onToolStart?.(call),
              onToolEnd: (call) => this.#activeToolCallbacks?.onToolEnd?.(call),
            }),
          );
          registry.install(
            createCloudPiBrowserExtension({
              getBrowserBinding: () => this.env.BROWSER,
              getVm: () => this.#getVm(),
              onToolStart: (call) => this.#activeToolCallbacks?.onToolStart?.(call),
              onToolEnd: (call) => this.#activeToolCallbacks?.onToolEnd?.(call),
            }),
          );
          return Harness.open(storage, instrument({ models, registry }), context);
        },
      });
      this.#lifecycle = new LifecycleCtor<AppEnv>(this).use(this.#piHarness);
    }
    if (!this.#lifecycleStarted) {
      await this.#lifecycle.start();
      this.#lifecycleStarted = true;
    }
    return this.#piHarness;
  }

  async #runPiDurableTurn(input: DoWsRpcTurnInput): Promise<DoWsRpcTurnResult> {
    const trimmed = input.text.trim();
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

    // Explicit `! <cmd>` shortcut or direct Linux 7.4 fallback when no provider credential is set yet.
    if (trimmed.startsWith("!") || !hasCredentialForTarget) {
      const vm = await this.#getVm();
      const command = trimmed.replace(/^!\s*/, "");
      const t0 = performance.now();
      const res = await vm.exec("/bin/bash", ["-c", command], {
        cwd: "/home/agent/workspace",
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
      if (!trimmed.startsWith("!")) {
        parts.push(
          `_PiDurable (${target.slug}) needs ${envVarNameForPiProvider(target.provider)} to run LLM agent turns; until then, messages run directly in Linux 7.4 bash._`,
        );
      }
      return { text: parts.join("\n\n") };
    }

    const harness = await this.#ensurePiHarness();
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
    this.#activeThreadId = String(input.threadId);
    this.#activeToolCallbacks = {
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

      const response = await session.prompt(input.text, { operationId: input.runId });
      if (response.status !== "done") {
        // Inspect the last entry or live.runFailure for the exact provider error message.
        let detail = lastFailureDetail;
        if (!detail) {
          const msgs = response.messages ?? [];
          for (let i = msgs.length - 1; i >= 0; i--) {
            const data = msgs[i]?.data as { errorMessage?: string; error?: string } | undefined;
            if (data?.errorMessage || data?.error) {
              detail = data.errorMessage || data.error || "";
              break;
            }
          }
        }
        console.error("[CloudMachineDO] PiDurable turn failed:", {
          model: target.slug,
          status: response.status,
          reason: response.reason,
          detail,
        });
        return {
          text:
            response.text ||
            `PiDurable turn ended (${response.reason ?? response.status})${detail ? `: ${detail}` : "."}`,
          failed: true,
        };
      }
      return { text: response.text || lastStreamed || "(completed)" };
    } finally {
      this.#activeThreadId = null;
      this.#activeToolCallbacks = null;
      await watchHandle?.stop().catch(() => {});
    }
  }

  override async alarm(): Promise<void> {
    if (this.#lifecycle) {
      await this.#lifecycle.alarm();
    }
    await this.#agentLoop.stepNext();
    const machine = this.#machine;
    if (machine) {
      const nextWake = await runDueCloudScheduledTasks({
        sql: this.#sql,
        runtime: this.#ensureServerRuntime(),
        rpcCtx: this.#makeRpcContext(machine),
      }).catch(() => null);
      if (nextWake !== null) {
        const currentAlarm = await this.ctx.storage.getAlarm().catch(() => null);
        if (currentAlarm === null || nextWake < currentAlarm) {
          await this.ctx.storage.setAlarm(nextWake);
        }
      }
    }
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

  #makeRpcContext(machine: CloudMachineRow): DoWsRpcContext {
    return {
      environmentId: machine.environment_id,
      label: machine.label,
      runtime: this.#ensureServerRuntime(),
      agentLoop: this.#agentLoop,
      getVm: () => this.#getVm(),
      getApiKey: () => this.env.OPENAI_API_KEY,
      getProviders: () => [buildCloudPiServerProvider(this.env, { sql: this.#sql })],
      getSettings: () => buildCloudPiServerSettings(),
      providerAuth: this.#providerAuthHandler(),
      runTurn: (turnInput) => this.#runPiDurableTurn(turnInput),
      onThreadLifecycle: (event) => {
        const work = Promise.allSettled([
          this.#reportThreadToWorkstreamOrgs(event),
          this.#notifyDelegatedTaskLifecycle(event),
        ]);
        if (typeof this.ctx.waitUntil === "function") {
          this.ctx.waitUntil(work);
        }
      },
      onThreadProjectionUpdated: (threadId, projectionJson) => {
        this.#broadcastCollabSnapshot(String(threadId), projectionJson);
      },
      getScheduledTasks: () =>
        listCloudScheduledTasks(this.#sql).map((row) => ({
          id: row.id,
          title: row.title,
          prompt: row.prompt,
          threadId: row.thread_id,
          enabled: row.enabled === 1,
          nextRunAt: row.next_run_at ? new Date(row.next_run_at).toISOString() : null,
          lastRunAt: row.last_run_at ? new Date(row.last_run_at).toISOString() : null,
          lastRunStatus: row.last_run_status,
          lastRunError: row.last_run_error,
          runCount: row.run_count,
        })),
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
    let grantedScope = requestedScope.trim() || DEFAULT_SCOPE;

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
      grantedScope = existing.scope;
    } else {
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
    // Speculatively pre-warm the Linux guest + CladeFS handle in the background while the user
    // types their prompt, without blocking the WebSocket handshake.
    if (registeredVmFactory) {
      const warm = this.#getVm().catch(() => {});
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
        role: rawRole,
        ownerUserId,
        ownerDisplayName,
      };
      this.ctx.acceptWebSocket(pair[1], ["collab", collabId, `collab-thread:${threadId}`]);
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

    if (url.pathname === "/api/auth/session" && request.method === "GET") {
      return Response.json({
        authenticated: true,
        auth: CLOUD_DO_AUTH_DESCRIPTOR,
        ...authScopeResponse(AuthStandardClientScopes),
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
        use,
        expiresAt,
      } satisfies WsTicketPayload);
      return Response.json(
        { ticket, expiresAt: new Date(expiresAt).toISOString() },
        { headers: { "Cache-Control": "no-store", Pragma: "no-cache" } },
      );
    }

    if (url.pathname === "/api/do/status" && request.method === "GET") {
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
      const threadId = url.searchParams.get("threadId") ?? undefined;
      return Response.json({ runs: this.#agentLoop.listRuns(threadId) });
    }

    if (url.pathname === "/api/do/runs" && request.method === "POST") {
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
      this.#agentLoop.stopRun(stopMatch[1]!);
      return Response.json({ ok: true });
    }

    return new Response("Not found", { status: 404 });
  }
}
