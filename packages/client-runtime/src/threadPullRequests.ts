import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PullRequestSummary } from "@t3tools/contracts/pullRequest";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { msg, select } from "gt-i18n";
import { graphemeCutIndex } from "@t3tools/shared/String";
import {
  makeThreadPullRequests,
  pullRequestListLines,
  type PullRequestListLine,
  type ThreadPullRequestBadge,
} from "@t3tools/source-control-core/shared/threadPullRequests";

import type { WorkstreamDetailState } from "./workstreamCache.ts";
import type { WorkstreamSummary } from "./workstreams.ts";
import type { SharedThreadLike } from "./sharedThreads.ts";
import { sourceControlClients } from "./sourceControlClients.ts";
import { threadKey } from "./state/entities.ts";

export {
  threadPullRequestSearchTerms,
  visibleThreadPullRequests,
} from "@t3tools/shared/threadPullRequests";
export {
  pullRequestListLines,
  type PullRequestListLine,
  type ThreadCurrentPullRequest,
  type ThreadPullRequestBadge,
  type ThreadPullRequestChain,
} from "@t3tools/source-control-core/shared/threadPullRequests";

export const {
  normalizeThreadPullRequestKey,
  legacyThreadPullRequestKey,
  threadPullRequestKeysEqual,
  threadPullRequestKeyOf,
  resolveThreadCurrentPullRequest,
  resolveThreadCurrentPullRequestLink,
  resolveThreadPullRequestChains,
  resolveThreadPullRequestBadge,
  threadPullRequestsOf,
  isThreadPullRequestDismissed,
  applyThreadPullRequestLinkUpdate,
} = makeThreadPullRequests(sourceControlClients);

export function threadPullRequestCountLabel(
  badge: ThreadPullRequestBadge,
  term: "pr" | "mr" | "cr",
) {
  return badge.kind === "stack"
    ? msg`${select({ term }, { mr: "Merge requests in stack", cr: "Change requests in stack", other: "Pull requests in stack" })}: ${{ count: badge.layers }}`
    : msg`${select({ term }, { mr: "Merge requests", cr: "Change requests", other: "Pull requests" })}: ${{ count: badge.others + 1 }}`;
}

type ProjectThread = Parameters<typeof threadPullRequestsOf>[0] & { readonly projectId: string };

const linkedKeysByThreads = new WeakMap<object, ReadonlySet<string>>();
const branchPullRequestKeys = new WeakMap<object, string | null>();

/** Lets an array whose rows carry the same links reuse an index built for another. */
export function shareBranchPullRequestLinks(
  from: ReadonlyArray<ProjectThread>,
  to: ReadonlyArray<ProjectThread>,
) {
  const linked = linkedKeysByThreads.get(from);
  if (linked !== undefined && !linkedKeysByThreads.has(to)) linkedKeysByThreads.set(to, linked);
}

/**
 * Threads in a project's own checkout all sit on its branch, so each finds the branch's open pull
 * request. Once one of them links it (stack layers are derived), the others leave it to that thread.
 */
export function isBranchPullRequestLinkedElsewhere(
  threads: ReadonlyArray<ProjectThread>,
  thread: ProjectThread & { readonly worktreePath: string | null },
  pr: { readonly url: string; readonly number: number },
): boolean {
  let linked = linkedKeysByThreads.get(threads);
  if (linked === undefined) {
    const keys = new Set<string>();
    for (const other of threads) {
      for (const link of threadPullRequestsOf(other)) {
        if (link.source === "stack" || link.source === "stack-dismissed") continue;
        keys.add(`${other.projectId}#${link.number}`);
        keys.add(`${other.projectId} ${threadPullRequestKeyOf(link)}`);
      }
    }
    linkedKeysByThreads.set(threads, (linked = keys));
  }
  // The number alone rules out most branch pull requests without parsing their URLs.
  if (thread.worktreePath !== null || !linked.has(`${thread.projectId}#${pr.number}`)) return false;
  let key = branchPullRequestKeys.get(pr);
  if (key === undefined) {
    const parsed = sourceControlClients.parseChangeRequestUrl(pr.url)?.link;
    branchPullRequestKeys.set(pr, (key = parsed ? threadPullRequestKeyOf(parsed) : null));
  }
  return (
    key !== null &&
    linked.has(`${thread.projectId} ${key}`) &&
    !threadPullRequestsOf(thread).some((link) => threadPullRequestKeyOf(link) === key)
  );
}

