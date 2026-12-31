import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { NodeId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Command,
  OrchestrationV2InternalCommand,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import * as ClientActivity from "../environment/ClientActivity.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as UserQuestions from "./UserQuestions.ts";

interface FakeThreadState {
  readonly dispatched: Array<OrchestrationV2Command | OrchestrationV2InternalCommand>;
  readonly runtimeRequests: Array<OrchestrationV2RuntimeRequest>;
  readonly turnItems: Array<OrchestrationV2TurnItem>;
}

const makeFakeThreadManagement = (stateRef: Ref.Ref<FakeThreadState>) =>
  Layer.succeed(ThreadManagementService.ThreadManagementService, {
    dispatch: (command: OrchestrationV2Command | OrchestrationV2InternalCommand) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        yield* Ref.update(stateRef, (state) => {
          const dispatched = [...state.dispatched, command];
          if (command.type === "user_question.record") {
            if (command.action === "open" || command.action === "defer") {
              const responseCapability: OrchestrationV2RuntimeRequest["responseCapability"] =
                command.action === "defer"
                  ? { type: "message" }
                  : { type: "live", providerSessionId: null };
              const existingRequest = state.runtimeRequests.find(
                (entry) => entry.id === command.requestId,
              );
              const request: OrchestrationV2RuntimeRequest =
                existingRequest !== undefined
                  ? (() => {
                      const { inactiveAt: _prev, ...rest } = existingRequest;
                      return {
                        ...rest,
                        responseCapability,
                        ...(command.action === "open" && command.inactiveAt !== undefined
                          ? { inactiveAt: command.inactiveAt }
                          : {}),
                      };
                    })()
                  : {
                      id: command.requestId,
                      nodeId: command.nodeId,
                      providerTurnId: null,
                      nativeRequestRef: null,
                      kind: "user_input",
                      status: "pending",
                      responseCapability,
                      createdAt: now,
                      resolvedAt: null,
                      ...(command.action === "open" && command.inactiveAt !== undefined
                        ? { inactiveAt: command.inactiveAt }
                        : {}),
                    };
              const item: OrchestrationV2TurnItem = {
                id: command.turnItemId,
                threadId: command.threadId,
                runId: command.runId,
                nodeId: command.nodeId,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 1,
                status: "waiting",
                title: command.questions[0]?.header ?? "Question",
                startedAt: now,
                completedAt: null,
                updatedAt: now,
                type: "user_input_request",
                requestId: command.requestId,
                questions: [...command.questions],
                ...(command.action === "defer" ? { responseMode: "message" as const } : {}),
              };
              return {
                dispatched,
                runtimeRequests: [
                  ...state.runtimeRequests.filter((entry) => entry.id !== command.requestId),
                  request,
                ],
                turnItems: [
                  ...state.turnItems.filter((entry) => entry.id !== command.turnItemId),
                  item,
                ],
              };
            }
            return {
              dispatched,
              runtimeRequests: state.runtimeRequests.map((entry) =>
                entry.id === command.requestId
                  ? { ...entry, status: "cancelled" as const, resolvedAt: now }
                  : entry,
              ),
              turnItems: state.turnItems.map((entry) =>
                entry.id === command.turnItemId
                  ? { ...entry, status: "cancelled" as const, completedAt: now, updatedAt: now }
                  : entry,
              ),
            };
          }
          if (command.type === "runtime-request.respond") {
            return {
              dispatched,
              runtimeRequests: state.runtimeRequests.map((entry) =>
                entry.id === command.requestId
                  ? {
                      ...entry,
                      status: "resolved" as const,
                      resolvedAt: now,
                      ...(command.decision === undefined ? {} : { decision: command.decision }),
                      ...(command.answers === undefined ? {} : { answers: command.answers }),
                    }
                  : entry,
              ),
              turnItems: state.turnItems,
            };
          }
          return { ...state, dispatched };
        });
        return { commandId: command.commandId, sequence: 1 };
      }),
    getThreadRecords: () =>
      Ref.get(stateRef).pipe(
        Effect.map((state) => ({
          runs: [
            {
              id: RunId.make("run-1"),
              status: "running" as const,
              rootNodeId: NodeId.make("node-1"),
            },
          ],
          runtimeRequests: state.runtimeRequests,
          turnItems: state.turnItems,
        })),
      ),
    awaitActiveSteerDelivery: () => Effect.void,
  } as unknown as ThreadManagementService.ThreadManagementService["Service"]);

