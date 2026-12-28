import type { ReportedPullRequest, ThreadRecap } from "./dockyardProtocol.ts";

export const WORKSTREAM_SYNC_BATCH = 8;
/** Sliding debounce window for coalescing workstream events before steering a coordinator or thread. */
export const WORKSTREAM_EVENT_DEBOUNCE_MS = 15_000;
/** Hard upper bound from the first un-flushed event so continuous bursts never starve delivery. */
export const WORKSTREAM_EVENT_MAX_WAIT_MS = 60_000;
/** Grace period after a coordinator's machine disconnects before its lease is released for takeover. */
export const WORKSTREAM_COORDINATOR_OFFLINE_GRACE_MS = 5 * 60 * 1000;

export type WorkstreamEventType =
  | "workstream.created"
  | "workstream.updated"
  | "workstream.participants_updated"
  | "workstream.merged"
  | "workstream.coordinator_assigned"
  | "workstream.coordinator_cleared"
  | "workstream.coordinator_lease_released"
  | "workstream.coordinator_checkpoint_updated"
  | "task.created"
  | "task.updated"
  | "task.claimed"
  | "task.released"
  | "task.completed"
  | "task.ready"
  | "task.snoozed"
  | "task.paused"
  | "task.resumed"
  | "task.deleted"
  | "check.created"
  | "check.updated"
  | "check.deleted"
  | "note.created"
  | "note.updated"
  | "note.deleted"
  | "thread.linked"
  | "thread.unlinked"
  | "thread.status_changed"
  | "thread.recap_updated"
  | "pr.opened"
  | "pr.state_changed"
  | "pr.checks_changed"
  | "pr.review_changed"
  | "pr.updated";

export type WorkstreamEventPayloadPrimitive = string | number | boolean | null | undefined;
export type WorkstreamEventPayloadValue =
  | WorkstreamEventPayloadPrimitive
  | ReadonlyArray<WorkstreamEventPayloadPrimitive>
  | {
      readonly [key: string]:
        | WorkstreamEventPayloadPrimitive
        | ReadonlyArray<WorkstreamEventPayloadPrimitive>;
    };

export type WorkstreamEventPayload = { readonly [key: string]: WorkstreamEventPayloadValue };

export interface WorkstreamEventRecord {
  readonly id: string;
  readonly workstreamId: string;
  readonly seq: number;
  readonly type: WorkstreamEventType;
  readonly summary: string;
  readonly actorUserId: string | null;
  readonly actorDisplayName: string | null;
  readonly sourceThreadId: string | null;
  readonly itemId: string | null;
  readonly threadId: string | null;
  readonly prUrl: string | null;
  readonly payload: WorkstreamEventPayload | null;
  readonly createdAt: number;
}

export interface WorkstreamRevision {
  readonly syncRevision?: number;
}

/** Stable avatar seed for a workstream's coordinator across restarts and takeovers. */
export const workstreamCoordinatorAvatarSeed = (workstreamId: string): string =>
  `workstream-coordinator:${workstreamId}`;

export type WorkstreamCoordinatorLeaseState = "active" | "offline_grace" | "released";

/** Structured running-state checkpoint persisted by a coordinator for seamless takeover. */
export interface WorkstreamCoordinatorCheckpoint {
  readonly summary: string;
  readonly currentFocus: string | null;
  readonly nextSteps: ReadonlyArray<string>;
  readonly openQuestions: ReadonlyArray<string>;
  readonly updatedAt: number;
  readonly updatedByThreadId: string | null;
}

export interface WorkstreamCoordinatorHandoffMessage {
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly createdAt: string | null;
}

/** Hybrid handoff snapshot delivered to a newly started or taking-over coordinator. */
export interface WorkstreamCoordinatorHandoff {
  readonly previousThreadId: string | null;
  readonly previousOwnerDisplayName: string | null;
  readonly previousStatus: WorkstreamThreadStatus | null;
  readonly disconnectedMidTurn: boolean;
  readonly checkpoint: WorkstreamCoordinatorCheckpoint | null;
  readonly recap: ThreadRecap | null;
  readonly recentMessages: ReadonlyArray<WorkstreamCoordinatorHandoffMessage>;
  readonly unreadEvents: ReadonlyArray<WorkstreamEventRecord>;
  readonly lastAckedEventSeq: number;
  readonly latestEventSeq: number;
}

/** The active (or recently released) coordinator persistent agent lease for a workstream. */
export interface WorkstreamCoordinator {
  readonly avatarSeed: string;
  readonly threadId: string | null;
  readonly environmentId: string | null;
  readonly ownerUserId: string | null;
  readonly ownerDisplayName: string | null;
  readonly ownerAvatarUrl: string | null;
  readonly assignedAt: number | null;
  readonly leaseState?: WorkstreamCoordinatorLeaseState;
  readonly leaseGeneration?: number;
  readonly offlineSince?: number | null;
  readonly leaseExpiresAt?: number | null;
  readonly lastAckedEventSeq?: number;
  readonly unreadEventCount?: number;
  readonly previousOwnerDisplayName?: string | null;
  readonly checkpoint?: WorkstreamCoordinatorCheckpoint | null;
}

/** What a thread in a workstream is doing. The last four are threads nobody works in anymore. */
export type WorkstreamThreadStatus =
  | "working"
  | "needs-user"
  | "idle"
  | "failed"
  | "settled"
  | "archived"
  | "moved"
  | "deleted";

/** The latest news a machine sent of a thread, shown only to people who may open the thread. */
export interface WorkstreamThreadReport {
  readonly status: WorkstreamThreadStatus;
  /** When its last turn ended, for a thread at rest after one. */
  readonly finishedAt: number | null;
  readonly pullRequests: ReadonlyArray<ReportedPullRequest>;
  readonly recap: ThreadRecap | null;
}
