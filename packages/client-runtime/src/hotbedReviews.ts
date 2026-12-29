import type {
  HotbedFindingDecision,
  HotbedFindingSeverity,
  HotbedReview,
  HotbedReviewFinding,
  HotbedReviewLocation,
  HotbedReviewState,
} from "@t3tools/contracts/hotbed";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

const SEVERITY_ORDER: Record<HotbedFindingSeverity, number> = {
  important: 0,
  pre_existing: 1,
  nit: 2,
};

const UNRESOLVED_DECISIONS = new Set<HotbedFindingDecision>(["open", "accepted"]);

function safeHttpUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.toString() : null;
  } catch {
    return null;
  }
}

/**
 * Normalizes a git remote or `host/owner/repo` string to Hotbed's canonical
 * `host/owner/repo` lowercase form so PR links and reviews match reliably.
 */
export function canonicalHotbedRepo(raw: string | null | undefined): string | null {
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

export function canonicalHotbedRepoFromHostAndSlug(
  host: string | null | undefined,
  repository: string | null | undefined,
): string | null {
  const cleanHost = host?.trim();
  const cleanRepo = repository?.trim().replace(/^\/+/, "");
  if (!cleanHost || !cleanRepo) return null;
  return canonicalHotbedRepo(`${cleanHost}/${cleanRepo}`);
}

export function hotbedReviewExternalUrl(review: Pick<HotbedReview, "cockpitUrl">): string | null {
  return safeHttpUrl(review.cockpitUrl);
}

export function hotbedReviewStateLabel(state: HotbedReviewState, resolve: M = mSource): string {
  switch (state) {
    case "requested":
      return resolve(msg({ context: "Hotbed review state" })`Requested`);
    case "in_progress":
      return resolve(msg({ context: "Hotbed review state" })`In progress`);
    case "done":
      return resolve(msg({ context: "Hotbed review state" })`Done`);
    case "failed":
      return resolve(msg({ context: "Hotbed review state" })`Failed`);
    case "cancelled":
      return resolve(msg({ context: "Hotbed review state" })`Cancelled`);
    case "closed":
      return resolve(msg({ context: "Hotbed review state" })`Closed`);
  }
}

export function hotbedFindingSeverityLabel(
  severity: HotbedFindingSeverity,
  resolve: M = mSource,
): string {
  switch (severity) {
    case "important":
      return resolve(msg({ context: "Hotbed finding severity" })`Important`);
    case "pre_existing":
      return resolve(msg({ context: "Hotbed finding severity" })`Pre-existing`);
    case "nit":
      return resolve(msg({ context: "Hotbed finding severity" })`Nit`);
  }
}

export function hotbedFindingDecisionLabel(
  decision: HotbedFindingDecision,
  resolve: M = mSource,
): string {
  switch (decision) {
    case "open":
      return resolve(msg({ context: "Hotbed finding decision" })`Open`);
    case "accepted":
      return resolve(msg({ context: "Hotbed finding decision" })`Accepted`);
    case "fixed":
      return resolve(msg({ context: "Hotbed finding decision" })`Fixed`);
    case "deferred":
      return resolve(msg({ context: "Hotbed finding decision" })`Deferred`);
    case "wont_fix":
      return resolve(msg({ context: "Hotbed finding decision" })`Won't fix`);
    case "invalid":
      return resolve(msg({ context: "Hotbed finding decision" })`Invalid`);
    case "dismissed":
      return resolve(msg({ context: "Hotbed finding decision" })`Dismissed`);
  }
}

export function hotbedReviewTotalFindings(review: Pick<HotbedReview, "counts">): number {
  return review.counts.important + review.counts.preExisting + review.counts.nits;
}

export function hotbedReviewCountsSummary(
  review: Pick<HotbedReview, "state" | "counts">,
  resolve: M = mSource,
): string {
  const parts: string[] = [];
  if (review.counts.important > 0) {
    parts.push(
      `${review.counts.important} ${resolve(msg({ context: "Hotbed finding count" })`important`)}`,
    );
  }
  if (review.counts.preExisting > 0) {
    parts.push(
      `${review.counts.preExisting} ${resolve(msg({ context: "Hotbed finding count" })`pre-existing`)}`,
    );
  }
  if (review.counts.nits > 0) {
    parts.push(
      `${review.counts.nits} ${
        review.counts.nits === 1
          ? resolve(msg({ context: "Hotbed finding count" })`nit`)
          : resolve(msg({ context: "Hotbed finding count" })`nits`)
      }`,
    );
  }
  if (parts.length > 0) return parts.join(" · ");
  if (review.state === "done" || review.state === "closed") {
    return resolve(msg({ context: "Hotbed finding count" })`No findings`);
  }
  return hotbedReviewStateLabel(review.state, resolve);
}

export function hotbedReviewTriageSummary(
  review: Pick<HotbedReview, "state" | "counts">,
  resolve: M = mSource,
): string | null {
  const total = hotbedReviewTotalFindings(review);
  if (total === 0) return null;
  if (review.state === "closed" || (review.counts.open === 0 && review.counts.accepted === 0)) {
    return resolve(msg({ context: "Hotbed review triage" })`Resolved`);
  }
  const parts: string[] = [];
  if (review.counts.open > 0) {
    parts.push(`${review.counts.open} ${resolve(msg({ context: "Hotbed review triage" })`open`)}`);
  }
  if (review.counts.accepted > 0) {
    parts.push(
      `${review.counts.accepted} ${resolve(msg({ context: "Hotbed review triage" })`accepted`)}`,
    );
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}

export function formatHotbedReviewLocation(location: HotbedReviewLocation): string {
  if (location.startLine !== undefined && location.startLine > 0) {
    if (location.endLine !== undefined && location.endLine > location.startLine) {
      return `${location.path}:${location.startLine}-${location.endLine}`;
    }
    return `${location.path}:${location.startLine}`;
  }
  return location.path;
}

export function hotbedReviewCommitRange(
  review: Pick<HotbedReview, "base" | "head">,
): string | null {
  const head = review.head?.trim();
  if (!head) return null;
  const shortHead = head.slice(0, 7);
  const base = review.base?.trim();
  return base ? `${base.slice(0, 7)}..${shortHead}` : shortHead;
}

export function sortHotbedFindings(
  findings: ReadonlyArray<HotbedReviewFinding>,
): ReadonlyArray<HotbedReviewFinding> {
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

export function sortHotbedReviews(
  reviews: ReadonlyArray<HotbedReview>,
): ReadonlyArray<HotbedReview> {
  if (reviews.length <= 1) return reviews;
  return [...reviews].sort((left, right) => {
    const leftAt = left.requestedAt ?? left.updatedAt ?? 0;
    const rightAt = right.requestedAt ?? right.updatedAt ?? 0;
    if (leftAt !== rightAt) return rightAt - leftAt;
    return right.id - left.id;
  });
}

const REVIEW_ID_IN_TITLE_RE = /\bhotbed\s+review\s+#(\d+)\b/i;

/**
 * Matches a delegated subagent timeline item to its Hotbed review.
 * Primary match is exact reviewer `t3codeThreadId === childThreadId`; falls
 * back to an explicit `Hotbed review #ID` title mention only when that review
 * is already in the thread's fetched list and lacks a reviewer thread ID.
 */
export function matchHotbedReviewToSubagent(
  reviews: ReadonlyArray<HotbedReview>,
  childThreadId: string | null | undefined,
  subagentTitle?: string | null,
): HotbedReview | null {
  if (reviews.length === 0) return null;
  const trimmedChild = childThreadId?.trim();
  if (trimmedChild) {
    const exact = reviews.find((review) =>
      review.reviewers.some((reviewer) => reviewer.t3codeThreadId === trimmedChild),
    );
    if (exact) return exact;
  }
  if (subagentTitle) {
    const match = REVIEW_ID_IN_TITLE_RE.exec(subagentTitle);
    if (match) {
      const id = Number(match[1]);
      const byId = reviews.find(
        (review) =>
          review.id === id &&
          (trimmedChild === undefined ||
            review.reviewers.length === 0 ||
            review.reviewers.every((reviewer) => !reviewer.t3codeThreadId)),
      );
      if (byId) return byId;
    }
  }
  return null;
}

export interface HotbedReviewPullRequestCandidate {
  readonly key: string;
  readonly number: number;
  readonly host: string;
  readonly repository: string;
  readonly url: string;
  readonly title?: string | null | undefined;
  readonly headBranch?: string | null | undefined;
  readonly isCurrentBranchPr?: boolean | undefined;
}

export interface HotbedReviewPullRequestGroup {
  readonly pullRequest: HotbedReviewPullRequestCandidate | null;
  readonly reviews: ReadonlyArray<HotbedReview>;
}

export function matchHotbedReviewToPullRequest(
  review: Pick<HotbedReview, "repo" | "branch">,
  pullRequests: ReadonlyArray<HotbedReviewPullRequestCandidate>,
  currentThreadBranch?: string | null,
): HotbedReviewPullRequestCandidate | null {
  if (pullRequests.length === 0) return null;
  const reviewRepo = canonicalHotbedRepo(review.repo);
  const reviewBranch = review.branch?.trim() || null;
  if (!reviewRepo || !reviewBranch) return null;

  const exact = pullRequests.find((pr) => {
    const prRepo = canonicalHotbedRepoFromHostAndSlug(pr.host, pr.repository);
    return prRepo === reviewRepo && pr.headBranch?.trim() === reviewBranch;
  });
  if (exact) return exact;

  // Before a linked PR's detail payload resolves its headBranch, match the
  // thread's active branch PR when the repo and checked-out branch agree.
  const threadBranch = currentThreadBranch?.trim() || null;
  if (threadBranch && threadBranch === reviewBranch) {
    const branchPr = pullRequests.find((pr) => {
      if (!pr.isCurrentBranchPr || pr.headBranch) return false;
      return canonicalHotbedRepoFromHostAndSlug(pr.host, pr.repository) === reviewRepo;
    });
    if (branchPr) return branchPr;
  }

  return null;
}

export function groupHotbedReviewsByPullRequest(
  reviews: ReadonlyArray<HotbedReview>,
  pullRequests: ReadonlyArray<HotbedReviewPullRequestCandidate>,
  currentThreadBranch?: string | null,
): ReadonlyArray<HotbedReviewPullRequestGroup> {
  const sorted = sortHotbedReviews(reviews);
  if (sorted.length === 0) return [];
  const byPrKey = new Map<
    string,
    { pullRequest: HotbedReviewPullRequestCandidate; reviews: HotbedReview[] }
  >();
  const unattached: HotbedReview[] = [];
  for (const review of sorted) {
    const pr = matchHotbedReviewToPullRequest(review, pullRequests, currentThreadBranch);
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
  const groups: HotbedReviewPullRequestGroup[] = [...byPrKey.values()];
  if (unattached.length > 0) {
    groups.push({ pullRequest: null, reviews: unattached });
  }
  return groups;
}
