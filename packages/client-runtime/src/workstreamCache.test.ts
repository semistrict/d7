import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { WorkstreamThreadFacts, WorkstreamThreadStatus } from "@t3tools/contracts/workstreams";
import { threadOverviewOf } from "@t3tools/shared/workstreamThreadOverview";
import { createInMemoryQueryCache } from "@lunora/client";
import { expect, it, vi } from "vite-plus/test";
import {
  WorkstreamCache,
  evictStaleDockyardQueryCaches,
  purgeAllDockyardQueryCaches,
} from "./workstreamCache.ts";
import {
  applyRelativeTaskReorder,
  buildWorkstreamCoordinatorPrompt,
  buildWorkstreamHomeData,
  collectWorkstreamTaskProjectFacets,
  collectWorkstreamTaskTagFacets,
  filterWorkstreamNotes,
  filterWorkstreamTasks,
  overlayLocalWorkstreamThreads,
  partitionWorkstreamTasks,
  planRelativeTaskDragReorder,
  planRelativeTaskMenuMove,
  resolveAllWorkstreamThreadIds,
  resolveWorkstreamCoordinatorAvatarSeed,
  resolveWorkstreamThreadIds,
  type LocalWorkstreamThreadShell,
  type WorkstreamDetail,
  type WorkstreamHomeEntry,
  type WorkstreamItemRecord,
  type WorkstreamLinkedThread,
} from "./workstreams.ts";

const workstream = {
  id: "ws_checkout",
  title: "Checkout",
  goal: "Release",
  status: "active",
  teamId: null,
  teamSlug: null,
} as const;
const task = {
  id: "task",
  kind: "task",
  status: "todo",
  title: "Smoke test",
  author: { userId: "alice", displayName: "Alice" },
  body: "",
} as const;
const detail: WorkstreamDetail = {
  workstream,
  items: [task],
  threads: [
    {
      threadId: "shared",
      environmentId: "env",
      branch: null,
      title: "Shared with Alice",
      ownerUserId: "bob",
      myRole: "view",
    },
  ],
};

it("restores live changes only within their account and organization, excluding shared reports", async () => {
  const storage = createInMemoryQueryCache();
  const options = {
    userId: "alice",
    orgId: "team",
    storage,
    fetchDetail: async () => ({ ok: true, data: detail }) as const,
    notify: () => {},
  };
  const original = new WorkstreamCache(options);
  await original.load(workstream.id);
  original.item(workstream.id, task.id, { ...task, status: "done" });
  original.close();

  const restore = async (userId: string, orgId: string) => {
    const ready = Promise.withResolvers<void>();
    const cache = new WorkstreamCache({ ...options, userId, orgId, notify: ready.resolve });
    await ready.promise;
    return cache;
  };
  expect((await restore("bob", "team")).list).toEqual([]);
  expect((await restore("alice", "another")).list).toEqual([]);
  const restored = await restore("alice", "team");
  expect(restored.list).toEqual([workstream]);
  expect(restored.details.get(workstream.id)?.detail).toEqual({
    workstream,
    items: [{ ...task, status: "done" }],
    threads: [],
  });
  const ready = Promise.withResolvers<void>();
  const delayed = new WorkstreamCache({ ...options, notify: ready.resolve });
  delayed.remove(workstream.id);
  await ready.promise;
  expect(delayed.list).toEqual([]);
  expect(delayed.details.size).toBe(0);
  expect((await restore("alice", "team")).details.size).toBe(0);
});

it("keeps a workstream readable across reconnects without letting delayed reads undo live changes", async () => {
  const response = Promise.withResolvers<{ ok: true; data: WorkstreamDetail }>();
  const fetchDetail = vi.fn(async () => ({ ok: true, data: detail }) as const);
  const cache = new WorkstreamCache({
    userId: "alice",
    orgId: "team",
    fetchDetail,
    notify: () => {},
  });
  const id = workstream.id;
  await cache.load(id);
  await cache.load(id);
  expect(fetchDetail).toHaveBeenCalledTimes(1);
  cache.snapshot([workstream], new Set(), new Set());
  expect(cache.details.get(id)?.detail?.items).toEqual([task]);
  expect(cache.details.get(id)?.detail?.threads).toEqual([]);
  fetchDetail.mockReturnValueOnce(response.promise);
  const refresh = cache.load(id);
  cache.item(id, task.id, null);
  cache.revoke("shared");
  response.resolve({ ok: true, data: detail });
  await refresh;
  expect(cache.details.get(id)?.detail).toEqual({ workstream, items: [], threads: [] });

  const late = Promise.withResolvers<{ ok: true; data: WorkstreamDetail }>();
  fetchDetail.mockReturnValueOnce(late.promise);
  const loading = cache.load(id, true);
  cache.remove(id);
  late.resolve({ ok: true, data: detail });
  await loading;
  expect(cache.list).toEqual([]);
  expect(cache.details.has(id)).toBe(false);
});

