import {
  CloudFindingKind,
  CloudFindingSeverity,
  CloudReviewState,
  CloudReviewSubmissionVerdict,
  CloudReviewWalkthroughStepKind,
} from "@t3tools/contracts/cloudReviews";
import * as Schema from "effect/Schema";

import { normalizeDecisionAlias } from "../reviews/cloudReviews.ts";
import { action, refusal, defined, found, viewerOf, type ActionContext } from "./action.ts";
import { filled, filledList, Flag, Id, note, opt, PositiveInt, text } from "./fields.ts";

const ReviewId = Schema.Union([Id, PositiveInt]);
const Optional = opt(Schema.String);
const reviewer = {
  reviewId: ReviewId,
  reviewerId: opt(PositiveInt),
  subagent: opt(note(Schema.String, "tells concurrent reviewers apart")),
};
const anchor = {
  findingId: opt(PositiveInt),
  stepIndex: opt(PositiveInt),
  hunkId: Optional,
  path: Optional,
  line: opt(PositiveInt),
};

const actorOf = ({ caller, local }: ActionContext, kind: "agent" | "user" = "agent") => ({
  kind,
  userId: caller.userId,
  displayName: caller.displayName,
  avatarUrl: caller.avatarUrl,
  model: local.model,
  threadId: caller.threadId,
});

const modelOf = ({ local }: ActionContext) => (local.model ? { model: local.model } : {});

/** Reviews go by their id; the number is only for older links. */
const withoutNumber = <A extends { readonly number?: number }>({ number: _, ...review }: A) =>
  review;

/** Drops the potentially 32 KB user guidance body from write replies that do not need it. */
const withoutUserGuidance = <A extends { readonly userGuidance?: string }>({
  userGuidance: _,
  ...review
}: A) => review;

const reviewed = <
  A extends { readonly review: { readonly number?: number; readonly userGuidance?: string } },
>(
  result: A | null,
  options?: { readonly includeUserGuidance?: boolean },
) => {
  const { review, ...rest } = found(result, "Review");
  const skipped = (rest as { readonly deferredFilingSkipped?: number }).deferredFilingSkipped ?? 0;
  const cleaned = withoutNumber(review);
  return {
    ...rest,
    review: options?.includeUserGuidance ? cleaned : withoutUserGuidance(cleaned),
    ...(skipped > 0
      ? {
          warning: `${skipped} deferred finding(s) were not filed as workstream tasks because no active workstream is linked to this review.`,
        }
      : {}),
  };
};

function buildReviewerGuidance(review: {
  readonly userGuidance?: string;
  readonly userGuidanceTruncated?: boolean;
  readonly implementerThreadId?: string;
  readonly requestedThreadId?: string;
}): string {
  const threadId = review.implementerThreadId ?? review.requestedThreadId;
  const parts = [
    'Review code correctness (kind: "code"), fidelity to the user\'s instructions (kind: "deviation"), and codebase ownership/craft (kind: "shortcut"). Flag any way the implementation deviated from, "creatively interpreted", or went outside what the user asked for as a separate finding with kind: "deviation". Also flag any place where the agent did not treat the codebase as its own (such as workarounds, inelegant or bolted-on implementations, avoiding deeper refactoring that the codebase needed, or patching around symptoms instead of fixing the root design) as a separate finding with kind: "shortcut".',
  ];
  if (review.userGuidance) {
    if (review.userGuidanceTruncated) {
      parts.push(
        `userGuidance was truncated to fit the 32 KB limit${threadId ? `; inspect thread "${threadId}" with t3_thread_read (view: "messages" or view: "activity" with itemId/textOffset) to read any cut-off or omitted user messages` : "; use t3_thread_read on the implementer thread to inspect any cut-off or omitted user messages"}.`,
      );
    }
  } else if (threadId) {
    parts.push(
      `No userGuidance summary was attached to this review; use t3_thread_read on thread "${threadId}" if you need to check the user's original requests.`,
    );
  }
  return parts.join(" ");
}

const snakeCase: Readonly<Record<string, string>> = {
  short_summary: "title",
  failure_scenario: "failureScenario",
  start_line: "startLine",
  end_line: "endLine",
};

