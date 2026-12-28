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

const listProjects: ThreadTool = {
  name: "d7_list_projects",
  description:
    "List organization cloud projects, their canonical repositories, shared scripts, and bound machine checkouts.",
  annotations: { idempotentHint: true, destructiveHint: false },
  inputSchema: {
    type: "object",
    properties: {
      includeArchived: { type: "boolean", description: "Include archived cloud projects." },
    },
    additionalProperties: false,
  },
  async execute(org, caller, args) {
    if (args.includeArchived !== undefined && typeof args.includeArchived !== "boolean") {
      return Response.json({ error: "includeArchived must be a boolean." }, { status: 400 });
    }
    const projects = await org.listCloudProjects(caller.owner, {
      includeArchived: args.includeArchived === true,
    });
    return Response.json({ projects });
  },
};

const getProject: ThreadTool = {
  name: "d7_get_project",
  description: "Read one organization cloud project by id, including its bound machine checkouts.",
  annotations: { idempotentHint: true, destructiveHint: false },
  inputSchema: {
    type: "object",
    properties: {
      projectId: { type: "string", minLength: 1 },
    },
    required: ["projectId"],
    additionalProperties: false,
  },
  async execute(org, caller, args) {
    const id = typeof args.projectId === "string" ? args.projectId.trim() : "";
    if (!id) return Response.json({ error: "projectId is required." }, { status: 400 });
    const project = await org.getCloudProject(id, caller.owner);
    return project
      ? Response.json({ project })
      : Response.json({ error: "Cloud project not found." }, { status: 404 });
  },
};

const createProject: ThreadTool = {
  name: "d7_create_project",
  description:
    "Create an organization cloud project (or return the existing active project for the same canonical repository).",
  annotations: { idempotentHint: true, destructiveHint: false },
  inputSchema: {
    type: "object",
    properties: {
      title: { type: "string", minLength: 1, maxLength: 160 },
      description: { type: "string", maxLength: 2000 },
      repoFullName: { type: "string", description: "Repository slug, e.g. owner/repo." },
      remoteUrl: { type: "string", description: "Git remote URL for cloning." },
      defaultBranch: { type: "string" },
    },
    required: ["title"],
    additionalProperties: false,
  },
  async execute(org, caller, args) {
    const title = typeof args.title === "string" ? args.title.trim() : "";
    if (!title) return Response.json({ error: "title is required." }, { status: 400 });
    try {
      const result = await org.createCloudProject(
        {
          title,
          ...(typeof args.description === "string" ? { description: args.description } : {}),
          ...(typeof args.repoFullName === "string" ? { repoFullName: args.repoFullName } : {}),
          ...(typeof args.remoteUrl === "string" ? { remoteUrl: args.remoteUrl } : {}),
          ...(typeof args.defaultBranch === "string" ? { defaultBranch: args.defaultBranch } : {}),
        },
        { userId: caller.owner },
      );
      return Response.json(result, { status: result.created ? 201 : 200 });
    } catch (error) {
      return Response.json(
        { error: error instanceof Error ? error.message : "Could not create cloud project." },
        { status: 400 },
      );
    }
  },
};

const updateProject: ThreadTool = {
  name: "d7_update_project",
  description:
    "Update an organization cloud project's shared title, description, repo metadata, or archive state.",
  annotations: { idempotentHint: true, destructiveHint: false },
  inputSchema: {
    type: "object",
    properties: {
      projectId: { type: "string", minLength: 1 },
      title: { type: "string", minLength: 1, maxLength: 160 },
      description: { type: "string", maxLength: 2000 },
      repoFullName: { type: ["string", "null"] },
      remoteUrl: { type: ["string", "null"] },
      defaultBranch: { type: ["string", "null"] },
      archived: { type: "boolean" },
    },
    required: ["projectId"],
    additionalProperties: false,
  },
  async execute(org, caller, args) {
    const projectId = typeof args.projectId === "string" ? args.projectId.trim() : "";
    if (!projectId) return Response.json({ error: "projectId is required." }, { status: 400 });
    try {
      const updated = await org.updateCloudProject(
        projectId,
        {
          ...(typeof args.title === "string" ? { title: args.title } : {}),
          ...(typeof args.description === "string" ? { description: args.description } : {}),
          ...(args.repoFullName === null || typeof args.repoFullName === "string"
            ? { repoFullName: args.repoFullName }
            : {}),
          ...(args.remoteUrl === null || typeof args.remoteUrl === "string"
            ? { remoteUrl: args.remoteUrl }
            : {}),
          ...(args.defaultBranch === null || typeof args.defaultBranch === "string"
            ? { defaultBranch: args.defaultBranch }
            : {}),
          ...(typeof args.archived === "boolean" ? { archived: args.archived } : {}),
        },
        caller.owner,
      );
      return updated
        ? Response.json({ project: updated })
        : Response.json({ error: "Cloud project not found." }, { status: 404 });
    } catch (error) {
      return Response.json(
        { error: error instanceof Error ? error.message : "Could not update cloud project." },
        { status: 400 },
      );
    }
  },
};

const tools = [
  watch(true),
  watch(false),
  coordinator,
  eventsTool,
  saveCoordinatorStateTool,
  listProjects,
  getProject,
  createProject,
  updateProject,
];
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