it("syncs active workstreams in bounded pages and reuses complete Lunora revisions after restart", async () => {
  const storage = createInMemoryQueryCache();
  const list = Array.from({ length: 10 }, (_, n) => ({
    ...workstream,
    id: "ws_" + n,
    threadCount: 0,
    syncRevision: n,
  }));
  const fetchDetail = vi.fn(async () => ({ ok: true, data: detail }) as const);
  const fetchBatch = vi.fn(
    async (ids: readonly string[]) =>
      ({
        ok: true,
        data: {
          details: ids.slice(0, 3).map((id) => ({
            workstream: list.find((ws) => ws.id === id)!,
            items: [task],
            threads: [],
          })),
        },
      }) as const,
  );
  const options = { storage, userId: "alice", orgId: "team", fetchBatch, fetchDetail };
  const synced = Promise.withResolvers<void>();
  const first = new WorkstreamCache({
    ...options,
    notify: () => {
      if (list.every((ws) => first.details.get(ws.id)?.detail)) synced.resolve();
    },
  });
  first.snapshot(list, new Set());
  await synced.promise;
  expect(fetchBatch.mock.calls.map(([ids]) => ids.length)).toEqual([8, 7, 4, 1]);
  first.close();
  fetchBatch.mockClear();
  const changed = list[2]!;
  list[2] = { ...changed, syncRevision: 11 };
  const ready = Promise.withResolvers<void>();
  const next = new WorkstreamCache({
    ...options,
    notify: () => {
      if (fetchBatch.mock.calls.length && next.details.get(changed.id)?.loading === false)
        ready.resolve();
    },
  });
  next.snapshot(list, new Set());
  await ready.promise;
  expect(fetchBatch).toHaveBeenCalledExactlyOnceWith([changed.id]);
  await next.load(list[0]!.id);
  expect(fetchDetail).not.toHaveBeenCalled();
  expect(next.details.get(list[0]!.id)?.detail?.items).toEqual([task]);
});

it("overlays live local thread status and drops stale recap blockers on connected environments", () => {
  const env = EnvironmentId.make("env-local");
  const makeShell = (
    id: string,
    overrides: Partial<LocalWorkstreamThreadShell> = {},
  ): LocalWorkstreamThreadShell => ({
    id: ThreadId.make(id),
    environmentId: env,
    title: `Title ${id}`,
    branch: `feat/${id}`,
    archivedAt: null,
    deletedAt: null,
    handoff: null,
    settledAt: null,
    settledOverride: null,
    runtime: null,
    latestRun: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingSubagentRequest: null,
    pendingBackgroundTasks: [],
    limitRecovery: null,
    ...overrides,
  });

  const threads: ReadonlyArray<WorkstreamLinkedThread> = [
    {
      threadId: "t-settled",
      environmentId: env,
      title: "Old title",
      branch: null,
      myRole: "owner",
      report: {
        status: "idle",
        finishedAt: 100,
        pullRequests: [],
        recap: {
          turnId: "run-1",
          done: "Deployed.",
          next: null,
          blocked: "Needs check.",
          needsUser: null,
        },
      },
    },
    {
      threadId: "t-new-turn",
      environmentId: env,
      title: "New turn",
      branch: null,
      myRole: "owner",
      report: {
        status: "idle",
        finishedAt: 100,
        pullRequests: [],
        recap: {
          turnId: "run-1",
          done: "Step 1.",
          next: "Step 2.",
          blocked: "Old blocker.",
          needsUser: "Old question.",
        },
      },
    },
    {
      threadId: "t-private",
      environmentId: null,
      title: "",
      branch: null,
      myRole: "none",
    },
  ];

  const shells = [
    makeShell("t-settled", { settledOverride: "settled", settledAt: "2026-12-28T08:00:00.000Z" }),
    makeShell("t-new-turn", {
      latestRun: {
        runId: RunId.make("run-2"),
        status: "completed",
        requestedAt: "2026-12-28T08:00:00.000Z",
        startedAt: "2026-12-28T08:00:01.000Z",
        completedAt: "2026-12-28T08:01:00.000Z",
        assistantMessageId: null,
      },
    }),
    makeShell("t-private"),
  ];

  // Disconnected environments do not override cloud reports.
  expect(overlayLocalWorkstreamThreads(threads, shells, new Set())).toBe(threads);

  const overlaid = overlayLocalWorkstreamThreads(threads, shells, new Set([env]));
  expect(overlaid[0]?.report?.status).toBe("settled");
  expect(overlaid[0]?.title).toBe("Title t-settled");
  expect(overlaid[1]?.report?.status).toBe("idle");
  expect(overlaid[1]?.report?.recap).toEqual({
    turnId: "run-1",
    done: "Step 1.",
    next: null,
    blocked: null,
    needsUser: null,
  });
  expect(overlaid[2]).toEqual(threads[2]);
});

it("layers optimistic mutations over live workstream updates without persisting unconfirmed items", async () => {
  const storage = createInMemoryQueryCache();
  const cache = new WorkstreamCache({
    userId: "alice",
    orgId: "team",
    storage,
    fetchDetail: async () => ({ ok: true, data: detail }) as const,
    notify: () => {},
  });
  await cache.load(workstream.id);

  const optimisticTask: WorkstreamItemRecord = {
    id: "optimistic:temp-1",
    kind: "task",
    status: "todo",
    title: "Optimistic task",
    body: "",
    author: { userId: "alice", displayName: "Alice" },
  };
  const tx = cache.beginOptimistic(workstream.id, (current) => ({
    ...current,
    workstream: { ...current.workstream, taskCount: (current.workstream.taskCount ?? 1) + 1 },
    items: [...current.items, optimisticTask],
  }));

  expect(cache.details.get(workstream.id)?.detail?.items.map((i) => i.id)).toEqual([
    "task",
    "optimistic:temp-1",
  ]);
  expect(cache.list[0]?.taskCount).toBe(2);

  // A concurrent live update from another peer must not wipe out the pending optimistic item.
  const peerTask: WorkstreamItemRecord = {
    id: "peer-task",
    kind: "task",
    status: "in_progress",
    title: "Peer task",
    body: "",
    author: { userId: "bob", displayName: "Bob" },
  };
  cache.item(workstream.id, peerTask.id, peerTask);
  expect(cache.details.get(workstream.id)?.detail?.items.map((i) => i.id)).toEqual([
    "task",
    "peer-task",
    "optimistic:temp-1",
  ]);

  // Persistent storage must not contain the unconfirmed optimistic row.
  const storedRows = await storage.load();
  const storedDetail = storedRows.find((r) => r.key === JSON.stringify(["team", workstream.id]))
    ?.value as WorkstreamDetail | undefined;
  expect(storedDetail?.items.map((i) => i.id)).toEqual(["task", "peer-task"]);

  // Rollback removes only the optimistic layer and keeps authoritative peer updates.
  tx.rollback();
  expect(cache.details.get(workstream.id)?.detail?.items.map((i) => i.id)).toEqual([
    "task",
    "peer-task",
  ]);

  // Commit atomically swaps the optimistic item with the server-confirmed item.
  const tx2 = cache.beginOptimistic(workstream.id, (current) => ({
    ...current,
    items: [...current.items, optimisticTask],
  }));
  const realTask: WorkstreamItemRecord = { ...optimisticTask, id: "wsi_real" };
  tx2.commit(() => cache.item(workstream.id, realTask.id, realTask));
  expect(cache.details.get(workstream.id)?.detail?.items.map((i) => i.id)).toEqual([
    "task",
    "peer-task",
    "wsi_real",
  ]);
});

