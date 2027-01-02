import type { ServerAuthDescriptor } from "@t3tools/contracts/auth";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_PROTOCOL_VERSION,
  type ExecutionEnvironmentDescriptor,
  type RepositoryIdentity,
} from "@t3tools/contracts/environment";
import {
  ProjectCloneListEvent,
  type ProjectCloneSnapshot,
  type ProjectCloneStartResult,
} from "@t3tools/contracts/projectClone";
import { Project, ProjectMutation } from "@t3tools/contracts/project";
import {
  isListedThreadLineage,
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2AppThread,
  type OrchestrationV2ThreadLaunchWorkspaceStrategy,
  OrchestrationV2ArchivedShellSnapshot,
  OrchestrationV2DomainEvent,
  OrchestrationV2OlderSettledThreadsPage,
  OrchestrationV2ShellStreamItem,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadProjectionJson,
  OrchestrationV2ThreadStreamItem,
  type OrchestrationV2UserInputQuestion,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ProviderInteractionMode,
  ProviderUserInputAnswers,
  RuntimeMode,
} from "@t3tools/contracts/providerPolicy";
import type { ProviderAuthState } from "@t3tools/contracts/providerSetup";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { ServerConfig, type ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import {
  SourceControlDiscoveryResult,
  type SourceControlRepositoryInfo,
} from "@t3tools/contracts/sourceControl";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import { planProjectCommand, type ProjectCommand } from "../orchestration-v2/ProjectCommands.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import type { DoAgentLoop, DoAgentToolExec } from "./doAgentLoop.ts";
import type { makeDoServerCoreRuntime } from "./doRuntime.ts";

const encodeServerConfig = Schema.encodeSync(Schema.toCodecJson(ServerConfig));
const encodeShellStreamItem = Schema.encodeSync(Schema.toCodecJson(OrchestrationV2ShellStreamItem));
const encodeArchivedShellSnapshot = Schema.encodeSync(
  Schema.toCodecJson(OrchestrationV2ArchivedShellSnapshot),
);
const encodeOlderSettledThreadsPage = Schema.encodeSync(
  Schema.toCodecJson(OrchestrationV2OlderSettledThreadsPage),
);
const encodeThreadStreamItem = Schema.encodeSync(
  Schema.toCodecJson(OrchestrationV2ThreadStreamItem),
);
const encodeThreadProjection = Schema.encodeSync(
  Schema.toCodecJson(OrchestrationV2ThreadProjectionJson),
);
const encodeSourceControlDiscovery = Schema.encodeSync(
  Schema.toCodecJson(SourceControlDiscoveryResult),
);
const encodeProjectCloneList = Schema.encodeSync(Schema.toCodecJson(ProjectCloneListEvent));
const decodeProjectMutation = Schema.decodeUnknownSync(Schema.toCodecJson(ProjectMutation));
const encodeProject = Schema.encodeSync(Schema.toCodecJson(Project));

const DEFAULT_PROVIDER_INSTANCE = ProviderInstanceId.make("pi");
const DEFAULT_PROVIDER_DRIVER = ProviderDriverKind.make("pi");
const DEFAULT_MODEL_SLUG = "cloudflare/@cf/deepseek-ai/deepseek-v4.1-flash-1214";

function shortRandomId(): string {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

export interface DoWsRpcThreadLifecycleEvent {
  readonly threadId: ThreadId;
  readonly status: "working" | "idle" | "failed" | "settled" | "archived" | "deleted";
  readonly deliveryId?: string | null;
  readonly finishedAt?: number | null;
}

export interface DoWsRpcTurnInput {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly text: string;
  readonly modelSelection: {
    readonly instanceId: ProviderInstanceId;
    readonly model: string;
    readonly options?: ReadonlyArray<{ readonly id: string; readonly value: string | boolean }>;
  };
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  readonly onAssistantDelta?: (text: string) => Promise<void>;
  readonly onToolExecution?: (tool: {
    readonly id: string;
    readonly name: string;
    readonly input: string;
    readonly output?: string;
    readonly exitCode?: number;
    readonly status: "running" | "completed" | "failed";
  }) => Promise<void>;
}

export interface DoWsRpcTurnResult {
  readonly text: string;
  readonly failed?: boolean;
  readonly aborted?: boolean;
  readonly deferred?: boolean;
}

export interface DoWsRpcProviderAuthHandler {
  readonly getState: (instanceId: string) => ProviderAuthState;
  readonly start: (input: {
    readonly instanceId: string;
    readonly methodId?: string;
  }) => Promise<ProviderAuthState>;
  readonly complete: (input: {
    readonly instanceId: string;
    readonly flowId: string;
    readonly callbackUrl: string;
  }) => Promise<ProviderAuthState>;
  readonly cancel: (input: {
    readonly instanceId: string;
    readonly flowId: string;
  }) => Promise<ProviderAuthState>;
  readonly logout: (input: { readonly instanceId: string }) => Promise<ProviderAuthState>;
}

export interface CloudDoTurnIntent {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly runOrdinal: number;
  readonly assistantItemOrdinal: number;
  readonly userMessageId: MessageId;
  readonly assistantMessageId: MessageId;
  readonly assistantItemId: TurnItemId;
  readonly text: string;
  readonly modelSelection: {
    readonly instanceId: ProviderInstanceId;
    readonly model: string;
    readonly options?: ReadonlyArray<{ readonly id: string; readonly value: string | boolean }>;
  };
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  readonly deliveryId?: string | null;
}

export interface DoWsRpcScheduledTasksHandler {
  readonly list: () => ReadonlyArray<unknown>;
  readonly upsert: (payload: Record<string, unknown>) => Promise<unknown>;
  readonly setEnabled: (payload: Record<string, unknown>) => Promise<unknown>;
  readonly delete: (payload: Record<string, unknown>) => Promise<unknown>;
  readonly runNow: (payload: Record<string, unknown>) => Promise<unknown>;
}

export interface DoWsRpcSourceControlHandler {
  readonly discover: () => Promise<SourceControlDiscoveryResult>;
  readonly lookupRepository: (input: {
    readonly provider: string;
    readonly repository: string;
  }) => Promise<SourceControlRepositoryInfo>;
  readonly checkAppAccess: (input: {
    readonly provider: string;
    readonly host: string;
    readonly repository: string;
  }) => Promise<{ readonly status: "covered" | "not-covered" | "signed-out" }>;
  readonly cloneRepository: (input: {
    readonly provider?: string;
    readonly repository?: string;
    readonly remoteUrl?: string;
    readonly destinationPath: string;
    readonly protocol?: "auto" | "ssh" | "https";
  }) => Promise<{
    readonly cwd: string;
    readonly remoteUrl: string;
    readonly repository: SourceControlRepositoryInfo | null;
  }>;
  readonly listProjectClones: () => ReadonlyArray<ProjectCloneSnapshot>;
  readonly startProjectClone: (input: {
    readonly projectId: string;
    readonly title: string;
    readonly createdAt: string;
    readonly provider?: string;
    readonly repository?: string;
    readonly remoteUrl?: string;
    readonly destinationPath: string;
    readonly protocol?: "auto" | "ssh" | "https";
    readonly subdirectory?: string;
  }) => Promise<ProjectCloneStartResult>;
  readonly cancelProjectClone: (projectId: string) => Promise<{ readonly applied: boolean }>;
  readonly retryProjectClone: (projectId: string) => Promise<{ readonly applied: boolean }>;
}

export interface DoWsRpcContext {
  readonly environmentId: string;
  readonly label: string;
  readonly runtime: ReturnType<typeof makeDoServerCoreRuntime>;
  readonly agentLoop: DoAgentLoop;
  readonly getVm?: () => Promise<DoAgentToolExec>;
  readonly getApiKey?: () => string | undefined;
  readonly getProviders?: () => ReadonlyArray<ServerProvider>;
  readonly getDefaultModelSelection?: () => { readonly instanceId: string; readonly model: string };
  readonly getSettings?: () => ServerSettings;
  readonly providerAuth?: DoWsRpcProviderAuthHandler;
  readonly sourceControl?: DoWsRpcSourceControlHandler;
  readonly getProjectRepositoryIdentity?: (
    projectId: string,
    workspaceRoot: string,
  ) => RepositoryIdentity | null;
  readonly onProjectDeleted?: (projectId: ProjectId) => void;
  readonly getVcsStatus?: (cwd: string) => Promise<{
    readonly isRepo: boolean;
    readonly refName: string | null;
    readonly isDefaultRef: boolean;
    readonly hasPrimaryRemote: boolean;
  }>;
  readonly listVcsRefs?: (
    cwd: string,
    query?: string,
  ) => Promise<{
    readonly refs: ReadonlyArray<{
      readonly name: string;
      readonly current: boolean;
      readonly isDefault: boolean;
      readonly worktreePath: null;
    }>;
    readonly isRepo: boolean;
    readonly hasPrimaryRemote: boolean;
  }>;
  readonly writeProjectFile?: (input: {
    readonly cwd: string;
    readonly relativePath: string;
    readonly contents: string;
    readonly encoding?: "utf8" | "base64";
  }) => Promise<{ readonly relativePath: string }>;
  readonly listProjectEntries?: (input: {
    readonly cwd: string;
    readonly directoryPath?: string;
  }) => Promise<{
    readonly entries: ReadonlyArray<{ readonly path: string; readonly kind: "file" | "directory" }>;
    readonly truncated: boolean;
  }>;
  readonly searchProjectEntries?: (input: {
    readonly cwd: string;
    readonly query: string;
    readonly limit: number;
    readonly kind?: "file" | "directory";
  }) => Promise<{
    readonly entries: ReadonlyArray<{ readonly path: string; readonly kind: "file" | "directory" }>;
    readonly truncated: boolean;
  }>;
  readonly readProjectFile?: (input: {
    readonly cwd: string;
    readonly relativePath: string;
    readonly allowMissing?: boolean;
    readonly encoding?: "utf8" | "base64";
  }) => Promise<{
    readonly relativePath: string;
    readonly contents: string;
    readonly byteLength: number;
    readonly truncated: boolean;
    readonly exists?: boolean;
    readonly readOnly?: boolean;
  }>;
  readonly runTurn?: (input: DoWsRpcTurnInput) => Promise<DoWsRpcTurnResult>;
  readonly abortRun?: (threadId: ThreadId, runId?: RunId) => Promise<boolean>;
  readonly canExecuteTurn?: (runId: RunId) => boolean;
  readonly isTurnAdmitted?: (runId: RunId) => boolean;
  readonly enqueueDurableTurn?: (intent: CloudDoTurnIntent) => void;
  readonly onTurnCommitted?: (intent: CloudDoTurnIntent) => void;
  readonly onTurnFinalized?: (runId: RunId, status: "completed" | "failed" | "interrupted") => void;
  readonly ensureRecoveryAlarm?: () => Promise<void>;
  readonly onThreadLifecycle?: (event: DoWsRpcThreadLifecycleEvent) => void;
  /** The path of a new thread's own checkout. Null if its project has no repository. */
  readonly worktreePathFor?: (projectId: ProjectId, threadId: ThreadId) => string | null;
  /** A thread has the path of `worktreePathFor` now. A new branch starts at `baseRef`. */
  readonly onWorktreeCreated?: (threadId: ThreadId, baseRef: string | null) => void;
  /** Someone has the thread on their screen. */
  readonly onThreadOpened?: (threadId: ThreadId) => void;
  /** A question was posted or answered, which no run's lifecycle tells. */
  readonly onUserInputRequestChanged?: (threadId: ThreadId) => void;
  readonly onThreadProjectionUpdated?: (
    threadId: ThreadId,
    snapshot: { readonly snapshotSequence: number; readonly projection: unknown },
  ) => void;
  readonly onRuntimeRequestResolved?: (
    threadId: ThreadId,
    requestId: string,
    answers: ProviderUserInputAnswers,
  ) => void;
  readonly onRuntimeRequestResponded?: (
    threadId: ThreadId,
    requestId: string,
    answers: ProviderUserInputAnswers,
  ) => boolean;
  readonly onRuntimeRequestDelivered?: (requestId: string) => void;
  readonly isDeliverySeen?: (deliveryId: string) => boolean;
  readonly markDeliverySeen?: (deliveryId: string) => void;
  readonly checkRpcAccess?: (
    ws: WebSocket,
    tag: string,
    payload?: Record<string, unknown>,
  ) => boolean;
  readonly getScheduledTasks?: () => ReadonlyArray<unknown>;
  readonly scheduledTasks?: DoWsRpcScheduledTasksHandler;
  readonly hub?: DoWsRpcHub;
}

interface PersistedRpcSubs {
  readonly shellSubs?: ReadonlyArray<string | number>;
  readonly threadSubs?: ReadonlyArray<readonly [string | number, string]>;
  readonly configSubs?: ReadonlyArray<string | number>;
  readonly authSubs?: ReadonlyArray<readonly [string | number, string]>;
  readonly scheduledTasksSubs?: ReadonlyArray<string | number>;
  readonly projectCloneSubs?: ReadonlyArray<string | number>;
}

interface HibernatableWebSocket extends WebSocket {
  serializeAttachment?: (attachment: unknown) => void;
  deserializeAttachment?: () => unknown;
}

function readSocketAttachment(ws: WebSocket): Record<string, unknown> {
  const hws = ws as HibernatableWebSocket;
  if (typeof hws.deserializeAttachment !== "function") return {};
  try {
    const raw: unknown = hws.deserializeAttachment();
    return raw && typeof raw === "object" ? { ...(raw as Record<string, unknown>) } : {};
  } catch {
    return {};
  }
}

export class DoWsRpcHub {
  readonly #shellSubs = new Map<WebSocket, Set<string | number>>();
  readonly #threadSubs = new Map<WebSocket, Map<string | number, string>>();
  readonly #configSubs = new Map<WebSocket, Set<string | number>>();
  readonly #authSubs = new Map<WebSocket, Map<string | number, string>>();
  readonly #scheduledTasksSubs = new Map<WebSocket, Set<string | number>>();
  readonly #projectCloneSubs = new Map<WebSocket, Set<string | number>>();
  readonly #threadQueues = new Map<string, Promise<void>>();

  /** Serializes concurrent turns targeting the same thread while keeping distinct threads parallel. */
  enqueueThreadWork(threadId: string, work: () => Promise<void>): Promise<void> {
    const prev = this.#threadQueues.get(threadId) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(work);
    this.#threadQueues.set(threadId, next);
    void next.finally(() => {
      if (this.#threadQueues.get(threadId) === next) {
        this.#threadQueues.delete(threadId);
      }
    });
    return next;
  }

  #persistSocket(ws: WebSocket): void {
    const hws = ws as HibernatableWebSocket;
    if (typeof hws.serializeAttachment !== "function") return;
    try {
      const existing = readSocketAttachment(ws);
      const rpcSubs: PersistedRpcSubs = {
        shellSubs: [...(this.#shellSubs.get(ws) ?? [])],
        threadSubs: [...(this.#threadSubs.get(ws)?.entries() ?? [])],
        configSubs: [...(this.#configSubs.get(ws) ?? [])],
        authSubs: [...(this.#authSubs.get(ws)?.entries() ?? [])],
        scheduledTasksSubs: [...(this.#scheduledTasksSubs.get(ws) ?? [])],
        projectCloneSubs: [...(this.#projectCloneSubs.get(ws) ?? [])],
      };
      hws.serializeAttachment({ ...existing, rpcSubs });
    } catch {
      // Ignore closed/test sockets without attachment support.
    }
  }

  hydrateFromSockets(sockets: ReadonlyArray<WebSocket>): void {
    for (const ws of sockets) {
      const att = readSocketAttachment(ws);
      const rpcSubs = att.rpcSubs as PersistedRpcSubs | undefined;
      if (!rpcSubs || typeof rpcSubs !== "object") continue;
      if (Array.isArray(rpcSubs.shellSubs) && rpcSubs.shellSubs.length > 0) {
        this.#shellSubs.set(ws, new Set(rpcSubs.shellSubs));
      }
      if (Array.isArray(rpcSubs.threadSubs) && rpcSubs.threadSubs.length > 0) {
        this.#threadSubs.set(ws, new Map(rpcSubs.threadSubs));
      }
      if (Array.isArray(rpcSubs.configSubs) && rpcSubs.configSubs.length > 0) {
        this.#configSubs.set(ws, new Set(rpcSubs.configSubs));
      }
      if (Array.isArray(rpcSubs.authSubs) && rpcSubs.authSubs.length > 0) {
        this.#authSubs.set(ws, new Map(rpcSubs.authSubs));
      }
      if (Array.isArray(rpcSubs.scheduledTasksSubs) && rpcSubs.scheduledTasksSubs.length > 0) {
        this.#scheduledTasksSubs.set(ws, new Set(rpcSubs.scheduledTasksSubs));
      }
      if (Array.isArray(rpcSubs.projectCloneSubs) && rpcSubs.projectCloneSubs.length > 0) {
        this.#projectCloneSubs.set(ws, new Set(rpcSubs.projectCloneSubs));
      }
    }
  }

  addShellSub(ws: WebSocket, requestId: string | number): void {
    let set = this.#shellSubs.get(ws);
    if (!set) {
      set = new Set();
      this.#shellSubs.set(ws, set);
    }
    set.add(requestId);
    this.#persistSocket(ws);
  }

  addThreadSub(ws: WebSocket, requestId: string | number, threadId: string): void {
    let map = this.#threadSubs.get(ws);
    if (!map) {
      map = new Map();
      this.#threadSubs.set(ws, map);
    }
    map.set(requestId, threadId);
    this.#persistSocket(ws);
  }

  addConfigSub(ws: WebSocket, requestId: string | number): void {
    let set = this.#configSubs.get(ws);
    if (!set) {
      set = new Set();
      this.#configSubs.set(ws, set);
    }
    set.add(requestId);
    this.#persistSocket(ws);
  }

  addProviderAuthSub(ws: WebSocket, requestId: string | number, instanceId: string): void {
    let map = this.#authSubs.get(ws);
    if (!map) {
      map = new Map();
      this.#authSubs.set(ws, map);
    }
    map.set(requestId, instanceId);
    this.#persistSocket(ws);
  }

  addScheduledTasksSub(ws: WebSocket, requestId: string | number): void {
    let set = this.#scheduledTasksSubs.get(ws);
    if (!set) {
      set = new Set();
      this.#scheduledTasksSubs.set(ws, set);
    }
    set.add(requestId);
    this.#persistSocket(ws);
  }

  addProjectCloneSub(ws: WebSocket, requestId: string | number): void {
    let set = this.#projectCloneSubs.get(ws);
    if (!set) {
      set = new Set();
      this.#projectCloneSubs.set(ws, set);
    }
    set.add(requestId);
    this.#persistSocket(ws);
  }

  removeSocket(ws: WebSocket): void {
    this.#shellSubs.delete(ws);
    this.#threadSubs.delete(ws);
    this.#configSubs.delete(ws);
    this.#authSubs.delete(ws);
    this.#scheduledTasksSubs.delete(ws);
    this.#projectCloneSubs.delete(ws);
  }

  removeRequest(ws: WebSocket, requestId: string | number): void {
    this.#shellSubs.get(ws)?.delete(requestId);
    this.#threadSubs.get(ws)?.delete(requestId);
    this.#configSubs.get(ws)?.delete(requestId);
    this.#authSubs.get(ws)?.delete(requestId);
    this.#scheduledTasksSubs.get(ws)?.delete(requestId);
    this.#projectCloneSubs.get(ws)?.delete(requestId);
    this.#persistSocket(ws);
  }

  hasThreadSubscriber(threadId: string): boolean {
    for (const map of this.#threadSubs.values()) {
      for (const tid of map.values()) {
        if (tid === threadId) return true;
      }
    }
    return false;
  }

  shellSubscribers(): Array<{ ws: WebSocket; requestId: string | number }> {
    const out: Array<{ ws: WebSocket; requestId: string | number }> = [];
    for (const [ws, ids] of this.#shellSubs) {
      for (const requestId of ids) out.push({ ws, requestId });
    }
    return out;
  }

  threadSubscribers(threadId: string): Array<{ ws: WebSocket; requestId: string | number }> {
    const out: Array<{ ws: WebSocket; requestId: string | number }> = [];
    for (const [ws, map] of this.#threadSubs) {
      for (const [requestId, tid] of map) {
        if (tid === threadId) out.push({ ws, requestId });
      }
    }
    return out;
  }

  broadcastServerConfig(config: unknown): void {
    for (const [ws, ids] of this.#configSubs) {
      for (const requestId of ids) {
        sendChunk(ws, requestId, [{ version: 1, type: "snapshot", config }]);
      }
    }
  }

  broadcastProviderAuth(instanceId: string, state: ProviderAuthState): void {
    for (const [ws, map] of this.#authSubs) {
      for (const [requestId, subscribedId] of map) {
        if (subscribedId === instanceId) {
          sendChunk(ws, requestId, [state]);
        }
      }
    }
  }

  broadcastScheduledTasks(tasks: ReadonlyArray<unknown>): void {
    for (const [ws, ids] of this.#scheduledTasksSubs) {
      for (const requestId of ids) {
        sendChunk(ws, requestId, [{ tasks, timeZone: "UTC" }]);
      }
    }
  }

  broadcastProjectClones(clones: ReadonlyArray<ProjectCloneSnapshot>): void {
    const encoded = encodeProjectCloneList(clones);
    for (const [ws, ids] of this.#projectCloneSubs) {
      for (const requestId of ids) {
        sendChunk(ws, requestId, [encoded]);
      }
    }
  }
}

export const CLOUD_DO_AUTH_DESCRIPTOR: ServerAuthDescriptor = {
  policy: "remote-reachable",
  bootstrapMethods: ["one-time-token"],
  sessionMethods: ["dpop-access-token"],
  sessionCookieName: "t3_session",
};

export function makeCloudDoEnvironmentDescriptor(
  environmentId: string,
  label: string,
): ExecutionEnvironmentDescriptor {
  return {
    environmentId: EnvironmentId.make(environmentId),
    label,
    platform: { os: "linux", arch: "other", machine: "cloud" },
    serverVersion: "0.0.0-cloud-do",
    orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
    alwaysOn: true,
    capabilities: {
      repositoryIdentity: true,
      projectCloneTracking: true,
      connectionProbe: true,
      accessTokenRenewal: true,
      worktreeLaunchWithoutBaseRef: true,
      cloudManaged: true,
    },
  };
}

function makeDefaultCloudDoProvider(): ServerProvider {
  return {
    instanceId: DEFAULT_PROVIDER_INSTANCE,
    driver: DEFAULT_PROVIDER_DRIVER,
    displayName: "Pi (Linux)",
    badgeLabel: "Linux 7.4 + CladeFS",
    enabled: true,
    installed: true,
    version: "1.11.0-durable",
    status: "ready",
    auth: {
      status: "authenticated",
      label: "Pi Durable",
    },
    checkedAt: DateTime.formatIso(DateTime.nowUnsafe()),
    models: [
      {
        slug: DEFAULT_MODEL_SLUG,
        name: "DeepSeek V4.1 Flash (1214)",
        shortName: "DeepSeek V4.1",
        subProvider: "Cloudflare Workers AI",
        isCustom: false,
        isDefault: true,
        capabilities: null,
      },
    ],
    subProviders: [{ name: "Cloudflare Workers AI" }],
    slashCommands: [],
    skills: [],
  };
}

export function makeCloudDoServerConfig(
  environmentId: string,
  label: string,
  options?: {
    readonly providers?: ReadonlyArray<ServerProvider>;
    readonly settings?: ServerSettings;
  },
): unknown {
  const providers =
    options?.providers && options.providers.length > 0
      ? [...options.providers]
      : [makeDefaultCloudDoProvider()];
  const settings = options?.settings ?? {
    ...DEFAULT_SERVER_SETTINGS,
    defaultThreadEnvMode: "local",
    addProjectBaseDirectory: "/home/agent/workspace",
    providerInstances: {
      ...DEFAULT_SERVER_SETTINGS.providerInstances,
      [DEFAULT_PROVIDER_INSTANCE]: {
        driver: DEFAULT_PROVIDER_DRIVER,
        enabled: true,
        config: { enabled: true },
      },
    },
  };
  const config: ServerConfig = {
    environment: makeCloudDoEnvironmentDescriptor(environmentId, label),
    auth: CLOUD_DO_AUTH_DESCRIPTOR,
    cwd: "/home/agent/workspace",
    scratchWorkspaceRoot: "/home/agent/workspace",
    hostname: "cloud-do",
    homeDirectory: "/home/agent",
    keybindingsConfigPath: "/home/agent/.t3/keybindings.json",
    keybindings: [],
    issues: [],
    providers,
    availableEditors: [],
    observability: {
      logsDirectoryPath: "/tmp/t3-logs",
      localTracingEnabled: false,
      otlpTracesEnabled: false,
      otlpMetricsEnabled: false,
      otlpLogsEnabled: false,
    },
    settings,
  };
  return encodeServerConfig(config);
}

interface RpcClientFrame {
  readonly _tag: string;
  readonly id?: string | number;
  readonly requestId?: string | number;
  readonly tag?: string;
  readonly payload?: Record<string, unknown>;
}

function sendJson(ws: WebSocket, msg: unknown): void {
  try {
    ws.send(JSON.stringify(msg));
  } catch {
    // Ignore closed sockets.
  }
}

function sendExitSuccess(ws: WebSocket, requestId: string | number, value: unknown): void {
  sendJson(ws, {
    _tag: "Exit",
    requestId,
    exit: { _tag: "Success", value },
  });
}

function sendExitFailure(ws: WebSocket, requestId: string | number, message: string): void {
  sendJson(ws, {
    _tag: "Exit",
    requestId,
    exit: {
      _tag: "Failure",
      cause: [{ _tag: "Die", defect: { message } }],
    },
  });
}

function sendChunk(
  ws: WebSocket,
  requestId: string | number,
  values: ReadonlyArray<unknown>,
): void {
  if (values.length === 0) return;
  sendJson(ws, {
    _tag: "Chunk",
    requestId,
    values,
  });
}

/** Ensures a default `/home/agent/workspace` project exists in DO SQLite so the D7 sidebar is immediately usable. */
async function ensureDefaultWorkspaceProject(
  runtime: ReturnType<typeof makeDoServerCoreRuntime>,
  defaultModel?: { readonly instanceId: string; readonly model: string },
): Promise<void> {
  await runtime.runPromise(
    Effect.gen(function* () {
      const projectStore = yield* ProjectStore.ProjectStoreV2;
      const sink = yield* EventSink.EventSinkV2;
      const existing = yield* projectStore.list();
      if (existing.length > 0) return;
      const now = yield* DateTime.now;
      const projectId = ProjectId.make("cloud-do-workspace");
      const planned = planProjectCommand({
        command: {
          type: "project.create",
          commandId: CommandId.make("seed-workspace-project"),
          projectId,
          title: "workspace",
          workspaceRoot: "/home/agent/workspace",
          defaultModelSelection: {
            instanceId: ProviderInstanceId.make(
              defaultModel?.instanceId ?? DEFAULT_PROVIDER_INSTANCE,
            ),
            model: defaultModel?.model ?? DEFAULT_MODEL_SLUG,
          },
        },
        state: { project: undefined, workspaceOwner: undefined },
        eventId: EventId.make("evt-seed-workspace-project"),
        now,
      });
      if (planned._tag === "Success") {
        yield* sink.commitProjectCommand({
          commandId: CommandId.make("seed-workspace-project"),
          projectId,
          commandType: "project.create",
          acceptedAt: now,
          event: planned.success,
        });
      }
    }),
  );
}

async function buildShellSnapshotItems(ctx: DoWsRpcContext) {
  await ensureDefaultWorkspaceProject(ctx.runtime, ctx.getDefaultModelSelection?.());
  const eventLogId = `cloud-do-${ctx.environmentId}`;
  const result = await ctx.runtime.runPromise(
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const projectStore = yield* ProjectStore.ProjectStoreV2;
      const eventStore = yield* EventStore.EventStoreV2;
      const shell = yield* projections.getShellSnapshot();
      const projects = yield* projectStore.listShells();
      const seq = yield* eventStore.latestSequence();
      return { shell, projects, seq };
    }),
  );
  const projectsWithIdentity = ctx.getProjectRepositoryIdentity
    ? result.projects.map((project) => {
        const identity = ctx.getProjectRepositoryIdentity!(
          String(project.id),
          project.workspaceRoot,
        );
        return identity ? { ...project, repositoryIdentity: identity } : project;
      })
    : result.projects;
  const snapshotItem = encodeShellStreamItem({
    kind: "snapshot",
    snapshot: {
      ...result.shell,
      eventLogId,
      projects: projectsWithIdentity,
    },
  });
  const syncedItem = encodeShellStreamItem({
    kind: "synchronized",
    throughSequence: result.seq,
    eventLogId,
  });
  return { snapshotItem, syncedItem, seq: result.seq };
}

async function buildThreadSnapshotItems(ctx: DoWsRpcContext, threadId: ThreadId) {
  const eventLogId = `cloud-do-${ctx.environmentId}`;
  const result = await ctx.runtime.runPromise(
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const eventStore = yield* EventStore.EventStoreV2;
      const projection = yield* projections.getThreadProjection(threadId);
      const seq = yield* eventStore.latestSequence();
      return { projection, seq };
    }),
  );
  const items: Array<unknown> = [];
  if (result.projection) {
    items.push(
      encodeThreadStreamItem({
        kind: "snapshot",
        snapshotSequence: result.seq,
        projection: result.projection,
      }),
    );
  }
  items.push(
    encodeThreadStreamItem({
      kind: "synchronized",
      eventLogId,
    }),
  );
  return items;
}

export async function broadcastShellUpdate(ctx: DoWsRpcContext): Promise<void> {
  if (!ctx.hub) return;
  const subs = ctx.hub.shellSubscribers();
  if (subs.length === 0) return;
  const { snapshotItem } = await buildShellSnapshotItems(ctx);
  for (const { ws, requestId } of subs) {
    sendChunk(ws, requestId, [snapshotItem]);
  }
}

async function broadcastThreadUpdate(ctx: DoWsRpcContext, threadId: ThreadId): Promise<void> {
  const subs = ctx.hub?.threadSubscribers(threadId) ?? [];
  if (subs.length === 0 && !ctx.onThreadProjectionUpdated) return;
  const result = await ctx.runtime.runPromise(
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const eventStore = yield* EventStore.EventStoreV2;
      const projection = yield* projections.getThreadProjection(threadId);
      const seq = yield* eventStore.latestSequence();
      return { projection, seq };
    }),
  );
  if (!result.projection) return;
  if (ctx.onThreadProjectionUpdated) {
    ctx.onThreadProjectionUpdated(threadId, {
      snapshotSequence: result.seq,
      projection: encodeThreadProjection(result.projection),
    });
  }
  if (subs.length === 0) return;
  const item = encodeThreadStreamItem({
    kind: "snapshot",
    snapshotSequence: result.seq,
    projection: result.projection,
  });
  for (const { ws, requestId } of subs) {
    sendChunk(ws, requestId, [item]);
  }
}

export async function executeCloudDoTurn(
  ctx: DoWsRpcContext,
  input: CloudDoTurnIntent,
): Promise<void> {
  if (ctx.canExecuteTurn && !ctx.canExecuteTurn(input.runId)) {
    return;
  }
  const assistantMsgId = input.assistantMessageId;
  const assistantItemId = input.assistantItemId;
  const startedAt = DateTime.nowUnsafe();
  let replyText = "";
  let failed = false;
  let aborted = false;
  let nextToolOrdinal = input.assistantItemOrdinal;
  const toolOrdinals = new Map<string, number>();

  const persistStreamingAssistant = async (partialText: string) => {
    const now = DateTime.nowUnsafe();
    await ctx.runtime.runPromise(
      Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        yield* sink.write({
          events: [
            {
              id: EventId.make(`evt-msg-delta-${shortRandomId()}`),
              type: "message.updated",
              threadId: input.threadId,
              providerInstanceId: input.modelSelection.instanceId,
              occurredAt: now,
              payload: {
                id: assistantMsgId,
                threadId: input.threadId,
                runId: input.runId,
                nodeId: null,
                createdBy: "agent",
                creationSource: "provider",
                role: "assistant",
                text: partialText,
                streaming: true,
                attachments: [],
                createdAt: startedAt,
                updatedAt: now,
              },
            },
            {
              id: EventId.make(`evt-titem-delta-${shortRandomId()}`),
              type: "turn-item.updated",
              threadId: input.threadId,
              runId: input.runId,
              providerInstanceId: input.modelSelection.instanceId,
              occurredAt: now,
              payload: {
                id: assistantItemId,
                threadId: input.threadId,
                runId: input.runId,
                nodeId: null,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: nextToolOrdinal + 100,
                status: "running",
                title: null,
                startedAt,
                completedAt: null,
                updatedAt: now,
                type: "assistant_message",
                messageId: assistantMsgId,
                text: partialText,
                streaming: true,
              },
            },
          ],
        });
      }),
    );
    await broadcastThreadUpdate(ctx, input.threadId);
  };

  const persistToolExecution = async (tool: {
    readonly id: string;
    readonly name: string;
    readonly input: string;
    readonly output?: string;
    readonly exitCode?: number;
    readonly status: "running" | "completed" | "failed";
  }) => {
    let ordinal = toolOrdinals.get(tool.id);
    if (ordinal === undefined) {
      ordinal = nextToolOrdinal++;
      toolOrdinals.set(tool.id, ordinal);
    }
    const now = DateTime.nowUnsafe();
    await ctx.runtime.runPromise(
      Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        yield* sink.write({
          events: [
            {
              id: EventId.make(`evt-tool-${shortRandomId()}`),
              type: "turn-item.updated",
              threadId: input.threadId,
              runId: input.runId,
              providerInstanceId: input.modelSelection.instanceId,
              occurredAt: now,
              payload: {
                id: TurnItemId.make(`item-tool-${tool.id}`),
                threadId: input.threadId,
                runId: input.runId,
                nodeId: null,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal,
                status: tool.status,
                title: tool.name,
                startedAt,
                completedAt: tool.status === "running" ? null : now,
                updatedAt: now,
                type: "command_execution",
                input: tool.input,
                ...(tool.output !== undefined ? { output: tool.output } : {}),
                ...(tool.exitCode !== undefined ? { exitCode: tool.exitCode } : {}),
              },
            },
          ],
        });
      }),
    );
    await broadcastThreadUpdate(ctx, input.threadId);
  };

  try {
    if (ctx.runTurn) {
      const result = await ctx.runTurn({
        threadId: input.threadId,
        runId: input.runId,
        text: input.text,
        modelSelection: input.modelSelection,
        runtimeMode: input.runtimeMode,
        interactionMode: input.interactionMode,
        onAssistantDelta: persistStreamingAssistant,
        onToolExecution: persistToolExecution,
      });
      if (result.deferred) {
        return;
      }
      replyText = result.text;
      failed = result.failed === true;
      aborted = result.aborted === true;
    } else if (ctx.getVm) {
      const vm = await ctx.getVm();
      const command = input.text.trim().replace(/^!\s*/, "");
      const t0 = performance.now();
      const res = await vm.exec("/bin/bash", ["-c", command], {
        cwd: "/home/agent/workspace",
        timeout: 25_000,
      });
      const elapsedMs = Math.round(performance.now() - t0);
      const parts: string[] = [];
      parts.push(
        `Ran in **Linux 7.4 (\`--mode separate\`, CladeFS DO)** (exit \`${res.exitCode ?? 0}\`, ${elapsedMs} ms):`,
      );
      if (res.stdout) parts.push("```\n" + res.stdout.trimEnd() + "\n```");
      if (res.stderr) parts.push("**stderr:**\n```\n" + res.stderr.trimEnd() + "\n```");
      if (!res.stdout && !res.stderr) parts.push("_(no output)_");
      replyText = parts.join("\n\n");
    } else {
      replyText = "No Cloud turn handler or Linux guest configured on this `CloudMachineDO` yet.";
    }
  } catch (err) {
    if (ctx.isTurnAdmitted?.(input.runId)) {
      await ctx.ensureRecoveryAlarm?.().catch(() => {});
      return;
    }
    failed = true;
    replyText = `Error executing turn: ${err instanceof Error ? err.message : String(err)}`;
  }

  const finalAssistantOrdinal = Math.max(input.assistantItemOrdinal, nextToolOrdinal + 100);
  const finishedAt = DateTime.nowUnsafe();
  const finalized = await ctx.runtime.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sink = yield* EventSink.EventSinkV2;
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const proj = yield* projections.getThreadProjection(input.threadId);
          const existingRun = proj?.runs.find((r) => r.id === input.runId);
          if (
            !existingRun ||
            (existingRun.status !== "running" && existingRun.status !== "queued")
          ) {
            ctx.onTurnFinalized?.(
              input.runId,
              existingRun?.status === "completed"
                ? "completed"
                : existingRun?.status === "failed"
                  ? "failed"
                  : "interrupted",
            );
            return { committed: false as const, alreadyInterrupted: true };
          }
          const alreadyInterrupted = aborted;
          const finalRunStatus = alreadyInterrupted
            ? "interrupted"
            : failed
              ? "failed"
              : "completed";
          const events: Array<OrchestrationV2DomainEvent> = [];
          const existingAsstMsg = proj?.messages.find((m) => m.id === assistantMsgId);
          const effectiveText =
            replyText.trim().length > 0 ? replyText : (existingAsstMsg?.text ?? "");
          if (effectiveText.trim().length > 0 || !alreadyInterrupted || existingAsstMsg) {
            events.push(
              {
                id: EventId.make(`evt-msg-${shortRandomId()}`),
                type: "message.updated",
                threadId: input.threadId,
                providerInstanceId: input.modelSelection.instanceId,
                occurredAt: finishedAt,
                payload: {
                  id: assistantMsgId,
                  threadId: input.threadId,
                  runId: input.runId,
                  nodeId: null,
                  createdBy: "agent",
                  creationSource: "provider",
                  role: "assistant",
                  text: effectiveText,
                  streaming: false,
                  attachments: [],
                  createdAt: startedAt,
                  updatedAt: finishedAt,
                },
              },
              {
                id: EventId.make(`evt-titem-asst-${shortRandomId()}`),
                type: "turn-item.updated",
                threadId: input.threadId,
                runId: input.runId,
                providerInstanceId: input.modelSelection.instanceId,
                occurredAt: finishedAt,
                payload: {
                  id: assistantItemId,
                  threadId: input.threadId,
                  runId: input.runId,
                  nodeId: null,
                  providerThreadId: null,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: finalAssistantOrdinal,
                  status: alreadyInterrupted ? "cancelled" : failed ? "failed" : "completed",
                  title: null,
                  startedAt,
                  completedAt: finishedAt,
                  updatedAt: finishedAt,
                  type: "assistant_message",
                  messageId: assistantMsgId,
                  text: effectiveText,
                  streaming: false,
                },
              },
            );
          }
          events.push({
            id: EventId.make(`evt-run-done-${shortRandomId()}`),
            type: "run.updated",
            threadId: input.threadId,
            runId: input.runId,
            providerInstanceId: input.modelSelection.instanceId,
            occurredAt: finishedAt,
            payload: {
              id: input.runId,
              threadId: input.threadId,
              ordinal: input.runOrdinal,
              providerInstanceId: input.modelSelection.instanceId,
              modelSelection: input.modelSelection,
              providerThreadId: null,
              userMessageId: input.userMessageId,
              rootNodeId: null,
              activeAttemptId: null,
              status: finalRunStatus,
              queuePosition: null,
              requestedAt: startedAt,
              startedAt,
              completedAt: finishedAt,
              checkpointId: null,
              contextHandoffId: null,
            },
          });
          yield* sink.write({ events });
          ctx.onTurnFinalized?.(input.runId, finalRunStatus);
          return { committed: true as const, alreadyInterrupted };
        }),
      );
    }),
  );

  if (!finalized.committed) return;
  await broadcastThreadUpdate(ctx, input.threadId);
  await broadcastShellUpdate(ctx);
  ctx.onThreadLifecycle?.({
    threadId: input.threadId,
    status: !finalized.alreadyInterrupted && failed ? "failed" : "idle",
    deliveryId: input.deliveryId ?? null,
    finishedAt: finishedAt.epochMilliseconds,
  });
}

