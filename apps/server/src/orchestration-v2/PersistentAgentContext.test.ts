import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as ProcessRunner from "../processRunner.ts";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as McpClientOAuth from "../mcp/McpClientOAuth.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as SessionHooks from "./SessionHooks.ts";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import { ClaudeProviderCapabilities } from "./Adapters/ClaudeAdapterSupport.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as Orchestrator from "./Orchestrator.ts";
import { listActivePersistentAgents, listStartedActiveThreads } from "./PersistentAgentContext.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";

const instanceId = ProviderInstanceId.make("claudeAgent");
const driver = ProviderDriverKind.make("claudeAgent");
const modelSelection = { instanceId, model: "claude-sonnet-4-6" };

interface RecordedTurn {
  readonly turn: ProviderAdapter.ProviderAdapterTurnInput;
  readonly events: Queue.Queue<ProviderAdapter.ProviderAdapterEvent>;
}

const withHarness = (name: string) =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace(name);
    const turns: Array<RecordedTurn> = [];
    const adapter: ProviderAdapter.ProviderAdapter["Service"] = {
      instanceId,
      driver,
      getCapabilities: () => Effect.succeed(ClaudeProviderCapabilities),
      planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
      openSession: (session) =>
        Effect.gen(function* () {
          const now = yield* DateTime.now;
          const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
          return {
            instanceId,
            driver,
            providerSessionId: session.providerSessionId,
            providerSession: {
              id: session.providerSessionId,
              driver,
              providerInstanceId: instanceId,
              status: "ready",
              cwd,
              model: modelSelection.model,
              capabilities: ClaudeProviderCapabilities,
              createdAt: now,
              updatedAt: now,
              lastError: null,
            },
            events: Stream.fromQueue(events),
            ensureThread: ({ threadId }) =>
              Effect.succeed({
                id: ProviderThreadId.make(`provider-thread:${threadId}`),
                driver,
                providerInstanceId: instanceId,
                providerSessionId: session.providerSessionId,
                appThreadId: threadId,
                ownerNodeId: null,
                nativeThreadRef: { driver, nativeId: `native:${threadId}`, strength: "strong" },
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: null,
                lastRunOrdinal: null,
                handoffIds: [],
                forkedFrom: null,
                createdAt: now,
                updatedAt: now,
              }),
            resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
            startTurn: (turn) =>
              Effect.gen(function* () {
                turns.push({ turn, events });
                yield* Queue.offer(events, {
                  type: "provider_turn.updated",
                  driver,
                  providerTurn: {
                    id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
                    providerThreadId: turn.providerThread.id,
                    nodeId: turn.rootNodeId,
                    runAttemptId: turn.attemptId,
                    nativeTurnRef: null,
                    ordinal: turn.providerTurnOrdinal,
                    status: "running",
                    startedAt: now,
                    completedAt: null,
                  },
                });
              }),
            steerTurn: () => Effect.void,
            interruptTurn: () => Effect.void,
            respondToRuntimeRequest: () => Effect.die("unused"),
            readThreadSnapshot: () => Effect.die("unused"),
            rollbackThread: () => Effect.die("unused"),
            forkThread: () => Effect.die("unused"),
          };
        }),
    };

    const layerDatabase = SqlitePersistence.layerMemory;
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          layerDatabase,
          ProviderReplayHarness.layerWithRegistry(
            { name },
            ProviderAdapterRegistry.layerSingle(adapter),
            { databaseLayer: layerDatabase, runEffectWorker: false },
          ),
        ),
      ),
      Layer.provideMerge(ServerSettings.layerTest()),
      Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
    );

    return { cwd, turns, layerTest };
  });

