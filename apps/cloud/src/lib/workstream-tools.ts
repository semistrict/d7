import { defineExtension, defineTool, section, type Extension } from "@earendil-works/pi-durable";
import { lit, obj, opt, str, union } from "@earendil-works/pi-schema";
import type {
  WorkstreamCheckStatus,
  WorkstreamDetail,
  WorkstreamItemRecord,
  WorkstreamSummary,
  WorkstreamTaskStatus,
} from "./workstream-types.ts";

export interface WorkstreamToolHost {
  getWorkstreamId(): string | null;
  getThreadId(): string | null;
  getWorkstream(): Promise<WorkstreamDetail | { readonly error: string }>;
  upsertTask(input: {
    readonly id?: string;
    readonly title?: string;
    readonly body?: string;
    readonly status?: WorkstreamTaskStatus;
    readonly evidence?: string;
    readonly linkCurrentThread?: boolean;
  }): Promise<
    | { readonly item: WorkstreamItemRecord; readonly workstream: WorkstreamSummary }
    | { readonly error: string }
  >;
  upsertCheck(input: {
    readonly id?: string;
    readonly title?: string;
    readonly body?: string;
    readonly status?: WorkstreamCheckStatus;
    readonly evidence?: string;
  }): Promise<
    | { readonly item: WorkstreamItemRecord; readonly workstream: WorkstreamSummary }
    | { readonly error: string }
  >;
  addNote(input: {
    readonly title: string;
    readonly body?: string;
    readonly evidence?: string;
  }): Promise<
    | { readonly item: WorkstreamItemRecord; readonly workstream: WorkstreamSummary }
    | { readonly error: string }
  >;
  spawnTrack(input: {
    readonly title: string;
    readonly prompt: string;
    readonly branch?: string;
    readonly taskId?: string;
  }): Promise<
    | {
        readonly threadId: string;
        readonly title: string;
        readonly branch: string | null;
        readonly workstreamId: string;
      }
    | { readonly error: string }
  >;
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
  "workstream_get",
  "workstream_upsert_task",
  "workstream_upsert_check",
  "workstream_add_note",
  "workstream_spawn_track",
] as const;

/**
 * Registers native Workstream collaboration tools (`workstream_get`, `workstream_upsert_task`,
 * `workstream_upsert_check`, `workstream_add_note`, `workstream_spawn_track`) and the shared
 * team Workstream prompt section as a `pi-durable` Extension.
 */