/** Reviewers often report findings in the shape of another review tool. */
function normalizeFindings(raw: unknown): unknown {
  if (Array.isArray(raw)) return raw.map(normalizeFindings);
  if (raw === null || typeof raw !== "object") return raw;
  const fields: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    const name = snakeCase[key] ?? key;
    if (name !== key && Object.hasOwn(raw, name)) continue;
    fields[name] =
      key === "verdict" && typeof value === "string"
        ? value.toLowerCase()
        : typeof value === "object"
          ? normalizeFindings(value)
          : value;
  }
  return fields;
}

const Finding = Schema.Struct({
  kind: opt(
    note(
      CloudFindingKind,
      '"deviation" for deviations/creative interpretations/unrequested changes vs user requirements; "shortcut" when the agent did not treat the codebase as its own (workarounds, inelegant implementations, avoiding deeper refactoring); default "code"',
    ),
  ),
  title: opt(text(120)),
  summary: opt(text(8_000)),
  failureScenario: opt(text(8_000)),
  category: opt(text(64)),
  severity: opt(CloudFindingSeverity),
  verdict: opt(Schema.NullOr(Schema.Literals(["confirmed", "plausible"]))),
  file: Optional,
  line: opt(PositiveInt),
  locations: opt(
    Schema.Array(
      Schema.Struct({
        path: Id,
        startLine: opt(PositiveInt),
        endLine: opt(PositiveInt),
        excerpt: opt(note(text(4_000), "the code, so readers need not open the file")),
      }),
    ),
  ),
});

const WalkthroughStep = Schema.Struct({
  title: Id,
  kind: opt(CloudReviewWalkthroughStepKind),
  narrative: Optional,
  hunks: opt(
    Schema.Array(
      Schema.Struct({
        hunkId: Optional,
        path: Optional,
        startLine: opt(Schema.Int),
        endLine: opt(Schema.Int),
        note: Optional,
        diff: Optional,
        movedFrom: Optional,
      }),
    ),
  ),
});