it("orders active tasks with in-progress first, then review, then newest todo, and separates done tasks", () => {
  const makeTask = (
    id: string,
    status: "todo" | "in_progress" | "review" | "done",
    createdAt: number,
    completedAt?: number,
  ): WorkstreamItemRecord => ({
    id,
    kind: "task",
    status,
    title: id,
    body: "",
    author: { userId: "alice", displayName: "Alice" },
    createdAt,
    updatedAt: createdAt,
    ...(completedAt !== undefined ? { completedAt } : {}),
  });

  const { active, done } = partitionWorkstreamTasks([
    makeTask("done-old", "done", 100, 150),
    makeTask("todo-old", "todo", 200),
    makeTask("review-1", "review", 300),
    makeTask("in-prog-old", "in_progress", 250),
    makeTask("todo-new", "todo", 500),
    makeTask("in-prog-new", "in_progress", 400),
    makeTask("done-new", "done", 120, 600),
  ]);

  expect(active.map((t) => t.id)).toEqual([
    "in-prog-new",
    "in-prog-old",
    "review-1",
    "todo-new",
    "todo-old",
  ]);
  expect(done.map((t) => t.id)).toEqual(["done-new", "done-old"]);
});

it("ignores stale optimistic commits after cache close or workstream removal and rejects older item revisions", async () => {
  const storage = createInMemoryQueryCache();
  const baseWorkstream = {
    ...workstream,
    syncRevision: 2,
    updatedAt: "2026-01-01T00:00:02.000Z",
  } as const;
  const baseTask: WorkstreamItemRecord = {
    ...task,
    updatedAt: 200,
  };
  const cache = new WorkstreamCache({
    userId: "alice",
    orgId: "team",
    storage,
    fetchDetail: async () =>
      ({
        ok: true,
        data: { workstream: baseWorkstream, items: [baseTask], threads: [] },
      }) as const,
    notify: () => {},
  });
  await cache.load(workstream.id);

  // Stale HTTP response with an older updatedAt / syncRevision must not overwrite newer live state.
  const newerSummary = {
    ...baseWorkstream,
    syncRevision: 4,
    updatedAt: "2026-01-01T00:00:04.000Z",
  };
  const newerTask: WorkstreamItemRecord = { ...baseTask, status: "todo", updatedAt: 400 };
  cache.item(workstream.id, baseTask.id, newerTask, newerSummary);

  const staleSummary = {
    ...baseWorkstream,
    syncRevision: 3,
    updatedAt: "2026-01-01T00:00:03.000Z",
  };
  const staleTask: WorkstreamItemRecord = { ...baseTask, status: "done", updatedAt: 300 };
  cache.item(workstream.id, baseTask.id, staleTask, staleSummary);

  expect(cache.details.get(workstream.id)?.detail?.items[0]?.status).toBe("todo");
  expect(cache.details.get(workstream.id)?.detail?.workstream.syncRevision).toBe(4);
  expect(cache.list[0]?.syncRevision).toBe(4);

  // Removing the workstream invalidates pending optimistic handles so commit cannot resurrect it.
  const commitSpy = vi.fn();
  const txRemoved = cache.beginOptimistic(workstream.id, (current) => ({
    ...current,
    items: current.items.map((i) => ({ ...i, status: "done" })),
  }));
  cache.remove(workstream.id);
  txRemoved.commit(commitSpy);
  expect(commitSpy).not.toHaveBeenCalled();
  expect(cache.details.has(workstream.id)).toBe(false);

  // Closing the cache invalidates pending optimistic handles as well.
  await cache.load(workstream.id, true);
  const closeSpy = vi.fn();
  const txClosed = cache.beginOptimistic(workstream.id, (current) => current);
  cache.close();
  txClosed.commit(closeSpy);
  expect(closeSpy).not.toHaveBeenCalled();
});

