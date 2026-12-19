import { defineExtension, defineTool, section, type Extension } from "@earendil-works/pi-durable";
import { arr, bool, lit, nullable, obj, opt, str, union } from "@earendil-works/pi-schema";
import type {
  SplitWorkstreamResult,
  WorkstreamCheckStatus,
  WorkstreamDetail,
  WorkstreamInitialItemInput,
  WorkstreamItemRecord,
  WorkstreamSplitSpec,
  WorkstreamStatus,
  WorkstreamSummary,
  WorkstreamTaskStatus,
  WorkstreamTemplate,
} from "./workstream-types.ts";

export interface WorkstreamToolHost {
  getWorkstreamId(): string | null;
  getThreadId(): string | null;
  listWorkstreams(input?: { readonly status?: WorkstreamStatus }): Promise<
    | {
        readonly currentWorkstreamId: string | null;
        readonly workstreams: ReadonlyArray<WorkstreamSummary>;
      }
    | { readonly error: string }
  >;
  getWorkstream(input?: {
    readonly workstreamId?: string;
  }): Promise<WorkstreamDetail | { readonly error: string }>;
  createWorkstream(input: {
    readonly title: string;
    readonly goal?: string;
    readonly brief?: string;
    readonly template?: WorkstreamTemplate;
    readonly defaultBranch?: string | null;
    readonly projectId?: string | null;
    readonly initialTasks?: ReadonlyArray<string | WorkstreamInitialItemInput>;
    readonly initialChecks?: ReadonlyArray<string | WorkstreamInitialItemInput>;
    readonly attachCurrentThread?: boolean;
  }): Promise<
    | {
        readonly workstream: WorkstreamSummary;
        readonly detail: WorkstreamDetail;
        readonly attachedThreadId: string | null;
      }
    | { readonly error: string }
  >;
  updateWorkstream(input: {
    readonly workstreamId?: string;
    readonly title?: string;
    readonly goal?: string;
    readonly brief?: string;
    readonly status?: WorkstreamStatus;
    readonly template?: WorkstreamTemplate;
    readonly defaultBranch?: string | null;
    readonly projectId?: string | null;
    readonly deleteItemIds?: ReadonlyArray<string>;
  }): Promise<
    | { readonly workstream: WorkstreamSummary; readonly deletedItemIds: ReadonlyArray<string> }
    | { readonly error: string }
  >;
  attachThread(input: {
    readonly workstreamId: string | null;
    readonly threadId?: string | null;
  }): Promise<
    | {
        readonly threadId: string;
        readonly workstreamId: string | null;
        readonly previousWorkstreamId: string | null;
        readonly workstream: WorkstreamSummary | null;
      }
    | { readonly error: string }
  >;
  upsertTask(input: {
    readonly workstreamId?: string;
    readonly id?: string;
    readonly title?: string;
    readonly body?: string;
    readonly status?: WorkstreamTaskStatus;
    readonly evidence?: string | null;
    readonly threadId?: string | null;
    readonly linkCurrentThread?: boolean;
  }): Promise<
    | { readonly item: WorkstreamItemRecord; readonly workstream: WorkstreamSummary }
    | { readonly error: string }
  >;
  upsertCheck(input: {
    readonly workstreamId?: string;
    readonly id?: string;
    readonly title?: string;
    readonly body?: string;
    readonly status?: WorkstreamCheckStatus;
    readonly evidence?: string | null;
  }): Promise<
    | { readonly item: WorkstreamItemRecord; readonly workstream: WorkstreamSummary }
    | { readonly error: string }
  >;
  addNote(input: {
    readonly workstreamId?: string;
    readonly id?: string;
    readonly title?: string;
    readonly body?: string;
    readonly evidence?: string | null;
  }): Promise<
    | { readonly item: WorkstreamItemRecord; readonly workstream: WorkstreamSummary }
    | { readonly error: string }
  >;
  spawnTrack(input: {
    readonly workstreamId?: string;
    readonly title: string;
    readonly prompt: string;
    readonly branch?: string | null;
    readonly taskId?: string | null;
  }): Promise<
    | {
        readonly threadId: string;
        readonly title: string;
        readonly branch: string | null;
        readonly workstreamId: string;
      }
    | { readonly error: string }
  >;
  splitWorkstream(input: {
    readonly sourceWorkstreamId?: string;
    readonly splits: ReadonlyArray<WorkstreamSplitSpec>;
    readonly sourcePatch?: {
      readonly title?: string;
      readonly goal?: string;
      readonly brief?: string;
      readonly status?: WorkstreamStatus;
    };
    readonly note?: string;
  }): Promise<SplitWorkstreamResult | { readonly error: string }>;
}

