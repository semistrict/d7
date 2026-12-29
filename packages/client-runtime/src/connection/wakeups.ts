import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import type * as Stream from "effect/Stream";

import type { AppStateSource } from "../rpc/backgroundActivity.ts";

export type ConnectionWakeup =
  | "application-active"
  | "application-active-probe"
  | "application-active-long"
  | "application-focused"
  | "credentials-changed"
  | "network-changed";

function isApplicationActiveWakeup(reason: ConnectionWakeup): boolean {
  return (
    reason === "application-active" ||
    reason === "application-active-probe" ||
    reason === "application-active-long"
  );
}

export function resetsRetryBackoff(reason: ConnectionWakeup): boolean {
  return isApplicationActiveWakeup(reason) || reason === "network-changed";
}

// A resume from suspension leaves freshness to the supervisor's probe: a socket that answers it has
// delivered every earlier update, and a socket that fails it is replaced, which resubscribes.
export function shouldResubscribeAfterWakeup(reason: ConnectionWakeup): boolean {
  return reason === "application-active";
}

// A brief app switch (the mobile probe) does not justify listing the whole account again.
export function shouldRelistAccountAfterWakeup(reason: ConnectionWakeup): boolean {
  return (
    reason === "application-active" ||
    reason === "application-active-long" ||
    reason === "application-focused"
  );
}

// Focus fires on every window switch; any wakeup would arm a running probe's silent-socket check.
export function reachesConnectionSupervisor(reason: ConnectionWakeup): boolean {
  return reason !== "application-focused";
}

export const WEB_LONG_HIDDEN_AFTER_MS = 10_000;

export type WebPageReturnWakeup = Extract<
  ConnectionWakeup,
  "application-active" | "application-active-probe" | "application-active-long"
>;

export function classifyWebPageReturnWakeup(
  hiddenAtMs: number | null,
  activeAtMs: number,
  persisted = false,
  mobile = false,
): WebPageReturnWakeup {
  if (persisted) return "application-active-long";
  if (hiddenAtMs !== null && activeAtMs - hiddenAtMs >= WEB_LONG_HIDDEN_AFTER_MS) {
    return "application-active-long";
  }
  return mobile ? "application-active-probe" : "application-active";
}

/**
 * Tracks browser visibility / pagehide / pageshow transitions and emits at most one wakeup per
 * return to view, preserving BFCache `persisted` state regardless of event ordering.
 */
export function createWebPageReturnTracker(input: {
  readonly initiallyVisible: boolean;
  readonly initialNowMs: number;
  readonly mobile: boolean;
}) {
  let hiddenAtMs: number | null = input.initiallyVisible ? null : input.initialNowMs;
  let wasVisible = input.initiallyVisible;
  let persistedRestore = false;
  let emittedLongReturn = false;

  const markHidden = (nowMs: number, persisted: boolean) => {
    if (hiddenAtMs === null) hiddenAtMs = nowMs;
    if (persisted) persistedRestore = true;
    wasVisible = false;
    emittedLongReturn = false;
  };

  const emitReturn = (nowMs: number, persisted: boolean): WebPageReturnWakeup | null => {
    const isPersisted = persisted || persistedRestore;
    persistedRestore = false;
    const reason = classifyWebPageReturnWakeup(hiddenAtMs, nowMs, isPersisted, input.mobile);
    hiddenAtMs = null;
    if (reason === "application-active-long") {
      if (emittedLongReturn) return null;
      emittedLongReturn = true;
    }
    return reason;
  };

  return {
    onVisibilityChange(visible: boolean, nowMs: number): WebPageReturnWakeup | null {
      if (!visible) {
        markHidden(nowMs, false);
        return null;
      }
      if (!wasVisible) {
        wasVisible = true;
        return emitReturn(nowMs, false);
      }
      return null;
    },
    onPageHide(nowMs: number, persisted = false): void {
      markHidden(nowMs, persisted);
    },
    onPageShow(visible: boolean, nowMs: number, persisted: boolean): WebPageReturnWakeup | null {
      if (persisted) persistedRestore = true;
      if (!visible) return null;
      if (!wasVisible) {
        wasVisible = true;
        return emitReturn(nowMs, persisted);
      }
      if (persistedRestore && !emittedLongReturn) {
        return emitReturn(nowMs, true);
      }
      return null;
    },
  };
}

export class ConnectionWakeups extends Context.Service<
  ConnectionWakeups,
  {
    readonly changes: Stream.Stream<ConnectionWakeup>;
    /** Absent on web and desktop, which count as open for as long as they run. */
    readonly appState?: AppStateSource;
  }
>()("@t3tools/client-runtime/connection/wakeups/ConnectionWakeups") {}

const make = (service: ConnectionWakeups["Service"]) => ConnectionWakeups.of(service);

export const layer = (service: ConnectionWakeups["Service"]) =>
  Layer.succeed(ConnectionWakeups, make(service));
