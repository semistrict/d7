/**
 * Canonical dynamic MCP tool catalog for Dockyard 7 (`GET/POST /api/dockyard/thread-tools`).
 * Local desktop/CLI servers fetch this per thread and deduplicate against static `DockyardTaskToolkit`,
 * so pure-cloud `d7_*` tools added here roll out to existing installs immediately without upgrading desktop.
 */
import type {
  CloudReviewBatchCommentInput,
  CloudReviewState,
  CloudReviewSubmissionVerdict,
} from "@t3tools/contracts/cloudReviews";
import {
  DOCKYARD_WATCH_HOLD_HEADER,
  type DockyardThreadTool,
  type WorkstreamWatchHoldSync,
} from "@t3tools/contracts/dockyardProtocol";
import {
  MAX_WORKSTREAM_ITEM_MOVE_IDS,
  TASK_RELATIONS,
  parseTaskLinkInput,
  MAX_WORKSTREAM_TASK_REORDER_IDS,
  WORKSTREAM_ITEM_MOVE_DEPENDENCY_MODES,
  WORKSTREAM_WATCH_EVENT_CATEGORIES,
  WORKSTREAM_WATCH_MAX_FILTER_THREADS,
  parseWorkstreamCoordinatorModelSelectionInput,
  parseWorkstreamWatchFilter,
  type WorkstreamCoordinatorModelSelection,
  type WorkstreamItemMoveDependencyMode,
} from "@t3tools/contracts/workstreams";
import type { orgStub } from "../env.ts";
import {
  isCloudMemoryForbiddenError,
  stripCloudMemoryErrorPrefix,
} from "../memories/cloudMemories.ts";
import {
  isCloudReviewForbiddenError,
  normalizeDecisionAlias,
  stripCloudReviewErrorPrefix,
  type CloudReviewFindingInput,
  type CloudReviewWalkthroughInput,
} from "../reviews/cloudReviews.ts";
import type { Watcher } from "./workstreamWatches.ts";

export interface ThreadToolContext {
  readonly userId?: string | null;
  readonly login?: string | null;
  readonly machineId?: string | null;
  readonly environmentId?: string | null;
  readonly displayName?: string | null;
  readonly avatarUrl?: string | null;
  readonly isAdmin?: boolean | undefined;
}

interface OrgThreadTool extends DockyardThreadTool {
  readonly allowWithoutThread: true;
  execute: (
    org: ReturnType<typeof orgStub>,
    caller: Watcher | undefined,
    args: Readonly<Record<string, unknown>>,
    context?: ThreadToolContext,
  ) => Promise<Response>;
}

/**
 * Helper for thread-bound tools that rely on a non-null `Watcher`.
 * `callThreadTool` enforces `!tool.allowWithoutThread && !caller` before calling `execute`.
 */
type BoundThreadTool = DockyardThreadTool & {
  readonly allowWithoutThread?: false;
  execute: (
    org: ReturnType<typeof orgStub>,
    caller: Watcher,
    args: Readonly<Record<string, unknown>>,
    context?: ThreadToolContext,
  ) => Promise<Response>;
};

type ThreadTool = OrgThreadTool | BoundThreadTool;

const WATCH_ALLOWED_KEYS = new Set(["workstreamId", "threadIds", "events"]);

function jsonWithWatchHold(body: unknown, watchHoldSync: WorkstreamWatchHoldSync | null): Response {
  const headers: Record<string, string> = {};
  if (watchHoldSync !== null) {
    headers[DOCKYARD_WATCH_HOLD_HEADER] = encodeURIComponent(JSON.stringify(watchHoldSync));
  }
  return Response.json(body, { headers });
}

