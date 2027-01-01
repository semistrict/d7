import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { Delivery, ThreadRecap } from "@t3tools/contracts/dockyardProtocol";
import type { ThreadHold } from "@t3tools/contracts/threadHold";
import * as DateTime from "effect/DateTime";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import type { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type * as Orchestrator from "../../src/orchestration-v2/Orchestrator.ts";
import type * as ThreadQuestions from "../../src/cloud/ThreadQuestions.ts";
import type { CallMatcher, CallOutcome, Calls } from "./Calls.ts";
import { partial, summarize } from "./Match.ts";
import { type ProviderEventBuilder, ProviderEvents } from "./ProviderEvents.ts";
import { StepFailed } from "./Report.ts";
import {
  type CallReply,
  type CallView,
  makeProviderOps,
  type ProviderOp,
  type ProviderOpName,
  type ProviderOps,
} from "./ProviderOps.ts";
import type { StoryCloud } from "./StoryCloud.ts";
import { type CommandBuilder, Thread } from "./ThreadCommands.ts";

export type RunStatusSpec = OrchestrationV2Run["status"] | `${OrchestrationV2Run["status"]}:held`;

export type RejectionTag = Orchestrator.OrchestratorV2Error["_tag"];

export type Step =
  | {
      readonly _tag: "When";
      readonly commands: ReadonlyArray<CommandBuilder>;
      readonly beforeEffects?: ProviderEventBuilder;
    }
  | { readonly _tag: "Rejected"; readonly errorTag: RejectionTag; readonly message?: RegExp }
  | { readonly _tag: "Call"; readonly op: ProviderOp; readonly args?: unknown }
  | {
      readonly _tag: "Answer";
      readonly op: ProviderOp;
      readonly summary: string;
      readonly answer: (calls: Calls) => Effect.Effect<void, StepFailed>;
    }
  | { readonly _tag: "Emit"; readonly event: ProviderEventBuilder }
  | {
      readonly _tag: "Projection";
      readonly threadId: ThreadId;
      readonly check: (projection: OrchestrationV2ThreadProjection) => void;
    }
  | {
      readonly _tag: "Shell";
      readonly threadId: ThreadId;
      readonly check: (shell: OrchestrationV2ThreadShell, index: ShellIndexView | null) => void;
    }
  | {
      readonly _tag: "Events";
      readonly threadId: ThreadId;
      readonly check: (events: ReadonlyArray<OrchestrationV2DomainEvent>) => void;
    }
  | {
      readonly _tag: "Runs";
      readonly threadId: ThreadId;
      readonly expected: ReadonlyArray<RunStatusSpec>;
    }
  | { readonly _tag: "Absent"; readonly threadId: ThreadId }
  | {
      readonly _tag: "BrowserFocus";
      readonly threadId: ThreadId;
      readonly expected: boolean;
    }
  | { readonly _tag: "ResumeQueuedRuns" }
  | {
      readonly _tag: "Cloud";
      readonly summary: string;
      readonly refused?: RegExp;
      readonly run: (story: CloudStory) => Effect.Effect<void, OrchestratorMcpFailure | StepFailed>;
    }
  | { readonly _tag: "FailWrites"; readonly failing: boolean | "refused" }
  | { readonly _tag: "Advance"; readonly by: Duration.Input }
  | {
      readonly _tag: "Reconcile";
      readonly trigger: "startup" | "shutdown";
      readonly abortInFlightCalls: boolean;
    };

export interface CloudStory {
  readonly cloud: StoryCloud;
  readonly questions: ThreadQuestions.ThreadQuestions["Service"];
  readonly shell: (threadId: ThreadId) => Effect.Effect<OrchestrationV2ThreadShell>;
  /** Question ids by the name their `ask` step gave them. */
  readonly ids: Map<string, string>;
}

/** Story steps may be grouped; the runner flattens groups so reports point at the inner step. */
export type Steps = Step | ReadonlyArray<Step>;

/** Operation tokens that match a call on any provider instance. */
export const anyProvider = makeProviderOps();

export const when = (...commands: readonly [CommandBuilder, ...Array<CommandBuilder>]): Step => ({
  _tag: "When",
  commands,
});

/** Emits `event` after `command` commits and before any effect it queued, such as a turn start, runs. */
export const whenBeforeEffects = (command: CommandBuilder, event: ProviderEventBuilder): Step => ({
  _tag: "When",
  commands: [command],
  beforeEffects: event,
});

/** Dispatch errors only differ by cause, so they need a message pattern. */
export function rejected(errorTag: "OrchestratorDispatchError", message: RegExp): Step;
export function rejected(
  errorTag: Exclude<RejectionTag, "OrchestratorDispatchError">,
  message?: RegExp,
): Step;
export function rejected(errorTag: RejectionTag, message?: RegExp): Step {
  return { _tag: "Rejected", errorTag, ...(message === undefined ? {} : { message }) };
}

/** Checks that an unchecked pending call matches; only checked calls can be answered. */
export const call = <Name extends ProviderOpName>(
  op: ProviderOp<Name>,
  args?: CallMatcher<Name>,
): Step => ({ _tag: "Call", op, ...(args === undefined ? {} : { args }) });

/** Names one call of `op`, for answering concurrent calls out of order. */
export const tag = <Name extends ProviderOpName>(
  name: string,
  op: ProviderOp<Name>,
): ProviderOp<Name> => ({ ...op, tag: name });

const answer = <Name extends ProviderOpName>(
  op: ProviderOp<Name>,
  summary: string,
  outcome: CallOutcome<Name>,
): Step => ({ _tag: "Answer", op, summary, answer: (calls) => calls.answer(op, outcome) });

export const succeed = <Name extends ProviderOpName>(
  op: ProviderOp<Name>,
  reply?: CallReply<Name>,
): Step => answer(op, reply === undefined ? "ok" : summarize(reply), () => Exit.succeed(reply));

export const fail = <Name extends ProviderOpName>(
  op: ProviderOp<Name>,
  error:
    | ProviderAdapter.ProviderAdapterError
    | ((call: CallView<Name>) => ProviderAdapter.ProviderAdapterError),
): Step =>
  answer(op, "fail", (view) => Exit.fail(typeof error === "function" ? error(view) : error));

export const emit = (event: ProviderEventBuilder): Step => ({ _tag: "Emit", event });

export const projection = (
  threadId: ThreadId,
  check: (projection: OrchestrationV2ThreadProjection) => void,
): Step => ({ _tag: "Projection", threadId, check });

/** What the active shell index says about a thread, or null when the index omits it. */
export type ShellIndexView = { readonly mayBeLive: boolean };

/** The thread's shell row as thread lists read it from storage, with its active index entry. */
export const shell = (
  threadId: ThreadId,
  check: (shell: OrchestrationV2ThreadShell, index: ShellIndexView | null) => void,
): Step => ({ _tag: "Shell", threadId, check });

export const events = (
  threadId: ThreadId,
  check: (events: ReadonlyArray<OrchestrationV2DomainEvent>) => void,
): Step => ({ _tag: "Events", threadId, check });

export const runs = (threadId: ThreadId, expected: ReadonlyArray<RunStatusSpec>): Step => ({
  _tag: "Runs",
  threadId,
  expected,
});

export const absent = (threadId: ThreadId): Step => ({ _tag: "Absent", threadId });

export const browserFocus = (threadId: ThreadId, expected: boolean): Step => ({
  _tag: "BrowserFocus",
  threadId,
  expected,
});

export const resumeQueuedRuns = (): Step => ({ _tag: "ResumeQueuedRuns" });

const cloudStep = (
  summary: string,
  run: (story: CloudStory) => Effect.Effect<void, OrchestratorMcpFailure | StepFailed>,
  refused?: RegExp,
): Step => ({ _tag: "Cloud", summary, run, ...(refused === undefined ? {} : { refused }) });

/** One agent asks another thread through `t3_thread_ask`. Needs the `dockyard` option. */
export const ask = (
  asker: ThreadId,
  threadId: ThreadId,
  question: string,
  options: { readonly as: string; readonly refused?: RegExp },
): Step =>
  cloudStep(
    `${asker} asks ${threadId}`,
    ({ questions, shell, ids }) =>
      shell(asker).pipe(
        Effect.flatMap((shell) =>
          questions.ask({ asker: shell, assertMayLeave: Effect.void, threadId, question }),
        ),
        Effect.map(({ hold }) => {
          ids.set(options.as, hold.id);
        }),
      ),
    options.refused,
  );

/** The asking agent takes back a question by its `ask` step's name, through `t3_thread_answer`. */
export const withdrawQuestion = (asker: ThreadId, name: string): Step =>
  cloudStep(`${asker} withdraws ${name}`, ({ questions, ids }) =>
    questions
      .answer({
        callerThreadId: asker,
        questionId: ids.get(name) ?? name,
        answer: "Found it.",
        dismissed: true,
      })
      .pipe(Effect.asVoid),
  );

/** Dockyard 7 brings a thread a message. `releases` names the `ask` step whose wait it ends. */
export const cloudDelivers = (
  threadId: ThreadId,
  id: string,
  text: string,
  options: Partial<
    Pick<Delivery, "mode" | "notice" | "sender" | "author" | "policy" | "dispatchUntil" | "holdId">
  > & {
    readonly releases?: string;
  } = {},
): Step =>
  cloudStep(`cloud delivers ${id} to ${threadId}`, ({ cloud, ids }) => {
    const { releases, mode = "auto", ...rest } = options;
    return cloud.say({
      type: "deliver",
      delivery: {
        id,
        threadId,
        text,
        mode,
        ...rest,
        ...(releases === undefined ? {} : { releases: ids.get(releases) ?? releases }),
      },
    });
  });

export const cloudRetiresCoordinator = (
  threadId: ThreadId,
  workstreamId: string,
  options?: { readonly interrupt?: boolean },
): Step =>
  cloudStep(`cloud retires coordinator of ${workstreamId}`, ({ cloud }) =>
    cloud.say({
      type: "retire-coordinator",
      id: `retire:${workstreamId}${options?.interrupt ? ":interrupt" : ""}`,
      threadId,
      workstreamId,
      ...(options?.interrupt ? { interrupt: true } : {}),
    }),
  );

export const cloudSettlesThread = (
  threadId: ThreadId,
  workstreamId: string,
  options?: { readonly id?: string; readonly requestedAt?: string },
): Step =>
  cloudStep(`cloud settles thread for ${workstreamId}`, ({ cloud }) =>
    cloud.say({
      type: "settle-thread",
      id: options?.id ?? `settle:${workstreamId}:${threadId}`,
      threadId,
      workstreamId,
      ...(options?.requestedAt ? { requestedAt: options.requestedAt } : {}),
    }),
  );

export const cloudOffers = (
  threadId: ThreadId,
  deliveryId: string,
  policy: NonNullable<Delivery["policy"]>,
): Step =>
  cloudStep("cloud offers a notification", ({ cloud }) =>
    cloud.say({ type: "offer", threadId, deliveryId, event: policy.event }),
  );

export const cloudFollows = (...threadIds: ReadonlyArray<ThreadId>): Step =>
  cloudStep(`cloud follows ${threadIds.join(", ")}`, ({ cloud }) =>
    cloud.say({ type: "follow", threadIds }),
  );

/** Dockyard 7 follows a thread in a workstream, and knows this of what it did before. */
export const cloudDescribes = (threadId: ThreadId, recap: ThreadRecap | null = null): Step =>
  cloudStep(`cloud has ${threadId} described`, ({ cloud }) =>
    cloud.say({ type: "follow", threadIds: [threadId], describe: [{ threadId, recap }] }),
  );

/** The connection drops and returns. `holds` names the `ask` steps the cloud still knows. */
export const cloudReconnects = (welcome: {
  readonly follow?: ReadonlyArray<ThreadId>;
  readonly holds?: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly syncHolds?: Readonly<Record<string, ReadonlyArray<ThreadHold>>>;
  readonly syncHoldsSeq?: number;
}): Step =>
  cloudStep("cloud reconnects", ({ cloud, ids }) =>
    cloud.reconnect({
      follow: welcome.follow ?? [],
      holds: Object.entries(welcome.holds ?? {}).map(([threadId, names]) => ({
        threadId: ThreadId.make(threadId),
        holdIds: names.map((name) => ids.get(name) ?? name),
      })),
      ...(welcome.syncHolds === undefined
        ? {}
        : {
            syncHolds: Object.entries(welcome.syncHolds).map(([threadId, holds]) => ({
              threadId: ThreadId.make(threadId),
              holds: [...holds],
            })),
          }),
      ...(welcome.syncHoldsSeq === undefined ? {} : { syncHoldsSeq: welcome.syncHoldsSeq }),
    }),
  );

export const cloudSyncsHolds = (
  holdsByThread: Readonly<Record<string, ReadonlyArray<ThreadHold>>>,
  seq?: number,
): Step =>
  cloudStep("cloud syncs workstream holds", ({ cloud }) =>
    Effect.gen(function* () {
      const now = DateTime.formatIso(yield* DateTime.now);
      yield* cloud.say({
        type: "sync-holds",
        holds: Object.entries(holdsByThread).map(([threadId, holds]) => ({
          threadId: ThreadId.make(threadId),
          holds: [...holds],
        })),
        ...(seq === undefined ? {} : { seq }),
        now,
      });
    }),
  );

/** One of the frames since the last look matches. `null` when there should be none. */
export const cloudHears = (expected: Readonly<Record<string, unknown>> | null): Step =>
  cloudStep("cloud hears", ({ cloud }) =>
    Effect.suspend(() => {
      const heard = cloud.takeHeard();
      const passed =
        expected === null ? heard.length === 0 : heard.some((frame) => partial(expected, frame));
      return passed
        ? Effect.void
        : Effect.fail(
            new StepFailed({
              message: "Dockyard 7 heard something else",
              expected: expected === null ? "nothing" : summarize(expected),
              actual: heard.map((frame) => summarize(frame)).join("\n"),
            }),
          );
    }),
  );
/** While `failing`, every event write fails with SQLITE_FULL, or with a constraint when "refused". */
export const failWrites = (failing: boolean | "refused"): Step => ({ _tag: "FailWrites", failing });

export const advance = (by: Duration.Input): Step => ({ _tag: "Advance", by });

/** `abortInFlightCalls` models a process death: in-flight provider calls never return. */
export const reconcile = (
  trigger: "startup" | "shutdown" = "startup",
  options: { readonly abortInFlightCalls?: boolean } = {},
): Step => ({
  _tag: "Reconcile",
  trigger,
  abortInFlightCalls: options.abortInFlightCalls === true,
});

/** The provider receives a turn on `threadId`, accepts it, and reports it running. */
export const turnStarts = (
  threadId: ThreadId,
  text?: string | RegExp,
  options: { readonly provider?: ProviderOps; readonly model?: string } = {},
): ReadonlyArray<Step> => {
  const { startTurn } = options.provider ?? anyProvider;
  return [
    call(startTurn, {
      threadId,
      ...(text === undefined ? {} : { text }),
      ...(options.model === undefined ? {} : { model: options.model }),
    }),
    succeed(startTurn),
    emit(ProviderEvents.turnRunning(threadId)),
  ];
};

/** The provider receives an interrupt for `threadId`'s turn, accepts it, and confirms it. */
export const turnInterrupts = (
  threadId: ThreadId,
  options: { readonly provider?: ProviderOps } = {},
): ReadonlyArray<Step> => {
  const { interruptTurn } = options.provider ?? anyProvider;
  return [
    call(interruptTurn, { threadId }),
    succeed(interruptTurn),
    emit(ProviderEvents.turnInterrupted(threadId)),
  ];
};

/** Creates `threadId` and leaves its first turn running. */
export const runningTurn = (threadId: ThreadId, prompt: string): ReadonlyArray<Step> => [
  when(Thread.create(threadId)),
  when(Thread.send(threadId, prompt)),
  ...turnStarts(threadId, prompt),
];
