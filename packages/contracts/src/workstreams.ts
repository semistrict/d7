import type { ReportedPullRequest, ThreadRecap } from "./dockyardProtocol.ts";

export const WORKSTREAM_SYNC_BATCH = 8;

export interface WorkstreamRevision {
  readonly syncRevision?: number;
}

/** Stable avatar seed for a workstream's coordinator across restarts and takeovers. */
export const workstreamCoordinatorAvatarSeed = (workstreamId: string): string =>
  `workstream-coordinator:${workstreamId}`;

/** The active coordinator thread assigned to keep a workstream's state accurate and moving. */
export interface WorkstreamCoordinator {
  readonly avatarSeed: string;
  readonly threadId: string | null;
  readonly environmentId: string | null;
  readonly ownerUserId: string | null;
  readonly ownerDisplayName: string | null;
  readonly ownerAvatarUrl: string | null;
  readonly assignedAt: number | null;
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
