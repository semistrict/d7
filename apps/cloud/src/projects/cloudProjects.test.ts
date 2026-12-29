import * as NodeSqlite from "node:sqlite";
import { describe, expect, it, vi } from "vite-plus/test";
import type { CloudProject } from "@t3tools/contracts/cloudProjects";
import type { AppEnv } from "../env.ts";
import { handleDockyardMultiplayerRoutes } from "../http/dockyard-multiplayer-routes.ts";
import type { MultiplayerLiveServerEvent } from "../lib/multiplayer-types.ts";
import type { CloudSession } from "../lib/session.ts";
import { createDurableObjectState, createFakeSocket } from "../testing/durableObject.ts";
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

async function createOrg(orgId = "org_1") {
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
  const state = {
    waitUntil: () => {},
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
  const org = new OrgDO(state, {} as AppEnv);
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
  return { org, state };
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

describe("CloudProjects on Lunora OrgDO", () => {
  it("creates, deduplicates by canonical repo, updates, conflicts on duplicate repo, and deletes", async () => {
    const { org } = await createOrg();

    const first = await org.createCloudProject(
      {
        title: "Dockyard 7",
        description: "Core monorepo",
        remoteUrl: "https://github.com/semistrict/d7.git",
        defaultBranch: "main",
      },
      { userId: "u_alice" },
    );
    expect(first.created).toBe(true);
    expect(first.project.repoCanonicalKey).toBe("github.com/semistrict/d7");
    expect(first.project.repoFullName).toBe("semistrict/d7");
    expect(first.project.syncRevision).toBeGreaterThan(0);

    // Same repo returns existing project without duplicating.
    const dup = await org.createCloudProject(
      {
        title: "D7 Copy",
        remoteUrl: "git@github.com:semistrict/d7.git",
      },
      { userId: "u_bob" },
    );
    expect(dup.created).toBe(false);
    expect(dup.project.id).toBe(first.project.id);

    const standalone = await org.createCloudProject({ title: "Scratchpad" }, { userId: "u_alice" });
    expect(standalone.created).toBe(true);
    expect(standalone.project.repoCanonicalKey).toBeNull();

    // Moving another active project onto an already-claimed repo conflicts.
    await expect(
      org.updateCloudProject(
        standalone.project.id,
        { repoCanonicalKey: "github.com/semistrict/d7" },
        "u_alice",
      ),
    ).rejects.toThrow(/already linked/);

    const updated = await org.updateCloudProject(
      first.project.id,
      { description: "Updated description", defaultBranch: "trunk" },
      "u_alice",
    );
    expect(updated?.description).toBe("Updated description");
    expect(updated?.defaultBranch).toBe("trunk");
    expect((updated?.syncRevision ?? 0) > (first.project.syncRevision ?? 0)).toBe(true);

    expect(await org.deleteCloudProject(standalone.project.id)).toBe(true);
    expect(await org.getCloudProject(standalone.project.id, "u_alice")).toBeNull();
  });

  it("masks checkout workspaceRoot for other org members over REST and live WebSockets", async () => {
    const { org } = await createOrg();

    const aliceWs = await openOrgLiveSocket(org, {
      userId: "u_alice",
      login: "alice",
      displayName: "Alice",
    });
    const bobWs = await openOrgLiveSocket(org, {
      userId: "u_bob",
      login: "bob",
      displayName: "Bob",
    });

    const { project } = await org.createCloudProject(
      { title: "Local Notes" },
      { userId: "u_alice" },
    );
    await org.bindCloudProjectCheckout(
      project.id,
      {
        environmentId: "env_alice_mac",
        localProjectId: "local_1",
        machineLabel: "Alice's Mac",
        workspaceRoot: "/Users/alice/secret/notes",
      },
      { userId: "u_alice", displayName: "Alice" },
    );

    const aliceView = await org.getCloudProject(project.id, "u_alice");
    const bobView = await org.getCloudProject(project.id, "u_bob");
    expect(aliceView?.checkouts[0]?.workspaceRoot).toBe("/Users/alice/secret/notes");
    expect(bobView?.checkouts[0]?.workspaceRoot).toBeNull();
    expect(bobView?.checkouts[0]?.machineLabel).toBe("Alice's Mac");

    const aliceEvents = aliceWs.sent.map((raw) => JSON.parse(raw) as MultiplayerLiveServerEvent);
    const bobEvents = bobWs.sent.map((raw) => JSON.parse(raw) as MultiplayerLiveServerEvent);
    const lastAliceUpsert = [...aliceEvents]
      .reverse()
      .find((event) => event.type === "project.upserted");
    const lastBobUpsert = [...bobEvents]
      .reverse()
      .find((event) => event.type === "project.upserted");
    expect(
      lastAliceUpsert?.type === "project.upserted" &&
        lastAliceUpsert.project.checkouts[0]?.workspaceRoot,
    ).toBe("/Users/alice/secret/notes");
    expect(
      lastBobUpsert?.type === "project.upserted" &&
        lastBobUpsert.project.checkouts[0]?.workspaceRoot,
    ).toBeNull();
  });

  it("auto-syncs MachineDO shell projects into OrgDO and cleans up removed checkouts while keeping manual links", async () => {
    const { org } = await createOrg();
    await org.setForgeMeta({ provider: "github", login: "semistrict" });
    const machineState = createDurableObjectState();
    const env = {
      ORG_DO: { getByName: () => org },
      USER_PROFILE_DO: {
        getByName: () => ({
          getProfile: async () => ({ displayName: "Alice", login: "alice" }),
          listCachedOrgs: async () => [{ orgId: "org_1", login: "semistrict", isPersonal: false }],
        }),
      },
    } as unknown as AppEnv;

    const machine = new MachineDO(machineState, env);
    machine.enroll("u_alice");
    machineState.storage.sql.exec(
      "UPDATE machine SET environmentId = ?, label = ? WHERE id = 1",
      "env_mac",
      "MacBook Pro",
    );

    const manualTarget = await org.createCloudProject(
      { title: "Manual Folder Project" },
      { userId: "u_alice" },
    );
    await org.bindCloudProjectCheckout(
      manualTarget.project.id,
      {
        environmentId: "env_mac",
        localProjectId: "local_notes",
        machineLabel: "MacBook Pro",
        workspaceRoot: "/Users/alice/notes",
      },
      { userId: "u_alice", displayName: "Alice" },
    );

    const shell1 = new TextEncoder().encode(
      JSON.stringify({
        threads: [],
        archivedThreads: [],
        projects: [
          {
            id: "local_d7",
            title: "d7",
            workspaceRoot: "/Users/alice/src/d7",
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
            scripts: [],
            archivedAt: null,
          },
          {
            id: "local_notes",
            title: "notes",
            workspaceRoot: "/Users/alice/notes-renamed",
            repositoryIdentity: null,
            scripts: [],
            archivedAt: null,
          },
        ],
      }),
    ).buffer;

    expect(machine.save("env_mac", "shell", "1", shell1, [])).toBe(true);
    await machineState.background();

    // Internal fingerprint is never exposed through MachineDO.revisions().
    expect(machine.revisions("env_mac")).toEqual({ shell: "1" });

    const projectsAfterSync = await org.listCloudProjects("u_alice");
    const autoProject = projectsAfterSync.find(
      (p) => p.repoCanonicalKey === "github.com/semistrict/d7",
    );
    expect(autoProject?.repoFullName).toBe("semistrict/d7");
    expect(autoProject?.checkouts).toHaveLength(1);
    expect(autoProject?.checkouts[0]?.bindingSource).toBe("auto_repo");

    const manualAfterSync = projectsAfterSync.find((p) => p.id === manualTarget.project.id);
    expect(manualAfterSync?.checkouts[0]?.workspaceRoot).toBe("/Users/alice/notes-renamed");
    expect(manualAfterSync?.checkouts[0]?.bindingSource).toBe("manual");

    // Removing the auto-linked local project removes its auto_repo checkout binding.
    const shell2 = new TextEncoder().encode(
      JSON.stringify({
        threads: [],
        archivedThreads: [],
        projects: [
          {
            id: "local_notes",
            title: "notes",
            workspaceRoot: "/Users/alice/notes-renamed",
            repositoryIdentity: null,
            scripts: [],
            archivedAt: null,
          },
        ],
      }),
    ).buffer;
    expect(machine.save("env_mac", "shell", "2", shell2, [])).toBe(true);
    await machineState.background();

    const refreshedAuto = await org.getCloudProject(autoProject!.id, "u_alice");
    expect(refreshedAuto?.checkouts).toHaveLength(0);
  });

  it("exposes REST routes and dynamic D7 thread MCP tools for cloud projects", async () => {
    const { org } = await createOrg();
    const env = { ORG_DO: { getByName: () => org } } as unknown as AppEnv;
    const session = makeSession("u_alice");

    const createRes = await handleDockyardMultiplayerRoutes(
      new Request("https://acme.d7.semistrict.com/api/dockyard/projects", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: "CladeFS",
          repoFullName: "semistrict/cladefs",
          remoteUrl: "https://github.com/semistrict/cladefs.git",
        }),
      }),
      env,
      session,
    );
    expect(createRes?.status).toBe(201);
    const createdBody = (await createRes!.json()) as { project: CloudProject; created: boolean };
    expect(createdBody.project.title).toBe("CladeFS");

    const listRes = await handleDockyardMultiplayerRoutes(
      new Request("https://acme.d7.semistrict.com/api/dockyard/projects"),
      env,
      session,
    );
    expect(listRes?.status).toBe(200);
    const listed = (await listRes!.json()) as { projects: CloudProject[] };
    expect(listed.projects.map((p) => p.id)).toContain(createdBody.project.id);

    // Dynamic MCP thread tools include cloud project tools and execute cleanly.
    expect(threadToolCatalog.map((tool) => tool.name)).toEqual(
      expect.arrayContaining([
        "d7_list_projects",
        "d7_get_project",
        "d7_create_project",
        "d7_update_project",
      ]),
    );
    const mcpList = await callThreadTool(
      org as unknown as Parameters<typeof callThreadTool>[0],
      { machine: "m1", watcher: "t1", owner: "u_alice", login: "alice" },
      { name: "d7_list_projects", arguments: {} },
    );
    expect(mcpList.status).toBe(200);
    const mcpProjects = (await mcpList.json()) as { projects: CloudProject[] };
    expect(mcpProjects.projects).toHaveLength(1);
    expect(mcpProjects.projects[0]?.title).toBe("CladeFS");
  });

  it("isolates MachineDO project sync and new-thread auto-publish strictly per owning org", async () => {
    const { org: orgSemistrict } = await createOrg("org_semistrict");
    await orgSemistrict.ensureOrg({
      orgId: "org_semistrict",
      slug: "semistrict",
      name: "Semistrict",
      isPersonal: false,
    });
    await orgSemistrict.setForgeMeta({ provider: "github", login: "semistrict" });

    const { org: orgAcme } = await createOrg("org_acme");
    await orgAcme.ensureOrg({
      orgId: "org_acme",
      slug: "acme",
      name: "Acme",
      isPersonal: false,
    });
    await orgAcme.setForgeMeta({ provider: "github", login: "acme" });

    // Removed org still lingering in user's cached orgs list
    const { org: orgRemoved } = await createOrg("org_removed");
    await orgRemoved.ensureOrg({
      orgId: "org_removed",
      slug: "removedco",
      name: "RemovedCo",
      isPersonal: false,
    });
    await orgRemoved.setForgeMeta({ provider: "github", login: "removedco" });
    await orgRemoved.setMemberStatus("u_alice", "removed");

    const orgMap = new Map([
      ["org_semistrict", orgSemistrict],
      ["org_acme", orgAcme],
      ["org_removed", orgRemoved],
    ]);

    const machineState = createDurableObjectState();
    const env = {
      ORG_DO: {
        getByName: (orgId: string) => orgMap.get(orgId)!,
      },
      USER_PROFILE_DO: {
        getByName: () => ({
          getProfile: async () => ({ displayName: "Alice", login: "alice" }),
          listCachedOrgs: async () => [
            { orgId: "org_semistrict", login: "semistrict", isPersonal: false },
            { orgId: "org_acme", login: "acme", isPersonal: false },
            { orgId: "org_removed", login: "removedco", isPersonal: false },
          ],
        }),
      },
    } as unknown as AppEnv;

    const machine = new MachineDO(machineState, env);
    machine.enroll("u_alice");
    machineState.storage.sql.exec(
      "UPDATE machine SET environmentId = ?, label = ? WHERE id = 1",
      "env_mac",
      "Alice Mac",
    );

    // Seed initial shell (empty threads) so subsequent upload triggers new-thread discovery.
    const shellSeed = new TextEncoder().encode(
      JSON.stringify({
        threads: [],
        archivedThreads: [],
        projects: [
          {
            id: "local_d7",
            title: "d7",
            workspaceRoot: "/Users/alice/src/d7",
            repositoryIdentity: {
              canonicalKey: "github.com/semistrict/d7",
              owner: "semistrict",
              name: "d7",
            },
            scripts: [],
            archivedAt: null,
          },
          {
            id: "local_acme_secret",
            title: "acme-secret",
            workspaceRoot: "/Users/alice/src/acme-secret",
            repositoryIdentity: {
              canonicalKey: "github.com/acme/acme-secret",
              owner: "acme",
              name: "acme-secret",
            },
            scripts: [],
            archivedAt: null,
          },
          {
            id: "local_removed_repo",
            title: "old-repo",
            workspaceRoot: "/Users/alice/src/old-repo",
            repositoryIdentity: {
              canonicalKey: "github.com/removedco/old-repo",
              owner: "removedco",
              name: "old-repo",
            },
            scripts: [],
            archivedAt: null,
          },
          {
            id: "local_personal",
            title: "personal-diary",
            workspaceRoot: "/Users/alice/personal-diary",
            repositoryIdentity: null,
            scripts: [],
            archivedAt: null,
          },
        ],
      }),
    ).buffer;
    expect(machine.save("env_mac", "shell", "1", shellSeed, [])).toBe(true);
    await machineState.background();

    // Semistrict only receives semistrict/d7, Acme only receives acme/acme-secret,
    // RemovedCo receives nothing, and personal-diary leaks to neither shared org.
    const semistrictProjects = await orgSemistrict.listCloudProjects("u_bob");
    expect(semistrictProjects.map((p) => p.repoFullName)).toEqual(["semistrict/d7"]);
    const acmeProjects = await orgAcme.listCloudProjects("u_bob");
    expect(acmeProjects.map((p) => p.repoFullName)).toEqual(["acme/acme-secret"]);
    expect(await orgRemoved.listCloudProjects("u_bob")).toEqual([]);

    // Direct call to syncMachineCloudProjects with an unrelated repo must not auto-create in Acme.
    await orgAcme.syncMachineCloudProjects({
      environmentId: "env_mac",
      machineLabel: "Alice Mac",
      ownerUserId: "u_alice",
      ownerDisplayName: "Alice",
      checkouts: [
        {
          localProjectId: "local_d7",
          title: "d7",
          workspaceRoot: "/Users/alice/src/d7",
          repoCanonicalKey: "github.com/semistrict/d7",
          repoFullName: "semistrict/d7",
          remoteUrl: null,
          defaultBranch: null,
          projectIcon: null,
          scripts: [],
          defaultThreadEnvMode: null,
          archived: false,
        },
      ],
    });
    expect((await orgAcme.listCloudProjects("u_bob")).map((p) => p.repoFullName)).toEqual([
      "acme/acme-secret",
    ]);

    // Second shell upload adds new threads in Semistrict, Acme, RemovedCo, and personal folder.
    const shellWithThreads = new TextEncoder().encode(
      JSON.stringify({
        threads: [
          { id: "thr_semistrict", projectId: "local_d7", title: "D7 work" },
          { id: "thr_acme", projectId: "local_acme_secret", title: "Acme secret work" },
          { id: "thr_removed", projectId: "local_removed_repo", title: "Old repo work" },
          { id: "thr_personal", projectId: "local_personal", title: "Private diary" },
        ],
        archivedThreads: [],
        projects: JSON.parse(new TextDecoder().decode(shellSeed)).projects,
      }),
    ).buffer;
    expect(machine.save("env_mac", "shell", "2", shellWithThreads, [])).toBe(true);
    await machineState.background();

    // Bob in Semistrict sees ONLY thr_semistrict (never thr_acme, thr_personal, thr_removed).
    expect((await orgSemistrict.getThreadAccess("thr_semistrict", "u_bob", true))?.myRole).toBe(
      "collaborate",
    );
    expect(await orgSemistrict.getThreadAccess("thr_acme", "u_bob", true)).toBeNull();
    expect(await orgSemistrict.getThreadAccess("thr_personal", "u_bob", true)).toBeNull();

    // Bob in Acme sees ONLY thr_acme (never thr_semistrict, thr_personal).
    expect((await orgAcme.getThreadAccess("thr_acme", "u_bob", true))?.myRole).toBe("collaborate");
    expect(await orgAcme.getThreadAccess("thr_semistrict", "u_bob", true)).toBeNull();
    expect(await orgAcme.getThreadAccess("thr_personal", "u_bob", true)).toBeNull();

    // RemovedCo rejects ensureDefaultThreadAccess for removed member even if called directly.
    expect(
      await orgRemoved.ensureDefaultThreadAccess({
        environmentId: "env_mac",
        ownerUserId: "u_alice",
        ownerDisplayName: "Alice",
        threads: [{ threadId: "thr_removed", title: "Old repo work" }],
      }),
    ).toBe(0);
    expect(await orgRemoved.getThreadAccess("thr_removed", "u_bob", true)).toBeNull();
  });

  it("syncs project icons and favicons onto cloud projects and shared thread summaries", async () => {
    const { org } = await createOrg();
    await org.setForgeMeta({ provider: "github", login: "semistrict" });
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
    const faviconDataUrl =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

    const machineState = createDurableObjectState();
    const env = {
      ORG_DO: { getByName: () => org },
      USER_PROFILE_DO: {
        getByName: () => ({
          getProfile: async () => ({ displayName: "Alice", login: "alice" }),
          listCachedOrgs: async () => [{ orgId: "org_1", login: "semistrict", isPersonal: false }],
        }),
      },
    } as unknown as AppEnv;
    const machine = new MachineDO(machineState, env);
    machine.enroll("u_alice");
    machineState.storage.sql.exec(
      "UPDATE machine SET environmentId = ?, label = ? WHERE id = 1",
      "env_mac",
      "MacBook Pro",
    );

    // Pre-existing shared thread registered before shell sync carried project metadata.
    await org.updateThreadAccess({
      threadId: "thr_existing",
      actingUserId: "u_alice",
      actingDisplayName: "Alice",
      actingCanWrite: true,
      environmentId: "env_mac",
      title: "Existing thread",
      accessMode: "org_view",
    });

    // Shell 1 seeds known threads and pushes faviconDataUrl + projectIcon for projects.
    const shell1 = new TextEncoder().encode(
      JSON.stringify({
        threads: [{ id: "thr_existing", projectId: "local_cladefs", title: "Existing thread" }],
        archivedThreads: [],
        projects: [
          {
            id: "local_cladefs",
            title: "cladefs",
            workspaceRoot: "/Users/alice/cladefs",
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
            faviconDataUrl,
            scripts: [],
            archivedAt: null,
          },
          {
            id: "local_hotbed",
            title: "hotbed",
            workspaceRoot: "/Users/alice/hotbed",
            repositoryIdentity: {
              canonicalKey: "github.com/semistrict/hotbed",
              owner: "semistrict",
              name: "hotbed",
              locator: {
                source: "git-remote",
                remoteName: "origin",
                remoteUrl: "https://github.com/semistrict/hotbed.git",
              },
            },
            projectIcon: { kind: "monogram", text: "HD", color: "orange" },
            scripts: [],
            archivedAt: null,
          },
        ],
      }),
    ).buffer;

    expect(machine.save("env_mac", "shell", "1", shell1, [])).toBe(true);
    await machineState.background();
    expect(machine.revisions("env_mac")).toEqual({ shell: "1" });

    const projects = await org.listCloudProjects("u_bob");
    const cladefs = projects.find((p) => p.repoCanonicalKey === "github.com/semistrict/cladefs");
    const hotbed = projects.find((p) => p.repoCanonicalKey === "github.com/semistrict/hotbed");
    expect(cladefs?.faviconDataUrl).toBe(faviconDataUrl);
    expect(hotbed?.projectIcon).toEqual({ kind: "monogram", text: "HD", color: "orange" });

    // Existing thread got backfilled with project metadata and favicon without re-registering.
    const existingAccess = await org.getThreadAccess("thr_existing", "u_bob", true, "bob");
    expect(existingAccess?.projectId).toBe("local_cladefs");
    expect(existingAccess?.cloudProjectId).toBe(cladefs?.id);
    expect(existingAccess?.projectRepoKey).toBe("github.com/semistrict/cladefs");
    expect(existingAccess?.projectFaviconDataUrl).toBe(faviconDataUrl);

    // Shell 2 adds a new thread in hotbed and updates cladefs to an explicit monogram icon.
    const shell2 = new TextEncoder().encode(
      JSON.stringify({
        threads: [
          { id: "thr_existing", projectId: "local_cladefs", title: "Existing thread" },
          { id: "thr_new_hotbed", projectId: "local_hotbed", title: "Hotbed Fixer" },
        ],
        archivedThreads: [],
        projects: [
          {
            id: "local_cladefs",
            title: "cladefs",
            workspaceRoot: "/Users/alice/cladefs",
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
            projectIcon: { kind: "monogram", text: "CF", color: "amber" },
            faviconDataUrl,
            scripts: [],
            archivedAt: null,
          },
          {
            id: "local_hotbed",
            title: "hotbed",
            workspaceRoot: "/Users/alice/hotbed",
            repositoryIdentity: {
              canonicalKey: "github.com/semistrict/hotbed",
              owner: "semistrict",
              name: "hotbed",
              locator: {
                source: "git-remote",
                remoteName: "origin",
                remoteUrl: "https://github.com/semistrict/hotbed.git",
              },
            },
            projectIcon: { kind: "monogram", text: "HD", color: "orange" },
            scripts: [],
            archivedAt: null,
          },
        ],
      }),
    ).buffer;

    expect(machine.save("env_mac", "shell", "2", shell2, [])).toBe(true);
    await machineState.background();

    const updatedCladefs = await org.getCloudProject(cladefs!.id, "u_bob");
    expect(updatedCladefs?.projectIcon).toEqual({ kind: "monogram", text: "CF", color: "amber" });

    const newHotbedAccess = await org.getThreadAccess("thr_new_hotbed", "u_bob", true, "bob");
    expect(newHotbedAccess?.projectId).toBe("local_hotbed");
    expect(newHotbedAccess?.cloudProjectId).toBe(hotbed?.id);
    expect(newHotbedAccess?.projectIcon).toEqual({ kind: "monogram", text: "HD", color: "orange" });
  });

  it("reconciles previously leaked personal/cross-org projects and threads in shared orgs while preserving org-owned and workstream-linked threads", async () => {
    let orgLangChainRef!: InstanceType<typeof OrgDO>;
    let orgPersonalRef!: InstanceType<typeof OrgDO>;

    const machineState = createDurableObjectState();
    const machineEnv = {
      ORG_DO: {
        getByName: (orgId: string) =>
          orgId === "org_langchain" ? orgLangChainRef : orgPersonalRef,
      },
      USER_PROFILE_DO: {
        getByName: () => ({
          getProfile: async () => ({ displayName: "Ramon", login: "semistrict" }),
          listCachedOrgs: async () => [
            { orgId: "org_langchain", login: "langchain-ai", isPersonal: false },
            { orgId: "org_personal", login: "semistrict", isPersonal: true },
          ],
        }),
      },
    } as unknown as AppEnv;
    const machine = new MachineDO(machineState, machineEnv);
    machine.enroll("u_alice");
    machineState.storage.sql.exec(
      "UPDATE machine SET environmentId = ?, label = ? WHERE id = 1",
      "env_mbp",
      "Ramon's MacBook Pro",
    );

    // Seed machine shell containing personal repos (semistrict/*), local folder, and langchain-ai repo.
    const shell = new TextEncoder().encode(
      JSON.stringify({
        projects: [
          {
            id: "local_d7",
            title: "d7",
            workspaceRoot: "/Users/ramon/src/d7",
            repositoryIdentity: {
              canonicalKey: "github.com/semistrict/d7",
              owner: "semistrict",
              name: "d7",
            },
          },
          {
            id: "local_scratch",
            title: "scratch",
            workspaceRoot: "/Users/ramon/scratch",
            repositoryIdentity: null,
          },
          {
            id: "local_langgraph",
            title: "langgraph",
            workspaceRoot: "/Users/ramon/src/langgraph",
            repositoryIdentity: {
              canonicalKey: "github.com/langchain-ai/langgraph",
              owner: "langchain-ai",
              name: "langgraph",
            },
          },
        ],
        threads: [
          { id: "thr_leaked_d7", projectId: "local_d7", title: "Fix D7 cross-org" },
          { id: "thr_leaked_scratch", projectId: "local_scratch", title: "Personal scratch" },
          { id: "thr_leaked_but_linked", projectId: "local_d7", title: "Explicitly linked to WS" },
          { id: "thr_legit_lc", projectId: "local_langgraph", title: "LangGraph fix" },
        ],
        archivedThreads: [],
      }),
    ).buffer;

    const { org: orgPersonal } = await createOrg("org_personal");
    await orgPersonal.ensureOrg({
      orgId: "org_personal",
      slug: "semistrict",
      name: "Ramon",
      isPersonal: true,
    });
    await orgPersonal.setForgeMeta({ provider: "github", login: "semistrict" });
    orgPersonalRef = orgPersonal;

    // Create LangChain org with USER_PROFILE_DO + MACHINE_DO bindings so cleanup can inspect cached shell.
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
    const lcState = {
      waitUntil: () => {},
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

    const orgLangChain = new OrgDO(lcState, {
      USER_PROFILE_DO: {
        getByName: () => ({
          machineList: () => [{ id: "mach_mbp", linked_at: "2026-12-28T00:00:00Z" }],
        }),
      },
      MACHINE_DO: {
        getByName: () => machine,
      },
    } as unknown as AppEnv);
    await ready;
    await orgLangChain.ensureOrg({
      orgId: "org_langchain",
      slug: "langchain-ai",
      name: "LangChain",
      isPersonal: false,
    });
    await orgLangChain.setForgeMeta({ provider: "github", login: "langchain-ai" });
    await orgLangChain.upsertMember({
      userId: "u_alice",
      githubLogin: "semistrict",
      displayName: "Ramon",
      avatarUrl: null,
      role: "admin",
      roles: ["admin"],
      permissions: ["threads:write"],
      status: "active",
    });
    await orgLangChain.upsertMember({
      userId: "u_bob",
      githubLogin: "bob",
      displayName: "Bob",
      avatarUrl: null,
      role: "member",
      roles: ["member"],
      permissions: ["threads:write"],
      status: "active",
    });
    orgLangChainRef = orgLangChain;

    expect(machine.save("env_mbp", "shell", "1", shell, [])).toBe(true);
    await machineState.background();

    // Simulate legacy pre-fix leaked data already sitting inside LangChain's OrgDO:
    // 1) Auto-leaked semistrict/d7 project + auto_repo checkout.
    const leakedProj = await orgLangChain.createCloudProject(
      {
        title: "d7",
        repoCanonicalKey: "github.com/semistrict/d7",
        repoFullName: "semistrict/d7",
      },
      { userId: "u_alice" },
    );
    await orgLangChain.bindCloudProjectCheckout(
      leakedProj.project.id,
      {
        environmentId: "env_mbp",
        localProjectId: "local_d7",
        repoCanonicalKey: "github.com/semistrict/d7",
        repoFullName: "semistrict/d7",
      },
      { userId: "u_alice", displayName: "Ramon" },
    );
    // Mark binding_source as auto_repo to match legacy MachineDO sync rows.
    db.exec(
      `UPDATE cloudProjectCheckouts SET __doc__ = json_set(__doc__, '$.binding_source', 'auto_repo')`,
    );

    // 2) Legacy auto-published org_collaborate rows for leaked + legitimate threads.
    const fixedEpoch = 1_798_500_000_000;
    for (const [tid, title] of [
      ["thr_leaked_d7", "Fix D7 cross-org"],
      ["thr_leaked_scratch", "Personal scratch"],
      ["thr_leaked_but_linked", "Explicitly linked to WS"],
      ["thr_legit_lc", "LangGraph fix"],
    ] as const) {
      db.prepare(
        `INSERT OR REPLACE INTO org_thread_access (
           thread_id, environment_id, title, owner_user_id, owner_display_name, owner_avatar_url, access_mode, created_at, updated_at
         ) VALUES (?, 'env_mbp', ?, 'u_alice', 'Ramon', NULL, 'org_collaborate', ?, ?)`,
      ).run(tid, title, fixedEpoch, fixedEpoch);
    }
    // Link one thread explicitly to a LangChain workstream so it must be preserved.
    const ws = await orgLangChain.createWorkstream({
      title: "LangChain WS",
      createdByUserId: "u_alice",
    });
    await orgLangChain.linkWorkstreamThread(
      ws.id,
      {
        threadId: "thr_leaked_but_linked",
        environmentId: "env_mbp",
        title: "Explicitly linked to WS",
        ownerUserId: "u_alice",
        ownerDisplayName: "Ramon",
      },
      { userId: "u_alice", canWrite: true, userLogin: "semistrict" },
    );

    // Opening LangChain's live WebSocket triggers automatic cross-org leak reconciliation.
    const bobWs = await openOrgLiveSocket(orgLangChain, {
      userId: "u_bob",
      login: "bob",
      displayName: "Bob",
    });
    const snapshot = JSON.parse(bobWs.sent[0]!) as MultiplayerLiveServerEvent;
    expect(snapshot.type).toBe("snapshot");
    if (snapshot.type === "snapshot") {
      // Leaked semistrict/d7 project was pruned; langchain-ai/langgraph remains.
      expect((snapshot.projects ?? []).map((p) => p.repoFullName)).toEqual([
        "langchain-ai/langgraph",
      ]);
      // Leaked personal/semistrict threads were purged; legit LangChain + workstream-linked threads remain.
      expect(snapshot.threadAccess.map((t) => t.threadId).sort()).toEqual([
        "thr_leaked_but_linked",
        "thr_legit_lc",
      ]);
    }

    // New thread in personal repo semistrict/d7 routes ONLY to personal org, never LangChain.
    const shell2 = new TextEncoder().encode(
      JSON.stringify({
        projects: JSON.parse(new TextDecoder().decode(shell)).projects,
        threads: [
          ...JSON.parse(new TextDecoder().decode(shell)).threads,
          { id: "thr_new_personal_d7", projectId: "local_d7", title: "New personal D7 thread" },
        ],
        archivedThreads: [],
      }),
    ).buffer;
    expect(machine.save("env_mbp", "shell", "2", shell2, [])).toBe(true);
    await machineState.background();

    expect(await orgLangChain.getThreadAccess("thr_new_personal_d7", "u_bob", true)).toBeNull();
    expect(
      (await orgPersonal.getThreadAccess("thr_new_personal_d7", "u_alice", true))?.myRole,
    ).toBe("owner");
  });
});
