import type {
  EnvironmentId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Notification,
  OrchestrationV2PendingBackgroundTask,
  OrchestrationV2PendingRuntimeRequestSummary,
  OrchestrationV2ProviderFailureClass,
  OrchestrationV2ThreadShell,
  ThreadGroup,
} from "@t3tools/contracts/orchestrationV2";
import type { PullRequestState } from "@t3tools/contracts/pullRequest";
import {
  type ThreadWatch,
  type ThreadWatchObservedPullRequestState,
  type ThreadWatchObservedThread,
  threadWatchTargetKey,
} from "@t3tools/contracts/threadWatch";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import * as DateTime from "effect/DateTime";

import {
  threadPullRequestKeyOf,
  visibleThreadPullRequests,
} from "../sourceControl/threadPullRequests.ts";

const TERMINAL_STATUSES: ReadonlySet<string> = new Set([
  "completed",
  "failed",
  "interrupted",
  "cancelled",
  "rolled_back",
]);

const ACTIVE_STATUSES: ReadonlySet<string> = new Set([
  "queued",
  "preparing",
  "starting",
  "running",
]);

const SNIPPET_MAX_CHARS = 240;
const ERROR_MAX_CHARS = 400;
const MAX_LISTED_PRS = 5;

export interface ThreadWatchPullRequestSummary {
  readonly key: string;
  readonly number: number;
  readonly url: string;
  readonly state: PullRequestState | null;
  readonly isDraft: boolean;
  readonly title: string | null;
  readonly linkedAt?: string | undefined;
}

export interface ThreadWatchTargetSnapshot {
  readonly threadId: ThreadId;
  readonly title: string;
  readonly link: string;
  readonly status: OrchestrationV2ThreadShell["status"];
  readonly latestRunId: RunId | null;
  readonly lastError: string | null;
  readonly lastErrorClass: OrchestrationV2ProviderFailureClass | null;
  readonly lastErrorCode: string | null;
  readonly pendingBackgroundTasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>;
  readonly hasPendingBackgroundWork: boolean;
  readonly pendingRequest: OrchestrationV2PendingRuntimeRequestSummary | null;
  readonly pendingRequestCount: number;
  readonly pendingRequestIds: ReadonlyArray<string>;
  readonly pullRequests: ReadonlyArray<ThreadWatchPullRequestSummary>;
  readonly latestAssistantSnippet: string | null;
  readonly lastActivityAt: string;
  readonly settled: boolean;
  readonly settledAt: string | null;
  readonly archivedAt: DateTime.Utc | null;
  readonly deletedAt: DateTime.Utc | null;
  readonly group: ThreadGroup | null;
  readonly lifecycleActorThreadId?: ThreadId | undefined;
  readonly stoppedByThreadId?: ThreadId | undefined;
}

export type ThreadWatchChange =
  | {
      readonly kind: "run-failed";
      readonly previousStatus: string;
      readonly runId: RunId;
      readonly error: string | null;
      readonly errorClass: OrchestrationV2ProviderFailureClass | null;
      readonly errorCode: string | null;
    }
  | {
      readonly kind: "run-interrupted";
      readonly previousStatus: string;
      readonly status: "interrupted" | "cancelled";
      readonly runId: RunId;
      readonly error: string | null;
    }
  | {
      readonly kind: "pending-request";
      readonly requestId: RuntimeRequestId;
      readonly requestKind: OrchestrationV2PendingRuntimeRequestSummary["kind"];
      readonly blocking: boolean;
      readonly userOnly: boolean;
      readonly pendingRequestCount: number;
    }
  | {
      readonly kind: "stalled";
      readonly minutes: number;
      readonly lastActivityAt: string;
    }
  | {
      readonly kind: "pull-request-linked";
      readonly pullRequests: ReadonlyArray<ThreadWatchPullRequestSummary>;
    }
  | {
      readonly kind: "pull-request-state-changed";
      readonly pullRequest: ThreadWatchPullRequestSummary;
      readonly previousState: PullRequestState | null;
      readonly previousIsDraft: boolean;
    }
  | {
      readonly kind: "run-completed";
      readonly previousStatus: string;
      readonly runId: RunId;
      readonly hasPendingBackgroundWork: boolean;
      readonly backgroundTaskDescriptions: ReadonlyArray<string>;
    }
  | {
      readonly kind: "background-work-finished";
      readonly runId: RunId;
    }
  | {
      readonly kind: "target-settled";
    }
  | {
      readonly kind: "target-unsettled";
    }
  | {
      readonly kind: "target-archived";
    }
  | {
      readonly kind: "target-deleted";
    };