export function createWorkstreamToolsExtension(host: WorkstreamToolHost): Extension {
  const getTool = defineTool({
    name: "workstream_get",
    description:
      "Read the current Workstream's Goal, Brief, Tasks, Validation Contract checks, Notes, and active sibling Tracks.",
    replay: "safe",
    parameters: obj({}),
    async execute() {
      const res = await host.getWorkstream();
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

  const upsertTaskTool = defineTool({
    name: "workstream_upsert_task",
    description:
      "Create a new task or update an existing task (provide `id` to update) in the shared Workstream plan.",
    replay: "unsafe",
    parameters: obj({
      id: opt(str({ description: "Existing task item ID to update. Omit to create a new task." })),
      title: opt(str({ description: "Short task title (required when creating a new task)." })),
      body: opt(str({ description: "Detailed task description, scope, or acceptance criteria." })),
      status: opt(
        union([lit("todo"), lit("in_progress"), lit("review"), lit("done")], {
          description: "Task status: todo, in_progress, review, or done.",
        }),
      ),
      evidence: opt(
        str({ description: "Optional verification notes, commit SHA, or command output." }),
      ),
      linkCurrentThread: opt(
        union([lit(true), lit(false)], {
          description: "Link this task to your current track threadId.",
        }),
      ),
    }),
    async execute(args) {
      const res = await host.upsertTask({
        ...(args.id !== undefined ? { id: args.id } : {}),
        ...(args.title !== undefined ? { title: args.title } : {}),
        ...(args.body !== undefined ? { body: args.body } : {}),
        ...(args.status !== undefined ? { status: args.status } : {}),
        ...(args.evidence !== undefined ? { evidence: args.evidence } : {}),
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
        output: [
          {
            type: "text",
            text: JSON.stringify(res.item, null, 2),
          },
        ],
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
      id: opt(
        str({ description: "Existing check item ID to update. Omit to create a new check." }),
      ),
      title: opt(str({ description: "Short check title (required when creating a new check)." })),
      body: opt(str({ description: "How to verify this check or expected invariant." })),
      status: opt(
        union([lit("pending"), lit("passing"), lit("failing")], {
          description: "Check status: pending, passing, or failing.",
        }),
      ),
      evidence: opt(
        str({
          description: "Concrete verification evidence (test output, build exit code, logs).",
        }),
      ),
    }),
    async execute(args) {
      const res = await host.upsertCheck({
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
        output: [
          {
            type: "text",
            text: JSON.stringify(res.item, null, 2),
          },
        ],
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
      "Post a finding, architectural decision, blocker, or handoff note to the shared Workstream so teammates and sibling tracks see it immediately.",
    replay: "unsafe",
    parameters: obj({
      title: str({ description: "Concise headline for the note or decision." }),
      body: opt(str({ description: "Detailed context, rationale, or findings." })),
      evidence: opt(str({ description: "Optional links, file paths, or command output." })),
    }),
    async execute(args) {
      const res = await host.addNote({
        title: args.title,
        ...(args.body !== undefined ? { body: args.body } : {}),
        ...(args.evidence !== undefined ? { evidence: args.evidence } : {}),
      });
      if (isErrorResult(res)) {
        return {
          output: [{ type: "text", text: `Failed to add note: ${res.error}` }],
          isError: true,
        };
      }
      return {
        output: [
          {
            type: "text",
            text: JSON.stringify(res.item, null, 2),
          },
        ],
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
      "Spawn a parallel sibling worker track inside this same Workstream to tackle an independent task concurrently.",
    replay: "unsafe",
    parameters: obj({
      title: str({ description: "Short descriptive title for the new worker track." }),
      prompt: str({
        description:
          "Clear, self-contained instructions for the worker track including scope, deliverables, and validation expectations.",
      }),
      branch: opt(str({ description: "Optional target git branch name for the new track." })),
      taskId: opt(
        str({ description: "Optional Workstream task ID to link with the spawned track." }),
      ),
    }),
    async execute(args) {
      const res = await host.spawnTrack({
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
        output: [
          {
            type: "text",
            text: JSON.stringify(res, null, 2),
          },
        ],
        details: res,
      };
    },
  });

  const workstreamSection = section("workstream", () => {
    const workstreamId = host.getWorkstreamId();
    if (!workstreamId) return "";
    const threadId = host.getThreadId();
    return [
      "You are a parallel track running inside a shared team Workstream in Dockyard 7.",
      `Workstream ID: ${workstreamId}`,
      ...(threadId ? [`Your track thread ID: ${threadId}`] : []),
      "Coordinate with teammates and sibling tracks using the native Workstream tools:",
      "- `workstream_get`: read the shared Goal, Brief, Tasks, Validation Contract checks, Notes, and active Tracks.",
      "- `workstream_upsert_task`: create or update tasks (`todo`, `in_progress`, `review`, `done`).",
      "- `workstream_upsert_check`: record or update Validation Contract checks (`pending`, `passing`, `failing`) with concrete evidence.",
      "- `workstream_add_note`: share decisions, discoveries, blockers, or handoffs with the team.",
      "- `workstream_spawn_track`: launch a parallel sibling worker track for independent work inside this Workstream.",
    ].join("\n");
  });

  return defineExtension({
    name: "dockyard.workstream",
    tools: [getTool, upsertTaskTool, upsertCheckTool, addNoteTool, spawnTrackTool],
    sections: [workstreamSection],
  });
}
