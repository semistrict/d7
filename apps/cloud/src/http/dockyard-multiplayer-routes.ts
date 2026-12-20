import { orgStub, type AppEnv } from "../env.ts";
import { formatCollaboratorPromptText, formatOrgMemberLabel } from "../lib/message-author.ts";
import {
  isMultiplayerForbiddenError,
  isThreadAccessMode,
  isWorkstreamItemKind,
  isWorkstreamStatus,
  isWorkstreamTemplate,
  validateWorkstreamItemStatus,
} from "../lib/multiplayer.ts";
import type {
  ThreadAccessMode,
  WorkstreamCheckStatus,
  WorkstreamStatus,
  WorkstreamTaskStatus,
  WorkstreamTemplate,
} from "../lib/multiplayer-types.ts";
import { hasDockyardPermission } from "../lib/permissions.ts";
import type { CloudSession } from "../lib/session.ts";
import { readOwnerThreadHistory, resolveOwnerMachine } from "./machines.ts";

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

  // GET / POST /api/dockyard/workstreams
  if (pathname === "/api/dockyard/workstreams") {
    if (method === "GET") {
      const teamSlug = url.searchParams.get("teamSlug") ?? url.searchParams.get("team");
      const workstreams = await orgDo.listWorkstreams(teamSlug);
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

      const workstream = await orgDo.createWorkstream({
        title: body.title,
        ...(typeof body.goal === "string" ? { goal: body.goal } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(template !== undefined ? { template } : {}),
        ...(teamId !== undefined ? { teamId } : {}),
        ...(teamSlug !== undefined ? { teamSlug } : {}),
        createdByUserId: session.userId,
      });
      return json({ workstream }, 201);
    }
    return json({ error: "Method not allowed." }, 405);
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

    const created = await orgDo.addWorkstreamItem(wsId, {
      kind: body.kind,
      title: rawTitle,
      body: rawBody,
      status: statusCheck.status,
      author: {
        userId: session.userId,
        displayName,
        avatarUrl: session.avatarUrl,
      },
    });
    if (!created) {
      return json({ error: "Workstream not found." }, 404);
    }
    return json(created, 201);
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
      try {
        const updated = await orgDo.updateWorkstreamItem(wsId, itemId, {
          ...(typeof body.title === "string" ? { title: body.title } : {}),
          ...(typeof body.body === "string" ? { body: body.body } : {}),
          ...(body.status !== undefined
            ? { status: body.status as WorkstreamTaskStatus | WorkstreamCheckStatus | null }
            : {}),
        });
        if (!updated) {
          return json({ error: "Workstream item not found." }, 404);
        }
        return json(updated, 200);
      } catch (err) {
        return json(
          { error: err instanceof Error ? err.message : "Invalid workstream item update." },
          400,
        );
      }
    }
    if (method === "DELETE") {
      if (!canWrite) return json({ error: "Forbidden: write permission required." }, 403);
      const removed = await orgDo.deleteWorkstreamItem(wsId, itemId);
      if (!removed) {
        return json({ error: "Workstream item not found." }, 404);
      }
      return json({ deleted: true, ...removed }, 200);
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
    const threadId = body.threadId.trim();
    const existingAccess = await orgDo
      .getThreadAccess(threadId, session.userId, canWrite, session.githubLogin)
      .catch(() => null);
    if (existingAccess && existingAccess.myRole === "none") {
      return json({ error: "Thread not found." }, 404);
    }
    const ownerUserId =
      existingAccess?.ownerUserId ??
      (typeof body.ownerUserId === "string" && body.ownerUserId.trim().length > 0
        ? body.ownerUserId.trim()
        : session.userId);
    const ownerDisplayName =
      existingAccess?.ownerDisplayName ??
      (typeof body.ownerDisplayName === "string" && body.ownerDisplayName.trim().length > 0
        ? body.ownerDisplayName.trim()
        : displayName);

    const linked = await orgDo.linkWorkstreamThread(wsId, {
      threadId,
      environmentId:
        typeof body.environmentId === "string"
          ? body.environmentId
          : (existingAccess?.environmentId ?? null),
      title: typeof body.title === "string" ? body.title : "",
      ownerUserId,
      ownerDisplayName,
      branch: typeof body.branch === "string" ? body.branch : null,
    });
    if (!linked) {
      return json({ error: "Workstream not found." }, 404);
    }
    return json(linked, 200);
  }

  // DELETE /api/dockyard/workstreams/:id/threads/:threadId
  const wsThreadMatch = /^\/api\/dockyard\/workstreams\/([^/]+)\/threads\/([^/]+)$/.exec(pathname);
  if (wsThreadMatch?.[1] && wsThreadMatch[2]) {
    if (method !== "DELETE") return json({ error: "Method not allowed." }, 405);
    if (!canWrite) return json({ error: "Forbidden: write permission required." }, 403);
    const wsId = decodeURIComponent(wsThreadMatch[1]);
    const threadId = decodeURIComponent(wsThreadMatch[2]);
    const unlinked = await orgDo.unlinkWorkstreamThread(wsId, threadId);
    if (!unlinked) {
      return json({ error: "Workstream not found." }, 404);
    }
    return json(unlinked, 200);
  }

  // GET / PATCH / DELETE /api/dockyard/workstreams/:id
  const wsMatch = /^\/api\/dockyard\/workstreams\/([^/]+)$/.exec(pathname);
  if (wsMatch?.[1]) {
    const wsId = decodeURIComponent(wsMatch[1]);
    if (method === "GET") {
      const detail = await orgDo.getWorkstream(wsId);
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
      const updated = await orgDo.updateWorkstream(wsId, {
        ...(typeof body.title === "string" ? { title: body.title } : {}),
        ...(typeof body.goal === "string" ? { goal: body.goal } : {}),
        ...(isWorkstreamStatus(body.status) ? { status: body.status } : {}),
        ...(isWorkstreamTemplate(body.template) ? { template: body.template } : {}),
        ...(body.teamId !== undefined
          ? { teamId: typeof body.teamId === "string" ? body.teamId : null }
          : {}),
        ...(body.teamSlug !== undefined
          ? { teamSlug: typeof body.teamSlug === "string" ? body.teamSlug : null }
          : {}),
      });
      if (!updated) return json({ error: "Workstream not found." }, 404);
      return json({ workstream: updated }, 200);
    }
    if (method === "DELETE") {
      if (!canWrite) return json({ error: "Forbidden: write permission required." }, 403);
      const deleted = await orgDo.deleteWorkstream(wsId);
      if (!deleted) return json({ error: "Workstream not found." }, 404);
      return json({ deleted: true, workstreamId: wsId }, 200);
    }
    return json({ error: "Method not allowed." }, 405);
  }

  // GET / PUT /api/dockyard/threads/:threadId/access
  const threadAccessMatch = /^\/api\/dockyard\/threads\/([^/]+)\/access$/.exec(pathname);
  if (threadAccessMatch?.[1]) {
    const threadId = decodeURIComponent(threadAccessMatch[1]);
    if (method === "GET") {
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
      let collaboratorUserIds: ReadonlyArray<string> | undefined;
      if (body.collaboratorUserIds !== undefined) {
        const parsed = parseStringArray(body.collaboratorUserIds);
        if (!parsed) {
          return json({ error: "collaboratorUserIds must be an array of strings." }, 400);
        }
        collaboratorUserIds = parsed;
      }
      let collaboratorTeamIds: ReadonlyArray<string> | undefined;
      if (body.collaboratorTeamIds !== undefined) {
        const parsed = parseStringArray(body.collaboratorTeamIds);
        if (!parsed) {
          return json({ error: "collaboratorTeamIds must be an array of strings." }, 400);
        }
        collaboratorTeamIds = parsed;
      }
      if (
        body.environmentId !== undefined &&
        body.environmentId !== null &&
        typeof body.environmentId !== "string"
      ) {
        return json({ error: "environmentId must be a string or null." }, 400);
      }

      try {
        const access = await orgDo.updateThreadAccess({
          threadId,
          actingUserId: session.userId,
          actingDisplayName: displayName,
          actingCanWrite: canWrite,
          actingUserLogin: session.githubLogin,
          ...(body.environmentId !== undefined
            ? { environmentId: body.environmentId as string | null }
            : {}),
          ...(accessMode !== undefined ? { accessMode } : {}),
          ...(collaboratorUserIds !== undefined ? { collaboratorUserIds } : {}),
          ...(collaboratorTeamIds !== undefined ? { collaboratorTeamIds } : {}),
        });
        if (access.accessMode === "private" && access.ownerUserId) {
          await resolveOwnerMachine(env, access.ownerUserId, {
            environmentId: access.environmentId,
            threadId,
          })
            .then(async (machine) => {
              if (!machine) return;
              await env.MACHINE_DO.getByName(machine.machineId).revokeCollabThreadAccess({
                ownerUserId: access.ownerUserId!,
                threadId,
                revokeAll: true,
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
    return env.MACHINE_DO.getByName(machine.machineId).fetch("https://collab.internal/ws", {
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
      },
    });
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
    if (access.myRole === "view") {
      return json(
        { error: "View-only access: ask the thread owner to enable collaboration." },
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
      isOwner: session.userId === access.ownerUserId,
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
    const result = await env.MACHINE_DO.getByName(machine.machineId).dispatchCollaboratorPrompt({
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
    return json({ ok: true, sequence: result.sequence, messageId: result.messageId }, 200);
  }

  // GET /api/dockyard/threads/:threadId/shared-history?environmentId=...
  const sharedHistoryMatch = /^\/api\/dockyard\/threads\/([^/]+)\/shared-history$/.exec(pathname);
  if (sharedHistoryMatch?.[1]) {
    if (method !== "GET") return json({ error: "Method not allowed." }, 405);
    const threadId = decodeURIComponent(sharedHistoryMatch[1]);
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
    const historyData = await readOwnerThreadHistory(
      env,
      access.ownerUserId,
      threadId,
      requestedEnvId,
    );
    if (!historyData) {
      return json({ error: "Shared thread history not found." }, 404);
    }
    return new Response(historyData, {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "private, no-store",
      },
    });
  }

  return null;
}
