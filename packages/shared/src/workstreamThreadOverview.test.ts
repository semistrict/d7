import type { ThreadRecap } from "@t3tools/contracts/dockyardProtocol";
import type {
  WorkstreamThreadFacts,
  WorkstreamThreadState,
  WorkstreamThreadStatus,
} from "@t3tools/contracts/workstreams";
import { describe, expect, it } from "vite-plus/test";

import { excerpt, firstProseLine, threadOverviewOf } from "./workstreamThreadOverview.ts";

const report = (status: WorkstreamThreadStatus, recap: Partial<ThreadRecap> | null = null) => ({
  status,
  finishedAt: 50,
  recap: recap && {
    turnId: "r",
    done: null,
    next: null,
    blocked: null,
    needsUser: null,
    ...recap,
  },
});

const facts = (
  state: WorkstreamThreadState,
  extra: Partial<WorkstreamThreadFacts> = {},
): WorkstreamThreadFacts => ({
  state,
  since: 100,
  request: null,
  waitingOn: [],
  limit: null,
  error: null,
  todo: null,
  lastMessage: null,
  asked: null,
  changes: null,
  model: null,
  subagents: 0,
  ...extra,
});

describe("threadOverviewOf", () => {
  it("says the reported status more precisely, and ignores uploads about another one", () => {
    const question = facts("question", { request: { text: "Which port?", options: ["4000"] } });
    expect(threadOverviewOf(report("needs-user"), question)).toMatchObject({
      state: "question",
      since: 100,
      headline: "Which port?",
      request: { options: ["4000"] },
    });
    // The answer was reported before the next upload.
    expect(threadOverviewOf(report("working"), question)).toMatchObject({
      state: "working",
      since: null,
      request: null,
      headline: null,
    });
    expect(threadOverviewOf(report("working"), facts("waiting")).state).toBe("waiting");
    expect(threadOverviewOf(report("idle"), facts("waiting")).state).toBe("idle");
    expect(threadOverviewOf(report("failed"), facts("usage-limit")).state).toBe("usage-limit");
    expect(threadOverviewOf(report("needs-user"), null).state).toBe("needs-user");
  });

  it("reads what a thread at rest still needs from its recap, which a later one can clear", () => {
    const waitingOn = [{ kind: "command" as const, text: "vp run dev", needsUser: false }];
    const asks = threadOverviewOf(
      report("idle", { needsUser: "Pick a color.", done: "Built the page." }),
      facts("idle", { waitingOn }),
    );
    expect(asks).toMatchObject({ state: "asks", since: 50, headline: "Pick a color.", waitingOn });
    expect(threadOverviewOf(report("idle", { next: "Add tests." }), asks)).toMatchObject({
      state: "paused",
      headline: "Add tests.",
      waitingOn,
    });
    expect(threadOverviewOf(report("idle", { done: "Done." }), asks).state).toBe("idle");
    expect(threadOverviewOf(report("idle", { blocked: "No access." }), null).state).toBe("blocked");
    // A recap from before this turn says nothing about it.
    expect(threadOverviewOf(report("working", { needsUser: "Pick a color." }), asks)).toMatchObject(
      { state: "working", headline: null },
    );
  });

  it("takes the headline of a working thread from this turn", () => {
    const todo = {
      done: 1,
      total: 2,
      steps: [
        { text: "Read the code", status: "completed" as const },
        { text: "Fix the redirect", status: "running" as const },
      ],
    };
    const working = report("working", { next: "Deploy." });
    const said = (at: number) => ({ lastMessage: { text: "## Plan\n\nRunning tests.", at } });
    expect(threadOverviewOf(working, facts("working", { todo, ...said(120) })).headline).toBe(
      "Fix the redirect",
    );
    expect(threadOverviewOf(working, facts("working", said(120))).headline).toBe("Plan");
    expect(threadOverviewOf(working, facts("working", said(80))).headline).toBe("Deploy.");
  });

  it("keeps little of a thread nobody works in anymore", () => {
    const overview = threadOverviewOf(
      report("settled"),
      facts("idle", {
        lastMessage: { text: "word ".repeat(200), at: 1 },
        asked: { text: "Fix it", at: 1 },
        todo: { done: 1, total: 2, steps: [] },
        changes: { files: 2, additions: 3, deletions: 4 },
      }),
    );
    expect(overview).toMatchObject({ state: "settled", since: 50, asked: null, todo: null });
    expect(overview.lastMessage!.text.length).toBeLessThanOrEqual(301);
    expect(overview.changes).toEqual({ files: 2, additions: 3, deletions: 4 });
  });
});

describe("excerpts", () => {
  it("cuts at a word and closes an open code block", () => {
    expect(excerpt("  one two  ", 20)).toBe("one two");
    expect(excerpt("one two three four", 12)).toBe("one two…");
    expect(excerpt("```ts\nconst a = 1;\nconst b = 2;\n```", 20)).toMatch(/…\n```$/);
  });

  it("finds the first line of prose", () => {
    expect(firstProseLine("```sh\nvp i\n```\n\n---\n- **Fixed** the `login`.\nMore")).toBe(
      "**Fixed** the `login`.",
    );
    expect(firstProseLine("| a | b |\n")).toBeNull();
    expect(firstProseLine(null)).toBeNull();
  });
});
