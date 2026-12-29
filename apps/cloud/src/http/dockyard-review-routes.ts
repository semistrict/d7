import type {
  CloudFindingQuickAction,
  CloudReviewBatchCommentInput,
  CloudReviewDefaultReviewer,
  CloudReviewOptionValue,
  CloudReviewState,
  CloudReviewSubmissionVerdict,
} from "@t3tools/contracts/cloudReviews";
import { orgStub, type AppEnv } from "../env.ts";
import { formatOrgMemberLabel } from "../lib/message-author.ts";
import { hasDockyardPermission } from "../lib/permissions.ts";
import type { CloudSession } from "../lib/session.ts";
import {
  normalizeDecisionAlias,
  type CloudReviewActor,
  type CloudReviewFindingInput,
  type CloudReviewWalkthroughInput,
} from "../reviews/cloudReviews.ts";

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

function parseReviewState(raw: string | null): CloudReviewState | undefined | "invalid" {
  if (!raw) return undefined;
  switch (raw) {
    case "requested":
    case "in_progress":
    case "done":
    case "failed":
    case "cancelled":
    case "closed":
      return raw;
    default:
      return "invalid";
  }
}

function parseQuickAction(raw: unknown): CloudFindingQuickAction | undefined | "invalid" {
  if (raw === undefined) return undefined;
  if (raw === "verify" || raw === "fix_if_verified" || raw === "wont_fix") return raw;
  return "invalid";
}

function parseVerdict(raw: unknown): CloudReviewSubmissionVerdict | "invalid" {
  if (raw === "comment" || raw === "request_changes" || raw === "approve") return raw;
  return "invalid";
}

function parseBatchComments(
  raw: unknown,
): ReadonlyArray<CloudReviewBatchCommentInput> | undefined | "invalid" {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) return "invalid";
  const out: CloudReviewBatchCommentInput[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return "invalid";
    const rec = item as Record<string, unknown>;
    if (typeof rec.body !== "string" || !rec.body.trim()) return "invalid";
    out.push({
      body: rec.body.trim(),
      ...(typeof rec.findingId === "number" && Number.isFinite(rec.findingId)
        ? { findingId: Math.trunc(rec.findingId) }
        : {}),
      ...(typeof rec.stepIndex === "number" && Number.isFinite(rec.stepIndex)
        ? { stepIndex: Math.trunc(rec.stepIndex) }
        : {}),
      ...(typeof rec.hunkId === "string" && rec.hunkId.trim() ? { hunkId: rec.hunkId.trim() } : {}),
      ...(typeof rec.path === "string" && rec.path.trim() ? { path: rec.path.trim() } : {}),
      ...(typeof rec.line === "number" && Number.isFinite(rec.line)
        ? { line: Math.trunc(rec.line) }
        : {}),
    });
  }
  return out;
}

function buildActor(
  request: Request,
  session: CloudSession,
  displayName: string,
  body?: Record<string, unknown> | null,
): CloudReviewActor {
  const headerThreadId = request.headers.get("X-D7-Thread-Id")?.trim() || undefined;
  const isAgent =
    body?.actorKind === "agent" ||
    (body?.actorKind !== "user" &&
      session.sessionMethod === "machine-proxy" &&
      Boolean(headerThreadId));
  return {
    kind: isAgent ? "agent" : "user",
    userId: session.userId,
    displayName,
    avatarUrl: session.avatarUrl,
    model: typeof body?.model === "string" && body.model.trim() ? body.model.trim() : undefined,
    threadId: headerThreadId,
  };
}

