import type { HotbedReview } from "@t3tools/contracts/hotbed";
import { describe, expect, it } from "vite-plus/test";

import {
  appendHotbedFindingFeedbackToDraft,
  canonicalHotbedRepo,
  formatHotbedFindingFeedbackPrompt,
  formatHotbedReviewLocation,
  groupHotbedReviewsByPullRequest,
  hotbedFindingActionLabel,
  hotbedFindingAvailableActions,
  hotbedReviewCommitRange,
  hotbedReviewCountsSummary,
  hotbedReviewTriageSummary,
  matchHotbedReviewToSubagent,
  resolveHotbedFindingFeedbackEligibility,
  resolveHotbedReviewTargetThreadId,
  sortHotbedFindings,
} from "./hotbedReviews.ts";

function makeReview(overrides: Partial<HotbedReview> = {}): HotbedReview {
  return {
    id: 2090,
    project: "falsim",
    repo: "github.com/semistrict/falsim",
    title: "ReplaceNode wiped-disk replacement",
    base: "8e21655b911733dd",
    head: "675d63aa981f535c",
    branch: "t3/falsim-replacenode",
    state: "done",
    summary: "Eight important findings.",
    model: "gpt-6.3-astra",
    requestedAt: 1_000,
    updatedAt: 2_000,
    cockpitUrl: "https://hotbed.semistrict.com/reviews/2090",
    counts: {
      important: 8,
      preExisting: 1,
      nits: 1,
      open: 0,
      accepted: 9,
      responses: 0,
    },
    reviewers: [
      {
        id: 1,
        model: "gpt-6.3-astra",
        t3codeThreadId: "thread:subagent-1",
        state: "done",
        findingsCount: 10,
      },
    ],
    findings: [],
    ...overrides,
  };
}

