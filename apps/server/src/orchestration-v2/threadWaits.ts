import {
  type OrchestrationV2AppThread,
  isProviderNativeSubagentThread,
} from "@t3tools/contracts/orchestrationV2";

/** Whether a thread can no longer be woken by news from other threads. A subagent reports to its parent instead. */
export const hasEndedThreadWaits = (
  thread: Pick<
    OrchestrationV2AppThread,
    "archivedAt" | "settledOverride" | "settledAt" | "handoff" | "lineage" | "creationSource"
  >,
): boolean =>
  thread.archivedAt !== null ||
  thread.settledOverride === "settled" ||
  thread.settledAt !== null ||
  thread.handoff?.state === "departed" ||
  thread.lineage.relationshipToParent === "subagent" ||
  isProviderNativeSubagentThread(thread);