export interface ThreadWatchTargetReport {
  readonly threadId: ThreadId;
  readonly title: string;
  readonly link: string;
  readonly status: string;
  readonly latestRunId: RunId | null;
  readonly pendingRequestCount: number;
  readonly pullRequests: ReadonlyArray<ThreadWatchPullRequestSummary>;
  readonly latestAssistantSnippet: string | null;
  readonly changes: ReadonlyArray<ThreadWatchChange>;
}

export interface ThreadWatchEvaluation {
  readonly reports: ReadonlyArray<ThreadWatchTargetReport>;
  readonly nextWatch: ThreadWatch | null;
  readonly changedBaseline: boolean;
}

export interface ThreadWatchWake {
  readonly text: string;
  readonly notification: OrchestrationV2Notification;
  readonly watchedThreadIds: ReadonlyArray<ThreadId>;
}

export function truncateSnippet(value: string, maxChars = SNIPPET_MAX_CHARS): string {
  const normalized = value.replaceAll(/\s+/g, " ").trim();
  if (normalized.length <= maxChars) return normalized;
  const last = normalized.charCodeAt(maxChars - 4);
  const end = last >= 0xd800 && last <= 0xdbff ? maxChars - 4 : maxChars - 3;
  return `${normalized.slice(0, end)}...`;
}

function laterIso(left: string, right: string): string {
  const leftMs = Date.parse(left);
  const rightMs = Date.parse(right);
  if (Number.isNaN(leftMs)) return right;
  if (Number.isNaN(rightMs)) return left;
  return rightMs >= leftMs ? right : left;
}

function latestShellActivityAt(
  shell: Pick<
    OrchestrationV2ThreadShell,
    | "updatedAt"
    | "latestRunRequestedAt"
    | "latestRunStartedAt"
    | "latestRunCompletedAt"
    | "latestVisibleMessage"
  >,
  liveActivityAtIso?: string,
): string {
  let latest = DateTime.formatIso(shell.updatedAt);
  for (const candidate of [
    shell.latestRunRequestedAt,
    shell.latestRunStartedAt,
    shell.latestRunCompletedAt,
    shell.latestVisibleMessage?.updatedAt,
  ]) {
    if (candidate != null) {
      latest = laterIso(latest, DateTime.formatIso(candidate));
    }
  }
  if (liveActivityAtIso !== undefined) {
    latest = laterIso(latest, liveActivityAtIso);
  }
  return latest;
}

export function snapshotFromThreadShell(
  shell: OrchestrationV2ThreadShell,
  options?: {
    readonly environmentId?: EnvironmentId | null;
    readonly pendingRequestIds?: ReadonlyArray<string>;
    readonly liveActivityAtIso?: string;
    readonly lifecycleActorThreadId?: ThreadId;
    readonly stoppedByThreadId?: ThreadId;
  },
): ThreadWatchTargetSnapshot {
  const pendingBackgroundTasks = shell.pendingBackgroundTasks ?? [];
  const pendingRequestIds =
    options?.pendingRequestIds !== undefined
      ? [...options.pendingRequestIds]
      : shell.pendingRuntimeRequest !== null
        ? [shell.pendingRuntimeRequest.id]
        : [];
  const pullRequests = visibleThreadPullRequests(shell.pullRequests ?? []).map(
    (link): ThreadWatchPullRequestSummary => ({
      key: threadPullRequestKeyOf(link),
      number: link.number,
      url: link.url,
      state: link.snapshot?.state ?? null,
      isDraft: link.snapshot?.isDraft ?? false,
      title: link.snapshot?.title ?? null,
      linkedAt: link.linkedAt,
    }),
  );
  const latestAssistantSnippet =
    shell.latestVisibleMessage?.role === "assistant" &&
    shell.latestVisibleMessage.text.trim().length > 0
      ? truncateSnippet(shell.latestVisibleMessage.text)
      : null;

  return {
    threadId: shell.id,
    title: shell.title,
    link: formatThreadLink(
      { environmentId: options?.environmentId ?? null, threadId: shell.id },
      shell.title,
    ),
    status: shell.status,
    latestRunId: shell.latestRunId,
    lastError: shell.lastError ?? null,
    lastErrorClass: shell.lastErrorClass ?? null,
    lastErrorCode: shell.lastErrorCode ?? null,
    pendingBackgroundTasks,
    hasPendingBackgroundWork: backgroundWorkHoldsCompletion(pendingBackgroundTasks),
    pendingRequest: shell.pendingRuntimeRequest,
    pendingRequestCount: pendingRequestIds.length,
    pendingRequestIds,
    pullRequests,
    latestAssistantSnippet,
    lastActivityAt: latestShellActivityAt(shell, options?.liveActivityAtIso),
    settled: shell.settledOverride === "settled" || shell.settledAt !== null,
    settledAt: shell.settledAt !== null ? DateTime.formatIso(shell.settledAt) : null,
    archivedAt: shell.archivedAt,
    deletedAt: shell.deletedAt,
    group: shell.group ?? null,
    ...(options?.lifecycleActorThreadId === undefined
      ? {}
      : { lifecycleActorThreadId: options.lifecycleActorThreadId }),
    ...(options?.stoppedByThreadId === undefined
      ? {}
      : { stoppedByThreadId: options.stoppedByThreadId }),
  };
}

