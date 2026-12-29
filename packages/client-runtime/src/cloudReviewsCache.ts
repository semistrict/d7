import type {
  CloudFindingDecision,
  CloudFindingQuickAction,
  CloudReview,
} from "@t3tools/contracts/cloudReviews";
import { createIndexedDbQueryCache, type QueryCacheAdapter } from "@lunora/client";

const LIST_KEY = "list";
const VERSION = "1";

export function cloudReviewsStorage(userId: string): QueryCacheAdapter | undefined {
  try {
    if (typeof indexedDB === "undefined") return undefined;
    return createIndexedDbQueryCache({ databaseName: "d7:reviews:" + userId });
  } catch {
    return undefined;
  }
}

function isCloudReview(value: unknown): value is CloudReview {
  return (
    typeof value === "object" &&
    value !== null &&
    "id" in value &&
    typeof value.id === "string" &&
    "number" in value &&
    typeof value.number === "number" &&
    "title" in value &&
    typeof value.title === "string" &&
    "findings" in value &&
    Array.isArray(value.findings)
  );
}

function sortReviews(reviews: ReadonlyArray<CloudReview>): ReadonlyArray<CloudReview> {
  return [...reviews].sort(
    (a, b) =>
      (b.requestedAt ?? 0) - (a.requestedAt ?? 0) ||
      b.number - a.number ||
      a.id.localeCompare(b.id),
  );
}

function upsertReview(
  list: ReadonlyArray<CloudReview>,
  incoming: CloudReview,
): ReadonlyArray<CloudReview> {
  const index = list.findIndex((entry) => entry.id === incoming.id);
  if (index < 0) {
    return sortReviews([incoming, ...list]);
  }
  const existing = list[index]!;
  if (
    existing.syncRevision !== undefined &&
    incoming.syncRevision !== undefined &&
    incoming.syncRevision < existing.syncRevision
  ) {
    return list;
  }
  return sortReviews(list.with(index, incoming));
}

type OptimisticReviewOp =
  | {
      readonly kind: "triage";
      readonly reviewId: string;
      readonly findingIds: ReadonlyArray<number>;
      readonly decision?: CloudFindingDecision | undefined;
      readonly quickAction?: CloudFindingQuickAction | undefined;
      readonly at: number;
    }
  | {
      readonly kind: "lifecycle";
      readonly reviewId: string;
      readonly action: "close" | "reopen" | "cancel";
      readonly at: number;
    };

export interface OptimisticReviewHandle<TConfirm = CloudReview> {
  readonly opId: string;
  readonly commit: (confirmed?: TConfirm | null) => void;
  readonly rollback: () => void;
}

export interface CloudReviewsCacheOptions {
  readonly userId: string | null;
  readonly orgId: string | null;
  readonly notify: () => void;
  readonly storage?: QueryCacheAdapter | undefined;
  readonly now?: () => number;
}

export class CloudReviewsCache {
  list: ReadonlyArray<CloudReview> = [];
  hydrated = false;
  readonly restored: Promise<void>;
  private base: ReadonlyArray<CloudReview> = [];
  private readonly optimistic = new Map<string, OptimisticReviewOp>();
  private opCounter = 0;
  private readonly options: CloudReviewsCacheOptions;
  private readonly now: () => number;
  private readonly identity: string;
  private closed = false;

  constructor(options: CloudReviewsCacheOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
    this.identity = JSON.stringify([options.userId, options.orgId]);
    this.restored = this.restore().catch(() => {});
  }

  close(): void {
    this.closed = true;
    this.optimistic.clear();
  }

  clearPersisted(): void {
    this.base = [];
    this.optimistic.clear();
    this.list = [];
    this.hydrated = false;
    void this.options.storage?.remove(this.key(LIST_KEY)).catch(() => {});
    this.options.notify();
  }

  get hasPendingOptimisticMutations(): boolean {
    return this.optimistic.size > 0;
  }

  get maxSyncRevision(): number {
    let max = 0;
    for (const review of this.base) {
      if (review.syncRevision !== undefined && review.syncRevision > max) {
        max = review.syncRevision;
      }
    }
    return max;
  }

  private key(name: string): string {
    return JSON.stringify([this.options.orgId, name]);
  }

  private async restore(): Promise<void> {
    if (!this.options.storage) return;
    const initialBase = this.base;
    const rows = await this.options.storage.load();
    if (this.closed) return;
    const saved = rows.find(
      (row) =>
        row.version === VERSION && row.identity === this.identity && row.key === this.key(LIST_KEY),
    )?.value;
    if (this.base === initialBase && Array.isArray(saved) && saved.every(isCloudReview)) {
      this.base = sortReviews(saved);
      this.recompute();
      this.options.notify();
    }
  }

  private persistBase(): void {
    if (!this.options.storage || this.closed) return;
    void this.options.storage
      .put(this.key(LIST_KEY), {
        identity: this.identity,
        version: VERSION,
        ts: this.now(),
        value: this.base,
      })
      .catch(() => {});
  }

