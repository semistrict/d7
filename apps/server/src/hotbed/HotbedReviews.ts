import {
  HotbedCommandError,
  type HotbedFindingDecision,
  type HotbedFindingSeverity,
  type HotbedFindingVerdict,
  type HotbedPullRequestReviewsInput,
  type HotbedReview,
  type HotbedReviewFinding,
  type HotbedReviewLocation,
  type HotbedReviewReviewer,
  type HotbedReviewerState,
  type HotbedReviewsResult,
  type HotbedReviewState,
  type HotbedThreadReviewsInput,
} from "@t3tools/contracts/hotbed";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import type * as ProcessRunner from "../processRunner.ts";

export const EMPTY_REVIEWS_RESULT: HotbedReviewsResult = {
  reviews: [],
};

const REVIEWS_LIST_LIMIT = "30";

// Project only the fields D7 displays and cap prose length so responses stay well below output caps.
const REVIEWS_LIST_JQ =
  '{reviews:[(.reviews // [])[] | {id,project,repo,title,base,head,branch,snapshotOf,state,summary:((.summary // "")[0:500]),model,implementerModel,requestedAt:(.requested.at // null),updatedAt:(.updatedAt // null),requestedThreadId:(.requested.t3codeThreadId // null),implementerThreadId:(.implementer.t3codeThreadId // null),cockpitUrl,walkthroughSteps,important,preExisting,nits,open,accepted,responses,reviewers:[(.reviewers // [])[] | {id,model,subagent,session,t3codeThreadId,state,summary:((.summary // "")[0:320]),findingsCount,startedAt:(.started.at // null),endedAt:(.ended.at // null)}],findings:[(.findings // [])[] | {id,title,summary:((.summary // "")[0:320]),category,severity,verdict,decision,decisionReason:((.decided.reason // "")[0:240]),reviewerId,boardTaskId,locations:[(.locations // [])[] | {path,startLine,endLine}]}]}]}';

const RawNumberOrString = Schema.Union([Schema.Number, Schema.String]);

const RawLocation = Schema.Struct({
  path: Schema.optionalKey(Schema.NullOr(Schema.String)),
  startLine: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  endLine: Schema.optionalKey(Schema.NullOr(Schema.Number)),
});

const RawFinding = Schema.Struct({
  id: Schema.Number,
  title: Schema.optionalKey(Schema.NullOr(Schema.String)),
  summary: Schema.optionalKey(Schema.NullOr(Schema.String)),
  category: Schema.optionalKey(Schema.NullOr(Schema.String)),
  severity: Schema.optionalKey(Schema.NullOr(RawNumberOrString)),
  verdict: Schema.optionalKey(Schema.NullOr(RawNumberOrString)),
  decision: Schema.optionalKey(Schema.NullOr(RawNumberOrString)),
  decisionReason: Schema.optionalKey(Schema.NullOr(Schema.String)),
  reviewerId: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  boardTaskId: Schema.optionalKey(Schema.NullOr(RawNumberOrString)),
  locations: Schema.optionalKey(Schema.NullOr(Schema.Array(RawLocation))),
});

const RawReviewer = Schema.Struct({
  id: Schema.Number,
  model: Schema.optionalKey(Schema.NullOr(Schema.String)),
  subagent: Schema.optionalKey(Schema.NullOr(Schema.String)),
  session: Schema.optionalKey(Schema.NullOr(Schema.String)),
  t3codeThreadId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  state: Schema.optionalKey(Schema.NullOr(RawNumberOrString)),
  summary: Schema.optionalKey(Schema.NullOr(Schema.String)),
  findingsCount: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  startedAt: Schema.optionalKey(Schema.NullOr(RawNumberOrString)),
  endedAt: Schema.optionalKey(Schema.NullOr(RawNumberOrString)),
});

