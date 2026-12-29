import {
  DOCKYARD_WATCH_HOLD_HEADER,
  type DockyardThreadTool,
  type WorkstreamWatchHoldSync,
} from "@t3tools/contracts/dockyardProtocol";
import {
  WORKSTREAM_WATCH_EVENT_CATEGORIES,
  WORKSTREAM_WATCH_MAX_FILTER_THREADS,
  parseWorkstreamCoordinatorModelSelectionInput,
  parseWorkstreamWatchFilter,
  type WorkstreamCoordinatorModelSelection,
} from "@t3tools/contracts/workstreams";
import type { orgStub } from "../env.ts";
import {
  isCloudMemoryForbiddenError,
  stripCloudMemoryErrorPrefix,
} from "../memories/cloudMemories.ts";
import type { Watcher } from "./workstreamWatches.ts";

export interface ThreadToolContext {
  readonly environmentId?: string | null;
  readonly displayName?: string | null;
  readonly avatarUrl?: string | null;
}

interface ThreadTool extends DockyardThreadTool {
  execute: (
    org: ReturnType<typeof orgStub>,
    caller: Watcher,
    args: Readonly<Record<string, unknown>>,
    context?: ThreadToolContext,
  ) => Promise<Response>;
}

const WATCH_ALLOWED_KEYS = new Set(["workstreamId", "threadIds", "events"]);

function jsonWithWatchHold(body: unknown, watchHoldSync: WorkstreamWatchHoldSync | null): Response {
  const headers: Record<string, string> = {};
  if (watchHoldSync !== null) {
    headers[DOCKYARD_WATCH_HOLD_HEADER] = encodeURIComponent(JSON.stringify(watchHoldSync));
  }
  return Response.json(body, { headers });
}

const watch = (watching: boolean): ThreadTool => ({
  name: watching ? "d7_watch_workstream" : "d7_unwatch_workstream",
  description: watching
    ? "Wake this thread on cross-user and cross-machine workstream updates: PR opened/merged/closed/ready (plus checks/reviews once the owning thread settles), thread settled/unsettled/archived/deleted, run results, blockers, notes, tasks, and checks. Optionally filter by `threadIds` and/or `events`. Does not share this thread. Act on the returned snapshot now, then end your turn. Stop with d7_unwatch_workstream."
    : "Stop this thread's workstream watch, including pending launch follow-ups. Leaves links and other watchers alone.",
  annotations: { idempotentHint: true, destructiveHint: false },
  inputSchema: watching
    ? {
        type: "object",
        properties: {
          workstreamId: { type: "string", minLength: 1 },
          threadIds: {
            type: "array",
            items: { type: "string", minLength: 1 },
            minItems: 1,
            maxItems: WORKSTREAM_WATCH_MAX_FILTER_THREADS,
            description:
              "Optional linked thread ids in this workstream to watch. Omit to watch all visible threads and workstream items.",
          },
          events: {
            type: "array",
            items: { type: "string", enum: [...WORKSTREAM_WATCH_EVENT_CATEGORIES] },
            minItems: 1,
            description:
              "Optional event categories to wake on: `pr` (PR opened/merged/closed/ready; plus checks/reviews once the owning thread is settled), `lifecycle` (thread settled/unsettled/archived/deleted/linked/unlinked), `status` (run finished/failed/needs-user/recap), `items` (tasks/checks/notes/workstream updates). Omit to watch all.",
          },
        },
        required: ["workstreamId"],
        additionalProperties: false,
      }
    : {
        type: "object",
        properties: { workstreamId: { type: "string", minLength: 1 } },
        required: ["workstreamId"],
        additionalProperties: false,
      },
  async execute(org, caller, args) {
    const id = typeof args.workstreamId === "string" ? args.workstreamId.trim() : "";
    if (!id) return Response.json({ error: "workstreamId is required." }, { status: 400 });
    if (!watching) {
      if (Object.keys(args).length !== 1)
        return Response.json({ error: "Pass only workstreamId." }, { status: 400 });
      const result = await org.setWorkstreamWatch(id, caller, false);
      if (!result) return Response.json({ error: "Active workstream not found." }, { status: 404 });
      const sync = await org.syncMachineWatchHolds(caller.owner, caller.machine, caller.watcher);
      return jsonWithWatchHold(result, sync);
    }
    const parsed = parseWorkstreamWatchFilter(args, WATCH_ALLOWED_KEYS);
    if (!parsed.ok) return Response.json({ error: parsed.error }, { status: 400 });
    const result = await org.setWorkstreamWatch(id, caller, true, parsed.filter);
    if (!result) return Response.json({ error: "Active workstream not found." }, { status: 404 });
    const sync = await org.syncMachineWatchHolds(caller.owner, caller.machine, caller.watcher);
    return jsonWithWatchHold(result, sync);
  },
});

