import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const WorkstreamStatus = Schema.Literals(["active", "paused", "completed", "archived"]);
const WorkstreamTemplate = Schema.Literals([
  "feature",
  "migration",
  "bug_sweep",
  "research",
  "custom",
]);
const WorkstreamTaskStatus = Schema.Literals(["todo", "in_progress", "review", "done"]);
const WorkstreamCheckStatus = Schema.Literals(["pending", "passing", "failing"]);

const WorkstreamInitialTaskInput = Schema.Union([
  Schema.String,
  Schema.Struct({
    title: Schema.String,
    body: Schema.optional(Schema.String),
    status: Schema.optional(WorkstreamTaskStatus),
  }),
]);

const WorkstreamInitialCheckInput = Schema.Union([
  Schema.String,
  Schema.Struct({
    title: Schema.String,
    body: Schema.optional(Schema.String),
  }),
]);

const ClearableString = Schema.optional(Schema.NullOr(Schema.String)).annotateKey({
  advertiseNull: true,
});
const TitleOnCreate = Schema.optional(
  Schema.String.annotate({ description: "Required when creating." }),
);

const WorkstreamSplitEntry = Schema.Struct({
  title: Schema.String,
  goal: Schema.optional(Schema.String),
  brief: Schema.optional(Schema.String),
  template: Schema.optional(WorkstreamTemplate),
  defaultBranch: Schema.optional(Schema.NullOr(Schema.String)),
  projectId: Schema.optional(Schema.NullOr(Schema.String)),
  teamSlug: Schema.optional(Schema.NullOr(Schema.String)),
  teamId: Schema.optional(Schema.NullOr(Schema.String)),
  itemIds: Schema.optional(Schema.Array(Schema.String)),
  threadIds: Schema.optional(Schema.Array(Schema.String)),
  initialTasks: Schema.optional(Schema.Array(WorkstreamInitialTaskInput)),
  initialChecks: Schema.optional(Schema.Array(WorkstreamInitialCheckInput)),
  keepInSource: Schema.optional(
    Schema.Boolean.annotate({ description: "Copy instead of moving items/threads." }),
  ),
});

const WorkstreamSourcePatch = Schema.Struct({
  title: Schema.optional(Schema.String),
  goal: Schema.optional(Schema.String),
  brief: Schema.optional(Schema.String),
  status: Schema.optional(WorkstreamStatus),
});

const shared = {
  success: Schema.Unknown,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
  ],
};

