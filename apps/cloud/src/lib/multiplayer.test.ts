import { describe, expect, it } from "vite-plus/test";
import type { AppEnv } from "../env.ts";
import { handleDockyardMultiplayerRoutes } from "../http/dockyard-multiplayer-routes.ts";
import { authenticateMachineSession } from "../http/machines.ts";
import {
  createMultiplayerForbiddenError,
  deduplicatePresencePeers,
  maskedThreadAccessSummary,
  maskPresencePeersForViewer,
  resolveThreadAccessRole,
  validateWorkstreamItemStatus,
} from "./multiplayer.ts";
import type { ForgeOrg } from "./forge/index.ts";
import type { OrgPresencePeer, ThreadAccessSummary } from "./multiplayer-types.ts";
import type { CloudSession } from "./session.ts";

const VALID_MACHINE_KEY = "A".repeat(43);

function makeForgeOrg(overrides: Partial<ForgeOrg> & { orgId: string }): ForgeOrg {
  return {
    provider: "gitea",
    externalId: overrides.orgId,
    slug: overrides.orgId,
    login: overrides.orgId,
    name: overrides.orgId,
    description: null,
    avatarUrl: null,
    htmlUrl: `https://forge.example/${overrides.orgId}`,
    isPersonal: false,
    role: "member",
    ...overrides,
  };
}

function createMachineAuthEnv(options: {
  readonly linkedOwner?: string | null;
  readonly profile?: {
    readonly displayName: string | null;
    readonly avatarUrl: string | null;
    readonly login: string | null;
    readonly profileUrl: string | null;
    readonly activeOrgId: string | null;
    readonly verifiedEmails: ReadonlyArray<string>;
    readonly updatedAt: number;
  } | null;
  readonly cachedOrgs?: ReadonlyArray<ForgeOrg>;
  readonly activeAccessByOrg?: Readonly<
    Record<
      string,
      {
        readonly role: string;
        readonly roles: ReadonlyArray<string>;
        readonly permissions: ReadonlyArray<string>;
        readonly isAdmin: boolean;
      } | null
    >
  >;
  readonly registryOrgs?: Readonly<
    Record<string, { readonly orgId: string; readonly slug: string; readonly name: string } | null>
  >;
}): AppEnv {
  return {
    SESSION_SECRET: "test-secret",
    CREDENTIAL_ENCRYPTION_KEY: "test-key",
    MACHINE_DO: {
      getByName: () => ({
        linkedOwner: async () => options.linkedOwner ?? null,
      }),
    },
    USER_PROFILE_DO: {
      getByName: () => ({
        getProfile: async () => options.profile ?? null,
        listCachedOrgs: async () => [...(options.cachedOrgs ?? [])],
      }),
    },
    ORG_DO: {
      getByName: (orgId: string) => ({
        getActiveMemberAccess: async () => options.activeAccessByOrg?.[orgId] ?? null,
      }),
    },
    ORG_REGISTRY_DO: {
      getByName: () => ({
        getOrg: async (orgId: string) => options.registryOrgs?.[orgId] ?? null,
      }),
    },
    USER_REGISTRY_DO: {
      getByName: () => ({}),
    },
  } as unknown as AppEnv;
}