describe("hotbedReviews", () => {
  it("normalizes git remotes to canonical host/owner/repo", () => {
    expect(canonicalHotbedRepo("git@github.com:Semistrict/Falsim.git")).toBe(
      "github.com/semistrict/falsim",
    );
    expect(canonicalHotbedRepo("https://github.com/semistrict/falsim.git/")).toBe(
      "github.com/semistrict/falsim",
    );
    expect(canonicalHotbedRepo("github.com/semistrict/falsim")).toBe(
      "github.com/semistrict/falsim",
    );
    expect(canonicalHotbedRepo("not-a-repo")).toBeNull();
  });

  it("formats finding counts, triage status, commit range, and locations", () => {
    const review = makeReview();
    expect(hotbedReviewCountsSummary(review)).toBe("8 important · 1 pre-existing · 1 nit");
    expect(hotbedReviewTriageSummary(review)).toBe("9 accepted");
    expect(hotbedReviewCommitRange(review)).toBe("8e21655..675d63a");
    expect(
      formatHotbedReviewLocation({ path: "crates/vmm/cluster.rs", startLine: 10, endLine: 20 }),
    ).toBe("crates/vmm/cluster.rs:10-20");
    expect(
      formatHotbedReviewLocation({ path: "crates/vmm/cluster.rs", startLine: 10, endLine: 10 }),
    ).toBe("crates/vmm/cluster.rs:10");

    const clean = makeReview({
      state: "closed",
      counts: { important: 0, preExisting: 0, nits: 0, open: 0, accepted: 0, responses: 0 },
    });
    expect(hotbedReviewCountsSummary(clean)).toBe("No findings");
    expect(hotbedReviewTriageSummary(clean)).toBeNull();
  });

  it("matches subagents by reviewer t3codeThreadId and falls back to legacy title ID", () => {
    const reviewWithThread = makeReview();
    const legacyReview = makeReview({
      id: 1500,
      reviewers: [{ id: 1, model: "claude-opus-5-5", state: "done", findingsCount: 0 }],
    });
    expect(
      matchHotbedReviewToSubagent(
        [reviewWithThread, legacyReview],
        "thread:subagent-1",
        "Unrelated title",
      )?.id,
    ).toBe(2090);
    expect(
      matchHotbedReviewToSubagent(
        [reviewWithThread, legacyReview],
        "thread:other",
        "Hotbed review #1500: Legacy pass",
      )?.id,
    ).toBe(1500);
    expect(
      matchHotbedReviewToSubagent(
        [reviewWithThread],
        "thread:other",
        "Hotbed review #2090: Different subagent",
      ),
    ).toBeNull();
  });

  it("disambiguates follow-up reviews sharing the same child thread", () => {
    const older = makeReview({
      id: 10,
      requestedAt: 100_000,
      reviewers: [
        {
          id: 1,
          model: "gpt-6.3-astra",
          t3codeThreadId: "thread:shared-reviewer",
          state: "done",
          startedAt: 101_000,
          endedAt: 150_000,
          findingsCount: 2,
        },
      ],
    });
    const newer = makeReview({
      id: 11,
      requestedAt: 500_000,
      reviewers: [
        {
          id: 1,
          model: "gpt-6.3-astra",
          t3codeThreadId: "thread:shared-reviewer",
          state: "done",
          startedAt: 501_000,
          endedAt: 550_000,
          findingsCount: 1,
        },
      ],
    });
    // Reviews sorted newest-first: explicit title ID must beat newest-first order.
    expect(
      matchHotbedReviewToSubagent(
        [newer, older],
        "thread:shared-reviewer",
        "Hotbed review #10: Round 1",
      )?.id,
    ).toBe(10);
    expect(
      matchHotbedReviewToSubagent(
        [newer, older],
        "thread:shared-reviewer",
        "Hotbed review #11: Round 2",
      )?.id,
    ).toBe(11);
    // Without an explicit ID in the title, task time window disambiguates.
    expect(
      matchHotbedReviewToSubagent([newer, older], "thread:shared-reviewer", "Review pass", {
        startedAtMs: 100_000,
        completedAtMs: 160_000,
      })?.id,
    ).toBe(10);
    // Without title ID or timing, ambiguous follow-ups return null rather than misattributing.
    expect(
      matchHotbedReviewToSubagent([newer, older], "thread:shared-reviewer", "Review pass"),
    ).toBeNull();
  });

  it("groups reviews by matching PR head repo/branch and leaves unresolved links unmatched", () => {
    const prReview = makeReview({ id: 2090, branch: "t3/falsim-replacenode", requestedAt: 200 });
    const forkReview = makeReview({
      id: 2091,
      repo: "github.com/contributor/falsim",
      branch: "main",
      requestedAt: 250,
    });
    const otherBranchReview = makeReview({ id: 2088, branch: "main", requestedAt: 100 });
    const unresolvedPr = {
      key: "github.com/semistrict/falsim#99",
      number: 99,
      host: "github.com",
      repository: "semistrict/falsim",
      url: "https://github.com/semistrict/falsim/pull/99",
      headBranch: null,
    };
    const forkPr = {
      key: "github.com/semistrict/falsim#42",
      number: 42,
      host: "github.com",
      repository: "semistrict/falsim",
      headRepository: "contributor/falsim",
      url: "https://github.com/semistrict/falsim/pull/42",
      headBranch: "main",
    };
    const pr = {
      key: "github.com/semistrict/falsim#41",
      number: 41,
      host: "github.com",
      repository: "semistrict/falsim",
      url: "https://github.com/semistrict/falsim/pull/41",
      headBranch: "t3/falsim-replacenode",
    };
    const groups = groupHotbedReviewsByPullRequest(
      [otherBranchReview, prReview, forkReview],
      [unresolvedPr, forkPr, pr],
    );
    expect(groups).toHaveLength(3);
    expect(groups[0]?.pullRequest?.number).toBe(42);
    expect(groups[0]?.reviews.map((r) => r.id)).toEqual([2091]);
    expect(groups[1]?.pullRequest?.number).toBe(41);
    expect(groups[1]?.reviews.map((r) => r.id)).toEqual([2090]);
    expect(groups[2]?.pullRequest).toBeNull();
    expect(groups[2]?.reviews.map((r) => r.id)).toEqual([2088]);
  });

  it("sorts unresolved and important findings first", () => {
    const sorted = sortHotbedFindings([
      { id: 1, title: "Fixed important", severity: "important", decision: "fixed", locations: [] },
      { id: 2, title: "Open nit", severity: "nit", decision: "open", locations: [] },
      { id: 3, title: "Open important", severity: "important", decision: "open", locations: [] },
    ]);
    expect(sorted.map((f) => f.id)).toEqual([3, 2, 1]);
  });

  it("offers triage actions for unresolved findings and reopen actions for decided findings", () => {
    expect(hotbedFindingAvailableActions({ decision: "open" })).toEqual([
      "wont_fix",
      "fix",
      "defer",
      "verify",
    ]);
    expect(hotbedFindingAvailableActions({ decision: "accepted" })).toEqual([
      "wont_fix",
      "fix",
      "defer",
      "verify",
    ]);
    expect(hotbedFindingAvailableActions({ decision: "wont_fix" })).toEqual(["reopen", "fix"]);
    expect(hotbedFindingAvailableActions({ decision: "fixed" })).toEqual(["reopen", "fix"]);
    expect(hotbedFindingActionLabel("wont_fix")).toBe("Ignore");
    expect(hotbedFindingActionLabel("reopen")).toBe("Reopen");
  });

  it("formats standard, freeform, and combined finding feedback prompts", () => {
    const review = { id: 2090 };
    const finding = {
      id: 5,
      title: "Node 20 cannot load even plain JavaScript workloads",
      locations: [{ path: "sdk/ts/sdk/src/runner.ts", startLine: 112, endLine: 119 }],
    };

    expect(formatHotbedFindingFeedbackPrompt({ review, finding })).toBeNull();
    expect(formatHotbedFindingFeedbackPrompt({ review, finding, note: "   " })).toBeNull();

    expect(formatHotbedFindingFeedbackPrompt({ review, finding, action: "wont_fix" })).toBe(
      'Hotbed review #2090, finding #5 ("Node 20 cannot load even plain JavaScript workloads", sdk/ts/sdk/src/runner.ts:112-119): Ignore / won\'t fix.',
    );

    expect(
      formatHotbedFindingFeedbackPrompt({
        review,
        finding,
        action: "wont_fix",
        note: "We only support Node 22+",
      }),
    ).toBe(
      'Hotbed review #2090, finding #5 ("Node 20 cannot load even plain JavaScript workloads", sdk/ts/sdk/src/runner.ts:112-119): Ignore / won\'t fix. We only support Node 22+',
    );

    expect(
      formatHotbedFindingFeedbackPrompt({
        review,
        finding: { id: 7, title: "Missing test", locations: [] },
        note: "Cover the retry path too",
      }),
    ).toBe('Hotbed review #2090, finding #7 ("Missing test"): Cover the retry path too');
  });

  it("appends finding feedback lines cleanly and skips exact duplicates", () => {
    const lineA = 'Hotbed review #2090, finding #5 ("Node 20"): Ignore / won\'t fix.';
    const lineB = 'Hotbed review #2090, finding #2 ("CI checks"): Defer this finding for later.';

    expect(appendHotbedFindingFeedbackToDraft("", lineA)).toBe(lineA);
    expect(appendHotbedFindingFeedbackToDraft(lineA, lineA)).toBe(lineA);
    expect(appendHotbedFindingFeedbackToDraft(lineA, lineB)).toBe(`${lineA}\n${lineB}`);
    expect(appendHotbedFindingFeedbackToDraft("Please check these:", lineA)).toBe(
      `Please check these:\n\n${lineA}`,
    );
    expect(appendHotbedFindingFeedbackToDraft(`Please check these:\n\n${lineA}`, lineA)).toBe(
      `Please check these:\n\n${lineA}`,
    );
  });

  it("gates Send on verified server threads while allowing Add on local drafts", () => {
    expect(
      resolveHotbedFindingFeedbackEligibility({
        hasTarget: true,
        canOperate: true,
        hasServerThread: true,
        composerClosed: false,
      }),
    ).toEqual({ canAdd: true, canSend: true });

    expect(
      resolveHotbedFindingFeedbackEligibility({
        hasTarget: true,
        canOperate: true,
        hasServerThread: false,
        isLocalDraft: true,
        composerClosed: false,
      }),
    ).toEqual({ canAdd: true, canSend: false });

    expect(
      resolveHotbedFindingFeedbackEligibility({
        hasTarget: true,
        canOperate: true,
        hasServerThread: false,
        isLocalDraft: false,
        composerClosed: false,
      }),
    ).toEqual({ canAdd: false, canSend: false });

    expect(
      resolveHotbedFindingFeedbackEligibility({
        hasTarget: true,
        canOperate: true,
        hasServerThread: true,
        composerClosed: true,
      }),
    ).toEqual({ canAdd: false, canSend: false });
  });

  it("resolves unambiguous PR review target threads without guessing across multiple threads", () => {
    expect(
      resolveHotbedReviewTargetThreadId(
        { implementerThreadId: "t-impl", requestedThreadId: "t-req" },
        ["t-other", "t-impl"],
      ),
    ).toBe("t-impl");
    expect(
      resolveHotbedReviewTargetThreadId({ requestedThreadId: "t-req" }, ["t-other", "t-req"]),
    ).toBe("t-req");
    expect(resolveHotbedReviewTargetThreadId({}, ["t-only"])).toBe("t-only");
    expect(resolveHotbedReviewTargetThreadId({}, ["t-a", "t-b"])).toBeNull();
    expect(resolveHotbedReviewTargetThreadId({}, [])).toBeNull();
  });
});
