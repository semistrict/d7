import { describe, expect, it } from "vite-plus/test";
import {
  computeSuggestedTaskRemainingMs,
  isLayoutShiftMouseLeave,
  isSuggestedTaskServerPaused,
} from "./suggestedTaskCountdown.logic";

describe("suggestedTaskCountdown.logic", () => {
  it("treats autoFileAt === null as server-paused and preserves finite deadlines", () => {
    expect(isSuggestedTaskServerPaused(null)).toBe(true);
    expect(isSuggestedTaskServerPaused(undefined)).toBe(false);
    expect(isSuggestedTaskServerPaused(10_000)).toBe(false);

    expect(computeSuggestedTaskRemainingMs(13_500, 10_000, 6_000)).toBe(3_500);
    expect(computeSuggestedTaskRemainingMs(25_000, 10_000, 6_000)).toBe(6_000);
    expect(computeSuggestedTaskRemainingMs(9_000, 10_000, 6_000)).toBe(0);
    expect(computeSuggestedTaskRemainingMs(null, 10_000, 6_000)).toBe(6_000);
  });

  it("detects layout-shift mouseleave when the card shifts away from a stationary cursor", () => {
    const originalRect = { top: 400, right: 600, bottom: 500, left: 100 };
    const shiftedUpRect = { top: 220, right: 600, bottom: 320, left: 100 };

    expect(
      isLayoutShiftMouseLeave({
        eventPoint: { x: 250, y: 450 },
        lastPointer: { x: 250, y: 450 },
        lastRect: originalRect,
        currentRect: shiftedUpRect,
      }),
    ).toBe(true);

    // Deliberate cursor exit when the card did not move is NOT a layout shift.
    expect(
      isLayoutShiftMouseLeave({
        eventPoint: { x: 250, y: 540 },
        lastPointer: { x: 250, y: 450 },
        lastRect: originalRect,
        currentRect: originalRect,
      }),
    ).toBe(false);

    // Deliberate cursor exit far outside even after a prior shift is NOT a layout shift.
    expect(
      isLayoutShiftMouseLeave({
        eventPoint: { x: 750, y: 560 },
        lastPointer: { x: 250, y: 450 },
        lastRect: originalRect,
        currentRect: shiftedUpRect,
      }),
    ).toBe(false);
  });
});
