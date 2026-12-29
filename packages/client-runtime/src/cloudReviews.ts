import type {
  CloudFindingDecision,
  CloudFindingQuickAction,
  CloudFindingSeverity,
  CloudReview,
  CloudReviewFinding,
  CloudReviewLocation,
  CloudReviewState,
  CloudReviewSubmissionVerdict,
} from "@t3tools/contracts/cloudReviews";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

const SEVERITY_ORDER: Record<CloudFindingSeverity, number> = {
  important: 0,
  pre_existing: 1,
  nit: 2,
};

const UNRESOLVED_DECISIONS = new Set<CloudFindingDecision>(["open", "accepted"]);

/**
 * Normalizes a git remote or `host/owner/repo` string to canonical lowercase
 * `host/owner/repo` (or `owner/repo`) form so PR links and reviews match reliably.
 */
export function canonicalReviewRepo(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let value = raw.trim();
  if (!value) return null;
  const sshMatch = /^[^@\s]+@([^:\s/]+):(.+)$/.exec(value);
  if (sshMatch) {
    value = `${sshMatch[1]}/${sshMatch[2]}`;
  } else if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(value)) {
    try {
      const parsed = new URL(value);
      value = `${parsed.host}${parsed.pathname}`;
    } catch {
      return null;
    }
  }
  value = value
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "")
    .replace(/^\/+/, "")
    .toLowerCase();
  return value.includes("/") ? value : null;
}

export function canonicalReviewRepoFromHostAndSlug(
  host: string | null | undefined,
  repository: string | null | undefined,
): string | null {
  const cleanHost = host?.trim();
  const cleanRepo = repository?.trim().replace(/^\/+/, "");
  if (!cleanHost || !cleanRepo) return null;
  return canonicalReviewRepo(`${cleanHost}/${cleanRepo}`);
}

function reposMatch(a: string | null, b: string | null): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  const aParts = a.split("/");
  const bParts = b.split("/");
  return (
    (aParts.length === 2 || bParts.length === 2) &&
    aParts.slice(-2).join("/") === bParts.slice(-2).join("/")
  );
}

export function cloudReviewStateLabel(state: CloudReviewState, resolve: M = mSource): string {
  switch (state) {
    case "requested":
      return resolve(msg({ context: "Cloud review state" })`Requested`);
    case "in_progress":
      return resolve(msg({ context: "Cloud review state" })`In progress`);
    case "done":
      return resolve(msg({ context: "Cloud review state" })`Done`);
    case "failed":
      return resolve(msg({ context: "Cloud review state" })`Failed`);
    case "cancelled":
      return resolve(msg({ context: "Cloud review state" })`Cancelled`);
    case "closed":
      return resolve(msg({ context: "Cloud review state" })`Closed`);
  }
}

export function cloudFindingSeverityLabel(
  severity: CloudFindingSeverity,
  resolve: M = mSource,
): string {
  switch (severity) {
    case "important":
      return resolve(msg({ context: "Cloud finding severity" })`Important`);
    case "pre_existing":
      return resolve(msg({ context: "Cloud finding severity" })`Pre-existing`);
    case "nit":
      return resolve(msg({ context: "Cloud finding severity" })`Nit`);
  }
}

export function cloudFindingDecisionLabel(
  decision: CloudFindingDecision,
  resolve: M = mSource,
): string {
  switch (decision) {
    case "open":
      return resolve(msg({ context: "Cloud finding decision" })`Open`);
    case "accepted":
      return resolve(msg({ context: "Cloud finding decision" })`Accepted`);
    case "fixed":
      return resolve(msg({ context: "Cloud finding decision" })`Fixed`);
    case "deferred":
      return resolve(msg({ context: "Cloud finding decision" })`Deferred`);
    case "wont_fix":
      return resolve(msg({ context: "Cloud finding decision" })`Won't fix`);
    case "invalid":
      return resolve(msg({ context: "Cloud finding decision" })`Invalid`);
    case "dismissed":
      return resolve(msg({ context: "Cloud finding decision" })`Dismissed`);
  }
}

