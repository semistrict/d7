import {
  CLOUD_PROJECT_SYNC_BATCH,
  type CloudProjectCheckoutBindInput,
  type CloudProjectCreateInput,
  type CloudProjectUpdatePatch,
} from "@t3tools/contracts/cloudProjects";
import type { ThreadEnvMode } from "@t3tools/contracts/environment";
import type { ProjectIconOverride, ProjectScript } from "@t3tools/contracts/project";
import { normalizeProjectFaviconDataUrl } from "@t3tools/shared/projectFavicon";
import { orgStub, type AppEnv } from "../env.ts";
import { formatOrgMemberLabel } from "../lib/message-author.ts";
import { hasDockyardPermission } from "../lib/permissions.ts";
import type { CloudSession } from "../lib/session.ts";
import {
  isCloudProjectConflictError,
  isCloudProjectForbiddenError,
  stripCloudProjectErrorPrefix,
} from "../projects/cloudProjects.ts";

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

function parseOptionalNullableString(
  body: Record<string, unknown>,
  key: string,
): { readonly present: boolean; readonly value?: string | null; readonly error?: string } {
  if (!(key in body) || body[key] === undefined) return { present: false };
  const value = body[key];
  if (value === null || typeof value === "string") return { present: true, value };
  return { present: true, error: `${key} must be a string or null.` };
}

function parseOptionalEnvMode(body: Record<string, unknown>): {
  readonly present: boolean;
  readonly value?: ThreadEnvMode | null;
  readonly error?: string;
} {
  if (!("defaultThreadEnvMode" in body) || body.defaultThreadEnvMode === undefined) {
    return { present: false };
  }
  const value = body.defaultThreadEnvMode;
  if (value === null || value === "local" || value === "worktree") {
    return { present: true, value };
  }
  return { present: true, error: "defaultThreadEnvMode must be 'local', 'worktree', or null." };
}

function parseOptionalIcon(body: Record<string, unknown>): {
  readonly present: boolean;
  readonly value?: ProjectIconOverride | null;
  readonly error?: string;
} {
  if (!("projectIcon" in body) || body.projectIcon === undefined) return { present: false };
  const value = body.projectIcon;
  if (value === null) return { present: true, value: null };
  if (typeof value === "object" && !Array.isArray(value) && "kind" in value) {
    const kind = (value as { kind?: unknown }).kind;
    if (kind === "lucide" || kind === "emoji" || kind === "monogram") {
      return { present: true, value: value as ProjectIconOverride };
    }
  }
  return { present: true, error: "projectIcon must be a valid project icon or null." };
}

function parseOptionalFaviconDataUrl(body: Record<string, unknown>): {
  readonly present: boolean;
  readonly value?: string | null;
  readonly error?: string;
} {
  if (!("faviconDataUrl" in body) || body.faviconDataUrl === undefined) return { present: false };
  const value = body.faviconDataUrl;
  if (value === null) return { present: true, value: null };
  const normalized = normalizeProjectFaviconDataUrl(value);
  if (normalized !== null) return { present: true, value: normalized };
  return { present: true, error: "faviconDataUrl must be a valid image data URL or null." };
}

function parseOptionalScripts(body: Record<string, unknown>): {
  readonly present: boolean;
  readonly value?: ReadonlyArray<ProjectScript>;
  readonly error?: string;
} {
  if (!("scripts" in body) || body.scripts === undefined) return { present: false };
  if (!Array.isArray(body.scripts)) {
    return { present: true, error: "scripts must be an array." };
  }
  return { present: true, value: body.scripts as ReadonlyArray<ProjectScript> };
}

function mapProjectError(error: unknown): Response {
  if (isCloudProjectConflictError(error)) {
    return json({ error: stripCloudProjectErrorPrefix(error) }, 409);
  }
  if (isCloudProjectForbiddenError(error)) {
    return json({ error: stripCloudProjectErrorPrefix(error) }, 403);
  }
  if (error instanceof Error) {
    return json({ error: error.message }, 400);
  }
  return json({ error: "Cloud project operation failed." }, 500);
}

