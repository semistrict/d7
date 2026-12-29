import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { resolveProjectProviderInstanceEnabled } from "@t3tools/contracts/settings";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { loadThreadClaimedTasks } from "../cloud/workstreamContext.ts";
import * as ClientActivity from "../environment/ClientActivity.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as UserQuestions from "../questions/UserQuestions.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  buildIdleGuidancePrompt,
  idleGuidanceBaseEligible,
  idleGuidanceCandidate,
  idleGuidanceCommandId,
  idleGuidanceMessageId,
  idleGuidanceSummary,
  type IdleGuidanceClaimedTask,
} from "./IdleGuidance.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";

// Wait for 2 minutes of inactivity on the thread before prompting, resetting whenever the user
// interacts with the thread so active reading or typing is not interrupted.
const DEFAULT_IDLE_GUIDANCE_DELAY_MS = 120_000;

export class IdleGuidanceDelayMs extends Context.Reference<number>(
  "t3/orchestration-v2/IdleGuidanceReactor/DelayMs",
  { defaultValue: () => DEFAULT_IDLE_GUIDANCE_DELAY_MS },
) {}

export class IdleGuidanceClaimedTasksLoader extends Context.Reference<
  ((threadId: ThreadId) => Effect.Effect<ReadonlyArray<IdleGuidanceClaimedTask>>) | undefined
>("t3/orchestration-v2/IdleGuidanceReactor/ClaimedTasksLoader", {
  defaultValue: () => undefined,
}) {}

export class IdleGuidanceReactor extends Context.Service<
  IdleGuidanceReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly evaluateCompletedRun: (threadId: ThreadId, runId: RunId) => Effect.Effect<void>;
  }
>()("t3/orchestration-v2/IdleGuidanceReactor") {}

