import { MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  WORKSTREAM_WATCH_PREFIX,
  type Delivery,
  type DeliveryPolicy,
  type ReportedPullRequest,
  type ThreadAbout,
  type ThreadState,
} from "@t3tools/contracts/dockyardProtocol";
import type {
  OrchestrationV2Run,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";

import {
  threadPullRequestsOf,
  visibleThreadPullRequests,
} from "../sourceControl/threadPullRequests.ts";

const DELIVERY_MESSAGE_PREFIX = "message:dockyard-delivery:";
const THREAD_WATCH_MESSAGE_PREFIX = "message:thread-watch:";

export const deliveryMessageId = (deliveryId: Delivery["id"]) =>
  MessageId.make(`${DELIVERY_MESSAGE_PREFIX}${deliveryId}`);

const deliveryOf = ({ userMessageId }: OrchestrationV2Run) =>
  userMessageId.startsWith(DELIVERY_MESSAGE_PREFIX)
    ? userMessageId.slice(DELIVERY_MESSAGE_PREFIX.length)
    : null;

type ReportedThread = Pick<
  OrchestrationV2ThreadShell,
  | "archivedAt"
  | "deletedAt"
  | "handoff"
  | "lastError"
  | "limitRecovery"
  | "pendingBackgroundTasks"
  | "pendingRuntimeRequest"
  | "settledAt"
  | "settledOverride"
>;

type FinishedTurn = NonNullable<Extract<ThreadState, { readonly type: "idle" }>["lastTurn"]>;

const outcomeOf = (status: OrchestrationV2Run["status"]): FinishedTurn["outcome"] => {
  switch (status) {
    case "failed":
      return "failed";
    case "interrupted":
      return "stopped";
    case "cancelled":
    case "rolled_back":
      return "removed";
    default:
      return "completed";
  }
};

/** Where a moved thread lives now, or null while it is here. */
export const movedTo = ({ handoff }: Pick<ReportedThread, "handoff">) =>
  handoff?.state === "departed"
    ? { environmentId: handoff.environmentId, threadId: handoff.threadId satisfies ThreadId }
    : null;

/** What a thread is doing, as Dockyard 7 needs to know it. `thread` is null once it is gone. */
export function threadState(
  thread: ReportedThread | null,
  runs: ReadonlyArray<OrchestrationV2Run>,
): ThreadState {
  if (thread === null || thread.deletedAt !== null) return { type: "gone", reason: "deleted" };
  const home = movedTo(thread);
  if (home !== null) return { type: "gone", reason: "moved", movedTo: home };
  if (thread.archivedAt !== null) return { type: "gone", reason: "archived" };
  if (thread.settledOverride === "settled" || thread.settledAt !== null) {
    return { type: "gone", reason: "settled" };
  }
  if (thread.handoff?.state === "departing") return { type: "working" };

  let latest: OrchestrationV2Run | null = null;
  let queuePaused = false;
  for (const run of runs) {
    switch (run.status) {
      case "preparing":
      case "starting":
      case "running":
      case "waiting":
        return thread.pendingRuntimeRequest === null
          ? { type: "working" }
          : { type: "waiting-for-user" };
      case "queued":
        if (run.queueHeld !== true) return { type: "working" };
        queuePaused = true;
        continue;
      case "cancelled":
      case "rolled_back":
        // Work that the user withdrew says nothing, unless Dockyard 7 sent it.
        if (deliveryOf(run) === null) continue;
        break;
      case "completed":
      case "failed":
      case "interrupted":
        break;
    }
    if (latest === null || run.ordinal > latest.ordinal) latest = run;
  }
  if (thread.pendingRuntimeRequest !== null) return { type: "waiting-for-user" };
  if (thread.limitRecovery?.autoResume === true) return { type: "working" };

  const deliveryId = latest === null ? null : deliveryOf(latest);
  const fromWatch =
    latest !== null &&
    (deliveryId?.startsWith(WORKSTREAM_WATCH_PREFIX) === true ||
      latest.userMessageId.startsWith(THREAD_WATCH_MESSAGE_PREFIX));
  return {
    type: "idle",
    lastTurn:
      latest === null
        ? null
        : {
            id: latest.id,
            outcome: outcomeOf(latest.status),
            endedAt: DateTime.formatIso(latest.completedAt ?? latest.requestedAt),
            ...(latest.status === "failed" && thread.lastError ? { error: thread.lastError } : {}),
            ...(deliveryId === null ? {} : { deliveryId }),
            ...(fromWatch ? { fromWatch: true } : {}),
          },
    ...(backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? [])
      ? { backgroundWork: true }
      : {}),
    ...(queuePaused ? { queuePaused: true } : {}),
  };
}

