import type { ThreadListStatus } from "@t3tools/client-runtime/state/thread-status";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";

import type { ThreadNotificationKind } from "./components/ThreadNotificationCoordinator.logic";

/** One moment worth telling the user about: a thread started needing them, or its work ended. */
export interface ThreadAlert {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly title: string;
  readonly kind: ThreadNotificationKind;
  readonly status: ThreadListStatus;
  /** The thread's own pending request; null for a subagent's, which only its kind is known of. */
  readonly requestId: string | null;
  readonly lastError: string | null;
  readonly lastReply: string | null;
}

const listeners = new Set<(alert: ThreadAlert) => void>();
const demandListeners = new Set<() => void>();

const announceDemand = () => {
  for (const listener of demandListeners) listener();
};

/** Hears every thread alert, including while the user has notifications turned off. */
export function subscribeThreadAlerts(listener: (alert: ThreadAlert) => void): () => void {
  listeners.add(listener);
  announceDemand();
  return () => {
    listeners.delete(listener);
    announceDemand();
  };
}

export const hasThreadAlertListeners = () => listeners.size > 0;

/** Tells the source of alerts when someone starts or stops listening. */
export function subscribeThreadAlertDemand(listener: () => void): () => void {
  demandListeners.add(listener);
  return () => demandListeners.delete(listener);
}

export function publishThreadAlert(alert: ThreadAlert): void {
  for (const listener of listeners) listener(alert);
}