const completeTurn = (
  orchestrator: Orchestrator.OrchestratorV2["Service"],
  threadId: ThreadId,
  recorded: RecordedTurn,
) =>
  Effect.gen(function* () {
    const projection = yield* orchestrator.getThreadProjection(threadId);
    const providerTurn = projection.providerTurns.find(
      (candidate) => candidate.runAttemptId === recorded.turn.attemptId,
    )!;
    const run = projection.runs.find((candidate) => candidate.id === recorded.turn.runId)!;
    const now = yield* DateTime.now;
    const runEnded = yield* orchestrator.streamDomainEvents.pipe(
      Stream.filter(
        (event): event is Extract<OrchestrationV2DomainEvent, { readonly type: "run.updated" }> =>
          event.type === "run.updated" &&
          event.payload.id === run.id &&
          event.payload.status === "completed",
      ),
      Stream.take(1),
      Stream.runDrain,
      Effect.forkScoped,
    );
    yield* Queue.offer(recorded.events, {
      type: "provider_turn.updated",
      driver,
      providerTurn: { ...providerTurn, status: "completed", completedAt: now },
    });
    yield* Queue.offer(recorded.events, {
      type: "turn.terminal",
      driver,
      providerThreadId: providerTurn.providerThreadId,
      providerTurnId: providerTurn.id,
      runOrdinal: run.ordinal,
      status: "completed",
      failure: null,
      threadDisposition: "reusable",
    });
    yield* Fiber.join(runEnded);
  });

const seedProject = (
  sql: SqlClient.SqlClient,
  projectId: ProjectId,
  title: string,
  workspaceRoot: string,
) => sql`
  INSERT OR IGNORE INTO projection_projects
    (project_id, title, workspace_root, default_model_selection_json, scripts_json, created_at, updated_at)
  VALUES
    (${projectId}, ${title}, ${workspaceRoot}, NULL, '[]', '2026-01-01', '2026-01-01')
`;

const startTurnAndAwaitRunning = (
  threadId: ThreadId,
  commandId: string,
  messageId: string,
  text: string,
  expectedOrdinal: number,
) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const running = yield* orchestrator.streamDomainEvents.pipe(
      Stream.filter(
        (event) =>
          event.type === "provider-turn.updated" &&
          event.threadId === threadId &&
          event.payload.status === "running" &&
          event.payload.ordinal === expectedOrdinal,
      ),
      Stream.take(1),
      Stream.runDrain,
      Effect.forkScoped,
    );
    yield* Effect.yieldNow;
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(commandId),
      threadId,
      messageId: MessageId.make(messageId),
      text,
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    yield* worker.drain();
    yield* Fiber.join(running);
  });

