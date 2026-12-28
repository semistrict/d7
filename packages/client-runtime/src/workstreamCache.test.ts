import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { createInMemoryQueryCache } from "@lunora/client";
import { expect, it, vi } from "vite-plus/test";
import { WorkstreamCache } from "./workstreamCache.ts";
import {
  overlayLocalWorkstreamThreads,
  type LocalWorkstreamThreadShell,
  type WorkstreamDetail,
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
