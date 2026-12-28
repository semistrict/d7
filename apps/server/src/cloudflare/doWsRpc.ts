import type { ServerAuthDescriptor } from "@t3tools/contracts/auth";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_PROTOCOL_VERSION,
  type ExecutionEnvironmentDescriptor,
} from "@t3tools/contracts/environment";
import {
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2ShellStreamItem,
  OrchestrationV2ThreadProjectionJson,
  OrchestrationV2ThreadStreamItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderAuthState } from "@t3tools/contracts/providerSetup";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { ServerConfig, type ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import { planProjectCommand, type ProjectCommand } from "../orchestration-v2/ProjectCommands.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import type { DoAgentLoop, DoAgentToolExec } from "./doAgentLoop.ts";
import type { makeDoServerCoreRuntime } from "./doRuntime.ts";

const encodeServerConfig = Schema.encodeSync(Schema.toCodecJson(ServerConfig));
const encodeShellStreamItem = Schema.encodeSync(Schema.toCodecJson(OrchestrationV2ShellStreamItem));
const encodeThreadStreamItem = Schema.encodeSync(
  Schema.toCodecJson(OrchestrationV2ThreadStreamItem),
);
const encodeThreadProjection = Schema.encodeSync(
  Schema.toCodecJson(OrchestrationV2ThreadProjectionJson),
);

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
  readonly title?: string;
  readonly branch?: string | null;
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

export interface DoWsRpcContext {
  readonly environmentId: string;
  readonly label: string;
  readonly runtime: ReturnType<typeof makeDoServerCoreRuntime>;
  readonly agentLoop: DoAgentLoop;
  readonly getVm?: () => Promise<DoAgentToolExec>;
  readonly getApiKey?: () => string | undefined;
  readonly getProviders?: () => ReadonlyArray<ServerProvider>;
  readonly getSettings?: () => ServerSettings;
  readonly providerAuth?: DoWsRpcProviderAuthHandler;
  readonly runTurn?: (input: DoWsRpcTurnInput) => Promise<DoWsRpcTurnResult>;
  readonly onThreadLifecycle?: (event: DoWsRpcThreadLifecycleEvent) => void;
  readonly onThreadProjectionUpdated?: (threadId: ThreadId, projectionJson: unknown) => void;
  readonly getScheduledTasks?: () => ReadonlyArray<unknown>;
  readonly hub?: DoWsRpcHub;
}

export class DoWsRpcHub {
  readonly #shellSubs = new Map<WebSocket, Set<string | number>>();
  readonly #threadSubs = new Map<WebSocket, Map<string | number, string>>();
  readonly #configSubs = new Map<WebSocket, Set<string | number>>();
  readonly #authSubs = new Map<WebSocket, Map<string | number, string>>();

  addShellSub(ws: WebSocket, requestId: string | number): void {
    let set = this.#shellSubs.get(ws);
    if (!set) {
      set = new Set();
      this.#shellSubs.set(ws, set);
    }
    set.add(requestId);
  }

  addThreadSub(ws: WebSocket, requestId: string | number, threadId: string): void {
    let map = this.#threadSubs.get(ws);
    if (!map) {
      map = new Map();
      this.#threadSubs.set(ws, map);
    }
    map.set(requestId, threadId);
  }

  addConfigSub(ws: WebSocket, requestId: string | number): void {
    let set = this.#configSubs.get(ws);
    if (!set) {
      set = new Set();
      this.#configSubs.set(ws, set);
    }
    set.add(requestId);
  }

  addProviderAuthSub(ws: WebSocket, requestId: string | number, instanceId: string): void {
    let map = this.#authSubs.get(ws);
    if (!map) {
      map = new Map();
      this.#authSubs.set(ws, map);
    }
    map.set(requestId, instanceId);
  }

  removeSocket(ws: WebSocket): void {
    this.#shellSubs.delete(ws);
    this.#threadSubs.delete(ws);
    this.#configSubs.delete(ws);
    this.#authSubs.delete(ws);
  }

  removeRequest(ws: WebSocket, requestId: string | number): void {
    this.#shellSubs.get(ws)?.delete(requestId);
    this.#threadSubs.get(ws)?.delete(requestId);
    this.#configSubs.get(ws)?.delete(requestId);
    this.#authSubs.get(ws)?.delete(requestId);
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
      repositoryIdentity: false,
      connectionProbe: true,
      accessTokenRenewal: true,
    },
  };
}

