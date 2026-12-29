import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  CloudReview,
  CloudReviewDetailResult,
  CloudReviewsResult,
} from "@t3tools/contracts/cloudReviews";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { use, useEffect, useState, useSyncExternalStore } from "react";

import { HiddenThreadContext } from "../components/chat/backgroundThread";
import { onCloudReviewUpserted } from "../components/cloud/multiplayer/multiplayerLiveStore";
import { isPageInView, subscribePageInView } from "../lib/documentActivity";
import { useOwnerWindow } from "../lib/ownerWindow";
import { environmentPresentations } from "../state/presentation";
import { serverEnvironment } from "../state/server";

const EMPTY_REVIEWS: ReadonlyArray<CloudReview> = [];

const IDLE_CLOUD_REVIEWS_ATOM = Atom.make(AsyncResult.initial<CloudReviewsResult, never>()).pipe(
  Atom.withLabel("cloud-reviews:idle"),
);

const IDLE_CLOUD_REVIEW_DETAIL_ATOM = Atom.make(
  AsyncResult.initial<CloudReviewDetailResult, never>(),
).pipe(Atom.withLabel("cloud-review-detail:idle"));

function useRetainedScopedReviews(
  scopeKey: string,
  supportsCloudReviews: boolean,
  liveReviews: ReadonlyArray<CloudReview> | null,
): ReadonlyArray<CloudReview> {
  // Retain the last reviews for the active scope while polling pauses (tab hidden / brief
  // reconnect) so expanded review cards and unsent finding feedback stay mounted.
  const [cached, setCached] = useState<{
    readonly key: string;
    readonly reviews: ReadonlyArray<CloudReview>;
  }>({ key: scopeKey, reviews: EMPTY_REVIEWS });

  if (liveReviews !== null && (cached.key !== scopeKey || cached.reviews !== liveReviews)) {
    setCached({ key: scopeKey, reviews: liveReviews });
  } else if (!supportsCloudReviews && (cached.key !== scopeKey || cached.reviews.length > 0)) {
    setCached({ key: scopeKey, reviews: EMPTY_REVIEWS });
  }

  if (!supportsCloudReviews) return EMPTY_REVIEWS;
  if (liveReviews !== null) return liveReviews;
  return cached.key === scopeKey ? cached.reviews : EMPTY_REVIEWS;
}

export function useSupportsCloudReviews(environmentId: EnvironmentId): boolean {
  return useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities.cloudReviews === true,
  );
}

/**
 * Shared thread-scoped D7 cloud reviews query. Uses one query key (`threadId` only) across
 * the chat timeline and the details sidebar so both surfaces share one cache and refresh on
 * live cloud review events.
 */
export function useThreadCloudReviews(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  options?: { readonly enabled?: boolean },
) {
  const supportsCloudReviews = useSupportsCloudReviews(environmentId);
  const hiddenThread = use(HiddenThreadContext);
  const view = useOwnerWindow();
  const inView = useSyncExternalStore(
    (listener) => subscribePageInView(listener, view),
    () => isPageInView(view),
  );
  const presentationAtom = environmentPresentations.presentationAtom(environmentId);
  const connected = useAtomValue(
    presentationAtom,
    (presentation) => presentation?.connection.phase === "connected",
  );
  const enabled =
    (options?.enabled ?? true) && supportsCloudReviews && connected && !hiddenThread && inView;
  const queryAtom = serverEnvironment.cloudThreadReviews({
    environmentId,
    input: { threadId },
  });
  const activeAtom = enabled ? queryAtom : IDLE_CLOUD_REVIEWS_ATOM;
  const result = useAtomValue(activeAtom);
  const refresh = useAtomRefresh(activeAtom);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to external multiplayer WebSocket review.upserted events to refresh query atom
  useEffect(() => {
    if (!enabled) return;
    return onCloudReviewUpserted((review) => {
      const matches =
        review.requestedThreadId === threadId ||
        review.implementerThreadId === threadId ||
        review.reviewers.some((r) => r.t3codeThreadId === threadId);
      if (matches) refresh();
    });
  }, [enabled, refresh, threadId]);
  const data = Option.getOrNull(AsyncResult.value(result));
  const reviews = useRetainedScopedReviews(
    `thread:${environmentId}:${threadId}`,
    supportsCloudReviews,
    enabled && data !== null ? data.reviews : null,
  );
  return {
    supportsCloudReviews,
    reviews,
    failed: enabled && result._tag === "Failure",
    refresh,
  };
}

