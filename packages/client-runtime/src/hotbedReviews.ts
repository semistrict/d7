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
const SUBAGENT_TIME_WINDOW_GRACE_MS = 60_000;

export interface MatchHotbedReviewToSubagentOptions {
  readonly startedAtMs?: number | null | undefined;
  readonly completedAtMs?: number | null | undefined;
}

function reviewTimestampForChild(review: HotbedReview, childThreadId: string): number | null {
  const reviewer = review.reviewers.find((entry) => entry.t3codeThreadId === childThreadId);
  return reviewer?.startedAt ?? reviewer?.endedAt ?? review.requestedAt ?? review.updatedAt ?? null;
}

/**
 * Matches a subagent timeline row to its Hotbed review by reviewer thread ID,
 * disambiguating follow-up turns in the same thread by `#ID` title or task timing.
 */
export function matchHotbedReviewToSubagent(
  reviews: ReadonlyArray<HotbedReview>,
  childThreadId: string | null | undefined,
  subagentTitle?: string | null,
  options?: MatchHotbedReviewToSubagentOptions,
): HotbedReview | null {
  if (reviews.length === 0) return null;
  const trimmedChild = childThreadId?.trim() || undefined;
  const titleMatch = subagentTitle ? REVIEW_ID_IN_TITLE_RE.exec(subagentTitle) : null;
  const titleReviewId = titleMatch ? Number(titleMatch[1]) : null;

  const childMatches = trimmedChild
    ? reviews.filter((review) =>
        review.reviewers.some((reviewer) => reviewer.t3codeThreadId === trimmedChild),
      )
    : [];

  if (childMatches.length > 0) {
    if (titleReviewId !== null) {
      return childMatches.find((review) => review.id === titleReviewId) ?? null;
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
          (entry): entry is { review: HotbedReview; at: number } =>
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
  return null;
}

export interface HotbedReviewPullRequestCandidate {
  readonly key: string;
  readonly number: number;
  readonly host: string;
  readonly repository: string;
  readonly headRepository?: string | null | undefined;
  readonly url: string;
  readonly title?: string | null | undefined;
  readonly headBranch?: string | null | undefined;
}

export interface HotbedReviewPullRequestLinkLike {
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

/**
 * Builds shared PR matching candidates from a thread's linked pull requests.
 * Excludes dismissed stack links and never guesses branch ownership from array order.
 */
export function buildHotbedReviewPullRequestCandidates(
  links: ReadonlyArray<HotbedReviewPullRequestLinkLike>,
  keyOf: (link: HotbedReviewPullRequestLinkLike) => string,
): ReadonlyArray<HotbedReviewPullRequestCandidate> {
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

export interface HotbedReviewPullRequestGroup {
  readonly pullRequest: HotbedReviewPullRequestCandidate | null;
  readonly reviews: ReadonlyArray<HotbedReview>;
}

export function matchHotbedReviewToPullRequest(
  review: Pick<HotbedReview, "repo" | "branch">,
  pullRequests: ReadonlyArray<HotbedReviewPullRequestCandidate>,
): HotbedReviewPullRequestCandidate | null {
  if (pullRequests.length === 0) return null;
  const reviewRepo = canonicalHotbedRepo(review.repo);
  const reviewBranch = review.branch?.trim() || null;
  if (!reviewRepo || !reviewBranch) return null;

  return (
    pullRequests.find((pr) => {
      if (pr.headBranch?.trim() !== reviewBranch) return false;
      const prHeadRepo = canonicalHotbedRepoFromHostAndSlug(
        pr.host,
        pr.headRepository ?? pr.repository,
      );
      return prHeadRepo === reviewRepo;
    }) ?? null
  );
}

export function groupHotbedReviewsByPullRequest(
  reviews: ReadonlyArray<HotbedReview>,
  pullRequests: ReadonlyArray<HotbedReviewPullRequestCandidate>,
): ReadonlyArray<HotbedReviewPullRequestGroup> {
  const sorted = sortHotbedReviews(reviews);
  if (sorted.length === 0) return [];
  const byPrKey = new Map<
    string,
    { pullRequest: HotbedReviewPullRequestCandidate; reviews: HotbedReview[] }
  >();
  const unattached: HotbedReview[] = [];
  for (const review of sorted) {
    const pr = matchHotbedReviewToPullRequest(review, pullRequests);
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

export type HotbedFindingActionKind = "wont_fix" | "fix" | "defer" | "verify" | "reopen";

const UNRESOLVED_FINDING_ACTIONS: ReadonlyArray<HotbedFindingActionKind> = [
  "wont_fix",
  "fix",
  "defer",
  "verify",
];

const RESOLVED_FINDING_ACTIONS: ReadonlyArray<HotbedFindingActionKind> = ["reopen", "fix"];

export function hotbedFindingAvailableActions(
  finding: Pick<HotbedReviewFinding, "decision">,
): ReadonlyArray<HotbedFindingActionKind> {
  return UNRESOLVED_DECISIONS.has(finding.decision)
    ? UNRESOLVED_FINDING_ACTIONS
    : RESOLVED_FINDING_ACTIONS;
}

export function hotbedFindingActionLabel(
  action: HotbedFindingActionKind,
  resolve: M = mSource,
): string {
  switch (action) {
    case "wont_fix":
      return resolve(msg({ context: "Hotbed finding action" })`Ignore`);
    case "fix":
      return resolve(msg({ context: "Hotbed finding action" })`Fix`);
    case "defer":
      return resolve(msg({ context: "Hotbed finding action" })`Defer`);
    case "verify":
      return resolve(msg({ context: "Hotbed finding action" })`Verify`);
    case "reopen":
      return resolve(msg({ context: "Hotbed finding action" })`Reopen`);
  }
}

const FINDING_ACTION_INSTRUCTIONS: Record<HotbedFindingActionKind, string> = {
  wont_fix: "Ignore / won't fix",
  fix: "Fix this finding",
  defer: "Defer this finding for later",
  verify: "Verify whether this finding is valid before acting",
  reopen: "Reopen and revisit this finding",
};

export interface HotbedFindingFeedbackInput {
  readonly review: Pick<HotbedReview, "id">;
  readonly finding: Pick<HotbedReviewFinding, "id" | "title" | "locations">;
  readonly action?: HotbedFindingActionKind | null | undefined;
  readonly note?: string | null | undefined;
}

/**
 * Formats user feedback on a Hotbed review finding as an English prompt entry for the thread's
 * agent, combining an optional standard triage action with an optional freeform note.
 */
export function formatHotbedFindingFeedbackPrompt(
  input: HotbedFindingFeedbackInput,
): string | null {
  const cleanNote = input.note?.trim() ?? "";
  const action = input.action ?? null;
  if (action === null && cleanNote.length === 0) return null;

  const cleanTitle = input.finding.title.trim().replace(/\s+/g, " ");
  const primaryLocation = input.finding.locations[0]
    ? formatHotbedReviewLocation(input.finding.locations[0])
    : null;
  const targetDetails = [cleanTitle ? `"${cleanTitle}"` : null, primaryLocation]
    .filter((part): part is string => part !== null)
    .join(", ");
  const header = targetDetails
    ? `Hotbed review #${input.review.id}, finding #${input.finding.id} (${targetDetails})`
    : `Hotbed review #${input.review.id}, finding #${input.finding.id}`;

  if (action !== null) {
    const instruction = FINDING_ACTION_INSTRUCTIONS[action];
    return cleanNote.length > 0
      ? `${header}: ${instruction}. ${cleanNote}`
      : `${header}: ${instruction}.`;
  }
  return `${header}: ${cleanNote}`;
}

const HOTBED_FINDING_LINE_PREFIX = /^Hotbed review #\d+, finding #\d+\b/;

/**
 * Appends a formatted Hotbed finding feedback line to an existing composer prompt without
 * duplicating an identical line already present in the draft.
 */
export function appendHotbedFindingFeedbackToDraft(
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
  const separator = HOTBED_FINDING_LINE_PREFIX.test(lastNonEmptyLine) ? "\n" : "\n\n";
  return `${trimmedExisting}${separator}${added}`;
}

export interface HotbedFindingFeedbackEligibility {
  readonly canAdd: boolean;
  readonly canSend: boolean;
}

/**
 * Resolves whether finding feedback controls may stage to the composer and/or dispatch directly
 * to the thread. Direct sends require a verified existing server thread; local drafts may only
 * stage into their composer.
 */
export function resolveHotbedFindingFeedbackEligibility(input: {
  readonly hasTarget: boolean;
  readonly enabled?: boolean | undefined;
  readonly canOperate: boolean;
  readonly hasServerThread: boolean;
  readonly isLocalDraft?: boolean | undefined;
  readonly composerClosed: boolean;
}): HotbedFindingFeedbackEligibility {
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
export function resolveHotbedReviewTargetThreadId<T extends string>(
  review: Pick<HotbedReview, "implementerThreadId" | "requestedThreadId">,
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
