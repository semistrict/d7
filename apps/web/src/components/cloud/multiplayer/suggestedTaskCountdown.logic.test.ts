import { describe, expect, it, vi } from "vite-plus/test";
import {
  computeSuggestedTaskRemainingMs,
  createSuggestedTaskHoldController,
  isLayoutShiftMouseLeave,
  isSuggestedTaskServerPaused,
  shouldApplyPendingTaskHoldUpdate,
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

  it("releases a pause that resolves after unmount via the serialized hold queue", async () => {
    let resolvePause!: (result: { ok: true; task: { id: string } }) => void;
    const calls: boolean[] = [];
    const onHoldConfirmed = vi.fn();
    const controller = createSuggestedTaskHoldController<{ id: string }>({
      sendHold: (paused) => {
        calls.push(paused);
        if (paused) {
          return new Promise((resolve) => {
            resolvePause = resolve;
          });
        }
        return Promise.resolve({ ok: true, task: { id: "wsi_1" } });
      },
      onHoldConfirmed,
    });

    controller.sync({ isLocallyHeld: true, serverAutoFileAt: 10_000 });
    expect(calls).toEqual([true]);

    // Unmount before the initial pause request resolves.
    controller.dispose();
    resolvePause({ ok: true, task: { id: "wsi_1" } });

    await vi.waitFor(() => {
      expect(calls).toEqual([true, false]);
    });
    expect(onHoldConfirmed).not.toHaveBeenCalled();
  });

  it("retries transient resume failures until the server hold is released", async () => {
    vi.useFakeTimers();
    try {
      const calls: boolean[] = [];
      let resumeAttempts = 0;
      const controller = createSuggestedTaskHoldController<{ id: string }>({
        retryDelayMs: 400,
        sendHold: async (paused) => {
          calls.push(paused);
          if (paused) return { ok: true, task: { id: "wsi_1" } };
          resumeAttempts += 1;
          if (resumeAttempts === 1) return { ok: false, status: 503 };
          return { ok: true, task: { id: "wsi_1" } };
        },
        onHoldConfirmed: () => {},
      });

      controller.sync({ isLocallyHeld: true, serverAutoFileAt: 10_000 });
      await vi.waitFor(() => {
        expect(calls).toEqual([true]);
      });

      controller.sync({ isLocallyHeld: false, serverAutoFileAt: null });
      await vi.waitFor(() => {
        expect(calls).toEqual([true, false]);
      });

      await vi.advanceTimersByTimeAsync(400);
      expect(calls).toEqual([true, false, false]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not apply stale or delayed hold responses for removed or newer suggestions", () => {
    const currentPending = [
      {
        workstreamId: "ws_1",
        item: { id: "wsi_1", filingState: "pending", updatedAt: 2_000 },
      },
    ];

    // Removed (filed or dismissed in another tab) -> must not resurrect.
    expect(
      shouldApplyPendingTaskHoldUpdate([], {
        workstreamId: "ws_1",
        item: { id: "wsi_1", filingState: "pending", updatedAt: 2_000 },
      }),
    ).toBe(false);

    // Older response than what is already in store -> ignore.
    expect(
      shouldApplyPendingTaskHoldUpdate(currentPending, {
        workstreamId: "ws_1",
        item: { id: "wsi_1", filingState: "pending", updatedAt: 1_500 },
      }),
    ).toBe(false);

    // Matching or newer pending update -> apply.
    expect(
      shouldApplyPendingTaskHoldUpdate(currentPending, {
        workstreamId: "ws_1",
        item: { id: "wsi_1", filingState: "pending", updatedAt: 2_500 },
      }),
    ).toBe(true);
  });
});