it("formats coordinator takeover prompts with hybrid checkpoint, recap, recent history, and unread events", () => {
  const prompt = buildWorkstreamCoordinatorPrompt({
    workstream: { id: "ws_1", title: "Release", goal: "Ship v2" },
    mode: "takeover",
    handoff: {
      previousThreadId: "coord-1",
      previousOwnerDisplayName: "Alice",
      previousStatus: "working",
      disconnectedMidTurn: true,
      checkpoint: {
        summary: "Waiting for staging smoke tests.",
        currentFocus: "PR #99",
        nextSteps: ["Promote to prod"],
        openQuestions: ["Rollback window?"],
        updatedAt: 1000,
        updatedByThreadId: "coord-1",
      },
      recap: {
        turnId: "t1",
        done: "Opened PR #99.",
        next: "Watch CI.",
        blocked: null,
        needsUser: null,
      },
      recentMessages: [
        { role: "assistant", text: "CI checks started on PR #99.", createdAt: null },
      ],
      unreadEvents: [
        {
          id: "evt_1",
          workstreamId: "ws_1",
          seq: 5,
          type: "task.created",
          summary: 'Task created: "Verify canary"',
          actorUserId: "bob",
          actorDisplayName: "Bob",
          sourceThreadId: null,
          itemId: "item_1",
          threadId: null,
          prUrl: null,
          payload: null,
          createdAt: 2000,
        },
      ],
      lastAckedEventSeq: 4,
      latestEventSeq: 5,
    },
  });

  expect(prompt).toContain("<coordinator_handoff>");
  expect(prompt).toContain("went offline mid-turn");
  expect(prompt).toContain("Waiting for staging smoke tests.");
  expect(prompt).toContain("Opened PR #99.");
  expect(prompt).toContain("CI checks started on PR #99.");
  expect(prompt).toContain('#5 [task.created] Task created: "Verify canary"');
  expect(prompt).toContain("d7_save_coordinator_state");
  expect(prompt).toContain("d7_task_action");
  expect(prompt).toContain("t3_thread_launch");
  expect(prompt).toContain("at least one thread running");
  expect(prompt).toContain("d7_suggest_close_workstream");

  const persistentPrompt = buildWorkstreamCoordinatorPrompt({
    workstream: {
      id: "ws_pa",
      title: "Hotbed Fixer",
      goal: "Triage Hotbed failures",
      persistentAgent: { slug: "hotbed-fixer", description: "Fix Hotbed issues" },
    },
    mode: "start",
  });
  expect(persistentPrompt).toContain("at least one thread running");
  expect(persistentPrompt).not.toContain("d7_suggest_close_workstream");
});

it("evicts removed-org entries and purges all Dockyard query cache databases on lost access", async () => {
  const storage = createInMemoryQueryCache();
  await storage.put(JSON.stringify(["u_alice", "org_kept"]), {
    identity: JSON.stringify(["u_alice", "org_kept"]),
    version: "1",
    ts: 1,
    value: [workstream],
  });
  await storage.put(JSON.stringify(["u_alice", "org_removed"]), {
    identity: JSON.stringify(["u_alice", "org_removed"]),
    version: "1",
    ts: 1,
    value: [workstream],
  });

  const deletedDbs: string[] = [];
  const existingDbs = [
    { name: "d7:workstreams:u_alice" },
    { name: "d7:projects:u_alice" },
    { name: "d7:workstreams:u_other" },
    { name: "unrelated-db" },
  ];
  const fakeIndexedDb = {
    databases: async () => existingDbs,
    deleteDatabase: (name: string) => {
      deletedDbs.push(name);
      const req: { onsuccess?: () => void } = {};
      queueMicrotask(() => req.onsuccess?.());
      return req;
    },
  };
  const originalIndexedDb = globalThis.indexedDB;
  Object.defineProperty(globalThis, "indexedDB", {
    value: fakeIndexedDb,
    configurable: true,
    writable: true,
  });

  try {
    await evictStaleDockyardQueryCaches({
      activeUserId: "u_alice",
      allowedOrgIds: new Set(["org_kept"]),
      storages: [storage],
    });
    const remaining = await storage.load();
    expect(remaining.map((r) => r.key)).toEqual([JSON.stringify(["u_alice", "org_kept"])]);
    expect(deletedDbs).toEqual(["d7:workstreams:u_other"]);

    deletedDbs.length = 0;
    // Simulates expired/revoked session on reload with no signed-in userId loaded.
    await purgeAllDockyardQueryCaches();
    expect(deletedDbs.sort()).toEqual([
      "d7:projects:u_alice",
      "d7:workstreams:u_alice",
      "d7:workstreams:u_other",
    ]);
  } finally {
    Object.defineProperty(globalThis, "indexedDB", {
      value: originalIndexedDb,
      configurable: true,
      writable: true,
    });
  }
});

it("resolves workstream thread ids from detail, coordinator, pending drafts, and access fallback", () => {
  const fromDetail = resolveWorkstreamThreadIds({
    workstreamId: "ws_1",
    workstream: {
      id: "ws_1",
      coordinator: {
        avatarSeed: "custom-seed",
        threadId: "thr_coord",
        environmentId: "env_1",
        ownerUserId: "u1",
        ownerDisplayName: "Alice",
        ownerAvatarUrl: null,
        assignedAt: 1,
        leaseState: "active",
      },
    },
    detail: {
      threads: [
        { threadId: "thr_a", environmentId: "env_1", title: "A", branch: null },
        { threadId: "thr_b", environmentId: "env_2", title: "B", branch: null },
      ],
    },
    threadAccessList: [{ threadId: "thr_stale", linkedWorkstreams: [{ id: "ws_1" }] }],
    pendingDraftWorkstreams: new Map([
      ["draft_1", { id: "ws_1" }],
      ["draft_other", { id: "ws_2" }],
    ]),
  });

  expect([...fromDetail].sort()).toEqual(["draft_1", "thr_a", "thr_b", "thr_coord"]);

  const whileLoading = resolveWorkstreamThreadIds({
    workstreamId: "ws_1",
    workstream: {
      id: "ws_1",
      coordinator: {
        avatarSeed: " ",
        threadId: "thr_released",
        environmentId: "env_1",
        ownerUserId: "u1",
        ownerDisplayName: "Alice",
        ownerAvatarUrl: null,
        assignedAt: 1,
        leaseState: "released",
      },
    },
    detail: null,
    threadAccessList: [
      { threadId: "thr_shared", linkedWorkstreams: [{ id: "ws_1" }] },
      { threadId: "thr_other", linkedWorkstreams: [{ id: "ws_2" }] },
    ],
  });

  expect([...whileLoading]).toEqual(["thr_shared"]);
  expect(resolveWorkstreamCoordinatorAvatarSeed({ id: "ws_1" })).toBe(
    "workstream-coordinator:ws_1",
  );
  expect(
    resolveWorkstreamCoordinatorAvatarSeed({
      id: "ws_1",
      coordinator: { avatarSeed: "custom-seed" },
    }),
  ).toBe("custom-seed");
});

