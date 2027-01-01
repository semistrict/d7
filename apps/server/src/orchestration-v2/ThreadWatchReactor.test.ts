import * as NodeServices from "@effect/platform-node/NodeServices";
import * as ServerConfig from "../config.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as Schema from "effect/Schema";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { HotbedCommands, layerNoop } from "../hotbed/HotbedCommands.ts";
import { McpInvocationContext } from "../mcp/McpInvocationContext.ts";
import { selectWatches } from "../mcp/toolkits/orchestrator/select.ts";
import * as McpEventSubscriptions from "../mcp/McpEventSubscriptions.ts";
import * as McpEventClient from "../mcp/McpEventClient.ts";
import * as McpClientOAuth from "../mcp/McpClientOAuth.ts";
import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as RuntimeLayer from "./runtimeLayer.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ThreadSettlementService from "./ThreadSettlementService.ts";
import * as ThreadWatchReactor from "./ThreadWatchReactor.ts";
import * as ThreadWatchService from "./ThreadWatchService.ts";
import * as ProjectionReplay from "../../testkit/ProjectionReplay.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";

const decodeEventCall = Schema.decodeUnknownSync(
  Schema.Struct({
    id: Schema.Number,
    method: Schema.String,
    params: Schema.Record(Schema.String, Schema.Json),
  }),
);

const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;

const driver = ProviderDriverKind.make("codex");
const orchestrationAdapter = {
  instanceId: modelSelection.instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("sessions are not used by thread watch tests"),
} as ProviderAdapter.ProviderAdapter["Service"];

const layerDatabase = SqlitePersistence.layerMemory;
const layerProjectionReplayTest = ProjectionReplay.layer.pipe(
  Layer.provide(
    Layer.merge(
      EventStore.layerFromOrchestrationEventStore.pipe(
        Layer.provide(RuntimeLayer.layerEventInfrastructure),
      ),
      ProjectionStore.layer,
    ),
  ),
  Layer.provide(layerDatabase),
);

const layerBase = Layer.mergeAll(
  layerDatabase,
  ProviderReplayHarness.layerWithRegistry(
    { name: "thread-watch-reactor" },
    ProviderAdapterRegistry.layerFromAdapters([orchestrationAdapter]),
    {
      databaseLayer: layerDatabase,
      runEffectWorker: false,
      threadGroupsEnabled: true,
      settings: {
        providerInstances: {
          [modelSelection.instanceId]: { driver, enabled: true },
        },
      },
    },
  ),
  ProjectStore.layer.pipe(Layer.provide(layerDatabase)),
  ProjectionStore.layer.pipe(Layer.provide(layerDatabase)),
  layerProjectionReplayTest,
).pipe(Layer.provide(NodeCrypto.layer));

const layerOrchestration = ThreadManagementService.layer.pipe(
  Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
  Layer.provideMerge(
    Layer.merge(layerBase, ServerSettings.layerTest({ threadGroupsEnabled: true })),
  ),
);

const layerTest = Layer.mergeAll(
  layerOrchestration,
  ThreadWatchService.layer.pipe(Layer.provide(layerOrchestration)),
).pipe(Layer.provideMerge(NodeCrypto.layer));

const envId = EnvironmentId.make("environment:test");
let counter = 0;
const nextId = (prefix: string) => `${prefix}:${++counter}`;

