import type {
  CloudFindingDecision,
  CloudFindingKind,
  CloudFindingQuickAction,
  CloudFindingSeverity,
  CloudReview,
  CloudReviewDefaultReviewer,
  CloudReviewFinding,
  CloudReviewLocation,
  CloudReviewOptionValue,
  CloudReviewState,
  CloudReviewSubmissionVerdict,
} from "@t3tools/contracts/cloudReviews";
import type { ProviderOptionSelection } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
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

export function cloudFindingIsDeviation(finding: Pick<CloudReviewFinding, "kind">): boolean {
  return finding.kind === "deviation";
}

export function cloudFindingIsShortcut(finding: Pick<CloudReviewFinding, "kind">): boolean {
  return finding.kind === "shortcut";
}

export function cloudFindingKindLabel(kind: CloudFindingKind, resolve: M = mSource): string {
  switch (kind) {
    case "deviation":
      return resolve(msg({ context: "Cloud finding kind" })`Deviation`);
    case "shortcut":
      return resolve(
        msg({ context: "Cloud finding kind, codebase workaround or shortcut" })`Shortcut`,
      );
    case "code":
      return resolve(msg({ context: "Cloud finding kind" })`Code`);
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
  review: Pick<CloudReview, "state" | "counts"> & {
    readonly findings?: ReadonlyArray<Pick<CloudReviewFinding, "kind" | "severity">> | undefined;
  },
  resolve: M = mSource,
): string {
  const deviations = review.counts.deviations ?? 0;
  const shortcuts = review.counts.shortcuts ?? 0;
  const specialKindsTotal = deviations + shortcuts;
  const total = cloudReviewTotalFindings(review);
  let important = review.counts.important;
  let preExisting = review.counts.preExisting;
  let nits = review.counts.nits;

  if (specialKindsTotal > 0 && review.findings && review.findings.length > 0) {
    important = 0;
    preExisting = 0;
    nits = 0;
    for (const finding of review.findings) {
      if (finding.kind === "deviation" || finding.kind === "shortcut") continue;
      if (finding.severity === "important") important += 1;
      else if (finding.severity === "pre_existing") preExisting += 1;
      else nits += 1;
    }
  } else if (specialKindsTotal > 0 && specialKindsTotal >= total) {
    important = 0;
    preExisting = 0;
    nits = 0;
  }

  const parts: string[] = [];
  if (important > 0) {
    parts.push(`${important} ${resolve(msg({ context: "Cloud finding count" })`important`)}`);
  }
  if (deviations > 0) {
    parts.push(
      `${deviations} ${
        deviations === 1
          ? resolve(msg({ context: "Cloud finding count" })`deviation`)
          : resolve(msg({ context: "Cloud finding count" })`deviations`)
      }`,
    );
  }
  if (shortcuts > 0) {
    parts.push(
      `${shortcuts} ${
        shortcuts === 1
          ? resolve(
              msg({ context: "Cloud finding count, codebase workaround or shortcut" })`shortcut`,
            )
          : resolve(
              msg({ context: "Cloud finding count, codebase workaround or shortcut" })`shortcuts`,
            )
      }`,
    );
  }
  if (preExisting > 0) {
    parts.push(`${preExisting} ${resolve(msg({ context: "Cloud finding count" })`pre-existing`)}`);
  }
  if (nits > 0) {
    parts.push(
      `${nits} ${
        nits === 1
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

export function partitionCloudFindings(findings: ReadonlyArray<CloudReviewFinding>): {
  readonly codeFindings: ReadonlyArray<CloudReviewFinding>;
  readonly deviationFindings: ReadonlyArray<CloudReviewFinding>;
  readonly shortcutFindings: ReadonlyArray<CloudReviewFinding>;
} {
  const code: CloudReviewFinding[] = [];
  const deviations: CloudReviewFinding[] = [];
  const shortcuts: CloudReviewFinding[] = [];
  for (const finding of findings) {
    if (cloudFindingIsDeviation(finding)) {
      deviations.push(finding);
    } else if (cloudFindingIsShortcut(finding)) {
      shortcuts.push(finding);
    } else {
      code.push(finding);
    }
  }
  return {
    codeFindings: sortCloudFindings(code),
    deviationFindings: sortCloudFindings(deviations),
    shortcutFindings: sortCloudFindings(shortcuts),
  };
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

const REVIEW_ID_IN_TITLE_RE =
  /(?:^|[^A-Za-z0-9_/:.\\-])(rev_[A-Za-z0-9_-]{4,64})(?=$|[^A-Za-z0-9_/\\.-]|\.(?![A-Za-z0-9_-]))/;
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
 * disambiguating follow-up turns in the same thread by `rev_...` ID, legacy `#N` title, or task timing.
 */
export function matchCloudReviewToSubagent(
  reviews: ReadonlyArray<CloudReview>,
  childThreadId: string | null | undefined,
  subagentTitle?: string | null,
  options?: MatchCloudReviewToSubagentOptions,
): CloudReview | null {
  if (reviews.length === 0) return null;
  const trimmedChild = childThreadId?.trim() || undefined;
  const titleIdMatch = subagentTitle ? REVIEW_ID_IN_TITLE_RE.exec(subagentTitle) : null;
  const titleReviewId = titleIdMatch ? titleIdMatch[1]! : null;
  const titleMatch = subagentTitle ? REVIEW_NUMBER_IN_TITLE_RE.exec(subagentTitle) : null;
  const titleReviewNumber = titleMatch ? Number(titleMatch[1]) : null;

  const childMatches = trimmedChild
    ? reviews.filter((review) =>
        review.reviewers.some((reviewer) => reviewer.t3codeThreadId === trimmedChild),
      )
    : [];

  if (childMatches.length > 0) {
    if (titleReviewId !== null) {
      return childMatches.find((review) => review.id === titleReviewId) ?? null;
    }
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

  if (titleReviewId !== null) {
    const byId = reviews.find(
      (review) =>
        review.id === titleReviewId &&
        (trimmedChild === undefined ||
          review.reviewers.length === 0 ||
          review.reviewers.every((reviewer) => !reviewer.t3codeThreadId)),
    );
    if (byId) return byId;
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

export type CloudFindingFeedbackAction = "wont_fix" | "fix" | "defer" | "verify" | "reopen";

const UNRESOLVED_FINDING_ACTIONS: ReadonlyArray<CloudFindingFeedbackAction> = [
  "wont_fix",
  "fix",
  "defer",
  "verify",
];

const RESOLVED_FINDING_ACTIONS: ReadonlyArray<CloudFindingFeedbackAction> = ["reopen", "fix"];

export function cloudFindingAvailableActions(
  finding: Pick<CloudReviewFinding, "decision">,
): ReadonlyArray<CloudFindingFeedbackAction> {
  return finding.decision === "open" || finding.decision === "accepted"
    ? UNRESOLVED_FINDING_ACTIONS
    : RESOLVED_FINDING_ACTIONS;
}

export function cloudFindingFeedbackActionLabel(
  action: CloudFindingFeedbackAction,
  resolve: M = mSource,
): string {
  switch (action) {
    case "wont_fix":
      return resolve(msg({ context: "Cloud finding feedback action" })`Ignore`);
    case "fix":
      return resolve(msg({ context: "Cloud finding feedback action" })`Fix`);
    case "defer":
      return resolve(msg({ context: "Cloud finding feedback action" })`Defer`);
    case "verify":
      return resolve(msg({ context: "Cloud finding feedback action" })`Verify`);
    case "reopen":
      return resolve(msg({ context: "Cloud finding feedback action" })`Reopen`);
  }
}

const FINDING_ACTION_INSTRUCTIONS: Record<CloudFindingFeedbackAction, string> = {
  wont_fix: "Ignore / won't fix",
  fix: "Fix this finding",
  defer: "Defer this finding for later",
  verify: "Verify whether this finding is valid before acting",
  reopen: "Reopen and revisit this finding",
};

export interface CloudFindingFeedbackInput {
  readonly review: Pick<CloudReview, "id">;
  readonly finding: Pick<CloudReviewFinding, "id" | "title" | "locations">;
  readonly action?: CloudFindingFeedbackAction | null | undefined;
  readonly note?: string | null | undefined;
}

/**
 * Formats user feedback on a review finding as an English prompt entry for the thread's agent,
 * combining an optional standard triage action with an optional freeform note.
 */
export function formatCloudFindingFeedbackPrompt(input: CloudFindingFeedbackInput): string | null {
  const cleanNote = input.note?.trim() ?? "";
  const action = input.action ?? null;
  if (action === null && cleanNote.length === 0) return null;

  const cleanTitle = input.finding.title.trim().replace(/\s+/g, " ");
  const primaryLocation = input.finding.locations[0]
    ? formatCloudReviewLocation(input.finding.locations[0])
    : null;
  const targetDetails = [cleanTitle ? `"${cleanTitle}"` : null, primaryLocation]
    .filter((part): part is string => part !== null)
    .join(", ");
  const header = targetDetails
    ? `Review ${input.review.id}, finding F${input.finding.id} (${targetDetails})`
    : `Review ${input.review.id}, finding F${input.finding.id}`;

  if (action !== null) {
    const instruction = FINDING_ACTION_INSTRUCTIONS[action];
    return cleanNote.length > 0
      ? `${header}: ${instruction}. ${cleanNote}`
      : `${header}: ${instruction}.`;
  }
  return `${header}: ${cleanNote}`;
}

const CLOUD_FINDING_LINE_PREFIX = /^Review (?:rev_[A-Za-z0-9_-]+|#\d+), finding (?:F\d+|#\d+)\b/;

/**
 * Appends a formatted finding feedback line to an existing composer prompt without duplicating
 * an identical line already present in the draft.
 */
export function appendCloudFindingFeedbackToDraft(
  existingPrompt: string,
  feedback: string,
): string {
  const added = feedback.trim();
  if (added.length === 0) return existingPrompt;

  const normalizedExisting = existingPrompt.replace(/\r\n/g, "\n");
  const normalizedAdded = added.replace(/\r\n/g, "\n");
  if (`\n${normalizedExisting}\n`.includes(`\n${normalizedAdded}\n`)) {
    return existingPrompt;
  }

  const trimmedExisting = existingPrompt.trimEnd();
  if (trimmedExisting.length === 0) return added;

  const lastNonEmptyLine =
    trimmedExisting
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .at(-1) ?? "";
  const separator = CLOUD_FINDING_LINE_PREFIX.test(lastNonEmptyLine) ? "\n" : "\n\n";
  return `${trimmedExisting}${separator}${added}`;
}

export interface CloudFindingFeedbackEligibility {
  readonly canAdd: boolean;
  readonly canSend: boolean;
}

/**
 * Resolves whether finding feedback controls may stage to the composer and/or dispatch directly
 * to the thread. Direct sends require a verified existing server thread; local drafts may only
 * stage into their composer.
 */
export function resolveCloudFindingFeedbackEligibility(input: {
  readonly hasTarget: boolean;
  readonly enabled?: boolean | undefined;
  readonly canOperate: boolean;
  readonly hasServerThread: boolean;
  readonly isLocalDraft?: boolean | undefined;
  readonly composerClosed: boolean;
}): CloudFindingFeedbackEligibility {
  if (!input.hasTarget || input.enabled === false || !input.canOperate || input.composerClosed) {
    return { canAdd: false, canSend: false };
  }
  return {
    canAdd: input.hasServerThread || input.isLocalDraft === true,
    canSend: input.hasServerThread,
  };
}

/**
 * Picks the unambiguous target thread for a review rendered on a Pull Request screen:
 * prefers a visible linked thread matching the review's implementer or requester thread,
 * falls back to a sole linked thread, and returns null when multiple threads are ambiguous.
 */
export function resolveCloudReviewTargetThreadId<T extends string>(
  review: Pick<CloudReview, "implementerThreadId" | "requestedThreadId">,
  candidateThreadIds: ReadonlyArray<T>,
): T | null {
  if (candidateThreadIds.length === 0) return null;
  const implementerId = review.implementerThreadId?.trim();
  if (implementerId) {
    const match = candidateThreadIds.find((id) => id === implementerId);
    if (match !== undefined) return match;
  }
  const requestedId = review.requestedThreadId?.trim();
  if (requestedId) {
    const match = candidateThreadIds.find((id) => id === requestedId);
    if (match !== undefined) return match;
  }
  return candidateThreadIds.length === 1 ? (candidateThreadIds[0] ?? null) : null;
}

export function cloudReviewMatchesThread(
  review: Pick<CloudReview, "requestedThreadId" | "implementerThreadId" | "reviewers">,
  threadId: string,
): boolean {
  const clean = threadId.trim();
  if (!clean) return false;
  return (
    review.requestedThreadId === clean ||
    review.implementerThreadId === clean ||
    review.reviewers.some((reviewer) => reviewer.t3codeThreadId === clean)
  );
}

export function cloudReviewMatchesPullRequest(
  review: Pick<CloudReview, "repo" | "branch">,
  repo: string | null | undefined,
  branch: string | null | undefined,
): boolean {
  const cleanBranch = branch?.trim();
  if (!cleanBranch || review.branch?.trim() !== cleanBranch) return false;
  const targetRepo = canonicalReviewRepo(repo);
  const reviewRepo = canonicalReviewRepo(review.repo);
  return reposMatch(targetRepo, reviewRepo);
}

/**
 * Merges review lists from two transports (e.g. D7 Cloud live cache and local server RPC),
 * keeping the fresher revision of each review by id.
 */
export function mergeCloudReviews(
  primary: ReadonlyArray<CloudReview>,
  secondary: ReadonlyArray<CloudReview>,
): ReadonlyArray<CloudReview> {
  if (primary.length === 0) return sortCloudReviews(secondary);
  if (secondary.length === 0) return sortCloudReviews(primary);
  const byId = new Map<string, CloudReview>();
  for (const review of secondary) {
    byId.set(review.id, review);
  }
  for (const review of primary) {
    const existing = byId.get(review.id);
    if (!existing) {
      byId.set(review.id, review);
      continue;
    }
    const existingRev = existing.syncRevision ?? -1;
    const incomingRev = review.syncRevision ?? -1;
    const existingAt = existing.updatedAt ?? existing.requestedAt ?? 0;
    const incomingAt = review.updatedAt ?? review.requestedAt ?? 0;
    if (incomingRev > existingRev || (incomingRev === existingRev && incomingAt >= existingAt)) {
      byId.set(review.id, review);
    }
  }
  return sortCloudReviews([...byId.values()]);
}

function isCloudReviewOptionValue(value: unknown): value is CloudReviewOptionValue {
  return (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean" ||
    value === null
  );
}

export function defaultReviewerToModelSelection(
  reviewer: CloudReviewDefaultReviewer,
): ModelSelection {
  const options: ProviderOptionSelection[] = [];
  if (reviewer.options) {
    for (const [id, value] of Object.entries(reviewer.options)) {
      if (id.trim().length > 0 && (typeof value === "string" || typeof value === "boolean")) {
        options.push({ id, value });
      }
    }
  }
  return {
    instanceId: ProviderInstanceId.make(reviewer.providerInstanceId),
    model: reviewer.model,
    ...(options.length > 0 ? { options } : {}),
  };
}

export function modelSelectionToDefaultReviewer(
  selection: Pick<ModelSelection, "instanceId" | "model" | "options">,
): CloudReviewDefaultReviewer {
  const options: Record<string, CloudReviewOptionValue> = {};
  for (const option of selection.options ?? []) {
    const id = option.id.trim();
    if (id.length > 0 && isCloudReviewOptionValue(option.value)) {
      options[id] = option.value;
    }
  }
  return {
    providerInstanceId: selection.instanceId,
    model: selection.model,
    ...(Object.keys(options).length > 0 ? { options } : {}),
  };
}
