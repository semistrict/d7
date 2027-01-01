import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";

import type { ProjectionTimelinePageOptions } from "./ProjectionStore.ts";

/** The page `options` ask for, out of a thread's whole visible timeline. */
export const selectTimelinePage = <
  Row extends Pick<OrchestrationV2ProjectedTurnItem, "position" | "sourceItemId"> & {
    readonly item: Pick<OrchestrationV2ProjectedTurnItem["item"], "type">;
  },
>(
  timeline: ReadonlyArray<Row>,
  options: Omit<ProjectionTimelinePageOptions, "attachmentId">,
) => {
  const inView = timeline.filter((row) =>
    options.itemId === undefined
      ? options.view === "activity" ||
        ["user_message", "assistant_message", "proposed_plan"].includes(row.item.type)
      : row.sourceItemId === options.itemId,
  );
  const after = options.afterPosition ?? -1;
  const before = options.beforePosition ?? Number.POSITIVE_INFINITY;
  const matching =
    options.itemId === undefined
      ? inView.filter((row) => row.position > after && row.position < before)
      : inView;
  const page =
    options.beforePosition === undefined
      ? matching.slice(0, options.limit)
      : matching.slice(Math.max(0, matching.length - options.limit));
  const pageStart = page[0]?.position ?? after + 1;
  return {
    page,
    hasMore:
      options.beforePosition === undefined
        ? matching.length > page.length
        : (inView.at(-1)?.position ?? -1) >= before,
    hasEarlier: (inView[0]?.position ?? Number.POSITIVE_INFINITY) < pageStart,
  };
};