function pullRequestStatesOf(
  pullRequests: ReadonlyArray<ThreadWatchPullRequestSummary>,
): Record<string, ThreadWatchObservedPullRequestState> {
  const states: Record<string, ThreadWatchObservedPullRequestState> = {};
  for (const pr of pullRequests) {
    states[pr.key] = { state: pr.state, isDraft: pr.isDraft };
  }
  return states;
}

function pullRequestStatesEqual(
  left: Readonly<Record<string, ThreadWatchObservedPullRequestState>> | undefined,
  right: Readonly<Record<string, ThreadWatchObservedPullRequestState>> | undefined,
): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined) return false;
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  for (const key of leftKeys) {
    const a = left[key];
    const b = right[key];
    if (a === undefined || b === undefined || a.state !== b.state || a.isDraft !== b.isDraft) {
      return false;
    }
  }
  return true;
}

export function baselineObservation(
  snapshot: ThreadWatchTargetSnapshot,
  nowIso: string,
): ThreadWatchObservedThread {
  const isTerminal = TERMINAL_STATUSES.has(snapshot.status);
  return {
    threadId: snapshot.threadId,
    status: snapshot.status,
    latestRunId: snapshot.latestRunId,
    reportedRunId: isTerminal ? snapshot.latestRunId : null,
    hadPendingBackgroundWork: snapshot.hasPendingBackgroundWork,
    pendingRequestIds: [...snapshot.pendingRequestIds],
    pullRequestKeys: snapshot.pullRequests.map((pr) => pr.key),
    pullRequestStates: pullRequestStatesOf(snapshot.pullRequests),
    settled: snapshot.settled,
    lastActivityAt: snapshot.lastActivityAt || nowIso,
  };
}

function observedEqual(left: ThreadWatchObservedThread, right: ThreadWatchObservedThread): boolean {
  return (
    left.threadId === right.threadId &&
    left.status === right.status &&
    left.latestRunId === right.latestRunId &&
    left.reportedRunId === right.reportedRunId &&
    left.hadPendingBackgroundWork === right.hadPendingBackgroundWork &&
    left.pendingRequestIds.join("\n") === right.pendingRequestIds.join("\n") &&
    left.pullRequestKeys.join("\n") === right.pullRequestKeys.join("\n") &&
    pullRequestStatesEqual(left.pullRequestStates, right.pullRequestStates) &&
    (left.settled ?? false) === (right.settled ?? false) &&
    left.lastActivityAt === right.lastActivityAt &&
    (left.stallReportedForActivityAt ?? null) === (right.stallReportedForActivityAt ?? null)
  );
}

function threadWatchesEqual(
  left: ReadonlyArray<ThreadWatch>,
  right: ReadonlyArray<ThreadWatch>,
): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index++) {
    const a = left[index]!;
    const b = right[index]!;
    if (
      a.startedAt !== b.startedAt ||
      a.stallAfterMinutes !== b.stallAfterMinutes ||
      threadWatchTargetKey(a.target) !== threadWatchTargetKey(b.target) ||
      (a.target.kind === "thread" &&
        b.target.kind === "thread" &&
        a.target.title !== b.target.title) ||
      (a.target.kind === "group" &&
        b.target.kind === "group" &&
        a.target.groupName !== b.target.groupName) ||
      a.observed.length !== b.observed.length
    ) {
      return false;
    }
    for (let obsIndex = 0; obsIndex < a.observed.length; obsIndex++) {
      if (!observedEqual(a.observed[obsIndex]!, b.observed[obsIndex]!)) {
        return false;
      }
    }
  }
  return true;
}

