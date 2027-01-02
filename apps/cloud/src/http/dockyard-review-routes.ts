import {
  CLOUD_REVIEW_FINDING_KINDS_HEADER,
  type CloudFindingQuickAction,
  type CloudReview,
  type CloudReviewBatchCommentInput,
  type CloudReviewDefaultReviewer,
  type CloudReviewFinding,
  type CloudReviewOptionValue,
  type CloudReviewState,
  type CloudReviewSubmissionVerdict,
} from "@t3tools/contracts/cloudReviews";
import { orgStub, type AppEnv } from "../env.ts";
import { formatOrgMemberLabel } from "../lib/message-author.ts";
import { hasDockyardPermission } from "../lib/permissions.ts";
import type { CloudSession } from "../lib/session.ts";
import {
  isCloudReviewForbiddenError,
  normalizeDecisionAlias,
  stripCloudReviewErrorPrefix,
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

const LEGACY_MACHINE_FINDING_KINDS = new Set<string>(["code", "deviation"]);

function supportedFindingKindsForRequest(
  request: Request,
  session: CloudSession,
): ReadonlySet<string> | null {
  const header = request.headers.get(CLOUD_REVIEW_FINDING_KINDS_HEADER)?.trim();
  if (header) {
    if (header === "*") return null;
    return new Set(
      header
        .split(",")
        .map((entry) => entry.trim().toLowerCase())
        .filter(Boolean),
    );
  }
  // Older T3 servers (machine-proxy without the capability header) decode CloudFindingKind
  // with a closed literal schema that only accepts "code" and "deviation".
  return session.sessionMethod === "machine-proxy" ? LEGACY_MACHINE_FINDING_KINDS : null;
}

function projectFindingForCaller(
  finding: CloudReviewFinding,
  supportedKinds: ReadonlySet<string> | null,
): CloudReviewFinding {
  if (supportedKinds === null || !finding.kind || supportedKinds.has(finding.kind)) {
    return finding;
  }
  const { kind: _unsupported, ...rest } = finding;
  return rest;
}

function projectReviewForCaller<T extends CloudReview>(
  review: T,
  supportedKinds: ReadonlySet<string> | null,
): T {
  if (supportedKinds === null || review.findings.length === 0) return review;
  let changed = false;
  const findings = review.findings.map((finding) => {
    const next = projectFindingForCaller(finding, supportedKinds);
    if (next !== finding) changed = true;
    return next;
  });
  return changed ? { ...review, findings } : review;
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
  const projectReviewsMatch = /^\/api\/dockyard\/projects\/([^/]+)\/reviews(\/settings)?$/.exec(
    pathname,
  );
  const scopedProjectId = projectReviewsMatch?.[1]
    ? decodeURIComponent(projectReviewsMatch[1]).trim() || undefined
    : undefined;
  const isProjectReviewsSettings = Boolean(projectReviewsMatch?.[2]);
  const isProjectReviewsRoot = Boolean(projectReviewsMatch && !projectReviewsMatch[2]);

  if (
    !projectReviewsMatch &&
    pathname !== "/api/dockyard/reviews" &&
    !pathname.startsWith("/api/dockyard/reviews/")
  ) {
    return null;
  }

  const method = request.method.toUpperCase();
  const canWrite = hasDockyardPermission(session, "threads:write");
  const canManageOrg = hasDockyardPermission(session, "org:manage");
  const viewer = {
    userId: session.userId,
    userLogin: session.githubLogin,
    canWrite,
  };
  const displayName = formatOrgMemberLabel({
    userId: session.userId,
    displayName: session.displayName,
    githubLogin: session.githubLogin,
  });
  const orgDo = orgStub(env, session.orgId);

  // GET / PUT /api/dockyard/reviews/settings OR /api/dockyard/projects/:projectId/reviews/settings
  if (pathname === "/api/dockyard/reviews/settings" || isProjectReviewsSettings) {
    const envId = request.headers.get("X-D7-Environment-Id")?.trim() || undefined;
    const queryProjectId =
      scopedProjectId ?? (url.searchParams.get("projectId")?.trim() || undefined);
    const queryLocalProjectId =
      url.searchParams.get("localProjectId")?.trim() ||
      request.headers.get("X-D7-Local-Project-Id")?.trim() ||
      undefined;
    const queryRepo = url.searchParams.get("repo")?.trim() || undefined;
    if (method === "GET") {
      const isProjectScoped = Boolean(queryProjectId || queryLocalProjectId || queryRepo);
      const resolvedProjectId = isProjectScoped
        ? await orgDo.resolveCloudProjectIdForReviewSettings({
            projectId: queryProjectId,
            localProjectId: queryLocalProjectId,
            environmentId: envId,
            repo: queryRepo,
          })
        : null;
      const settings = await orgDo.getCloudReviewDefaultReviewerSettings(resolvedProjectId);
      if (isProjectScoped && !resolvedProjectId) {
        return json({
          defaultReviewer: settings.defaultReviewer,
          inherited: true,
          projectId: null,
        });
      }
      return json(settings);
    }
    if (method === "PUT" || method === "PATCH") {
      const body = await readJsonObject(request);
      if (!body) return json({ error: "Expected JSON object body." }, 400);
      const bodyProjectId =
        queryProjectId ??
        (typeof body.projectId === "string" && body.projectId.trim()
          ? body.projectId.trim()
          : undefined);
      const bodyLocalProjectId =
        (typeof body.localProjectId === "string" && body.localProjectId.trim()
          ? body.localProjectId.trim()
          : undefined) ?? queryLocalProjectId;
      const bodyRepo =
        (typeof body.repo === "string" && body.repo.trim() ? body.repo.trim() : undefined) ??
        queryRepo;
      const isProjectScoped = Boolean(bodyProjectId || bodyLocalProjectId || bodyRepo);
      const allowed = isProjectScoped
        ? hasDockyardPermission(session, "projects:manage") || canManageOrg
        : canManageOrg;
      if (!allowed) {
        return json(
          {
            error: isProjectScoped
              ? "Forbidden: project management permission required."
              : "Forbidden: organization admin permission required.",
          },
          403,
        );
      }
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
      try {
        const resolvedProjectId = isProjectScoped
          ? await orgDo.resolveCloudProjectIdForReviewSettings({
              projectId: bodyProjectId,
              localProjectId: bodyLocalProjectId,
              environmentId: envId,
              repo: bodyRepo,
              createIfMissing: next !== null,
              userId: session.userId,
            })
          : null;
        if (isProjectScoped && !resolvedProjectId) {
          if (next === null) {
            const orgSettings = await orgDo.getCloudReviewDefaultReviewerSettings(null);
            return json({
              defaultReviewer: orgSettings.defaultReviewer,
              inherited: true,
              projectId: null,
            });
          }
          return json({ error: "Cloud project not found." }, 404);
        }
        const settings = await orgDo.setCloudReviewDefaultReviewer(next, resolvedProjectId);
        return json(settings);
      } catch (error) {
        return json(
          { error: error instanceof Error ? error.message : "Could not update review settings." },
          400,
        );
      }
    }
    return json({ error: "Method not allowed." }, 405);
  }

  // GET / POST /api/dockyard/reviews OR /api/dockyard/projects/:projectId/reviews
  if (pathname === "/api/dockyard/reviews" || isProjectReviewsRoot) {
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
      const rawSince = url.searchParams.get("sinceRevision");
      const sinceRevision =
        rawSince !== null && rawSince.trim() !== "" && Number.isFinite(Number(rawSince))
          ? Math.floor(Number(rawSince))
          : undefined;
      const projectId = scopedProjectId ?? (url.searchParams.get("projectId")?.trim() || undefined);
      const reviews = await orgDo.listCloudReviews(
        {
          ...(url.searchParams.get("threadId")?.trim()
            ? { threadId: url.searchParams.get("threadId")!.trim() }
            : {}),
          ...(url.searchParams.get("repo")?.trim()
            ? { repo: url.searchParams.get("repo")!.trim() }
            : {}),
          ...(url.searchParams.get("branch")?.trim()
            ? { branch: url.searchParams.get("branch")!.trim() }
            : {}),
          ...(projectId ? { projectId } : {}),
          ...(url.searchParams.get("workstreamId")?.trim()
            ? { workstreamId: url.searchParams.get("workstreamId")!.trim() }
            : {}),
          ...(state ? { state } : {}),
          ...(sinceRevision !== undefined ? { sinceRevision } : {}),
          ...(limit !== undefined ? { limit } : {}),
        },
        viewer,
      );
      const supportedKinds = supportedFindingKindsForRequest(request, session);
      return json({
        reviews: reviews.map((review) => projectReviewForCaller(review, supportedKinds)),
      });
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
      const resolvedProjectId =
        scopedProjectId ?? (typeof body.projectId === "string" ? body.projectId : undefined);
      try {
        const result = await orgDo.requestCloudReview(
          {
            title,
            ...(typeof body.instructions === "string" ? { instructions: body.instructions } : {}),
            ...(typeof body.userGuidance === "string" ? { userGuidance: body.userGuidance } : {}),
            ...(typeof body.userGuidanceTruncated === "boolean"
              ? { userGuidanceTruncated: body.userGuidanceTruncated }
              : {}),
            ...(resolvedProjectId ? { projectId: resolvedProjectId } : {}),
            ...(typeof body.localProjectId === "string"
              ? { localProjectId: body.localProjectId }
              : {}),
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
        const supportedKinds = supportedFindingKindsForRequest(request, session);
        return json(
          { ...result, review: projectReviewForCaller(result.review, supportedKinds) },
          201,
        );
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
      if (markRead && !canWrite) {
        return json({ error: "Forbidden: write permission required." }, 403);
      }
      try {
        const result = await orgDo.readCloudReviewResponses(
          idOrNumber,
          { unreadOnly, markRead },
          viewer,
        );
        const supportedKinds = supportedFindingKindsForRequest(request, session);
        return result
          ? json({ ...result, review: projectReviewForCaller(result.review, supportedKinds) })
          : json({ error: "Review not found." }, 404);
      } catch (error) {
        const status = isCloudReviewForbiddenError(error) ? 403 : 400;
        return json(
          {
            error:
              error instanceof Error
                ? stripCloudReviewErrorPrefix(error)
                : "Could not read review responses.",
          },
          status,
        );
      }
    }

    if (action === "walkthrough" && method === "GET") {
      const detail = await orgDo.getCloudReviewDetail(idOrNumber, viewer);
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

    const supportedKinds = supportedFindingKindsForRequest(request, session);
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
          viewer,
        );
        return result
          ? json({ ...result, review: projectReviewForCaller(result.review, supportedKinds) })
          : json({ error: "Review not found." }, 404);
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
          viewer,
        );
        return result
          ? json({
              ...result,
              review: projectReviewForCaller(result.review, supportedKinds),
              addedFindings: result.addedFindings.map((finding) =>
                projectFindingForCaller(finding, supportedKinds),
              ),
            })
          : json({ error: "Review not found." }, 404);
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
          viewer,
        );
        return result
          ? json({ ...result, review: projectReviewForCaller(result.review, supportedKinds) })
          : json({ error: "Review not found." }, 404);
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
          viewer,
        );
        return result
          ? json({ ...result, review: projectReviewForCaller(result.review, supportedKinds) })
          : json({ error: "Review not found." }, 404);
      }

      if (action === "lifecycle") {
        const op = body.action;
        if (op !== "close" && op !== "reopen" && op !== "cancel") {
          return json({ error: "action must be close, reopen, or cancel." }, 400);
        }
        const result = await orgDo.lifecycleCloudReview(
          idOrNumber,
          op,
          typeof body.reason === "string" ? body.reason : undefined,
          actor,
          viewer,
        );
        return result
          ? json({ ...result, review: projectReviewForCaller(result.review, supportedKinds) })
          : json({ error: "Review not found." }, 404);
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
          viewer,
        );
        return result
          ? json({ ...result, review: projectReviewForCaller(result.review, supportedKinds) })
          : json({ error: "Review not found." }, 404);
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
          viewer,
        );
        return result
          ? json({ ...result, review: projectReviewForCaller(result.review, supportedKinds) })
          : json({ error: "Review not found." }, 404);
      }

      if (action === "walkthrough") {
        if (!Array.isArray(body.steps)) {
          return json({ error: "walkthrough requires a steps array." }, 400);
        }
        const review = await orgDo.setCloudReviewWalkthrough(
          idOrNumber,
          body as unknown as CloudReviewWalkthroughInput,
          actor,
          viewer,
        );
        return review
          ? json({ review: projectReviewForCaller(review, supportedKinds) })
          : json({ error: "Review not found." }, 404);
      }
    } catch (error) {
      const status = isCloudReviewForbiddenError(error) ? 403 : 400;
      return json(
        {
          error:
            error instanceof Error
              ? stripCloudReviewErrorPrefix(error)
              : "Review operation failed.",
        },
        status,
      );
    }
  }

  // GET /api/dockyard/reviews/:id
  const singleMatch = /^\/api\/dockyard\/reviews\/([^/]+)$/.exec(pathname);
  if (singleMatch?.[1]) {
    if (method !== "GET") return json({ error: "Method not allowed." }, 405);
    const idOrNumber = decodeURIComponent(singleMatch[1]);
    const review = await orgDo.getCloudReviewDetail(idOrNumber, viewer);
    const supportedKinds = supportedFindingKindsForRequest(request, session);
    return review
      ? json({ review: projectReviewForCaller(review, supportedKinds) })
      : json({ error: "Review not found." }, 404);
  }

  return json({ error: "Not found." }, 404);
}
