export interface CardRectSnapshot {
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly left: number;
}

export interface PointerPoint {
  readonly x: number;
  readonly y: number;
}

export interface PendingSuggestionComparable {
  readonly workstreamId: string;
  readonly item: {
    readonly id: string;
    readonly filingState?: string | undefined;
    readonly updatedAt?: string | number | undefined;
  };
}

export interface SuggestedTaskHoldCallResult<TTask> {
  readonly ok: boolean;
  readonly status?: number | undefined;
  readonly task?: TTask | undefined;
}

export interface SuggestedTaskHoldController {
  readonly sync: (input: {
    readonly isLocallyHeld: boolean;
    readonly serverAutoFileAt: number | null | undefined;
  }) => void;
  readonly markFinalized: () => void;
  readonly dispose: () => void;
}

const RECT_SHIFT_EPSILON_PX = 0.5;
const STATIONARY_POINTER_RADIUS_PX = 4;
const SHIFT_EDGE_TOLERANCE_PX = 24;
const MAX_DISPOSED_RELEASE_RETRIES = 3;
const POPUP_PORTAL_SELECTOR =
  '[data-slot="tooltip-popup"], [data-slot="tooltip-positioner"], [data-slot="popover-popup"], [data-slot="popover-positioner"], [role="tooltip"]';

const NON_RELEASING_LAYOUT_HOLD_KEYS = new Set([
  "Shift",
  "Control",
  "Alt",
  "Meta",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "PageUp",
  "PageDown",
  "Home",
  "End",
  " ",
  "Tab",
]);

export function isSuggestedTaskServerPaused(autoFileAt: number | null | undefined): boolean {
  return autoFileAt === null;
}

export function computeSuggestedTaskRemainingMs(
  autoFileAt: number | null | undefined,
  nowMs: number,
  windowMs: number,
): number {
  if (typeof autoFileAt === "number" && Number.isFinite(autoFileAt)) {
    return Math.min(windowMs, Math.max(0, autoFileAt - nowMs));
  }
  return windowMs;
}

export function computeAutoFileConflictDelayMs(input: {
  readonly autoFileAt?: number | null | undefined;
  readonly serverNow?: number | undefined;
  readonly fallbackMs: number;
  readonly maxDelayMs: number;
}): number | null {
  if (input.autoFileAt === null) return null;
  if (
    typeof input.autoFileAt === "number" &&
    Number.isFinite(input.autoFileAt) &&
    typeof input.serverNow === "number" &&
    Number.isFinite(input.serverNow)
  ) {
    const remaining = input.autoFileAt - input.serverNow;
    return Math.min(input.maxDelayMs, Math.max(input.fallbackMs, remaining + 100));
  }
  return input.fallbackMs;
}

export function isPointInsideRect(
  point: PointerPoint | null,
  rect: CardRectSnapshot | null,
  marginPx = 0,
): boolean {
  if (!point || !rect) return false;
  return (
    point.x >= rect.left - marginPx &&
    point.x <= rect.right + marginPx &&
    point.y >= rect.top - marginPx &&
    point.y <= rect.bottom + marginPx
  );
}

export function didRectMove(
  previous: CardRectSnapshot | null,
  current: CardRectSnapshot | null,
  epsilonPx = RECT_SHIFT_EPSILON_PX,
): boolean {
  if (!previous || !current) return false;
  return (
    Math.abs(current.top - previous.top) > epsilonPx ||
    Math.abs(current.bottom - previous.bottom) > epsilonPx ||
    Math.abs(current.left - previous.left) > epsilonPx ||
    Math.abs(current.right - previous.right) > epsilonPx
  );
}

export function isLayoutShiftMouseLeave(input: {
  readonly eventPoint: PointerPoint;
  readonly lastPointer: PointerPoint | null;
  readonly lastRect: CardRectSnapshot | null;
  readonly currentRect: CardRectSnapshot | null;
  readonly recentLayoutShift?: boolean | undefined;
}): boolean {
  const { eventPoint, lastPointer, lastRect, currentRect, recentLayoutShift } = input;
  const rectMoved = didRectMove(lastRect, currentRect);
  if (!rectMoved && !recentLayoutShift) return false;

  const pointerBarelyMoved =
    lastPointer !== null &&
    Math.hypot(eventPoint.x - lastPointer.x, eventPoint.y - lastPointer.y) <=
      STATIONARY_POINTER_RADIUS_PX;
  const pointerStillInPreviousRect = isPointInsideRect(eventPoint, lastRect);
  const pointerNearShiftedCard =
    isPointInsideRect(eventPoint, lastRect, SHIFT_EDGE_TOLERANCE_PX) ||
    isPointInsideRect(eventPoint, currentRect, SHIFT_EDGE_TOLERANCE_PX);
  return pointerBarelyMoved || pointerStillInPreviousRect || pointerNearShiftedCard;
}

export function shouldReleaseLayoutShiftHoldOnKey(event: {
  readonly key: string;
  readonly metaKey?: boolean | undefined;
  readonly ctrlKey?: boolean | undefined;
  readonly altKey?: boolean | undefined;
}): boolean {
  if (event.metaKey || event.ctrlKey || event.altKey) return false;
  return !NON_RELEASING_LAYOUT_HOLD_KEYS.has(event.key);
}

export function findPopupPortalElement(target: EventTarget | null): HTMLElement | null {
  if (typeof Element === "undefined" || !(target instanceof Element)) return null;
  return target.closest<HTMLElement>(POPUP_PORTAL_SELECTOR);
}

function parseTaskUpdatedAtMs(value: string | number | undefined): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

