import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { forkParked } from "../serverActivation.ts";
import * as Orchestrator from "./Orchestrator.ts";
import { isTerminalRunStatus } from "./ThreadManagementService.ts";
import * as ThreadQuestionService from "./ThreadQuestionService.ts";

/** Ends grace periods and holds, and catches up on what happened while the server was down. */
const SWEEP_INTERVAL = Duration.minutes(1);

/** Runs a thread's open questions past it whenever its work ends, so an asking thread always hears back. */
export class ThreadQuestionReactor extends Context.Service<
  ThreadQuestionReactor,
  { readonly start: () => Effect.Effect<void, never, Scope.Scope> }
>()("t3/orchestration-v2/ThreadQuestionReactor") {}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const questions = yield* ThreadQuestionService.ThreadQuestionService;

  const start: ThreadQuestionReactor["Service"]["start"] = Effect.fn("ThreadQuestionReactor.start")(
    function* () {
      const followUps = yield* KeyedLock.makeRunner<ThreadId>();
      const followUp = (threadId: ThreadId) =>
        followUps.run(threadId, questions.followUp(threadId));

      yield* forkParked(
        Stream.runForEach(engine.streamReactorEvents("lifecycle"), (event) => {
          switch (event.type) {
            case "run.updated":
              return isTerminalRunStatus(event.payload.status)
                ? followUp(event.threadId)
                : Effect.void;
            case "thread.archived":
            case "thread.deleted":
            case "thread.settled":
              return followUp(event.threadId);
            default:
              return Effect.void;
          }
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("thread question event stream failed", { cause }),
          ),
        ),
      );

      yield* forkParked(
        questions.askedThreadIds.pipe(
          Effect.flatMap((threadIds) => Effect.forEach(threadIds, followUp, { discard: true })),
          Effect.catchCause((cause) =>
            Effect.logWarning("thread question sweep failed", { cause }),
          ),
          Effect.repeat(Schedule.spaced(SWEEP_INTERVAL)),
          Effect.asVoid,
        ),
      );
    },
  );

  return { start } satisfies ThreadQuestionReactor["Service"];
});

export const layer = Layer.effect(ThreadQuestionReactor, make).pipe(
  Layer.provide(ThreadQuestionService.layer),
);
