import { ThreadId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  OrchestratorMcpFailure,
  OrchestratorMcpModelSelection,
} from "@t3tools/contracts/orchestratorMcp";
import {
  MAX_WORKSTREAM_ITEM_MOVE_IDS,
  MAX_WORKSTREAM_TASK_PROJECT_REPOS,
  MAX_WORKSTREAM_TASK_REORDER_IDS,
  MAX_WORKSTREAM_TASK_TAGS,
  WORKSTREAM_ITEM_MOVE_DEPENDENCY_MODES,
  WORKSTREAM_TASK_PRIORITIES,
} from "@t3tools/contracts/workstreams";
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
const TaskPrioritySchema = Schema.Literals([...WORKSTREAM_TASK_PRIORITIES]);
const TaskListPriority = Schema.Literals([...WORKSTREAM_TASK_PRIORITIES, "none"]);
const TaskTagsSchema = Schema.Array(TrimmedNonEmptyString)
  .check(Schema.isMaxLength(MAX_WORKSTREAM_TASK_TAGS))
  .annotate({ description: "Freeform or key:value tags." });
const TaskProjectReposSchema = Schema.Array(TrimmedNonEmptyString)
  .check(Schema.isMaxLength(MAX_WORKSTREAM_TASK_PROJECT_REPOS))
  .annotate({ description: "Repo slugs." });
const TaskReorderPositionSchema = Schema.Literals(["top", "bottom"]);
const ItemMoveDependencyConflictSchema = Schema.Literals([
  ...WORKSTREAM_ITEM_MOVE_DEPENDENCY_MODES,
]);
const TaskListStatus = Schema.Literals([
  "ready",
  "scheduled",
  "claimed",
  "todo",
  "in_progress",
  "review",
  "done",
  "all",
]);
const WorkstreamTemplateSchema = Schema.Literals([
  "feature",
  "migration",
  "bug_sweep",
  "research",
  "custom",
]);
const WorkstreamStatusSchema = Schema.Literals(["active", "paused", "completed", "archived"]);
const WorkstreamPersistentAgentInputSchema = Schema.Struct({
  slug: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
});
const WorkstreamItemKindSchema = Schema.Literals(["task", "check", "note"]);
const WorkstreamTaskActionSchema = Schema.Literals([
  "claim",
  "release",
  "complete",
  "snooze",
  "pause",
  "resume",
  "hold",
  "unhold",
  "file",
]);

const SuggestTaskScheduleInput = Schema.Struct({
  triggerKind: Schema.optional(TaskTriggerKind),
  scheduledAtIso: Schema.optional(
    TrimmedNonEmptyString.annotate({
      description: "Due time (ISO-8601).",
    }),
  ),
  dependsOnTaskId: Schema.optional(
    TrimmedNonEmptyString.annotate({
      description: "Prerequisite task id.",
    }),
  ),
  delayHours: Schema.optional(
    Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
      description: "Hours after dependency.",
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
  priority: Schema.optional(TaskPrioritySchema),
  tags: Schema.optional(TaskTagsSchema),
  projectRepos: Schema.optional(TaskProjectReposSchema),
  scheduledAtIso: Schema.optional(
    TrimmedNonEmptyString.annotate({
      description: "Due time (ISO-8601).",
    }),
  ),
  delayHoursAfterPrevious: Schema.optional(
    Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
      description: "Hours after previous stage ends.",
    }),
  ),
  avoidWeekends: Schema.optional(Schema.Boolean),
  timezone: Schema.optional(TrimmedNonEmptyString),
  gateMode: Schema.optional(TaskGateMode),
});

