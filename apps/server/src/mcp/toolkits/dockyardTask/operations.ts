import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Tool from "effect/ai/Tool";

import type { DockyardJsonObject } from "../../../cloud/dockyardApi.ts";
import type * as DockyardTaskClient from "../../../cloud/DockyardTaskClient.ts";
import * as WorkstreamLinks from "../../../cloud/workstreamLinks.ts";
import type { DockyardTaskToolkit } from "./tools.ts";

const DEFAULT_AUTO_FILE_AFTER_MS = 6_000;
const MS_PER_HOUR = 3_600_000;
const LINK_CONCURRENCY = 4;

type Tools = typeof DockyardTaskToolkit.tools;
export type WorkstreamToolName = keyof Tools;

export type WorkstreamOperations = {
  readonly [Name in WorkstreamToolName]: (
    input: Tool.Parameters<Tools[Name]>,
  ) => Effect.Effect<Tool.Success<Tools[Name]>, OrchestratorMcpFailure>;
};

/** Who a workstream operation is made for: an agent's thread, or the voice assistant beside one. */
export interface WorkstreamCaller {
  readonly threadId: ThreadId | undefined;
  readonly provenance: (
    relevantPaths?: ReadonlyArray<string>,
  ) => Effect.Effect<DockyardTaskClient.WorkstreamTaskProvenance>;
  readonly onWorkstreamCreated?: (workstreamId: string) => Effect.Effect<void>;
}

const invalidRequest = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const parseIsoTimestamp = (raw: string, fieldName: string) => {
  const epochMs = Date.parse(raw);
  return Number.isNaN(epochMs)
    ? Effect.fail(invalidRequest(`${fieldName} must be a valid ISO-8601 timestamp.`))
    : Effect.succeed(epochMs);
};

const optionalTimestamp = Effect.fnUntraced(function* (raw: string | undefined, fieldName: string) {
  return raw === undefined ? undefined : yield* parseIsoTimestamp(raw, fieldName);
});

const hoursToMs = (hours: number) => Math.round(hours * MS_PER_HOUR);

type ScheduleInput = NonNullable<Tool.Parameters<Tools["d7_suggest_task"]>["schedule"]>;

/** Without a stated or implied trigger, a new task is due now and an existing one keeps its own. */
const taskSchedule = Effect.fnUntraced(function* (input: ScheduleInput) {
  const { scheduledAtIso, delayHours, triggerKind, ...rest } = input;
  const scheduledAt = yield* optionalTimestamp(scheduledAtIso, "schedule.scheduledAtIso");
  const trigger =
    triggerKind ??
    (rest.dependsOnTaskId !== undefined
      ? "after_task"
      : scheduledAt !== undefined
        ? "at_time"
        : undefined);
  return {
    ...rest,
    ...(trigger === undefined ? {} : { triggerKind: trigger }),
    ...(scheduledAt === undefined ? {} : { scheduledAt }),
    ...(delayHours === undefined ? {} : { delayMs: hoursToMs(delayHours) }),
  } satisfies DockyardTaskClient.WorkstreamTaskScheduleInput;
});

const newTaskSchedule = Effect.fnUntraced(function* (input: ScheduleInput | undefined) {
  if (input === undefined) return undefined;
  return { triggerKind: "immediate" as const, ...(yield* taskSchedule(input)) };
});

const decodeCreatedItem = Schema.decodeUnknownOption(
  Schema.Struct({ item: Schema.Struct({ id: Schema.String }) }),
);
const Member = Schema.Struct({
  userId: Schema.String,
  login: Schema.String,
  displayName: Schema.String,
});
const Team = Schema.Struct({ teamId: Schema.String, slug: Schema.String, name: Schema.String });
const decodeOrganization = Schema.decodeUnknownEffect(
  Schema.Struct({
    activeOrg: Schema.Struct({ name: Schema.NullOr(Schema.String) }),
    members: Schema.Array(Member),
    teams: Schema.Array(Team),
  }),
);