const RawReview = Schema.Struct({
  id: Schema.Number,
  project: Schema.optionalKey(Schema.NullOr(Schema.String)),
  repo: Schema.optionalKey(Schema.NullOr(Schema.String)),
  title: Schema.optionalKey(Schema.NullOr(Schema.String)),
  base: Schema.optionalKey(Schema.NullOr(Schema.String)),
  head: Schema.optionalKey(Schema.NullOr(Schema.String)),
  branch: Schema.optionalKey(Schema.NullOr(Schema.String)),
  snapshotOf: Schema.optionalKey(Schema.NullOr(Schema.String)),
  state: Schema.optionalKey(Schema.NullOr(RawNumberOrString)),
  summary: Schema.optionalKey(Schema.NullOr(Schema.String)),
  model: Schema.optionalKey(Schema.NullOr(Schema.String)),
  implementerModel: Schema.optionalKey(Schema.NullOr(Schema.String)),
  requestedAt: Schema.optionalKey(Schema.NullOr(RawNumberOrString)),
  updatedAt: Schema.optionalKey(Schema.NullOr(RawNumberOrString)),
  requestedThreadId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  implementerThreadId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  cockpitUrl: Schema.optionalKey(Schema.NullOr(Schema.String)),
  walkthroughSteps: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  important: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  preExisting: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  nits: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  open: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  accepted: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  responses: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  reviewers: Schema.optionalKey(Schema.NullOr(Schema.Array(RawReviewer))),
  findings: Schema.optionalKey(Schema.NullOr(Schema.Array(RawFinding))),
});

const RawReviewsList = Schema.Struct({
  reviews: Schema.optionalKey(Schema.NullOr(Schema.Array(RawReview))),
});

const decodeReviewsList = Schema.decodeUnknownOption(Schema.fromJsonString(RawReviewsList));