export function usePullRequestCloudReviews(
  environmentId: EnvironmentId,
  repo: string | null,
  branch: string | null,
) {
  const supportsCloudReviews = useSupportsCloudReviews(environmentId);
  const view = useOwnerWindow();
  const inView = useSyncExternalStore(
    (listener) => subscribePageInView(listener, view),
    () => isPageInView(view),
  );
  const presentationAtom = environmentPresentations.presentationAtom(environmentId);
  const connected = useAtomValue(
    presentationAtom,
    (presentation) => presentation?.connection.phase === "connected",
  );
  const cleanRepo = repo?.trim() || null;
  const cleanBranch = branch?.trim() || null;
  const enabled =
    supportsCloudReviews && connected && inView && cleanRepo !== null && cleanBranch !== null;
  const queryAtom =
    cleanRepo !== null && cleanBranch !== null
      ? serverEnvironment.cloudPullRequestReviews({
          environmentId,
          input: { repo: cleanRepo, branch: cleanBranch },
        })
      : IDLE_CLOUD_REVIEWS_ATOM;
  const activeAtom = enabled ? queryAtom : IDLE_CLOUD_REVIEWS_ATOM;
  const result = useAtomValue(activeAtom);
  const refresh = useAtomRefresh(activeAtom);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to external multiplayer WebSocket review.upserted events to refresh query atom
  useEffect(() => {
    if (!enabled || !cleanBranch) return;
    return onCloudReviewUpserted((review) => {
      if (review.branch?.trim() === cleanBranch) refresh();
    });
  }, [cleanBranch, enabled, refresh]);
  const data = Option.getOrNull(AsyncResult.value(result));
  const reviews = useRetainedScopedReviews(
    `pr:${environmentId}:${cleanRepo ?? ""}:${cleanBranch ?? ""}`,
    supportsCloudReviews && cleanRepo !== null && cleanBranch !== null,
    enabled && data !== null ? data.reviews : null,
  );
  return {
    supportsCloudReviews,
    reviews,
    failed: enabled && result._tag === "Failure",
    refresh,
  };
}

export function useCloudReviewDetail(
  environmentId: EnvironmentId,
  reviewId: string | null,
  open: boolean,
  orgId?: string,
) {
  const supportsCloudReviews = useSupportsCloudReviews(environmentId);
  const presentationAtom = environmentPresentations.presentationAtom(environmentId);
  const connected = useAtomValue(
    presentationAtom,
    (presentation) => presentation?.connection.phase === "connected",
  );
  const enabled = open && supportsCloudReviews && connected && reviewId !== null;
  const queryAtom =
    reviewId !== null
      ? serverEnvironment.cloudReviewDetail({
          environmentId,
          input: { reviewId, ...(orgId ? { orgId } : {}) },
        })
      : IDLE_CLOUD_REVIEW_DETAIL_ATOM;
  const activeAtom = enabled ? queryAtom : IDLE_CLOUD_REVIEW_DETAIL_ATOM;
  const result = useAtomValue(activeAtom);
  const refresh = useAtomRefresh(activeAtom);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to external multiplayer WebSocket review.upserted events to refresh query atom
  useEffect(() => {
    if (!enabled || !reviewId) return;
    return onCloudReviewUpserted((review) => {
      if (review.id === reviewId || String(review.number) === reviewId) {
        refresh();
      }
    });
  }, [enabled, refresh, reviewId]);
  const data = Option.getOrNull(AsyncResult.value(result));
  return {
    detail: data?.review ?? null,
    loading: enabled && result._tag === "Initial",
    failed: enabled && result._tag === "Failure",
    refresh,
  };
}
