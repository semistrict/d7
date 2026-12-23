import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as DockyardTaskClient from "../../../cloud/DockyardTaskClient.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  DockyardTaskClient.DockyardTaskClient,
];

const TaskGateMode = Schema.Literals(["none", "warn_on_failing_checks"]);
const TaskTriggerKind = Schema.Literals(["immediate", "at_time", "after_task"]);
const TaskListStatus = Schema.Literals(["ready", "scheduled", "claimed", "todo", "done", "all"]);
const WorkstreamTemplateSchema = Schema.Literals([
  "feature",
  "migration",
  "bug_sweep",
  "research",
  "custom",
]);
const WorkstreamStatusSchema = Schema.Literals(["active", "paused", "completed", "archived"]);
const WorkstreamItemKindSchema = Schema.Literals(["task", "check", "note"]);

const SuggestTaskScheduleInput = Schema.Struct({
  triggerKind: Schema.optional(TaskTriggerKind),
  scheduledAtIso: Schema.optional(
    TrimmedNonEmptyString.annotate({
      description: "ISO-8601 timestamp when the task becomes due.",
    }),
  ),
  dependsOnTaskId: Schema.optional(
    TrimmedNonEmptyString.annotate({
      description: "Task id this task waits on before becoming due.",
    }),
  ),
  delayHours: Schema.optional(
    Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
      description: "Hours to wait after the dependency completes.",
    }),
  ),
  avoidWeekends: Schema.optional(Schema.Boolean),
  timezone: Schema.optional(TrimmedNonEmptyString),
  gateMode: Schema.optional(TaskGateMode),
});

const RolloutStageInput = Schema.Struct({
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  prompt: TrimmedNonEmptyString.check(Schema.isMaxLength(50_000)),
  summary: Schema.optional(Schema.String.check(Schema.isMaxLength(2_000))),
  scheduledAtIso: Schema.optional(
    TrimmedNonEmptyString.annotate({
      description: "ISO-8601 timestamp when this stage becomes due.",
    }),
  ),
  delayHoursAfterPrevious: Schema.optional(
    Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
      description: "Hours after the previous stage completes before this stage becomes due.",
    }),
  ),
  avoidWeekends: Schema.optional(Schema.Boolean),
  timezone: Schema.optional(TrimmedNonEmptyString),
  gateMode: Schema.optional(TaskGateMode),
});

const SuggestTaskTool = Tool.make("d7_suggest_task", {
  description:
    "Suggest a follow-up task or bug discovered outside the current job. Auto-files to the team's workstream after a 6-second countdown (unless dismissed or started now), stamped with model, effort, and git checkout provenance so any teammate can pick it up.",
  parameters: Schema.Struct({
    title: TrimmedNonEmptyString.check(Schema.isMaxLength(200)).annotate({
      description: "Concise task title.",
    }),
    summary: Schema.optional(
      Schema.String.check(Schema.isMaxLength(2_000)).annotate({
        description: "Context and why this matters.",
      }),
    ),
    prompt: TrimmedNonEmptyString.check(Schema.isMaxLength(50_000)).annotate({
      description: "Self-contained instructions for whoever begins this task.",
    }),
    workstreamId: Schema.optional(
      TrimmedNonEmptyString.annotate({
        description:
          "Target workstream id. Omit for this thread's linked workstream or team backlog.",
      }),
    ),
    relevantPaths: Schema.optional(
      Schema.Array(TrimmedNonEmptyString)
        .check(Schema.isMaxLength(20))
        .annotate({ description: "Relevant file paths or path:line refs." }),
    ),
    autoFileAfterMs: Schema.optional(
      Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 60_000 })).annotate({
        description: "Countdown before auto-filing (default 6000; 0 files immediately).",
      }),
    ),
    schedule: Schema.optional(SuggestTaskScheduleInput),
  }),
  success: Schema.Record(Schema.String, Schema.Unknown),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies,
})
  .annotate(Tool.Title, "Suggest a task")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhenDockyardUnlinked);

const ScheduleRolloutTool = Tool.make("d7_schedule_rollout", {
  description:
    "Schedule a multi-stage team rollout (e.g. 10% -> 50% -> 100% over several days) inside a workstream so any teammate can pick up each stage when due.",
  parameters: Schema.Struct({
    workstreamId: TrimmedNonEmptyString.annotate({ description: "Target workstream id." }),
    stages: Schema.Array(RolloutStageInput)
      .check(Schema.isMinLength(1), Schema.isMaxLength(10))
      .annotate({ description: "Ordered rollout stages (1-10)." }),
    relevantPaths: Schema.optional(
      Schema.Array(TrimmedNonEmptyString)
        .check(Schema.isMaxLength(20))
        .annotate({ description: "Relevant file paths or path:line refs." }),
    ),
  }),
  success: Schema.Struct({
    workstreamId: Schema.String,
    stages: Schema.Array(
      Schema.Struct({
        index: Schema.Int,
        taskId: Schema.String,
        title: Schema.String,
        dependsOnTaskId: Schema.NullOr(Schema.String),
        scheduledAt: Schema.NullOr(Schema.Number),
        delayMs: Schema.NullOr(Schema.Number),
      }),
    ),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies,
})
  .annotate(Tool.Title, "Schedule a rollout")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhenDockyardUnlinked);

const ListTasksTool = Tool.make("d7_list_tasks", {
  description:
    "List active, scheduled, and ready-to-pick-up tasks across the organization or within a specific workstream.",
  parameters: Schema.Struct({
    workstreamId: Schema.optional(TrimmedNonEmptyString),
    status: Schema.optional(TaskListStatus),
  }),
  success: Schema.Record(Schema.String, Schema.Unknown),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies,
})
  .annotate(Tool.Title, "List tasks")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhenDockyardUnlinked);

