import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { HotbedReview, HotbedReviewsResult } from "@t3tools/contracts/hotbed";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { use, useSyncExternalStore } from "react";

import { HiddenThreadContext } from "../components/chat/backgroundThread";
import { isPageInView, subscribePageInView } from "../lib/documentActivity";
import { useOwnerWindow } from "../lib/ownerWindow";
import { environmentPresentations } from "../state/presentation";
import { serverEnvironment } from "../state/server";

const EMPTY_REVIEWS: ReadonlyArray<HotbedReview> = [];

const IDLE_HOTBED_REVIEWS_ATOM = Atom.make(AsyncResult.initial<HotbedReviewsResult, never>()).pipe(
  Atom.withLabel("hotbed-reviews:idle"),
);

export function useSupportsHotbed(environmentId: EnvironmentId): boolean {
  return useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities.hotbedCommands === true,
  );
}

/**
 * Shared thread-scoped Hotbed reviews query. Uses one query key (`threadId` only) across the
 * chat timeline and the details sidebar so both surfaces share a single cache and poll timer.
 */
export function useThreadHotbedReviews(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  options?: { readonly enabled?: boolean },
) {
  const supportsHotbed = useSupportsHotbed(environmentId);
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
    (options?.enabled ?? true) && supportsHotbed && connected && !hiddenThread && inView;
  const queryAtom = serverEnvironment.hotbedThreadReviews({
    environmentId,
    input: { threadId },
  });
  const activeAtom = enabled ? queryAtom : IDLE_HOTBED_REVIEWS_ATOM;
  const result = useAtomValue(activeAtom);
  const refresh = useAtomRefresh(activeAtom);
  const data = Option.getOrNull(AsyncResult.value(result));
  return {
    supportsHotbed,
    reviews: connected && data !== null ? data.reviews : EMPTY_REVIEWS,
    failed: enabled && result._tag === "Failure",
    refresh,
  };
}

export function usePullRequestHotbedReviews(
  environmentId: EnvironmentId,
  repo: string | null,
  branch: string | null,
) {
  const supportsHotbed = useSupportsHotbed(environmentId);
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
    supportsHotbed && connected && inView && cleanRepo !== null && cleanBranch !== null;
  const queryAtom =
    cleanRepo !== null && cleanBranch !== null
      ? serverEnvironment.hotbedPullRequestReviews({
          environmentId,
          input: { repo: cleanRepo, branch: cleanBranch },
        })
      : IDLE_HOTBED_REVIEWS_ATOM;
  const activeAtom = enabled ? queryAtom : IDLE_HOTBED_REVIEWS_ATOM;
  const result = useAtomValue(activeAtom);
  const refresh = useAtomRefresh(activeAtom);
  const data = Option.getOrNull(AsyncResult.value(result));
  return {
    supportsHotbed,
    reviews: connected && data !== null ? data.reviews : EMPTY_REVIEWS,
    failed: enabled && result._tag === "Failure",
    refresh,
  };
}