/** Finalizes an in-flight Orchestration V2 run recovered after a Durable Object cold eviction. */
export async function reconcileCloudDoRunCompletion(
  ctx: DoWsRpcContext,
  input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly text: string;
    readonly status: "completed" | "failed" | "interrupted";
    readonly assistantMessageId?: MessageId;
    readonly assistantItemId?: TurnItemId;
    readonly assistantItemOrdinal?: number;
  },
): Promise<boolean> {
  const finishedAt = DateTime.nowUnsafe();
  const updated = await ctx.runtime.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sink = yield* EventSink.EventSinkV2;
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const proj = yield* projections.getThreadProjection(input.threadId);
          const run = proj?.runs.find((r) => r.id === input.runId);
          if (!run || (run.status !== "running" && run.status !== "queued")) {
            ctx.onTurnFinalized?.(
              input.runId,
              run?.status === "completed"
                ? "completed"
                : run?.status === "failed"
                  ? "failed"
                  : "interrupted",
            );
            return false;
          }
          const existingItem = proj?.turnItems.find(
            (item) => item.runId === input.runId && item.type === "assistant_message",
          );
          const existingMsg = proj?.messages.find(
            (m) =>
              m.runId === input.runId &&
              m.role === "assistant" &&
              (input.assistantMessageId === undefined || m.id === input.assistantMessageId),
          );
          const assistantMsgId =
            input.assistantMessageId ??
            (existingItem?.type === "assistant_message" ? existingItem.messageId : undefined) ??
            existingMsg?.id ??
            MessageId.make(`msg-asst-${shortRandomId()}`);
          const assistantItemId =
            input.assistantItemId ??
            existingItem?.id ??
            TurnItemId.make(`item-asst-${shortRandomId()}`);
          const ordinal =
            input.assistantItemOrdinal ??
            existingItem?.ordinal ??
            (proj?.turnItems.length ?? 0) + 1;
          const finalText = input.text.trim().length > 0 ? input.text : (existingMsg?.text ?? "");
          const events: Array<OrchestrationV2DomainEvent> = [];
          if (
            finalText.trim().length > 0 ||
            existingItem !== undefined ||
            existingMsg !== undefined
          ) {
            events.push(
              {
                id: EventId.make(`evt-rec-msg-${shortRandomId()}`),
                type: "message.updated",
                threadId: input.threadId,
                providerInstanceId: run.providerInstanceId,
                occurredAt: finishedAt,
                payload: {
                  id: assistantMsgId,
                  threadId: input.threadId,
                  runId: input.runId,
                  nodeId: null,
                  createdBy: "agent",
                  creationSource: "provider",
                  role: "assistant",
                  text: finalText,
                  streaming: false,
                  attachments: [],
                  createdAt: run.startedAt ?? finishedAt,
                  updatedAt: finishedAt,
                },
              },
              {
                id: EventId.make(`evt-rec-item-${shortRandomId()}`),
                type: "turn-item.updated",
                threadId: input.threadId,
                runId: input.runId,
                providerInstanceId: run.providerInstanceId,
                occurredAt: finishedAt,
                payload: {
                  id: assistantItemId,
                  threadId: input.threadId,
                  runId: input.runId,
                  nodeId: null,
                  providerThreadId: null,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal,
                  status:
                    input.status === "interrupted"
                      ? "cancelled"
                      : input.status === "failed"
                        ? "failed"
                        : "completed",
                  title: null,
                  startedAt: run.startedAt ?? finishedAt,
                  completedAt: finishedAt,
                  updatedAt: finishedAt,
                  type: "assistant_message",
                  messageId: assistantMsgId,
                  text: finalText,
                  streaming: false,
                },
              },
            );
          }
          events.push({
            id: EventId.make(`evt-rec-run-${shortRandomId()}`),
            type: "run.updated",
            threadId: input.threadId,
            runId: input.runId,
            providerInstanceId: run.providerInstanceId,
            occurredAt: finishedAt,
            payload: {
              ...run,
              status: input.status,
              completedAt: finishedAt,
            },
          });
          yield* sink.write({ events });
          ctx.onTurnFinalized?.(input.runId, input.status);
          return true;
        }),
      );
    }),
  );
  if (!updated) return false;
  await broadcastThreadUpdate(ctx, input.threadId);
  await broadcastShellUpdate(ctx);
  ctx.onThreadLifecycle?.({
    threadId: input.threadId,
    status: input.status === "failed" ? "failed" : "idle",
    finishedAt: finishedAt.epochMilliseconds,
  });
  return true;
}

