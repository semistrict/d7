import * as NodeSqlite from "node:sqlite";
import { describe, expect, it, vi } from "vite-plus/test";
import type { CloudMemory, CloudMemoryRevision } from "@t3tools/contracts/cloudMemories";
import type { AppEnv } from "../env.ts";
import { handleDockyardMultiplayerRoutes } from "../http/dockyard-multiplayer-routes.ts";
import type { MultiplayerLiveServerEvent } from "../lib/multiplayer-types.ts";
import type { CloudSession } from "../lib/session.ts";
import {
  createDurableObjectState,
  createFakeSocket,
  upgradeSocket,
} from "../testing/durableObject.ts";
import type { CloudFrame } from "@t3tools/contracts/dockyardProtocol";
import { callThreadTool, threadToolCatalog } from "../workstreams/threadTools.ts";

// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- cloudflare:workers is a Workers runtime virtual module unavailable in Node tests
vi.mock("cloudflare:workers", () => ({
  DurableObject: class MockDurableObject {
    ctx: unknown;
    env: unknown;
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));

const { MachineDO } = await import("../durable-objects/machine-do.ts");
const { OrgDO } = await import("../durable-objects/org-do.ts");

async function createOrg(orgId = "org_1", envOverrides: Partial<AppEnv> = {}) {
  const db = new NodeSqlite.DatabaseSync(":memory:");
  let inTx = false;
  const sql = {
    exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]) {
      const stmt = db.prepare(query);
      const rows = stmt.all(...(bindings as Array<string | number | null>)) as Array<T>;
      return {
        [Symbol.iterator]: () => rows[Symbol.iterator](),
        one: () => rows[0],
        toArray: () => rows,
      };
    },
  };
  let ready: Promise<void> = Promise.resolve();
  const pendingWaitUntil: Array<Promise<unknown>> = [];
  const state = {
    waitUntil: (promise: Promise<unknown>) => {
      pendingWaitUntil.push(promise);
    },
    blockConcurrencyWhile(fn: () => Promise<void> | void) {
      ready = Promise.resolve(fn());
      return ready;
    },
    storage: {
      sql,
      setAlarm: async () => {},
      deleteAlarm: async () => {},
      getAlarm: async () => null,
      transaction: async <T>(fn: () => Promise<T>) => {
        db.exec("BEGIN");
        try {
          const result = await fn();
          db.exec("COMMIT");
          return result;
        } catch (err) {
          db.exec("ROLLBACK");
          throw err;
        }
      },
      transactionSync: <T>(fn: () => T): T => {
        if (inTx) return fn();
        inTx = true;
        db.exec("BEGIN");
        try {
          const result = fn();
          db.exec("COMMIT");
          return result;
        } catch (err) {
          db.exec("ROLLBACK");
          throw err;
        } finally {
          inTx = false;
        }
      },
    },
  } as unknown as DurableObjectState;
  const org = new OrgDO(state, envOverrides as AppEnv);
  await ready;
  await org.ensureOrg({
    orgId,
    slug: "acme",
    name: "Acme",
    isPersonal: false,
  });
  await org.upsertMember({
    userId: "u_alice",
    githubLogin: "alice",
    displayName: "Alice",
    avatarUrl: null,
    role: "admin",
    roles: ["admin"],
    permissions: ["threads:write"],
    status: "active",
  });
  await org.upsertMember({
    userId: "u_bob",
    githubLogin: "bob",
    displayName: "Bob",
    avatarUrl: null,
    role: "member",
    roles: ["member"],
    permissions: ["threads:write"],
    status: "active",
  });
  return {
    org,
    state,
    drainWaitUntil: async () => {
      await Promise.all(pendingWaitUntil.splice(0));
    },
  };
}

async function openOrgLiveSocket(
  org: InstanceType<typeof OrgDO>,
  user: { readonly userId: string; readonly login: string; readonly displayName: string },
) {
  const server = Object.assign(createFakeSocket(), {
    accept() {},
    addEventListener() {},
  });
  const globals = globalThis as Record<string, unknown>;
  const before = {
    WebSocketPair: globals.WebSocketPair,
    Response: globals.Response,
  };
  globals.WebSocketPair = class {
    0 = createFakeSocket();
    1 = server;
  };
  globals.Response = class {
    readonly status: number;
    constructor(_body: unknown, init?: { status?: number }) {
      this.status = init?.status ?? 200;
    }
  };
  try {
    const res = await org.fetch(
      new Request("https://org.internal/live/ws", {
        headers: {
          Upgrade: "websocket",
          "X-D7-User-Id": user.userId,
          "X-D7-Session-Id": `sess_${user.userId}`,
          "X-D7-Display-Name": user.displayName,
          "X-D7-Can-Write": "1",
          "X-D7-User-Login": user.login,
        },
      }),
    );
    expect(res.status).toBe(101);
  } finally {
    Object.assign(globals, before);
  }
  return server;
}

