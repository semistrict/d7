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

const RECT_SHIFT_EPSILON_PX = 1;
const STATIONARY_POINTER_RADIUS_PX = 4;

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