function evaluateObservedThread(
  previous: ThreadWatchObservedThread,
  snapshot: ThreadWatchTargetSnapshot,
  stallAfterMinutes: number | undefined,
  nowMs: number,
  watcherThreadId?: ThreadId,
): {
  readonly changes: ReadonlyArray<ThreadWatchChange>;
  readonly nextObserved: ThreadWatchObservedThread;
} {
  const changes: Array<ThreadWatchChange> = [];
  const isTerminal =
    snapshot.status === "completed" ||
    snapshot.status === "failed" ||
    snapshot.status === "interrupted" ||
    snapshot.status === "cancelled";
  const runTransition =
    isTerminal && snapshot.latestRunId !== null && snapshot.latestRunId !== previous.reportedRunId;

  if (runTransition && snapshot.status === "failed") {
    changes.push({
      kind: "run-failed",
      previousStatus: previous.status,
      runId: snapshot.latestRunId,
      error: snapshot.lastError ? truncateSnippet(snapshot.lastError, ERROR_MAX_CHARS) : null,
      errorClass: snapshot.lastErrorClass,
      errorCode: snapshot.lastErrorCode,
    });
  } else if (
    runTransition &&
    (snapshot.status === "interrupted" || snapshot.status === "cancelled") &&
    !(watcherThreadId !== undefined && snapshot.stoppedByThreadId === watcherThreadId)
  ) {
    changes.push({
      kind: "run-interrupted",
      previousStatus: previous.status,
      status: snapshot.status,
      runId: snapshot.latestRunId,
      error: snapshot.lastError ? truncateSnippet(snapshot.lastError, ERROR_MAX_CHARS) : null,
    });
  }

  const newRequestIds = snapshot.pendingRequestIds.filter(
    (id) => !previous.pendingRequestIds.includes(id),
  );
  if (newRequestIds.length > 0 && snapshot.pendingRequest !== null) {
    changes.push({
      kind: "pending-request",
      requestId: snapshot.pendingRequest.id,
      requestKind: snapshot.pendingRequest.kind,
      blocking: snapshot.pendingRequest.blocking !== false,
      userOnly: snapshot.pendingRequest.userOnly === true,
      pendingRequestCount: snapshot.pendingRequestCount,
    });
  }

  if (runTransition && snapshot.status === "completed") {
    changes.push({
      kind: "run-completed",
      previousStatus: previous.status,
      runId: snapshot.latestRunId,
      hasPendingBackgroundWork: snapshot.hasPendingBackgroundWork,
      backgroundTaskDescriptions: snapshot.pendingBackgroundTasks
        .map((task) => task.description ?? task.taskId)
        .slice(0, 5),
    });
  } else if (
    !ACTIVE_STATUSES.has(snapshot.status) &&
    snapshot.status === "completed" &&
    snapshot.latestRunId !== null &&
    snapshot.latestRunId === previous.reportedRunId &&
    previous.hadPendingBackgroundWork &&
    !snapshot.hasPendingBackgroundWork
  ) {
    changes.push({
      kind: "background-work-finished",
      runId: snapshot.latestRunId,
    });
  }

  const newPrs = snapshot.pullRequests.filter((pr) => !previous.pullRequestKeys.includes(pr.key));
  if (newPrs.length > 0) {
    changes.push({
      kind: "pull-request-linked",
      pullRequests: newPrs,
    });
  }

  if (previous.pullRequestStates !== undefined) {
    for (const pr of snapshot.pullRequests) {
      if (!previous.pullRequestKeys.includes(pr.key)) continue;
      const prevPr = previous.pullRequestStates[pr.key];
      if (prevPr === undefined) continue;
      if (prevPr.state === pr.state && prevPr.isDraft === pr.isDraft) continue;
      // Ignore initial open hydration (null -> open, draft or ready) right after linking.
      if (prevPr.state === null && pr.state === "open") {
        continue;
      }
      changes.push({
        kind: "pull-request-state-changed",
        pullRequest: pr,
        previousState: prevPr.state,
        previousIsDraft: prevPr.isDraft,
      });
    }
  }

  if (
    previous.settled !== undefined &&
    previous.settled !== snapshot.settled &&
    !(watcherThreadId !== undefined && snapshot.lifecycleActorThreadId === watcherThreadId)
  ) {
    changes.push({
      kind: snapshot.settled ? "target-settled" : "target-unsettled",
    });
  }

  const lastActivityAt = laterIso(previous.lastActivityAt, snapshot.lastActivityAt);
  const activityAdvanced = lastActivityAt !== previous.lastActivityAt;
  let stallReportedForActivityAt: string | null =
    activityAdvanced || snapshot.status !== "running"
      ? null
      : (previous.stallReportedForActivityAt ?? null);

  if (
    stallAfterMinutes !== undefined &&
    snapshot.status === "running" &&
    snapshot.pendingRequestCount === 0
  ) {
    const thresholdMs = stallAfterMinutes * 60_000;
    const lastActivityMs = Date.parse(lastActivityAt);
    const inactiveMs = Number.isNaN(lastActivityMs) ? 0 : nowMs - lastActivityMs;
    if (inactiveMs >= thresholdMs && stallReportedForActivityAt !== lastActivityAt) {
      changes.push({
        kind: "stalled",
        minutes: Math.max(1, Math.round(inactiveMs / 60_000)),
        lastActivityAt,
      });
      stallReportedForActivityAt = lastActivityAt;
    }
  }

  const nextObserved: ThreadWatchObservedThread = {
    threadId: snapshot.threadId,
    status: snapshot.status,
    latestRunId: snapshot.latestRunId,
    reportedRunId: isTerminal
      ? snapshot.latestRunId
      : snapshot.latestRunId === previous.reportedRunId
        ? previous.reportedRunId
        : null,
    hadPendingBackgroundWork: snapshot.hasPendingBackgroundWork,
    pendingRequestIds: [...snapshot.pendingRequestIds],
    pullRequestKeys: snapshot.pullRequests.map((pr) => pr.key),
    pullRequestStates: pullRequestStatesOf(snapshot.pullRequests),
    settled: snapshot.settled,
    lastActivityAt,
    ...(stallReportedForActivityAt !== null ? { stallReportedForActivityAt } : {}),
  };

  return { changes, nextObserved };
}