/** Emits a real Orchestration V2 `user_input_request` turn item & pending runtime request. */
export async function emitCloudUserInputQuestion(
  ctx: DoWsRpcContext,
  input: {
    readonly threadId: ThreadId;
    readonly requestId: string;
    readonly questions: ReadonlyArray<OrchestrationV2UserInputQuestion>;
  },
): Promise<void> {
  const now = DateTime.nowUnsafe();
  const runtimeRequestId = RuntimeRequestId.make(input.requestId);
  const requestNodeId = NodeId.make(`node-req-${shortRandomId()}`);
  const turnItemId = TurnItemId.make(`item-req-${shortRandomId()}`);
  await ctx.runtime.runPromise(
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sink = yield* EventSink.EventSinkV2;
      const proj = yield* projections.getThreadProjection(input.threadId);
      if (!proj) return;
      if (proj.runtimeRequests.some((r) => r.id === runtimeRequestId)) {
        return;
      }
      const latestRun = proj.runs.at(-1) ?? null;
      const runId = latestRun?.id ?? null;
      const providerInstanceId = proj.thread.providerInstanceId;
      const ordinal = proj.turnItems.length + 1;
      yield* sink.write({
        events: [
          {
            id: EventId.make(`evt-req-node-${shortRandomId()}`),
            type: "node.updated",
            threadId: input.threadId,
            ...(runId ? { runId } : {}),
            nodeId: requestNodeId,
            providerInstanceId,
            occurredAt: now,
            payload: {
              id: requestNodeId,
              threadId: input.threadId,
              runId,
              parentNodeId: null,
              rootNodeId: requestNodeId,
              kind: "user_input_request",
              status: "waiting",
              countsForRun: false,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              runtimeRequestId,
              checkpointScopeId: null,
              startedAt: now,
              completedAt: null,
            },
          },
          {
            id: EventId.make(`evt-req-state-${shortRandomId()}`),
            type: "runtime-request.updated",
            threadId: input.threadId,
            ...(runId ? { runId } : {}),
            nodeId: requestNodeId,
            providerInstanceId,
            occurredAt: now,
            payload: {
              id: runtimeRequestId,
              nodeId: requestNodeId,
              providerTurnId: null,
              nativeRequestRef: null,
              kind: "user_input",
              status: "pending",
              responseCapability: { type: "message" },
              createdAt: now,
              resolvedAt: null,
            },
          },
          {
            id: EventId.make(`evt-req-item-${shortRandomId()}`),
            type: "turn-item.updated",
            threadId: input.threadId,
            ...(runId ? { runId } : {}),
            nodeId: requestNodeId,
            providerInstanceId,
            occurredAt: now,
            payload: {
              id: turnItemId,
              threadId: input.threadId,
              runId,
              nodeId: requestNodeId,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal,
              status: "waiting",
              title: input.questions[0]?.header ?? "Question",
              startedAt: now,
              completedAt: null,
              updatedAt: now,
              type: "user_input_request",
              requestId: runtimeRequestId,
              questions: [...input.questions],
              responseMode: "message",
            },
          },
        ],
      });
    }),
  );
  await broadcastThreadUpdate(ctx, input.threadId);
  await broadcastShellUpdate(ctx);
  ctx.onUserInputRequestChanged?.(input.threadId);
}