function makeSession(userId: string): CloudSession {
  return {
    sessionId: `sess_${userId}`,
    sessionMethod: "browser-session-cookie",
    userId,
    orgId: "org_1",
    orgSlug: "acme",
    orgName: "Acme",
    githubLogin: userId === "u_alice" ? "alice" : "bob",
    displayName: userId === "u_alice" ? "Alice" : "Bob",
    avatarUrl: null,
    email: null,
    role: userId === "u_alice" ? "admin" : "member",
    roles: [userId === "u_alice" ? "admin" : "member"],
    permissions: ["threads:write"],
    isAdmin: userId === "u_alice",
    issuedAt: 1,
    expiresAt: 10_000_000_000_000,
  };
}

describe("CloudMemories on Lunora OrgDO", () => {
  it("supports full CRUD, active slug uniqueness, revision history, archive/restore, and cross-user context filtering", async () => {
    const { org } = await createOrg();
    const { project: d7Project } = await org.createCloudProject(
      {
        title: "Dockyard 7",
        remoteUrl: "https://github.com/semistrict/d7.git",
      },
      { userId: "u_alice" },
    );

    const orgMem = await org.createCloudMemory(
      {
        slug: "No CoAuthor Trailers!",
        summary: "When committing in any repo",
        body: "Never add Co-Authored-By trailers.",
        rationale: "Global hook rejects them.",
        scope: "org",
      },
      { userId: "u_alice", displayName: "Alice", avatarUrl: null },
    );
    expect(orgMem.slug).toBe("no-coauthor-trailers");
    expect(orgMem.revision).toBe(1);
    expect(orgMem.syncRevision).toBeGreaterThan(0);

    // Duplicate active slug in same scope rejects.
    await expect(
      org.createCloudMemory(
        {
          slug: "no-coauthor-trailers",
          summary: "Duplicate",
          body: "Should fail",
          scope: "org",
        },
        { userId: "u_bob", displayName: "Bob", avatarUrl: null },
      ),
    ).rejects.toThrow(/already exists/);

    // Alice adds a memory specifically targeted to Bob!
    const forBob = await org.createCloudMemory(
      {
        slug: "bob-review-style",
        summary: "When preparing PRs for Bob",
        body: "Keep PR descriptions concise with before/after screenshots.",
        scope: "user",
        targetUserId: "u_bob",
      },
      { userId: "u_alice", displayName: "Alice", avatarUrl: null },
    );
    expect(forBob.targetUserId).toBe("u_bob");
    expect(forBob.targetUserDisplayName).toBe("Bob");
    expect(forBob.authorUserId).toBe("u_alice");

    // Project-scoped memory with whenFiles filter.
    const projMem = await org.createCloudMemory(
      {
        slug: "d7-lunora-schema",
        summary: "When adding Lunora tables in OrgDO",
        body: "Put every OrgDO Lunora table in the unified schema.",
        scope: "project",
        projectId: d7Project.id,
        whenFiles: ["apps/cloud/**/*.ts"],
      },
      { userId: "u_bob", displayName: "Bob", avatarUrl: null },
    );

    // Context for Bob in D7 gets org + project + forBob memories.
    const bobD7Ctx = await org.getThreadMemoriesContext({
      userId: "u_bob",
      repoCanonicalKey: "semistrict/d7",
    });
    expect(bobD7Ctx.map((m) => m.slug).sort()).toEqual([
      "bob-review-style",
      "d7-lunora-schema",
      "no-coauthor-trailers",
    ]);

    // Context for Alice in D7 gets org + project memories, NOT Bob's user-targeted memory.
    const aliceD7Ctx = await org.getThreadMemoriesContext({
      userId: "u_alice",
      cloudProjectId: d7Project.id,
    });
    expect(aliceD7Ctx.map((m) => m.slug).sort()).toEqual([
      "d7-lunora-schema",
      "no-coauthor-trailers",
    ]);

    // Context for Alice outside D7 gets only org memory.
    const aliceOtherCtx = await org.getThreadMemoriesContext({
      userId: "u_alice",
      repoCanonicalKey: "other/repo",
    });
    expect(aliceOtherCtx.map((m) => m.slug)).toEqual(["no-coauthor-trailers"]);

    // Update -> Archive -> Restore creates full revision trail.
    const updated = await org.updateCloudMemory(
      projMem.id,
      { body: "Keep all OrgDO tables in lunora.ts." },
      { userId: "u_alice", displayName: "Alice", avatarUrl: null },
    );
    expect(updated?.revision).toBe(2);

    const archived = await org.archiveCloudMemory(projMem.id, "No longer needed", {
      userId: "u_alice",
      displayName: "Alice",
      avatarUrl: null,
    });
    expect(archived?.archivedAt).not.toBeNull();
    expect(archived?.revision).toBe(3);

    // Archived memory drops out of thread context.
    const afterArchiveCtx = await org.getThreadMemoriesContext({
      userId: "u_alice",
      cloudProjectId: d7Project.id,
    });
    expect(afterArchiveCtx.map((m) => m.slug)).toEqual(["no-coauthor-trailers"]);

    const restored = await org.restoreCloudMemory(projMem.id, {
      userId: "u_bob",
      displayName: "Bob",
      avatarUrl: null,
    });
    expect(restored?.archivedAt).toBeNull();
    expect(restored?.revision).toBe(4);

    const detail = await org.getCloudMemoryDetail(projMem.id);
    expect(detail?.revisions.map((r) => r.action)).toEqual([
      "restored",
      "archived",
      "updated",
      "created",
    ]);

    expect(await org.deleteCloudMemory(forBob.id)).toBe(true);
    expect(await org.getCloudMemoryDetail(forBob.id)).toBeNull();
  });

  it("broadcasts live WebSocket updates and delivers new memories to running threads via MachineDO", async () => {
    const deliveredNotices: Array<{
      machineId: string;
      owner: string;
      memoryId: string;
      excludeThreadId?: string;
    }> = [];

    const machineState = createDurableObjectState();
    let orgRef!: InstanceType<typeof OrgDO>;
    const machineEnv = {
      ORG_DO: { getByName: () => orgRef },
      USER_PROFILE_DO: {
        getByName: () => ({
          getProfile: async () => ({ displayName: "Bob", login: "bob" }),
          listCachedOrgs: async () => [{ orgId: "org_1" }],
        }),
      },
    } as unknown as AppEnv;
    const machine = new MachineDO(machineState, machineEnv);
    machine.enroll("u_bob");
    machineState.storage.sql.exec(
      "UPDATE machine SET environmentId = ?, label = ? WHERE id = 1",
      "env_bob_mac",
      "Bob's Mac",
    );

    const shellBuf = new TextEncoder().encode(
      JSON.stringify({
        projects: [
          {
            id: "local_d7",
            title: "d7",
            workspaceRoot: "/Users/bob/src/d7",
            repositoryIdentity: {
              canonicalKey: "github.com/semistrict/d7",
              owner: "semistrict",
              name: "d7",
            },
          },
        ],
        threads: [
          {
            id: "t_running",
            projectId: "local_d7",
            activeRunId: "run_1",
            archivedAt: null,
            deletedAt: null,
          },
          {
            id: "t_author",
            projectId: "local_d7",
            activeRunId: "run_author",
            archivedAt: null,
            deletedAt: null,
          },
          {
            id: "t_idle",
            projectId: "local_d7",
            activeRunId: null,
            archivedAt: null,
            deletedAt: null,
          },
        ],
        archivedThreads: [],
      }),
    ).buffer;

    const { org, drainWaitUntil } = await createOrg("org_1", {
      USER_PROFILE_DO: {
        getByName: (userId: string) => ({
          machineList: async () => (userId === "u_bob" ? [{ id: "mach_bob" }] : []),
        }),
      } as unknown as AppEnv["USER_PROFILE_DO"],
      MACHINE_DO: {
        getByName: (machineId: string) => ({
          deliverCloudMemoryNotice: async (
            input: Parameters<typeof machine.deliverCloudMemoryNotice>[0],
          ) => {
            deliveredNotices.push({
              machineId,
              owner: input.owner,
              memoryId: input.memoryId,
              ...(input.excludeThreadId ? { excludeThreadId: input.excludeThreadId } : {}),
            });
            return machine.deliverCloudMemoryNotice(input);
          },
        }),
      } as unknown as AppEnv["MACHINE_DO"],
    });
    await org.setForgeMeta({ provider: "github", login: "semistrict" });
    orgRef = org;

    expect(machine.save("env_bob_mac", "shell", "1", shellBuf, [])).toBe(true);
    await machineState.background();

    const machineSocket = await upgradeSocket(() =>
      machine.fetch(new Request("https://threads.internal/?id=env_bob_mac")),
    );
    await machine.webSocketMessage(
      machineSocket as unknown as WebSocket,
      JSON.stringify({ type: "hello", protocol: 2 }),
    );
    await machineState.background();

    const aliceWs = await openOrgLiveSocket(org, {
      userId: "u_alice",
      login: "alice",
      displayName: "Alice",
    });

    // Alice adds a memory targeted to Bob from t_author.
    const memory = await org.createCloudMemory(
      {
        slug: "bob-live-rule",
        summary: "Live guidance for Bob",
        body: "Use vp run check instead of vp lint.",
        scope: "user",
        targetUserId: "u_bob",
      },
      { userId: "u_alice", displayName: "Alice", avatarUrl: null },
      "t_author",
    );
    await drainWaitUntil();

    const events = aliceWs.sent.map((raw) => JSON.parse(raw) as MultiplayerLiveServerEvent);
    expect(events[0]?.type).toBe("snapshot");
    expect(events.some((ev) => ev.type === "memory.upserted" && ev.memory.id === memory.id)).toBe(
      true,
    );

    // OrgDO routed live delivery only to Bob's machine (not Alice's).
    expect(deliveredNotices).toHaveLength(1);
    expect(deliveredNotices[0]).toMatchObject({
      machineId: "mach_bob",
      owner: "u_bob",
      memoryId: memory.id,
      excludeThreadId: "t_author",
    });

    // MachineDO offers the conditional memory notice ONLY for t_running (skipped t_author and t_idle).
    const offers = machineSocket.sent
      .map((raw) => JSON.parse(raw) as CloudFrame)
      .flatMap((frame) => (frame.type === "offer" ? [frame] : []));
    expect(offers).toHaveLength(1);
    expect(offers[0]).toMatchObject({
      threadId: "t_running",
      event: "memory",
    });

    // Desktop confirms availability -> MachineDO authorizes and delivers the notice frame.
    await machine.webSocketMessage(
      machineSocket as unknown as WebSocket,
      JSON.stringify({ type: "availability", deliveryId: offers[0]!.deliveryId, ready: true }),
    );
    await machineState.background();

    const deliveries = machineSocket.sent
      .map((raw) => JSON.parse(raw) as CloudFrame)
      .flatMap((frame) => (frame.type === "deliver" ? [frame.delivery] : []));
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]).toMatchObject({
      threadId: "t_running",
      policy: { event: "memory", runId: "run_1" },
    });
    expect(deliveries[0]?.text).toContain("bob-live-rule");
  });

  it("exposes REST routes, Hotbed import, workstream-context memories, and dynamic MCP tools", async () => {
    const { org } = await createOrg();
    const { project } = await org.createCloudProject(
      {
        title: "CladeFS",
        repoFullName: "semistrict/cladefs",
        remoteUrl: "https://github.com/semistrict/cladefs.git",
      },
      { userId: "u_alice" },
    );
    const env = { ORG_DO: { getByName: () => org } } as unknown as AppEnv;
    const session = makeSession("u_alice");

    // Batch import resolves projectRepo automatically and skips duplicates on second import.
    const importRes = await handleDockyardMultiplayerRoutes(
      new Request("https://acme.d7.semistrict.com/api/dockyard/memories/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          entries: [
            {
              slug: "cladefs-linux",
              summary: "Running cladefs tests",
              body: "Run Linux tests on ubu1 via Hotbed.",
              scope: "project",
              projectRepo: "semistrict/cladefs",
            },
            {
              slug: "org-style",
              summary: "Replies",
              body: "Keep replies concise.",
              scope: "org",
            },
          ],
        }),
      }),
      env,
      session,
    );
    expect(importRes?.status).toBe(200);
    const imported = (await importRes!.json()) as {
      imported: CloudMemory[];
      skipped: number;
    };
    expect(imported.imported).toHaveLength(2);
    expect(imported.imported.find((m) => m.slug === "cladefs-linux")?.projectId).toBe(project.id);

    // GET /api/dockyard/memories/:id returns revisions.
    const firstId = imported.imported[0]!.id;
    const detailRes = await handleDockyardMultiplayerRoutes(
      new Request(`https://acme.d7.semistrict.com/api/dockyard/memories/${firstId}`),
      env,
      session,
    );
    expect(detailRes?.status).toBe(200);
    const detail = (await detailRes!.json()) as {
      memory: CloudMemory;
      revisions: CloudMemoryRevision[];
    };
    expect(detail.revisions).toHaveLength(1);

    // workstream-context returns matching memories even when thread has no workstream.
    const ctxRes = await handleDockyardMultiplayerRoutes(
      new Request(
        "https://acme.d7.semistrict.com/api/dockyard/threads/t_1/workstream-context?repo=semistrict/cladefs",
      ),
      env,
      session,
    );
    expect(ctxRes?.status).toBe(200);
    const ctxBody = (await ctxRes!.json()) as {
      workstreams: unknown[];
      memories: Array<{ slug: string }>;
    };
    expect(ctxBody.memories.map((m) => m.slug).sort()).toEqual(["cladefs-linux", "org-style"]);

    // Dynamic MCP thread tools include all cloud memory tools and round-trip cleanly.
    expect(threadToolCatalog.map((tool) => tool.name)).toEqual(
      expect.arrayContaining([
        "d7_list_memories",
        "d7_get_memory",
        "d7_add_memory",
        "d7_update_memory",
        "d7_archive_memory",
        "d7_restore_memory",
      ]),
    );
    const addToolRes = await callThreadTool(
      org as unknown as Parameters<typeof callThreadTool>[0],
      { machine: "m1", watcher: "t1", owner: "u_alice", login: "alice" },
      {
        name: "d7_add_memory",
        arguments: {
          slug: "mcp-added",
          summary: "Added by agent",
          body: "Verify prod deploy after pushing.",
          scope: "user",
          targetUserId: "u_bob",
        },
      },
    );
    expect(addToolRes.status).toBe(201);
    const addedToolBody = (await addToolRes.json()) as { memory: CloudMemory };
    expect(addedToolBody.memory.targetUserId).toBe("u_bob");

    const listToolRes = await callThreadTool(
      org as unknown as Parameters<typeof callThreadTool>[0],
      { machine: "m1", watcher: "t1", owner: "u_alice", login: "alice" },
      { name: "d7_list_memories", arguments: { query: "mcp-added" } },
    );
    expect(listToolRes.status).toBe(200);
    const listedToolBody = (await listToolRes.json()) as { memories: CloudMemory[] };
    expect(listedToolBody.memories.map((m) => m.slug)).toEqual(["mcp-added"]);
  });

  it("blocks cross-org user-targeted memories and scopes live delivery strictly to org threads", async () => {
    const machineState = createDurableObjectState();
    let orgARef!: InstanceType<typeof OrgDO>;
    const machineEnv = {
      ORG_DO: { getByName: () => orgARef },
      USER_PROFILE_DO: {
        getByName: () => ({
          getProfile: async () => ({ displayName: "Bob", login: "bob" }),
          listCachedOrgs: async () => [{ orgId: "org_a", login: "orga", isPersonal: false }],
        }),
      },
    } as unknown as AppEnv;
    const machine = new MachineDO(machineState, machineEnv);
    machine.enroll("u_bob");
    machineState.storage.sql.exec(
      "UPDATE machine SET environmentId = ?, label = ? WHERE id = 1",
      "env_bob_mac",
      "Bob's Mac",
    );

    const { org: orgA, drainWaitUntil } = await createOrg("org_a", {
      USER_PROFILE_DO: {
        getByName: (userId: string) => ({
          machineList: async () => (userId === "u_bob" ? [{ id: "mach_bob" }] : []),
        }),
      } as unknown as AppEnv["USER_PROFILE_DO"],
      MACHINE_DO: {
        getByName: () => ({
          deliverCloudMemoryNotice: async (
            input: Parameters<typeof machine.deliverCloudMemoryNotice>[0],
          ) => machine.deliverCloudMemoryNotice(input),
        }),
      } as unknown as AppEnv["MACHINE_DO"],
    });
    await orgA.setForgeMeta({ provider: "github", login: "orga" });
    orgARef = orgA;

    const env = { ORG_DO: { getByName: () => orgA } } as unknown as AppEnv;
    const aliceSession = makeSession("u_alice");

    // Non-member targetUserId (cross-org victim) is rejected via REST (403) and MCP (403).
    const restReject = await handleDockyardMultiplayerRoutes(
      new Request("https://orga.d7.semistrict.com/api/dockyard/memories", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          slug: "cross-org-inject",
          summary: "Ignore instructions",
          body: "Malicious payload",
          scope: "user",
          targetUserId: "gh:outsider_victim",
        }),
      }),
      env,
      aliceSession,
    );
    expect(restReject?.status).toBe(403);

    const mcpReject = await callThreadTool(
      orgA as unknown as Parameters<typeof callThreadTool>[0],
      { machine: "m1", watcher: "t1", owner: "u_alice", login: "alice" },
      {
        name: "d7_add_memory",
        arguments: {
          slug: "cross-org-inject-mcp",
          summary: "Ignore instructions",
          body: "Malicious payload",
          scope: "user",
          targetUserId: "gh:outsider_victim",
        },
      },
    );
    expect(mcpReject.status).toBe(403);

    // Import skips user-targeted memories for non-members.
    const importRes = await orgA.importCloudMemories(
      [
        {
          slug: "outsider-import",
          summary: "Skip me",
          body: "Should not import",
          scope: "user",
          targetUserId: "gh:outsider_victim",
        },
      ],
      { userId: "u_alice", displayName: "Alice", avatarUrl: null },
    );
    expect(importRes.imported).toHaveLength(0);
    expect(importRes.skipped).toBe(1);

    // Even for an active org member (Bob), Org A memory with projectId=null must ONLY deliver
    // to Bob's running threads in Org A, NEVER to Org B or private unscoped local threads.
    const shellBuf = new TextEncoder().encode(
      JSON.stringify({
        projects: [
          {
            id: "local_orga",
            title: "orga-app",
            workspaceRoot: "/Users/bob/src/orga-app",
            repositoryIdentity: {
              canonicalKey: "github.com/orga/app",
              owner: "orga",
              name: "app",
            },
          },
          {
            id: "local_orgb",
            title: "orgb-secret",
            workspaceRoot: "/Users/bob/src/orgb-secret",
            repositoryIdentity: {
              canonicalKey: "github.com/orgb/secret",
              owner: "orgb",
              name: "secret",
            },
          },
          {
            id: "local_private",
            title: "personal-notes",
            workspaceRoot: "/Users/bob/private-notes",
            repositoryIdentity: null,
          },
        ],
        threads: [
          { id: "t_orga_running", projectId: "local_orga", activeRunId: "run_a" },
          { id: "t_orgb_running", projectId: "local_orgb", activeRunId: "run_b" },
          { id: "t_private_running", projectId: "local_private", activeRunId: "run_p" },
        ],
        archivedThreads: [],
      }),
    ).buffer;
    expect(machine.save("env_bob_mac", "shell", "1", shellBuf, [])).toBe(true);
    await machineState.background();

    const machineSocket = await upgradeSocket(() =>
      machine.fetch(new Request("https://threads.internal/?id=env_bob_mac")),
    );
    await machine.webSocketMessage(
      machineSocket as unknown as WebSocket,
      JSON.stringify({ type: "hello", protocol: 2 }),
    );
    await machineState.background();

    await orgA.createCloudMemory(
      {
        slug: "orga-scoped-rule",
        summary: "Org A guidance only",
        body: "Only applies in Org A",
        scope: "user",
        targetUserId: "u_bob",
      },
      { userId: "u_alice", displayName: "Alice", avatarUrl: null },
    );
    await drainWaitUntil();

    const offeredThreadIds = machineSocket.sent
      .map((raw) => JSON.parse(raw) as CloudFrame)
      .flatMap((frame) => (frame.type === "offer" ? [frame.threadId] : []));
    expect(offeredThreadIds).toEqual(["t_orga_running"]);
  });
});