type DescribedThread = Pick<
  OrchestrationV2ThreadShell,
  "title" | "branch" | "pullRequests" | "linkedPullRequest"
>;

/** What Dockyard 7 shows of a thread in its workstreams. */
export const threadAbout = (thread: DescribedThread): Omit<ThreadAbout, "recap"> => ({
  title: thread.title,
  branch: thread.branch,
  pullRequests: visibleThreadPullRequests(threadPullRequestsOf(thread)).map(
    ({ url, repository, number, snapshot }): ReportedPullRequest => ({
      url,
      repository,
      number,
      title: snapshot?.title ?? null,
      state: snapshot?.state ?? null,
      isDraft: snapshot?.isDraft ?? false,
      checks: snapshot?.checksState ?? null,
      review: snapshot?.reviewDecision ?? null,
    }),
  ),
});

type NotificationThread = Pick<
  OrchestrationV2ThreadShell,
  | "archivedAt"
  | "deletedAt"
  | "handoff"
  | "activeRunId"
  | "pendingRuntimeRequest"
  | "blockedOnThreadWait"
  | "pendingBackgroundTasks"
  | "status"
  | "settledAt"
  | "settledOverride"
  | "pullRequests"
  | "linkedPullRequest"
>;

export function deferNotice(thread: NotificationThread, event: DeliveryPolicy["event"]) {
  if (
    thread.archivedAt !== null ||
    thread.deletedAt !== null ||
    thread.handoff?.state === "departed"
  )
    return false;
  if (thread.handoff?.state === "departing") return true;
  if (event === "ci_failure") return thread.pendingRuntimeRequest !== null;
  if (event !== "question" && event !== "intervention") return false;
  return (
    thread.activeRunId !== null ||
    thread.pendingRuntimeRequest !== null ||
    !!thread.blockedOnThreadWait ||
    !!thread.pendingBackgroundTasks?.length ||
    ["preparing", "starting", "running", "waiting", "queued"].includes(thread.status)
  );
}

/** Re-evaluate after the cloud grants dispatch. A question never acts as a reply to a prompt. */
export function deliveryReadiness(thread: NotificationThread, policy: DeliveryPolicy, now: number) {
  if (
    thread.archivedAt !== null ||
    thread.deletedAt !== null ||
    thread.handoff?.state === "departed"
  )
    return "skip";
  if (deferNotice(thread, policy.event)) return "defer";
  const settled = thread.settledOverride === "settled" || thread.settledAt !== null;
  switch (policy.event) {
    case "question":
    case "intervention":
      return "ready";
    case "memory":
    case "agent":
      return !settled && thread.activeRunId === policy.runId ? "ready" : "skip";
    case "ci_failure": {
      if (settled || policy.expiresAt <= now) return "skip";
      const pr = visibleThreadPullRequests(threadPullRequestsOf(thread)).find(
        (item) => item.url.toLowerCase() === policy.pullRequest.url.toLowerCase(),
      );
      // Hotbed verifies the failing attempt and head before granting dispatch. A newer local watch also vetoes it.
      if (
        pr?.snapshot?.state !== "open" ||
        (pr.watch?.headSha &&
          pr.watch.headSha.toLowerCase() !== policy.pullRequest.headSha.toLowerCase())
      )
        return "skip";
      return "ready";
    }
    case "launch":
    case "agent_message":
      return "ready";
  }
}