const SuggestTaskTool = Tool.make("d7_suggest_task", {
  description:
    'Suggest a follow-up task or bug discovered outside the current job into a specific workstream. Before calling, inspect existing workstreams with d7_list_workstreams to find one that fits the associated project; if none exists, create a project-specific workstream with d7_create_workstream (setting projectRepos; never a generic "Team Backlog"). Auto-files after a 6-second countdown (unless dismissed or started now), stamped with model, effort, and git checkout provenance so any teammate can pick it up.',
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
      description: "Self-contained instructions.",
    }),
    priority: Schema.optional(TaskPrioritySchema),
    tags: Schema.optional(TaskTagsSchema),
    projectRepos: Schema.optional(TaskProjectReposSchema),
    workstreamId: TrimmedNonEmptyString.annotate({
      description:
        "Target workstream id. Inspect existing workstreams with d7_list_workstreams first, or create a project-specific one with d7_create_workstream.",
    }),
    relevantPaths: Schema.optional(
      Schema.Array(TrimmedNonEmptyString)
        .check(Schema.isMaxLength(20))
        .annotate({ description: "Paths or path:line." }),
    ),
    autoFileAfterMs: Schema.optional(
      Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 60_000 })).annotate({
        description: "Default 6000 ms, 0 for immediate.",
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
        .annotate({ description: "Paths or path:line." }),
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
    priority: Schema.optional(TaskListPriority),
    tags: Schema.optional(
      Schema.Array(TrimmedNonEmptyString)
        .check(Schema.isMaxLength(MAX_WORKSTREAM_TASK_TAGS))
        .annotate({ description: "Tags, key:value, or key:*." }),
    ),
    projectRepo: Schema.optional(
      TrimmedNonEmptyString.annotate({ description: "Repo slug or 'none'." }),
    ),
    search: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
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
  description:
    "List workstreams in the active organization. `includeThreads` adds each one's threads: use it to see what is already organized.",
  parameters: Schema.Struct({
    teamSlug: Schema.optional(TrimmedNonEmptyString),
    includeThreads: Schema.optional(Schema.Boolean),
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
    "Create a shared workstream with a title and brief goal. Defaults projectRepos to the current repo; if linkCurrentThread is omitted, offer to link this thread. Does not assign a coordinator (call `d7_set_workstream_coordinator` separately if this thread should coordinate it).",
  parameters: Schema.Struct({
    title: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
    goal: Schema.optional(
      Schema.String.check(Schema.isMaxLength(2_000)).annotate({
        description: "Brief statement of what the workstream aims to accomplish.",
      }),
    ),
    template: Schema.optional(WorkstreamTemplateSchema),
    teamSlug: Schema.optional(TrimmedNonEmptyString),
    teamId: Schema.optional(TrimmedNonEmptyString),
    projectRepos: Schema.optional(
      Schema.Array(TrimmedNonEmptyString)
        .check(Schema.isMaxLength(12))
        .annotate({ description: "Repo slugs (first is primary)." }),
    ),
    coordinatorModelSelection: Schema.optional(Schema.NullOr(OrchestratorMcpModelSelection)),
    persistentAgent: Schema.optional(
      WorkstreamPersistentAgentInputSchema.annotate({ description: "Publish on roster." }),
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
  description:
    "Read a workstream: goal, tasks, checks, notes, and each thread's status, recap, and pull requests. For where it stands, `d7_catch_up` is shorter.",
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

const CatchUpTool = Tool.make("d7_catch_up", {
  description:
    "Where work stands: done, in progress, blocked, needs the user, and pull requests with CI and review state. Use it for 'catch me up' or 'where is this at?' and to hand work over. Covers this thread's workstreams, or all active ones of the user when it has none.",
  parameters: Schema.Struct({
    workstreamId: Schema.optional(TrimmedNonEmptyString),
    all: Schema.optional(Schema.Boolean.annotate({ description: "Not only this thread's." })),
  }),
  success: Schema.Record(Schema.String, Schema.Unknown),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies,
})
  .annotate(Tool.Title, "Catch up on workstreams")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhenDockyardUnlinked);

const UpdateWorkstreamTool = Tool.make("d7_update_workstream", {
  description:
    "Update a workstream's title, goal, status, template, team, projects, or persistentAgent roster settings (`persistentAgent: null` unpublishes it). `status: archived` retires it and keeps its history.",
  parameters: Schema.Struct({
    workstreamId: TrimmedNonEmptyString,
    title: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
    goal: Schema.optional(Schema.String.check(Schema.isMaxLength(2_000))),
    status: Schema.optional(WorkstreamStatusSchema),
    template: Schema.optional(WorkstreamTemplateSchema),
    teamSlug: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
    teamId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
    projectRepos: Schema.optional(
      Schema.Array(TrimmedNonEmptyString)
        .check(Schema.isMaxLength(12))
        .annotate({ description: "Repo slugs (first is primary)." }),
    ),
    coordinatorModelSelection: Schema.optional(Schema.NullOr(OrchestratorMcpModelSelection)),
    persistentAgent: Schema.optional(Schema.NullOr(WorkstreamPersistentAgentInputSchema)),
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
    status: Schema.optional(
      TrimmedNonEmptyString.annotate({
        description: "Task: todo, in_progress, review, done. Check: pending, passing, failing.",
      }),
    ),
    priority: Schema.optional(TaskPrioritySchema),
    tags: Schema.optional(TaskTagsSchema),
    projectRepos: Schema.optional(TaskProjectReposSchema),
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

const UpdateWorkstreamItemTool = Tool.make("d7_update_workstream_item", {
  description:
    "Edit a workstream's task, check, or note. Claiming, completing and pausing a task: `d7_task_action`.",
  parameters: Schema.Struct({
    workstreamId: TrimmedNonEmptyString,
    itemId: TrimmedNonEmptyString,
    title: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
    body: Schema.optional(Schema.String.check(Schema.isMaxLength(4_000))),
    status: Schema.optional(
      TrimmedNonEmptyString.annotate({
        description: "Task: todo, in_progress, review, done. Check: pending, passing, failing.",
      }),
    ),
    priority: Schema.optional(TaskListPriority),
    tags: Schema.optional(TaskTagsSchema),
    projectRepos: Schema.optional(TaskProjectReposSchema),
    prompt: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(50_000))),
    schedule: Schema.optional(SuggestTaskScheduleInput),
  }),
  success: Schema.Record(Schema.String, Schema.Unknown),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies,
})
  .annotate(Tool.Title, "Update a workstream item")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhenDockyardUnlinked);

const ReorderWorkstreamTasksTool = Tool.make("d7_reorder_workstream_tasks", {
  description:
    "Force-order open tasks in a workstream. Pass `taskIds` in top-to-bottom rank order to pin them at the top (or list all open task ids for a total order), or use `beforeTaskId`, `afterTaskId`, or `position`.",
  parameters: Schema.Struct({
    workstreamId: TrimmedNonEmptyString,
    taskIds: Schema.Array(TrimmedNonEmptyString).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(MAX_WORKSTREAM_TASK_REORDER_IDS),
    ),
    beforeTaskId: Schema.optional(TrimmedNonEmptyString),
    afterTaskId: Schema.optional(TrimmedNonEmptyString),
    position: Schema.optional(TaskReorderPositionSchema),
  }),
  success: Schema.Record(Schema.String, Schema.Unknown),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies,
})
  .annotate(Tool.Title, "Reorder workstream tasks")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhenDockyardUnlinked);

const MoveWorkstreamItemsTool = Tool.make("d7_move_workstream_items", {
  description:
    "Atomically move one or more tasks, checks, or notes from one workstream to another, preserving IDs, status, provenance, claims, and schedules. Cross-workstream task dependencies are rejected unless moved together in the same batch or onDependencyConflict is 'clear'.",
  parameters: Schema.Struct({
    sourceWorkstreamId: TrimmedNonEmptyString,
    destinationWorkstreamId: TrimmedNonEmptyString,
    itemIds: Schema.Array(TrimmedNonEmptyString).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(MAX_WORKSTREAM_ITEM_MOVE_IDS),
    ),
    onDependencyConflict: Schema.optional(ItemMoveDependencyConflictSchema),
  }),
  success: Schema.Record(Schema.String, Schema.Unknown),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies,
})
  .annotate(Tool.Title, "Move workstream items")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhenDockyardUnlinked);

const DeleteWorkstreamItemTool = Tool.make("d7_delete_workstream_item", {
  description: "Delete a task, check, or note from a workstream, or dismiss a suggested task.",
  parameters: Schema.Struct({
    workstreamId: TrimmedNonEmptyString,
    itemId: TrimmedNonEmptyString,
  }),
  success: Schema.Record(Schema.String, Schema.Unknown),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies,
})
  .annotate(Tool.Title, "Delete a workstream item")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhenDockyardUnlinked);

const TaskActionTool = Tool.make("d7_task_action", {
  description:
    "Act on a workstream task. `claim` it for this thread, `release`, `complete`, `snooze` until `untilIso`, `pause`/`resume` its schedule. A suggested task counting down: `hold`, `unhold`, or `file` it now.",
  parameters: Schema.Struct({
    workstreamId: TrimmedNonEmptyString,
    itemId: TrimmedNonEmptyString,
    action: WorkstreamTaskActionSchema,
    takeOver: Schema.optional(
      Schema.Boolean.annotate({
        description: "`claim` only: take it from who holds it, if the user asks.",
      }),
    ),
    outcomeSummary: Schema.optional(
      Schema.String.check(Schema.isMaxLength(4_000)).annotate({
        description: "`complete` only.",
      }),
    ),
    untilIso: Schema.optional(
      TrimmedNonEmptyString.annotate({ description: "`snooze` only: ISO-8601 timestamp." }),
    ),
  }),
  success: Schema.Record(Schema.String, Schema.Unknown),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies,
})
  .annotate(Tool.Title, "Act on a workstream task")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhenDockyardUnlinked);

const LinkedThreadIds = Schema.Array(ThreadId).check(Schema.isMinLength(1), Schema.isMaxLength(50));

const LinkWorkstreamThreadTool = Tool.make("d7_link_workstream_thread", {
  description:
    "Link threads and share them with all workstream participants. When organizing use `move:true` to unlink them from other workstreams.",
  parameters: Schema.Struct({
    workstreamId: TrimmedNonEmptyString,
    threadIds: Schema.optional(LinkedThreadIds.annotate({ description: "Default: this thread." })),
    move: Schema.optional(Schema.Boolean),
  }),
  success: Schema.Struct({
    workstreamId: Schema.String,
    linked: Schema.Array(
      Schema.Struct({
        threadId: ThreadId,
        title: Schema.optional(Schema.String),
        movedFrom: Schema.Array(Schema.String),
      }),
    ),
    failed: Schema.Array(Schema.Struct({ threadId: ThreadId, message: Schema.String })),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies,
})
  .annotate(Tool.Title, "Link threads to workstream")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhenDockyardUnlinked);

const UnlinkWorkstreamThreadTool = Tool.make("d7_unlink_workstream_thread", {
  description:
    "Take threads out of a workstream. People added to a thread while it was linked keep access.",
  parameters: Schema.Struct({
    workstreamId: TrimmedNonEmptyString,
    threadIds: Schema.optional(LinkedThreadIds.annotate({ description: "Default: this thread." })),
  }),
  success: Schema.Struct({
    workstreamId: Schema.String,
    unlinked: Schema.Array(ThreadId),
    failed: Schema.Array(Schema.Struct({ threadId: ThreadId, message: Schema.String })),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies,
})
  .annotate(Tool.Title, "Unlink threads from workstream")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhenDockyardUnlinked);

const DeleteWorkstreamTool = Tool.make("d7_delete_workstream", {
  description:
    "Permanently delete a workstream with its tasks, checks and notes, for everyone. Threads survive. Only when the user asks; otherwise archive it with `d7_update_workstream`.",
  parameters: Schema.Struct({
    workstreamId: TrimmedNonEmptyString,
  }),
  success: Schema.Record(Schema.String, Schema.Unknown),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies,
})
  .annotate(Tool.Title, "Delete a workstream")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhenDockyardUnlinked);

const MergeWorkstreamsTool = Tool.make("d7_merge_workstreams", {
  description:
    "Combine duplicate workstreams: moves all threads, tasks, checks, notes, and people into one and removes the others. Cannot be undone, and everyone in any of them can then open all the threads, so merge only what the user names or confirms.",
  parameters: Schema.Struct({
    intoWorkstreamId: TrimmedNonEmptyString.annotate({ description: "The one that stays." }),
    workstreamIds: Schema.Array(TrimmedNonEmptyString)
      .check(Schema.isMinLength(1), Schema.isMaxLength(20))
      .annotate({ description: "The ones that go." }),
  }),
  success: Schema.Record(Schema.String, Schema.Unknown),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies,
})
  .annotate(Tool.Title, "Merge workstreams")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhenDockyardUnlinked);

const ParticipantIds = Schema.optional(
  Schema.Array(TrimmedNonEmptyString).check(Schema.isMaxLength(50)),
);

const UpdateParticipantsTool = Tool.make("d7_update_workstream_participants", {
  description:
    "Add or remove a workstream's people and teams. Participants can open all its threads, so add only those the user names. Ids: `d7_list_members`.",
  parameters: Schema.Struct({
    workstreamId: TrimmedNonEmptyString,
    addUserIds: ParticipantIds,
    removeUserIds: ParticipantIds,
    addTeamIds: ParticipantIds,
    removeTeamIds: ParticipantIds,
  }),
  success: Schema.Record(Schema.String, Schema.Unknown),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies,
})
  .annotate(Tool.Title, "Update workstream participants")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhenDockyardUnlinked);

