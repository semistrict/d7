import type {
  CloudMemoryCreateInput,
  CloudMemoryImportEntry,
  CloudMemoryScope,
  CloudMemoryUpdatePatch,
} from "@t3tools/contracts/cloudMemories";
import { orgStub, type AppEnv } from "../env.ts";
import { formatOrgMemberLabel } from "../lib/message-author.ts";
import { hasDockyardPermission } from "../lib/permissions.ts";
import type { CloudSession } from "../lib/session.ts";
import {
  isCloudMemoryConflictError,
  isCloudMemoryForbiddenError,
  stripCloudMemoryErrorPrefix,
} from "../memories/cloudMemories.ts";

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "private, no-store",
    },
  });
}

async function readJsonObject(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const parsed = await request.json();
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function parseScope(raw: unknown): CloudMemoryScope | undefined | "invalid" {
  if (raw === undefined) return undefined;
  if (raw === "org" || raw === "project" || raw === "user") return raw;
  return "invalid";
}

function parseWhenFiles(raw: unknown): ReadonlyArray<string> | undefined | "invalid" {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || !raw.every((item) => typeof item === "string")) return "invalid";
  return raw;
}

function mapMemoryError(error: unknown): Response {
  if (isCloudMemoryConflictError(error)) {
    return json({ error: stripCloudMemoryErrorPrefix(error) }, 409);
  }
  if (isCloudMemoryForbiddenError(error)) {
    return json({ error: stripCloudMemoryErrorPrefix(error) }, 403);
  }
  if (error instanceof Error) {
    return json({ error: error.message }, 400);
  }
  return json({ error: "Cloud memory operation failed." }, 500);
}

