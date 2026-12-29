import { useSyncExternalStore } from "react";

import { getPageViewEpoch, subscribePageViewEpoch } from "../lib/documentActivity";
import { useOwnerWindow } from "../lib/ownerWindow";

/**
 * `null` while the owner window's page is hidden, or a monotonically increasing session number
 * that bumps every time the page returns to view.
 */
export function usePageViewEpoch(): number | null {
  const view = useOwnerWindow();
  return useSyncExternalStore(
    (listener) => subscribePageViewEpoch(listener, view),
    () => getPageViewEpoch(view),
    () => 1,
  );
}