function reportFor(
  snapshot: ThreadWatchTargetSnapshot,
  changes: ReadonlyArray<ThreadWatchChange>,
): ThreadWatchTargetReport {
  return {
    threadId: snapshot.threadId,
    title: snapshot.title,
    link: snapshot.link,
    status: snapshot.status,
    latestRunId: snapshot.latestRunId,
    pendingRequestCount: snapshot.pendingRequestCount,
    pullRequests: snapshot.pullRequests,
    latestAssistantSnippet: snapshot.latestAssistantSnippet,
    changes,
  };
}

export function evaluateThreadWatch(input: {
  readonly watch: ThreadWatch;
  readonly snapshotsById: ReadonlyMap<ThreadId, ThreadWatchTargetSnapshot>;
  readonly groupMembers: ReadonlyArray<ThreadWatchTargetSnapshot>;
  readonly nowMs: number;
  readonly environmentId?: EnvironmentId | null;
  readonly watcherThreadId?: ThreadId;
}): ThreadWatchEvaluation {
  const { watch, snapshotsById, groupMembers, nowMs, watcherThreadId } = input;
  const nowIso = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
  const previousById = new Map(watch.observed.map((obs) => [obs.threadId, obs] as const));

  if (watch.target.kind === "thread") {
    const targetId = watch.target.threadId;
    const snapshot = snapshotsById.get(targetId);
    const fallbackTitle = watch.target.title ?? targetId;
    const fallbackLink = formatThreadLink(
      { environmentId: input.environmentId ?? null, threadId: targetId },
      fallbackTitle,
    );
    if (snapshot === undefined || snapshot.deletedAt !== null) {
      return {
        reports: [
          {
            threadId: targetId,
            title: snapshot?.title ?? fallbackTitle,
            link: snapshot?.link ?? fallbackLink,
            status: "deleted",
            latestRunId: snapshot?.latestRunId ?? null,
            pendingRequestCount: 0,
            pullRequests: snapshot?.pullRequests ?? [],
            latestAssistantSnippet: snapshot?.latestAssistantSnippet ?? null,
            changes: [{ kind: "target-deleted" }],
          },
        ],
        nextWatch: null,
        changedBaseline: true,
      };
    }
    if (snapshot.archivedAt !== null) {
      const archivedBySelf =
        watcherThreadId !== undefined && snapshot.lifecycleActorThreadId === watcherThreadId;
      return {
        reports: archivedBySelf ? [] : [reportFor(snapshot, [{ kind: "target-archived" }])],
        nextWatch: null,
        changedBaseline: true,
      };
    }

    const previous = previousById.get(targetId) ?? baselineObservation(snapshot, nowIso);
    const { changes, nextObserved } = evaluateObservedThread(
      previous,
      snapshot,
      watch.stallAfterMinutes,
      nowMs,
      watcherThreadId,
    );
    const nextTitle = snapshot.title.trim();
    const nextTarget =
      nextTitle.length > 0 && nextTitle !== watch.target.title
        ? { ...watch.target, title: nextTitle }
        : watch.target;
    const nextWatch: ThreadWatch = {
      ...watch,
      target: nextTarget,
      observed: [nextObserved],
    };
    return {
      reports: changes.length > 0 ? [reportFor(snapshot, changes)] : [],
      nextWatch,
      changedBaseline: !threadWatchesEqual([watch], [nextWatch]),
    };
  }

  const activeMembers = groupMembers.filter(
    (member) => member.archivedAt === null && member.deletedAt === null,
  );
  const activeIds = new Set(activeMembers.map((member) => member.threadId));
  const reports: Array<ThreadWatchTargetReport> = [];
  const nextObservedList: Array<ThreadWatchObservedThread> = [];
  let groupName = watch.target.groupName;

  const watchStartedMs = Date.parse(watch.startedAt);

  for (const member of activeMembers) {
    if (member.group?.name) {
      groupName = member.group.name;
    }
    const existing = previousById.get(member.threadId);
    if (existing === undefined) {
      // A thread created or active after the watch started that already reached a wakeable
      // state before our first sweep is evaluated from a fresh active baseline; an older
      // thread added while idle/completed establishes its baseline silently.
      const activityMs = Date.parse(member.lastActivityAt);
      const recentEvent =
        !Number.isNaN(watchStartedMs) && !Number.isNaN(activityMs) && activityMs > watchStartedMs;
      const hasTerminalRun =
        member.status === "failed" ||
        member.status === "interrupted" ||
        member.status === "cancelled" ||
        member.status === "completed";
      const runRecent = recentEvent && hasTerminalRun;
      const requestRecent = recentEvent && member.pendingRequestCount > 0;
      const settledAtMs = member.settledAt !== null ? Date.parse(member.settledAt) : Number.NaN;
      const settledRecently =
        member.settled &&
        !Number.isNaN(watchStartedMs) &&
        (!Number.isNaN(settledAtMs) ? settledAtMs > watchStartedMs : recentEvent);
      const olderPrs = member.pullRequests.filter((pr) => {
        if (pr.linkedAt === undefined || Number.isNaN(watchStartedMs)) return true;
        const linkedMs = Date.parse(pr.linkedAt);
        return Number.isNaN(linkedMs) || linkedMs <= watchStartedMs;
      });
      const hasRecentPr = olderPrs.length < member.pullRequests.length;
      if (runRecent || requestRecent || settledRecently || hasRecentPr) {
        const freshBaseline: ThreadWatchObservedThread = {
          threadId: member.threadId,
          status: runRecent ? "running" : member.status,
          latestRunId: runRecent ? null : member.latestRunId,
          reportedRunId: runRecent ? null : member.latestRunId,
          hadPendingBackgroundWork: false,
          pendingRequestIds: requestRecent ? [] : [...member.pendingRequestIds],
          pullRequestKeys: olderPrs.map((pr) => pr.key),
          pullRequestStates: pullRequestStatesOf(olderPrs),
          settled: member.settled && !settledRecently,
          lastActivityAt: watch.startedAt,
        };
        const { changes, nextObserved } = evaluateObservedThread(
          freshBaseline,
          member,
          watch.stallAfterMinutes,
          nowMs,
          watcherThreadId,
        );
        nextObservedList.push(nextObserved);
        if (changes.length > 0) reports.push(reportFor(member, changes));
      } else {
        nextObservedList.push(baselineObservation(member, nowIso));
      }
      continue;
    }

    const { changes, nextObserved } = evaluateObservedThread(
      existing,
      member,
      watch.stallAfterMinutes,
      nowMs,
      watcherThreadId,
    );
    nextObservedList.push(nextObserved);
    if (changes.length > 0) reports.push(reportFor(member, changes));
  }

  for (const prev of watch.observed) {
    if (activeIds.has(prev.threadId)) continue;
    const snapshot = snapshotsById.get(prev.threadId);
    if (ACTIVE_STATUSES.has(prev.status)) {
      if (snapshot === undefined || snapshot.deletedAt !== null) {
        reports.push({
          threadId: prev.threadId,
          title: snapshot?.title ?? prev.threadId,
          link:
            snapshot?.link ??
            formatThreadLink(
              { environmentId: input.environmentId ?? null, threadId: prev.threadId },
              prev.threadId,
            ),
          status: "deleted",
          latestRunId: snapshot?.latestRunId ?? prev.latestRunId,
          pendingRequestCount: 0,
          pullRequests: snapshot?.pullRequests ?? [],
          latestAssistantSnippet: snapshot?.latestAssistantSnippet ?? null,
          changes: [{ kind: "target-deleted" }],
        });
      } else if (
        snapshot.archivedAt !== null &&
        !(watcherThreadId !== undefined && snapshot.lifecycleActorThreadId === watcherThreadId)
      ) {
        reports.push(reportFor(snapshot, [{ kind: "target-archived" }]));
      }
    }
  }

  const nextTarget =
    groupName !== undefined && groupName !== watch.target.groupName
      ? { ...watch.target, groupName }
      : watch.target;
  const nextWatch: ThreadWatch = {
    ...watch,
    target: nextTarget,
    observed: nextObservedList,
  };
  return {
    reports,
    nextWatch,
    changedBaseline: !threadWatchesEqual([watch], [nextWatch]),
  };
}