it("resolves all workstream thread ids across snapshot links, loaded details, coordinators, access, and pending drafts", () => {
  const fromSnapshot = resolveWorkstreamThreadIds({
    workstreamId: "ws_1",
    detail: null,
    linkedThreadIds: new Set(["thr_private_linked"]),
  });
  expect([...fromSnapshot]).toEqual(["thr_private_linked"]);

  const allLinked = resolveAllWorkstreamThreadIds({
    workstreams: [
      {
        id: "ws_1",
        coordinator: {
          avatarSeed: "seed-1",
          threadId: "thr_coord_active",
          environmentId: "env_1",
          ownerUserId: "u1",
          ownerDisplayName: "Alice",
          ownerAvatarUrl: null,
          assignedAt: 1,
          leaseState: "active",
        },
      },
      {
        id: "ws_2",
        coordinator: {
          avatarSeed: "seed-2",
          threadId: "thr_coord_released",
          environmentId: "env_1",
          ownerUserId: "u1",
          ownerDisplayName: "Alice",
          ownerAvatarUrl: null,
          assignedAt: 1,
          leaseState: "released",
        },
      },
    ],
    workstreamDetails: new Map([
      [
        "ws_1",
        {
          detail: {
            threads: [
              {
                threadId: "thr_loaded_detail",
                environmentId: "env_1",
                title: "Loaded",
                branch: null,
              },
            ],
          },
        },
      ],
    ]),
    workstreamThreadIdsByWorkstream: new Map([
      // Live map entries take precedence over stale cached details.
      ["ws_1", new Set(["thr_live_ws1"])],
      ["ws_2", new Set(["thr_unloaded_private"])],
    ]),
    threadAccessList: [
      { threadId: "thr_access_linked", linkedWorkstreams: [{ id: "ws_3" }] },
      { threadId: "thr_access_unlinked", linkedWorkstreams: [] },
    ],
    pendingDraftWorkstreams: new Map([["draft_ws", { id: "ws_2" }]]),
  });

  expect([...allLinked].sort()).toEqual([
    "draft_ws",
    "thr_access_linked",
    "thr_coord_active",
    "thr_live_ws1",
    "thr_unloaded_private",
  ]);

  // When an authoritative snapshot replaces membership, stale cached details (including closed
  // workstreams omitted from the snapshot) and stale access entries are ignored.
  const authoritativeLinked = resolveAllWorkstreamThreadIds({
    workstreams: [],
    workstreamDetails: new Map([
      [
        "ws_closed",
        {
          detail: {
            threads: [
              {
                threadId: "thr_unlinked_while_offline",
                environmentId: "env_1",
                title: "Stale",
                branch: null,
              },
            ],
          },
        },
      ],
    ]),
    workstreamThreadIdsByWorkstream: new Map([["ws_open", new Set(["thr_linked_while_offline"])]]),
    workstreamThreadIdsAuthoritative: true,
    threadAccessList: [{ threadId: "thr_stale_access", linkedWorkstreams: [{ id: "ws_closed" }] }],
    pendingDraftWorkstreams: new Map([["draft_pending", { id: "ws_open" }]]),
  });

  expect([...authoritativeLinked].sort()).toEqual(["draft_pending", "thr_linked_while_offline"]);
});

it("filters workstream tasks by search, priority, and status and orders active tasks by priority", () => {
  const makeTask = (
    overrides: Partial<WorkstreamItemRecord> & { id: string },
  ): WorkstreamItemRecord => ({
    kind: "task",
    title: "Task",
    body: "",
    status: "todo",
    priority: null,
    author: { userId: "u1", displayName: "Alice" },
    createdAt: 100,
    ...overrides,
  });

  const tasks: ReadonlyArray<WorkstreamItemRecord> = [
    makeTask({ id: "t_none", title: "Docs cleanup", priority: null, createdAt: 400 }),
    makeTask({
      id: "t_high",
      title: "Fix command injection",
      body: "Escape absPath in read tool",
      priority: "high",
      status: "todo",
      createdAt: 200,
    }),
    makeTask({
      id: "t_urgent",
      title: "Block SSRF schemes",
      priority: "urgent",
      status: "todo",
      createdAt: 100,
    }),
    makeTask({
      id: "t_in_prog_low",
      title: "Refactor preview banner",
      priority: "low",
      status: "in_progress",
      createdAt: 150,
    }),
    makeTask({
      id: "t_done_high",
      title: "Validate token scope",
      priority: "high",
      status: "done",
      completedAt: 500,
    }),
  ];

  // Partition keeps in_progress ahead of todo, and within todo ranks urgent -> high -> unprioritized.
  const partitioned = partitionWorkstreamTasks(tasks);
  expect(partitioned.active.map((t) => t.id)).toEqual([
    "t_in_prog_low",
    "t_urgent",
    "t_high",
    "t_none",
  ]);
  expect(partitioned.done.map((t) => t.id)).toEqual(["t_done_high"]);

  expect(filterWorkstreamTasks(tasks, { searchQuery: "abspath escape" }).map((t) => t.id)).toEqual([
    "t_high",
  ]);
  expect(
    filterWorkstreamTasks(tasks, { priorities: new Set(["high", "none"]) }).map((t) => t.id),
  ).toEqual(["t_none", "t_high", "t_done_high"]);
  expect(
    filterWorkstreamTasks(tasks, {
      statuses: new Set(["todo", "in_progress"]),
      priorities: new Set(["urgent", "high"]),
    }).map((t) => t.id),
  ).toEqual(["t_high", "t_urgent"]);
  expect(
    filterWorkstreamTasks(tasks, {
      statuses: new Set(["done"]),
      priorities: new Set(["high"]),
      searchQuery: "token",
    }).map((t) => t.id),
  ).toEqual(["t_done_high"]);
});

