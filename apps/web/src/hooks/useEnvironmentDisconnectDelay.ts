import { deadlineAfter } from "@t3tools/client-runtime/clock";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useState } from "react";

import { useDeadlinePassed } from "./useDeadline";
import { usePageViewEpoch } from "./usePageViewEpoch";

const DISCONNECT_DELAY_MS = 20_000;

export function useEnvironmentDisconnectDelay(unavailableEnvironmentId: EnvironmentId | null) {
  return useEnvironmentStateHeldFor(unavailableEnvironmentId, DISCONNECT_DELAY_MS);
}

/**
 * Whether `environmentId` has stayed the same non-null value for `delayMs` while the page is in
 * view. Every id change or return from background starts a new delay, so suspended time never
 * consumes a reconnect grace period.
 */
export function useEnvironmentStateHeldFor(environmentId: EnvironmentId | null, delayMs: number) {
  const viewEpoch = usePageViewEpoch();
  const activeEnvironmentId = viewEpoch === null ? null : environmentId;
  const readHeld = () => ({
    environmentId: activeEnvironmentId,
    viewEpoch,
    deadline: activeEnvironmentId === null ? null : deadlineAfter(delayMs),
  });
  const [held, setHeld] = useState(readHeld);
  // Compute the deadline inside a lazy updater so the React Compiler cannot cache an earlier
  // `deadlineAfter(delayMs)` reading across a `viewEpoch` change with the same `environmentId`.
  if (held.environmentId !== activeEnvironmentId || held.viewEpoch !== viewEpoch) {
    setHeld(readHeld);
  }
  const elapsed = useDeadlinePassed(held.deadline);
  return (
    activeEnvironmentId !== null &&
    held.environmentId === activeEnvironmentId &&
    held.viewEpoch === viewEpoch &&
    elapsed
  );
}