describe("authenticateMachineSession", () => {
  it("rejects blocked paths and non-dockyard paths", async () => {
    const env = createMachineAuthEnv({
      linkedOwner: "gt:1",
      cachedOrgs: [makeForgeOrg({ orgId: "gt_org_1" })],
      activeAccessByOrg: {
        gt_org_1: {
          role: "member",
          roles: ["member"],
          permissions: ["threads:read", "threads:write"],
          isAdmin: false,
        },
      },
    });
    const headers = {
      Authorization: `D7-Machine ${VALID_MACHINE_KEY}`,
      "X-D7-Environment-Id": "env_laptop_1",
    };

    for (const path of [
      "/api/other",
      "/api/dockyard/machines",
      "/api/dockyard/relay-session",
      "/api/dockyard/history",
      "/api/dockyard/preferences",
    ]) {
      const res = await authenticateMachineSession(
        new Request(`https://d7.example${path}`, { headers }),
        env,
      );
      expect(res).toBeNull();
    }
  });

  it("rejects invalid authorization key, missing environment header, or unlinked machine", async () => {
    const env = createMachineAuthEnv({ linkedOwner: "gt:1" });
    expect(
      await authenticateMachineSession(
        new Request("https://d7.example/api/dockyard/context", {
          headers: {
            Authorization: "D7-Machine short",
            "X-D7-Environment-Id": "env_1",
          },
        }),
        env,
      ),
    ).toBeNull();

    expect(
      await authenticateMachineSession(
        new Request("https://d7.example/api/dockyard/context", {
          headers: { Authorization: `D7-Machine ${VALID_MACHINE_KEY}` },
        }),
        env,
      ),
    ).toBeNull();

    const unlinkedEnv = createMachineAuthEnv({ linkedOwner: null });
    expect(
      await authenticateMachineSession(
        new Request("https://d7.example/api/dockyard/context", {
          headers: {
            Authorization: `D7-Machine ${VALID_MACHINE_KEY}`,
            "X-D7-Environment-Id": "env_1",
          },
        }),
        unlinkedEnv,
      ),
    ).toBeNull();
  });

  it("prefers activeOrgId and resolves canonical org metadata", async () => {
    const env = createMachineAuthEnv({
      linkedOwner: "gt:1",
      profile: {
        displayName: "Alice Chen",
        avatarUrl: "https://forge.example/alice.png",
        login: "alice",
        profileUrl: "https://forge.example/alice",
        activeOrgId: "gt_org_2",
        verifiedEmails: ["alice@acme.example"],
        updatedAt: 100,
      },
      cachedOrgs: [
        makeForgeOrg({ orgId: "gt_user_1", slug: "alice", name: "Alice", isPersonal: true }),
        makeForgeOrg({ orgId: "gt_org_1", slug: "acme", name: "Acme" }),
        makeForgeOrg({ orgId: "gt_org_2", slug: "beta-raw", name: "Beta Raw" }),
      ],
      activeAccessByOrg: {
        gt_org_2: {
          role: "admin",
          roles: ["admin"],
          permissions: ["org:manage", "threads:read", "threads:write"],
          isAdmin: true,
        },
      },
      registryOrgs: {
        gt_org_2: { orgId: "gt_org_2", slug: "beta", name: "Beta Corp" },
      },
    });

    const session = await authenticateMachineSession(
      new Request("https://d7.example/api/dockyard/workstreams", {
        headers: {
          Authorization: `D7-Machine ${VALID_MACHINE_KEY}`,
          "X-D7-Environment-Id": "env_laptop_1",
        },
      }),
      env,
    );

    expect(session).not.toBeNull();
    expect(session?.sessionMethod).toBe("machine-proxy");
    expect(session?.userId).toBe("gt:1");
    expect(session?.orgId).toBe("gt_org_2");
    expect(session?.orgSlug).toBe("beta");
    expect(session?.orgName).toBe("Beta Corp");
    expect(session?.authProvider).toBe("gitea");
    expect(session?.githubLogin).toBe("alice");
    expect(session?.displayName).toBe("Alice Chen");
    expect(session?.avatarUrl).toBe("https://forge.example/alice.png");
    expect(session?.isAdmin).toBe(true);
  });

  it("falls back to the first non-personal org with active membership when activeOrgId is inactive", async () => {
    const env = createMachineAuthEnv({
      linkedOwner: "gt:2",
      profile: {
        displayName: null,
        avatarUrl: null,
        login: "bob",
        profileUrl: null,
        activeOrgId: "gt_org_removed",
        verifiedEmails: [],
        updatedAt: 100,
      },
      cachedOrgs: [
        makeForgeOrg({ orgId: "gt_user_2", slug: "bob", name: "Bob", isPersonal: true }),
        makeForgeOrg({ orgId: "gt_org_removed", slug: "removed", name: "Removed" }),
        makeForgeOrg({ orgId: "gt_org_acme", slug: "acme", name: "Acme" }),
      ],
      activeAccessByOrg: {
        gt_org_removed: null,
        gt_org_acme: {
          role: "member",
          roles: ["member"],
          permissions: ["threads:read", "threads:write"],
          isAdmin: false,
        },
        gt_user_2: {
          role: "admin",
          roles: ["admin"],
          permissions: ["org:manage"],
          isAdmin: true,
        },
      },
    });

    const session = await authenticateMachineSession(
      new Request("https://d7.example/api/dockyard/context", {
        headers: {
          Authorization: `D7-Machine ${VALID_MACHINE_KEY}`,
          "X-D7-Environment-Id": "env_laptop_2",
        },
      }),
      env,
    );

    expect(session?.orgId).toBe("gt_org_acme");
    expect(session?.displayName).toBe("bob");
  });
});

