import type { QueryCacheAdapter } from "@lunora/client";
import type { CloudReview } from "@t3tools/contracts/cloudReviews";
import { describe, expect, it } from "vite-plus/test";

import { CloudReviewsCache } from "./cloudReviewsCache.ts";

type CacheEntry = Parameters<QueryCacheAdapter["put"]>[1];

function makeMemoryStorage(): QueryCacheAdapter {
  const map = new Map<string, CacheEntry>();
  return {
    async load() {
      return [...map.entries()].map(([key, entry]) => ({ key, ...entry }));
    },
    async put(key, entry) {
      map.set(key, entry);
    },
    async remove(key) {
      map.delete(key);
    },
    async clear() {
      map.clear();
    },
  };
}

function makeReview(overrides: Partial<CloudReview> = {}): CloudReview {
  return {
    id: "rev_1",
    orgId: "org_1",
    number: 1,
    projectId: "prj_1",
    repo: "github.com/acme/repo",
    branch: "feat/demo",
    base: "abc1234",
    head: "def5678",
    title: "Add feature",
    state: "done",
    reviewers: [],
    findings: [
      {
        id: 1,
        title: "Missing null check",
        severity: "important",
        decision: "open",
        locations: [{ path: "src/app.ts", startLine: 10 }],
      },
    ],
    counts: { important: 1, preExisting: 0, nits: 0, open: 1, accepted: 0, responses: 0 },
    requestedAt: 1000,
    updatedAt: 1000,
    syncRevision: 1,
    ...overrides,
  };
}

describe("CloudReviewsCache", () => {
  it("hydrates from Lunora storage and enforces syncRevision monotonicity", async () => {
    const storage = makeMemoryStorage();
    const first = new CloudReviewsCache({
      userId: "user_1",
      orgId: "org_1",
      notify: () => {},
      storage,
      now: () => 2000,
    });
    first.snapshot([makeReview({ id: "rev_1", number: 1, syncRevision: 5, title: "v5" })]);
    first.upsert(makeReview({ id: "rev_1", number: 1, syncRevision: 3, title: "stale v3" }));
    expect(first.list[0]?.title).toBe("v5");
    expect(first.maxSyncRevision).toBe(5);
    first.close();

    const restored = new CloudReviewsCache({
      userId: "user_1",
      orgId: "org_1",
      notify: () => {},
      storage,
      now: () => 3000,
    });
    await restored.restored;
    expect(restored.list.map((r) => r.title)).toEqual(["v5"]);

    restored.applyDelta([
      makeReview({ id: "rev_2", number: 2, requestedAt: 2000, syncRevision: 6, title: "v6" }),
    ]);
    expect(restored.list.map((r) => r.id)).toEqual(["rev_2", "rev_1"]);
    expect(restored.maxSyncRevision).toBe(6);
  });

  it("applies and rolls back optimistic triage and lifecycle updates", () => {
    const cache = new CloudReviewsCache({
      userId: "user_1",
      orgId: "org_1",
      notify: () => {},
      now: () => 5000,
    });
    cache.snapshot([makeReview()]);

    const triage = cache.beginOptimisticTriage("rev_1", [1], { quickAction: "wont_fix" });
    expect(cache.list[0]?.findings[0]?.decision).toBe("wont_fix");
    expect(cache.list[0]?.findings[0]?.quickAction).toBe("wont_fix");
    triage.rollback();
    expect(cache.list[0]?.findings[0]?.decision).toBe("open");

    const close = cache.beginOptimisticLifecycle("rev_1", "close");
    expect(cache.list[0]?.state).toBe("closed");
    close.commit(makeReview({ state: "closed", closedAt: 5100, syncRevision: 2 }));
    expect(cache.list[0]?.state).toBe("closed");
    expect(cache.maxSyncRevision).toBe(2);
  });
});