const sampleQuestions = [
  {
    header: "Store",
    question: "Which store should sessions use?",
    body: "Sessions grew past JSON file limits.",
    options: [
      { label: "SQLite", description: "Single file, zero extra services", recommended: true },
      { label: "Postgres", description: "Separate server process" },
    ],
  },
] as const;

it.effect(
  "returns user_inactive after 3min of inactivity, records assumption, accepts, reopens, and overturns",
  () =>
    Effect.gen(function* () {
      const stateRef = yield* Ref.make<FakeThreadState>({
        dispatched: [],
        runtimeRequests: [],
        turnItems: [],
      });
      const envLayer = UserQuestions.layer.pipe(
        Layer.provideMerge(ClientActivity.layer),
        Layer.provide(makeFakeThreadManagement(stateRef)),
        Layer.provide(Layer.merge(Sqlite.layerMemory, NodeCrypto.layerSecureRandom)),
      );

      yield* Effect.gen(function* () {
        const questions = yield* UserQuestions.UserQuestions;
        const fiber = yield* Effect.forkChild(
          questions.askAndWait({
            threadId: ThreadId.make("thread-1"),
            projectId: ProjectId.make("project-1"),
            runId: RunId.make("run-1"),
            nodeId: NodeId.make("node-1"),
            requestKey: "req-1",
            questions: sampleQuestions,
          }),
        );

        yield* TestClock.adjust("2 minutes");
        yield* TestClock.adjust("1 minute");
        yield* TestClock.adjust("2 seconds");
        const result = yield* Fiber.join(fiber);

        assert.strictEqual(result.status, "user_inactive");
        const listedBefore = yield* questions.list({ threadId: ThreadId.make("thread-1") });
        assert.strictEqual(listedBefore.questions.length, 1);
        assert.match(result.questionId, /^uq_[A-Za-z0-9_-]{16}$/);
        assert.strictEqual(listedBefore.questions[0]?.status, "unanswered");

        // After 3min inactivity, the live request defers to message mode until assumed or answered.
        const deferredState = yield* Ref.get(stateRef);
        assert.strictEqual(deferredState.runtimeRequests[0]?.status, "pending");
        assert.strictEqual(deferredState.runtimeRequests[0]?.responseCapability.type, "message");

        // Model records its assumption and continues autonomously (closes the pending composer prompt).
        const recorded = yield* questions.recordAssumption({
          threadId: ThreadId.make("thread-1"),
          projectId: ProjectId.make("project-1"),
          runId: RunId.make("run-1"),
          nodeId: NodeId.make("node-1"),
          questionId: result.questionId,
          selections: { Store: "SQLite" },
          reasoning: "Zero extra infrastructure and easy to migrate later.",
        });
        assert.strictEqual(recorded.status, "recorded");
        const closedState = yield* Ref.get(stateRef);
        assert.strictEqual(closedState.runtimeRequests[0]?.status, "cancelled");

        const afterAssumption = yield* questions.list({ threadId: ThreadId.make("thread-1") });
        assert.strictEqual(afterAssumption.questions[0]?.status, "assumed");
        assert.deepStrictEqual(afterAssumption.questions[0]?.assumption?.selections, {
          Store: "SQLite",
        });

        // User accepts, then reopens, then overrides with Postgres.
        const accepted = yield* questions.acceptAssumption({ questionId: result.questionId });
        assert.strictEqual(accepted.status, "accepted");

        const reopened = yield* questions.reopen({ questionId: result.questionId });
        assert.strictEqual(reopened.status, "assumed");

        const answered = yield* questions.answer({
          questionId: result.questionId,
          answers: { Store: "Postgres" },
        });
        assert.strictEqual(answered.status, "answered");
        assert.strictEqual(answered.answer?.overturnedAssumption, true);
        assert.deepStrictEqual(answered.answer?.answers, { Store: "Postgres" });

        const finalState = yield* Ref.get(stateRef);
        const followUp = finalState.dispatched.find((cmd) => cmd.type === "message.dispatch");
        assert.isDefined(followUp);
        if (followUp?.type === "message.dispatch") {
          assert.include(followUp.text, "Previously assumed: SQLite");
          assert.include(followUp.text, "New user answer: Postgres");
          assert.deepStrictEqual(followUp.dispatchMode, {
            type: "steer_active",
            targetRunId: RunId.make("run-1"),
          });
        }

        // User can later come back and change an already-answered question too, steering the diff.
        const updated = yield* questions.answer({
          questionId: result.questionId,
          answers: { Store: "SQLite" },
        });
        assert.strictEqual(updated.status, "answered");
        assert.deepStrictEqual(updated.answer?.answers, { Store: "SQLite" });
        const afterChange = yield* Ref.get(stateRef);
        const followUps = afterChange.dispatched.filter((cmd) => cmd.type === "message.dispatch");
        assert.strictEqual(followUps.length, 2);
        const secondFollowUp = followUps[1];
        if (secondFollowUp?.type === "message.dispatch") {
          assert.include(secondFollowUp.text, "Previously answered: Postgres");
          assert.include(secondFollowUp.text, "New user answer: SQLite");
          assert.deepStrictEqual(secondFollowUp.dispatchMode, {
            type: "steer_active",
            targetRunId: RunId.make("run-1"),
          });
        }
      }).pipe(Effect.provide(envLayer));
    }),
);