export function cloudFindingQuickActionLabel(
  action: CloudFindingQuickAction,
  resolve: M = mSource,
): string {
  switch (action) {
    case "verify":
      return resolve(msg({ context: "Cloud finding quick action" })`Verify`);
    case "fix_if_verified":
      return resolve(msg({ context: "Cloud finding quick action" })`Fix if verified`);
    case "wont_fix":
      return resolve(msg({ context: "Cloud finding quick action" })`Won't fix`);
  }
}

export function cloudReviewVerdictLabel(
  verdict: CloudReviewSubmissionVerdict,
  resolve: M = mSource,
): string {
  switch (verdict) {
    case "approve":
      return resolve(msg({ context: "Cloud review verdict" })`Approved`);
    case "request_changes":
      return resolve(msg({ context: "Cloud review verdict" })`Changes requested`);
    case "comment":
      return resolve(msg({ context: "Cloud review verdict" })`Commented`);
  }
}

export function cloudReviewTotalFindings(review: Pick<CloudReview, "counts">): number {
  return review.counts.important + review.counts.preExisting + review.counts.nits;
}

export function cloudReviewCountsSummary(
  review: Pick<CloudReview, "state" | "counts">,
  resolve: M = mSource,
): string {
  const parts: string[] = [];
  if (review.counts.important > 0) {
    parts.push(
      `${review.counts.important} ${resolve(msg({ context: "Cloud finding count" })`important`)}`,
    );
  }
  if (review.counts.preExisting > 0) {
    parts.push(
      `${review.counts.preExisting} ${resolve(msg({ context: "Cloud finding count" })`pre-existing`)}`,
    );
  }
  if (review.counts.nits > 0) {
    parts.push(
      `${review.counts.nits} ${
        review.counts.nits === 1
          ? resolve(msg({ context: "Cloud finding count" })`nit`)
          : resolve(msg({ context: "Cloud finding count" })`nits`)
      }`,
    );
  }
  if (parts.length > 0) return parts.join(" · ");
  if (review.state === "done" || review.state === "closed") {
    return resolve(msg({ context: "Cloud finding count" })`No findings`);
  }
  return cloudReviewStateLabel(review.state, resolve);
}

