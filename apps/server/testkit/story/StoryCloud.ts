import { EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type CloudFrame,
  DOCKYARD_PROTOCOL_VERSION,
  type MachineFrame,
} from "@t3tools/contracts/dockyardProtocol";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import type * as DockyardThreads from "../../src/cloud/DockyardThreads.ts";

export const STORY_ENVIRONMENT = EnvironmentId.make("story-environment");

/** The words of Dockyard 7, spoken by the story. What it decides is tested in `apps/cloud`. */
export interface StoryCloud {
  readonly dockyard: DockyardThreads.DockyardCloud;
  readonly say: (frame: CloudFrame) => Effect.Effect<void>;
  /** Drops the connection and takes the next one, which starts with a welcome. */
  readonly reconnect: (
    welcome: Pick<
      Extract<CloudFrame, { type: "welcome" }>,
      "follow" | "holds" | "syncHolds" | "syncHoldsSeq"
    >,
  ) => Effect.Effect<void>;
  /** What the machine said since the last look. */
  readonly takeHeard: () => ReadonlyArray<MachineFrame>;
}

export const makeStoryCloud = Effect.gen(function* () {
  let frames = yield* Queue.unbounded<CloudFrame, Cause.Done>();
  let heard: Array<MachineFrame> = [];
  let questions = 0;
  const askers = new Map<string, ThreadId>();
  const say: StoryCloud["say"] = (frame) =>
    Effect.suspend(() => Queue.offer(frames, frame)).pipe(Effect.asVoid);
  return {
    dockyard: {
      call: Effect.fnUntraced(function* (call) {
        if (call.type === "answer") {
          const threadId = askers.get(call.questionId);
          if (threadId === undefined) {
            return { type: "refused" as const, message: `${call.questionId} is not open.` };
          }
          return {
            type: "answered" as const,
            outcome:
              threadId === call.threadId
                ? ("withdrawn" as const)
                : call.dismissed
                  ? ("dismissed" as const)
                  : ("answered" as const),
            asker: { environmentId: STORY_ENVIRONMENT, threadId, title: "Asker" },
          };
        }
        const now = yield* DateTime.now;
        const id = `question-${++questions}`;
        askers.set(id, call.from.threadId);
        return {
          type: "asked" as const,
          to: { environmentId: STORY_ENVIRONMENT, threadId: call.to.threadId },
          hold: {
            id,
            summary: `Waiting for an answer from ${call.to.threadId}`,
            openedAt: DateTime.formatIso(now),
            expiresAt: DateTime.formatIso(DateTime.add(now, { hours: call.waitHours })),
            expiredMessage: `No answer to ${id} arrived in time.`,
          },
        };
      }),
      connect: Effect.sync(() => ({
        send: (frame) => Effect.sync(() => heard.push(frame)),
        frames: Stream.fromQueue(frames),
      })),
    },
    say,
    reconnect: Effect.fnUntraced(function* (welcome) {
      const previous = frames;
      frames = yield* Queue.unbounded<CloudFrame, Cause.Done>();
      yield* Queue.end(previous);
      yield* TestClock.adjust(Duration.seconds(10));
      yield* say({
        type: "welcome",
        protocol: DOCKYARD_PROTOCOL_VERSION,
        ...welcome,
        now: DateTime.formatIso(yield* DateTime.now),
      });
    }),
    takeHeard: () => {
      const taken = heard;
      heard = [];
      return taken;
    },
  } satisfies StoryCloud;
});