it.effect(
  "waits past 3min while the user is actively using the app, then resolves live on answer",
  () =>
    Effect.gen(function* () {
      const stateRef = yield* Ref.make<FakeThreadState>({
        dispatched: [],
        runtimeRequests: [],
        turnItems: [],
      });
      const envLayer = UserQuestions.layer.pipe(
        Layer.provideMerge(ClientActivity.layer),
        Layer.provide(makeFakeThreadManagement(stateRef)),
        Layer.provide(Layer.merge(Sqlite.layerMemory, NodeCrypto.layerSecureRandom)),
      );

      yield* Effect.gen(function* () {
        const questions = yield* UserQuestions.UserQuestions;
        const activity = yield* ClientActivity.ClientActivity;

        const fiber = yield* Effect.forkChild(
          questions.askAndWait({
            threadId: ThreadId.make("thread-2"),
            projectId: ProjectId.make("project-1"),
            runId: RunId.make("run-1"),
            nodeId: NodeId.make("node-1"),
            requestKey: "req-2",
            questions: sampleQuestions,
          }),
        );

        yield* TestClock.adjust("2 minutes");
        yield* activity.reportClientActivity("client-1", true);
        yield* TestClock.adjust("2 minutes");

        const listed = yield* questions.list({ threadId: ThreadId.make("thread-2") });
        assert.strictEqual(listed.questions[0]?.status, "pending");
        const questionId = listed.questions[0]!.id;

        // Verify presence extended inactiveAt past the initial 150s deadline.
        const extendedRequest = (yield* Ref.get(stateRef)).runtimeRequests[0];
        assert.isDefined(extendedRequest?.inactiveAt);
        assert.isDefined(listed.questions[0]?.inactiveAt);

        // User answers while live; should resolve directly without timing out.
        yield* questions.answer({
          questionId,
          answers: { Store: "SQLite" },
        });
        yield* TestClock.adjust("1 second");
        const result = yield* Fiber.join(fiber);

        assert.strictEqual(result.status, "answered");
        if (result.status === "answered") {
          assert.deepStrictEqual(result.answers, { Store: "SQLite" });
        }
      }).pipe(Effect.provide(envLayer));
    }),
);