const ListWorkstreamsTool = Tool.make("d7_list_workstreams", {
  description: "List workstreams in the active organization, optionally filtered by team slug.",
  parameters: Schema.Struct({
    teamSlug: Schema.optional(TrimmedNonEmptyString),
  }),
  success: Schema.Record(Schema.String, Schema.Unknown),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies,
})
  .annotate(Tool.Title, "List workstreams")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhenDockyardUnlinked);

const CreateWorkstreamTool = Tool.make("d7_create_workstream", {
  description:
    "Create a shared workstream. Defaults projectRepos to the current repo; if linkCurrentThread is omitted, offer to link this thread.",
  parameters: Schema.Struct({
    title: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
    goal: Schema.optional(Schema.String.check(Schema.isMaxLength(2_000))),
    template: Schema.optional(WorkstreamTemplateSchema),
    teamSlug: Schema.optional(TrimmedNonEmptyString),
    teamId: Schema.optional(TrimmedNonEmptyString),
    projectRepos: Schema.optional(
      Schema.Array(TrimmedNonEmptyString)
        .check(Schema.isMaxLength(12))
        .annotate({ description: "Repo slugs (first is primary)." }),
    ),
    linkCurrentThread: Schema.optional(
      Schema.Boolean.annotate({ description: "Link current thread immediately." }),
    ),
  }),
  success: Schema.Record(Schema.String, Schema.Unknown),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies,
})
  .annotate(Tool.Title, "Create a workstream")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhenDockyardUnlinked);

const GetWorkstreamTool = Tool.make("d7_get_workstream", {
  description: "Read a workstream with its tasks, checks, notes, and linked threads.",
  parameters: Schema.Struct({
    workstreamId: TrimmedNonEmptyString,
  }),
  success: Schema.Record(Schema.String, Schema.Unknown),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies,
})
  .annotate(Tool.Title, "Read a workstream")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhenDockyardUnlinked);

const UpdateWorkstreamTool = Tool.make("d7_update_workstream", {
  description: "Update a workstream's title, goal, status, team, or projects.",
  parameters: Schema.Struct({
    workstreamId: TrimmedNonEmptyString,
    title: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
    goal: Schema.optional(Schema.String.check(Schema.isMaxLength(2_000))),
    status: Schema.optional(WorkstreamStatusSchema),
    teamSlug: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
    teamId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
    projectRepos: Schema.optional(
      Schema.Array(TrimmedNonEmptyString)
        .check(Schema.isMaxLength(12))
        .annotate({ description: "Repo slugs (first is primary)." }),
    ),
  }),
  success: Schema.Record(Schema.String, Schema.Unknown),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies,
})
  .annotate(Tool.Title, "Update a workstream")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhenDockyardUnlinked);

const AddWorkstreamItemTool = Tool.make("d7_add_workstream_item", {
  description: "Add a task, check, or note to a workstream.",
  parameters: Schema.Struct({
    workstreamId: TrimmedNonEmptyString,
    kind: WorkstreamItemKindSchema,
    title: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
    body: Schema.optional(Schema.String.check(Schema.isMaxLength(4_000))),
    status: Schema.optional(TrimmedNonEmptyString),
    prompt: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(50_000))),
    schedule: Schema.optional(SuggestTaskScheduleInput),
    relevantPaths: Schema.optional(
      Schema.Array(TrimmedNonEmptyString).check(Schema.isMaxLength(20)),
    ),
  }),
  success: Schema.Record(Schema.String, Schema.Unknown),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies,
})
  .annotate(Tool.Title, "Add a workstream item")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhenDockyardUnlinked);

const LinkWorkstreamThreadTool = Tool.make("d7_link_workstream_thread", {
  description:
    "Link a thread (defaults to the current thread) to a workstream. Linked threads are always shared with all workstream participants.",
  parameters: Schema.Struct({
    workstreamId: TrimmedNonEmptyString,
    threadId: Schema.optional(TrimmedNonEmptyString),
    title: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
    branch: Schema.optional(TrimmedNonEmptyString),
  }),
  success: Schema.Record(Schema.String, Schema.Unknown),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies,
})
  .annotate(Tool.Title, "Link thread to workstream")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhenDockyardUnlinked);

export const DockyardTaskToolkit = Toolkit.make(
  ListWorkstreamsTool,
  CreateWorkstreamTool,
  GetWorkstreamTool,
  UpdateWorkstreamTool,
  AddWorkstreamItemTool,
  LinkWorkstreamThreadTool,
  SuggestTaskTool,
  ScheduleRolloutTool,
  ListTasksTool,
);
