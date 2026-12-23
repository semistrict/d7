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
import { SidePanelId } from "@t3tools/contracts/sidePanel";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import { ClaudeProviderCapabilities } from "./Adapters/ClaudeAdapterSupport.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";

const instanceId = ProviderInstanceId.make("claudeAgent");
const driver = ProviderDriverKind.make("claudeAgent");
const modelSelection = { instanceId, model: "claude-sonnet-4-6" };
const projectId = ProjectId.make("project:next-turn-messages");

interface RecordedTurn {
  readonly turn: ProviderAdapter.ProviderAdapterTurnInput;
  readonly events: Queue.Queue<ProviderAdapter.ProviderAdapterEvent>;
}

const withHarness = (options: {
  readonly name: string;
  readonly onStartTurn?: (
    turn: ProviderAdapter.ProviderAdapterTurnInput,
    index: number,
  ) => Effect.Effect<void, ProviderAdapter.ProviderAdapterError>;
}) =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace(options.name);
    const turns: Array<RecordedTurn> = [];
    const steered: Array<string> = [];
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
                const index = turns.length;
                if (options.onStartTurn !== undefined) {
                  yield* options.onStartTurn(turn, index);
                }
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
            steerTurn: (input) =>
              Effect.sync(() => {
                steered.push(input.message.text);
              }),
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
            { name: options.name },
            ProviderAdapterRegistry.layerSingle(adapter),
            { databaseLayer: layerDatabase, runEffectWorker: false },
          ),
        ),
      ),
      Layer.provideMerge(ServerSettings.layerTest()),
      Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
    );

    return { cwd, turns, steered, layerTest };
  });

const createThread = (
  orchestrator: Orchestrator.OrchestratorV2["Service"],
  threadId: ThreadId,
  cwd: string,
) =>
  orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`create:${threadId}`),
    threadId,
    projectId,
    title: "Next-turn test thread",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: cwd,
    createdBy: "user",
    creationSource: "web",
  });

const completeTurn = (
  orchestrator: Orchestrator.OrchestratorV2["Service"],
  threadId: ThreadId,
  recorded: RecordedTurn,
  options?: { readonly promptDropped?: boolean },
) =>
  Effect.gen(function* () {
    const projection = yield* orchestrator.getThreadProjection(threadId);
    const providerTurn = projection.providerTurns.find(
      (candidate) => candidate.runAttemptId === recorded.turn.attemptId,
    )!;
    const run = projection.runs.find((candidate) => candidate.id === recorded.turn.runId)!;
    const now = yield* DateTime.now;
    const status = options?.promptDropped ? ("failed" as const) : ("completed" as const);
    const runEnded = yield* orchestrator.streamDomainEvents.pipe(
      Stream.filter(
        (event): event is Extract<OrchestrationV2DomainEvent, { readonly type: "run.updated" }> =>
          event.type === "run.updated" &&
          event.payload.id === run.id &&
          event.payload.status === status,
      ),
      Stream.take(1),
      Stream.runDrain,
      Effect.forkScoped,
    );
    yield* Queue.offer(recorded.events, {
      type: "provider_turn.updated",
      driver,
      providerTurn: {
        ...providerTurn,
        status,
        completedAt: now,
        ...(options?.promptDropped ? { promptDropped: true as const } : {}),
      },
    });
    yield* Queue.offer(
      recorded.events,
      options?.promptDropped
        ? {
            type: "turn.terminal",
            driver,
            providerThreadId: providerTurn.providerThreadId,
            providerTurnId: providerTurn.id,
            runOrdinal: run.ordinal,
            status: "failed",
            failure: {
              class: "provider_error",
              message: "Prompt dropped",
              retryable: false,
              code: null,
            },
            threadDisposition: "reusable",
            failureItemOrdinal: 1,
            promptDropped: true as const,
          }
        : {
            type: "turn.terminal",
            driver,
            providerThreadId: providerTurn.providerThreadId,
            providerTurnId: providerTurn.id,
            runOrdinal: run.ordinal,
            status: "completed",
            failure: null,
            threadDisposition: "reusable",
          },
    );
    yield* Fiber.join(runEnded);
  });

