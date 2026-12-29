import type { ThreadRecap } from "@t3tools/contracts/dockyardProtocol";
import type { WorkstreamThreadStatus } from "@t3tools/contracts/workstreams";
import { describe, expect, it } from "vite-plus/test";

import {
  buildWorkstreamBrief,
  formatWorkstreamHandoff,
  workstreamPullRequests,
} from "./workstreamBrief.ts";

const pullRequest = {
  url: "https://forge.example/acme/web/pulls/7",
  repository: "acme/web",
  number: 7,
  title: "New login page",
  state: "open" as const,
  isDraft: false,
  checks: "failing" as const,
  review: "changes-requested" as const,
};
const thread = (
  threadId: string,
  status: WorkstreamThreadStatus,
  recap: Partial<ThreadRecap> = {},
  extra: object = {},
) => ({
  threadId,
  title: threadId,
  myRole: "owner",
  ownerDisplayName: "Alice",
  report: {
    status,
    finishedAt: 1,
    pullRequests: [],
    recap: { turnId: "r", done: null, next: null, blocked: null, needsUser: null, ...recap },
  },
  ...extra,
});

describe("buildWorkstreamBrief", () => {
  it("sorts threads by what they are doing now, not by what an older recap says", () => {
    const asks = { needsUser: "Pick a color.", done: "Built the page." };
    const brief = buildWorkstreamBrief(
      [
        thread("asks", "idle", asks),
        thread("answered", "working", asks),
        thread("of-bob", "idle", asks, { myRole: "collaborate", ownerDisplayName: "Bob" }),
        thread("stuck", "idle", { blocked: "No staging access.", next: "Deploy." }),
        thread("paused", "idle", { next: "Add tests." }),
        thread("over", "settled", { ...asks, blocked: "Old." }),
        thread("quiet-settled", "settled"),
      ],
      [],
    );
    const names = (lines: typeof brief.done) =>
      lines.map(({ title, detail, person }) => [title, detail, person]);
    expect(names(brief.needsYou)).toEqual([["asks", "Pick a color.", null]]);
    expect(names(brief.inProgress)).toEqual([
      ["answered", null, null],
      ["paused", "Add tests.", null],
    ]);
    expect(names(brief.blocked)).toEqual([
      ["of-bob", "Pick a color.", "Bob"],
      ["stuck", "No staging access.", null],
    ]);
    expect(brief.done.map(({ title }) => title)).toEqual([
      "asks",
      "answered",
      "of-bob",
      "over",
      "quiet-settled",
    ]);
  });

  it("lists a pull request that two threads share once, and hands all of it over as text", () => {
    const unread = { ...pullRequest, title: null, state: null, checks: null, review: null };
    const threads = [
      {
        ...thread("a", "working"),
        report: { ...thread("a", "working").report, pullRequests: [unread] },
      },
      {
        ...thread("b", "working"),
        report: { ...thread("b", "working").report, pullRequests: [pullRequest] },
      },
    ];
    expect(workstreamPullRequests(threads)).toEqual([
      {
        ...pullRequest,
        threads: [
          { threadId: "a", title: "a" },
          { threadId: "b", title: "b" },
        ],
      },
    ]);
    expect(formatWorkstreamHandoff({ title: "Login", goal: "" }, threads, [])).toBe(
      [
        "# Login",
        "## In progress\n\n- a (working now)\n- b (working now)",
        "## Pull requests\n\n- acme/web#7 New login page (open, checks failing, review: changes requested) https://forge.example/acme/web/pulls/7",
      ].join("\n\n"),
    );
  });
});
