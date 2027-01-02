import { ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestrationV2GetTurnItemResult,
  OrchestrationV2ThreadHistoryPage,
  OrchestrationV2ThreadStreamItem,
} from "@t3tools/contracts/orchestrationV2";
import {
  PEER_LINK_THREAD_HISTORY_ROUTE,
  PEER_LINK_THREAD_ITEM_ROUTE,
  PEER_LINK_THREAD_STREAM_ROUTE,
} from "@t3tools/contracts/peerLink";
import { DEFAULT_CLOUD_PEER_ACCESS } from "@t3tools/contracts/settings";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import { eventStreamResponse } from "../eventStreamResponse.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { subscribeOrchestrationV2Thread } from "../ws.ts";
import { effectiveCloudPeerAccess } from "./cloudPeerAccess.ts";
import { linkedSnapshotHash } from "./linkedSnapshotHash.ts";

/** How soon an open stream ends after its access is switched off here. */
const ACCESS_RECHECK_INTERVAL = Duration.seconds(30);
const NO_STORE = { "cache-control": "no-store" };

// The owner's thread types hold DateTime values; the JSON codec writes them as strings.
const encodeStreamItem = Schema.encodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(OrchestrationV2ThreadStreamItem)),
);
const encodeHistoryPage = Schema.encodeEffect(Schema.toCodecJson(OrchestrationV2ThreadHistoryPage));
const encodeItem = Schema.encodeEffect(Schema.toCodecJson(OrchestrationV2GetTurnItemResult));

const refusal = (status: number, error: string) =>
  HttpServerResponse.jsonUnsafe({ error }, { status, headers: NO_STORE });

/**
 * Admits a peer environment's T3 Connect DPoP session (or legacy MCP peer link bearer), as `/mcp`
 * does: no browser origin, verified session, and inbound peer access enabled.
 */
const admitLink = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (request.headers.origin !== undefined) return refusal(403, "origin_not_allowed");
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const settings = yield* ServerSettings.ServerSettingsService;
  const sessions = yield* Effect.serviceOption(SessionStore.SessionStore);
  const readPeerAccess = settings.getSettings.pipe(
    Effect.map((current) =>
      effectiveCloudPeerAccess(current.cloudPeerAccess, settings.managedPolicy),
    ),
    Effect.orElseSucceed(() =>
      effectiveCloudPeerAccess(DEFAULT_CLOUD_PEER_ACCESS, settings.managedPolicy),
    ),
  );

  let revoked: Effect.Effect<unknown>;
  if (EnvironmentAuth.parseDpopToken(request) !== null) {
    const session = yield* auth.authenticateHttpRequest(request).pipe(Effect.option);
    if (
      session._tag === "None" ||
      session.value.subject !== EnvironmentAuth.CLOUD_CONNECT_SUBJECT ||
      session.value.method !== "dpop-access-token"
    ) {
      return refusal(401, "unauthorized");
    }
    if ((yield* readPeerAccess) === "off") {
      return refusal(403, "linked_environments_off");
    }
    const accessTurnedOff = readPeerAccess.pipe(
      Effect.repeat({
        schedule: Schedule.spaced(ACCESS_RECHECK_INTERVAL),
        until: (access) => access === "off",
      }),
    );
    revoked = Option.isSome(sessions)
      ? Effect.raceFirst(
          sessions.value.awaitInvalidation(session.value.sessionId).pipe(Effect.ignore),
          accessTurnedOff,
        )
      : accessTurnedOff;
  } else {
    const verify = auth.authenticateMcpClient(request).pipe(Effect.option);
    const client = yield* verify;
    if (client._tag === "None") return refusal(401, "unauthorized");
    if (!client.value.peerLink) return refusal(403, "not_a_link_session");
    if ((yield* readPeerAccess) === "off") {
      return refusal(403, "linked_environments_off");
    }
    revoked = verify.pipe(
      Effect.repeat({
        schedule: Schedule.spaced(ACCESS_RECHECK_INTERVAL),
        until: (current) => current._tag === "None",
      }),
    );
  }

  const params = new URLSearchParams(request.url.split("?", 2)[1] ?? "");
  const threadId = params.get("thread");
  if (!threadId) return refusal(400, "invalid_request");
  const threads = yield* ThreadManagement.ThreadManagementService;
  const shell = yield* threads.getThreadShell(ThreadId.make(threadId)).pipe(Effect.option);
  if (shell._tag === "None") return refusal(500, "thread_read_failed");
  if (shell.value === null || shell.value.deletedAt !== null) {
    return refusal(404, "thread_not_found");
  }
  return {
    threadId: shell.value.id,
    params,
    revoked,
  };
});