export function shouldApplyPendingTaskHoldUpdate(
  currentPending: ReadonlyArray<PendingSuggestionComparable>,
  incoming: PendingSuggestionComparable,
): boolean {
  if (incoming.item.filingState !== "pending") return false;
  const existing = currentPending.find(
    (entry) => entry.workstreamId === incoming.workstreamId && entry.item.id === incoming.item.id,
  );
  if (!existing) return false;
  const existingUpdatedMs = parseTaskUpdatedAtMs(existing.item.updatedAt);
  const incomingUpdatedMs = parseTaskUpdatedAtMs(incoming.item.updatedAt);
  if (
    existingUpdatedMs !== null &&
    incomingUpdatedMs !== null &&
    incomingUpdatedMs < existingUpdatedMs
  ) {
    return false;
  }
  return true;
}

export function createSuggestedTaskHoldController<TTask>(options: {
  readonly sendHold: (paused: boolean) => Promise<SuggestedTaskHoldCallResult<TTask>>;
  readonly onHoldConfirmed: (task: TTask) => void;
  readonly onPendingChange?: ((pending: boolean) => void) | undefined;
  readonly isFinalized?: (() => boolean) | undefined;
  readonly retryDelayMs?: number | undefined;
}): SuggestedTaskHoldController {
  const retryDelayMs = options.retryDelayMs ?? 400;
  let desired: boolean | null = null;
  let confirmedHold = false;
  let mayHaveServerHold = false;
  let inFlightTarget: boolean | null = null;
  let flushing = false;
  let finalized = false;
  let disposed = false;
  let latestLocallyHeld = false;
  let latestServerAutoFileAt: number | null | undefined = undefined;
  let retryAttempts = 0;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let resolveRetryWait: (() => void) | null = null;
  let reportedPending = false;

  const hasHoldToRelease = (): boolean =>
    confirmedHold || (mayHaveServerHold && latestServerAutoFileAt === null);

  const updatePendingState = () => {
    const nextPending =
      !disposed &&
      !checkFinalized() &&
      (flushing || desired !== null || retryTimer !== null || inFlightTarget !== null);
    if (nextPending === reportedPending) return;
    reportedPending = nextPending;
    options.onPendingChange?.(nextPending);
  };

  const cancelRetryWait = () => {
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    if (resolveRetryWait !== null) {
      const done = resolveRetryWait;
      resolveRetryWait = null;
      done();
    }
  };

  const waitRetryDelay = (): Promise<void> =>
    new Promise<void>((resolve) => {
      resolveRetryWait = resolve;
      retryTimer = setTimeout(() => {
        retryTimer = null;
        resolveRetryWait = null;
        resolve();
      }, retryDelayMs);
    });

  const checkFinalized = (): boolean => finalized || options.isFinalized?.() === true;

  const stillIntended = (targetPaused: boolean): boolean => {
    if (checkFinalized()) return false;
    if (disposed) return !targetPaused && retryAttempts < MAX_DISPOSED_RELEASE_RETRIES;
    return targetPaused ? latestLocallyHeld : !latestLocallyHeld;
  };

  const flush = async (): Promise<void> => {
    if (flushing) return;
    flushing = true;
    updatePendingState();
    while (desired !== null) {
      const targetPaused = desired;
      desired = null;
      if (checkFinalized()) break;
      if (disposed && targetPaused) continue;
      if (targetPaused && confirmedHold && latestServerAutoFileAt === null) continue;
      if (!targetPaused && !hasHoldToRelease()) {
        mayHaveServerHold = false;
        continue;
      }

      if (targetPaused) {
        mayHaveServerHold = true;
      }
      inFlightTarget = targetPaused;
      const result = await options.sendHold(targetPaused);
      inFlightTarget = null;

      if (result.ok) {
        confirmedHold = targetPaused;
        mayHaveServerHold = targetPaused;
        retryAttempts = 0;
        if (!disposed && !checkFinalized() && result.task !== undefined) {
          options.onHoldConfirmed(result.task);
        }
        continue;
      }

      if (result.status === 404 || result.status === 409) {
        confirmedHold = false;
        mayHaveServerHold = false;
        desired = null;
        break;
      }

      if (targetPaused) {
        confirmedHold = false;
      }

      if (desired === null && stillIntended(targetPaused)) {
        retryAttempts += 1;
        await waitRetryDelay();
        if (desired === null && stillIntended(targetPaused)) {
          desired = targetPaused;
        }
      }
    }
    flushing = false;
    updatePendingState();
  };

  const queueDesired = (paused: boolean) => {
    desired = paused;
    retryAttempts = 0;
    cancelRetryWait();
    updatePendingState();
    void flush();
  };

  return {
    sync({ isLocallyHeld, serverAutoFileAt }) {
      latestLocallyHeld = isLocallyHeld;
      latestServerAutoFileAt = serverAutoFileAt;
      if (checkFinalized() || disposed) return;
      if (isLocallyHeld) {
        if (!confirmedHold || serverAutoFileAt !== null || inFlightTarget === false) {
          queueDesired(true);
        }
        return;
      }
      if (hasHoldToRelease() || inFlightTarget === true || desired === true) {
        queueDesired(false);
      }
    },
    markFinalized() {
      finalized = true;
      desired = null;
      mayHaveServerHold = false;
      cancelRetryWait();
      updatePendingState();
    },
    dispose() {
      disposed = true;
      cancelRetryWait();
      reportedPending = false;
      if (
        !checkFinalized() &&
        (hasHoldToRelease() || inFlightTarget === true || desired === true)
      ) {
        queueDesired(false);
      }
    },
  };
}
