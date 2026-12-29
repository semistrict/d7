import type { CloudProject } from "@t3tools/contracts/cloudProjects";
import { describe, expect, it } from "vite-plus/test";
import {
  createSharedThreadProjectLookup,
  filterSharedThreads,
  isOwnSharedThread,
  type LocalSharedThreadProjectLike,
  type SharedThreadLike,
} from "./sharedThreads.ts";

const SAMPLE_FAVICON =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

const cloudProjects: ReadonlyArray<CloudProject> = [
  {
    id: "prj_rekernel",
    orgId: "org_1",
    title: "rekernel",
    description: "",
    repoCanonicalKey: "github.com/semistrict/rekernel",
    repoFullName: "semistrict/rekernel",
    defaultBranch: "main",
    remoteUrl: "https://github.com/semistrict/rekernel.git",
    projectIcon: { kind: "monogram", text: "RL", color: "blue" },
    faviconDataUrl: null,
    scripts: [],
    defaultThreadEnvMode: null,
    archivedAt: null,
    createdByUserId: "usr_alice",
    createdAt: 1,
    updatedAt: 1,
    checkouts: [
      {
        id: "prj_rekernel:env_alice:p_rk_alice",
        cloudProjectId: "prj_rekernel",
        environmentId: "env_alice",
        localProjectId: "p_rk_alice",
        ownerUserId: "usr_alice",
        ownerDisplayName: "Alice",
        machineLabel: "Mac",
        workspaceRoot: "/src/rekernel",
        repoCanonicalKey: "github.com/semistrict/rekernel",
        repoFullName: "semistrict/rekernel",
        defaultBranch: "main",
        bindingSource: "auto_repo",
        updatedAt: 1,
      },
    ],
  },
  {
    id: "prj_cladefs",
    orgId: "org_1",
    title: "cladefs",
    description: "",
    repoCanonicalKey: "github.com/semistrict/cladefs",
    repoFullName: "semistrict/cladefs",
    defaultBranch: "main",
    remoteUrl: "https://github.com/semistrict/cladefs.git",
    projectIcon: null,
    faviconDataUrl: SAMPLE_FAVICON,
    scripts: [],
    defaultThreadEnvMode: null,
    archivedAt: null,
    createdByUserId: "usr_bob",
    createdAt: 1,
    updatedAt: 1,
    checkouts: [],
  },
];

const localProjects: ReadonlyArray<LocalSharedThreadProjectLike> = [
  {
    environmentId: "env_alice",
    id: "p_rk_alice",
    title: "rekernel",
    workspaceRoot: "/src/rekernel",
    repositoryIdentity: {
      canonicalKey: "github.com/semistrict/rekernel",
      owner: "semistrict",
      name: "rekernel",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "https://github.com/semistrict/rekernel.git",
      },
    },
  },
];

const threads: ReadonlyArray<SharedThreadLike> = [
  {
    threadId: "thr_self",
    environmentId: "env_alice",
    title: "My own thread",
    ownerUserId: "usr_alice",
    ownerDisplayName: "Alice",
    myRole: "owner",
    projectId: "p_rk_alice",
    projectRepoKey: "github.com/semistrict/rekernel",
  },
  {
    threadId: "thr_bob_rekernel",
    environmentId: "env_bob",
    title: "Fix rekernel MMU",
    ownerUserId: "usr_bob",
    ownerDisplayName: "Bob",
    myRole: "view",
    projectId: "p_rk_bob",
    projectTitle: "rekernel",
    projectRepoKey: "github.com/semistrict/rekernel",
  },
  {
    threadId: "thr_carol_cladefs",
    environmentId: "env_carol",
    title: "CladeFS soak test",
    ownerUserId: "usr_carol",
    ownerDisplayName: "Carol",
    myRole: "collaborate",
    cloudProjectId: "prj_cladefs",
    projectTitle: "cladefs",
  },
];

describe("sharedThreads", () => {
  it("excludes owned threads and resolves remote project icon and favicon metadata", () => {
    expect(isOwnSharedThread(threads[0]!, "usr_alice")).toBe(true);
    expect(isOwnSharedThread(threads[1]!, "usr_alice")).toBe(false);

    const lookup = createSharedThreadProjectLookup(cloudProjects, localProjects);
    const rekernelMeta = lookup.resolve(threads[1]!);
    expect(rekernelMeta.projectIcon).toEqual({ kind: "monogram", text: "RL", color: "blue" });
    expect(rekernelMeta.localProject?.id).toBe("p_rk_alice");

    const cladefsMeta = lookup.resolve(threads[2]!);
    expect(cladefsMeta.projectIcon).toBeNull();
    expect(cladefsMeta.projectFaviconDataUrl).toBe(SAMPLE_FAVICON);
    expect(cladefsMeta.localProject).toBeNull();
  });

  it("filters shared threads by project scope across machines and by search query", () => {
    const lookup = createSharedThreadProjectLookup(cloudProjects, localProjects);

    expect(
      filterSharedThreads(threads, {
        selfUserId: "usr_alice",
        lookup,
        cloudProjects,
      }).map((t) => t.threadId),
    ).toEqual(["thr_bob_rekernel", "thr_carol_cladefs"]);

    expect(
      filterSharedThreads(threads, {
        selfUserId: "usr_alice",
        lookup,
        cloudProjects,
        scopedProjects: localProjects,
        scopedProjectKeys: new Set(["env_alice:p_rk_alice"]),
      }).map((t) => t.threadId),
    ).toEqual(["thr_bob_rekernel"]);

    expect(
      filterSharedThreads(threads, {
        selfUserId: "usr_alice",
        lookup,
        cloudProjects,
        searchQuery: "carol soak",
      }).map((t) => t.threadId),
    ).toEqual(["thr_carol_cladefs"]);
  });
});
