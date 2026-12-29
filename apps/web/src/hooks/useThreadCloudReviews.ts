import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import {
  cloudReviewMatchesPullRequest,
  cloudReviewMatchesThread,
  mergeCloudReviews,
} from "@t3tools/client-runtime/cloud-reviews";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import type {
  CloudReview,
  CloudReviewDetail,
  CloudReviewDetailResult,
  CloudReviewsResult,
} from "@t3tools/contracts/cloudReviews";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { use, useEffect, useState, useSyncExternalStore } from "react";

import { HiddenThreadContext } from "../components/chat/backgroundThread";
import { useDockyardContext } from "../components/cloud/DockyardOrgSwitcher";
import { getCloudReviewDetail } from "../components/cloud/multiplayer/multiplayerApi";
import {
  loadCloudReviews,
  onCloudReviewUpserted,
  useCloudReviews,
} from "../components/cloud/multiplayer/multiplayerLiveStore";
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

const EMPTY_SERVER_CONFIG_ATOM = Atom.make<ServerConfig | null>(null).pipe(
  Atom.withLabel("cloud-reviews:no-environment"),
);

export function useSupportsServerCloudReviews(environmentId: EnvironmentId | null): boolean {
  return useAtomValue(
    environmentId ? serverEnvironment.configValueAtom(environmentId) : EMPTY_SERVER_CONFIG_ATOM,
    (config) => config?.environment.capabilities.cloudReviews === true,
  );
}

export function useSupportsCloudReviews(environmentId: EnvironmentId): boolean {
  const serverSupported = useSupportsServerCloudReviews(environmentId);
  const dockyardContext = useDockyardContext();
  return serverSupported || dockyardContext !== null;
}

/**
 * Shared thread-scoped D7 cloud reviews query. Combines the live D7 Cloud multiplayer store
 * (instant WebSocket updates, works even against older local servers) with the local server's
 * thread-scoped RPC when supported.
 */