it.effect(
  "injects persistent agents once at startup and delivers updates once on next turn with coalescing",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* withHarness("persistent-agent-delivery");
        const projectA = ProjectId.make("project-a");
        const projectB = ProjectId.make("project-b");
        const threadA = ThreadId.make("thread-a");
        const unstartedA = ThreadId.make("thread-a-unstarted");
        const triageB = ThreadId.make("thread-b-triage");
        const releaseB = ThreadId.make("thread-b-release");

        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;

          yield* seedProject(sql, projectA, "Project A", harness.cwd);
          yield* seedProject(sql, projectB, "Project B", "/work/project-b");

          const create = (threadId: ThreadId, projectId: ProjectId, title: string) =>
            orchestrator.dispatch({
              type: "thread.create",
              commandId: CommandId.make(`create:${threadId}`),
              threadId,
              projectId,
              title,
              modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: harness.cwd,
              createdBy: "user",
              creationSource: "web",
            });

          yield* create(threadA, projectA, "Fix dep bug");
          yield* create(unstartedA, projectA, "Draft thread");
          yield* create(triageB, projectB, "Project B thread");
          yield* create(releaseB, projectB, "Release thread");

          // Promote triageB BEFORE threadA starts its first turn.
          yield* orchestrator.dispatch({
            type: "thread.persistent-identity.set",
            commandId: CommandId.make("cmd:promote-triage"),
            threadId: triageB,
            persistentIdentity: {
              name: "Project B Triage",
              description: "Triages dependency bugs in Project B.",
            },
          });
          yield* worker.drain();

          const activeAgents = yield* listActivePersistentAgents(sql);
          assert.equal(activeAgents.length, 1);
          assert.equal(activeAgents[0]!.threadId, triageB);
          // No thread has started a turn yet, so no fan-out messages were queued.
          assert.deepEqual(yield* listStartedActiveThreads(sql), []);
          assert.equal(
            (yield* orchestrator.getThreadProjection(threadA)).nextTurnMessages?.length ?? 0,
            0,
          );

          // Turn 1 on threadA: receives the full startup <persistent_agents> block once.
          yield* startTurnAndAwaitRunning(
            threadA,
            "cmd:a-turn-1",
            "msg:a-1",
            "Check the dependency crash.",
            1,
          );
          assert.equal(harness.turns.length, 1);
          const turn1Text = harness.turns[0]!.turn.message.text;
          assert.include(turn1Text, "<persistent_agents>");
          assert.include(turn1Text, "Project B Triage");
          assert.include(turn1Text, triageB);
          assert.include(turn1Text, "Project B (/work/project-b)");
          assert.include(turn1Text, "Check the dependency crash.");

          // While threadA is STILL RUNNING Turn 1, promote releaseB and update it twice.
          yield* orchestrator.dispatch({
            type: "thread.persistent-identity.set",
            commandId: CommandId.make("cmd:promote-release-1"),
            threadId: releaseB,
            persistentIdentity: {
              name: "Release Bot",
              description: "First draft description.",
            },
          });
          yield* orchestrator.dispatch({
            type: "thread.persistent-identity.set",
            commandId: CommandId.make("cmd:promote-release-2"),
            threadId: releaseB,
            persistentIdentity: {
              name: "Release Bot",
              description: "Final release coordination description.",
            },
          });
          yield* worker.drain();

          // Repeated updates coalesced into ONE pending system next-turn message on threadA,
          // while unstartedA and releaseB itself received none.
          const pendingOnA =
            (yield* orchestrator.getThreadProjection(threadA)).nextTurnMessages ?? [];
          assert.equal(pendingOnA.length, 1);
          assert.equal(pendingOnA[0]!.status, "pending");
          assert.equal(pendingOnA[0]!.createdBy, "system");
          assert.include(pendingOnA[0]!.text, "Final release coordination description.");
          assert.notInclude(pendingOnA[0]!.text, "First draft description.");
          // Orchestrator protects system-staged next-turn messages from edit/cancel.
          const editSystem = yield* Effect.exit(
            orchestrator.dispatch({
              type: "next-turn-message.edit",
              commandId: CommandId.make("cmd:edit-system-ntm"),
              threadId: threadA,
              messageId: pendingOnA[0]!.id,
              text: "Tampered",
            }),
          );
          assert.isTrue(Exit.isFailure(editSystem));
          const cancelSystem = yield* Effect.exit(
            orchestrator.dispatch({
              type: "next-turn-message.cancel",
              commandId: CommandId.make("cmd:cancel-system-ntm"),
              threadId: threadA,
              messageId: pendingOnA[0]!.id,
            }),
          );
          assert.isTrue(Exit.isFailure(cancelSystem));
          assert.equal(
            (yield* orchestrator.getThreadProjection(unstartedA)).nextTurnMessages?.length ?? 0,
            0,
          );
          assert.equal(
            (yield* orchestrator.getThreadProjection(releaseB)).nextTurnMessages?.length ?? 0,
            0,
          );

          // Complete Turn 1 cleanly; threadA stays idle without being woken by the broadcast.
          yield* completeTurn(orchestrator, threadA, harness.turns[0]!);
          yield* worker.drain();
          assert.equal(harness.turns.length, 1);

          // Turn 2 on threadA: receives ONLY the coalesced <persistent_agents_update> (NOT the full startup block).
          yield* startTurnAndAwaitRunning(
            threadA,
            "cmd:a-turn-2",
            "msg:a-2",
            "Follow up on the crash.",
            2,
          );
          assert.equal(harness.turns.length, 2);
          const turn2Text = harness.turns[1]!.turn.message.text;
          assert.notInclude(turn2Text, "<persistent_agents>");
          assert.include(turn2Text, "<persistent_agents_update>");
          assert.include(turn2Text, "Release Bot");
          assert.include(turn2Text, "Final release coordination description.");
          assert.notInclude(turn2Text, "Queued context for this turn:");
          assert.include(turn2Text, "Follow up on the crash.");
          yield* completeTurn(orchestrator, threadA, harness.turns[1]!);
          yield* worker.drain();

          // Turn 3 on threadA with no further changes: receives ZERO persistent-agent context.
          yield* startTurnAndAwaitRunning(
            threadA,
            "cmd:a-turn-3",
            "msg:a-3",
            "One more question.",
            3,
          );
          assert.equal(harness.turns.length, 3);
          assert.equal(harness.turns[2]!.turn.message.text, "One more question.");
          yield* completeTurn(orchestrator, threadA, harness.turns[2]!);
          yield* worker.drain();

          // Archiving releaseB queues a removal update on threadA for its next turn.
          yield* orchestrator.dispatch({
            type: "thread.archive",
            commandId: CommandId.make("cmd:archive-release"),
            threadId: releaseB,
          });
          yield* worker.drain();
          assert.equal(harness.turns.length, 3);

          yield* startTurnAndAwaitRunning(threadA, "cmd:a-turn-4", "msg:a-4", "Ship it?", 4);
          assert.equal(harness.turns.length, 4);
          const turn4Text = harness.turns[3]!.turn.message.text;
          assert.include(turn4Text, "<persistent_agents_update>");
          assert.include(turn4Text, "no longer active");
          assert.include(turn4Text, "Release Bot");
          assert.include(turn4Text, "Ship it?");
          yield* completeTurn(orchestrator, threadA, harness.turns[3]!);
          yield* worker.drain();

          // Now unstartedA starts Turn 1: it receives only currently active triageB (not archived releaseB).
          yield* startTurnAndAwaitRunning(
            unstartedA,
            "cmd:unstarted-turn-1",
            "msg:unstarted-1",
            "Hello fresh thread.",
            1,
          );
          assert.equal(harness.turns.length, 5);
          const unstartedTurn1Text = harness.turns[4]!.turn.message.text;
          assert.include(unstartedTurn1Text, "<persistent_agents>");
          assert.include(unstartedTurn1Text, "Project B Triage");
          assert.notInclude(unstartedTurn1Text, "Release Bot");
          yield* completeTurn(orchestrator, unstartedA, harness.turns[4]!);
          yield* worker.drain();

          // Non-system callers cannot use reserved persistent-agent coalesce keys.
          const reservedAttempt = yield* Effect.exit(
            orchestrator.dispatch({
              type: "next-turn-message.enqueue",
              commandId: CommandId.make("cmd:reserved-coalesce"),
              threadId: threadA,
              messageId: MessageId.make("msg:reserved-1"),
              coalesceKey: "persistent-agent:spoof",
              text: "spoofed",
              createdBy: "user",
              creationSource: "web",
            }),
          );
          assert.isTrue(Exit.isFailure(reservedAttempt));

          // Reusing the same messageId in two different threads keeps both rows isolated.
          const sharedMsgId = MessageId.make("msg:shared-id");
          yield* orchestrator.dispatch({
            type: "next-turn-message.enqueue",
            commandId: CommandId.make("cmd:shared-a"),
            threadId: threadA,
            messageId: sharedMsgId,
            text: "Note for A",
            createdBy: "user",
            creationSource: "web",
          });
          yield* orchestrator.dispatch({
            type: "next-turn-message.enqueue",
            commandId: CommandId.make("cmd:shared-u"),
            threadId: unstartedA,
            messageId: sharedMsgId,
            text: "Note for unstartedA",
            createdBy: "user",
            creationSource: "web",
          });
          const pendingA = (yield* orchestrator.getThreadProjection(
            threadA,
          )).nextTurnMessages?.filter((m) => m.status === "pending");
          const pendingU = (yield* orchestrator.getThreadProjection(
            unstartedA,
          )).nextTurnMessages?.filter((m) => m.status === "pending");
          assert.isTrue(pendingA?.some((m) => m.id === sharedMsgId && m.text === "Note for A"));
          assert.isTrue(
            pendingU?.some((m) => m.id === sharedMsgId && m.text === "Note for unstartedA"),
          );

          // onlyIfUnused refuses to delete a thread that has a persistent identity or pending next-turn note.
          yield* orchestrator.dispatch({
            type: "thread.delete",
            commandId: CommandId.make("cmd:delete-unused-triage"),
            threadId: triageB,
            onlyIfUnused: true,
          });
          assert.isNull((yield* orchestrator.getThreadProjection(triageB)).thread.deletedAt);

          // Archive unstartedA (which saw triageB at startup, with zero next_turn_messages rows),
          // clear ALL remaining persistent identities (both triageB and archived releaseB) so zero
          // projection rows carry persistentIdentity, and unarchive unstartedA:
          // it must still receive an empty-roster reconcile via orchestration_events history.
          yield* orchestrator.dispatch({
            type: "thread.archive",
            commandId: CommandId.make("cmd:archive-unstarted-a"),
            threadId: unstartedA,
          });
          yield* orchestrator.dispatch({
            type: "thread.persistent-identity.set",
            commandId: CommandId.make("cmd:clear-triage-b"),
            threadId: triageB,
            persistentIdentity: null,
          });
          yield* orchestrator.dispatch({
            type: "thread.persistent-identity.set",
            commandId: CommandId.make("cmd:clear-release-b"),
            threadId: releaseB,
            persistentIdentity: null,
          });
          yield* worker.drain();
          yield* orchestrator.dispatch({
            type: "thread.unarchive",
            commandId: CommandId.make("cmd:unarchive-unstarted-a"),
            threadId: unstartedA,
          });
          yield* worker.drain();
          const reconciledPending = (yield* orchestrator.getThreadProjection(
            unstartedA,
          )).nextTurnMessages?.filter((m) => m.status === "pending" && m.createdBy === "system");
          assert.isTrue(
            reconciledPending?.some((m) =>
              m.text.includes("no other persistent agents are currently active."),
            ),
          );
        }).pipe(Effect.provide(harness.layerTest));
      }),
    ),
);