const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const mcpSessionsOption = yield* Effect.serviceOption(McpProviderSessions.McpProviderSessions);
  const userQuestionsOption = yield* Effect.serviceOption(UserQuestions.UserQuestions);
  const clientActivityOption = yield* Effect.serviceOption(ClientActivity.ClientActivity);
  const serverSecretsOption = yield* Effect.serviceOption(ServerSecretStore.ServerSecretStore);
  const serverEnvironmentOption = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
  const delayMs = yield* IdleGuidanceDelayMs;
  const customClaimedTasksLoader = yield* IdleGuidanceClaimedTasksLoader;

  const loadClaimedTasks = (
    threadId: ThreadId,
  ): Effect.Effect<ReadonlyArray<IdleGuidanceClaimedTask>> =>
    customClaimedTasksLoader !== undefined
      ? customClaimedTasksLoader(threadId)
      : loadThreadClaimedTasks({
          secrets: serverSecretsOption,
          environment: serverEnvironmentOption,
          threadId,
        });

  const evaluateCompletedRun: IdleGuidanceReactor["Service"]["evaluateCompletedRun"] = Effect.fn(
    "IdleGuidanceReactor.evaluateCompletedRun",
  )(
    function* (threadId: ThreadId, completedRunId: RunId) {
      const startedWaitingAtMs = yield* Clock.currentTimeMillis;
      let deadlineMs = startedWaitingAtMs + delayMs;

      const waitForInactivity = Effect.gen(function* () {
        if (delayMs <= 0) return;
        while (true) {
          const nowMs = yield* Clock.currentTimeMillis;
          if (Option.isSome(clientActivityOption)) {
            const threadActivityAt =
              yield* clientActivityOption.value.lastThreadActivityAt(threadId);
            if (threadActivityAt !== null && threadActivityAt > startedWaitingAtMs) {
              deadlineMs = Math.max(deadlineMs, threadActivityAt + delayMs);
            }
          }
          const remainingMs = deadlineMs - nowMs;
          if (remainingMs <= 0) break;
          yield* Effect.sleep(Duration.millis(remainingMs));
        }
      });

      while (true) {
        yield* waitForInactivity;

        const currentSettings = yield* settings.getSettings;
        if (!currentSettings.promptIdleAgentsForGuidance) return;

        const thread = yield* projections.getThread(threadId);
        if (
          !resolveProjectProviderInstanceEnabled(
            currentSettings,
            thread.projectId,
            thread.providerInstanceId,
          )
        ) {
          return;
        }

        if (Option.isSome(mcpSessionsOption)) {
          const mcpSession = yield* mcpSessionsOption.value.read(threadId);
          // Only nudge threads whose active session exposes T3 MCP tools (`ask_user_question`).
          if (mcpSession === undefined) return;
          if (mcpSession.hasPendingWake !== undefined && (yield* mcpSession.hasPendingWake)) {
            return;
          }
        }

        const activeProviderThreadIds =
          thread.activeProviderThreadId === null ? [] : [thread.activeProviderThreadId];
        const [records, shell, questionsResult] = yield* Effect.all([
          projections.getThreadRecords(
            threadId,
            [
              "runs",
              "messages",
              "providerThreads",
              "runtimeRequests",
              "turnItems",
              "contextTransfers",
            ],
            {
              messageRoles: ["user"],
              turnItemTypes: ["command_execution", "dynamic_tool", "subagent"],
              turnItemStatuses: ["pending", "running", "waiting"],
              runStatuses: ["preparing", "queued", "starting", "running", "waiting", "rolled_back"],
              includeLatestRun: true,
              providerThreadIds: activeProviderThreadIds,
              runtimeRequestStatuses: ["pending"],
              contextTransferStatuses: ["pending"],
            },
          ),
          projections.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null)),
          Option.isSome(userQuestionsOption)
            ? userQuestionsOption.value
                .list({ threadId, includeResolved: true })
                .pipe(Effect.map((result) => result.questions))
            : Effect.succeed([]),
        ]);

        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        const baseCandidate = idleGuidanceBaseEligible({
          records,
          shell,
          questions: questionsResult,
          nowMs,
        });
        if (baseCandidate === null || baseCandidate.runId !== completedRunId) return;

        const claimedTasks = yield* loadClaimedTasks(threadId).pipe(Effect.orElseSucceed(() => []));
        const candidate = idleGuidanceCandidate({
          records,
          shell,
          questions: questionsResult,
          claimedTasks,
          nowMs,
        });
        if (candidate === null || candidate.runId !== completedRunId) return;

        const latestRun = records.runs.find((run) => run.id === candidate.runId);
        if (
          latestRun?.checkpointId === null &&
          (yield* orchestrator.hasUnsettledCheckpointCapture(threadId))
        ) {
          return;
        }

        if (candidate.providerThreadId !== null) {
          const providerThread = records.providerThreads.find(
            (entry) => entry.id === candidate.providerThreadId,
          );
          const session =
            providerThread?.providerSessionId == null
              ? Option.none()
              : yield* providerSessions.get(providerThread.providerSessionId);
          if (
            providerThread !== undefined &&
            Option.isSome(session) &&
            session.value.owesBackgroundWake !== undefined &&
            (yield* session.value.owesBackgroundWake(providerThread))
          ) {
            return;
          }
        }

        // Recheck thread activity immediately before dispatch in case input landed during async checks.
        if (delayMs > 0 && Option.isSome(clientActivityOption)) {
          const recheckNowMs = yield* Clock.currentTimeMillis;
          const threadActivityAt = yield* clientActivityOption.value.lastThreadActivityAt(threadId);
          if (
            threadActivityAt !== null &&
            threadActivityAt > startedWaitingAtMs &&
            threadActivityAt + delayMs > recheckNowMs
          ) {
            deadlineMs = Math.max(deadlineMs, threadActivityAt + delayMs);
            continue;
          }
        }

        const promptText = buildIdleGuidancePrompt(candidate);
        const summary = idleGuidanceSummary(candidate);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: idleGuidanceCommandId(threadId, candidate.runId),
          messageId: idleGuidanceMessageId(threadId, candidate.runId),
          threadId,
          text: promptText,
          notification: {
            source: { kind: "system" },
            outcome: "updated",
            summary,
            detail: promptText,
          },
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "agent",
          creationSource: "server",
        });
        return;
      }
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("idle guidance prompt skipped", { threadId, cause }),
        ),
      ),
  );

  const start: IdleGuidanceReactor["Service"]["start"] = Effect.fn("IdleGuidanceReactor.start")(
    function* () {
      // Keyed by thread: a newer run update replaces any pending timer for an earlier run.
      const timers = yield* FiberMap.make<ThreadId>();
      yield* forkParked(
        Stream.runForEach(orchestrator.streamReactorEvents("lifecycle"), (event) => {
          if (event.type === "run.updated") {
            if (event.payload.status === "completed") {
              return FiberMap.run(
                timers,
                event.threadId,
                evaluateCompletedRun(event.threadId, event.payload.id),
              );
            }
            return FiberMap.remove(timers, event.threadId);
          }
          if (
            event.type === "run.created" ||
            event.type === "thread.archived" ||
            event.type === "thread.deleted" ||
            event.type === "thread.settled"
          ) {
            return FiberMap.remove(timers, event.threadId);
          }
          return Effect.void;
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("idle guidance event stream failed", { cause }),
          ),
        ),
      );
    },
  );

  return IdleGuidanceReactor.of({ start, evaluateCompletedRun });
});

export const layer = Layer.effect(IdleGuidanceReactor, make);
