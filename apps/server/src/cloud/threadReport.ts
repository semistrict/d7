import { MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  Delivery,
  ReportedPullRequest,
  ThreadAbout,
  ThreadState,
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