/** Runs `use` for each thread and reports each refusal, unless every one of them failed. */
const forEachThread = Effect.fnUntraced(function* <A>(
  threadIds: ReadonlyArray<ThreadId>,
  use: (threadId: ThreadId) => Effect.Effect<A, OrchestratorMcpFailure>,
) {
  const outcomes = yield* Effect.forEach(
    [...new Set(threadIds)],
    (threadId) => Effect.result(use(threadId)).pipe(Effect.map((result) => ({ threadId, result }))),
    { concurrency: LINK_CONCURRENCY },
  );
  const done: Array<A> = [];
  const failures: Array<{ readonly threadId: ThreadId; readonly error: OrchestratorMcpFailure }> =
    [];
  for (const { threadId, result } of outcomes) {
    if (Result.isSuccess(result)) done.push(result.success);
    else failures.push({ threadId, error: result.failure });
  }
  if (done.length === 0 && failures[0] !== undefined) return yield* failures[0].error;
  return {
    done,
    failed: failures.map(({ threadId, error }) => ({ threadId, message: error.message })),
  };
});

/** Every workstream tool, shared by the MCP server and the voice assistant. */
export const makeWorkstreamOperations = (
  client: DockyardTaskClient.DockyardTaskClient["Service"],
  caller: WorkstreamCaller,
): WorkstreamOperations => {
  const callingThreadOr = (threadIds: ReadonlyArray<ThreadId> | undefined) => {
    if (threadIds !== undefined) return Effect.succeed(threadIds);
    return caller.threadId === undefined
      ? Effect.fail(invalidRequest("threadIds is required when calling outside a thread."))
      : Effect.succeed([caller.threadId]);
  };

  const taskAction = Effect.fnUntraced(function* (
    input: Tool.Parameters<Tools["d7_task_action"]>,
  ): Effect.fn.Return<
    readonly [DockyardTaskClient.WorkstreamTaskAction, DockyardJsonObject],
    OrchestratorMcpFailure
  > {
    switch (input.action) {
      case "claim": {
        const thread =
          caller.threadId === undefined ? null : yield* client.describeThread(caller.threadId);
        return [
          "claim",
          {
            linkedThreadId: thread?.threadId ?? null,
            linkedEnvironmentId: thread?.environmentId ?? null,
            ...(input.takeOver === undefined ? {} : { forceTakeover: input.takeOver }),
          },
        ];
      }
      case "complete":
        return [
          "complete",
          input.outcomeSummary === undefined ? {} : { outcomeSummary: input.outcomeSummary },
        ];
      case "snooze":
        if (input.untilIso === undefined) {
          return yield* invalidRequest("untilIso is required to snooze a task.");
        }
        return ["snooze", { untilMs: yield* parseIsoTimestamp(input.untilIso, "untilIso") }];
      case "pause":
      case "resume":
        return ["pause", { paused: input.action === "pause" }];
      case "hold":
      case "unhold":
        return ["hold", { paused: input.action === "hold" }];
      case "release":
      case "file":
        return [input.action, {}];
    }
  });

  return {
    d7_list_workstreams: (input) => client.listWorkstreams(input),

    d7_create_workstream: Effect.fnUntraced(function* ({ linkCurrentThread, ...input }) {
      const defaultRepo =
        input.projectRepos === undefined
          ? (yield* caller.provenance()).checkouts[0]?.repoFullName
          : undefined;
      const described =
        caller.threadId !== undefined ? yield* client.describeThread(caller.threadId) : null;
      const isMainThread = described === null || described.canCoordinate !== false;
      const shouldCoordinate =
        caller.threadId !== undefined && linkCurrentThread !== false && isMainThread;
      const shouldAutoStartOrchestrator =
        caller.threadId !== undefined && linkCurrentThread !== false && !isMainThread;
      const coordinatorThread =
        !shouldCoordinate || described === null
          ? undefined
          : {
              ...(described.environmentId !== undefined
                ? { environmentId: described.environmentId }
                : {}),
              ...(described.title !== undefined ? { title: described.title } : {}),
              ...(described.branch !== undefined ? { branch: described.branch } : {}),
            };
      const created = yield* client.createWorkstream({
        ...input,
        ...(defaultRepo ? { projectRepos: [defaultRepo] } : {}),
        ...(caller.threadId !== undefined && !shouldCoordinate ? { assignCoordinator: false } : {}),
        ...(shouldAutoStartOrchestrator ? { autoStartCoordinator: true } : {}),
        ...(coordinatorThread ? { coordinatorThread } : {}),
      });
      if (caller.threadId === undefined || linkCurrentThread === false) return created;
      if (!shouldCoordinate) {
        const workstreamId = WorkstreamLinks.workstreamIn(created)?.id;
        if (workstreamId !== undefined && caller.onWorkstreamCreated !== undefined) {
          yield* caller.onWorkstreamCreated(workstreamId);
        }
        if (linkCurrentThread !== true || workstreamId === undefined) return created;
        return yield* WorkstreamLinks.linkThread(client, {
          workstreamId,
          threadId: caller.threadId,
        }).pipe(
          Effect.match({
            onSuccess: () => ({ ...created, linkedCurrentThread: true, isCoordinator: false }),
            onFailure: (error) => ({
              ...created,
              linkedCurrentThread: false,
              isCoordinator: false,
              linkError: error.message,
            }),
          }),
        );
      }
      const workstreamRecord =
        typeof created.workstream === "object" && created.workstream !== null
          ? (created.workstream as Record<string, unknown>)
          : null;
      const coordinatorRecord =
        workstreamRecord &&
        typeof workstreamRecord.coordinator === "object" &&
        workstreamRecord.coordinator !== null
          ? (workstreamRecord.coordinator as Record<string, unknown>)
          : null;
      if (coordinatorRecord?.threadId === caller.threadId) {
        return { ...created, linkedCurrentThread: true, isCoordinator: true };
      }
      if (typeof created.coordinatorError === "string" && created.coordinatorError.length > 0) {
        return {
          ...created,
          linkedCurrentThread: false,
          isCoordinator: false,
          coordinatorError: created.coordinatorError,
        };
      }
      const workstreamId = WorkstreamLinks.workstreamIn(created)?.id;
      if (workstreamId !== undefined) {
        // Fallback when talking to an older cloud worker that does not auto-link on creation.
        return yield* WorkstreamLinks.linkThread(client, {
          workstreamId,
          threadId: caller.threadId,
        }).pipe(
          Effect.match({
            onSuccess: () => ({ ...created, linkedCurrentThread: true }),
            onFailure: (error) => ({
              ...created,
              linkedCurrentThread: false,
              linkError: error.message,
            }),
          }),
        );
      }
      return created;
    }),

    d7_get_workstream: ({ workstreamId }) => client.getWorkstream(workstreamId),

    d7_catch_up: ({ workstreamId, all }) =>
      client.catchUp(
        workstreamId !== undefined
          ? { workstreamId }
          : all === true
            ? {}
            : { threadId: caller.threadId },
      ),

    d7_merge_workstreams: ({ intoWorkstreamId, workstreamIds }) =>
      workstreamIds.includes(intoWorkstreamId)
        ? Effect.fail(
            invalidRequest("workstreamIds names the workstreams that go away, not the one kept."),
          )
        : client.mergeWorkstreams(intoWorkstreamId, workstreamIds),

    d7_update_workstream: ({ workstreamId, ...patch }) =>
      client.updateWorkstream(workstreamId, patch),

    d7_delete_workstream: ({ workstreamId }) => client.deleteWorkstream(workstreamId),

    d7_update_workstream_participants: ({ workstreamId, ...changes }) =>
      Object.values(changes).some((ids) => ids !== undefined && ids.length > 0)
        ? client.updateParticipants(workstreamId, changes)
        : Effect.fail(invalidRequest("Name at least one person or team to add or remove.")),

    d7_list_members: Effect.fnUntraced(function* () {
      const { activeOrg, members, teams } = yield* client.getOrganization.pipe(
        Effect.flatMap(decodeOrganization),
        Effect.catchTags({
          SchemaError: (cause) =>
            Effect.logWarning("D7 returned an unexpected organization", { cause }).pipe(
              Effect.andThen(
                new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: "D7 returned an organization this version cannot read.",
                }),
              ),
            ),
        }),
      );
      return { organization: activeOrg.name, members, teams };
    }),

    d7_add_workstream_item: Effect.fnUntraced(function* ({
      workstreamId,
      relevantPaths,
      schedule: scheduleInput,
      ...item
    }) {
      const schedule = yield* newTaskSchedule(scheduleInput);
      return yield* client.addWorkstreamItem(workstreamId, {
        ...item,
        ...(schedule === undefined ? {} : { schedule }),
        ...(item.kind === "task" ? { provenance: yield* caller.provenance(relevantPaths) } : {}),
      });
    }),

    d7_update_workstream_item: Effect.fnUntraced(function* ({
      workstreamId,
      itemId,
      schedule,
      ...patch
    }) {
      return yield* client.updateWorkstreamItem(workstreamId, itemId, {
        ...patch,
        ...(schedule === undefined ? {} : { schedule: yield* taskSchedule(schedule) }),
      });
    }),

    d7_delete_workstream_item: ({ workstreamId, itemId }) =>
      client.deleteWorkstreamItem(workstreamId, itemId),

    d7_link_workstream_thread: Effect.fnUntraced(function* ({ workstreamId, threadIds, move }) {
      const { done, failed } = yield* forEachThread(yield* callingThreadOr(threadIds), (threadId) =>
        WorkstreamLinks.linkThread(client, { workstreamId, threadId, move }),
      );
      return { workstreamId, linked: done, failed };
    }),

    d7_unlink_workstream_thread: Effect.fnUntraced(function* ({ workstreamId, threadIds }) {
      const { done, failed } = yield* forEachThread(yield* callingThreadOr(threadIds), (threadId) =>
        client.unlinkWorkstreamThread(workstreamId, threadId).pipe(Effect.as(threadId)),
      );
      return { workstreamId, unlinked: done, failed };
    }),

    d7_suggest_task: Effect.fnUntraced(function* ({
      relevantPaths,
      schedule: scheduleInput,
      summary: rawSummary,
      ...task
    }) {
      const schedule = yield* newTaskSchedule(scheduleInput);
      const summary = rawSummary?.trim();
      return yield* client.suggestTask({
        ...task,
        ...(summary ? { summary } : {}),
        autoFileAfterMs: task.autoFileAfterMs ?? DEFAULT_AUTO_FILE_AFTER_MS,
        ...(schedule === undefined ? {} : { schedule }),
        provenance: yield* caller.provenance(relevantPaths),
      });
    }),

    d7_schedule_rollout: Effect.fnUntraced(function* ({ workstreamId, relevantPaths, ...input }) {
      if (input.stages[0]?.delayHoursAfterPrevious !== undefined) {
        return yield* invalidRequest(
          "Stage 1 cannot set delayHoursAfterPrevious because there is no previous stage.",
        );
      }
      // Every date is checked before the first stage is created.
      const stages = yield* Effect.forEach(input.stages, ({ scheduledAtIso, ...stage }, index) =>
        optionalTimestamp(scheduledAtIso, `stages[${index}].scheduledAtIso`).pipe(
          Effect.map((scheduledAt) => ({ ...stage, scheduledAt })),
        ),
      );
      const provenance = yield* caller.provenance(relevantPaths);
      const created: Array<Tool.Success<Tools["d7_schedule_rollout"]>["stages"][number]> = [];

      for (const [index, stage] of stages.entries()) {
        const { title, prompt, scheduledAt, delayHoursAfterPrevious } = stage;
        const summary = stage.summary?.trim();
        const delayMs =
          delayHoursAfterPrevious === undefined ? undefined : hoursToMs(delayHoursAfterPrevious);
        // A stage with its own date and no delay does not wait for the one before it.
        const dependsOnTaskId =
          delayMs === undefined && scheduledAt !== undefined
            ? undefined
            : created[index - 1]?.taskId;
        const schedule: DockyardTaskClient.WorkstreamTaskScheduleInput = {
          ...(dependsOnTaskId !== undefined
            ? { triggerKind: "after_task", dependsOnTaskId, delayMs: delayMs ?? 0 }
            : { triggerKind: scheduledAt === undefined ? "immediate" : "at_time" }),
          ...(scheduledAt === undefined ? {} : { scheduledAt }),
          ...(stage.avoidWeekends === undefined ? {} : { avoidWeekends: stage.avoidWeekends }),
          ...(stage.timezone === undefined ? {} : { timezone: stage.timezone }),
          ...(stage.gateMode === undefined ? {} : { gateMode: stage.gateMode }),
        };
        const reply = yield* client.addWorkstreamItem(workstreamId, {
          kind: "task",
          title,
          body: summary || prompt,
          ...(summary ? { summary } : {}),
          prompt,
          schedule,
          provenance,
        });
        const taskId = Option.getOrUndefined(decodeCreatedItem(reply))?.item.id;
        if (taskId === undefined) {
          return yield* new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: `D7 did not return an item id for rollout stage ${index + 1}.`,
          });
        }
        created.push({
          index,
          taskId,
          title,
          dependsOnTaskId: dependsOnTaskId ?? null,
          scheduledAt: scheduledAt ?? null,
          delayMs: schedule.delayMs ?? null,
        });
      }
      return { workstreamId, stages: created };
    }),

    d7_list_tasks: (input) => client.listTasks(input),

    d7_task_action: Effect.fnUntraced(function* (input) {
      const [action, payload] = yield* taskAction(input);
      return yield* client.runTaskAction(input.workstreamId, input.itemId, action, payload);
    }),
  };
};