function makeDefaultCloudDoProvider(): ServerProvider {
  return {
    instanceId: DEFAULT_PROVIDER_INSTANCE,
    driver: DEFAULT_PROVIDER_DRIVER,
    displayName: "Pi (Durable)",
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
export async function ensureDefaultWorkspaceProject(
  runtime: ReturnType<typeof makeDoServerCoreRuntime>,
): Promise<void> {
  await runtime.runPromise(
    Effect.gen(function* () {
      const projectStore = yield* ProjectStore.ProjectStoreV2;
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
            instanceId: DEFAULT_PROVIDER_INSTANCE,
            model: "gpt-4.1",
          },
        },
        state: { project: undefined, workspaceOwner: undefined },
        eventId: EventId.make("evt-seed-workspace-project"),
        now,
      });
      if (planned._tag === "Success") {
        yield* projectStore.apply({ ...planned.success, sequence: 1 });
      }
    }),
  );
}

async function buildShellSnapshotItems(ctx: DoWsRpcContext) {
  await ensureDefaultWorkspaceProject(ctx.runtime);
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
  const snapshotItem = encodeShellStreamItem({
    kind: "snapshot",
    snapshot: {
      ...result.shell,
      eventLogId,
      projects: result.projects,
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

async function broadcastShellUpdate(ctx: DoWsRpcContext): Promise<void> {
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
    ctx.onThreadProjectionUpdated(threadId, encodeThreadProjection(result.projection));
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

async function executeCloudDoTurn(
  ctx: DoWsRpcContext,
  input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly runOrdinal: number;
    readonly assistantItemOrdinal: number;
    readonly userMessageId: MessageId;
    readonly text: string;
    readonly modelSelection: {
      readonly instanceId: ProviderInstanceId;
      readonly model: string;
      readonly options?: ReadonlyArray<{ readonly id: string; readonly value: string | boolean }>;
    };
    readonly deliveryId?: string | null;
  },
): Promise<void> {
  const assistantMsgId = MessageId.make(`msg-asst-${shortRandomId()}`);
  const assistantItemId = TurnItemId.make(`item-asst-${shortRandomId()}`);
  const startedAt = DateTime.nowUnsafe();
  let replyText = "";
  let failed = false;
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
        onAssistantDelta: persistStreamingAssistant,
        onToolExecution: persistToolExecution,
      });
      replyText = result.text;
      failed = result.failed === true;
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
      replyText = "No PiDurable harness or Linux guest configured on this `CloudMachineDO` yet.";
    }
  } catch (err) {
    failed = true;
    replyText = `Error executing turn: ${err instanceof Error ? err.message : String(err)}`;
  }

  const finalAssistantOrdinal = Math.max(input.assistantItemOrdinal, nextToolOrdinal + 100);
  const finishedAt = DateTime.nowUnsafe();
  await ctx.runtime.runPromise(
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const events: Array<OrchestrationV2DomainEvent> = [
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
            text: replyText,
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
            status: failed ? "failed" : "completed",
            title: null,
            startedAt,
            completedAt: finishedAt,
            updatedAt: finishedAt,
            type: "assistant_message",
            messageId: assistantMsgId,
            text: replyText,
            streaming: false,
          },
        },
        {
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
            status: failed ? "failed" : "completed",
            queuePosition: null,
            requestedAt: startedAt,
            startedAt,
            completedAt: finishedAt,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
      ];
      yield* sink.write({ events });
    }),
  );

  await broadcastThreadUpdate(ctx, input.threadId);
  await broadcastShellUpdate(ctx);
  ctx.onThreadLifecycle?.({
    threadId: input.threadId,
    status: failed ? "failed" : "idle",
    deliveryId: input.deliveryId ?? null,
    finishedAt: finishedAt.epochMilliseconds,
  });
}

