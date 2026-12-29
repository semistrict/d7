import {
  delayedStatusDeadline,
  shownDelayedStatus,
  stepDelayedStatus,
} from "@t3tools/client-runtime/delayed-status";
import { useState } from "react";

import { useDeadlinePassed } from "./useDeadline";
import { usePageViewEpoch } from "./usePageViewEpoch";

export function useDelayedStatus<A>(key: string, value: A | null, showDelayMs?: number): A | null {
  // Restart the delay when the page returns to view, so a brief reconnect on resume stays hidden.
  const viewEpoch = usePageViewEpoch();
  const activeKey = viewEpoch === null ? "page-hidden" : `${viewEpoch}:${key}`;
  const activeValue = viewEpoch === null ? null : value;
  const [state, setState] = useState(() =>
    stepDelayedStatus<A>(
      null,
      { key: activeKey, value: activeValue, deadlinePassed: false, showDelayMs },
      Date.now,
    ),
  );
  const deadlinePassed = useDeadlinePassed(delayedStatusDeadline(state));
  const next = stepDelayedStatus(
    state,
    { key: activeKey, value: activeValue, deadlinePassed, showDelayMs },
    Date.now,
  );
  if (next !== state) setState(next);
  return shownDelayedStatus(next, activeKey);
}