const scopeFor = (
  threadId: ThreadId,
  options?: { readonly threadGroups?: boolean; readonly subagent?: boolean },
): McpInvocationScope => ({
  environmentId: envId,
  requestNamespace: `session:${threadId}`,
  thread: {
    threadId,
    providerSessionId: `session:${threadId}`,
    providerInstanceId: modelSelection.instanceId,
    ...(options?.subagent === true ? { subagent: true } : {}),
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
  threadGroups: options?.threadGroups ?? true,
});

const ensureProject = Effect.gen(function* () {
  const projects = yield* ProjectStore.ProjectStoreV2;
  const projectId = ProjectId.make("project:thread-watch");
  const existing = yield* projects.get(projectId);
  if (existing !== null) return projectId;
  const createdAt = DateTime.formatIso(yield* DateTime.now);
  yield* projects.apply({
    sequence: 0,
    eventId: EventId.make(`seed:${projectId}`),
    aggregateKind: "project",
    aggregateId: projectId,
    occurredAt: createdAt,
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    type: "project.created",
    payload: {
      projectId,
      title: "Watch Test Project",
      workspaceRoot: "/workspace/thread-watch",
      defaultModelSelection: modelSelection,
      scripts: [],
      createdAt,
      updatedAt: createdAt,
    },
  });
  return projectId;
});

const createThread = (projectId: ProjectId, id: string, title: string) =>
  Effect.gen(function* () {
    yield* TestClock.adjust("1 second");
    const engine = yield* Orchestrator.OrchestratorV2;
    const threadId = ThreadId.make(id);
    yield* engine.dispatch({
      type: "thread.create",
      commandId: CommandId.make(nextId(`create:${id}`)),
      threadId,
      projectId,
      title,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    return threadId;
  });

const startRunningTurn = (threadId: ThreadId, prompt = "Work on task") =>
  Effect.gen(function* () {
    yield* TestClock.adjust("1 second");
    const engine = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    const msgId = MessageId.make(nextId(`msg:${threadId}`));
    yield* engine.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(nextId(`dispatch:${threadId}`)),
      threadId,
      messageId: msgId,
      text: prompt,
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    const projection = yield* engine.getThreadProjection(threadId);
    const run = projection.runs.at(-1)!;
    const now = yield* DateTime.now;
    const providerThreadId = ProviderThreadId.make(nextId(`pt:${threadId}`));
    yield* sink.write({
      events: [
        {
          id: EventId.make(nextId("evt")),
          type: "run.updated",
          threadId,
          runId: run.id,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: now,
          payload: {
            ...run,
            status: "running",
            startedAt: now,
            providerThreadId,
          },
        },
      ],
    });
    return { run, providerThreadId };
  });

const finishRun = (
  threadId: ThreadId,
  status: "completed" | "failed" | "interrupted" | "cancelled",
  options?: {
    readonly error?: string;
    readonly errorCode?: string;
    readonly assistantText?: string;
  },
) =>
  Effect.gen(function* () {
    yield* TestClock.adjust("1 second");
    const engine = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    const projection = yield* engine.getThreadProjection(threadId);
    const run = projection.runs.at(-1)!;
    const now = yield* DateTime.now;
    const events: Array<Parameters<typeof sink.write>[0]["events"][number]> = [];
    if (options?.assistantText !== undefined) {
      const assistantMessageId = MessageId.make(nextId(`assistant-msg:${threadId}`));
      const itemId = TurnItemId.make(nextId(`item:${threadId}`));
      events.push({
        id: EventId.make(nextId("evt")),
        type: "message.updated",
        threadId,
        runId: run.id,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: {
          id: assistantMessageId,
          threadId,
          runId: run.id,
          nodeId: run.rootNodeId,
          role: "assistant",
          text: options.assistantText,
          attachments: [],
          streaming: false,
          createdBy: "agent",
          creationSource: "server",
          createdAt: now,
          updatedAt: now,
        },
      });
      events.push({
        id: EventId.make(nextId("evt")),
        type: "turn-item.updated",
        threadId,
        runId: run.id,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: {
          id: itemId,
          threadId,
          runId: run.id,
          nodeId: run.rootNodeId,
          providerThreadId: run.providerThreadId,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: projection.turnItems.length + 1,
          type: "assistant_message",
          messageId: assistantMessageId,
          status: "completed",
          title: null,
          text: options.assistantText,
          streaming: false,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
        },
      });
    }
    if (options?.error !== undefined) {
      const errItemId = TurnItemId.make(nextId(`err:${threadId}`));
      events.push({
        id: EventId.make(nextId("evt")),
        type: "turn-item.updated",
        threadId,
        runId: run.id,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: {
          id: errItemId,
          threadId,
          runId: run.id,
          nodeId: run.rootNodeId,
          providerThreadId: run.providerThreadId,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: projection.turnItems.length + 2,
          type: "error",
          status: "failed",
          title: null,
          failure: {
            class: "provider_error",
            message: options.error,
            code: options.errorCode ?? null,
            retryable: false,
          },
          startedAt: now,
          completedAt: now,
          updatedAt: now,
        },
      });
    }
    events.push({
      id: EventId.make(nextId("evt")),
      type: "run.updated",
      threadId,
      runId: run.id,
      providerInstanceId: modelSelection.instanceId,
      occurredAt: now,
      payload: {
        ...run,
        status,
        completedAt: now,
      },
    });
    yield* sink.write({ events });
  });

const monitorWakesFor = (watcherId: ThreadId) =>
  Effect.gen(function* () {
    const engine = yield* Orchestrator.OrchestratorV2;
    const projection = yield* engine.getThreadProjection(watcherId);
    return projection.messages.filter((message) => message.notification?.source.kind === "monitor");
  });

const eventClient = McpEventClient.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      ServerSettings.ServerSettingsService.layerTest({
        mcpServers: {
          local: {
            enabled: true,
            transport: {
              type: "stdio",
              command: process.execPath,
              args: [
                "-e",
                `
                        let position = 0;
                        require("node:readline").createInterface({input: process.stdin}).on("line", line => {
                          const { id, method, params } = JSON.parse(line);
                          const name = process.env.TEST_EVENT;
                          const result = method === "events/list"
                            ? {events: [{name, delivery:["poll"], inputSchema:{}, payloadSchema:{}}]}
                            : { events: [{name, eventId: String(++position), timestamp:"2026-12-12T01:02:03Z", data:params.arguments}],
                                cursor: String(position), truncated:false, hasMore:false, nextPollMs: 5000 };
                          console.log(JSON.stringify({jsonrpc:"2.0", id, result}));
                        });
                      `,
              ],
              env: [{ name: "TEST_EVENT", value: "issue.created", sensitive: false }],
            },
          },
          issues: {
            enabled: true,
            transport: {
              type: "http",
              url: "https://issues.example/mcp",
              headers: [{ name: "Authorization", value: "Bearer test-token", sensitive: true }],
            },
          },
        },
      }),
      McpClientOAuth.layer.pipe(
        Layer.provide(ServerSecretStore.layer),
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "mcp-event-test-" })),
        Layer.provide(Layer.merge(NodeServices.layer, FetchHttpClient.layer)),
      ),
      FetchHttpClient.layer,
      NodeServices.layer,
    ),
  ),
);

