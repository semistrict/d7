import type { HotbedReview } from "@t3tools/contracts/hotbed";
import { describe, expect, it } from "vite-plus/test";

import {
  canonicalHotbedRepo,
  formatHotbedReviewLocation,
  groupHotbedReviewsByPullRequest,
  hotbedReviewCommitRange,
  hotbedReviewCountsSummary,
  hotbedReviewTriageSummary,
  matchHotbedReviewToSubagent,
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

  it("groups reviews by matching PR and keeps non-PR reviews separate", () => {
    const prReview = makeReview({ id: 2090, branch: "t3/falsim-replacenode", requestedAt: 200 });
    const otherBranchReview = makeReview({ id: 2088, branch: "main", requestedAt: 100 });
    const pr = {
      key: "github.com/semistrict/falsim#41",
      number: 41,
      host: "github.com",
      repository: "semistrict/falsim",
      url: "https://github.com/semistrict/falsim/pull/41",
      headBranch: "t3/falsim-replacenode",
    };
    const groups = groupHotbedReviewsByPullRequest([otherBranchReview, prReview], [pr]);
    expect(groups).toHaveLength(2);
    expect(groups[0]?.pullRequest?.number).toBe(41);
    expect(groups[0]?.reviews.map((r) => r.id)).toEqual([2090]);
    expect(groups[1]?.pullRequest).toBeNull();
    expect(groups[1]?.reviews.map((r) => r.id)).toEqual([2088]);
  });

  it("sorts unresolved and important findings first", () => {
    const sorted = sortHotbedFindings([
      { id: 1, title: "Fixed important", severity: "important", decision: "fixed", locations: [] },
      { id: 2, title: "Open nit", severity: "nit", decision: "open", locations: [] },
      { id: 3, title: "Open important", severity: "important", decision: "open", locations: [] },
    ]);
    expect(sorted.map((f) => f.id)).toEqual([3, 2, 1]);
  });
});