function nonEmpty(value: string | null | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function positiveTimestamp(value: number | string | null | undefined): number | undefined {
  if (typeof value === "number") {
    return Number.isFinite(value) && value > 0 ? value : undefined;
  }
  if (typeof value === "string") {
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
  }
  return undefined;
}

function nonNegInt(value: number | null | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
}

function normalizeReviewState(raw: number | string | null | undefined): HotbedReviewState {
  if (typeof raw === "number") {
    switch (raw) {
      case 1:
        return "requested";
      case 2:
        return "in_progress";
      case 3:
        return "done";
      case 4:
        return "failed";
      case 5:
        return "cancelled";
      case 6:
        return "closed";
      default:
        return "requested";
    }
  }
  const normalized = (raw ?? "")
    .trim()
    .toUpperCase()
    .replace(/^REVIEW_STATE_/, "");
  switch (normalized) {
    case "IN_PROGRESS":
      return "in_progress";
    case "DONE":
      return "done";
    case "FAILED":
      return "failed";
    case "CANCELLED":
      return "cancelled";
    case "CLOSED":
      return "closed";
    default:
      return "requested";
  }
}

function normalizeReviewerState(raw: number | string | null | undefined): HotbedReviewerState {
  if (typeof raw === "number") {
    switch (raw) {
      case 2:
        return "done";
      case 3:
        return "failed";
      default:
        return "in_progress";
    }
  }
  const normalized = (raw ?? "")
    .trim()
    .toUpperCase()
    .replace(/^REVIEWER_STATE_/, "");
  switch (normalized) {
    case "DONE":
      return "done";
    case "FAILED":
      return "failed";
    default:
      return "in_progress";
  }
}

function normalizeSeverity(raw: number | string | null | undefined): HotbedFindingSeverity {
  if (typeof raw === "number") {
    switch (raw) {
      case 1:
        return "important";
      case 2:
        return "pre_existing";
      default:
        return "nit";
    }
  }
  const normalized = (raw ?? "")
    .trim()
    .toUpperCase()
    .replace(/^FINDING_SEVERITY_/, "");
  switch (normalized) {
    case "IMPORTANT":
      return "important";
    case "PRE_EXISTING":
      return "pre_existing";
    default:
      return "nit";
  }
}

function normalizeVerdict(
  raw: number | string | null | undefined,
): HotbedFindingVerdict | undefined {
  if (typeof raw === "number") {
    if (raw === 1) return "confirmed";
    if (raw === 2) return "plausible";
    return undefined;
  }
  const normalized = (raw ?? "")
    .trim()
    .toUpperCase()
    .replace(/^FINDING_VERDICT_/, "");
  if (normalized === "CONFIRMED") return "confirmed";
  if (normalized === "PLAUSIBLE") return "plausible";
  return undefined;
}

function normalizeDecision(raw: number | string | null | undefined): HotbedFindingDecision {
  if (typeof raw === "number") {
    switch (raw) {
      case 2:
        return "accepted";
      case 3:
        return "dismissed";
      case 4:
        return "fixed";
      case 5:
        return "invalid";
      case 6:
        return "wont_fix";
      case 7:
        return "deferred";
      default:
        return "open";
    }
  }
  const normalized = (raw ?? "")
    .trim()
    .toUpperCase()
    .replace(/^FINDING_DECISION_/, "");
  switch (normalized) {
    case "ACCEPTED":
      return "accepted";
    case "DISMISSED":
      return "dismissed";
    case "WONT_FIX":
      return "wont_fix";
    case "DEFERRED":
      return "deferred";
    case "FIXED":
      return "fixed";
    case "INVALID":
      return "invalid";
    default:
      return "open";
  }
}

function normalizeLocation(raw: typeof RawLocation.Type): HotbedReviewLocation | null {
  const path = nonEmpty(raw.path);
  if (!path) return null;
  const startLine =
    typeof raw.startLine === "number" && Number.isFinite(raw.startLine) && raw.startLine > 0
      ? Math.trunc(raw.startLine)
      : undefined;
  const endLine =
    typeof raw.endLine === "number" && Number.isFinite(raw.endLine) && raw.endLine > 0
      ? Math.trunc(raw.endLine)
      : undefined;
  return {
    path,
    ...(startLine !== undefined ? { startLine } : {}),
    ...(endLine !== undefined ? { endLine } : {}),
  };
}

function normalizeFinding(raw: typeof RawFinding.Type): HotbedReviewFinding | null {
  if (!Number.isFinite(raw.id) || raw.id <= 0) return null;
  const title = nonEmpty(raw.title) ?? `Finding #${Math.trunc(raw.id)}`;
  const summary = nonEmpty(raw.summary);
  const category = nonEmpty(raw.category);
  const verdict = normalizeVerdict(raw.verdict);
  const decisionReason = nonEmpty(raw.decisionReason);
  const reviewerId =
    typeof raw.reviewerId === "number" && Number.isFinite(raw.reviewerId) && raw.reviewerId > 0
      ? Math.trunc(raw.reviewerId)
      : undefined;
  const boardTaskIdRaw =
    typeof raw.boardTaskId === "number"
      ? raw.boardTaskId > 0
        ? String(Math.trunc(raw.boardTaskId))
        : undefined
      : nonEmpty(raw.boardTaskId);
  const boardTaskId = boardTaskIdRaw && boardTaskIdRaw !== "0" ? boardTaskIdRaw : undefined;
  const locations = (raw.locations ?? [])
    .map(normalizeLocation)
    .filter((loc): loc is HotbedReviewLocation => loc !== null);
  return {
    id: Math.trunc(raw.id),
    title,
    severity: normalizeSeverity(raw.severity),
    decision: normalizeDecision(raw.decision),
    locations,
    ...(summary !== undefined ? { summary } : {}),
    ...(category !== undefined ? { category } : {}),
    ...(verdict !== undefined ? { verdict } : {}),
    ...(decisionReason !== undefined ? { decisionReason } : {}),
    ...(reviewerId !== undefined ? { reviewerId } : {}),
    ...(boardTaskId !== undefined ? { boardTaskId } : {}),
  };
}

function normalizeReviewer(raw: typeof RawReviewer.Type): HotbedReviewReviewer | null {
  if (!Number.isFinite(raw.id) || raw.id <= 0) return null;
  const model = nonEmpty(raw.model);
  const subagent = nonEmpty(raw.subagent);
  const session = nonEmpty(raw.session);
  const t3codeThreadId = nonEmpty(raw.t3codeThreadId);
  const summary = nonEmpty(raw.summary);
  const startedAt = positiveTimestamp(raw.startedAt);
  const endedAt = positiveTimestamp(raw.endedAt);
  return {
    id: Math.trunc(raw.id),
    state: normalizeReviewerState(raw.state),
    findingsCount: nonNegInt(raw.findingsCount),
    ...(model !== undefined ? { model } : {}),
    ...(subagent !== undefined ? { subagent } : {}),
    ...(session !== undefined ? { session } : {}),
    ...(t3codeThreadId !== undefined ? { t3codeThreadId } : {}),
    ...(summary !== undefined ? { summary } : {}),
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(endedAt !== undefined ? { endedAt } : {}),
  };
}

function normalizeReview(raw: typeof RawReview.Type): HotbedReview | null {
  if (!Number.isFinite(raw.id) || raw.id <= 0) return null;
  const project = nonEmpty(raw.project) ?? "default";
  const repo = nonEmpty(raw.repo);
  const title = nonEmpty(raw.title) ?? `Review #${Math.trunc(raw.id)}`;
  const base = nonEmpty(raw.base);
  const head = nonEmpty(raw.head);
  const branch = nonEmpty(raw.branch);
  const snapshotOf = nonEmpty(raw.snapshotOf);
  const summary = nonEmpty(raw.summary);
  const model = nonEmpty(raw.model);
  const implementerModel = nonEmpty(raw.implementerModel);
  const requestedAt = positiveTimestamp(raw.requestedAt);
  const updatedAt = positiveTimestamp(raw.updatedAt);
  const requestedThreadId = nonEmpty(raw.requestedThreadId);
  const implementerThreadId = nonEmpty(raw.implementerThreadId);
  const cockpitUrl = nonEmpty(raw.cockpitUrl);
  const walkthroughSteps =
    typeof raw.walkthroughSteps === "number" &&
    Number.isFinite(raw.walkthroughSteps) &&
    raw.walkthroughSteps > 0
      ? Math.trunc(raw.walkthroughSteps)
      : undefined;
  const reviewers = (raw.reviewers ?? [])
    .map(normalizeReviewer)
    .filter((entry): entry is HotbedReviewReviewer => entry !== null);
  const findings = (raw.findings ?? [])
    .map(normalizeFinding)
    .filter((entry): entry is HotbedReviewFinding => entry !== null);
  return {
    id: Math.trunc(raw.id),
    project,
    title,
    state: normalizeReviewState(raw.state),
    counts: {
      important: nonNegInt(raw.important),
      preExisting: nonNegInt(raw.preExisting),
      nits: nonNegInt(raw.nits),
      open: nonNegInt(raw.open),
      accepted: nonNegInt(raw.accepted),
      responses: nonNegInt(raw.responses),
    },
    reviewers,
    findings,
    ...(repo !== undefined ? { repo } : {}),
    ...(base !== undefined ? { base } : {}),
    ...(head !== undefined ? { head } : {}),
    ...(branch !== undefined ? { branch } : {}),
    ...(snapshotOf !== undefined ? { snapshotOf } : {}),
    ...(summary !== undefined ? { summary } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(implementerModel !== undefined ? { implementerModel } : {}),
    ...(requestedAt !== undefined ? { requestedAt } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
    ...(requestedThreadId !== undefined ? { requestedThreadId } : {}),
    ...(implementerThreadId !== undefined ? { implementerThreadId } : {}),
    ...(cockpitUrl !== undefined ? { cockpitUrl } : {}),
    ...(walkthroughSteps !== undefined ? { walkthroughSteps } : {}),
  };
}

function parseHotbedReviewsOutput(stdout: string): HotbedReviewsResult | null {
  const decoded = decodeReviewsList(stdout.trim());
  if (decoded._tag === "None") return null;
  const reviews = (decoded.value.reviews ?? [])
    .map(normalizeReview)
    .filter((entry): entry is HotbedReview => entry !== null);
  return { reviews };
}

function mergeReviewsById(
  lists: ReadonlyArray<ReadonlyArray<HotbedReview>>,
): ReadonlyArray<HotbedReview> {
  const byId = new Map<number, HotbedReview>();
  for (const list of lists) {
    for (const review of list) {
      if (!byId.has(review.id)) {
        byId.set(review.id, review);
      }
    }
  }
  return [...byId.values()].sort((left, right) => {
    const leftAt = left.requestedAt ?? left.updatedAt ?? 0;
    const rightAt = right.requestedAt ?? right.updatedAt ?? 0;
    if (leftAt !== rightAt) return rightAt - leftAt;
    return right.id - left.id;
  });
}

export interface HotbedReviewsOpsDeps {
  readonly command: string | undefined;
  readonly runner: ProcessRunner.ProcessRunner["Service"];
  readonly commandEnv: Effect.Effect<NodeJS.ProcessEnv>;
  readonly scope: Scope.Scope;
  readonly mapRunnerError: (
    operation: string,
    error: ProcessRunner.ProcessRunError,
  ) => Effect.Effect<never, HotbedCommandError>;
  readonly mapCliFailure: (
    operation: string,
    result: ProcessRunner.ProcessRunOutput,
  ) => Effect.Effect<never, HotbedCommandError>;
}

export function makeHotbedReviewsOps(deps: HotbedReviewsOpsDeps) {
  const inFlight = new Map<string, Deferred.Deferred<HotbedReviewsResult, HotbedCommandError>>();

  const runReviewList = Effect.fn("HotbedReviews.runReviewList")(function* (
    filterArgs: ReadonlyArray<string>,
  ): Effect.fn.Return<HotbedReviewsResult, HotbedCommandError> {
    if (!deps.command) return EMPTY_REVIEWS_RESULT;
    const env = yield* deps.commandEnv;
    const result = yield* deps.runner
      .run({
        command: deps.command,
        args: [
          "review",
          "ls",
          "--all-projects",
          "--include-findings",
          "--limit",
          REVIEWS_LIST_LIMIT,
          ...filterArgs,
          "--jq",
          REVIEWS_LIST_JQ,
        ],
        env,
        timeout: "8 seconds",
        maxOutputBytes: 512 * 1024,
      })
      .pipe(Effect.catch((error) => deps.mapRunnerError("review ls", error)));
    if (result.code !== 0) {
      // Older hotbed CLIs before --t3code-thread-id / --include-findings return an unknown-flag
      // usage error; degrade gracefully to empty so older hosts do not break the thread UI.
      const combined = `${result.stdout}\n${result.stderr}`;
      if (
        combined.includes("unknown flag") &&
        (combined.includes("--t3code-thread-id") ||
          combined.includes("--include-findings") ||
          combined.includes("--repo") ||
          combined.includes("--branch"))
      ) {
        return EMPTY_REVIEWS_RESULT;
      }
      return yield* deps.mapCliFailure("review ls", result);
    }
    const parsed = parseHotbedReviewsOutput(result.stdout);
    if (parsed === null) {
      yield* Effect.logWarning("Hotbed review ls returned unexpected JSON");
      return yield* new HotbedCommandError({ reason: "failed" });
    }
    return parsed;
  });

  const deduplicated = (
    key: string,
    compute: () => Effect.Effect<HotbedReviewsResult, HotbedCommandError>,
  ): Effect.Effect<HotbedReviewsResult, HotbedCommandError> =>
    Effect.suspend(() => {
      const existing = inFlight.get(key);
      if (existing !== undefined) return Effect.succeed(existing);
      const next = Deferred.makeUnsafe<HotbedReviewsResult, HotbedCommandError>();
      inFlight.set(key, next);
      return compute().pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (inFlight.get(key) === next) {
              inFlight.delete(key);
            }
          }),
        ),
        Deferred.into(next),
        Effect.forkIn(deps.scope),
        Effect.as(next),
      );
    }).pipe(Effect.uninterruptible, Effect.flatMap(Deferred.await));

  const getThreadReviews = Effect.fn("HotbedReviews.getThreadReviews")(function* (
    input: HotbedThreadReviewsInput,
  ): Effect.fn.Return<HotbedReviewsResult, HotbedCommandError> {
    if (!deps.command) return EMPTY_REVIEWS_RESULT;
    yield* Effect.annotateCurrentSpan({
      threadId: input.threadId,
      ...(input.repo ? { repo: input.repo } : {}),
      ...(input.branch ? { branch: input.branch } : {}),
    });
    const key = `thread:${input.threadId}\0${input.repo ?? ""}\0${input.branch ?? ""}`;
    return yield* deduplicated(key, () =>
      Effect.gen(function* () {
        const byThread = yield* runReviewList(["--t3code-thread-id", input.threadId]);
        if (!input.repo || !input.branch) {
          return byThread;
        }
        const byBranch = yield* runReviewList([
          "--repo",
          input.repo,
          "--branch",
          input.branch,
        ]).pipe(Effect.orElseSucceed(() => EMPTY_REVIEWS_RESULT));
        if (byBranch.reviews.length === 0) return byThread;
        return { reviews: mergeReviewsById([byThread.reviews, byBranch.reviews]) };
      }),
    );
  });

  const getPullRequestReviews = Effect.fn("HotbedReviews.getPullRequestReviews")(function* (
    input: HotbedPullRequestReviewsInput,
  ): Effect.fn.Return<HotbedReviewsResult, HotbedCommandError> {
    if (!deps.command) return EMPTY_REVIEWS_RESULT;
    yield* Effect.annotateCurrentSpan({ repo: input.repo, branch: input.branch });
    const key = `pr:${input.repo}\0${input.branch}`;
    return yield* deduplicated(key, () =>
      runReviewList(["--repo", input.repo, "--branch", input.branch]),
    );
  });

  return {
    getThreadReviews,
    getPullRequestReviews,
  };
}