export async function handleDockyardReviewRoutes(
  request: Request,
  env: AppEnv,
  session: CloudSession,
): Promise<Response | null> {
  const url = new URL(request.url);
  const { pathname } = url;
  if (pathname !== "/api/dockyard/reviews" && !pathname.startsWith("/api/dockyard/reviews/")) {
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

  // GET / PUT /api/dockyard/reviews/settings
  if (pathname === "/api/dockyard/reviews/settings") {
    if (method === "GET") {
      const defaultReviewer = await orgDo.getCloudReviewDefaultReviewer();
      return json({ defaultReviewer });
    }
    if (method === "PUT" || method === "PATCH") {
      if (!canWrite) return json({ error: "Forbidden: write permission required." }, 403);
      const body = await readJsonObject(request);
      if (!body) return json({ error: "Expected JSON object body." }, 400);
      let next: CloudReviewDefaultReviewer | null = null;
      if (body.defaultReviewer !== null && body.defaultReviewer !== undefined) {
        if (typeof body.defaultReviewer !== "object" || Array.isArray(body.defaultReviewer)) {
          return json({ error: "defaultReviewer must be an object or null." }, 400);
        }
        const rec = body.defaultReviewer as Record<string, unknown>;
        const providerInstanceId =
          typeof rec.providerInstanceId === "string" ? rec.providerInstanceId.trim() : "";
        const model = typeof rec.model === "string" ? rec.model.trim() : "";
        if (!providerInstanceId || !model) {
          return json(
            { error: "defaultReviewer requires non-empty providerInstanceId and model." },
            400,
          );
        }
        let options: Record<string, CloudReviewOptionValue> | undefined;
        if (rec.options && typeof rec.options === "object" && !Array.isArray(rec.options)) {
          options = {};
          for (const [k, v] of Object.entries(rec.options as Record<string, unknown>)) {
            if (
              typeof v === "string" ||
              typeof v === "number" ||
              typeof v === "boolean" ||
              v === null
            ) {
              options[k] = v;
            }
          }
        }
        next = {
          providerInstanceId,
          model,
          ...(options && Object.keys(options).length > 0 ? { options } : {}),
        };
      }
      const defaultReviewer = await orgDo.setCloudReviewDefaultReviewer(next);
      return json({ defaultReviewer });
    }
    return json({ error: "Method not allowed." }, 405);
  }

  // GET / POST /api/dockyard/reviews
  if (pathname === "/api/dockyard/reviews") {
    if (method === "GET") {
      const state = parseReviewState(url.searchParams.get("state"));
      if (state === "invalid") {
        return json({ error: "Invalid review state filter." }, 400);
      }
      const rawLimit = url.searchParams.get("limit");
      const limit =
        rawLimit !== null && rawLimit.trim() !== "" && Number.isFinite(Number(rawLimit))
          ? Math.trunc(Number(rawLimit))
          : undefined;
      const reviews = await orgDo.listCloudReviews({
        ...(url.searchParams.get("threadId")?.trim()
          ? { threadId: url.searchParams.get("threadId")!.trim() }
          : {}),
        ...(url.searchParams.get("repo")?.trim()
          ? { repo: url.searchParams.get("repo")!.trim() }
          : {}),
        ...(url.searchParams.get("branch")?.trim()
          ? { branch: url.searchParams.get("branch")!.trim() }
          : {}),
        ...(url.searchParams.get("projectId")?.trim()
          ? { projectId: url.searchParams.get("projectId")!.trim() }
          : {}),
        ...(url.searchParams.get("workstreamId")?.trim()
          ? { workstreamId: url.searchParams.get("workstreamId")!.trim() }
          : {}),
        ...(state ? { state } : {}),
        ...(limit !== undefined ? { limit } : {}),
      });
      return json({ reviews });
    }
    if (method === "POST") {
      if (!canWrite) return json({ error: "Forbidden: write permission required." }, 403);
      const body = await readJsonObject(request);
      if (!body) return json({ error: "Expected JSON object body." }, 400);
      const title = typeof body.title === "string" ? body.title : "";
      if (!title.trim()) return json({ error: "Review title is required." }, 400);
      const actor = buildActor(request, session, displayName, body);
      const envId =
        (typeof body.environmentId === "string" && body.environmentId.trim()) ||
        request.headers.get("X-D7-Environment-Id")?.trim() ||
        undefined;
      try {
        const result = await orgDo.requestCloudReview(
          {
            title,
            ...(typeof body.instructions === "string" ? { instructions: body.instructions } : {}),
            ...(typeof body.projectId === "string" ? { projectId: body.projectId } : {}),
            ...(typeof body.repo === "string" ? { repo: body.repo } : {}),
            ...(typeof body.branch === "string" ? { branch: body.branch } : {}),
            ...(typeof body.base === "string" ? { base: body.base } : {}),
            ...(typeof body.head === "string" ? { head: body.head } : {}),
            ...(typeof body.snapshotOf === "string" ? { snapshotOf: body.snapshotOf } : {}),
            ...(typeof body.implementerModel === "string"
              ? { implementerModel: body.implementerModel }
              : {}),
            ...(typeof body.requestedThreadId === "string"
              ? { requestedThreadId: body.requestedThreadId }
              : {}),
            ...(typeof body.implementerThreadId === "string"
              ? { implementerThreadId: body.implementerThreadId }
              : {}),
            ...(envId ? { environmentId: envId } : {}),
            ...(typeof body.workstreamId === "string" ? { workstreamId: body.workstreamId } : {}),
          },
          actor,
        );
        return json(result, 201);
      } catch (error) {
        return json(
          { error: error instanceof Error ? error.message : "Could not create review." },
          400,
        );
      }
    }
    return json({ error: "Method not allowed." }, 405);
  }

  // Action routes: /api/dockyard/reviews/:id/:action
  const actionMatch =
    /^\/api\/dockyard\/reviews\/([^/]+)\/(start|findings|finish|triage|lifecycle|responses|submit|walkthrough)$/.exec(
      pathname,
    );
  if (actionMatch?.[1] && actionMatch[2]) {
    const idOrNumber = decodeURIComponent(actionMatch[1]);
    const action = actionMatch[2];

    if (action === "responses" && method === "GET") {
      const unreadOnly =
        url.searchParams.get("unreadOnly") === "true" || url.searchParams.get("unreadOnly") === "1";
      const markRead =
        url.searchParams.get("markRead") === "true" || url.searchParams.get("markRead") === "1";
      const result = await orgDo.readCloudReviewResponses(idOrNumber, { unreadOnly, markRead });
      return result ? json(result) : json({ error: "Review not found." }, 404);
    }

    if (action === "walkthrough" && method === "GET") {
      const detail = await orgDo.getCloudReviewDetail(idOrNumber);
      return detail
        ? json({ reviewId: detail.id, number: detail.number, walkthrough: detail.walkthrough })
        : json({ error: "Review not found." }, 404);
    }

    if (method !== "POST" && method !== "PUT") {
      return json({ error: "Method not allowed." }, 405);
    }
    if (!canWrite) return json({ error: "Forbidden: write permission required." }, 403);
    const body = await readJsonObject(request);
    if (!body) return json({ error: "Expected JSON object body." }, 400);
    const actor = buildActor(request, session, displayName, body);

    try {
      if (action === "start") {
        const result = await orgDo.startCloudReviewReviewer(
          idOrNumber,
          {
            ...(typeof body.model === "string" ? { model: body.model } : {}),
            ...(typeof body.subagent === "string" ? { subagent: body.subagent } : {}),
            ...(typeof body.t3codeThreadId === "string"
              ? { t3codeThreadId: body.t3codeThreadId }
              : {}),
          },
          actor,
        );
        return result ? json(result) : json({ error: "Review not found." }, 404);
      }

      if (action === "findings") {
        if (!Array.isArray(body.findings)) {
          return json({ error: "Expected { findings: [...] }." }, 400);
        }
        const result = await orgDo.reportCloudReviewFindings(
          idOrNumber,
          {
            ...(typeof body.reviewerId === "number" ? { reviewerId: body.reviewerId } : {}),
            ...(typeof body.model === "string" ? { model: body.model } : {}),
            ...(typeof body.subagent === "string" ? { subagent: body.subagent } : {}),
            findings: body.findings as ReadonlyArray<CloudReviewFindingInput>,
          },
          actor,
        );
        return result ? json(result) : json({ error: "Review not found." }, 404);
      }

      if (action === "finish") {
        const status = body.status === "failed" ? "failed" : "done";
        const result = await orgDo.finishCloudReviewReviewer(
          idOrNumber,
          {
            ...(typeof body.reviewerId === "number" ? { reviewerId: body.reviewerId } : {}),
            ...(typeof body.model === "string" ? { model: body.model } : {}),
            ...(typeof body.subagent === "string" ? { subagent: body.subagent } : {}),
            status,
            ...(typeof body.summary === "string" ? { summary: body.summary } : {}),
            ...(typeof body.reason === "string" ? { reason: body.reason } : {}),
            ...(typeof body.reportMarkdown === "string"
              ? { reportMarkdown: body.reportMarkdown }
              : {}),
          },
          actor,
        );
        return result ? json(result) : json({ error: "Review not found." }, 404);
      }

      if (action === "triage") {
        const rawIds = Array.isArray(body.findingIds) ? body.findingIds : [];
        const findingIds = rawIds
          .filter((n): n is number => typeof n === "number" && Number.isFinite(n) && n > 0)
          .map((n) => Math.trunc(n));
        if (findingIds.length === 0) {
          return json({ error: "findingIds must be a non-empty array of positive integers." }, 400);
        }
        const decision =
          body.decision !== undefined ? normalizeDecisionAlias(String(body.decision)) : undefined;
        if (body.decision !== undefined && !decision) {
          return json({ error: "Invalid finding decision." }, 400);
        }
        const quickAction = parseQuickAction(body.quickAction);
        if (quickAction === "invalid") {
          return json({ error: "Invalid quickAction." }, 400);
        }
        const result = await orgDo.triageCloudReviewFindings(
          idOrNumber,
          {
            findingIds,
            ...(decision ? { decision } : {}),
            ...(quickAction ? { quickAction } : {}),
            ...(typeof body.reason === "string" ? { reason: body.reason } : {}),
            ...(typeof body.commit === "string" ? { commit: body.commit } : {}),
            ...(typeof body.where === "string" ? { where: body.where } : {}),
            ...(typeof body.notes === "string" ? { notes: body.notes } : {}),
            ...(typeof body.evidence === "string" ? { evidence: body.evidence } : {}),
          },
          actor,
        );
        return result ? json(result) : json({ error: "Review not found." }, 404);
      }

      if (action === "lifecycle") {
        const op = body.action;
        if (op !== "close" && op !== "reopen" && op !== "cancel") {
          return json({ error: "action must be close, reopen, or cancel." }, 400);
        }
        const review = await orgDo.lifecycleCloudReview(
          idOrNumber,
          op,
          typeof body.reason === "string" ? body.reason : undefined,
          actor,
        );
        return review ? json({ review }) : json({ error: "Review not found." }, 404);
      }

      if (action === "responses") {
        const text = typeof body.body === "string" ? body.body : "";
        if (!text.trim()) return json({ error: "body is required." }, 400);
        const result = await orgDo.respondCloudReview(
          idOrNumber,
          {
            body: text,
            ...(typeof body.findingId === "number" ? { findingId: body.findingId } : {}),
            ...(typeof body.stepIndex === "number" ? { stepIndex: body.stepIndex } : {}),
            ...(typeof body.hunkId === "string" ? { hunkId: body.hunkId } : {}),
            ...(typeof body.path === "string" ? { path: body.path } : {}),
            ...(typeof body.line === "number" ? { line: body.line } : {}),
          },
          actor,
        );
        return result ? json(result) : json({ error: "Review not found." }, 404);
      }

      if (action === "submit") {
        const verdict = parseVerdict(body.verdict);
        if (verdict === "invalid") {
          return json({ error: "verdict must be comment, request_changes, or approve." }, 400);
        }
        const comments = parseBatchComments(body.comments);
        if (comments === "invalid") {
          return json({ error: "comments must be an array of { body, ... }." }, 400);
        }
        const result = await orgDo.submitCloudReview(
          idOrNumber,
          {
            verdict,
            ...(typeof body.comment === "string" ? { comment: body.comment } : {}),
            ...(comments ? { comments } : {}),
          },
          actor,
        );
        return result ? json(result) : json({ error: "Review not found." }, 404);
      }

      if (action === "walkthrough") {
        if (!Array.isArray(body.steps)) {
          return json({ error: "walkthrough requires a steps array." }, 400);
        }
        const review = await orgDo.setCloudReviewWalkthrough(
          idOrNumber,
          body as unknown as CloudReviewWalkthroughInput,
          actor,
        );
        return review ? json({ review }) : json({ error: "Review not found." }, 404);
      }
    } catch (error) {
      return json(
        { error: error instanceof Error ? error.message : "Review operation failed." },
        400,
      );
    }
  }

  // GET /api/dockyard/reviews/:id
  const singleMatch = /^\/api\/dockyard\/reviews\/([^/]+)$/.exec(pathname);
  if (singleMatch?.[1]) {
    if (method !== "GET") return json({ error: "Method not allowed." }, 405);
    const idOrNumber = decodeURIComponent(singleMatch[1]);
    const review = await orgDo.getCloudReviewDetail(idOrNumber);
    return review ? json({ review }) : json({ error: "Review not found." }, 404);
  }

  return json({ error: "Not found." }, 404);
}