export async function dispatchCloudDoCommand(
  ctx: DoWsRpcContext,
  cmd: Record<string, unknown>,
): Promise<{ sequence: number }> {
  return handleDispatchCommand(ctx, cmd);
}

async function ensureCloudScratchProject(ctx: DoWsRpcContext): Promise<ProjectId> {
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
  const projectId = ProjectId.make("proj-cloud-workspace");
  await handleDispatchCommand(ctx, {
    type: "project.create",
    commandId: `cmd-scratch-${shortRandomId()}`,
    projectId,
    title: "Cloud Workspace",
    workspaceRoot: "/home/agent/workspace",
  });
  return projectId;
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
    const seq = await ctx.runtime.runPromise(
      Effect.gen(function* () {
        const projectStore = yield* ProjectStore.ProjectStoreV2;
        const eventStore = yield* EventStore.EventStoreV2;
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
        const curSeq = yield* eventStore.latestSequence();
        const nextSeq = curSeq + 1;
        yield* projectStore.apply({ ...planned.success, sequence: nextSeq });
        return nextSeq;
      }),
    );
    await broadcastShellUpdate(ctx);
    return { sequence: seq };
  }

  if (type === "thread.create") {
    const threadId = ThreadId.make(String(cmd.threadId));
    const projectId = ProjectId.make(String(cmd.projectId));
    const rawSelection = (cmd.modelSelection as { instanceId?: string; model?: string }) ?? {};
    const instanceId = ProviderInstanceId.make(rawSelection.instanceId || "pi");
    const model = rawSelection.model || DEFAULT_MODEL_SLUG;
    const thread: OrchestrationV2AppThread = {
      createdBy: "user",
      creationSource: "web",
      id: threadId,
      projectId,
      title: (typeof cmd.title === "string" && cmd.title.trim()) || "New Thread",
      providerInstanceId: instanceId,
      modelSelection: { instanceId, model },
      runtimeMode:
        cmd.runtimeMode === "approval-required" ||
        cmd.runtimeMode === "auto-accept-edits" ||
        cmd.runtimeMode === "auto" ||
        cmd.runtimeMode === "full-access"
          ? cmd.runtimeMode
          : "full-access",
      interactionMode: cmd.interactionMode === "plan" ? "plan" : "default",
      branch: typeof cmd.branch === "string" ? (cmd.branch as never) : null,
      worktreePath: typeof cmd.worktreePath === "string" ? (cmd.worktreePath as never) : null,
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
    const stored = await ctx.runtime.runPromise(
      Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        return yield* sink.write({
          commandId,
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
        });
      }),
    );
    await broadcastShellUpdate(ctx);
    return { sequence: stored.at(-1)?.sequence ?? 1 };
  }

  if (type === "message.dispatch") {
    const threadId = ThreadId.make(String(cmd.threadId));
    const messageId = MessageId.make(
      typeof cmd.messageId === "string" ? cmd.messageId : `msg-usr-${shortRandomId()}`,
    );
    const text = typeof cmd.text === "string" ? cmd.text : "";
    const runId = RunId.make(`run-${shortRandomId()}`);

    const { seq, runOrdinal, assistantItemOrdinal, modelSelection } = await ctx.runtime.runPromise(
      Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const sink = yield* EventSink.EventSinkV2;
        const proj = yield* projections.getThreadProjection(threadId);
        const existingThread = proj?.thread;
        const rawSel = cmd.modelSelection as
          | {
              instanceId?: string;
              model?: string;
              options?: ReadonlyArray<{ readonly id: string; readonly value: string | boolean }>;
            }
          | undefined;
        const instanceId = ProviderInstanceId.make(
          rawSel?.instanceId ?? existingThread?.modelSelection.instanceId ?? "pi",
        );
        const model = rawSel?.model ?? existingThread?.modelSelection.model ?? DEFAULT_MODEL_SLUG;
        const selection = {
          instanceId,
          model,
          ...(Array.isArray(rawSel?.options) ? { options: rawSel.options } : {}),
        };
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

        const stored = yield* sink.write({ commandId, events });
        return {
          seq: stored.at(-1)?.sequence ?? 1,
          runOrdinal: nextOrdinal,
          assistantItemOrdinal: nextItemOrdinal + 1,
          modelSelection: selection,
        };
      }),
    );

    await broadcastThreadUpdate(ctx, threadId);
    await broadcastShellUpdate(ctx);
    const deliveryId = typeof cmd.deliveryId === "string" ? cmd.deliveryId : null;
    ctx.onThreadLifecycle?.({
      threadId,
      status: "working",
      deliveryId,
    });

    // Kick off execution asynchronously so dispatchCommand returns immediately to the UI.
    void executeCloudDoTurn(ctx, {
      threadId,
      runId,
      runOrdinal,
      assistantItemOrdinal,
      userMessageId: messageId,
      text,
      modelSelection,
      deliveryId,
    });

    return { sequence: seq };
  }

  // Handle common thread lifecycle mutations cleanly
  if (typeof cmd.threadId === "string") {
    const threadId = ThreadId.make(cmd.threadId);
    const seq = await ctx.runtime.runPromise(
      Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const sink = yield* EventSink.EventSinkV2;
        const eventStore = yield* EventStore.EventStoreV2;
        const proj = yield* projections.getThreadProjection(threadId);
        if (!proj) return yield* eventStore.latestSequence();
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
        } else if (type === "thread.delete") {
          eventType = "thread.deleted";
          nextThread = { ...nextThread, deletedAt: now };
        } else if (type === "thread.settle") {
          eventType = "thread.settled";
          nextThread = { ...nextThread, settledAt: now, settledOverride: "settled" };
        } else if (type === "thread.unsettle") {
          eventType = "thread.unsettled";
          nextThread = { ...nextThread, settledAt: null, settledOverride: "active" };
        } else if (type === "thread.metadata.update") {
          eventType = "thread.metadata-updated";
          if (typeof cmd.title === "string" && cmd.title.trim()) {
            nextThread = { ...nextThread, title: cmd.title.trim() };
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
        } else if (type === "thread.persistent-identity.assume") {
          const sourceThreadId =
            typeof cmd.sourceThreadId === "string" ? ThreadId.make(cmd.sourceThreadId) : null;
          if (sourceThreadId) {
            const sourceProj = yield* projections.getThreadProjection(sourceThreadId);
            if (sourceProj?.thread.persistentIdentity) {
              eventType = "thread.metadata-updated";
              nextThread = {
                ...nextThread,
                persistentIdentity: sourceProj.thread.persistentIdentity,
              };
            }
          }
        }

        if (!eventType) return yield* eventStore.latestSequence();
        const stored = yield* sink.write({
          commandId,
          events: [
            {
              id: EventId.make(`evt-mut-${shortRandomId()}`),
              type: eventType,
              threadId,
              providerInstanceId: thread.providerInstanceId,
              occurredAt: now,
              payload: nextThread,
            } as OrchestrationV2DomainEvent,
          ],
        });
        return stored.at(-1)?.sequence ?? (yield* eventStore.latestSequence());
      }),
    );
    await broadcastThreadUpdate(ctx, threadId);
    await broadcastShellUpdate(ctx);
    if (type === "thread.settle" || type === "thread.archive" || type === "thread.delete") {
      ctx.onThreadLifecycle?.({
        threadId,
        status:
          type === "thread.settle" ? "settled" : type === "thread.archive" ? "archived" : "deleted",
      });
    }
    return { sequence: seq };
  }

  const latest = await ctx.runtime.runPromise(
    Effect.gen(function* () {
      const eventStore = yield* EventStore.EventStoreV2;
      return yield* eventStore.latestSequence();
    }),
  );
  return { sequence: latest };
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
        const items = await buildThreadSnapshotItems(ctx, threadId);
        sendChunk(ws, requestId, items);
        continue;
      }

      if (frame.tag === ORCHESTRATION_V2_WS_METHODS.launchThread) {
        const input = (frame.payload ?? {}) as Record<string, unknown>;
        const rawThreadId =
          typeof input.threadId === "string" && input.threadId.trim().length > 0
            ? input.threadId.trim()
            : `thr-${shortRandomId()}`;
        const threadId = ThreadId.make(rawThreadId);
        const rawInit = input.initialMessage as { messageId?: string; text?: string } | undefined;
        const initText = typeof rawInit?.text === "string" ? rawInit.text : "";
        const rawTitle =
          typeof input.title === "string" && input.title.trim().length > 0
            ? input.title.trim()
            : initText.trim().slice(0, 64) || "New Thread";
        const createCmd: Record<string, unknown> = {
          type: "thread.create",
          commandId:
            typeof input.commandId === "string"
              ? `${input.commandId}:create`
              : `cmd-create-${shortRandomId()}`,
          threadId,
          projectId: input.projectId,
          title:
            rawTitle === "New thread" || rawTitle === "New Thread"
              ? initText.trim().slice(0, 64) || rawTitle
              : rawTitle,
          modelSelection: input.modelSelection,
          runtimeMode: input.runtimeMode,
          interactionMode: input.interactionMode,
        };
        let lastSeq = (await handleDispatchCommand(ctx, createCmd)).sequence;

        if (rawInit && typeof rawInit.text === "string") {
          const dispatchRes = await handleDispatchCommand(ctx, {
            type: "message.dispatch",
            commandId:
              typeof input.commandId === "string" ? input.commandId : `cmd-msg-${shortRandomId()}`,
            threadId,
            messageId:
              typeof rawInit.messageId === "string"
                ? rawInit.messageId
                : `msg-usr-${shortRandomId()}`,
            text: rawInit.text,
            modelSelection: input.modelSelection,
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
          resumed: false,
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
        const eventLogId = `cloud-do-${ctx.environmentId}`;
        sendExitSuccess(ws, requestId, {
          snapshot: {
            eventLogId,
            snapshotSequence: 0,
            projects: [],
            threads: [],
          },
        });
        continue;
      }

      if (frame.tag === ORCHESTRATION_V2_WS_METHODS.getOlderSettledThreads) {
        sendExitSuccess(ws, requestId, { threads: [], hasMore: false });
        continue;
      }

      if (frame.tag === ORCHESTRATION_V2_WS_METHODS.getWorktreeThreadIds) {
        sendExitSuccess(ws, requestId, { threadIds: [] });
        continue;
      }

      if (frame.tag === ORCHESTRATION_V2_WS_METHODS.getThreadTitles) {
        sendExitSuccess(ws, requestId, { titles: {} });
        continue;
      }

      if (frame.tag === ORCHESTRATION_V2_WS_METHODS.getThreadLinkMetadata) {
        sendExitSuccess(ws, requestId, { links: [] });
        continue;
      }

      if (frame.tag === ORCHESTRATION_V2_WS_METHODS.searchThreads) {
        sendExitSuccess(ws, requestId, { threads: [] });
        continue;
      }

      if (frame.tag === "git.status") {
        sendExitSuccess(ws, requestId, {
          branch: null,
          hasWorkingTreeChanges: false,
          workingTree: { files: [], insertions: 0, deletions: 0 },
          hasUpstream: false,
          aheadCount: 0,
          behindCount: 0,
          pr: null,
        });
        continue;
      }

      if (frame.tag === WS_METHODS.scheduledTasksSubscribe) {
        sendChunk(ws, requestId, [{ tasks: ctx.getScheduledTasks?.() ?? [] }]);
        continue;
      }

      if (frame.tag === "git.listBranches") {
        sendExitSuccess(ws, requestId, {
          branches: [],
          isRepo: false,
          hasOriginRemote: false,
        });
        continue;
      }

      if (frame.tag === WS_METHODS.projectsEnsureScratch) {
        const projectId = await ensureCloudScratchProject(ctx);
        sendExitSuccess(ws, requestId, { projectId });
        continue;
      }

      if (frame.tag === WS_METHODS.projectsListEntries || frame.tag === "projects.searchEntries") {
        sendExitSuccess(ws, requestId, { entries: [], truncated: false });
        continue;
      }

      sendExitFailure(ws, requestId, `RPC method ${frame.tag} is not supported on CloudMachineDO`);
    } catch (err) {
      sendExitFailure(ws, requestId, err instanceof Error ? err.message : String(err));
    }
  }
}