export function cloudReviewTriageSummary(
  review: Pick<CloudReview, "state" | "counts">,
  resolve: M = mSource,
): string | null {
  const total = cloudReviewTotalFindings(review);
  if (total === 0) return null;
  if (review.state === "closed" || (review.counts.open === 0 && review.counts.accepted === 0)) {
    return resolve(msg({ context: "Cloud review triage" })`Resolved`);
  }
  const parts: string[] = [];
  if (review.counts.open > 0) {
    parts.push(`${review.counts.open} ${resolve(msg({ context: "Cloud review triage" })`open`)}`);
  }
  if (review.counts.accepted > 0) {
    parts.push(
      `${review.counts.accepted} ${resolve(msg({ context: "Cloud review triage" })`accepted`)}`,
    );
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}

export function formatCloudReviewLocation(location: CloudReviewLocation): string {
  if (location.startLine !== undefined && location.startLine > 0) {
    if (location.endLine !== undefined && location.endLine > location.startLine) {
      return `${location.path}:${location.startLine}-${location.endLine}`;
    }
    return `${location.path}:${location.startLine}`;
  }
  return location.path;
}

export function cloudReviewCommitRange(review: Pick<CloudReview, "base" | "head">): string | null {
  const head = review.head?.trim();
  if (!head) return null;
  const shortHead = head.slice(0, 7);
  const base = review.base?.trim();
  return base ? `${base.slice(0, 7)}..${shortHead}` : shortHead;
}

export function sortCloudFindings(
  findings: ReadonlyArray<CloudReviewFinding>,
): ReadonlyArray<CloudReviewFinding> {
  if (findings.length <= 1) return findings;
  return [...findings].sort((left, right) => {
    const unresolvedDiff =
      (UNRESOLVED_DECISIONS.has(left.decision) ? 0 : 1) -
      (UNRESOLVED_DECISIONS.has(right.decision) ? 0 : 1);
    if (unresolvedDiff !== 0) return unresolvedDiff;
    const severityDiff = SEVERITY_ORDER[left.severity] - SEVERITY_ORDER[right.severity];
    if (severityDiff !== 0) return severityDiff;
    return left.id - right.id;
  });
}

export function sortCloudReviews(reviews: ReadonlyArray<CloudReview>): ReadonlyArray<CloudReview> {
  if (reviews.length <= 1) return reviews;
  return [...reviews].sort((left, right) => {
    const leftAt = left.requestedAt ?? left.updatedAt ?? 0;
    const rightAt = right.requestedAt ?? right.updatedAt ?? 0;
    if (leftAt !== rightAt) return rightAt - leftAt;
    return right.number - left.number;
  });
}

const REVIEW_NUMBER_IN_TITLE_RE = /\breview\s+#(\d+)\b/i;
const SUBAGENT_TIME_WINDOW_GRACE_MS = 60_000;

export interface MatchCloudReviewToSubagentOptions {
  readonly startedAtMs?: number | null | undefined;
  readonly completedAtMs?: number | null | undefined;
}

function reviewTimestampForChild(review: CloudReview, childThreadId: string): number | null {
  const reviewer = review.reviewers.find((entry) => entry.t3codeThreadId === childThreadId);
  return reviewer?.startedAt ?? reviewer?.endedAt ?? review.requestedAt ?? review.updatedAt ?? null;
}

/**
 * Matches a subagent timeline row to its D7 cloud review by reviewer thread ID,
 * disambiguating follow-up turns in the same thread by `#N` title or task timing.
 */
export function matchCloudReviewToSubagent(
  reviews: ReadonlyArray<CloudReview>,
  childThreadId: string | null | undefined,
  subagentTitle?: string | null,
  options?: MatchCloudReviewToSubagentOptions,
): CloudReview | null {
  if (reviews.length === 0) return null;
  const trimmedChild = childThreadId?.trim() || undefined;
  const titleMatch = subagentTitle ? REVIEW_NUMBER_IN_TITLE_RE.exec(subagentTitle) : null;
  const titleReviewNumber = titleMatch ? Number(titleMatch[1]) : null;

  const childMatches = trimmedChild
    ? reviews.filter((review) =>
        review.reviewers.some((reviewer) => reviewer.t3codeThreadId === trimmedChild),
      )
    : [];

  if (childMatches.length > 0) {
    if (titleReviewNumber !== null) {
      return childMatches.find((review) => review.number === titleReviewNumber) ?? null;
    }
    if (childMatches.length === 1) {
      return childMatches[0] ?? null;
    }
    const startedAtMs = options?.startedAtMs ?? null;
    if (startedAtMs !== null && Number.isFinite(startedAtMs) && trimmedChild) {
      const completedAtMs = options?.completedAtMs ?? null;
      const windowStart = startedAtMs - SUBAGENT_TIME_WINDOW_GRACE_MS;
      const windowEnd =
        completedAtMs !== null && Number.isFinite(completedAtMs)
          ? completedAtMs + SUBAGENT_TIME_WINDOW_GRACE_MS
          : null;
      const inWindow = childMatches
        .map((review) => ({ review, at: reviewTimestampForChild(review, trimmedChild) }))
        .filter(
          (entry): entry is { review: CloudReview; at: number } =>
            entry.at !== null &&
            entry.at >= windowStart &&
            (windowEnd === null || entry.at <= windowEnd),
        );
      if (inWindow.length === 1) return inWindow[0]!.review;
      if (inWindow.length > 1) {
        inWindow.sort(
          (left, right) => Math.abs(left.at - startedAtMs) - Math.abs(right.at - startedAtMs),
        );
        const best = inWindow[0]!;
        const second = inWindow[1]!;
        if (Math.abs(best.at - startedAtMs) !== Math.abs(second.at - startedAtMs)) {
          return best.review;
        }
      }
    }
    return null;
  }

  if (titleReviewNumber !== null) {
    const byNumber = reviews.find(
      (review) =>
        review.number === titleReviewNumber &&
        (trimmedChild === undefined ||
          review.reviewers.length === 0 ||
          review.reviewers.every((reviewer) => !reviewer.t3codeThreadId)),
    );
    if (byNumber) return byNumber;
  }
  return null;
}

export interface CloudReviewPullRequestCandidate {
  readonly key: string;
  readonly number: number;
  readonly host: string;
  readonly repository: string;
  readonly headRepository?: string | null | undefined;
  readonly url: string;
  readonly title?: string | null | undefined;
  readonly headBranch?: string | null | undefined;
}

export interface CloudReviewPullRequestLinkLike {
  readonly host: string;
  readonly repository: string;
  readonly number: number;
  readonly url: string;
  readonly source?: string | undefined;
  readonly snapshot?:
    | {
        readonly title?: string | null | undefined;
        readonly headBranch?: string | null | undefined;
        readonly headRepositoryNameWithOwner?: string | null | undefined;
      }
    | null
    | undefined;
}

export function buildCloudReviewPullRequestCandidates(
  links: ReadonlyArray<CloudReviewPullRequestLinkLike>,
  keyOf: (link: CloudReviewPullRequestLinkLike) => string,
): ReadonlyArray<CloudReviewPullRequestCandidate> {
  return links
    .filter((link) => link.source !== "stack-dismissed")
    .map((link) => ({
      key: keyOf(link),
      number: link.number,
      host: link.host,
      repository: link.repository,
      headRepository: link.snapshot?.headRepositoryNameWithOwner ?? null,
      url: link.url,
      title: link.snapshot?.title ?? null,
      headBranch: link.snapshot?.headBranch ?? null,
    }));
}

export interface CloudReviewPullRequestGroup {
  readonly pullRequest: CloudReviewPullRequestCandidate | null;
  readonly reviews: ReadonlyArray<CloudReview>;
}

export function matchCloudReviewToPullRequest(
  review: Pick<CloudReview, "repo" | "branch">,
  pullRequests: ReadonlyArray<CloudReviewPullRequestCandidate>,
): CloudReviewPullRequestCandidate | null {
  if (pullRequests.length === 0) return null;
  const reviewRepo = canonicalReviewRepo(review.repo);
  const reviewBranch = review.branch?.trim() || null;
  if (!reviewRepo || !reviewBranch) return null;

  return (
    pullRequests.find((pr) => {
      if (pr.headBranch?.trim() !== reviewBranch) return false;
      const prHeadRepo = canonicalReviewRepoFromHostAndSlug(
        pr.host,
        pr.headRepository ?? pr.repository,
      );
      return reposMatch(prHeadRepo, reviewRepo);
    }) ?? null
  );
}

export function groupCloudReviewsByPullRequest(
  reviews: ReadonlyArray<CloudReview>,
  pullRequests: ReadonlyArray<CloudReviewPullRequestCandidate>,
): ReadonlyArray<CloudReviewPullRequestGroup> {
  const sorted = sortCloudReviews(reviews);
  if (sorted.length === 0) return [];
  const byPrKey = new Map<
    string,
    { pullRequest: CloudReviewPullRequestCandidate; reviews: CloudReview[] }
  >();
  const unattached: CloudReview[] = [];
  for (const review of sorted) {
    const pr = matchCloudReviewToPullRequest(review, pullRequests);
    if (!pr) {
      unattached.push(review);
      continue;
    }
    const existing = byPrKey.get(pr.key);
    if (existing) {
      existing.reviews.push(review);
    } else {
      byPrKey.set(pr.key, { pullRequest: pr, reviews: [review] });
    }
  }
  const groups: CloudReviewPullRequestGroup[] = [...byPrKey.values()];
  if (unattached.length > 0) {
    groups.push({ pullRequest: null, reviews: unattached });
  }
  return groups;
}
