import {
  WORKSTREAM_ITEM_MOVE_DEPENDENCY_MODES,
  WORKSTREAM_TASK_PRIORITIES,
} from "@t3tools/contracts/workstreams";

export interface RealtimeFunctionToolDefinition {
  readonly type: "function";
  readonly name: string;
  readonly description: string;
  readonly parameters: Readonly<Record<string, unknown>>;
}

const text = (description: string) => ({ type: "string", description });
const flag = (description: string) => ({ type: "boolean", description });
const count = (description: string) => ({ type: "number", description });
const list = (description: string) => ({ type: "array", items: { type: "string" }, description });
const choice = (values: ReadonlyArray<string>, description: string) => ({
  type: "string",
  enum: values,
  description,
});

const WORKSTREAM_ID = text("Workstream id.");
const ITEM_ID = text("Id of the task, check, or note.");
const THREAD_IDS = list("Thread ids. Defaults to the active thread.");
const PROJECT_REPOS = list("Repo slugs (e.g. 'owner/repo'); first is primary.");
const TASK_TAGS = list(
  "Freeform tags (e.g. 'security') or key:value tags (e.g. 'severity:high', 'pr:9').",
);
const TASK_PROJECT_REPOS = list("Associated project repo slugs (e.g. 'owner/repo').");
const COORDINATOR_MODEL_SELECTION = {
  type: "object",
  description:
    "Default provider instance, model, and options for the workstream coordinator (pass null on update to clear).",
  properties: {
    instanceId: text("Provider instance id (e.g. 'codex', 'claudeAgent')."),
    model: text("Model slug."),
    options: {
      type: "object",
      description: "Optional model traits such as reasoningEffort or serviceTier.",
      additionalProperties: { anyOf: [{ type: "string" }, { type: "boolean" }] },
    },
  },
  required: ["instanceId", "model"],
};
const RELEVANT_PATHS = list("Relevant file paths or path:line refs.");
const PRIORITY = choice(WORKSTREAM_TASK_PRIORITIES, "Task priority: urgent, high, medium, or low.");
const PRIORITY_OR_CLEAR = choice(
  [...WORKSTREAM_TASK_PRIORITIES, "none"],
  "Task priority: urgent, high, medium, low, or 'none' to clear.",
);
const TEMPLATE = choice(
  ["feature", "migration", "bug_sweep", "research", "custom"],
  "Workstream template.",
);
const PERSISTENT_AGENT_CREATE = {
  type: "object",
  description:
    "Publish this workstream to every org thread's persistent-agent roster so its coordinator acts as the domain persistent agent.",
  properties: {
    slug: text("Lowercase kebab-case handle (defaults to slugified title)."),
    description: text(
      "Domain ownership and when other threads should file tasks here (defaults to goal).",
    ),
  },
};
const PERSISTENT_AGENT_UPDATE = {
  type: ["object", "null"],
  description:
    "Publish or update this workstream's persistent-agent roster entry, or pass null to remove it from the roster.",
  properties: {
    slug: text("Lowercase kebab-case handle (defaults to slugified title)."),
    description: text(
      "Domain ownership and when other threads should file tasks here (defaults to goal).",
    ),
  },
};

const TIMING = {
  avoidWeekends: flag("Shift weekend due times to Monday morning."),
  timezone: text("IANA timezone (e.g. 'America/Los_Angeles')."),
  gateMode: choice(["none", "warn_on_failing_checks"], "Check gate before pickup."),
};
const SCHEDULE = {
  type: "object",
  description: "When a task becomes due.",
  properties: {
    triggerKind: choice(["immediate", "at_time", "after_task"], "What makes the task due."),
    scheduledAtIso: text("ISO-8601 timestamp when the task becomes due."),
    dependsOnTaskId: text("Task id this task waits on."),
    delayHours: count("Hours to wait after the dependency completes."),
    ...TIMING,
  },
};