function changePriority(change: ThreadWatchChange): number {
  switch (change.kind) {
    case "run-failed":
      return 0;
    case "run-interrupted":
      return 1;
    case "pending-request":
      return 2;
    case "stalled":
      return 3;
    case "pull-request-linked":
    case "pull-request-state-changed":
      return 4;
    case "run-completed":
    case "background-work-finished":
    case "target-settled":
    case "target-unsettled":
      return 5;
    case "target-deleted":
    case "target-archived":
      return 6;
  }
}

function reportPriority(report: ThreadWatchTargetReport): number {
  return Math.min(...report.changes.map(changePriority));
}

function formatChangeLine(change: ThreadWatchChange): string {
  switch (change.kind) {
    case "run-failed": {
      const code = change.errorCode
        ? ` [${change.errorCode}]`
        : change.errorClass
          ? ` [${change.errorClass}]`
          : "";
      const detail = change.error ? `: ${change.error}` : "";
      return `Run failed (${change.previousStatus} -> failed)${code}${detail}`;
    }
    case "run-interrupted": {
      const detail = change.error ? `: ${change.error}` : "";
      return `Run ${change.status} (${change.previousStatus} -> ${change.status})${detail}`;
    }
    case "pending-request": {
      const kindLabel = change.requestKind === "user_input" ? "question" : "approval";
      const actor = change.userOnly
        ? "requires user action"
        : change.requestKind === "user_input"
          ? `answer with t3_pending_request (requestId: ${change.requestId})`
          : "waiting for user approval";
      const blocking = change.blocking ? "Blocked on" : "Waiting on non-blocking";
      const count =
        change.pendingRequestCount > 1 ? ` (${change.pendingRequestCount} pending)` : "";
      return `${blocking} ${kindLabel}${count}: ${actor}.`;
    }
    case "stalled":
      return `No updates for ${change.minutes} ${change.minutes === 1 ? "minute" : "minutes"} while running (last activity ${change.lastActivityAt}).`;
    case "pull-request-linked": {
      const prs = change.pullRequests
        .slice(0, MAX_LISTED_PRS)
        .map((pr) => `#${pr.number} (${pr.url})`)
        .join(", ");
      const more =
        change.pullRequests.length > MAX_LISTED_PRS
          ? ` and ${change.pullRequests.length - MAX_LISTED_PRS} more`
          : "";
      return `Linked pull ${change.pullRequests.length === 1 ? "request" : "requests"}: ${prs}${more}`;
    }
    case "pull-request-state-changed": {
      const { pullRequest: pr, previousState } = change;
      if (previousState !== pr.state) {
        if (pr.state === "merged") return `Pull request #${pr.number} merged (${pr.url}).`;
        if (pr.state === "closed") return `Pull request #${pr.number} closed (${pr.url}).`;
        return `Pull request #${pr.number} state changed (${previousState ?? "unknown"} -> ${pr.state ?? "unknown"}) (${pr.url}).`;
      }
      return pr.isDraft
        ? `Pull request #${pr.number} marked draft (${pr.url}).`
        : `Pull request #${pr.number} marked ready for review (${pr.url}).`;
    }
    case "run-completed": {
      if (change.hasPendingBackgroundWork) {
        const tasks =
          change.backgroundTaskDescriptions.length > 0
            ? ` (${change.backgroundTaskDescriptions.join("; ")})`
            : "";
        return `Run completed (${change.previousStatus} -> completed), still waiting on background tasks${tasks}.`;
      }
      return `Run completed (${change.previousStatus} -> completed, now idle).`;
    }
    case "background-work-finished":
      return "Background tasks finished; thread is now idle.";
    case "target-settled":
      return "Thread was settled.";
    case "target-unsettled":
      return "Thread was unsettled (reopened).";
    case "target-archived":
      return "Thread was archived; stopped watching it.";
    case "target-deleted":
      return "Thread was deleted; stopped watching it.";
  }
}