export type PullRequestRankStatus = Pick<
  PullRequestSummary,
  "state" | "mergeability" | "reviewDecision" | "checksState" | "isDraft"
>;

export function pullRequestAuthorPriority(entry: PullRequestRankStatus) {
  if (entry.state !== "open") return 6;
  if (entry.mergeability === "conflicting") return 0;
  if (entry.reviewDecision === "changes-requested") return 1;
  if (entry.checksState === "failing") return 2;
  if (entry.isDraft) return 3;
  if (entry.checksState === "passing" && entry.reviewDecision === "approved") return 5;
  return 4;
}

export function pullRequestMergeReadinessTier(entry: PullRequestRankStatus) {
  if (entry.mergeability === "conflicting") return 4;
  if (entry.state !== "open") return 3;
  if (entry.isDraft) return 2;
  if (entry.checksState === "passing" && entry.reviewDecision === "approved") return 0;
  if (entry.checksState === "passing") return 1;
  return 2;
}

export const LINKED_PULL_REQUEST_SORTS = ["ready", "blocked", "updated", "number"] as const;
export type LinkedPullRequestSort = (typeof LINKED_PULL_REQUEST_SORTS)[number];

const UNSYNCED_PULL_REQUEST = { state: "open" } as const;

export function sortPullRequestListLines(
  lines: ReadonlyArray<PullRequestListLine>,
  sort: LinkedPullRequestSort,
  statusOf: (link: ThreadPullRequestLink) => PullRequestRankStatus | null = (link) => link.snapshot,
): ReadonlyArray<PullRequestListLine> {
  if (sort === "updated") return lines;
  const rankOf = ({ link }: PullRequestListLine) =>
    sort === "number"
      ? link.number
      : (sort === "blocked" ? pullRequestAuthorPriority : pullRequestMergeReadinessTier)(
          statusOf(link) ?? UNSYNCED_PULL_REQUEST,
        );
  const stacks: Array<Array<PullRequestListLine>> = [];
  for (const line of lines) {
    const stack = stacks[stacks.length - 1];
    if (stack?.[0]?.chainKey === line.chainKey) stack.push(line);
    else stacks.push([line]);
  }
  return stacks
    .map((stack, index) => ({
      stack,
      index,
      rank: Math.min(...stack.map(rankOf)),
      repository: sort === "number" ? `${stack[0]?.link.host}/${stack[0]?.link.repository}` : "",
    }))
    .sort(
      (left, right) =>
        (left.repository < right.repository ? -1 : left.repository > right.repository ? 1 : 0) ||
        left.rank - right.rank ||
        left.index - right.index,
    )
    .flatMap(({ stack }) => stack);
}

const MAX_INLINE_LINKED_PULL_REQUESTS = 3;
export const MAX_LINKED_PR_SUBTITLE_LENGTH = 44;

export type LinkedPullRequestMenuIcon =
  | "arrow.triangle.pull"
  | "arrow.triangle.merge"
  | "xmark.circle"
  | "pencil.circle";

export interface InlineLinkedPullRequestsPlan {
  readonly inline: ReadonlyArray<PullRequestListLine>;
  readonly openCount: number;
  readonly totalCount: number;
  readonly hasOverflow: boolean;
  readonly quickActionDuplicatesLinkedPr: boolean;
}

function isOpenThreadPullRequestLink(link: ThreadPullRequestLink): boolean {
  return link.snapshot === null || link.snapshot.state === "open";
}

export function openFirstPullRequestListLines(
  links: ReadonlyArray<ThreadPullRequestLink>,
): ReadonlyArray<PullRequestListLine> {
  const chains = resolveThreadPullRequestChains(links);
  const open = chains.filter((chain) => chain.layers.some(isOpenThreadPullRequestLink));
  const done = chains.filter((chain) => !chain.layers.some(isOpenThreadPullRequestLink));
  return [...pullRequestListLines(open), ...pullRequestListLines(done)];
}

