import * as Schema from "effect/Schema";

import { AuthMcpClientAccess } from "./auth.ts";
import { EnvironmentId, ThreadId, TrimmedNonEmptyString, TurnItemId } from "./baseSchemas.ts";

/**
 * Another environment signed into the same Dockyard 7 account, discovered and reached
 * automatically through D7 Cloud. Each target machine controls its own inbound access
 * ceiling in Settings (`cloudPeerAccess`).
 */
export const PeerLink = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  /** Empty for D7 Cloud links, which route through D7 Cloud rather than direct URLs. */
  urls: Schema.Array(TrimmedNonEmptyString),
  access: AuthMcpClientAccess,
  linkedAt: Schema.DateTimeUtc,
  expiresAt: Schema.DateTimeUtc,
  lastReachedAt: Schema.NullOr(Schema.DateTimeUtc),
  lastError: Schema.NullOr(Schema.String),
});
export type PeerLink = typeof PeerLink.Type;

/** Whether a peer environment can be reached through D7 Cloud right now. */
export const PeerLinkStatus = Schema.Literals(["reachable", "unreachable", "expired"]);
export type PeerLinkStatus = typeof PeerLinkStatus.Type;

export const PeerLinkSummary = Schema.Struct({
  ...PeerLink.fields,
  status: PeerLinkStatus,
});
export type PeerLinkSummary = typeof PeerLinkSummary.Type;

/**
 * A peer environment's name only, for a client that may read threads here but not manage access:
 * enough to name and open a linked environment's threads without its access or health.
 */
export const PeerLinkName = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
});
export type PeerLinkName = typeof PeerLinkName.Type;

/** Why reaching or calling another D7 environment failed, in words a user can act on. */
export class PeerLinkError extends Schema.TaggedError<PeerLinkError>()("PeerLinkError", {
  reason: Schema.Literals([
    "unreachable",
    "not_a_t3_environment",
    "incompatible",
    "self",
    "pairing_rejected",
    "expired",
    "unknown_link",
    "storage",
    "disabled",
  ]),
  message: Schema.String,
  /** Legacy field preserved for schema compatibility. */
  answeredAs: Schema.optionalKey(Schema.String),
  cause: Schema.optionalKey(Schema.Defect()),
}) {}

/**
 * Where an environment serves one of its threads to another environment on the same D7 Cloud
 * account, routed through D7 Cloud's peer proxy. The stream carries the same items the owner's
 * thread subscription does; history pages and item detail are the owner's too.
 */
const PEER_LINK_THREAD_ROUTE_PREFIX = "/api/links/thread";
export const PEER_LINK_THREAD_STREAM_ROUTE = `${PEER_LINK_THREAD_ROUTE_PREFIX}/stream`;
export const PEER_LINK_THREAD_HISTORY_ROUTE = `${PEER_LINK_THREAD_ROUTE_PREFIX}/history`;
export const PEER_LINK_THREAD_ITEM_ROUTE = `${PEER_LINK_THREAD_ROUTE_PREFIX}/item`;

/** A thread on a linked environment, as a client of this environment names it. */
export const PeerLinkThreadInput = Schema.Struct({
  /** The linked environment the thread lives in. */
  environmentId: EnvironmentId,
  threadId: ThreadId,
});
export type PeerLinkThreadInput = typeof PeerLinkThreadInput.Type;

export const PeerLinkSubscribeThreadInput = Schema.Struct({
  ...PeerLinkThreadInput.fields,
  /** Omit for legacy clients, send null for a first read or the hash of a retained snapshot. */
  ifSnapshotMatches: Schema.optionalKey(
    Schema.NullOr(Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/))),
  ),
  /** Opt in to compact snapshots where local turn items appear once in `visibleTurnItems`. */
  acceptCompactTurnItems: Schema.optional(Schema.Boolean),
  /** Opt in to body deduplication within the initial bounded snapshot. */
  acceptDedupedBodies: Schema.optional(Schema.Boolean),
  /** Opt in to incremental `text-delta` items instead of the full text on each streaming tick. */
  acceptTextDeltas: Schema.optional(Schema.Boolean),
  /** Opt in to preview-only settled reasoning, subagent, and checkpoint bodies. */
  acceptCompactItemBodies: Schema.optional(Schema.Boolean),
});
export type PeerLinkSubscribeThreadInput = typeof PeerLinkSubscribeThreadInput.Type;

export const PeerLinkThreadHistoryInput = Schema.Struct({
  ...PeerLinkThreadInput.fields,
  /** The `historyCursor` of the snapshot or of the page before. */
  cursor: TrimmedNonEmptyString,
});
export type PeerLinkThreadHistoryInput = typeof PeerLinkThreadHistoryInput.Type;

export const PeerLinkThreadItemInput = Schema.Struct({
  ...PeerLinkThreadInput.fields,
  itemId: TurnItemId,
  /** Unused by the server; a client keys its cache on it, as for its own threads' items. */
  revision: Schema.optional(Schema.String),
});
export type PeerLinkThreadItemInput = typeof PeerLinkThreadItemInput.Type;

/** Why a linked environment's thread could not be read, with the reason in words. */
export class PeerLinkThreadReadError extends Schema.TaggedError<PeerLinkThreadReadError>()(
  "PeerLinkThreadReadError",
  {
    reason: Schema.Literals([
      /** Linked environments is off here. */
      "disabled",
      "unknown_link",
      "expired",
      /** The target environment turned off peer access or refused the read. */
      "rejected",
      "unreachable",
      "thread_not_found",
      /** The target environment runs a version that does not serve its threads to a peer. */
      "incompatible",
    ]),
    /** What this environment calls the linked one, when it is known. */
    label: Schema.NullOr(Schema.String),
    message: Schema.String,
    /** The failure underneath, when the read got as far as the link or the linked environment. */
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {}

/**
 * Moving a thread to another environment failed or was refused. The message
 * says why and what to do; the move itself, when one started, records it too.
 */
export class ThreadHandoffError extends Schema.TaggedError<ThreadHandoffError>()(
  "ThreadHandoffError",
  {
    reason: Schema.Literals(["not_found", "refused", "failed", "project_required"]),
    message: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {}
