import { describe, expect, it } from "vite-plus/test";

import {
  findHotbedPreviewTab,
  hotbedCommandExternalUrl,
  hotbedCommandProgressBar,
  hotbedCommandProgressSummary,
  hotbedCommandStaticSubtitle,
  hotbedCommandSubtitle,
  hotbedCommandTitle,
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

  it("sorts running commands before paused, parked, and queued", () => {
    const sorted = sortHotbedThreadCommands([
      { id: "q1", state: "queued", queuedAt: 100 },
      { id: "r2", state: "running", startedAt: 300 },
      { id: "p1", state: "paused", startedAt: 50 },
      { id: "r1", state: "running", startedAt: 200 },
    ]);
    expect(sorted.map((cmd) => cmd.id)).toEqual(["r1", "r2", "p1", "q1"]);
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
