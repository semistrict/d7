import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  orchestratorMcpSavedThreadCopy,
  type OrchestratorMcpFailure,
  type OrchestratorMcpThreadReadInput,
  type OrchestratorMcpThreadReadPage,
} from "@t3tools/contracts/orchestratorMcp";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { CallingThread } from "../cloud/dockyardApi.ts";
import * as DockyardTaskClient from "../cloud/DockyardTaskClient.ts";
import { selectTimelinePage } from "../orchestration-v2/timelinePage.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import {
  DEFAULT_THREAD_ITEM_MAX_CHARS,
  DEFAULT_THREAD_READ_LIMIT,
  DEFAULT_THREAD_RUN_LIMIT,
  THREAD_READ_TRUNCATED_NOTE,
  threadReadPageFor,
  threadRun,
  timelineItemsWithinBudget,
} from "./OrchestratorMcpService.ts";

type ReadInput = Omit<OrchestratorMcpThreadReadInput, "environmentId">;

const readPage = (
  scope: McpInvocationContext.McpInvocationScope,
  environmentId: EnvironmentId,
  input: ReadInput,
  { projection, hasMoreHistory }: DockyardTaskClient.SavedThread,
): OrchestratorMcpThreadReadPage => {
  const { thread, runs, messages, visibleTurnItems } = projection;
  // A cursor from a live read can lie past the copy's end. An empty page would read as "no news".
  const afterPosition =
    input.afterPosition !== undefined && input.afterPosition < visibleTurnItems.length
      ? input.afterPosition
      : undefined;
  const newestFirst = input.beforePosition !== undefined || afterPosition === undefined;
  const timeline = selectTimelinePage(visibleTurnItems, {
    ...(afterPosition === undefined ? {} : { afterPosition }),
    ...(newestFirst ? { beforePosition: input.beforePosition ?? Number.POSITIVE_INFINITY } : {}),
    ...(input.itemId === undefined ? {} : { itemId: input.itemId }),
    view: input.view ?? "messages",
    limit: input.limit ?? DEFAULT_THREAD_READ_LIMIT,
  });
  const runLimit =
    input.runLimit ??
    (input.itemId === undefined && afterPosition === undefined && !timeline.hasMore
      ? DEFAULT_THREAD_RUN_LIMIT
      : 0);
  const envelope = {
    thread: {
      threadId: thread.id,
      projectId: thread.projectId,
      title: thread.title,
      link: McpInvocationContext.threadLinkFor(
        { ...scope, environmentId },
        thread.id,
        thread.title,
      ),
      providerInstanceId: thread.modelSelection.instanceId,
      model: thread.modelSelection.model,
      branch: thread.branch,
      worktreePath: thread.worktreePath,
      parentThreadId: thread.lineage.parentThreadId,
      relationshipToParent: thread.lineage.relationshipToParent,
      createdAt: DateTime.formatIso(thread.createdAt),
      updatedAt: DateTime.formatIso(projection.updatedAt),
    },
    recentRuns: runs
      .toSorted((left, right) => right.ordinal - left.ordinal)
      .slice(0, runLimit)
      .map((run) => threadRun(projection, run)),
    nextPosition: null,
    hasMore: timeline.hasMore,
    savedCopy: orchestratorMcpSavedThreadCopy({
      partial: hasMoreHistory === true,
      asOf: DateTime.formatIso(projection.updatedAt),
    }),
  } satisfies Omit<OrchestratorMcpThreadReadPage, "items">;
  const messagesByThreadId = new Map(
    timeline.page.map((row) => [row.sourceThreadId, messages] as const),
  );
  const { items, start } = timelineItemsWithinBudget(
    { ...envelope, earlierPosition: 0, note: THREAD_READ_TRUNCATED_NOTE },
    timeline.page.map((row) => ({
      row,
      maxChars: input.maxCharsPerItem ?? DEFAULT_THREAD_ITEM_MAX_CHARS,
      messagesByThreadId,
      pastedTextSources: "",
      ...(input.itemId === undefined ? {} : { textOffset: input.textOffset ?? 0 }),
    })),
    newestFirst,
    (read) => threadReadPageFor(scope, input, read),
  );
  const first = items[0];
  return {
    ...envelope,
    items,
    nextPosition: items.at(-1)?.position ?? null,
    hasMore: timeline.hasMore || (!newestFirst && items.length < timeline.page.length),
    ...(first !== undefined && (timeline.hasEarlier || start > 0)
      ? { earlierPosition: first.position }
      : {}),
    ...(items.some((item) => item.textTruncated) ? { note: THREAD_READ_TRUNCATED_NOTE } : {}),
  };
};

/**
 * `t3_thread_read` from the copy Dockyard 7 keeps, for a thread whose machine could not be reached.
 * Fails as that attempt did when there is no copy this account may read.
 */
export const readSavedThread = Effect.fn("savedThreadRead.readSavedThread")(function* (
  input: ReadInput,
  environmentId: EnvironmentId,
  unreachable: OrchestratorMcpFailure,
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const client = yield* Effect.serviceOption(DockyardTaskClient.DockyardTaskClient);
  if (Option.isNone(client)) return yield* unreachable;
  const saved = yield* client.value.getSavedThread(input.threadId, environmentId).pipe(
    Effect.provideService(CallingThread, scope.thread?.threadId),
    Effect.orElseSucceed(() => null),
  );
  return saved === null ? yield* unreachable : readPage(scope, environmentId, input, saved);
});