/** Resolves or marks inactive a pending Orchestration V2 `user_input` request on a cloud thread. */
export async function updateCloudUserInputQuestion(
  ctx: DoWsRpcContext,
  input: {
    readonly threadId: ThreadId;
    readonly requestId: string;
    readonly action: "resolve" | "keep_open";
    readonly answers?: ProviderUserInputAnswers;
    readonly commandId?: CommandId;
  },
): Promise<boolean> {
  const now = DateTime.nowUnsafe();
  const runtimeRequestId = RuntimeRequestId.make(input.requestId);
  const changed = await ctx.runtime.runPromise(
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sink = yield* EventSink.EventSinkV2;
      const proj = yield* projections.getThreadProjection(input.threadId);
      if (!proj) return false;
      const existingReq = proj.runtimeRequests.find((r) => r.id === runtimeRequestId);
      if (!existingReq || existingReq.status !== "pending") return false;
      const existingItem = proj.turnItems.find(
        (item) => item.type === "user_input_request" && item.requestId === runtimeRequestId,
      );
      const existingNode = proj.nodes.find((n) => n.id === existingReq.nodeId);
      const providerInstanceId = proj.thread.providerInstanceId;
      const runId = existingNode?.runId ?? null;
      const events: Array<OrchestrationV2DomainEvent> = [];
      if (input.action === "keep_open") {
        events.push({
          id: EventId.make(`evt-req-keep-${shortRandomId()}`),
          type: "runtime-request.updated",
          threadId: input.threadId,
          ...(runId ? { runId } : {}),
          nodeId: existingReq.nodeId,
          providerInstanceId,
          occurredAt: now,
          payload: {
            ...existingReq,
            inactiveAt: now,
          },
        });
      } else {
        const answers = input.answers ?? {};
        events.push({
          id: EventId.make(`evt-req-res-${shortRandomId()}`),
          type: "runtime-request.updated",
          threadId: input.threadId,
          ...(runId ? { runId } : {}),
          nodeId: existingReq.nodeId,
          providerInstanceId,
          occurredAt: now,
          payload: {
            ...existingReq,
            status: "resolved",
            resolvedAt: now,
            answers,
          },
        });
        if (existingNode) {
          events.push({
            id: EventId.make(`evt-req-nres-${shortRandomId()}`),
            type: "node.updated",
            threadId: input.threadId,
            ...(runId ? { runId } : {}),
            nodeId: existingNode.id,
            providerInstanceId,
            occurredAt: now,
            payload: {
              ...existingNode,
              status: "completed",
              completedAt: now,
            },
          });
        }
        if (existingItem && existingItem.type === "user_input_request") {
          const questionTextById: Record<string, string> = {};
          for (const q of existingItem.questions) {
            questionTextById[q.id] = q.question;
          }
          events.push({
            id: EventId.make(`evt-req-ires-${shortRandomId()}`),
            type: "turn-item.updated",
            threadId: input.threadId,
            ...(runId ? { runId } : {}),
            nodeId: existingReq.nodeId,
            providerInstanceId,
            occurredAt: now,
            payload: {
              ...existingItem,
              status: "completed",
              completedAt: now,
              updatedAt: now,
              questionAnswer: {
                requestId: TrimmedNonEmptyString.make(input.requestId),
                questionTextById,
                answers,
                attachmentsByQuestionId: {},
              },
            },
          });
        }
      }
      if (input.commandId) {
        const sql = yield* SqlClient.SqlClient;
        return yield* sql.withTransaction(
          Effect.gen(function* () {
            const { committed } = yield* sink.commitCommand({
              commandId: input.commandId!,
              threadId: input.threadId,
              commandType: "runtime-request.respond",
              acceptedAt: now,
              events,
              effects: [],
            });
            if (committed && input.action === "resolve") {
              ctx.onRuntimeRequestResolved?.(input.threadId, input.requestId, input.answers ?? {});
            }
            return committed;
          }),
        );
      }
      yield* sink.write({ events });
      return true;
    }),
  );
  if (changed) {
    await broadcastThreadUpdate(ctx, input.threadId);
    await broadcastShellUpdate(ctx);
  }
  return changed;
}

export async function dispatchCloudDoCommand(
  ctx: DoWsRpcContext,
  cmd: Record<string, unknown>,
): Promise<{ sequence: number }> {
  return handleDispatchCommand(ctx, cmd);
}

function readCloudProject(
  ctx: DoWsRpcContext,
  projectId: ProjectId,
): Promise<ProjectStore.ProjectRow | null> {
  return ctx.runtime.runPromise(
    Effect.gen(function* () {
      const store = yield* ProjectStore.ProjectStoreV2;
      return Option.getOrNull(yield* store.get(projectId, { includeDeleted: true }));
    }),
  );
}

type CloudProjectDeletion = Extract<ProjectMutation, { readonly type: "project.delete" }>;

/** The project's threads, or an error if the person who confirmed the removal had not seen them all. */
function readThreadsToDelete(
  ctx: DoWsRpcContext,
  { projectId, force, expectedThreadIds, snapshotSequence }: CloudProjectDeletion,
): Promise<ReadonlyArray<ThreadId>> {
  return ctx.runtime.runPromise(
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const eventStore = yield* EventStore.EventStoreV2;
      const shell = yield* projections.getShellSnapshot({ projectId });
      const threads = [...shell.threads, ...shell.archivedThreads];
      if (threads.length > 0 && force !== true) {
        throw new Error("The project still has threads. Delete them first.");
      }
      if (expectedThreadIds !== undefined && snapshotSequence !== undefined) {
        const expected = new Set(expectedThreadIds);
        for (const thread of shell.threads) {
          if (expected.has(thread.id) || !isListedThreadLineage(thread.lineage)) continue;
          if ((yield* eventStore.latestSequence({ threadId: thread.id })) > snapshotSequence) {
            throw new Error(
              "The project has new threads since removal was confirmed. Review them and try again.",
            );
          }
        }
      }
      return threads.map((thread) => thread.id);
    }),
  );
}

async function mutateCloudProject(
  ctx: DoWsRpcContext,
  mutation: ProjectMutation,
): Promise<Project> {
  const { commandId, projectId } = mutation;
  if (mutation.type === "project.create") {
    throw new Error("Dockyard Cloud adds projects by cloning a GitHub repository.");
  }
  if (mutation.type === "project.update") {
    const { workspaceRoot, trackedFolders, trackFolders, untrackFolders, ...changes } = mutation;
    if ([workspaceRoot, trackedFolders, trackFolders, untrackFolders].some(Boolean)) {
      throw new Error("Dockyard Cloud cannot change the folders of a project.");
    }
    await handleDispatchCommand(ctx, { ...changes, type: "project.meta.update" });
  } else {
    if ((await readCloudProject(ctx, projectId))?.deletedAt === null) {
      // Threads go first, so a removal that stops halfway can be repeated.
      for (const threadId of await readThreadsToDelete(ctx, mutation)) {
        await handleDispatchCommand(ctx, {
          type: "thread.delete",
          commandId: `${commandId}:delete-thread:${threadId}`,
          threadId,
        });
      }
    }
    await handleDispatchCommand(ctx, { type: "project.delete", commandId, projectId });
    ctx.onProjectDeleted?.(projectId);
  }
  const row = await readCloudProject(ctx, projectId);
  if (row === null) throw new Error("The project was not found.");
  const { projectId: id, hasCustomTitle: _, ...project } = row;
  return {
    ...project,
    id,
    repositoryIdentity: ctx.getProjectRepositoryIdentity?.(id, row.workspaceRoot) ?? null,
  };
}

/** The project for threads that name none. It can be removed, and its id is then not used again. */
export async function ensureCloudWorkspaceProject(ctx: DoWsRpcContext): Promise<ProjectId> {
  const existing = await ctx.runtime.runPromise(
    Effect.gen(function* () {
      const store = yield* ProjectStore.ProjectStoreV2;
      const byRoot = yield* store.findActiveByWorkspaceRoot("/home/agent/workspace");
      if (Option.isSome(byRoot)) return byRoot.value.projectId;
      const all = yield* store.list();
      return all[0]?.projectId ?? null;
    }),
  );
  if (existing) return existing;
  const projectId = ProjectId.make(`proj-${shortRandomId()}`);
  await handleDispatchCommand(ctx, {
    type: "project.create",
    commandId: `cmd-${projectId}`,
    projectId,
    title: "Cloud Workspace",
    workspaceRoot: "/home/agent/workspace",
  });
  return projectId;
}

const isUnfinishedRun = (run: OrchestrationV2Run): boolean =>
  run.status === "running" || run.status === "queued";

/** What ends a run, and the answer it was writing, when someone stops it. */
function interruptRunEvents(
  proj: OrchestrationV2ThreadProjection,
  run: OrchestrationV2Run,
  now: DateTime.Utc,
): ReadonlyArray<OrchestrationV2DomainEvent> {
  const about = {
    threadId: proj.thread.id,
    providerInstanceId: run.providerInstanceId,
    occurredAt: now,
  };
  const events: Array<OrchestrationV2DomainEvent> = [];
  const message = proj.messages.find(
    (m) => m.runId === run.id && m.role === "assistant" && m.streaming,
  );
  if (message) {
    events.push({
      ...about,
      id: EventId.make(`evt-int-msg-${shortRandomId()}`),
      type: "message.updated",
      payload: { ...message, streaming: false, updatedAt: now },
    });
  }
  const item = proj.turnItems.find(
    (i) => i.runId === run.id && i.type === "assistant_message" && i.streaming,
  );
  if (item?.type === "assistant_message") {
    events.push({
      ...about,
      id: EventId.make(`evt-int-item-${shortRandomId()}`),
      type: "turn-item.updated",
      runId: run.id,
      payload: { ...item, status: "cancelled", streaming: false, completedAt: now, updatedAt: now },
    });
  }
  events.push({
    ...about,
    id: EventId.make(`evt-int-${shortRandomId()}`),
    type: "run.updated",
    runId: run.id,
    payload: { ...run, status: "interrupted", completedAt: now },
  });
  return events;
}

