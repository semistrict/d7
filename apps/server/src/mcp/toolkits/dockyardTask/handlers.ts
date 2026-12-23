import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";

import type { DockyardJsonObject } from "../../../cloud/dockyardApi.ts";
import * as DockyardTaskClient from "../../../cloud/DockyardTaskClient.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { DockyardTaskToolkit } from "./tools.ts";

const DEFAULT_AUTO_FILE_AFTER_MS = 6_000;
const MS_PER_HOUR = 3_600_000;

function parseIsoTimestamp(
  raw: string,
  fieldName: string,
): Effect.Effect<number, OrchestratorMcpFailure> {
  const epochMs = Date.parse(raw);
  if (Number.isNaN(epochMs)) {
    return Effect.fail(
      new OrchestratorMcpFailure({
        code: "invalid_request",
        message: `${fieldName} must be a valid ISO-8601 timestamp.`,
      }),
    );
  }
  return Effect.succeed(epochMs);
}

function extractCreatedTaskId(response: DockyardJsonObject): string | null {
  const item = response.item;
  if (Predicate.isObject(item) && typeof (item as Record<string, unknown>).id === "string") {
    return (item as Record<string, unknown>).id as string;
  }
  if (typeof response.id === "string") return response.id;
  return null;
}

const handlers = {
  d7_list_workstreams: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const client = yield* DockyardTaskClient.DockyardTaskClient;
      return yield* client.listWorkstreams(input.teamSlug);
    }),
  ),

  d7_create_workstream: McpToolAccess.writes(
    (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const client = yield* DockyardTaskClient.DockyardTaskClient;
        const provenance =
          input.projectRepos === undefined || input.linkCurrentThread === true
            ? yield* client.collectProvenance(scope)
            : null;
        const defaultRepo = provenance?.checkouts[0]?.repoFullName ?? null;
        const resolvedProjectRepos =
          input.projectRepos !== undefined
            ? input.projectRepos
            : defaultRepo
              ? [defaultRepo]
              : undefined;

        const created = yield* client.createWorkstream({
          title: input.title,
          ...(input.goal === undefined ? {} : { goal: input.goal }),
          ...(input.template === undefined ? {} : { template: input.template }),
          ...(input.teamSlug === undefined ? {} : { teamSlug: input.teamSlug }),
          ...(input.teamId === undefined ? {} : { teamId: input.teamId }),
          ...(resolvedProjectRepos === undefined ? {} : { projectRepos: resolvedProjectRepos }),
        });

        const createdWorkstream = Predicate.isObject(created.workstream)
          ? (created.workstream as Record<string, unknown>)
          : null;
        const createdWorkstreamId =
          typeof createdWorkstream?.id === "string" ? createdWorkstream.id : null;
        const currentThreadId = scope.thread?.threadId ?? null;

        if (input.linkCurrentThread === true && createdWorkstreamId && currentThreadId) {
          const resolvedTitle = provenance?.source.threadTitle ?? undefined;
          const resolvedBranch = provenance?.checkouts[0]?.branch ?? undefined;
          yield* client.linkWorkstreamThread(createdWorkstreamId, {
            threadId: currentThreadId,
            ...(provenance?.source.environmentId
              ? { environmentId: provenance.source.environmentId }
              : {}),
            ...(resolvedTitle === undefined ? {} : { title: resolvedTitle }),
            ...(resolvedBranch === undefined ? {} : { branch: resolvedBranch }),
          });
          return { ...created, linkedCurrentThread: true };
        }

        if (currentThreadId && input.linkCurrentThread !== false) {
          return {
            ...created,
            linkedCurrentThread: false,
            offerLinkCurrentThread: true,
            hint: "Offer the user the option to move/link this thread into the new workstream using d7_link_workstream_thread.",
          };
        }

        return created;
      }),
    { linkedCallers: { refused: "create D7 workstreams" } },
  ),

  d7_get_workstream: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const client = yield* DockyardTaskClient.DockyardTaskClient;
      return yield* client.getWorkstream(input.workstreamId);
    }),
  ),

  d7_update_workstream: McpToolAccess.writes(
    (input) =>
      Effect.gen(function* () {
        const client = yield* DockyardTaskClient.DockyardTaskClient;
        return yield* client.updateWorkstream(input.workstreamId, {
          ...(input.title === undefined ? {} : { title: input.title }),
          ...(input.goal === undefined ? {} : { goal: input.goal }),
          ...(input.status === undefined ? {} : { status: input.status }),
          ...(input.teamSlug === undefined ? {} : { teamSlug: input.teamSlug }),
          ...(input.teamId === undefined ? {} : { teamId: input.teamId }),
          ...(input.projectRepos === undefined ? {} : { projectRepos: input.projectRepos }),
        });
      }),
    { linkedCallers: { refused: "update D7 workstreams" } },
  ),

  d7_add_workstream_item: McpToolAccess.writes(
    (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const client = yield* DockyardTaskClient.DockyardTaskClient;

        let schedule: DockyardTaskClient.WorkstreamTaskScheduleInput | undefined;
        if (input.schedule !== undefined) {
          const scheduledAt =
            input.schedule.scheduledAtIso === undefined
              ? undefined
              : yield* parseIsoTimestamp(input.schedule.scheduledAtIso, "schedule.scheduledAtIso");
          const delayMs =
            input.schedule.delayHours === undefined
              ? undefined
              : Math.round(input.schedule.delayHours * MS_PER_HOUR);
          const triggerKind =
            input.schedule.triggerKind ??
            (input.schedule.dependsOnTaskId !== undefined
              ? "after_task"
              : scheduledAt !== undefined
                ? "at_time"
                : "immediate");
          schedule = {
            triggerKind,
            ...(scheduledAt === undefined ? {} : { scheduledAt }),
            ...(input.schedule.dependsOnTaskId === undefined
              ? {}
              : { dependsOnTaskId: input.schedule.dependsOnTaskId }),
            ...(delayMs === undefined ? {} : { delayMs }),
            ...(input.schedule.avoidWeekends === undefined
              ? {}
              : { avoidWeekends: input.schedule.avoidWeekends }),
            ...(input.schedule.timezone === undefined ? {} : { timezone: input.schedule.timezone }),
            ...(input.schedule.gateMode === undefined ? {} : { gateMode: input.schedule.gateMode }),
          };
        }

        const provenance =
          input.kind === "task"
            ? yield* client.collectProvenance(scope, input.relevantPaths)
            : undefined;

        return yield* client.addWorkstreamItem(input.workstreamId, {
          kind: input.kind,
          title: input.title,
          ...(input.body === undefined ? {} : { body: input.body }),
          ...(input.status === undefined ? {} : { status: input.status }),
          ...(input.prompt === undefined ? {} : { prompt: input.prompt }),
          ...(schedule === undefined ? {} : { schedule }),
          ...(provenance === undefined ? {} : { provenance }),
        });
      }),
    { linkedCallers: { refused: "add D7 workstream items" } },
  ),

  d7_link_workstream_thread: McpToolAccess.writes(
    (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const client = yield* DockyardTaskClient.DockyardTaskClient;
        const provenance = yield* client.collectProvenance(scope);
        const threadId = input.threadId ?? scope.thread?.threadId;
        if (!threadId) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "threadId is required when calling outside a thread.",
          });
        }
        const resolvedTitle = input.title ?? provenance.source.threadTitle ?? undefined;
        const resolvedBranch = input.branch ?? provenance.checkouts[0]?.branch ?? undefined;
        return yield* client.linkWorkstreamThread(input.workstreamId, {
          threadId,
          environmentId: provenance.source.environmentId,
          ...(resolvedTitle === undefined ? {} : { title: resolvedTitle }),
          ...(resolvedBranch === undefined ? {} : { branch: resolvedBranch }),
        });
      }),
    { linkedCallers: { refused: "link threads to D7 workstreams" } },
  ),

  d7_suggest_task: McpToolAccess.writes(
    (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const client = yield* DockyardTaskClient.DockyardTaskClient;

        let schedule: DockyardTaskClient.WorkstreamTaskScheduleInput | undefined;
        if (input.schedule !== undefined) {
          const scheduledAt =
            input.schedule.scheduledAtIso === undefined
              ? undefined
              : yield* parseIsoTimestamp(input.schedule.scheduledAtIso, "schedule.scheduledAtIso");
          const delayMs =
            input.schedule.delayHours === undefined
              ? undefined
              : Math.round(input.schedule.delayHours * MS_PER_HOUR);
          const triggerKind =
            input.schedule.triggerKind ??
            (input.schedule.dependsOnTaskId !== undefined
              ? "after_task"
              : scheduledAt !== undefined
                ? "at_time"
                : "immediate");
          schedule = {
            triggerKind,
            ...(scheduledAt === undefined ? {} : { scheduledAt }),
            ...(input.schedule.dependsOnTaskId === undefined
              ? {}
              : { dependsOnTaskId: input.schedule.dependsOnTaskId }),
            ...(delayMs === undefined ? {} : { delayMs }),
            ...(input.schedule.avoidWeekends === undefined
              ? {}
              : { avoidWeekends: input.schedule.avoidWeekends }),
            ...(input.schedule.timezone === undefined ? {} : { timezone: input.schedule.timezone }),
            ...(input.schedule.gateMode === undefined ? {} : { gateMode: input.schedule.gateMode }),
          };
        }

        const provenance = yield* client.collectProvenance(scope, input.relevantPaths);
        const summary = input.summary?.trim();

        return yield* client.suggestTask({
          title: input.title,
          ...(summary ? { summary } : {}),
          prompt: input.prompt,
          ...(input.workstreamId === undefined ? {} : { workstreamId: input.workstreamId }),
          autoFileAfterMs: input.autoFileAfterMs ?? DEFAULT_AUTO_FILE_AFTER_MS,
          ...(schedule === undefined ? {} : { schedule }),
          provenance,
        });
      }),
    { linkedCallers: { refused: "suggest D7 workstream tasks" } },
  ),

  d7_schedule_rollout: McpToolAccess.writes(
    (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const client = yield* DockyardTaskClient.DockyardTaskClient;

        const parsedTimestamps: Array<number | undefined> = [];
        for (let index = 0; index < input.stages.length; index += 1) {
          const stage = input.stages[index]!;
          if (index === 0 && stage.delayHoursAfterPrevious !== undefined) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message:
                "Stage 1 cannot set delayHoursAfterPrevious because there is no previous stage.",
            });
          }
          parsedTimestamps.push(
            stage.scheduledAtIso === undefined
              ? undefined
              : yield* parseIsoTimestamp(stage.scheduledAtIso, `stages[${index}].scheduledAtIso`),
          );
        }

        const provenance = yield* client.collectProvenance(scope, input.relevantPaths);
        const createdStages: Array<{
          readonly index: number;
          readonly taskId: string;
          readonly title: string;
          readonly dependsOnTaskId: string | null;
          readonly scheduledAt: number | null;
          readonly delayMs: number | null;
        }> = [];

        for (let index = 0; index < input.stages.length; index += 1) {
          const stage = input.stages[index]!;
          const previousTaskId = index > 0 ? (createdStages[index - 1]?.taskId ?? null) : null;
          const scheduledAt = parsedTimestamps[index];
          const delayMs =
            stage.delayHoursAfterPrevious === undefined
              ? undefined
              : Math.round(stage.delayHoursAfterPrevious * MS_PER_HOUR);

          let dependsOnTaskId: string | null = null;
          let schedule: DockyardTaskClient.WorkstreamTaskScheduleInput;
          if (delayMs !== undefined && previousTaskId !== null) {
            dependsOnTaskId = previousTaskId;
            schedule = {
              triggerKind: "after_task",
              dependsOnTaskId,
              delayMs,
              ...(scheduledAt === undefined ? {} : { scheduledAt }),
              ...(stage.avoidWeekends === undefined ? {} : { avoidWeekends: stage.avoidWeekends }),
              ...(stage.timezone === undefined ? {} : { timezone: stage.timezone }),
              ...(stage.gateMode === undefined ? {} : { gateMode: stage.gateMode }),
            };
          } else if (scheduledAt !== undefined) {
            schedule = {
              triggerKind: "at_time",
              scheduledAt,
              ...(stage.avoidWeekends === undefined ? {} : { avoidWeekends: stage.avoidWeekends }),
              ...(stage.timezone === undefined ? {} : { timezone: stage.timezone }),
              ...(stage.gateMode === undefined ? {} : { gateMode: stage.gateMode }),
            };
          } else if (previousTaskId !== null) {
            dependsOnTaskId = previousTaskId;
            schedule = {
              triggerKind: "after_task",
              dependsOnTaskId,
              delayMs: 0,
              ...(stage.avoidWeekends === undefined ? {} : { avoidWeekends: stage.avoidWeekends }),
              ...(stage.timezone === undefined ? {} : { timezone: stage.timezone }),
              ...(stage.gateMode === undefined ? {} : { gateMode: stage.gateMode }),
            };
          } else {
            schedule = {
              triggerKind: "immediate",
              ...(stage.avoidWeekends === undefined ? {} : { avoidWeekends: stage.avoidWeekends }),
              ...(stage.timezone === undefined ? {} : { timezone: stage.timezone }),
              ...(stage.gateMode === undefined ? {} : { gateMode: stage.gateMode }),
            };
          }

          const summary = stage.summary?.trim();
          const created = yield* client.createWorkstreamTask(input.workstreamId, {
            kind: "task",
            title: stage.title,
            body: summary || stage.prompt,
            ...(summary ? { summary } : {}),
            prompt: stage.prompt,
            schedule,
            provenance,
          });
          const taskId = extractCreatedTaskId(created);
          if (taskId === null) {
            return yield* new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: `D7 did not return an item id for rollout stage ${index + 1}.`,
            });
          }

          createdStages.push({
            index,
            taskId,
            title: stage.title,
            dependsOnTaskId,
            scheduledAt: scheduledAt ?? null,
            delayMs: schedule.delayMs ?? null,
          });
        }

        return {
          workstreamId: input.workstreamId,
          stages: createdStages,
        };
      }),
    { linkedCallers: { refused: "schedule D7 workstream rollouts" } },
  ),

  d7_list_tasks: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const client = yield* DockyardTaskClient.DockyardTaskClient;
      return yield* client.listTasks({
        ...(input.workstreamId === undefined ? {} : { workstreamId: input.workstreamId }),
        ...(input.status === undefined ? {} : { status: input.status }),
      });
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof DockyardTaskToolkit.tools>;

export const layer = McpToolAccess.toLayer(DockyardTaskToolkit, handlers);