describe("thread access resolution", () => {
  it("enforces owner, private, org_view, org_collaborate, user and team collaborators", () => {
    const baseRecord = {
      ownerUserId: "gt:alice",
      collaboratorUserIds: ["gt:bob"],
      collaboratorTeamIds: ["gt_team_core_eng"],
    };

    // Private: owner keeps owner, all non-owners (including collaborators/team members) get none
    expect(
      resolveThreadAccessRole(
        { ...baseRecord, accessMode: "private" },
        { viewerUserId: "gt:alice", viewerTeamIds: new Set(), viewerCanWrite: true },
      ),
    ).toBe("owner");
    expect(
      resolveThreadAccessRole(
        { ...baseRecord, accessMode: "private" },
        {
          viewerUserId: "gt:bob",
          viewerTeamIds: new Set(["gt_team_core_eng"]),
          viewerCanWrite: true,
        },
      ),
    ).toBe("none");

    // org_view: user collaborator & team collaborator upgrade to collaborate; others stay view
    expect(
      resolveThreadAccessRole(
        { ...baseRecord, accessMode: "org_view" },
        { viewerUserId: "gt:bob", viewerTeamIds: new Set(), viewerCanWrite: true },
      ),
    ).toBe("collaborate");
    expect(
      resolveThreadAccessRole(
        { ...baseRecord, accessMode: "org_view" },
        {
          viewerUserId: "gt:dave",
          viewerTeamIds: new Set(["gt_team_core_eng"]),
          viewerCanWrite: true,
        },
      ),
    ).toBe("collaborate");
    expect(
      resolveThreadAccessRole(
        { ...baseRecord, accessMode: "org_view" },
        {
          viewerUserId: "gt:carol",
          viewerTeamIds: new Set(["gt_team_design"]),
          viewerCanWrite: true,
        },
      ),
    ).toBe("view");

    // org_collaborate: writable members get collaborate, read-only viewers stay view
    expect(
      resolveThreadAccessRole(
        {
          ownerUserId: "gt:alice",
          accessMode: "org_collaborate",
          collaboratorUserIds: [],
          collaboratorTeamIds: [],
        },
        { viewerUserId: "gt:carol", viewerTeamIds: new Set(), viewerCanWrite: true },
      ),
    ).toBe("collaborate");
    expect(
      resolveThreadAccessRole(
        {
          ownerUserId: "gt:alice",
          accessMode: "org_collaborate",
          collaboratorUserIds: [],
          collaboratorTeamIds: [],
        },
        { viewerUserId: "gt:viewer", viewerTeamIds: new Set(), viewerCanWrite: false },
      ),
    ).toBe("view");
  });

  it("masks private threads as 404 on GET and enforces 403 on non-owner PUT", async () => {
    const bobSession: CloudSession = {
      sessionId: "ses_bob",
      userId: "gt:bob",
      orgId: "gt_org_acme",
      orgSlug: "acme",
      orgName: "Acme",
      role: "member",
      roles: ["member"],
      permissions: ["threads:read", "threads:write"],
      isAdmin: false,
      githubLogin: "bob",
      displayName: "Bob Rivera",
      avatarUrl: null,
      email: null,
      authProvider: "gitea",
      issuedAt: 1,
      expiresAt: 1_900_000_000_000,
      sessionMethod: "machine-proxy",
    };

    const sharedAccess: ThreadAccessSummary = {
      threadId: "thr_shared",
      environmentId: "env_alice",
      ownerUserId: "gt:alice",
      ownerDisplayName: "Alice Chen",
      accessMode: "org_view",
      collaboratorUserIds: [],
      collaboratorTeamIds: [],
      myRole: "view",
    };

    const env = {
      ORG_DO: {
        getByName: () => ({
          getThreadAccess: async (threadId: string) =>
            threadId === "thr_private"
              ? maskedThreadAccessSummary(threadId)
              : threadId === "thr_shared"
                ? sharedAccess
                : null,
          updateThreadAccess: async () => {
            throw createMultiplayerForbiddenError();
          },
        }),
      },
      USER_PROFILE_DO: {
        getByName: () => ({
          machineList: async () => [{ id: "m_alice", linked_at: "2026-01-01T00:00:00Z" }],
        }),
      },
      MACHINE_DO: {
        getByName: () => ({
          describe: async () => ({
            environmentId: "env_alice",
            label: "Alice Laptop",
            online: true,
          }),
          history: async (_owner: string, key: string) =>
            key === "thread:thr_shared"
              ? new TextEncoder().encode(JSON.stringify({ threadId: "thr_shared" })).buffer
              : null,
        }),
      },
    } as unknown as AppEnv;

    const getPrivate = await handleDockyardMultiplayerRoutes(
      new Request("https://acme.d7.example/api/dockyard/threads/thr_private/access"),
      env,
      bobSession,
    );
    expect(getPrivate?.status).toBe(404);

    const putForbidden = await handleDockyardMultiplayerRoutes(
      new Request("https://acme.d7.example/api/dockyard/threads/thr_shared/access", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accessMode: "private" }),
      }),
      env,
      bobSession,
    );
    expect(putForbidden?.status).toBe(403);

    const sharedHistory = await handleDockyardMultiplayerRoutes(
      new Request(
        "https://acme.d7.example/api/dockyard/threads/thr_shared/shared-history?environmentId=env_alice",
      ),
      env,
      bobSession,
    );
    expect(sharedHistory?.status).toBe(200);
    expect(await sharedHistory?.json()).toEqual({ threadId: "thr_shared" });

    const privateHistory = await handleDockyardMultiplayerRoutes(
      new Request(
        "https://acme.d7.example/api/dockyard/threads/thr_private/shared-history?environmentId=env_alice",
      ),
      env,
      bobSession,
    );
    expect(privateHistory?.status).toBe(404);
  });
});