it.layer(layerTest)("ThreadWatchReactor and ThreadWatchService", (it) => {
  it.effect(
    "keeps independent watches across a wake and recovers Hotbed completion after restart",
    () =>
      Effect.gen(function* () {
        const engine = yield* Orchestrator.OrchestratorV2;
        const project = yield* ensureProject;
        const watcher = yield* createThread(project, "select", "Coordinator");
        const worker = yield* createThread(project, "select-worker", "Worker");
        let running = true;
        const hotbed = Layer.effect(
          HotbedCommands,
          Effect.map(HotbedCommands, (service) =>
            HotbedCommands.of({
              ...service,
              getThreadCommand: (threadId, commandId) => {
                assert.equal(threadId, watcher);
                if (commandId === "stop-during-lookup")
                  return engine
                    .dispatch({
                      type: "thread.stop",
                      commandId: CommandId.make(nextId("stop-during-lookup")),
                      threadId,
                    })
                    .pipe(Effect.orDie, Effect.as({ id: commandId, state: "running" as const }));
                return Effect.succeed(
                  running
                    ? { id: commandId, state: "running" as const }
                    : { id: commandId, state: "failed" as const, exitCode: 7 },
                );
              },
            }),
          ),
        ).pipe(Layer.provide(layerNoop));
        const command = { source: "hotbed" as const, commandId: "build" };
        const thread = { source: "thread" as const, threadId: worker, background: true };
        const timer = {
          source: "timer" as const,
          at: DateTime.formatIso(DateTime.add(yield* DateTime.now, { minutes: 1 })),
        };
        const layer = McpEventSubscriptions.layer.pipe(Layer.provide(hotbed));
        const select = (params: Parameters<typeof selectWatches>[0]) =>
          selectWatches(params).pipe(
            Effect.provideService(McpInvocationContext, scopeFor(watcher)),
            Effect.provide(layer),
          );
        yield* select({ add: [thread, timer, command] });
        yield* select({ add: [command] });
        const list = Effect.gen(function* () {
          const result = yield* select({});
          if (!("watching" in result)) return assert.fail("No watches returned");
          return result.watching;
        });
        assert.lengthOf(yield* list, 3);
        const pending = (yield* engine.getThreadShell(watcher))?.pendingBackgroundTasks ?? [];
        assert.lengthOf(
          pending.filter((t) => t.awaited),
          2,
        );
        yield* select({ remove: [timer] });
        running = false;
        yield* TestClock.adjust("2 minutes");
        const sweep = yield* McpEventSubscriptions.makeSweep.pipe(Effect.provide(layer));
        yield* sweep();
        yield* sweep();
        const wakes = yield* monitorWakesFor(watcher);
        assert.lengthOf(wakes, 1);
        assert.include(wakes[0]!.text, '"exitCode":7');
        assert.deepInclude(yield* list, {
          ...thread,
          stallAfterMinutes: undefined,
        });
        const immediate = yield* select({ add: [command, timer] });
        assert.deepEqual(immediate, {
          added: [
            {
              source: "hotbed",
              result: {
                watching: false,
                ready: { commandId: "build", state: "failed", exitCode: 7 },
              },
            },
            {
              source: "timer",
              result: { watching: false, ready: { state: "elapsed", at: timer.at } },
            },
          ],
        });
        assert.lengthOf(yield* list, 1);
        yield* select({ remove: [thread] });
        assert.deepEqual(yield* select({}), { watching: [] });
        yield* startRunningTurn(watcher);
        yield* select({ add: [{ ...command, commandId: "stop-during-lookup" }, thread] });
        assert.deepEqual(yield* list, []);
      }),
  );
  it.effect("correlates concurrent event polls over one configured stdio process", () =>
    Effect.gen(function* () {
      const engine = yield* Orchestrator.OrchestratorV2;
      const id = yield* createThread(yield* ensureProject, "stdio", "Stdio");
      const thread = {
        ...(yield* engine.getThreadRecords(id, [])).thread,
        worktreePath: process.cwd(),
      };
      const client = yield* McpEventClient.McpEventClient;
      const { events } = yield* client.discover(thread, "local");
      assert.equal(events[0]?.name, "issue.created");
      const pages = yield* Effect.forEach(
        [1, 2],
        (issue) =>
          client.poll(thread, {
            id: String(issue),
            owner: "thread",
            once: false,
            since: 0,
            recent: [],
            cursor: null,
            subscription: { server: "local", event: "issue.created", arguments: { issue } },
          }),
        { concurrency: 2 },
      );
      assert.deepEqual(
        pages.map((p) => p.events[0]?.data),
        [{ issue: 1 }, { issue: 2 }],
      );
      assert.sameMembers(
        pages.map((p) => p.cursor),
        ["1", "2"],
      );
    }).pipe(Effect.provide(eventClient)),
  );
  it.effect(
    "delivers MCP events once, transfers the role cursor, and leaves personal watches behind",
    () =>
      Effect.gen(function* () {
        const engine = yield* Orchestrator.OrchestratorV2;
        const project = yield* ensureProject;
        const source = yield* createThread(project, "mcp-source", "Source");
        const target = yield* createThread(project, "mcp-target", "Target");
        const spec = { server: "issues", event: "issue.created", arguments: { repo: "app" } };
        const requests: Array<Record<string, unknown>> = [];
        let eventId = "";
        const serve: typeof fetch = async (_url, init) => {
          const { id, method, params } = decodeEventCall(
            await new Request("https://issues.example/mcp", init).json(),
          );
          const headers = new Headers(init?.headers);
          assert.equal(headers.get("mcp-method"), method);
          assert.equal(headers.get("authorization"), "Bearer test-token");
          if (method === "events/list")
            return Response.json({
              jsonrpc: "2.0",
              id,
              result: {
                events: [
                  { name: spec.event, delivery: ["poll"], inputSchema: {}, payloadSchema: {} },
                ],
              },
            });
          assert.equal(headers.get("mcp-name"), params.name);
          if (eventId === "offline") return new Response(null, { status: 503 });
          requests.push(params);
          const result = {
            events: eventId
              ? [
                  {
                    name: params.name,
                    eventId,
                    timestamp: "2026-12-12T01:02:03Z",
                    data: { issue: 42 },
                  },
                ]
              : [],
            cursor: "position-" + eventId,
            hasMore: false,
            truncated: false,
            nextPollMs: 5000,
          };
          return new Response(`data: ${JSON.stringify({ jsonrpc: "2.0", id, result })}\n\n`, {
            headers: { "content-type": "text/event-stream" },
          });
        };
        const layer = McpEventSubscriptions.layer.pipe(Layer.provide(eventClient));
        const watches = (id: ThreadId) =>
          engine.getThreadRecords(id, []).pipe(Effect.map((r) => r.thread.mcpEventWatches ?? []));
        yield* Effect.gen(function* () {
          const service = yield* McpEventSubscriptions.McpEventSubscriptions;
          assert.lengthOf(
            (yield* service.manage(source, { action: "discover", server: spec.server })).events!,
            1,
          );
          const personal = {
            server: "issues",
            event: "issue.closed",
            once: true,
            action: "subscribe" as const,
          };
          yield* service.manage(source, personal);
          yield* service.manage(source, personal);
          assert.lengthOf(requests, 1);
          assert.isNull(requests[0]!.cursor);
          const shell = yield* engine.getThreadShell(source);
          assert.equal(shell?.pendingBackgroundTasks?.[0]?.awaited, true);
          yield* engine.dispatch({
            type: "thread.persistent-identity.set",
            threadId: source,
            commandId: CommandId.make(nextId("assign")),
            patch: { name: "Triage", description: "Handles issues", eventSubscriptions: [spec] },
          });
          const role = (yield* watches(source)).find((w) => w.owner === "identity")!;
          eventId = "one";
          yield* service.poll(source, role);
          assert.deepEqual(requests.at(-1)?.arguments, spec.arguments);
          assert.include((yield* monitorWakesFor(source))[0]!.text, '"issue":42');
          yield* engine.dispatch({
            type: "thread.persistent-identity.set",
            threadId: source,
            commandId: CommandId.make(nextId("edit")),
            patch: { description: "Updated" },
          });
          const before = (yield* watches(source)).find((w) => w.owner === "identity")!;
          assert.equal(before.cursor, "position-one");
          eventId = "";
          const overlap = yield* service.manage(target, { action: "subscribe", ...spec });
          const rejected = yield* engine
            .dispatch({
              type: "thread.persistent-identity.assume",
              sourceThreadId: source,
              threadId: target,
              commandId: CommandId.make(nextId("overlap")),
            })
            .pipe(Effect.flip);
          assert.equal(rejected._tag, "OrchestratorDispatchError");
          assert.deepEqual(
            (yield* watches(source)).find((w) => w.owner === "identity"),
            before,
          );
          yield* service.manage(target, {
            action: "unsubscribe",
            id: overlap.subscriptions![0]!.id,
          });
          eventId = "one";
          yield* engine.dispatch({
            type: "thread.persistent-identity.assume",
            sourceThreadId: source,
            threadId: target,
            commandId: CommandId.make(nextId("takeover")),
          });
          assert.isNull((yield* engine.getThreadRecords(source, [])).thread.persistentIdentity);
          assert.deepEqual(yield* watches(target), [before]);
          assert.lengthOf(yield* watches(source), 1);
          yield* service.poll(source, before);
          yield* service.poll(target, before);
          assert.equal(requests.at(-1)?.cursor, "position-one");
          assert.lengthOf(yield* monitorWakesFor(target), 0);
          eventId = "two";
          // A fresh worker must pick up both durable subscriptions without a new agent turn.
          const sweep = yield* McpEventSubscriptions.makeSweep;
          yield* sweep();
          assert.lengthOf(yield* monitorWakesFor(target), 1);
          assert.lengthOf(yield* watches(source), 0);
          assert.lengthOf(yield* monitorWakesFor(source), 2);
          yield* engine.dispatch({
            type: "thread.persistent-identity.set",
            threadId: target,
            commandId: CommandId.make(nextId("clear")),
            persistentIdentity: null,
          });
          assert.lengthOf(yield* watches(target), 0);
          eventId = "";
          yield* service.manage(source, { ...personal, once: false });
          const [cancel] = yield* watches(source);
          yield* service.manage(source, { action: "unsubscribe", id: cancel!.id });
          const stale = yield* engine
            .dispatch({
              type: "thread.mcp-events.sync",
              commandId: CommandId.make(nextId("late")),
              threadId: source,
              expected: cancel!,
              next: null,
              wake: {
                messageId: MessageId.make("stale-mcp-wake"),
                summary: "stale",
                text: "stale",
              },
            })
            .pipe(Effect.flip);
          assert.equal(stale._tag, "OrchestratorDispatchError");
          assert.lengthOf(yield* monitorWakesFor(source), 2);
          yield* service.manage(source, { ...personal, once: false });
          eventId = "offline";
          yield* service.poll(source, (yield* watches(source))[0]!);
          assert.lengthOf(yield* monitorWakesFor(source), 2);
          yield* service.poll(source, (yield* watches(source))[0]!);
          assert.lengthOf(yield* monitorWakesFor(source), 3);
          assert.lengthOf(yield* watches(source), 0);
        }).pipe(Effect.provide(layer), Effect.provideService(FetchHttpClient.Fetch, serve));
      }),
  );

  it.effect(
    "wakes on run failure with error code/summary and surfaces active watch in pendingBackgroundTasks",
    () =>
      Effect.gen(function* () {
        const projectId = yield* ensureProject;
        const watches = yield* ThreadWatchService.ThreadWatchService;
        const projections = yield* ProjectionStore.ProjectionStoreV2;

        const watcher = yield* createThread(projectId, "tw-watcher-fail", "Coordinator");
        const worker = yield* createThread(projectId, "tw-worker-fail", "Fix auth");
        yield* startRunningTurn(worker, "Fix auth bug");

        const started = yield* watches.watch(scopeFor(watcher), { threadId: worker });
        assert.equal(started.watchingCount, 1);
        assert.equal(started.targets.length, 1);
        assert.equal(started.targets[0]!.status, "running");

        // Active watch appears in pendingBackgroundTasks and blocks auto-settlement.
        const shell = yield* projections.getThreadShell(watcher);
        assert.isNotNull(shell);
        assert.isTrue(
          (shell!.pendingBackgroundTasks ?? []).some(
            (task) => task.taskId === `thread-watch:thread:${worker}` && task.kind === "monitor",
          ),
        );
        const candidates = yield* projections.getSettlementCandidates(watcher);
        const nowMs = yield* Clock.currentTimeMillis;
        assert.isFalse(
          candidates.some((candidate) =>
            ThreadSettlementService.isAutoSettlementCandidate(candidate, nowMs),
          ),
        );

        // Build reactor and run sweep after worker fails.
        const reactor = yield* ThreadWatchReactor.ThreadWatchReactor.pipe(
          Effect.provide(ThreadWatchReactor.layer),
        );
        yield* finishRun(worker, "failed", {
          error: "Content blocked by safety filter",
          errorCode: "safety_filter",
          assistantText: "Halfway through auth refactor",
        });
        yield* reactor.evaluateWatcher(watcher);

        const wakes = yield* monitorWakesFor(watcher);
        assert.equal(wakes.length, 1);
        assert.equal(wakes[0]!.notification?.outcome, "failed");
        assert.include(wakes[0]!.text, "Fix auth");
        assert.include(wakes[0]!.text, "[safety_filter]");
        assert.include(wakes[0]!.text, "Content blocked by safety filter");
        assert.include(wakes[0]!.text, "Halfway through auth refactor");

        // Re-evaluating with no new changes does not send a duplicate wake.
        yield* reactor.evaluateWatcher(watcher);
        assert.equal((yield* monitorWakesFor(watcher)).length, 1);

        // Unwatching removes it from pendingBackgroundTasks.
        const unwatched = yield* watches.unwatch(scopeFor(watcher), { threadId: worker });
        assert.equal(unwatched.removedCount, 1);
        assert.equal(unwatched.remainingCount, 0);
        const shellAfter = yield* projections.getThreadShell(watcher);
        assert.deepEqual(shellAfter?.pendingBackgroundTasks ?? [], []);
      }),
  );

  it.effect("wakes on completion, pending runtime request, PR link, and stall timeout", () =>
    Effect.gen(function* () {
      const projectId = yield* ensureProject;
      const watches = yield* ThreadWatchService.ThreadWatchService;
      const engine = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;

      const watcher = yield* createThread(projectId, "tw-watcher-events", "Supervisor");
      const worker = yield* createThread(projectId, "tw-worker-events", "Implement feature");
      const { run } = yield* startRunningTurn(worker, "Build feature");

      yield* watches.watch(scopeFor(watcher), {
        threadId: worker,
        stallAfterMinutes: 5,
      });

      const reactor = yield* ThreadWatchReactor.ThreadWatchReactor.pipe(
        Effect.provide(ThreadWatchReactor.layer),
      );

      // 1. Pending runtime request wakes watcher.
      const now = yield* DateTime.now;
      const requestId = RuntimeRequestId.make(nextId("req"));
      const sessionId = ProviderSessionId.make(nextId("ps"));
      yield* sink.write({
        events: [
          {
            id: EventId.make(nextId("evt")),
            type: "runtime-request.updated",
            threadId: worker,
            runId: run.id,
            providerInstanceId: modelSelection.instanceId,
            occurredAt: now,
            payload: {
              id: requestId,
              nodeId: run.rootNodeId!,
              providerTurnId: null,
              nativeRequestRef: null,
              kind: "user_input",
              status: "pending",
              responseCapability: { type: "live", providerSessionId: sessionId },
              createdAt: now,
              resolvedAt: null,
            },
          },
        ],
      });
      yield* reactor.evaluateWatcher(watcher);
      let wakes = yield* monitorWakesFor(watcher);
      assert.equal(wakes.length, 1);
      assert.include(wakes[0]!.text, "Blocked on question");
      assert.include(wakes[0]!.text, requestId);

      // Resolve request so stall detection can activate.
      yield* sink.write({
        events: [
          {
            id: EventId.make(nextId("evt")),
            type: "runtime-request.updated",
            threadId: worker,
            runId: run.id,
            providerInstanceId: modelSelection.instanceId,
            occurredAt: now,
            payload: {
              id: requestId,
              nodeId: run.rootNodeId!,
              providerTurnId: null,
              nativeRequestRef: null,
              kind: "user_input",
              status: "resolved",
              responseCapability: { type: "live", providerSessionId: sessionId },
              createdAt: now,
              resolvedAt: now,
            },
          },
        ],
      });
      yield* reactor.evaluateWatcher(watcher);
      assert.equal((yield* monitorWakesFor(watcher)).length, 1);

      // 2. Stall threshold fires after 6 minutes of inactivity.
      yield* TestClock.adjust("6 minutes");
      yield* reactor.sweep;
      wakes = yield* monitorWakesFor(watcher);
      assert.equal(wakes.length, 2);
      assert.include(wakes[1]!.text, "No updates for");

      // 3. Linking a PR wakes watcher.
      yield* TestClock.adjust("1 second");
      yield* engine.dispatch({
        type: "thread.pull-request.link",
        commandId: CommandId.make(nextId("link-pr")),
        threadId: worker,
        host: "github.com",
        repository: "semistrict/d7",
        number: 123,
        url: "https://github.com/semistrict/d7/pull/123",
        source: "agent",
      });
      yield* reactor.evaluateWatcher(watcher);
      wakes = yield* monitorWakesFor(watcher);
      assert.equal(wakes.length, 3);
      assert.include(wakes[2]!.text, "#123");

      // 4. Clean completion wakes watcher.
      yield* TestClock.adjust("1 second");
      yield* finishRun(worker, "completed", { assistantText: "Feature shipped and tests pass." });
      yield* reactor.evaluateWatcher(watcher);
      wakes = yield* monitorWakesFor(watcher);
      assert.equal(wakes.length, 4);
      assert.equal(wakes[3]!.notification?.outcome, "completed");
      assert.include(wakes[3]!.text, "Run completed");
      assert.include(wakes[3]!.text, "Feature shipped and tests pass.");
    }),
  );

  it.effect(
    "wakes on PR state transitions (draft -> ready, merged, closed) and thread settled/unsettled without losing the watch",
    () =>
      Effect.gen(function* () {
        const projectId = yield* ensureProject;
        const watches = yield* ThreadWatchService.ThreadWatchService;
        const engine = yield* Orchestrator.OrchestratorV2;

        const watcher = yield* createThread(projectId, "tw-watcher-pr-state", "Coordinator");
        const worker = yield* createThread(projectId, "tw-worker-pr-state", "Ship PR");

        yield* watches.watch(scopeFor(watcher), { threadId: worker });
        const reactor = yield* ThreadWatchReactor.ThreadWatchReactor.pipe(
          Effect.provide(ThreadWatchReactor.layer),
        );

        const syncPr = (state: "open" | "merged" | "closed", isDraft: boolean) =>
          Effect.gen(function* () {
            yield* TestClock.adjust("1 second");
            const now = DateTime.formatIso(yield* DateTime.now);
            yield* engine.dispatch({
              type: "thread.pull-request-link.sync",
              commandId: CommandId.make(nextId(`sync-pr-${state}-${isDraft}`)),
              threadId: worker,
              host: "github.com",
              repository: "semistrict/d7",
              number: 456,
              snapshot: {
                state,
                title: "Add feature",
                headBranch: "feat/add",
                baseBranch: "main",
                isDraft,
                updatedAt: now,
                syncedAt: now,
              },
              stack: null,
            });
          });

        // 1. Link PR -> wakes with pull-request-linked.
        yield* TestClock.adjust("1 second");
        yield* engine.dispatch({
          type: "thread.pull-request.link",
          commandId: CommandId.make(nextId("link-pr-456")),
          threadId: worker,
          host: "github.com",
          repository: "semistrict/d7",
          number: 456,
          url: "https://github.com/semistrict/d7/pull/456",
          source: "agent",
        });
        yield* reactor.evaluateWatcher(watcher);
        let wakes = yield* monitorWakesFor(watcher);
        assert.equal(wakes.length, 1);
        assert.include(wakes[0]!.text, "Linked pull request");

        // 2. Initial hydration (null -> open, isDraft: false) does NOT double-wake.
        yield* syncPr("open", false);
        yield* reactor.evaluateWatcher(watcher);
        assert.equal((yield* monitorWakesFor(watcher)).length, 1);

        // 3. Open -> marked draft -> ready for review wakes watcher.
        yield* syncPr("open", true);
        yield* reactor.evaluateWatcher(watcher);
        wakes = yield* monitorWakesFor(watcher);
        assert.equal(wakes.length, 2);
        assert.include(wakes[1]!.text, "Pull request #456 marked draft");

        yield* syncPr("open", false);
        yield* reactor.evaluateWatcher(watcher);
        wakes = yield* monitorWakesFor(watcher);
        assert.equal(wakes.length, 3);
        assert.include(wakes[2]!.text, "Pull request #456 marked ready for review");

        // 4. Target thread settles -> wakes watcher AND keeps watch active.
        yield* TestClock.adjust("1 second");
        yield* engine.dispatch({
          type: "thread.settle",
          commandId: CommandId.make(nextId("settle-worker")),
          threadId: worker,
        });
        yield* reactor.evaluateWatcher(watcher);
        wakes = yield* monitorWakesFor(watcher);
        assert.equal(wakes.length, 4);
        assert.include(wakes[3]!.text, "Thread was settled.");
        assert.equal((yield* engine.getThreadRecords(watcher, [])).thread.threadWatches?.length, 1);

        // 5. PR merges AFTER target thread settled -> STILL wakes watcher!
        yield* syncPr("merged", false);
        yield* reactor.evaluateWatcher(watcher);
        wakes = yield* monitorWakesFor(watcher);
        assert.equal(wakes.length, 5);
        assert.include(wakes[4]!.text, "Pull request #456 merged");

        // 6. Target thread unsettled -> wakes watcher.
        yield* TestClock.adjust("1 second");
        yield* engine.dispatch({
          type: "thread.unsettle",
          commandId: CommandId.make(nextId("unsettle-worker")),
          threadId: worker,
          reason: "user",
        });
        yield* reactor.evaluateWatcher(watcher);
        wakes = yield* monitorWakesFor(watcher);
        assert.equal(wakes.length, 6);
        assert.include(wakes[5]!.text, "Thread was unsettled");

        // 7. Initial watch snapshot surfaces already-settled targets and merged PRs (with isDraft).
        yield* TestClock.adjust("1 second");
        yield* engine.dispatch({
          type: "thread.settle",
          commandId: CommandId.make(nextId("settle-worker-again")),
          threadId: worker,
        });
        const watcher2 = yield* createThread(projectId, "tw-watcher-snapshot", "Late Watcher");
        const initial = yield* watches.watch(scopeFor(watcher2), { threadId: worker });
        assert.equal(initial.targets[0]!.settled, true);
        assert.equal(initial.targets[0]!.pullRequests?.[0]?.state, "merged");
        assert.equal(initial.targets[0]!.pullRequests?.[0]?.isDraft, false);
        assert.include(initial.next ?? "", "Check the finished or blocked targets now");

        // 8. Group watch wakes when a newly added idle member settles before first evaluation,
        // without falsely reporting an older PR linked before the watch started as newly linked.
        const group = { id: "group-fast-settle", name: "Fast Settle Group" };
        const fastMember = yield* createThread(projectId, "tw-group-fast-member", "Fast Member");
        yield* engine.dispatch({
          type: "thread.pull-request.link",
          commandId: CommandId.make(nextId("link-old-pr-789")),
          threadId: fastMember,
          host: "github.com",
          repository: "semistrict/d7",
          number: 789,
          url: "https://github.com/semistrict/d7/pull/789",
          source: "agent",
        });
        yield* TestClock.adjust("2 seconds");
        const groupWatcher = yield* createThread(projectId, "tw-group-watcher", "Group Coord");
        yield* watches.watch(scopeFor(groupWatcher), { groupId: group.id });
        yield* engine.dispatch({
          type: "thread.group.set",
          commandId: CommandId.make(nextId("set-fast-member-group")),
          threadId: fastMember,
          group,
        });
        yield* TestClock.adjust("1 second");
        yield* engine.dispatch({
          type: "thread.settle",
          commandId: CommandId.make(nextId("settle-fast-member")),
          threadId: fastMember,
        });
        yield* reactor.evaluateWatcher(groupWatcher);
        const groupWakes = yield* monitorWakesFor(groupWatcher);
        assert.equal(groupWakes.length, 1);
        assert.include(groupWakes[0]!.text, "Thread was settled.");
        assert.notInclude(groupWakes[0]!.text, "Linked pull request");
      }),
  );

  it.effect(
    "watches a thread group (excluding self), coalesces rapid multi-thread events, and survives reactor restart",
    () =>
      Effect.gen(function* () {
        const projectId = yield* ensureProject;
        const watches = yield* ThreadWatchService.ThreadWatchService;
        const engine = yield* Orchestrator.OrchestratorV2;

        const group = { id: "group-parallel-6", name: "Parallel Sprint" };
        const coordinator = yield* createThread(projectId, "tw-coord-group", "Coordinator");
        const workerA = yield* createThread(projectId, "tw-group-a", "Worker A");
        const workerB = yield* createThread(projectId, "tw-group-b", "Worker B");

        for (const threadId of [coordinator, workerA, workerB]) {
          yield* engine.dispatch({
            type: "thread.group.set",
            commandId: CommandId.make(nextId("set-group")),
            threadId,
            group,
          });
        }
        yield* startRunningTurn(workerA, "Task A");
        yield* startRunningTurn(workerB, "Task B");

        // Coordinator watches its own group — self is excluded automatically.
        const res = yield* watches.watch(scopeFor(coordinator), { groupId: group.id });
        assert.equal(res.watchingCount, 1);
        assert.deepEqual(
          res.targets.map((t) => t.threadId).toSorted(),
          [workerA, workerB].toSorted(),
        );

        // Start reactor with debounce and emit two rapid transitions; they coalesce into ONE wake.
        const scope = yield* Scope.make();
        const reactor = yield* ThreadWatchReactor.ThreadWatchReactor.pipe(
          Effect.provide(ThreadWatchReactor.layer),
          Effect.provideService(ThreadWatchReactor.ThreadWatchDebounceMs, 1_500),
        );
        yield* reactor.start().pipe(Scope.provide(scope));

        yield* finishRun(workerA, "completed", { assistantText: "Done A" });
        yield* finishRun(workerB, "failed", { error: "OOM", errorCode: "oom" });

        // Advance test clock past the 1500ms coalesce window.
        yield* TestClock.adjust("2 seconds");
        yield* Effect.yieldNow;
        yield* Scope.close(scope, { _tag: "Success", value: undefined } as never);

        // Even if async fiber hadn't flushed yet, one explicit sweep verifies exact coalescing.
        yield* reactor.sweep;
        const wakes = yield* monitorWakesFor(coordinator);
        assert.equal(wakes.length, 1);
        assert.equal(wakes[0]!.notification?.outcome, "failed");
        assert.include(wakes[0]!.text, "Worker B");
        assert.include(wakes[0]!.text, "Worker A");
        // Failure appears before completion.
        assert.isBelow(wakes[0]!.text.indexOf("Worker B"), wakes[0]!.text.indexOf("Worker A"));

        // Simulate server restart: a fresh reactor instance reads persisted watches from SQLite,
        // does NOT re-wake for already-reported runs, and DOES catch a new transition.
        const restarted = yield* ThreadWatchReactor.ThreadWatchReactor.pipe(
          Effect.provide(ThreadWatchReactor.layer),
        );
        yield* restarted.sweep;
        assert.equal((yield* monitorWakesFor(coordinator)).length, 1);

        // Worker B starts a new run and completes while reactor is offline, then restarted sweep catches it.
        yield* startRunningTurn(workerB, "Retry B");
        yield* finishRun(workerB, "completed", { assistantText: "Recovered B" });
        yield* restarted.sweep;
        const wakesAfterRestart = yield* monitorWakesFor(coordinator);
        assert.equal(wakesAfterRestart.length, 2);
        assert.include(wakesAfterRestart[1]!.text, "Recovered B");

        // Unwatch by groupId clears the group watch.
        const unwatched = yield* watches.unwatch(scopeFor(coordinator, { threadGroups: false }), {
          groupId: group.id,
        });
        assert.equal(unwatched.removedCount, 1);
        assert.equal(unwatched.remainingCount, 0);
      }),
  );

  it.effect(
    "enforces self-watch, subagent, missing/archived target guards, and cleans up on archive/stop",
    () =>
      Effect.gen(function* () {
        const projectId = yield* ensureProject;
        const watches = yield* ThreadWatchService.ThreadWatchService;
        const engine = yield* Orchestrator.OrchestratorV2;

        const watcher = yield* createThread(projectId, "tw-guards-watcher", "Watcher");
        const target = yield* createThread(projectId, "tw-guards-target", "Target");

        // Self-watch rejected.
        const selfErr = yield* watches
          .watch(scopeFor(watcher), { threadId: watcher })
          .pipe(Effect.flip);
        assert.equal(selfErr.code, "invalid_request");
        assert.include(selfErr.message, "watch itself");

        // Missing target rejected.
        const missingErr = yield* watches
          .watch(scopeFor(watcher), { threadId: ThreadId.make("thread:does-not-exist") })
          .pipe(Effect.flip);
        assert.equal(missingErr.code, "thread_not_found");

        // Archived target rejected.
        const archived = yield* createThread(projectId, "tw-guards-archived", "Archived");
        yield* engine.dispatch({
          type: "thread.archive",
          commandId: CommandId.make(nextId("archive")),
          threadId: archived,
        });
        const archivedErr = yield* watches
          .watch(scopeFor(watcher), { threadId: archived })
          .pipe(Effect.flip);
        assert.equal(archivedErr.code, "invalid_request");
        assert.include(archivedErr.message, "archived");

        // Watch target, then archive target -> reactor cleans up watch and notifies watcher.
        yield* watches.watch(scopeFor(watcher), { threadId: target });
        yield* engine.dispatch({
          type: "thread.archive",
          commandId: CommandId.make(nextId("archive-target")),
          threadId: target,
        });
        const reactor = yield* ThreadWatchReactor.ThreadWatchReactor.pipe(
          Effect.provide(ThreadWatchReactor.layer),
        );
        yield* reactor.evaluateWatcher(watcher);
        const wakes = yield* monitorWakesFor(watcher);
        assert.equal(wakes.length, 1);
        assert.include(wakes[0]!.text, "archived");
        const watcherRecord = yield* engine.getThreadRecords(watcher, []);
        assert.deepEqual(watcherRecord.thread.threadWatches ?? [], []);

        // Archiving the watching thread clears its watches atomically.
        const target2 = yield* createThread(projectId, "tw-guards-target2", "Target 2");
        yield* watches.watch(scopeFor(watcher), { threadId: target2 });
        yield* engine.dispatch({
          type: "thread.archive",
          commandId: CommandId.make(nextId("archive-watcher")),
          threadId: watcher,
        });
        const archivedWatcher = yield* engine.getThreadRecords(watcher, []);
        assert.deepEqual(archivedWatcher.thread.threadWatches ?? [], []);

        // thread.stop and thread.settle clear watches, and unwatch(all: true) clears multiple.
        const watcher2 = yield* createThread(projectId, "tw-guards-watcher2", "Watcher 2");
        const target3 = yield* createThread(projectId, "tw-guards-target3", "Target 3");
        yield* watches.watch(scopeFor(watcher2), { threadIds: [target2, target3] });
        const unwatchedAll = yield* watches.unwatch(scopeFor(watcher2), { all: true });
        assert.equal(unwatchedAll.removedCount, 2);
        assert.equal(unwatchedAll.remainingCount, 0);

        yield* watches.watch(scopeFor(watcher2), { threadId: target2 });
        yield* engine.dispatch({
          type: "thread.stop",
          commandId: CommandId.make(nextId("stop-watcher2")),
          threadId: watcher2,
        });
        assert.deepEqual(
          (yield* engine.getThreadRecords(watcher2, [])).thread.threadWatches ?? [],
          [],
        );

        yield* watches.watch(scopeFor(watcher2), { threadId: target3 });
        yield* engine.dispatch({
          type: "thread.settle",
          commandId: CommandId.make(nextId("settle-watcher2")),
          threadId: watcher2,
        });
        assert.deepEqual(
          (yield* engine.getThreadRecords(watcher2, [])).thread.threadWatches ?? [],
          [],
        );

        // Group watch is refused when threadGroups labs flag is off.
        const groupOffErr = yield* watches
          .watch(scopeFor(watcher2, { threadGroups: false }), { groupId: "group-off" })
          .pipe(Effect.flip);
        assert.equal(groupOffErr.code, "invalid_request");
        assert.include(groupOffErr.message, "Thread groups is off");

        // Subagent callers cannot watch other threads.
        const subagentScopeErr = yield* watches
          .watch(scopeFor(watcher2, { subagent: true }), { threadId: target2 })
          .pipe(Effect.flip);
        assert.equal(subagentScopeErr.code, "invalid_request");
        assert.include(subagentScopeErr.message, "subagent");

        const subagent = ThreadId.make("tw-guards-subagent");
        const now = yield* DateTime.now;
        const sink = yield* EventSink.EventSinkV2;
        yield* sink.write({
          events: [
            {
              id: EventId.make(nextId("evt-subagent")),
              type: "thread.created",
              threadId: subagent,
              providerInstanceId: modelSelection.instanceId,
              occurredAt: now,
              payload: {
                id: subagent,
                projectId,
                title: "Subagent",
                providerInstanceId: modelSelection.instanceId,
                modelSelection,
                runtimeMode: "full-access",
                interactionMode: "default",
                branch: null,
                worktreePath: null,
                activeProviderThreadId: null,
                forkedFrom: null,
                lineage: {
                  rootThreadId: watcher2,
                  parentThreadId: watcher2,
                  relationshipToParent: "subagent",
                },
                createdBy: "agent",
                creationSource: "mcp",
                createdAt: now,
                updatedAt: now,
                archivedAt: null,
                deletedAt: null,
                settledOverride: null,
                settledAt: null,
                lastVisitedAt: null,
              },
            },
          ],
        });
        const subagentErr = yield* watches
          .watch(scopeFor(subagent), { threadId: target2 })
          .pipe(Effect.flip);
        assert.equal(subagentErr.code, "invalid_request");
        assert.include(subagentErr.message, "subagent");
      }),
  );

  it.effect(
    "suppresses self-initiated settle/unsettle/archive and initial draft PR hydration while still waking other watchers",
    () =>
      Effect.gen(function* () {
        const projectId = yield* ensureProject;
        const watches = yield* ThreadWatchService.ThreadWatchService;
        const engine = yield* Orchestrator.OrchestratorV2;
        const actorWatcher = yield* createThread(projectId, "tw-actor-watcher", "Coordinator");
        const otherWatcher = yield* createThread(projectId, "tw-other-watcher", "Observer");
        const target = yield* createThread(projectId, "tw-self-target", "Worker");

        yield* watches.watch(scopeFor(actorWatcher), { threadId: target });
        yield* watches.watch(scopeFor(otherWatcher), { threadId: target });
        const reactor = yield* ThreadWatchReactor.ThreadWatchReactor.pipe(
          Effect.provide(ThreadWatchReactor.layer),
        );

        // 1. Linking a draft PR and hydrating (null -> open, isDraft: true) must NOT double-wake.
        yield* TestClock.adjust("1 second");
        yield* engine.dispatch({
          type: "thread.pull-request.link",
          commandId: CommandId.make(nextId("link-draft-pr")),
          threadId: target,
          host: "github.com",
          repository: "semistrict/d7",
          number: 789,
          url: "https://github.com/semistrict/d7/pull/789",
          source: "agent",
        });
        yield* reactor.evaluateWatcher(actorWatcher);
        yield* reactor.evaluateWatcher(otherWatcher);
        assert.equal((yield* monitorWakesFor(actorWatcher)).length, 1);
        assert.equal((yield* monitorWakesFor(otherWatcher)).length, 1);

        yield* TestClock.adjust("1 second");
        const now = DateTime.formatIso(yield* DateTime.now);
        yield* engine.dispatch({
          type: "thread.pull-request-link.sync",
          commandId: CommandId.make(nextId("hydrate-draft-pr")),
          threadId: target,
          host: "github.com",
          repository: "semistrict/d7",
          number: 789,
          snapshot: {
            state: "open",
            title: "Draft feature",
            headBranch: "feat/draft",
            baseBranch: "main",
            isDraft: true,
            updatedAt: now,
            syncedAt: now,
          },
          stack: null,
        });
        yield* reactor.evaluateWatcher(actorWatcher);
        yield* reactor.evaluateWatcher(otherWatcher);
        assert.equal((yield* monitorWakesFor(actorWatcher)).length, 1);
        assert.equal((yield* monitorWakesFor(otherWatcher)).length, 1);

        // 2. actorWatcher settles target -> actorWatcher is NOT woken, otherWatcher IS woken.
        yield* TestClock.adjust("1 second");
        yield* engine.dispatch({
          type: "thread.settle",
          commandId: CommandId.make(nextId("self-settle")),
          threadId: target,
          actorThreadId: actorWatcher,
        });
        yield* reactor.evaluateWatcher(actorWatcher);
        yield* reactor.evaluateWatcher(otherWatcher);
        assert.equal((yield* monitorWakesFor(actorWatcher)).length, 1);
        assert.equal((yield* monitorWakesFor(otherWatcher)).length, 2);
        assert.include((yield* monitorWakesFor(otherWatcher))[1]!.text, "Thread was settled.");

        // 3. User (no actorThreadId) pins the settled target -> promotes to active, clears stale actor, wakes BOTH.
        yield* TestClock.adjust("1 second");
        yield* engine.dispatch({
          type: "thread.pin",
          commandId: CommandId.make(nextId("user-pin-reopen")),
          threadId: target,
        });
        yield* reactor.evaluateWatcher(actorWatcher);
        yield* reactor.evaluateWatcher(otherWatcher);
        assert.equal((yield* monitorWakesFor(actorWatcher)).length, 2);
        assert.include((yield* monitorWakesFor(actorWatcher))[1]!.text, "Thread was unsettled");
        assert.equal((yield* monitorWakesFor(otherWatcher)).length, 3);

        // 4. actorWatcher settles again, then pins it itself -> suppresses self-wake on pin reopen, wakes otherWatcher.
        yield* TestClock.adjust("1 second");
        yield* engine.dispatch({
          type: "thread.settle",
          commandId: CommandId.make(nextId("self-settle-again")),
          threadId: target,
          actorThreadId: actorWatcher,
        });
        yield* reactor.evaluateWatcher(actorWatcher);
        yield* reactor.evaluateWatcher(otherWatcher);
        assert.equal((yield* monitorWakesFor(actorWatcher)).length, 2);
        assert.equal((yield* monitorWakesFor(otherWatcher)).length, 4);

        yield* TestClock.adjust("1 second");
        yield* engine.dispatch({
          type: "thread.pin",
          commandId: CommandId.make(nextId("self-pin-reopen")),
          threadId: target,
          actorThreadId: actorWatcher,
        });
        yield* reactor.evaluateWatcher(actorWatcher);
        yield* reactor.evaluateWatcher(otherWatcher);
        assert.equal((yield* monitorWakesFor(actorWatcher)).length, 2);
        assert.equal((yield* monitorWakesFor(otherWatcher)).length, 5);
        assert.include((yield* monitorWakesFor(otherWatcher))[4]!.text, "Thread was unsettled");

        // 5. actorWatcher archives target -> silently drops actorWatcher's watch, wakes otherWatcher.
        yield* TestClock.adjust("1 second");
        yield* engine.dispatch({
          type: "thread.archive",
          commandId: CommandId.make(nextId("self-archive")),
          threadId: target,
          actorThreadId: actorWatcher,
        });
        yield* reactor.evaluateWatcher(actorWatcher);
        yield* reactor.evaluateWatcher(otherWatcher);
        assert.equal((yield* monitorWakesFor(actorWatcher)).length, 2);
        assert.deepEqual(
          (yield* engine.getThreadRecords(actorWatcher, [])).thread.threadWatches ?? [],
          [],
        );
        assert.equal((yield* monitorWakesFor(otherWatcher)).length, 6);
        assert.include((yield* monitorWakesFor(otherWatcher))[5]!.text, "Thread was archived");
      }),
  );
});
