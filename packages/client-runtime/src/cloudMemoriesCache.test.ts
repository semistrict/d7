import type { QueryCacheAdapter } from "@lunora/client";
import type { CloudMemory } from "@t3tools/contracts/cloudMemories";
import { describe, expect, it } from "vite-plus/test";
import { CloudMemoriesCache, parseCloudMemoryImportJson } from "./cloudMemoriesCache.ts";

type CacheEntry = Parameters<QueryCacheAdapter["put"]>[1];

function memoryStorage() {
  const rows = new Map<string, CacheEntry>();
  const storage: QueryCacheAdapter = {
    async load() {
      return [...rows.entries()].map(([key, entry]) => ({ key, ...entry }));
    },
    async put(key, entry) {
      rows.set(key, entry);
    },
    async remove(key) {
      rows.delete(key);
    },
    async clear() {
      rows.clear();
    },
  };
  return { rows, storage };
}

function makeMemory(overrides: Partial<CloudMemory> & { id: string; slug: string }): CloudMemory {
  return {
    orgId: "org_1",
    summary: "When it applies",
    body: "Follow this rule.",
    rationale: "",
    scope: "org",
    projectId: null,
    targetUserId: null,
    targetUserDisplayName: null,
    whenFiles: [],
    authorUserId: "u_1",
    authorDisplayName: "Alice",
    authorAvatarUrl: null,
    updatedByUserId: "u_1",
    updatedByDisplayName: "Alice",
    revision: 1,
    archivedAt: null,
    archivedReason: null,
    createdAt: 100,
    updatedAt: 100,
    syncRevision: 1,
    ...overrides,
  };
}

describe("CloudMemoriesCache", () => {
  it("hydrates from local storage, supports optimistic CRUD/archive/restore, rollback, and syncRevision ordering", async () => {
    const { storage } = memoryStorage();
    let ticks = 0;
    let now = 1_000;

    const first = new CloudMemoriesCache({
      userId: "u_1",
      orgId: "org_1",
      storage,
      now: () => now,
      notify: () => {
        ticks += 1;
      },
    });
    const base = makeMemory({
      id: "mem_1",
      slug: "no-coauthor",
      syncRevision: 4,
    });
    first.snapshot([base]);
    await Promise.resolve();
    first.close();

    // Restores immediately from local-first storage.
    const cache = new CloudMemoriesCache({
      userId: "u_1",
      orgId: "org_1",
      storage,
      now: () => now,
      notify: () => {
        ticks += 1;
      },
    });
    await cache.restored;
    expect(cache.list.map((m) => m.id)).toEqual(["mem_1"]);
    expect(cache.maxSyncRevision).toBe(4);

    // Optimistic update + rollback.
    now = 2_000;
    const failedUpdate = cache.beginOptimisticUpdate(
      "mem_1",
      { summary: "Optimistic summary" },
      { userId: "u_1", displayName: "Alice" },
    );
    expect(cache.list[0]?.summary).toBe("Optimistic summary");
    expect(cache.hasPendingOptimisticMutations).toBe(true);
    failedUpdate.rollback();
    expect(cache.list[0]?.summary).toBe("When it applies");

    // Optimistic archive & commit.
    now = 2_500;
    const archiveHandle = cache.beginOptimisticArchive("mem_1", "Obsolete");
    expect(cache.list[0]?.archivedAt).toBe(2_500);
    archiveHandle.commit({
      ...base,
      archivedAt: 2_500,
      archivedReason: "Obsolete",
      revision: 2,
      syncRevision: 5,
    });
    expect(cache.list[0]?.archivedReason).toBe("Obsolete");

    // Optimistic restore & commit.
    now = 3_000;
    const restoreHandle = cache.beginOptimisticRestore("mem_1");
    expect(cache.list[0]?.archivedAt).toBeNull();
    restoreHandle.commit({
      ...base,
      archivedAt: null,
      archivedReason: null,
      revision: 3,
      syncRevision: 6,
    });

    // Older syncRevision does not overwrite newer state.
    cache.upsert({ ...base, summary: "Stale summary", syncRevision: 2 });
    expect(cache.list[0]?.summary).toBe("When it applies");

    // Optimistic create survives unrelated snapshot and settles on commit.
    now = 4_000;
    const created = cache.beginOptimisticCreate(
      {
        slug: "for-bob",
        summary: "PR style for Bob",
        body: "Keep PRs short.",
        scope: "user",
        targetUserId: "u_2",
      },
      {
        userId: "u_1",
        displayName: "Alice",
        avatarUrl: null,
        targetUserDisplayName: "Bob",
      },
    );
    expect(cache.list.map((m) => m.slug)).toContain("for-bob");
    created.commit(
      makeMemory({
        id: "mem_2",
        slug: "for-bob",
        scope: "user",
        targetUserId: "u_2",
        targetUserDisplayName: "Bob",
        updatedAt: 4_100,
        syncRevision: 7,
      }),
    );
    expect(cache.list.map((m) => m.id)).toEqual(["mem_2", "mem_1"]);

    // Optimistic delete + commit.
    const delHandle = cache.beginOptimisticDelete("mem_2");
    expect(cache.list.map((m) => m.id)).toEqual(["mem_1"]);
    delHandle.commit();
    expect(cache.list.map((m) => m.id)).toEqual(["mem_1"]);

    cache.clearPersisted();
    expect(cache.list).toEqual([]);
    expect(ticks).toBeGreaterThan(0);
  });

  it("parses Hotbed and plain JSON import payloads while skipping archived entries", () => {
    const parsed = parseCloudMemoryImportJson(
      JSON.stringify({
        memories: [
          {
            slug: "rust-cache",
            summary: "Rust builds",
            body: "Use sccache.",
            project: "cladefs",
            when_files: ["Cargo.toml", "*.rs"],
          },
          {
            slug: "old-rule",
            summary: "Retired",
            body: "Skip me",
            archived_at: "2026-01-01T00:00:00Z",
          },
        ],
      }),
    );
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.entries).toEqual([
        {
          slug: "rust-cache",
          summary: "Rust builds",
          body: "Use sccache.",
          scope: "project",
          projectRepo: "cladefs",
          whenFiles: ["Cargo.toml", "*.rs"],
        },
      ]);
    }

    const bad = parseCloudMemoryImportJson("{not json");
    expect(bad.ok).toBe(false);
  });
});