export async function handleDockyardMemoryRoutes(
  request: Request,
  env: AppEnv,
  session: CloudSession,
): Promise<Response | null> {
  const url = new URL(request.url);
  const { pathname } = url;
  if (pathname !== "/api/dockyard/memories" && !pathname.startsWith("/api/dockyard/memories/")) {
    return null;
  }

  const method = request.method.toUpperCase();
  const canWrite = hasDockyardPermission(session, "threads:write");
  const displayName = formatOrgMemberLabel({
    userId: session.userId,
    displayName: session.displayName,
    githubLogin: session.githubLogin,
  });
  const actor = {
    userId: session.userId,
    displayName,
    avatarUrl: session.avatarUrl,
  };
  const authorThreadId = request.headers.get("X-D7-Thread-Id")?.trim() || undefined;
  const orgDo = orgStub(env, session.orgId);

  // GET / POST /api/dockyard/memories
  if (pathname === "/api/dockyard/memories") {
    if (method === "GET") {
      const rawScope = url.searchParams.get("scope") ?? undefined;
      const scope = parseScope(rawScope);
      if (scope === "invalid") {
        return json({ error: "Invalid scope. Expected org, project, or user." }, 400);
      }
      const projectId = url.searchParams.get("projectId")?.trim() || undefined;
      const targetUserId = url.searchParams.get("targetUserId")?.trim() || undefined;
      const query = url.searchParams.get("q")?.trim() || undefined;
      const includeArchived =
        url.searchParams.get("includeArchived") === "true" ||
        url.searchParams.get("includeArchived") === "1";
      const rawSince = url.searchParams.get("sinceRevision");
      const sinceRevision =
        rawSince !== null && rawSince.trim() !== "" && Number.isFinite(Number(rawSince))
          ? Math.floor(Number(rawSince))
          : undefined;
      const memories = await orgDo.listCloudMemories({
        ...(scope ? { scope } : {}),
        ...(projectId ? { projectId } : {}),
        ...(targetUserId ? { targetUserId } : {}),
        ...(query ? { query } : {}),
        includeArchived,
        ...(sinceRevision !== undefined ? { sinceRevision } : {}),
      });
      return json({ memories });
    }

    if (method === "POST") {
      if (!canWrite) return json({ error: "Forbidden: write permission required." }, 403);
      const body = await readJsonObject(request);
      if (!body) return json({ error: "Expected JSON object body." }, 400);
      const slug = typeof body.slug === "string" ? body.slug : "";
      const summary = typeof body.summary === "string" ? body.summary : "";
      const textBody = typeof body.body === "string" ? body.body : "";
      const rationale =
        body.rationale === undefined
          ? undefined
          : typeof body.rationale === "string"
            ? body.rationale
            : null;
      if (rationale === null) return json({ error: "rationale must be a string." }, 400);
      const scope = parseScope(body.scope);
      if (scope === "invalid") return json({ error: "Invalid scope." }, 400);
      const whenFiles = parseWhenFiles(body.whenFiles);
      if (whenFiles === "invalid") {
        return json({ error: "whenFiles must be an array of strings." }, 400);
      }
      const projectId =
        body.projectId === undefined || body.projectId === null
          ? (body.projectId ?? undefined)
          : typeof body.projectId === "string"
            ? body.projectId
            : null;
      if (projectId === null && body.projectId !== null) {
        return json({ error: "projectId must be a string or null." }, 400);
      }
      const targetUserId =
        body.targetUserId === undefined || body.targetUserId === null
          ? (body.targetUserId ?? undefined)
          : typeof body.targetUserId === "string"
            ? body.targetUserId
            : null;
      if (targetUserId === null && body.targetUserId !== null) {
        return json({ error: "targetUserId must be a string or null." }, 400);
      }
      const input: CloudMemoryCreateInput = {
        slug,
        summary,
        body: textBody,
        ...(rationale !== undefined ? { rationale } : {}),
        ...(scope !== undefined ? { scope } : {}),
        ...(projectId !== undefined ? { projectId } : {}),
        ...(targetUserId !== undefined ? { targetUserId } : {}),
        ...(whenFiles !== undefined ? { whenFiles } : {}),
      };
      try {
        const memory = await orgDo.createCloudMemory(input, actor, authorThreadId);
        return json({ memory }, 201);
      } catch (error) {
        return mapMemoryError(error);
      }
    }
    return json({ error: "Method not allowed." }, 405);
  }

  // POST /api/dockyard/memories/import
  if (pathname === "/api/dockyard/memories/import") {
    if (method !== "POST") return json({ error: "Method not allowed." }, 405);
    if (!canWrite) return json({ error: "Forbidden: write permission required." }, 403);
    const body = await readJsonObject(request);
    const rawEntries = Array.isArray(body?.memories)
      ? body.memories
      : Array.isArray(body?.entries)
        ? body.entries
        : null;
    if (!rawEntries) {
      return json({ error: "Expected { memories: [...] }." }, 400);
    }
    const entries = rawEntries.slice(0, 500) as ReadonlyArray<CloudMemoryImportEntry>;
    try {
      const result = await orgDo.importCloudMemories(entries, actor);
      return json(result, 200);
    } catch (error) {
      return mapMemoryError(error);
    }
  }

  // POST /api/dockyard/memories/:id/archive or /restore
  const actionMatch = /^\/api\/dockyard\/memories\/([^/]+)\/(archive|restore)$/.exec(pathname);
  if (actionMatch?.[1] && actionMatch[2]) {
    if (method !== "POST") return json({ error: "Method not allowed." }, 405);
    if (!canWrite) return json({ error: "Forbidden: write permission required." }, 403);
    const memoryId = decodeURIComponent(actionMatch[1]);
    try {
      if (actionMatch[2] === "archive") {
        const body = (await readJsonObject(request)) ?? {};
        const reason = typeof body.reason === "string" ? body.reason : null;
        const memory = await orgDo.archiveCloudMemory(memoryId, reason, actor, authorThreadId);
        return memory ? json({ memory }) : json({ error: "Cloud memory not found." }, 404);
      }
      const memory = await orgDo.restoreCloudMemory(memoryId, actor, authorThreadId);
      return memory ? json({ memory }) : json({ error: "Cloud memory not found." }, 404);
    } catch (error) {
      return mapMemoryError(error);
    }
  }

  // GET / PATCH / DELETE /api/dockyard/memories/:id
  const singleMatch = /^\/api\/dockyard\/memories\/([^/]+)$/.exec(pathname);
  if (singleMatch?.[1]) {
    const idOrSlug = decodeURIComponent(singleMatch[1]);
    if (method === "GET") {
      const detail = await orgDo.getCloudMemoryDetail(idOrSlug);
      return detail ? json(detail) : json({ error: "Cloud memory not found." }, 404);
    }
    if (method === "PATCH") {
      if (!canWrite) return json({ error: "Forbidden: write permission required." }, 403);
      const body = await readJsonObject(request);
      if (!body) return json({ error: "Expected JSON object body." }, 400);
      const scope = parseScope(body.scope);
      if (scope === "invalid") return json({ error: "Invalid scope." }, 400);
      const whenFiles = parseWhenFiles(body.whenFiles);
      if (whenFiles === "invalid") {
        return json({ error: "whenFiles must be an array of strings." }, 400);
      }
      const patch: CloudMemoryUpdatePatch = {
        ...(typeof body.slug === "string" ? { slug: body.slug } : {}),
        ...(typeof body.summary === "string" ? { summary: body.summary } : {}),
        ...(typeof body.body === "string" ? { body: body.body } : {}),
        ...(typeof body.rationale === "string" ? { rationale: body.rationale } : {}),
        ...(scope !== undefined ? { scope } : {}),
        ...(body.projectId === null || typeof body.projectId === "string"
          ? { projectId: body.projectId }
          : {}),
        ...(body.targetUserId === null || typeof body.targetUserId === "string"
          ? { targetUserId: body.targetUserId }
          : {}),
        ...(whenFiles !== undefined ? { whenFiles } : {}),
      };
      try {
        const memory = await orgDo.updateCloudMemory(idOrSlug, patch, actor, authorThreadId);
        return memory ? json({ memory }) : json({ error: "Cloud memory not found." }, 404);
      } catch (error) {
        return mapMemoryError(error);
      }
    }
    if (method === "DELETE") {
      if (!canWrite) return json({ error: "Forbidden: write permission required." }, 403);
      const deleted = await orgDo.deleteCloudMemory(idOrSlug);
      return deleted
        ? json({ deleted: true, memoryId: idOrSlug })
        : json({ error: "Cloud memory not found." }, 404);
    }
    return json({ error: "Method not allowed." }, 405);
  }

  return json({ error: "Not found." }, 404);
}