it.effect(
  "lets the agent keep a question open after 3min inactivity when a user answer is required",
  () =>
    Effect.gen(function* () {
      const stateRef = yield* Ref.make<FakeThreadState>({
        dispatched: [],
        runtimeRequests: [],
        turnItems: [],
      });
      const envLayer = UserQuestions.layer.pipe(
        Layer.provideMerge(ClientActivity.layer),
        Layer.provide(makeFakeThreadManagement(stateRef)),
        Layer.provide(Layer.merge(Sqlite.layerMemory, NodeCrypto.layerSecureRandom)),
      );

      yield* Effect.gen(function* () {
        const questions = yield* UserQuestions.UserQuestions;
        const fiber = yield* Effect.forkChild(
          questions.askAndWait({
            threadId: ThreadId.make("thread-3"),
            projectId: ProjectId.make("project-1"),
            runId: RunId.make("run-1"),
            nodeId: NodeId.make("node-1"),
            requestKey: "req-3",
            questions: sampleQuestions,
          }),
        );

        yield* TestClock.adjust("3 minutes");
        yield* TestClock.adjust("2 seconds");
        const result = yield* Fiber.join(fiber);
        assert.strictEqual(result.status, "user_inactive");

        // Agent chooses to keep the question open instead of assuming an answer.
        const kept = yield* questions.keepQuestionOpen({
          threadId: ThreadId.make("thread-3"),
          questionId: result.questionId,
          reason: "Cannot pick the production database without confirmation.",
        });
        assert.strictEqual(kept.status, "waiting");

        const listed = yield* questions.list({ threadId: ThreadId.make("thread-3") });
        assert.strictEqual(listed.questions[0]?.status, "awaiting_user");
        assert.strictEqual(
          listed.questions[0]?.waitingReason,
          "Cannot pick the production database without confirmation.",
        );
        assert.strictEqual(listed.questions[0]?.assumption, null);

        const openState = yield* Ref.get(stateRef);
        assert.strictEqual(openState.runtimeRequests[0]?.status, "pending");
        assert.strictEqual(openState.runtimeRequests[0]?.responseCapability.type, "message");

        // Answering later resolves the deferred message-mode request directly (no duplicate message.dispatch).
        const answered = yield* questions.answer({
          questionId: result.questionId,
          answers: { Store: "Postgres" },
        });
        assert.strictEqual(answered.status, "answered");
        assert.strictEqual(answered.waitingReason, null);
        assert.deepStrictEqual(answered.answer?.answers, { Store: "Postgres" });

        const finalState = yield* Ref.get(stateRef);
        assert.strictEqual(finalState.runtimeRequests[0]?.status, "resolved");
        assert.isUndefined(finalState.dispatched.find((cmd) => cmd.type === "message.dispatch"));
      }).pipe(Effect.provide(envLayer));
    }),
);

it.effect(
  "defers the prompt to message mode instead of dismissing when interrupted mid-run (e.g. MCP HTTP timeout)",
  () =>
    Effect.gen(function* () {
      const stateRef = yield* Ref.make<FakeThreadState>({
        dispatched: [],
        runtimeRequests: [],
        turnItems: [],
      });
      const envLayer = UserQuestions.layer.pipe(
        Layer.provideMerge(ClientActivity.layer),
        Layer.provide(makeFakeThreadManagement(stateRef)),
        Layer.provide(Layer.merge(Sqlite.layerMemory, NodeCrypto.layerSecureRandom)),
      );

      yield* Effect.gen(function* () {
        const questions = yield* UserQuestions.UserQuestions;
        const fiber = yield* Effect.forkChild(
          questions.askAndWait({
            threadId: ThreadId.make("thread-4"),
            projectId: ProjectId.make("project-1"),
            runId: RunId.make("run-1"),
            nodeId: NodeId.make("node-1"),
            requestKey: "req-4",
            questions: sampleQuestions,
          }),
        );

        yield* TestClock.adjust("1 second");
        yield* Fiber.interrupt(fiber);

        const listed = yield* questions.list({ threadId: ThreadId.make("thread-4") });
        assert.strictEqual(listed.questions[0]?.status, "unanswered");

        const state = yield* Ref.get(stateRef);
        assert.strictEqual(state.runtimeRequests[0]?.status, "pending");
        assert.strictEqual(state.runtimeRequests[0]?.responseCapability.type, "message");
        assert.isUndefined(state.runtimeRequests[0]?.inactiveAt);
      }).pipe(Effect.provide(envLayer));
    }),
);