export const reviewActions = {
  request: action({
    doc: "Opens a code review of base..head, by default this checkout's branch. Then delegate it as its `guidance` says.",
    writes: true,
    legacy: { name: "d7_review_request", idempotent: false },
    input: {
      title: filled(240),
      instructions: opt(note(text(8_000), "what to focus on")),
      userGuidance: opt(
        note(
          text(32 * 1024),
          "length-limited summary of user guidance (automatically captured from the thread when available)",
        ),
      ),
      userGuidanceTruncated: opt(Flag),
      repo: Optional,
      branch: Optional,
      base: opt(note(Schema.String, "commit")),
      head: opt(note(Schema.String, "commit")),
      snapshotOf: opt(note(Schema.String, "the original head, if snapshotted")),
      workstreamId: opt(note(Schema.String, "gets the deferred findings")),
      projectId: Optional,
    },
    returns: "Review & { defaultReviewer: object; guidance: string }",
    run: async (input, context) => {
      const { org, caller, local, legacyNames } = context;
      const { watcher } = context.thread();
      // Machine-collected guidance from the actual thread transcript takes precedence over caller text.
      const guidanceInput = local.userGuidance
        ? {
            userGuidance: local.userGuidance.summary,
            userGuidanceTruncated: local.userGuidance.truncated,
          }
        : input.userGuidance !== undefined
          ? {
              userGuidance: input.userGuidance,
              ...(input.userGuidanceTruncated !== undefined
                ? { userGuidanceTruncated: input.userGuidanceTruncated }
                : {}),
            }
          : {};
      const result = await org.requestCloudReview(
        {
          ...defined({ ...local.checkout }),
          ...defined(input),
          ...guidanceInput,
          title: input.title,
          ...(local.model ? { implementerModel: local.model } : {}),
          ...(local.localProjectId ? { localProjectId: local.localProjectId } : {}),
          requestedThreadId: watcher,
          implementerThreadId: watcher,
          ...(caller.environmentId ? { environmentId: caller.environmentId } : {}),
        },
        actorOf(context),
      );
      const { providerInstanceId, model, options } = result.defaultReviewer;
      const target = {
        providerInstanceId,
        model,
        ...(options && Object.keys(options).length > 0 ? { options } : {}),
      };
      const { id } = result.review;
      const calls = legacyNames
        ? `call ${legacyNames["reviews.start"]}, ${legacyNames["reviews.findings"]}, and ${legacyNames["reviews.finish"]} with reviewId "${id}"`
        : `record it in d7_transact on d7.reviews.get("${id}"): start(), then report(findings) and finish({ summary })`;
      const truncationNote = result.review.userGuidanceTruncated
        ? ` Note that userGuidance was truncated at 32 KB; they can use t3_thread_read on thread "${watcher}" for full messages.`
        : "";
      return {
        ...result,
        review: withoutUserGuidance(withoutNumber(result.review)),
        guidance: `Delegate review ${id} via delegate_task (role: "review", isolation: "shared", target: ${JSON.stringify(target)}). Instruct the reviewer to inspect read-only, compare the changes against the review's userGuidance and flag any deviations, creative interpretations of user requirements, or unrequested changes as separate findings with kind: "deviation", flag any instances where the agent did not treat the codebase as its own (workarounds, inelegant implementations, or avoiding deeper refactoring) as separate findings with kind: "shortcut", and ${calls}.${truncationNote} Refer to this review by its id (${id}), never a #number. Limit to at most 4 review rounds.`,
      };
    },
  }),

  list: action({
    doc: "The organization's code reviews.",
    legacy: { name: "d7_review_list", key: "reviews" },
    input: {
      threadId: Optional,
      repo: Optional,
      branch: Optional,
      projectId: Optional,
      workstreamId: Optional,
      state: opt(CloudReviewState),
      limit: opt(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
    },
    returns: "Review[]",
    run: async (filters, context) =>
      (
        await context.org.listCloudReviews(
          Object.fromEntries(
            Object.entries(filters).filter(([, value]) =>
              typeof value === "string" ? value.trim() : value !== undefined,
            ),
          ),
          viewerOf(context),
        )
      ).map(withoutNumber),
  }),

  show: action({
    doc: "One code review in full.",
    legacy: { name: "d7_review_show", key: "review" },
    input: { reviewId: ReviewId },
    returns: "Review & { responses: object[]; events: object[]; walkthrough: object | null }",
    run: async ({ reviewId }, context) =>
      withoutNumber(
        found(await context.org.getCloudReviewDetail(reviewId, viewerOf(context)), "Review"),
      ),
  }),

  start: action({
    doc: "Joins a review as a reviewer. Several may review at once.",
    writes: true,
    legacy: { name: "d7_review_start" },
    input: { reviewId: ReviewId, subagent: reviewer.subagent },
    returns: "Review & { reviewer: { id: number }; reviewerGuidance: string }",
    run: async ({ reviewId, subagent }, context) => {
      const started = reviewed(
        await context.org.startCloudReviewReviewer(
          reviewId,
          {
            ...modelOf(context),
            ...defined({ subagent }),
            t3codeThreadId: context.thread().watcher,
          },
          actorOf(context),
          viewerOf(context),
        ),
        { includeUserGuidance: true },
      );
      return {
        ...started,
        reviewerGuidance: buildReviewerGuidance(started.review),
      };
    },
  }),

  findings: action({
    doc: "Reports a reviewer's findings, `[]` if there are none.",
    writes: true,
    legacy: { name: "d7_review_findings", idempotent: false },
    normalize: normalizeFindings,
    input: { ...reviewer, findings: Schema.Array(Finding) },
    returns: "Reviewed",
    run: async ({ reviewId, findings, ...who }, context) =>
      reviewed(
        await context.org.reportCloudReviewFindings(
          reviewId,
          { ...modelOf(context), ...defined(who), findings },
          actorOf(context),
          viewerOf(context),
        ),
      ),
  }),

  finish: action({
    doc: "Ends a reviewer's pass. The review closes by itself once all are done and no finding is open or accepted.",
    writes: true,
    legacy: { name: "d7_review_finish" },
    input: {
      ...reviewer,
      status: opt(Schema.Literals(["done", "failed"])),
      summary: opt(text(4_000)),
      reason: opt(note(text(2_000), "for failed")),
      reportMarkdown: opt(text(64_000)),
    },
    returns: "Reviewed",
    run: async ({ reviewId, status, ...report }, context) =>
      reviewed(
        await context.org.finishCloudReviewReviewer(
          reviewId,
          { ...modelOf(context), ...defined(report), status: status ?? "done" },
          actorOf(context),
          viewerOf(context),
        ),
      ),
  }),

  triage: action({
    doc: "Decides findings. `fixed` needs its commit, where or notes, `invalid` its evidence, the others a reason. Deferred findings become workstream tasks when the review closes.",
    writes: true,
    legacy: { name: "d7_review_triage" },
    input: {
      reviewId: ReviewId,
      findingIds: filledList(PositiveInt, 500),
      decision: Schema.Literals([
        "accept",
        "fixed",
        "defer",
        "dismiss",
        "wont_fix",
        "invalid",
        "reopen",
        "accepted",
        "deferred",
        "dismissed",
        "open",
      ]),
      reason: opt(text(2_000)),
      commit: opt(text(80)),
      where: opt(text(240)),
      notes: opt(text(2_000)),
      evidence: opt(text(8_000)),
    },
    returns: "Reviewed",
    run: async ({ reviewId, decision: alias, ...triage }, context) => {
      const decision = normalizeDecisionAlias(alias);
      if (!decision) throw refusal(400, `Unknown decision ${alias}.`);
      return reviewed(
        await context.org.triageCloudReviewFindings(
          reviewId,
          { ...defined(triage), decision },
          actorOf(context),
          viewerOf(context),
        ),
      );
    },
  }),

  lifecycle: action({
    doc: "Closes, reopens or cancels a review.",
    writes: true,
    legacy: { name: "d7_review_lifecycle" },
    input: {
      reviewId: ReviewId,
      action: Schema.Literals(["close", "reopen", "cancel"]),
      reason: opt(text(2_000)),
    },
    returns: "Reviewed",
    run: async ({ reviewId, action: change, reason }, context) =>
      reviewed(
        await context.org.lifecycleCloudReview(
          reviewId,
          change,
          reason,
          actorOf(context),
          viewerOf(context),
        ),
      ),
  }),

  respond: action({
    doc: "Comments on the review, a finding, or a walkthrough step, hunk or line. `submit` gives a verdict with comments; `list` reads the responses. asUser only records the user's explicit word.",
    writes: true,
    legacy: { name: "d7_review_respond", idempotent: false },
    input: {
      reviewId: ReviewId,
      mode: opt(Schema.Literals(["comment", "submit", "list"])),
      body: opt(text(16_000)),
      ...anchor,
      verdict: opt(CloudReviewSubmissionVerdict),
      comments: opt(Schema.Array(Schema.Struct({ body: Id, ...anchor }))),
      unreadOnly: opt(Flag),
      markRead: opt(Flag),
      asUser: opt(Flag),
    },
    returns: "Review & { responses?: object[] }",
    run: async (input, context) => {
      const { reviewId, mode, body, verdict, comments, unreadOnly, markRead, asUser } = input;
      const { findingId, stepIndex, hunkId, path, line } = input;
      const { org, local } = context;
      const viewer = viewerOf(context);
      if (mode === "list") {
        return reviewed(
          await org.readCloudReviewResponses(
            reviewId,
            { unreadOnly: unreadOnly === true, markRead: markRead === true },
            viewer,
          ),
        );
      }
      if (asUser && local.limit) throw refusal(403, local.limit.reason);
      const actor = actorOf(context, asUser ? "user" : "agent");
      if (mode === "submit") {
        return reviewed(
          await org.submitCloudReview(
            reviewId,
            {
              verdict: verdict ?? "comment",
              ...(body === undefined ? {} : { comment: body }),
              ...(comments ? { comments: comments.map(defined) } : {}),
            },
            actor,
            viewer,
          ),
        );
      }
      if (!body?.trim()) throw refusal(400, "body is required.");
      return reviewed(
        await org.respondCloudReview(
          reviewId,
          { body: body.trim(), ...defined({ findingId, stepIndex, hunkId, path, line }) },
          actor,
          viewer,
        ),
      );
    },
  }),

  walkthrough: action({
    doc: "Reads the review's narrated walkthrough, or with steps writes it.",
    writes: true,
    legacy: { name: "d7_review_walkthrough" },
    input: {
      reviewId: ReviewId,
      action: opt(Schema.Literals(["get", "set"])),
      overview: opt(text(4_000)),
      otherSummary: opt(text(4_000)),
      steps: opt(Schema.Array(WalkthroughStep)),
    },
    returns: "Review",
    run: async ({ reviewId, action: change, steps, ...summaries }, context) => {
      const { org } = context;
      const viewer = viewerOf(context);
      if (steps === undefined) {
        if (change === "set") {
          throw refusal(400, "steps is required to set a walkthrough.");
        }
        const review = found(await org.getCloudReviewDetail(reviewId, viewer), "Review");
        return { reviewId: review.id, walkthrough: review.walkthrough };
      }
      const review = await org.setCloudReviewWalkthrough(
        reviewId,
        { ...defined(summaries), steps },
        actorOf(context),
        viewer,
      );
      return { review: withoutUserGuidance(withoutNumber(found(review, "Review"))) };
    },
  }),
};
