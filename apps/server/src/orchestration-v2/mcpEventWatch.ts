import {
  type McpEventWatch,
  type OrchestrationV2AppThread,
  type PersistentThreadIdentity,
  isProviderNativeSubagentThread,
} from "@t3tools/contracts/orchestrationV2";
import { stableStringify } from "@t3tools/shared/relaySigning";

export function acceptsMcpEvents(thread: OrchestrationV2AppThread) {
  return (
    thread.archivedAt === null &&
    thread.deletedAt === null &&
    thread.settledAt === null &&
    thread.settledOverride !== "settled" &&
    thread.handoff?.state !== "departing" &&
    thread.handoff?.state !== "departed" &&
    thread.lineage.relationshipToParent !== "subagent" &&
    !isProviderNativeSubagentThread(thread)
  );
}

export const subscriptionKey = (subscription: McpEventWatch["subscription"]) =>
  "source" in subscription
    ? stableStringify(subscription)
    : stableStringify([subscription.server, subscription.event, subscription.arguments ?? {}]);

export function withEventWatches(
  thread: OrchestrationV2AppThread,
  watches: readonly McpEventWatch[],
) {
  const { mcpEventWatches: _old, ...rest } = thread;
  return watches.length ? { ...rest, mcpEventWatches: watches } : rest;
}

export function withoutPersonalWatches(thread: OrchestrationV2AppThread) {
  const {
    threadWatches: _watches,
    holds: _holds,
    ...rest
  } = withEventWatches(
    thread,
    (thread.mcpEventWatches ?? []).filter((w) => w.owner === "identity"),
  );
  return rest;
}

export function withIdentitySubscriptions(
  thread: OrchestrationV2AppThread,
  identity: PersistentThreadIdentity | null | undefined,
  generation: string,
  since: number,
  inherited = thread.mcpEventWatches,
) {
  const personal = (thread.mcpEventWatches ?? []).filter((watch) => watch.owner === "thread");
  const previous = new Map(
    (inherited ?? [])
      .filter((watch) => watch.owner === "identity")
      .map((watch) => [subscriptionKey(watch.subscription), watch]),
  );
  const definitions = new Map(
    (identity?.eventSubscriptions ?? []).map((spec) => [subscriptionKey(spec), spec]),
  );
  const role = [...definitions].map(
    ([key, subscription], index): McpEventWatch =>
      previous.get(key) ?? {
        id: `${generation}:${index}`,
        owner: "identity",
        subscription,
        since,
        recent: [],
        once: false,
      },
  );
  return withEventWatches(thread, [...personal, ...role]);
}
