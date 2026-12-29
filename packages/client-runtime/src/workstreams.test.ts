import type { CloudProject } from "@t3tools/contracts/cloudProjects";
import { describe, expect, it } from "vite-plus/test";
import type { LocalProjectLike } from "./cloudProjects.ts";
import type { SharedThreadLike } from "./sharedThreads.ts";
import {
  deriveWorkstreamHoverSummary,
  filterWorkstreams,
  type FilterWorkstreamsThreadLike,
  type LocalWorkstreamThreadShell,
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

describe("deriveWorkstreamHoverSummary", () => {
  it("derives live thread activity, PR totals, and active highlights from real-world detail", () => {
    const workstream: WorkstreamSummary = {
      id: "ws_falsim_cov",
      title: "Falsim coverage & exploration improvements",
      goal: "Optimize Falsim coverage tracking and cladefs integration.",
      status: "active",
      teamId: null,
      teamSlug: null,
      projectRepos: ["semistrict/cladefs"],
      taskCount: 1,
      doneTaskCount: 1,
      readyTaskCount: 0,
      checkCount: 5,
      passingCheckCount: 5,
      failingCheckCount: 0,
      threadCount: 3,
      coordinator: {
        avatarSeed: "workstream-coordinator:ws_falsim_cov",
        threadId: "coord_1",
        environmentId: "env_mac",
        ownerUserId: "usr_ramon",
        ownerDisplayName: "Ramon",
        ownerAvatarUrl: null,
        assignedAt: 100,
        leaseState: "active",
        unreadEventCount: 214,
      },
    };
    const detail: WorkstreamDetail = {
      workstream,
      items: [],
      threads: [
        {
          threadId: "t_ebpf",
          environmentId: "env_mac",
          title: "Add eBPF BTF/JIT bridge",
          branch: "t3/ebpf",
          myRole: "owner",
          report: { status: "idle", finishedAt: 100, pullRequests: [], recap: null },
        },
        {
          threadId: "t_main",
          environmentId: "env_mac",
          title: "Making better use of Falsim",
          branch: "t3/falsim",
          myRole: "owner",
          report: {
            status: "working",
            finishedAt: 200,
            pullRequests: [
              {
                url: "https://github.com/semistrict/cladefs/pull/498",
                repository: "semistrict/cladefs",
                number: 498,
                title: "PR 498",
                state: "open",
                isDraft: false,
                checks: "passing",
                review: null,
              },
              {
                url: "https://github.com/semistrict/cladefs/pull/488",
                repository: "semistrict/cladefs",
                number: 488,
                title: "PR 488",
                state: "merged",
                isDraft: false,
                checks: "passing",
                review: null,
              },
            ],
            recap: null,
          },
        },
        {
          threadId: "t_done",
          environmentId: "env_mac",
          title: "Publish prebuilt binaries",
          branch: null,
          myRole: "owner",
          report: {
            status: "settled",
            finishedAt: 150,
            pullRequests: [
              {
                url: "https://github.com/semistrict/cladefs/pull/488",
                repository: "semistrict/cladefs",
                number: 488,
                title: "PR 488",
                state: "merged",
                isDraft: false,
                checks: "passing",
                review: null,
              },
            ],
            recap: null,
          },
        },
      ],
      coordinatorThread: {
        threadId: "coord_1",
        environmentId: "env_mac",
        title: "Coordinator",
        branch: null,
        myRole: "owner",
        report: { status: "idle", finishedAt: 100, pullRequests: [], recap: null },
      },
    };
    const localShells: ReadonlyArray<LocalWorkstreamThreadShell> = [
      {
        id: "t_ebpf" as LocalWorkstreamThreadShell["id"],
        environmentId: "env_mac" as LocalWorkstreamThreadShell["environmentId"],
        title: "Add eBPF BTF/JIT bridge",
        branch: "t3/ebpf",
        archivedAt: null,
        deletedAt: null,
        handoff: null,
        settledAt: null,
        settledOverride: null,
        runtime: { status: "running" } as LocalWorkstreamThreadShell["runtime"],
        latestRun: null,
        hasPendingApprovals: false,
        hasPendingUserInput: false,
        pendingSubagentRequest: null,
        pendingBackgroundTasks: [],
        limitRecovery: null,
      },
    ];

    const summary = deriveWorkstreamHoverSummary({
      workstream,
      detail,
      localShells,
      connectedEnvironmentIds: new Set(["env_mac"]),
    });

    expect(summary.repos).toEqual({ names: ["semistrict/cladefs"], overflowCount: 0 });
    expect(summary.threads).toEqual({
      total: 3,
      working: 2,
      needsUser: 0,
      failed: 0,
      settled: 1,
      allSettled: false,
    });
    expect(summary.pullRequests).toEqual({
      open: 1,
      merged: 1,
      closed: 0,
      unknown: 0,
      openChecksFailing: 0,
    });
    expect(summary.coordinator).toEqual({
      state: "watching",
      ownerDisplayName: "Ramon",
      queuedEvents: 0,
      currentFocus: null,
    });
    expect(summary.highlights.map((item) => item.title)).toEqual([
      "Add eBPF BTF/JIT bridge",
      "Making better use of Falsim",
    ]);
    expect(summary.focusNote).toBeNull();
  });

  it("compacts same-owner multi-repo lists and surfaces coordinator focus when active with no running items", () => {
    const workstream: WorkstreamSummary = {
      id: "ws_sec",
      title: "Security Minder",
      goal: "Track and drive resolution of security findings.",
      status: "active",
      teamId: null,
      teamSlug: null,
      projectRepos: [
        "semistrict/hotbed",
        "semistrict/d7",
        "semistrict/cladefs",
        "semistrict/falsim",
        "semistrict/rekernel",
        "semistrict/unkernel",
      ],
      taskCount: 19,
      doneTaskCount: 0,
      readyTaskCount: 19,
      threadCount: 0,
      coordinator: {
        avatarSeed: "workstream-coordinator:ws_sec",
        threadId: "t_sec",
        environmentId: null,
        ownerUserId: "usr_ramon",
        ownerDisplayName: "semistrict",
        ownerAvatarUrl: null,
        assignedAt: 1000,
        leaseState: "active",
        unreadEventCount: 18,
        checkpoint: {
          summary: "19 findings filed.",
          currentFocus: "Watching for task claims and fix evidence across 19 open High findings.",
          nextSteps: [],
          openQuestions: [],
          updatedAt: 1000,
          updatedByThreadId: "t_sec",
        },
      },
    };

    const summary = deriveWorkstreamHoverSummary({ workstream });
    expect(summary.repos).toEqual({
      names: ["hotbed", "d7", "cladefs"],
      overflowCount: 3,
    });
    expect(summary.tasks).toEqual({
      total: 19,
      done: 0,
      inProgress: 0,
      inReview: 0,
      ready: 19,
    });
    expect(summary.focusNote).toBe(
      "Watching for task claims and fix evidence across 19 open High findings.",
    );
    expect(summary.isEmpty).toBe(false);
  });

  it("prioritizes needs-you and blocked highlights ahead of in-progress and caps at 3", () => {
    const workstream: WorkstreamSummary = {
      id: "ws_attn",
      title: "Attention needed",
      goal: "",
      status: "active",
      teamId: null,
      teamSlug: "infra",
      projectRepos: ["acme/web", "other/api", "third/cli"],
      taskCount: 2,
      doneTaskCount: 0,
      checkCount: 1,
      passingCheckCount: 0,
      failingCheckCount: 1,
      threadCount: 2,
    };
    const detail: WorkstreamDetail = {
      workstream,
      items: [
        {
          id: "i_check",
          kind: "check",
          title: "CI build",
          body: "",
          status: "failing",
          author: { userId: "u1", displayName: "Alice" },
        },
        {
          id: "i_review",
          kind: "task",
          title: "Review migration plan",
          body: "",
          status: "review",
          author: { userId: "u1", displayName: "Alice" },
        },
        {
          id: "i_prog",
          kind: "task",
          title: "Implement worker pool",
          body: "",
          status: "in_progress",
          author: { userId: "u1", displayName: "Alice" },
        },
      ],
      threads: [
        {
          threadId: "t_needs",
          environmentId: "env_1",
          title: "Approve deploy grant",
          branch: null,
          myRole: "owner",
          report: { status: "needs-user", finishedAt: 100, pullRequests: [], recap: null },
        },
        {
          threadId: "t_work",
          environmentId: "env_1",
          title: "Refactor queue",
          branch: null,
          myRole: "owner",
          report: { status: "working", finishedAt: 100, pullRequests: [], recap: null },
        },
      ],
    };

    const summary = deriveWorkstreamHoverSummary({ workstream, detail });
    expect(summary.repos).toEqual({ names: ["acme/web", "other/api"], overflowCount: 1 });
    expect(summary.tasks.inReview).toBe(1);
    expect(summary.tasks.inProgress).toBe(1);
    expect(summary.highlights.map((h) => [h.kind, h.title])).toEqual([
      ["needs-you", "Approve deploy grant"],
      ["needs-you", "Review migration plan"],
      ["blocked", "CI build"],
    ]);
    expect(summary.highlightsOverflowCount).toBe(2);
  });

  it("marks a blank workstream as empty and hides focusNote on completed workstreams", () => {
    const empty = deriveWorkstreamHoverSummary({
      workstream: {
        id: "ws_empty",
        title: "Fresh",
        goal: "   ",
        status: "active",
        teamId: null,
        teamSlug: null,
      },
    });
    expect(empty.isEmpty).toBe(true);

    const completed = deriveWorkstreamHoverSummary({
      workstream: {
        id: "ws_done",
        title: "Done stream",
        goal: "Shipped it.",
        status: "completed",
        teamId: null,
        teamSlug: null,
        coordinator: {
          avatarSeed: "workstream-coordinator:ws_done",
          threadId: "t_done",
          environmentId: "env_1",
          ownerUserId: "u1",
          ownerDisplayName: "Ramon",
          ownerAvatarUrl: null,
          assignedAt: 100,
          leaseState: "active",
          checkpoint: {
            summary: "Completed.",
            currentFocus: "Complete. No further monitoring required.",
            nextSteps: [],
            openQuestions: [],
            updatedAt: 100,
            updatedByThreadId: "t_done",
          },
        },
      },
    });
    expect(completed.focusNote).toBeNull();
  });

  it("excludes collaborator needs-user from reader count, requires full thread count for allSettled, and skips private coordinator shell fallback", () => {
    const workstream: WorkstreamSummary = {
      id: "ws_privacy",
      title: "Shared rollout",
      goal: "Coordinate rollout.",
      status: "active",
      teamId: null,
      teamSlug: null,
      threadCount: 2,
      coordinator: {
        avatarSeed: "workstream-coordinator:ws_privacy",
        threadId: "coord_private",
        environmentId: "env_1",
        ownerUserId: "u_other",
        ownerDisplayName: "Alice",
        ownerAvatarUrl: null,
        assignedAt: 100,
        leaseState: "active",
      },
    };
    const detail: WorkstreamDetail = {
      workstream,
      items: [],
      threads: [
        {
          threadId: "t_collab",
          environmentId: "env_1",
          title: "Alice thread",
          branch: null,
          myRole: "collaborate",
          ownerDisplayName: "Alice",
          report: { status: "needs-user", finishedAt: 100, pullRequests: [], recap: null },
        },
      ],
      coordinatorThread: {
        threadId: "coord_private",
        environmentId: "env_1",
        title: null,
        branch: null,
        myRole: "none",
        report: null,
      },
    };
    const localShells: ReadonlyArray<LocalWorkstreamThreadShell> = [
      {
        id: "coord_private" as LocalWorkstreamThreadShell["id"],
        environmentId: "env_1" as LocalWorkstreamThreadShell["environmentId"],
        title: "Private coordinator",
        branch: null,
        archivedAt: null,
        deletedAt: null,
        handoff: null,
        settledAt: null,
        settledOverride: null,
        runtime: null,
        latestRun: null,
        hasPendingApprovals: true,
        hasPendingUserInput: false,
        pendingSubagentRequest: null,
        pendingBackgroundTasks: [],
        limitRecovery: null,
      },
    ];

    const summary = deriveWorkstreamHoverSummary({
      workstream,
      detail,
      localShells,
      connectedEnvironmentIds: new Set(["env_1"]),
    });
    expect(summary.threads.needsUser).toBe(0);
    expect(summary.highlights.map((item) => item.kind)).toEqual(["blocked"]);
    expect(summary.coordinator?.state).toBe("watching");

    const partialSettled = deriveWorkstreamHoverSummary({
      workstream: { ...workstream, threadCount: 2 },
      detail: {
        workstream: { ...workstream, threadCount: 2 },
        items: [],
        threads: [
          {
            threadId: "t_own_settled",
            environmentId: "env_1",
            title: "My settled thread",
            branch: null,
            myRole: "owner",
            report: { status: "settled", finishedAt: 100, pullRequests: [], recap: null },
          },
        ],
      },
    });
    expect(partialSettled.threads.total).toBe(2);
    expect(partialSettled.threads.settled).toBe(1);
    expect(partialSettled.threads.allSettled).toBe(false);
  });
});