describe("workstream item validation", () => {
  it("validates task, check, and note status contracts", () => {
    expect(validateWorkstreamItemStatus("task", undefined)).toEqual({ ok: true, status: "todo" });
    expect(validateWorkstreamItemStatus("task", "in_progress")).toEqual({
      ok: true,
      status: "in_progress",
    });
    expect(validateWorkstreamItemStatus("task", "done")).toEqual({ ok: true, status: "done" });
    expect(validateWorkstreamItemStatus("task", "passing").ok).toBe(false);

    expect(validateWorkstreamItemStatus("check", undefined)).toEqual({
      ok: true,
      status: "pending",
    });
    expect(validateWorkstreamItemStatus("check", "passing")).toEqual({
      ok: true,
      status: "passing",
    });
    expect(validateWorkstreamItemStatus("check", "failing")).toEqual({
      ok: true,
      status: "failing",
    });
    expect(validateWorkstreamItemStatus("check", "done").ok).toBe(false);

    expect(validateWorkstreamItemStatus("note", undefined)).toEqual({ ok: true, status: null });
    expect(validateWorkstreamItemStatus("note", null)).toEqual({ ok: true, status: null });
    expect(validateWorkstreamItemStatus("note", "todo").ok).toBe(false);
  });
});

describe("presence deduplication and private thread masking", () => {
  it("deduplicates same-user sessions preferring active workstream/thread location", () => {
    const peers: ReadonlyArray<OrgPresencePeer> = [
      {
        userId: "gt:alice",
        displayName: "Alice Chen",
        avatarUrl: null,
        workstreamId: null,
        environmentId: null,
        threadId: null,
        typingThreadId: null,
        updatedAt: 200,
      },
      {
        userId: "gt:alice",
        displayName: "Alice Chen",
        avatarUrl: null,
        workstreamId: "ws_1",
        environmentId: "env_1",
        threadId: "thr_private",
        typingThreadId: "thr_private",
        updatedAt: 100,
      },
      {
        userId: "gt:bob",
        displayName: "Bob Rivera",
        avatarUrl: null,
        workstreamId: "ws_1",
        environmentId: "env_2",
        threadId: "thr_public",
        typingThreadId: null,
        updatedAt: 150,
      },
    ];

    const deduped = deduplicatePresencePeers(peers);
    expect(deduped).toHaveLength(2);
    expect(deduped[0]?.userId).toBe("gt:alice");
    expect(deduped[0]?.workstreamId).toBe("ws_1");
    expect(deduped[0]?.threadId).toBe("thr_private");

    const maskedForBob = maskPresencePeersForViewer(deduped, (id) => id !== "thr_private");
    expect(maskedForBob[0]?.threadId).toBeNull();
    expect(maskedForBob[0]?.environmentId).toBeNull();
    expect(maskedForBob[0]?.typingThreadId).toBeNull();
    expect(maskedForBob[0]?.workstreamId).toBe("ws_1");
    expect(maskedForBob[1]?.threadId).toBe("thr_public");
  });
});