interface WorkstreamVoiceTool {
  /** The action in the cloud's API it runs, which takes the same input. */
  readonly action: string;
  readonly reads?: true;
  /** Shown while the tool runs. */
  readonly status: string;
  readonly description: string;
  readonly properties?: Readonly<Record<string, unknown>>;
  readonly required?: ReadonlyArray<string>;
}

/** Workstream operations available in a voice session. */
const TOOLS = {
  d7_list_workstreams: {
    action: "workstreams.list",
    reads: true,
    status: "Listing workstreams…",
    description:
      "List Dockyard 7 workstreams in the active organization, optionally filtered by team slug.",
    properties: {
      teamSlug: text("Team slug filter."),
      includeThreads: flag("Also list each workstream's threads."),
    },
  },
  d7_create_workstream: {
    action: "workstreams.create",
    status: "Creating workstream…",
    description:
      "Create a shared Dockyard 7 workstream with a title and brief goal. Defaults projectRepos to the active repo; if linkCurrentThread is omitted while a thread is active, offer to link that thread.",
    properties: {
      title: text("Concise workstream title."),
      goal: text("Brief statement of what the workstream aims to accomplish."),
      template: TEMPLATE,
      teamSlug: text("Team slug to associate with the workstream."),
      teamId: text("Team id to associate with the workstream."),
      projectRepos: PROJECT_REPOS,
      coordinatorModelSelection: COORDINATOR_MODEL_SELECTION,
      persistentAgent: PERSISTENT_AGENT_CREATE,
      linkCurrentThread: flag("Link the active thread to this workstream immediately."),
    },
    required: ["title"],
  },
  d7_get_workstream: {
    action: "workstreams.get",
    reads: true,
    status: "Reading workstream…",
    description:
      "Read a Dockyard 7 workstream with its tasks, checks, skills/notes, participants, and the status, recap, and pull requests of its threads. For where it stands, d7_catch_up is shorter.",
    properties: { workstreamId: WORKSTREAM_ID },
    required: ["workstreamId"],
  },
  d7_select: {
    action: "workstreams.watch",
    status: "Watching workstream…",
    description:
      "Add or remove a workstream watch. Wake the active thread on cross-user and cross-machine workstream changes (PR opened/merged/closed/ready, plus checks/reviews once the owning thread settles; thread settled/unsettled/archived/deleted; run results, notes, tasks, checks) without sharing it. Optionally filter by threadIds and/or events. Returns the current workstream.",
    properties: {
      action: choice(["add", "remove"], "Add or remove this watch."),
      workstreamId: WORKSTREAM_ID,
      threadIds: list(
        "Optional linked thread ids in this workstream to watch. Omit for all visible threads and workstream items.",
      ),
      events: {
        type: "array",
        items: { type: "string", enum: ["pr", "lifecycle", "status", "items"] },
        description:
          "Optional event categories to wake on (pr: opened/merged/closed/ready and settled-thread checks/reviews; lifecycle; status; items). Omit for all.",
      },
    },
    required: ["workstreamId", "action"],
  },
  d7_catch_up: {
    action: "workstreams.catchUp",
    reads: true,
    status: "Catching up…",
    description:
      "Where work stands: what is done, in progress, blocked, and needs the user, and the pull requests with CI and review state. Use it for 'catch me up on' a piece of work and 'where is this at?'. Covers the active thread's Dockyard 7 workstreams, or all of the user's active ones when it has none.",
    properties: {
      workstreamId: text("Only this workstream."),
      all: flag("All of the user's active workstreams, not only the active thread's."),
    },
  },
  d7_merge_workstreams: {
    action: "workstreams.merge",
    status: "Merging workstreams…",
    description:
      "Combine duplicate Dockyard 7 workstreams: moves all threads, tasks, checks, notes, and people into one and removes the others. It cannot be undone, and everyone in any of them can then open all the threads, so confirm with the user which one stays first.",
    properties: {
      intoWorkstreamId: text("The one that stays, with its title and goal."),
      workstreamIds: list("The ones to merge into it."),
    },
    required: ["intoWorkstreamId", "workstreamIds"],
  },
  d7_update_workstream: {
    action: "workstreams.update",
    status: "Updating workstream…",
    description:
      "Update a Dockyard 7 workstream's title, goal, status, template, team, project repos, or persistentAgent roster settings (pass null to unpublish). Status 'archived' retires it and keeps its history.",
    properties: {
      workstreamId: WORKSTREAM_ID,
      title: text("New workstream title."),
      goal: text("Updated goal description."),
      status: choice(["active", "paused", "completed", "archived"], "Updated status."),
      template: TEMPLATE,
      teamSlug: text("Team slug (pass empty string to clear)."),
      teamId: text("Team id (pass empty string to clear)."),
      projectRepos: PROJECT_REPOS,
      coordinatorModelSelection: COORDINATOR_MODEL_SELECTION,
      persistentAgent: PERSISTENT_AGENT_UPDATE,
    },
    required: ["workstreamId"],
  },
  d7_delete_workstream: {
    action: "workstreams.delete",
    status: "Deleting workstream…",
    description:
      "Permanently delete a Dockyard 7 workstream with its tasks, checks, and notes, for everyone. Its threads survive. Only when the user asks for it to be deleted; otherwise archive it.",
    properties: { workstreamId: WORKSTREAM_ID },
    required: ["workstreamId"],
  },
  d7_update_workstream_participants: {
    action: "workstreams.updateParticipants",
    status: "Updating workstream people…",
    description:
      "Add or remove a Dockyard 7 workstream's people and teams. Participants can open all its threads, so add only those the user names. Look ids up with d7_list_members.",
    properties: {
      workstreamId: WORKSTREAM_ID,
      addUserIds: list("User ids to add."),
      removeUserIds: list("User ids to remove."),
      addTeamIds: list("Team ids to add."),
      removeTeamIds: list("Team ids to remove."),
    },
    required: ["workstreamId"],
  },
  d7_list_members: {
    action: "members.list",
    reads: true,
    status: "Listing members…",
    description: "List the active Dockyard 7 organization's members and teams, with their ids.",
  },
  d7_add_workstream_item: {
    action: "items.add",
    status: "Adding workstream item…",
    description:
      "Add a task, check, or workstream-scoped skill note ('note') to a Dockyard 7 workstream.",
    properties: {
      workstreamId: WORKSTREAM_ID,
      kind: choice(["task", "check", "note"], "'note' is a shared skill note."),
      title: text("Concise item title."),
      body: text("Details or skill note body."),
      status: text(
        "Initial status. Task: todo, in_progress, review, done. Check: pending, passing, failing.",
      ),
      priority: PRIORITY,
      tags: TASK_TAGS,
      projectRepos: TASK_PROJECT_REPOS,
      prompt: text("Self-contained executable prompt for a task."),
      schedule: SCHEDULE,
      relevantPaths: RELEVANT_PATHS,
    },
    required: ["workstreamId", "kind", "title"],
  },
  d7_update_workstream_item: {
    action: "items.update",
    status: "Updating workstream item…",
    description:
      "Edit a Dockyard 7 workstream's task, check, or note. To claim, complete, or pause a task use d7_task_action.",
    properties: {
      workstreamId: WORKSTREAM_ID,
      itemId: ITEM_ID,
      title: text("New title."),
      body: text("New details or note body."),
      status: text("Task: todo, in_progress, review, done. Check: pending, passing, failing."),
      priority: PRIORITY_OR_CLEAR,
      tags: TASK_TAGS,
      projectRepos: TASK_PROJECT_REPOS,
      prompt: text("New executable prompt for a task."),
      schedule: SCHEDULE,
    },
    required: ["workstreamId", "itemId"],
  },
  d7_reorder_workstream_tasks: {
    action: "tasks.reorder",
    status: "Reordering tasks…",
    description:
      "Force-order open tasks in a Dockyard 7 workstream. Pass taskIds in top-to-bottom rank order, optionally with beforeTaskId, afterTaskId, or position ('top' or 'bottom').",
    properties: {
      workstreamId: WORKSTREAM_ID,
      taskIds: list("Open task ids in desired top-to-bottom order."),
      beforeTaskId: text("Place taskIds immediately before this open task id."),
      afterTaskId: text("Place taskIds immediately after this open task id."),
      position: choice(["top", "bottom"], "Place taskIds at 'top' (default) or 'bottom'."),
    },
    required: ["workstreamId", "taskIds"],
  },
  d7_move_workstream_items: {
    action: "items.move",
    status: "Moving workstream items…",
    description:
      "Atomically move one or more tasks, checks, or notes from one Dockyard 7 workstream to another, preserving IDs, status, provenance, claims, and schedules.",
    properties: {
      sourceWorkstreamId: text("Workstream id moving items out of."),
      destinationWorkstreamId: text("Workstream id moving items into."),
      itemIds: list("Item ids (tasks, checks, or notes) to move."),
      onDependencyConflict: choice(
        WORKSTREAM_ITEM_MOVE_DEPENDENCY_MODES,
        "How to handle cross-workstream dependsOnTaskId links: 'reject' (default) or 'clear'.",
      ),
    },
    required: ["sourceWorkstreamId", "destinationWorkstreamId", "itemIds"],
  },
  d7_delete_workstream_item: {
    action: "items.delete",
    status: "Deleting workstream item…",
    description:
      "Delete a task, check, or note from a Dockyard 7 workstream, or dismiss a suggested task.",
    properties: { workstreamId: WORKSTREAM_ID, itemId: ITEM_ID },
    required: ["workstreamId", "itemId"],
  },
  d7_link_workstream_thread: {
    action: "threads.link",
    status: "Linking threads to workstream…",
    description:
      "Link threads to a Dockyard 7 workstream, which shares them with all its participants.",
    properties: {
      workstreamId: WORKSTREAM_ID,
      threadIds: THREAD_IDS,
      move: flag("Also unlink them from every other workstream."),
    },
    required: ["workstreamId"],
  },
  d7_unlink_workstream_thread: {
    action: "threads.unlink",
    status: "Unlinking threads from workstream…",
    description: "Take threads out of a Dockyard 7 workstream.",
    properties: { workstreamId: WORKSTREAM_ID, threadIds: THREAD_IDS },
    required: ["workstreamId"],
  },
  d7_suggest_task: {
    action: "tasks.suggest",
    status: "Suggesting task…",
    description:
      'Suggest a follow-up task or bug discovered outside the current job into a specific workstream. Inspect existing workstreams with d7_list_workstreams first to pick one that fits the associated project; if none exists, create a project-specific workstream with d7_create_workstream (setting projectRepos; never a generic "Team Backlog"). Auto-files after a 6-second countdown (unless dismissed or started now), stamped with provenance so any teammate can pick it up.',
    properties: {
      title: text("Concise task title."),
      summary: text("Context and why this matters."),
      prompt: text("Self-contained instructions for whoever begins this task."),
      priority: PRIORITY,
      tags: TASK_TAGS,
      projectRepos: TASK_PROJECT_REPOS,
      workstreamId: text(
        "Target workstream id. Inspect existing workstreams with d7_list_workstreams first, or create a project-specific one with d7_create_workstream.",
      ),
      relevantPaths: RELEVANT_PATHS,
      autoFileAfterMs: count(
        "Countdown before auto-filing, up to 60000 (default 6000; 0 files immediately).",
      ),
      schedule: SCHEDULE,
    },
    required: ["workstreamId", "title", "prompt"],
  },
  d7_schedule_rollout: {
    action: "tasks.rollout",
    status: "Scheduling rollout…",
    description:
      "Schedule a multi-stage team rollout (e.g. 10% -> 50% -> 100% over several days) inside a Dockyard 7 workstream so any teammate can pick up each stage when due.",
    properties: {
      workstreamId: WORKSTREAM_ID,
      stages: {
        type: "array",
        description: "Ordered rollout stages (1-10).",
        items: {
          type: "object",
          properties: {
            title: text("Stage title (e.g. 'Roll out to 10%')."),
            prompt: text("Self-contained instructions for executing this stage."),
            summary: text("Short summary."),
            priority: PRIORITY,
            tags: TASK_TAGS,
            projectRepos: TASK_PROJECT_REPOS,
            scheduledAtIso: text("ISO-8601 timestamp when this stage becomes due."),
            delayHoursAfterPrevious: count(
              "Hours after the previous stage completes before this stage becomes due (stage 2+).",
            ),
            ...TIMING,
          },
          required: ["title", "prompt"],
        },
      },
      relevantPaths: RELEVANT_PATHS,
    },
    required: ["workstreamId", "stages"],
  },
  d7_list_tasks: {
    action: "tasks.list",
    reads: true,
    status: "Listing team tasks…",
    description:
      "List active, scheduled, and ready-to-pick-up Dockyard 7 tasks across the organization or within a specific workstream.",
    properties: {
      workstreamId: text("Workstream id filter."),
      status: choice(
        [
          "ready",
          "scheduled",
          "claimed",
          "todo",
          "in_progress",
          "review",
          "done",
          "all",
          "suggested",
        ],
        "Task status filter. 'suggested': the user's suggestions that are not filed yet.",
      ),
      priority: choice(
        [...WORKSTREAM_TASK_PRIORITIES, "none"],
        "Task priority filter ('none' for unprioritized tasks).",
      ),
      tags: list(
        "Filter by tags: freeform ('security'), key:value ('severity:high'), or key wildcard ('pr:*').",
      ),
      projectRepo: text("Filter by associated project repo slug (e.g. 'owner/repo') or 'none'."),
      search: text("Search text matching task title, body, prompt, tags, projects, or assignee."),
    },
  },
  d7_task_action: {
    action: "tasks.act",
    status: "Updating task…",
    description:
      "Act on a Dockyard 7 workstream task: claim it for the active thread, release, complete, or snooze it, or pause and resume its schedule. For a suggested task that is counting down: hold, unhold, or file it now.",
    properties: {
      workstreamId: WORKSTREAM_ID,
      itemId: ITEM_ID,
      action: choice(
        ["claim", "release", "complete", "snooze", "pause", "resume", "hold", "unhold", "file"],
        "What to do.",
      ),
      takeOver: flag("claim only: take it from whoever holds it, if the user asks."),
      outcomeSummary: text("complete only: what came of it."),
      untilIso: text("snooze only: ISO-8601 timestamp."),
    },
    required: ["workstreamId", "itemId", "action"],
  },
} satisfies Readonly<Record<string, WorkstreamVoiceTool>>;

export type VoiceWorkstreamToolName = keyof typeof TOOLS;

const ENTRIES = Object.entries<WorkstreamVoiceTool>(TOOLS);

export const voiceWorkstreamTool = (name: string): WorkstreamVoiceTool | undefined =>
  Object.hasOwn(TOOLS, name) ? TOOLS[name as VoiceWorkstreamToolName] : undefined;

export const WORKSTREAM_VOICE_TOOLS: ReadonlyArray<RealtimeFunctionToolDefinition> = ENTRIES.map(
  ([name, { description, properties, required }]) => ({
    type: "function",
    name,
    description,
    parameters: {
      type: "object",
      properties: properties ?? {},
      ...(required === undefined ? {} : { required }),
    },
  }),
);

export const WORKSTREAM_TOOL_STATUS_LABELS: Readonly<Record<string, string>> = Object.fromEntries(
  ENTRIES.map(([name, { status }]) => [name, status]),
);

/** The same labels under the names a mini-orb calls the tools by. */
export const ORB_WORKSTREAM_TOOL_STATUS_LABELS: Readonly<Record<string, string>> =
  Object.fromEntries(ENTRIES.map(([name, { status }]) => [`orb_${name}`, status]));
