import type { QueryCacheAdapter } from "@lunora/client";
import type { CloudProject } from "@t3tools/contracts/cloudProjects";
import { describe, expect, it } from "vite-plus/test";
import { reconcileCloudAndLocalProjects } from "./cloudProjects.ts";
import { CloudProjectsCache } from "./cloudProjectsCache.ts";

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

function makeProject(
  overrides: Partial<CloudProject> & { id: string; title: string },
): CloudProject {
  return {
    orgId: "org_1",
    description: "",
    repoCanonicalKey: null,
    repoFullName: null,
    defaultBranch: null,
    remoteUrl: null,
    projectIcon: null,
    scripts: [],
    defaultThreadEnvMode: null,
    archivedAt: null,
    createdByUserId: "u_1",
    createdAt: 100,
    updatedAt: 100,
    syncRevision: 1,
    checkouts: [],
    ...overrides,
  };
}

describe("CloudProjectsCache", () => {
  it("hydrates from local storage, applies optimistic updates, commits, and rolls back on error", async () => {
    const { storage } = memoryStorage();
    let ticks = 0;
    let now = 1_000;

    const first = new CloudProjectsCache({
      userId: "u_1",
      orgId: "org_1",
      storage,
      now: () => now,
      notify: () => {
        ticks += 1;
      },
    });
    const base = makeProject({
      id: "prj_1",
      title: "D7",
      repoCanonicalKey: "github.com/semistrict/d7",
      repoFullName: "semistrict/d7",
      syncRevision: 5,
    });
    first.snapshot([base]);
    await Promise.resolve();
    first.close();

    // New session restores immediately from local-first storage.
    const cache = new CloudProjectsCache({
      userId: "u_1",
      orgId: "org_1",
      storage,
      now: () => now,
      notify: () => {
        ticks += 1;
      },
    });
    await cache.restored;
    expect(cache.list.map((p) => p.id)).toEqual(["prj_1"]);
    expect(cache.maxSyncRevision).toBe(5);

    // Optimistic update shows immediately and rolls back cleanly on failure.
    now = 2_000;
    const failedUpdate = cache.beginOptimisticUpdate("prj_1", { title: "D7 Optimistic" });
    expect(cache.list[0]?.title).toBe("D7 Optimistic");
    expect(cache.hasPendingOptimisticMutations).toBe(true);
    failedUpdate.rollback();
    expect(cache.list[0]?.title).toBe("D7");
    expect(cache.hasPendingOptimisticMutations).toBe(false);

    // Optimistic create survives an unrelated snapshot and settles on commit.
    now = 3_000;
    const created = cache.beginOptimisticCreate({ title: "Hotbed" });
    expect(cache.list.map((p) => p.title)).toContain("Hotbed");
    cache.snapshot([base]);
    expect(cache.list.map((p) => p.title)).toContain("Hotbed");
    created.commit(
      makeProject({
        id: "prj_2",
        title: "Hotbed",
        updatedAt: 3_100,
        syncRevision: 6,
      }),
    );
    expect(cache.list.map((p) => p.id)).toEqual(["prj_2", "prj_1"]);

    // Older syncRevision does not clobber newer confirmed state.
    cache.upsert({ ...base, title: "Stale D7", syncRevision: 2 });
    expect(cache.list.find((p) => p.id === "prj_1")?.title).toBe("D7");

    // clearPersisted removes local cache on sign-out.
    cache.clearPersisted();
    expect(cache.list).toEqual([]);
    expect(ticks).toBeGreaterThan(0);
  });

  it("reconciles local checkouts by explicit binding first and canonical repo second", () => {
    const p1 = makeProject({
      id: "prj_d7",
      title: "D7",
      repoCanonicalKey: "github.com/semistrict/d7",
      repoFullName: "semistrict/d7",
    });
    const p2 = makeProject({
      id: "prj_notes",
      title: "Notes",
      checkouts: [
        {
          id: "prj_notes:env_1:local_notes",
          cloudProjectId: "prj_notes",
          environmentId: "env_1",
          localProjectId: "local_notes",
          ownerUserId: "u_1",
          ownerDisplayName: "Alice",
          machineLabel: "Mac",
          workspaceRoot: "/Users/alice/notes",
          repoCanonicalKey: null,
          repoFullName: null,
          defaultBranch: null,
          bindingSource: "manual",
          updatedAt: 100,
        },
      ],
    });
    const p3 = makeProject({
      id: "prj_remote_only",
      title: "CladeFS",
      repoCanonicalKey: "github.com/semistrict/cladefs",
      repoFullName: "semistrict/cladefs",
    });

    const locals = [
      {
        environmentId: "env_1",
        id: "local_d7",
        title: "d7",
        workspaceRoot: "/Users/alice/src/d7",
        repositoryIdentity: {
          canonicalKey: "github.com/semistrict/d7",
          locator: {
            source: "git-remote" as const,
            remoteName: "origin",
            remoteUrl: "https://github.com/semistrict/d7.git",
          },
        },
      },
      {
        environmentId: "env_1",
        id: "local_notes",
        title: "notes",
        workspaceRoot: "/Users/alice/notes",
        repositoryIdentity: null,
      },
    ];

    const reconciled = reconcileCloudAndLocalProjects([p1, p2, p3], locals);
    expect(reconciled.forLocal(locals[0]!)?.id).toBe("prj_d7");
    expect(reconciled.forLocal(locals[1]!)?.id).toBe("prj_notes");
    expect(reconciled.localCheckoutsFor("prj_d7")).toHaveLength(1);
    expect(reconciled.cloudOnlyProjects.map((p) => p.id)).toEqual(["prj_remote_only"]);
  });
});
