import { isWorkstreamStoreError } from "../durable-objects/workstream-store.ts";
import { orgStub, workspaceHubStub, type AppEnv } from "../env.ts";
import { fromOwnPage } from "../lib/auth-request.ts";
import { hasDockyardPermission } from "../lib/permissions.ts";
import { formatOrgMemberLabel } from "../lib/message-author.ts";
import { resolveContainerBrokerOrigin } from "../lib/sandbox-broker.ts";
import { hubIdForOrg } from "../lib/sandbox-runner.ts";
import type { CloudSession } from "../lib/session.ts";
import {
  THREAD_ACCESS_MODES,
  type CreateWorkstreamInput,
  type CreateWorkstreamItemInput,
  type ThreadAccessMode,
  type UpdateWorkstreamItemPatch,
  type UpdateWorkstreamPatch,
  type WorkstreamInitialItemInput,
  type WorkstreamItemKind,
} from "../lib/workstream-types.ts";

function json(data: unknown, status = 200, headers?: HeadersInit): Response {
  const h = new Headers(headers);
  h.set("Content-Type", "application/json; charset=utf-8");
  h.set("Cache-Control", "no-store");
  return new Response(JSON.stringify(data), { status, headers: h });
}

function workstreamErrorResponse(err: unknown): Response {
  if (isWorkstreamStoreError(err)) {
    return json({ error: err.message }, err.statusCode);
  }
  const message = err instanceof Error ? err.message : String(err);
  if (/forbidden/i.test(message)) {
    return json({ error: message }, 403);
  }
  if (/not found/i.test(message)) {
    return json({ error: message }, 404);
  }
  if (/limit \(\d+\) reached/i.test(message)) {
    return json({ error: message }, 409);
  }
  if (/required|invalid|cannot be empty/i.test(message)) {
    return json({ error: message }, 400);
  }
  return json({ error: message || "Internal workstream error" }, 500);
}

async function resolveActorProfile(
  env: AppEnv,
  session: CloudSession,
): Promise<{ readonly displayName: string; readonly avatarUrl: string | null }> {
  const member = await orgStub(env, session.orgId)
    .getMember(session.userId)
    .catch(() => null);
  const githubLogin = member?.githubLogin || session.githubLogin || "";
  const displayName = formatOrgMemberLabel({
    userId: session.userId,
    displayName: member?.displayName,
    fallbackDisplayName: session.displayName,
    githubLogin,
  });
  const avatarUrl = member?.avatarUrl ?? session.avatarUrl ?? null;
  return { displayName, avatarUrl };
}

function requireWrite(session: CloudSession): Response | null {
  if (!hasDockyardPermission(session, "threads:write")) {
    return json({ error: "Missing required permission: threads:write" }, 403);
  }
  return null;
}

/**
 * Handles Dockyard 7 Workstreams REST API (`/api/dockyard/workstreams*`) and the
 * real-time org presence & push WebSocket (`/api/dockyard/live/ws`).
 */