it("updates coordinatorThread live without inserting the coordinator into member threads", async () => {
  const coordThread = {
    threadId: "thr_coord",
    environmentId: "env_1",
    title: "Workstream Coordinator",
    branch: null,
    myRole: "owner" as const,
    ownerUserId: "u1",
    report: { status: "idle" as const, finishedAt: 1, pullRequests: [], recap: null },
  };
  const memberThread = {
    threadId: "thr_member",
    environmentId: "env_1",
    title: "Member work",
    branch: "feat/a",
    myRole: "owner" as const,
    ownerUserId: "u1",
    report: { status: "working" as const, finishedAt: null, pullRequests: [], recap: null },
  };
  const summary = {
    ...workstream,
    syncRevision: 2,
    threadCount: 1,
    coordinator: {
      avatarSeed: "workstream-coordinator:ws_1",
      threadId: "thr_coord",
      environmentId: "env_1",
      ownerUserId: "u1",
      ownerDisplayName: "Alice",
      ownerAvatarUrl: null,
      assignedAt: 1,
      leaseState: "active" as const,
    },
  };
  const cache = new WorkstreamCache({
    userId: "u1",
    orgId: "o1",
    fetchDetail: vi.fn(async () => ({
      ok: true as const,
      data: {
        workstream: summary,
        items: [],
        threads: [memberThread],
        coordinatorThread: coordThread,
      },
    })),
    notify: vi.fn(),
  });

  await cache.load(workstream.id);
  cache.thread(workstream.id, {
    ...coordThread,
    report: { status: "working", finishedAt: null, pullRequests: [], recap: null },
  });

  const current = cache.details.get(workstream.id)?.detail;
  expect(current?.threads.map((t) => t.threadId)).toEqual(["thr_member"]);
  expect(current?.coordinatorThread?.report?.status).toBe("working");

  cache.revoke("thr_coord");
  expect(cache.details.get(workstream.id)?.detail?.coordinatorThread).toBeNull();
  expect(cache.details.get(workstream.id)?.detail?.threads.map((t) => t.threadId)).toEqual([
    "thr_member",
  ]);
});

it("drops revoked collaborator coordinatorThread on reconnect snapshot and sanitizes legacy persisted records on restore", async () => {
  const sharedCoord = {
    threadId: "thr_bob_coord",
    environmentId: "env_bob",
    title: "Bob Coordinator",
    branch: null,
    myRole: "view" as const,
    ownerUserId: "u2",
    report: { status: "working" as const, finishedAt: null, pullRequests: [], recap: null },
  };
  const summary = {
    ...workstream,
    syncRevision: 3,
    threadCount: 0,
    coordinator: {
      avatarSeed: "workstream-coordinator:ws_1",
      threadId: "thr_bob_coord",
      environmentId: "env_bob",
      ownerUserId: "u2",
      ownerDisplayName: "Bob",
      ownerAvatarUrl: null,
      assignedAt: 1,
      leaseState: "active" as const,
    },
  };
  const storage = createInMemoryQueryCache();
  await storage.put(JSON.stringify(["o1", "list"]), {
    identity: '["u1","o1"]',
    version: "1",
    ts: 1,
    value: [summary],
  });
  await storage.put(JSON.stringify(["o1", workstream.id]), {
    identity: '["u1","o1"]',
    version: "1",
    ts: 1,
    value: {
      workstream: summary,
      items: [],
      threads: [],
      coordinatorThread: sharedCoord,
    },
  });

  const cache = new WorkstreamCache({
    userId: "u1",
    orgId: "o1",
    storage,
    fetchDetail: vi.fn(async () => ({
      ok: true as const,
      data: {
        workstream: summary,
        items: [],
        threads: [],
        coordinatorThread: sharedCoord,
      },
    })),
    notify: vi.fn(),
  });

  // Restore sanitizes collaborator coordinatorThread saved by an older client build.
  await vi.waitFor(() => {
    expect(cache.details.get(workstream.id)?.detail).toBeDefined();
  });
  expect(cache.details.get(workstream.id)?.detail?.coordinatorThread).toBeNull();

  // After loading fresh detail, a reconnect snapshot without thr_bob_coord in access clears coordinatorThread.
  await cache.load(workstream.id, true);
  expect(cache.details.get(workstream.id)?.detail?.coordinatorThread?.threadId).toBe(
    "thr_bob_coord",
  );
  cache.snapshot([summary], new Set(), new Set());
  expect(cache.details.get(workstream.id)?.detail?.coordinatorThread).toBeNull();
});

