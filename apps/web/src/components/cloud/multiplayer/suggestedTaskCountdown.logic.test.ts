import { describe, expect, it, vi } from "vite-plus/test";
import {
  computeAutoFileConflictDelayMs,
  computeSuggestedTaskRemainingMs,
  createSuggestedTaskHoldController,
  isLayoutShiftMouseLeave,
  isPointInsideRect,
  isSuggestedTaskServerPaused,
  shouldApplyPendingTaskHoldUpdate,
  shouldReleaseLayoutShiftHoldOnKey,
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

  it("derives server-clock conflict backoff and detects server-paused 409 responses", () => {
    expect(
      computeAutoFileConflictDelayMs({
        autoFileAt: null,
        serverNow: 10_000,
        fallbackMs: 1_000,
        maxDelayMs: 6_000,
      }),
    ).toBeNull();

    expect(
      computeAutoFileConflictDelayMs({
        autoFileAt: 13_400,
        serverNow: 10_000,
        fallbackMs: 1_000,
        maxDelayMs: 6_000,
      }),
    ).toBe(3_500);

    expect(
      computeAutoFileConflictDelayMs({
        autoFileAt: 10_200,
        serverNow: 10_000,
        fallbackMs: 1_000,
        maxDelayMs: 6_000,
      }),
    ).toBe(1_000);

    expect(
      computeAutoFileConflictDelayMs({
        fallbackMs: 1_000,
        maxDelayMs: 6_000,
      }),
    ).toBe(1_000);
  });

  it("detects layout-shift mouseleave including recent smooth shifts and slight chasing movement", () => {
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

    // Slight chasing move upward right past the old top edge during a shift is still a layout-shift leave.
    expect(
      isLayoutShiftMouseLeave({
        eventPoint: { x: 250, y: 390 },
        lastPointer: { x: 250, y: 402 },
        lastRect: originalRect,
        currentRect: shiftedUpRect,
      }),
    ).toBe(true);

    // Smooth sub-pixel final frame after a recent observed shift is still recognized near the card.
    expect(
      isLayoutShiftMouseLeave({
        eventPoint: { x: 250, y: 504 },
        lastPointer: { x: 250, y: 498 },
        lastRect: originalRect,
        currentRect: originalRect,
        recentLayoutShift: true,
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
        recentLayoutShift: true,
      }),
    ).toBe(false);

    expect(isPointInsideRect({ x: 250, y: 450 }, originalRect)).toBe(true);
    expect(isPointInsideRect({ x: 250, y: 550 }, originalRect)).toBe(false);
  });

  it("ignores copy shortcuts and scroll navigation keys when releasing layout-shift holds", () => {
    expect(shouldReleaseLayoutShiftHoldOnKey({ key: "c", metaKey: true })).toBe(false);
    expect(shouldReleaseLayoutShiftHoldOnKey({ key: "c", ctrlKey: true })).toBe(false);
    expect(shouldReleaseLayoutShiftHoldOnKey({ key: "ArrowDown" })).toBe(false);
    expect(shouldReleaseLayoutShiftHoldOnKey({ key: "PageDown" })).toBe(false);
    expect(shouldReleaseLayoutShiftHoldOnKey({ key: " " })).toBe(false);
    expect(shouldReleaseLayoutShiftHoldOnKey({ key: "Shift" })).toBe(false);
    expect(shouldReleaseLayoutShiftHoldOnKey({ key: "a" })).toBe(true);
    expect(shouldReleaseLayoutShiftHoldOnKey({ key: "Escape" })).toBe(true);
  });

  it("tracks pending hold/resume transitions so a rapid leave waits for the refreshed deadline", async () => {
    let resolvePause!: (result: { ok: true; task: { id: string } }) => void;
    let resolveResume!: (result: { ok: true; task: { id: string } }) => void;
    const pendingStates: boolean[] = [];
    const controller = createSuggestedTaskHoldController<{ id: string }>({
      onPendingChange: (pending) => pendingStates.push(pending),
      sendHold: (paused) =>
        new Promise((resolve) => {
          if (paused) {
            resolvePause = resolve;
          } else {
            resolveResume = resolve;
          }
        }),
      onHoldConfirmed: () => {},
    });

    controller.sync({ isLocallyHeld: true, serverAutoFileAt: 10_000 });
    expect(pendingStates).toEqual([true]);

    // Leave before pause finishes: pending remains true until resume also resolves.
    controller.sync({ isLocallyHeld: false, serverAutoFileAt: 10_000 });
    resolvePause({ ok: true, task: { id: "wsi_1" } });
    await vi.waitFor(() => {
      expect(resolveResume).toBeTypeOf("function");
    });
    expect(pendingStates).toEqual([true]);

    resolveResume({ ok: true, task: { id: "wsi_1" } });
    await vi.waitFor(() => {
      expect(pendingStates).toEqual([true, false]);
    });
  });

  it("still releases a queued resume when a pause response is lost after server persistence", async () => {
    let resolvePause!: (result: { ok: false }) => void;
    const calls: boolean[] = [];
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
      onHoldConfirmed: () => {},
    });

    controller.sync({ isLocallyHeld: true, serverAutoFileAt: 10_000 });
    expect(calls).toEqual([true]);

    // Server persisted the pause (WS delivered autoFileAt: null) and the user left before HTTP returned.
    controller.sync({ isLocallyHeld: false, serverAutoFileAt: null });
    resolvePause({ ok: false });

    await vi.waitFor(() => {
      expect(calls).toEqual([true, false]);
    });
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
