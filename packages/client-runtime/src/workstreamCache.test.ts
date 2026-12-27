import { createInMemoryQueryCache } from "@lunora/client";
import { expect, it, vi } from "vite-plus/test";
import { WorkstreamCache } from "./workstreamCache.ts";
import type { WorkstreamDetail } from "./workstreams.ts";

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
