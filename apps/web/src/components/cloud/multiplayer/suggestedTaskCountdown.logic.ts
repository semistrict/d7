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

const RECT_SHIFT_EPSILON_PX = 1;
const STATIONARY_POINTER_RADIUS_PX = 4;
const MAX_DISPOSED_RELEASE_RETRIES = 3;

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

export function isLayoutShiftMouseLeave(input: {
  readonly eventPoint: PointerPoint;
  readonly lastPointer: PointerPoint | null;
  readonly lastRect: CardRectSnapshot | null;
  readonly currentRect: CardRectSnapshot | null;
}): boolean {
  const { eventPoint, lastPointer, lastRect, currentRect } = input;
  if (!lastRect || !currentRect) return false;
  const rectMoved =
    Math.abs(currentRect.top - lastRect.top) > RECT_SHIFT_EPSILON_PX ||
    Math.abs(currentRect.bottom - lastRect.bottom) > RECT_SHIFT_EPSILON_PX ||
    Math.abs(currentRect.left - lastRect.left) > RECT_SHIFT_EPSILON_PX ||
    Math.abs(currentRect.right - lastRect.right) > RECT_SHIFT_EPSILON_PX;
  if (!rectMoved) return false;

  const pointerBarelyMoved =
    lastPointer !== null &&
    Math.hypot(eventPoint.x - lastPointer.x, eventPoint.y - lastPointer.y) <=
      STATIONARY_POINTER_RADIUS_PX;
  const pointerStillInPreviousRect =
    eventPoint.x >= lastRect.left &&
    eventPoint.x <= lastRect.right &&
    eventPoint.y >= lastRect.top &&
    eventPoint.y <= lastRect.bottom;
  return pointerBarelyMoved || pointerStillInPreviousRect;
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
  readonly isFinalized?: (() => boolean) | undefined;
  readonly retryDelayMs?: number | undefined;
}): SuggestedTaskHoldController {
  const retryDelayMs = options.retryDelayMs ?? 400;
  let desired: boolean | null = null;
  let confirmedHold = false;
  let inFlightTarget: boolean | null = null;
  let flushing = false;
  let finalized = false;
  let disposed = false;
  let latestLocallyHeld = false;
  let latestServerAutoFileAt: number | null | undefined = undefined;
  let retryAttempts = 0;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let resolveRetryWait: (() => void) | null = null;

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
    while (desired !== null) {
      const targetPaused = desired;
      desired = null;
      if (checkFinalized()) break;
      if (disposed && targetPaused) continue;
      if (targetPaused && confirmedHold && latestServerAutoFileAt === null) continue;
      if (!targetPaused && !confirmedHold) continue;

      inFlightTarget = targetPaused;
      const result = await options.sendHold(targetPaused);
      inFlightTarget = null;

      if (result.ok) {
        confirmedHold = targetPaused;
        retryAttempts = 0;
        if (!disposed && !checkFinalized() && result.task !== undefined) {
          options.onHoldConfirmed(result.task);
        }
        continue;
      }

      if (result.status === 404 || result.status === 409) {
        confirmedHold = false;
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
  };

  const queueDesired = (paused: boolean) => {
    desired = paused;
    retryAttempts = 0;
    cancelRetryWait();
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
      if (confirmedHold || inFlightTarget === true || desired === true) {
        queueDesired(false);
      }
    },
    markFinalized() {
      finalized = true;
      desired = null;
      cancelRetryWait();
    },
    dispose() {
      disposed = true;
      cancelRetryWait();
      if (!checkFinalized() && (confirmedHold || inFlightTarget === true || desired === true)) {
        queueDesired(false);
      }
    },
  };
}