const ListMembersTool = Tool.make("d7_list_members", {
  description: "List the active organization's members and teams, with the ids workstreams use.",
  success: Schema.Struct({
    organization: Schema.NullOr(Schema.String),
    members: Schema.Array(
      Schema.Struct({ userId: Schema.String, login: Schema.String, displayName: Schema.String }),
    ),
    teams: Schema.Array(
      Schema.Struct({ teamId: Schema.String, slug: Schema.String, name: Schema.String }),
    ),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies,
})
  .annotate(Tool.Title, "List organization members")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhenDockyardUnlinked);

export const DockyardTaskToolkit = Toolkit.make(
  ListWorkstreamsTool,
  CreateWorkstreamTool,
  GetWorkstreamTool,
  CatchUpTool,
  UpdateWorkstreamTool,
  MergeWorkstreamsTool,
  DeleteWorkstreamTool,
  UpdateParticipantsTool,
  ListMembersTool,
  AddWorkstreamItemTool,
  UpdateWorkstreamItemTool,
  ReorderWorkstreamTasksTool,
  MoveWorkstreamItemsTool,
  DeleteWorkstreamItemTool,
  LinkWorkstreamThreadTool,
  UnlinkWorkstreamThreadTool,
  SuggestTaskTool,
  ScheduleRolloutTool,
  ListTasksTool,
  TaskActionTool,
);