const select: BoundThreadTool = {
  name: "d7_select",
  description:
    "Add or remove a workstream subscription for the calling thread. Handle the returned snapshot now, then end your turn.",
  annotations: { idempotentHint: true, destructiveHint: false },
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["add", "remove"] },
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
    required: ["workstreamId", "action"],
    additionalProperties: false,
  },
  async execute(org, caller, { action, ...args }) {
    if (action !== "add" && action !== "remove")
      return Response.json({ error: "Expected action add or remove." }, { status: 400 });
    const id = typeof args.workstreamId === "string" ? args.workstreamId.trim() : "";
    if (!id) return Response.json({ error: "workstreamId is required." }, { status: 400 });
    if (action === "remove") {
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
};

const COORDINATOR_ALLOWED_KEYS = new Set(["workstreamId", "active", "modelSelection"]);

const coordinator: BoundThreadTool = {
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

const eventsTool: BoundThreadTool = {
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

const saveCoordinatorStateTool: BoundThreadTool = {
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

const listProjects: BoundThreadTool = {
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

const getProject: BoundThreadTool = {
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

const createProject: BoundThreadTool = {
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

const updateProject: BoundThreadTool = {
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

const listMemories: BoundThreadTool = {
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

const getMemory: BoundThreadTool = {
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

const addMemory: BoundThreadTool = {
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

const updateMemory: BoundThreadTool = {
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

const archiveMemory: BoundThreadTool = {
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

const restoreMemory: BoundThreadTool = {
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

function reviewViewer(caller: Watcher) {
  return {
    userId: caller.owner,
    userLogin: caller.login || null,
    canWrite: true,
  };
}

function reviewErrorResponse(error: unknown, fallback: string): Response {
  const status = isCloudReviewForbiddenError(error) ? 403 : 400;
  return Response.json(
    {
      error: error instanceof Error ? stripCloudReviewErrorPrefix(error) : fallback,
    },
    { status },
  );
}

function reviewActor(
  caller: Watcher,
  context: ThreadToolContext | undefined,
  args: Readonly<Record<string, unknown>>,
  options?: { readonly allowAsUser?: boolean },
) {
  return {
    kind:
      options?.allowAsUser === true && args.asUser === true
        ? ("user" as const)
        : ("agent" as const),
    userId: caller.owner,
    displayName: context?.displayName?.trim() || caller.login || caller.owner,
    avatarUrl: context?.avatarUrl ?? null,
    model:
      typeof args.model === "string" && args.model.trim()
        ? args.model.trim()
        : typeof args.implementerModel === "string" && args.implementerModel.trim()
          ? args.implementerModel.trim()
          : undefined,
    threadId: caller.watcher,
  };
}

function stripReviewNumber<T extends { readonly number?: number }>(review: T): Omit<T, "number"> {
  const { number: _number, ...rest } = review;
  return rest;
}

function reviewIdArg(args: Readonly<Record<string, unknown>>): string | number | null {
  if (typeof args.reviewId === "string" && args.reviewId.trim()) return args.reviewId.trim();
  if (typeof args.reviewId === "number" && Number.isFinite(args.reviewId) && args.reviewId > 0) {
    return Math.trunc(args.reviewId);
  }
  if (typeof args.number === "number" && Number.isFinite(args.number) && args.number > 0) {
    return Math.trunc(args.number);
  }
  return null;
}

const requestReviewTool: BoundThreadTool = {
  name: "d7_review_request",
  description:
    "Create a native Dockyard 7 cloud code review for a change (base..head). Returns the review id (rev_...) and the organization's configured default reviewer (providerInstanceId and model) to delegate via delegate_task (role: 'review').",
  annotations: { idempotentHint: false, destructiveHint: false },
  inputSchema: {
    type: "object",
    properties: {
      title: { type: "string", minLength: 1, maxLength: 240 },
      instructions: {
        type: "string",
        maxLength: 8000,
        description: "Optional focus areas or review instructions.",
      },
      repo: { type: "string", description: "Repository slug or host/owner/repo." },
      branch: { type: "string", description: "Git branch name." },
      base: { type: "string", description: "Base commit SHA." },
      head: { type: "string", description: "Head commit SHA being reviewed." },
      snapshotOf: { type: "string", description: "Original HEAD if snapshotted." },
      implementerModel: { type: "string", description: "Exact model ID of the implementer." },
      workstreamId: { type: "string", description: "Optional workstream for deferred findings." },
      projectId: {
        type: "string",
        description: "D7 cloud project id (auto-resolved from checkout or repo when omitted).",
      },
      localProjectId: {
        type: "string",
        description: "Local T3 Code project id used to resolve the linked cloud project.",
      },
    },
    required: ["title"],
    additionalProperties: false,
  },
  async execute(org, caller, args, context) {
    const title = typeof args.title === "string" ? args.title.trim() : "";
    if (!title) return Response.json({ error: "title is required." }, { status: 400 });
    try {
      const result = await org.requestCloudReview(
        {
          title,
          ...(typeof args.instructions === "string" ? { instructions: args.instructions } : {}),
          ...(typeof args.repo === "string" ? { repo: args.repo } : {}),
          ...(typeof args.branch === "string" ? { branch: args.branch } : {}),
          ...(typeof args.base === "string" ? { base: args.base } : {}),
          ...(typeof args.head === "string" ? { head: args.head } : {}),
          ...(typeof args.snapshotOf === "string" ? { snapshotOf: args.snapshotOf } : {}),
          ...(typeof args.implementerModel === "string"
            ? { implementerModel: args.implementerModel }
            : {}),
          ...(typeof args.workstreamId === "string" ? { workstreamId: args.workstreamId } : {}),
          ...(typeof args.projectId === "string" ? { projectId: args.projectId } : {}),
          ...(typeof args.localProjectId === "string"
            ? { localProjectId: args.localProjectId }
            : {}),
          requestedThreadId: caller.watcher,
          implementerThreadId: caller.watcher,
          ...(context?.environmentId ? { environmentId: context.environmentId } : {}),
        },
        reviewActor(caller, context, args),
      );
      const targetSpec: Record<string, unknown> = {
        providerInstanceId: result.defaultReviewer.providerInstanceId,
        model: result.defaultReviewer.model,
        ...(result.defaultReviewer.options && Object.keys(result.defaultReviewer.options).length > 0
          ? { options: result.defaultReviewer.options }
          : {}),
      };
      return Response.json(
        {
          ...result,
          review: stripReviewNumber(result.review),
          guidance: `Delegate review ${result.review.id} via delegate_task (role: "review", isolation: "shared", target: ${JSON.stringify(targetSpec)}). Instruct the reviewer to inspect read-only and call d7_review_start, d7_review_findings, and d7_review_finish with reviewId "${result.review.id}". Refer to this review by its id (${result.review.id}), never a #number. Limit to at most 4 review rounds.`,
        },
        { status: 201 },
      );
    } catch (error) {
      return reviewErrorResponse(error, "Could not request review.");
    }
  },
};

const listReviewsTool: BoundThreadTool = {
  name: "d7_review_list",
  description:
    "List Dockyard 7 cloud code reviews in the organization, optionally filtered by projectId, threadId, repo, branch, workstreamId, or state.",
  annotations: { idempotentHint: true, destructiveHint: false },
  inputSchema: {
    type: "object",
    properties: {
      threadId: { type: "string" },
      repo: { type: "string" },
      branch: { type: "string" },
      projectId: { type: "string" },
      workstreamId: { type: "string" },
      state: {
        type: "string",
        enum: ["requested", "in_progress", "done", "failed", "cancelled", "closed"],
      },
      limit: { type: "integer", minimum: 1, maximum: 100 },
    },
    additionalProperties: false,
  },
  async execute(org, caller, args) {
    const state =
      args.state === "requested" ||
      args.state === "in_progress" ||
      args.state === "done" ||
      args.state === "failed" ||
      args.state === "cancelled" ||
      args.state === "closed"
        ? (args.state as CloudReviewState)
        : undefined;
    const reviews = await org.listCloudReviews(
      {
        ...(typeof args.threadId === "string" && args.threadId.trim()
          ? { threadId: args.threadId.trim() }
          : {}),
        ...(typeof args.repo === "string" && args.repo.trim() ? { repo: args.repo.trim() } : {}),
        ...(typeof args.branch === "string" && args.branch.trim()
          ? { branch: args.branch.trim() }
          : {}),
        ...(typeof args.projectId === "string" && args.projectId.trim()
          ? { projectId: args.projectId.trim() }
          : {}),
        ...(typeof args.workstreamId === "string" && args.workstreamId.trim()
          ? { workstreamId: args.workstreamId.trim() }
          : {}),
        ...(state ? { state } : {}),
        ...(typeof args.limit === "number" && Number.isFinite(args.limit)
          ? { limit: Math.trunc(args.limit) }
          : {}),
      },
      reviewViewer(caller),
    );
    return Response.json({ reviews: reviews.map(stripReviewNumber) });
  },
};

const showReviewTool: BoundThreadTool = {
  name: "d7_review_show",
  description:
    "Read full details of a Dockyard 7 cloud review by id (rev_...), including reviewers, findings, locations, decisions, quick actions, responses, walkthrough, and event log.",
  annotations: { idempotentHint: true, destructiveHint: false },
  inputSchema: {
    type: "object",
    properties: {
      reviewId: {
        type: ["string", "integer"],
        description: "Review id (rev_...).",
      },
    },
    required: ["reviewId"],
    additionalProperties: false,
  },
  async execute(org, caller, args) {
    const id = reviewIdArg(args);
    if (id === null) return Response.json({ error: "reviewId is required." }, { status: 400 });
    const review = await org.getCloudReviewDetail(id, reviewViewer(caller));
    return review
      ? Response.json({ review: stripReviewNumber(review) })
      : Response.json({ error: "Review not found." }, { status: 404 });
  },
};

const startReviewTool: BoundThreadTool = {
  name: "d7_review_start",
  description:
    "Claim or join a Dockyard 7 cloud review as a reviewer, recording your exact model ID and optional subagent label. Multiple reviewers may review the same review.",
  annotations: { idempotentHint: true, destructiveHint: false },
  inputSchema: {
    type: "object",
    properties: {
      reviewId: { type: ["string", "integer"], description: "Review id (rev_...)." },
      model: { type: "string", description: "Exact reviewer model ID." },
      subagent: {
        type: "string",
        description: "Optional label distinguishing concurrent reviewers.",
      },
    },
    required: ["reviewId"],
    additionalProperties: false,
  },
  async execute(org, caller, args, context) {
    const id = reviewIdArg(args);
    if (id === null) return Response.json({ error: "reviewId is required." }, { status: 400 });
    try {
      const result = await org.startCloudReviewReviewer(
        id,
        {
          ...(typeof args.model === "string" ? { model: args.model } : {}),
          ...(typeof args.subagent === "string" ? { subagent: args.subagent } : {}),
          t3codeThreadId: caller.watcher,
        },
        reviewActor(caller, context, args),
        reviewViewer(caller),
      );
      return result
        ? Response.json({ ...result, review: stripReviewNumber(result.review) })
        : Response.json({ error: "Review not found." }, { status: 404 });
    } catch (error) {
      return reviewErrorResponse(error, "Could not start review.");
    }
  },
};

const reportReviewFindingsTool: BoundThreadTool = {
  name: "d7_review_findings",
  description:
    "Report structured findings for a Dockyard 7 cloud review. Pass findings: [] when no issues are found. Include code excerpts in locations so readers see context without opening files.",
  annotations: { idempotentHint: false, destructiveHint: false },
  inputSchema: {
    type: "object",
    properties: {
      reviewId: { type: ["string", "integer"], description: "Review id (rev_...)." },
      reviewerId: { type: "integer", minimum: 1 },
      model: { type: "string" },
      subagent: { type: "string" },
      findings: {
        type: "array",
        items: {
          type: "object",
          properties: {
            title: { type: "string", maxLength: 120 },
            short_summary: { type: "string", maxLength: 120 },
            summary: { type: "string", maxLength: 8000 },
            failureScenario: { type: "string", maxLength: 8000 },
            failure_scenario: { type: "string", maxLength: 8000 },
            category: { type: "string", maxLength: 64 },
            severity: { type: "string", enum: ["important", "pre_existing", "nit"] },
            verdict: {
              type: ["string", "null"],
              enum: ["confirmed", "plausible", "CONFIRMED", "PLAUSIBLE", null],
            },
            file: { type: "string" },
            line: { type: "integer", minimum: 1 },
            locations: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  path: { type: "string", minLength: 1 },
                  startLine: { type: "integer", minimum: 1 },
                  start_line: { type: "integer", minimum: 1 },
                  endLine: { type: "integer", minimum: 1 },
                  end_line: { type: "integer", minimum: 1 },
                  excerpt: { type: "string", maxLength: 4000 },
                },
                required: ["path"],
              },
            },
          },
        },
      },
    },
    required: ["reviewId", "findings"],
    additionalProperties: false,
  },
  async execute(org, caller, args, context) {
    const id = reviewIdArg(args);
    if (id === null) return Response.json({ error: "reviewId is required." }, { status: 400 });
    if (!Array.isArray(args.findings)) {
      return Response.json({ error: "findings must be an array." }, { status: 400 });
    }
    try {
      const result = await org.reportCloudReviewFindings(
        id,
        {
          ...(typeof args.reviewerId === "number"
            ? { reviewerId: Math.trunc(args.reviewerId) }
            : {}),
          ...(typeof args.model === "string" ? { model: args.model } : {}),
          ...(typeof args.subagent === "string" ? { subagent: args.subagent } : {}),
          findings: args.findings as ReadonlyArray<CloudReviewFindingInput>,
        },
        reviewActor(caller, context, args),
        reviewViewer(caller),
      );
      return result
        ? Response.json({ ...result, review: stripReviewNumber(result.review) })
        : Response.json({ error: "Review not found." }, { status: 404 });
    } catch (error) {
      return reviewErrorResponse(error, "Could not record findings.");
    }
  },
};

const finishReviewTool: BoundThreadTool = {
  name: "d7_review_finish",
  description:
    "Finish (or fail) a reviewer's pass on a Dockyard 7 cloud review with a summary and optional full Markdown report. Auto-closes the review when all reviewers finish with no open/accepted findings.",
  annotations: { idempotentHint: true, destructiveHint: false },
  inputSchema: {
    type: "object",
    properties: {
      reviewId: { type: ["string", "integer"], description: "Review id (rev_...)." },
      reviewerId: { type: "integer", minimum: 1 },
      model: { type: "string" },
      subagent: { type: "string" },
      status: { type: "string", enum: ["done", "failed"] },
      summary: { type: "string", maxLength: 4000 },
      reason: { type: "string", maxLength: 2000 },
      reportMarkdown: { type: "string", maxLength: 64000 },
    },
    required: ["reviewId"],
    additionalProperties: false,
  },
  async execute(org, caller, args, context) {
    const id = reviewIdArg(args);
    if (id === null) return Response.json({ error: "reviewId is required." }, { status: 400 });
    try {
      const result = await org.finishCloudReviewReviewer(
        id,
        {
          ...(typeof args.reviewerId === "number"
            ? { reviewerId: Math.trunc(args.reviewerId) }
            : {}),
          ...(typeof args.model === "string" ? { model: args.model } : {}),
          ...(typeof args.subagent === "string" ? { subagent: args.subagent } : {}),
          status: args.status === "failed" ? "failed" : "done",
          ...(typeof args.summary === "string" ? { summary: args.summary } : {}),
          ...(typeof args.reason === "string" ? { reason: args.reason } : {}),
          ...(typeof args.reportMarkdown === "string"
            ? { reportMarkdown: args.reportMarkdown }
            : {}),
        },
        reviewActor(caller, context, args),
        reviewViewer(caller),
      );
      if (!result) return Response.json({ error: "Review not found." }, { status: 404 });
      return Response.json({
        ...result,
        review: stripReviewNumber(result.review),
        ...(result.deferredFilingSkipped > 0
          ? {
              warning: `${result.deferredFilingSkipped} deferred finding(s) were not filed as workstream tasks because no active workstream is linked to this review.`,
            }
          : {}),
      });
    } catch (error) {
      return reviewErrorResponse(error, "Could not finish review.");
    }
  },
};

const triageReviewTool: BoundThreadTool = {
  name: "d7_review_triage",
  description:
    "Triage one or more findings on a Dockyard 7 cloud review: accept, fixed (with commit/where/notes), defer (auto-filed into workstream tasks on close), dismiss, wont_fix, invalid (with evidence), or reopen. Auto-closes when no open or accepted findings remain.",
  annotations: { idempotentHint: true, destructiveHint: false },
  inputSchema: {
    type: "object",
    properties: {
      reviewId: { type: ["string", "integer"], description: "Review id (rev_...)." },
      findingIds: {
        type: "array",
        items: { type: "integer", minimum: 1 },
        minItems: 1,
      },
      decision: {
        type: "string",
        enum: [
          "open",
          "reopen",
          "accept",
          "accepted",
          "fixed",
          "defer",
          "deferred",
          "dismiss",
          "dismissed",
          "wont_fix",
          "invalid",
        ],
      },
      reason: { type: "string", maxLength: 2000 },
      commit: { type: "string", maxLength: 80 },
      where: { type: "string", maxLength: 240 },
      notes: { type: "string", maxLength: 2000 },
      evidence: { type: "string", maxLength: 8000 },
      model: { type: "string" },
    },
    required: ["reviewId", "findingIds", "decision"],
    additionalProperties: false,
  },
  async execute(org, caller, args, context) {
    const id = reviewIdArg(args);
    if (id === null) return Response.json({ error: "reviewId is required." }, { status: 400 });
    const rawIds = Array.isArray(args.findingIds) ? args.findingIds : [];
    const findingIds = rawIds
      .filter((n): n is number => typeof n === "number" && Number.isFinite(n) && n > 0)
      .map((n) => Math.trunc(n));
    const decision = normalizeDecisionAlias(
      typeof args.decision === "string" ? args.decision : null,
    );
    if (findingIds.length === 0 || !decision) {
      return Response.json(
        { error: "findingIds (non-empty) and a valid decision are required." },
        { status: 400 },
      );
    }
    try {
      const result = await org.triageCloudReviewFindings(
        id,
        {
          findingIds,
          decision,
          ...(typeof args.reason === "string" ? { reason: args.reason } : {}),
          ...(typeof args.commit === "string" ? { commit: args.commit } : {}),
          ...(typeof args.where === "string" ? { where: args.where } : {}),
          ...(typeof args.notes === "string" ? { notes: args.notes } : {}),
          ...(typeof args.evidence === "string" ? { evidence: args.evidence } : {}),
        },
        reviewActor(caller, context, args),
        reviewViewer(caller),
      );
      if (!result) return Response.json({ error: "Review not found." }, { status: 404 });
      return Response.json({
        ...result,
        review: stripReviewNumber(result.review),
        ...(result.deferredFilingSkipped > 0
          ? {
              warning: `${result.deferredFilingSkipped} deferred finding(s) were not filed as workstream tasks because no active workstream is linked to this review.`,
            }
          : {}),
      });
    } catch (error) {
      return reviewErrorResponse(error, "Could not triage findings.");
    }
  },
};

const lifecycleReviewTool: BoundThreadTool = {
  name: "d7_review_lifecycle",
  description:
    "Close, reopen, or cancel a Dockyard 7 cloud review. Closing submits any unfiled deferred findings as D7 workstream tasks.",
  annotations: { idempotentHint: true, destructiveHint: false },
  inputSchema: {
    type: "object",
    properties: {
      reviewId: { type: ["string", "integer"], description: "Review id (rev_...)." },
      action: { type: "string", enum: ["close", "reopen", "cancel"] },
      reason: { type: "string", maxLength: 2000 },
    },
    required: ["reviewId", "action"],
    additionalProperties: false,
  },
  async execute(org, caller, args, context) {
    const id = reviewIdArg(args);
    const action = args.action;
    if (id === null || (action !== "close" && action !== "reopen" && action !== "cancel")) {
      return Response.json(
        { error: "reviewId and action (close|reopen|cancel) are required." },
        { status: 400 },
      );
    }
    try {
      const result = await org.lifecycleCloudReview(
        id,
        action,
        typeof args.reason === "string" ? args.reason : undefined,
        reviewActor(caller, context, args),
        reviewViewer(caller),
      );
      if (!result) return Response.json({ error: "Review not found." }, { status: 404 });
      return Response.json({
        ...result,
        review: stripReviewNumber(result.review),
        ...(result.deferredFilingSkipped > 0
          ? {
              warning: `${result.deferredFilingSkipped} deferred finding(s) were not filed as workstream tasks because no active workstream is linked to this review.`,
            }
          : {}),
      });
    } catch (error) {
      return reviewErrorResponse(error, "Could not update review lifecycle.");
    }
  },
};

const respondReviewTool: BoundThreadTool = {
  name: "d7_review_respond",
  description:
    "Post a comment on a Dockyard 7 cloud review (overall, on a finding, or on a walkthrough step/hunk/line), submit a batched review with verdict (comment|request_changes|approve), or read responses (mode: 'list').",
  annotations: { idempotentHint: false, destructiveHint: false },
  inputSchema: {
    type: "object",
    properties: {
      reviewId: { type: ["string", "integer"], description: "Review id (rev_...)." },
      mode: {
        type: "string",
        enum: ["comment", "submit", "list"],
        description:
          "Default 'comment'. Use 'submit' for batched verdict, 'list' to read responses.",
      },
      body: { type: "string", maxLength: 16000 },
      findingId: { type: "integer", minimum: 1 },
      stepIndex: { type: "integer", minimum: 1 },
      hunkId: { type: "string" },
      path: { type: "string" },
      line: { type: "integer", minimum: 1 },
      verdict: { type: "string", enum: ["comment", "request_changes", "approve"] },
      comments: {
        type: "array",
        items: {
          type: "object",
          properties: {
            body: { type: "string", minLength: 1 },
            findingId: { type: "integer", minimum: 1 },
            stepIndex: { type: "integer", minimum: 1 },
            hunkId: { type: "string" },
            path: { type: "string" },
            line: { type: "integer", minimum: 1 },
          },
          required: ["body"],
        },
      },
      unreadOnly: { type: "boolean" },
      markRead: { type: "boolean" },
      asUser: {
        type: "boolean",
        description: "Only set true when recording the user's explicit word.",
      },
      model: { type: "string" },
    },
    required: ["reviewId"],
    additionalProperties: false,
  },
  async execute(org, caller, args, context) {
    const id = reviewIdArg(args);
    if (id === null) return Response.json({ error: "reviewId is required." }, { status: 400 });
    const mode = args.mode === "submit" || args.mode === "list" ? args.mode : "comment";
    const viewer = reviewViewer(caller);
    try {
      if (mode === "list") {
        const result = await org.readCloudReviewResponses(
          id,
          {
            unreadOnly: args.unreadOnly === true,
            markRead: args.markRead === true,
          },
          viewer,
        );
        return result
          ? Response.json({ ...result, review: stripReviewNumber(result.review) })
          : Response.json({ error: "Review not found." }, { status: 404 });
      }
      const actor = reviewActor(caller, context, args, { allowAsUser: true });
      if (mode === "submit") {
        const verdict =
          args.verdict === "approve" ||
          args.verdict === "request_changes" ||
          args.verdict === "comment"
            ? (args.verdict as CloudReviewSubmissionVerdict)
            : "comment";
        const result = await org.submitCloudReview(
          id,
          {
            verdict,
            ...(typeof args.body === "string" ? { comment: args.body } : {}),
            ...(Array.isArray(args.comments)
              ? { comments: args.comments as ReadonlyArray<CloudReviewBatchCommentInput> }
              : {}),
          },
          actor,
          viewer,
        );
        return result
          ? Response.json({ ...result, review: stripReviewNumber(result.review) })
          : Response.json({ error: "Review not found." }, { status: 404 });
      }
      const body = typeof args.body === "string" ? args.body.trim() : "";
      if (!body) return Response.json({ error: "body is required." }, { status: 400 });
      const result = await org.respondCloudReview(
        id,
        {
          body,
          ...(typeof args.findingId === "number" ? { findingId: Math.trunc(args.findingId) } : {}),
          ...(typeof args.stepIndex === "number" ? { stepIndex: Math.trunc(args.stepIndex) } : {}),
          ...(typeof args.hunkId === "string" ? { hunkId: args.hunkId } : {}),
          ...(typeof args.path === "string" ? { path: args.path } : {}),
          ...(typeof args.line === "number" ? { line: Math.trunc(args.line) } : {}),
        },
        actor,
        viewer,
      );
      return result
        ? Response.json({ ...result, review: stripReviewNumber(result.review) })
        : Response.json({ error: "Review not found." }, { status: 404 });
    } catch (error) {
      return reviewErrorResponse(error, "Could not respond to review.");
    }
  },
};

const walkthroughReviewTool: BoundThreadTool = {
  name: "d7_review_walkthrough",
  description:
    "Attach or read a hunk-composed narrative walkthrough for a Dockyard 7 cloud review.",
  annotations: { idempotentHint: true, destructiveHint: false },
  inputSchema: {
    type: "object",
    properties: {
      reviewId: { type: ["string", "integer"], description: "Review id (rev_...)." },
      action: { type: "string", enum: ["get", "set"] },
      overview: { type: "string", maxLength: 4000 },
      otherSummary: { type: "string", maxLength: 4000 },
      steps: {
        type: "array",
        items: {
          type: "object",
          properties: {
            title: { type: "string", minLength: 1 },
            kind: { type: "string", enum: ["core", "supporting", "other"] },
            narrative: { type: "string" },
            hunks: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  hunkId: { type: "string" },
                  path: { type: "string" },
                  startLine: { type: "integer" },
                  endLine: { type: "integer" },
                  note: { type: "string" },
                  diff: { type: "string" },
                  movedFrom: { type: "string" },
                },
              },
            },
          },
          required: ["title"],
        },
      },
    },
    required: ["reviewId"],
    additionalProperties: false,
  },
  async execute(org, caller, args, context) {
    const id = reviewIdArg(args);
    if (id === null) return Response.json({ error: "reviewId is required." }, { status: 400 });
    const action = args.action === "set" || Array.isArray(args.steps) ? "set" : "get";
    const viewer = reviewViewer(caller);
    try {
      if (action === "get") {
        const detail = await org.getCloudReviewDetail(id, viewer);
        return detail
          ? Response.json({
              reviewId: detail.id,
              walkthrough: detail.walkthrough,
            })
          : Response.json({ error: "Review not found." }, { status: 404 });
      }
      if (!Array.isArray(args.steps)) {
        return Response.json(
          { error: "steps array is required to set a walkthrough." },
          { status: 400 },
        );
      }
      const review = await org.setCloudReviewWalkthrough(
        id,
        args as unknown as CloudReviewWalkthroughInput,
        reviewActor(caller, context, args),
        viewer,
      );
      return review
        ? Response.json({ review: stripReviewNumber(review) })
        : Response.json({ error: "Review not found." }, { status: 404 });
    } catch (error) {
      return reviewErrorResponse(error, "Could not update review walkthrough.");
    }
  },
};

const MOVE_ITEMS_ALLOWED_KEYS = new Set([
  "sourceWorkstreamId",
  "destinationWorkstreamId",
  "itemIds",
  "onDependencyConflict",
]);

const moveWorkstreamItemsTool: OrgThreadTool = {
  name: "d7_move_workstream_items",
  allowWithoutThread: true,
  description:
    "Atomically move one or more tasks, checks, or notes from one workstream to another, preserving IDs, status, provenance, claims, and schedules. Cross-workstream task dependencies are rejected unless moved together in the same batch or onDependencyConflict is 'clear'.",
  annotations: { idempotentHint: false, destructiveHint: false },
  inputSchema: {
    type: "object",
    properties: {
      sourceWorkstreamId: { type: "string", minLength: 1 },
      destinationWorkstreamId: { type: "string", minLength: 1 },
      itemIds: {
        type: "array",
        items: { type: "string", minLength: 1 },
        minItems: 1,
        maxItems: MAX_WORKSTREAM_ITEM_MOVE_IDS,
      },
      onDependencyConflict: {
        type: "string",
        enum: [...WORKSTREAM_ITEM_MOVE_DEPENDENCY_MODES],
        description:
          "Default 'reject'; pass 'clear' to detach cross-workstream dependsOnTaskId links.",
      },
    },
    required: ["sourceWorkstreamId", "destinationWorkstreamId", "itemIds"],
    additionalProperties: false,
  },
  async execute(org, caller, args, context) {
    for (const key of Object.keys(args)) {
      if (!MOVE_ITEMS_ALLOWED_KEYS.has(key)) {
        return Response.json({ error: `Unexpected argument: ${key}.` }, { status: 400 });
      }
    }
    const sourceWorkstreamId =
      typeof args.sourceWorkstreamId === "string" ? args.sourceWorkstreamId.trim() : "";
    const destinationWorkstreamId =
      typeof args.destinationWorkstreamId === "string" ? args.destinationWorkstreamId.trim() : "";
    if (!sourceWorkstreamId || !destinationWorkstreamId) {
      return Response.json(
        { error: "sourceWorkstreamId and destinationWorkstreamId are required." },
        { status: 400 },
      );
    }
    if (
      !Array.isArray(args.itemIds) ||
      args.itemIds.length === 0 ||
      !args.itemIds.every((entry): entry is string => typeof entry === "string")
    ) {
      return Response.json(
        { error: "itemIds must be a non-empty array of strings." },
        { status: 400 },
      );
    }
    let onDependencyConflict: WorkstreamItemMoveDependencyMode | undefined;
    if (args.onDependencyConflict !== undefined) {
      if (args.onDependencyConflict !== "reject" && args.onDependencyConflict !== "clear") {
        return Response.json(
          { error: 'onDependencyConflict must be "reject" or "clear".' },
          { status: 400 },
        );
      }
      onDependencyConflict = args.onDependencyConflict;
    }
    const userId = caller?.owner ?? context?.userId?.trim() ?? "";
    if (!userId) {
      return Response.json({ error: "Authenticated user is required." }, { status: 403 });
    }
    const login = caller?.login ?? context?.login?.trim() ?? undefined;
    const displayName = context?.displayName?.trim() || login || userId;
    const avatarUrl = context?.avatarUrl ?? null;
    const machineId = caller?.machine ?? context?.machineId ?? null;
    const result = await org.moveWorkstreamItems(
      sourceWorkstreamId,
      {
        destinationWorkstreamId,
        itemIds: args.itemIds,
        ...(onDependencyConflict !== undefined ? { onDependencyConflict } : {}),
      },
      {
        userId,
        displayName,
        avatarUrl,
        isAdmin: context?.isAdmin === true,
      },
      caller,
      {
        userId,
        displayName,
        avatarUrl,
        ...(login ? { login } : {}),
        environmentId: context?.environmentId ?? null,
        machineId,
      },
    );
    if (!result.ok) {
      return Response.json({ error: result.error }, { status: result.status });
    }
    return Response.json({
      movedItems: result.movedItems,
      clearedDependencyItemIds: result.clearedDependencyItemIds,
      sourceWorkstream: result.sourceWorkstream,
      destinationWorkstream: result.destinationWorkstream,
    });
  },
};

const REORDER_TASKS_ALLOWED_KEYS = new Set([
  "workstreamId",
  "taskIds",
  "beforeTaskId",
  "afterTaskId",
  "position",
]);

const reorderWorkstreamTasksTool: OrgThreadTool = {
  name: "d7_reorder_workstream_tasks",
  allowWithoutThread: true,
  description:
    "Force-order open tasks in a workstream. Pass `taskIds` in top-to-bottom rank order to pin them at the top (or list all open task ids for a total order), or use `beforeTaskId`, `afterTaskId`, or `position`.",
  annotations: { idempotentHint: true, destructiveHint: false },
  inputSchema: {
    type: "object",
    properties: {
      workstreamId: { type: "string", minLength: 1 },
      taskIds: {
        type: "array",
        items: { type: "string", minLength: 1 },
        minItems: 1,
        maxItems: MAX_WORKSTREAM_TASK_REORDER_IDS,
      },
      beforeTaskId: { type: "string", minLength: 1 },
      afterTaskId: { type: "string", minLength: 1 },
      position: { type: "string", enum: ["top", "bottom"] },
    },
    required: ["workstreamId", "taskIds"],
    additionalProperties: false,
  },
  async execute(org, caller, args, context) {
    for (const key of Object.keys(args)) {
      if (!REORDER_TASKS_ALLOWED_KEYS.has(key)) {
        return Response.json({ error: `Unexpected argument: ${key}.` }, { status: 400 });
      }
    }
    const workstreamId = typeof args.workstreamId === "string" ? args.workstreamId.trim() : "";
    if (!workstreamId) {
      return Response.json({ error: "workstreamId is required." }, { status: 400 });
    }
    if (
      !Array.isArray(args.taskIds) ||
      args.taskIds.length === 0 ||
      !args.taskIds.every((entry): entry is string => typeof entry === "string")
    ) {
      return Response.json(
        { error: "taskIds must be a non-empty array of strings." },
        { status: 400 },
      );
    }
    let beforeTaskId: string | null | undefined;
    if (args.beforeTaskId !== undefined) {
      if (args.beforeTaskId === null) {
        beforeTaskId = null;
      } else if (typeof args.beforeTaskId === "string" && args.beforeTaskId.trim().length > 0) {
        beforeTaskId = args.beforeTaskId.trim();
      } else {
        return Response.json(
          { error: "beforeTaskId must be a non-empty string or null." },
          { status: 400 },
        );
      }
    }
    let afterTaskId: string | null | undefined;
    if (args.afterTaskId !== undefined) {
      if (args.afterTaskId === null) {
        afterTaskId = null;
      } else if (typeof args.afterTaskId === "string" && args.afterTaskId.trim().length > 0) {
        afterTaskId = args.afterTaskId.trim();
      } else {
        return Response.json(
          { error: "afterTaskId must be a non-empty string or null." },
          { status: 400 },
        );
      }
    }
    if (
      args.position !== undefined &&
      args.position !== null &&
      args.position !== "top" &&
      args.position !== "bottom"
    ) {
      return Response.json({ error: 'position must be "top" or "bottom".' }, { status: 400 });
    }
    const userId = caller?.owner ?? context?.userId?.trim() ?? "";
    if (!userId) {
      return Response.json({ error: "Authenticated user is required." }, { status: 403 });
    }
    const login = caller?.login ?? context?.login?.trim() ?? undefined;
    const displayName = context?.displayName?.trim() || login || userId;
    const avatarUrl = context?.avatarUrl ?? null;
    const machineId = caller?.machine ?? context?.machineId ?? null;
    const result = await org.reorderWorkstreamTasks(
      workstreamId,
      {
        taskIds: args.taskIds,
        ...(beforeTaskId !== undefined ? { beforeTaskId } : {}),
        ...(afterTaskId !== undefined ? { afterTaskId } : {}),
        ...(args.position !== undefined
          ? { position: args.position as "top" | "bottom" | null }
          : {}),
      },
      { userId, displayName, avatarUrl },
      caller,
      {
        userId,
        displayName,
        avatarUrl,
        ...(login ? { login } : {}),
        environmentId: context?.environmentId ?? null,
        machineId,
      },
    );
    if (!result.ok) {
      return Response.json({ error: result.error }, { status: result.status });
    }
    return Response.json({
      workstream: result.workstream,
      taskIds: result.taskIds,
      itemOrders: result.itemOrders,
      updatedAt: result.updatedAt,
    });
  },
};

const setTaskLinkTool: OrgThreadTool = {
  name: "d7_set_task_link",
  description:
    "Link two filed workstream tasks. taskId blocks, is blocked by, or is related to otherTaskId. Set remove to unlink. Markdown links like [title](/workstreams/ws_…?item=wsi_…) create automatic backlinks.",
  annotations: { idempotentHint: true, destructiveHint: false },
  allowWithoutThread: true,
  inputSchema: {
    type: "object",
    properties: {
      taskId: { type: "string", minLength: 1 },
      otherTaskId: { type: "string", minLength: 1 },
      relation: { type: "string", enum: [...TASK_RELATIONS] },
      remove: { type: "boolean" },
    },
    required: ["taskId", "otherTaskId", "relation"],
    additionalProperties: false,
  },
  async execute(org, caller, args) {
    const input = parseTaskLinkInput(args);
    if (!input) return Response.json({ error: "Invalid task link." }, { status: 400 });
    const result = await org.setTaskLink(input, caller);
    return result.ok
      ? Response.json({
          tasks: result.updates.map(({ item }) => ({ taskId: item.id, links: item.links ?? [] })),
        })
      : Response.json({ error: result.error }, { status: 400 });
  },
};

const suggestCloseWorkstreamTool: BoundThreadTool = {
  name: "d7_suggest_close_workstream",
  description:
    "Suggest closing a workstream when its goal is done, rendering a clickable confirmation card for the user. Clicking it marks the workstream completed and settles all its threads. Fails if any task is still incomplete or any other linked thread is still working.",
  annotations: { idempotentHint: true, destructiveHint: false },
  inputSchema: {
    type: "object",
    properties: {
      workstreamId: {
        type: "string",
        minLength: 1,
        description: "ID of the workstream to suggest closing.",
      },
      summary: {
        type: "string",
        maxLength: 2000,
        description: "Optional concise summary of what was accomplished in this workstream.",
      },
    },
    required: ["workstreamId"],
    additionalProperties: false,
  },
  async execute(org, caller, args) {
    const id = typeof args.workstreamId === "string" ? args.workstreamId.trim() : "";
    if (!id) return Response.json({ error: "workstreamId is required." }, { status: 400 });
    if (args.summary !== undefined && typeof args.summary !== "string") {
      return Response.json({ error: "summary must be a string." }, { status: 400 });
    }
    const result = await org.suggestCloseWorkstream(
      id,
      typeof args.summary === "string" ? { summary: args.summary } : {},
      caller,
    );
    if (!result.ok) {
      return Response.json(
        {
          error: result.error,
          ...(result.incompleteTasks ? { incompleteTasks: result.incompleteTasks } : {}),
          ...(result.workingThreads ? { workingThreads: result.workingThreads } : {}),
          ...(result.hiddenWorkingThreadCount
            ? { hiddenWorkingThreadCount: result.hiddenWorkingThreadCount }
            : {}),
        },
        { status: result.status },
      );
    }
    return Response.json({
      ok: true,
      workstreamCloseSuggestion: result.suggestion,
      message: `Suggested closing workstream "${result.suggestion.title}". Wait for the user to confirm via the card.`,
    });
  },
};

const tools: ReadonlyArray<ThreadTool> = [
  setTaskLinkTool,
  select,
  coordinator,
  eventsTool,
  saveCoordinatorStateTool,
  suggestCloseWorkstreamTool,
  moveWorkstreamItemsTool,
  reorderWorkstreamTasksTool,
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
  requestReviewTool,
  listReviewsTool,
  showReviewTool,
  startReviewTool,
  reportReviewFindingsTool,
  finishReviewTool,
  triageReviewTool,
  lifecycleReviewTool,
  respondReviewTool,
  walkthroughReviewTool,
];
export const threadToolCatalog: ReadonlyArray<DockyardThreadTool> = tools.map(
  ({ execute: _, allowWithoutThread: __, ...tool }) => tool,
);
export const orgToolCatalog: ReadonlyArray<DockyardThreadTool> = tools
  .filter((tool) => tool.allowWithoutThread === true)
  .map(({ execute: _, allowWithoutThread: __, ...tool }) => tool);

export function callThreadTool(
  org: ReturnType<typeof orgStub>,
  caller: Watcher | undefined,
  body: Record<string, unknown> | null,
  context?: ThreadToolContext,
) {
  const tool = tools.find(({ name }) => name === body?.name);
  if (!tool) return Response.json({ error: "Unknown D7 thread tool." }, { status: 404 });
  const args = body?.arguments;
  if (!args || typeof args !== "object" || Array.isArray(args))
    return Response.json({ error: "Expected a tool arguments object." }, { status: 400 });
  if (tool.allowWithoutThread) {
    return tool.execute(org, caller, args as Record<string, unknown>, context);
  }
  if (!caller) {
    return Response.json({ error: "An open thread is required for this tool." }, { status: 400 });
  }
  return tool.execute(org, caller, args as Record<string, unknown>, context);
}