function isErrorResult(value: unknown): value is { readonly error: string } {
  return (
    Boolean(value) &&
    typeof value === "object" &&
    "error" in (value as Record<string, unknown>) &&
    typeof (value as { error: unknown }).error === "string"
  );
}

export const WORKSTREAM_TOOL_NAMES = [
  "workstream_list",
  "workstream_get",
  "workstream_create",
  "workstream_update",
  "workstream_attach_thread",
  "workstream_upsert_task",
  "workstream_upsert_check",
  "workstream_add_note",
  "workstream_spawn_track",
  "workstream_split",
] as const;

const workstreamStatusSchema = union(
  [lit("active"), lit("paused"), lit("completed"), lit("archived")],
  { description: "Workstream status: active, paused, completed, or archived." },
);

const workstreamTemplateSchema = union(
  [lit("feature"), lit("migration"), lit("bug_sweep"), lit("research"), lit("custom")],
  { description: "Workstream template: feature, migration, bug_sweep, research, or custom." },
);

const taskStatusSchema = union([lit("todo"), lit("in_progress"), lit("review"), lit("done")], {
  description: "Task status: todo, in_progress, review, or done.",
});

const checkStatusSchema = union([lit("pending"), lit("passing"), lit("failing")], {
  description: "Check status: pending, passing, or failing.",
});

const initialTaskItemSchema = union([
  str(),
  obj({
    title: str({ description: "Task title." }),
    body: opt(str({ description: "Optional task details or acceptance criteria." })),
    status: opt(taskStatusSchema),
  }),
]);

const initialCheckItemSchema = union([
  str(),
  obj({
    title: str({ description: "Validation check title." }),
    body: opt(str({ description: "Optional verification instructions or invariant." })),
  }),
]);

const splitSpecSchema = obj({
  title: str({ description: "Title for the newly split Workstream." }),
  goal: opt(str({ description: "Goal for the newly split Workstream." })),
  brief: opt(str({ description: "Markdown brief for the newly split Workstream." })),
  template: opt(workstreamTemplateSchema),
  defaultBranch: opt(
    nullable(
      str({
        description:
          "Default git branch for the new Workstream. Omit to inherit from source; pass null to clear.",
      }),
    ),
  ),
  projectId: opt(
    nullable(
      str({
        description:
          "Project ID for the new Workstream. Omit to inherit from source; pass null to clear.",
      }),
    ),
  ),
  itemIds: opt(
    arr(str(), {
      description:
        "Source Workstream item IDs (tasks, checks, notes) to move (or copy when keepInSource is true) into this split.",
    }),
  ),
  threadIds: opt(
    arr(str(), {
      description:
        "Authorized thread IDs to move into this split Workstream (unauthorized or nonexistent threads are returned in skippedThreadIds).",
    }),
  ),
  initialTasks: opt(
    arr(initialTaskItemSchema, {
      description: "Additional new tasks to create in this split Workstream.",
    }),
  ),
  initialChecks: opt(
    arr(initialCheckItemSchema, {
      description: "Additional new Validation Contract checks to create in this split Workstream.",
    }),
  ),
  keepInSource: opt(
    bool({
      description:
        "When true, copies matching itemIds into this split instead of removing them from the source Workstream.",
    }),
  ),
});

