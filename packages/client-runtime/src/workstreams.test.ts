import type { CloudProject } from "@t3tools/contracts/cloudProjects";
import { describe, expect, it } from "vite-plus/test";
import type { LocalProjectLike } from "./cloudProjects.ts";
import type { SharedThreadLike } from "./sharedThreads.ts";
import {
  filterWorkstreams,
  type FilterWorkstreamsThreadLike,
  type WorkstreamDetail,
  type WorkstreamSummary,
} from "./workstreams.ts";

const cloudProjects: ReadonlyArray<CloudProject> = [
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
    faviconDataUrl: null,
    scripts: [],
    defaultThreadEnvMode: null,
    archivedAt: null,
    createdByUserId: "usr_alice",
    createdAt: 1,
    updatedAt: 1,
    checkouts: [
      {
        id: "prj_cladefs:env_mac:p_cladefs",
        cloudProjectId: "prj_cladefs",
        environmentId: "env_mac",
        localProjectId: "p_cladefs",
        ownerUserId: "usr_alice",
        ownerDisplayName: "Alice",
        machineLabel: "Mac",
        workspaceRoot: "/src/fxdax",
        repoCanonicalKey: "github.com/semistrict/cladefs",
        repoFullName: "semistrict/cladefs",
        defaultBranch: "main",
        bindingSource: "auto_repo",
        updatedAt: 1,
      },
    ],
  },
  {
    id: "prj_d7",
    orgId: "org_1",
    title: "d7",
    description: "",
    repoCanonicalKey: "github.com/semistrict/d7",
    repoFullName: "semistrict/d7",
    defaultBranch: "main",
    remoteUrl: "https://github.com/semistrict/d7.git",
    projectIcon: null,
    faviconDataUrl: null,
    scripts: [],
    defaultThreadEnvMode: null,
    archivedAt: null,
    createdByUserId: "usr_alice",
    createdAt: 1,
    updatedAt: 1,
    checkouts: [],
  },
];

const cladefsProject: LocalProjectLike = {
  environmentId: "env_mac",
  id: "p_cladefs",
  title: "cladefs",
  workspaceRoot: "/src/fxdax",
  repositoryIdentity: {
    canonicalKey: "github.com/semistrict/cladefs",
    owner: "semistrict",
    name: "cladefs",
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: "https://github.com/semistrict/cladefs.git",
    },
  },
};

const d7Project: LocalProjectLike = {
  environmentId: "env_mac",
  id: "p_d7",
  title: "d7",
  workspaceRoot: "/src/d7",
  repositoryIdentity: {
    canonicalKey: "github.com/semistrict/d7",
    owner: "semistrict",
    name: "d7",
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: "https://github.com/semistrict/d7.git",
    },
  },
};

const localOnlyProject: LocalProjectLike = {
  environmentId: "env_mac",
  id: "p_local",
  title: "my-local-app",
  workspaceRoot: "/src/my-local-app",
};

const scratchProject: LocalProjectLike = {
  environmentId: "env_mac",
  id: "p_scratch",
  title: "No project",
  workspaceRoot: "/Users/alice/.d7/scratch",
  isScratch: true,
};

const localProjects: ReadonlyArray<LocalProjectLike> = [
  cladefsProject,
  d7Project,
  localOnlyProject,
  scratchProject,
];

function makeWorkstream(
  overrides: Partial<WorkstreamSummary> & { readonly id: string; readonly title: string },
): WorkstreamSummary {
  return {
    goal: "",
    status: "active",
    teamId: null,
    teamSlug: null,
    projectRepos: [],
    ...overrides,
  };
}

const workstreams: ReadonlyArray<WorkstreamSummary> = [
  makeWorkstream({
    id: "ws_falsim",
    title: "Falsim coverage & exploration improvements",
    goal: "Improve SanCov coverage across CladeFS snapshots",
    teamSlug: "kernel",
    projectRepos: ["semistrict/cladefs"],
  }),
  makeWorkstream({
    id: "ws_d7_leaks",
    title: "Fix macOS Secure Input leaks in D7",
    goal: "Eliminate orphaned Secure Input grabs",
    projectRepos: [],
    coordinator: {
      threadId: "thr_coord_leaks",
      environmentId: "env_mac",
      leaseState: "active",
    } as NonNullable<WorkstreamSummary["coordinator"]>,
  }),
  makeWorkstream({
    id: "ws_remote_d7",
    title: "Sidebar filtering polish",
    goal: "Filter workstreams from the sidebar",
    projectRepos: [],
  }),
  makeWorkstream({
    id: "ws_local_only",
    title: "Local experiment",
    goal: "Try local prototype",
    projectRepos: ["my-local-app"],
  }),
  makeWorkstream({
    id: "ws_unscoped",
    title: "General planning",
    goal: "Quarterly roadmap notes",
    projectRepos: [],
  }),
];

const threads: ReadonlyArray<FilterWorkstreamsThreadLike> = [
  { id: "thr_coord_leaks", environmentId: "env_mac", projectId: "p_scratch" },
  { id: "thr_d7_worker", environmentId: "env_mac", projectId: "p_d7" },
];