// The owner's thread subscription with a bounded snapshot: the same items, in the same order.
const streamRoute = HttpRouter.add(
  "GET",
  PEER_LINK_THREAD_STREAM_ROUTE,
  Effect.gen(function* () {
    const admitted = yield* admitLink;
    if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
    const ifSnapshotMatches = admitted.params.get("ifSnapshotMatches");
    const items = yield* subscribeOrchestrationV2Thread({
      threadId: admitted.threadId,
      acceptBoundedSnapshot: true,
      ...(admitted.params.get("compactTurnItems") === "1" ? { acceptCompactTurnItems: true } : {}),
      ...(admitted.params.get("dedupeBodies") === "1" ? { acceptDedupedBodies: true } : {}),
      ...(admitted.params.get("compactIds") === "1" ? { acceptCompactIds: true } : {}),
      ...(admitted.params.get("textDeltas") === "1" ? { acceptTextDeltas: true } : {}),
      ...(admitted.params.get("compactItemBodies") === "1"
        ? { acceptCompactItemBodies: true }
        : {}),
    }).pipe(Effect.option);
    if (items._tag === "None") return refusal(500, "thread_read_failed");
    return eventStreamResponse(
      items.value.pipe(
        // A failed read closes the response; the linking environment reports it and reconnects.
        Stream.catchCause(() => Stream.empty),
        Stream.interruptWhen(admitted.revoked),
      ),
      (item) => {
        if (!ifSnapshotMatches || item.kind !== "snapshot") return encodeStreamItem(item);
        // Compare after the owner's normal projection, compaction and delta seeding.
        return encodeStreamItem(item).pipe(
          Effect.filterOrElse(
            (json) => linkedSnapshotHash(json) !== ifSnapshotMatches,
            () => encodeStreamItem({ kind: "synchronized" }),
          ),
        );
      },
    );
  }),
);

const historyRoute = HttpRouter.add(
  "GET",
  PEER_LINK_THREAD_HISTORY_ROUTE,
  Effect.gen(function* () {
    const admitted = yield* admitLink;
    if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
    const cursor = admitted.params.get("cursor");
    if (!cursor) return refusal(400, "invalid_request");
    const threads = yield* ThreadManagement.ThreadManagementService;
    const compactIds = admitted.params.get("compactIds") === "1";
    const body = yield* threads.getThreadHistoryPage(admitted.threadId, cursor).pipe(
      Effect.map((page) => (compactIds ? { ...page, idTable: true as const } : page)),
      Effect.flatMap(encodeHistoryPage),
      Effect.option,
    );
    if (body._tag === "None") return refusal(500, "thread_read_failed");
    return HttpServerResponse.jsonUnsafe(body.value, { headers: NO_STORE });
  }),
);

const itemRoute = HttpRouter.add(
  "GET",
  PEER_LINK_THREAD_ITEM_ROUTE,
  Effect.gen(function* () {
    const admitted = yield* admitLink;
    if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
    const itemId = admitted.params.get("item");
    if (!itemId) return refusal(400, "invalid_request");
    const threads = yield* ThreadManagement.ThreadManagementService;
    const body = yield* threads
      .getTurnItem({ threadId: admitted.threadId, itemId: TurnItemId.make(itemId) })
      .pipe(Effect.flatMap(encodeItem), Effect.option);
    if (body._tag === "None") return refusal(500, "thread_read_failed");
    return HttpServerResponse.jsonUnsafe(body.value, { headers: NO_STORE });
  }),
);

/** What an environment serves of its threads to the environments linked to it. */
export const layer = Layer.mergeAll(streamRoute, historyRoute, itemRoute);