function summaryLabel(change: ThreadWatchChange): string {
  switch (change.kind) {
    case "run-failed":
      return "run failed";
    case "run-interrupted":
      return change.status === "cancelled" ? "run cancelled" : "run interrupted";
    case "pending-request":
      return change.requestKind === "user_input" ? "awaiting input" : "awaiting approval";
    case "stalled":
      return `stalled (${change.minutes}m)`;
    case "pull-request-linked":
      return change.pullRequests.length === 1
        ? `linked PR #${change.pullRequests[0]!.number}`
        : `linked ${change.pullRequests.length} PRs`;
    case "pull-request-state-changed": {
      const { pullRequest: pr, previousState } = change;
      if (previousState !== pr.state) {
        return `PR #${pr.number} ${pr.state ?? "updated"}`;
      }
      return pr.isDraft ? `PR #${pr.number} draft` : `PR #${pr.number} ready`;
    }
    case "run-completed":
      return change.hasPendingBackgroundWork
        ? "turn finished (background work active)"
        : "completed";
    case "background-work-finished":
      return "background work finished";
    case "target-settled":
      return "settled";
    case "target-unsettled":
      return "unsettled";
    case "target-archived":
      return "archived";
    case "target-deleted":
      return "deleted";
  }
}

const WATCH_ACTIVE_CLOSING =
  "Active thread watches stay on; do not call t3_thread_watch again for them. Use t3_thread_list or t3_thread_read for more detail. End your turn when done to wait for the next update, or call t3_thread_unwatch before handing back to the user.";