/** Deletes a thread together with its unfinished runs, so that nothing goes on in it, or reports about it, later. */
async function deleteCloudThread(
  ctx: DoWsRpcContext,
  input: {
    readonly threadId: ThreadId;
    readonly commandId: CommandId;
    readonly onlyIfUnused: boolean;
    readonly now: DateTime.Utc;
  },
): Promise<{ readonly sequence: number }> {
  const { threadId, commandId, onlyIfUnused, now } = input;
  const readRuns = Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    return (yield* projections.getThreadProjection(threadId))?.runs ?? [];
  });
  if (!onlyIfUnused) {
    // The last one first: the end of a run starts the one that waits behind it.
    for (const run of (await ctx.runtime.runPromise(readRuns)).filter(isUnfinishedRun).reverse()) {
      await ctx.abortRun?.(threadId, run.id);
    }
  }
  const { sequence, changed } = await ctx.runtime.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sink = yield* EventSink.EventSinkV2;
      const eventStore = yield* EventStore.EventStoreV2;
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const proj = yield* projections.getThreadProjection(threadId);
          if (!proj || (onlyIfUnused && (proj.runs.length > 0 || proj.messages.length > 0))) {
            return { sequence: yield* eventStore.latestSequence(), changed: false };
          }
          const unfinished = proj.runs.filter(isUnfinishedRun);
          const { receipt, committed } = yield* sink.commitCommand({
            commandId,
            threadId,
            commandType: "thread.delete",
            acceptedAt: now,
            events: [
              ...unfinished.flatMap((run) => interruptRunEvents(proj, run, now)),
              {
                id: EventId.make(`evt-mut-${shortRandomId()}`),
                type: "thread.deleted",
                threadId,
                providerInstanceId: proj.thread.providerInstanceId,
                occurredAt: now,
                payload: { ...proj.thread, updatedAt: now, deletedAt: now },
              },
            ],
            effects: [],
          });
          for (const run of unfinished) ctx.onTurnFinalized?.(run.id, "interrupted");
          return { sequence: receipt.resultSequence, changed: committed };
        }),
      );
    }),
  );
  if (changed) {
    await broadcastThreadUpdate(ctx, threadId);
    await broadcastShellUpdate(ctx);
    ctx.onThreadLifecycle?.({ threadId, status: "deleted" });
  }
  return { sequence };
}