const detailsById = new Map<string, Pick<WorkstreamDetail, "threads">>([
  [
    "ws_d7_leaks",
    {
      threads: [
        { threadId: "thr_d7_worker", environmentId: "env_mac", title: "Fix leak", branch: null },
      ],
    },
  ],
  [
    "ws_remote_d7",
    {
      threads: [
        {
          threadId: "thr_bob_d7",
          environmentId: "env_bob",
          title: "Remote D7 thread",
          branch: null,
        },
      ],
    },
  ],
]);

const threadAccessById = new Map<string, SharedThreadLike | null>([
  [
    "thr_bob_d7",
    {
      threadId: "thr_bob_d7",
      environmentId: "env_bob",
      title: "Remote D7 thread",
      ownerUserId: "usr_bob",
      ownerDisplayName: "Bob",
      myRole: "collaborate",
      cloudProjectId: "prj_d7",
      projectTitle: "d7",
      linkedWorkstreams: [{ id: "ws_remote_d7", title: "Sidebar filtering polish" }],
    },
  ],
]);

describe("filterWorkstreams", () => {
  it("returns all workstreams when no project filter or search query is active", () => {
    expect(
      filterWorkstreams(workstreams, {
        cloudProjects,
        localProjects,
        detailsById,
        threads,
        threadAccessById,
      }).map((ws) => ws.id),
    ).toEqual(["ws_falsim", "ws_d7_leaks", "ws_remote_d7", "ws_local_only", "ws_unscoped"]);
  });

  it("filters by projectRepos, local linked threads, and remote linked threads", () => {
    expect(
      filterWorkstreams(workstreams, {
        scopedProjects: [cladefsProject],
        scopedProjectKeys: new Set(["env_mac:p_cladefs"]),
        cloudProjects,
        localProjects,
        detailsById,
        threads,
        threadAccessById,
      }).map((ws) => ws.id),
    ).toEqual(["ws_falsim"]);

    expect(
      filterWorkstreams(workstreams, {
        scopedProjects: [d7Project],
        scopedProjectKeys: new Set(["env_mac:p_d7"]),
        cloudProjects,
        localProjects,
        detailsById,
        threads,
        threadAccessById,
      }).map((ws) => ws.id),
    ).toEqual(["ws_d7_leaks", "ws_remote_d7"]);

    expect(
      filterWorkstreams(workstreams, {
        scopedProjects: [localOnlyProject],
        scopedProjectKeys: new Set(["env_mac:p_local"]),
        cloudProjects,
        localProjects,
        detailsById,
        threads,
        threadAccessById,
      }).map((ws) => ws.id),
    ).toEqual(["ws_local_only"]);
  });

  it("matches scratch ('No project') filter for workstreams with scratch threads or no project", () => {
    expect(
      filterWorkstreams(workstreams, {
        scopedProjects: [scratchProject],
        scopedProjectKeys: new Set(["env_mac:p_scratch"]),
        cloudProjects,
        localProjects,
        detailsById,
        threads,
        threadAccessById,
      }).map((ws) => ws.id),
    ).toEqual(["ws_d7_leaks", "ws_unscoped"]);
  });

  it("does not match an owner/repo slug from another org by bare repo name", () => {
    const otherOrgWorkstream = makeWorkstream({
      id: "ws_other_org",
      title: "Other org d7",
      projectRepos: ["other-org/d7"],
    });
    expect(
      filterWorkstreams([otherOrgWorkstream], {
        scopedProjects: [d7Project],
        scopedProjectKeys: new Set(["env_mac:p_d7"]),
        cloudProjects,
        localProjects,
      }),
    ).toEqual([]);
  });

  it("filters by search query across title, goal, team slug, projectRepos, and linked project titles", () => {
    expect(
      filterWorkstreams(workstreams, {
        cloudProjects,
        localProjects,
        detailsById,
        threads,
        threadAccessById,
        searchQuery: "falsim sancov",
      }).map((ws) => ws.id),
    ).toEqual(["ws_falsim"]);

    expect(
      filterWorkstreams(workstreams, {
        cloudProjects,
        localProjects,
        detailsById,
        threads,
        threadAccessById,
        searchQuery: "@kernel",
      }).map((ws) => ws.id),
    ).toEqual(["ws_falsim"]);

    expect(
      filterWorkstreams(workstreams, {
        cloudProjects,
        localProjects,
        detailsById,
        threads,
        threadAccessById,
        searchQuery: "d7",
      }).map((ws) => ws.id),
    ).toEqual(["ws_d7_leaks", "ws_remote_d7"]);
  });

  it("combines project filter and search query", () => {
    expect(
      filterWorkstreams(workstreams, {
        scopedProjects: [d7Project],
        scopedProjectKeys: new Set(["env_mac:p_d7"]),
        cloudProjects,
        localProjects,
        detailsById,
        threads,
        threadAccessById,
        searchQuery: "sidebar",
      }).map((ws) => ws.id),
    ).toEqual(["ws_remote_d7"]);

    expect(
      filterWorkstreams(workstreams, {
        scopedProjects: [cladefsProject],
        scopedProjectKeys: new Set(["env_mac:p_cladefs"]),
        cloudProjects,
        localProjects,
        detailsById,
        threads,
        threadAccessById,
        searchQuery: "secure input",
      }),
    ).toEqual([]);
  });
});
