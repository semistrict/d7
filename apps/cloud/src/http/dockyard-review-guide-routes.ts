import { orgStub, type AppEnv } from "../env.ts";
import { formatOrgMemberLabel } from "../lib/message-author.ts";
import { hasDockyardPermission } from "../lib/permissions.ts";
import type { CloudSession } from "../lib/session.ts";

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

function parsePositiveInt(raw: unknown): number | null {
  const num = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : Number.NaN;
  return Number.isInteger(num) && num > 0 ? num : null;
}

function parseNonNegativeInt(raw: unknown): number | null {
  const num = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : Number.NaN;
  return Number.isInteger(num) && num >= 0 ? num : null;
}

export async function handleDockyardReviewGuideRoutes(
  request: Request,
  env: AppEnv,
  session: CloudSession,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== "/api/dockyard/review-guides") {
    return null;
  }

  const method = request.method.toUpperCase();
  const orgDo = orgStub(env, session.orgId);

  if (method === "GET") {
    const host = url.searchParams.get("host")?.trim() ?? "";
    const repository = url.searchParams.get("repository")?.trim() ?? "";
    const number = parsePositiveInt(url.searchParams.get("number"));
    if (!host || !repository || number === null) {
      return json({ error: "host, repository, and positive integer number are required." }, 400);
    }
    const result = await orgDo.getCloudReviewGuide({ host, repository, number });
    return json({ guide: result.guide, revision: result.revision, orgId: session.orgId });
  }

  if (method === "PUT" || method === "POST") {
    if (!hasDockyardPermission(session, "threads:write")) {
      return json({ error: "Forbidden: write permission required." }, 403);
    }
    const body = await readJsonObject(request);
    if (!body) {
      return json({ error: "Expected JSON object body." }, 400);
    }
    const host = typeof body.host === "string" ? body.host.trim() : "";
    const repository = typeof body.repository === "string" ? body.repository.trim() : "";
    const number = parsePositiveInt(body.number);
    if (!host || !repository || number === null || body.guide === undefined) {
      return json(
        { error: "host, repository, positive integer number, and guide are required." },
        400,
      );
    }
    let expectedRevision: number | undefined;
    if (body.expectedRevision !== undefined && body.expectedRevision !== null) {
      const parsedRevision = parseNonNegativeInt(body.expectedRevision);
      if (parsedRevision === null) {
        return json({ error: "expectedRevision must be a non-negative integer." }, 400);
      }
      expectedRevision = parsedRevision;
    }
    const displayName = formatOrgMemberLabel({
      userId: session.userId,
      displayName: session.displayName,
      githubLogin: session.githubLogin,
    });
    try {
      const result = await orgDo.putCloudReviewGuide(
        { host, repository, number, guide: body.guide, expectedRevision },
        {
          userId: session.userId,
          displayName,
          login: session.githubLogin,
          avatarUrl: session.avatarUrl,
        },
      );
      if (result.status === "conflict") {
        return json(
          {
            error: "A newer review guide was already published.",
            guide: result.guide,
            revision: result.revision,
            orgId: session.orgId,
          },
          409,
        );
      }
      return json({ guide: result.guide, revision: result.revision, orgId: session.orgId });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Could not save review guide.";
      return json({ error: message }, 400);
    }
  }

  return json({ error: "Method not allowed." }, 405);
}