it.effect(
  "stays dormant while idle, supports edit/reorder/cancel, injects once on next turn, and skips later turns",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* withHarness({ name: "next-turn-lifecycle" });
        const threadId = ThreadId.make("thread:next-turn-lifecycle");

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const threads = yield* ThreadManagementService.ThreadManagementService;
          yield* createThread(orchestrator, threadId, harness.cwd);

          const m1 = MessageId.make("msg:next-1");
          const m2 = MessageId.make("msg:next-2");
          const m3 = MessageId.make("msg:next-3");

          const staged1 = yield* threads.enqueueNextTurnMessage({
            projectId,
            commandId: CommandId.make("cmd:stage-1"),
            threadId,
            messageId: m1,
            text: "First note",
            createdBy: "agent",
            creationSource: "mcp",
          });
          assert.equal(staged1.nextTurnMessage.status, "pending");
          assert.equal(staged1.nextTurnMessage.position, 1);

          yield* threads.enqueueNextTurnMessage({
            projectId,
            commandId: CommandId.make("cmd:stage-2"),
            threadId,
            messageId: m2,
            text: "Second note",
            createdBy: "agent",
            creationSource: "mcp",
          });
          yield* threads.enqueueNextTurnMessage({
            projectId,
            commandId: CommandId.make("cmd:stage-3"),
            threadId,
            messageId: m3,
            text: "Cancel me",
            createdBy: "agent",
            creationSource: "mcp",
          });

          // Thread stays completely idle: no runs created, no provider calls made.
          yield* worker.drain();
          const idleProjection = yield* orchestrator.getThreadProjection(threadId);
          assert.lengthOf(idleProjection.runs, 0);
          assert.lengthOf(harness.turns, 0);
          const idleShell = yield* orchestrator.getThreadShell(threadId);
          assert.equal(idleShell?.status, "idle");

          // Edit m2, cancel m3, reorder m2 before m1.
          yield* orchestrator.dispatch({
            type: "next-turn-message.edit",
            commandId: CommandId.make("cmd:edit-2"),
            threadId,
            messageId: m2,
            text: "Second note (edited)",
          });
          yield* orchestrator.dispatch({
            type: "next-turn-message.cancel",
            commandId: CommandId.make("cmd:cancel-3"),
            threadId,
            messageId: m3,
          });
          yield* orchestrator.dispatch({
            type: "next-turn-message.reorder",
            commandId: CommandId.make("cmd:reorder-2"),
            threadId,
            messageId: m2,
            beforeMessageId: m1,
          });

          // Editing a cancelled message fails.
          const editCancelled = yield* Effect.exit(
            orchestrator.dispatch({
              type: "next-turn-message.edit",
              commandId: CommandId.make("cmd:edit-cancelled"),
              threadId,
              messageId: m3,
              text: "Too late",
            }),
          );
          assert.isTrue(Exit.isFailure(editCancelled));

          // Now trigger a regular user turn: m2 then m1 should be injected ahead of User message.
          const turn1Running = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "provider-turn.updated" && event.payload.status === "running",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("cmd:turn-1"),
            threadId,
            messageId: MessageId.make("msg:turn-1"),
            text: "Do the work",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(turn1Running);

          assert.lengthOf(harness.turns, 1);
          assert.equal(
            harness.turns[0]!.turn.message.text,
            "Queued context for this turn:\n\n[1]\n[T3 Code: this message came through T3 Code's tools, not from the user typing in this chat.]\n\nSecond note (edited)\n\n[2]\n[T3 Code: this message came through T3 Code's tools, not from the user typing in this chat.]\n\nFirst note\n\nUser message:\nDo the work",
          );
          assert.equal(
            harness.turns[0]!.turn.inlineContextLength,
            harness.turns[0]!.turn.message.text.length - "Do the work".length,
          );

          const afterTurn1 = yield* orchestrator.getThreadProjection(threadId);
          assert.lengthOf(afterTurn1.runs, 1);
          const delivered = (afterTurn1.nextTurnMessages ?? []).filter(
            (message) => message.status === "delivered",
          );
          assert.deepEqual(
            delivered.map((message) => message.id),
            [m2, m1],
          );
          assert.isTrue(
            delivered.every((message) => message.deliveredByRunId === afterTurn1.runs[0]!.id),
          );

          // Editing an already-delivered message fails.
          const editDelivered = yield* Effect.exit(
            orchestrator.dispatch({
              type: "next-turn-message.edit",
              commandId: CommandId.make("cmd:edit-delivered"),
              threadId,
              messageId: m1,
              text: "Too late",
            }),
          );
          assert.isTrue(Exit.isFailure(editDelivered));

          yield* completeTurn(orchestrator, threadId, harness.turns[0]!);
          yield* worker.drain();

          // A second turn must not re-inject already-delivered messages.
          const turn2Running = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "provider-turn.updated" &&
                event.payload.status === "running" &&
                event.payload.ordinal === 2,
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("cmd:turn-2"),
            threadId,
            messageId: MessageId.make("msg:turn-2"),
            text: "Follow-up",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(turn2Running);

          assert.lengthOf(harness.turns, 2);
          assert.equal(harness.turns[1]!.turn.message.text, "Follow-up");
          assert.isUndefined(harness.turns[1]!.turn.inlineContextLength);
        }).pipe(Effect.provide(harness.layerTest));
      }),
    ),
);