const COORDINATOR_ALLOWED_KEYS = new Set(["workstreamId", "active", "modelSelection"]);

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
      modelSelection: {
        anyOf: [
          {
            type: "object",
            properties: {
              instanceId: { type: "string", minLength: 1 },
              model: { type: "string", minLength: 1 },
              options: {
                anyOf: [
                  {
                    type: "array",
                    items: {
                      type: "object",
                      properties: {
                        id: { type: "string", minLength: 1 },
                        value: { anyOf: [{ type: "string" }, { type: "boolean" }] },
                      },
                      required: ["id", "value"],
                      additionalProperties: false,
                    },
                  },
                  {
                    type: "object",
                    additionalProperties: { anyOf: [{ type: "string" }, { type: "boolean" }] },
                  },
                ],
              },
            },
            required: ["instanceId", "model"],
            additionalProperties: false,
          },
          { type: "null" },
        ],
        description:
          "Optional model and options to remember on this workstream for future coordinator starts (null clears it).",
      },
    },
    required: ["workstreamId", "active"],
    additionalProperties: false,
  },
  async execute(org, caller, args, context) {
    const id = typeof args.workstreamId === "string" ? args.workstreamId.trim() : "";
    const active = args.active;
    if (
      !id ||
      typeof active !== "boolean" ||
      Object.keys(args).some((key) => !COORDINATOR_ALLOWED_KEYS.has(key))
    ) {
      return Response.json(
        { error: "Pass workstreamId, boolean active, and optional modelSelection." },
        { status: 400 },
      );
    }
    let modelSelection: WorkstreamCoordinatorModelSelection | null | undefined;
    if (args.modelSelection !== undefined) {
      const parsed = parseWorkstreamCoordinatorModelSelectionInput(
        args.modelSelection,
        "modelSelection",
      );
      if (!parsed.ok) {
        return Response.json({ error: parsed.error }, { status: 400 });
      }
      modelSelection = parsed.value;
    }
    const viewer = { userId: caller.owner, userLogin: caller.login, canWrite: true };
    const result = await org.setWorkstreamCoordinator(
      id,
      active
        ? {
            threadId: caller.watcher,
            ...(context?.environmentId ? { environmentId: context.environmentId } : {}),
            ...(modelSelection !== undefined ? { modelSelection } : {}),
            ownerUserId: caller.owner,
            ownerDisplayName: context?.displayName?.trim() || "",
            ownerAvatarUrl: context?.avatarUrl ?? null,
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
          workstreamTitle: result.workstream.title,
          workstreamGoal: result.workstream.goal,
          persistentAgent: result.workstream.persistentAgent ?? null,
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
    if (result && result.events.length > 0) {
      if (result.latestSeq > 0) {
        await org
          .acknowledgeCoordinatorEvents(id, caller.watcher, result.latestSeq)
          .catch(() => undefined);
      }
      await org
        .acknowledgeWatchedEvents(
          id,
          caller,
          result.events.map((event) => event.seq),
        )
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

const listMemories: ThreadTool = {
  name: "d7_list_memories",
  description:
    "List Dockyard 7 cloud memories across the organization, scoped by org, project, or target user.",
  annotations: { idempotentHint: true, destructiveHint: false },
  inputSchema: {
    type: "object",
    properties: {
      scope: { type: "string", enum: ["org", "project", "user"] },
      projectId: { type: "string" },
      targetUserId: { type: "string" },
      query: { type: "string" },
      includeArchived: { type: "boolean" },
    },
    additionalProperties: false,
  },
  async execute(org, _caller, args) {
    const scope =
      args.scope === "org" || args.scope === "project" || args.scope === "user"
        ? args.scope
        : undefined;
    const memories = await org.listCloudMemories({
      ...(scope ? { scope } : {}),
      ...(typeof args.projectId === "string" && args.projectId.trim()
        ? { projectId: args.projectId.trim() }
        : {}),
      ...(typeof args.targetUserId === "string" && args.targetUserId.trim()
        ? { targetUserId: args.targetUserId.trim() }
        : {}),
      ...(typeof args.query === "string" && args.query.trim() ? { query: args.query.trim() } : {}),
      includeArchived: args.includeArchived === true,
    });
    return Response.json({ memories });
  },
};

const getMemory: ThreadTool = {
  name: "d7_get_memory",
  description:
    "Read the full body, rationale, and revision history of one Dockyard 7 cloud memory by id or slug.",
  annotations: { idempotentHint: true, destructiveHint: false },
  inputSchema: {
    type: "object",
    properties: {
      memoryId: { type: "string", minLength: 1, description: "Memory id (mem_...) or slug." },
      projectId: {
        type: "string",
        description: "Optional cloud project id to disambiguate a slug.",
      },
    },
    required: ["memoryId"],
    additionalProperties: false,
  },
  async execute(org, caller, args) {
    const idOrSlug = typeof args.memoryId === "string" ? args.memoryId.trim() : "";
    if (!idOrSlug) return Response.json({ error: "memoryId is required." }, { status: 400 });
    const detail = await org.getCloudMemoryDetail(idOrSlug, {
      projectId: typeof args.projectId === "string" ? args.projectId.trim() || null : null,
      targetUserId: caller.owner,
    });
    return detail
      ? Response.json(detail)
      : Response.json({ error: "Cloud memory not found." }, { status: 404 });
  },
};

const addMemory: ThreadTool = {
  name: "d7_add_memory",
  description:
    "Save a native Dockyard 7 cloud memory (org-wide, project-scoped, or targeted to a specific user) with optional whenFiles globs. Automatically injects into matching threads.",
  annotations: { idempotentHint: false, destructiveHint: false },
  inputSchema: {
    type: "object",
    properties: {
      slug: { type: "string", minLength: 1, maxLength: 96 },
      summary: {
        type: "string",
        minLength: 1,
        maxLength: 300,
        description: "One-line summary of when this memory applies.",
      },
      body: { type: "string", minLength: 1, maxLength: 32000 },
      rationale: { type: "string", maxLength: 2000 },
      scope: { type: "string", enum: ["org", "project", "user"] },
      projectId: {
        type: "string",
        description: "Cloud project id (required for project scope; optional for user scope).",
      },
      targetUserId: {
        type: "string",
        description: "Target org member userId (required for user scope).",
      },
      whenFiles: { type: "array", items: { type: "string" }, maxItems: 16 },
    },
    required: ["slug", "summary", "body"],
    additionalProperties: false,
  },
  async execute(org, caller, args) {
    const slug = typeof args.slug === "string" ? args.slug : "";
    const summary = typeof args.summary === "string" ? args.summary : "";
    const body = typeof args.body === "string" ? args.body : "";
    const scope =
      args.scope === "org" || args.scope === "project" || args.scope === "user"
        ? args.scope
        : undefined;
    const whenFiles = Array.isArray(args.whenFiles)
      ? args.whenFiles.filter((item): item is string => typeof item === "string")
      : undefined;
    try {
      const memory = await org.createCloudMemory(
        {
          slug,
          summary,
          body,
          ...(typeof args.rationale === "string" ? { rationale: args.rationale } : {}),
          ...(scope ? { scope } : {}),
          ...(typeof args.projectId === "string" ? { projectId: args.projectId } : {}),
          ...(typeof args.targetUserId === "string" ? { targetUserId: args.targetUserId } : {}),
          ...(whenFiles ? { whenFiles } : {}),
        },
        {
          userId: caller.owner,
          displayName: caller.login || caller.owner,
          avatarUrl: null,
        },
        caller.watcher,
      );
      return Response.json({ memory }, { status: 201 });
    } catch (error) {
      const status = isCloudMemoryForbiddenError(error) ? 403 : 400;
      return Response.json(
        {
          error:
            error instanceof Error
              ? stripCloudMemoryErrorPrefix(error)
              : "Could not create cloud memory.",
        },
        { status },
      );
    }
  },
};

const updateMemory: ThreadTool = {
  name: "d7_update_memory",
  description: "Update an existing Dockyard 7 cloud memory and append a revision.",
  annotations: { idempotentHint: true, destructiveHint: false },
  inputSchema: {
    type: "object",
    properties: {
      memoryId: { type: "string", minLength: 1 },
      slug: { type: "string", minLength: 1, maxLength: 96 },
      summary: { type: "string", minLength: 1, maxLength: 300 },
      body: { type: "string", minLength: 1, maxLength: 32000 },
      rationale: { type: "string", maxLength: 2000 },
      scope: { type: "string", enum: ["org", "project", "user"] },
      projectId: { type: ["string", "null"] },
      targetUserId: { type: ["string", "null"] },
      whenFiles: { type: "array", items: { type: "string" }, maxItems: 16 },
    },
    required: ["memoryId"],
    additionalProperties: false,
  },
  async execute(org, caller, args) {
    const memoryId = typeof args.memoryId === "string" ? args.memoryId.trim() : "";
    if (!memoryId) return Response.json({ error: "memoryId is required." }, { status: 400 });
    const scope =
      args.scope === "org" || args.scope === "project" || args.scope === "user"
        ? args.scope
        : undefined;
    const whenFiles = Array.isArray(args.whenFiles)
      ? args.whenFiles.filter((item): item is string => typeof item === "string")
      : undefined;
    try {
      const memory = await org.updateCloudMemory(
        memoryId,
        {
          ...(typeof args.slug === "string" ? { slug: args.slug } : {}),
          ...(typeof args.summary === "string" ? { summary: args.summary } : {}),
          ...(typeof args.body === "string" ? { body: args.body } : {}),
          ...(typeof args.rationale === "string" ? { rationale: args.rationale } : {}),
          ...(scope ? { scope } : {}),
          ...(args.projectId === null || typeof args.projectId === "string"
            ? { projectId: args.projectId }
            : {}),
          ...(args.targetUserId === null || typeof args.targetUserId === "string"
            ? { targetUserId: args.targetUserId }
            : {}),
          ...(whenFiles ? { whenFiles } : {}),
        },
        {
          userId: caller.owner,
          displayName: caller.login || caller.owner,
          avatarUrl: null,
        },
        caller.watcher,
      );
      return memory
        ? Response.json({ memory })
        : Response.json({ error: "Cloud memory not found." }, { status: 404 });
    } catch (error) {
      const status = isCloudMemoryForbiddenError(error) ? 403 : 400;
      return Response.json(
        {
          error:
            error instanceof Error
              ? stripCloudMemoryErrorPrefix(error)
              : "Could not update cloud memory.",
        },
        { status },
      );
    }
  },
};

const archiveMemory: ThreadTool = {
  name: "d7_archive_memory",
  description: "Archive an obsolete Dockyard 7 cloud memory so it stops injecting into threads.",
  annotations: { idempotentHint: true, destructiveHint: false },
  inputSchema: {
    type: "object",
    properties: {
      memoryId: { type: "string", minLength: 1 },
      reason: { type: "string", maxLength: 500 },
    },
    required: ["memoryId"],
    additionalProperties: false,
  },
  async execute(org, caller, args) {
    const memoryId = typeof args.memoryId === "string" ? args.memoryId.trim() : "";
    if (!memoryId) return Response.json({ error: "memoryId is required." }, { status: 400 });
    const memory = await org.archiveCloudMemory(
      memoryId,
      typeof args.reason === "string" ? args.reason : null,
      {
        userId: caller.owner,
        displayName: caller.login || caller.owner,
        avatarUrl: null,
      },
      caller.watcher,
    );
    return memory
      ? Response.json({ memory })
      : Response.json({ error: "Cloud memory not found." }, { status: 404 });
  },
};

const restoreMemory: ThreadTool = {
  name: "d7_restore_memory",
  description: "Restore an archived Dockyard 7 cloud memory.",
  annotations: { idempotentHint: true, destructiveHint: false },
  inputSchema: {
    type: "object",
    properties: {
      memoryId: { type: "string", minLength: 1 },
    },
    required: ["memoryId"],
    additionalProperties: false,
  },
  async execute(org, caller, args) {
    const memoryId = typeof args.memoryId === "string" ? args.memoryId.trim() : "";
    if (!memoryId) return Response.json({ error: "memoryId is required." }, { status: 400 });
    try {
      const memory = await org.restoreCloudMemory(
        memoryId,
        {
          userId: caller.owner,
          displayName: caller.login || caller.owner,
          avatarUrl: null,
        },
        caller.watcher,
      );
      return memory
        ? Response.json({ memory })
        : Response.json({ error: "Cloud memory not found." }, { status: 404 });
    } catch (error) {
      return Response.json(
        { error: error instanceof Error ? error.message : "Could not restore cloud memory." },
        { status: 409 },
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
  listMemories,
  getMemory,
  addMemory,
  updateMemory,
  archiveMemory,
  restoreMemory,
];
export const threadToolCatalog = tools.map(({ execute: _, ...tool }) => tool);

export function callThreadTool(
  org: ReturnType<typeof orgStub>,
  caller: Watcher,
  body: Record<string, unknown> | null,
  context?: ThreadToolContext,
) {
  const tool = tools.find(({ name }) => name === body?.name);
  if (!tool) return Response.json({ error: "Unknown D7 thread tool." }, { status: 404 });
  const args = body?.arguments;
  if (!args || typeof args !== "object" || Array.isArray(args))
    return Response.json({ error: "Expected a tool arguments object." }, { status: 400 });
  return tool.execute(org, caller, args as Record<string, unknown>, context);
}
