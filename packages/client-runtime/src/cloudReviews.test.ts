import type { CloudReview } from "@t3tools/contracts/cloudReviews";
import { describe, expect, it } from "vite-plus/test";

import {
  appendCloudFindingFeedbackToDraft,
  buildCloudReviewPullRequestCandidates,
  canonicalReviewRepo,
  canonicalReviewRepoFromHostAndSlug,
  cloudFindingAvailableActions,
  cloudFindingFeedbackActionLabel,
  cloudFindingIsDeviation,
  cloudFindingIsShortcut,
  cloudFindingKindLabel,
  cloudReviewCommitRange,
  cloudReviewCountsSummary,
  cloudReviewMatchesPullRequest,
  cloudReviewMatchesThread,
  cloudReviewTotalFindings,
  cloudReviewTriageSummary,
  defaultReviewerToModelSelection,
  formatCloudFindingFeedbackPrompt,
  formatCloudReviewLocation,
  groupCloudReviewsByPullRequest,
  matchCloudReviewToSubagent,
  mergeCloudReviews,
  modelSelectionToDefaultReviewer,
  partitionCloudFindings,
  resolveCloudFindingFeedbackEligibility,
  resolveCloudReviewTargetThreadId,
  sortCloudFindings,
} from "./cloudReviews.ts";

function makeReview(overrides: Partial<CloudReview> = {}): CloudReview {
  return {
    id: "rev_2090",
    number: 2090,
    orgId: "org_1",
    repo: "github.com/semistrict/falsim",
    title: "ReplaceNode wiped-disk replacement",
    base: "8e21655b911733dd",
    head: "675d63aa981f535c",
    branch: "t3/falsim-replacenode",
    state: "done",
    summary: "Eight important findings.",
    model: "gpt-6.3-astra",
    requestedAt: 1_798_541_699_983,
    updatedAt: 1_798_542_021_395,
    requestedThreadId: "thread-parent",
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
        t3codeThreadId: "thread-reviewer-1",
        state: "done",
        findingsCount: 10,
      },
    ],
    findings: [],
    ...overrides,
  };
}