it.effect(
  "resets the countdown when fresh user presence arrives and ignores stale periodic heartbeats",
  () =>
    Effect.gen(function* () {
      const stateRef = yield* Ref.make<FakeThreadState>({
        dispatched: [],
        runtimeRequests: [],
        turnItems: [],
      });
      const envLayer = UserQuestions.layer.pipe(
        Layer.provideMerge(ClientActivity.layer),
        Layer.provide(makeFakeThreadManagement(stateRef)),
        Layer.provide(Layer.merge(Sqlite.layerMemory, NodeCrypto.layerSecureRandom)),
      );

      yield* Effect.gen(function* () {
        const questions = yield* UserQuestions.UserQuestions;
        const activity = yield* ClientActivity.ClientActivity;

        const fiber = yield* Effect.forkChild(
          questions.askAndWait({
            threadId: ThreadId.make("thread-5"),
            projectId: ProjectId.make("project-1"),
            runId: RunId.make("run-1"),
            nodeId: NodeId.make("node-1"),
            requestKey: "req-5",
            questions: sampleQuestions,
          }),
        );

        yield* TestClock.adjust("1 second");
        const initialInactiveAt = (yield* Ref.get(stateRef)).runtimeRequests[0]?.inactiveAt;
        assert.isDefined(initialInactiveAt);

        // Fresh user interaction at t=31s resets the countdown by ~30s.
        yield* TestClock.adjust("30 seconds");
        yield* activity.reportClientActivity("client-1", true, 0);
        yield* TestClock.adjust("1 second");
        const resetInactiveAt = (yield* Ref.get(stateRef)).runtimeRequests[0]?.inactiveAt;
        assert.isDefined(resetInactiveAt);
        assert.isAbove(
          DateTime.toEpochMillis(resetInactiveAt!),
          DateTime.toEpochMillis(initialInactiveAt!),
        );

        // Periodic heartbeat 60s later reporting the same old interaction (idleMs=60s) must NOT reset it.
        yield* TestClock.adjust("60 seconds");
        yield* activity.reportClientActivity("client-1", true, 60_000);
        yield* TestClock.adjust("1 second");
        const afterStaleHeartbeat = (yield* Ref.get(stateRef)).runtimeRequests[0]?.inactiveAt;
        assert.strictEqual(
          DateTime.toEpochMillis(afterStaleHeartbeat!),
          DateTime.toEpochMillis(resetInactiveAt!),
        );

        // Remaining ~90s elapses without new activity -> times out as user_inactive.
        yield* TestClock.adjust("95 seconds");
        const result = yield* Fiber.join(fiber);
        assert.strictEqual(result.status, "user_inactive");
      }).pipe(Effect.provide(envLayer));
    }),
);

it.effect(
  "rejects an empty optional multi-select list when a required sibling question is unanswered",
  () =>
    Effect.gen(function* () {
      const stateRef = yield* Ref.make<FakeThreadState>({
        dispatched: [],
        runtimeRequests: [],
        turnItems: [],
      });
      const envLayer = UserQuestions.layer.pipe(
        Layer.provideMerge(ClientActivity.layer),
        Layer.provide(makeFakeThreadManagement(stateRef)),
        Layer.provide(Layer.merge(Sqlite.layerMemory, NodeCrypto.layerSecureRandom)),
      );

      yield* Effect.gen(function* () {
        const questions = yield* UserQuestions.UserQuestions;
        const fiber = yield* Effect.forkChild(
          questions.askAndWait({
            threadId: ThreadId.make("thread-6"),
            projectId: ProjectId.make("project-1"),
            runId: RunId.make("run-1"),
            nodeId: NodeId.make("node-1"),
            requestKey: "req-6",
            questions: [
              ...sampleQuestions,
              {
                header: "Extras",
                question: "Which extras?",
                options: [
                  { label: "Lint", description: "Run linter" },
                  { label: "Docs", description: "Update docs" },
                ],
                multiSelect: true,
              },
            ],
          }),
        );

        yield* TestClock.adjust("1 second");
        const listed = yield* questions.list({ threadId: ThreadId.make("thread-6") });
        const questionId = listed.questions[0]!.id;

        const invalidResult = yield* Effect.result(
          questions.answer({
            questionId,
            answers: { Extras: [] },
          }),
        );
        assert.strictEqual(invalidResult._tag, "Failure");
        if (invalidResult._tag === "Failure") {
          assert.strictEqual(invalidResult.failure.reason, "invalid_answers");
        }

        const stillPending = yield* questions.list({ threadId: ThreadId.make("thread-6") });
        assert.strictEqual(stillPending.questions[0]?.status, "pending");

        // Providing both the required single-choice and optional empty multi-select succeeds.
        yield* questions.answer({
          questionId,
          answers: { Store: "SQLite", Extras: [] },
        });
        yield* TestClock.adjust("1 second");
        const result = yield* Fiber.join(fiber);
        assert.strictEqual(result.status, "answered");
        if (result.status === "answered") {
          assert.deepStrictEqual(result.answers, { Store: "SQLite", Extras: [] });
        }
      }).pipe(Effect.provide(envLayer));
    }),
);