export function useThreadCloudReviews(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  options?: { readonly enabled?: boolean },
) {
  const serverSupported = useSupportsServerCloudReviews(environmentId);
  const dockyardContext = useDockyardContext();
  const hasDockyardCloud = dockyardContext !== null;
  const supportsCloudReviews = serverSupported || hasDockyardCloud;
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
  const active = (options?.enabled ?? true) && !hiddenThread && inView;
  const serverEnabled = active && serverSupported && connected;
  const queryAtom = serverEnvironment.cloudThreadReviews({
    environmentId,
    input: { threadId },
  });
  const activeAtom = serverEnabled ? queryAtom : IDLE_CLOUD_REVIEWS_ATOM;
  const result = useAtomValue(activeAtom);
  const refreshServer = useAtomRefresh(activeAtom);
  const liveOrgReviews = useCloudReviews();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hydrates D7 Cloud reviews cache on mount and loads thread-scoped reviews beyond the org's newest 100 when signed in
  useEffect(() => {
    if (!active || !hasDockyardCloud) return;
    void loadCloudReviews();
    if (!serverEnabled) {
      void loadCloudReviews({ threadId });
    }
  }, [active, hasDockyardCloud, serverEnabled, threadId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to external multiplayer WebSocket review.upserted events to refresh query atom
  useEffect(() => {
    if (!serverEnabled) return;
    return onCloudReviewUpserted((review) => {
      if (cloudReviewMatchesThread(review, threadId)) refreshServer();
    });
  }, [serverEnabled, refreshServer, threadId]);

  const data = Option.getOrNull(AsyncResult.value(result));
  const serverReviews = useRetainedScopedReviews(
    `thread:${environmentId}:${threadId}`,
    serverSupported,
    serverEnabled && data !== null ? data.reviews : null,
  );
  const cloudReviews = hasDockyardCloud
    ? liveOrgReviews.filter((review) => cloudReviewMatchesThread(review, threadId))
    : EMPTY_REVIEWS;
  const reviews = mergeCloudReviews(cloudReviews, serverReviews);
  const refresh = () => {
    if (serverEnabled) refreshServer();
    if (hasDockyardCloud) {
      void loadCloudReviews({ force: true });
      if (!serverEnabled) void loadCloudReviews({ threadId });
    }
  };
  return {
    supportsCloudReviews,
    reviews,
    failed: serverEnabled && !hasDockyardCloud && result._tag === "Failure",
    refresh,
  };
}

export function usePullRequestCloudReviews(
  environmentId: EnvironmentId,
  repo: string | null,
  branch: string | null,
) {
  const serverSupported = useSupportsServerCloudReviews(environmentId);
  const dockyardContext = useDockyardContext();
  const hasDockyardCloud = dockyardContext !== null;
  const supportsCloudReviews = serverSupported || hasDockyardCloud;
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
  const hasTarget = cleanRepo !== null && cleanBranch !== null;
  const serverEnabled = serverSupported && connected && inView && hasTarget;
  const queryAtom = hasTarget
    ? serverEnvironment.cloudPullRequestReviews({
        environmentId,
        input: { repo: cleanRepo, branch: cleanBranch },
      })
    : IDLE_CLOUD_REVIEWS_ATOM;
  const activeAtom = serverEnabled ? queryAtom : IDLE_CLOUD_REVIEWS_ATOM;
  const result = useAtomValue(activeAtom);
  const refreshServer = useAtomRefresh(activeAtom);
  const liveOrgReviews = useCloudReviews();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hydrates D7 Cloud reviews cache on mount and loads PR-scoped reviews beyond the org's newest 100 when signed in
  useEffect(() => {
    if (!inView || !hasTarget || !hasDockyardCloud) return;
    void loadCloudReviews();
    if (!serverEnabled && cleanRepo && cleanBranch) {
      void loadCloudReviews({ repo: cleanRepo, branch: cleanBranch });
    }
  }, [inView, hasTarget, hasDockyardCloud, serverEnabled, cleanRepo, cleanBranch]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to external multiplayer WebSocket review.upserted events to refresh query atom
  useEffect(() => {
    if (!serverEnabled || !cleanBranch) return;
    return onCloudReviewUpserted((review) => {
      if (review.branch?.trim() === cleanBranch) refreshServer();
    });
  }, [cleanBranch, serverEnabled, refreshServer]);

  const data = Option.getOrNull(AsyncResult.value(result));
  const serverReviews = useRetainedScopedReviews(
    `pr:${environmentId}:${cleanRepo ?? ""}:${cleanBranch ?? ""}`,
    serverSupported && hasTarget,
    serverEnabled && data !== null ? data.reviews : null,
  );
  const cloudReviews =
    hasDockyardCloud && hasTarget
      ? liveOrgReviews.filter((review) =>
          cloudReviewMatchesPullRequest(review, cleanRepo, cleanBranch),
        )
      : EMPTY_REVIEWS;
  const reviews = mergeCloudReviews(cloudReviews, serverReviews);
  const refresh = () => {
    if (serverEnabled) refreshServer();
    if (hasDockyardCloud) {
      void loadCloudReviews({ force: true });
      if (!serverEnabled && cleanRepo && cleanBranch) {
        void loadCloudReviews({ repo: cleanRepo, branch: cleanBranch });
      }
    }
  };
  return {
    supportsCloudReviews,
    reviews,
    failed: serverEnabled && !hasDockyardCloud && result._tag === "Failure",
    refresh,
  };
}

export function useCloudReviewDetail(
  environmentId: EnvironmentId,
  reviewId: string | null,
  open: boolean,
  orgId?: string,
) {
  const serverSupported = useSupportsServerCloudReviews(environmentId);
  const dockyardContext = useDockyardContext();
  const hasDockyardCloud = dockyardContext !== null;
  const presentationAtom = environmentPresentations.presentationAtom(environmentId);
  const connected = useAtomValue(
    presentationAtom,
    (presentation) => presentation?.connection.phase === "connected",
  );
  const serverEnabled = open && serverSupported && connected && reviewId !== null;
  const directCloudEnabled = open && !serverEnabled && hasDockyardCloud && reviewId !== null;
  const queryAtom =
    reviewId !== null
      ? serverEnvironment.cloudReviewDetail({
          environmentId,
          input: { reviewId, ...(orgId ? { orgId } : {}) },
        })
      : IDLE_CLOUD_REVIEW_DETAIL_ATOM;
  const activeAtom = serverEnabled ? queryAtom : IDLE_CLOUD_REVIEW_DETAIL_ATOM;
  const result = useAtomValue(activeAtom);
  const refreshServer = useAtomRefresh(activeAtom);

  const [directState, setDirectState] = useState<{
    readonly fetchKey: string | null;
    readonly detail: CloudReviewDetail | null;
    readonly failed: boolean;
  }>({ fetchKey: null, detail: null, failed: false });
  const [directNonce, setDirectNonce] = useState(0);
  const directFetchKey =
    directCloudEnabled && reviewId ? `${orgId ?? ""}:${reviewId}:${directNonce}` : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads full review detail from D7 Cloud REST API when local server lacks cloudReviews capability
  useEffect(() => {
    if (!directFetchKey || !reviewId) return;
    let cancelled = false;
    void getCloudReviewDetail(reviewId, orgId).then((res) => {
      if (cancelled) return;
      if (res.ok) {
        setDirectState({ fetchKey: directFetchKey, detail: res.data.review, failed: false });
      } else {
        setDirectState((prev) => ({
          fetchKey: directFetchKey,
          detail: prev.detail?.id === reviewId ? prev.detail : null,
          failed: true,
        }));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [directFetchKey, orgId, reviewId]);

  const refresh = () => {
    if (serverEnabled) {
      refreshServer();
    } else if (directCloudEnabled) {
      setDirectNonce((n) => n + 1);
    }
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to external multiplayer WebSocket review.upserted events to refresh detail
  useEffect(() => {
    if ((!serverEnabled && !directCloudEnabled) || !reviewId) return;
    return onCloudReviewUpserted((review) => {
      if (review.id === reviewId || String(review.number) === reviewId) {
        if (serverEnabled) {
          refreshServer();
        } else {
          setDirectNonce((n) => n + 1);
        }
      }
    });
  }, [directCloudEnabled, refreshServer, reviewId, serverEnabled]);

  if (serverEnabled) {
    const data = Option.getOrNull(AsyncResult.value(result));
    return {
      detail: data?.review ?? null,
      loading: result._tag === "Initial",
      failed: result._tag === "Failure",
      refresh,
    };
  }
  if (directCloudEnabled) {
    const sameReview = directState.detail?.id === reviewId;
    const settled = directState.fetchKey === directFetchKey;
    return {
      detail: sameReview ? directState.detail : null,
      loading: !settled && !sameReview,
      failed: settled ? directState.failed : false,
      refresh,
    };
  }
  return {
    detail: null,
    loading: false,
    failed: false,
    refresh,
  };
}