const WorkstreamListTool = Tool.make("workstream_list", {
  ...shared,
  description:
    "List organization Workstreams (id, title, goal, status, branch, task/check/track counts) and see which Workstream this thread belongs to.",
  parameters: Schema.Struct({
    status: Schema.optional(WorkstreamStatus),
    teamSlug: Schema.optional(
      Schema.String.annotate({
        description: "Filter workstreams by team slug (e.g. 'core-eng').",
      }),
    ),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenOutsideDistributedSandbox);

const WorkstreamGetTool = Tool.make("workstream_get", {
  ...shared,
  description:
    "Read a Workstream's full Goal, Brief, Plan tasks, Validation Contract checks, Notes, and active Tracks. Defaults to this thread's Workstream, or pass workstreamId to inspect any org Workstream.",
  parameters: Schema.Struct({
    workstreamId: Schema.optional(Schema.String),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenOutsideDistributedSandbox);

const WorkstreamCreateTool = Tool.make("workstream_create", {
  ...shared,
  description:
    "Create a new org Workstream and (by default) convert this thread into it, inheriting the thread's project and branch. Use when asked to turn a thread into a Workstream or start a new team Workstream.",
  parameters: Schema.Struct({
    title: Schema.String,
    goal: Schema.optional(Schema.String),
    brief: Schema.optional(Schema.String),
    template: Schema.optional(WorkstreamTemplate),
    defaultBranch: ClearableString,
    projectId: ClearableString,
    teamSlug: Schema.optionalKey(
      Schema.NullOr(Schema.String).annotate({
        description: "Optional organization team slug or ID to scope this workstream to.",
      }),
    ).annotateKey({ advertiseNull: true }),
    teamId: Schema.optionalKey(
      Schema.NullOr(Schema.String).annotate({
        description: "Optional organization team slug or ID to scope this workstream to.",
      }),
    ).annotateKey({ advertiseNull: true }),
    initialTasks: Schema.optional(Schema.Array(WorkstreamInitialTaskInput)),
    initialChecks: Schema.optional(Schema.Array(WorkstreamInitialCheckInput)),
    attachCurrentThread: Schema.optional(
      Schema.Boolean.annotate({ description: "Attach current thread (default true)." }),
    ),
  }),
})
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenOutsideDistributedSandbox);

const WorkstreamUpdateTool = Tool.make("workstream_update", {
  ...shared,
  description:
    "Modify any top-level aspect of a Workstream (title, goal, brief, status, template, defaultBranch, projectId, teamSlug, teamId) or delete obsolete tasks/checks/notes via deleteItemIds.",
  parameters: Schema.Struct({
    workstreamId: Schema.optional(Schema.String),
    title: Schema.optional(Schema.String),
    goal: Schema.optional(Schema.String),
    brief: Schema.optional(Schema.String),
    status: Schema.optional(WorkstreamStatus),
    template: Schema.optional(WorkstreamTemplate),
    defaultBranch: ClearableString,
    projectId: ClearableString,
    teamSlug: Schema.optionalKey(
      Schema.NullOr(Schema.String).annotate({
        description: 'Team slug to scope to, or null/"" to clear back to org-wide.',
      }),
    ).annotateKey({ advertiseNull: true }),
    teamId: Schema.optionalKey(
      Schema.NullOr(Schema.String).annotate({
        description: 'Team ID to scope to, or null/"" to clear back to org-wide.',
      }),
    ).annotateKey({ advertiseNull: true }),
    deleteItemIds: Schema.optional(
      Schema.Array(Schema.String).annotate({ description: "Task/check/note IDs to delete." }),
    ),
  }),
})
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenOutsideDistributedSandbox);

const WorkstreamAttachThreadTool = Tool.make("workstream_attach_thread", {
  ...shared,
  description:
    "Add or move this thread (or another authorized thread) into an existing Workstream, or pass workstreamId: null to detach it.",
  parameters: Schema.Struct({
    workstreamId: Schema.NullOr(Schema.String)
      .annotate({ description: "Target Workstream ID, or null to detach." })
      .annotateKey({ advertiseNull: true }),
    threadId: ClearableString,
  }),
})
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenOutsideDistributedSandbox);

const WorkstreamUpsertTaskTool = Tool.make("workstream_upsert_task", {
  ...shared,
  description:
    "Create or update a task in a Workstream's Plan (provide id to update an existing task, omit id to create one).",
  parameters: Schema.Struct({
    workstreamId: Schema.optional(Schema.String),
    id: Schema.optional(Schema.String),
    title: TitleOnCreate,
    body: Schema.optional(Schema.String),
    status: Schema.optional(WorkstreamTaskStatus),
    evidence: ClearableString,
    threadId: ClearableString,
    linkCurrentThread: Schema.optional(Schema.Boolean),
  }),
})
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenOutsideDistributedSandbox);

const WorkstreamUpsertCheckTool = Tool.make("workstream_upsert_check", {
  ...shared,
  description:
    "Create or update a Validation Contract check (pending, passing, failing) with concrete verification evidence.",
  parameters: Schema.Struct({
    workstreamId: Schema.optional(Schema.String),
    id: Schema.optional(Schema.String),
    title: TitleOnCreate,
    body: Schema.optional(Schema.String),
    status: Schema.optional(WorkstreamCheckStatus),
    evidence: ClearableString,
  }),
})
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenOutsideDistributedSandbox);

const WorkstreamAddNoteTool = Tool.make("workstream_add_note", {
  ...shared,
  description:
    "Post a new decision, finding, blocker, or handoff note to a Workstream, or pass id to edit an existing note.",
  parameters: Schema.Struct({
    workstreamId: Schema.optional(Schema.String),
    id: Schema.optional(Schema.String),
    title: TitleOnCreate,
    body: Schema.optional(Schema.String),
    evidence: ClearableString,
  }),
})
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenOutsideDistributedSandbox);

const WorkstreamSpawnTrackTool = Tool.make("workstream_spawn_track", {
  ...shared,
  description:
    "Spawn a parallel sibling worker thread inside a Workstream for independent work (optionally linked to a taskId and branch).",
  parameters: Schema.Struct({
    workstreamId: Schema.optional(Schema.String),
    title: Schema.String,
    prompt: Schema.String,
    branch: Schema.optional(Schema.NullOr(Schema.String)),
    taskId: Schema.optional(Schema.NullOr(Schema.String)),
  }),
})
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenOutsideDistributedSandbox);

const WorkstreamSplitTool = Tool.make("workstream_split", {
  ...shared,
  description:
    "Break up an existing Workstream into 1-8 new Workstreams atomically: moves (or copies) selected tasks/checks/notes and authorized threads into the new Workstreams and optionally updates or archives the source Workstream.",
  parameters: Schema.Struct({
    sourceWorkstreamId: Schema.optional(Schema.String),
    workstreamId: Schema.optional(
      Schema.String.annotate({ description: "Alias for sourceWorkstreamId." }),
    ),
    splits: Schema.Array(WorkstreamSplitEntry).check(Schema.isMinLength(1), Schema.isMaxLength(8)),
    sourcePatch: Schema.optional(
      WorkstreamSourcePatch.annotate({
        description: "Update source Workstream (e.g. status: 'archived').",
      }),
    ),
    note: Schema.optional(Schema.String),
  }),
})
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenOutsideDistributedSandbox);

export const WorkstreamToolkit = Toolkit.make(
  WorkstreamListTool,
  WorkstreamGetTool,
  WorkstreamCreateTool,
  WorkstreamUpdateTool,
  WorkstreamAttachThreadTool,
  WorkstreamUpsertTaskTool,
  WorkstreamUpsertCheckTool,
  WorkstreamAddNoteTool,
  WorkstreamSpawnTrackTool,
  WorkstreamSplitTool,
);
