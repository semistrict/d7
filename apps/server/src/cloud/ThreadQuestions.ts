import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { QUESTION_DEFAULT_WAIT_HOURS } from "@t3tools/contracts/dockyardProtocol";
import type { CloudCallResult } from "@t3tools/contracts/dockyardProtocol";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { ThreadHoldId } from "@t3tools/contracts/threadHold";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { assertSendableThread, unavailable } from "../mcp/threadAccess.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as DockyardThreads from "./DockyardThreads.ts";

type Result<Type extends CloudCallResult["type"]> = Extract<
  CloudCallResult,
  { readonly type: Type }
>;

/**
 * Questions between the threads of one account, on any of its machines. Dockyard 7 keeps them,
 * reminds the asked thread and brings the answer.
 */
export class ThreadQuestions extends Context.Service<
  ThreadQuestions,
  {
    readonly ask: (input: {
      readonly asker: OrchestrationV2ThreadShell;
      /** Runs before a question leaves this machine, and may refuse it. */
      readonly assertMayLeave: Effect.Effect<void, OrchestratorMcpFailure>;
      readonly threadId: ThreadId;
      readonly environmentId?: EnvironmentId | undefined;
      readonly question: string;
      readonly waitHours?: number | undefined;
    }) => Effect.Effect<Result<"asked">, OrchestratorMcpFailure>;
    /**
     * Answers or dismisses a question for the thread that was asked. The thread that asked may
     * only dismiss its own, which withdraws it.
     */
    readonly answer: (input: {
      readonly callerThreadId: ThreadId;
      readonly questionId: ThreadHoldId;
      readonly answer: string;
      readonly dismissed: boolean;
    }) => Effect.Effect<Result<"answered">, OrchestratorMcpFailure>;
  }
>()("t3/cloud/ThreadQuestions") {}

const unexpected = new OrchestratorMcpFailure({
  code: "orchestration_error",
  message: "Dockyard 7 gave an answer this version does not understand. Update T3 Code.",
});

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const dockyard = yield* DockyardThreads.DockyardThreads;
  const here = yield* (yield* ServerEnvironment.ServerEnvironment).getEnvironmentId;

  const ask: ThreadQuestions["Service"]["ask"] = Effect.fn("ThreadQuestions.ask")(function* ({
    asker,
    assertMayLeave,
    threadId,
    environmentId,
    question,
    waitHours,
  }) {
    const found =
      environmentId === undefined || environmentId === here
        ? yield* threads.getThreadShell(threadId).pipe(Effect.mapError(unavailable))
        : null;
    const target = found === null || found.deletedAt !== null ? null : found;
    if (target === null) {
      if (environmentId === here) {
        return yield* new OrchestratorMcpFailure({
          code: "thread_not_found",
          message: `Thread ${threadId} was not found.`,
        });
      }
      yield* assertMayLeave;
    } else {
      yield* assertSendableThread(target, asker.id);
    }
    const title = target?.title.trim();
    const result = yield* dockyard.call(asker.id, {
      type: "ask",
      from: {
        threadId: asker.id,
        title: asker.title,
        limits: { runtimeMode: asker.runtimeMode, interactionMode: asker.interactionMode },
      },
      to: {
        threadId,
        ...(target !== null
          ? { environmentId: here }
          : environmentId === undefined
            ? {}
            : { environmentId }),
        ...(title ? { title } : {}),
      },
      question,
      waitHours: waitHours ?? QUESTION_DEFAULT_WAIT_HOURS,
    });
    return result.type === "asked" ? result : yield* unexpected;
  });

  const answer: ThreadQuestions["Service"]["answer"] = Effect.fn("ThreadQuestions.answer")(
    function* ({ callerThreadId, ...input }) {
      const result = yield* dockyard.call(callerThreadId, {
        type: "answer",
        threadId: callerThreadId,
        ...input,
      });
      return result.type === "answered" ? result : yield* unexpected;
    },
  );

  return ThreadQuestions.of({ ask, answer });
});

export const layer = Layer.effect(ThreadQuestions, make);