/**
 * Registers all 10 native Workstream tools and the shared Dockyard Workstream prompt section
 * as a `pi-durable` Extension for every thread (both standalone and attached tracks).
 */
export function createWorkstreamToolsExtension(host: WorkstreamToolHost): Extension {
  const listTool = defineTool({
    name: "workstream_list",
    description:
      "List Workstreams in this organization (along with the current thread's attached Workstream ID, if any).",
    replay: "safe",
    parameters: obj({
      status: opt(workstreamStatusSchema),
    }),
    async execute(args) {
      const res = await host.listWorkstreams(
        args.status !== undefined ? { status: args.status } : {},
      );
      if (isErrorResult(res)) {
        return {
          output: [{ type: "text", text: `Failed to list workstreams: ${res.error}` }],
          isError: true,
        };
      }
      return {
        output: [{ type: "text", text: JSON.stringify(res, null, 2) }],
        details: {
          currentWorkstreamId: res.currentWorkstreamId,
          count: res.workstreams.length,
        },
      };
    },
  });

  const getTool = defineTool({
    name: "workstream_get",
    description:
      "Read a Workstream's Goal, Brief, Tasks, Validation Contract checks, Notes, and active Tracks (defaults to the current thread's Workstream).",
    replay: "safe",
    parameters: obj({
      workstreamId: opt(
        str({
          description:
            "Optional Workstream ID to inspect. Defaults to the current thread's attached Workstream.",
        }),
      ),
    }),
    async execute(args) {
      const res = await host.getWorkstream(
        args.workstreamId !== undefined ? { workstreamId: args.workstreamId } : {},
      );
      if (isErrorResult(res)) {
        return {
          output: [{ type: "text", text: `Workstream error: ${res.error}` }],
          isError: true,
        };
      }
      return {
        output: [{ type: "text", text: JSON.stringify(res, null, 2) }],
        details: {
          workstreamId: res.workstream.id,
          itemCount: res.items.length,
          trackCount: res.tracks.length,
        },
      };
    },
  });

  const createTool = defineTool({
    name: "workstream_create",
    description:
      "Create a new Workstream and (by default) convert/attach the current thread into it, inheriting the thread's project and branch when omitted.",
    replay: "unsafe",
    parameters: obj({
      title: str({ description: "Short, descriptive title for the new Workstream." }),
      goal: opt(str({ description: "High-level outcome or objective for the Workstream." })),
      brief: opt(str({ description: "Detailed markdown brief, scope, or architecture notes." })),
      template: opt(workstreamTemplateSchema),
      defaultBranch: opt(
        nullable(
          str({
            description:
              "Default git branch for tracks. Omit to inherit the current thread's branch when attaching.",
          }),
        ),
      ),
      projectId: opt(
        nullable(
          str({
            description:
              "Project ID for the Workstream. Omit to inherit the current thread's project when attaching.",
          }),
        ),
      ),
      initialTasks: opt(
        arr(initialTaskItemSchema, {
          description: "Optional initial tasks (title strings or { title, body?, status? }).",
        }),
      ),
      initialChecks: opt(
        arr(initialCheckItemSchema, {
          description:
            "Optional initial Validation Contract checks (title strings or { title, body? }).",
        }),
      ),
      attachCurrentThread: opt(
        bool({
          description: "Attach the current thread to the newly created Workstream (default: true).",
        }),
      ),
    }),
    async execute(args) {
      const res = await host.createWorkstream({
        title: args.title,
        ...(args.goal !== undefined ? { goal: args.goal } : {}),
        ...(args.brief !== undefined ? { brief: args.brief } : {}),
        ...(args.template !== undefined ? { template: args.template } : {}),
        ...(args.defaultBranch !== undefined ? { defaultBranch: args.defaultBranch } : {}),
        ...(args.projectId !== undefined ? { projectId: args.projectId } : {}),
        ...(args.initialTasks !== undefined ? { initialTasks: args.initialTasks } : {}),
        ...(args.initialChecks !== undefined ? { initialChecks: args.initialChecks } : {}),
        ...(args.attachCurrentThread !== undefined
          ? { attachCurrentThread: args.attachCurrentThread }
          : {}),
      });
      if (isErrorResult(res)) {
        return {
          output: [{ type: "text", text: `Failed to create workstream: ${res.error}` }],
          isError: true,
        };
      }
      return {
        output: [{ type: "text", text: JSON.stringify(res, null, 2) }],
        details: {
          workstreamId: res.workstream.id,
          attachedThreadId: res.attachedThreadId,
          itemCount: res.detail.items.length,
        },
      };
    },
  });

  const updateTool = defineTool({
    name: "workstream_update",
    description:
      "Modify any metadata field of a Workstream (title, goal, brief, status, template, defaultBranch, projectId) and/or delete items by ID.",
    replay: "unsafe",
    parameters: obj({
      workstreamId: opt(
        str({
          description:
            "Optional target Workstream ID. Defaults to the current thread's attached Workstream.",
        }),
      ),
      title: opt(str({ description: "Updated Workstream title." })),
      goal: opt(str({ description: "Updated high-level goal." })),
      brief: opt(str({ description: "Updated markdown brief." })),
      status: opt(workstreamStatusSchema),
      template: opt(workstreamTemplateSchema),
      defaultBranch: opt(
        nullable(str({ description: "Updated default git branch (pass null to clear)." })),
      ),
      projectId: opt(nullable(str({ description: "Updated project ID (pass null to clear)." }))),
      deleteItemIds: opt(
        arr(str(), {
          description: "Optional list of item IDs (tasks, checks, or notes) to delete.",
        }),
      ),
    }),
    async execute(args) {
      const res = await host.updateWorkstream({
        ...(args.workstreamId !== undefined ? { workstreamId: args.workstreamId } : {}),
        ...(args.title !== undefined ? { title: args.title } : {}),
        ...(args.goal !== undefined ? { goal: args.goal } : {}),
        ...(args.brief !== undefined ? { brief: args.brief } : {}),
        ...(args.status !== undefined ? { status: args.status } : {}),
        ...(args.template !== undefined ? { template: args.template } : {}),
        ...(args.defaultBranch !== undefined ? { defaultBranch: args.defaultBranch } : {}),
        ...(args.projectId !== undefined ? { projectId: args.projectId } : {}),
        ...(args.deleteItemIds !== undefined ? { deleteItemIds: args.deleteItemIds } : {}),
      });
      if (isErrorResult(res)) {
        return {
          output: [{ type: "text", text: `Failed to update workstream: ${res.error}` }],
          isError: true,
        };
      }
      return {
        output: [{ type: "text", text: JSON.stringify(res, null, 2) }],
        details: {
          workstreamId: res.workstream.id,
          deletedCount: res.deletedItemIds.length,
        },
      };
    },
  });

  const attachThreadTool = defineTool({
    name: "workstream_attach_thread",
    description:
      "Attach, move, or detach the current thread (or another authorized thread) to/from a Workstream. Pass `workstreamId: null` to detach.",
    replay: "unsafe",
    parameters: obj({
      workstreamId: nullable(
        str({
          description:
            "Target Workstream ID to attach to, or null to detach the thread from its Workstream.",
        }),
      ),
      threadId: opt(
        nullable(
          str({
            description:
              "Optional thread ID to attach/move/detach. Defaults to the current thread.",
          }),
        ),
      ),
    }),
    async execute(args) {
      const res = await host.attachThread({
        workstreamId: args.workstreamId,
        ...(args.threadId !== undefined ? { threadId: args.threadId } : {}),
      });
      if (isErrorResult(res)) {
        return {
          output: [{ type: "text", text: `Failed to attach/detach thread: ${res.error}` }],
          isError: true,
        };
      }
      return {
        output: [{ type: "text", text: JSON.stringify(res, null, 2) }],
        details: {
          threadId: res.threadId,
          workstreamId: res.workstreamId,
          previousWorkstreamId: res.previousWorkstreamId,
        },
      };
    },
  });

  const upsertTaskTool = defineTool({
    name: "workstream_upsert_task",
    description:
      "Create a new task or update an existing task (provide `id` to update) in a Workstream plan.",
    replay: "unsafe",
    parameters: obj({
      workstreamId: opt(
        str({
          description:
            "Optional target Workstream ID. Defaults to the current thread's attached Workstream.",
        }),
      ),
      id: opt(str({ description: "Existing task item ID to update. Omit to create a new task." })),
      title: opt(str({ description: "Short task title (required when creating a new task)." })),
      body: opt(str({ description: "Detailed task description, scope, or acceptance criteria." })),
      status: opt(taskStatusSchema),
      evidence: opt(
        nullable(
          str({
            description:
              "Optional verification notes, commit SHA, or command output (pass null to clear).",
          }),
        ),
      ),
      threadId: opt(
        nullable(
          str({
            description: "Optional thread ID to link to this task (pass null to unlink).",
          }),
        ),
      ),
      linkCurrentThread: opt(
        bool({
          description: "Link this task to your current track threadId.",
        }),
      ),
    }),
    async execute(args) {
      const res = await host.upsertTask({
        ...(args.workstreamId !== undefined ? { workstreamId: args.workstreamId } : {}),
        ...(args.id !== undefined ? { id: args.id } : {}),
        ...(args.title !== undefined ? { title: args.title } : {}),
        ...(args.body !== undefined ? { body: args.body } : {}),
        ...(args.status !== undefined ? { status: args.status } : {}),
        ...(args.evidence !== undefined ? { evidence: args.evidence } : {}),
        ...(args.threadId !== undefined ? { threadId: args.threadId } : {}),
        ...(args.linkCurrentThread !== undefined
          ? { linkCurrentThread: args.linkCurrentThread }
          : {}),
      });
      if (isErrorResult(res)) {
        return {
          output: [{ type: "text", text: `Failed to upsert task: ${res.error}` }],
          isError: true,
        };
      }
      return {
        output: [{ type: "text", text: JSON.stringify(res.item, null, 2) }],
        details: {
          itemId: res.item.id,
          status: res.item.status,
          taskCounts: res.workstream.taskCounts,
        },
      };
    },
  });

  const upsertCheckTool = defineTool({
    name: "workstream_upsert_check",
    description:
      "Create or update a Validation Contract check (`pending`, `passing`, or `failing`) with concrete verification evidence.",
    replay: "unsafe",
    parameters: obj({
      workstreamId: opt(
        str({
          description:
            "Optional target Workstream ID. Defaults to the current thread's attached Workstream.",
        }),
      ),
      id: opt(
        str({ description: "Existing check item ID to update. Omit to create a new check." }),
      ),
      title: opt(str({ description: "Short check title (required when creating a new check)." })),
      body: opt(str({ description: "How to verify this check or expected invariant." })),
      status: opt(checkStatusSchema),
      evidence: opt(
        nullable(
          str({
            description:
              "Concrete verification evidence (test output, build exit code, logs; pass null to clear).",
          }),
        ),
      ),
    }),
    async execute(args) {
      const res = await host.upsertCheck({
        ...(args.workstreamId !== undefined ? { workstreamId: args.workstreamId } : {}),
        ...(args.id !== undefined ? { id: args.id } : {}),
        ...(args.title !== undefined ? { title: args.title } : {}),
        ...(args.body !== undefined ? { body: args.body } : {}),
        ...(args.status !== undefined ? { status: args.status } : {}),
        ...(args.evidence !== undefined ? { evidence: args.evidence } : {}),
      });
      if (isErrorResult(res)) {
        return {
          output: [{ type: "text", text: `Failed to upsert check: ${res.error}` }],
          isError: true,
        };
      }
      return {
        output: [{ type: "text", text: JSON.stringify(res.item, null, 2) }],
        details: {
          itemId: res.item.id,
          status: res.item.status,
          checkCounts: res.workstream.checkCounts,
        },
      };
    },
  });

  const addNoteTool = defineTool({
    name: "workstream_add_note",
    description:
      "Post a new finding, decision, blocker, or handoff note to a Workstream, or update an existing note by passing its `id`.",
    replay: "unsafe",
    parameters: obj({
      workstreamId: opt(
        str({
          description:
            "Optional target Workstream ID. Defaults to the current thread's attached Workstream.",
        }),
      ),
      id: opt(str({ description: "Existing note item ID to update. Omit to create a new note." })),
      title: opt(
        str({
          description: "Concise headline for the note or decision (required when creating).",
        }),
      ),
      body: opt(str({ description: "Detailed context, rationale, or findings." })),
      evidence: opt(
        nullable(
          str({
            description: "Optional links, file paths, or command output (pass null to clear).",
          }),
        ),
      ),
    }),
    async execute(args) {
      const res = await host.addNote({
        ...(args.workstreamId !== undefined ? { workstreamId: args.workstreamId } : {}),
        ...(args.id !== undefined ? { id: args.id } : {}),
        ...(args.title !== undefined ? { title: args.title } : {}),
        ...(args.body !== undefined ? { body: args.body } : {}),
        ...(args.evidence !== undefined ? { evidence: args.evidence } : {}),
      });
      if (isErrorResult(res)) {
        return {
          output: [{ type: "text", text: `Failed to save note: ${res.error}` }],
          isError: true,
        };
      }
      return {
        output: [{ type: "text", text: JSON.stringify(res.item, null, 2) }],
        details: {
          itemId: res.item.id,
          noteCount: res.workstream.noteCount,
        },
      };
    },
  });

  const spawnTrackTool = defineTool({
    name: "workstream_spawn_track",
    description:
      "Spawn a parallel sibling worker track inside a Workstream to tackle an independent task concurrently.",
    replay: "unsafe",
    parameters: obj({
      workstreamId: opt(
        str({
          description:
            "Optional target Workstream ID. Defaults to the current thread's attached Workstream.",
        }),
      ),
      title: str({ description: "Short descriptive title for the new worker track." }),
      prompt: str({
        description:
          "Clear, self-contained instructions for the worker track including scope, deliverables, and validation expectations.",
      }),
      branch: opt(
        nullable(str({ description: "Optional target git branch name for the new track." })),
      ),
      taskId: opt(
        nullable(
          str({ description: "Optional Workstream task ID to link with the spawned track." }),
        ),
      ),
    }),
    async execute(args) {
      const res = await host.spawnTrack({
        ...(args.workstreamId !== undefined ? { workstreamId: args.workstreamId } : {}),
        title: args.title,
        prompt: args.prompt,
        ...(args.branch !== undefined ? { branch: args.branch } : {}),
        ...(args.taskId !== undefined ? { taskId: args.taskId } : {}),
      });
      if (isErrorResult(res)) {
        return {
          output: [{ type: "text", text: `Failed to spawn track: ${res.error}` }],
          isError: true,
        };
      }
      return {
        output: [{ type: "text", text: JSON.stringify(res, null, 2) }],
        details: res,
      };
    },
  });

  const splitTool = defineTool({
    name: "workstream_split",
    description:
      "Atomically break up an existing Workstream into 1 to 8 new Workstreams: moving or copying items, moving authorized threads, optionally updating/archiving the source, and recording cross-linked audit notes.",
    replay: "unsafe",
    parameters: obj({
      sourceWorkstreamId: opt(
        str({
          description:
            "Source Workstream ID to split. Defaults to the current thread's attached Workstream.",
        }),
      ),
      splits: arr(splitSpecSchema, {
        minItems: 1,
        maxItems: 8,
        description: "1 to 8 new Workstream definitions to split into.",
      }),
      sourcePatch: opt(
        obj(
          {
            title: opt(str({ description: "Updated title for the source Workstream." })),
            goal: opt(str({ description: "Updated goal for the source Workstream." })),
            brief: opt(str({ description: "Updated brief for the source Workstream." })),
            status: opt(workstreamStatusSchema),
          },
          {
            description:
              "Optional patch applied to the source Workstream (e.g. narrow scope or set status to archived).",
          },
        ),
      ),
      note: opt(
        str({
          description: "Optional rationale recorded in the cross-linked split audit notes.",
        }),
      ),
    }),
    async execute(args) {
      const res = await host.splitWorkstream({
        ...(args.sourceWorkstreamId !== undefined
          ? { sourceWorkstreamId: args.sourceWorkstreamId }
          : {}),
        splits: args.splits,
        ...(args.sourcePatch !== undefined ? { sourcePatch: args.sourcePatch } : {}),
        ...(args.note !== undefined ? { note: args.note } : {}),
      });
      if (isErrorResult(res)) {
        return {
          output: [{ type: "text", text: `Failed to split workstream: ${res.error}` }],
          isError: true,
        };
      }
      return {
        output: [{ type: "text", text: JSON.stringify(res, null, 2) }],
        details: {
          sourceWorkstreamId: res.source.id,
          createdCount: res.created.length,
          skippedThreadCount: res.skippedThreadIds.length,
        },
      };
    },
  });

  const workstreamSection = section("workstream", () => {
    const workstreamId = host.getWorkstreamId();
    const threadId = host.getThreadId();
    if (!workstreamId) {
      return [
        "You are running in a standalone Dockyard 7 thread (not currently attached to a Workstream).",
        ...(threadId ? [`Your thread ID: ${threadId}`] : []),
        "You have full Workstream tools available whenever the user asks to organize, coordinate, or split work:",
        "- Convert this thread into a new Workstream: call `workstream_create` (attaches this thread by default and inherits its project and branch).",
        "- Discover or attach to an existing Workstream: call `workstream_list` to browse Workstreams, `workstream_get` to inspect one, and `workstream_attach_thread` to attach, move, or detach threads.",
        "- Modify any Workstream: pass `workstreamId` to `workstream_update`, `workstream_upsert_task`, `workstream_upsert_check`, `workstream_add_note`, `workstream_spawn_track`, or `workstream_split`.",
      ].join("\n");
    }
    return [
      "You are a parallel track running inside a shared team Workstream in Dockyard 7.",
      `Workstream ID: ${workstreamId}`,
      ...(threadId ? [`Your track thread ID: ${threadId}`] : []),
      "Coordinate with teammates and sibling tracks using the native Workstream tools:",
      "- `workstream_list`: list Workstreams in this organization (optionally filter by `status`).",
      "- `workstream_get`: read a Workstream's Goal, Brief, Tasks, Validation Contract checks, Notes, and active Tracks (defaults to this Workstream, or pass `workstreamId`).",
      "- `workstream_create`: create a new Workstream (attaches this thread by default unless `attachCurrentThread: false`).",
      "- `workstream_update`: update title, goal, brief, status, template, defaultBranch, projectId, or delete items (`deleteItemIds`).",
      "- `workstream_attach_thread`: attach, move, or detach this thread (or another authorized thread) (`workstreamId: null` detaches).",
      "- `workstream_upsert_task`: create or update tasks (`todo`, `in_progress`, `review`, `done`).",
      "- `workstream_upsert_check`: record or update Validation Contract checks (`pending`, `passing`, `failing`) with concrete evidence.",
      "- `workstream_add_note`: create or update (`id`) notes, decisions, discoveries, blockers, or handoffs.",
      "- `workstream_spawn_track`: launch a parallel sibling worker track inside a Workstream.",
      "- `workstream_split`: atomically split a Workstream into 1-8 new Workstreams (moving/copying items, moving authorized threads, and optionally updating/archiving the source).",
    ].join("\n");
  });

  return defineExtension({
    name: "dockyard.workstream",
    tools: [
      listTool,
      getTool,
      createTool,
      updateTool,
      attachThreadTool,
      upsertTaskTool,
      upsertCheckTool,
      addNoteTool,
      spawnTrackTool,
      splitTool,
    ],
    sections: [workstreamSection],
  });
}
