import {
  DEFAULT_THREAD_ACCESS_MODE,
  isClosedWorkstreamStatus,
  parseWorkstreamCoordinatorModelSelectionInput,
  parseWorkstreamWatchFilter,
  parseTaskLinkInput,
  sanitizeWorkstreamThreadDefaults,
  validateWorkstreamPersistentAgentInput,
  WORKSTREAM_SYNC_BATCH,
  type WorkstreamCoordinatorModelSelection,
  type WorkstreamPersistentAgent,
  type WorkstreamPersistentAgentInput,
  type WorkstreamThreadDefaults,
  type WorkstreamWatchFilter,
} from "@t3tools/contracts/workstreams";
import {
  isWorkstreamPersistentAgentConflictError,
  isWorkstreamPersistentAgentInvalidError,
  stripWorkstreamPersistentAgentErrorPrefix,
} from "../durable-objects/org-do.ts";
import {
  DOCKYARD_THREAD_TOOLS_PATH,
  DOCKYARD_WATCH_HOLD_HEADER,
  THREAD_TOOLS_VERSION,
} from "@t3tools/contracts/dockyardProtocol";
import type { ProjectIconOverride } from "@t3tools/contracts/project";
import { normalizeProjectFaviconDataUrl } from "@t3tools/shared/projectFavicon";
import { orgStub, type AppEnv } from "../env.ts";
import { formatCollaboratorPromptText, formatOrgMemberLabel } from "../lib/message-author.ts";
import {
  isMultiplayerForbiddenError,
  isThreadAccessMode,
  isThreadAccessRequestedRole,
  isWorkstreamItemKind,
  isWorkstreamStatus,
  isWorkstreamTaskPriority,
  isWorkstreamTemplate,
  validateWorkstreamItemPriority,
  validateWorkstreamItemProjectRepos,
  validateWorkstreamItemStatus,
  validateWorkstreamItemTags,
  validateWorkstreamTaskSchedulePatch,
  WORKSTREAM_TASK_PRIORITIES,
  type WorkstreamTaskSchedulePatch,
} from "../lib/multiplayer.ts";
import type {
  ThreadAccessMode,
  ThreadAccessRequestedRole,
  ThreadAccessSummary,
  WorkstreamCheckStatus,
  WorkstreamStatus,
  WorkstreamTaskPriority,
  WorkstreamTaskStatus,
  WorkstreamTemplate,
} from "../lib/multiplayer-types.ts";
import { hasDockyardPermission } from "../lib/permissions.ts";
import type { CloudSession } from "../lib/session.ts";
import { handleDockyardMemoryRoutes } from "./dockyard-memory-routes.ts";
import { handleDockyardProjectRoutes } from "./dockyard-project-routes.ts";
import { handleDockyardReviewGuideRoutes } from "./dockyard-review-guide-routes.ts";
import { handleDockyardReviewRoutes } from "./dockyard-review-routes.ts";
import {
  machineStub,
  requestingMachineId,
  readOwnerThreadForkSource,
  readViewableThread,
  recordOwnerOfflineHandoff,
  resolveOwnerMachine,
} from "./machines.ts";

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "private, no-store",
    },
  });
}

function parseStringArray(value: unknown): ReadonlyArray<string> | null {
  if (!Array.isArray(value)) return null;
  if (!value.every((entry) => typeof entry === "string")) return null;
  return value;
}

