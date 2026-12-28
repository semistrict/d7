import { describe, expect, it } from "vite-plus/test";

import {
  hotbedCommandExternalUrl,
  hotbedCommandProgressSummary,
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
});
