import {
  OrchestrationV2ThreadProjectionJson,
  OrchestrationV2ThreadShellJson,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { WORKSTREAM_WATCH_PREFIX } from "@t3tools/contracts/dockyardProtocol";
import type { WorkstreamThreadStatus } from "@t3tools/contracts/workstreams";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import { threadAbout } from "../../../server/src/cloud/threadReport.ts";
import type { DoWsRpcThreadLifecycleEvent } from "../../../server/src/cloudflare/doWsRpc.ts";
import * as ProjectionStore from "../../../server/src/orchestration-v2/ProjectionStore.ts";
import {
  shellFactsOf,
  snapshotFactsOf,
  threadFactsOf,
  type UploadedShellThread,
  type UploadedThread,
} from "./threadFacts.ts";
import type { WorkstreamThreadNews } from "./WorkstreamThreads.ts";

const FACT_RECORDS = ["runs", "messages", "plans", "turnItems", "checkpoints"] as const;

const encodeShell = Schema.encodeSync(Schema.toCodecJson(OrchestrationV2ThreadShellJson));
const encodeRecords = Schema.encodeSync(
  Schema.toCodecJson(OrchestrationV2ThreadProjectionJson.mapFields(Struct.pick(FACT_RECORDS))),
);

const WORKING = new Set(["queued", "preparing", "starting", "running", "waiting"]);
const CLOSED = new Set<WorkstreamThreadStatus>(["settled", "archived", "deleted"]);

function statusOf(thread: OrchestrationV2ThreadShell | null): WorkstreamThreadStatus {
  if (thread === null || thread.deletedAt !== null) return "deleted";
  if (thread.archivedAt !== null) return "archived";
  if (thread.settledAt !== null) return "settled";
  if (WORKING.has(thread.status)) return "working";
  return thread.status === "failed" ? "failed" : "idle";
}

/** What a cloud thread is doing, with the event that changed it if there was one. */
export function cloudThreadNews(
  thread: OrchestrationV2ThreadShell | null,
  change?: DoWsRpcThreadLifecycleEvent | "merged",
): WorkstreamThreadNews {
  const event = change === "merged" ? undefined : change;
  const current = event?.status ?? statusOf(thread);
  // A question can stay open after the turn that asked it.
  const status = thread?.pendingRuntimeRequest && !CLOSED.has(current) ? "needs-user" : current;
  return {
    status,
    ...(change === "merged" && { mergedPullRequest: true }),
    ...(event?.deliveryId?.startsWith(WORKSTREAM_WATCH_PREFIX) ? { fromWatch: true } : {}),
    finishedAt:
      status === "idle"
        ? (event?.finishedAt ?? thread?.latestRunCompletedAt?.epochMilliseconds ?? null)
        : null,
    ...(thread === null ? {} : { about: threadAbout(thread) }),
  };
}

/** A cloud machine has no uploads to read these from, so they come from its own store. */
export const readCloudThreadFacts = Effect.fn("cloudThreadReports.readFacts")(function* (
  thread: OrchestrationV2ThreadShell,
) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const records = yield* store.getThreadRecords(thread.id, FACT_RECORDS, {
    messageRoles: ["user", "assistant"],
    turnItemTypes: ["user_input_request", "approval_request"],
  });
  return threadFactsOf(
    shellFactsOf(encodeShell(thread) as UploadedShellThread),
    snapshotFactsOf({ projection: encodeRecords(records) } as UploadedThread),
  );
});