export async function handleDockyardWorkstreamRoutes(
  request: Request,
  env: AppEnv,
  session: CloudSession,
  url: URL,
): Promise<Response | null> {
  const { pathname } = url;
  const method = request.method.toUpperCase();

  if (
    method !== "GET" &&
    method !== "HEAD" &&
    method !== "OPTIONS" &&
    session.sessionMethod === "browser-session-cookie" &&
    !fromOwnPage(request, false)
  ) {
    return json({ error: "Cross-origin request denied." }, 403);
  }

  // ── Live Presence & Workstream Push WebSocket ───────────────────────────
  if (pathname === "/api/dockyard/live/ws") {
    if (method !== "GET" || request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return json({ error: "WebSocket upgrade required" }, 426);
    }
    if (!fromOwnPage(request, false)) {
      return json({ error: "Cross-origin WebSocket rejected" }, 403);
    }

    const forwardHeaders = new Headers(request.headers);
    forwardHeaders.set("x-dockyard-org-id", session.orgId);
    forwardHeaders.set("x-dockyard-user-id", session.userId);
    forwardHeaders.set("x-dockyard-session-id", session.sessionId);
    forwardHeaders.set("x-dockyard-session-json", JSON.stringify(session));
    forwardHeaders.set("x-dockyard-broker-origin", resolveContainerBrokerOrigin(url.origin));

    const forwarded = new Request(request.url, {
      method: "GET",
      headers: forwardHeaders,
    });
    return workspaceHubStub(env, hubIdForOrg(session.orgId)).fetch(forwarded);
  }

  const canWrite = hasDockyardPermission(session, "threads:write");

  // ── Thread Access & Fork Context Routes ─────────────────────────────────
  const threadAccessMatch = /^\/api\/dockyard\/threads\/([^/]+)\/access$/.exec(pathname);
  if (threadAccessMatch?.[1]) {
    const threadId = decodeURIComponent(threadAccessMatch[1]);
    const hub = workspaceHubStub(env, hubIdForOrg(session.orgId));
    try {
      if (method === "GET") {
        const access = await hub.getThreadAccess({
          orgId: session.orgId,
          threadId,
          userId: session.userId,
          canWrite,
        });
        if (!access || access.myRole === "none") {
          return json({ error: "Thread not found" }, 404);
        }
        return json({ access }, 200);
      }

      if (method === "PUT") {
        const denied = requireWrite(session);
        if (denied) return denied;
        const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          return json({ error: "Invalid JSON body" }, 400);
        }
        let accessMode: ThreadAccessMode | undefined;
        if (body.accessMode !== undefined) {
          if (
            typeof body.accessMode !== "string" ||
            !THREAD_ACCESS_MODES.has(body.accessMode as ThreadAccessMode)
          ) {
            return json(
              { error: "Invalid accessMode. Expected private, org_view, or org_collaborate." },
              400,
            );
          }
          accessMode = body.accessMode as ThreadAccessMode;
        }
        let collaboratorUserIds: Array<string> | undefined;
        if (body.collaboratorUserIds !== undefined) {
          if (!Array.isArray(body.collaboratorUserIds)) {
            return json({ error: "collaboratorUserIds must be an array of strings" }, 400);
          }
          collaboratorUserIds = body.collaboratorUserIds.filter(
            (v): v is string => typeof v === "string",
          );
        }
        let collaboratorTeamIds: Array<string> | undefined;
        if (body.collaboratorTeamIds !== undefined) {
          if (!Array.isArray(body.collaboratorTeamIds)) {
            return json({ error: "collaboratorTeamIds must be an array of strings" }, 400);
          }
          collaboratorTeamIds = body.collaboratorTeamIds.filter(
            (v): v is string => typeof v === "string",
          );
        }
        const access = await hub.updateThreadAccess({
          orgId: session.orgId,
          threadId,
          actingUserId: session.userId,
          canWrite,
          ...(accessMode !== undefined ? { accessMode } : {}),
          ...(collaboratorUserIds !== undefined ? { collaboratorUserIds } : {}),
          ...(collaboratorTeamIds !== undefined ? { collaboratorTeamIds } : {}),
        });
        return json({ access }, 200);
      }

      return json({ error: "Method Not Allowed" }, 405);
    } catch (err) {
      return workstreamErrorResponse(err);
    }
  }

  const threadForkContextMatch = /^\/api\/dockyard\/threads\/([^/]+)\/fork-context$/.exec(pathname);
  if (threadForkContextMatch?.[1]) {
    if (method !== "GET") {
      return json({ error: "Method Not Allowed" }, 405);
    }
    const threadId = decodeURIComponent(threadForkContextMatch[1]);
    const hub = workspaceHubStub(env, hubIdForOrg(session.orgId));
    try {
      const ctx = await hub.getThreadForkContext({
        orgId: session.orgId,
        userId: session.userId,
        canWrite,
        threadId,
      });
      return json(ctx, 200);
    } catch (err) {
      return workstreamErrorResponse(err);
    }
  }

  if (
    pathname !== "/api/dockyard/workstreams" &&
    !pathname.startsWith("/api/dockyard/workstreams/")
  ) {
    return null;
  }

  const hub = workspaceHubStub(env, hubIdForOrg(session.orgId));
  const viewer = { userId: session.userId, canWrite };

  try {
    // GET /api/dockyard/workstreams
    if (pathname === "/api/dockyard/workstreams" && method === "GET") {
      const teamSlug = url.searchParams.get("team")?.trim() || null;
      const result = await hub.listWorkstreams(
        session.orgId,
        viewer,
        teamSlug ? { teamSlug } : undefined,
      );
      return json(result, 200);
    }

    // POST /api/dockyard/workstreams
    if (pathname === "/api/dockyard/workstreams" && method === "POST") {
      const denied = requireWrite(session);
      if (denied) return denied;
      const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
      if (!body || typeof body !== "object") {
        return json({ error: "Invalid JSON body" }, 400);
      }
      const actor = await resolveActorProfile(env, session);
      const input: CreateWorkstreamInput = {
        title: typeof body.title === "string" ? body.title : "",
        ...(typeof body.goal === "string" ? { goal: body.goal } : {}),
        ...(typeof body.template === "string" ? { template: body.template } : {}),
        ...(typeof body.status === "string" ? { status: body.status } : {}),
        ...(body.projectId === null || typeof body.projectId === "string"
          ? { projectId: body.projectId }
          : {}),
        ...(body.defaultBranch === null || typeof body.defaultBranch === "string"
          ? { defaultBranch: body.defaultBranch }
          : {}),
        ...(body.teamId === null || typeof body.teamId === "string" ? { teamId: body.teamId } : {}),
        ...(body.teamSlug === null || typeof body.teamSlug === "string"
          ? { teamSlug: body.teamSlug }
          : {}),
        ...(typeof body.brief === "string" ? { brief: body.brief } : {}),
        ...(Array.isArray(body.initialTasks)
          ? {
              initialTasks: body.initialTasks as ReadonlyArray<string | WorkstreamInitialItemInput>,
            }
          : {}),
        ...(Array.isArray(body.initialChecks)
          ? {
              initialChecks: body.initialChecks as ReadonlyArray<
                string | WorkstreamInitialItemInput
              >,
            }
          : {}),
        createdByUserId: session.userId,
        createdByName: actor.displayName,
        author: {
          kind: "human",
          userId: session.userId,
          displayName: actor.displayName,
          avatarUrl: actor.avatarUrl,
        },
      };
      const { detail, summary } = await hub.createWorkstream(session.orgId, input);
      return json(
        {
          workstream: summary,
          items: detail.items,
          tracks: detail.tracks,
        },
        201,
      );
    }

    // /api/dockyard/workstreams/:id
    const wsMatch = /^\/api\/dockyard\/workstreams\/([^/]+)$/.exec(pathname);
    if (wsMatch?.[1]) {
      const workstreamId = decodeURIComponent(wsMatch[1]);

      if (method === "GET") {
        const detail = await hub.getWorkstreamDetail(session.orgId, workstreamId, viewer);
        if (!detail) return json({ error: "Workstream not found" }, 404);
        return json(detail, 200);
      }

      if (method === "PATCH") {
        const denied = requireWrite(session);
        if (denied) return denied;
        const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
        if (!body || typeof body !== "object") {
          return json({ error: "Invalid JSON body" }, 400);
        }
        const patch: UpdateWorkstreamPatch = {
          ...(typeof body.title === "string" ? { title: body.title } : {}),
          ...(typeof body.goal === "string" ? { goal: body.goal } : {}),
          ...(typeof body.template === "string" ? { template: body.template } : {}),
          ...(typeof body.status === "string" ? { status: body.status } : {}),
          ...(body.projectId === null || typeof body.projectId === "string"
            ? { projectId: body.projectId }
            : {}),
          ...(body.defaultBranch === null || typeof body.defaultBranch === "string"
            ? { defaultBranch: body.defaultBranch }
            : {}),
          ...(body.teamId === null || typeof body.teamId === "string"
            ? { teamId: body.teamId }
            : {}),
          ...(body.teamSlug === null || typeof body.teamSlug === "string"
            ? { teamSlug: body.teamSlug }
            : {}),
          ...(typeof body.brief === "string" ? { brief: body.brief } : {}),
        };
        const updated = await hub.updateWorkstream(session.orgId, workstreamId, patch);
        if (!updated) return json({ error: "Workstream not found" }, 404);
        return json({ workstream: updated }, 200);
      }

      if (method === "DELETE") {
        const denied = requireWrite(session);
        if (denied) return denied;
        const deleted = await hub.deleteWorkstream(workstreamId);
        if (!deleted) return json({ error: "Workstream not found" }, 404);
        return json({ ok: true, deleted: true, workstreamId }, 200);
      }
    }

    // POST /api/dockyard/workstreams/:id/items
    const itemsMatch = /^\/api\/dockyard\/workstreams\/([^/]+)\/items$/.exec(pathname);
    if (itemsMatch?.[1] && method === "POST") {
      const denied = requireWrite(session);
      if (denied) return denied;
      const workstreamId = decodeURIComponent(itemsMatch[1]);
      const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
      if (!body || typeof body !== "object") {
        return json({ error: "Invalid JSON body" }, 400);
      }
      const actor = await resolveActorProfile(env, session);
      const input: CreateWorkstreamItemInput = {
        kind: (typeof body.kind === "string" ? body.kind : "") as WorkstreamItemKind,
        title: typeof body.title === "string" ? body.title : "",
        ...(typeof body.body === "string" ? { body: body.body } : {}),
        ...(typeof body.status === "string" ? { status: body.status } : {}),
        ...(body.threadId === null || typeof body.threadId === "string"
          ? { threadId: body.threadId }
          : {}),
        ...(body.assigneeUserId === null || typeof body.assigneeUserId === "string"
          ? { assigneeUserId: body.assigneeUserId }
          : {}),
        ...(body.assigneeName === null || typeof body.assigneeName === "string"
          ? { assigneeName: body.assigneeName }
          : {}),
        ...(body.evidence === null || typeof body.evidence === "string"
          ? { evidence: body.evidence }
          : {}),
        ...(typeof body.position === "number" ? { position: body.position } : {}),
        author: {
          kind: "human",
          userId: session.userId,
          displayName: actor.displayName,
          avatarUrl: actor.avatarUrl,
        },
      };
      const created = await hub.createWorkstreamItem(session.orgId, workstreamId, input);
      return json(created, 201);
    }

    // PATCH / DELETE /api/dockyard/workstreams/:id/items/:itemId
    const itemMatch = /^\/api\/dockyard\/workstreams\/([^/]+)\/items\/([^/]+)$/.exec(pathname);
    if (itemMatch?.[1] && itemMatch[2]) {
      const workstreamId = decodeURIComponent(itemMatch[1]);
      const itemId = decodeURIComponent(itemMatch[2]);

      if (method === "PATCH") {
        const denied = requireWrite(session);
        if (denied) return denied;
        const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
        if (!body || typeof body !== "object") {
          return json({ error: "Invalid JSON body" }, 400);
        }
        const patch: UpdateWorkstreamItemPatch = {
          ...(typeof body.title === "string" ? { title: body.title } : {}),
          ...(typeof body.body === "string" ? { body: body.body } : {}),
          ...(typeof body.status === "string" ? { status: body.status } : {}),
          ...(body.threadId === null || typeof body.threadId === "string"
            ? { threadId: body.threadId }
            : {}),
          ...(body.assigneeUserId === null || typeof body.assigneeUserId === "string"
            ? { assigneeUserId: body.assigneeUserId }
            : {}),
          ...(body.assigneeName === null || typeof body.assigneeName === "string"
            ? { assigneeName: body.assigneeName }
            : {}),
          ...(body.evidence === null || typeof body.evidence === "string"
            ? { evidence: body.evidence }
            : {}),
          ...(typeof body.position === "number" ? { position: body.position } : {}),
        };
        const updated = await hub.updateWorkstreamItem(session.orgId, workstreamId, itemId, patch);
        if (!updated) return json({ error: "Workstream item not found" }, 404);
        return json(updated, 200);
      }

      if (method === "DELETE") {
        const denied = requireWrite(session);
        if (denied) return denied;
        const res = await hub.deleteWorkstreamItem(session.orgId, workstreamId, itemId);
        if (!res.deleted) return json({ error: "Workstream item not found" }, 404);
        return json({ ok: true, deleted: true, itemId, workstream: res.workstream }, 200);
      }
    }

    // POST /api/dockyard/workstreams/:id/tracks
    const tracksMatch = /^\/api\/dockyard\/workstreams\/([^/]+)\/tracks$/.exec(pathname);
    if (tracksMatch?.[1] && method === "POST") {
      const denied = requireWrite(session);
      if (denied) return denied;
      const workstreamId = decodeURIComponent(tracksMatch[1]);
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      const actor = await resolveActorProfile(env, session);
      const modelSelection =
        body.modelSelection &&
        typeof body.modelSelection === "object" &&
        !Array.isArray(body.modelSelection)
          ? (body.modelSelection as Record<string, unknown>)
          : null;
      const launched = await hub.launchWorkstreamTrack({
        orgId: session.orgId,
        userId: session.userId,
        displayName: actor.displayName,
        avatarUrl: actor.avatarUrl,
        brokerOrigin: resolveContainerBrokerOrigin(url.origin),
        workstreamId,
        title: typeof body.title === "string" ? body.title : null,
        prompt: typeof body.prompt === "string" ? body.prompt : null,
        projectId: typeof body.projectId === "string" ? body.projectId : null,
        branch: typeof body.branch === "string" ? body.branch : null,
        taskId: typeof body.taskId === "string" ? body.taskId : null,
        role: typeof body.role === "string" ? body.role : null,
        modelSelection,
      });
      return json(launched, 201);
    }

    // POST /api/dockyard/workstreams/:id/tracks/:threadId/link
    const linkTrackMatch = /^\/api\/dockyard\/workstreams\/([^/]+)\/tracks\/([^/]+)\/link$/.exec(
      pathname,
    );
    if (linkTrackMatch?.[1] && linkTrackMatch[2] && method === "POST") {
      const denied = requireWrite(session);
      if (denied) return denied;
      const workstreamId = decodeURIComponent(linkTrackMatch[1]);
      const threadId = decodeURIComponent(linkTrackMatch[2]);
      const linked = await hub.linkWorkstreamThread({
        orgId: session.orgId,
        workstreamId,
        threadId,
        userId: session.userId,
        canWrite,
      });
      if (!linked.found) return json({ error: "Thread not found" }, 404);
      return json(
        {
          ok: true,
          workstreamId,
          threadId,
          tracks: linked.tracks,
          workstream: linked.workstream,
        },
        200,
      );
    }

    // DELETE /api/dockyard/workstreams/:id/tracks/:threadId
    const unlinkTrackMatch = /^\/api\/dockyard\/workstreams\/([^/]+)\/tracks\/([^/]+)$/.exec(
      pathname,
    );
    if (unlinkTrackMatch?.[1] && unlinkTrackMatch[2] && method === "DELETE") {
      const denied = requireWrite(session);
      if (denied) return denied;
      const workstreamId = decodeURIComponent(unlinkTrackMatch[1]);
      const threadId = decodeURIComponent(unlinkTrackMatch[2]);
      const unlinked = await hub.unlinkWorkstreamThread({
        orgId: session.orgId,
        workstreamId,
        threadId,
        userId: session.userId,
        canWrite,
      });
      if (!unlinked.found) return json({ error: "Track not found in workstream" }, 404);
      return json(
        {
          ok: true,
          workstreamId,
          threadId,
          tracks: unlinked.tracks,
          workstream: unlinked.workstream,
        },
        200,
      );
    }

    return json({ error: "Workstream route not found" }, 404);
  } catch (err) {
    return workstreamErrorResponse(err);
  }
}