export function selectInlineLinkedPullRequests(
  links: ReadonlyArray<ThreadPullRequestLink>,
  gitStatusPrUrl: string | null,
  quickActionKind: string,
  maxInline = MAX_INLINE_LINKED_PULL_REQUESTS,
): InlineLinkedPullRequestsPlan {
  const lines = openFirstPullRequestListLines(links);
  const open = lines.filter((line) => isOpenThreadPullRequestLink(line.link));
  const inline = [
    ...open,
    ...lines.filter((line) => !isOpenThreadPullRequestLink(line.link)),
  ].slice(0, maxInline);
  const quickActionDuplicatesLinkedPr =
    quickActionKind === "open_pr" &&
    gitStatusPrUrl !== null &&
    inline.some((line) => sourceControlClients.isSameChangeRequest(line.link.url, gitStatusPrUrl));
  return {
    inline,
    openCount: open.length,
    totalCount: lines.length,
    hasOverflow: lines.length > inline.length,
    quickActionDuplicatesLinkedPr,
  };
}

export function linkedPullRequestMenuIcon(link: ThreadPullRequestLink): LinkedPullRequestMenuIcon {
  const snapshot = link.snapshot;
  if (snapshot === null) return "arrow.triangle.pull";
  if (snapshot.state === "merged") return "arrow.triangle.merge";
  if (snapshot.state === "closed") return "xmark.circle";
  return snapshot.isDraft ? "pencil.circle" : "arrow.triangle.pull";
}

export function linkedPullRequestMenuTitle(link: ThreadPullRequestLink): string {
  const { shortLabel } = (
    sourceControlClients.findByChangeRequestUrl(link.url) ?? sourceControlClients.get(undefined)
  ).changeRequest;
  return `${shortLabel} #${link.number}`;
}

export function truncateEnd(value: string, maxLength: number): string {
  if (value.length <= maxLength) {
    return value;
  }
  if (maxLength <= 0) {
    return "";
  }
  const limit = maxLength - 1;
  // Two extra units keep the code point at the cut whole.
  const characters = Array.from(value.slice(0, limit + 2));
  let end = 0;
  for (let units = characters[0]!.length; units <= limit; units += characters[end]!.length)
    end += 1;
  return `${characters.slice(0, graphemeCutIndex(characters, end)).join("").trimEnd()}…`;
}

export interface PullRequestThreadCandidate {
  readonly lineage?: { readonly sideChat?: boolean | undefined } | undefined;
  readonly id: ThreadId;
  readonly environmentId: EnvironmentId;
  readonly title: string;
  readonly archivedAt?: string | null | undefined;
  readonly settled?: boolean | undefined;
  readonly updatedAt?: string | undefined;
  readonly pullRequests?: ReadonlyArray<ThreadPullRequestLink> | undefined;
}

export interface PullRequestLinkedThreadMatch {
  readonly environmentId: string;
  readonly threadId: string;
  readonly title: string;
  readonly archivedAt?: string | null | undefined;
  readonly settled?: boolean | undefined;
  readonly updatedAt?: string | undefined;
}

export interface PullRequestLookupTarget {
  readonly url?: string | null | undefined;
  readonly host?: string | null | undefined;
  readonly repository?: string | null | undefined;
  readonly number?: number | null | undefined;
  readonly environmentId?: string | null | undefined;
}

interface PullRequestThreadIndex {
  readonly byFullKey: ReadonlyMap<string, ReadonlyArray<PullRequestLinkedThreadMatch>>;
  readonly byRepoNumber: ReadonlyMap<string, ReadonlyArray<PullRequestLinkedThreadMatch>>;
}

const pullRequestThreadIndexByShells = new WeakMap<object, PullRequestThreadIndex>();

function threadActivityRank(thread: PullRequestLinkedThreadMatch): number {
  if (thread.archivedAt) return 2;
  if (thread.settled) return 1;
  return 0;
}

function compareLinkedThreadMatches(
  left: PullRequestLinkedThreadMatch,
  right: PullRequestLinkedThreadMatch,
): number {
  const rankDiff = threadActivityRank(left) - threadActivityRank(right);
  if (rankDiff !== 0) return rankDiff;
  return (right.updatedAt ?? "").localeCompare(left.updatedAt ?? "");
}

function repoNumberKey(repository: string, number: number): string {
  return `${repository.trim().toLowerCase()}#${number}`;
}