const hookServer = `
  const fs = require("node:fs");
  require("node:readline").createInterface({input: process.stdin}).on("line", line => {
    const {id, method, params} = JSON.parse(line);
    if (id == null) return;
    const send = result => console.log(JSON.stringify({jsonrpc: "2.0", id, result}));
    if (method === "initialize") return send({
      protocolVersion: params.protocolVersion, capabilities: {tools: {}},
      serverInfo: {name: "fixture", version: "1"}
    });
    if (method !== "tools/call" || params.name !== "observe") process.exit(1);
    const event = process.env.T3CODE_HOOK_EVENT;
    const args = params.arguments;
    fs.appendFileSync("calls", event + ":" + (args.source ?? args.reason ?? args.nested.id) + "\\n");
    const output = {hookSpecificOutput: {
      hookEventName: event, additionalContext: args.nested?.value ?? "welcome-" + args.session_id
    }};
    send(event === "TurnStart" ? {structuredContent: output, content: []}
      : {content: [{type: "text", text: JSON.stringify(output)}]});
  });
`;

it.live("binds Hotbed alongside MCP hooks and cleans up after provider detach", () =>
  Effect.gen(function* () {
    const harness = yield* withHarness("mcp-session-hooks");
    const fs = yield* FileSystem.FileSystem;
    const threadId = ThreadId.make("hooks-thread");
    const projectId = ProjectId.make("hooks-project");
    const handler = {
      type: "mcp_tool",
      server: "fixture",
      tool: "observe",
      onFailure: "block",
    } as const;
    const skillDir = harness.cwd + "/.agents/skills/hotbed-session-start";
    yield* fs.makeDirectory(skillDir, { recursive: true });
    yield* fs.writeFileString(skillDir + "/SKILL.md", "");
    const cli =
      harness.cwd + ((yield* HostProcess.Platform) === "win32" ? "/hotbed.exe" : "/hotbed");
    yield* fs.writeFileString(cli, "");
    yield* fs.chmod(cli, 0o755);
    const commands: string[] = [];
    const runner = ProcessRunner.ProcessRunner.of({
      run: ({ args, env, cwd }) =>
        Effect.sync(() => {
          assert.equal(env?.T3CODE_THREAD_ID, threadId);
          const operation = args[1]!;
          commands.push(operation);
          if (operation === "start") {
            assert.equal(cwd, harness.cwd);
            assert.include(args, modelSelection.model);
            assert.include(args, "t3-code");
            assert.notInclude(args, "--replace");
          }
          if (operation === "end")
            assert.deepEqual(args, ["session", "end", "--session", "blue-bird"]);
          return {
            stdout:
              operation === "status"
                ? JSON.stringify({
                    id: "blue-bird",
                    active: true,
                    agent: "t3-code",
                    source: "thread",
                    key: threadId,
                    t3codeThreadId: threadId,
                  })
                : operation === "current"
                  ? threadId
                  : "Hotbed startup briefing",
            stderr: "",
            code: ChildProcessSpawner.ExitCode(0),
            timedOut: false,
            stdoutTruncated: false,
            stderrTruncated: false,
            stdoutInvalidUtf8: false,
            stderrInvalidUtf8: false,
          };
        }),
    });
    const hooks = SessionHooks.layer.pipe(
      Layer.provide(Layer.succeed(HostProcess.HomeDirectory, harness.cwd)),
      Layer.provide(Layer.succeed(HostProcess.Environment, { PATH: harness.cwd })),
      Layer.provide(Layer.succeed(ProcessRunner.ProcessRunner, runner)),
      Layer.provide(
        Layer.mergeAll(
          ProjectStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
          ProjectionStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
          McpClientOAuth.layer.pipe(
            Layer.provide(ServerSecretStore.layer),
            Layer.provide(ServerConfig.layerTest(harness.cwd, { prefix: "session-hook-test-" })),
          ),
          ServerSettings.layerTest({
            hooks: {
              SessionStart: [{ matcher: "startup|resume", hooks: [handler] }],
              TurnStart: [
                {
                  matcher: "continue",
                  hooks: [
                    {
                      ...handler,
                      input: { nested: { id: "${session_id}", value: "model=${model}" } },
                    },
                  ],
                },
                { matcher: "never", hooks: [{ ...handler, server: "missing" }] },
              ],
              SessionEnd: [{ hooks: [handler] }],
            },
            mcpServers: {
              fixture: {
                enabled: true,
                transport: {
                  type: "stdio",
                  command: process.execPath,
                  env: [],
                  args: ["-e", hookServer],
                },
              },
            },
          }),
        ),
      ),
      Layer.provide(FetchHttpClient.layer),
    );
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      yield* seedProject(sql, projectId, "Hooks", harness.cwd);
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-hooks"),
        threadId,
        projectId,
        title: "Hooks",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: harness.cwd,
        createdBy: "user",
        creationSource: "web",
      });
      for (const ordinal of [1, 2]) {
        yield* startTurnAndAwaitRunning(
          threadId,
          `start-${ordinal}`,
          `msg-${ordinal}`,
          `hello ${ordinal}`,
          ordinal,
        );
        const recorded = harness.turns[ordinal - 1]!;
        assert.include(
          recorded.turn.message.text,
          ordinal === 1 ? "welcome-hooks-thread" : "model=" + modelSelection.model,
        );
        assert.equal(recorded.turn.message.text.includes("Hotbed startup briefing"), ordinal === 1);
        if (ordinal === 2) assert.notInclude(recorded.turn.message.text, "welcome-hooks-thread");
        yield* completeTurn(orchestrator, threadId, recorded);
        yield* worker.drain();
      }
      const projection = yield* orchestrator.getThreadProjection(threadId);
      yield* orchestrator.dispatch({
        type: "provider-session.detach",
        commandId: CommandId.make("detach-hooks"),
        threadId,
        providerSessionId: projection.providerSessions[0]!.id,
      });
      yield* worker.drain();
      assert.deepEqual(commands, ["start", "current"]);
      yield* orchestrator.dispatch({
        type: "thread.settle",
        threadId,
        commandId: CommandId.make("settle-hooks"),
      });
      yield* worker.drain();
      yield* orchestrator.dispatch({
        type: "thread.archive",
        threadId,
        commandId: CommandId.make("archive-hooks"),
      });
      yield* worker.drain();
      assert.deepEqual(commands, ["start", "current", "status", "end"]);
      assert.equal(
        yield* fs.readFileString(harness.cwd + "/calls"),
        "SessionStart:startup\nTurnStart:hooks-thread\nSessionEnd:settled\n",
      );
      yield* orchestrator.dispatch({
        type: "thread.unarchive",
        commandId: CommandId.make("reopen-hooks"),
        threadId,
      });
      yield* startTurnAndAwaitRunning(threadId, "start-3", "msg-3", "welcome back", 3);
      const resumed = harness.turns[2]!;
      assert.include(resumed.turn.message.text, "Hotbed startup briefing");
      yield* completeTurn(orchestrator, threadId, resumed);
      yield* worker.drain();
      yield* orchestrator.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("delete-hooks"),
        threadId,
      });
      yield* worker.drain();
      assert.deepEqual(commands, ["start", "current", "status", "end", "start", "status", "end"]);
    }).pipe(Effect.provide(harness.layerTest.pipe(Layer.provide(hooks))));
  }).pipe(Effect.scoped, Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
);