const WATCH_ENDED_CLOSING = "No thread watches remain active.";

export function formatThreadWatchWake(
  rawReports: ReadonlyArray<ThreadWatchTargetReport>,
  stillWatchingCount: number,
): ThreadWatchWake {
  // Merge multiple reports for the same thread (e.g., watched both directly and via a group).
  const byThread = new Map<ThreadId, ThreadWatchTargetReport>();
  for (const report of rawReports) {
    const existing = byThread.get(report.threadId);
    if (existing === undefined) {
      byThread.set(report.threadId, report);
      continue;
    }
    const existingKinds = new Set(existing.changes.map((c) => JSON.stringify(c)));
    const mergedChanges = [
      ...existing.changes,
      ...report.changes.filter((c) => !existingKinds.has(JSON.stringify(c))),
    ];
    byThread.set(report.threadId, { ...existing, changes: mergedChanges });
  }

  const reports = [...byThread.values()].toSorted(
    (left, right) => reportPriority(left) - reportPriority(right),
  );

  const lines: Array<string> = [
    reports.length === 1
      ? "Update on a watched thread:"
      : `Updates on ${reports.length} watched threads:`,
  ];

  for (const report of reports) {
    const orderedChanges = [...report.changes].toSorted(
      (left, right) => changePriority(left) - changePriority(right),
    );
    lines.push(`- ${report.link} (threadId: ${report.threadId}, status: ${report.status}):`);
    for (const change of orderedChanges) {
      lines.push(`  - ${formatChangeLine(change)}`);
    }
    if (
      report.pendingRequestCount > 0 &&
      !orderedChanges.some((c) => c.kind === "pending-request")
    ) {
      lines.push(`  - Pending requests: ${report.pendingRequestCount}`);
    }
    if (
      report.pullRequests.length > 0 &&
      !orderedChanges.some(
        (c) => c.kind === "pull-request-linked" || c.kind === "pull-request-state-changed",
      )
    ) {
      const prs = report.pullRequests
        .slice(0, MAX_LISTED_PRS)
        .map((pr) => `#${pr.number}${pr.state ? ` (${pr.state})` : ""} ${pr.url}`)
        .join(", ");
      lines.push(`  - Linked PRs: ${prs}`);
    }
    if (report.latestAssistantSnippet !== null) {
      lines.push(`  - Latest assistant update: "${report.latestAssistantSnippet}"`);
    }
  }

  const detail = lines.join("\n");
  lines.push("");
  lines.push(stillWatchingCount > 0 ? WATCH_ACTIVE_CLOSING : WATCH_ENDED_CLOSING);

  const allChanges = reports.flatMap((r) => r.changes);
  const outcome: OrchestrationV2Notification["outcome"] = allChanges.some(
    (c) => c.kind === "run-failed",
  )
    ? "failed"
    : allChanges.every((c) => c.kind === "run-interrupted")
      ? "cancelled"
      : allChanges.every((c) => c.kind === "run-completed" || c.kind === "background-work-finished")
        ? "completed"
        : "updated";

  const summary = reports
    .slice(0, 4)
    .map((report) => {
      const top = [...report.changes].toSorted(
        (left, right) => changePriority(left) - changePriority(right),
      )[0]!;
      return `${report.title}: ${summaryLabel(top)}`;
    })
    .join("; ");
  const fullSummary = reports.length > 4 ? `${summary} (+${reports.length - 4} more)` : summary;

  return {
    text: lines.join("\n"),
    notification: {
      source: { kind: "monitor" },
      outcome,
      summary: fullSummary,
      detail,
    },
    watchedThreadIds: reports.map((report) => report.threadId),
  };
}