export async function handleDockyardProjectRoutes(
  request: Request,
  env: AppEnv,
  session: CloudSession,
): Promise<Response | null> {
  const url = new URL(request.url);
  const { pathname } = url;
  if (pathname !== "/api/dockyard/projects" && !pathname.startsWith("/api/dockyard/projects/")) {
    return null;
  }

  const method = request.method.toUpperCase();
  const canWrite = hasDockyardPermission(session, "threads:write");
  const displayName = formatOrgMemberLabel({
    userId: session.userId,
    displayName: session.displayName,
    githubLogin: session.githubLogin,
  });
  const orgDo = orgStub(env, session.orgId);

  // GET / POST /api/dockyard/projects
  if (pathname === "/api/dockyard/projects") {
    if (method === "GET") {
      const includeArchived =
        url.searchParams.get("includeArchived") === "true" ||
        url.searchParams.get("includeArchived") === "1";
      const rawSince = url.searchParams.get("sinceRevision");
      const sinceRevision =
        rawSince !== null && rawSince.trim() !== "" && Number.isFinite(Number(rawSince))
          ? Math.floor(Number(rawSince))
          : undefined;
      const projects = await orgDo.listCloudProjects(session.userId, {
        includeArchived,
        ...(sinceRevision !== undefined ? { sinceRevision } : {}),
      });
      return json({ projects });
    }
    if (method === "POST") {
      if (!canWrite) return json({ error: "Forbidden: write permission required." }, 403);
      const body = await readJsonObject(request);
      if (!body) return json({ error: "Expected JSON object body." }, 400);
      const title = typeof body.title === "string" ? body.title.trim() : "";
      if (!title) return json({ error: "title is required." }, 400);
      const description =
        body.description === undefined
          ? undefined
          : typeof body.description === "string"
            ? body.description
            : null;
      if (description === null) return json({ error: "description must be a string." }, 400);
      const repoCanonicalKey = parseOptionalNullableString(body, "repoCanonicalKey");
      const repoFullName = parseOptionalNullableString(body, "repoFullName");
      const defaultBranch = parseOptionalNullableString(body, "defaultBranch");
      const remoteUrl = parseOptionalNullableString(body, "remoteUrl");
      const envMode = parseOptionalEnvMode(body);
      const icon = parseOptionalIcon(body);
      const faviconDataUrl = parseOptionalFaviconDataUrl(body);
      const scripts = parseOptionalScripts(body);
      const firstError =
        repoCanonicalKey.error ??
        repoFullName.error ??
        defaultBranch.error ??
        remoteUrl.error ??
        envMode.error ??
        icon.error ??
        faviconDataUrl.error ??
        scripts.error;
      if (firstError) return json({ error: firstError }, 400);

      const input: CloudProjectCreateInput = {
        title,
        ...(description !== undefined ? { description } : {}),
        ...(repoCanonicalKey.present ? { repoCanonicalKey: repoCanonicalKey.value } : {}),
        ...(repoFullName.present ? { repoFullName: repoFullName.value } : {}),
        ...(defaultBranch.present ? { defaultBranch: defaultBranch.value } : {}),
        ...(remoteUrl.present ? { remoteUrl: remoteUrl.value } : {}),
        ...(envMode.present ? { defaultThreadEnvMode: envMode.value } : {}),
        ...(icon.present ? { projectIcon: icon.value } : {}),
        ...(faviconDataUrl.present ? { faviconDataUrl: faviconDataUrl.value } : {}),
        ...(scripts.present ? { scripts: scripts.value } : {}),
      };
      try {
        const result = await orgDo.createCloudProject(input, { userId: session.userId });
        return json(result, result.created ? 201 : 200);
      } catch (error) {
        return mapProjectError(error);
      }
    }
    return json({ error: "Method not allowed." }, 405);
  }

  // POST /api/dockyard/projects/sync
  if (pathname === "/api/dockyard/projects/sync") {
    if (method !== "POST") return json({ error: "Method not allowed." }, 405);
    const body = await readJsonObject(request);
    if (!body) return json({ error: "Expected JSON object body." }, 400);
    if (Array.isArray(body.ids)) {
      const ids = body.ids
        .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
        .slice(0, CLOUD_PROJECT_SYNC_BATCH);
      const projects = await orgDo.getCloudProjectsBatch(ids, session.userId);
      return json({ projects });
    }
    const includeArchived = body.includeArchived === true;
    const sinceRevision =
      typeof body.sinceRevision === "number" && Number.isFinite(body.sinceRevision)
        ? Math.floor(body.sinceRevision)
        : undefined;
    const projects = await orgDo.listCloudProjects(session.userId, {
      includeArchived,
      ...(sinceRevision !== undefined ? { sinceRevision } : {}),
    });
    return json({ projects });
  }

  // POST / DELETE /api/dockyard/projects/:id/checkouts
  const checkoutsMatch = /^\/api\/dockyard\/projects\/([^/]+)\/checkouts$/.exec(pathname);
  if (checkoutsMatch?.[1]) {
    if (!canWrite) return json({ error: "Forbidden: write permission required." }, 403);
    const projectId = decodeURIComponent(checkoutsMatch[1]);
    if (method === "POST") {
      const body = await readJsonObject(request);
      if (!body) return json({ error: "Expected JSON object body." }, 400);
      const environmentId = typeof body.environmentId === "string" ? body.environmentId.trim() : "";
      const localProjectId =
        typeof body.localProjectId === "string" ? body.localProjectId.trim() : "";
      if (!environmentId || !localProjectId) {
        return json({ error: "environmentId and localProjectId are required." }, 400);
      }
      const machineLabel = parseOptionalNullableString(body, "machineLabel");
      const workspaceRoot = parseOptionalNullableString(body, "workspaceRoot");
      const repoCanonicalKey = parseOptionalNullableString(body, "repoCanonicalKey");
      const repoFullName = parseOptionalNullableString(body, "repoFullName");
      const defaultBranch = parseOptionalNullableString(body, "defaultBranch");
      const firstError =
        machineLabel.error ??
        workspaceRoot.error ??
        repoCanonicalKey.error ??
        repoFullName.error ??
        defaultBranch.error;
      if (firstError) return json({ error: firstError }, 400);
      const input: CloudProjectCheckoutBindInput = {
        environmentId,
        localProjectId,
        ...(machineLabel.present ? { machineLabel: machineLabel.value } : {}),
        ...(workspaceRoot.present ? { workspaceRoot: workspaceRoot.value } : {}),
        ...(repoCanonicalKey.present ? { repoCanonicalKey: repoCanonicalKey.value } : {}),
        ...(repoFullName.present ? { repoFullName: repoFullName.value } : {}),
        ...(defaultBranch.present ? { defaultBranch: defaultBranch.value } : {}),
      };
      try {
        const result = await orgDo.bindCloudProjectCheckout(projectId, input, {
          userId: session.userId,
          displayName,
        });
        return result ? json(result) : json({ error: "Cloud project not found." }, 404);
      } catch (error) {
        return mapProjectError(error);
      }
    }
    if (method === "DELETE") {
      const body = (await readJsonObject(request)) ?? {};
      const environmentId =
        (typeof body.environmentId === "string" ? body.environmentId.trim() : "") ||
        (url.searchParams.get("environmentId")?.trim() ?? "");
      const localProjectId =
        (typeof body.localProjectId === "string" ? body.localProjectId.trim() : "") ||
        (url.searchParams.get("localProjectId")?.trim() ?? "");
      if (!environmentId || !localProjectId) {
        return json({ error: "environmentId and localProjectId are required." }, 400);
      }
      try {
        const project = await orgDo.unbindCloudProjectCheckout(
          projectId,
          environmentId,
          localProjectId,
          { userId: session.userId, isAdmin: session.isAdmin },
        );
        return project ? json({ project }) : json({ error: "Cloud project not found." }, 404);
      } catch (error) {
        return mapProjectError(error);
      }
    }
    return json({ error: "Method not allowed." }, 405);
  }

  // GET / PATCH / DELETE /api/dockyard/projects/:id
  const singleMatch = /^\/api\/dockyard\/projects\/([^/]+)$/.exec(pathname);
  if (singleMatch?.[1]) {
    const projectId = decodeURIComponent(singleMatch[1]);
    if (method === "GET") {
      const project = await orgDo.getCloudProject(projectId, session.userId);
      return project ? json({ project }) : json({ error: "Cloud project not found." }, 404);
    }
    if (method === "PATCH") {
      if (!canWrite) return json({ error: "Forbidden: write permission required." }, 403);
      const body = await readJsonObject(request);
      if (!body) return json({ error: "Expected JSON object body." }, 400);
      const title =
        body.title === undefined ? undefined : typeof body.title === "string" ? body.title : null;
      if (title === null) return json({ error: "title must be a string." }, 400);
      const description =
        body.description === undefined
          ? undefined
          : typeof body.description === "string"
            ? body.description
            : null;
      if (description === null) return json({ error: "description must be a string." }, 400);
      const archived =
        body.archived === undefined
          ? undefined
          : typeof body.archived === "boolean"
            ? body.archived
            : null;
      if (archived === null) return json({ error: "archived must be a boolean." }, 400);
      const repoCanonicalKey = parseOptionalNullableString(body, "repoCanonicalKey");
      const repoFullName = parseOptionalNullableString(body, "repoFullName");
      const defaultBranch = parseOptionalNullableString(body, "defaultBranch");
      const remoteUrl = parseOptionalNullableString(body, "remoteUrl");
      const envMode = parseOptionalEnvMode(body);
      const icon = parseOptionalIcon(body);
      const faviconDataUrl = parseOptionalFaviconDataUrl(body);
      const scripts = parseOptionalScripts(body);
      const firstError =
        repoCanonicalKey.error ??
        repoFullName.error ??
        defaultBranch.error ??
        remoteUrl.error ??
        envMode.error ??
        icon.error ??
        faviconDataUrl.error ??
        scripts.error;
      if (firstError) return json({ error: firstError }, 400);

      const patch: CloudProjectUpdatePatch = {
        ...(title !== undefined ? { title } : {}),
        ...(description !== undefined ? { description } : {}),
        ...(archived !== undefined ? { archived } : {}),
        ...(repoCanonicalKey.present ? { repoCanonicalKey: repoCanonicalKey.value } : {}),
        ...(repoFullName.present ? { repoFullName: repoFullName.value } : {}),
        ...(defaultBranch.present ? { defaultBranch: defaultBranch.value } : {}),
        ...(remoteUrl.present ? { remoteUrl: remoteUrl.value } : {}),
        ...(envMode.present ? { defaultThreadEnvMode: envMode.value } : {}),
        ...(icon.present ? { projectIcon: icon.value } : {}),
        ...(faviconDataUrl.present ? { faviconDataUrl: faviconDataUrl.value } : {}),
        ...(scripts.present ? { scripts: scripts.value } : {}),
      };
      try {
        const project = await orgDo.updateCloudProject(projectId, patch, session.userId);
        return project ? json({ project }) : json({ error: "Cloud project not found." }, 404);
      } catch (error) {
        return mapProjectError(error);
      }
    }
    if (method === "DELETE") {
      if (!canWrite) return json({ error: "Forbidden: write permission required." }, 403);
      const deleted = await orgDo.deleteCloudProject(projectId);
      return deleted
        ? json({ deleted: true, projectId })
        : json({ error: "Cloud project not found." }, 404);
    }
    return json({ error: "Method not allowed." }, 405);
  }

  return json({ error: "Not found." }, 404);
}