async function readOptionalJsonObject(request: Request): Promise<Record<string, unknown> | null> {
  const rawBody = await request.text();
  if (rawBody.trim().length === 0) return {};
  try {
    const parsed = JSON.parse(rawBody);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function parseOptionalTaskFields(
  body: Record<string, unknown>,
  kind: "task" | "check" | "note" = "task",
):
  | {
      readonly ok: true;
      readonly priority?: WorkstreamTaskPriority | null;
      readonly tags?: ReadonlyArray<string> | null;
      readonly projectRepos?: ReadonlyArray<string> | null;
      readonly prompt?: string | null;
      readonly provenance?: unknown;
      readonly schedule?: WorkstreamTaskSchedulePatch | null;
      readonly autoFileAfterMs?: number | null;
    }
  | { readonly ok: false; readonly error: string } {
  let priority: WorkstreamTaskPriority | null | undefined;
  if (body.priority !== undefined) {
    const checked = validateWorkstreamItemPriority(kind, body.priority);
    if (!checked.ok) {
      return { ok: false, error: checked.error };
    }
    priority = checked.priority;
  }

  let tags: ReadonlyArray<string> | null | undefined;
  if (body.tags !== undefined) {
    const checked = validateWorkstreamItemTags(kind, body.tags);
    if (!checked.ok) {
      return { ok: false, error: checked.error };
    }
    tags = checked.tags;
  }

  let projectRepos: ReadonlyArray<string> | null | undefined;
  if (body.projectRepos !== undefined) {
    const checked = validateWorkstreamItemProjectRepos(kind, body.projectRepos);
    if (!checked.ok) {
      return { ok: false, error: checked.error };
    }
    projectRepos = checked.projectRepos;
  }

  let prompt: string | null | undefined;
  if (body.prompt !== undefined) {
    if (body.prompt !== null && typeof body.prompt !== "string") {
      return { ok: false, error: "prompt must be a string or null." };
    }
    prompt = body.prompt;
  }

  let provenance: unknown;
  const hasProvenance = body.provenance !== undefined;
  if (hasProvenance) {
    if (
      body.provenance !== null &&
      (typeof body.provenance !== "object" || Array.isArray(body.provenance))
    ) {
      return { ok: false, error: "provenance must be an object or null." };
    }
    provenance = body.provenance;
  }

  let schedule: WorkstreamTaskSchedulePatch | null | undefined;
  if (body.schedule !== undefined) {
    if (body.schedule === null) {
      schedule = null;
    } else {
      const checked = validateWorkstreamTaskSchedulePatch(body.schedule);
      if (!checked.ok) {
        return { ok: false, error: checked.error };
      }
      schedule = checked.patch;
    }
  }

  let autoFileAfterMs: number | null | undefined;
  if (body.autoFileAfterMs !== undefined) {
    if (body.autoFileAfterMs === null) {
      autoFileAfterMs = null;
    } else if (
      typeof body.autoFileAfterMs === "number" &&
      Number.isFinite(body.autoFileAfterMs) &&
      body.autoFileAfterMs >= 0
    ) {
      autoFileAfterMs = Math.floor(body.autoFileAfterMs);
    } else {
      return { ok: false, error: "autoFileAfterMs must be a non-negative number or null." };
    }
  }

  return {
    ok: true,
    ...(priority !== undefined ? { priority } : {}),
    ...(tags !== undefined ? { tags } : {}),
    ...(projectRepos !== undefined ? { projectRepos } : {}),
    ...(prompt !== undefined ? { prompt } : {}),
    ...(hasProvenance ? { provenance } : {}),
    ...(schedule !== undefined ? { schedule } : {}),
    ...(autoFileAfterMs !== undefined ? { autoFileAfterMs } : {}),
  };
}

export async function handleDockyardMultiplayerRoutes(
  request: Request,
  env: AppEnv,
  session: CloudSession,
): Promise<Response | null> {
  const url = new URL(request.url);
  const { pathname } = url;
  const method = request.method.toUpperCase();
  const canWrite = hasDockyardPermission(session, "threads:write");
  const displayName = formatOrgMemberLabel({
    userId: session.userId,
    displayName: session.displayName,
    githubLogin: session.githubLogin,
  });
  const orgDo = orgStub(env, session.orgId);
  // The page asks for overviews wherever it reads threads. An agent's requests look the same
  // otherwise, and overviews would fill its context.
  const threadReader = {
    userId: session.userId,
    userLogin: session.githubLogin,
    canWrite,
    withOverviews: url.searchParams.get("overviews") === "1",
  };

  const reviewGuideResponse = await handleDockyardReviewGuideRoutes(request, env, session);
  if (reviewGuideResponse) return reviewGuideResponse;

  const reviewResponse = await handleDockyardReviewRoutes(request, env, session);
  if (reviewResponse) return reviewResponse;

  const projectResponse = await handleDockyardProjectRoutes(request, env, session);
  if (projectResponse) return projectResponse;

  const memoryResponse = await handleDockyardMemoryRoutes(request, env, session);
  if (memoryResponse) return memoryResponse;

  const watcher = request.headers.get("X-D7-Thread-Id")?.trim();
  const machine =
    session.sessionMethod === "machine-proxy" ? await requestingMachineId(request) : null;
  const source =
    machine && watcher && watcher.length <= 256
      ? { machine, watcher, owner: session.userId, login: session.githubLogin }
      : undefined;
  const triggeringEnvironmentId = request.headers.get("X-D7-Environment-Id")?.trim() || null;
  const eventOrigin = {
    userId: session.userId,
    displayName,
    avatarUrl: session.avatarUrl,
    login: session.githubLogin,
    environmentId: triggeringEnvironmentId,
    machineId: source?.machine ?? machine ?? null,
  };

  if (pathname === DOCKYARD_THREAD_TOOLS_PATH) {
    if (!machine) return json({ error: "A linked machine is required." }, 403);
    const { callThreadTool, legacyCatalog, transactTool } = await import("../transact/tools.ts");
    if (method === "GET") {
      return json({
        tools:
          url.searchParams.get("v") === THREAD_TOOLS_VERSION
            ? [transactTool]
            : legacyCatalog(source !== undefined),
      });
    }
    if (method === "POST") {
      return callThreadTool(
        orgDo,
        {
          userId: session.userId,
          login: session.githubLogin,
          displayName,
          avatarUrl: session.avatarUrl,
          isAdmin: session.isAdmin,
          canWrite,
          machineId: machine,
          environmentId: triggeringEnvironmentId,
          threadId: source?.watcher ?? null,
          ...(session.misplacedActions ? { misplaced: session.misplacedActions } : {}),
        },
        await readOptionalJsonObject(request),
      );
    }
    return json({ error: "Method not allowed." }, 405);
  }

  const watchMatch = /^\/api\/dockyard\/workstreams\/([^/]+)\/watch$/.exec(pathname);
  if (watchMatch?.[1]) {
    if (method !== "PUT" && method !== "DELETE") return json({ error: "Method not allowed." }, 405);
    if (!canWrite || !source)
      return json({ error: "A thread on a linked machine with write access is required." }, 403);
    let filter: WorkstreamWatchFilter | undefined;
    if (method === "PUT") {
      const body = await readOptionalJsonObject(request);
      if (body === null) {
        return json({ error: "Expected a JSON object body." }, 400);
      }
      const parsed = parseWorkstreamWatchFilter(body);
      if (!parsed.ok) return json({ error: parsed.error }, 400);
      filter = parsed.filter;
    }
    const wsId = decodeURIComponent(watchMatch[1]);
    const result = await orgDo.setWorkstreamWatch(wsId, source, method === "PUT", filter);
    if (!result) return json({ error: "Active workstream not found." }, 404);
    const syncHeader = await orgDo.syncMachineWatchHolds(
      source.owner,
      source.machine,
      source.watcher,
    );
    const response = json(result);
    if (syncHeader !== null) {
      response.headers.set(
        DOCKYARD_WATCH_HOLD_HEADER,
        encodeURIComponent(JSON.stringify(syncHeader)),
      );
    }
    return response;
  }

  // GET /api/dockyard/workstreams/:id/events
  const eventsMatch = /^\/api\/dockyard\/workstreams\/([^/]+)\/events$/.exec(pathname);
  if (eventsMatch?.[1]) {
    if (method !== "GET") return json({ error: "Method not allowed." }, 405);
    const wsId = decodeURIComponent(eventsMatch[1]);
    const rawSinceSeq = url.searchParams.get("sinceSeq");
    const rawLimit = url.searchParams.get("limit");
    const parsedSinceSeq = rawSinceSeq !== null ? Number(rawSinceSeq) : undefined;
    const parsedLimit = rawLimit !== null ? Number(rawLimit) : undefined;
    const result = await orgDo.listWorkstreamEvents(
      wsId,
      { userId: session.userId, userLogin: session.githubLogin, canWrite },
      {
        ...(parsedSinceSeq !== undefined && Number.isFinite(parsedSinceSeq)
          ? { sinceSeq: Math.max(0, Math.floor(parsedSinceSeq)) }
          : {}),
        ...(parsedLimit !== undefined && Number.isFinite(parsedLimit)
          ? { limit: Math.max(1, Math.min(200, Math.floor(parsedLimit))) }
          : {}),
      },
    );
    return result ? json(result, 200) : json({ error: "Workstream not found." }, 404);
  }

  // PUT / DELETE /api/dockyard/workstreams/:id/coordinator
  const coordinatorMatch = /^\/api\/dockyard\/workstreams\/([^/]+)\/coordinator$/.exec(pathname);
  if (coordinatorMatch?.[1]) {
    if (method !== "PUT" && method !== "DELETE") return json({ error: "Method not allowed." }, 405);
    if (!canWrite) return json({ error: "Forbidden: write permission required." }, 403);
    const wsId = decodeURIComponent(coordinatorMatch[1]);
    if (method === "DELETE") {
      const cleared = await orgDo.setWorkstreamCoordinator(wsId, null, threadReader, source);
      return cleared ? json(cleared, 200) : json({ error: "Workstream not found." }, 404);
    }
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const threadId = typeof body?.threadId === "string" ? body.threadId.trim() : "";
    if (!threadId) return json({ error: "threadId is required." }, 400);
    const rawEnvironmentId =
      typeof body?.environmentId === "string" ? body.environmentId.trim() || null : null;
    const rawTitle = typeof body?.title === "string" ? body.title.trim() : "";
    const rawBranch = typeof body?.branch === "string" ? body.branch.trim() || null : null;
    const rawAvatarSeed =
      typeof body?.avatarSeed === "string" ? body.avatarSeed.trim() || null : null;
    let modelSelection: WorkstreamCoordinatorModelSelection | null | undefined;
    if (body?.modelSelection !== undefined) {
      const parsed = parseWorkstreamCoordinatorModelSelectionInput(
        body.modelSelection,
        "modelSelection",
      );
      if (!parsed.ok) return json({ error: parsed.error }, 400);
      modelSelection = parsed.value;
    }

    const existingAccess = await orgDo
      .getThreadAccess(threadId, session.userId, canWrite, session.githubLogin)
      .catch(() => null);
    if (existingAccess && existingAccess.ownerUserId !== session.userId) {
      return json({ error: "Only the thread owner can assign it as coordinator." }, 403);
    }
    const wsDetail = await orgDo.getWorkstream(wsId, threadReader);
    if (!wsDetail || isClosedWorkstreamStatus(wsDetail.workstream.status)) {
      return json({ error: "Active workstream not found." }, 404);
    }

    const resolvedMachine =
      (source?.machine
        ? { machineId: source.machine, environmentId: rawEnvironmentId }
        : await resolveOwnerMachine(env, session.userId, {
            environmentId: rawEnvironmentId,
            threadId,
          }).catch(() => null)) ?? null;
    const resolvedEnvironmentId =
      rawEnvironmentId ?? resolvedMachine?.environmentId ?? existingAccess?.environmentId ?? null;

    await orgDo
      .updateThreadAccess({
        threadId,
        environmentId: resolvedEnvironmentId,
        title: rawTitle || existingAccess?.title || `${wsDetail.workstream.title} Coordinator`,
        actingUserId: session.userId,
        actingDisplayName: displayName,
        actingAvatarUrl: session.avatarUrl,
        actingCanWrite: canWrite,
        actingUserLogin: session.githubLogin,
        ...(!existingAccess ? { accessMode: DEFAULT_THREAD_ACCESS_MODE } : {}),
        addCollaboratorUserIds: wsDetail.workstream.participantUserIds,
        addCollaboratorTeamIds: wsDetail.workstream.participantTeamIds,
      })
      .catch(() => null);

    const assigned = await orgDo.setWorkstreamCoordinator(
      wsId,
      {
        threadId,
        environmentId: resolvedEnvironmentId,
        ...(rawTitle ? { title: rawTitle } : {}),
        branch: rawBranch,
        avatarSeed: rawAvatarSeed,
        ...(modelSelection !== undefined ? { modelSelection } : {}),
        ownerUserId: session.userId,
        ownerDisplayName: displayName,
        ownerAvatarUrl: session.avatarUrl,
        ownerLogin: session.githubLogin,
        machineId: resolvedMachine?.machineId ?? null,
      },
      threadReader,
      source,
    );
    return assigned ? json(assigned, 200) : json({ error: "Active workstream not found." }, 404);
  }

  // GET /api/dockyard/machines/status — server-side org machine online/offline statuses
  if (pathname === "/api/dockyard/machines/status") {
    if (method !== "GET") {
      return json({ error: "Method not allowed." }, 405);
    }
    const machines = await orgDo.listMachineStatuses(session.userId);
    if (machines === null) {
      return json({ error: "Forbidden." }, 403);
    }
    return json({ machines }, 200);
  }

  // GET /api/dockyard/live/ws — live org presence + workstream/ACL push WebSocket
  if (pathname === "/api/dockyard/live/ws") {
    if (method !== "GET") {
      return json({ error: "Method not allowed." }, 405);
    }
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return json({ error: "Expected WebSocket upgrade." }, 426);
    }
    return orgDo.fetch("https://org.internal/live/ws", {
      headers: {
        Upgrade: "websocket",
        "X-D7-User-Id": session.userId,
        "X-D7-Session-Id": session.sessionId,
        "X-D7-Display-Name": encodeURIComponent(displayName),
        "X-D7-Avatar-Url": session.avatarUrl ?? "",
        "X-D7-Can-Write": canWrite ? "1" : "0",
        "X-D7-User-Login": encodeURIComponent(session.githubLogin ?? ""),
      },
    });
  }

  // GET /api/dockyard/tasks
  if (pathname === "/api/dockyard/tasks") {
    if (method !== "GET") return json({ error: "Method not allowed." }, 405);
    const workstreamIdParam = url.searchParams.get("workstreamId")?.trim() || null;
    const statusParam = url.searchParams.get("status")?.trim() || null;
    const priorityParam = url.searchParams.get("priority")?.trim() || null;
    const tagParams = url.searchParams
      .getAll("tag")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0)
      .slice(0, 20);
    const projectRepoParam =
      (url.searchParams.get("projectRepo") ?? url.searchParams.get("project"))?.trim() || null;
    const rawSearchParam =
      (url.searchParams.get("search") ?? url.searchParams.get("q"))?.trim() || null;
    const searchParam = rawSearchParam ? rawSearchParam.slice(0, 200) : null;
    const linkedThreadIdParam = url.searchParams.get("linkedThreadId")?.trim() || null;
    const VALID_TASK_FILTERS = new Set([
      "ready",
      "scheduled",
      "claimed",
      "todo",
      "in_progress",
      "review",
      "done",
      "all",
    ]);
    if (statusParam !== null && !VALID_TASK_FILTERS.has(statusParam)) {
      return json(
        {
          error:
            "Invalid status filter. Expected one of: ready, scheduled, claimed, todo, in_progress, review, done, all.",
        },
        400,
      );
    }
    if (
      priorityParam !== null &&
      priorityParam !== "none" &&
      !isWorkstreamTaskPriority(priorityParam)
    ) {
      return json(
        {
          error: `Invalid priority filter. Expected one of: ${WORKSTREAM_TASK_PRIORITIES.join(", ")}, none.`,
        },
        400,
      );
    }
    const filters =
      workstreamIdParam !== null ||
      statusParam !== null ||
      priorityParam !== null ||
      tagParams.length > 0 ||
      projectRepoParam !== null ||
      searchParam !== null ||
      linkedThreadIdParam !== null
        ? {
            ...(workstreamIdParam !== null ? { workstreamId: workstreamIdParam } : {}),
            ...(statusParam !== null
              ? {
                  status: statusParam as
                    | "ready"
                    | "scheduled"
                    | "claimed"
                    | "todo"
                    | "in_progress"
                    | "review"
                    | "done"
                    | "all",
                }
              : {}),
            ...(priorityParam !== null
              ? { priority: priorityParam as WorkstreamTaskPriority | "none" }
              : {}),
            ...(tagParams.length > 0 ? { tags: tagParams } : {}),
            ...(projectRepoParam !== null ? { projectRepo: projectRepoParam } : {}),
            ...(searchParam !== null ? { search: searchParam } : {}),
            ...(linkedThreadIdParam !== null ? { linkedThreadId: linkedThreadIdParam } : {}),
          }
        : undefined;
    const result = await orgDo.listOrgTasks(session.userId, filters);
    return json(result, 200);
  }

  // POST /api/dockyard/tasks/suggest
  if (pathname === "/api/dockyard/tasks/suggest") {
    if (method !== "POST") return json({ error: "Method not allowed." }, 405);
    if (!canWrite) return json({ error: "Forbidden: write permission required." }, 403);
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return json({ error: "Invalid JSON body." }, 400);
    }
    const rawTitle = typeof body.title === "string" ? body.title.trim() : "";
    if (!rawTitle) {
      return json({ error: "title is required." }, 400);
    }
    if (body.body !== undefined && typeof body.body !== "string") {
      return json({ error: "body must be a string." }, 400);
    }
    if (body.summary !== undefined && typeof body.summary !== "string") {
      return json({ error: "summary must be a string." }, 400);
    }
    const resolvedBody =
      typeof body.body === "string"
        ? body.body
        : typeof body.summary === "string"
          ? body.summary
          : undefined;
    const rawWorkstreamId = typeof body.workstreamId === "string" ? body.workstreamId.trim() : "";
    if (!rawWorkstreamId) {
      return json(
        {
          error:
            'workstreamId is required. Look in d7.workstreams.list for an appropriate existing workstream for the project, or create a project-specific workstream with d7.workstreams.create (never a generic "Team Backlog"), then retry with its workstreamId.',
        },
        400,
      );
    }
    const taskFields = parseOptionalTaskFields(body);
    if (!taskFields.ok) {
      return json({ error: taskFields.error }, 400);
    }

    try {
      const created = await orgDo.suggestTask(
        {
          workstreamId: rawWorkstreamId,
          title: rawTitle,
          ...(resolvedBody !== undefined ? { body: resolvedBody } : {}),
          ...(taskFields.priority !== undefined ? { priority: taskFields.priority } : {}),
          ...(taskFields.tags !== undefined ? { tags: taskFields.tags } : {}),
          ...(taskFields.projectRepos !== undefined
            ? { projectRepos: taskFields.projectRepos }
            : {}),
          ...(taskFields.prompt !== undefined ? { prompt: taskFields.prompt } : {}),
          ...(taskFields.provenance !== undefined ? { provenance: taskFields.provenance } : {}),
          ...(taskFields.schedule !== undefined ? { schedule: taskFields.schedule } : {}),
          ...(taskFields.autoFileAfterMs !== undefined
            ? { autoFileAfterMs: taskFields.autoFileAfterMs }
            : {}),
          author: {
            userId: session.userId,
            displayName,
            avatarUrl: session.avatarUrl,
          },
        },
        source,
        eventOrigin,
      );
      if (!created) {
        return json({ error: "Workstream not found." }, 404);
      }
      if (created.item.filingState !== "pending" && typeof orgDo.recordMentions === "function") {
        const mentionText = [created.item.title, created.item.body].filter(Boolean).join("\n");
        if (mentionText.length > 0) {
          await orgDo
            .recordMentions({
              actorUserId: session.userId,
              actorDisplayName: displayName,
              actorAvatarUrl: session.avatarUrl,
              actorLogin: session.githubLogin,
              actorCanWrite: canWrite,
              targetKind: "workstream",
              workstreamId: created.workstream.id,
              workstreamItemId: created.item.id,
              targetTitle: created.workstream.title,
              text: mentionText,
            })
            .catch(() => undefined);
        }
      }
      return json(created, 201);
    } catch (err) {
      return json({ error: err instanceof Error ? err.message : "Invalid task suggestion." }, 400);
    }
  }

  // GET /api/dockyard/catch-up
  if (pathname === "/api/dockyard/catch-up") {
    if (method !== "GET") return json({ error: "Method not allowed." }, 405);
    const workstreams = await orgDo.catchUp(
      {
        workstreamId: url.searchParams.get("workstreamId"),
        threadId: url.searchParams.get("threadId"),
      },
      { userId: session.userId, userLogin: session.githubLogin, canWrite },
    );
    if (!workstreams) return json({ error: "Workstream not found." }, 404);
    return json({ workstreams }, 200);
  }

  // GET / POST /api/dockyard/workstreams
  if (pathname === "/api/dockyard/workstreams") {
    if (method === "GET") {
      if (url.searchParams.get("include") === "details") {
        const ids = url.searchParams.getAll("id");
        if (!ids.length || ids.length > WORKSTREAM_SYNC_BATCH)
          return json({ error: "Invalid workstream batch." }, 400);
        return json({ details: await orgDo.syncWorkstreams(ids, threadReader) });
      }
      const teamSlug = url.searchParams.get("teamSlug") ?? url.searchParams.get("team");
      const workstreams =
        url.searchParams.get("include") === "threads"
          ? await orgDo.listWorkstreamsWithThreads(teamSlug, {
              userId: session.userId,
              userLogin: session.githubLogin,
              canWrite,
            })
          : await orgDo.listWorkstreams(teamSlug);
      return json({ workstreams }, 200);
    }
    if (method === "POST") {
      if (!canWrite) return json({ error: "Forbidden: write permission required." }, 403);
      const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
      if (!body || typeof body !== "object") {
        return json({ error: "Invalid JSON body." }, 400);
      }
      if (typeof body.title !== "string" || body.title.trim().length === 0) {
        return json({ error: "title is required." }, 400);
      }
      if (body.goal !== undefined && typeof body.goal !== "string") {
        return json({ error: "goal must be a string." }, 400);
      }
      let status: WorkstreamStatus | undefined;
      if (body.status !== undefined) {
        if (!isWorkstreamStatus(body.status)) {
          return json({ error: "Invalid workstream status." }, 400);
        }
        status = body.status;
      }
      let template: WorkstreamTemplate | undefined;
      if (body.template !== undefined) {
        if (!isWorkstreamTemplate(body.template)) {
          return json({ error: "Invalid workstream template." }, 400);
        }
        template = body.template;
      }
      const teamId =
        typeof body.teamId === "string" ? body.teamId : body.teamId === null ? null : undefined;
      const teamSlug =
        typeof body.teamSlug === "string"
          ? body.teamSlug
          : body.teamSlug === null
            ? null
            : undefined;
      let participantUserIds: ReadonlyArray<string> | undefined;
      if (body.participantUserIds !== undefined) {
        const parsed = parseStringArray(body.participantUserIds);
        if (!parsed) {
          return json({ error: "participantUserIds must be an array of strings." }, 400);
        }
        participantUserIds = parsed;
      }
      let participantTeamIds: ReadonlyArray<string> | undefined;
      if (body.participantTeamIds !== undefined) {
        const parsed = parseStringArray(body.participantTeamIds);
        if (!parsed) {
          return json({ error: "participantTeamIds must be an array of strings." }, 400);
        }
        participantTeamIds = parsed;
      }
      let projectRepos: ReadonlyArray<string> | undefined;
      if (body.projectRepos !== undefined) {
        const parsed = parseStringArray(body.projectRepos);
        if (!parsed) {
          return json({ error: "projectRepos must be an array of strings." }, 400);
        }
        projectRepos = parsed;
      }
      let threadDefaults: WorkstreamThreadDefaults | null | undefined;
      if (body.threadDefaults !== undefined) {
        if (
          body.threadDefaults !== null &&
          (typeof body.threadDefaults !== "object" || Array.isArray(body.threadDefaults))
        ) {
          return json({ error: "threadDefaults must be an object or null." }, 400);
        }
        threadDefaults =
          body.threadDefaults === null
            ? null
            : sanitizeWorkstreamThreadDefaults(body.threadDefaults);
      }
      let coordinatorModelSelection: WorkstreamCoordinatorModelSelection | null | undefined;
      if (body.coordinatorModelSelection !== undefined) {
        const parsed = parseWorkstreamCoordinatorModelSelectionInput(
          body.coordinatorModelSelection,
          "coordinatorModelSelection",
        );
        if (!parsed.ok) return json({ error: parsed.error }, 400);
        coordinatorModelSelection = parsed.value;
      }
      let persistentAgent: WorkstreamPersistentAgent | null | undefined;
      let persistentAgentExplicitSlug = false;
      if (body.persistentAgent !== undefined) {
        const checked = validateWorkstreamPersistentAgentInput(body.persistentAgent, {
          title: body.title,
          goal: typeof body.goal === "string" ? body.goal : "",
        });
        if (!checked.ok) {
          return json({ error: checked.error }, 400);
        }
        persistentAgent = checked.value;
        persistentAgentExplicitSlug = checked.explicitSlug;
      }

      try {
        const workstream = await orgDo.createWorkstream({
          title: body.title,
          ...(typeof body.goal === "string" ? { goal: body.goal } : {}),
          ...(status !== undefined ? { status } : {}),
          ...(template !== undefined ? { template } : {}),
          ...(teamId !== undefined ? { teamId } : {}),
          ...(teamSlug !== undefined ? { teamSlug } : {}),
          ...(projectRepos !== undefined ? { projectRepos } : {}),
          ...(threadDefaults !== undefined ? { threadDefaults } : {}),
          ...(coordinatorModelSelection !== undefined ? { coordinatorModelSelection } : {}),
          ...(persistentAgent !== undefined
            ? { persistentAgent, persistentAgentExplicitSlug }
            : {}),
          ...(participantUserIds !== undefined ? { participantUserIds } : {}),
          ...(participantTeamIds !== undefined ? { participantTeamIds } : {}),
          createdByUserId: session.userId,
        });

        return json({ workstream }, 201);
      } catch (err) {
        if (isWorkstreamPersistentAgentConflictError(err)) {
          return json({ error: stripWorkstreamPersistentAgentErrorPrefix(err) }, 409);
        }
        throw err;
      }
    }
    return json({ error: "Method not allowed." }, 405);
  }

  // PUT /api/dockyard/workstreams/:id/participants
  const wsParticipantsMatch = /^\/api\/dockyard\/workstreams\/([^/]+)\/participants$/.exec(
    pathname,
  );
  if (wsParticipantsMatch?.[1]) {
    if (method !== "PUT") return json({ error: "Method not allowed." }, 405);
    if (!canWrite) return json({ error: "Forbidden: write permission required." }, 403);
    const wsId = decodeURIComponent(wsParticipantsMatch[1]);
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== "object") {
      return json({ error: "Invalid JSON body." }, 400);
    }
    const fields = [
      "participantUserIds",
      "participantTeamIds",
      "addUserIds",
      "removeUserIds",
      "addTeamIds",
      "removeTeamIds",
    ] as const;
    const parsedFields: Partial<Record<(typeof fields)[number], ReadonlyArray<string>>> = {};
    for (const field of fields) {
      if (body[field] !== undefined) {
        const parsed = parseStringArray(body[field]);
        if (!parsed) {
          return json({ error: `${field} must be an array of strings.` }, 400);
        }
        parsedFields[field] = parsed;
      }
    }
    const workstream = await orgDo.updateWorkstreamParticipants(wsId, parsedFields, source);
    if (!workstream) {
      return json({ error: "Workstream not found." }, 404);
    }
    return json({ workstream }, 200);
  }

  if (pathname === "/api/dockyard/tasks/link" && method === "POST") {
    if (!canWrite) return json({ error: "Write access required." }, 403);
    const input = parseTaskLinkInput(await readOptionalJsonObject(request));
    if (!input) return json({ error: "Invalid task link." }, 400);
    const result = await orgDo.setTaskLink(input, source);
    return json(result, result.ok ? 200 : 400);
  }

  // POST /api/dockyard/workstreams/:id/tasks/reorder
  const wsReorderTasksMatch = /^\/api\/dockyard\/workstreams\/([^/]+)\/tasks\/reorder$/.exec(
    pathname,
  );
  if (wsReorderTasksMatch?.[1]) {
    if (method !== "POST") return json({ error: "Method not allowed." }, 405);
    if (!canWrite) return json({ error: "Forbidden: write permission required." }, 403);
    const wsId = decodeURIComponent(wsReorderTasksMatch[1]);
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return json({ error: "Invalid JSON body." }, 400);
    }
    const taskIds = parseStringArray(body.taskIds);
    if (!taskIds || taskIds.length === 0) {
      return json({ error: "taskIds must be a non-empty array of strings." }, 400);
    }
    if (
      body.beforeTaskId !== undefined &&
      body.beforeTaskId !== null &&
      typeof body.beforeTaskId !== "string"
    ) {
      return json({ error: "beforeTaskId must be a string or null." }, 400);
    }
    if (
      body.afterTaskId !== undefined &&
      body.afterTaskId !== null &&
      typeof body.afterTaskId !== "string"
    ) {
      return json({ error: "afterTaskId must be a string or null." }, 400);
    }
    if (
      body.position !== undefined &&
      body.position !== null &&
      body.position !== "top" &&
      body.position !== "bottom"
    ) {
      return json({ error: 'position must be "top" or "bottom".' }, 400);
    }
    const result = await orgDo.reorderWorkstreamTasks(
      wsId,
      {
        taskIds,
        ...(body.beforeTaskId !== undefined
          ? { beforeTaskId: body.beforeTaskId as string | null }
          : {}),
        ...(body.afterTaskId !== undefined
          ? { afterTaskId: body.afterTaskId as string | null }
          : {}),
        ...(body.position !== undefined
          ? { position: body.position as "top" | "bottom" | null }
          : {}),
      },
      {
        userId: session.userId,
        displayName,
        avatarUrl: session.avatarUrl,
      },
      source,
      eventOrigin,
    );
    if (!result.ok) {
      return json({ error: result.error }, result.status);
    }
    return json(
      {
        workstream: result.workstream,
        taskIds: result.taskIds,
        itemOrders: result.itemOrders,
        updatedAt: result.updatedAt,
      },
      200,
    );
  }

  // POST /api/dockyard/workstreams/:id/items/move
  const wsMoveItemsMatch = /^\/api\/dockyard\/workstreams\/([^/]+)\/items\/move$/.exec(pathname);
  if (wsMoveItemsMatch?.[1]) {
    if (method !== "POST") return json({ error: "Method not allowed." }, 405);
    if (!canWrite) return json({ error: "Forbidden: write permission required." }, 403);
    const wsId = decodeURIComponent(wsMoveItemsMatch[1]);
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return json({ error: "Invalid JSON body." }, 400);
    }
    const destinationWorkstreamId =
      typeof body.destinationWorkstreamId === "string" ? body.destinationWorkstreamId.trim() : "";
    if (!destinationWorkstreamId) {
      return json({ error: "destinationWorkstreamId must be a non-empty string." }, 400);
    }
    const itemIds = parseStringArray(body.itemIds);
    if (!itemIds || itemIds.length === 0) {
      return json({ error: "itemIds must be a non-empty array of strings." }, 400);
    }
    if (
      body.onDependencyConflict !== undefined &&
      body.onDependencyConflict !== null &&
      body.onDependencyConflict !== "reject" &&
      body.onDependencyConflict !== "clear"
    ) {
      return json({ error: 'onDependencyConflict must be "reject" or "clear".' }, 400);
    }
    const result = await orgDo.moveWorkstreamItems(
      wsId,
      {
        destinationWorkstreamId,
        itemIds,
        ...(body.onDependencyConflict !== undefined
          ? { onDependencyConflict: body.onDependencyConflict as "reject" | "clear" | null }
          : {}),
      },
      {
        userId: session.userId,
        displayName,
        avatarUrl: session.avatarUrl,
        isAdmin: session.isAdmin,
      },
      source,
      eventOrigin,
    );
    if (!result.ok) {
      return json({ error: result.error }, result.status);
    }
    return json(
      {
        movedItems: result.movedItems,
        clearedDependencyItemIds: result.clearedDependencyItemIds,
        sourceWorkstream: result.sourceWorkstream,
        destinationWorkstream: result.destinationWorkstream,
      },
      200,
    );
  }

  // POST /api/dockyard/workstreams/:id/items
  const wsItemsMatch = /^\/api\/dockyard\/workstreams\/([^/]+)\/items$/.exec(pathname);
  if (wsItemsMatch?.[1]) {
    if (method !== "POST") return json({ error: "Method not allowed." }, 405);
    if (!canWrite) return json({ error: "Forbidden: write permission required." }, 403);
    const wsId = decodeURIComponent(wsItemsMatch[1]);
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== "object") {
      return json({ error: "Invalid JSON body." }, 400);
    }
    if (!isWorkstreamItemKind(body.kind)) {
      return json({ error: "kind must be one of: task, check, note." }, 400);
    }
    const rawTitle = typeof body.title === "string" ? body.title.trim() : "";
    const rawBody = typeof body.body === "string" ? body.body.trim() : "";
    if (body.body !== undefined && typeof body.body !== "string") {
      return json({ error: "body must be a string." }, 400);
    }
    if (body.kind === "note") {
      if (!rawTitle && !rawBody) {
        return json({ error: "Note requires a title or body." }, 400);
      }
    } else if (!rawTitle) {
      return json({ error: "title is required." }, 400);
    }
    const statusCheck = validateWorkstreamItemStatus(body.kind, body.status, {
      defaultWhenUndefined: true,
    });
    if (!statusCheck.ok) {
      return json({ error: statusCheck.error }, 400);
    }
    const taskFields = parseOptionalTaskFields(body, body.kind);
    if (!taskFields.ok) {
      return json({ error: taskFields.error }, 400);
    }

    let created;
    try {
      created = await orgDo.addWorkstreamItem(
        wsId,
        {
          kind: body.kind,
          title: rawTitle,
          body: rawBody,
          status: statusCheck.status,
          ...(taskFields.priority !== undefined ? { priority: taskFields.priority } : {}),
          ...(taskFields.tags !== undefined ? { tags: taskFields.tags } : {}),
          ...(taskFields.projectRepos !== undefined
            ? { projectRepos: taskFields.projectRepos }
            : {}),
          ...(taskFields.prompt !== undefined ? { prompt: taskFields.prompt } : {}),
          ...(taskFields.provenance !== undefined ? { provenance: taskFields.provenance } : {}),
          ...(taskFields.schedule !== undefined ? { schedule: taskFields.schedule } : {}),
          ...(taskFields.autoFileAfterMs !== undefined
            ? { autoFileAfterMs: taskFields.autoFileAfterMs }
            : {}),
          author: {
            userId: session.userId,
            displayName,
            avatarUrl: session.avatarUrl,
          },
        },
        source,
        eventOrigin,
      );
    } catch (err) {
      return json({ error: err instanceof Error ? err.message : "Invalid workstream item." }, 400);
    }
    if (!created) {
      return json({ error: "Workstream not found." }, 404);
    }
    const mentionText = [created.item.title, created.item.body].filter(Boolean).join("\n");
    const mentions =
      created.item.filingState !== "pending" &&
      mentionText.length > 0 &&
      typeof orgDo.recordMentions === "function"
        ? await orgDo
            .recordMentions({
              actorUserId: session.userId,
              actorDisplayName: displayName,
              actorAvatarUrl: session.avatarUrl,
              actorLogin: session.githubLogin,
              actorCanWrite: canWrite,
              targetKind: "workstream",
              workstreamId: wsId,
              workstreamItemId: created.item.id,
              targetTitle: created.workstream.title,
              text: mentionText,
            })
            .catch(() => ({ notified: [], uninvited: [] }))
        : { notified: [], uninvited: [] };
    return json({ ...created, mentions }, 201);
  }

  // POST /api/dockyard/workstreams/:id/items/:itemId/(hold|file|claim|release|snooze|pause|complete)
  const wsItemActionMatch =
    /^\/api\/dockyard\/workstreams\/([^/]+)\/items\/([^/]+)\/(hold|file|claim|release|snooze|pause|complete)$/.exec(
      pathname,
    );
  if (wsItemActionMatch?.[1] && wsItemActionMatch[2] && wsItemActionMatch[3]) {
    if (method !== "POST") return json({ error: "Method not allowed." }, 405);
    if (!canWrite) return json({ error: "Forbidden: write permission required." }, 403);
    const wsId = decodeURIComponent(wsItemActionMatch[1]);
    const itemId = decodeURIComponent(wsItemActionMatch[2]);
    const action = wsItemActionMatch[3];
    const actor = {
      userId: session.userId,
      displayName,
      avatarUrl: session.avatarUrl,
    };

    if (action === "hold") {
      const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return json({ error: "Invalid JSON body." }, 400);
      }
      if (typeof body.paused !== "boolean") {
        return json({ error: "paused must be a boolean." }, 400);
      }
      let resumeAfterMs: number | undefined;
      if (body.resumeAfterMs !== undefined) {
        if (
          typeof body.resumeAfterMs !== "number" ||
          !Number.isFinite(body.resumeAfterMs) ||
          body.resumeAfterMs <= 0
        ) {
          return json({ error: "resumeAfterMs must be a positive number." }, 400);
        }
        resumeAfterMs = body.resumeAfterMs;
      }
      const res = await orgDo.holdPendingTaskSuggestion(wsId, itemId, session.userId, {
        paused: body.paused,
        ...(resumeAfterMs !== undefined ? { resumeAfterMs } : {}),
      });
      if (!res.ok) return json({ error: res.error }, res.status);
      return json({ item: res.item, workstream: res.workstream, task: res.task }, 200);
    }

    if (action === "file") {
      const body = await readOptionalJsonObject(request);
      if (!body) return json({ error: "Invalid JSON body." }, 400);
      if (body.autoFile !== undefined && typeof body.autoFile !== "boolean") {
        return json({ error: "autoFile must be a boolean." }, 400);
      }
      const autoFile = body.autoFile === true;
      let schedulePatch: WorkstreamTaskSchedulePatch | null | undefined;
      if (body.schedule !== undefined) {
        if (body.schedule === null) {
          schedulePatch = null;
        } else {
          const checked = validateWorkstreamTaskSchedulePatch(body.schedule);
          if (!checked.ok) return json({ error: checked.error }, 400);
          schedulePatch = checked.patch;
        }
      }
      const res = await orgDo.filePendingTaskSuggestion(
        wsId,
        itemId,
        session.userId,
        schedulePatch,
        source,
        eventOrigin,
        autoFile ? { autoFile: true } : undefined,
      );
      if (!res.ok) {
        return json(
          {
            error: res.error,
            ...(res.autoFileAt !== undefined ? { autoFileAt: res.autoFileAt } : {}),
            ...(res.serverNow !== undefined ? { serverNow: res.serverNow } : {}),
          },
          res.status,
        );
      }
      const mentionText = [res.item.title, res.item.body].filter(Boolean).join("\n");
      if (mentionText.length > 0 && typeof orgDo.recordMentions === "function") {
        await orgDo
          .recordMentions({
            actorUserId: session.userId,
            actorDisplayName: displayName,
            actorAvatarUrl: session.avatarUrl,
            actorLogin: session.githubLogin,
            actorCanWrite: canWrite,
            targetKind: "workstream",
            workstreamId: wsId,
            workstreamItemId: res.item.id,
            targetTitle: res.workstream.title,
            text: mentionText,
          })
          .catch(() => undefined);
      }
      return json({ item: res.item, workstream: res.workstream, task: res.task }, 200);
    }

    if (action === "claim") {
      const body = await readOptionalJsonObject(request);
      if (!body) return json({ error: "Invalid JSON body." }, 400);
      if (
        body.linkedThreadId !== undefined &&
        body.linkedThreadId !== null &&
        typeof body.linkedThreadId !== "string"
      ) {
        return json({ error: "linkedThreadId must be a string or null." }, 400);
      }
      if (
        body.linkedEnvironmentId !== undefined &&
        body.linkedEnvironmentId !== null &&
        typeof body.linkedEnvironmentId !== "string"
      ) {
        return json({ error: "linkedEnvironmentId must be a string or null." }, 400);
      }
      if (body.forceTakeover !== undefined && typeof body.forceTakeover !== "boolean") {
        return json({ error: "forceTakeover must be a boolean." }, 400);
      }
      const res = await orgDo.claimWorkstreamTask(
        wsId,
        itemId,
        actor,
        {
          ...(body.linkedThreadId !== undefined
            ? { linkedThreadId: body.linkedThreadId as string | null }
            : {}),
          ...(body.linkedEnvironmentId !== undefined
            ? { linkedEnvironmentId: body.linkedEnvironmentId as string | null }
            : {}),
          ...(typeof body.forceTakeover === "boolean" ? { forceTakeover: body.forceTakeover } : {}),
        },
        source,
      );
      if (!res.ok) {
        if ("conflict" in res && res.conflict) {
          return json({ error: res.error, conflict: true, claimedBy: res.claimedBy }, 409);
        }
        return json({ error: res.error }, res.status);
      }
      return json({ item: res.item, workstream: res.workstream, task: res.task }, 200);
    }

    if (action === "release") {
      const res = await orgDo.releaseWorkstreamTask(wsId, itemId, actor, session.isAdmin, source);
      if (!res.ok) return json({ error: res.error }, res.status);
      return json({ item: res.item, workstream: res.workstream, task: res.task }, 200);
    }

    if (action === "snooze") {
      const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return json({ error: "Invalid JSON body." }, 400);
      }
      if (typeof body.untilMs !== "number" || !Number.isFinite(body.untilMs)) {
        return json({ error: "untilMs must be a valid timestamp." }, 400);
      }
      const res = await orgDo.snoozeWorkstreamTask(wsId, itemId, body.untilMs, source);
      if (!res.ok) return json({ error: res.error }, res.status);
      return json({ item: res.item, workstream: res.workstream, task: res.task }, 200);
    }

    if (action === "pause") {
      const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return json({ error: "Invalid JSON body." }, 400);
      }
      if (typeof body.paused !== "boolean") {
        return json({ error: "paused must be a boolean." }, 400);
      }
      const res = await orgDo.pauseWorkstreamTask(wsId, itemId, body.paused, source);
      if (!res.ok) return json({ error: res.error }, res.status);
      return json({ item: res.item, workstream: res.workstream, task: res.task }, 200);
    }

    // action === "complete"
    const body = await readOptionalJsonObject(request);
    if (!body) return json({ error: "Invalid JSON body." }, 400);
    if (
      body.outcomeSummary !== undefined &&
      body.outcomeSummary !== null &&
      typeof body.outcomeSummary !== "string"
    ) {
      return json({ error: "outcomeSummary must be a string or null." }, 400);
    }
    const res = await orgDo.completeWorkstreamTask(
      wsId,
      itemId,
      actor,
      body.outcomeSummary !== undefined
        ? { outcomeSummary: body.outcomeSummary as string | null }
        : undefined,
      source,
    );
    if (!res.ok) return json({ error: res.error }, res.status);
    return json(
      {
        item: res.item,
        workstream: res.workstream,
        task: res.task,
        activatedTasks: res.activatedTasks,
      },
      200,
    );
  }

  // PATCH / DELETE /api/dockyard/workstreams/:id/items/:itemId
  const wsItemMatch = /^\/api\/dockyard\/workstreams\/([^/]+)\/items\/([^/]+)$/.exec(pathname);
  if (wsItemMatch?.[1] && wsItemMatch[2]) {
    const wsId = decodeURIComponent(wsItemMatch[1]);
    const itemId = decodeURIComponent(wsItemMatch[2]);
    if (method === "PATCH") {
      if (!canWrite) return json({ error: "Forbidden: write permission required." }, 403);
      const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
      if (!body || typeof body !== "object") {
        return json({ error: "Invalid JSON body." }, 400);
      }
      if (body.title !== undefined && typeof body.title !== "string") {
        return json({ error: "title must be a string." }, 400);
      }
      if (body.body !== undefined && typeof body.body !== "string") {
        return json({ error: "body must be a string." }, 400);
      }
      if (body.status !== undefined && body.status !== null && typeof body.status !== "string") {
        return json({ error: "status must be a string or null." }, 400);
      }
      const taskFields = parseOptionalTaskFields(body);
      if (!taskFields.ok) {
        return json({ error: taskFields.error }, 400);
      }
      try {
        const updated = await orgDo.updateWorkstreamItem(
          wsId,
          itemId,
          {
            ...(typeof body.title === "string" ? { title: body.title } : {}),
            ...(typeof body.body === "string" ? { body: body.body } : {}),
            ...(body.status !== undefined
              ? { status: body.status as WorkstreamTaskStatus | WorkstreamCheckStatus | null }
              : {}),
            ...(taskFields.priority !== undefined ? { priority: taskFields.priority } : {}),
            ...(taskFields.tags !== undefined ? { tags: taskFields.tags } : {}),
            ...(taskFields.projectRepos !== undefined
              ? { projectRepos: taskFields.projectRepos }
              : {}),
            ...(taskFields.prompt !== undefined ? { prompt: taskFields.prompt } : {}),
            ...(taskFields.provenance !== undefined ? { provenance: taskFields.provenance } : {}),
            ...(taskFields.schedule !== undefined ? { schedule: taskFields.schedule } : {}),
            ...(taskFields.autoFileAfterMs !== undefined
              ? { autoFileAfterMs: taskFields.autoFileAfterMs }
              : {}),
          },
          {
            userId: session.userId,
            displayName,
            avatarUrl: session.avatarUrl,
            isAdmin: session.isAdmin,
          },
          source,
          eventOrigin,
        );
        if (!updated) {
          return json({ error: "Workstream item not found." }, 404);
        }
        const hasTextUpdate = typeof body.title === "string" || typeof body.body === "string";
        const mentionText = [updated.item.title, updated.item.body].filter(Boolean).join("\n");
        const mentions =
          updated.item.filingState !== "pending" &&
          hasTextUpdate &&
          mentionText.length > 0 &&
          typeof orgDo.recordMentions === "function"
            ? await orgDo
                .recordMentions({
                  actorUserId: session.userId,
                  actorDisplayName: displayName,
                  actorAvatarUrl: session.avatarUrl,
                  actorLogin: session.githubLogin,
                  actorCanWrite: canWrite,
                  targetKind: "workstream",
                  workstreamId: wsId,
                  workstreamItemId: updated.item.id,
                  targetTitle: updated.workstream.title,
                  text: mentionText,
                })
                .catch(() => ({ notified: [], uninvited: [] }))
            : { notified: [], uninvited: [] };
        return json({ ...updated, mentions }, 200);
      } catch (err) {
        if (isMultiplayerForbiddenError(err)) {
          return json(
            {
              error:
                err instanceof Error
                  ? err.message
                  : "Forbidden: cannot update this workstream item.",
            },
            403,
          );
        }
        return json(
          { error: err instanceof Error ? err.message : "Invalid workstream item update." },
          400,
        );
      }
    }
    if (method === "DELETE") {
      if (!canWrite) return json({ error: "Forbidden: write permission required." }, 403);
      try {
        const removed = await orgDo.deleteWorkstreamItem(
          wsId,
          itemId,
          {
            userId: session.userId,
            isAdmin: session.isAdmin,
          },
          source,
        );
        if (!removed) {
          return json({ error: "Workstream item not found." }, 404);
        }
        return json({ deleted: true, ...removed }, 200);
      } catch (err) {
        if (isMultiplayerForbiddenError(err)) {
          return json(
            {
              error:
                err instanceof Error
                  ? err.message
                  : "Forbidden: cannot delete this workstream item.",
            },
            403,
          );
        }
        throw err;
      }
    }
    return json({ error: "Method not allowed." }, 405);
  }

  // POST /api/dockyard/workstreams/:id/threads
  const wsThreadsMatch = /^\/api\/dockyard\/workstreams\/([^/]+)\/threads$/.exec(pathname);
  if (wsThreadsMatch?.[1]) {
    if (method !== "POST") return json({ error: "Method not allowed." }, 405);
    if (!canWrite) return json({ error: "Forbidden: write permission required." }, 403);
    const wsId = decodeURIComponent(wsThreadsMatch[1]);
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== "object") {
      return json({ error: "Invalid JSON body." }, 400);
    }
    if (typeof body.threadId !== "string" || body.threadId.trim().length === 0) {
      return json({ error: "threadId is required." }, 400);
    }
    if (body.shareWithWorkstream !== undefined && typeof body.shareWithWorkstream !== "boolean") {
      return json({ error: "shareWithWorkstream must be a boolean." }, 400);
    }
    let requestedAccessMode: ThreadAccessMode | undefined;
    if (body.accessMode !== undefined) {
      if (!isThreadAccessMode(body.accessMode)) {
        return json({ error: "accessMode must be private, org_view, or org_collaborate." }, 400);
      }
      requestedAccessMode = body.accessMode;
    }
    const threadId = body.threadId.trim();
    const existingAccess = await orgDo
      .getThreadAccess(threadId, session.userId, canWrite, session.githubLogin)
      .catch(() => null);
    if (existingAccess && existingAccess.myRole === "none") {
      return json({ error: "Thread not found." }, 404);
    }
    const resolvedEnvironmentId =
      typeof body.environmentId === "string"
        ? body.environmentId
        : (existingAccess?.environmentId ?? null);
    const rawTitle = typeof body.title === "string" ? body.title : "";

    const wsDetail = await orgDo.getWorkstream(wsId);
    if (!wsDetail) {
      return json({ error: "Workstream not found." }, 404);
    }
    let sharedAccess: ThreadAccessSummary | null = null;
    if (!existingAccess || existingAccess.ownerUserId === session.userId) {
      sharedAccess = await orgDo
        .updateThreadAccess({
          threadId,
          environmentId: resolvedEnvironmentId,
          ...(rawTitle.trim().length > 0 ? { title: rawTitle } : {}),
          actingUserId: session.userId,
          actingDisplayName: displayName,
          actingAvatarUrl: session.avatarUrl,
          actingCanWrite: canWrite,
          actingUserLogin: session.githubLogin,
          ...(requestedAccessMode !== undefined
            ? { accessMode: requestedAccessMode }
            : !existingAccess
              ? { accessMode: DEFAULT_THREAD_ACCESS_MODE }
              : {}),
          addCollaboratorUserIds: wsDetail.workstream.participantUserIds,
          addCollaboratorTeamIds: wsDetail.workstream.participantTeamIds,
        })
        .catch(() => null);
    }

    const ownerUserId =
      sharedAccess?.ownerUserId ??
      existingAccess?.ownerUserId ??
      (typeof body.ownerUserId === "string" && body.ownerUserId.trim().length > 0
        ? body.ownerUserId.trim()
        : session.userId);
    const ownerDisplayName =
      sharedAccess?.ownerDisplayName ??
      existingAccess?.ownerDisplayName ??
      (typeof body.ownerDisplayName === "string" && body.ownerDisplayName.trim().length > 0
        ? body.ownerDisplayName.trim()
        : displayName);

    const linked = await orgDo.linkWorkstreamThread(
      wsId,
      {
        threadId,
        followLaunch: body.followLaunch === true,
        environmentId: resolvedEnvironmentId,
        title: rawTitle,
        ownerUserId,
        ownerDisplayName,
        branch: typeof body.branch === "string" ? body.branch : null,
      },
      threadReader,
      source,
    );
    if (!linked) {
      return json({ error: "Workstream not found." }, 404);
    }
    if (sharedAccess) {
      sharedAccess =
        (await orgDo
          .getThreadAccess(threadId, session.userId, canWrite, session.githubLogin)
          .catch(() => null)) ?? sharedAccess;
    }
    const response = json({ ...linked, ...(sharedAccess ? { access: sharedAccess } : {}) }, 200);
    if (body.followLaunch === true && source) {
      const syncHeader = await orgDo.syncMachineWatchHolds(
        source.owner,
        source.machine,
        source.watcher,
      );
      if (syncHeader !== null) {
        response.headers.set(
          DOCKYARD_WATCH_HOLD_HEADER,
          encodeURIComponent(JSON.stringify(syncHeader)),
        );
      }
    }
    return response;
  }

  // DELETE /api/dockyard/workstreams/:id/threads/:threadId
  const wsThreadMatch = /^\/api\/dockyard\/workstreams\/([^/]+)\/threads\/([^/]+)$/.exec(pathname);
  if (wsThreadMatch?.[1] && wsThreadMatch[2]) {
    if (method !== "DELETE") return json({ error: "Method not allowed." }, 405);
    if (!canWrite) return json({ error: "Forbidden: write permission required." }, 403);
    const wsId = decodeURIComponent(wsThreadMatch[1]);
    const threadId = decodeURIComponent(wsThreadMatch[2]);
    const unlinked = await orgDo.unlinkWorkstreamThread(wsId, threadId, threadReader, source);
    if (!unlinked) {
      return json({ error: "Workstream not found." }, 404);
    }
    return json(unlinked, 200);
  }

  // POST /api/dockyard/workstreams/:id/close
  const wsCloseMatch = /^\/api\/dockyard\/workstreams\/([^/]+)\/close$/.exec(pathname);
  if (wsCloseMatch?.[1]) {
    if (method !== "POST") return json({ error: "Method not allowed." }, 405);
    if (!canWrite) return json({ error: "Forbidden: write permission required." }, 403);
    const wsId = decodeURIComponent(wsCloseMatch[1]);
    const result = await orgDo.closeWorkstream(
      wsId,
      { userId: session.userId, userLogin: session.githubLogin, canWrite },
      source,
    );
    if (!result.ok) {
      return json(
        {
          error: result.error,
          ...(result.incompleteTasks ? { incompleteTasks: result.incompleteTasks } : {}),
          ...(result.workingThreads ? { workingThreads: result.workingThreads } : {}),
          ...(result.hiddenWorkingThreadCount
            ? { hiddenWorkingThreadCount: result.hiddenWorkingThreadCount }
            : {}),
        },
        result.status,
      );
    }
    return json(
      {
        workstream: result.workstream,
        settledThreadIds: result.settledThreadIds,
        unsettledThreads: result.unsettledThreads,
        threadsToSettle: result.threadsToSettle,
      },
      200,
    );
  }

  // POST /api/dockyard/workstreams/:id/merge
  const wsMergeMatch = /^\/api\/dockyard\/workstreams\/([^/]+)\/merge$/.exec(pathname);
  if (wsMergeMatch?.[1]) {
    if (method !== "POST") return json({ error: "Method not allowed." }, 405);
    if (!canWrite) return json({ error: "Forbidden: write permission required." }, 403);
    const wsId = decodeURIComponent(wsMergeMatch[1]);
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const sourceIds = parseStringArray(body?.workstreamIds);
    if (!sourceIds || sourceIds.length === 0 || sourceIds.includes(wsId)) {
      return json({ error: "workstreamIds must name the other workstreams to merge." }, 400);
    }
    try {
      const merged = await orgDo.mergeWorkstreams(
        wsId,
        sourceIds,
        { ...threadReader, displayName, avatarUrl: session.avatarUrl },
        source,
      );
      if (!merged) return json({ error: "Workstream not found." }, 404);
      return json(merged, 200);
    } catch (err) {
      if (!isMultiplayerForbiddenError(err)) throw err;
      return json({ error: (err as Error).message }, 403);
    }
  }

  // GET / PATCH / DELETE /api/dockyard/workstreams/:id
  const wsMatch = /^\/api\/dockyard\/workstreams\/([^/]+)$/.exec(pathname);
  if (wsMatch?.[1]) {
    const wsId = decodeURIComponent(wsMatch[1]);
    if (method === "GET") {
      const acknowledgeObserved = url.searchParams.get("acknowledgeObserved") === "1";
      const detail = await orgDo.getWorkstream(
        wsId,
        threadReader,
        source,
        acknowledgeObserved ? { acknowledgeObserved: true } : undefined,
      );
      if (!detail) return json({ error: "Workstream not found." }, 404);
      return json(detail, 200);
    }
    if (method === "PATCH") {
      if (!canWrite) return json({ error: "Forbidden: write permission required." }, 403);
      const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
      if (!body || typeof body !== "object") {
        return json({ error: "Invalid JSON body." }, 400);
      }
      if (body.title !== undefined && (typeof body.title !== "string" || !body.title.trim())) {
        return json({ error: "title must be a non-empty string." }, 400);
      }
      if (body.goal !== undefined && typeof body.goal !== "string") {
        return json({ error: "goal must be a string." }, 400);
      }
      if (body.status !== undefined && !isWorkstreamStatus(body.status)) {
        return json({ error: "Invalid workstream status." }, 400);
      }
      if (body.template !== undefined && !isWorkstreamTemplate(body.template)) {
        return json({ error: "Invalid workstream template." }, 400);
      }
      let projectRepos: ReadonlyArray<string> | undefined;
      if (body.projectRepos !== undefined) {
        const parsed = parseStringArray(body.projectRepos);
        if (!parsed) {
          return json({ error: "projectRepos must be an array of strings." }, 400);
        }
        projectRepos = parsed;
      }
      let threadDefaults: WorkstreamThreadDefaults | null | undefined;
      if (body.threadDefaults !== undefined) {
        if (
          body.threadDefaults !== null &&
          (typeof body.threadDefaults !== "object" || Array.isArray(body.threadDefaults))
        ) {
          return json({ error: "threadDefaults must be an object or null." }, 400);
        }
        threadDefaults =
          body.threadDefaults === null
            ? null
            : sanitizeWorkstreamThreadDefaults(body.threadDefaults);
      }
      let coordinatorModelSelection: WorkstreamCoordinatorModelSelection | null | undefined;
      if (body.coordinatorModelSelection !== undefined) {
        const parsed = parseWorkstreamCoordinatorModelSelectionInput(
          body.coordinatorModelSelection,
          "coordinatorModelSelection",
        );
        if (!parsed.ok) return json({ error: parsed.error }, 400);
        coordinatorModelSelection = parsed.value;
      }
      let persistentAgentPatch: WorkstreamPersistentAgentInput | null | undefined;
      if (body.persistentAgent !== undefined) {
        if (
          body.persistentAgent !== null &&
          (typeof body.persistentAgent !== "object" || Array.isArray(body.persistentAgent))
        ) {
          return json({ error: "persistentAgent must be an object or null." }, 400);
        }
        persistentAgentPatch = body.persistentAgent as WorkstreamPersistentAgentInput | null;
      }
      try {
        const updated = await orgDo.updateWorkstream(
          wsId,
          {
            ...(typeof body.title === "string" ? { title: body.title } : {}),
            ...(typeof body.goal === "string" ? { goal: body.goal } : {}),
            ...(isWorkstreamStatus(body.status) ? { status: body.status } : {}),
            ...(isWorkstreamTemplate(body.template) ? { template: body.template } : {}),
            ...(projectRepos !== undefined ? { projectRepos } : {}),
            ...(threadDefaults !== undefined ? { threadDefaults } : {}),
            ...(coordinatorModelSelection !== undefined ? { coordinatorModelSelection } : {}),
            ...(persistentAgentPatch !== undefined
              ? { persistentAgent: persistentAgentPatch }
              : {}),
            ...(body.teamId !== undefined
              ? { teamId: typeof body.teamId === "string" ? body.teamId : null }
              : {}),
            ...(body.teamSlug !== undefined
              ? { teamSlug: typeof body.teamSlug === "string" ? body.teamSlug : null }
              : {}),
          },
          source,
        );
        if (!updated) return json({ error: "Workstream not found." }, 404);
        return json({ workstream: updated }, 200);
      } catch (err) {
        if (isWorkstreamPersistentAgentInvalidError(err)) {
          return json({ error: stripWorkstreamPersistentAgentErrorPrefix(err) }, 400);
        }
        if (isWorkstreamPersistentAgentConflictError(err)) {
          return json({ error: stripWorkstreamPersistentAgentErrorPrefix(err) }, 409);
        }
        throw err;
      }
    }
    if (method === "DELETE") {
      if (!canWrite) return json({ error: "Forbidden: write permission required." }, 403);
      const deleted = await orgDo.deleteWorkstream(wsId);
      if (!deleted) return json({ error: "Workstream not found." }, 404);
      return json({ deleted: true, workstreamId: wsId }, 200);
    }
    return json({ error: "Method not allowed." }, 405);
  }

  // GET / POST /api/dockyard/mentions
  if (pathname === "/api/dockyard/mentions") {
    if (method === "GET") {
      const unreadParam = url.searchParams.get("unreadOnly");
      const unreadOnly = unreadParam === "1" || unreadParam === "true";
      const limitParam = url.searchParams.get("limit");
      const parsedLimit = limitParam ? Number(limitParam) : undefined;
      const limit =
        parsedLimit !== undefined && Number.isFinite(parsedLimit) && parsedLimit > 0
          ? Math.floor(parsedLimit)
          : undefined;
      const result = await orgDo.listMentions(session.userId, {
        unreadOnly,
        ...(limit !== undefined ? { limit } : {}),
      });
      return json({ mentions: result.mentions, unreadCount: result.unreadCount }, 200);
    }
    if (method === "POST") {
      if (!canWrite) return json({ error: "Forbidden: write permission required." }, 403);
      const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
      if (!body || typeof body !== "object") {
        return json({ error: "Invalid JSON body." }, 400);
      }
      if (body.targetKind !== "thread" && body.targetKind !== "workstream") {
        return json({ error: "targetKind must be thread or workstream." }, 400);
      }
      if (typeof body.text !== "string") {
        return json({ error: "text must be a string." }, 400);
      }
      const optionalStringFields = [
        "threadId",
        "environmentId",
        "workstreamId",
        "workstreamItemId",
        "targetTitle",
      ] as const;
      for (const field of optionalStringFields) {
        if (body[field] !== undefined && body[field] !== null && typeof body[field] !== "string") {
          return json({ error: `${field} must be a string or null.` }, 400);
        }
      }
      if (body.respectThreadAccess !== undefined && typeof body.respectThreadAccess !== "boolean") {
        return json({ error: "respectThreadAccess must be a boolean." }, 400);
      }
      let addParticipantUserIds: ReadonlyArray<string> | undefined;
      if (body.addParticipantUserIds !== undefined) {
        const parsed = parseStringArray(body.addParticipantUserIds);
        if (!parsed) {
          return json({ error: "addParticipantUserIds must be an array of strings." }, 400);
        }
        addParticipantUserIds = parsed;
      }
      let addParticipantTeamIds: ReadonlyArray<string> | undefined;
      if (body.addParticipantTeamIds !== undefined) {
        const parsed = parseStringArray(body.addParticipantTeamIds);
        if (!parsed) {
          return json({ error: "addParticipantTeamIds must be an array of strings." }, 400);
        }
        addParticipantTeamIds = parsed;
      }

      try {
        const result = await orgDo.recordMentions({
          actorUserId: session.userId,
          actorDisplayName: displayName,
          actorAvatarUrl: session.avatarUrl,
          actorLogin: session.githubLogin,
          actorCanWrite: canWrite,
          targetKind: body.targetKind,
          text: body.text,
          ...(body.threadId !== undefined ? { threadId: body.threadId as string | null } : {}),
          ...(body.environmentId !== undefined
            ? { environmentId: body.environmentId as string | null }
            : {}),
          ...(body.workstreamId !== undefined
            ? { workstreamId: body.workstreamId as string | null }
            : {}),
          ...(body.workstreamItemId !== undefined
            ? { workstreamItemId: body.workstreamItemId as string | null }
            : {}),
          ...(body.targetTitle !== undefined
            ? { targetTitle: body.targetTitle as string | null }
            : {}),
          ...(typeof body.respectThreadAccess === "boolean"
            ? { respectThreadAccess: body.respectThreadAccess }
            : {}),
          ...(addParticipantUserIds !== undefined ? { addParticipantUserIds } : {}),
          ...(addParticipantTeamIds !== undefined ? { addParticipantTeamIds } : {}),
        });
        return json(result, 200);
      } catch (err) {
        if (isMultiplayerForbiddenError(err)) {
          return json(
            {
              error:
                err instanceof Error
                  ? err.message
                  : "Only the thread owner can update access settings.",
            },
            403,
          );
        }
        throw err;
      }
    }
    return json({ error: "Method not allowed." }, 405);
  }

  // POST /api/dockyard/mentions/read
  if (pathname === "/api/dockyard/mentions/read") {
    if (method !== "POST") return json({ error: "Method not allowed." }, 405);
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== "object") {
      return json({ error: "Invalid JSON body." }, 400);
    }
    if (body.all !== undefined && typeof body.all !== "boolean") {
      return json({ error: "all must be a boolean." }, 400);
    }
    if (body.mentionId !== undefined && typeof body.mentionId !== "string") {
      return json({ error: "mentionId must be a string." }, 400);
    }
    if (body.threadId !== undefined && typeof body.threadId !== "string") {
      return json({ error: "threadId must be a string." }, 400);
    }
    if (body.workstreamId !== undefined && typeof body.workstreamId !== "string") {
      return json({ error: "workstreamId must be a string." }, 400);
    }
    let mentionIds: ReadonlyArray<string> | undefined;
    if (body.mentionIds !== undefined) {
      const parsed = parseStringArray(body.mentionIds);
      if (!parsed) {
        return json({ error: "mentionIds must be an array of strings." }, 400);
      }
      mentionIds = parsed;
    }
    const result = await orgDo.markMentionsRead(session.userId, {
      ...(typeof body.all === "boolean" ? { all: body.all } : {}),
      ...(typeof body.mentionId === "string" ? { mentionId: body.mentionId } : {}),
      ...(mentionIds !== undefined ? { mentionIds } : {}),
      ...(typeof body.threadId === "string" ? { threadId: body.threadId } : {}),
      ...(typeof body.workstreamId === "string" ? { workstreamId: body.workstreamId } : {}),
    });
    return json({ ok: true, unreadCount: result.unreadCount }, 200);
  }

  // GET /api/dockyard/access-requests
  if (pathname === "/api/dockyard/access-requests") {
    if (method !== "GET") return json({ error: "Method not allowed." }, 405);
    const requests = await orgDo.listAccessRequests(session.userId);
    return json({ requests }, 200);
  }

  // GET /api/dockyard/prompt-suggestions
  if (pathname === "/api/dockyard/prompt-suggestions") {
    if (method !== "GET") return json({ error: "Method not allowed." }, 405);
    const suggestions = await orgDo.listPromptSuggestions(session.userId);
    return json({ suggestions }, 200);
  }

  // POST /api/dockyard/access-requests/:requestId/respond
  const accessRequestRespondMatch = /^\/api\/dockyard\/access-requests\/([^/]+)\/respond$/.exec(
    pathname,
  );
  if (accessRequestRespondMatch?.[1]) {
    if (method !== "POST") return json({ error: "Method not allowed." }, 405);
    const requestId = decodeURIComponent(accessRequestRespondMatch[1]);
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== "object") {
      return json({ error: "Invalid JSON body." }, 400);
    }
    if (body.decision !== "approve" && body.decision !== "decline") {
      return json({ error: "decision must be approve or decline." }, 400);
    }
    try {
      const result = await orgDo.respondThreadAccessRequest({
        requestId,
        actingUserId: session.userId,
        actingDisplayName: displayName,
        actingAvatarUrl: session.avatarUrl,
        actingUserLogin: session.githubLogin,
        actingCanWrite: canWrite,
        decision: body.decision,
      });
      if (!result.ok) {
        return json({ error: result.error }, result.status);
      }
      return json(
        {
          request: result.request,
          ...(result.access ? { access: result.access } : {}),
        },
        200,
      );
    } catch (err) {
      if (isMultiplayerForbiddenError(err)) {
        return json(
          {
            error:
              err instanceof Error
                ? err.message
                : "Only the thread owner can respond to access requests.",
          },
          403,
        );
      }
      throw err;
    }
  }

  // POST /api/dockyard/threads/:threadId/access-request
  const threadAccessRequestMatch = /^\/api\/dockyard\/threads\/([^/]+)\/access-request$/.exec(
    pathname,
  );
  if (threadAccessRequestMatch?.[1]) {
    if (method !== "POST") return json({ error: "Method not allowed." }, 405);
    const threadId = decodeURIComponent(threadAccessRequestMatch[1]);
    const rawBody = await request.text();
    let body: Record<string, unknown> | null = {};
    if (rawBody.trim().length > 0) {
      try {
        const parsed = JSON.parse(rawBody);
        body =
          parsed && typeof parsed === "object" && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)
            : null;
      } catch {
        body = null;
      }
    }
    if (!body) {
      return json({ error: "Invalid JSON body." }, 400);
    }
    if (
      body.environmentId !== undefined &&
      body.environmentId !== null &&
      typeof body.environmentId !== "string"
    ) {
      return json({ error: "environmentId must be a string or null." }, 400);
    }
    let requestedRole: ThreadAccessRequestedRole = "collaborate";
    if (body.requestedRole !== undefined) {
      if (!isThreadAccessRequestedRole(body.requestedRole)) {
        return json({ error: "requestedRole must be view or collaborate." }, 400);
      }
      requestedRole = body.requestedRole;
    }
    const result = await orgDo.requestThreadAccess({
      threadId,
      ...(body.environmentId !== undefined
        ? { environmentId: body.environmentId as string | null }
        : {}),
      requestedRole,
      requesterUserId: session.userId,
      requesterDisplayName: displayName,
      requesterAvatarUrl: session.avatarUrl,
      requesterLogin: session.githubLogin,
      requesterCanWrite: canWrite,
    });
    if (!result.ok) {
      return json({ error: result.error }, result.status);
    }
    return json({ request: result.request }, 200);
  }

  // GET / PUT /api/dockyard/threads/:threadId/access
  const threadAccessMatch = /^\/api\/dockyard\/threads\/([^/]+)\/access$/.exec(pathname);
  if (threadAccessMatch?.[1]) {
    const threadId = decodeURIComponent(threadAccessMatch[1]);
    if (method === "GET") {
      const scopedWorkstreamId = url.searchParams.get("workstreamId")?.trim() || null;
      if (scopedWorkstreamId) {
        const scopedWs = await orgDo.getWorkstream(scopedWorkstreamId);
        if (!scopedWs) {
          return json({ error: "Workstream not found." }, 404);
        }
      }
      const access = await orgDo.getThreadAccess(
        threadId,
        session.userId,
        canWrite,
        session.githubLogin,
      );
      if (!access || access.myRole === "none") {
        return json({ error: "Thread not found." }, 404);
      }
      return json({ access }, 200);
    }
    if (method === "PUT") {
      const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
      if (!body || typeof body !== "object") {
        return json({ error: "Invalid JSON body." }, 400);
      }
      let accessMode: ThreadAccessMode | undefined;
      if (body.accessMode !== undefined) {
        if (!isThreadAccessMode(body.accessMode)) {
          return json({ error: "accessMode must be private, org_view, or org_collaborate." }, 400);
        }
        accessMode = body.accessMode;
      }
      const arrayFields = [
        "collaboratorUserIds",
        "collaboratorTeamIds",
        "addCollaboratorUserIds",
        "removeCollaboratorUserIds",
        "addCollaboratorTeamIds",
        "removeCollaboratorTeamIds",
      ] as const;
      const parsedArrayFields: Partial<
        Record<(typeof arrayFields)[number], ReadonlyArray<string>>
      > = {};
      for (const field of arrayFields) {
        if (body[field] !== undefined) {
          const parsed = parseStringArray(body[field]);
          if (!parsed) {
            return json({ error: `${field} must be an array of strings.` }, 400);
          }
          parsedArrayFields[field] = parsed;
        }
      }
      if (
        body.environmentId !== undefined &&
        body.environmentId !== null &&
        typeof body.environmentId !== "string"
      ) {
        return json({ error: "environmentId must be a string or null." }, 400);
      }
      if (body.title !== undefined && body.title !== null && typeof body.title !== "string") {
        return json({ error: "title must be a string or null." }, 400);
      }
      if (
        body.projectId !== undefined &&
        body.projectId !== null &&
        typeof body.projectId !== "string"
      ) {
        return json({ error: "projectId must be a string or null." }, 400);
      }
      if (
        body.projectTitle !== undefined &&
        body.projectTitle !== null &&
        typeof body.projectTitle !== "string"
      ) {
        return json({ error: "projectTitle must be a string or null." }, 400);
      }
      if (
        body.projectRepoKey !== undefined &&
        body.projectRepoKey !== null &&
        typeof body.projectRepoKey !== "string"
      ) {
        return json({ error: "projectRepoKey must be a string or null." }, 400);
      }
      let parsedProjectIcon: ProjectIconOverride | null | undefined;
      if (body.projectIcon !== undefined) {
        if (body.projectIcon === null) {
          parsedProjectIcon = null;
        } else if (
          typeof body.projectIcon === "object" &&
          !Array.isArray(body.projectIcon) &&
          "kind" in body.projectIcon &&
          ((body.projectIcon as { kind?: unknown }).kind === "lucide" ||
            (body.projectIcon as { kind?: unknown }).kind === "emoji" ||
            (body.projectIcon as { kind?: unknown }).kind === "monogram")
        ) {
          parsedProjectIcon = body.projectIcon as ProjectIconOverride;
        } else {
          return json({ error: "projectIcon must be a valid project icon or null." }, 400);
        }
      }
      let parsedProjectFaviconDataUrl: string | null | undefined;
      if (body.projectFaviconDataUrl !== undefined) {
        if (body.projectFaviconDataUrl === null) {
          parsedProjectFaviconDataUrl = null;
        } else {
          const normalized = normalizeProjectFaviconDataUrl(body.projectFaviconDataUrl);
          if (normalized === null) {
            return json(
              { error: "projectFaviconDataUrl must be a valid image data URL or null." },
              400,
            );
          }
          parsedProjectFaviconDataUrl = normalized;
        }
      }

      try {
        const access = await orgDo.updateThreadAccess({
          threadId,
          actingUserId: session.userId,
          actingDisplayName: displayName,
          actingAvatarUrl: session.avatarUrl,
          actingCanWrite: canWrite,
          actingUserLogin: session.githubLogin,
          ...(body.environmentId !== undefined
            ? { environmentId: body.environmentId as string | null }
            : {}),
          ...(body.title !== undefined ? { title: body.title as string | null } : {}),
          ...(body.projectId !== undefined ? { projectId: body.projectId as string | null } : {}),
          ...(body.projectTitle !== undefined
            ? { projectTitle: body.projectTitle as string | null }
            : {}),
          ...(body.projectRepoKey !== undefined
            ? { projectRepoKey: body.projectRepoKey as string | null }
            : {}),
          ...(parsedProjectIcon !== undefined ? { projectIcon: parsedProjectIcon } : {}),
          ...(parsedProjectFaviconDataUrl !== undefined
            ? { projectFaviconDataUrl: parsedProjectFaviconDataUrl }
            : {}),
          ...(accessMode !== undefined ? { accessMode } : {}),
          ...parsedArrayFields,
        });
        if (access.accessMode === "private" && access.ownerUserId) {
          const allowedUserIdSet = new Set<string>(access.collaboratorUserIds);
          if (access.collaboratorTeamIds.length > 0) {
            const teamIdSet = new Set(access.collaboratorTeamIds);
            const [orgTeams, orgMembers] = await Promise.all([
              orgDo.listTeams().catch(() => []),
              orgDo.listMembers().catch(() => []),
            ]);
            const memberIdByLogin = new Map<string, string>();
            for (const member of orgMembers) {
              const loginKey = member.githubLogin.trim().toLowerCase();
              if (loginKey) memberIdByLogin.set(loginKey, member.userId);
            }
            for (const team of orgTeams) {
              if (!teamIdSet.has(team.teamId)) continue;
              for (const userId of team.memberUserIds) {
                allowedUserIdSet.add(userId);
              }
              for (const login of team.memberLogins) {
                const resolved = memberIdByLogin.get(login.trim().toLowerCase());
                if (resolved) allowedUserIdSet.add(resolved);
              }
            }
          }
          const allowedUserIds = [...allowedUserIdSet];
          await resolveOwnerMachine(env, access.ownerUserId, {
            environmentId: access.environmentId,
            threadId,
          })
            .then(async (machine) => {
              if (!machine) return;
              await machineStub(env, machine.machineId).revokeCollabThreadAccess({
                ownerUserId: access.ownerUserId!,
                threadId,
                ...(allowedUserIds.length > 0 ? { allowedUserIds } : { revokeAll: true }),
              });
            })
            .catch(() => undefined);
        }
        return json({ access }, 200);
      } catch (err) {
        if (isMultiplayerForbiddenError(err)) {
          return json({ error: "Only the thread owner can update access settings." }, 403);
        }
        throw err;
      }
    }
    return json({ error: "Method not allowed." }, 405);
  }

  // GET /api/dockyard/threads/:threadId/workstream-context
  const wsContextMatch = /^\/api\/dockyard\/threads\/([^/]+)\/workstream-context$/.exec(pathname);
  if (wsContextMatch?.[1]) {
    if (method !== "GET") return json({ error: "Method not allowed." }, 405);
    const threadId = decodeURIComponent(wsContextMatch[1]);
    const scopedWorkstreamId = url.searchParams.get("workstreamId")?.trim() || null;
    if (scopedWorkstreamId) {
      const scopedWs = await orgDo.getWorkstream(scopedWorkstreamId);
      if (!scopedWs) {
        return json({ error: "Workstream not found." }, 404);
      }
    }
    const existingAccess = await orgDo
      .getThreadAccess(threadId, session.userId, canWrite, session.githubLogin)
      .catch(() => null);
    if (existingAccess && existingAccess.myRole === "none") {
      return json({ error: "Thread not found." }, 404);
    }
    if (url.searchParams.get("allLinks") === "1") {
      const workstreams = await orgDo.listThreadWorkstreamLinks(threadId);
      return json({ workstreams }, 200);
    }
    const environmentId =
      request.headers.get("X-D7-Environment-Id")?.trim() ||
      url.searchParams.get("environmentId")?.trim() ||
      null;
    const localProjectId = url.searchParams.get("projectId")?.trim() || null;
    const repoCanonicalKey = url.searchParams.get("repo")?.trim() || null;
    const [workstreams, memories, persistentAgents] = await Promise.all([
      orgDo.getThreadWorkstreamContext(threadId, {
        userId: session.userId,
        userLogin: session.githubLogin,
        canWrite,
      }),
      orgDo.getThreadMemoriesContext({
        userId: session.userId,
        environmentId,
        localProjectId,
        repoCanonicalKey,
      }),
      orgDo.getPersistentAgentWorkstreamsContext(threadId),
    ]);
    return json({ workstreams, memories, persistentAgents }, 200);
  }

  // GET /api/dockyard/threads/:threadId/live/ws?environmentId=...
  const liveWsMatch = /^\/api\/dockyard\/threads\/([^/]+)\/live\/ws$/.exec(pathname);
  if (liveWsMatch?.[1]) {
    if (method !== "GET") return json({ error: "Method not allowed." }, 405);
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return json({ error: "Expected WebSocket upgrade." }, 426);
    }
    const threadId = decodeURIComponent(liveWsMatch[1]);
    const access = await orgDo.getThreadAccess(
      threadId,
      session.userId,
      canWrite,
      session.githubLogin,
    );
    if (!access || access.myRole === "none" || !access.ownerUserId) {
      return json({ error: "Thread not found." }, 404);
    }
    const requestedEnvId =
      url.searchParams.get("environmentId")?.trim() || access.environmentId || null;
    const machine = await resolveOwnerMachine(env, access.ownerUserId, {
      environmentId: requestedEnvId,
      threadId,
    });
    if (!machine) {
      return json({ error: "Thread owner's machine not found." }, 404);
    }
    return machineStub(env, machine.machineId).fetch("https://collab.internal/ws", {
      headers: {
        Upgrade: "websocket",
        "X-D7-Thread-Id": threadId,
        "X-D7-Owner-User-Id": access.ownerUserId,
        "X-D7-Owner-Display-Name": encodeURIComponent(
          access.ownerDisplayName || access.ownerUserId,
        ),
        "X-D7-Role": access.myRole,
        "X-D7-User-Id": session.userId,
        "X-D7-Org-Id": session.orgId,
        "X-D7-Session-Id": session.sessionId,
      },
    });
  }

  // POST /api/dockyard/threads/:threadId/suggestions/:suggestionId/resolve
  const suggestionResolveMatch =
    /^\/api\/dockyard\/threads\/([^/]+)\/suggestions\/([^/]+)\/resolve$/.exec(pathname);
  if (suggestionResolveMatch?.[1] && suggestionResolveMatch[2]) {
    if (method !== "POST") return json({ error: "Method not allowed." }, 405);
    const threadId = decodeURIComponent(suggestionResolveMatch[1]);
    const suggestionId = decodeURIComponent(suggestionResolveMatch[2]);
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== "object") {
      return json({ error: "Invalid JSON body." }, 400);
    }
    if (body.action !== "sent" && body.action !== "dismissed") {
      return json({ error: "action must be sent or dismissed." }, 400);
    }
    const result = await orgDo.resolveThreadPromptSuggestion({
      threadId,
      suggestionId,
      actingUserId: session.userId,
      action: body.action,
    });
    if (!result.ok) {
      return json({ error: result.error }, result.status);
    }
    return json({ suggestion: result.suggestion }, 200);
  }

  // GET / POST /api/dockyard/threads/:threadId/suggestions
  const threadSuggestionsMatch = /^\/api\/dockyard\/threads\/([^/]+)\/suggestions$/.exec(pathname);
  if (threadSuggestionsMatch?.[1]) {
    const threadId = decodeURIComponent(threadSuggestionsMatch[1]);
    if (method === "GET") {
      const suggestions = await orgDo.listThreadPromptSuggestions({
        threadId,
        viewerUserId: session.userId,
        viewerLogin: session.githubLogin,
        viewerCanWrite: canWrite,
      });
      if (!suggestions) {
        return json({ error: "Thread not found." }, 404);
      }
      return json({ suggestions }, 200);
    }
    if (method === "POST") {
      if (!canWrite) {
        return json({ error: "Forbidden: write permission required." }, 403);
      }
      const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
      if (!body || typeof body !== "object" || typeof body.text !== "string") {
        return json({ error: "text must be a string." }, 400);
      }
      if (
        body.environmentId !== undefined &&
        body.environmentId !== null &&
        typeof body.environmentId !== "string"
      ) {
        return json({ error: "environmentId must be a string or null." }, 400);
      }
      if (
        body.threadTitle !== undefined &&
        body.threadTitle !== null &&
        typeof body.threadTitle !== "string"
      ) {
        return json({ error: "threadTitle must be a string or null." }, 400);
      }
      const result = await orgDo.createThreadPromptSuggestion({
        threadId,
        ...(body.environmentId !== undefined
          ? { environmentId: body.environmentId as string | null }
          : {}),
        ...(body.threadTitle !== undefined
          ? { threadTitle: body.threadTitle as string | null }
          : {}),
        authorUserId: session.userId,
        authorDisplayName: displayName,
        authorAvatarUrl: session.avatarUrl,
        authorLogin: session.githubLogin,
        authorCanWrite: canWrite,
        text: body.text,
      });
      if (!result.ok) {
        return json({ error: result.error }, result.status);
      }
      const mentions =
        typeof orgDo.recordMentions === "function"
          ? await orgDo
              .recordMentions({
                actorUserId: session.userId,
                actorDisplayName: displayName,
                actorAvatarUrl: session.avatarUrl,
                actorLogin: session.githubLogin,
                actorCanWrite: canWrite,
                targetKind: "thread",
                threadId,
                environmentId: result.suggestion.environmentId,
                ...(result.suggestion.threadTitle
                  ? { targetTitle: result.suggestion.threadTitle }
                  : {}),
                text: result.suggestion.text,
              })
              .catch(() => undefined)
          : undefined;
      return json(
        {
          suggestion: result.suggestion,
          ...(mentions !== undefined ? { mentions } : {}),
        },
        201,
      );
    }
    return json({ error: "Method not allowed." }, 405);
  }

  // POST /api/dockyard/threads/:threadId/prompt
  const promptMatch = /^\/api\/dockyard\/threads\/([^/]+)\/prompt$/.exec(pathname);
  if (promptMatch?.[1]) {
    if (method !== "POST") return json({ error: "Method not allowed." }, 405);
    if (!canWrite) {
      return json({ error: "Forbidden: write permission required." }, 403);
    }
    const threadId = decodeURIComponent(promptMatch[1]);
    const access = await orgDo.getThreadAccess(
      threadId,
      session.userId,
      canWrite,
      session.githubLogin,
    );
    if (!access || access.myRole === "none" || !access.ownerUserId) {
      return json({ error: "Thread not found." }, 404);
    }
    if (access.myRole !== "owner" || session.userId !== access.ownerUserId) {
      return json(
        {
          error:
            "Only the thread owner can send prompts to this session. Submit a prompt suggestion instead.",
        },
        403,
      );
    }
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== "object" || typeof body.text !== "string") {
      return json({ error: "text must be a string." }, 400);
    }
    if (
      body.environmentId !== undefined &&
      body.environmentId !== null &&
      typeof body.environmentId !== "string"
    ) {
      return json({ error: "environmentId must be a string or null." }, 400);
    }
    const previewFormatted = formatCollaboratorPromptText({
      rawText: body.text,
      isOwner: true,
      displayName,
      login: session.githubLogin || null,
      ownerDisplayName: access.ownerDisplayName || access.ownerUserId,
    });
    if (!previewFormatted) {
      return json({ error: "Prompt text must be non-empty and under 32,000 characters." }, 400);
    }
    const requestedEnvId =
      (typeof body.environmentId === "string" ? body.environmentId.trim() : null) ||
      access.environmentId ||
      null;
    const machine = await resolveOwnerMachine(env, access.ownerUserId, {
      environmentId: requestedEnvId,
      threadId,
    });
    if (!machine) {
      return json({ error: "Thread owner's machine not found." }, 404);
    }
    const result = await machineStub(env, machine.machineId).dispatchCollaboratorPrompt({
      ownerUserId: access.ownerUserId,
      ownerDisplayName: access.ownerDisplayName || access.ownerUserId,
      threadId,
      actingUserId: session.userId,
      actingDisplayName: displayName,
      actingLogin: session.githubLogin || null,
      actingAvatarUrl: session.avatarUrl,
      text: body.text,
    });
    if (!result.ok) {
      return json({ error: result.error }, result.status);
    }
    const mentions =
      typeof orgDo.recordMentions === "function"
        ? await orgDo
            .recordMentions({
              actorUserId: session.userId,
              actorDisplayName: displayName,
              actorAvatarUrl: session.avatarUrl,
              actorLogin: session.githubLogin,
              actorCanWrite: canWrite,
              targetKind: "thread",
              threadId,
              environmentId: requestedEnvId,
              text: body.text,
            })
            .catch(() => undefined)
        : undefined;
    return json(
      {
        ok: true,
        waiting: result.waiting,
        ...(mentions !== undefined ? { mentions } : {}),
      },
      200,
    );
  }

  // DELETE /api/dockyard/threads/:threadId/prompt/:promptId?environmentId=...
  const waitingPromptMatch = /^\/api\/dockyard\/threads\/([^/]+)\/prompt\/([^/]+)$/.exec(pathname);
  if (waitingPromptMatch?.[1] && waitingPromptMatch[2]) {
    if (method !== "DELETE") return json({ error: "Method not allowed." }, 405);
    const threadId = decodeURIComponent(waitingPromptMatch[1]);
    const machine = await resolveOwnerMachine(env, session.userId, {
      environmentId: url.searchParams.get("environmentId")?.trim() || null,
      threadId,
    });
    const cancelled =
      machine !== null &&
      (await machineStub(env, machine.machineId).cancelPrompt(
        session.userId,
        threadId,
        decodeURIComponent(waitingPromptMatch[2]),
      ));
    return cancelled
      ? json({ ok: true }, 200)
      : json({ error: "This prompt was already delivered or cancelled." }, 404);
  }

  // GET /api/dockyard/threads/:threadId/fork-source?environmentId=...
  const forkSourceMatch = /^\/api\/dockyard\/threads\/([^/]+)\/fork-source$/.exec(pathname);
  if (forkSourceMatch?.[1]) {
    if (method !== "GET") return json({ error: "Method not allowed." }, 405);
    const threadId = decodeURIComponent(forkSourceMatch[1]);
    const source = await readViewableThread(
      env,
      orgDo,
      { userId: session.userId, userLogin: session.githubLogin, canWrite },
      threadId,
      url.searchParams.get("environmentId")?.trim() || null,
    );
    if (!source) return json({ error: "Thread not found." }, 404);
    // The snapshot is already JSON and can be large, so it is spliced in without a parse.
    return new Response(
      new Blob([
        `{"repository":${JSON.stringify(source.repository)},"snapshot":`,
        source.snapshot,
        "}",
      ]),
      {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "private, no-store",
        },
      },
    );
  }

  // GET / POST /api/dockyard/threads/:threadId/offline-handoff?environmentId=...
  const offlineHandoffMatch = /^\/api\/dockyard\/threads\/([^/]+)\/offline-handoff$/.exec(pathname);
  if (offlineHandoffMatch?.[1]) {
    const sourceThreadId = decodeURIComponent(offlineHandoffMatch[1]);
    if (method === "GET") {
      const source = await readOwnerThreadForkSource(
        env,
        session.userId,
        sourceThreadId,
        url.searchParams.get("environmentId")?.trim() || null,
      );
      if (!source) return json({ error: "Thread not found." }, 404);
      const extraFields =
        (source.repositoryIdentity !== null
          ? `,"repositoryIdentity":${JSON.stringify(source.repositoryIdentity)}`
          : "") +
        (source.sourceLabel !== null
          ? `,"sourceLabel":${JSON.stringify(source.sourceLabel)}`
          : "") +
        (source.scratch ? `,"scratch":true` : "") +
        (source.offlineHandoff !== null
          ? `,"offlineHandoff":${JSON.stringify(source.offlineHandoff)}`
          : "");
      return new Response(
        new Blob([
          `{"repository":${JSON.stringify(source.repository)}${extraFields},"snapshot":`,
          source.snapshot,
          "}",
        ]),
        {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "Cache-Control": "private, no-store",
          },
        },
      );
    }
    if (method !== "POST") return json({ error: "Method not allowed." }, 405);
    const body = (await request.json().catch(() => null)) as {
      readonly sourceEnvironmentId?: unknown;
      readonly handoffId?: unknown;
      readonly targetEnvironmentId?: unknown;
      readonly targetLabel?: unknown;
      readonly targetThreadId?: unknown;
      readonly movedAt?: unknown;
      readonly fidelity?: unknown;
    } | null;
    if (
      !body ||
      typeof body.sourceEnvironmentId !== "string" ||
      !body.sourceEnvironmentId.trim() ||
      typeof body.handoffId !== "string" ||
      !body.handoffId.trim() ||
      typeof body.targetEnvironmentId !== "string" ||
      !body.targetEnvironmentId.trim() ||
      typeof body.targetLabel !== "string" ||
      !body.targetLabel.trim() ||
      typeof body.targetThreadId !== "string" ||
      !body.targetThreadId.trim() ||
      (body.fidelity !== "full" && body.fidelity !== "partial")
    ) {
      return json({ error: "Invalid offline handoff payload." }, 400);
    }
    const recorded = await recordOwnerOfflineHandoff(env, session.userId, {
      sourceEnvironmentId: body.sourceEnvironmentId.trim(),
      sourceThreadId,
      handoff: {
        state: "departed",
        handoffId: body.handoffId.trim(),
        environmentId: body.targetEnvironmentId.trim(),
        label: body.targetLabel.trim(),
        threadId: body.targetThreadId.trim(),
        movedAt:
          typeof body.movedAt === "string" && body.movedAt.trim()
            ? body.movedAt.trim()
            : new Date().toISOString(),
        fidelity: body.fidelity,
      },
    });
    return json({ ok: true, recorded }, 200);
  }

  return null;
}