function buildPullRequestThreadIndex(
  threads: ReadonlyArray<PullRequestThreadCandidate>,
): PullRequestThreadIndex {
  const cached = pullRequestThreadIndexByShells.get(threads);
  if (cached !== undefined) return cached;

  const byFullKey = new Map<string, Array<PullRequestLinkedThreadMatch>>();
  const byRepoNumber = new Map<string, Array<PullRequestLinkedThreadMatch>>();

  const addMatch = (
    map: Map<string, Array<PullRequestLinkedThreadMatch>>,
    key: string,
    match: PullRequestLinkedThreadMatch,
  ) => {
    let list = map.get(key);
    if (list === undefined) {
      list = [match];
      map.set(key, list);
      return;
    }
    if (
      !list.some(
        (existing) =>
          existing.environmentId === match.environmentId && existing.threadId === match.threadId,
      )
    ) {
      list.push(match);
    }
  };

  for (const thread of threads) {
    // Side chats inherit the parent's links without becoming PR destinations.
    if (thread.lineage?.sideChat) continue;
    const links = threadPullRequestsOf(thread);
    if (links.length === 0) continue;
    const match: PullRequestLinkedThreadMatch = {
      environmentId: thread.environmentId,
      threadId: thread.id,
      title: thread.title.trim() || thread.id,
      archivedAt: thread.archivedAt ?? null,
      settled: thread.settled ?? false,
      updatedAt: thread.updatedAt,
    };
    for (const link of links) {
      if (link.source === "stack-dismissed") continue;
      addMatch(byFullKey, threadPullRequestKeyOf(link), match);
      addMatch(byRepoNumber, repoNumberKey(link.repository, link.number), match);
    }
  }

  for (const list of byFullKey.values()) list.sort(compareLinkedThreadMatches);
  for (const list of byRepoNumber.values()) list.sort(compareLinkedThreadMatches);

  const index: PullRequestThreadIndex = { byFullKey, byRepoNumber };
  pullRequestThreadIndexByShells.set(threads, index);
  return index;
}

/**
 * Resolves local thread shells linked to a pull request using a WeakMap-cached index.
 * Active threads come first; when `target.environmentId` is set, matches in that environment sort
 * ahead of other environments.
 */
export function findLinkedThreadsForPullRequest(
  threads: ReadonlyArray<PullRequestThreadCandidate>,
  target: PullRequestLookupTarget | null | undefined,
  options?: {
    readonly excludeThreadId?: string | null | undefined;
    readonly hiddenThreadKeys?: ReadonlySet<string> | undefined;
    readonly hidingAnywhere?: boolean | undefined;
  },
): ReadonlyArray<PullRequestLinkedThreadMatch> {
  if (!target || threads.length === 0) return [];
  const index = buildPullRequestThreadIndex(threads);

  let rawMatches: ReadonlyArray<PullRequestLinkedThreadMatch> | undefined;
  const parsedFromUrl = target.url
    ? sourceControlClients.parseChangeRequestUrl(target.url)?.link
    : undefined;
  const trimmedHost = target.host?.trim() || null;
  if (parsedFromUrl) {
    // URL already carries a host: never fall back across hosts on an exact miss.
    rawMatches = index.byFullKey.get(threadPullRequestKeyOf(parsedFromUrl));
  } else if (
    trimmedHost &&
    target.repository &&
    target.number !== undefined &&
    target.number !== null
  ) {
    rawMatches = index.byFullKey.get(
      threadPullRequestKeyOf({
        host: trimmedHost,
        repository: target.repository,
        number: target.number,
      }),
    );
  } else if (
    !trimmedHost &&
    target.repository &&
    target.number !== undefined &&
    target.number !== null
  ) {
    rawMatches = index.byRepoNumber.get(repoNumberKey(target.repository, target.number));
  }
  if (!rawMatches || rawMatches.length === 0) return [];

  const excludeThreadId = options?.excludeThreadId ?? null;
  const hiddenKeys = options?.hidingAnywhere ? options.hiddenThreadKeys : undefined;
  const filtered = rawMatches.filter((match) => {
    if (excludeThreadId && match.threadId === excludeThreadId) return false;
    if (
      hiddenKeys &&
      hiddenKeys.has(
        threadKey({
          environmentId: match.environmentId as EnvironmentId,
          threadId: match.threadId as ThreadId,
        }),
      )
    ) {
      return false;
    }
    return true;
  });

  if (filtered.length <= 1 || !target.environmentId) return filtered;
  const preferredEnv = target.environmentId;
  return [...filtered].sort((left, right) => {
    const leftSame = left.environmentId === preferredEnv ? 0 : 1;
    const rightSame = right.environmentId === preferredEnv ? 0 : 1;
    return leftSame - rightSame || compareLinkedThreadMatches(left, right);
  });
}

/**
 * Merges explicitly supplied PR threads (e.g. from a workstream brief) with local thread matches,
 * deduplicating by threadId while preserving order.
 */