it.effect(
  "defers pending next-turn messages past slash commands and restores on dropped prompts",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* withHarness({ name: "next-turn-slash-and-drop" });
        const threadId = ThreadId.make("thread:next-turn-slash-and-drop");

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          yield* createThread(orchestrator, threadId, harness.cwd);

          const stagedId = MessageId.make("msg:staged-note");
          yield* orchestrator.dispatch({
            type: "next-turn-message.enqueue",
            commandId: CommandId.make("cmd:stage"),
            threadId,
            messageId: stagedId,
            text: "Keep this until a real prompt succeeds",
            createdBy: "agent",
            creationSource: "mcp",
          });

          // 1. Slash command turn must not consume the staged message.
          const slashRunning = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "provider-turn.updated" && event.payload.status === "running",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("cmd:slash"),
            threadId,
            messageId: MessageId.make("msg:slash"),
            text: "/context",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(slashRunning);

          assert.equal(harness.turns[0]!.turn.message.text, "/context");
          yield* completeTurn(orchestrator, threadId, harness.turns[0]!);
          yield* worker.drain();

          const afterSlash = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(afterSlash.nextTurnMessages?.[0]?.status, "pending");

          // 2. Real prompt turn receives the staged message, then drops its prompt on terminal -> restored to pending!
          const droppedRunning = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "provider-turn.updated" &&
                event.payload.status === "running" &&
                event.payload.ordinal === 2,
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("cmd:dropped"),
            threadId,
            messageId: MessageId.make("msg:dropped"),
            text: "Attempt 1",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(droppedRunning);

          assert.equal(
            harness.turns[1]!.turn.message.text,
            "Queued context for this turn:\n[T3 Code: this message came through T3 Code's tools, not from the user typing in this chat.]\n\nKeep this until a real prompt succeeds\n\nUser message:\nAttempt 1",
          );

          // Staging another message while a turn is running neither steers nor starts a turn.
          const midTurnId = MessageId.make("msg:mid-turn");
          yield* orchestrator.dispatch({
            type: "next-turn-message.enqueue",
            commandId: CommandId.make("cmd:mid-turn"),
            threadId,
            messageId: midTurnId,
            text: "Arrived mid-turn",
            createdBy: "agent",
            creationSource: "mcp",
          });
          assert.lengthOf(harness.steered, 0);

          yield* completeTurn(orchestrator, threadId, harness.turns[1]!, { promptDropped: true });
          yield* worker.drain();

          const afterDrop = yield* orchestrator.getThreadProjection(threadId);
          assert.deepEqual(
            (afterDrop.nextTurnMessages ?? [])
              .filter((message) => message.status === "pending")
              .map((message) => message.id),
            [stagedId, midTurnId],
          );
          // Thread is idle again; mid-turn staged message did NOT auto-trigger a turn.
          assert.lengthOf(harness.turns, 2);

          // 3. Next turn receives both the restored staged message and the mid-turn message in order.
          const nextRunning = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "provider-turn.updated" &&
                event.payload.status === "running" &&
                event.payload.ordinal === 3,
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("cmd:attempt-2"),
            threadId,
            messageId: MessageId.make("msg:attempt-2"),
            text: "Attempt 2",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(nextRunning);

          assert.isTrue(
            harness.turns[2]!.turn.message.text.endsWith(
              "Queued context for this turn:\n\n[1]\n[T3 Code: this message came through T3 Code's tools, not from the user typing in this chat.]\n\nKeep this until a real prompt succeeds\n\n[2]\n[T3 Code: this message came through T3 Code's tools, not from the user typing in this chat.]\n\nArrived mid-turn\n\nUser message:\nAttempt 2",
            ),
          );
        }).pipe(Effect.provide(harness.layerTest));
      }),
    ),
);

it.effect("names a thread's side panels to its agent once, and again when they change", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread:side-panels");
      const harness = yield* withHarness({ name: "side-panels" });

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        yield* createThread(orchestrator, threadId, harness.cwd);
        const addPanel = (name: string) =>
          orchestrator.dispatch({
            type: "thread.side-panel.set",
            commandId: CommandId.make(`cmd:panel:${name}`),
            threadId,
            panelId: SidePanelId.make(name),
            panel: { name, url: `http://127.0.0.1:4000/s/acme/${name}/` },
          });
        const prompt = Effect.fn("prompt")(function* (text: string) {
          const running = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "provider-turn.updated" && event.payload.status === "running",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`cmd:${text}`),
            threadId,
            messageId: MessageId.make(`msg:${text}`),
            text,
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(running);
          const recorded = harness.turns.at(-1)!;
          yield* completeTurn(orchestrator, threadId, recorded);
          yield* worker.drain();
          return recorded.turn.message.text;
        });

        yield* addPanel("checklist");
        assert.include(yield* prompt("First"), 'Side panels beside this chat: "checklist".');
        assert.equal(yield* prompt("Second"), "Second");
        yield* addPanel("board");
        assert.include(yield* prompt("Third"), '"checklist", "board"');
      }).pipe(Effect.provide(harness.layerTest));
    }),
  ),
);