it("force-orders tasks by sortOrder, reorders across filtered views, and filters by tags and projectRepos", async () => {
  const makeTask = (
    overrides: Partial<WorkstreamItemRecord> & { readonly id: string; readonly title: string },
  ): WorkstreamItemRecord => ({
    kind: "task",
    body: "",
    status: "todo",
    priority: null,
    sortOrder: null,
    tags: [],
    projectRepos: [],
    author: { userId: "u1", displayName: "Alice" },
    createdAt: 100,
    updatedAt: 100,
    ...overrides,
  });

  const t1 = makeTask({
    id: "t1",
    title: "Fix command injection",
    priority: "high",
    sortOrder: 2,
    tags: ["security", "severity:high", "pr:9"],
    projectRepos: ["semistrict/d7"],
  });
  const t2 = makeTask({
    id: "t2",
    title: "Sandbox guest JS",
    priority: "low",
    status: "todo",
    sortOrder: 0,
    tags: ["security", "severity:critical"],
    projectRepos: ["semistrict/rekernel", "semistrict/unkernel"],
  });
  const t3 = makeTask({
    id: "t3",
    title: "Audit preview URLs",
    status: "in_progress",
    priority: "urgent",
    sortOrder: 1,
    tags: ["severity:medium", "pr:12"],
    projectRepos: ["semistrict/d7"],
  });
  const t4 = makeTask({
    id: "t4",
    title: "Unordered backlog item",
    priority: "urgent",
    sortOrder: null,
    tags: ["cleanup"],
    projectRepos: [],
  });

  // Explicit sortOrder overrides status/priority; unordered items fall after ordered items.
  const partitioned = partitionWorkstreamTasks([t1, t2, t3, t4]);
  expect(partitioned.active.map((entry) => entry.id)).toEqual(["t2", "t3", "t1", "t4"]);

  // Relative drag & menu moves anchor cleanly and preserve hidden items when filtered.
  const dragMove = planRelativeTaskDragReorder(["t3", "t1"], "t1", "t3");
  expect(dragMove).toEqual({ taskIds: ["t1"], beforeTaskId: "t3" });
  expect(applyRelativeTaskReorder(["t2", "t3", "t1", "t4"], dragMove!)).toEqual([
    "t2",
    "t1",
    "t3",
    "t4",
  ]);
  expect(planRelativeTaskMenuMove(["t2", "t3", "t1", "t4"], "t1", "top", false)).toEqual({
    taskIds: ["t1"],
    position: "top",
  });
  expect(planRelativeTaskMenuMove(["t3", "t1"], "t1", "up", true)).toEqual({
    taskIds: ["t1"],
    beforeTaskId: "t3",
  });
  expect(
    applyRelativeTaskReorder(
      ["t2", "t3", "t1", "t4"],
      planRelativeTaskMenuMove(["t2", "t3", "t1", "t4"], "t2", "bottom", false)!,
    ),
  ).toEqual(["t3", "t1", "t4", "t2"]);

  // Freeform + key:value + key:* wildcard + projectRepo filters.
  const all = [t1, t2, t3, t4];
  expect(filterWorkstreamTasks(all, { tags: new Set(["security"]) }).map((t) => t.id)).toEqual([
    "t1",
    "t2",
  ]);
  // OR within same key (severity:high OR severity:critical).
  expect(
    filterWorkstreamTasks(all, { tags: new Set(["severity:high", "severity:critical"]) }).map(
      (t) => t.id,
    ),
  ).toEqual(["t1", "t2"]);
  // AND across distinct keys / freeform tags.
  expect(
    filterWorkstreamTasks(all, { tags: new Set(["security", "pr:*"]) }).map((t) => t.id),
  ).toEqual(["t1"]);
  // Project filter including "none" and short repo name.
  expect(
    filterWorkstreamTasks(all, { projectRepos: new Set(["semistrict/d7"]) }).map((t) => t.id),
  ).toEqual(["t1", "t3"]);
  expect(filterWorkstreamTasks(all, { projectRepos: new Set(["none"]) }).map((t) => t.id)).toEqual([
    "t4",
  ]);
  // Search matches tags and projectRepos.
  expect(filterWorkstreamTasks(all, { searchQuery: "rekernel critical" }).map((t) => t.id)).toEqual(
    ["t2"],
  );

  // Facets group freeform vs key:value and list workstream projects first.
  const tagFacets = collectWorkstreamTaskTagFacets(all);
  expect(tagFacets.freeform).toEqual([
    { tag: "security", count: 2 },
    { tag: "cleanup", count: 1 },
  ]);
  expect(tagFacets.keyGroups.map((g) => [g.key, g.count])).toEqual([
    ["pr", 2],
    ["severity", 3],
  ]);
  const projectFacets = collectWorkstreamTaskProjectFacets(all, [
    "semistrict/hotbed",
    "semistrict/d7",
  ]);
  expect(projectFacets.projects).toEqual([
    { repo: "semistrict/hotbed", count: 0, inWorkstream: true },
    { repo: "semistrict/d7", count: 2, inWorkstream: true },
    { repo: "semistrict/rekernel", count: 1, inWorkstream: false },
    { repo: "semistrict/unkernel", count: 1, inWorkstream: false },
  ]);
  expect(projectFacets.unassignedCount).toBe(1);

  // WorkstreamCache.reorderItems updates sortOrder + updatedAt so stale task replies cannot revert it.
  const cache = new WorkstreamCache({
    userId: "u1",
    orgId: "o1",
    fetchDetail: vi.fn(async () => ({
      ok: true as const,
      data: { workstream, items: [t1, t2, t3], threads: [] },
    })),
    notify: vi.fn(),
  });
  await cache.load(workstream.id);
  const accepted = cache.reorderItems(
    workstream.id,
    [
      { id: "t1", sortOrder: 0 },
      { id: "t2", sortOrder: 1 },
      { id: "t3", sortOrder: 2 },
    ],
    { ...workstream, updatedAt: "2026-12-29T20:00:00.000Z" },
    500,
  );
  expect(accepted).toBe(true);
  cache.item(workstream.id, "t1", { ...t1, sortOrder: 2, updatedAt: 200 });
  const items = cache.details.get(workstream.id)?.detail?.items ?? [];
  expect(partitionWorkstreamTasks(items).active.map((entry) => entry.id)).toEqual([
    "t1",
    "t2",
    "t3",
  ]);
});