async function handleDispatchCommand(
  ctx: DoWsRpcContext,
  cmd: Record<string, unknown>,
): Promise<{ sequence: number }> {
  const type = typeof cmd.type === "string" ? cmd.type : "";
  const commandId = CommandId.make(
    typeof cmd.commandId === "string" ? cmd.commandId : `cmd-${shortRandomId()}`,
  );
  const now = DateTime.nowUnsafe();

  if (type === "project.create" || type === "project.meta.update" || type === "project.delete") {
    const { seq, committed } = await ctx.runtime.runPromise(
      Effect.gen(function* () {
        const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
        const priorReceipt = yield* receipts.getProjectByCommandId(commandId);
        if (Option.isSome(priorReceipt)) {
          return { seq: priorReceipt.value.resultSequence, committed: false };
        }
        const projectStore = yield* ProjectStore.ProjectStoreV2;
        const sink = yield* EventSink.EventSinkV2;
        const projectId = ProjectId.make(String(cmd.projectId));
        const existingOpt = yield* projectStore.get(projectId, { includeDeleted: true });
        const workspaceRoot =
          typeof cmd.workspaceRoot === "string" ? cmd.workspaceRoot : "/home/agent/workspace";
        const ownerOpt = yield* projectStore.findActiveByWorkspaceRoot(workspaceRoot);
        const planned = planProjectCommand({
          command: cmd as unknown as ProjectCommand,
          state: {
            project: Option.isSome(existingOpt) ? existingOpt.value : undefined,
            workspaceOwner: Option.isSome(ownerOpt) ? ownerOpt.value : undefined,
          },
          eventId: EventId.make(`evt-proj-${shortRandomId()}`),
          now,
        });
        if (planned._tag === "Failure") {
          return yield* planned.failure;
        }
        const res = yield* sink.commitProjectCommand({
          commandId,
          projectId,
          commandType: type,
          acceptedAt: now,
          event: planned.success,
        });
        return { seq: res.receipt.resultSequence, committed: res.committed };
      }),
    );
    if (committed) {
      await broadcastShellUpdate(ctx);
    }
    return { sequence: seq };
  }

  // Short-circuit duplicate thread commands via their receipt before entering commitCommand
  // (avoids EventSink.existingCommandResult running buffered Streams inside DO transactionSync).
  const existingThreadReceipt = await ctx.runtime.runPromise(
    Effect.gen(function* () {
      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      return yield* receipts.getByCommandId(commandId);
    }),
  );
  if (Option.isSome(existingThreadReceipt)) {
    if (type === "message.dispatch" || type === "runtime-request.respond") {
      await ctx.ensureRecoveryAlarm?.().catch(() => {});
    }
    return { sequence: existingThreadReceipt.value.resultSequence };
  }

  // A thread works in a worktree of its own, unless the command names another place.
  const baseRef = typeof cmd.baseRef === "string" ? cmd.baseRef : null;
  const newWorktreePath = (projectId: ProjectId, threadId: ThreadId) =>
    cmd.worktreePath === undefined ? (ctx.worktreePathFor?.(projectId, threadId) ?? null) : null;

  if (type === "thread.create") {
    const threadId = ThreadId.make(String(cmd.threadId));
    const projectId = ProjectId.make(String(cmd.projectId));
    const ownWorktreePath = newWorktreePath(projectId, threadId);
    const defaultSel = ctx.getDefaultModelSelection?.();
    const rawSelection =
      (cmd.modelSelection as {
        instanceId?: string;
        model?: string;
        options?: ReadonlyArray<{ readonly id: string; readonly value: string | boolean }>;
      }) ?? {};
    const instanceId = ProviderInstanceId.make(
      rawSelection.instanceId || defaultSel?.instanceId || "pi",
    );
    const model = rawSelection.model || defaultSel?.model || DEFAULT_MODEL_SLUG;
    const thread: OrchestrationV2AppThread = {
      createdBy: "user",
      creationSource: "web",
      id: threadId,
      projectId,
      title: (typeof cmd.title === "string" && cmd.title.trim()) || "New Thread",
      providerInstanceId: instanceId,
      modelSelection: {
        instanceId,
        model,
        ...(Array.isArray(rawSelection.options) ? { options: rawSelection.options } : {}),
      },
      runtimeMode:
        cmd.runtimeMode === "approval-required" ||
        cmd.runtimeMode === "auto-accept-edits" ||
        cmd.runtimeMode === "auto" ||
        cmd.runtimeMode === "full-access"
          ? cmd.runtimeMode
          : "full-access",
      interactionMode: cmd.interactionMode === "plan" ? "plan" : "default",
      branch: typeof cmd.branch === "string" ? (cmd.branch as never) : null,
      worktreePath:
        typeof cmd.worktreePath === "string" ? (cmd.worktreePath as never) : ownWorktreePath,
      activeProviderThreadId: null,
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: threadId,
      },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: now,
      deletedAt: null,
    };
    const { receipt, committed } = await ctx.runtime.runPromise(
      Effect.gen(function* () {
        const store = yield* ProjectStore.ProjectStoreV2;
        const project = Option.getOrNull(yield* store.get(projectId, { includeDeleted: true }));
        if (project && project.deletedAt !== null) {
          throw new Error(`The project "${project.title}" was removed.`);
        }
        const sink = yield* EventSink.EventSinkV2;
        return yield* sink.commitCommand({
          commandId,
          threadId,
          commandType: type,
          acceptedAt: now,
          events: [
            {
              id: EventId.make(`evt-thr-${shortRandomId()}`),
              type: "thread.created",
              threadId,
              providerInstanceId: instanceId,
              occurredAt: now,
              payload: thread,
            },
          ],
          effects: [],
        });
      }),
    );
    if (committed) {
      if (ownWorktreePath) ctx.onWorktreeCreated?.(threadId, baseRef);
      await broadcastShellUpdate(ctx);
    }
    return { sequence: receipt.resultSequence };
  }

  if (type === "message.dispatch") {
    const threadId = ThreadId.make(String(cmd.threadId));
    const deliveryId = typeof cmd.deliveryId === "string" ? cmd.deliveryId : null;
    if (deliveryId && ctx.isDeliverySeen?.(deliveryId)) {
      const latest = await ctx.runtime.runPromise(
        Effect.gen(function* () {
          const eventStore = yield* EventStore.EventStoreV2;
          return yield* eventStore.latestSequence();
        }),
      );
      return { sequence: latest };
    }
    const messageId = MessageId.make(
      typeof cmd.messageId === "string" ? cmd.messageId : `msg-usr-${shortRandomId()}`,
    );
    const text = typeof cmd.text === "string" ? cmd.text : "";
    const runId = RunId.make(`run-${shortRandomId()}`);
    const defaultSel = ctx.getDefaultModelSelection?.();

    // Arm recovery alarm BEFORE committing the turn intent so a crash right after commit
    // (before broadcasts or queue kick) still wakes recovery on an idle machine.
    await ctx.ensureRecoveryAlarm?.().catch(() => {});

    const { seq, committed, intent } = await ctx.runtime.runPromise(
      Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const sink = yield* EventSink.EventSinkV2;
        const proj = yield* projections.getThreadProjection(threadId);
        const existingThread = proj?.thread;
        if (existingThread && existingThread.deletedAt !== null) {
          throw new Error(`The thread "${existingThread.title}" was deleted.`);
        }
        const rawSel = cmd.modelSelection as
          | {
              instanceId?: string;
              model?: string;
              options?: ReadonlyArray<{ readonly id: string; readonly value: string | boolean }>;
            }
          | undefined;
        const instanceId = ProviderInstanceId.make(
          rawSel?.instanceId ??
            existingThread?.modelSelection.instanceId ??
            defaultSel?.instanceId ??
            "pi",
        );
        const model =
          rawSel?.model ??
          existingThread?.modelSelection.model ??
          defaultSel?.model ??
          DEFAULT_MODEL_SLUG;
        const selection = {
          instanceId,
          model,
          ...(Array.isArray(rawSel?.options) ? { options: rawSel.options } : {}),
        };
        const resolvedRuntimeMode: RuntimeMode =
          cmd.runtimeMode === "approval-required" ||
          cmd.runtimeMode === "auto-accept-edits" ||
          cmd.runtimeMode === "auto" ||
          cmd.runtimeMode === "full-access"
            ? cmd.runtimeMode
            : (existingThread?.runtimeMode ?? "full-access");
        const resolvedInteractionMode: ProviderInteractionMode =
          cmd.interactionMode === "plan" || cmd.interactionMode === "default"
            ? cmd.interactionMode
            : (existingThread?.interactionMode ?? "default");
        const nextOrdinal = (proj?.runs.length ?? 0) + 1;
        const nextItemOrdinal = (proj?.turnItems.length ?? 0) + 1;
        const userItemId = TurnItemId.make(`item-usr-${shortRandomId()}`);
        const events: Array<OrchestrationV2DomainEvent> = [];

        // Auto-title thread from first message if still generic
        if (
          existingThread &&
          (existingThread.title === "New Thread" || existingThread.title === "New thread") &&
          text.trim().length > 0
        ) {
          events.push({
            id: EventId.make(`evt-title-${shortRandomId()}`),
            type: "thread.metadata-updated",
            threadId,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: {
              ...existingThread,
              title: text.trim().slice(0, 64),
              updatedAt: now,
            },
          });
        }

        events.push(
          {
            id: EventId.make(`evt-umsg-${shortRandomId()}`),
            type: "message.updated",
            threadId,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: {
              id: messageId,
              threadId,
              runId,
              nodeId: null,
              createdBy: "user",
              creationSource: "web",
              role: "user",
              text,
              streaming: false,
              attachments: [],
              createdAt: now,
              updatedAt: now,
            },
          },
          {
            id: EventId.make(`evt-titem-usr-${shortRandomId()}`),
            type: "turn-item.updated",
            threadId,
            runId,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: {
              id: userItemId,
              threadId,
              runId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: nextItemOrdinal,
              status: "completed",
              title: null,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "user_message",
              createdBy: "user",
              creationSource: "web",
              messageId,
              inputIntent: "turn_start",
              text,
              attachments: [],
            },
          },
          {
            id: EventId.make(`evt-run-${shortRandomId()}`),
            type: "run.created",
            threadId,
            runId,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: {
              id: runId,
              threadId,
              ordinal: nextOrdinal,
              providerInstanceId: instanceId,
              modelSelection: selection,
              providerThreadId: null,
              userMessageId: messageId,
              rootNodeId: null,
              activeAttemptId: null,
              status: "running",
              queuePosition: null,
              requestedAt: now,
              startedAt: now,
              completedAt: null,
              checkpointId: null,
              contextHandoffId: null,
            },
          },
        );

        const assistantMessageId = MessageId.make(`msg-asst-${shortRandomId()}`);
        const assistantItemId = TurnItemId.make(`item-asst-${shortRandomId()}`);
        const sql = yield* SqlClient.SqlClient;
        const intent: CloudDoTurnIntent = {
          threadId,
          runId,
          runOrdinal: nextOrdinal,
          assistantItemOrdinal: nextItemOrdinal + 1,
          userMessageId: messageId,
          assistantMessageId,
          assistantItemId,
          text,
          modelSelection: selection,
          runtimeMode: resolvedRuntimeMode,
          interactionMode: resolvedInteractionMode,
          deliveryId,
        };
        const res = yield* sql.withTransaction(
          Effect.gen(function* () {
            const committedRes = yield* sink.commitCommand({
              commandId,
              threadId,
              commandType: type,
              acceptedAt: now,
              events,
              effects: [],
            });
            if (committedRes.committed) {
              if (deliveryId) {
                ctx.markDeliverySeen?.(deliveryId);
              }
              ctx.onTurnCommitted?.(intent);
            }
            return committedRes;
          }),
        );
        return {
          seq: res.receipt.resultSequence,
          committed: res.committed,
          intent,
        };
      }),
    );

    if (!committed) {
      return { sequence: seq };
    }

    await broadcastThreadUpdate(ctx, threadId);
    await broadcastShellUpdate(ctx);
    ctx.onThreadLifecycle?.({
      threadId,
      status: "working",
      deliveryId,
    });

    // Serialize turns on the same thread through the durable FIFO queue when available.
    if (ctx.enqueueDurableTurn) {
      ctx.enqueueDurableTurn(intent);
    } else if (ctx.hub) {
      void ctx.hub.enqueueThreadWork(String(threadId), () => executeCloudDoTurn(ctx, intent));
    } else {
      void executeCloudDoTurn(ctx, intent);
    }

    return { sequence: seq };
  }

  if (type === "thread.delete" && typeof cmd.threadId === "string") {
    return deleteCloudThread(ctx, {
      threadId: ThreadId.make(cmd.threadId),
      commandId,
      onlyIfUnused: cmd.onlyIfUnused === true,
      now,
    });
  }

  if (type === "run.interrupt" && typeof cmd.threadId === "string") {
    const threadId = ThreadId.make(cmd.threadId);
    const requestedRunId = typeof cmd.runId === "string" ? RunId.make(cmd.runId) : undefined;
    const activeRun = await ctx.runtime.runPromise(
      Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const proj = yield* projections.getThreadProjection(threadId);
        if (!proj) return null;
        const match = requestedRunId
          ? proj.runs.find((r) => r.id === requestedRunId)
          : [...proj.runs].reverse().find(isUnfinishedRun);
        return match && isUnfinishedRun(match) ? match : null;
      }),
    );
    if (activeRun && ctx.abortRun) {
      const aborted = await ctx.abortRun(threadId, activeRun.id);
      if (!aborted) {
        throw new Error(`Could not abort active run ${activeRun.id} on thread ${threadId}.`);
      }
    }
    const seq = await ctx.runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const sink = yield* EventSink.EventSinkV2;
        const eventStore = yield* EventStore.EventStoreV2;
        return yield* sql.withTransaction(
          Effect.gen(function* () {
            const proj = yield* projections.getThreadProjection(threadId);
            if (!proj) return yield* eventStore.latestSequence();
            const runToInterrupt = activeRun
              ? proj.runs.find((r) => r.id === activeRun.id)
              : undefined;
            if (!runToInterrupt || !isUnfinishedRun(runToInterrupt)) {
              return yield* eventStore.latestSequence();
            }
            const { receipt } = yield* sink.commitCommand({
              commandId,
              threadId,
              commandType: type,
              acceptedAt: now,
              events: interruptRunEvents(proj, runToInterrupt, now),
              effects: [],
            });
            ctx.onTurnFinalized?.(runToInterrupt.id, "interrupted");
            return receipt.resultSequence;
          }),
        );
      }),
    );
    await broadcastThreadUpdate(ctx, threadId);
    await broadcastShellUpdate(ctx);
    ctx.onThreadLifecycle?.({
      threadId,
      status: "idle",
      finishedAt: now.epochMilliseconds,
    });
    return { sequence: seq };
  }

  if (type === "runtime-request.respond" && typeof cmd.threadId === "string") {
    const threadId = ThreadId.make(cmd.threadId);
    const requestId = typeof cmd.requestId === "string" ? cmd.requestId : "";
    if (!requestId) {
      throw new Error("runtime-request.respond requires requestId.");
    }
    const answers =
      cmd.answers && typeof cmd.answers === "object"
        ? (cmd.answers as ProviderUserInputAnswers)
        : {};
    // Arm recovery alarm BEFORE committing delivered = 0 so a crash during broadcasts
    // or live wake cannot strand the answer on an idle machine.
    await ctx.ensureRecoveryAlarm?.().catch(() => {});
    const resolved = await updateCloudUserInputQuestion(ctx, {
      threadId,
      requestId,
      action: "resolve",
      answers,
      commandId,
    });
    if (resolved) {
      const consumedByLiveWaiter =
        ctx.onRuntimeRequestResponded?.(threadId, requestId, answers) ?? false;
      if (!consumedByLiveWaiter) {
        const summary = Object.entries(answers)
          .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(", ") : String(v)}`)
          .join("\n");
        if (summary) {
          await handleDispatchCommand(ctx, {
            type: "message.dispatch",
            commandId: `cmd-req-ans-${requestId}`,
            threadId,
            text: `[Answer to question ${requestId}]\n${summary}`,
          });
        }
        ctx.onRuntimeRequestDelivered?.(requestId);
      }
      // Last, so that a thread whose next turn begins with the answer is never told to be at rest.
      ctx.onUserInputRequestChanged?.(threadId);
    }
    const latest = await ctx.runtime.runPromise(
      Effect.gen(function* () {
        const eventStore = yield* EventStore.EventStoreV2;
        return yield* eventStore.latestSequence();
      }),
    );
    return { sequence: latest };
  }

  if (type === "thread.persistent-identity.assume" && typeof cmd.threadId === "string") {
    const threadId = ThreadId.make(cmd.threadId);
    const sourceThreadId =
      typeof cmd.sourceThreadId === "string" ? ThreadId.make(cmd.sourceThreadId) : null;
    if (!sourceThreadId || sourceThreadId === threadId) {
      throw new Error("thread.persistent-identity.assume requires a distinct sourceThreadId.");
    }
    const seq = await ctx.runtime.runPromise(
      Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const sink = yield* EventSink.EventSinkV2;
        const targetProj = yield* projections.getThreadProjection(threadId);
        const sourceProj = yield* projections.getThreadProjection(sourceThreadId);
        if (
          !targetProj ||
          !sourceProj?.thread.persistentIdentity ||
          targetProj.thread.persistentIdentity ||
          sourceProj.thread.deletedAt !== null ||
          targetProj.thread.deletedAt !== null ||
          targetProj.thread.archivedAt !== null ||
          sourceProj.thread.lineage.parentThreadId !== null ||
          targetProj.thread.lineage.parentThreadId !== null
        ) {
          throw new Error("Move an existing identity to an active, unassigned top-level thread.");
        }
        const identity = sourceProj.thread.persistentIdentity;
        const inheritedWatches = sourceProj.thread.mcpEventWatches ?? [];
        const mergedWatches = [
          ...(targetProj.thread.mcpEventWatches ?? []),
          ...inheritedWatches.filter(
            (w) => !(targetProj.thread.mcpEventWatches ?? []).some((e) => e.id === w.id),
          ),
        ];
        const { receipt } = yield* sink.commitCommand({
          commandId,
          threadId,
          commandType: type,
          acceptedAt: now,
          events: [
            {
              id: EventId.make(`evt-id-clear-${shortRandomId()}`),
              type: "thread.metadata-updated",
              threadId: sourceThreadId,
              providerInstanceId: sourceProj.thread.providerInstanceId,
              occurredAt: now,
              payload: {
                ...sourceProj.thread,
                persistentIdentity: null,
                mcpEventWatches: [],
                updatedAt: now,
              },
            },
            {
              id: EventId.make(`evt-id-move-${shortRandomId()}`),
              type: "thread.metadata-updated",
              threadId,
              providerInstanceId: targetProj.thread.providerInstanceId,
              occurredAt: now,
              payload: {
                ...targetProj.thread,
                persistentIdentity: identity,
                mcpEventWatches: mergedWatches,
                updatedAt: now,
              },
            },
          ],
          effects: [],
        });
        return receipt.resultSequence;
      }),
    );
    await broadcastThreadUpdate(ctx, sourceThreadId);
    await broadcastThreadUpdate(ctx, threadId);
    await broadcastShellUpdate(ctx);
    return { sequence: seq };
  }

  // Handle common thread lifecycle mutations cleanly
  if (typeof cmd.threadId === "string") {
    const threadId = ThreadId.make(cmd.threadId);
    let ownWorktreePath: string | null = null;
    const { seq, changed } = await ctx.runtime.runPromise(
      Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const sink = yield* EventSink.EventSinkV2;
        const eventStore = yield* EventStore.EventStoreV2;
        const proj = yield* projections.getThreadProjection(threadId);
        if (!proj) return { seq: yield* eventStore.latestSequence(), changed: false };
        const thread = proj.thread;
        let eventType: OrchestrationV2DomainEvent["type"] | null = null;
        let nextThread: OrchestrationV2AppThread = { ...thread, updatedAt: now };

        if (type === "thread.visit") {
          eventType = "thread.visited";
          nextThread = { ...nextThread, lastVisitedAt: now };
        } else if (type === "thread.archive") {
          eventType = "thread.archived";
          nextThread = { ...nextThread, archivedAt: now };
        } else if (type === "thread.unarchive") {
          eventType = "thread.unarchived";
          nextThread = { ...nextThread, archivedAt: null };
        } else if (type === "thread.settle") {
          eventType = "thread.settled";
          nextThread = { ...nextThread, settledAt: now, settledOverride: "settled" };
        } else if (type === "thread.unsettle") {
          eventType = "thread.unsettled";
          nextThread = { ...nextThread, settledAt: null, settledOverride: "active" };
        } else if (type === "thread.pin") {
          eventType = "thread.metadata-updated";
          nextThread = { ...nextThread, pinnedAt: now };
        } else if (type === "thread.unpin") {
          eventType = "thread.metadata-updated";
          nextThread = { ...nextThread, pinnedAt: null };
        } else if (type === "thread.snooze") {
          eventType = "thread.metadata-updated";
          const until =
            typeof cmd.snoozedUntil === "string"
              ? DateTime.makeUnsafe(cmd.snoozedUntil)
              : DateTime.add(now, { hours: 1 });
          nextThread = { ...nextThread, snoozedUntil: until };
        } else if (type === "thread.unsnooze") {
          eventType = "thread.metadata-updated";
          nextThread = { ...nextThread, snoozedUntil: null };
        } else if (type === "thread.interaction-mode.set") {
          if (cmd.interactionMode !== "plan" && cmd.interactionMode !== "default") {
            throw new Error(`Unsupported interactionMode: ${String(cmd.interactionMode)}`);
          }
          eventType = "thread.metadata-updated";
          nextThread = { ...nextThread, interactionMode: cmd.interactionMode };
        } else if (type === "thread.runtime-mode.set") {
          if (cmd.runtimeMode !== "full-access") {
            throw new Error(
              `CloudMachineDO only supports full-access runtimeMode (received ${String(cmd.runtimeMode)}).`,
            );
          }
          eventType = "thread.metadata-updated";
          nextThread = { ...nextThread, runtimeMode: cmd.runtimeMode };
        } else if (type === "thread.model-selection.set") {
          const sel = cmd.modelSelection as
            | {
                instanceId?: string;
                model?: string;
                options?: ReadonlyArray<{ readonly id: string; readonly value: string | boolean }>;
              }
            | undefined;
          if (!sel?.instanceId || !sel?.model) {
            throw new Error("thread.model-selection.set requires instanceId and model.");
          }
          const instanceId = ProviderInstanceId.make(sel.instanceId);
          eventType = "thread.metadata-updated";
          nextThread = {
            ...nextThread,
            providerInstanceId: instanceId,
            modelSelection: {
              instanceId,
              model: sel.model,
              ...(Array.isArray(sel.options) ? { options: sel.options } : {}),
            },
          };
        } else if (type === "thread.metadata.update") {
          if (cmd.launch === true) {
            ownWorktreePath = newWorktreePath(thread.projectId, threadId);
            nextThread = {
              ...nextThread,
              worktreePath:
                typeof cmd.worktreePath === "string"
                  ? (cmd.worktreePath as never)
                  : (ownWorktreePath as never),
            };
          }
          eventType = "thread.metadata-updated";
          if (typeof cmd.title === "string" && cmd.title.trim()) {
            nextThread = { ...nextThread, title: cmd.title.trim() };
          }
          if (cmd.branch === null || (typeof cmd.branch === "string" && cmd.branch.trim())) {
            nextThread = {
              ...nextThread,
              branch: cmd.branch === null ? null : (cmd.branch.trim() as never),
            };
          }
        } else if (type === "thread.persistent-identity.set") {
          eventType = "thread.metadata-updated";
          if (cmd.persistentIdentity === null) {
            nextThread = { ...nextThread, persistentIdentity: null };
          } else if (cmd.persistentIdentity && typeof cmd.persistentIdentity === "object") {
            nextThread = {
              ...nextThread,
              persistentIdentity:
                cmd.persistentIdentity as OrchestrationV2AppThread["persistentIdentity"],
            };
          } else if (cmd.patch && typeof cmd.patch === "object" && thread.persistentIdentity) {
            nextThread = {
              ...nextThread,
              persistentIdentity: {
                ...thread.persistentIdentity,
                ...(cmd.patch as Record<string, unknown>),
              } as OrchestrationV2AppThread["persistentIdentity"],
            };
          }
        }

        if (!eventType) {
          throw new Error(`Unsupported command type on CloudMachineDO: ${type}`);
        }
        const { receipt, committed } = yield* sink.commitCommand({
          commandId,
          threadId,
          commandType: type,
          acceptedAt: now,
          events: [
            {
              id: EventId.make(`evt-mut-${shortRandomId()}`),
              type: eventType,
              threadId,
              providerInstanceId: nextThread.providerInstanceId,
              occurredAt: now,
              payload: nextThread,
            } as OrchestrationV2DomainEvent,
          ],
          effects: [],
        });
        return { seq: receipt.resultSequence, changed: committed };
      }),
    );
    if (changed) {
      if (ownWorktreePath) ctx.onWorktreeCreated?.(threadId, baseRef);
      await broadcastThreadUpdate(ctx, threadId);
      await broadcastShellUpdate(ctx);
      if (type === "thread.settle" || type === "thread.archive") {
        ctx.onThreadLifecycle?.({
          threadId,
          status: type === "thread.settle" ? "settled" : "archived",
        });
      }
    }
    return { sequence: seq };
  }

  throw new Error(`Unsupported command type on CloudMachineDO: ${type}`);
}

/**
 * Hibernation-friendly Effect `RpcSerialization.layerJson` WebSocket handler for `CloudMachineDO`.
 *
 * Serves the `apps/web` handshake, Orchestration V2 reads/streams/commands, and live Linux 7.4 +
 * CladeFS turns directly against DO SQLite (`statev2.sqlite` + `ProjectionStoreV2` + `EventStoreV2`).
 */
export async function handleDoWsRpcMessage(
  ws: WebSocket,
  raw: string | ArrayBuffer,
  ctx: DoWsRpcContext,
): Promise<void> {
  const text = typeof raw === "string" ? raw : new TextDecoder().decode(raw);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return;
  }

  const frames: ReadonlyArray<RpcClientFrame> = Array.isArray(parsed)
    ? (parsed as ReadonlyArray<RpcClientFrame>)
    : [parsed as RpcClientFrame];

  for (const frame of frames) {
    if (!frame || typeof frame !== "object") continue;

    if (frame._tag === "Ping") {
      sendJson(ws, { _tag: "Pong" });
      continue;
    }

    if (frame._tag === "Interrupt" && frame.requestId !== undefined) {
      ctx.hub?.removeRequest(ws, frame.requestId);
      continue;
    }

    if (frame._tag === "Ack" || frame._tag === "Interrupt" || frame._tag === "Eof") {
      continue;
    }

    if (frame._tag !== "Request" || frame.id === undefined || typeof frame.tag !== "string") {
      continue;
    }

    const requestId = frame.id;
    try {
      if (ctx.checkRpcAccess && !ctx.checkRpcAccess(ws, frame.tag, frame.payload)) {
        sendExitFailure(ws, requestId, `Insufficient scope for RPC method ${frame.tag}`);
        continue;
      }

      if (frame.tag === WS_METHODS.serverProbe) {
        sendExitSuccess(ws, requestId, { serverTime: DateTime.formatIso(DateTime.nowUnsafe()) });
        continue;
      }

      if (frame.tag === WS_METHODS.serverGetConfig) {
        const providers = ctx.getProviders?.();
        const settings = ctx.getSettings?.();
        sendExitSuccess(
          ws,
          requestId,
          makeCloudDoServerConfig(ctx.environmentId, ctx.label, {
            ...(providers ? { providers } : {}),
            ...(settings ? { settings } : {}),
          }),
        );
        continue;
      }

      if (frame.tag === WS_METHODS.subscribeServerConfig) {
        ctx.hub?.addConfigSub(ws, requestId);
        const providers = ctx.getProviders?.();
        const settings = ctx.getSettings?.();
        sendChunk(ws, requestId, [
          {
            version: 1,
            type: "snapshot",
            config: makeCloudDoServerConfig(ctx.environmentId, ctx.label, {
              ...(providers ? { providers } : {}),
              ...(settings ? { settings } : {}),
            }),
          },
        ]);
        continue;
      }

      if (frame.tag === WS_METHODS.serverRefreshProviders) {
        const providers = ctx.getProviders?.() ?? [makeDefaultCloudDoProvider()];
        const settings = ctx.getSettings?.();
        const cfg = makeCloudDoServerConfig(ctx.environmentId, ctx.label, {
          providers,
          ...(settings ? { settings } : {}),
        }) as { providers: unknown };
        ctx.hub?.broadcastServerConfig(cfg);
        sendExitSuccess(ws, requestId, { providers: cfg.providers });
        continue;
      }

      if (frame.tag === WS_METHODS.providerInstallSubscribe) {
        sendChunk(ws, requestId, [
          {
            driver: DEFAULT_PROVIDER_DRIVER,
            operationId: null,
            phase: "idle",
            downloadedBytes: 0,
            totalBytes: null,
            version: "1.11.0-durable",
            installedVersion: "1.11.0-durable",
            canRemove: false,
            message: null,
          },
        ]);
        continue;
      }

      if (frame.tag === WS_METHODS.providerAuthSubscribe) {
        const instanceId =
          typeof frame.payload?.instanceId === "string" ? frame.payload.instanceId : "pi";
        ctx.hub?.addProviderAuthSub(ws, requestId, instanceId);
        const state: ProviderAuthState = ctx.providerAuth
          ? ctx.providerAuth.getState(instanceId)
          : {
              instanceId: ProviderInstanceId.make(instanceId),
              phase: "idle",
              flowId: null,
              authorizationUrl: null,
              expiresAt: null,
              message: null,
              methods: [],
              interaction: null,
            };
        sendChunk(ws, requestId, [state]);
        continue;
      }

      if (frame.tag === WS_METHODS.providerAuthStart && ctx.providerAuth) {
        const instanceId =
          typeof frame.payload?.instanceId === "string" ? frame.payload.instanceId : "pi";
        const methodId =
          typeof frame.payload?.methodId === "string" ? frame.payload.methodId : undefined;
        const state = await ctx.providerAuth.start({
          instanceId,
          ...(methodId ? { methodId } : {}),
        });
        sendExitSuccess(ws, requestId, state);
        continue;
      }

      if (frame.tag === WS_METHODS.providerAuthComplete && ctx.providerAuth) {
        const instanceId =
          typeof frame.payload?.instanceId === "string" ? frame.payload.instanceId : "pi";
        const flowId = typeof frame.payload?.flowId === "string" ? frame.payload.flowId : "";
        const callbackUrl =
          typeof frame.payload?.callbackUrl === "string" ? frame.payload.callbackUrl : "";
        const state = await ctx.providerAuth.complete({ instanceId, flowId, callbackUrl });
        sendExitSuccess(ws, requestId, state);
        continue;
      }

      if (frame.tag === WS_METHODS.providerAuthCancel && ctx.providerAuth) {
        const instanceId =
          typeof frame.payload?.instanceId === "string" ? frame.payload.instanceId : "pi";
        const flowId = typeof frame.payload?.flowId === "string" ? frame.payload.flowId : "";
        const state = await ctx.providerAuth.cancel({ instanceId, flowId });
        sendExitSuccess(ws, requestId, state);
        continue;
      }

      if (frame.tag === WS_METHODS.providerAuthLogout && ctx.providerAuth) {
        const instanceId =
          typeof frame.payload?.instanceId === "string" ? frame.payload.instanceId : "pi";
        const state = await ctx.providerAuth.logout({ instanceId });
        sendExitSuccess(ws, requestId, state);
        continue;
      }

      if (
        frame.tag === WS_METHODS.serverGetSettings ||
        frame.tag === WS_METHODS.serverUpdateSettings
      ) {
        sendExitSuccess(ws, requestId, ctx.getSettings?.() ?? DEFAULT_SERVER_SETTINGS);
        continue;
      }

      if (frame.tag === ORCHESTRATION_V2_WS_METHODS.subscribeShell) {
        ctx.hub?.addShellSub(ws, requestId);
        const { snapshotItem, syncedItem } = await buildShellSnapshotItems(ctx);
        sendChunk(ws, requestId, [snapshotItem, syncedItem]);
        continue;
      }

      if (frame.tag === ORCHESTRATION_V2_WS_METHODS.subscribeThread) {
        const rawThreadId =
          typeof frame.payload?.threadId === "string" ? frame.payload.threadId : null;
        if (!rawThreadId) {
          sendExitFailure(ws, requestId, "missing threadId");
          continue;
        }
        const threadId = ThreadId.make(rawThreadId);
        ctx.hub?.addThreadSub(ws, requestId, threadId);
        ctx.onThreadOpened?.(threadId);
        const items = await buildThreadSnapshotItems(ctx, threadId);
        sendChunk(ws, requestId, items);
        continue;
      }

      if (frame.tag === ORCHESTRATION_V2_WS_METHODS.launchThread) {
        const input = (frame.payload ?? {}) as Record<string, unknown>;
        const reuseExistingThread = input.reuseExistingThread === true;
        const baseCommandId =
          typeof input.commandId === "string" && input.commandId.trim().length > 0
            ? input.commandId.trim()
            : null;
        if (
          reuseExistingThread &&
          (typeof input.threadId !== "string" || input.threadId.trim().length === 0)
        ) {
          sendExitFailure(ws, requestId, "Reusing an existing thread requires a thread id.");
          continue;
        }
        const createCommandId = baseCommandId
          ? CommandId.make(`${baseCommandId}:${reuseExistingThread ? "reuse" : "create"}`)
          : CommandId.make(`cmd-${reuseExistingThread ? "reuse" : "create"}-${shortRandomId()}`);
        const existingReceipt = baseCommandId
          ? await ctx.runtime.runPromise(
              Effect.gen(function* () {
                const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
                const claimReceipt = yield* receipts.getByCommandId(createCommandId);
                if (Option.isSome(claimReceipt)) return claimReceipt;
                if (reuseExistingThread) {
                  return yield* receipts.getByCommandId(CommandId.make(baseCommandId));
                }
                return Option.none();
              }),
            )
          : Option.none();
        const resumed = Option.isSome(existingReceipt);
        const rawThreadId = resumed
          ? String(existingReceipt.value.threadId)
          : typeof input.threadId === "string" && input.threadId.trim().length > 0
            ? input.threadId.trim()
            : `thr-${shortRandomId()}`;
        const threadId = ThreadId.make(rawThreadId);
        const rawInit = input.initialMessage as { messageId?: string; text?: string } | undefined;
        const initText = typeof rawInit?.text === "string" ? rawInit.text : "";
        const rawTitle =
          typeof input.title === "string" && input.title.trim().length > 0
            ? input.title.trim()
            : initText.trim().slice(0, 64) || "New Thread";
        const strategy = input.workspaceStrategy as
          | OrchestrationV2ThreadLaunchWorkspaceStrategy
          | undefined;
        const baseRef =
          strategy?.type === "worktree" && strategy.baseRef && strategy.baseRef !== "HEAD"
            ? strategy.baseRef
            : null;
        const workspace = {
          ...(strategy?.branch || baseRef ? { branch: strategy?.branch ?? baseRef } : {}),
          ...(strategy?.type === "root" ? { worktreePath: null } : {}),
          ...(strategy?.type === "existing_worktree"
            ? { worktreePath: strategy.worktreePath }
            : {}),
          ...(baseRef ? { baseRef } : {}),
        };
        let lastSeq: number;
        if (Option.isSome(existingReceipt)) {
          lastSeq = existingReceipt.value.resultSequence;
        } else if (reuseExistingThread) {
          const existingThread = await ctx.runtime.runPromise(
            Effect.gen(function* () {
              const projections = yield* ProjectionStore.ProjectionStoreV2;
              return yield* projections.getThreadProjection(threadId);
            }),
          );
          if (
            !existingThread ||
            String(existingThread.thread.projectId) !== String(input.projectId) ||
            existingThread.thread.archivedAt !== null ||
            existingThread.thread.deletedAt !== null ||
            existingThread.messages.length > 0 ||
            existingThread.runs.length > 0
          ) {
            sendExitFailure(
              ws,
              requestId,
              "Only an empty active thread in the target project can change workspace during launch.",
            );
            continue;
          }
          if (
            (input.interactionMode === "plan" || input.interactionMode === "default") &&
            input.interactionMode !== existingThread.thread.interactionMode
          ) {
            await handleDispatchCommand(ctx, {
              type: "thread.interaction-mode.set",
              commandId: baseCommandId
                ? `${baseCommandId}:reuse-interaction`
                : `cmd-reuse-int-${shortRandomId()}`,
              threadId,
              interactionMode: input.interactionMode,
            });
          }
          const rawModelSel = input.modelSelection as
            | { readonly instanceId?: string; readonly model?: string }
            | undefined;
          if (rawModelSel?.instanceId && rawModelSel?.model) {
            await handleDispatchCommand(ctx, {
              type: "thread.model-selection.set",
              commandId: baseCommandId
                ? `${baseCommandId}:reuse-model`
                : `cmd-reuse-model-${shortRandomId()}`,
              threadId,
              modelSelection: input.modelSelection,
            });
          }
          const reuseMetaRes = await handleDispatchCommand(ctx, {
            type: "thread.metadata.update",
            commandId: createCommandId,
            threadId,
            launch: true,
            ...workspace,
          });
          lastSeq = reuseMetaRes.sequence;
        } else {
          const createCmd: Record<string, unknown> = {
            type: "thread.create",
            commandId: createCommandId,
            threadId,
            projectId: input.projectId,
            title:
              rawTitle === "New thread" || rawTitle === "New Thread"
                ? initText.trim().slice(0, 64) || rawTitle
                : rawTitle,
            modelSelection: input.modelSelection,
            runtimeMode: input.runtimeMode,
            interactionMode: input.interactionMode,
            ...workspace,
          };
          lastSeq = (await handleDispatchCommand(ctx, createCmd)).sequence;
        }

        if (rawInit && typeof rawInit.text === "string") {
          const dispatchRes = await handleDispatchCommand(ctx, {
            type: "message.dispatch",
            commandId: baseCommandId ?? `cmd-msg-${shortRandomId()}`,
            threadId,
            messageId:
              typeof rawInit.messageId === "string"
                ? rawInit.messageId
                : `msg-usr-${shortRandomId()}`,
            text: rawInit.text,
            modelSelection: input.modelSelection,
            runtimeMode: input.runtimeMode,
            interactionMode: input.interactionMode,
          });
          lastSeq = dispatchRes.sequence;
        }

        const projection = await ctx.runtime.runPromise(
          Effect.gen(function* () {
            const projections = yield* ProjectionStore.ProjectionStoreV2;
            return yield* projections.getThreadProjection(threadId);
          }),
        );
        if (!projection) {
          sendExitFailure(ws, requestId, "failed to load launched thread projection");
          continue;
        }
        sendExitSuccess(ws, requestId, {
          threadId,
          projection: encodeThreadProjection(projection),
          resumed,
          sequence: lastSeq,
        });
        continue;
      }

      if (frame.tag === ORCHESTRATION_V2_WS_METHODS.subscribePromptSuggestion) {
        // Keep stream open with no suggestions.
        continue;
      }

      if (frame.tag === ORCHESTRATION_V2_WS_METHODS.dispatchCommand) {
        const cmd = (frame.payload ?? {}) as Record<string, unknown>;
        const res = await handleDispatchCommand(ctx, cmd);
        sendExitSuccess(ws, requestId, res);
        continue;
      }

      if (frame.tag === ORCHESTRATION_V2_WS_METHODS.getThreadProjection) {
        const rawThreadId =
          typeof frame.payload?.threadId === "string" ? frame.payload.threadId : null;
        if (!rawThreadId) {
          sendExitFailure(ws, requestId, "missing threadId");
          continue;
        }
        const projection = await ctx.runtime.runPromise(
          Effect.gen(function* () {
            const projections = yield* ProjectionStore.ProjectionStoreV2;
            return yield* projections.getThreadProjection(ThreadId.make(rawThreadId));
          }),
        );
        sendExitSuccess(ws, requestId, projection ? encodeThreadProjection(projection) : null);
        continue;
      }

      if (frame.tag === ORCHESTRATION_V2_WS_METHODS.getArchivedShellSnapshot) {
        const result = await ctx.runtime.runPromise(
          Effect.gen(function* () {
            const projections = yield* ProjectionStore.ProjectionStoreV2;
            const projectStore = yield* ProjectStore.ProjectStoreV2;
            const archived = yield* projections.getShellSnapshot({ location: "archive" });
            const projects = yield* projectStore.listShells();
            return { archived, projects };
          }),
        );
        const projectsWithIdentity = ctx.getProjectRepositoryIdentity
          ? result.projects.map((project) => {
              const identity = ctx.getProjectRepositoryIdentity!(
                String(project.id),
                project.workspaceRoot,
              );
              return identity ? { ...project, repositoryIdentity: identity } : project;
            })
          : result.projects;
        sendExitSuccess(
          ws,
          requestId,
          encodeArchivedShellSnapshot({
            schemaVersion: result.archived.schemaVersion,
            snapshotSequence: result.archived.snapshotSequence,
            projects: projectsWithIdentity,
            threads: result.archived.threads,
          }),
        );
        continue;
      }

      if (frame.tag === ORCHESTRATION_V2_WS_METHODS.getOlderSettledThreads) {
        const seq = await ctx.runtime.runPromise(
          Effect.gen(function* () {
            const eventStore = yield* EventStore.EventStoreV2;
            return yield* eventStore.latestSequence();
          }),
        );
        sendExitSuccess(
          ws,
          requestId,
          encodeOlderSettledThreadsPage({
            snapshotSequence: seq,
            threads: [],
            counts: [],
          }),
        );
        continue;
      }

      if (frame.tag === ORCHESTRATION_V2_WS_METHODS.getWorktreeThreadIds) {
        sendExitSuccess(ws, requestId, { threadIds: [] });
        continue;
      }

      if (frame.tag === ORCHESTRATION_V2_WS_METHODS.getThreadTitles) {
        const rawIds = Array.isArray(frame.payload?.threadIds)
          ? (frame.payload.threadIds as ReadonlyArray<unknown>).filter(
              (v): v is string => typeof v === "string",
            )
          : [];
        const titles = await ctx.runtime.runPromise(
          Effect.gen(function* () {
            const projections = yield* ProjectionStore.ProjectionStoreV2;
            const out: Record<string, string> = {};
            for (const rawId of rawIds) {
              const shell = yield* projections.getThreadShell(ThreadId.make(rawId));
              if (shell) out[rawId] = shell.title;
            }
            return out;
          }),
        );
        sendExitSuccess(ws, requestId, titles);
        continue;
      }

      if (frame.tag === ORCHESTRATION_V2_WS_METHODS.getThreadLinkMetadata) {
        const rawIds = Array.isArray(frame.payload?.threadIds)
          ? (frame.payload.threadIds as ReadonlyArray<unknown>).filter(
              (v): v is string => typeof v === "string",
            )
          : [];
        const metadata = await ctx.runtime.runPromise(
          Effect.gen(function* () {
            const projections = yield* ProjectionStore.ProjectionStoreV2;
            const out: Record<string, { title: string; projectId: string | null }> = {};
            for (const rawId of rawIds) {
              const shell = yield* projections.getThreadShell(ThreadId.make(rawId));
              if (shell) {
                out[rawId] = {
                  title: shell.title,
                  projectId: shell.projectId ? String(shell.projectId) : null,
                };
              }
            }
            return out;
          }),
        );
        sendExitSuccess(ws, requestId, metadata);
        continue;
      }

      if (frame.tag === ORCHESTRATION_V2_WS_METHODS.searchThreads) {
        const seq = await ctx.runtime.runPromise(
          Effect.gen(function* () {
            const eventStore = yield* EventStore.EventStoreV2;
            return yield* eventStore.latestSequence();
          }),
        );
        sendExitSuccess(ws, requestId, { matches: [], snapshotSequence: seq });
        continue;
      }

      if (frame.tag === WS_METHODS.serverDiscoverSourceControl && ctx.sourceControl) {
        const discovered = await ctx.sourceControl.discover();
        sendExitSuccess(ws, requestId, encodeSourceControlDiscovery(discovered));
        continue;
      }

      if (frame.tag === WS_METHODS.sourceControlLookupRepository && ctx.sourceControl) {
        const provider =
          typeof frame.payload?.provider === "string" ? frame.payload.provider : "github";
        const repository =
          typeof frame.payload?.repository === "string" ? frame.payload.repository : "";
        const info = await ctx.sourceControl.lookupRepository({ provider, repository });
        sendExitSuccess(ws, requestId, info);
        continue;
      }

      if (frame.tag === WS_METHODS.sourceControlAppAccess && ctx.sourceControl) {
        const provider =
          typeof frame.payload?.provider === "string" ? frame.payload.provider : "github";
        const host = typeof frame.payload?.host === "string" ? frame.payload.host : "github.com";
        const repository =
          typeof frame.payload?.repository === "string" ? frame.payload.repository : "";
        const access = await ctx.sourceControl.checkAppAccess({ provider, host, repository });
        sendExitSuccess(ws, requestId, access);
        continue;
      }

      if (frame.tag === WS_METHODS.sourceControlCloneRepository && ctx.sourceControl) {
        const payload = (frame.payload ?? {}) as Record<string, unknown>;
        const result = await ctx.sourceControl.cloneRepository({
          ...(typeof payload.provider === "string" ? { provider: payload.provider } : {}),
          ...(typeof payload.repository === "string" ? { repository: payload.repository } : {}),
          ...(typeof payload.remoteUrl === "string" ? { remoteUrl: payload.remoteUrl } : {}),
          destinationPath:
            typeof payload.destinationPath === "string" ? payload.destinationPath : "",
          ...(payload.protocol === "auto" ||
          payload.protocol === "ssh" ||
          payload.protocol === "https"
            ? { protocol: payload.protocol }
            : {}),
        });
        sendExitSuccess(ws, requestId, result);
        continue;
      }

      if (frame.tag === WS_METHODS.subscribeProjectClones) {
        ctx.hub?.addProjectCloneSub(ws, requestId);
        const clones = ctx.sourceControl?.listProjectClones() ?? [];
        sendChunk(ws, requestId, [encodeProjectCloneList(clones)]);
        continue;
      }

      if (frame.tag === WS_METHODS.projectCloneStart && ctx.sourceControl) {
        const payload = (frame.payload ?? {}) as Record<string, unknown>;
        const started = await ctx.sourceControl.startProjectClone({
          projectId: typeof payload.projectId === "string" ? payload.projectId : "",
          title: typeof payload.title === "string" ? payload.title : "",
          createdAt:
            typeof payload.createdAt === "string"
              ? payload.createdAt
              : DateTime.formatIso(DateTime.nowUnsafe()),
          ...(typeof payload.provider === "string" ? { provider: payload.provider } : {}),
          ...(typeof payload.repository === "string" ? { repository: payload.repository } : {}),
          ...(typeof payload.remoteUrl === "string" ? { remoteUrl: payload.remoteUrl } : {}),
          destinationPath:
            typeof payload.destinationPath === "string" ? payload.destinationPath : "",
          ...(payload.protocol === "auto" ||
          payload.protocol === "ssh" ||
          payload.protocol === "https"
            ? { protocol: payload.protocol }
            : {}),
          ...(typeof payload.subdirectory === "string"
            ? { subdirectory: payload.subdirectory }
            : {}),
        });
        sendExitSuccess(ws, requestId, started);
        continue;
      }

      if (frame.tag === WS_METHODS.projectCloneCancel && ctx.sourceControl) {
        const projectId =
          typeof frame.payload?.projectId === "string" ? frame.payload.projectId : "";
        const res = await ctx.sourceControl.cancelProjectClone(projectId);
        sendExitSuccess(ws, requestId, res);
        continue;
      }

      if (frame.tag === WS_METHODS.projectCloneRetry && ctx.sourceControl) {
        const projectId =
          typeof frame.payload?.projectId === "string" ? frame.payload.projectId : "";
        const res = await ctx.sourceControl.retryProjectClone(projectId);
        sendExitSuccess(ws, requestId, res);
        continue;
      }

      if (frame.tag === WS_METHODS.projectsWriteFile && ctx.writeProjectFile) {
        const payload = (frame.payload ?? {}) as Record<string, unknown>;
        const res = await ctx.writeProjectFile({
          cwd: typeof payload.cwd === "string" ? payload.cwd : "",
          relativePath: typeof payload.relativePath === "string" ? payload.relativePath : "",
          contents: typeof payload.contents === "string" ? payload.contents : "",
          ...(payload.encoding === "utf8" || payload.encoding === "base64"
            ? { encoding: payload.encoding }
            : {}),
        });
        sendExitSuccess(ws, requestId, res);
        continue;
      }

      if (frame.tag === WS_METHODS.subscribeVcsBranch) {
        const cwd = typeof frame.payload?.cwd === "string" ? frame.payload.cwd : "";
        const status = ctx.getVcsStatus
          ? await ctx.getVcsStatus(cwd)
          : { isRepo: false, refName: null, isDefaultRef: true, hasPrimaryRemote: false };
        sendChunk(ws, requestId, [{ refName: status.refName, isRepo: status.isRepo }]);
        continue;
      }

      if (frame.tag === WS_METHODS.vcsRefreshBranch) {
        sendExitSuccess(ws, requestId, undefined);
        continue;
      }

      if (
        frame.tag === WS_METHODS.subscribeVcsStatus ||
        frame.tag === WS_METHODS.vcsRefreshStatus
      ) {
        const cwd = typeof frame.payload?.cwd === "string" ? frame.payload.cwd : "";
        const status = ctx.getVcsStatus
          ? await ctx.getVcsStatus(cwd)
          : { isRepo: false, refName: null, isDefaultRef: true, hasPrimaryRemote: false };
        const local = {
          isRepo: status.isRepo,
          hasPrimaryRemote: status.hasPrimaryRemote,
          isDefaultRef: status.isDefaultRef,
          refName: status.refName,
          hasWorkingTreeChanges: false,
          workingTree: { files: [], insertions: 0, deletions: 0 },
        };
        const remote = {
          hasUpstream: status.hasPrimaryRemote,
          aheadCount: 0,
          behindCount: 0,
          pr: null,
        };
        if (frame.tag === WS_METHODS.subscribeVcsStatus) {
          sendChunk(ws, requestId, [{ _tag: "snapshot", local, remote }]);
        } else {
          sendExitSuccess(ws, requestId, { ...local, ...remote });
        }
        continue;
      }

      if (frame.tag === WS_METHODS.vcsListRefs) {
        const cwd = typeof frame.payload?.cwd === "string" ? frame.payload.cwd : "";
        const query = typeof frame.payload?.query === "string" ? frame.payload.query : undefined;
        const listed = ctx.listVcsRefs
          ? await ctx.listVcsRefs(cwd, query)
          : { refs: [], isRepo: false, hasPrimaryRemote: false };
        sendExitSuccess(ws, requestId, {
          isAtRepositoryRoot: listed.isRepo,
          refs: listed.refs,
          isRepo: listed.isRepo,
          hasPrimaryRemote: listed.hasPrimaryRemote,
          nextCursor: null,
          totalCount: listed.refs.length,
        });
        continue;
      }

      if (frame.tag === "git.status") {
        const cwd = typeof frame.payload?.cwd === "string" ? frame.payload.cwd : "";
        const status = ctx.getVcsStatus
          ? await ctx.getVcsStatus(cwd)
          : { isRepo: false, refName: null, isDefaultRef: true, hasPrimaryRemote: false };
        sendExitSuccess(ws, requestId, {
          branch: status.refName,
          hasWorkingTreeChanges: false,
          workingTree: { files: [], insertions: 0, deletions: 0 },
          hasUpstream: status.hasPrimaryRemote,
          aheadCount: 0,
          behindCount: 0,
          pr: null,
        });
        continue;
      }

      if (frame.tag === WS_METHODS.scheduledTasksSubscribe) {
        ctx.hub?.addScheduledTasksSub(ws, requestId);
        const tasks = ctx.scheduledTasks?.list() ?? ctx.getScheduledTasks?.() ?? [];
        sendChunk(ws, requestId, [{ tasks, timeZone: "UTC" }]);
        continue;
      }

      if (frame.tag === WS_METHODS.scheduledTasksUpsert && ctx.scheduledTasks) {
        const res = await ctx.scheduledTasks.upsert(
          (frame.payload ?? {}) as Record<string, unknown>,
        );
        sendExitSuccess(ws, requestId, res);
        continue;
      }

      if (frame.tag === WS_METHODS.scheduledTasksSetEnabled && ctx.scheduledTasks) {
        const res = await ctx.scheduledTasks.setEnabled(
          (frame.payload ?? {}) as Record<string, unknown>,
        );
        sendExitSuccess(ws, requestId, res);
        continue;
      }

      if (frame.tag === WS_METHODS.scheduledTasksDelete && ctx.scheduledTasks) {
        const res = await ctx.scheduledTasks.delete(
          (frame.payload ?? {}) as Record<string, unknown>,
        );
        sendExitSuccess(ws, requestId, res);
        continue;
      }

      if (frame.tag === WS_METHODS.scheduledTasksRunNow && ctx.scheduledTasks) {
        const res = await ctx.scheduledTasks.runNow(
          (frame.payload ?? {}) as Record<string, unknown>,
        );
        sendExitSuccess(ws, requestId, res);
        continue;
      }

      if (frame.tag === "git.listBranches") {
        const cwd = typeof frame.payload?.cwd === "string" ? frame.payload.cwd : "";
        const listed = ctx.listVcsRefs
          ? await ctx.listVcsRefs(cwd)
          : { refs: [], isRepo: false, hasPrimaryRemote: false };
        sendExitSuccess(ws, requestId, {
          branches: listed.refs,
          isRepo: listed.isRepo,
          hasOriginRemote: listed.hasPrimaryRemote,
        });
        continue;
      }

      if (frame.tag === WS_METHODS.projectsMutate) {
        const project = await mutateCloudProject(ctx, decodeProjectMutation(frame.payload));
        sendExitSuccess(ws, requestId, encodeProject(project));
        continue;
      }

      if (frame.tag === WS_METHODS.projectsEnsureScratch) {
        const projectId = await ensureCloudWorkspaceProject(ctx);
        sendExitSuccess(ws, requestId, { projectId });
        continue;
      }

      if (frame.tag === WS_METHODS.projectsListEntries) {
        if (ctx.listProjectEntries) {
          const payload = (frame.payload ?? {}) as Record<string, unknown>;
          const res = await ctx.listProjectEntries({
            cwd: typeof payload.cwd === "string" ? payload.cwd : "",
            ...(typeof payload.directoryPath === "string"
              ? { directoryPath: payload.directoryPath }
              : {}),
          });
          sendExitSuccess(ws, requestId, res);
          continue;
        }
        sendExitSuccess(ws, requestId, { entries: [], truncated: false });
        continue;
      }

      if (
        frame.tag === WS_METHODS.projectsSearchEntries ||
        frame.tag === "projects.searchEntries"
      ) {
        if (ctx.searchProjectEntries) {
          const payload = (frame.payload ?? {}) as Record<string, unknown>;
          const rawLimit = typeof payload.limit === "number" ? payload.limit : 100;
          const res = await ctx.searchProjectEntries({
            cwd: typeof payload.cwd === "string" ? payload.cwd : "",
            query: typeof payload.query === "string" ? payload.query : "",
            limit: Math.max(1, Math.min(Math.floor(rawLimit), 500)),
            ...(payload.kind === "file" || payload.kind === "directory"
              ? { kind: payload.kind }
              : {}),
          });
          sendExitSuccess(ws, requestId, res);
          continue;
        }
        sendExitSuccess(ws, requestId, { entries: [], truncated: false });
        continue;
      }

      if (frame.tag === WS_METHODS.projectsReadFile && ctx.readProjectFile) {
        const payload = (frame.payload ?? {}) as Record<string, unknown>;
        const res = await ctx.readProjectFile({
          cwd: typeof payload.cwd === "string" ? payload.cwd : "",
          relativePath: typeof payload.relativePath === "string" ? payload.relativePath : "",
          ...(payload.allowMissing === true ? { allowMissing: true } : {}),
          ...(payload.encoding === "utf8" || payload.encoding === "base64"
            ? { encoding: payload.encoding }
            : {}),
        });
        sendExitSuccess(ws, requestId, res);
        continue;
      }

      sendExitFailure(ws, requestId, `RPC method ${frame.tag} is not supported on CloudMachineDO`);
    } catch (err) {
      sendExitFailure(ws, requestId, err instanceof Error ? err.message : String(err));
    }
  }
}
