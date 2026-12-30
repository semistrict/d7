import { describe, expect, it } from "vite-plus/test";

import {
  HOTBED_RECENTLY_COMPLETED_WINDOW_MS,
  createHotbedTransitionClock,
  findHotbedPreviewTab,
  hotbedCommandDurationMs,
  hotbedCommandExternalUrl,
  hotbedCommandProgressBar,
  hotbedCommandProgressSummary,
  hotbedCommandStaticSubtitle,
  hotbedCommandSubtitle,
  hotbedCommandTitle,
  isHotbedCommandActive,
  partitionHotbedThreadCommands,
  sortHotbedThreadCommands,
} from "./hotbedCommands.ts";

describe("hotbedCommands", () => {
  it("falls back from description to first non-empty argv line to command id", () => {
    expect(
      hotbedCommandTitle({
        id: "cmd-1",
        state: "running",
        description: "Intel 2h soak",
        argv: "scripts/soak.sh",
      }),
    ).toBe("Intel 2h soak");
    expect(
      hotbedCommandTitle({
        id: "cmd-2",
        state: "running",
        argv: "\n  bazel test //crates:all\nsecond line",
      }),
    ).toBe("bazel test //crates:all");
    expect(hotbedCommandTitle({ id: "cmd-3", state: "queued" })).toBe("cmd-3");
  });

  it("formats progress and subtitles with non-running state, progress, node, and elapsed", () => {
    expect(hotbedCommandProgressSummary({ status: "Linking chrome", percent: 92.4 })).toBe(
      "Linking chrome · 92%",
    );
    expect(hotbedCommandProgressSummary({ done: 3, total: 8 })).toBe("3/8");
    expect(hotbedCommandProgressBar(undefined)).toBeNull();
    expect(hotbedCommandProgressBar({ status: "Warming cache" })).toBeNull();
    expect(hotbedCommandProgressBar({ status: "Linking chrome", percent: 92.4 })).toEqual({
      percent: 92.4,
      roundedPercent: 92,
      label: "92%",
    });
    expect(hotbedCommandProgressBar({ percent: 0 })).toEqual({
      percent: 0,
      roundedPercent: 0,
      label: "0%",
    });
    expect(hotbedCommandProgressBar({ percent: 150 })).toEqual({
      percent: 100,
      roundedPercent: 100,
      label: "100%",
    });
    expect(hotbedCommandProgressBar({ done: 3, total: 8 })).toEqual({
      percent: 37.5,
      roundedPercent: 38,
      label: "3/8",
    });
    expect(hotbedCommandProgressBar({ done: 10, total: 8 })).toEqual({
      percent: 100,
      roundedPercent: 100,
      label: "10/8",
    });
    expect(hotbedCommandProgressBar({ done: 3, total: 0 })).toBeNull();
    expect(
      hotbedCommandStaticSubtitle(
        {
          id: "cmd-1",
          state: "running",
          node: "ubu1",
          progress: { status: "falsim online_sweep: 9 branches", percent: 98 },
        },
        undefined,
        { includeProgressValue: false },
      ),
    ).toBe("falsim online_sweep: 9 branches · ubu1");
    expect(
      hotbedCommandSubtitle(
        {
          id: "cmd-1",
          state: "queued",
          node: "vultr-ord-b92f",
          progress: { status: "Waiting", percent: 10 },
          queuedAt: 1_000,
        },
        66_000,
        undefined,
        { includeProgressValue: false },
      ),
    ).toBe("Queued · Waiting · vultr-ord-b92f · 1m 5s");
    expect(
      hotbedCommandSubtitle(
        {
          id: "cmd-1",
          state: "queued",
          node: "vultr-ord-b92f",
          progress: { status: "Waiting", percent: 10 },
          queuedAt: 1_000,
        },
        66_000,
      ),
    ).toBe("Queued · Waiting · 10% · vultr-ord-b92f · 1m 5s");
    expect(
      hotbedCommandSubtitle(
        {
          id: "cmd-2",
          state: "paused",
          node: "vultr-ord-b92f",
          startedAt: 1_000,
        },
        0,
      ),
    ).toBe("Paused · vultr-ord-b92f");
    expect(
      hotbedCommandSubtitle(
        {
          id: "cmd-3",
          state: "parked",
          node: "vultr-ord-b92f",
          startedAt: 1_000,
        },
        null,
      ),
    ).toBe("Parked · vultr-ord-b92f");
  });

  it("sorts running commands before paused, parked, queued, and completed", () => {
    const sorted = sortHotbedThreadCommands([
      { id: "c1", state: "succeeded", endedAt: 100 },
      { id: "q1", state: "queued", queuedAt: 100 },
      { id: "c2", state: "failed", endedAt: 400 },
      { id: "r2", state: "running", startedAt: 300 },
      { id: "p1", state: "paused", startedAt: 50 },
      { id: "r1", state: "running", startedAt: 200 },
    ]);
    expect(sorted.map((cmd) => cmd.id)).toEqual(["r1", "r2", "p1", "q1", "c2", "c1"]);
  });

  it("formats completed command subtitles with terminal state, node, and static duration", () => {
    const succeeded = {
      id: "done-1",
      state: "succeeded" as const,
      node: "ubu2",
      startedAt: 10_000,
      endedAt: 88_000,
      progress: { status: "Ignored after finish", percent: 100 },
    };
    const failed = {
      id: "fail-1",
      state: "failed" as const,
      node: "vultr-ord-b92f",
      startedAt: 10_000,
      endedAt: 13_400,
      exitCode: 101,
    };
    const cancelled = {
      id: "cancel-1",
      state: "cancelled" as const,
      queuedAt: 10_000,
      endedAt: 10_500,
    };

    expect(isHotbedCommandActive(succeeded)).toBe(false);
    expect(hotbedCommandDurationMs(succeeded)).toBe(78_000);
    expect(hotbedCommandSubtitle(succeeded, 200_000)).toBe("Completed · ubu2 · 1m 18s");
    expect(hotbedCommandSubtitle(failed, 200_000)).toBe("Failed · vultr-ord-b92f · 3.4s");
    expect(hotbedCommandSubtitle(cancelled, 200_000)).toBe("Cancelled · 500ms");
  });

  it("keeps recently completed commands in current during the grace window and ages them into completed", () => {
    const nowMs = 100_000;
    const input = {
      commands: [{ id: "live-1", state: "running" as const, startedAt: 90_000 }],
      completedCommands: [
        { id: "just-ok", state: "succeeded" as const, startedAt: 80_000, endedAt: 96_000 },
        { id: "just-fail", state: "failed" as const, startedAt: 70_000, endedAt: 90_000 },
        { id: "old-ok", state: "succeeded" as const, startedAt: 50_000, endedAt: 60_000 },
        { id: "old-cancel", state: "cancelled" as const, startedAt: 60_000, endedAt: 75_000 },
        { id: "no-end-ts", state: "succeeded" as const },
      ],
    };

    const beforeExpiry = partitionHotbedThreadCommands(input, nowMs);
    expect(beforeExpiry.current.map((c) => c.id)).toEqual(["live-1", "just-ok", "just-fail"]);
    expect(beforeExpiry.completed.map((c) => c.id)).toEqual(["old-cancel", "old-ok", "no-end-ts"]);
    // just-fail ended at 90_000 -> ages out at 90_000 + 15_000 = 105_000 (5_000ms from nowMs)
    expect(beforeExpiry.nextTransitionMs).toBe(HOTBED_RECENTLY_COMPLETED_WINDOW_MS - 10_000);

    const afterFirstExpiry = partitionHotbedThreadCommands(input, nowMs + 5_000);
    expect(afterFirstExpiry.current.map((c) => c.id)).toEqual(["live-1", "just-ok"]);
    expect(afterFirstExpiry.completed.map((c) => c.id)).toEqual([
      "just-fail",
      "old-cancel",
      "old-ok",
      "no-end-ts",
    ]);
    expect(afterFirstExpiry.nextTransitionMs).toBe(HOTBED_RECENTLY_COMPLETED_WINDOW_MS - 9_000);

    const afterAllExpired = partitionHotbedThreadCommands(input, nowMs + 20_000);
    expect(afterAllExpired.current.map((c) => c.id)).toEqual(["live-1"]);
    expect(afterAllExpired.completed.map((c) => c.id)).toEqual([
      "just-ok",
      "just-fail",
      "old-cancel",
      "old-ok",
      "no-end-ts",
    ]);
    expect(afterAllExpired.nextTransitionMs).toBeNull();
  });

  it("chains one-shot timers across staggered completions and cleans up on unsubscribe", () => {
    let fakeNow = 100_000;
    const scheduled: Array<{ readonly fn: () => void; readonly delay: number; cleared: boolean }> =
      [];
    const timers = {
      setTimeout: (fn: () => void, delay: number) => {
        const entry = { fn, delay, cleared: false };
        scheduled.push(entry);
        return entry as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeout: (handle: ReturnType<typeof setTimeout>) => {
        (handle as unknown as { cleared: boolean }).cleared = true;
      },
    };
    const clock = createHotbedTransitionClock(() => fakeNow);
    const changes: number[] = [];
    const commands = [
      { id: "first", state: "succeeded" as const, endedAt: 92_000 },
      { id: "second", state: "failed" as const, endedAt: 98_000 },
    ];
    const unsubscribe = clock.subscribe(
      commands,
      (ms) => ms,
      () => changes.push(clock.snapshot()),
      timers,
    );

    expect(scheduled).toHaveLength(1);
    expect(scheduled[0]?.delay).toBe(7_000);

    fakeNow = 107_000;
    scheduled[0]!.fn();
    expect(changes).toEqual([107_000]);
    expect(scheduled).toHaveLength(2);
    expect(scheduled[1]?.delay).toBe(6_000);

    unsubscribe();
    expect(scheduled[1]?.cleared).toBe(true);
  });

  it("only allows http and https external URLs", () => {
    expect(
      hotbedCommandExternalUrl({
        id: "cmd-1",
        state: "running",
        cockpitUrl: "https://hotbed.semistrict.com/commands/cmd-1",
      }),
    ).toBe("https://hotbed.semistrict.com/commands/cmd-1");
    expect(
      hotbedCommandExternalUrl({
        id: "cmd-2",
        state: "running",
        cockpitUrl: "javascript:alert(1)",
      }),
    ).toBeNull();
  });

  it("reuses an open preview tab already at the Hotbed command URL", () => {
    const tabs = [
      { tabId: "tab-idle", navStatus: { _tag: "Idle" } },
      {
        tabId: "tab-cmd",
        navStatus: { _tag: "Success", url: "https://hotbed.semistrict.com/commands/cmd-1/" },
      },
    ];
    expect(findHotbedPreviewTab(tabs, "https://hotbed.semistrict.com/commands/cmd-1")?.tabId).toBe(
      "tab-cmd",
    );
    expect(findHotbedPreviewTab(tabs, "https://hotbed.semistrict.com/commands/cmd-2")).toBeNull();
  });
});