describe("cloudReviews", () => {
  it("normalizes git URLs and owner/repo slugs into canonical repo strings", () => {
    expect(canonicalReviewRepo("git@github.com:Semistrict/D7.git")).toBe(
      "github.com/semistrict/d7",
    );
    expect(canonicalReviewRepo("https://github.com/Semistrict/D7.git/")).toBe(
      "github.com/semistrict/d7",
    );
    expect(canonicalReviewRepoFromHostAndSlug("github.com", "Semistrict/D7")).toBe(
      "github.com/semistrict/d7",
    );
    expect(canonicalReviewRepo("not-a-repo")).toBeNull();
  });

  it("formats counts, triage summary, commit ranges, and locations", () => {
    const review = makeReview();
    expect(cloudReviewCountsSummary(review)).toBe("8 important · 1 pre-existing · 1 nit");
    expect(cloudReviewTriageSummary(review)).toBe("9 accepted");
    expect(cloudReviewCommitRange(review)).toBe("8e21655..675d63a");
    expect(
      formatCloudReviewLocation({ path: "crates/vmm/cluster.rs", startLine: 10, endLine: 20 }),
    ).toBe("crates/vmm/cluster.rs:10-20");
    expect(formatCloudReviewLocation({ path: "crates/vmm/cluster.rs", startLine: 10 })).toBe(
      "crates/vmm/cluster.rs:10",
    );
  });

  it("partitions deviation and shortcut findings separately and includes them in counts summary without double-counting", () => {
    const review = makeReview({
      counts: {
        important: 3,
        preExisting: 0,
        nits: 2,
        deviations: 2,
        shortcuts: 2,
        open: 5,
        accepted: 0,
        responses: 0,
      },
      findings: [
        { id: 1, title: "Code bug", severity: "important", decision: "open", locations: [] },
        {
          id: 2,
          kind: "deviation",
          title: "Edited unrequested file",
          severity: "important",
          decision: "open",
          locations: [],
        },
        {
          id: 3,
          kind: "deviation",
          title: "Added extra option",
          severity: "nit",
          decision: "open",
          locations: [],
        },
        {
          id: 4,
          kind: "shortcut",
          title: "Patched around parser instead of refactoring shared helper",
          severity: "important",
          decision: "open",
          locations: [],
        },
        {
          id: 5,
          kind: "shortcut",
          title: "Duplicated retry loop",
          severity: "nit",
          decision: "open",
          locations: [],
        },
      ],
    });
    expect(cloudReviewTotalFindings(review)).toBe(5);
    expect(cloudReviewCountsSummary(review)).toBe("1 important · 2 deviations · 2 shortcuts");

    const singular = makeReview({
      counts: {
        important: 2,
        preExisting: 0,
        nits: 0,
        deviations: 1,
        shortcuts: 1,
        open: 2,
        accepted: 0,
        responses: 0,
      },
      findings: [],
    });
    expect(cloudReviewTotalFindings(singular)).toBe(2);
    expect(cloudReviewCountsSummary(singular)).toBe("1 deviation · 1 shortcut");

    const { codeFindings, deviationFindings, shortcutFindings } = partitionCloudFindings(
      review.findings,
    );
    expect(codeFindings.map((f) => f.id)).toEqual([1]);
    expect(deviationFindings.map((f) => f.id)).toEqual([2, 3]);
    expect(shortcutFindings.map((f) => f.id)).toEqual([4, 5]);
    expect(cloudFindingIsDeviation(deviationFindings[0]!)).toBe(true);
    expect(cloudFindingIsDeviation(codeFindings[0]!)).toBe(false);
    expect(cloudFindingIsShortcut(shortcutFindings[0]!)).toBe(true);
    expect(cloudFindingIsShortcut(codeFindings[0]!)).toBe(false);
    expect(cloudFindingKindLabel("deviation")).toBe("Deviation");
    expect(cloudFindingKindLabel("shortcut")).toBe("Shortcut");
    expect(cloudFindingKindLabel("code")).toBe("Code");
  });

  it("sorts unresolved findings before resolved ones and important before nit", () => {
    const sorted = sortCloudFindings([
      { id: 3, title: "Fixed important", severity: "important", decision: "fixed", locations: [] },
      { id: 2, title: "Open nit", severity: "nit", decision: "open", locations: [] },
      { id: 1, title: "Open important", severity: "important", decision: "open", locations: [] },
      {
        id: 4,
        title: "Accepted pre",
        severity: "pre_existing",
        decision: "accepted",
        locations: [],
      },
    ]);
    expect(sorted.map((f) => f.id)).toEqual([1, 4, 2, 3]);
  });

  it("matches subagent rows by reviewer thread ID, title number, and timing window", () => {
    const r1 = makeReview({
      id: "rev_1",
      number: 1,
      requestedAt: 100_000,
      reviewers: [
        {
          id: 1,
          t3codeThreadId: "child-1",
          state: "done",
          findingsCount: 1,
          startedAt: 101_000,
        },
      ],
    });
    const r2 = makeReview({
      id: "rev_2abc1234-",
      number: 2,
      requestedAt: 500_000,
      reviewers: [
        {
          id: 1,
          t3codeThreadId: "child-1",
          state: "done",
          findingsCount: 0,
          startedAt: 502_000,
        },
      ],
    });
    expect(matchCloudReviewToSubagent([r1], "child-1", "Review pass")).toEqual(r1);
    expect(matchCloudReviewToSubagent([r1, r2], "child-1", "D7 review rev_2abc1234-")).toEqual(r2);
    expect(matchCloudReviewToSubagent([r1, r2], "child-1", "D7 review #2")).toEqual(r2);
    expect(
      matchCloudReviewToSubagent([r1, r2], "child-1", "Second round", {
        startedAtMs: 500_000,
        completedAtMs: 510_000,
      }),
    ).toEqual(r2);
  });

  it("groups reviews by matching pull request including owner/repo fallback", () => {
    const prs = buildCloudReviewPullRequestCandidates(
      [
        {
          host: "github.com",
          repository: "semistrict/d7",
          number: 42,
          url: "https://github.com/semistrict/d7/pull/42",
          snapshot: { headBranch: "feat/reviews" },
        },
      ],
      (link) => `${link.host}/${link.repository}#${link.number}`,
    );
    const attached = makeReview({
      id: "rev_a",
      number: 10,
      repo: "semistrict/d7",
      branch: "feat/reviews",
    });
    const unattached = makeReview({
      id: "rev_b",
      number: 9,
      repo: "github.com/semistrict/d7",
      branch: "other-branch",
    });
    const groups = groupCloudReviewsByPullRequest([attached, unattached], prs);
    expect(groups).toHaveLength(2);
    expect(groups[0]?.pullRequest?.number).toBe(42);
    expect(groups[0]?.reviews.map((r) => r.number)).toEqual([10]);
    expect(groups[1]?.pullRequest).toBeNull();
    expect(groups[1]?.reviews.map((r) => r.number)).toEqual([9]);
  });

  it("offers standard triage actions based on finding decision", () => {
    expect(cloudFindingAvailableActions({ decision: "open" })).toEqual([
      "wont_fix",
      "fix",
      "defer",
      "verify",
    ]);
    expect(cloudFindingAvailableActions({ decision: "accepted" })).toEqual([
      "wont_fix",
      "fix",
      "defer",
      "verify",
    ]);
    expect(cloudFindingAvailableActions({ decision: "wont_fix" })).toEqual(["reopen", "fix"]);
    expect(cloudFindingAvailableActions({ decision: "fixed" })).toEqual(["reopen", "fix"]);
    expect(cloudFindingFeedbackActionLabel("wont_fix")).toBe("Ignore");
    expect(cloudFindingFeedbackActionLabel("reopen")).toBe("Reopen");
  });

  it("formats finding feedback combining standard action and freeform note", () => {
    const review = { id: "rev_7sOS5e29C85MJYxn" };
    const finding = {
      id: 7,
      title: "  ReplaceNode wipes disk  ",
      locations: [{ path: "crates/vmm/cluster.rs", startLine: 10, endLine: 20 }],
    };

    expect(formatCloudFindingFeedbackPrompt({ review, finding })).toBeNull();
    expect(formatCloudFindingFeedbackPrompt({ review, finding, note: "   " })).toBeNull();

    expect(formatCloudFindingFeedbackPrompt({ review, finding, action: "wont_fix" })).toBe(
      'Review rev_7sOS5e29C85MJYxn, finding F7 ("ReplaceNode wipes disk", crates/vmm/cluster.rs:10-20): Ignore / won\'t fix.',
    );

    expect(
      formatCloudFindingFeedbackPrompt({
        review,
        finding,
        action: "wont_fix",
        note: "Intended behavior for tests.",
      }),
    ).toBe(
      'Review rev_7sOS5e29C85MJYxn, finding F7 ("ReplaceNode wipes disk", crates/vmm/cluster.rs:10-20): Ignore / won\'t fix. Intended behavior for tests.',
    );

    expect(
      formatCloudFindingFeedbackPrompt({
        review,
        finding: { id: 8, title: "Edge case", locations: [] },
        note: "Add a regression test too.",
      }),
    ).toBe('Review rev_7sOS5e29C85MJYxn, finding F8 ("Edge case"): Add a regression test too.');
  });

  it("appends finding feedback cleanly and deduplicates identical lines", () => {
    const line1 = 'Review rev_7sOS5e29C85MJYxn, finding F1 ("A"): Ignore / won\'t fix.';
    const line2 = 'Review rev_7sOS5e29C85MJYxn, finding F2 ("B"): Fix this finding.';

    expect(appendCloudFindingFeedbackToDraft("", line1)).toBe(line1);
    expect(appendCloudFindingFeedbackToDraft(line1, line1)).toBe(line1);
    expect(appendCloudFindingFeedbackToDraft(line1, line2)).toBe(`${line1}\n${line2}`);
    expect(appendCloudFindingFeedbackToDraft("Please check these:", line1)).toBe(
      `Please check these:\n\n${line1}`,
    );
    expect(appendCloudFindingFeedbackToDraft(`Please check these:\n\n${line1}`, line2)).toBe(
      `Please check these:\n\n${line1}\n${line2}`,
    );
  });

  it("gates direct send on verified server thread and composer availability", () => {
    expect(
      resolveCloudFindingFeedbackEligibility({
        hasTarget: true,
        canOperate: true,
        hasServerThread: true,
        composerClosed: false,
      }),
    ).toEqual({ canAdd: true, canSend: true });

    expect(
      resolveCloudFindingFeedbackEligibility({
        hasTarget: true,
        canOperate: true,
        hasServerThread: false,
        isLocalDraft: true,
        composerClosed: false,
      }),
    ).toEqual({ canAdd: true, canSend: false });

    expect(
      resolveCloudFindingFeedbackEligibility({
        hasTarget: true,
        canOperate: true,
        hasServerThread: false,
        isLocalDraft: false,
        composerClosed: false,
      }),
    ).toEqual({ canAdd: false, canSend: false });

    expect(
      resolveCloudFindingFeedbackEligibility({
        hasTarget: true,
        canOperate: false,
        hasServerThread: true,
        composerClosed: false,
      }),
    ).toEqual({ canAdd: false, canSend: false });

    expect(
      resolveCloudFindingFeedbackEligibility({
        hasTarget: true,
        canOperate: true,
        hasServerThread: true,
        composerClosed: true,
      }),
    ).toEqual({ canAdd: false, canSend: false });
  });

  it("resolves unambiguous PR review target thread IDs", () => {
    expect(
      resolveCloudReviewTargetThreadId(
        { implementerThreadId: "t-impl", requestedThreadId: "t-req" },
        ["t-req", "t-impl"],
      ),
    ).toBe("t-impl");
    expect(
      resolveCloudReviewTargetThreadId({ requestedThreadId: "t-req" }, ["t-other", "t-req"]),
    ).toBe("t-req");
    expect(resolveCloudReviewTargetThreadId({}, ["t-only"])).toBe("t-only");
    expect(resolveCloudReviewTargetThreadId({}, ["t-a", "t-b"])).toBeNull();
    expect(resolveCloudReviewTargetThreadId({ implementerThreadId: "t-missing" }, [])).toBeNull();
  });

  it("matches reviews to threads and pull requests and merges by freshest revision", () => {
    const rev = makeReview({
      id: "rev_1",
      requestedThreadId: "t-req",
      implementerThreadId: "t-impl",
      reviewers: [
        { id: 1, model: "gpt-5.4", state: "done", findingsCount: 0, t3codeThreadId: "t-sub" },
      ],
    });
    expect(cloudReviewMatchesThread(rev, "t-req")).toBe(true);
    expect(cloudReviewMatchesThread(rev, "t-impl")).toBe(true);
    expect(cloudReviewMatchesThread(rev, "t-sub")).toBe(true);
    expect(cloudReviewMatchesThread(rev, "t-other")).toBe(false);

    expect(
      cloudReviewMatchesPullRequest(rev, "https://github.com/semistrict/falsim.git", rev.branch),
    ).toBe(true);
    expect(cloudReviewMatchesPullRequest(rev, "semistrict/falsim", rev.branch)).toBe(true);
    expect(cloudReviewMatchesPullRequest(rev, "semistrict/falsim", "other-branch")).toBe(false);

    const stale = makeReview({ id: "rev_1", state: "requested", syncRevision: 1, updatedAt: 100 });
    const fresh = makeReview({ id: "rev_1", state: "done", syncRevision: 2, updatedAt: 90 });
    const merged = mergeCloudReviews([stale], [fresh]);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.state).toBe("done");
  });

  it("round-trips default reviewer config and model selections including options", () => {
    const selection = defaultReviewerToModelSelection({
      providerInstanceId: "codex",
      model: "gpt-5.4",
      options: { reasoningEffort: "high", fast: true, ignored: null },
    });
    expect(selection).toEqual({
      instanceId: "codex",
      model: "gpt-5.4",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "fast", value: true },
      ],
    });
    expect(modelSelectionToDefaultReviewer(selection)).toEqual({
      providerInstanceId: "codex",
      model: "gpt-5.4",
      options: { reasoningEffort: "high", fast: true },
    });
  });
});