export function mergePullRequestLinkedThreads(
  explicit: ReadonlyArray<PullRequestLinkedThreadMatch> | undefined,
  fromShells: ReadonlyArray<PullRequestLinkedThreadMatch>,
  excludeThreadId?: string | null | undefined,
): ReadonlyArray<PullRequestLinkedThreadMatch> {
  if (!explicit) {
    return excludeThreadId
      ? fromShells.filter((match) => match.threadId !== excludeThreadId)
      : fromShells;
  }
  const merged: Array<PullRequestLinkedThreadMatch> = [];
  const seen = new Set<string>();
  for (const candidate of [...explicit, ...fromShells]) {
    if (!candidate.environmentId || !candidate.threadId) continue;
    if (excludeThreadId && candidate.threadId === excludeThreadId) continue;
    if (seen.has(candidate.threadId)) continue;
    seen.add(candidate.threadId);
    merged.push(candidate);
  }
  return merged;
}

/** Live workstream membership supersedes cached reports and thread access snapshots. */
export function pullRequestPreviewLinks(input: {
  readonly url: string;
  readonly environmentId: EnvironmentId;
  readonly shells: ReadonlyArray<PullRequestThreadCandidate>;
  readonly linkedThreads: ReadonlyArray<{ readonly id: ThreadId; readonly title: string | null }>;
  readonly hiding: boolean;
  readonly workstreams: ReadonlyArray<Pick<WorkstreamSummary, "id" | "title" | "coordinator">>;
  readonly details: ReadonlyMap<string, WorkstreamDetailState>;
  readonly members: ReadonlyMap<string, ReadonlySet<string>>;
  readonly authoritative: boolean;
  readonly access: ReadonlyMap<
    string,
    Pick<SharedThreadLike, "myRole" | "linkedWorkstreams"> | null
  >;
}) {
  const local = findLinkedThreadsForPullRequest(input.shells, input);
  const reported: PullRequestLinkedThreadMatch[] = input.linkedThreads.map(({ id, title }) => ({
    threadId: id,
    title: title?.trim() || id,
    environmentId: input.environmentId,
  }));
  const target = sourceControlClients.parseChangeRequestUrl(input.url)?.link;
  const allowed = (id: string) => input.access.get(id)?.myRole !== "none";
  const workstreams = new Map<string, string>();
  // Reports can be the only source for another machine. A loaded shell wins over an old report.
  // With hidden tags, unloaded threads cannot be checked for visibility.
  if (target && !input.hiding) {
    for (const { id, title, coordinator } of input.workstreams) {
      const detail = input.details.get(id)?.detail;
      if (!detail) continue;
      const reports =
        detail.coordinatorThread &&
        coordinator?.threadId === detail.coordinatorThread.threadId &&
        coordinator.leaseState !== "released"
          ? [detail.coordinatorThread, ...detail.threads]
          : detail.threads;
      for (const thread of reports) {
        const { threadId, environmentId, report } = thread;
        if (!report || report.status === "deleted" || report.status === "moved") continue;
        if (thread.myRole === "none" || !allowed(threadId) || input.access.get(threadId) === null)
          continue;
        if (input.authoritative && !input.members.get(id)?.has(threadId)) continue;
        const matches = report.pullRequests.some(
          (pr) =>
            pr.number === target.number &&
            threadPullRequestKeysEqual(legacyThreadPullRequestKey(pr), target),
        );
        if (!matches || input.shells.some((shell) => shell.id === threadId)) continue;
        workstreams.set(id, title);
        if (environmentId)
          reported.push({ environmentId, threadId, title: thread.title?.trim() || threadId });
      }
    }
  }
  const threads = mergePullRequestLinkedThreads(local, reported).filter(({ threadId }) =>
    allowed(threadId),
  );
  for (const { threadId } of threads) {
    if (!input.authoritative) {
      for (const linked of input.access.get(threadId)?.linkedWorkstreams ?? []) {
        workstreams.set(linked.id, linked.title);
      }
    }
    for (const { id, title, coordinator } of input.workstreams) {
      if (
        input.members.get(id)?.has(threadId) ||
        (coordinator?.threadId === threadId && coordinator.leaseState !== "released") ||
        (!input.authoritative &&
          input.details
            .get(id)
            ?.detail?.threads.some(
              (thread) => thread.threadId === threadId && thread.myRole !== "none",
            ))
      ) {
        workstreams.set(id, title);
      }
    }
  }
  return { threads, workstreams };
}