  private recompute(): void {
    if (this.optimistic.size === 0) {
      this.list = this.base;
      return;
    }
    let next = this.base.slice();
    for (const op of this.optimistic.values()) {
      switch (op.kind) {
        case "triage": {
          const targetIds = new Set(op.findingIds);
          next = next.map((entry) => {
            if (entry.id !== op.reviewId) return entry;
            const findings = entry.findings.map((finding) => {
              if (!targetIds.has(finding.id)) return finding;
              const nextDecision =
                op.decision ??
                (op.quickAction === "wont_fix" ? ("wont_fix" as const) : finding.decision);
              return {
                ...finding,
                decision: nextDecision,
                ...(op.quickAction !== undefined ? { quickAction: op.quickAction } : {}),
                quickAt: op.at,
              };
            });
            return { ...entry, findings, updatedAt: op.at };
          });
          break;
        }
        case "lifecycle": {
          next = next.map((entry) => {
            if (entry.id !== op.reviewId) return entry;
            const nextState =
              op.action === "close"
                ? ("closed" as const)
                : op.action === "cancel"
                  ? ("cancelled" as const)
                  : ("done" as const);
            const { closedAt: existingClosedAt, ...rest } = entry;
            return {
              ...rest,
              state: nextState,
              ...(op.action === "close"
                ? { closedAt: op.at }
                : op.action === "reopen"
                  ? {}
                  : existingClosedAt !== undefined
                    ? { closedAt: existingClosedAt }
                    : {}),
              updatedAt: op.at,
            };
          });
          break;
        }
      }
    }
    this.list = sortReviews(next);
  }

  snapshot(reviews: ReadonlyArray<CloudReview>): void {
    if (this.closed) return;
    if (reviews.some((review) => review.orgId && review.orgId !== this.options.orgId)) return;
    this.base = sortReviews(reviews);
    this.hydrated = true;
    this.persistBase();
    this.recompute();
    this.options.notify();
  }

  applyDelta(reviews: ReadonlyArray<CloudReview>): void {
    if (this.closed || reviews.length === 0) return;
    let next = this.base;
    for (const review of reviews) {
      if (review.orgId && review.orgId !== this.options.orgId) continue;
      next = upsertReview(next, review);
    }
    this.base = next;
    this.hydrated = true;
    this.persistBase();
    this.recompute();
    this.options.notify();
  }

  upsert(review: CloudReview): void {
    if (this.closed) return;
    if (review.orgId && review.orgId !== this.options.orgId) return;
    this.base = upsertReview(this.base, review);
    this.hydrated = true;
    this.persistBase();
    this.recompute();
    this.options.notify();
  }

  remove(reviewId: string): void {
    if (this.closed) return;
    const next = this.base.filter((entry) => entry.id !== reviewId);
    if (next.length === this.base.length && this.optimistic.size === 0) return;
    this.base = next;
    this.persistBase();
    this.recompute();
    this.options.notify();
  }

  private nextOpId(): string {
    this.opCounter += 1;
    return `rop_${this.opCounter}`;
  }

  beginOptimisticTriage(
    reviewId: string,
    findingIds: ReadonlyArray<number>,
    patch: {
      readonly decision?: CloudFindingDecision | undefined;
      readonly quickAction?: CloudFindingQuickAction | undefined;
    },
  ): OptimisticReviewHandle<CloudReview> {
    const opId = this.nextOpId();
    this.optimistic.set(opId, {
      kind: "triage",
      reviewId,
      findingIds,
      decision: patch.decision,
      quickAction: patch.quickAction,
      at: this.now(),
    });
    this.recompute();
    this.options.notify();
    return {
      opId,
      commit: (confirmed) => {
        if (this.closed) return;
        this.optimistic.delete(opId);
        if (confirmed && (!confirmed.orgId || confirmed.orgId === this.options.orgId)) {
          this.base = upsertReview(this.base, confirmed);
          this.persistBase();
        }
        this.recompute();
        this.options.notify();
      },
      rollback: () => {
        if (this.closed || !this.optimistic.delete(opId)) return;
        this.recompute();
        this.options.notify();
      },
    };
  }

  beginOptimisticLifecycle(
    reviewId: string,
    action: "close" | "reopen" | "cancel",
  ): OptimisticReviewHandle<CloudReview> {
    const opId = this.nextOpId();
    this.optimistic.set(opId, {
      kind: "lifecycle",
      reviewId,
      action,
      at: this.now(),
    });
    this.recompute();
    this.options.notify();
    return {
      opId,
      commit: (confirmed) => {
        if (this.closed) return;
        this.optimistic.delete(opId);
        if (confirmed && (!confirmed.orgId || confirmed.orgId === this.options.orgId)) {
          this.base = upsertReview(this.base, confirmed);
          this.persistBase();
        }
        this.recompute();
        this.options.notify();
      },
      rollback: () => {
        if (this.closed || !this.optimistic.delete(opId)) return;
        this.recompute();
        this.options.notify();
      },
    };
  }
}