it("filters and sorts workstream notes by search query, author, and sort order", () => {
  const n1: WorkstreamItemRecord = {
    id: "n1",
    workstreamId: workstream.id,
    kind: "note",
    title: "Hotbed release checklist",
    body: "Always verify build 1124 before publishing",
    status: null,
    author: { userId: "u1", displayName: "Alice" },
    createdAt: 100,
    updatedAt: 100,
  };
  const n2: WorkstreamItemRecord = {
    id: "n2",
    workstreamId: workstream.id,
    kind: "note",
    title: "Daemon install quirk",
    body: "Use --t3-bin only for local testing",
    status: null,
    author: { userId: "u2", displayName: "Bob" },
    createdAt: 200,
    updatedAt: 200,
  };
  // Server returns notes oldest-first (created_at ASC).
  const notes = [n1, n2];
  expect(filterWorkstreamNotes(notes, { sort: "newest" }).map((n) => n.id)).toEqual(["n2", "n1"]);
  expect(filterWorkstreamNotes(notes, { sort: "oldest" }).map((n) => n.id)).toEqual(["n1", "n2"]);
  expect(filterWorkstreamNotes(notes, { sort: "title" }).map((n) => n.id)).toEqual(["n2", "n1"]);
  expect(filterWorkstreamNotes(notes, { searchQuery: "build 1124" }).map((n) => n.id)).toEqual([
    "n1",
  ]);
  expect(filterWorkstreamNotes(notes, { authorIds: new Set(["u2"]) }).map((n) => n.id)).toEqual([
    "n2",
  ]);

  // Home data respects section filters (excluding PRs when a summary section filter is active).
  const prThread: WorkstreamLinkedThread = {
    threadId: "t_pr",
    environmentId: "env_1",
    title: "Ship layout fix",
    branch: "fix/layout",
    myRole: "owner",
    accessMode: "org_view",
    linkedAt: "2026-12-29T10:00:00.000Z",
    report: {
      status: "idle",
      finishedAt: null,
      recap: null,
      pullRequests: [
        {
          url: "https://github.com/semistrict/d7/pull/99",
          repository: "semistrict/d7",
          number: 99,
          title: "Fix workstream layout",
          state: "open",
          isDraft: false,
          checks: null,
          review: null,
        },
      ],
    },
  };
  const blockedOnly = buildWorkstreamHomeData({ coordinator: null }, [prThread], [], {
    sectionFilters: new Set(["blocked"]),
  });
  expect(blockedOnly.pullRequests).toEqual([]);
  expect(blockedOnly.counts.matched).toBe(0);
});

it("puts each thread in one section, by its state, with the tasks it claimed", () => {
  const thread = (
    threadId: string,
    status: WorkstreamThreadStatus,
    facts: Partial<WorkstreamThreadFacts> | null = null,
    rest: Partial<WorkstreamLinkedThread> = {},
  ): WorkstreamLinkedThread => {
    const report = { status, finishedAt: null, pullRequests: [], recap: null };
    return {
      threadId,
      environmentId: "env",
      title: threadId,
      branch: null,
      myRole: "owner",
      report: {
        ...report,
        overview: threadOverviewOf(
          report,
          facts && {
            state: status,
            since: 1,
            request: null,
            waitingOn: [],
            limit: null,
            error: null,
            todo: null,
            lastMessage: null,
            asked: null,
            changes: null,
            model: null,
            subagents: 0,
            ...facts,
          },
        ),
      },
      ...rest,
    };
  };
  const data = buildWorkstreamHomeData(
    { coordinator: null },
    [
      thread("paused", "idle", null, {
        report: {
          status: "idle",
          finishedAt: 1,
          pullRequests: [],
          recap: { turnId: "t", done: null, next: "Ship it", blocked: null, needsUser: null },
        },
      }),
      thread("working", "working"),
      thread("mine", "needs-user", {
        state: "question",
        request: { text: "Which port?", options: [] },
      }),
      thread("theirs", "needs-user", { state: "question" }, { myRole: "view" }),
      thread("limited", "working", { state: "usage-limit", limit: { resetsAt: 9, resumes: true } }),
      thread("idle", "idle"),
      thread("gone", "archived"),
      thread("private", "working", null, { myRole: "none" }),
    ],
    [
      {
        ...task,
        status: "in_progress",
        claim: {
          userId: "alice",
          displayName: "Alice",
          avatarUrl: null,
          claimedAt: 1,
          expiresAt: null,
          linkedThreadId: "working",
          linkedEnvironmentId: "env",
        },
      },
    ],
  );
  const ids = (entries: ReadonlyArray<WorkstreamHomeEntry>) =>
    entries.map((entry) => (entry.type === "thread" ? entry.thread.threadId : entry.line.title));
  expect({
    needsYou: ids(data.needsYou),
    blocked: ids(data.blocked),
    inProgress: ids(data.inProgress),
    other: ids(data.otherThreads),
    done: ids(data.done),
  }).toEqual({
    needsYou: ["mine"],
    blocked: ["theirs"],
    // What still runs comes first, and the claimed task is part of its thread.
    inProgress: ["working", "limited", "paused"],
    other: ["idle", "private"],
    done: ["gone"],
  });
  expect(data.inProgress[0]).toMatchObject({ tasks: [{ title: task.title }] });
  expect(data.otherThreads[1]).toMatchObject({ overview: null });
  expect(
    ids(
      buildWorkstreamHomeData({ coordinator: null }, [...data.memberThreads], [], {
        searchQuery: "port",
      }).needsYou,
    ),
  ).toEqual(["mine"]);
});
