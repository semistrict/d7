import type { DockyardThreadTool } from "@t3tools/contracts/dockyardProtocol";
import type { orgStub } from "../env.ts";
import type { Watcher } from "./workstreamWatches.ts";

interface ThreadTool extends DockyardThreadTool {
  execute: (
    org: ReturnType<typeof orgStub>,
    caller: Watcher,
    args: Readonly<Record<string, unknown>>,
  ) => Promise<Response>;
}

const watch = (watching: boolean): ThreadTool => ({
  name: watching ? "d7_watch_workstream" : "d7_unwatch_workstream",
  description: watching
    ? "Wake this thread for workstream notes, tasks, checks, membership, PR changes, blockers and results across projects. Does not share this thread. Act on the returned snapshot now, then end your turn. Shared launches already notify you of their results. Stop with d7_unwatch_workstream."
    : "Stop this thread's workstream watch, including pending launch follow-ups. Leaves links and other watchers alone.",
  annotations: { idempotentHint: true, destructiveHint: false },
  inputSchema: {
    type: "object",
    properties: { workstreamId: { type: "string", minLength: 1 } },
    required: ["workstreamId"],
    additionalProperties: false,
  },
  async execute(org, caller, args) {
    const id = typeof args.workstreamId === "string" ? args.workstreamId.trim() : "";
    if (!id || Object.keys(args).length !== 1)
      return Response.json({ error: "Pass only workstreamId." }, { status: 400 });
    const result = await org.setWorkstreamWatch(id, caller, watching);
    return result
      ? Response.json(result)
      : Response.json({ error: "Active workstream not found." }, { status: 404 });
  },
});

const coordinator: ThreadTool = {
  name: "d7_set_workstream_coordinator",
  description:
    "Assign this thread as the workstream's active coordinator (atomically replacing any previous coordinator and starting its workstream watch), or step down with active: false.",
  annotations: { idempotentHint: true, destructiveHint: false },
  inputSchema: {
    type: "object",
    properties: {
      workstreamId: { type: "string", minLength: 1 },
      active: {
        type: "boolean",
        description: "True to assume the coordinator role; false to stop.",
      },
    },
    required: ["workstreamId", "active"],
    additionalProperties: false,
  },
  async execute(org, caller, args) {
    const id = typeof args.workstreamId === "string" ? args.workstreamId.trim() : "";
    const active = args.active;
    if (!id || typeof active !== "boolean" || Object.keys(args).length !== 2) {
      return Response.json({ error: "Pass workstreamId and boolean active." }, { status: 400 });
    }
    const viewer = { userId: caller.owner, userLogin: caller.login, canWrite: true };
    const result = await org.setWorkstreamCoordinator(
      id,
      active
        ? {
            threadId: caller.watcher,
            ownerUserId: caller.owner,
            ownerDisplayName: caller.login || caller.owner,
            ownerAvatarUrl: null,
            ownerLogin: caller.login,
            machineId: caller.machine,
          }
        : null,
      viewer,
      caller,
    );
    return result
      ? Response.json({
          workstreamId: id,
          coordinator: result.workstream.coordinator ?? null,
          previousThreadId: result.previousThreadId,
          handoff: result.handoff ?? null,
        })
      : Response.json({ error: "Active workstream not found." }, { status: 404 });
  },
};

const eventsTool: ThreadTool = {
  name: "d7_list_workstream_events",
  description:
    "Query the unified event log for a workstream (tasks, checks, notes, thread updates, PR changes, membership, and coordinator changes), optionally after sinceSeq.",
  annotations: { idempotentHint: true, destructiveHint: false },
  inputSchema: {
    type: "object",
    properties: {
      workstreamId: { type: "string", minLength: 1 },
      sinceSeq: {
        type: "integer",
        minimum: 0,
        description: "Return events with seq strictly greater than sinceSeq.",
      },
      limit: {
        type: "integer",
        minimum: 1,
        maximum: 200,
        description: "Maximum events to return (default 50).",
      },
    },
    required: ["workstreamId"],
    additionalProperties: false,
  },
  async execute(org, caller, args) {
    const id = typeof args.workstreamId === "string" ? args.workstreamId.trim() : "";
    if (!id) return Response.json({ error: "workstreamId is required." }, { status: 400 });
    const sinceSeq =
      typeof args.sinceSeq === "number" && Number.isFinite(args.sinceSeq)
        ? Math.max(0, Math.floor(args.sinceSeq))
        : undefined;
    const limit =
      typeof args.limit === "number" && Number.isFinite(args.limit)
        ? Math.max(1, Math.min(200, Math.floor(args.limit)))
        : undefined;
    const result = await org.listWorkstreamEvents(
      id,
      { userId: caller.owner, userLogin: caller.login, canWrite: true },
      {
        ...(sinceSeq !== undefined ? { sinceSeq } : {}),
        ...(limit !== undefined ? { limit } : {}),
      },
    );
    if (result && result.latestSeq > 0) {
      await org
        .acknowledgeCoordinatorEvents(id, caller.watcher, result.latestSeq)
        .catch(() => undefined);
    }
    return result
      ? Response.json(result)
      : Response.json({ error: "Workstream not found." }, { status: 404 });
  },
};

const saveCoordinatorStateTool: ThreadTool = {
  name: "d7_save_coordinator_state",
  description:
    "Save a compact running-state checkpoint for this workstream's coordinator persistent agent so another environment can take over cleanly if this machine goes offline.",
  annotations: { idempotentHint: true, destructiveHint: false },
  inputSchema: {
    type: "object",
    properties: {
      workstreamId: { type: "string", minLength: 1 },
      summary: {
        type: "string",
        minLength: 1,
        maxLength: 2000,
        description: "Concise summary of the coordinator's current working state and findings.",
      },
      currentFocus: {
        type: ["string", "null"],
        maxLength: 400,
        description: "What the coordinator is actively driving or waiting on right now.",
      },
      nextSteps: {
        type: "array",
        items: { type: "string", maxLength: 300 },
        maxItems: 10,
        description: "Up to 10 concrete next steps.",
      },
      openQuestions: {
        type: "array",
        items: { type: "string", maxLength: 300 },
        maxItems: 10,
        description: "Up to 10 open questions or blockers.",
      },
    },
    required: ["workstreamId", "summary"],
    additionalProperties: false,
  },
  async execute(org, caller, args) {
    const id = typeof args.workstreamId === "string" ? args.workstreamId.trim() : "";
    if (!id) return Response.json({ error: "workstreamId is required." }, { status: 400 });
    const result = await org.saveCoordinatorCheckpoint(id, args, caller);
    if (!result.ok) {
      return Response.json({ error: result.error }, { status: result.status });
    }
    return Response.json({
      workstreamId: id,
      checkpoint: result.checkpoint,
    });
  },
};

const tools = [watch(true), watch(false), coordinator, eventsTool, saveCoordinatorStateTool];
export const threadToolCatalog = tools.map(({ execute: _, ...tool }) => tool);

export function callThreadTool(
  org: ReturnType<typeof orgStub>,
  caller: Watcher,
  body: Record<string, unknown> | null,
) {
  const tool = tools.find(({ name }) => name === body?.name);
  if (!tool) return Response.json({ error: "Unknown D7 thread tool." }, { status: 404 });
  const args = body?.arguments;
  if (!args || typeof args !== "object" || Array.isArray(args))
    return Response.json({ error: "Expected a tool arguments object." }, { status: 400 });
  return tool.execute(org, caller, args as Record<string, unknown>);
}
