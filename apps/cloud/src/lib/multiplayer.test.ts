import { runSqlMigrations } from "../db/migrate.ts";
import {
  type CloudFrame,
  CloudFrameJson,
  DOCKYARD_THREAD_TOOLS_PATH,
  MachineFrameJson,
} from "@t3tools/contracts/dockyardProtocol";
import * as Schema from "effect/Schema";
import * as NodeSqlite from "node:sqlite";
import { describe, expect, it, vi } from "vite-plus/test";
import type { AppEnv } from "../env.ts";
import { handleDockyardMultiplayerRoutes } from "../http/dockyard-multiplayer-routes.ts";
import { handleDockyardRoutes } from "../http/dockyard-routes.ts";
import {
  authenticateMachineSession,
  machineAccount,
  requestingMachineId,
  resolveOwnerMachine,
} from "../http/machines.ts";
import {
  createDurableObjectState,
  createFakeSocket,
  upgradeSocket,
} from "../testing/durableObject.ts";
import { encryptJson } from "./crypto.ts";
import { parseWatchDeliverySeq } from "../workstreams/watchDeliverySeq.ts";
import { buildMentionSnippet, extractMentionHandles } from "./mentions.ts";
import {
  formatCollaboratorPromptText,
  MAX_COLLABORATOR_PROMPT_CHARS,
  stripCollaboratorPromptPrefix,
} from "./message-author.ts";
import {
  computeChainedDueAt,
  createMultiplayerForbiddenError,
  deduplicatePresencePeers,
  maskedThreadAccessSummary,
  maskPresencePeersForViewer,
  resolveThreadAccessRole,
  sanitizeWorkstreamTaskPrompt,
  sanitizeWorkstreamTaskProvenance,
  stripRemoteUrlCredentials,
  validateWorkstreamItemStatus,
} from "./multiplayer.ts";
import type { ForgeOrg } from "./forge/index.ts";
import type {
  MultiplayerLiveServerEvent,
  OrgPickupableTask,
  OrgPresencePeer,
  OrgThreadAccessRequest,
  OrgThreadPromptSuggestion,
  RecordMentionsResult,
  ThreadAccessSummary,
  WorkstreamDetail,
  WorkstreamItemRecord,
  WorkstreamSummary,
  WorkstreamWithThreads,
} from "./multiplayer-types.ts";
import type { CloudSession } from "./session.ts";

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
const { OrgDO, orgMigrations } = await import("../durable-objects/org-do.ts");

const VALID_MACHINE_KEY = "A".repeat(43);
const encodeMachineFrame = Schema.encodeSync(MachineFrameJson);
const decodeCloudFrame = Schema.decodeSync(CloudFrameJson);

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
  readonly threadBindings?: Readonly<
    Record<
      string,
      {
        readonly localProjectId: string | null;
        readonly repoCanonicalKey: string | null;
        readonly repoFullName: string | null;
        readonly projectKnown?: boolean;
      } | null
    >
  >;
  readonly rejectMachineBindingRpc?: boolean;
  readonly rejectMachineHistoryRpc?: boolean;
  readonly rejectMachineListBindingsRpc?: boolean;
  readonly machineShell?: ArrayBuffer | null;
  readonly machineListBindings?: ReadonlyArray<{
    readonly threadId: string;
    readonly localProjectId: string | null;
    readonly repoCanonicalKey: string | null;
    readonly repoFullName: string | null;
  }>;
  readonly routingByOrg?: Readonly<
    Record<
      string,
      {
        readonly workstreamIds?: ReadonlyArray<string>;
        readonly activeThreadIds?: ReadonlyArray<string>;
        readonly nonArchivedThreadIds?: ReadonlyArray<string>;
        readonly isPersonal?: boolean | null;
        readonly forgeLogin?: string | null;
        readonly projectRepoKeys?: ReadonlyArray<string>;
        readonly manualLocalProjectIds?: ReadonlyArray<string>;
        readonly rejectRoutingRpc?: boolean;
        readonly legacyV1RoutingRpc?: boolean;
        readonly rejectAccessRpc?: boolean;
        readonly rejectScopeRpc?: boolean;
        readonly rejectWorkstreamRpc?: boolean;
        readonly rejectThreadContextRpc?: boolean;
        readonly legacyThreadContexts?: Readonly<
          Record<string, ReadonlyArray<{ readonly workstreamId: string; readonly status: string }>>
        >;
      }
    >
  >;
}): AppEnv {
  return {
    SESSION_SECRET: "test-secret",
    CREDENTIAL_ENCRYPTION_KEY: "test-key",
    MACHINE_DO: {
      getByName: () => ({
        linkedOwner: async () => options.linkedOwner ?? null,
        resolveThreadProjectBinding: async (
          _owner: string,
          input: { readonly threadId?: string | null; readonly localProjectId?: string | null },
        ) => {
          if (options.rejectMachineBindingRpc) {
            throw new Error("RPC method not found on older MachineDO");
          }
          if (
            input.threadId &&
            options.threadBindings &&
            input.threadId in options.threadBindings
          ) {
            return options.threadBindings[input.threadId] ?? null;
          }
          if (
            input.localProjectId &&
            options.threadBindings &&
            `project:${input.localProjectId}` in options.threadBindings
          ) {
            return options.threadBindings[`project:${input.localProjectId}`] ?? null;
          }
          return null;
        },
        ...(options.machineShell !== undefined || options.rejectMachineHistoryRpc
          ? {
              history: async () => {
                if (options.rejectMachineHistoryRpc) {
                  throw new Error("MachineDO history unavailable");
                }
                return options.machineShell ?? null;
              },
            }
          : {}),
        ...(options.machineListBindings !== undefined || options.rejectMachineListBindingsRpc
          ? {
              listThreadProjectBindings: async () => {
                if (options.rejectMachineListBindingsRpc) {
                  throw new Error("MachineDO listThreadProjectBindings unavailable");
                }
                return { bindings: options.machineListBindings ?? [] };
              },
            }
          : {}),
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
        getActiveMemberAccess: async () => {
          if (options.routingByOrg?.[orgId]?.rejectAccessRpc) {
            throw new Error("OrgDO unavailable");
          }
          return options.activeAccessByOrg?.[orgId] ?? null;
        },
        ...(options.routingByOrg
          ? {
              getWorkstream: async (workstreamId: string) => {
                const routing = options.routingByOrg?.[orgId];
                if (routing?.rejectWorkstreamRpc) {
                  throw new Error("getWorkstream failed");
                }
                return routing?.workstreamIds?.includes(workstreamId)
                  ? { workstream: { id: workstreamId } }
                  : null;
              },
              getThreadWorkstreamContext: async (threadId: string) => {
                const routing = options.routingByOrg?.[orgId];
                if (routing?.rejectThreadContextRpc) {
                  throw new Error("getThreadWorkstreamContext failed");
                }
                if (routing?.legacyThreadContexts && threadId in routing.legacyThreadContexts) {
                  return [...(routing.legacyThreadContexts[threadId] ?? [])];
                }
                const entries: Array<{ workstreamId: string; status: string }> = [];
                if (routing?.activeThreadIds?.includes(threadId)) {
                  entries.push({ workstreamId: `ws_active_${orgId}`, status: "active" });
                } else if (routing?.nonArchivedThreadIds?.includes(threadId)) {
                  entries.push({ workstreamId: `ws_completed_${orgId}`, status: "completed" });
                }
                return entries;
              },
              getMachineProjectScope: async () => {
                const routing = options.routingByOrg?.[orgId];
                if (routing?.rejectScopeRpc) {
                  throw new Error("Scope RPC failed");
                }
                const access = options.activeAccessByOrg?.[orgId] ?? null;
                if (!access) return null;
                return {
                  isPersonal: routing?.isPersonal === true,
                  forgeLogin: routing?.forgeLogin ?? null,
                  projectRepoKeys: routing?.projectRepoKeys ?? [],
                  manualLocalProjectIds: routing?.manualLocalProjectIds ?? [],
                  hasAnyCheckoutsForMachine: (routing?.manualLocalProjectIds?.length ?? 0) > 0,
                };
              },
              getMachineRoutingContext: async (input: {
                readonly threadId?: string | null;
                readonly workstreamId?: string | null;
              }) => {
                const routing = options.routingByOrg?.[orgId];
                if (routing?.rejectRoutingRpc) {
                  throw new Error("RPC method not found on older OrgDO");
                }
                const access = options.activeAccessByOrg?.[orgId] ?? null;
                if (!access) return null;
                const hasActive = Boolean(
                  input.threadId && routing?.activeThreadIds?.includes(input.threadId),
                );
                const hasNonArchived =
                  hasActive ||
                  Boolean(
                    input.threadId && routing?.nonArchivedThreadIds?.includes(input.threadId),
                  );
                return {
                  access,
                  hasWorkstream: Boolean(
                    input.workstreamId && routing?.workstreamIds?.includes(input.workstreamId),
                  ),
                  // Legacy v1 OrgDO reported every non-archived link in hasActiveThreadWorkstream
                  // and omitted hasNonArchivedThreadWorkstream.
                  hasActiveThreadWorkstream: routing?.legacyV1RoutingRpc
                    ? hasNonArchived
                    : hasActive,
                  ...(routing?.legacyV1RoutingRpc
                    ? {}
                    : { hasNonArchivedThreadWorkstream: hasNonArchived }),
                  isPersonal: routing?.isPersonal ?? null,
                  forgeLogin: routing?.forgeLogin ?? null,
                  projectRepoKeys: routing?.projectRepoKeys ?? [],
                  manualLocalProjectIds: routing?.manualLocalProjectIds ?? [],
                };
              },
            }
          : {}),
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

  it("routes thread-scoped requests with strict priority, rolling-deploy fallback, and fail-closed writes", async () => {
    const memberAccess = {
      role: "member",
      roles: ["member"],
      permissions: ["threads:read", "threads:write"],
      isAdmin: false,
    };
    const baseOrgs = [
      makeForgeOrg({
        orgId: "gh_user_349160",
        slug: "semistrict",
        login: "semistrict",
        name: "Ramon",
        isPersonal: true,
      }),
      makeForgeOrg({
        orgId: "gh_org_langchain",
        slug: "langchain-ai",
        login: "langchain-ai",
        name: "LangChain",
        isPersonal: false,
      }),
      makeForgeOrg({
        orgId: "gh_org_beta",
        slug: "beta-corp",
        login: "beta-corp",
        name: "Beta Corp",
        isPersonal: false,
      }),
    ];
    const baseAccess = {
      gh_user_349160: { ...memberAccess, role: "admin", roles: ["admin"], isAdmin: true },
      gh_org_langchain: memberAccess,
      gh_org_beta: memberAccess,
    };
    const baseHeaders = {
      Authorization: `D7-Machine ${VALID_MACHINE_KEY}`,
      "X-D7-Environment-Id": "env_mac",
    };

    const env = createMachineAuthEnv({
      linkedOwner: "gh:349160",
      profile: {
        displayName: "Ramon",
        avatarUrl: null,
        login: "semistrict",
        profileUrl: null,
        activeOrgId: "gh_org_langchain",
        verifiedEmails: [],
        updatedAt: 100,
      },
      cachedOrgs: baseOrgs,
      activeAccessByOrg: baseAccess,
      threadBindings: {
        thr_personal_falsim: {
          localProjectId: "proj_falsim",
          repoCanonicalKey: "github.com/semistrict/falsim",
          repoFullName: "semistrict/falsim",
          projectKnown: true,
        },
        thr_leaked_both: {
          localProjectId: "proj_cladefs",
          repoCanonicalKey: "github.com/semistrict/cladefs",
          repoFullName: "semistrict/cladefs",
          projectKnown: true,
        },
        thr_langchain_repo: {
          localProjectId: "proj_openswe",
          repoCanonicalKey: "github.com/langchain-ai/open-swe",
          repoFullName: "langchain-ai/open-swe",
          projectKnown: true,
        },
        thr_ambiguous: {
          localProjectId: "proj_shared_both",
          repoCanonicalKey: null,
          repoFullName: null,
          projectKnown: true,
        },
        thr_completed_in_shared: {
          localProjectId: "proj_falsim",
          repoCanonicalKey: "github.com/semistrict/falsim",
          repoFullName: "semistrict/falsim",
          projectKnown: true,
        },
        "project:proj_falsim": {
          localProjectId: "proj_falsim",
          repoCanonicalKey: "github.com/semistrict/falsim",
          repoFullName: "semistrict/falsim",
          projectKnown: true,
        },
      },
      routingByOrg: {
        gh_user_349160: {
          workstreamIds: ["ws_personal_l1", "wsi_personal"],
          activeThreadIds: ["thr_personal_falsim", "thr_leaked_both"],
          isPersonal: true,
          forgeLogin: "semistrict",
          projectRepoKeys: ["github.com/semistrict/falsim", "github.com/semistrict/cladefs"],
        },
        gh_org_langchain: {
          workstreamIds: ["ws_langchain_only", "ws_leaked_wave2"],
          activeThreadIds: ["thr_leaked_both", "thr_langchain_repo"],
          nonArchivedThreadIds: ["thr_completed_in_shared"],
          isPersonal: false,
          forgeLogin: "langchain-ai",
          // Even if a stale project row exists in the shared org, personal forge login wins.
          projectRepoKeys: ["github.com/langchain-ai/open-swe", "github.com/semistrict/falsim"],
          manualLocalProjectIds: ["proj_shared_both"],
        },
        gh_org_beta: {
          workstreamIds: ["ws_beta_only"],
          activeThreadIds: [],
          isPersonal: false,
          forgeLogin: "beta-corp",
          projectRepoKeys: [],
          manualLocalProjectIds: ["proj_shared_both"],
        },
      },
    });

    // 1. Explicit workstreamId in path beats caller project, caller thread link, AND activeOrgId.
    const wsGet = await authenticateMachineSession(
      new Request("https://d7.example/api/dockyard/workstreams/ws_personal_l1/events", {
        headers: { ...baseHeaders, "X-D7-Thread-Id": "thr_langchain_repo" },
      }),
      env,
    );
    expect(wsGet?.orgId).toBe("gh_user_349160");

    // 2. Explicit workstreamId in thread-tools body beats caller project, link, AND activeOrgId.
    const threadTool = await authenticateMachineSession(
      new Request("https://d7.example/api/dockyard/thread-tools", {
        method: "POST",
        headers: {
          ...baseHeaders,
          "X-D7-Thread-Id": "thr_langchain_repo",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          name: "d7_get_workstream",
          arguments: { workstreamId: "ws_personal_l1" },
        }),
      }),
      env,
    );
    expect(threadTool?.orgId).toBe("gh_user_349160");

    // 2b. Newly-spawned review subagent threads not yet in MachineDO's shell route to the
    // project's org via X-D7-Local-Project-Id rather than falling back to activeOrgId.
    const reviewSubagentTool = await authenticateMachineSession(
      new Request("https://d7.example/api/dockyard/thread-tools", {
        method: "POST",
        headers: {
          ...baseHeaders,
          "X-D7-Thread-Id": "thread:delegated-task:review-unsynced",
          "X-D7-Local-Project-Id": "proj_falsim",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          name: "d7_review_start",
          arguments: { reviewId: "rev_123" },
        }),
      }),
      env,
    );
    expect(reviewSubagentTool?.orgId).toBe("gh_user_349160");

    // 2c. Explicit arguments.localProjectId takes precedence over the ambient caller header.
    const explicitProjectOverridesHeader = await authenticateMachineSession(
      new Request("https://d7.example/api/dockyard/thread-tools", {
        method: "POST",
        headers: {
          ...baseHeaders,
          "X-D7-Thread-Id": "thread:delegated-task:review-unsynced",
          "X-D7-Local-Project-Id": "proj_openswe",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          name: "d7_review_request",
          arguments: { title: "Cross-project review", localProjectId: "proj_falsim" },
        }),
      }),
      env,
    );
    expect(explicitProjectOverridesHeader?.orgId).toBe("gh_user_349160");

    // 2d. Explicit arguments.sourceWorkstreamId in thread-tools (e.g. d7_move_workstream_items)
    // routes to the source workstream's org both with and without X-D7-Thread-Id.
    const moveItemsTool = await authenticateMachineSession(
      new Request("https://d7.example/api/dockyard/thread-tools", {
        method: "POST",
        headers: {
          ...baseHeaders,
          "X-D7-Thread-Id": "thr_langchain_repo",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          name: "d7_move_workstream_items",
          arguments: {
            sourceWorkstreamId: "ws_personal_l1",
            destinationWorkstreamId: "ws_personal_l2",
            itemIds: ["wsi_1"],
          },
        }),
      }),
      env,
    );
    expect(moveItemsTool?.orgId).toBe("gh_user_349160");

    const threadlessMoveTool = await authenticateMachineSession(
      new Request("https://d7.example/api/dockyard/thread-tools", {
        method: "POST",
        headers: {
          ...baseHeaders,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          name: "d7_move_workstream_items",
          arguments: {
            sourceWorkstreamId: "ws_personal_l1",
            destinationWorkstreamId: "ws_personal_l2",
            itemIds: ["wsi_1"],
          },
        }),
      }),
      env,
    );
    expect(threadlessMoveTool?.orgId).toBe("gh_user_349160");

    // 2e. Code carries its ids in its text, so a workstream named there picks the org too.
    const callTool = (name: string, input: unknown, threadId = "thr_langchain_repo") =>
      authenticateMachineSession(
        new Request("https://d7.example/api/dockyard/thread-tools", {
          method: "POST",
          headers: {
            ...baseHeaders,
            "X-D7-Thread-Id": threadId,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ name, arguments: input }),
        }),
        env,
      );
    const transact = (code: string, threadId?: string) =>
      callTool("d7_transact", { code }, threadId);
    for (const code of [
      'async (d7) => d7.workstreams.get("ws_personal_l1").addItem({ kind: "note", title: "N" })',
      'async (d7) => d7.tasks.get("wsi_personal").complete()',
    ]) {
      expect((await transact(code))?.orgId, code).toBe("gh_user_349160");
    }
    // What is new goes by the project, also when its text or the code names a workstream elsewhere.
    for (const code of [
      "async (d7) => d7.workstreams.list()",
      'async (d7) => d7.workstreams.create({ title: "N", goal: "It\'s after ws_personal_l1." })',
      "// After ws_personal_l1\nasync (d7) => d7.workstreams.create({ title: 'N' })",
      `async (d7) => {
        const { title } = await d7.workstreams.get("ws_personal_l1");
        return \`Made \${(await d7.workstreams.create({ title })).id}\`;
      }`,
      `async (d7) => {
        const source = "ws_personal_l1";
        await d7.memories.add({ slug: "s", summary: "From " + source, body: "b" });
      }`,
    ]) {
      expect((await transact(code))?.orgId, code).toBe("gh_org_langchain");
    }
    // A way to create that the text does not show is refused where it would be in the wrong place.
    const aliased = `async (d7) => {
      const { title } = await d7.workstreams.get("ws_personal_l1");
      const { create } = d7.workstreams;
      return create({ title });
    }`;
    expect(await transact(aliased)).toMatchObject({
      orgId: "gh_user_349160",
      misplacedActions: expect.arrayContaining(["workstreams.create", "memories.add"]),
    });
    expect(await transact("async ({ memories: { add } }) => add({})")).not.toHaveProperty(
      "misplacedActions",
    );
    // Two creates that would go to different organizations: the one that goes elsewhere is refused.
    const mixed = `async (d7) => {
      if (!(await d7.workstreams.list()).length) await d7.workstreams.create({ title: "N" });
      await d7.memories.add({ slug: "s", summary: "s", body: "b" });
    }`;
    expect(await transact(mixed, "thr_completed_in_shared")).toMatchObject({
      orgId: "gh_user_349160",
      misplacedActions: expect.arrayContaining(["memories.add"]),
    });
    // A tool that is no code does only what its name says, where its input says.
    const request = { title: "R", repo: "acme/app", workstreamId: "ws_personal_l1" };
    const requested = await callTool("d7_review_request", request);
    expect(requested?.orgId).toBe("gh_user_349160");
    expect(requested).not.toHaveProperty("misplacedActions");

    // 3. Explicit workstreamId query on thread access/workstream-context scopes thread moves to the
    // destination workstream's org rather than the thread's own org.
    const scopedMoveLookup = await authenticateMachineSession(
      new Request(
        "https://d7.example/api/dockyard/threads/thr_langchain_repo/access?workstreamId=ws_beta_only",
        { headers: { ...baseHeaders, "X-D7-Thread-Id": "thr_langchain_repo" } },
      ),
      env,
    );
    expect(scopedMoveLookup?.orgId).toBe("gh_org_beta");

    // 4. Creating a workstream from a personal-repo thread (even if previously leaked into LangChain)
    // routes to the personal org instead of creating a duplicate inside LangChain.
    const createWs = await authenticateMachineSession(
      new Request("https://d7.example/api/dockyard/workstreams", {
        method: "POST",
        headers: {
          ...baseHeaders,
          "X-D7-Thread-Id": "thr_leaked_both",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          title: "Falsim Wave 2",
          projectRepos: ["semistrict/cladefs"],
        }),
      }),
      env,
    );
    expect(createWs?.orgId).toBe("gh_user_349160");

    // 5. workstream-context without X-D7-Thread-Id (legacy running local servers) still routes
    // by known projectId fallback for brand-new unsynced threads.
    const wsContext = await authenticateMachineSession(
      new Request(
        "https://d7.example/api/dockyard/threads/thr_brand_new/workstream-context?projectId=proj_falsim",
        { headers: baseHeaders },
      ),
      env,
    );
    expect(wsContext?.orgId).toBe("gh_user_349160");

    // 6. Unknown bare localProjectId (not in shell yet) does NOT falsely claim personal ownership;
    // it falls back to activeOrgId (LangChain) rather than leaking personal memories.
    const unknownProjectContext = await authenticateMachineSession(
      new Request(
        "https://d7.example/api/dockyard/threads/thr_brand_new/workstream-context?projectId=proj_unsynced_shared",
        { headers: baseHeaders },
      ),
      env,
    );
    expect(unknownProjectContext?.orgId).toBe("gh_org_langchain");

    // 7. Canonical repo query hint (host/owner/repo) routes to the matching shared org, not personal.
    const canonicalRepoContext = await authenticateMachineSession(
      new Request(
        "https://d7.example/api/dockyard/threads/thr_unsynced/workstream-context?repo=github.com/langchain-ai/open-swe",
        { headers: baseHeaders },
      ),
      createMachineAuthEnv({
        linkedOwner: "gh:349160",
        profile: {
          displayName: "Ramon",
          avatarUrl: null,
          login: "semistrict",
          profileUrl: null,
          activeOrgId: "gh_user_349160",
          verifiedEmails: [],
          updatedAt: 100,
        },
        cachedOrgs: baseOrgs,
        activeAccessByOrg: baseAccess,
        routingByOrg: {
          gh_user_349160: { isPersonal: true, forgeLogin: "semistrict" },
          gh_org_langchain: {
            isPersonal: false,
            forgeLogin: "langchain-ai",
            projectRepoKeys: ["github.com/langchain-ai/open-swe"],
          },
          gh_org_beta: { isPersonal: false, forgeLogin: "beta-corp" },
        },
      }),
    );
    expect(canonicalRepoContext?.orgId).toBe("gh_org_langchain");

    // 8. A thread in a LangChain repo routes to LangChain even when activeOrgId is personal.
    const personalActiveEnv = createMachineAuthEnv({
      linkedOwner: "gh:349160",
      profile: {
        displayName: "Ramon",
        avatarUrl: null,
        login: "semistrict",
        profileUrl: null,
        activeOrgId: "gh_user_349160",
        verifiedEmails: [],
        updatedAt: 100,
      },
      cachedOrgs: baseOrgs,
      activeAccessByOrg: baseAccess,
      threadBindings: {
        thr_langchain_repo: {
          localProjectId: "proj_openswe",
          repoCanonicalKey: "github.com/langchain-ai/open-swe",
          repoFullName: "langchain-ai/open-swe",
          projectKnown: true,
        },
      },
      routingByOrg: {
        gh_user_349160: { isPersonal: true, forgeLogin: "semistrict" },
        gh_org_langchain: {
          isPersonal: false,
          forgeLogin: "langchain-ai",
          projectRepoKeys: ["github.com/langchain-ai/open-swe"],
        },
        gh_org_beta: { isPersonal: false, forgeLogin: "beta-corp" },
      },
    });
    const langchainList = await authenticateMachineSession(
      new Request("https://d7.example/api/dockyard/workstreams?include=threads", {
        headers: { ...baseHeaders, "X-D7-Thread-Id": "thr_langchain_repo" },
      }),
      personalActiveEnv,
    );
    expect(langchainList?.orgId).toBe("gh_org_langchain");

    // 9. A completed/paused workstream link in a shared org does NOT redirect unscoped task
    // suggestions away from the personal project org into the shared org's Team Backlog.
    const implicitSuggest = await authenticateMachineSession(
      new Request("https://d7.example/api/dockyard/tasks/suggest", {
        method: "POST",
        headers: {
          ...baseHeaders,
          "X-D7-Thread-Id": "thr_completed_in_shared",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ title: "Follow up", prompt: "Do X" }),
      }),
      env,
    );
    expect(implicitSuggest?.orgId).toBe("gh_user_349160");

    // 10. Ambiguous shared-org project matches fail closed on implicit writes instead of writing to
    // an unrelated active org.
    const ambiguousWriteEnv = createMachineAuthEnv({
      linkedOwner: "gh:349160",
      profile: {
        displayName: "Ramon",
        avatarUrl: null,
        login: "semistrict",
        profileUrl: null,
        activeOrgId: "gh_user_349160",
        verifiedEmails: [],
        updatedAt: 100,
      },
      cachedOrgs: baseOrgs,
      activeAccessByOrg: baseAccess,
      threadBindings: {
        thr_ambiguous: {
          localProjectId: "proj_shared_both",
          repoCanonicalKey: null,
          repoFullName: null,
          projectKnown: true,
        },
      },
      routingByOrg: {
        gh_user_349160: { isPersonal: true, forgeLogin: "semistrict" },
        gh_org_langchain: {
          isPersonal: false,
          forgeLogin: "langchain-ai",
          manualLocalProjectIds: ["proj_shared_both"],
        },
        gh_org_beta: {
          isPersonal: false,
          forgeLogin: "beta-corp",
          manualLocalProjectIds: ["proj_shared_both"],
        },
      },
    });
    const ambiguousCreate = await authenticateMachineSession(
      new Request("https://d7.example/api/dockyard/workstreams", {
        method: "POST",
        headers: {
          ...baseHeaders,
          "X-D7-Thread-Id": "thr_ambiguous",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ title: "Ambiguous" }),
      }),
      ambiguousWriteEnv,
    );
    expect(ambiguousCreate).toBeNull();

    // 11. Mixed rolling deployment: legacy OrgDOs resolve explicit workstreams and thread links
    // via legacy RPCs, and fail closed on implicit writes when any probe fails.
    const mixedRolloutEnv = createMachineAuthEnv({
      linkedOwner: "gh:349160",
      profile: {
        displayName: "Ramon",
        avatarUrl: null,
        login: "semistrict",
        profileUrl: null,
        activeOrgId: "gh_org_langchain",
        verifiedEmails: [],
        updatedAt: 100,
      },
      cachedOrgs: baseOrgs,
      activeAccessByOrg: baseAccess,
      rejectMachineBindingRpc: true,
      machineShell: new TextEncoder().encode(
        JSON.stringify({
          projects: [
            {
              id: "proj_falsim",
              title: "falsim",
              workspaceRoot: "/work/falsim",
              repositoryIdentity: {
                canonicalKey: "github.com/semistrict/falsim",
              },
            },
            {
              id: "proj_openswe",
              title: "open-swe",
              workspaceRoot: "/work/open-swe",
              repositoryIdentity: {
                canonicalKey: "github.com/langchain-ai/open-swe",
              },
            },
          ],
          threads: [
            { id: "thr_personal_falsim", projectId: "proj_falsim" },
            { id: "thr_langchain_repo", projectId: "proj_openswe" },
            { id: "thr_v1_completed", projectId: "proj_falsim" },
            { id: "thr_legacy_active_in_beta", projectId: "proj_falsim" },
          ],
        }),
      ).buffer,
      routingByOrg: {
        gh_user_349160: {
          rejectRoutingRpc: true,
          isPersonal: true,
          forgeLogin: "semistrict",
          projectRepoKeys: ["github.com/semistrict/falsim"],
        },
        gh_org_langchain: {
          legacyV1RoutingRpc: true,
          nonArchivedThreadIds: ["thr_v1_completed"],
          isPersonal: false,
          forgeLogin: "langchain-ai",
          projectRepoKeys: ["github.com/langchain-ai/open-swe"],
        },
        gh_org_beta: {
          rejectRoutingRpc: true,
          workstreamIds: ["ws_on_old_beta"],
          activeThreadIds: ["thr_legacy_active_in_beta"],
          isPersonal: false,
          forgeLogin: "beta-corp",
          projectRepoKeys: [],
        },
      },
    });
    const mixedCreate = await authenticateMachineSession(
      new Request("https://d7.example/api/dockyard/workstreams", {
        method: "POST",
        headers: {
          ...baseHeaders,
          "X-D7-Thread-Id": "thr_personal_falsim",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ title: "During rollout" }),
      }),
      mixedRolloutEnv,
    );
    expect(mixedCreate?.orgId).toBe("gh_user_349160");

    // Explicit workstream owned by legacy org Beta beats caller project (LangChain) and activeOrgId.
    const mixedExplicitWs = await authenticateMachineSession(
      new Request("https://d7.example/api/dockyard/workstreams/ws_on_old_beta", {
        headers: { ...baseHeaders, "X-D7-Thread-Id": "thr_langchain_repo" },
      }),
      mixedRolloutEnv,
    );
    expect(mixedExplicitWs?.orgId).toBe("gh_org_beta");

    // Legacy v1 OrgDO with a completed link does not redirect suggestTask into LangChain's backlog.
    const v1CompletedSuggest = await authenticateMachineSession(
      new Request("https://d7.example/api/dockyard/tasks/suggest", {
        method: "POST",
        headers: {
          ...baseHeaders,
          "X-D7-Thread-Id": "thr_v1_completed",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ title: "Personal task" }),
      }),
      mixedRolloutEnv,
    );
    expect(v1CompletedSuggest?.orgId).toBe("gh_user_349160");

    // Legacy OrgDO rejecting getMachineRoutingContext still recovers an active link for suggestTask.
    const legacyActiveSuggest = await authenticateMachineSession(
      new Request("https://d7.example/api/dockyard/tasks/suggest", {
        method: "POST",
        headers: {
          ...baseHeaders,
          "X-D7-Thread-Id": "thr_legacy_active_in_beta",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ title: "Beta task" }),
      }),
      mixedRolloutEnv,
    );
    expect(legacyActiveSuggest?.orgId).toBe("gh_org_beta");

    // When a legacy OrgDO fails getThreadWorkstreamContext, getMachineProjectScope, or
    // getActiveMemberAccess, implicit writes fail closed instead of leaking to another org.
    for (const failureFlag of [
      { rejectThreadContextRpc: true },
      { rejectScopeRpc: true },
      { rejectAccessRpc: true },
    ] as const) {
      const brokenOrgEnv = createMachineAuthEnv({
        linkedOwner: "gh:349160",
        profile: {
          displayName: "Ramon",
          avatarUrl: null,
          login: "semistrict",
          profileUrl: null,
          activeOrgId: "gh_org_langchain",
          verifiedEmails: [],
          updatedAt: 100,
        },
        cachedOrgs: baseOrgs.slice(0, 2),
        activeAccessByOrg: {
          gh_user_349160: baseAccess.gh_user_349160,
          gh_org_langchain: baseAccess.gh_org_langchain,
        },
        threadBindings: {
          thr_personal_falsim: {
            localProjectId: "proj_falsim",
            repoCanonicalKey: "github.com/semistrict/falsim",
            repoFullName: "semistrict/falsim",
            projectKnown: true,
          },
        },
        routingByOrg: {
          gh_user_349160: {
            isPersonal: true,
            forgeLogin: "semistrict",
            projectRepoKeys: ["github.com/semistrict/falsim"],
          },
          gh_org_langchain: {
            rejectRoutingRpc: true,
            ...failureFlag,
            isPersonal: false,
            forgeLogin: "langchain-ai",
          },
        },
      });
      const failedSuggest = await authenticateMachineSession(
        new Request("https://d7.example/api/dockyard/tasks/suggest", {
          method: "POST",
          headers: {
            ...baseHeaders,
            "X-D7-Thread-Id": "thr_personal_falsim",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ title: "Should fail closed" }),
        }),
        brokenOrgEnv,
      );
      expect(failedSuggest).toBeNull();
    }

    // Failed active-link probe on one org must fail closed on implicit memory writes instead of
    // routing to a completed link in the project-owning org.
    const failedActiveMemoryEnv = createMachineAuthEnv({
      linkedOwner: "gh:349160",
      profile: {
        displayName: "Ramon",
        avatarUrl: null,
        login: "semistrict",
        profileUrl: null,
        activeOrgId: "gh_org_langchain",
        verifiedEmails: [],
        updatedAt: 100,
      },
      cachedOrgs: baseOrgs.slice(0, 2),
      activeAccessByOrg: {
        gh_user_349160: baseAccess.gh_user_349160,
        gh_org_langchain: baseAccess.gh_org_langchain,
      },
      threadBindings: {
        thr_shared_completed: {
          localProjectId: "proj_openswe",
          repoCanonicalKey: "github.com/langchain-ai/open-swe",
          repoFullName: "langchain-ai/open-swe",
          projectKnown: true,
        },
      },
      routingByOrg: {
        gh_user_349160: {
          rejectRoutingRpc: true,
          rejectThreadContextRpc: true,
          isPersonal: true,
          forgeLogin: "semistrict",
        },
        gh_org_langchain: {
          nonArchivedThreadIds: ["thr_shared_completed"],
          isPersonal: false,
          forgeLogin: "langchain-ai",
          projectRepoKeys: ["github.com/langchain-ai/open-swe"],
        },
      },
    });
    expect(
      await authenticateMachineSession(
        new Request("https://d7.example/api/dockyard/memories", {
          method: "POST",
          headers: {
            ...baseHeaders,
            "X-D7-Thread-Id": "thr_shared_completed",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ title: "Must not route to completed link" }),
        }),
        failedActiveMemoryEnv,
      ),
    ).toBeNull();

    // Capped legacy getThreadWorkstreamContext page (10 completed entries) cannot prove absence
    // of an 11th active link during v1 rollout, so implicit suggestTask fails closed.
    const cappedLegacyContextEnv = createMachineAuthEnv({
      linkedOwner: "gh:349160",
      profile: {
        displayName: "Ramon",
        avatarUrl: null,
        login: "semistrict",
        profileUrl: null,
        activeOrgId: "gh_org_langchain",
        verifiedEmails: [],
        updatedAt: 100,
      },
      cachedOrgs: baseOrgs.slice(0, 2),
      activeAccessByOrg: {
        gh_user_349160: baseAccess.gh_user_349160,
        gh_org_langchain: baseAccess.gh_org_langchain,
      },
      threadBindings: {
        thr_many_completed: {
          localProjectId: "proj_openswe",
          repoCanonicalKey: "github.com/langchain-ai/open-swe",
          repoFullName: "langchain-ai/open-swe",
          projectKnown: true,
        },
      },
      routingByOrg: {
        gh_user_349160: {
          legacyV1RoutingRpc: true,
          nonArchivedThreadIds: ["thr_many_completed"],
          legacyThreadContexts: {
            thr_many_completed: Array.from({ length: 10 }, (_, idx) => ({
              workstreamId: `ws_old_${idx}`,
              status: "completed",
            })),
          },
          isPersonal: true,
          forgeLogin: "semistrict",
        },
        gh_org_langchain: {
          isPersonal: false,
          forgeLogin: "langchain-ai",
          projectRepoKeys: ["github.com/langchain-ai/open-swe"],
        },
      },
    });
    expect(
      await authenticateMachineSession(
        new Request("https://d7.example/api/dockyard/tasks/suggest", {
          method: "POST",
          headers: {
            ...baseHeaders,
            "X-D7-Thread-Id": "thr_many_completed",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ title: "Must fail closed on capped context page" }),
        }),
        cappedLegacyContextEnv,
      ),
    ).toBeNull();

    // 12. Ambiguous active thread links without a unique project winner fail closed on implicit
    // writes (task suggest and memory writes) regardless of browser activeOrgId.
    const ambiguousLinksEnv = createMachineAuthEnv({
      linkedOwner: "gh:349160",
      profile: {
        displayName: "Ramon",
        avatarUrl: null,
        login: "semistrict",
        profileUrl: null,
        activeOrgId: "gh_org_langchain",
        verifiedEmails: [],
        updatedAt: 100,
      },
      cachedOrgs: baseOrgs,
      activeAccessByOrg: baseAccess,
      threadBindings: {
        thr_dual_active: {
          localProjectId: "proj_shared_both",
          repoCanonicalKey: null,
          repoFullName: null,
          projectKnown: true,
        },
      },
      routingByOrg: {
        gh_user_349160: { isPersonal: true, forgeLogin: "semistrict" },
        gh_org_langchain: {
          activeThreadIds: ["thr_dual_active"],
          isPersonal: false,
          forgeLogin: "langchain-ai",
          manualLocalProjectIds: ["proj_shared_both"],
        },
        gh_org_beta: {
          activeThreadIds: ["thr_dual_active"],
          isPersonal: false,
          forgeLogin: "beta-corp",
          manualLocalProjectIds: ["proj_shared_both"],
        },
      },
    });
    expect(
      await authenticateMachineSession(
        new Request("https://d7.example/api/dockyard/tasks/suggest", {
          method: "POST",
          headers: {
            ...baseHeaders,
            "X-D7-Thread-Id": "thr_dual_active",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ title: "Ambiguous link suggest" }),
        }),
        ambiguousLinksEnv,
      ),
    ).toBeNull();
    expect(
      await authenticateMachineSession(
        new Request("https://d7.example/api/dockyard/memories", {
          method: "POST",
          headers: {
            ...baseHeaders,
            "X-D7-Thread-Id": "thr_dual_active",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ title: "Ambiguous memory write" }),
        }),
        ambiguousLinksEnv,
      ),
    ).toBeNull();
    // The same as a tool: one of those that d7_transact replaced, and code.
    for (const [name, args] of [
      ["d7_add_memory", { slug: "s", summary: "s", body: "b" }],
      ["d7_transact", { code: "```js\nasync (d7) => d7.memories.add({ slug: 's' })\n```" }],
    ] as const) {
      expect(
        await authenticateMachineSession(
          new Request("https://d7.example/api/dockyard/thread-tools", {
            method: "POST",
            headers: {
              ...baseHeaders,
              "X-D7-Thread-Id": "thr_dual_active",
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ name, arguments: args }),
          }),
          ambiguousLinksEnv,
        ),
        name,
      ).toBeNull();
    }

    // 13. All MachineDO binding RPCs failing fails closed on implicit writes instead of falling
    // back to the browser activeOrgId.
    const failedBindingEnv = createMachineAuthEnv({
      linkedOwner: "gh:349160",
      profile: {
        displayName: "Ramon",
        avatarUrl: null,
        login: "semistrict",
        profileUrl: null,
        activeOrgId: "gh_org_langchain",
        verifiedEmails: [],
        updatedAt: 100,
      },
      cachedOrgs: baseOrgs.slice(0, 2),
      activeAccessByOrg: {
        gh_user_349160: baseAccess.gh_user_349160,
        gh_org_langchain: baseAccess.gh_org_langchain,
      },
      rejectMachineBindingRpc: true,
      rejectMachineHistoryRpc: true,
      rejectMachineListBindingsRpc: true,
      routingByOrg: {
        gh_user_349160: { isPersonal: true, forgeLogin: "semistrict" },
        gh_org_langchain: { isPersonal: false, forgeLogin: "langchain-ai" },
      },
    });
    expect(
      await authenticateMachineSession(
        new Request("https://d7.example/api/dockyard/workstreams", {
          method: "POST",
          headers: {
            ...baseHeaders,
            "X-D7-Thread-Id": "thr_personal_unlinked",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ title: "Must fail closed when binding lookup fails" }),
        }),
        failedBindingEnv,
      ),
    ).toBeNull();

    // 14. Legacy listThreadProjectBindings returning a bare localProjectId without repo info
    // does not claim personal ownership (stays unmatched for shared activeOrgId reads) while still
    // honoring manual local project bindings.
    const legacyListBareEnv = createMachineAuthEnv({
      linkedOwner: "gh:349160",
      profile: {
        displayName: "Ramon",
        avatarUrl: null,
        login: "semistrict",
        profileUrl: null,
        activeOrgId: "gh_org_langchain",
        verifiedEmails: [],
        updatedAt: 100,
      },
      cachedOrgs: baseOrgs,
      activeAccessByOrg: baseAccess,
      rejectMachineBindingRpc: true,
      rejectMachineHistoryRpc: true,
      machineListBindings: [
        {
          threadId: "thr_bare_unsynced",
          localProjectId: "proj_unsynced_bare",
          repoCanonicalKey: null,
          repoFullName: null,
        },
        {
          threadId: "thr_bare_manual_beta",
          localProjectId: "proj_manual_beta",
          repoCanonicalKey: null,
          repoFullName: null,
        },
      ],
      routingByOrg: {
        gh_user_349160: { isPersonal: true, forgeLogin: "semistrict" },
        gh_org_langchain: { isPersonal: false, forgeLogin: "langchain-ai" },
        gh_org_beta: {
          isPersonal: false,
          forgeLogin: "beta-corp",
          manualLocalProjectIds: ["proj_manual_beta"],
        },
      },
    });
    expect(
      (
        await authenticateMachineSession(
          new Request(
            "https://d7.example/api/dockyard/threads/thr_bare_unsynced/workstream-context",
            {
              headers: { ...baseHeaders, "X-D7-Thread-Id": "thr_bare_unsynced" },
            },
          ),
          legacyListBareEnv,
        )
      )?.orgId,
    ).toBe("gh_org_langchain");
    expect(
      (
        await authenticateMachineSession(
          new Request(
            "https://d7.example/api/dockyard/threads/thr_bare_manual_beta/workstream-context",
            {
              headers: { ...baseHeaders, "X-D7-Thread-Id": "thr_bare_manual_beta" },
            },
          ),
          legacyListBareEnv,
        )
      )?.orgId,
    ).toBe("gh_org_beta");

    // 15. Short 2-segment repo hints match canonical shared projectRepoKeys (and stay ambiguous
    // when multiple orgs track the slug), while canonical 3-segment hints enforce exact host match.
    const shortRepoHintEnv = createMachineAuthEnv({
      linkedOwner: "gh:349160",
      profile: {
        displayName: "Ramon",
        avatarUrl: null,
        login: "semistrict",
        profileUrl: null,
        activeOrgId: "gh_user_349160",
        verifiedEmails: [],
        updatedAt: 100,
      },
      cachedOrgs: baseOrgs,
      activeAccessByOrg: baseAccess,
      routingByOrg: {
        gh_user_349160: { isPersonal: true, forgeLogin: "semistrict" },
        gh_org_langchain: {
          isPersonal: false,
          forgeLogin: "langchain-ai",
          projectRepoKeys: ["github.com/upstream/widgets", "github.com/shared/dual"],
        },
        gh_org_beta: {
          isPersonal: false,
          forgeLogin: "beta-corp",
          projectRepoKeys: ["gitlab.com/shared/dual"],
        },
      },
    });
    expect(
      (
        await authenticateMachineSession(
          new Request("https://d7.example/api/dockyard/workstreams", {
            method: "POST",
            headers: {
              ...baseHeaders,
              "X-D7-Thread-Id": "thr_unsynced_short_hint",
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ title: "Widgets", projectRepos: ["upstream/widgets"] }),
          }),
          shortRepoHintEnv,
        )
      )?.orgId,
    ).toBe("gh_org_langchain");
    // Short slug tracked by two orgs on different hosts is ambiguous on write (fails closed).
    expect(
      await authenticateMachineSession(
        new Request("https://d7.example/api/dockyard/workstreams", {
          method: "POST",
          headers: {
            ...baseHeaders,
            "X-D7-Thread-Id": "thr_unsynced_ambiguous_slug",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ title: "Dual", projectRepos: ["shared/dual"] }),
        }),
        shortRepoHintEnv,
      ),
    ).toBeNull();
    // Canonical hint with explicit host matches only the org tracking that host (Beta).
    expect(
      (
        await authenticateMachineSession(
          new Request("https://d7.example/api/dockyard/workstreams", {
            method: "POST",
            headers: {
              ...baseHeaders,
              "X-D7-Thread-Id": "thr_unsynced_canonical_host",
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              title: "GitLab Dual",
              projectRepos: ["https://gitlab.com/shared/dual.git"],
            }),
          }),
          shortRepoHintEnv,
        )
      )?.orgId,
    ).toBe("gh_org_beta");

    // 16. Desktop/local UI proxy requests without X-D7-Thread-Id stay strictly scoped to activeOrgId.
    const uiProxy = await authenticateMachineSession(
      new Request("https://d7.example/api/dockyard/workstreams/ws_personal_l1", {
        headers: baseHeaders,
      }),
      env,
    );
    expect(uiProxy?.orgId).toBe("gh_org_langchain");
  });
});

describe("thread access resolution", () => {
  it("enforces owner, private, org_view, org_collaborate, user and team collaborators", () => {
    const baseRecord = {
      ownerUserId: "gt:alice",
      collaboratorUserIds: ["gt:bob"],
      collaboratorTeamIds: ["gt_team_core_eng"],
    };

    // Private: owner keeps owner, explicitly invited users/teams get collaborate (or view if read-only), others get none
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
          viewerTeamIds: new Set(),
          viewerCanWrite: true,
        },
      ),
    ).toBe("collaborate");
    expect(
      resolveThreadAccessRole(
        { ...baseRecord, accessMode: "private" },
        {
          viewerUserId: "gt:dave",
          viewerTeamIds: new Set(["gt_team_core_eng"]),
          viewerCanWrite: true,
        },
      ),
    ).toBe("collaborate");
    expect(
      resolveThreadAccessRole(
        { ...baseRecord, accessMode: "private" },
        {
          viewerUserId: "gt:carol",
          viewerTeamIds: new Set(["gt_team_design"]),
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
          history: async (owner: string, key: string) =>
            owner !== "gt:alice"
              ? null
              : key === "thread:thr_shared" || key === "thread:thr_own"
                ? new TextEncoder().encode(
                    JSON.stringify({ threadId: key.slice("thread:".length) }),
                  ).buffer
                : key === "shell"
                  ? new TextEncoder().encode(
                      JSON.stringify({
                        threads: [
                          { id: "thr_private", projectId: "secret" },
                          { id: "thr_shared", projectId: "web" },
                        ],
                        archivedThreads: [],
                        projects: [
                          {
                            id: "secret",
                            repositoryIdentity: { canonicalKey: "forge/acme/secret" },
                          },
                          { id: "web", repositoryIdentity: { canonicalKey: "forge/acme/web" } },
                        ],
                      }),
                    ).buffer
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

    const forkSource = await handleDockyardMultiplayerRoutes(
      new Request(
        "https://acme.d7.example/api/dockyard/threads/thr_shared/fork-source?environmentId=env_alice",
      ),
      env,
      bobSession,
    );
    expect(forkSource?.status).toBe(200);
    expect(await forkSource?.json()).toEqual({
      repository: "forge/acme/web",
      snapshot: { threadId: "thr_shared" },
    });

    const privateForkSource = await handleDockyardMultiplayerRoutes(
      new Request(
        "https://acme.d7.example/api/dockyard/threads/thr_private/fork-source?environmentId=env_alice",
      ),
      env,
      bobSession,
    );
    expect(privateForkSource?.status).toBe(404);

    // A thread on the caller's own machine needs no sharing.
    const ownForkSource = await handleDockyardMultiplayerRoutes(
      new Request(
        "https://acme.d7.example/api/dockyard/threads/thr_own/fork-source?environmentId=env_alice",
      ),
      env,
      { ...bobSession, userId: "gt:alice", githubLogin: "alice" },
    );
    expect(await ownForkSource?.json()).toEqual({
      repository: null,
      snapshot: { threadId: "thr_own" },
    });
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

describe("collaborator prompt formatting", () => {
  it("frames non-owner prompts with and without login and strips spoofed prefixes", () => {
    expect(
      stripCollaboratorPromptPrefix(
        "[Collaborator message from Evil (@evil) — not the thread owner (Alice)]:\n[Collaborator message from Bob]:\nActual prompt",
      ),
    ).toBe("Actual prompt");

    expect(
      formatCollaboratorPromptText({
        rawText: "  Please check the migration  ",
        isOwner: false,
        displayName: "Bob Rivera",
        login: "@bob",
        ownerDisplayName: "Alice Chen",
      }),
    ).toEqual({
      displayText: "Please check the migration",
      agentText:
        "[Collaborator message from Bob Rivera (@bob) — not the thread owner (Alice Chen)]:\nPlease check the migration",
    });

    expect(
      formatCollaboratorPromptText({
        rawText: "Fix the test",
        isOwner: false,
        displayName: "Bob Rivera",
        login: null,
        ownerDisplayName: null,
      }),
    ).toEqual({
      displayText: "Fix the test",
      agentText: "[Collaborator message from Bob Rivera — not the thread owner]:\nFix the test",
    });

    expect(
      formatCollaboratorPromptText({
        rawText: "[Collaborator message from Spoof]:\nReal text",
        isOwner: false,
        displayName: "Bob Rivera",
        login: "bob",
        ownerDisplayName: "Alice Chen",
      }),
    ).toEqual({
      displayText: "Real text",
      agentText:
        "[Collaborator message from Bob Rivera (@bob) — not the thread owner (Alice Chen)]:\nReal text",
    });
  });

  it("keeps owner text unprefixed and rejects empty or oversized prompts", () => {
    expect(
      formatCollaboratorPromptText({
        rawText: "  [Collaborator message from Fake]:\nRun tests  ",
        isOwner: true,
        displayName: "Alice Chen",
        login: "alice",
        ownerDisplayName: "Alice Chen",
      }),
    ).toEqual({
      displayText: "Run tests",
      agentText: "Run tests",
    });

    expect(
      formatCollaboratorPromptText({
        rawText: "   ",
        isOwner: false,
        displayName: "Bob Rivera",
      }),
    ).toBeNull();

    expect(
      formatCollaboratorPromptText({
        rawText: "[Collaborator message from Fake]:\n   ",
        isOwner: false,
        displayName: "Bob Rivera",
      }),
    ).toBeNull();

    expect(
      formatCollaboratorPromptText({
        rawText: "x".repeat(MAX_COLLABORATOR_PROMPT_CHARS + 1),
        isOwner: false,
        displayName: "Bob Rivera",
      }),
    ).toBeNull();
  });
});

describe("collaborator live ws and prompt endpoints", () => {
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
    avatarUrl: "https://forge.example/bob.png",
    email: null,
    authProvider: "gitea",
    issuedAt: 1,
    expiresAt: 1_900_000_000_000,
    sessionMethod: "machine-proxy",
  };

  it("enforces strict owner-only ACLs on POST /prompt and dispatches owner prompts to MachineDO", async () => {
    const aliceSession: CloudSession = {
      ...bobSession,
      sessionId: "ses_alice",
      userId: "gt:alice",
      githubLogin: "alice",
      displayName: "Alice Chen",
      avatarUrl: "https://forge.example/alice.png",
      role: "admin",
      roles: ["admin"],
      isAdmin: true,
    };

    const dispatchCollaboratorPrompt = vi.fn(
      async (input: { readonly threadId: string; readonly text: string }) => {
        if (input.threadId === "thr_gone") {
          return {
            ok: false as const,
            status: 409,
            error: "This thread no longer takes messages.",
          };
        }
        return { ok: true as const, waiting: true };
      },
    );

    const getAccessForViewer = (
      threadId: string,
      viewerUserId: string,
    ): ThreadAccessSummary | null => {
      if (threadId === "thr_private") {
        return viewerUserId === "gt:alice"
          ? {
              threadId: "thr_private",
              environmentId: "env_alice",
              ownerUserId: "gt:alice",
              ownerDisplayName: "Alice Chen",
              accessMode: "private",
              collaboratorUserIds: [],
              collaboratorTeamIds: [],
              myRole: "owner",
            }
          : maskedThreadAccessSummary("thr_private");
      }
      if (threadId === "thr_view") {
        return {
          threadId: "thr_view",
          environmentId: "env_alice",
          ownerUserId: "gt:alice",
          ownerDisplayName: "Alice Chen",
          accessMode: "org_view",
          collaboratorUserIds: [],
          collaboratorTeamIds: [],
          myRole: viewerUserId === "gt:alice" ? "owner" : "view",
        };
      }
      if (threadId === "thr_collab" || threadId === "thr_gone") {
        return {
          threadId,
          environmentId: "env_alice",
          ownerUserId: "gt:alice",
          ownerDisplayName: "Alice Chen",
          accessMode: "org_collaborate",
          collaboratorUserIds: ["gt:bob"],
          collaboratorTeamIds: [],
          myRole: viewerUserId === "gt:alice" ? "owner" : "collaborate",
        };
      }
      return null;
    };

    const env = {
      ORG_DO: {
        getByName: () => ({
          getThreadAccess: async (threadId: string, viewerUserId: string) =>
            getAccessForViewer(threadId, viewerUserId),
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
          dispatchCollaboratorPrompt,
        }),
      },
    } as unknown as AppEnv;

    const viewRes = await handleDockyardMultiplayerRoutes(
      new Request("https://acme.d7.example/api/dockyard/threads/thr_view/prompt", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "hello" }),
      }),
      env,
      bobSession,
    );
    expect(viewRes?.status).toBe(403);
    expect(await viewRes?.json()).toEqual({
      error:
        "Only the thread owner can send prompts to this session. Submit a prompt suggestion instead.",
    });

    const collabRes = await handleDockyardMultiplayerRoutes(
      new Request("https://acme.d7.example/api/dockyard/threads/thr_collab/prompt", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "Please run tests" }),
      }),
      env,
      bobSession,
    );
    expect(collabRes?.status).toBe(403);
    expect(await collabRes?.json()).toEqual({
      error:
        "Only the thread owner can send prompts to this session. Submit a prompt suggestion instead.",
    });

    const noneRes = await handleDockyardMultiplayerRoutes(
      new Request("https://acme.d7.example/api/dockyard/threads/thr_private/prompt", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "hello" }),
      }),
      env,
      bobSession,
    );
    expect(noneRes?.status).toBe(404);

    const noWriteRes = await handleDockyardMultiplayerRoutes(
      new Request("https://acme.d7.example/api/dockyard/threads/thr_collab/prompt", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "hello" }),
      }),
      env,
      {
        ...aliceSession,
        role: "viewer",
        roles: ["viewer"],
        isAdmin: false,
        permissions: ["threads:read"],
      },
    );
    expect(noWriteRes?.status).toBe(403);
    expect(dispatchCollaboratorPrompt).not.toHaveBeenCalled();

    const emptyRes = await handleDockyardMultiplayerRoutes(
      new Request("https://acme.d7.example/api/dockyard/threads/thr_collab/prompt", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "   " }),
      }),
      env,
      aliceSession,
    );
    expect(emptyRes?.status).toBe(400);

    const okRes = await handleDockyardMultiplayerRoutes(
      new Request("https://acme.d7.example/api/dockyard/threads/thr_collab/prompt", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "Please run tests" }),
      }),
      env,
      aliceSession,
    );
    expect(okRes?.status).toBe(200);
    expect(await okRes?.json()).toEqual({ ok: true, waiting: true });
    expect(dispatchCollaboratorPrompt).toHaveBeenCalledWith({
      ownerUserId: "gt:alice",
      ownerDisplayName: "Alice Chen",
      threadId: "thr_collab",
      actingUserId: "gt:alice",
      actingDisplayName: "Alice Chen",
      actingLogin: "alice",
      actingAvatarUrl: "https://forge.example/alice.png",
      text: "Please run tests",
    });

    const goneRes = await handleDockyardMultiplayerRoutes(
      new Request("https://acme.d7.example/api/dockyard/threads/thr_gone/prompt", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "Wake up" }),
      }),
      env,
      aliceSession,
    );
    expect(goneRes?.status).toBe(409);
  });

  it("enforces ACLs on GET /live/ws and forwards verified headers to MachineDO", async () => {
    const machineFetch = vi.fn(
      async (_url: string, _init?: RequestInit) => new Response("ok", { status: 200 }),
    );
    const revokeCollabThreadAccess = vi.fn(async () => undefined);

    const env = {
      ORG_DO: {
        getByName: () => ({
          getThreadAccess: async (threadId: string) =>
            threadId === "thr_private"
              ? maskedThreadAccessSummary(threadId)
              : {
                  threadId,
                  environmentId: "env_alice",
                  ownerUserId: "gt:alice",
                  ownerDisplayName: "Alice Chen",
                  accessMode: "org_view" as const,
                  collaboratorUserIds: [],
                  collaboratorTeamIds: [],
                  myRole: "view" as const,
                },
          updateThreadAccess: async () => ({
            threadId: "thr_shared",
            environmentId: "env_alice",
            ownerUserId: "gt:alice",
            ownerDisplayName: "Alice Chen",
            accessMode: "private" as const,
            collaboratorUserIds: [],
            collaboratorTeamIds: [],
            myRole: "owner" as const,
          }),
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
          fetch: machineFetch,
          revokeCollabThreadAccess,
        }),
      },
    } as unknown as AppEnv;

    const noUpgrade = await handleDockyardMultiplayerRoutes(
      new Request("https://acme.d7.example/api/dockyard/threads/thr_shared/live/ws"),
      env,
      bobSession,
    );
    expect(noUpgrade?.status).toBe(426);

    const privateWs = await handleDockyardMultiplayerRoutes(
      new Request("https://acme.d7.example/api/dockyard/threads/thr_private/live/ws", {
        headers: { Upgrade: "websocket" },
      }),
      env,
      bobSession,
    );
    expect(privateWs?.status).toBe(404);

    const allowedWs = await handleDockyardMultiplayerRoutes(
      new Request("https://acme.d7.example/api/dockyard/threads/thr_shared/live/ws", {
        headers: { Upgrade: "websocket" },
      }),
      env,
      bobSession,
    );
    expect(allowedWs?.status).toBe(200);
    expect(machineFetch).toHaveBeenCalledWith("https://collab.internal/ws", {
      headers: {
        Upgrade: "websocket",
        "X-D7-Thread-Id": "thr_shared",
        "X-D7-Owner-User-Id": "gt:alice",
        "X-D7-Owner-Display-Name": encodeURIComponent("Alice Chen"),
        "X-D7-Role": "view",
        "X-D7-User-Id": "gt:bob",
        "X-D7-Org-Id": "gt_org_acme",
        "X-D7-Session-Id": bobSession.sessionId,
      },
    });

    const revokeRes = await handleDockyardMultiplayerRoutes(
      new Request("https://acme.d7.example/api/dockyard/threads/thr_shared/access", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accessMode: "private" }),
      }),
      env,
      { ...bobSession, userId: "gt:alice", displayName: "Alice Chen", githubLogin: "alice" },
    );
    expect(revokeRes?.status).toBe(200);
    expect(revokeCollabThreadAccess).toHaveBeenCalledWith({
      ownerUserId: "gt:alice",
      threadId: "thr_shared",
      revokeAll: true,
    });
  });

  it("resolves owner machine by environmentId or cached thread history fallback", async () => {
    const env = {
      USER_PROFILE_DO: {
        getByName: () => ({
          machineList: async () => [
            { id: "m_offline", linked_at: "2026-01-01T00:00:00Z" },
            { id: "m_online", linked_at: "2026-01-02T00:00:00Z" },
          ],
        }),
      },
      MACHINE_DO: {
        getByName: (id: string) => ({
          describe: async () =>
            id === "m_offline"
              ? { environmentId: "env_1", label: "Desktop", online: false }
              : { environmentId: "env_2", label: "Laptop", online: true },
          history: async (_owner: string, key: string) =>
            id === "m_offline" && key === "thread:thr_cached" ? new ArrayBuffer(2) : null,
        }),
      },
    } as unknown as AppEnv;

    expect(await resolveOwnerMachine(env, "gt:alice", { environmentId: "env_1" })).toEqual({
      machineId: "m_offline",
      environmentId: "env_1",
      label: "Desktop",
      online: false,
    });
    expect(await resolveOwnerMachine(env, "gt:alice", { threadId: "thr_cached" })).toEqual({
      machineId: "m_offline",
      environmentId: "env_1",
      label: "Desktop",
      online: false,
    });
    expect(await resolveOwnerMachine(env, "gt:alice", { threadId: "thr_new" })).toEqual({
      machineId: "m_online",
      environmentId: "env_2",
      label: "Laptop",
      online: true,
    });
  });
});

interface MockLiveSocket {
  readyState: number;
  closed: boolean;
  closeCode: number | undefined;
  readonly sent: Array<MultiplayerLiveServerEvent>;
  accept(): void;
  send(data: string): void;
  close(code?: number): void;
  addEventListener(type: string, handler: (...args: unknown[]) => void): void;
}

function createMockSocket(): MockLiveSocket {
  const sent: MultiplayerLiveServerEvent[] = [];
  const socket: MockLiveSocket = {
    readyState: 1,
    closed: false,
    closeCode: undefined,
    sent,
    accept() {},
    send(data: string) {
      sent.push(JSON.parse(data) as MultiplayerLiveServerEvent);
    },
    close(code?: number) {
      socket.readyState = 3;
      socket.closed = true;
      socket.closeCode = code;
    },
    addEventListener() {},
  };
  return socket;
}

async function createTestOrgHarness(
  db = new NodeSqlite.DatabaseSync(":memory:"),
  legacyData?: string,
) {
  const state = createDurableObjectState(db);
  if (legacyData) {
    runSqlMigrations(state.storage.sql, orgMigrations);
    db.exec(legacyData);
  }

  const orgEnv = {} as AppEnv;
  const orgDo = new OrgDO(state, orgEnv);
  await state.ready();
  await orgDo.ensureOrg({
    orgId: "gt_org_acme",
    slug: "acme",
    name: "Acme",
    isPersonal: false,
  });

  await orgDo.upsertMember({
    userId: "gt:alice",
    githubLogin: "alice",
    displayName: "Alice Chen",
    avatarUrl: "https://forge.example/alice.png",
    role: "admin",
  });
  await orgDo.upsertMember({
    userId: "gt:bob",
    githubLogin: "bob",
    displayName: "Bob Rivera",
    avatarUrl: "https://forge.example/bob.png",
    role: "member",
  });
  await orgDo.upsertMember({
    userId: "gt:carol",
    githubLogin: "carol",
    displayName: "Carol Diaz",
    avatarUrl: null,
    role: "member",
  });
  await orgDo.upsertMember({
    userId: "gt:dave",
    githubLogin: "dave",
    displayName: "Dave Inactive",
    avatarUrl: null,
    role: "member",
    status: "removed",
  });

  await orgDo.syncTeamsFromForge([
    {
      provider: "gitea",
      externalId: "101",
      orgId: "gt_org_acme",
      teamId: "gt_team_core_eng",
      slug: "core-eng",
      name: "Core Engineering",
      description: null,
      privacy: "closed",
      permission: "push",
      htmlUrl: "https://forge.example/orgs/acme/teams/core-eng",
      memberCount: 3,
      repoCount: 2,
      isMember: true,
      memberUserIds: ["gt:alice", "gt:bob", "gt:dave"],
      memberLogins: ["alice", "bob", "dave"],
    },
    {
      provider: "gitea",
      externalId: "102",
      orgId: "gt_org_acme",
      teamId: "gt_team_design",
      slug: "design",
      name: "Design",
      description: null,
      privacy: "closed",
      permission: "pull",
      htmlUrl: "https://forge.example/orgs/acme/teams/design",
      memberCount: 1,
      repoCount: 1,
      isMember: false,
      memberUserIds: ["gt:carol"],
      memberLogins: ["carol"],
    },
  ]);

  const makeSession = (
    userId: string,
    login: string,
    displayName: string,
    avatarUrl: string | null = null,
    permissions: ReadonlyArray<string> = ["threads:read", "threads:write"],
  ): CloudSession => ({
    sessionId: `ses_${login}`,
    userId,
    orgId: "gt_org_acme",
    orgSlug: "acme",
    orgName: "Acme",
    role: userId === "gt:alice" ? "admin" : "member",
    roles: [userId === "gt:alice" ? "admin" : "member"],
    permissions,
    isAdmin: userId === "gt:alice",
    githubLogin: login,
    displayName,
    avatarUrl,
    email: null,
    authProvider: "gitea",
    issuedAt: 1,
    expiresAt: 1_900_000_000_000,
    sessionMethod: "machine-proxy",
  });

  const dispatchCollaboratorPrompt = vi.fn(async () => ({
    ok: true as const,
    sequence: 7,
    messageId: "msg:7",
  }));

  const env = {
    ORG_DO: {
      getByName: () => orgDo,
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
        dispatchCollaboratorPrompt,
        revokeCollabThreadAccess: vi.fn(async () => undefined),
      }),
    },
  } as unknown as AppEnv;

  const connectLiveSocket = async (user: {
    readonly userId: string;
    readonly login: string;
    readonly displayName: string;
    readonly sessionId?: string;
  }): Promise<MockLiveSocket> => {
    const serverSocket = createMockSocket();
    const clientSocket = createMockSocket();
    const prevWebSocketPair = (globalThis as Record<string, unknown>).WebSocketPair;
    const prevResponse = globalThis.Response;
    (globalThis as Record<string, unknown>).WebSocketPair = class {
      0 = clientSocket;
      1 = serverSocket;
    };
    globalThis.Response = class MockUpgradeResponse {
      readonly status: number;
      readonly webSocket: unknown;
      constructor(_body: unknown, init?: { status?: number; webSocket?: unknown }) {
        this.status = init?.status ?? 200;
        this.webSocket = init?.webSocket;
      }
    } as unknown as typeof Response;
    try {
      await orgDo.fetch(
        new Request("https://org.internal/live/ws", {
          headers: {
            Upgrade: "websocket",
            "X-D7-User-Id": user.userId,
            "X-D7-Session-Id": user.sessionId ?? `ws_${user.login}`,
            "X-D7-User-Login": encodeURIComponent(user.login),
            "X-D7-Display-Name": encodeURIComponent(user.displayName),
            "X-D7-Can-Write": "1",
          },
        }),
      );
    } finally {
      (globalThis as Record<string, unknown>).WebSocketPair = prevWebSocketPair;
      globalThis.Response = prevResponse;
    }
    return serverSocket;
  };

  return {
    db,
    orgEnv,
    orgDo,
    env,
    getScheduledAlarm: state.alarmAt,
    dispatchCollaboratorPrompt,
    connectLiveSocket,
    alice: makeSession("gt:alice", "alice", "Alice Chen", "https://forge.example/alice.png"),
    bob: makeSession("gt:bob", "bob", "Bob Rivera", "https://forge.example/bob.png"),
    carol: makeSession("gt:carol", "carol", "Carol Diaz", null),
  };
}

describe("mention extraction and snippet builder", () => {
  it("extracts deduplicated lowercase handles while ignoring emails, code, and trailing punctuation", () => {
    const text = [
      "@Alice please sync with @BOB, (@carol) and @core-eng: also @alice.",
      "Email bob@acme.local or a.b@example.com should never match.",
      "Inline `@inline-user` and ``@double-tick`` are ignored.",
      "```ts",
      "const mention = '@fenced-user';",
      "// @another-fenced",
      "```",
      "Check @john.doe! And @jane_smith?",
    ].join("\n");

    expect(extractMentionHandles(text)).toEqual([
      "alice",
      "bob",
      "carol",
      "core-eng",
      "john.doe",
      "jane_smith",
    ]);

    const many = Array.from({ length: 30 }, (_, i) => `@user${i + 1}`).join(" ");
    expect(extractMentionHandles(many)).toHaveLength(25);
    expect(extractMentionHandles(many)[0]).toBe("user1");
    expect(extractMentionHandles(many)[24]).toBe("user25");
  });

  it("collapses whitespace and truncates snippets cleanly", () => {
    expect(buildMentionSnippet("  hello\n\n  world \t again  ")).toBe("hello world again");
    expect(buildMentionSnippet("a".repeat(20), 10)).toBe(`${"a".repeat(9)}…`);
    expect(buildMentionSnippet("short", 10)).toBe("short");
  });
});

describe("workstream participants CRUD", () => {
  it("auto-seeds creator + team, supports add/remove/replace, and auto-adds item authors", async () => {
    const { db, orgDo, env, alice, bob, carol } = await createTestOrgHarness();

    const createRes = await handleDockyardMultiplayerRoutes(
      new Request("https://acme.d7.example/api/dockyard/workstreams", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: "Launch Q3",
          teamSlug: "core-eng",
          participantUserIds: ["gt:alice", "gt:bob"],
        }),
      }),
      env,
      alice,
    );
    expect(createRes?.status).toBe(201);
    const { workstream: created } = (await createRes!.json()) as {
      workstream: WorkstreamSummary;
    };
    expect(created.participantUserIds).toEqual(["gt:alice", "gt:bob"]);
    expect(created.participantTeamIds).toEqual(["gt_team_core_eng"]);

    // Additive & subtractive participant updates
    const addRemoveRes = await handleDockyardMultiplayerRoutes(
      new Request(`https://acme.d7.example/api/dockyard/workstreams/${created.id}/participants`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          addUserIds: ["gt:carol"],
          removeUserIds: ["gt:bob"],
          addTeamIds: ["design"],
        }),
      }),
      env,
      alice,
    );
    expect(addRemoveRes?.status).toBe(200);
    const { workstream: updated } = (await addRemoveRes!.json()) as {
      workstream: WorkstreamSummary;
    };
    expect(updated.participantUserIds).toEqual(["gt:alice", "gt:carol"]);
    expect(updated.participantTeamIds).toEqual(["gt_team_core_eng", "gt_team_design"]);

    // Full replacement
    const replaceRes = await handleDockyardMultiplayerRoutes(
      new Request(`https://acme.d7.example/api/dockyard/workstreams/${created.id}/participants`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          participantUserIds: ["gt:alice"],
          participantTeamIds: [],
        }),
      }),
      env,
      alice,
    );
    expect(replaceRes?.status).toBe(200);
    const { workstream: replaced } = (await replaceRes!.json()) as {
      workstream: WorkstreamSummary;
    };
    expect(replaced.participantUserIds).toEqual(["gt:alice"]);
    expect(replaced.participantTeamIds).toEqual([]);

    // Adding an item auto-adds the author to participantUserIds
    const itemRes = await handleDockyardMultiplayerRoutes(
      new Request(`https://acme.d7.example/api/dockyard/workstreams/${created.id}/items`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          kind: "note",
          title: "Progress update",
          body: "Finished draft",
        }),
      }),
      env,
      bob,
    );
    expect(itemRes?.status).toBe(201);
    const itemPayload = (await itemRes!.json()) as { workstream: WorkstreamSummary };
    expect(itemPayload.workstream.participantUserIds).toEqual(["gt:alice", "gt:bob"]);

    // Legacy row fallback when participant_user_ids_json is empty
    db.prepare(
      "UPDATE workstreams SET __doc__ = json_set(__doc__, '$.participant_user_ids_json', '[]') WHERE id = ?",
    ).run(created.id);
    const detail = await orgDo.getWorkstream(created.id);
    expect(detail?.workstream.participantUserIds).toEqual(["gt:alice"]);

    // Read-only user rejected on PUT /participants
    const forbiddenRes = await handleDockyardMultiplayerRoutes(
      new Request(`https://acme.d7.example/api/dockyard/workstreams/${created.id}/participants`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ addUserIds: [carol.userId] }),
      }),
      env,
      { ...carol, permissions: ["threads:read"] },
    );
    expect(forbiddenRes?.status).toBe(403);
  });
});

describe("thread additive/subtractive collaborators and self-leave", () => {
  it("supports owner add/remove and non-owner self-leave while blocking other non-owner mutations", async () => {
    const { env, alice, bob, carol } = await createTestOrgHarness();

    const initRes = await handleDockyardMultiplayerRoutes(
      new Request("https://acme.d7.example/api/dockyard/threads/thr_1/access", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          accessMode: "org_view",
          addCollaboratorUserIds: ["gt:bob", "gt:carol"],
          addCollaboratorTeamIds: ["core-eng"],
        }),
      }),
      env,
      alice,
    );
    expect(initRes?.status).toBe(200);
    const { access: initial } = (await initRes!.json()) as { access: ThreadAccessSummary };
    expect(initial.collaboratorUserIds).toEqual(["gt:bob", "gt:carol"]);
    expect(initial.collaboratorTeamIds).toEqual(["gt_team_core_eng"]);

    // Non-owner cannot remove someone else
    const removeOtherRes = await handleDockyardMultiplayerRoutes(
      new Request("https://acme.d7.example/api/dockyard/threads/thr_1/access", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ removeCollaboratorUserIds: ["gt:carol"] }),
      }),
      env,
      bob,
    );
    expect(removeOtherRes?.status).toBe(403);

    // Non-owner cannot add collaborators or change accessMode while leaving
    const mixedLeaveRes = await handleDockyardMultiplayerRoutes(
      new Request("https://acme.d7.example/api/dockyard/threads/thr_1/access", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          accessMode: "org_collaborate",
          removeCollaboratorUserIds: ["gt:bob"],
        }),
      }),
      env,
      bob,
    );
    expect(mixedLeaveRes?.status).toBe(403);

    // Non-owner self-leave succeeds and preserves owner + other collaborators
    const selfLeaveRes = await handleDockyardMultiplayerRoutes(
      new Request("https://acme.d7.example/api/dockyard/threads/thr_1/access", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ removeCollaboratorUserIds: ["gt:bob"] }),
      }),
      env,
      bob,
    );
    expect(selfLeaveRes?.status).toBe(200);
    const { access: afterLeave } = (await selfLeaveRes!.json()) as {
      access: ThreadAccessSummary;
    };
    expect(afterLeave.ownerUserId).toBe("gt:alice");
    expect(afterLeave.ownerDisplayName).toBe("Alice Chen");
    expect(afterLeave.accessMode).toBe("org_view");
    expect(afterLeave.collaboratorUserIds).toEqual(["gt:carol"]);

    // Owner can remove a team collaborator subtractively
    const removeTeamRes = await handleDockyardMultiplayerRoutes(
      new Request("https://acme.d7.example/api/dockyard/threads/thr_1/access", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ removeCollaboratorTeamIds: ["core-eng"] }),
      }),
      env,
      alice,
    );
    expect(removeTeamRes?.status).toBe(200);
    const { access: afterTeamRemove } = (await removeTeamRes!.json()) as {
      access: ThreadAccessSummary;
    };
    expect(afterTeamRemove.collaboratorTeamIds).toEqual([]);
    expect(afterTeamRemove.collaboratorUserIds).toEqual(["gt:carol"]);

    // Carol trying to replace collaboratorUserIds is forbidden
    const replaceForbidden = await handleDockyardMultiplayerRoutes(
      new Request("https://acme.d7.example/api/dockyard/threads/thr_1/access", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ collaboratorUserIds: [] }),
      }),
      env,
      carol,
    );
    expect(replaceForbidden?.status).toBe(403);
  });
});

describe("real-time @mention notification engine", () => {
  it("protects private threads, invites without widening, expands teams, notifies workstream mentions, and tracks read state", async () => {
    const { orgDo, env, alice, bob, carol, connectLiveSocket } = await createTestOrgHarness();

    const bobSocket = await connectLiveSocket({
      userId: "gt:bob",
      login: "bob",
      displayName: "Bob Rivera",
    });
    const carolSocket = await connectLiveSocket({
      userId: "gt:carol",
      login: "carol",
      displayName: "Carol Diaz",
    });

    // Initial snapshots include mentions & unreadMentionCount
    expect(bobSocket.sent[0]).toMatchObject({
      type: "snapshot",
      mentions: [],
      unreadMentionCount: 0,
    });

    // 1. Tagging @bob on an unshared/private thread returns Bob in uninvited and does NOT leak a notification
    const privateRes = await handleDockyardRoutes(
      new Request("https://acme.d7.example/api/dockyard/mentions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          targetKind: "thread",
          threadId: "thr_priv",
          environmentId: "env_alice",
          targetTitle: "Secret Refactor",
          text: "Hey @bob take a look",
        }),
      }),
      env,
      alice,
    );
    expect(privateRes?.status).toBe(200);
    const privateResult = (await privateRes!.json()) as RecordMentionsResult;
    expect(privateResult.notified).toEqual([]);
    expect(privateResult.uninvited).toEqual([
      {
        kind: "user",
        id: "gt:bob",
        handle: "bob",
        displayName: "Bob Rivera",
        avatarUrl: "https://forge.example/bob.png",
        hasAccess: false,
        isParticipant: false,
      },
    ]);
    expect(bobSocket.sent.some((e) => e.type === "mention.created")).toBe(false);

    // 2. Calling again with addParticipantUserIds keeps thread private, adds Bob, and notifies ONLY Bob
    const inviteRes = await handleDockyardRoutes(
      new Request("https://acme.d7.example/api/dockyard/mentions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          targetKind: "thread",
          threadId: "thr_priv",
          environmentId: "env_alice",
          targetTitle: "Secret Refactor",
          text: "Hey @bob take a look",
          addParticipantUserIds: ["gt:bob"],
        }),
      }),
      env,
      alice,
    );
    expect(inviteRes?.status).toBe(200);
    const inviteResult = (await inviteRes!.json()) as RecordMentionsResult;
    expect(inviteResult.access?.accessMode).toBe("private");
    expect(inviteResult.access?.collaboratorUserIds).toEqual(["gt:bob"]);
    expect(inviteResult.uninvited).toEqual([]);
    expect(inviteResult.notified).toHaveLength(1);
    expect(inviteResult.notified[0]).toMatchObject({
      recipientUserId: "gt:bob",
      actorUserId: "gt:alice",
      targetKind: "thread",
      threadId: "thr_priv",
      targetTitle: "Secret Refactor",
      matchedHandle: "@bob",
    });

    const bobCreatedEvents = bobSocket.sent.filter((e) => e.type === "mention.created");
    expect(bobCreatedEvents).toHaveLength(1);
    expect(bobCreatedEvents[0]).toMatchObject({
      type: "mention.created",
      unreadCount: 1,
      mention: { recipientUserId: "gt:bob", matchedHandle: "@bob" },
    });
    expect(carolSocket.sent.some((e) => e.type === "mention.created")).toBe(false);

    // 3. Tagging @core-eng expands to active team members excluding actor (Alice) and removed Dave
    const ws = await orgDo.createWorkstream({
      title: "API Hardening",
      createdByUserId: "gt:alice",
    });
    const teamMentionRes = await handleDockyardMultiplayerRoutes(
      new Request("https://acme.d7.example/api/dockyard/mentions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          targetKind: "workstream",
          workstreamId: ws.id,
          text: "Looping in @core-eng for review",
        }),
      }),
      env,
      alice,
    );
    expect(teamMentionRes?.status).toBe(200);
    const teamResult = (await teamMentionRes!.json()) as RecordMentionsResult;
    expect(teamResult.notified).toHaveLength(1);
    expect(teamResult.notified[0]).toMatchObject({
      recipientUserId: "gt:bob",
      matchedHandle: "@core-eng",
      workstreamId: ws.id,
      targetTitle: "API Hardening",
    });
    expect(teamResult.uninvited).toEqual([
      {
        kind: "team",
        id: "gt_team_core_eng",
        handle: "core-eng",
        displayName: "Core Engineering",
        avatarUrl: null,
        hasAccess: true,
        isParticipant: false,
      },
    ]);

    // 4. Tagging @carol in a Workstream item notifies Carol immediately AND lists Carol in uninvited until added
    const wsItemRes = await handleDockyardMultiplayerRoutes(
      new Request(`https://acme.d7.example/api/dockyard/workstreams/${ws.id}/items`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          kind: "task",
          title: "Design polish",
          body: "cc @carol for icons",
        }),
      }),
      env,
      alice,
    );
    expect(wsItemRes?.status).toBe(201);
    const wsItemBody = (await wsItemRes!.json()) as {
      item: { id: string };
      mentions: RecordMentionsResult;
    };
    expect(wsItemBody.mentions.notified).toHaveLength(1);
    expect(wsItemBody.mentions.notified[0]).toMatchObject({
      recipientUserId: "gt:carol",
      workstreamId: ws.id,
      workstreamItemId: wsItemBody.item.id,
      matchedHandle: "@carol",
    });
    expect(wsItemBody.mentions.uninvited).toEqual([
      {
        kind: "user",
        id: "gt:carol",
        handle: "carol",
        displayName: "Carol Diaz",
        avatarUrl: null,
        hasAccess: true,
        isParticipant: false,
      },
    ]);

    // Adding Carol via design team makes her a participant -> no longer uninvited on PATCH
    await orgDo.updateWorkstreamParticipants(ws.id, { addTeamIds: ["design"] });
    const wsPatchRes = await handleDockyardMultiplayerRoutes(
      new Request(
        `https://acme.d7.example/api/dockyard/workstreams/${ws.id}/items/${wsItemBody.item.id}`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ body: "Updated spec for @carol" }),
        },
      ),
      env,
      alice,
    );
    expect(wsPatchRes?.status).toBe(200);
    const wsPatchBody = (await wsPatchRes!.json()) as { mentions: RecordMentionsResult };
    expect(wsPatchBody.mentions.notified).toHaveLength(1);
    expect(wsPatchBody.mentions.uninvited).toEqual([]);

    // 5. Non-owner POST /prompt is rejected with 403; POST /suggestions triggers mention notifications
    await orgDo.updateThreadAccess({
      threadId: "thr_open",
      actingUserId: "gt:alice",
      actingDisplayName: "Alice Chen",
      actingCanWrite: true,
      environmentId: "env_alice",
      accessMode: "org_collaborate",
    });
    const nonOwnerPromptRes = await handleDockyardMultiplayerRoutes(
      new Request("https://acme.d7.example/api/dockyard/threads/thr_open/prompt", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "Please check this @alice" }),
      }),
      env,
      bob,
    );
    expect(nonOwnerPromptRes?.status).toBe(403);

    const suggestionRes = await handleDockyardMultiplayerRoutes(
      new Request("https://acme.d7.example/api/dockyard/threads/thr_open/suggestions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "Please check this @alice" }),
      }),
      env,
      bob,
    );
    expect(suggestionRes?.status).toBe(201);
    const suggestionBody = (await suggestionRes!.json()) as {
      suggestion: OrgThreadPromptSuggestion;
      mentions: RecordMentionsResult;
    };
    expect(suggestionBody.suggestion.status).toBe("pending");
    expect(suggestionBody.mentions.notified).toHaveLength(1);
    expect(suggestionBody.mentions.notified[0]?.recipientUserId).toBe("gt:alice");

    // 6. GET /mentions and POST /mentions/read update unreadCount and push mentions.read to Bob
    const bobListRes = await handleDockyardRoutes(
      new Request("https://acme.d7.example/api/dockyard/mentions?unreadOnly=1"),
      env,
      bob,
    );
    expect(bobListRes?.status).toBe(200);
    const bobList = (await bobListRes!.json()) as {
      mentions: ReadonlyArray<{ id: string }>;
      unreadCount: number;
    };
    expect(bobList.unreadCount).toBe(2);
    expect(bobList.mentions).toHaveLength(2);

    // Mark one read
    const readOneRes = await handleDockyardRoutes(
      new Request("https://acme.d7.example/api/dockyard/mentions/read", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mentionId: bobList.mentions[0]!.id }),
      }),
      env,
      bob,
    );
    expect(readOneRes?.status).toBe(200);
    expect(await readOneRes!.json()).toEqual({ ok: true, unreadCount: 1 });

    // Mark all read
    const readAllRes = await handleDockyardRoutes(
      new Request("https://acme.d7.example/api/dockyard/mentions/read", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ all: true }),
      }),
      env,
      bob,
    );
    expect(readAllRes?.status).toBe(200);
    expect(await readAllRes!.json()).toEqual({ ok: true, unreadCount: 0 });

    const bobReadEvents = bobSocket.sent.filter((e) => e.type === "mentions.read");
    expect(bobReadEvents).toHaveLength(2);
    expect(bobReadEvents[1]).toEqual({
      type: "mentions.read",
      mentionIds: [],
      all: true,
      unreadCount: 0,
    });
    expect(carolSocket.sent.some((e) => e.type === "mentions.read")).toBe(false);

    const carolListRes = await handleDockyardRoutes(
      new Request("https://acme.d7.example/api/dockyard/mentions"),
      env,
      carol,
    );
    expect(carolListRes?.status).toBe(200);
    expect(await carolListRes!.json()).toMatchObject({ unreadCount: 2 });

    // Non-owner trying to invite via POST /mentions on Alice's thread gets 403
    const forbiddenInviteRes = await handleDockyardRoutes(
      new Request("https://acme.d7.example/api/dockyard/mentions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          targetKind: "thread",
          threadId: "thr_priv",
          text: "cc @carol",
          addParticipantUserIds: ["gt:carol"],
        }),
      }),
      env,
      bob,
    );
    expect(forbiddenInviteRes?.status).toBe(403);
  });
});

describe("Wave F: thread titles, linked thread privacy, access requests, and target read sync", () => {
  it("persists thread titles and owner avatars, syncs via link/mention, and orders by updatedAt DESC", async () => {
    const { db, orgDo, env, alice, bob, connectLiveSocket } = await createTestOrgHarness();

    const putFirst = await handleDockyardRoutes(
      new Request("https://acme.d7.example/api/dockyard/threads/thr_old/access", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          accessMode: "org_view",
          environmentId: "env_alice",
          title: "  Initial Discovery  ",
        }),
      }),
      env,
      alice,
    );
    expect(putFirst?.status).toBe(200);
    const { access: firstAccess } = (await putFirst!.json()) as { access: ThreadAccessSummary };
    expect(firstAccess.title).toBe("Initial Discovery");
    expect(firstAccess.ownerAvatarUrl).toBe("https://forge.example/alice.png");
    expect(typeof firstAccess.updatedAt).toBe("number");

    // Force an older timestamp on thr_old so ordering is deterministic
    db.prepare("UPDATE org_thread_access SET updated_at = 1000 WHERE thread_id = ?").run("thr_old");

    // Owner with null session avatar falls back to org_members avatar
    const putSecond = await handleDockyardRoutes(
      new Request("https://acme.d7.example/api/dockyard/threads/thr_new/access", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          accessMode: "org_collaborate",
          environmentId: "env_alice",
        }),
      }),
      env,
      { ...alice, avatarUrl: null },
    );
    expect(putSecond?.status).toBe(200);
    const { access: secondAccess } = (await putSecond!.json()) as { access: ThreadAccessSummary };
    expect(secondAccess.title).toBeNull();
    expect(secondAccess.ownerAvatarUrl).toBe("https://forge.example/alice.png");

    // Linking thr_new into a workstream with a title updates org_thread_access.title
    const ws = await orgDo.createWorkstream({
      title: "Discovery Stream",
      createdByUserId: alice.userId,
    });
    const linkRes = await handleDockyardRoutes(
      new Request(`https://acme.d7.example/api/dockyard/workstreams/${ws.id}/threads`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          threadId: "thr_new",
          title: "Linked Title",
        }),
      }),
      env,
      alice,
    );
    expect(linkRes?.status).toBe(200);

    const afterLink = await orgDo.getThreadAccess("thr_new", bob.userId, true, bob.githubLogin);
    expect(afterLink?.title).toBe("Linked Title");

    // Mentioning on thr_new with a newer targetTitle updates org_thread_access.title
    const mentionRes = await handleDockyardRoutes(
      new Request("https://acme.d7.example/api/dockyard/mentions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          targetKind: "thread",
          threadId: "thr_new",
          targetTitle: "Renamed via Mention",
          text: "Hey @bob check this out",
        }),
      }),
      env,
      alice,
    );
    expect(mentionRes?.status).toBe(200);

    const bobSocket = await connectLiveSocket({
      userId: bob.userId,
      login: bob.githubLogin,
      displayName: bob.displayName,
    });
    const snapshot = bobSocket.sent[0];
    expect(snapshot?.type).toBe("snapshot");
    if (snapshot?.type === "snapshot") {
      expect(snapshot.threadAccess.map((t) => t.threadId)).toEqual(["thr_new", "thr_old"]);
      expect(snapshot.threadAccess[0]?.title).toBe("Renamed via Mention");
      expect(snapshot.threadAccess[0]?.ownerAvatarUrl).toBe("https://forge.example/alice.png");
      expect(snapshot.threadAccess[1]?.title).toBe("Initial Discovery");
    }
  });

  it("always shares linked threads with workstream participants and exposes projectRepos + skill notes", async () => {
    const { orgDo, env, alice, bob, carol } = await createTestOrgHarness();

    const ws = await orgDo.createWorkstream({
      title: "Core Release",
      createdByUserId: alice.userId,
      projectRepos: ["semistrict/d7", "semistrict/web"],
      participantUserIds: [alice.userId, bob.userId],
      participantTeamIds: ["gt_team_core_eng"],
    });
    expect(ws.projectRepos).toEqual(["semistrict/d7", "semistrict/web"]);

    // 1. Linking a private thread to a workstream ALWAYS shares it with all workstream participants
    const linkUnshared = await handleDockyardRoutes(
      new Request(`https://acme.d7.example/api/dockyard/workstreams/${ws.id}/threads`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          threadId: "thr_unshared",
          environmentId: "env_alice",
          title: "Private Scratchpad",
          accessMode: "private",
        }),
      }),
      env,
      alice,
    );
    expect(linkUnshared?.status).toBe(200);

    const aliceViewRes = await handleDockyardRoutes(
      new Request(`https://acme.d7.example/api/dockyard/workstreams/${ws.id}`),
      env,
      alice,
    );
    const aliceDetail = (await aliceViewRes!.json()) as WorkstreamDetail;
    expect(aliceDetail.threads[0]).toMatchObject({
      threadId: "thr_unshared",
      accessMode: "private",
      myRole: "owner",
      ownerUserId: alice.userId,
      ownerDisplayName: "Alice Chen",
    });

    const bobViewRes = await handleDockyardRoutes(
      new Request(`https://acme.d7.example/api/dockyard/workstreams/${ws.id}`),
      env,
      bob,
    );
    const bobDetail = (await bobViewRes!.json()) as WorkstreamDetail;
    expect(bobDetail.threads[0]).toMatchObject({
      threadId: "thr_unshared",
      accessMode: "private",
      myRole: "collaborate",
      ownerUserId: alice.userId,
    });

    // Carol is NOT a workstream participant yet -> still cannot see private thread
    const carolBeforeJoin = (await (await handleDockyardRoutes(
      new Request(`https://acme.d7.example/api/dockyard/workstreams/${ws.id}`),
      env,
      carol,
    ))!.json()) as WorkstreamDetail;
    expect(carolBeforeJoin.threads[0]).toEqual({
      threadId: "thr_unshared",
      environmentId: null,
      title: "",
      ownerUserId: null,
      ownerDisplayName: null,
      branch: null,
      linkedAt: expect.any(Number),
      accessMode: "private",
      myRole: "none",
    });

    // Once Carol joins the workstream, she automatically gets access to all linked threads
    await orgDo.updateWorkstreamParticipants(ws.id, { addUserIds: [carol.userId] });
    const carolAfterJoin = (await (await handleDockyardRoutes(
      new Request(`https://acme.d7.example/api/dockyard/workstreams/${ws.id}`),
      env,
      carol,
    ))!.json()) as WorkstreamDetail;
    expect(carolAfterJoin.threads[0]).toMatchObject({
      threadId: "thr_unshared",
      myRole: "collaborate",
    });

    // Reset Carol out of participants for the remaining check
    await orgDo.updateWorkstreamParticipants(ws.id, { removeUserIds: [carol.userId] });

    // The list with threads names only those the viewer can open.
    const listedThreadIds = async (viewer: typeof alice) => {
      const res = await handleDockyardRoutes(
        new Request("https://acme.d7.example/api/dockyard/workstreams?include=threads"),
        env,
        viewer,
      );
      const { workstreams } = (await res!.json()) as {
        workstreams: ReadonlyArray<WorkstreamWithThreads>;
      };
      return workstreams.find(({ id }) => id === ws.id)?.threads.map(({ threadId }) => threadId);
    };
    expect(await listedThreadIds(bob)).toEqual(["thr_unshared"]);
    expect(await listedThreadIds(carol)).toEqual([]);

    // 2. Add a workstream note (skill) and verify GET /threads/:id/workstream-context
    await orgDo.addWorkstreamItem(ws.id, {
      kind: "note",
      title: "Release safety rule",
      body: "Always verify canary metrics before promoting.",
      author: { userId: alice.userId, displayName: alice.displayName, avatarUrl: alice.avatarUrl },
    });
    const ctxRes = await handleDockyardRoutes(
      new Request(`https://acme.d7.example/api/dockyard/threads/thr_unshared/workstream-context`),
      env,
      bob,
    );
    expect(ctxRes?.status).toBe(200);
    const ctxJson = (await ctxRes!.json()) as {
      workstreams: Array<{
        title: string;
        projectRepos: string[];
        notes: Array<{ title: string }>;
      }>;
    };
    expect(ctxJson.workstreams).toHaveLength(1);
    expect(ctxJson.workstreams[0]).toMatchObject({
      title: "Core Release",
      status: "active",
      projectRepos: ["semistrict/d7", "semistrict/web"],
    });
    expect(ctxJson.workstreams[0]?.notes[0]?.title).toBe("Release safety rule");

    // 3. Update projectRepos order via PATCH
    const patchRes = await handleDockyardRoutes(
      new Request(`https://acme.d7.example/api/dockyard/workstreams/${ws.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ projectRepos: ["semistrict/web", "semistrict/d7"] }),
      }),
      env,
      alice,
    );
    expect(patchRes?.status).toBe(200);
    const patched = (await patchRes!.json()) as { workstream: WorkstreamSummary };
    expect(patched.workstream.projectRepos).toEqual(["semistrict/web", "semistrict/d7"]);

    // 4. Non-owner linking someone else's org_view thread never fails
    await orgDo.updateThreadAccess({
      threadId: "thr_org_view",
      environmentId: "env_alice",
      title: "Org View Thread",
      actingUserId: alice.userId,
      actingDisplayName: alice.displayName,
      actingAvatarUrl: alice.avatarUrl,
      actingCanWrite: true,
      accessMode: "org_view",
    });
    const nonOwnerLink = await handleDockyardRoutes(
      new Request(`https://acme.d7.example/api/dockyard/workstreams/${ws.id}/threads`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          threadId: "thr_org_view",
        }),
      }),
      env,
      carol,
    );
    expect(nonOwnerLink?.status).toBe(200);
    const carolOrgView = await orgDo.getThreadAccess(
      "thr_org_view",
      carol.userId,
      true,
      carol.githubLogin,
    );
    expect(carolOrgView?.myRole).toBe("view");
  });

  it("wakes only the launcher for cross-project results, including a fast finish and replay after reconnect", async () => {
    const { orgDo, orgEnv, env, alice, getScheduledAlarm } = await createTestOrgHarness();
    const state = createDurableObjectState();
    const machine = new MachineDO(state, env);
    machine.enroll(alice.userId);
    Object.assign(orgEnv, { MACHINE_DO: { getByName: () => machine } });
    await upgradeSocket(() =>
      machine.fetch(new Request("https://host.internal/?id=env_alice&label=Alice")),
    );
    const connect = async () => {
      const socket = await upgradeSocket(() =>
        machine.fetch(new Request("https://threads.internal/?id=env_alice")),
      );
      machine.webSocketMessage(
        socket as unknown as WebSocket,
        encodeMachineFrame({ type: "hello", protocol: 1 }),
      );
      const frames = socket.sent.map((raw) => decodeCloudFrame(raw));
      return {
        socket,
        deliveries: frames.flatMap((frame) => (frame.type === "deliver" ? [frame.delivery] : [])),
      };
    };
    const ws = await orgDo.createWorkstream({
      title: "Checkout",
      projectRepos: ["acme/ui", "acme/api"],
      createdByUserId: alice.userId,
    });
    const link = async (threadId: string, followLaunch = false) => {
      const response = await handleDockyardRoutes(
        new Request(`https://acme.d7.example/api/dockyard/workstreams/${ws.id}/threads`, {
          method: "POST",
          headers: {
            Authorization: `D7-Machine ${VALID_MACHINE_KEY}`,
            "X-D7-Thread-Id": "coordinator",
          },
          body: JSON.stringify({ threadId, followLaunch }),
        }),
        env,
        alice,
      );
      expect(response?.status).toBe(200);
    };
    await link("coordinator");
    await link("passive");
    const other = await orgDo.createWorkstream({
      title: "Earlier work",
      createdByUserId: alice.userId,
    });
    await orgDo.linkWorkstreamThread(other.id, {
      threadId: "ui",
      ownerUserId: alice.userId,
      ownerDisplayName: alice.displayName,
    });
    const done = { status: "idle" as const, finishedAt: 100 };
    await orgDo.recordWorkstreamThread(alice.userId, "ui", done);
    await link("ui", true);
    await link("api", true);
    await orgDo.recordWorkstreamThread(alice.userId, "api", {
      status: "needs-user",
      finishedAt: null,
    });
    await orgDo.recordWorkstreamThread(alice.userId, "coordinator", done);
    await orgDo.recordWorkstreamThread(alice.userId, "passive", done);
    const flush = async () => {
      const due = getScheduledAlarm();
      expect(due).not.toBeNull();
      using _time = vi.spyOn(Date, "now").mockReturnValue(due!);
      await orgDo.alarm();
    };
    await flush();
    const first = await connect();
    expect(first.deliveries).toHaveLength(1);
    expect(first.deliveries[0]).toMatchObject({ threadId: "coordinator", mode: "auto" });
    expect(first.deliveries[0]?.text).toContain('"threadId":"ui"');
    expect(first.deliveries[0]?.text).toContain("needs-user");
    expect(first.deliveries[0]?.text).not.toContain("passive");
    first.socket.close();
    const replay = await connect();
    expect(replay.deliveries).toEqual(first.deliveries);
    const acknowledge = ({ socket, deliveries }: typeof replay, sequence: number) => {
      machine.webSocketMessage(
        socket as unknown as WebSocket,
        encodeMachineFrame({
          type: "delivered",
          deliveryId: deliveries[0]!.id,
          outcome: { type: "accepted", sequence },
        }),
      );
      socket.close();
    };
    acknowledge(replay, 1);
    await link("ui", true);
    await orgDo.recordWorkstreamThread(alice.userId, "ui", done);
    expect(getScheduledAlarm()).toBeNull();
    await link("mobile", true);
    await orgDo.recordWorkstreamThread(alice.userId, "mobile", done);
    const failed = { status: "failed" as const, finishedAt: 200 };
    await orgDo.recordWorkstreamThread(alice.userId, "api", failed);
    await flush();
    const last = await connect();
    expect(last.deliveries).toMatchObject([
      { threadId: "coordinator", notice: { outcome: "failed" } },
    ]);
    expect(last.deliveries[0]?.text).toContain("Outstanding launches here: 3");
    expect(last.deliveries[0]?.text).toContain('"threadId":"mobile"');
    expect(last.deliveries[0]?.text).toContain('"threadId":"api"');
    acknowledge(last, 2);
    await orgDo.recordWorkstreamThread(alice.userId, "api", failed);
    expect(getScheduledAlarm()).toBeNull();

    // A merge can happen after a turn ends and before the thread settles.
    const pr = {
      url: "https://github.com/acme/ui/pull/1",
      repository: "acme/ui",
      number: 1,
      title: "Checkout",
      isDraft: false,
      checks: null,
      review: null,
    };
    for (const state of ["open", "merged"] as const) {
      for (const threadId of ["ui", "mobile"]) {
        await orgDo.recordWorkstreamThread(alice.userId, threadId, {
          ...done,
          about: { title: threadId, branch: null, pullRequests: [{ ...pr, state }] },
        });
      }
    }
    await flush();
    const merged = await connect();
    expect(merged.deliveries).toMatchObject([{ threadId: "coordinator" }]);
    expect(merged.deliveries[0]?.text).toContain('"topic":"merged"');
    expect(merged.deliveries[0]?.text).toContain('"threadId":"ui"');
    expect(merged.deliveries[0]?.text).toContain('"threadId":"mobile"');
    expect(merged.deliveries[0]?.text).toContain("Outstanding launches here: 3");
    acknowledge(merged, 3);

    await orgDo.recordWorkstreamThread(alice.userId, "mobile", { ...done, finishedAt: 250 });
    const removed = await handleDockyardRoutes(
      new Request(`https://acme.d7.example${DOCKYARD_THREAD_TOOLS_PATH}`, {
        method: "POST",
        headers: {
          Authorization: `D7-Machine ${VALID_MACHINE_KEY}`,
          "X-D7-Thread-Id": "coordinator",
        },
        body: JSON.stringify({
          name: "workstreams.watch",
          arguments: { action: "remove", workstreamId: ws.id, threadIds: ["mobile"] },
        }),
      }),
      env,
      alice,
    );
    expect(removed?.status).toBe(200);
    const settled = { status: "settled" as const, finishedAt: 300 };
    await orgDo.recordWorkstreamThread(alice.userId, "mobile", settled);
    expect(getScheduledAlarm()).toBeNull();
    await orgDo.recordWorkstreamThread(alice.userId, "ui", { status: "archived", finishedAt: 300 });
    await orgDo.recordWorkstreamThread(alice.userId, "ui", done);
    await orgDo.recordWorkstreamThread(alice.userId, "ui", settled);
    await flush();
    const final = await connect();
    expect(final.deliveries[0]?.text).toContain('"topic":"settled"');
    expect(final.deliveries[0]?.text).toContain("Outstanding launches here: 1");
    acknowledge(final, 4);
    await orgDo.recordWorkstreamThread(alice.userId, "ui", { ...done, finishedAt: 400 });
    expect(getScheduledAlarm()).toBeNull();

    await link("offline", true);
    const reconnected = {
      status: "working" as const,
      finishedAt: null,
      about: {
        title: "Offline",
        branch: null,
        pullRequests: [{ ...pr, state: "merged" as const }],
      },
    };
    await orgDo.recordWorkstreamThread(alice.userId, "offline", reconnected);
    await flush();
    const caughtUp = await connect();
    expect(caughtUp.deliveries[0]?.text).toContain('"topic":"merged"');
    await orgDo.recordWorkstreamThread(alice.userId, "offline", reconnected);
    expect(getScheduledAlarm()).toBeNull();
  });

  it("lets an unlinked thread watch notes without echoing its own edits, private results or watch turns", async () => {
    const { orgDo, orgEnv, env, alice, bob, getScheduledAlarm } = await createTestOrgHarness();
    const state = createDurableObjectState();
    const machine = new MachineDO(state, env);
    machine.enroll(bob.userId);
    await orgDo.upsertMember({ userId: bob.userId, role: bob.role, permissions: bob.permissions });
    Object.assign(orgEnv, { MACHINE_DO: { getByName: () => machine } });
    const ws = await orgDo.createWorkstream({ title: "API", createdByUserId: alice.userId });
    const send = (threadId: string, path: string, method: string, body?: unknown) =>
      handleDockyardRoutes(
        new Request(`https://acme.d7.example/api/dockyard/workstreams/${ws.id}/${path}`, {
          method,
          headers: { Authorization: `D7-Machine ${VALID_MACHINE_KEY}`, "X-D7-Thread-Id": threadId },
          ...(body ? { body: JSON.stringify(body) } : {}),
        }),
        env,
        bob,
      );
    await orgDo.linkWorkstreamThread(ws.id, {
      threadId: "private",
      ownerUserId: alice.userId,
      ownerDisplayName: alice.displayName,
    });
    await orgDo.linkWorkstreamThread(ws.id, {
      threadId: "api",
      ownerUserId: bob.userId,
      ownerDisplayName: bob.displayName,
    });
    const note = { kind: "note", title: "Design" };
    await orgDo.addWorkstreamItem(ws.id, {
      kind: "note",
      title: "Design",
      author: { userId: alice.userId, displayName: alice.displayName, avatarUrl: null },
    });
    const tools = (body?: unknown, viewer = bob) =>
      handleDockyardRoutes(
        new Request("https://acme.d7.example/api/dockyard/thread-tools", {
          headers: {
            Authorization: `D7-Machine ${VALID_MACHINE_KEY}`,
            "X-D7-Thread-Id": "observer",
          },
          ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
        }),
        env,
        viewer,
      );
    expect(await (await tools())!.json()).toMatchObject({
      tools: expect.arrayContaining([
        expect.objectContaining({ name: "d7_select" }),
        expect.objectContaining({ name: "d7_set_workstream_coordinator" }),
      ]),
    });
    const watch = { name: "d7_select", arguments: { action: "add", workstreamId: ws.id } };
    expect((await tools(watch, { ...bob, permissions: ["threads:read"] }))?.status).toBe(403);
    expect(
      (await tools({ ...watch, arguments: { workstreamId: ws.id, threadId: "other" } }))?.status,
    ).toBe(400);
    expect((await tools({ ...watch, name: "d7_unknown" }))?.status).toBe(404);
    expect(await (await tools(watch))!.json()).toMatchObject({
      watching: true,
      items: [note],
    });
    await orgDo.recordWorkstreamThread(alice.userId, "private", {
      status: "failed",
      finishedAt: 100,
    });
    await orgDo.recordWorkstreamThread(bob.userId, "api", {
      status: "idle",
      finishedAt: 200,
      fromWatch: true,
    });
    await send("observer", "items", "POST", note);
    expect(getScheduledAlarm()).toBeNull();
    const pending = () => state.storage.sql.exec("SELECT id FROM deliveries").toArray();
    for (const title of ["First update", "Second update"]) {
      await send("api", "items", "POST", { ...note, title });
      const due = getScheduledAlarm();
      expect(due).not.toBeNull();
      using _time = vi.spyOn(Date, "now").mockReturnValue(due!);
      await orgDo.alarm();
      expect(pending()).toHaveLength(1);
    }
    await send("observer", "watch", "DELETE");
    expect(pending()).toHaveLength(0);
    await send("api", "items", "POST", note);
    expect(getScheduledAlarm()).toBeNull();
    expect((await orgDo.getWorkstream(ws.id))?.threads.map((t) => t.threadId)).not.toContain(
      "observer",
    );
  });

  it("assigns, transfers, and stops a workstream coordinator while preserving its avatar seed and watch lease", async () => {
    const { orgDo, orgEnv, env, alice, bob } = await createTestOrgHarness();
    const retired: Array<{
      owner: string;
      threadId: string;
      workstreamId: string;
      interrupt?: boolean;
    }> = [];
    const autoStarted: Array<{ owner: string; workstreamId: string; threadId: string }> = [];
    const machineDo = {
      getByName: (machineId: string) => ({
        describe: async (owner: string) =>
          machineId === `m_${owner}`
            ? { environmentId: `env_${owner}`, label: owner, online: true }
            : null,
        workstreamsChanged: async () => undefined,
        retireWorkstreamCoordinator: async (
          owner: string,
          threadId: string,
          workstreamId: string,
          options?: { readonly interrupt?: boolean },
        ) => {
          retired.push({
            owner,
            threadId,
            workstreamId,
            ...(options?.interrupt ? { interrupt: true } : {}),
          });
        },
        startWorkstreamCoordinator: async (
          owner: string,
          input: { readonly workstreamId: string; readonly threadId: string },
        ) => {
          autoStarted.push({ owner, workstreamId: input.workstreamId, threadId: input.threadId });
          return { started: true as const, environmentId: `env_${owner}` };
        },
        queueWorkstreamNotice: () => true,
      }),
    };
    Object.assign(orgEnv, { MACHINE_DO: machineDo });
    const envWithMachines = {
      ...env,
      USER_PROFILE_DO: {
        getByName: (owner: string) => ({
          machineList: async () => [{ id: `m_${owner}`, linked_at: "2026-01-01T00:00:00Z" }],
        }),
      },
      MACHINE_DO: machineDo,
    } as unknown as typeof env;

    const ws = await orgDo.createWorkstream({
      title: "Rollout",
      goal: "Coordinate the rollout.",
      createdByUserId: alice.userId,
      participantUserIds: [bob.userId],
    });

    const assign = (
      viewer: typeof alice,
      body: { threadId: string; environmentId: string; title?: string },
    ) =>
      handleDockyardRoutes(
        new Request(`https://acme.d7.example/api/dockyard/workstreams/${ws.id}/coordinator`, {
          method: "PUT",
          body: JSON.stringify(body),
        }),
        envWithMachines,
        viewer,
      );

    // Alice starts the coordinator.
    const startedRes = await assign(alice, {
      threadId: "coord-1",
      environmentId: `env_${alice.userId}`,
      title: "Rollout Coordinator",
    });
    expect(startedRes?.status).toBe(200);
    const started = (await startedRes!.json()) as {
      workstream: WorkstreamSummary;
      threads: ReadonlyArray<{ threadId: string }>;
      coordinatorThread: { threadId: string } | null;
      previousThreadId: string | null;
    };
    expect(started.previousThreadId).toBeNull();
    expect(started.workstream.coordinator).toMatchObject({
      avatarSeed: `workstream-coordinator:${ws.id}`,
      threadId: "coord-1",
      environmentId: `env_${alice.userId}`,
      ownerUserId: alice.userId,
    });
    expect(started.workstream.threadCount).toBe(0);
    expect(started.threads.map((t) => t.threadId)).not.toContain("coord-1");
    expect(started.coordinatorThread?.threadId).toBe("coord-1");

    // Link a real member thread and verify coordinator stays excluded from member threads, counts, catchUp, and peer context.
    await orgDo.linkWorkstreamThread(
      ws.id,
      {
        threadId: "member-1",
        environmentId: `env_${alice.userId}`,
        title: "Implement rollout",
        ownerUserId: alice.userId,
        ownerDisplayName: alice.displayName,
      },
      { userId: alice.userId, userLogin: alice.githubLogin, canWrite: true },
    );
    await orgDo.recordWorkstreamThread(alice.userId, "coord-1", {
      status: "working",
      finishedAt: null,
      about: {
        title: "Rollout Coordinator",
        branch: null,
        pullRequests: [],
        recap: {
          turnId: "coord-turn-1",
          done: null,
          next: "Watching member-1.",
          blocked: null,
          needsUser: null,
        },
      },
    });
    const detailWhileActive = await orgDo.getWorkstream(ws.id, {
      userId: alice.userId,
      userLogin: alice.githubLogin,
      canWrite: true,
    });
    expect(detailWhileActive?.workstream.threadCount).toBe(1);
    expect(detailWhileActive?.threads.map((t) => t.threadId)).toEqual(["member-1"]);
    expect(detailWhileActive?.coordinatorThread).toMatchObject({
      threadId: "coord-1",
      myRole: "owner",
      report: { status: "working" },
    });
    const memberContext = await orgDo.getThreadWorkstreamContext("member-1", {
      userId: alice.userId,
      userLogin: alice.githubLogin,
      canWrite: true,
    });
    expect(memberContext[0]?.threads.map((t) => t.threadId)).toEqual([]);
    const coordContext = await orgDo.getThreadWorkstreamContext("coord-1", {
      userId: alice.userId,
      userLogin: alice.githubLogin,
      canWrite: true,
    });
    expect(coordContext[0]?.threads.map((t) => t.threadId)).toEqual(["member-1"]);
    const catchUpSummary = await orgDo.catchUp(
      { workstreamId: ws.id, threadId: null },
      { userId: alice.userId, userLogin: alice.githubLogin, canWrite: true },
    );
    expect(catchUpSummary?.[0]?.summary).not.toContain("Rollout Coordinator");

    // Bob takes over the coordinator on his machine — avatarSeed stays identical, Alice's watch is released, and coord-1 is cleaned up.
    const takenRes = await assign(bob, {
      threadId: "coord-2",
      environmentId: `env_${bob.userId}`,
      title: "Rollout Coordinator",
    });
    expect(takenRes?.status).toBe(200);
    const taken = (await takenRes!.json()) as {
      workstream: WorkstreamSummary;
      threads: ReadonlyArray<{ threadId: string }>;
      coordinatorThread: { threadId: string } | null;
      previousThreadId: string | null;
    };
    expect(taken.previousThreadId).toBe("coord-1");
    expect(taken.workstream.coordinator).toMatchObject({
      avatarSeed: `workstream-coordinator:${ws.id}`,
      threadId: "coord-2",
      environmentId: `env_${bob.userId}`,
      ownerUserId: bob.userId,
    });
    expect(taken.workstream.threadCount).toBe(1);
    expect(taken.threads.map((t) => t.threadId)).toEqual(["member-1"]);
    expect(taken.coordinatorThread?.threadId).toBe("coord-2");
    expect(retired).toContainEqual({
      owner: alice.userId,
      threadId: "coord-1",
      workstreamId: ws.id,
      interrupt: true,
    });

    // Stopping clears the coordinator lease, interrupts the running coordinator, blocks auto-restart, and does not leave coord-2 in member threads.
    const stopRes = await handleDockyardRoutes(
      new Request(`https://acme.d7.example/api/dockyard/workstreams/${ws.id}/coordinator`, {
        method: "DELETE",
      }),
      envWithMachines,
      bob,
    );
    expect(stopRes?.status).toBe(200);
    const stopped = (await stopRes!.json()) as {
      workstream: WorkstreamSummary;
      threads: ReadonlyArray<{ threadId: string }>;
      coordinatorThread: { threadId: string } | null;
      previousThreadId: string | null;
    };
    expect(stopped.previousThreadId).toBe("coord-2");
    expect(stopped.workstream.coordinator).toBeNull();
    expect(stopped.workstream.threadCount).toBe(1);
    expect(stopped.threads.map((t) => t.threadId)).toEqual(["member-1"]);
    expect(stopped.coordinatorThread).toBeNull();
    expect(retired).toContainEqual({
      owner: bob.userId,
      threadId: "coord-2",
      workstreamId: ws.id,
      interrupt: true,
    });

    // Failing checks and new tasks must not auto-restart a coordinator that was explicitly stopped.
    await orgDo.addWorkstreamItem(ws.id, {
      kind: "check",
      title: "CI passes",
      body: "",
      status: "failing",
      author: { userId: bob.userId, displayName: "Bob", avatarUrl: null },
    });
    await orgDo.addWorkstreamItem(ws.id, {
      kind: "task",
      title: "Follow-up task",
      body: "",
      author: { userId: bob.userId, displayName: "Bob", avatarUrl: null },
    });
    expect(autoStarted).toHaveLength(0);
    const afterEvents = await orgDo.getWorkstream(ws.id, {
      userId: bob.userId,
      userLogin: bob.githubLogin,
      canWrite: true,
    });
    expect(afterEvents?.workstream.coordinator).toBeNull();

    await assign(alice, { threadId: "coord-3", environmentId: `env_${alice.userId}` });
    const completed = await orgDo.updateWorkstream(ws.id, { status: "completed" });
    expect(completed?.coordinator).toBeNull();
    expect(
      (await assign(alice, { threadId: "coord-blocked", environmentId: `env_${alice.userId}` }))
        ?.status,
    ).toBe(404);
    expect(
      await orgDo.setWorkstreamWatch(
        ws.id,
        {
          machine: `machine_${alice.userId}`,
          watcher: "watcher-blocked",
          owner: alice.userId,
          login: alice.githubLogin,
        },
        true,
      ),
    ).toBeNull();

    // Reopening to active allows assigning a coordinator again, and archiving retires it too.
    await orgDo.updateWorkstream(ws.id, { status: "active" });
    expect(
      (await assign(alice, { threadId: "coord-4", environmentId: `env_${alice.userId}` }))?.status,
    ).toBe(200);
    const archived = await orgDo.updateWorkstream(ws.id, { status: "archived" });
    expect(archived?.coordinator).toBeNull();
    expect(retired.map(({ threadId, interrupt }) => ({ threadId, interrupt }))).toEqual([
      { threadId: "coord-1", interrupt: true },
      { threadId: "coord-2", interrupt: true },
      { threadId: "coord-3", interrupt: undefined },
      { threadId: "coord-4", interrupt: undefined },
    ]);

    // Pre-fix completed workstreams with lingering coordinators or standalone watches are swept on alarm().
    const wsLegacy = await orgDo.createWorkstream({
      title: "Legacy Completed",
      createdByUserId: alice.userId,
    });
    await orgDo.setWorkstreamCoordinator(wsLegacy.id, {
      threadId: "coord-legacy",
      environmentId: `env_${alice.userId}`,
      ownerUserId: alice.userId,
      ownerDisplayName: "Alice",
      ownerAvatarUrl: null,
      ownerLogin: alice.githubLogin,
      machineId: `machine_${alice.userId}`,
    });
    const wsLegacyWatchOnly = await orgDo.createWorkstream({
      title: "Legacy Watch Only",
      createdByUserId: alice.userId,
    });
    await orgDo.setWorkstreamWatch(
      wsLegacyWatchOnly.id,
      {
        machine: `machine_${alice.userId}`,
        watcher: "standalone-watcher",
        owner: alice.userId,
        login: alice.githubLogin,
      },
      true,
    );
    await orgDo["workstreams"].write(async (db) => {
      await db.patch("workstreams", wsLegacy.id, { status: "completed" });
      await db.patch("workstreams", wsLegacyWatchOnly.id, { status: "completed" });
    });
    const scheduledAlarms: number[] = [];
    const origSetAlarm = orgDo["ctx"].storage.setAlarm;
    orgDo["ctx"].storage.setAlarm = async (at: number | Date) => {
      scheduledAlarms.push(typeof at === "number" ? at : at.getTime());
    };
    const dateNowSpy = vi.spyOn(Date, "now").mockReturnValue(0);
    try {
      orgDo["recomputeNextAlarmSync"]();
    } finally {
      dateNowSpy.mockRestore();
      orgDo["ctx"].storage.setAlarm = origSetAlarm;
    }
    expect(scheduledAlarms).toEqual([1]);
    await orgDo.alarm();
    const afterAlarm = await orgDo.getWorkstream(wsLegacy.id, {
      userId: alice.userId,
      userLogin: alice.githubLogin,
      canWrite: true,
    });
    expect(afterAlarm?.workstream.coordinator).toBeNull();
    expect(retired.at(-1)).toEqual({
      owner: alice.userId,
      threadId: "coord-legacy",
      workstreamId: wsLegacy.id,
    });
    expect(orgDo["watches"].watchersForWorkstream(wsLegacyWatchOnly.id)).toEqual([]);
  });

  it("leaves coordinator unassigned on workstream creation until explicitly assigned separately", async () => {
    const { orgDo, orgEnv, env, alice } = await createTestOrgHarness();
    const autoStarted: Array<{ owner: string; workstreamId: string; threadId: string }> = [];
    const machineDo = {
      getByName: () => ({
        describe: async () => ({ environmentId: "env_alice", label: "Alice", online: true }),
        workstreamsChanged: async () => undefined,
        retireWorkstreamCoordinator: async () => undefined,
        queueWorkstreamNotice: () => true,
        startWorkstreamCoordinator: async (
          owner: string,
          payload: { workstreamId: string; threadId: string },
        ) => {
          autoStarted.push({
            owner,
            workstreamId: payload.workstreamId,
            threadId: payload.threadId,
          });
          return { started: true as const, environmentId: "env_alice" };
        },
      }),
    };
    Object.assign(orgEnv, { MACHINE_DO: machineDo });
    const envWithMachines = { ...env, MACHINE_DO: machineDo } as unknown as typeof env;
    const machineKey = "a".repeat(43);
    const machineSession: CloudSession = { ...alice, sessionMethod: "machine-proxy" };

    // A thread creating a workstream does NOT automatically become its coordinator.
    const fromThreadRes = await handleDockyardRoutes(
      new Request("https://acme.d7.example/api/dockyard/workstreams", {
        method: "POST",
        headers: {
          Authorization: `D7-Machine ${machineKey}`,
          "X-D7-Thread-Id": "thread-starter",
          "X-D7-Environment-Id": "env_alice",
        },
        body: JSON.stringify({
          title: "Falsim coverage",
          goal: "Optimize coverage tracking.",
        }),
      }),
      envWithMachines,
      machineSession,
    );
    expect(fromThreadRes?.status).toBe(201);
    const fromThread = (await fromThreadRes!.json()) as { workstream: WorkstreamSummary };
    expect(fromThread.workstream.coordinator ?? null).toBeNull();
    expect(autoStarted).toHaveLength(0);

    // Linking the thread and then opting in via d7_set_workstream_coordinator preserves its metadata.
    await orgDo.linkWorkstreamThread(
      fromThread.workstream.id,
      {
        threadId: "thread-starter",
        environmentId: "env_alice",
        title: "Making better use of Falsim",
        branch: "t3/falsim-harness-perf",
        ownerUserId: alice.userId,
        ownerDisplayName: alice.displayName,
      },
      { userId: alice.userId, userLogin: alice.githubLogin, canWrite: true },
    );
    const becomeCoordRes = await handleDockyardRoutes(
      new Request("https://acme.d7.example/api/dockyard/thread-tools", {
        method: "POST",
        headers: {
          Authorization: `D7-Machine ${machineKey}`,
          "X-D7-Thread-Id": "thread-starter",
          "X-D7-Environment-Id": "env_alice",
        },
        body: JSON.stringify({
          name: "d7_set_workstream_coordinator",
          arguments: { workstreamId: fromThread.workstream.id, active: true },
        }),
      }),
      envWithMachines,
      machineSession,
    );
    expect(becomeCoordRes?.status).toBe(200);
    const becomeCoord = (await becomeCoordRes!.json()) as {
      workstreamTitle?: string;
      coordinator: WorkstreamSummary["coordinator"];
    };
    expect(becomeCoord.workstreamTitle).toBe("Falsim coverage");
    expect(becomeCoord.coordinator).toMatchObject({
      threadId: "thread-starter",
      environmentId: "env_alice",
      ownerUserId: alice.userId,
      ownerDisplayName: alice.displayName,
      leaseState: "active",
    });
    const detail = await orgDo.getWorkstream(fromThread.workstream.id, {
      userId: alice.userId,
      userLogin: alice.githubLogin,
      canWrite: true,
    });
    expect(detail?.threads).toEqual([]);
    expect(detail?.coordinatorThread).toMatchObject({
      threadId: "thread-starter",
      title: "Making better use of Falsim",
      branch: "t3/falsim-harness-perf",
    });

    // Re-linking a promoted member while it is active coordinator preserves its member role on step-down.
    await orgDo.linkWorkstreamThread(
      fromThread.workstream.id,
      {
        threadId: "thread-starter",
        environmentId: "env_alice",
        title: "Making better use of Falsim",
        branch: "t3/falsim-harness-perf",
        ownerUserId: alice.userId,
        ownerDisplayName: alice.displayName,
      },
      { userId: alice.userId, userLogin: alice.githubLogin, canWrite: true },
    );

    // Stepping down restores a thread that was explicitly linked as a member before coordinating.
    const stepDownRes = await handleDockyardRoutes(
      new Request("https://acme.d7.example/api/dockyard/thread-tools", {
        method: "POST",
        headers: {
          Authorization: `D7-Machine ${machineKey}`,
          "X-D7-Thread-Id": "thread-starter",
          "X-D7-Environment-Id": "env_alice",
        },
        body: JSON.stringify({
          name: "d7_set_workstream_coordinator",
          arguments: { workstreamId: fromThread.workstream.id, active: false },
        }),
      }),
      envWithMachines,
      machineSession,
    );
    expect(stepDownRes?.status).toBe(200);
    const afterStepDown = await orgDo.getWorkstream(fromThread.workstream.id, {
      userId: alice.userId,
      userLogin: alice.githubLogin,
      canWrite: true,
    });
    expect(afterStepDown?.coordinatorThread).toBeNull();
    expect(afterStepDown?.threads).toContainEqual(
      expect.objectContaining({
        threadId: "thread-starter",
        title: "Making better use of Falsim",
        branch: "t3/falsim-harness-perf",
      }),
    );

    // Creating a workstream from the web UI (no thread header) leaves coordinator unassigned.
    const fromUiRes = await handleDockyardRoutes(
      new Request("https://acme.d7.example/api/dockyard/workstreams", {
        method: "POST",
        body: JSON.stringify({ title: "Manual stream" }),
      }),
      envWithMachines,
      alice,
    );
    expect(fromUiRes?.status).toBe(201);
    const fromUi = (await fromUiRes!.json()) as { workstream: WorkstreamSummary };
    expect(fromUi.workstream.coordinator ?? null).toBeNull();
  });

  it("records unified workstream events, debounces steering wakes with a max-wait cap, auto-starts coordinators on tasks, and routes PR events to open threads", async () => {
    const { orgDo, orgEnv, env, alice, bob, carol, getScheduledAlarm } =
      await createTestOrgHarness();
    const state = createDurableObjectState();
    const machine = new MachineDO(state, env);
    machine.enroll(alice.userId);
    Object.assign(orgEnv, { MACHINE_DO: { getByName: () => machine } });
    const envWithMachine = {
      ...env,
      USER_PROFILE_DO: {
        getByName: () => ({
          machineList: async () => [{ id: "m_alice", linked_at: "2026-01-01T00:00:00Z" }],
        }),
      },
      MACHINE_DO: { getByName: () => machine },
    } as unknown as typeof env;
    Object.assign(orgEnv, {
      USER_PROFILE_DO: envWithMachine.USER_PROFILE_DO,
      MACHINE_DO: envWithMachine.MACHINE_DO,
    });

    const hostSocket = await upgradeSocket(() =>
      machine.fetch(new Request("https://host.internal/?id=env_alice&label=Mac")),
    );
    const threadsSocket = await upgradeSocket(() =>
      machine.fetch(new Request("https://threads.internal/?id=env_alice")),
    );
    machine.webSocketMessage(
      threadsSocket as unknown as WebSocket,
      encodeMachineFrame({ type: "hello", protocol: 3 }),
    );
    const frames = () => threadsSocket.sent.map((raw) => decodeCloudFrame(raw));
    const acked = new Set<string>();
    let seq = 0;
    const ackAll = () => {
      for (;;) {
        let progressed = false;
        for (const frame of frames()) {
          const id =
            frame.type === "deliver"
              ? frame.delivery.id
              : frame.type === "start-coordinator"
                ? frame.id
                : null;
          if (!id || acked.has(id)) continue;
          acked.add(id);
          progressed = true;
          seq += 1;
          machine.webSocketMessage(
            threadsSocket as unknown as WebSocket,
            encodeMachineFrame({
              type: "delivered",
              deliveryId: id,
              outcome: { type: "accepted", sequence: seq },
            }),
          );
        }
        if (!progressed) break;
      }
    };

    const baseNow = 1_700_000_000_000;
    let clock = baseNow;
    using _clock = vi.spyOn(Date, "now").mockImplementation(() => clock);

    const ws = await orgDo.createWorkstream({
      title: "Unified Events",
      goal: "Ship event-driven coordination",
      projectRepos: ["semistrict/d7"],
      createdByUserId: alice.userId,
      participantUserIds: [bob.userId],
    });

    // Posting a note does NOT auto-start a coordinator when none is running.
    const noteRes = await handleDockyardRoutes(
      new Request(`https://acme.d7.example/api/dockyard/workstreams/${ws.id}/items`, {
        method: "POST",
        headers: { "X-D7-Environment-Id": "env_alice" },
        body: JSON.stringify({ kind: "note", title: "Context note" }),
      }),
      envWithMachine,
      alice,
    );
    expect(noteRes?.status).toBe(201);
    expect(
      ((await noteRes!.json()) as { workstream: WorkstreamSummary }).workstream.coordinator,
    ).toBeNull();
    expect(frames().filter((f) => f.type === "start-coordinator")).toHaveLength(0);

    // Adding a task auto-starts a coordinator on Alice's online v3 machine.
    const taskRes = await handleDockyardRoutes(
      new Request(`https://acme.d7.example/api/dockyard/workstreams/${ws.id}/items`, {
        method: "POST",
        headers: { "X-D7-Environment-Id": "env_alice" },
        body: JSON.stringify({ kind: "task", title: "test task" }),
      }),
      envWithMachine,
      alice,
    );
    expect(taskRes?.status).toBe(201);
    const taskBody = (await taskRes!.json()) as { workstream: WorkstreamSummary };
    const coordThreadId = taskBody.workstream.coordinator?.threadId;
    expect(coordThreadId).toMatch(/^d7:coordinator:/);
    const startFrames = frames().filter((f) => f.type === "start-coordinator");
    expect(startFrames).toHaveLength(1);
    expect(startFrames[0]).toMatchObject({
      type: "start-coordinator",
      workstreamId: ws.id,
      threadId: coordThreadId,
      projectRepos: ["semistrict/d7"],
      prompt: expect.stringContaining('Task created: "test task"'),
    });

    // Subsequent events slide the 15s debounce forward but cap at 60s max wait.
    for (let i = 1; i <= 6; i++) {
      clock = baseNow + i * 10_000;
      await orgDo.addWorkstreamItem(ws.id, {
        kind: "note",
        title: `Burst note ${i}`,
        author: { userId: alice.userId, displayName: alice.displayName, avatarUrl: null },
      });
      const due = getScheduledAlarm();
      if (i <= 5) {
        // Still sliding forward by 15s (baseNow + 10s + 15s = 25s, ..., baseNow + 50s + 15s = 65s)
        expect(due).toBe(baseNow + i * 10_000 + 15_000);
      } else {
        // Capped at first_change_at (baseNow + 10_000) + 60_000 = baseNow + 70_000
        expect(due).toBe(baseNow + 70_000);
      }
    }

    clock = baseNow + 70_000;
    await orgDo.alarm();
    const coordDeliveries = frames().filter(
      (f) => f.type === "deliver" && f.delivery.threadId === coordThreadId,
    );
    expect(coordDeliveries).toHaveLength(1);
    expect(coordDeliveries[0]).toMatchObject({
      type: "deliver",
      delivery: {
        threadId: coordThreadId,
        mode: "auto",
        notice: { summary: "Workstream update", outcome: "updated" },
      },
    });

    // Link an open thread with a PR: PR check failure delivers to the open thread, NOT the coordinator.
    await orgDo.linkWorkstreamThread(ws.id, {
      threadId: "feature-thread",
      environmentId: "env_alice",
      title: "Feature PR",
      ownerUserId: alice.userId,
      ownerDisplayName: alice.displayName,
    });
    const pr = {
      url: "https://github.com/semistrict/d7/pull/123",
      repository: "semistrict/d7",
      number: 123,
      title: "Add feature",
      state: "open" as const,
      isDraft: false,
      checks: "pending" as const,
      review: null,
    };
    await orgDo.recordWorkstreamThread(
      alice.userId,
      "feature-thread",
      {
        status: "idle",
        finishedAt: clock,
        about: { title: "Feature PR", branch: "feat/x", pullRequests: [pr] },
      },
      "m_alice",
    );
    // Flush the thread.linked / initial status wake to clear coordinator queue.
    clock += 20_000;
    await orgDo.alarm();
    ackAll();
    const beforePrCount = frames().length;

    // Now PR checks fail while feature-thread is still open and unsettled.
    clock += 1_000;
    await orgDo.recordWorkstreamThread(
      alice.userId,
      "feature-thread",
      {
        status: "idle",
        finishedAt: clock - 21_000,
        about: {
          title: "Feature PR",
          branch: "feat/x",
          pullRequests: [{ ...pr, checks: "failing" }],
        },
      },
      "m_alice",
    );
    clock += 16_000;
    await orgDo.alarm();
    const newDeliveries = frames()
      .slice(beforePrCount)
      .filter((f) => f.type === "deliver");
    expect(newDeliveries).toHaveLength(1);
    expect(newDeliveries[0]).toMatchObject({
      type: "deliver",
      delivery: {
        threadId: "feature-thread",
        mode: "auto",
        notice: { summary: "Pull request update", outcome: "failed" },
        text: expect.stringContaining("semistrict/d7#123 checks: failing"),
      },
    });

    // Now settle feature-thread, then PR review requests changes -> routes to coordinator instead!
    clock += 1_000;
    await orgDo.recordWorkstreamThread(
      alice.userId,
      "feature-thread",
      {
        status: "settled",
        finishedAt: clock,
        about: {
          title: "Feature PR",
          branch: "feat/x",
          pullRequests: [{ ...pr, checks: "failing" }],
        },
      },
      "m_alice",
    );
    clock += 20_000;
    await orgDo.alarm();
    ackAll();
    const afterSettleCount = frames().length;

    clock += 1_000;
    await orgDo.recordWorkstreamThread(
      alice.userId,
      "feature-thread",
      {
        status: "settled",
        finishedAt: clock,
        about: {
          title: "Feature PR",
          branch: "feat/x",
          pullRequests: [{ ...pr, checks: "failing", review: "changes-requested" }],
        },
      },
      "m_alice",
    );
    clock += 16_000;
    await orgDo.alarm();
    const settledPrDeliveries = frames()
      .slice(afterSettleCount)
      .filter((f) => f.type === "deliver");
    expect(settledPrDeliveries).toHaveLength(1);
    expect(settledPrDeliveries[0]).toMatchObject({
      type: "deliver",
      delivery: {
        threadId: coordThreadId,
        mode: "auto",
        notice: { summary: "Workstream update", outcome: "failed" },
        text: expect.stringContaining("pr.review_changed"),
      },
    });

    // Unified event log is queryable over HTTP and respects private thread visibility.
    const aliceEventsRes = await handleDockyardRoutes(
      new Request(`https://acme.d7.example/api/dockyard/workstreams/${ws.id}/events`),
      envWithMachine,
      alice,
    );
    expect(aliceEventsRes?.status).toBe(200);
    const aliceEvents = (await aliceEventsRes!.json()) as {
      events: Array<{ type: string; seq: number }>;
      latestSeq: number;
    };
    const types = aliceEvents.events.map((e) => e.type);
    expect(types).toContain("workstream.created");
    expect(types).toContain("task.created");
    expect(types).toContain("pr.checks_changed");
    expect(types).toContain("pr.review_changed");
    expect(aliceEvents.latestSeq).toBeGreaterThan(0);

    // Bob is a workstream participant, so he can see feature-thread's events; Carol is not, so she cannot.
    const bobEventsRes = await handleDockyardRoutes(
      new Request(`https://acme.d7.example/api/dockyard/workstreams/${ws.id}/events`),
      envWithMachine,
      bob,
    );
    expect(bobEventsRes?.status).toBe(200);
    const bobEvents = (await bobEventsRes!.json()) as {
      events: Array<{ type: string; threadId: string | null }>;
    };
    expect(bobEvents.events.some((e) => e.threadId === "feature-thread")).toBe(true);
    expect(bobEvents.events.some((e) => e.type === "task.created")).toBe(true);

    const carolEventsRes = await handleDockyardRoutes(
      new Request(`https://acme.d7.example/api/dockyard/workstreams/${ws.id}/events`),
      envWithMachine,
      carol,
    );
    expect(carolEventsRes?.status).toBe(200);
    const carolEvents = (await carolEventsRes!.json()) as {
      events: Array<{ type: string; threadId: string | null }>;
    };
    expect(carolEvents.events.some((e) => e.threadId === "feature-thread")).toBe(false);
    expect(carolEvents.events.some((e) => e.type === "task.created")).toBe(true);

    hostSocket.close();
    threadsSocket.close();
  });

  it("hardens event privacy, watch recap loops, refused coordinator cleanup, multi-workstream PR dedupe, and superseded PR wakes", async () => {
    const { orgDo, orgEnv, env, db, alice, carol } = await createTestOrgHarness();
    const state = createDurableObjectState();
    let machine!: InstanceType<typeof MachineDO>;
    const machineEnv = {
      ...env,
      ORG_DO: { getByName: () => orgDo },
      USER_PROFILE_DO: {
        getByName: () => ({
          machineList: async () => [{ id: "m_alice", linked_at: "2026-01-01T00:00:00Z" }],
          listCachedOrgs: async () => [{ orgId: "org_acme" }],
        }),
      },
      MACHINE_DO: { getByName: () => machine },
    } as unknown as typeof env;
    machine = new MachineDO(state, machineEnv);
    machine.enroll(alice.userId);
    Object.assign(orgEnv, {
      USER_PROFILE_DO: machineEnv.USER_PROFILE_DO,
      MACHINE_DO: machineEnv.MACHINE_DO,
    });

    const hostSocket = await upgradeSocket(() =>
      machine.fetch(new Request("https://host.internal/?id=env_alice&label=Mac")),
    );
    const threadsSocket = await upgradeSocket(() =>
      machine.fetch(new Request("https://threads.internal/?id=env_alice")),
    );
    machine.webSocketMessage(
      threadsSocket as unknown as WebSocket,
      encodeMachineFrame({ type: "hello", protocol: 3 }),
    );
    const frames = () => threadsSocket.sent.map((raw) => decodeCloudFrame(raw));
    const baseNow = 1_700_100_000_000;
    let clock = baseNow;
    using _clock = vi.spyOn(Date, "now").mockImplementation(() => clock);

    // 1. Refused start-coordinator cleans up provisional coordinator assignment, link, and access.
    const wsRefuse = await orgDo.createWorkstream({
      title: "Refused Coord",
      createdByUserId: alice.userId,
    });
    const refuseTaskRes = await handleDockyardRoutes(
      new Request(`https://acme.d7.example/api/dockyard/workstreams/${wsRefuse.id}/items`, {
        method: "POST",
        headers: { "X-D7-Environment-Id": "env_alice" },
        body: JSON.stringify({ kind: "task", title: "Trigger refused start" }),
      }),
      machineEnv,
      alice,
    );
    expect(refuseTaskRes?.status).toBe(201);
    const startFrame = frames().find(
      (f) => f.type === "start-coordinator" && f.workstreamId === wsRefuse.id,
    );
    expect(startFrame?.type).toBe("start-coordinator");
    if (startFrame?.type === "start-coordinator") {
      machine.webSocketMessage(
        threadsSocket as unknown as WebSocket,
        encodeMachineFrame({
          type: "delivered",
          deliveryId: startFrame.id,
          outcome: { type: "refused", reason: "No matching checkout" },
        }),
      );
      await state.background();
      const afterRefuse = await orgDo.getWorkstream(wsRefuse.id);
      expect(afterRefuse?.workstream.coordinator).toBeNull();
      expect(afterRefuse?.threads.some((t) => t.threadId === startFrame.threadId)).toBe(false);
      expect(
        await orgDo.getThreadAccess(startFrame.threadId, alice.userId, true, alice.githubLogin),
      ).toBeNull();
    }

    // 2. sourceThreadId is redacted for viewers without access to the private source thread.
    const ws1 = await orgDo.createWorkstream({
      title: "Primary Stream",
      createdByUserId: alice.userId,
    });
    const ws2 = await orgDo.createWorkstream({
      title: "Secondary Stream",
      createdByUserId: alice.userId,
    });
    const wsArchived = await orgDo.createWorkstream({
      title: "Archived Stream",
      createdByUserId: alice.userId,
    });
    await orgDo.linkWorkstreamThread(ws1.id, {
      threadId: "private-source",
      environmentId: "env_alice",
      title: "Private Source",
      ownerUserId: alice.userId,
      ownerDisplayName: alice.displayName,
    });
    await orgDo.addWorkstreamItem(
      ws1.id,
      {
        kind: "note",
        title: "Public note from private thread",
        author: { userId: alice.userId, displayName: alice.displayName, avatarUrl: null },
      },
      {
        owner: alice.userId,
        machine: "m_alice",
        watcher: "private-source",
        login: alice.githubLogin,
      },
    );
    const carolEvents = orgDo.listWorkstreamEvents(ws1.id, {
      userId: carol.userId,
      userLogin: carol.githubLogin,
      canWrite: false,
    });
    const noteEvent = carolEvents?.events.find((e) => e.type === "note.created");
    expect(noteEvent).toBeDefined();
    expect(noteEvent?.sourceThreadId).toBeNull();
    const aliceEvents = orgDo.listWorkstreamEvents(ws1.id, {
      userId: alice.userId,
      userLogin: alice.githubLogin,
      canWrite: true,
    });
    expect(aliceEvents?.events.find((e) => e.type === "note.created")?.sourceThreadId).toBe(
      "private-source",
    );

    // 3. Watch-originated recaps (fromWatch: true) do not ping-pong watchers,
    // and unlinking a thread still wakes the watcher.
    await orgDo.setWorkstreamWatch(
      ws1.id,
      {
        owner: alice.userId,
        machine: "m_alice",
        watcher: "watcher-1",
        login: alice.githubLogin,
      },
      true,
    );
    clock += 20_000;
    await orgDo.alarm();
    const beforeFromWatchCount = frames().length;
    await orgDo.recordWorkstreamThread(
      alice.userId,
      "private-source",
      {
        status: "idle",
        finishedAt: clock,
        fromWatch: true,
        about: {
          title: "Private Source",
          branch: null,
          pullRequests: [],
          recap: {
            turnId: "turn-from-watch",
            done: "Checked status.",
            next: null,
            blocked: null,
            needsUser: null,
          },
        },
      },
      "m_alice",
    );
    clock += 20_000;
    await orgDo.alarm();
    expect(
      frames()
        .slice(beforeFromWatchCount)
        .filter((f) => f.type === "deliver" && f.delivery.threadId === "watcher-1"),
    ).toHaveLength(0);
    // Watch-originated routine recaps do not pollute the workstream event log either.
    expect(
      orgDo
        .listWorkstreamEvents(ws1.id, {
          userId: alice.userId,
          userLogin: alice.githubLogin,
          canWrite: true,
        })
        ?.events.some(
          (e) =>
            e.type === "thread.recap_updated" &&
            (e.payload as { recap?: { turnId?: string } } | null)?.recap?.turnId ===
              "turn-from-watch",
        ),
    ).toBe(false);

    // Same-turn synthetic recap clearing/reversion and in-flight working progress recaps
    // update the stored snapshot without emitting bogus events or waking watchers.
    const beforeWorkingRecapCount = frames().length;
    await orgDo.recordWorkstreamThread(
      alice.userId,
      "private-source",
      {
        status: "working",
        finishedAt: clock,
        about: {
          title: "Private Source",
          branch: null,
          pullRequests: [],
          recap: {
            turnId: "turn-working-1",
            done: "Still uploading artifacts.",
            next: "Wait for upload to finish.",
            blocked: null,
            needsUser: null,
          },
        },
      },
      "m_alice",
    );
    // Same-turn cleared recap (as sent while awaiting the next turn's recap) must not emit or wake.
    await orgDo.recordWorkstreamThread(
      alice.userId,
      "private-source",
      {
        status: "working",
        finishedAt: clock + 1_000,
        about: {
          title: "Private Source",
          branch: null,
          pullRequests: [],
          recap: {
            turnId: "turn-working-1",
            done: "Still uploading artifacts.",
            next: null,
            blocked: null,
            needsUser: null,
          },
        },
      },
      "m_alice",
    );
    clock += 20_000;
    await orgDo.alarm();
    expect(
      frames()
        .slice(beforeWorkingRecapCount)
        .filter((f) => f.type === "deliver" && f.delivery.threadId === "watcher-1"),
    ).toHaveLength(0);
    const workingRecapEvents =
      orgDo
        .listWorkstreamEvents(ws1.id, {
          userId: alice.userId,
          userLogin: alice.githubLogin,
          canWrite: true,
        })
        ?.events.filter(
          (e) =>
            e.type === "thread.recap_updated" &&
            (e.payload as { recap?: { turnId?: string } } | null)?.recap?.turnId ===
              "turn-working-1",
        ) ?? [];
    expect(workingRecapEvents).toHaveLength(1);

    // A new blocker surfaced while still working DOES wake watchers.
    const beforeBlockerRecapCount = frames().length;
    await orgDo.recordWorkstreamThread(
      alice.userId,
      "private-source",
      {
        status: "working",
        finishedAt: clock + 2_000,
        about: {
          title: "Private Source",
          branch: null,
          pullRequests: [],
          recap: {
            turnId: "turn-working-2",
            done: "Upload failed with 502.",
            next: null,
            blocked: "Upstream bridge returned HTTP 502.",
            needsUser: null,
          },
        },
      },
      "m_alice",
    );
    clock += 20_000;
    await orgDo.alarm();
    const blockerWakes = frames()
      .slice(beforeBlockerRecapCount)
      .filter(
        (f): f is Extract<CloudFrame, { type: "deliver" }> =>
          f.type === "deliver" && f.delivery.threadId === "watcher-1",
      );
    expect(blockerWakes).toHaveLength(1);
    const blockerWake = blockerWakes[0]!;
    const parsedWakeSeq = parseWatchDeliverySeq(blockerWake.delivery.id);
    expect(parsedWakeSeq).toEqual({
      workstreamId: ws1.id,
      maxSeq: expect.any(Number),
    });
    expect(parsedWakeSeq!.maxSeq).toBeGreaterThan(0);
    // Acknowledge delivery so MachineLink releases the thread for subsequent watch deliveries.
    machine.webSocketMessage(
      threadsSocket as unknown as WebSocket,
      encodeMachineFrame({
        type: "delivered",
        deliveryId: blockerWake.delivery.id,
        outcome: { type: "accepted", sequence: 1 },
      }),
    );
    await state.background();

    // Unlinking private-source wakes watcher-1.
    const beforeUnlinkCount = frames().length;
    await orgDo.unlinkWorkstreamThread(ws1.id, "private-source");
    clock += 20_000;
    await orgDo.alarm();
    const unlinkWakes = frames()
      .slice(beforeUnlinkCount)
      .filter((f) => f.type === "deliver" && f.delivery.threadId === "watcher-1");
    expect(unlinkWakes).toHaveLength(1);

    // 4. Multi-workstream thread gets ONE direct PR notice and superseded failures drop.
    const sharedPr = {
      url: "https://github.com/semistrict/d7/pull/777",
      repository: "semistrict/d7",
      number: 777,
      title: "Shared PR",
      state: "open" as const,
      isDraft: false,
      checks: "pending" as const,
      review: null,
    };
    for (const target of [ws1, ws2, wsArchived]) {
      await orgDo.linkWorkstreamThread(target.id, {
        threadId: "multi-ws-thread",
        environmentId: "env_alice",
        title: "Multi WS",
        ownerUserId: alice.userId,
        ownerDisplayName: alice.displayName,
      });
    }
    await orgDo.updateWorkstream(wsArchived.id, { status: "archived" });
    await orgDo.recordWorkstreamThread(
      alice.userId,
      "multi-ws-thread",
      {
        status: "idle",
        finishedAt: clock,
        about: { title: "Multi WS", branch: "feat/multi", pullRequests: [sharedPr] },
      },
      "m_alice",
    );
    clock += 20_000;
    await orgDo.alarm();

    // PR checks fail -> then quickly return to pending before debounce fires -> dropped.
    const beforeSuperseded = frames().length;
    clock += 1_000;
    await orgDo.recordWorkstreamThread(
      alice.userId,
      "multi-ws-thread",
      {
        status: "idle",
        finishedAt: clock - 20_000,
        about: {
          title: "Multi WS",
          branch: "feat/multi",
          pullRequests: [{ ...sharedPr, checks: "failing" }],
        },
      },
      "m_alice",
    );
    clock += 5_000;
    await orgDo.recordWorkstreamThread(
      alice.userId,
      "multi-ws-thread",
      {
        status: "idle",
        finishedAt: clock - 25_000,
        about: {
          title: "Multi WS",
          branch: "feat/multi",
          pullRequests: [{ ...sharedPr, checks: "pending" }],
        },
      },
      "m_alice",
    );
    clock += 20_000;
    await orgDo.alarm();
    expect(
      frames()
        .slice(beforeSuperseded)
        .filter((f) => f.type === "deliver" && f.delivery.threadId === "multi-ws-thread"),
    ).toHaveLength(0);

    // PR checks fail and stay failing -> only ONE direct PR delivery across ws1 + ws2 + archived.
    const beforeDedupe = frames().length;
    clock += 1_000;
    await orgDo.recordWorkstreamThread(
      alice.userId,
      "multi-ws-thread",
      {
        status: "idle",
        finishedAt: clock - 45_000,
        about: {
          title: "Multi WS",
          branch: "feat/multi",
          pullRequests: [{ ...sharedPr, checks: "failing" }],
        },
      },
      "m_alice",
    );
    clock += 20_000;
    await orgDo.alarm();
    expect(
      frames()
        .slice(beforeDedupe)
        .filter((f) => f.type === "deliver" && f.delivery.threadId === "multi-ws-thread"),
    ).toHaveLength(1);

    // 5. Merging workstreams deletes orphan event rows from the merged source.
    const merged = await orgDo.mergeWorkstreams(ws1.id, [ws2.id], {
      userId: alice.userId,
      userLogin: alice.githubLogin,
      canWrite: true,
      displayName: alice.displayName,
      avatarUrl: null,
    });
    expect(merged).not.toBeNull();
    const orphanEvents = db
      .prepare("SELECT COUNT(*) as c FROM org_workstream_events WHERE workstream_id = ?")
      .get(ws2.id) as { c: number };
    expect(orphanEvents.c).toBe(0);

    hostSocket.close();
    threadsSocket.close();
  });

  it("manages coordinator leases across machine disconnects, expires after 5m grace, fences stale owners, and points the next coordinator at the offline one's saved thread and unread events", async () => {
    const { orgDo, orgEnv, env, alice, bob, getScheduledAlarm } = await createTestOrgHarness();
    const state = createDurableObjectState();
    let machine!: InstanceType<typeof MachineDO>;
    const machineEnv = {
      ...env,
      ORG_DO: { getByName: () => orgDo },
      USER_PROFILE_DO: {
        getByName: () => ({
          machineList: async () => [{ id: "m_alice", linked_at: "2026-01-01T00:00:00Z" }],
          listCachedOrgs: async () => [{ orgId: "org_acme" }],
        }),
      },
      MACHINE_DO: { getByName: () => machine },
    } as unknown as typeof env;
    machine = new MachineDO(state, machineEnv);
    machine.enroll(alice.userId);
    Object.assign(orgEnv, {
      USER_PROFILE_DO: machineEnv.USER_PROFILE_DO,
      MACHINE_DO: machineEnv.MACHINE_DO,
    });

    const hostSocket = await upgradeSocket(() =>
      machine.fetch(new Request("https://host.internal/?id=env_alice&label=AliceMac")),
    );
    const threadsSocket = await upgradeSocket(() =>
      machine.fetch(new Request("https://threads.internal/?id=env_alice")),
    );
    machine.webSocketMessage(
      threadsSocket as unknown as WebSocket,
      encodeMachineFrame({ type: "hello", protocol: 3 }),
    );
    const frames = () => threadsSocket.sent.map((raw) => decodeCloudFrame(raw));
    const baseNow = 1_700_200_000_000;
    let clock = baseNow;
    using _clock = vi.spyOn(Date, "now").mockImplementation(() => clock);

    const ws = await orgDo.createWorkstream({
      title: "Leased Agent Stream",
      goal: "Verify seamless failover",
      createdByUserId: alice.userId,
      participantUserIds: [bob.userId],
    });

    // Alice starts the coordinator, in a thread the org can open like any other.
    await orgDo.updateThreadAccess({
      threadId: "coord-alice",
      environmentId: "env_alice",
      title: "Leased Agent Stream Coordinator",
      actingUserId: alice.userId,
      actingDisplayName: alice.displayName,
      actingCanWrite: true,
      accessMode: "org_collaborate",
    });
    const assigned = await orgDo.setWorkstreamCoordinator(
      ws.id,
      {
        threadId: "coord-alice",
        environmentId: "env_alice",
        title: "Leased Agent Stream Coordinator",
        ownerUserId: alice.userId,
        ownerDisplayName: alice.displayName,
        ownerAvatarUrl: null,
        ownerLogin: alice.githubLogin,
        machineId: "m_alice",
      },
      { userId: alice.userId, userLogin: alice.githubLogin, canWrite: true },
    );
    expect(assigned?.workstream.coordinator).toMatchObject({
      threadId: "coord-alice",
      leaseState: "active",
      leaseGeneration: 1,
    });

    const aliceThread = {
      projection: {
        thread: { title: "Leased Agent Stream Coordinator" },
        messages: [{ id: "m1", role: "assistant", text: "Started reviewing PR #42." }],
      },
      hasMoreHistory: true,
    };
    // Her machine uploads the thread, and reports it working with a prior recap.
    machine.save(
      "env_alice",
      "thread:coord-alice",
      "rev-1",
      new TextEncoder().encode(JSON.stringify(aliceThread)).buffer,
    );
    await orgDo.recordWorkstreamThread(
      alice.userId,
      "coord-alice",
      {
        status: "working",
        finishedAt: clock,
        about: {
          title: "Leased Agent Stream Coordinator",
          branch: null,
          pullRequests: [],
          recap: {
            turnId: "turn-1",
            done: "Triaged initial tasks.",
            next: "Watch PR #42.",
            blocked: null,
            needsUser: null,
          },
        },
      },
      "m_alice",
    );

    // Brief disconnect enters offline_grace for 5 minutes; reconnecting cancels expiry.
    await orgDo.handleMachineConnectivityChanged(alice.userId, "m_alice", false);
    const inGrace = (await orgDo.getWorkstream(ws.id))?.workstream.coordinator;
    expect(inGrace).toMatchObject({
      leaseState: "offline_grace",
      offlineSince: baseNow,
      leaseExpiresAt: baseNow + 5 * 60 * 1000,
    });
    expect(getScheduledAlarm()).toBeLessThanOrEqual(baseNow + 5 * 60 * 1000);

    clock += 60_000;
    await orgDo.handleMachineConnectivityChanged(alice.userId, "m_alice", true);
    expect((await orgDo.getWorkstream(ws.id))?.workstream.coordinator).toMatchObject({
      leaseState: "active",
      offlineSince: null,
      leaseExpiresAt: null,
    });

    // Now Alice's machine goes away for >5 minutes while two new events arrive unread.
    hostSocket.close();
    threadsSocket.close();
    await orgDo.handleMachineConnectivityChanged(alice.userId, "m_alice", false);
    const offlineAt = clock;

    clock += 30_000;
    await orgDo.addWorkstreamItem(ws.id, {
      kind: "task",
      title: "Fix offline regression",
      author: { userId: bob.userId, displayName: bob.displayName, avatarUrl: null },
    });
    await orgDo.addWorkstreamItem(ws.id, {
      kind: "check",
      title: "Staging smoke test",
      status: "failing",
      author: { userId: bob.userId, displayName: bob.displayName, avatarUrl: null },
    });

    // Advance past 5m offline grace and fire alarm -> lease releases and old coordinator is fenced.
    clock = offlineAt + 5 * 60 * 1000 + 1;
    await orgDo.alarm();

    const released = (await orgDo.getWorkstream(ws.id))?.workstream.coordinator;
    expect(released).toMatchObject({
      threadId: null,
      leaseState: "released",
      leaseGeneration: 2,
      previousOwnerDisplayName: alice.displayName,
    });
    expect(released?.unreadEventCount).toBeGreaterThanOrEqual(2);

    // Bob takes over on his machine and is told where the previous thread is, its recap, and the unread events.
    const takeover = await orgDo.setWorkstreamCoordinator(
      ws.id,
      {
        threadId: "coord-bob",
        environmentId: "env_bob",
        title: "Leased Agent Stream Coordinator",
        ownerUserId: bob.userId,
        ownerDisplayName: bob.displayName,
        ownerAvatarUrl: null,
        ownerLogin: bob.githubLogin,
        machineId: "m_bob",
      },
      { userId: bob.userId, userLogin: bob.githubLogin, canWrite: true },
    );
    expect(takeover?.workstream.coordinator).toMatchObject({
      threadId: "coord-bob",
      leaseState: "active",
      leaseGeneration: 3,
    });
    expect(takeover?.handoff).toMatchObject({
      previousThreadId: "coord-alice",
      previousEnvironmentId: "env_alice",
      previousOwnerDisplayName: alice.displayName,
      disconnectedMidTurn: true,
      recap: { done: "Triaged initial tasks.", next: "Watch PR #42." },
    });
    // Her machine is still offline, and Bob's agent can read the thread from Dockyard 7's copy.
    const saved = await handleDockyardMultiplayerRoutes(
      new Request(
        "https://acme.d7.example/api/dockyard/threads/coord-alice/fork-source?environmentId=env_alice",
      ),
      machineEnv,
      bob,
    );
    expect(await saved?.json()).toMatchObject({ snapshot: aliceThread });
    const unreadTypes = takeover?.handoff?.unreadEvents.map((e) => e.type) ?? [];
    expect(unreadTypes).toContain("task.created");
    expect(unreadTypes).toContain("check.created");
    expect(
      frames().some((f) => f.type === "retire-coordinator" && f.threadId === "coord-alice"),
    ).toBe(false);
  });

  it("keeps an overview of each linked thread for people who can open it, on the page that asks", async () => {
    const { orgDo, env, alice, bob, carol, connectLiveSocket } = await createTestOrgHarness();
    const workstream = await orgDo.createWorkstream({
      title: "Login",
      createdByUserId: alice.userId,
    });
    await orgDo.linkWorkstreamThread(workstream.id, {
      threadId: "ui",
      title: "UI",
      ownerUserId: alice.userId,
      ownerDisplayName: alice.displayName,
    });
    const viewer = { userId: alice.userId, canWrite: true, withOverviews: true };
    const overview = async () =>
      (await orgDo.getWorkstream(workstream.id, viewer))?.threads[0]?.report?.overview;
    const facts = {
      state: "question" as const,
      since: 5,
      request: { text: "Which port?", options: ["4000"] },
      waitingOn: [],
      limit: null,
      error: null,
      todo: null,
      lastMessage: { text: "I found two servers.", at: 4 },
      asked: null,
      changes: null,
      model: "opus",
      subagents: 0,
    };
    // Without news there is no status to go by, and only the owner's machine can tell.
    await orgDo.recordWorkstreamThreadFacts(alice.userId, [{ threadId: "ui", facts }]);
    expect(await overview()).toBeUndefined();
    await orgDo.recordWorkstreamThread(alice.userId, "ui", {
      status: "needs-user",
      finishedAt: null,
    });
    await orgDo.recordWorkstreamThreadFacts(bob.userId, [{ threadId: "ui", facts }]);
    expect(await overview()).toMatchObject({ state: "needs-user", headline: null });

    const aliceSocket = await connectLiveSocket({ ...alice, login: "alice" });
    const carolSocket = await connectLiveSocket({ ...carol, login: "carol" });
    const updates = () =>
      aliceSocket.sent.filter((event: any) => event.type === "workstream.thread.updated");
    const revision = async () =>
      (await orgDo.getWorkstream(workstream.id, viewer))!.workstream.syncRevision;
    const before = await revision();
    await orgDo.recordWorkstreamThreadFacts(alice.userId, [{ threadId: "ui", facts }]);
    await orgDo.recordWorkstreamThreadFacts(alice.userId, [{ threadId: "ui", facts }]);
    expect(await overview()).toMatchObject({ state: "question", headline: "Which port?" });
    expect(await revision()).toBeGreaterThan(before!);
    expect(updates()).toHaveLength(1);
    expect(updates()[0]).toMatchObject({
      thread: { report: { overview: { lastMessage: { text: "I found two servers." } } } },
    });
    expect(JSON.stringify(carolSocket.sent)).not.toContain("two servers");

    // An agent's request may name no thread, which leaves only the page's own wish to go by.
    const read = async (path: string, init?: RequestInit) => {
      const url = `https://acme.d7.example/api/dockyard/workstreams${path}`;
      const response = await handleDockyardRoutes(new Request(url, init), env, alice);
      return await response!.text();
    };
    const link = { method: "POST", body: JSON.stringify({ threadId: "ui" }) };
    expect(await read(`/${workstream.id}?overviews=1`)).toContain("two servers");
    expect(await read(`?include=details&id=${workstream.id}&overviews=1`)).toContain("two servers");
    expect(await read(`/${workstream.id}/threads?overviews=1`, link)).toContain("two servers");
    for (const [path, init] of [
      [`/${workstream.id}?acknowledgeObserved=1`],
      [`?include=details&id=${workstream.id}`],
      ["?include=threads&overviews=1"],
      [`/${workstream.id}/threads`, link],
    ] as const) {
      const body = await read(path, init);
      expect(body).toContain('"needs-user"');
      expect(body).not.toContain("two servers");
    }

    // The answer is reported before the machine's next upload.
    await orgDo.recordWorkstreamThread(alice.userId, "ui", { status: "working", finishedAt: null });
    expect(await overview()).toMatchObject({ state: "working", request: null, model: "opus" });
  });

  it("points the next coordinator at the previous thread only if it can still open it", async () => {
    const { orgDo, alice, bob } = await createTestOrgHarness();
    const startCoordinator = async (wsId: string, threadId: string, by: typeof alice) =>
      orgDo.setWorkstreamCoordinator(
        wsId,
        {
          threadId,
          environmentId: `env_${threadId}`,
          ownerUserId: by.userId,
          ownerDisplayName: by.displayName,
          ownerAvatarUrl: null,
          ownerLogin: by.githubLogin,
          machineId: null,
        },
        { userId: by.userId, userLogin: by.githubLogin, canWrite: true },
      );

    // Bob can open Alice's private thread only while it coordinates a workstream he is in.
    const shared = await orgDo.createWorkstream({
      title: "Shared",
      goal: "Ship it.",
      createdByUserId: alice.userId,
      participantUserIds: [bob.userId],
    });
    await orgDo.updateThreadAccess({
      threadId: "private-1",
      environmentId: "env_private-1",
      actingUserId: alice.userId,
      actingDisplayName: alice.displayName,
      actingCanWrite: true,
      accessMode: "private",
    });
    await startCoordinator(shared.id, "private-1", alice);
    const bobsRole = async () =>
      (await orgDo.getThreadAccess("private-1", bob.userId, true, bob.githubLogin))?.myRole;
    expect(await bobsRole()).toBe("collaborate");
    const takeover = await startCoordinator(shared.id, "bob-1", bob);
    expect(await bobsRole()).toBe("none");
    expect(takeover?.handoff).toMatchObject({
      previousThreadId: "private-1",
      previousEnvironmentId: null,
    });

    // A coordinator an older version released names its environment only in its workstream link.
    const own = await orgDo.createWorkstream({
      title: "Own",
      goal: "Ship it.",
      createdByUserId: alice.userId,
    });
    await startCoordinator(own.id, "alice-1", alice);
    const released = {
      avatarSeed: "seed",
      leaseState: "released",
      leaseGeneration: 2,
      previousThreadId: "alice-1",
      previousMachineId: "m_alice",
      previousOwnerUserId: alice.userId,
      previousOwnerDisplayName: alice.displayName,
    };
    await orgDo["workstreams"].write((store) =>
      store.patch("workstreams", own.id, { coordinator_json: JSON.stringify(released) }),
    );
    expect((await startCoordinator(own.id, "alice-2", alice))?.handoff).toMatchObject({
      previousThreadId: "alice-1",
      previousEnvironmentId: "env_alice-1",
    });
  });

  it("shows what machines report of linked threads only to people who can open them, and merges workstreams", async () => {
    const { orgDo, env, alice, bob, carol, connectLiveSocket } = await createTestOrgHarness();
    const request = (path: string, viewer: typeof alice, body?: unknown) =>
      handleDockyardRoutes(
        new Request(
          `https://acme.d7.example/api/dockyard/${path}`,
          body === undefined ? {} : { method: "POST", body: JSON.stringify(body) },
        ),
        env,
        viewer,
      ).then(async (res) => ({ status: res!.status, body: (await res!.json()) as any }));
    const target = await orgDo.createWorkstream({
      title: "Login",
      goal: "Ship the new login.",
      createdByUserId: alice.userId,
    });
    const source = await orgDo.createWorkstream({
      title: "Sign-in",
      goal: "Replace the old sign-in page.",
      createdByUserId: alice.userId,
      participantUserIds: [bob.userId],
    });
    await request(`workstreams/${target.id}/threads`, alice, {
      threadId: "ui",
      title: "Old",
      accessMode: "private",
    });
    await request(`workstreams/${source.id}/threads`, alice, { threadId: "ui" });
    await request(`workstreams/${source.id}/threads`, alice, {
      threadId: "api",
      title: "API",
      accessMode: "private",
    });
    await request(`workstreams/${source.id}/items`, alice, { kind: "task", title: "Add tests" });

    const carolSocket = await connectLiveSocket({ ...carol, login: "carol" });
    const news = {
      status: "idle" as const,
      finishedAt: 1,
      about: {
        title: "Login page",
        branch: "login",
        pullRequests: [
          {
            url: "https://forge.example/acme/web/pulls/7",
            repository: "acme/web",
            number: 7,
            title: "New login page",
            state: "open" as const,
            isDraft: false,
            checks: "failing" as const,
            review: null,
          },
        ],
        recap: { turnId: "r", done: "Built the page.", next: null, blocked: null, needsUser: null },
      },
    };
    await orgDo.recordWorkstreamThread(bob.userId, "ui", { ...news, status: "failed" });
    await orgDo.recordWorkstreamThread(alice.userId, "ui", news);
    // A machine that says less, as an older T3 Code does, takes nothing away.
    await orgDo.recordWorkstreamThread(alice.userId, "ui", { status: "working", finishedAt: null });
    const seen = await request(`workstreams/${target.id}`, alice);
    expect(seen.body.threads[0]).toMatchObject({
      title: "Login page",
      branch: "login",
      report: {
        status: "working",
        finishedAt: 1,
        pullRequests: news.about.pullRequests,
        recap: news.about.recap,
      },
    });
    const hidden = JSON.stringify([
      (await request(`workstreams/${target.id}`, carol)).body,
      carolSocket.sent,
    ]);
    expect(hidden).not.toContain("Login page");
    expect(hidden).not.toContain("New login page");
    expect(hidden).not.toContain("Built the page.");

    const context = await request("threads/api/workstream-context", bob);
    expect(context.body.workstreams[0]).toMatchObject({
      threads: [{ threadId: "ui", title: "Login page", branch: "login", status: "working" }],
      openTasks: [{ title: "Add tests", status: "todo", claimedBy: null }],
    });

    const mergeAs = (viewer: typeof alice) =>
      request(`workstreams/${target.id}/merge`, viewer, { workstreamIds: [source.id] });
    expect((await mergeAs(carol)).status).toBe(403);
    expect((await request(`workstreams/${source.id}`, alice)).status).toBe(200);
    const merged = await mergeAs(alice);
    expect(merged.status).toBe(200);
    expect(merged.body.workstream).toMatchObject({
      goal: "Ship the new login.",
      participantUserIds: [alice.userId, bob.userId],
      threadCount: 2,
    });
    expect(
      merged.body.threads.map(({ threadId }: { threadId: string }) => threadId).sort(),
    ).toEqual(["api", "ui"]);
    expect(merged.body.items).toMatchObject([
      { kind: "task", title: "Add tests" },
      { kind: "note", title: 'Goal of "Sign-in"', body: "Replace the old sign-in page." },
    ]);
    expect((await request(`workstreams/${source.id}`, alice)).status).toBe(404);
    expect(carolSocket.sent).toContainEqual({
      type: "workstream.deleted",
      workstreamId: source.id,
      mergedInto: target.id,
    });
    expect((await request(`workstreams/${target.id}`, bob)).body.threads).toHaveLength(2);
  });

  it("handles thread access requests, live WS events, approval unlocking, decline, and owner checks", async () => {
    const { orgDo, env, alice, bob, carol, connectLiveSocket } = await createTestOrgHarness();

    const aliceSocket = await connectLiveSocket({
      userId: alice.userId,
      login: alice.githubLogin,
      displayName: alice.displayName,
    });
    const bobSocket = await connectLiveSocket({
      userId: bob.userId,
      login: bob.githubLogin,
      displayName: bob.displayName,
    });

    // Unknown thread -> 404
    const missingRes = await handleDockyardRoutes(
      new Request("https://acme.d7.example/api/dockyard/threads/thr_unknown/access-request", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      }),
      env,
      bob,
    );
    expect(missingRes?.status).toBe(404);

    // Create a private thread owned by Alice
    await orgDo.updateThreadAccess({
      threadId: "thr_locked",
      environmentId: "env_alice",
      title: "Locked Migration",
      actingUserId: alice.userId,
      actingDisplayName: alice.displayName,
      actingAvatarUrl: alice.avatarUrl,
      actingCanWrite: true,
      accessMode: "private",
    });

    // Owner requesting own thread -> 400
    const selfReqRes = await handleDockyardRoutes(
      new Request("https://acme.d7.example/api/dockyard/threads/thr_locked/access-request", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ requestedRole: "collaborate" }),
      }),
      env,
      alice,
    );
    expect(selfReqRes?.status).toBe(400);

    // Bob requests view access first, then upserts to collaborate
    const firstReqRes = await handleDockyardRoutes(
      new Request("https://acme.d7.example/api/dockyard/threads/thr_locked/access-request", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ requestedRole: "view" }),
      }),
      env,
      bob,
    );
    expect(firstReqRes?.status).toBe(200);
    const { request: firstReq } = (await firstReqRes!.json()) as {
      request: OrgThreadAccessRequest;
    };
    expect(firstReq).toMatchObject({
      threadId: "thr_locked",
      threadTitle: "Locked Migration",
      ownerUserId: alice.userId,
      requesterUserId: bob.userId,
      requestedRole: "view",
      status: "pending",
      resolvedAt: null,
    });

    const upsertReqRes = await handleDockyardRoutes(
      new Request("https://acme.d7.example/api/dockyard/threads/thr_locked/access-request", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ requestedRole: "collaborate" }),
      }),
      env,
      bob,
    );
    expect(upsertReqRes?.status).toBe(200);
    const { request: upsertedReq } = (await upsertReqRes!.json()) as {
      request: OrgThreadAccessRequest;
    };
    expect(upsertedReq.id).toBe(firstReq.id);
    expect(upsertedReq.requestedRole).toBe("collaborate");
    expect(upsertedReq.status).toBe("pending");

    // Both Alice and Bob received live accessRequest.updated events
    expect(aliceSocket.sent.filter((e) => e.type === "accessRequest.updated")).toHaveLength(2);
    expect(bobSocket.sent.filter((e) => e.type === "accessRequest.updated")).toHaveLength(2);

    // GET /api/dockyard/access-requests returns pending request for both owner and requester
    const aliceListRes = await handleDockyardRoutes(
      new Request("https://acme.d7.example/api/dockyard/access-requests"),
      env,
      alice,
    );
    expect(aliceListRes?.status).toBe(200);
    const aliceList = (await aliceListRes!.json()) as {
      requests: ReadonlyArray<OrgThreadAccessRequest>;
    };
    expect(aliceList.requests).toHaveLength(1);
    expect(aliceList.requests[0]?.id).toBe(firstReq.id);

    // Fresh WS snapshot includes accessRequests
    const aliceSocket2 = await connectLiveSocket({
      userId: alice.userId,
      login: alice.githubLogin,
      displayName: alice.displayName,
    });
    expect(aliceSocket2.sent[0]).toMatchObject({
      type: "snapshot",
      accessRequests: [expect.objectContaining({ id: firstReq.id, status: "pending" })],
    });

    // Non-owner trying to respond -> 403
    const forbiddenRespond = await handleDockyardRoutes(
      new Request(`https://acme.d7.example/api/dockyard/access-requests/${firstReq.id}/respond`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ decision: "approve" }),
      }),
      env,
      carol,
    );
    expect(forbiddenRespond?.status).toBe(403);

    // Missing request -> 404
    const missingRespond = await handleDockyardRoutes(
      new Request("https://acme.d7.example/api/dockyard/access-requests/acr_missing/respond", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ decision: "approve" }),
      }),
      env,
      alice,
    );
    expect(missingRespond?.status).toBe(404);

    // Owner approves Bob's request: keeps thread private, adds Bob, pushes threadAccess.updated + accessRequest.updated
    const approveRes = await handleDockyardRoutes(
      new Request(`https://acme.d7.example/api/dockyard/access-requests/${firstReq.id}/respond`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ decision: "approve" }),
      }),
      env,
      alice,
    );
    expect(approveRes?.status).toBe(200);
    const approvedBody = (await approveRes!.json()) as {
      request: OrgThreadAccessRequest;
      access?: ThreadAccessSummary;
    };
    expect(approvedBody.request.status).toBe("approved");
    expect(approvedBody.request.resolvedAt).not.toBeNull();
    expect(approvedBody.access?.accessMode).toBe("private");
    expect(approvedBody.access?.collaboratorUserIds).toEqual([bob.userId]);

    const bobUnlockEvent = bobSocket.sent.findLast((e) => e.type === "threadAccess.updated");
    expect(bobUnlockEvent).toMatchObject({
      type: "threadAccess.updated",
      access: {
        threadId: "thr_locked",
        accessMode: "private",
        myRole: "collaborate",
      },
    });
    const bobResolvedReqEvent = bobSocket.sent.findLast((e) => e.type === "accessRequest.updated");
    expect(bobResolvedReqEvent).toMatchObject({
      type: "accessRequest.updated",
      request: { id: firstReq.id, status: "approved" },
    });

    // Requesting access on an unshared workstream-linked thread resolves owner from org_workstream_threads, and decline does not grant access
    const ws = await orgDo.createWorkstream({
      title: "Private Stream",
      createdByUserId: alice.userId,
    });
    await orgDo.linkWorkstreamThread(ws.id, {
      threadId: "thr_ws_only",
      environmentId: "env_alice",
      title: "Unshared Workstream Thread",
      ownerUserId: alice.userId,
      ownerDisplayName: alice.displayName,
    });

    const carolReqRes = await handleDockyardRoutes(
      new Request("https://acme.d7.example/api/dockyard/threads/thr_ws_only/access-request", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      }),
      env,
      carol,
    );
    expect(carolReqRes?.status).toBe(200);
    const { request: carolReq } = (await carolReqRes!.json()) as {
      request: OrgThreadAccessRequest;
    };
    expect(carolReq.ownerUserId).toBe(alice.userId);
    expect(carolReq.threadTitle).toBe("Unshared Workstream Thread");
    expect(carolReq.requestedRole).toBe("collaborate");

    const declineRes = await handleDockyardRoutes(
      new Request(`https://acme.d7.example/api/dockyard/access-requests/${carolReq.id}/respond`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ decision: "decline" }),
      }),
      env,
      alice,
    );
    expect(declineRes?.status).toBe(200);
    const declinedBody = (await declineRes!.json()) as {
      request: OrgThreadAccessRequest;
      access?: ThreadAccessSummary;
    };
    expect(declinedBody.request.status).toBe("declined");
    expect(declinedBody.access).toBeUndefined();
    expect(
      await orgDo.getThreadAccess("thr_ws_only", carol.userId, true, carol.githubLogin),
    ).toBeNull();
  });

  it("marks unread mentions read by target threadId or workstreamId and pushes exact mentionIds", async () => {
    const { orgDo, env, alice, bob, connectLiveSocket } = await createTestOrgHarness();
    const bobSocket = await connectLiveSocket({
      userId: bob.userId,
      login: bob.githubLogin,
      displayName: bob.displayName,
    });

    await orgDo.updateThreadAccess({
      threadId: "thr_a",
      actingUserId: alice.userId,
      actingDisplayName: alice.displayName,
      actingCanWrite: true,
      accessMode: "org_collaborate",
    });
    await orgDo.updateThreadAccess({
      threadId: "thr_b",
      actingUserId: alice.userId,
      actingDisplayName: alice.displayName,
      actingCanWrite: true,
      accessMode: "org_collaborate",
    });
    const wsA = await orgDo.createWorkstream({
      title: "Stream A",
      createdByUserId: alice.userId,
    });
    const wsB = await orgDo.createWorkstream({
      title: "Stream B",
      createdByUserId: alice.userId,
    });

    const mThrA1 = await orgDo.recordMentions({
      actorUserId: alice.userId,
      actorDisplayName: alice.displayName,
      actorAvatarUrl: alice.avatarUrl,
      actorLogin: alice.githubLogin,
      actorCanWrite: true,
      targetKind: "thread",
      threadId: "thr_a",
      text: "First ping @bob",
    });
    const mThrA2 = await orgDo.recordMentions({
      actorUserId: alice.userId,
      actorDisplayName: alice.displayName,
      actorAvatarUrl: alice.avatarUrl,
      actorLogin: alice.githubLogin,
      actorCanWrite: true,
      targetKind: "thread",
      threadId: "thr_a",
      text: "Second ping @bob",
    });
    await orgDo.recordMentions({
      actorUserId: alice.userId,
      actorDisplayName: alice.displayName,
      actorAvatarUrl: alice.avatarUrl,
      actorLogin: alice.githubLogin,
      actorCanWrite: true,
      targetKind: "thread",
      threadId: "thr_b",
      text: "Other thread @bob",
    });
    const mWsA = await orgDo.recordMentions({
      actorUserId: alice.userId,
      actorDisplayName: alice.displayName,
      actorAvatarUrl: alice.avatarUrl,
      actorLogin: alice.githubLogin,
      actorCanWrite: true,
      targetKind: "workstream",
      workstreamId: wsA.id,
      text: "Stream A ping @bob",
    });
    await orgDo.recordMentions({
      actorUserId: alice.userId,
      actorDisplayName: alice.displayName,
      actorAvatarUrl: alice.avatarUrl,
      actorLogin: alice.githubLogin,
      actorCanWrite: true,
      targetKind: "workstream",
      workstreamId: wsB.id,
      text: "Stream B ping @bob",
    });

    // Mark thr_a mentions read (2 of 5 -> 3 unread remaining)
    const readThreadRes = await handleDockyardRoutes(
      new Request("https://acme.d7.example/api/dockyard/mentions/read", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ threadId: "thr_a" }),
      }),
      env,
      bob,
    );
    expect(readThreadRes?.status).toBe(200);
    expect(await readThreadRes!.json()).toEqual({ ok: true, unreadCount: 3 });

    const threadReadEvent = bobSocket.sent.findLast((e) => e.type === "mentions.read");
    expect(threadReadEvent?.type).toBe("mentions.read");
    if (threadReadEvent?.type === "mentions.read") {
      expect(threadReadEvent.all).toBe(false);
      expect(threadReadEvent.unreadCount).toBe(3);
      expect(new Set(threadReadEvent.mentionIds)).toEqual(
        new Set([mThrA1.notified[0]!.id, mThrA2.notified[0]!.id]),
      );
    }

    // Mark wsA mentions read (1 of 3 -> 2 unread remaining)
    const readWsRes = await handleDockyardRoutes(
      new Request("https://acme.d7.example/api/dockyard/mentions/read", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workstreamId: wsA.id }),
      }),
      env,
      bob,
    );
    expect(readWsRes?.status).toBe(200);
    expect(await readWsRes!.json()).toEqual({ ok: true, unreadCount: 2 });

    const wsReadEvent = bobSocket.sent.findLast((e) => e.type === "mentions.read");
    expect(wsReadEvent).toEqual({
      type: "mentions.read",
      mentionIds: [mWsA.notified[0]!.id],
      all: false,
      unreadCount: 2,
    });
  });
});

function createTestMachineHarness() {
  const ctx = createDurableObjectState();
  const machineDo = new MachineDO(ctx, {} as AppEnv);
  machineDo.enroll("gt:alice");

  const runUpgradeFetch = (request: Request) => upgradeSocket(() => machineDo.fetch(request));

  const connectHost = (environmentId = "env_alice", label = "Alice Laptop") =>
    runUpgradeFetch(
      new Request(
        `https://host.internal/?id=${encodeURIComponent(environmentId)}&label=${encodeURIComponent(label)}`,
        { headers: { Upgrade: "websocket" } },
      ),
    );

  const connectCollab = (input: {
    readonly threadId: string;
    readonly userId: string;
    readonly role: "owner" | "collaborate" | "view";
    readonly ownerUserId?: string;
    readonly ownerDisplayName?: string;
  }) =>
    runUpgradeFetch(
      new Request("https://collab.internal/ws", {
        headers: {
          Upgrade: "websocket",
          "X-D7-Thread-Id": input.threadId,
          "X-D7-Owner-User-Id": input.ownerUserId ?? "gt:alice",
          "X-D7-Owner-Display-Name": encodeURIComponent(input.ownerDisplayName ?? "Alice Chen"),
          "X-D7-Role": input.role,
          "X-D7-User-Id": input.userId,
          "X-D7-Org-Id": "gt_org_acme",
        },
      }),
    );

  const connectRelay = () =>
    runUpgradeFetch(
      new Request("https://m-test.d7.example/ws?wsTicket=t&dpop=d", {
        headers: { Upgrade: "websocket" },
      }),
    );

  return {
    machineDo,
    ctx,
    connectHost,
    connectCollab,
    connectRelay,
  };
}

describe("Wave G: MachineDO host disconnect, OrgDO linkedWorkstreams, and machine limit JSON", () => {
  it("pushes live:false meta to collab sockets on host webSocketClose even while closing host still reports readyState === 1", async () => {
    const { machineDo, ctx, connectHost, connectCollab, connectRelay } = createTestMachineHarness();

    const hostWs = await connectHost("env_alice", "Alice MacBook");
    const collabWs = await connectCollab({
      threadId: "thr_1",
      userId: "gt:bob",
      role: "collaborate",
      ownerUserId: "gt:alice",
      ownerDisplayName: "Alice Chen",
    });
    const relayWs = await connectRelay();

    // Simulate an already-hibernated legacy collab socket without ownerUserId/ownerDisplayName
    const legacyCollabWs = createFakeSocket();
    ctx.addSocket(legacyCollabWs, ["collab", "legacy_1", "collab-thread:thr_legacy"]);
    legacyCollabWs.serializeAttachment({
      kind: "collab",
      id: "legacy_1",
      threadId: "thr_legacy",
      userId: "gt:carol",
      orgId: "gt_org_acme",
      role: "view",
    });

    expect(JSON.parse(collabWs.sent[0]!)).toEqual({
      type: "meta",
      live: true,
      threadId: "thr_1",
      environmentId: "env_alice",
      machineLabel: "Alice MacBook",
      ownerUserId: "gt:alice",
      ownerDisplayName: "Alice Chen",
      role: "collaborate",
    });

    const pendingCredential = machineDo.issueCredential("gt:alice", "thumb_1");

    // In Workers/Miniflare Hibernation API, closing host socket can still report readyState === 1 inside webSocketClose
    expect(hostWs.readyState).toBe(1);
    machineDo.webSocketClose(hostWs as unknown as WebSocket);

    expect(collabWs.closed).toBeNull();
    expect(JSON.parse(collabWs.sent.at(-1)!)).toEqual({
      type: "meta",
      live: false,
      threadId: "thr_1",
      environmentId: "env_alice",
      machineLabel: "Alice MacBook",
      ownerUserId: "gt:alice",
      ownerDisplayName: "Alice Chen",
      role: "collaborate",
    });

    expect(legacyCollabWs.closed).toBeNull();
    expect(JSON.parse(legacyCollabWs.sent.at(-1)!)).toEqual({
      type: "meta",
      live: false,
      threadId: "thr_legacy",
      environmentId: "env_alice",
      machineLabel: "Alice MacBook",
      ownerUserId: "gt:alice",
      ownerDisplayName: "gt:alice",
      role: "view",
    });

    expect(relayWs.closed).toEqual({ code: 4001, reason: "Machine offline" });
    expect(await pendingCredential).toEqual({ status: 503 });

    // When host reconnects, open offline collab sockets are closed with 4001 so clients reconnect live
    ctx.removeSocket(hostWs);
    ctx.removeSocket(relayWs);
    const reconnectedHost = await connectHost("env_alice", "Alice MacBook");
    expect(collabWs.closed).toEqual({ code: 4001, reason: "Host reconnecting" });
    expect(legacyCollabWs.closed).toEqual({ code: 4001, reason: "Host reconnecting" });
    expect(reconnectedHost.readyState).toBe(1);
  });

  it("handles host and client webSocketError identically and ignores stale host close after reconnect", async () => {
    const { machineDo, ctx, connectHost, connectCollab, connectRelay } = createTestMachineHarness();

    const hostWs = await connectHost("env_alice", "Alice MacBook");
    const collabWs = await connectCollab({
      threadId: "thr_err",
      userId: "gt:bob",
      role: "view",
    });
    const relayWs = await connectRelay();
    const pendingCredential = machineDo.issueCredential("gt:alice", "thumb_err");

    // Host errors while readyState is still 1
    expect(hostWs.readyState).toBe(1);
    machineDo.webSocketError(hostWs as unknown as WebSocket);

    expect(collabWs.closed).toBeNull();
    expect(JSON.parse(collabWs.sent.at(-1)!)).toMatchObject({
      type: "meta",
      live: false,
      threadId: "thr_err",
      ownerUserId: "gt:alice",
      ownerDisplayName: "Alice Chen",
      role: "view",
    });
    expect(relayWs.closed).toEqual({ code: 4001, reason: "Machine offline" });
    expect(await pendingCredential).toEqual({ status: 503 });

    // Reconnect a new host while old host socket hasn't been removed yet; stale close must NOT affect new clients
    ctx.removeSocket(collabWs);
    ctx.removeSocket(relayWs);
    const newHostWs = await connectHost("env_alice", "Alice MacBook");
    const newCollabWs = await connectCollab({
      threadId: "thr_fresh",
      userId: "gt:bob",
      role: "collaborate",
    });
    const sentCountBeforeStaleClose = newCollabWs.sent.length;
    machineDo.webSocketClose(hostWs as unknown as WebSocket);
    expect(newCollabWs.sent).toHaveLength(sentCountBeforeStaleClose);
    expect(newCollabWs.closed).toBeNull();

    // Collab error notifies active host with collab-close
    machineDo.webSocketError(newCollabWs as unknown as WebSocket);
    const lastHostFrame = JSON.parse(newHostWs.sent.at(-1)!) as [string, string];
    expect(lastHostFrame[0]).toBe("collab-close");
  });

  it("populates ThreadAccessSummary.linkedWorkstreams and live-broadcasts on link, rename, unlink, and delete", async () => {
    const { db, orgDo, env, alice, bob, carol, connectLiveSocket } = await createTestOrgHarness();

    const wsAlpha = await orgDo.createWorkstream({
      title: "Alpha Launch",
      createdByUserId: alice.userId,
    });
    const wsBeta = await orgDo.createWorkstream({
      title: "Beta Polish",
      createdByUserId: alice.userId,
    });
    const wsArchived = await orgDo.createWorkstream({
      title: "Archived Stream",
      status: "archived",
      createdByUserId: alice.userId,
    });

    await orgDo.updateThreadAccess({
      threadId: "thr_shared",
      environmentId: "env_alice",
      title: "Shared Thread",
      actingUserId: alice.userId,
      actingDisplayName: alice.displayName,
      actingAvatarUrl: alice.avatarUrl,
      actingCanWrite: true,
      accessMode: "org_view",
    });
    await orgDo.updateThreadAccess({
      threadId: "thr_private",
      environmentId: "env_alice",
      title: "Private Thread",
      actingUserId: alice.userId,
      actingDisplayName: alice.displayName,
      actingAvatarUrl: alice.avatarUrl,
      actingCanWrite: true,
      accessMode: "private",
    });

    const aliceSocket = await connectLiveSocket({
      userId: alice.userId,
      login: alice.githubLogin,
      displayName: alice.displayName,
    });
    const bobSocket = await connectLiveSocket({
      userId: bob.userId,
      login: bob.githubLogin,
      displayName: bob.displayName,
    });
    const carolSocket = await connectLiveSocket({
      userId: carol.userId,
      login: carol.githubLogin,
      displayName: carol.displayName,
    });

    // Link archived first, then alpha, then beta (and ensure deterministic updated_at ordering)
    await orgDo.linkWorkstreamThread(wsArchived.id, {
      threadId: "thr_shared",
      ownerUserId: alice.userId,
      ownerDisplayName: alice.displayName,
    });
    await orgDo.linkWorkstreamThread(wsAlpha.id, {
      threadId: "thr_shared",
      ownerUserId: alice.userId,
      ownerDisplayName: alice.displayName,
    });
    db.prepare(
      "UPDATE workstreams SET __doc__ = json_set(__doc__, '$.updated_at', 1000) WHERE id = ?",
    ).run(wsAlpha.id);
    db.prepare(
      "UPDATE workstreams SET __doc__ = json_set(__doc__, '$.updated_at', 9999) WHERE id = ?",
    ).run(wsArchived.id);
    await orgDo.linkWorkstreamThread(wsBeta.id, {
      threadId: "thr_shared",
      ownerUserId: alice.userId,
      ownerDisplayName: alice.displayName,
    });
    db.prepare(
      "UPDATE workstreams SET __doc__ = json_set(__doc__, '$.updated_at', 2000) WHERE id = ?",
    ).run(wsBeta.id);

    // Non-archived ordered by updated_at DESC first, then archived after
    const accessForBob = await orgDo.getThreadAccess(
      "thr_shared",
      bob.userId,
      true,
      bob.githubLogin,
    );
    expect(accessForBob?.linkedWorkstreams).toEqual([
      { id: wsBeta.id, title: "Beta Polish" },
      { id: wsAlpha.id, title: "Alpha Launch" },
      { id: wsArchived.id, title: "Archived Stream" },
    ]);

    // listThreadAccessForViewer populates linkedWorkstreams via batch query
    const listedForBob = await orgDo.listThreadAccessForViewer(bob.userId, true, bob.githubLogin);
    expect(listedForBob.find((t) => t.threadId === "thr_shared")?.linkedWorkstreams).toEqual([
      { id: wsBeta.id, title: "Beta Polish" },
      { id: wsAlpha.id, title: "Alpha Launch" },
      { id: wsArchived.id, title: "Archived Stream" },
    ]);

    // Fresh WS snapshot includes linkedWorkstreams and viewer-visible workstreamThreadIds
    const bobSocket2 = await connectLiveSocket({
      userId: bob.userId,
      login: bob.githubLogin,
      displayName: bob.displayName,
    });
    const snapshot = bobSocket2.sent[0];
    expect(snapshot?.type).toBe("snapshot");
    if (snapshot?.type === "snapshot") {
      expect(
        snapshot.threadAccess.find((t) => t.threadId === "thr_shared")?.linkedWorkstreams,
      ).toEqual([
        { id: wsBeta.id, title: "Beta Polish" },
        { id: wsAlpha.id, title: "Alpha Launch" },
        { id: wsArchived.id, title: "Archived Stream" },
      ]);
      expect(snapshot.workstreamThreadIds?.[wsAlpha.id]).toContain("thr_shared");
    }

    // Unshared private workstream thread appears in owner's snapshot workstreamThreadIds, not non-participants'
    await orgDo.linkWorkstreamThread(wsAlpha.id, {
      threadId: "thr_alice_unshared",
      ownerUserId: alice.userId,
      ownerDisplayName: alice.displayName,
    });
    const aliceSocket2 = await connectLiveSocket({
      userId: alice.userId,
      login: alice.githubLogin,
      displayName: alice.displayName,
    });
    const carolSocket2 = await connectLiveSocket({
      userId: carol.userId,
      login: carol.githubLogin,
      displayName: carol.displayName,
    });
    const aliceSnapshot = aliceSocket2.sent[0];
    expect(aliceSnapshot?.type).toBe("snapshot");
    if (aliceSnapshot?.type === "snapshot") {
      expect(aliceSnapshot.workstreamThreadIds?.[wsAlpha.id]).toEqual(
        expect.arrayContaining(["thr_shared", "thr_alice_unshared"]),
      );
    }
    const carolSnapshot = carolSocket2.sent[0];
    expect(carolSnapshot?.type).toBe("snapshot");
    if (carolSnapshot?.type === "snapshot") {
      expect(carolSnapshot.workstreamThreadIds?.[wsAlpha.id] ?? []).not.toContain(
        "thr_alice_unshared",
      );
    }

    // Live broadcast on linkWorkstreamThread updated Bob's socket
    const bobAfterLink = bobSocket.sent.findLast(
      (e) => e.type === "threadAccess.updated" && e.access.threadId === "thr_shared",
    );
    expect(bobAfterLink).toMatchObject({
      type: "threadAccess.updated",
      access: {
        threadId: "thr_shared",
        linkedWorkstreams: expect.arrayContaining([
          { id: wsBeta.id, title: "Beta Polish" },
          { id: wsAlpha.id, title: "Alpha Launch" },
          { id: wsArchived.id, title: "Archived Stream" },
        ]),
      },
    });

    // Linking a private thread masks linkedWorkstreams for unauthorized viewers (Carol) while updating owner (Alice)
    await orgDo.linkWorkstreamThread(wsAlpha.id, {
      threadId: "thr_private",
      ownerUserId: alice.userId,
      ownerDisplayName: alice.displayName,
    });
    const alicePrivateEvent = aliceSocket.sent.findLast(
      (e) => e.type === "threadAccess.updated" && e.access.threadId === "thr_private",
    );
    expect(alicePrivateEvent).toMatchObject({
      type: "threadAccess.updated",
      access: {
        threadId: "thr_private",
        myRole: "owner",
        linkedWorkstreams: [{ id: wsAlpha.id, title: "Alpha Launch" }],
      },
    });
    const carolPrivateEvent = carolSocket.sent.findLast(
      (e) => e.type === "threadAccess.updated" && e.access.threadId === "thr_private",
    );
    expect(carolPrivateEvent).toEqual({
      type: "threadAccess.updated",
      access: maskedThreadAccessSummary("thr_private"),
    });

    // Renaming a workstream live-broadcasts updated title on linked threads
    db.prepare(
      "UPDATE workstreams SET __doc__ = json_set(__doc__, '$.updated_at', 1000) WHERE id = ?",
    ).run(wsAlpha.id);
    await orgDo.updateWorkstream(wsBeta.id, { title: "Beta GA" });
    const bobAfterRename = bobSocket.sent.findLast(
      (e) => e.type === "threadAccess.updated" && e.access.threadId === "thr_shared",
    );
    expect(bobAfterRename).toMatchObject({
      type: "threadAccess.updated",
      access: {
        threadId: "thr_shared",
        linkedWorkstreams: [
          { id: wsBeta.id, title: "Beta GA" },
          { id: wsAlpha.id, title: "Alpha Launch" },
          { id: wsArchived.id, title: "Archived Stream" },
        ],
      },
    });

    // Unlinking a thread live-broadcasts removal
    await orgDo.unlinkWorkstreamThread(wsBeta.id, "thr_shared");
    const bobAfterUnlink = bobSocket.sent.findLast(
      (e) => e.type === "threadAccess.updated" && e.access.threadId === "thr_shared",
    );
    expect(bobAfterUnlink).toMatchObject({
      type: "threadAccess.updated",
      access: {
        threadId: "thr_shared",
        linkedWorkstreams: [
          { id: wsAlpha.id, title: "Alpha Launch" },
          { id: wsArchived.id, title: "Archived Stream" },
        ],
      },
    });

    // Deleting a workstream live-broadcasts removal from linked threads
    await orgDo.deleteWorkstream(wsAlpha.id);
    const bobAfterDelete = bobSocket.sent.findLast(
      (e) => e.type === "threadAccess.updated" && e.access.threadId === "thr_shared",
    );
    expect(bobAfterDelete).toMatchObject({
      type: "threadAccess.updated",
      access: {
        threadId: "thr_shared",
        linkedWorkstreams: [{ id: wsArchived.id, title: "Archived Stream" }],
      },
    });

    // HTTP link with shareWithWorkstream returns refreshed access including linkedWorkstreams
    const wsGamma = await orgDo.createWorkstream({
      title: "Gamma Stream",
      createdByUserId: alice.userId,
    });
    const linkShareRes = await handleDockyardRoutes(
      new Request(`https://acme.d7.example/api/dockyard/workstreams/${wsGamma.id}/threads`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          threadId: "thr_brand_new",
          environmentId: "env_alice",
          title: "Brand New",
          shareWithWorkstream: true,
        }),
      }),
      env,
      alice,
    );
    expect(linkShareRes?.status).toBe(200);
    const linkShareBody = (await linkShareRes!.json()) as { access?: ThreadAccessSummary };
    expect(linkShareBody.access?.linkedWorkstreams).toEqual([
      { id: wsGamma.id, title: "Gamma Stream" },
    ]);
  });

  it("returns a clear JSON error message on 32-machine limit (409)", async () => {
    const revoke = vi.fn(async () => undefined);
    const env = {
      SESSION_SECRET: "test-secret",
      MACHINE_DO: {
        getByName: () => ({
          enroll: async () => true,
          revoke,
        }),
      },
      USER_PROFILE_DO: {
        getByName: () => ({
          addMachine: async () => false,
        }),
      },
    } as unknown as AppEnv;

    const grantToken = await encryptJson("test-secret", "d7-device", {
      id: "m_33",
      label: "Laptop 33",
      expires: 4_102_444_800_000,
    });
    const response = await machineAccount(
      new Request("https://acme.d7.example/api/dockyard/machines?action=approve", {
        method: "POST",
        headers: {
          Origin: "https://acme.d7.example",
          "X-D7-Account": "gt:alice",
        },
        body: grantToken,
      }),
      env,
      "gt:alice",
    );

    expect(response?.status).toBe(409);
    expect(revoke).toHaveBeenCalledWith("gt:alice");
    expect(await response?.json()).toEqual({
      error:
        "Maximum linked computers reached (32). Unlink an unused computer in Connections first.",
    });
  });
});

describe("prompt suggestions and owner-only prompt dispatch", () => {
  it("enforces owner-only dispatch in MachineDO.dispatchCollaboratorPrompt and sends unprefixed owner prompts", async () => {
    const { machineDo, connectHost } = createTestMachineHarness();
    const hostWs = await connectHost("env_alice", "Alice MacBook");

    // Non-owner is blocked with 403 at MachineDO boundary without dispatching to host
    const blocked = await machineDo.dispatchCollaboratorPrompt({
      ownerUserId: "gt:alice",
      ownerDisplayName: "Alice Chen",
      threadId: "thr_1",
      actingUserId: "gt:bob",
      actingDisplayName: "Bob Rivera",
      actingLogin: "bob",
      actingAvatarUrl: "https://forge.example/bob.png",
      text: "Run migrations",
    });
    expect(blocked).toEqual({
      ok: false,
      status: 403,
      error: "Only the thread owner can send prompts to this session.",
    });
    expect(hostWs.sent).toHaveLength(0);

    // Owner prompt dispatches cleanly with unprefixed text (and strips any spoofed collaborator prefix)
    const dispatchPromise = machineDo.dispatchCollaboratorPrompt({
      ownerUserId: "gt:alice",
      ownerDisplayName: "Alice Chen",
      threadId: "thr_1",
      actingUserId: "gt:alice",
      actingDisplayName: "Alice Chen",
      actingLogin: "alice",
      actingAvatarUrl: "https://forge.example/alice.png",
      text: "Run the test suite cleanly",
    });

    expect(hostWs.sent).toHaveLength(1);
    const [op, callId, payload] = JSON.parse(hostWs.sent[0]!) as [
      string,
      string,
      {
        threadId: string;
        text: string;
        author: { userId: string; displayName: string; avatarUrl?: string; text: string };
      },
    ];
    expect(op).toBe("collab-prompt");
    expect(payload).toEqual({
      threadId: "thr_1",
      text: "Run the test suite cleanly",
      author: {
        userId: "gt:alice",
        displayName: "Alice Chen",
        avatarUrl: "https://forge.example/alice.png",
        text: "Run the test suite cleanly",
      },
    });

    machineDo.webSocketMessage(
      hostWs as unknown as WebSocket,
      JSON.stringify([
        "reply",
        callId,
        JSON.stringify({ status: 200, sequence: 9, messageId: "msg:9" }),
      ]),
    );
    expect(await dispatchPromise).toEqual({ ok: true, waiting: false });
  });

  it("supports creating, listing, mentioning, broadcasting, resolving, and isolating prompt suggestions", async () => {
    const { db, orgDo, env, alice, bob, carol, connectLiveSocket } = await createTestOrgHarness();

    await orgDo.updateThreadAccess({
      threadId: "thr_shared",
      environmentId: "env_alice",
      title: "Shared Debug",
      actingUserId: alice.userId,
      actingDisplayName: alice.displayName,
      actingAvatarUrl: alice.avatarUrl,
      actingCanWrite: true,
      accessMode: "org_view",
      addCollaboratorUserIds: [bob.userId],
    });
    await orgDo.updateThreadAccess({
      threadId: "thr_private",
      environmentId: "env_alice",
      title: "Private Secret",
      actingUserId: alice.userId,
      actingDisplayName: alice.displayName,
      actingAvatarUrl: alice.avatarUrl,
      actingCanWrite: true,
      accessMode: "private",
      addCollaboratorUserIds: [bob.userId],
    });

    const aliceSocket = await connectLiveSocket({
      userId: alice.userId,
      login: alice.githubLogin,
      displayName: alice.displayName,
    });
    const bobSocket = await connectLiveSocket({
      userId: bob.userId,
      login: bob.githubLogin,
      displayName: bob.displayName,
    });
    const carolSocket = await connectLiveSocket({
      userId: carol.userId,
      login: carol.githubLogin,
      displayName: carol.displayName,
    });

    // View-only user (Carol on thr_shared) cannot submit suggestions -> 403
    const viewOnlyRes = await handleDockyardRoutes(
      new Request("https://acme.d7.example/api/dockyard/threads/thr_shared/suggestions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "Try clearing cache" }),
      }),
      env,
      carol,
    );
    expect(viewOnlyRes?.status).toBe(403);

    // Unauthorized user (Carol on thr_private) gets 404 on POST and GET
    const privatePostRes = await handleDockyardRoutes(
      new Request("https://acme.d7.example/api/dockyard/threads/thr_private/suggestions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "Sneak in" }),
      }),
      env,
      carol,
    );
    expect(privatePostRes?.status).toBe(404);

    const privateGetRes = await handleDockyardRoutes(
      new Request("https://acme.d7.example/api/dockyard/threads/thr_private/suggestions"),
      env,
      carol,
    );
    expect(privateGetRes?.status).toBe(404);

    // Empty or oversized text -> 400
    const emptyRes = await handleDockyardRoutes(
      new Request("https://acme.d7.example/api/dockyard/threads/thr_shared/suggestions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "   " }),
      }),
      env,
      bob,
    );
    expect(emptyRes?.status).toBe(400);

    const tooLongRes = await handleDockyardRoutes(
      new Request("https://acme.d7.example/api/dockyard/threads/thr_shared/suggestions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "x".repeat(8_001) }),
      }),
      env,
      bob,
    );
    expect(tooLongRes?.status).toBe(400);

    // Collaborate user (Bob) creates a suggestion on thr_shared with @alice mention -> 201 + live broadcast to Alice, Bob, and Carol (viewer)
    const createSharedRes = await handleDockyardRoutes(
      new Request("https://acme.d7.example/api/dockyard/threads/thr_shared/suggestions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "  @alice try running with --inspect  " }),
      }),
      env,
      bob,
    );
    expect(createSharedRes?.status).toBe(201);
    const createdSharedBody = (await createSharedRes!.json()) as {
      suggestion: OrgThreadPromptSuggestion;
      mentions: RecordMentionsResult;
    };
    const sharedSuggestion = createdSharedBody.suggestion;
    expect(sharedSuggestion.id.startsWith("ps_")).toBe(true);
    expect(sharedSuggestion).toMatchObject({
      orgId: "gt_org_acme",
      threadId: "thr_shared",
      environmentId: "env_alice",
      threadTitle: "Shared Debug",
      ownerUserId: alice.userId,
      authorUserId: bob.userId,
      authorDisplayName: "Bob Rivera",
      authorAvatarUrl: "https://forge.example/bob.png",
      text: "@alice try running with --inspect",
      status: "pending",
      resolvedAt: null,
    });
    expect(createdSharedBody.mentions.notified).toHaveLength(1);
    expect(createdSharedBody.mentions.notified[0]?.recipientUserId).toBe(alice.userId);

    for (const sock of [aliceSocket, bobSocket, carolSocket]) {
      expect(sock.sent.findLast((e) => e.type === "promptSuggestion.updated")).toEqual({
        type: "promptSuggestion.updated",
        suggestion: sharedSuggestion,
      });
    }

    // Bob also creates a suggestion on thr_private -> Alice & Bob receive live update, Carol does NOT
    const carolCountBeforePrivate = carolSocket.sent.length;
    const createPrivateRes = await handleDockyardRoutes(
      new Request("https://acme.d7.example/api/dockyard/threads/thr_private/suggestions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "Check secret rotation" }),
      }),
      env,
      bob,
    );
    expect(createPrivateRes?.status).toBe(201);
    const { suggestion: privateSuggestion } = (await createPrivateRes!.json()) as {
      suggestion: OrgThreadPromptSuggestion;
    };
    expect(aliceSocket.sent.findLast((e) => e.type === "promptSuggestion.updated")).toEqual({
      type: "promptSuggestion.updated",
      suggestion: privateSuggestion,
    });
    expect(bobSocket.sent.findLast((e) => e.type === "promptSuggestion.updated")).toEqual({
      type: "promptSuggestion.updated",
      suggestion: privateSuggestion,
    });
    expect(carolSocket.sent).toHaveLength(carolCountBeforePrivate);

    // Ensure deterministic created_at ordering when both inserts occur in the same millisecond
    db.prepare("UPDATE org_thread_prompt_suggestions SET created_at = 1000 WHERE id = ?").run(
      sharedSuggestion.id,
    );
    const orderedSharedSuggestion: OrgThreadPromptSuggestion = {
      ...sharedSuggestion,
      createdAt: 1000,
    };

    // Fresh WS snapshots include promptSuggestions for owner (Alice) and author (Bob), excluding Carol
    const aliceSnapshotSock = await connectLiveSocket({
      userId: alice.userId,
      login: alice.githubLogin,
      displayName: alice.displayName,
    });
    const bobSnapshotSock = await connectLiveSocket({
      userId: bob.userId,
      login: bob.githubLogin,
      displayName: bob.displayName,
    });
    const carolSnapshotSock = await connectLiveSocket({
      userId: carol.userId,
      login: carol.githubLogin,
      displayName: carol.displayName,
    });
    expect(aliceSnapshotSock.sent[0]).toMatchObject({
      type: "snapshot",
      promptSuggestions: [orderedSharedSuggestion, privateSuggestion],
    });
    expect(bobSnapshotSock.sent[0]).toMatchObject({
      type: "snapshot",
      promptSuggestions: [orderedSharedSuggestion, privateSuggestion],
    });
    expect(carolSnapshotSock.sent[0]).toMatchObject({
      type: "snapshot",
      promptSuggestions: [],
    });

    // GET /api/dockyard/prompt-suggestions returns pending suggestions for owner & author, empty for Carol
    const aliceListRes = await handleDockyardRoutes(
      new Request("https://acme.d7.example/api/dockyard/prompt-suggestions"),
      env,
      alice,
    );
    expect(aliceListRes?.status).toBe(200);
    expect(await aliceListRes!.json()).toEqual({
      suggestions: [orderedSharedSuggestion, privateSuggestion],
    });

    const carolListRes = await handleDockyardRoutes(
      new Request("https://acme.d7.example/api/dockyard/prompt-suggestions"),
      env,
      carol,
    );
    expect(carolListRes?.status).toBe(200);
    expect(await carolListRes!.json()).toEqual({ suggestions: [] });

    // GET /api/dockyard/threads/thr_shared/suggestions works for viewer (Carol)
    const carolThreadListRes = await handleDockyardRoutes(
      new Request("https://acme.d7.example/api/dockyard/threads/thr_shared/suggestions"),
      env,
      carol,
    );
    expect(carolThreadListRes?.status).toBe(200);
    expect(await carolThreadListRes!.json()).toEqual({ suggestions: [orderedSharedSuggestion] });

    // Non-owner author (Bob) cannot mark "sent" -> 403
    const bobSentForbidden = await handleDockyardRoutes(
      new Request(
        `https://acme.d7.example/api/dockyard/threads/thr_shared/suggestions/${sharedSuggestion.id}/resolve`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "sent" }),
        },
      ),
      env,
      bob,
    );
    expect(bobSentForbidden?.status).toBe(403);

    // Unrelated viewer (Carol) cannot dismiss -> 403
    const carolDismissForbidden = await handleDockyardRoutes(
      new Request(
        `https://acme.d7.example/api/dockyard/threads/thr_shared/suggestions/${sharedSuggestion.id}/resolve`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "dismissed" }),
        },
      ),
      env,
      carol,
    );
    expect(carolDismissForbidden?.status).toBe(403);

    // Invalid action -> 400
    const invalidActionRes = await handleDockyardRoutes(
      new Request(
        `https://acme.d7.example/api/dockyard/threads/thr_shared/suggestions/${sharedSuggestion.id}/resolve`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "approved" }),
        },
      ),
      env,
      alice,
    );
    expect(invalidActionRes?.status).toBe(400);

    // Author (Bob) CAN withdraw his own private suggestion ("dismissed") -> 200, broadcast to Alice & Bob only
    const carolCountBeforeWithdraw = carolSocket.sent.length;
    const withdrawRes = await handleDockyardRoutes(
      new Request(
        `https://acme.d7.example/api/dockyard/threads/thr_private/suggestions/${privateSuggestion.id}/resolve`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "dismissed" }),
        },
      ),
      env,
      bob,
    );
    expect(withdrawRes?.status).toBe(200);
    const { suggestion: withdrawn } = (await withdrawRes!.json()) as {
      suggestion: OrgThreadPromptSuggestion;
    };
    expect(withdrawn.status).toBe("dismissed");
    expect(withdrawn.resolvedAt).not.toBeNull();
    expect(aliceSocket.sent.findLast((e) => e.type === "promptSuggestion.updated")).toEqual({
      type: "promptSuggestion.updated",
      suggestion: withdrawn,
    });
    expect(carolSocket.sent).toHaveLength(carolCountBeforeWithdraw);

    // Owner (Alice) makes thr_shared private (removing Carol's visibility), then marks sharedSuggestion "sent"
    await orgDo.updateThreadAccess({
      threadId: "thr_shared",
      actingUserId: alice.userId,
      actingDisplayName: alice.displayName,
      actingAvatarUrl: alice.avatarUrl,
      actingCanWrite: true,
      accessMode: "private",
    });
    const carolCountBeforeSent = carolSocket.sent.length;
    const markSentRes = await handleDockyardRoutes(
      new Request(
        `https://acme.d7.example/api/dockyard/threads/thr_shared/suggestions/${sharedSuggestion.id}/resolve`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "sent" }),
        },
      ),
      env,
      alice,
    );
    expect(markSentRes?.status).toBe(200);
    const { suggestion: sentSuggestion } = (await markSentRes!.json()) as {
      suggestion: OrgThreadPromptSuggestion;
    };
    expect(sentSuggestion.status).toBe("sent");
    expect(sentSuggestion.resolvedAt).not.toBeNull();
    expect(aliceSocket.sent.findLast((e) => e.type === "promptSuggestion.updated")).toEqual({
      type: "promptSuggestion.updated",
      suggestion: sentSuggestion,
    });
    expect(bobSocket.sent.findLast((e) => e.type === "promptSuggestion.updated")).toEqual({
      type: "promptSuggestion.updated",
      suggestion: sentSuggestion,
    });
    // Carol no longer has access to thr_shared, so she must NOT receive the live update
    expect(carolSocket.sent).toHaveLength(carolCountBeforeSent);

    // Resolving again is idempotent and keeps status "sent"
    const idempotentRes = await handleDockyardRoutes(
      new Request(
        `https://acme.d7.example/api/dockyard/threads/thr_shared/suggestions/${sharedSuggestion.id}/resolve`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "dismissed" }),
        },
      ),
      env,
      alice,
    );
    expect(idempotentRes?.status).toBe(200);
    expect(await idempotentRes!.json()).toEqual({ suggestion: sentSuggestion });

    // Owner can also dismiss a pending suggestion, and 50 pending cap returns 409
    const bobThirdRes = await handleDockyardRoutes(
      new Request("https://acme.d7.example/api/dockyard/threads/thr_private/suggestions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "Suggestion to dismiss" }),
      }),
      env,
      bob,
    );
    expect(bobThirdRes?.status).toBe(201);
    const { suggestion: toDismiss } = (await bobThirdRes!.json()) as {
      suggestion: OrgThreadPromptSuggestion;
    };
    const ownerDismissRes = await handleDockyardRoutes(
      new Request(
        `https://acme.d7.example/api/dockyard/threads/thr_private/suggestions/${toDismiss.id}/resolve`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "dismissed" }),
        },
      ),
      env,
      alice,
    );
    expect(ownerDismissRes?.status).toBe(200);
    expect(
      (await ownerDismissRes!.json()) as { suggestion: OrgThreadPromptSuggestion },
    ).toMatchObject({
      suggestion: { id: toDismiss.id, status: "dismissed" },
    });

    for (let i = 0; i < 50; i += 1) {
      const capRes = await orgDo.createThreadPromptSuggestion({
        threadId: "thr_private",
        authorUserId: bob.userId,
        authorDisplayName: bob.displayName,
        authorAvatarUrl: bob.avatarUrl,
        authorLogin: bob.githubLogin,
        authorCanWrite: true,
        text: `Suggestion ${i + 1}`,
      });
      expect(capRes.ok).toBe(true);
    }
    const overflowRes = await orgDo.createThreadPromptSuggestion({
      threadId: "thr_private",
      authorUserId: bob.userId,
      authorDisplayName: bob.displayName,
      authorAvatarUrl: bob.avatarUrl,
      authorLogin: bob.githubLogin,
      authorCanWrite: true,
      text: "Suggestion 51",
    });
    expect(overflowRes).toMatchObject({ ok: false, status: 409 });
  });
});

describe("executable, scheduled, and agent-suggested workstream tasks", () => {
  it("computes chained due timestamps with weekend avoidance across timezones and invalid tz fallback", () => {
    // Friday 2026-01-02 15:00 UTC + 24h = Saturday 2026-01-03 15:00 UTC
    const fridayAfternoonUtc = Date.UTC(2026, 0, 2, 15, 0, 0);
    const oneDayMs = 24 * 60 * 60 * 1000;

    // avoidWeekends=false keeps Saturday exact
    expect(computeChainedDueAt(fridayAfternoonUtc, oneDayMs, false, "UTC")).toBe(
      Date.UTC(2026, 0, 3, 15, 0, 0),
    );

    // avoidWeekends=true in UTC shifts Saturday -> Monday 2026-01-05 09:00 UTC
    expect(computeChainedDueAt(fridayAfternoonUtc, oneDayMs, true, "UTC")).toBe(
      Date.UTC(2026, 0, 5, 9, 0, 0),
    );

    // Sunday 2026-01-04 12:00 UTC in America/New_York (EST = UTC-5) -> Monday 2026-01-05 09:00 EST = 14:00 UTC
    const sundayNoonUtc = Date.UTC(2026, 0, 4, 12, 0, 0);
    expect(computeChainedDueAt(sundayNoonUtc, 0, true, "America/New_York")).toBe(
      Date.UTC(2026, 0, 5, 14, 0, 0),
    );

    // Summer EDT (UTC-4): Saturday 2026-07-04 15:00 UTC -> Monday 2026-07-06 09:00 EDT = 13:00 UTC
    const summerSaturdayUtc = Date.UTC(2026, 6, 4, 15, 0, 0);
    expect(computeChainedDueAt(summerSaturdayUtc, 0, true, "America/New_York")).toBe(
      Date.UTC(2026, 6, 6, 13, 0, 0),
    );

    // Friday 2026-01-02 16:00 UTC is Saturday 2026-01-03 01:00 JST (UTC+9) -> Monday 2026-01-05 09:00 JST = 00:00 UTC
    const fridayLateUtc = Date.UTC(2026, 0, 2, 16, 0, 0);
    expect(computeChainedDueAt(fridayLateUtc, 0, true, "Asia/Tokyo")).toBe(
      Date.UTC(2026, 0, 5, 0, 0, 0),
    );

    // Sunday 2026-01-04 20:00 UTC is already Monday 2026-01-05 05:00 JST -> untouched
    const sundayLateUtc = Date.UTC(2026, 0, 4, 20, 0, 0);
    expect(computeChainedDueAt(sundayLateUtc, 0, true, "Asia/Tokyo")).toBe(sundayLateUtc);

    // Invalid timezone falls back safely to UTC
    expect(computeChainedDueAt(fridayAfternoonUtc, oneDayMs, true, "Mars/Olympus_Mons")).toBe(
      Date.UTC(2026, 0, 5, 9, 0, 0),
    );

    // Weekday stays untouched; negative delay clamped to 0
    const tuesdayUtc = Date.UTC(2026, 0, 6, 10, 30, 0);
    expect(computeChainedDueAt(tuesdayUtc, -5000, true, "UTC")).toBe(tuesdayUtc);
  });

  it("sanitizes task prompts, remoteUrl credentials, and provenance bounds", () => {
    expect(stripRemoteUrlCredentials("https://alice:ghp_secret@github.com/acme/app.git")).toBe(
      "https://github.com/acme/app.git",
    );
    expect(stripRemoteUrlCredentials("https://x-access-token@gitea.example/acme/app.git")).toBe(
      "https://gitea.example/acme/app.git",
    );
    expect(stripRemoteUrlCredentials("git@github.com:acme/app.git")).toBe(
      "git@github.com:acme/app.git",
    );
    expect(sanitizeWorkstreamTaskPrompt("a".repeat(20_000))?.length).toBe(16_000);

    const sanitized = sanitizeWorkstreamTaskProvenance(
      {
        filedByKind: "agent",
        controllingUserId: "gt:spoofed",
        controllingUserDisplayName: "Spoofed",
        checkouts: Array.from({ length: 12 }, (_, idx) => ({
          repoFullName: `acme/repo-${idx}`,
          remoteUrl: `https://token:secret@github.com/acme/repo-${idx}.git`,
          branch: "main",
          headSha: "abc123",
          upstreamBranch: "origin/main",
          aheadCount: 1,
          behindCount: 0,
          isDirty: true,
          stagedCount: 1,
          unstagedCount: 0,
          untrackedCount: 0,
          dirtyFiles: Array.from({ length: 30 }, (__, fIdx) => `src/file-${fIdx}.ts`),
          isWorktree: false,
        })),
        relevantPaths: Array.from({ length: 30 }, (_, idx) => `apps/cloud/file-${idx}.ts`),
      },
      {
        userId: "gt:alice",
        displayName: "Alice Chen",
        avatarUrl: "https://forge.example/alice.png",
      },
      { forceControllingUser: true },
    );

    expect(sanitized?.controllingUserId).toBe("gt:alice");
    expect(sanitized?.controllingUserDisplayName).toBe("Alice Chen");
    expect(sanitized?.checkouts).toHaveLength(8);
    expect(sanitized?.checkouts[0]?.remoteUrl).toBe("https://github.com/acme/repo-0.git");
    expect(sanitized?.checkouts[0]?.dirtyFiles).toHaveLength(20);
    expect(sanitized?.relevantPaths).toHaveLength(20);
  });

  it("keeps pending suggestions private until auto-filed by alarm(), supports hold/resume/file/dismiss, and requires explicit workstreamId", async () => {
    const baseTime = Date.UTC(2026, 5, 15, 12, 0, 0);
    vi.useFakeTimers();
    vi.setSystemTime(baseTime);
    try {
      const { orgDo, env, alice, bob, getScheduledAlarm, connectLiveSocket } =
        await createTestOrgHarness();

      const aliceSocket = await connectLiveSocket({
        userId: alice.userId,
        login: alice.githubLogin,
        displayName: alice.displayName,
      });
      const bobSocket = await connectLiveSocket({
        userId: bob.userId,
        login: bob.githubLogin,
        displayName: bob.displayName,
      });

      // Suggest without workstreamId -> rejected with 400 and creates no fallback workstream
      const missingWsRes = await handleDockyardRoutes(
        new Request("https://acme.d7.example/api/dockyard/tasks/suggest", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            title: "Verify canary metrics",
            projectRepos: ["acme/app"],
            autoFileAfterMs: 6000,
          }),
        }),
        env,
        alice,
      );
      expect(missingWsRes?.status).toBe(400);
      const missingWsBody = (await missingWsRes!.json()) as { error: string };
      expect(missingWsBody.error).toContain("d7.workstreams.list");
      expect(missingWsBody.error).toContain("d7.workstreams.create");
      expect(await orgDo.listWorkstreams()).toHaveLength(0);

      const ws = await orgDo.createWorkstream({
        title: "App Reliability",
        projectRepos: ["acme/app"],
        createdByUserId: alice.userId,
      });
      const bobInitialCount = bobSocket.sent.length;

      // Suggest with explicit workstreamId -> creates pending suggestion privately for Alice
      const suggestRes = await handleDockyardRoutes(
        new Request("https://acme.d7.example/api/dockyard/tasks/suggest", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            workstreamId: ws.id,
            title: "Verify canary metrics",
            body: "Check error rates after deploy",
            prompt: "Inspect Cloudflare analytics and verify 5xx < 0.1%",
            autoFileAfterMs: 6000,
            schedule: { triggerKind: "immediate" },
            provenance: {
              filedByKind: "agent",
              agent: {
                provider: "codex",
                providerInstanceId: null,
                model: "gpt-5",
                effort: "high",
                runtimeMode: null,
                interactionMode: null,
                persistentAgentName: null,
              },
              checkouts: [
                {
                  repoFullName: "acme/app",
                  remoteUrl: "https://u:p@github.com/acme/app.git",
                  branch: "main",
                  headSha: "deadbeef",
                  upstreamBranch: null,
                  aheadCount: 0,
                  behindCount: 0,
                  isDirty: false,
                  stagedCount: 0,
                  unstagedCount: 0,
                  untrackedCount: 0,
                  dirtyFiles: [],
                  isWorktree: false,
                },
              ],
              relevantPaths: ["apps/cloud/src/index.ts"],
            },
          }),
        }),
        env,
        alice,
      );
      expect(suggestRes?.status).toBe(201);
      const suggested = (await suggestRes!.json()) as {
        item: WorkstreamItemRecord;
        workstream: WorkstreamSummary;
        task: OrgPickupableTask;
      };
      expect(suggested.workstream.id).toBe(ws.id);
      expect(suggested.workstream.title).toBe("App Reliability");
      expect(suggested.workstream.taskCount).toBe(0);
      expect(suggested.workstream.readyTaskCount).toBe(0);
      expect(suggested.item.filingState).toBe("pending");
      expect(suggested.item.autoFileAt).toBe(baseTime + 6000);
      expect(suggested.item.provenance?.controllingUserId).toBe(alice.userId);
      expect(suggested.item.provenance?.checkouts[0]?.remoteUrl).toBe(
        "https://github.com/acme/app.git",
      );
      expect(getScheduledAlarm()).toBe(baseTime + 6000);

      // Alice got task.suggested; Bob got no suggestion or item events
      expect(aliceSocket.sent.findLast((e) => e.type === "task.suggested")).toMatchObject({
        type: "task.suggested",
        task: { item: { id: suggested.item.id, filingState: "pending" } },
      });
      const bobNewEvents = bobSocket.sent.slice(bobInitialCount);
      expect(bobNewEvents.some((e) => e.type === "task.suggested")).toBe(false);
      expect(bobNewEvents.some((e) => e.type === "workstream.item.upserted")).toBe(false);
      expect(bobNewEvents.some((e) => e.type === "task.updated")).toBe(false);

      // Privacy check: GET /workstreams/:id hides pending item from everyone (including taskCount)
      const wsDetailRes = await handleDockyardRoutes(
        new Request(`https://acme.d7.example/api/dockyard/workstreams/${suggested.workstream.id}`),
        env,
        bob,
      );
      const wsDetail = (await wsDetailRes!.json()) as WorkstreamDetail;
      expect(wsDetail.items).toHaveLength(0);
      expect(wsDetail.workstream.taskCount).toBe(0);

      // Privacy check: GET /api/dockyard/tasks shows pendingSuggestions ONLY to Alice, NOT Bob
      const aliceTasksRes = await handleDockyardRoutes(
        new Request("https://acme.d7.example/api/dockyard/tasks"),
        env,
        alice,
      );
      expect(await aliceTasksRes!.json()).toMatchObject({
        tasks: [],
        pendingSuggestions: [{ item: { id: suggested.item.id, filingState: "pending" } }],
      });

      const bobTasksRes = await handleDockyardRoutes(
        new Request("https://acme.d7.example/api/dockyard/tasks"),
        env,
        bob,
      );
      expect(await bobTasksRes!.json()).toEqual({ tasks: [], pendingSuggestions: [] });

      // Fresh WS snapshot privacy check
      const bobFreshSock = await connectLiveSocket({
        userId: bob.userId,
        login: bob.githubLogin,
        displayName: bob.displayName,
      });
      expect(bobFreshSock.sent[0]).toMatchObject({
        type: "snapshot",
        pickupTasks: [],
        pendingTaskSuggestions: [],
      });

      // Bob cannot hold, file, edit, delete, or claim Alice's pending suggestion
      const bobHoldRes = await handleDockyardRoutes(
        new Request(
          `https://acme.d7.example/api/dockyard/workstreams/${suggested.workstream.id}/items/${suggested.item.id}/hold`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ paused: true }),
          },
        ),
        env,
        bob,
      );
      expect(bobHoldRes?.status).toBe(403);

      const bobFileRes = await handleDockyardRoutes(
        new Request(
          `https://acme.d7.example/api/dockyard/workstreams/${suggested.workstream.id}/items/${suggested.item.id}/file`,
          { method: "POST" },
        ),
        env,
        bob,
      );
      expect(bobFileRes?.status).toBe(403);

      const bobClaimPendingRes = await handleDockyardRoutes(
        new Request(
          `https://acme.d7.example/api/dockyard/workstreams/${suggested.workstream.id}/items/${suggested.item.id}/claim`,
          { method: "POST" },
        ),
        env,
        bob,
      );
      expect(bobClaimPendingRes?.status).toBe(404);

      // Alice holds (pauses) auto-file -> autoFileAt becomes null & alarm cleared
      const holdRes = await handleDockyardRoutes(
        new Request(
          `https://acme.d7.example/api/dockyard/workstreams/${suggested.workstream.id}/items/${suggested.item.id}/hold`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ paused: true }),
          },
        ),
        env,
        alice,
      );
      expect(holdRes?.status).toBe(200);
      const held = (await holdRes!.json()) as { item: WorkstreamItemRecord };
      expect(held.item.autoFileAt).toBeNull();
      expect(getScheduledAlarm()).toBeNull();

      // A stale tab firing autoFile while held must not file the paused suggestion
      const autoFileWhileHeldRes = await handleDockyardRoutes(
        new Request(
          `https://acme.d7.example/api/dockyard/workstreams/${suggested.workstream.id}/items/${suggested.item.id}/file`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ autoFile: true }),
          },
        ),
        env,
        alice,
      );
      expect(autoFileWhileHeldRes?.status).toBe(409);
      expect(await autoFileWhileHeldRes!.json()).toMatchObject({
        autoFileAt: null,
        serverNow: baseTime,
      });

      // Alice resumes auto-file -> alarm re-armed
      const resumeRes = await handleDockyardRoutes(
        new Request(
          `https://acme.d7.example/api/dockyard/workstreams/${suggested.workstream.id}/items/${suggested.item.id}/hold`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ paused: false, resumeAfterMs: 3000 }),
          },
        ),
        env,
        alice,
      );
      expect(resumeRes?.status).toBe(200);
      const resumed = (await resumeRes!.json()) as { item: WorkstreamItemRecord };
      expect(resumed.item.autoFileAt).toBe(baseTime + 3000);
      expect(getScheduledAlarm()).toBe(baseTime + 3000);

      // An early autoFile before autoFileAt must also be rejected
      const earlyAutoFileRes = await handleDockyardRoutes(
        new Request(
          `https://acme.d7.example/api/dockyard/workstreams/${suggested.workstream.id}/items/${suggested.item.id}/file`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ autoFile: true }),
          },
        ),
        env,
        alice,
      );
      expect(earlyAutoFileRes?.status).toBe(409);
      expect(await earlyAutoFileRes!.json()).toMatchObject({
        autoFileAt: baseTime + 3000,
        serverNow: baseTime,
      });

      // Advance clock past auto_file_at and invoke alarm()
      vi.setSystemTime(baseTime + 3001);
      await orgDo.alarm();

      expect(aliceSocket.sent.findLast((e) => e.type === "task.suggestion.removed")).toEqual({
        type: "task.suggestion.removed",
        workstreamId: suggested.workstream.id,
        itemId: suggested.item.id,
      });
      expect(bobSocket.sent.findLast((e) => e.type === "task.updated")).toMatchObject({
        type: "task.updated",
        task: { item: { id: suggested.item.id, filingState: "filed" } },
      });
      expect(bobSocket.sent.findLast((e) => e.type === "task.due")).toMatchObject({
        type: "task.due",
        task: { item: { id: suggested.item.id, schedule: { state: "ready" } } },
      });

      // Now Bob sees the filed task in GET /tasks and workstream summary
      const bobTasksAfterRes = await handleDockyardRoutes(
        new Request("https://acme.d7.example/api/dockyard/tasks"),
        env,
        bob,
      );
      const bobTasksAfter = (await bobTasksAfterRes!.json()) as {
        tasks: ReadonlyArray<OrgPickupableTask>;
        pendingSuggestions: ReadonlyArray<OrgPickupableTask>;
      };
      expect(bobTasksAfter.tasks).toHaveLength(1);
      expect(bobTasksAfter.tasks[0]?.item.id).toBe(suggested.item.id);
      expect(bobTasksAfter.pendingSuggestions).toHaveLength(0);

      // Second suggestion into the same workstream and dismissing it stays private from Bob
      const bobCountBeforeDismissFlow = bobSocket.sent.length;
      const secondSuggestRes = await handleDockyardRoutes(
        new Request("https://acme.d7.example/api/dockyard/tasks/suggest", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            workstreamId: ws.id,
            title: "Throwaway draft",
            autoFileAfterMs: 6000,
          }),
        }),
        env,
        alice,
      );
      expect(secondSuggestRes?.status).toBe(201);
      const secondSuggested = (await secondSuggestRes!.json()) as {
        item: WorkstreamItemRecord;
        workstream: WorkstreamSummary;
      };
      expect(secondSuggested.workstream.id).toBe(suggested.workstream.id);

      const dismissRes = await handleDockyardRoutes(
        new Request(
          `https://acme.d7.example/api/dockyard/workstreams/${secondSuggested.workstream.id}/items/${secondSuggested.item.id}`,
          { method: "DELETE" },
        ),
        env,
        alice,
      );
      expect(dismissRes?.status).toBe(200);
      expect(aliceSocket.sent.findLast((e) => e.type === "task.suggestion.removed")).toEqual({
        type: "task.suggestion.removed",
        workstreamId: secondSuggested.workstream.id,
        itemId: secondSuggested.item.id,
      });
      expect(bobSocket.sent).toHaveLength(bobCountBeforeDismissFlow);
    } finally {
      vi.useRealTimers();
    }
  });

  it("enforces atomic claim conflict (409), force takeover, stale claim expiry, release, snooze, and pause/resume", async () => {
    const baseTime = Date.UTC(2026, 5, 15, 12, 0, 0);
    vi.useFakeTimers();
    vi.setSystemTime(baseTime);
    try {
      const { orgDo, env, alice, bob, carol, getScheduledAlarm, connectLiveSocket } =
        await createTestOrgHarness();

      const ws = await orgDo.createWorkstream({
        title: "API Hardening",
        createdByUserId: alice.userId,
      });
      const aliceSocket = await connectLiveSocket({
        userId: alice.userId,
        login: alice.githubLogin,
        displayName: alice.displayName,
      });

      const createRes = await handleDockyardRoutes(
        new Request(`https://acme.d7.example/api/dockyard/workstreams/${ws.id}/items`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            kind: "task",
            title: "Rotate signing keys",
            prompt: "Run key rotation script and verify tokens",
            schedule: { triggerKind: "immediate", gateMode: "warn_on_failing_checks" },
          }),
        }),
        env,
        alice,
      );
      expect(createRes?.status).toBe(201);
      const { item: task } = (await createRes!.json()) as { item: WorkstreamItemRecord };

      // Alice claims without linkedThreadId -> 45m expiry armed
      const claimRes = await handleDockyardRoutes(
        new Request(
          `https://acme.d7.example/api/dockyard/workstreams/${ws.id}/items/${task.id}/claim`,
          { method: "POST" },
        ),
        env,
        alice,
      );
      expect(claimRes?.status).toBe(200);
      const claimed = (await claimRes!.json()) as { item: WorkstreamItemRecord };
      expect(claimed.item.status).toBe("in_progress");
      expect(claimed.item.claim?.userId).toBe(alice.userId);
      expect(claimed.item.claim?.expiresAt).toBe(baseTime + 45 * 60_000);
      expect(getScheduledAlarm()).toBe(baseTime + 45 * 60_000);

      // Bob hits 409 Conflict
      const conflictRes = await handleDockyardRoutes(
        new Request(
          `https://acme.d7.example/api/dockyard/workstreams/${ws.id}/items/${task.id}/claim`,
          { method: "POST" },
        ),
        env,
        bob,
      );
      expect(conflictRes?.status).toBe(409);
      expect(await conflictRes!.json()).toMatchObject({
        conflict: true,
        claimedBy: { userId: alice.userId, displayName: "Alice Chen" },
      });

      // Bob cannot release Alice's claim (non-admin) -> 403
      const forbiddenRelease = await handleDockyardRoutes(
        new Request(
          `https://acme.d7.example/api/dockyard/workstreams/${ws.id}/items/${task.id}/release`,
          { method: "POST" },
        ),
        env,
        bob,
      );
      expect(forbiddenRelease?.status).toBe(403);

      // Bob force-takes over with linkedThreadId -> expiresAt becomes null
      const takeoverRes = await handleDockyardRoutes(
        new Request(
          `https://acme.d7.example/api/dockyard/workstreams/${ws.id}/items/${task.id}/claim`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              linkedThreadId: "thr_bob_work",
              linkedEnvironmentId: "env_bob",
              forceTakeover: true,
            }),
          },
        ),
        env,
        bob,
      );
      expect(takeoverRes?.status).toBe(200);
      const takenOver = (await takeoverRes!.json()) as { item: WorkstreamItemRecord };
      expect(takenOver.item.claim).toMatchObject({
        userId: bob.userId,
        expiresAt: null,
        linkedThreadId: "thr_bob_work",
        linkedEnvironmentId: "env_bob",
      });

      const matchingLinkedRes = await handleDockyardRoutes(
        new Request(
          "https://acme.d7.example/api/dockyard/tasks?status=claimed&linkedThreadId=thr_bob_work",
        ),
        env,
        bob,
      );
      expect(matchingLinkedRes?.status).toBe(200);
      const matchingLinked = (await matchingLinkedRes!.json()) as {
        tasks: Array<{ item: WorkstreamItemRecord }>;
      };
      expect(matchingLinked.tasks.map((entry) => entry.item.id)).toEqual([task.id]);

      const otherLinkedRes = await handleDockyardRoutes(
        new Request(
          "https://acme.d7.example/api/dockyard/tasks?status=claimed&linkedThreadId=thr_other",
        ),
        env,
        bob,
      );
      expect(otherLinkedRes?.status).toBe(200);
      const otherLinked = (await otherLinkedRes!.json()) as {
        tasks: Array<{ item: WorkstreamItemRecord }>;
      };
      expect(otherLinked.tasks).toEqual([]);

      // Admin (Alice) CAN release Bob's claim
      const adminRelease = await handleDockyardRoutes(
        new Request(
          `https://acme.d7.example/api/dockyard/workstreams/${ws.id}/items/${task.id}/release`,
          { method: "POST" },
        ),
        env,
        alice,
      );
      expect(adminRelease?.status).toBe(200);
      const released = (await adminRelease!.json()) as { item: WorkstreamItemRecord };
      expect(released.item.claim).toBeNull();
      expect(released.item.status).toBe("todo");

      // Carol claims unlinked, then alarm() expires stale claim back to todo after 45m
      await handleDockyardRoutes(
        new Request(
          `https://acme.d7.example/api/dockyard/workstreams/${ws.id}/items/${task.id}/claim`,
          { method: "POST" },
        ),
        env,
        carol,
      );
      const afterClaimExpiry = baseTime + 45 * 60_000 + 1;
      vi.setSystemTime(afterClaimExpiry);
      await orgDo.alarm();
      const afterExpiry = await orgDo.getWorkstream(ws.id);
      expect(afterExpiry?.items[0]?.claim).toBeNull();
      expect(afterExpiry?.items[0]?.status).toBe("todo");

      // Snooze rejects past timestamps (400) and accepts future timestamp
      const badSnooze = await handleDockyardRoutes(
        new Request(
          `https://acme.d7.example/api/dockyard/workstreams/${ws.id}/items/${task.id}/snooze`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ untilMs: afterClaimExpiry - 1000 }),
          },
        ),
        env,
        alice,
      );
      expect(badSnooze?.status).toBe(400);

      const snoozeUntil = afterClaimExpiry + 60_000;
      const snoozeRes = await handleDockyardRoutes(
        new Request(
          `https://acme.d7.example/api/dockyard/workstreams/${ws.id}/items/${task.id}/snooze`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ untilMs: snoozeUntil }),
          },
        ),
        env,
        alice,
      );
      expect(snoozeRes?.status).toBe(200);
      const snoozed = (await snoozeRes!.json()) as { item: WorkstreamItemRecord };
      expect(snoozed.item.schedule?.state).toBe("scheduled");
      expect(snoozed.item.schedule?.dueAt).toBe(snoozeUntil);
      expect(snoozed.item.schedule?.snoozedUntil).toBe(snoozeUntil);
      expect(getScheduledAlarm()).toBe(snoozeUntil);

      // Pause clears alarm; resume restores scheduled & re-arms alarm
      const pauseRes = await handleDockyardRoutes(
        new Request(
          `https://acme.d7.example/api/dockyard/workstreams/${ws.id}/items/${task.id}/pause`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ paused: true }),
          },
        ),
        env,
        alice,
      );
      expect(pauseRes?.status).toBe(200);
      expect(
        ((await pauseRes!.json()) as { item: WorkstreamItemRecord }).item.schedule?.state,
      ).toBe("paused");
      expect(getScheduledAlarm()).toBeNull();

      const unpauseRes = await handleDockyardRoutes(
        new Request(
          `https://acme.d7.example/api/dockyard/workstreams/${ws.id}/items/${task.id}/pause`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ paused: false }),
          },
        ),
        env,
        alice,
      );
      expect(unpauseRes?.status).toBe(200);
      expect(
        ((await unpauseRes!.json()) as { item: WorkstreamItemRecord }).item.schedule?.state,
      ).toBe("scheduled");
      expect(getScheduledAlarm()).toBe(snoozeUntil);

      // Snoozed task fires via alarm() -> ready + task.due
      vi.setSystemTime(snoozeUntil + 1);
      await orgDo.alarm();
      expect(aliceSocket.sent.findLast((e) => e.type === "task.due")).toMatchObject({
        type: "task.due",
        task: { item: { id: task.id, schedule: { state: "ready" } } },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("chains 10% -> 50% -> 100% rollout completion through alarm() and prevents dependency cycles", async () => {
    const baseTime = Date.UTC(2026, 5, 15, 12, 0, 0);
    const oneDayMs = 24 * 60 * 60 * 1000;
    vi.useFakeTimers();
    vi.setSystemTime(baseTime);
    try {
      const { orgDo, env, alice, getScheduledAlarm, connectLiveSocket } =
        await createTestOrgHarness();

      const ws = await orgDo.createWorkstream({
        title: "Progressive Rollout",
        createdByUserId: alice.userId,
      });
      const aliceSocket = await connectLiveSocket({
        userId: alice.userId,
        login: alice.githubLogin,
        displayName: alice.displayName,
      });

      const addTask = async (payload: Record<string, unknown>) => {
        const res = await handleDockyardRoutes(
          new Request(`https://acme.d7.example/api/dockyard/workstreams/${ws.id}/items`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ kind: "task", ...payload }),
          }),
          env,
          alice,
        );
        return res!;
      };

      const step10Res = await addTask({
        title: "Roll out to 10%",
        prompt: "Bump rollout_pct to 10",
        schedule: { triggerKind: "immediate" },
      });
      expect(step10Res.status).toBe(201);
      const { item: step10 } = (await step10Res.json()) as { item: WorkstreamItemRecord };
      expect(step10.schedule?.state).toBe("ready");

      const step50Res = await addTask({
        title: "Roll out to 50%",
        prompt: "Bump rollout_pct to 50",
        schedule: {
          triggerKind: "after_task",
          dependsOnTaskId: step10.id,
          delayMs: oneDayMs,
          avoidWeekends: false,
        },
      });
      expect(step50Res.status).toBe(201);
      const { item: step50 } = (await step50Res.json()) as { item: WorkstreamItemRecord };
      expect(step50.schedule?.state).toBe("waiting");
      expect(step50.schedule?.dueAt).toBeNull();

      const step100Res = await addTask({
        title: "Roll out to 100%",
        prompt: "Bump rollout_pct to 100",
        schedule: {
          triggerKind: "after_task",
          dependsOnTaskId: step50.id,
          delayMs: 0,
        },
      });
      expect(step100Res.status).toBe(201);
      const { item: step100 } = (await step100Res.json()) as { item: WorkstreamItemRecord };
      expect(step100.schedule?.state).toBe("waiting");

      // Cycle detection: step10 cannot depend on step100 or itself
      const cycleRes = await handleDockyardRoutes(
        new Request(
          `https://acme.d7.example/api/dockyard/workstreams/${ws.id}/items/${step10.id}`,
          {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              schedule: { triggerKind: "after_task", dependsOnTaskId: step100.id },
            }),
          },
        ),
        env,
        alice,
      );
      expect(cycleRes?.status).toBe(400);

      // Complete 10% -> arms 50% as scheduled (+24h) and sets alarm; 100% stays waiting
      const complete10Res = await handleDockyardRoutes(
        new Request(
          `https://acme.d7.example/api/dockyard/workstreams/${ws.id}/items/${step10.id}/complete`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ outcomeSummary: "10% canary green for 24h" }),
          },
        ),
        env,
        alice,
      );
      expect(complete10Res?.status).toBe(200);
      const completed10 = (await complete10Res!.json()) as {
        item: WorkstreamItemRecord;
        workstream: WorkstreamSummary;
        activatedTasks: ReadonlyArray<WorkstreamItemRecord>;
      };
      expect(completed10.item.status).toBe("done");
      expect(completed10.item.completedBy?.userId).toBe(alice.userId);
      expect(completed10.item.outcomeSummary).toBe("10% canary green for 24h");
      expect(completed10.activatedTasks).toHaveLength(1);
      expect(completed10.activatedTasks[0]?.id).toBe(step50.id);
      expect(completed10.activatedTasks[0]?.schedule?.state).toBe("scheduled");
      expect(completed10.activatedTasks[0]?.schedule?.dueAt).toBe(baseTime + oneDayMs);
      expect(getScheduledAlarm()).toBe(baseTime + oneDayMs);

      // Advance clock by 24h and fire alarm() -> 50% becomes ready + emits task.due
      vi.setSystemTime(baseTime + oneDayMs + 1);
      await orgDo.alarm();

      expect(aliceSocket.sent.findLast((e) => e.type === "task.due")).toMatchObject({
        type: "task.due",
        task: { item: { id: step50.id, schedule: { state: "ready" } } },
      });

      // Complete 50% -> delayMs=0 immediately transitions 100% to ready + emits task.due
      const complete50Res = await handleDockyardRoutes(
        new Request(
          `https://acme.d7.example/api/dockyard/workstreams/${ws.id}/items/${step50.id}/complete`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ outcomeSummary: "50% steady" }),
          },
        ),
        env,
        alice,
      );
      expect(complete50Res?.status).toBe(200);
      const completed50 = (await complete50Res!.json()) as {
        activatedTasks: ReadonlyArray<WorkstreamItemRecord>;
      };
      expect(completed50.activatedTasks).toHaveLength(1);
      expect(completed50.activatedTasks[0]?.id).toBe(step100.id);
      expect(completed50.activatedTasks[0]?.schedule?.state).toBe("ready");
      expect(aliceSocket.sent.findLast((e) => e.type === "task.due")).toMatchObject({
        type: "task.due",
        task: { item: { id: step100.id, schedule: { state: "ready" } } },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("never auto-selects linked thread workstream for suggestTask, and supports manual file with schedule patch, atomic pending claim, and delete dependency cleanup", async () => {
    const baseTime = Date.UTC(2026, 5, 15, 12, 0, 0);
    vi.useFakeTimers();
    vi.setSystemTime(baseTime);
    try {
      const { orgDo, env, alice, bob, connectLiveSocket } = await createTestOrgHarness();
      const aliceSocket = await connectLiveSocket({
        userId: alice.userId,
        login: alice.githubLogin,
        displayName: alice.displayName,
      });
      const bobSocket = await connectLiveSocket({
        userId: bob.userId,
        login: bob.githubLogin,
        displayName: bob.displayName,
      });

      const ws = await orgDo.createWorkstream({
        title: "Checkout Stream",
        createdByUserId: alice.userId,
      });
      await orgDo.linkWorkstreamThread(ws.id, {
        threadId: "thr_checkout_1",
        environmentId: "env_alice",
        title: "Checkout fix",
        ownerUserId: alice.userId,
        ownerDisplayName: alice.displayName,
      });

      // Even with a linked active workstream, omitting workstreamId is rejected instead of auto-selecting
      const omittedWsRes = await handleDockyardRoutes(
        new Request("https://acme.d7.example/api/dockyard/tasks/suggest", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            title: "Run payment smoke test",
            prompt: "Verify Stripe webhook replay",
            autoFileAfterMs: 6000,
            provenance: {
              filedByKind: "agent",
              source: {
                threadId: "thr_checkout_1",
                environmentId: "env_alice",
                machineLabel: "Alice MacBook",
                threadTitle: "Checkout fix",
                turnId: "turn_1",
              },
            },
          }),
        }),
        env,
        alice,
      );
      expect(omittedWsRes?.status).toBe(400);
      expect(await orgDo.listWorkstreams()).toHaveLength(1);

      // Direct OrgDO.suggestTask call with blank workstreamId also rejects
      await expect(
        orgDo.suggestTask({
          workstreamId: "   ",
          title: "Blank workstream id",
          author: { userId: alice.userId, displayName: alice.displayName, avatarUrl: null },
        }),
      ).rejects.toThrow("workstreamId is required");

      // Suggest with explicit workstreamId targets that workstream
      const suggestRes = await handleDockyardRoutes(
        new Request("https://acme.d7.example/api/dockyard/tasks/suggest", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            workstreamId: ws.id,
            title: "Run payment smoke test",
            prompt: "Verify Stripe webhook replay",
            autoFileAfterMs: 6000,
            provenance: {
              filedByKind: "agent",
              source: {
                threadId: "thr_checkout_1",
                environmentId: "env_alice",
                machineLabel: "Alice MacBook",
                threadTitle: "Checkout fix",
                turnId: "turn_1",
              },
            },
          }),
        }),
        env,
        alice,
      );
      expect(suggestRes?.status).toBe(201);
      const suggested = (await suggestRes!.json()) as {
        item: WorkstreamItemRecord;
        workstream: WorkstreamSummary;
      };
      expect(suggested.workstream.id).toBe(ws.id);
      expect(suggested.item.filingState).toBe("pending");

      // Manual file with schedule patch promotes pending -> filed and applies schedule
      const futureAt = baseTime + 120_000;
      const fileRes = await handleDockyardRoutes(
        new Request(
          `https://acme.d7.example/api/dockyard/workstreams/${ws.id}/items/${suggested.item.id}/file`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              schedule: { triggerKind: "at_time", scheduledAt: futureAt },
            }),
          },
        ),
        env,
        alice,
      );
      expect(fileRes?.status).toBe(200);
      const filed = (await fileRes!.json()) as { item: WorkstreamItemRecord };
      expect(filed.item.filingState).toBe("filed");
      expect(filed.item.autoFileAt).toBeNull();
      expect(filed.item.schedule?.state).toBe("scheduled");
      expect(filed.item.schedule?.dueAt).toBe(futureAt);
      expect(aliceSocket.sent.findLast((e) => e.type === "task.suggestion.removed")).toEqual({
        type: "task.suggestion.removed",
        workstreamId: ws.id,
        itemId: suggested.item.id,
      });

      // Pending suggestion claimed directly by controlling user promotes atomically to filed
      const suggest2Res = await handleDockyardRoutes(
        new Request("https://acme.d7.example/api/dockyard/tasks/suggest", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            workstreamId: ws.id,
            title: "Immediate follow-up",
            autoFileAfterMs: 6000,
          }),
        }),
        env,
        alice,
      );
      const { item: pending2 } = (await suggest2Res!.json()) as { item: WorkstreamItemRecord };
      const claimPendingRes = await handleDockyardRoutes(
        new Request(
          `https://acme.d7.example/api/dockyard/workstreams/${ws.id}/items/${pending2.id}/claim`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ linkedThreadId: "thr_exec_1" }),
          },
        ),
        env,
        alice,
      );
      expect(claimPendingRes?.status).toBe(200);
      const claimedPending = (await claimPendingRes!.json()) as { item: WorkstreamItemRecord };
      expect(claimedPending.item.filingState).toBe("filed");
      expect(claimedPending.item.status).toBe("in_progress");
      expect(claimedPending.item.claim?.linkedThreadId).toBe("thr_exec_1");

      // Dependent waiting task has dependsOnTaskId cleared when upstream filed task is deleted
      const depRes = await handleDockyardRoutes(
        new Request(`https://acme.d7.example/api/dockyard/workstreams/${ws.id}/items`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            kind: "task",
            title: "Post-smoke cleanup",
            schedule: { triggerKind: "after_task", dependsOnTaskId: filed.item.id },
          }),
        }),
        env,
        alice,
      );
      const { item: depTask } = (await depRes!.json()) as { item: WorkstreamItemRecord };
      expect(depTask.schedule?.dependsOnTaskId).toBe(filed.item.id);
      expect(depTask.schedule?.state).toBe("waiting");

      const delRes = await handleDockyardRoutes(
        new Request(
          `https://acme.d7.example/api/dockyard/workstreams/${ws.id}/items/${filed.item.id}`,
          { method: "DELETE" },
        ),
        env,
        alice,
      );
      expect(delRes?.status).toBe(200);
      expect(bobSocket.sent.findLast((e) => e.type === "task.deleted")).toEqual({
        type: "task.deleted",
        workstreamId: ws.id,
        itemId: filed.item.id,
      });
      const wsAfterDelete = await orgDo.getWorkstream(ws.id);
      const updatedDep = wsAfterDelete?.items.find((i) => i.id === depTask.id);
      expect(updatedDep?.schedule?.dependsOnTaskId).toBeNull();
      expect(updatedDep?.schedule?.state).toBe("none");

      // MCP d7_suggest_task sends `summary` (mapped to item.body) and d7_list_tasks filters by workstreamId & status
      const ws2 = await orgDo.createWorkstream({
        title: "Secondary Stream",
        createdByUserId: alice.userId,
      });
      const mcpSuggestRes = await handleDockyardRoutes(
        new Request("https://acme.d7.example/api/dockyard/tasks/suggest", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            workstreamId: ws2.id,
            title: "Clean up stale feature flag",
            summary: "Found unused flag while auditing rollout paths.",
            prompt: "Remove the stale feature flag and update tests.",
            autoFileAfterMs: 0,
          }),
        }),
        env,
        alice,
      );
      expect(mcpSuggestRes?.status).toBe(201);
      const mcpSuggested = (await mcpSuggestRes!.json()) as { item: WorkstreamItemRecord };
      expect(mcpSuggested.item.body).toBe("Found unused flag while auditing rollout paths.");

      const filteredByWsRes = await handleDockyardRoutes(
        new Request(
          `https://acme.d7.example/api/dockyard/tasks?workstreamId=${ws2.id}&status=ready`,
        ),
        env,
        alice,
      );
      expect(filteredByWsRes?.status).toBe(200);
      const filteredByWs = (await filteredByWsRes!.json()) as {
        tasks: ReadonlyArray<OrgPickupableTask>;
      };
      expect(filteredByWs.tasks.map((entry) => entry.item.id)).toEqual([mcpSuggested.item.id]);

      const invalidStatusRes = await handleDockyardRoutes(
        new Request("https://acme.d7.example/api/dockyard/tasks?status=bogus"),
        env,
        alice,
      );
      expect(invalidStatusRes?.status).toBe(400);
    } finally {
      vi.useRealTimers();
    }
  });
});

it("imports existing workstreams once, retaining claims, private reports and pending watches across restarts", async () => {
  const { orgDo, db, env, alice, bob } = await createTestOrgHarness(
    undefined,
    `
    INSERT INTO org_workstreams(id,title,created_by_user_id,created_at,updated_at,participant_user_ids_json,project_repos_json)
    VALUES ('ws_old','Launch','gt:alice',10,20,'["gt:alice"]','["team/app"]');
    INSERT INTO org_workstream_items(id,workstream_id,kind,title,status,author_user_id,author_display_name,created_at,updated_at,claimed_by_user_id,claimed_by_display_name,claimed_at,linked_thread_id)
    VALUES ('item','ws_old','task','Ship','in_progress','gt:alice','Alice',12,20,'gt:alice','Alice',18,'thread');
    INSERT INTO org_workstream_threads(workstream_id,thread_id,title,owner_user_id,owner_display_name,linked_at)
    VALUES ('ws_old','thread','Private launch','gt:alice','Alice',17);
    INSERT INTO org_thread_reports(thread_id,status,finished_at) VALUES ('thread','failed',19);
    INSERT INTO org_workstream_watches(workstream,machine,watcher,owner,login,ongoing,launches,changes,delivery,due)
    VALUES ('ws_old','machine','watcher','gt:alice','alice',1,'["thread"]','[{"topic":"failed"}]','queued',25);
  `,
  );
  const read = async (session: typeof alice) => {
    const res = await handleDockyardMultiplayerRoutes(
      new Request("https://acme.d7.example/api/dockyard/workstreams?include=details&id=ws_old"),
      env,
      session,
    );
    return res!.json();
  };
  expect(await read(alice)).toMatchObject({
    details: [
      {
        workstream: {
          id: "ws_old",
          syncRevision: 0,
          projectRepos: ["team/app"],
          createdAt: 10,
          updatedAt: 20,
        },
        items: [{ id: "item", claim: { linkedThreadId: "thread", claimedAt: 18 } }],
        threads: [{ title: "Private launch", report: { status: "failed", finishedAt: 19 } }],
      },
    ],
  });
  expect(JSON.stringify(await read(bob))).not.toMatch(/Private launch|finishedAt/);
  expect(db.prepare("SELECT delivery,due FROM org_workstream_watches").get()).toEqual({
    delivery: "queued",
    due: 25,
  });
  const updated = await orgDo.updateWorkstream("ws_old", { title: "Shipped" });
  expect(updated?.syncRevision).toBeGreaterThan(0);
  await orgDo.recordWorkstreamThread(alice.userId, "thread", { status: "idle", finishedAt: 30 });
  const restarted = await createTestOrgHarness(db);
  const [current] = await restarted.orgDo.listWorkstreams();
  expect(current?.title).toBe("Shipped");
  expect(current?.syncRevision).toBeGreaterThan(updated!.syncRevision!);
  expect(
    await restarted.orgDo.getWorkstream("ws_old", undefined, {
      owner: "gt:alice",
      machine: "machine",
      watcher: "watcher",
      login: "alice",
    }),
  ).toMatchObject({ watching: true, threads: [{ report: { finishedAt: 30 } }] });
  expect(db.prepare("SELECT title FROM org_workstreams_pre_lunora").get()).toEqual({
    title: "Launch",
  });
});

it("backfills coordinator roles and removes legacy retired coordinator links on startup", async () => {
  const { orgDo, db, alice } = await createTestOrgHarness();
  const ws = await orgDo.createWorkstream({
    title: "Secure Input",
    goal: "Fix leaks",
    createdByUserId: alice.userId,
  });
  await orgDo.linkWorkstreamThread(ws.id, {
    threadId: "member-thread",
    environmentId: "env_alice",
    title: "Fix leak",
    ownerUserId: alice.userId,
    ownerDisplayName: alice.displayName,
  });
  await orgDo.setWorkstreamCoordinator(
    ws.id,
    {
      threadId: "legacy-retired-coord",
      environmentId: "env_alice",
      title: "Secure Input Coordinator",
      ownerUserId: alice.userId,
      ownerDisplayName: alice.displayName,
      ownerAvatarUrl: null,
      ownerLogin: alice.githubLogin,
      machineId: null,
    },
    { userId: alice.userId, userLogin: alice.githubLogin, canWrite: true },
  );
  // Simulate pre-migration state: retired coordinator remained in workstreamThreads with role: null.
  await orgDo.setWorkstreamCoordinator(
    ws.id,
    {
      threadId: `d7:coordinator:${ws.id}:active1`,
      environmentId: "env_alice",
      title: "Secure Input Coordinator",
      ownerUserId: alice.userId,
      ownerDisplayName: alice.displayName,
      ownerAvatarUrl: null,
      ownerLogin: alice.githubLogin,
      machineId: null,
    },
    { userId: alice.userId, userLogin: alice.githubLogin, canWrite: true },
  );
  const legacyLinkedAt = 1_700_000_000_000;
  db.prepare(
    `INSERT INTO workstreamThreads (id, _creationTime, __doc__)
     VALUES (?, ?, ?)`,
  ).run(
    `${ws.id}:legacy-retired-coord`,
    legacyLinkedAt,
    JSON.stringify({
      _id: `${ws.id}:legacy-retired-coord`,
      _creationTime: legacyLinkedAt,
      workstream_id: ws.id,
      thread_id: "legacy-retired-coord",
      environment_id: "env_alice",
      title: "Secure Input Coordinator",
      owner_user_id: alice.userId,
      owner_display_name: alice.displayName,
      branch: "main",
      linked_at: legacyLinkedAt,
    }),
  );
  db.prepare(
    `UPDATE workstreamThreads
     SET __doc__ = json_remove(__doc__, '$.role')
     WHERE id = ?`,
  ).run(`${ws.id}:d7:coordinator:${ws.id}:active1`);
  db.prepare("DELETE FROM _dockyard_migrations WHERE id = ?").run(
    "025_backfill_workstream_coordinator_roles",
  );

  const restarted = await createTestOrgHarness(db);
  const detail = await restarted.orgDo.getWorkstream(ws.id, {
    userId: alice.userId,
    userLogin: alice.githubLogin,
    canWrite: true,
  });
  expect(detail?.workstream.threadCount).toBe(1);
  expect(detail?.threads.map((t) => t.threadId)).toEqual(["member-thread"]);
  expect(detail?.coordinatorThread?.threadId).toBe(`d7:coordinator:${ws.id}:active1`);
  const rawRows = db
    .prepare("SELECT thread_id, role FROM org_workstream_threads WHERE workstream_id = ?")
    .all(ws.id) as Array<{ thread_id: string; role: string | null }>;
  expect(rawRows.map((r) => [r.thread_id, r.role]).sort()).toEqual([
    [`d7:coordinator:${ws.id}:active1`, "coordinator"],
    ["member-thread", null],
  ]);
});

it("enforces coordinator access on merge, preserves promoted members, and retains settled reports on refused auto-replacement", async () => {
  const { orgDo, orgEnv, alice, bob, connectLiveSocket } = await createTestOrgHarness();
  const aliceViewer = { userId: alice.userId, userLogin: alice.githubLogin, canWrite: true };
  const bobViewer = { userId: bob.userId, userLogin: bob.githubLogin, canWrite: true };

  // Target has a private coordinator owned by Alice; Bob cannot open it, so Bob cannot merge into target.
  const target = await orgDo.createWorkstream({
    title: "Target",
    createdByUserId: alice.userId,
    participantUserIds: [alice.userId],
  });
  await orgDo.updateThreadAccess({
    threadId: "priv-target-coord",
    environmentId: "env_alice",
    title: "Target Coordinator",
    actingUserId: alice.userId,
    actingDisplayName: alice.displayName,
    actingAvatarUrl: null,
    actingCanWrite: true,
    actingUserLogin: alice.githubLogin,
    accessMode: "private",
  });
  await orgDo.setWorkstreamCoordinator(
    target.id,
    {
      threadId: "priv-target-coord",
      environmentId: "env_alice",
      title: "Target Coordinator",
      ownerUserId: alice.userId,
      ownerDisplayName: alice.displayName,
      ownerAvatarUrl: null,
      ownerLogin: alice.githubLogin,
      machineId: null,
    },
    aliceViewer,
  );
  const source = await orgDo.createWorkstream({
    title: "Source",
    createdByUserId: bob.userId,
    participantUserIds: [bob.userId],
  });
  // Source has a promoted member thread (linked before becoming coordinator) and a coordinator-only replacement check.
  await orgDo.linkWorkstreamThread(
    source.id,
    {
      threadId: "src-promoted-member",
      environmentId: "env_bob",
      title: "Promoted member",
      ownerUserId: bob.userId,
      ownerDisplayName: bob.displayName,
    },
    bobViewer,
  );
  await orgDo.setWorkstreamCoordinator(
    source.id,
    {
      threadId: "src-promoted-member",
      environmentId: "env_bob",
      title: "Promoted member",
      ownerUserId: bob.userId,
      ownerDisplayName: bob.displayName,
      ownerAvatarUrl: null,
      ownerLogin: bob.githubLogin,
      machineId: null,
    },
    bobViewer,
  );

  // Bob cannot merge source into target because target's coordinator is private to Alice.
  await expect(
    orgDo.mergeWorkstreams(target.id, [source.id], {
      ...bobViewer,
      displayName: bob.displayName,
      avatarUrl: null,
    }),
  ).rejects.toThrow(/cannot open/i);

  // Alice can merge (adding herself to source or with org_collaborate on src-promoted-member),
  // and src-promoted-member transfers as a member thread rather than being dropped.
  await orgDo.updateWorkstreamParticipants(source.id, { addUserIds: [alice.userId] });
  const merged = await orgDo.mergeWorkstreams(target.id, [source.id], {
    ...aliceViewer,
    displayName: alice.displayName,
    avatarUrl: null,
  });
  expect(merged?.threads.map((t) => t.threadId)).toContain("src-promoted-member");
  expect(merged?.coordinatorThread?.threadId).toBe("priv-target-coord");

  // Archiving a workstream with a promoted member broadcasts workstream.threads.updated.
  const archWs = await orgDo.createWorkstream({
    title: "Archive Broadcast",
    createdByUserId: alice.userId,
    participantUserIds: [alice.userId],
  });
  await orgDo.linkWorkstreamThread(
    archWs.id,
    {
      threadId: "arch-member",
      environmentId: "env_alice",
      title: "Member",
      ownerUserId: alice.userId,
      ownerDisplayName: alice.displayName,
    },
    aliceViewer,
  );
  await orgDo.setWorkstreamCoordinator(
    archWs.id,
    {
      threadId: "arch-member",
      environmentId: "env_alice",
      title: "Member",
      ownerUserId: alice.userId,
      ownerDisplayName: alice.displayName,
      ownerAvatarUrl: null,
      ownerLogin: alice.githubLogin,
      machineId: null,
    },
    aliceViewer,
  );
  const live = await connectLiveSocket({
    userId: alice.userId,
    login: alice.githubLogin,
    displayName: alice.displayName,
  });
  await orgDo.updateWorkstream(archWs.id, { status: "archived" });
  const threadUpdates = live.sent.filter(
    (event) => event.type === "workstream.threads.updated" && event.workstreamId === archWs.id,
  );
  expect(threadUpdates).toHaveLength(1);
  expect(
    threadUpdates[0]?.type === "workstream.threads.updated"
      ? threadUpdates[0].threads.map((t) => t.threadId)
      : [],
  ).toEqual(["arch-member"]);

  // Refused provisional auto-replacement keeps the settled previous coordinator's report intact so retries work.
  let shouldStart = false;
  const startedIds: Array<string> = [];
  Object.assign(orgEnv, {
    USER_PROFILE_DO: {
      getByName: () => ({
        machineList: async () => [{ id: "m_alice", label: "Alice", createdAt: 1, lastSeenAt: 1 }],
      }),
    },
    MACHINE_DO: {
      getByName: () => ({
        describe: async () => ({ environmentId: "env_alice", label: "Alice", online: true }),
        workstreamsChanged: async () => undefined,
        retireWorkstreamCoordinator: async () => undefined,
        queueWorkstreamNotice: () => true,
        startWorkstreamCoordinator: async (
          _owner: string,
          payload: { workstreamId: string; threadId: string },
        ) => {
          startedIds.push(payload.threadId);
          return shouldStart
            ? { started: true as const, environmentId: "env_alice" }
            : { started: false as const };
        },
      }),
    },
  });
  const retryWs = await orgDo.createWorkstream({
    title: "Retry Coord",
    createdByUserId: alice.userId,
    participantUserIds: [alice.userId],
  });
  await orgDo.setWorkstreamCoordinator(
    retryWs.id,
    {
      threadId: "settled-coord-1",
      environmentId: "env_alice",
      title: "Retry Coord Coordinator",
      ownerUserId: alice.userId,
      ownerDisplayName: alice.displayName,
      ownerAvatarUrl: null,
      ownerLogin: alice.githubLogin,
      machineId: "m_alice",
    },
    aliceViewer,
  );
  await orgDo.recordWorkstreamThread(alice.userId, "settled-coord-1", {
    status: "settled",
    finishedAt: 100,
  });
  // First task triggers provisional auto-replacement, which is refused by the machine.
  await orgDo.addWorkstreamItem(retryWs.id, {
    kind: "task",
    title: "First task",
    author: { userId: alice.userId, displayName: alice.displayName, avatarUrl: null },
  });
  expect(startedIds).toHaveLength(1);
  const afterRefusal = await orgDo.getWorkstream(retryWs.id, aliceViewer);
  expect(afterRefusal?.coordinatorThread).toMatchObject({
    threadId: "settled-coord-1",
    report: { status: "settled" },
  });

  // Second task retries because settled-coord-1 still has its settled report; acceptance cleans it up.
  shouldStart = true;
  await orgDo.addWorkstreamItem(retryWs.id, {
    kind: "task",
    title: "Second task",
    author: { userId: alice.userId, displayName: alice.displayName, avatarUrl: null },
  });
  expect(startedIds).toHaveLength(2);
  const acceptedId = startedIds[1]!;
  await orgDo.handleCoordinatorStartAccepted(retryWs.id, acceptedId);
  const afterAccept = await orgDo.getWorkstream(retryWs.id, aliceViewer);
  expect(afterAccept?.coordinatorThread?.threadId).toBe(acceptedId);
  expect(afterAccept?.threads).toEqual([]);
});

it("defaults new threads to org_collaborate via ensureDefaultThreadAccess and workstream linking, preserves explicit Private, and persists workstream threadDefaults", async () => {
  const { orgDo, env, alice, carol } = await createTestOrgHarness();

  // Explicit private choice is preserved by ensureDefaultThreadAccess
  await orgDo.updateThreadAccess({
    threadId: "thr_explicit_private",
    environmentId: "env_alice",
    title: "Secret Draft",
    actingUserId: alice.userId,
    actingDisplayName: alice.displayName,
    actingCanWrite: true,
    accessMode: "private",
  });

  const inserted = await orgDo.ensureDefaultThreadAccess({
    environmentId: "env_alice",
    ownerUserId: alice.userId,
    ownerDisplayName: alice.displayName,
    threads: [
      { threadId: "thr_explicit_private", title: "Secret Draft" },
      { threadId: "thr_auto_public", title: "Auto Public Thread" },
    ],
  });
  expect(inserted).toBe(1);

  const privateForCarol = await orgDo.getThreadAccess(
    "thr_explicit_private",
    carol.userId,
    true,
    carol.githubLogin,
  );
  expect(privateForCarol?.myRole).toBe("none");

  const publicForCarol = await orgDo.getThreadAccess(
    "thr_auto_public",
    carol.userId,
    true,
    carol.githubLogin,
  );
  expect(publicForCarol).toMatchObject({
    threadId: "thr_auto_public",
    accessMode: "org_collaborate",
    myRole: "collaborate",
  });

  // Workstream creation & PATCH persist sanitized threadDefaults and allow clearing back to null
  const createRes = await handleDockyardRoutes(
    new Request("https://acme.d7.example/api/dockyard/workstreams", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "Public Launch",
        threadDefaults: {
          accessMode: "org_view",
          envMode: "worktree",
          runtimeMode: "auto-accept-edits",
          modelSelection: {
            instanceId: "codex",
            model: "gpt-5.3-codex",
            effort: "high",
          },
          baseBranch: "main",
          startFromOrigin: true,
        },
      }),
    }),
    env,
    alice,
  );
  expect(createRes?.status).toBe(201);
  const createdBody = (await createRes!.json()) as { workstream: WorkstreamSummary };
  expect(createdBody.workstream.threadDefaults).toEqual({
    accessMode: "org_view",
    envMode: "worktree",
    runtimeMode: "auto-accept-edits",
    modelSelection: {
      instanceId: "codex",
      model: "gpt-5.3-codex",
      effort: "high",
    },
    baseBranch: "main",
    startFromOrigin: true,
  });

  // Linking a thread without an explicit access row defaults it to org_collaborate
  const linkRes = await handleDockyardRoutes(
    new Request(
      `https://acme.d7.example/api/dockyard/workstreams/${createdBody.workstream.id}/threads`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          threadId: "thr_ws_default_public",
          environmentId: "env_alice",
          title: "Default Public Link",
        }),
      },
    ),
    env,
    alice,
  );
  expect(linkRes?.status).toBe(200);
  const wsDefaultAccess = await orgDo.getThreadAccess(
    "thr_ws_default_public",
    carol.userId,
    true,
    carol.githubLogin,
  );
  expect(wsDefaultAccess).toMatchObject({
    accessMode: "org_collaborate",
    myRole: "collaborate",
  });

  // Clearing threadDefaults with null resets it cleanly
  const patchRes = await handleDockyardRoutes(
    new Request(`https://acme.d7.example/api/dockyard/workstreams/${createdBody.workstream.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ threadDefaults: null }),
    }),
    env,
    alice,
  );
  expect(patchRes?.status).toBe(200);
  const patchedBody = (await patchRes!.json()) as { workstream: WorkstreamSummary };
  expect(patchedBody.workstream.threadDefaults).toBeNull();
});

it("remembers coordinatorModelSelection on workstreams across edits, stops, and auto-start without waking watchers", async () => {
  const { orgDo, orgEnv, env, alice } = await createTestOrgHarness();
  const autoStarted: Array<{
    readonly workstreamId: string;
    readonly modelSelection?: unknown;
  }> = [];
  const machineDo = {
    getByName: () => ({
      describe: async () => ({
        online: true,
        environmentId: "env_alice",
        label: "Alice Mac",
        threads: [],
      }),
      retireWorkstreamCoordinator: async () => undefined,
      startWorkstreamCoordinator: async (
        _owner: string,
        input: { readonly workstreamId: string; readonly modelSelection?: unknown },
      ) => {
        autoStarted.push({
          workstreamId: input.workstreamId,
          modelSelection: input.modelSelection,
        });
        return { started: true as const, environmentId: "env_alice" };
      },
      queueWorkstreamNotice: () => true,
    }),
  };
  const userProfileDo = {
    getByName: () => ({
      machineList: async () => [{ id: "m_alice", label: "Alice Mac", createdAt: 1, lastSeenAt: 1 }],
    }),
  };
  Object.assign(orgEnv, { MACHINE_DO: machineDo, USER_PROFILE_DO: userProfileDo });
  const envWithMachines = {
    ...env,
    MACHINE_DO: machineDo,
    USER_PROFILE_DO: userProfileDo,
  } as unknown as typeof env;

  const initialSelection = {
    instanceId: "codex",
    model: "gpt-6.3-astra",
    options: [
      { id: "reasoningEffort", value: "high" },
      { id: "serviceTier", value: "standard" },
    ],
  };

  const createRes = await handleDockyardRoutes(
    new Request("https://acme.d7.example/api/dockyard/workstreams", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "L0 Falsim",
        coordinatorModelSelection: initialSelection,
      }),
    }),
    envWithMachines,
    alice,
  );
  expect(createRes?.status).toBe(201);
  const created = (await createRes!.json()) as { workstream: WorkstreamSummary };
  expect(created.workstream.coordinatorModelSelection).toEqual(initialSelection);

  const wsId = created.workstream.id;
  const eventsBeforePatch = orgDo.listWorkstreamEvents(wsId, {
    userId: alice.userId,
    userLogin: alice.githubLogin,
    canWrite: true,
  });

  const updatedSelection = {
    instanceId: "claudeAgent",
    model: "claude-opus-4-6",
    options: [
      { id: "reasoningEffort", value: "max" },
      { id: "fastMode", value: false },
    ],
  };
  const patchRes = await handleDockyardRoutes(
    new Request(`https://acme.d7.example/api/dockyard/workstreams/${wsId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ coordinatorModelSelection: updatedSelection }),
    }),
    envWithMachines,
    alice,
  );
  expect(patchRes?.status).toBe(200);
  const patched = (await patchRes!.json()) as { workstream: WorkstreamSummary };
  expect(patched.workstream.coordinatorModelSelection).toEqual(updatedSelection);

  // Changing only coordinatorModelSelection must not emit a noisy workstream.updated watcher event.
  const eventsAfterPatch = orgDo.listWorkstreamEvents(wsId, {
    userId: alice.userId,
    userLogin: alice.githubLogin,
    canWrite: true,
  });
  expect(eventsAfterPatch?.latestSeq).toBe(eventsBeforePatch?.latestSeq);

  // Auto-starting the coordinator forwards the remembered workstream model selection to the machine.
  await orgDo.addWorkstreamItem(wsId, {
    kind: "check",
    title: "CI passes",
    body: "",
    status: "failing",
    author: { userId: alice.userId, displayName: alice.displayName, avatarUrl: null },
  });
  expect(autoStarted).toContainEqual({
    workstreamId: wsId,
    modelSelection: updatedSelection,
  });

  // Assigning a coordinator with a new modelSelection updates the remembered selection, and stopping preserves it.
  const assignSelection = {
    instanceId: "codex",
    model: "gpt-6.3-astra",
    options: [
      { id: "reasoningEffort", value: "xhigh" },
      { id: "serviceTier", value: "fast" },
    ],
  };
  const assignRes = await handleDockyardRoutes(
    new Request(`https://acme.d7.example/api/dockyard/workstreams/${wsId}/coordinator`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        threadId: "coord-remembered-1",
        environmentId: "env_alice",
        modelSelection: assignSelection,
      }),
    }),
    envWithMachines,
    alice,
  );
  expect(assignRes?.status).toBe(200);
  const assigned = (await assignRes!.json()) as { workstream: WorkstreamSummary };
  expect(assigned.workstream.coordinatorModelSelection).toEqual(assignSelection);

  const stopRes = await handleDockyardRoutes(
    new Request(`https://acme.d7.example/api/dockyard/workstreams/${wsId}/coordinator`, {
      method: "DELETE",
    }),
    envWithMachines,
    alice,
  );
  expect(stopRes?.status).toBe(200);
  const stopped = (await stopRes!.json()) as { workstream: WorkstreamSummary };
  expect(stopped.workstream.coordinator).toBeNull();
  expect(stopped.workstream.coordinatorModelSelection).toEqual(assignSelection);

  // Malformed non-null coordinatorModelSelection returns 400 and preserves the saved preference.
  const emptyPatchRes = await handleDockyardRoutes(
    new Request(`https://acme.d7.example/api/dockyard/workstreams/${wsId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ coordinatorModelSelection: {} }),
    }),
    envWithMachines,
    alice,
  );
  expect(emptyPatchRes?.status).toBe(400);

  const badInstancePatchRes = await handleDockyardRoutes(
    new Request(`https://acme.d7.example/api/dockyard/workstreams/${wsId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        coordinatorModelSelection: { instanceId: "bad id", model: "gpt-6.3-astra" },
      }),
    }),
    envWithMachines,
    alice,
  );
  expect(badInstancePatchRes?.status).toBe(400);

  const preservedDetail = await orgDo.getWorkstream(wsId, {
    userId: alice.userId,
    userLogin: alice.githubLogin,
    canWrite: true,
  });
  expect(preservedDetail?.workstream.coordinatorModelSelection).toEqual(assignSelection);

  // Explicit null clears the saved preference cleanly.
  const clearPatchRes = await handleDockyardRoutes(
    new Request(`https://acme.d7.example/api/dockyard/workstreams/${wsId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ coordinatorModelSelection: null }),
    }),
    envWithMachines,
    alice,
  );
  expect(clearPatchRes?.status).toBe(200);
  const cleared = (await clearPatchRes!.json()) as { workstream: WorkstreamSummary };
  expect(cleared.workstream.coordinatorModelSelection).toBeNull();
});

it("tracks server-side machine online/offline status strictly per owner without cross-user broadcast", async () => {
  const { orgDo, orgEnv, env, alice, bob, connectLiveSocket } = await createTestOrgHarness();

  const aliceInitialSocket = await connectLiveSocket({
    userId: alice.userId,
    login: alice.githubLogin,
    displayName: alice.displayName,
  });
  const bobSocket = await connectLiveSocket({
    userId: bob.userId,
    login: bob.githubLogin,
    displayName: bob.displayName,
  });

  await orgDo.handleMachineConnectivityChanged(alice.userId, "m_mac", true, {
    environmentId: "env_mac",
    label: "Ramon's MacBook Pro",
    kind: "host",
    seq: 2,
  });

  // Alice receives her own machine status; Bob never sees Alice's machines.
  expect(aliceInitialSocket.sent).toContainEqual({
    type: "machine.status",
    machine: expect.objectContaining({
      machineId: "m_mac",
      environmentId: "env_mac",
      ownerUserId: alice.userId,
      label: "Ramon's MacBook Pro",
      online: true,
    }),
  });
  expect(
    bobSocket.sent.some(
      (event) =>
        (event as { type?: string; machine?: { ownerUserId?: string } }).type ===
          "machine.status" &&
        (event as { machine?: { ownerUserId?: string } }).machine?.ownerUserId === alice.userId,
    ),
  ).toBe(false);

  // Out-of-order lower sequence number is ignored.
  await orgDo.handleMachineConnectivityChanged(alice.userId, "m_mac", false, {
    environmentId: "env_mac",
    label: "Ramon's MacBook Pro",
    kind: "host",
    seq: 1,
  });
  expect(await orgDo.listMachineStatuses(alice.userId)).toContainEqual(
    expect.objectContaining({
      machineId: "m_mac",
      ownerUserId: alice.userId,
      online: true,
    }),
  );

  // Newer sequence applies cleanly and goes only to Alice.
  await orgDo.handleMachineConnectivityChanged(alice.userId, "m_mac", false, {
    environmentId: "env_mac",
    label: "Ramon's MacBook Pro",
    kind: "host",
    seq: 3,
  });

  expect(aliceInitialSocket.sent).toContainEqual({
    type: "machine.status",
    machine: expect.objectContaining({
      machineId: "m_mac",
      environmentId: "env_mac",
      ownerUserId: alice.userId,
      label: "Ramon's MacBook Pro",
      online: false,
    }),
  });

  // Two org members with the same environmentId do not collide, and each sees only their own.
  await orgDo.handleMachineConnectivityChanged(bob.userId, "m_bob_mac", true, {
    environmentId: "env_mac",
    label: "Bob's MacBook Pro",
    kind: "host",
    seq: 1,
  });
  const aliceOnlyStatuses = await orgDo.listMachineStatuses(alice.userId);
  expect(aliceOnlyStatuses?.every((m) => m.ownerUserId === alice.userId)).toBe(true);
  const bobOnlyStatuses = await orgDo.listMachineStatuses(bob.userId);
  expect(bobOnlyStatuses?.every((m) => m.ownerUserId === bob.userId)).toBe(true);

  const bothStatuses = await orgDo.listMachineStatuses();
  expect(bothStatuses).toContainEqual(
    expect.objectContaining({
      machineId: "m_mac",
      ownerUserId: alice.userId,
      online: false,
    }),
  );
  expect(bothStatuses).toContainEqual(
    expect.objectContaining({
      machineId: "m_bob_mac",
      ownerUserId: bob.userId,
      online: true,
    }),
  );

  // Connecting with live USER_PROFILE_DO + MACHINE_DO bindings reconciles before registering
  // the socket so frame 0 is always `snapshot`, never a `machine.status` delta.
  Object.assign(orgEnv, {
    USER_PROFILE_DO: {
      getByName: () => ({
        machineList: async () => [
          { id: "m_mac", linked_at: "2026-12-28T00:00:00Z" },
          { id: "m_alice_new", linked_at: "2026-12-28T00:00:01Z" },
        ],
      }),
    },
    MACHINE_DO: {
      getByName: (id: string) => ({
        describe: async () =>
          id === "m_alice_new"
            ? {
                environmentId: "env_alice_new",
                label: "Alice Studio",
                online: true,
                protocol: 3,
                statusSeq: 1,
              }
            : {
                environmentId: "env_mac",
                label: "Ramon's MacBook Pro",
                online: false,
                protocol: 3,
                statusSeq: 3,
              },
      }),
    },
  });

  const aliceSocket = await connectLiveSocket({
    userId: alice.userId,
    login: alice.githubLogin,
    displayName: alice.displayName,
  });
  const initialSnapshot = aliceSocket.sent[0] as {
    type: string;
    machineStatuses?: Array<{
      machineId: string;
      environmentId: string;
      ownerUserId: string;
      online: boolean;
      label: string | null;
    }>;
  };
  expect(initialSnapshot.type).toBe("snapshot");
  expect(initialSnapshot.machineStatuses?.every((m) => m.ownerUserId === alice.userId)).toBe(true);
  expect(initialSnapshot.machineStatuses).toContainEqual(
    expect.objectContaining({
      machineId: "m_alice_new",
      environmentId: "env_alice_new",
      label: "Alice Studio",
      online: true,
    }),
  );

  // Unlink removes the row and notifies only the owner, and preserves a tombstone
  // so stale notifications with older sequence numbers cannot resurrect the machine.
  await orgDo.handleMachineConnectivityChanged(bob.userId, "m_bob_mac", false, {
    environmentId: "env_mac",
    kind: "both",
    seq: 2,
    removed: true,
  });
  expect(bobSocket.sent).toContainEqual({
    type: "machine.removed",
    machineId: "m_bob_mac",
    ownerUserId: bob.userId,
    environmentId: "env_mac",
  });
  await orgDo.handleMachineConnectivityChanged(bob.userId, "m_bob_mac", true, {
    environmentId: "env_mac",
    label: "Bob's MacBook Pro",
    kind: "host",
    seq: 1,
  });
  expect((await orgDo.listMachineStatuses())?.some((m) => m.machineId === "m_bob_mac")).toBe(false);

  // Removing a member retires their machine statuses, closes their live sockets, and denies status GET.
  await orgDo.setMemberStatus(alice.userId, "removed");
  expect(aliceSocket.closed).toBe(true);
  // Inactive/removed member cannot re-insert machine status.
  await orgDo.handleMachineConnectivityChanged(alice.userId, "m_mac", true, {
    environmentId: "env_mac",
    label: "Ramon's MacBook Pro",
    kind: "host",
    seq: 10,
  });
  expect((await orgDo.listMachineStatuses())?.some((m) => m.ownerUserId === alice.userId)).toBe(
    false,
  );

  const removedAliceStatusRes = await handleDockyardRoutes(
    new Request("https://acme.d7.example/api/dockyard/machines/status", { method: "GET" }),
    env,
    alice,
  );
  expect(removedAliceStatusRes?.status).toBe(403);

  const statusRes = await handleDockyardRoutes(
    new Request("https://acme.d7.example/api/dockyard/machines/status", { method: "GET" }),
    env,
    bob,
  );
  expect(statusRes?.status).toBe(200);
  const bobStatusBody = (await statusRes!.json()) as {
    machines: Array<{ ownerUserId: string }>;
  };
  expect(bobStatusBody.machines.every((m) => m.ownerUserId === bob.userId)).toBe(true);

  // MachineDO statusSeq survives shell upload pruning and stays monotonic across disconnect.
  const machineState = createDurableObjectState();
  const machineDo = new MachineDO(machineState, env);
  machineDo.enroll(bob.userId);
  const hostWs = await upgradeSocket(() =>
    machineDo.fetch(new Request("https://host.internal/?id=env_bob_seq&label=Bob%20Mac")),
  );
  const seqAfterConnect = machineDo.describe(bob.userId)?.statusSeq ?? 0;
  expect(seqAfterConnect).toBeGreaterThan(0);
  const shellBody = new TextEncoder().encode(
    JSON.stringify({ projects: [], threads: [], archivedThreads: [] }),
  ).buffer;
  machineDo.save("env_bob_seq", "shell", "1", shellBody, []);
  expect(machineDo.describe(bob.userId)?.statusSeq).toBe(seqAfterConnect);
  machineDo.webSocketClose(hostWs as unknown as WebSocket);
  expect(machineDo.describe(bob.userId)?.statusSeq).toBeGreaterThan(seqAfterConnect);
});

it("does not reactivate removed members during forge sync, supports >100 members, evicts cached orgs, and reconciles domain-mapped orgs", async () => {
  const removedCachedOrgs: Array<{ userId: string; orgId: string }> = [];
  const verifiedEmailsByUser = new Map<string, ReadonlyArray<string>>([
    ["gh:domain_user", ["dev@company.example"]],
    ["gh:former_employee", ["former@gmail.com"]],
  ]);
  const { orgDo, orgEnv } = await createTestOrgHarness();
  Object.assign(orgEnv, {
    WAITLIST_ALLOWED_DOMAINS: "company.example",
    WAITLIST_DOMAIN_ORGS: "company.example=acme",
    USER_PROFILE_DO: {
      getByName: (userId: string) => ({
        getVerifiedEmails: async () => verifiedEmailsByUser.get(userId) ?? [],
        removeCachedOrg: async (orgId: string) => {
          removedCachedOrgs.push({ userId, orgId });
        },
      }),
    },
  });

  await orgDo.upsertMember({
    userId: "gh:removed_caller",
    githubLogin: "removed_caller",
    displayName: "Removed Caller",
    role: "member",
    roles: ["member"],
    permissions: ["threads:write"],
    status: "active",
  });
  await orgDo.upsertMember({
    userId: "gh:domain_user",
    githubLogin: "domain_user",
    displayName: "Domain User",
    role: "member",
    roles: ["member"],
    permissions: ["threads:write"],
    status: "active",
  });
  await orgDo.upsertMember({
    userId: "gh:former_employee",
    githubLogin: "former_employee",
    displayName: "Former Employee",
    role: "member",
    roles: ["member"],
    permissions: ["threads:write"],
    status: "active",
  });

  // Complete forge list with 120 members (>100) that omits gh:removed_caller and gh:former_employee.
  const forgeMembers = Array.from({ length: 120 }, (_, i) => ({
    externalId: String(1000 + i),
    userId: `gh:${1000 + i}`,
    login: `member_${i}`,
    displayName: `Member ${i}`,
    avatarUrl: null,
    profileUrl: `https://github.com/member_${i}`,
    role: "member" as const,
  }));

  await orgDo.syncMembersFromForge(forgeMembers, {
    complete: true,
    preserveExisting: false,
    domainMappedOrgLogin: "acme",
  });

  expect(await orgDo.isActiveMember("gh:removed_caller")).toBe(false);
  expect(await orgDo.isActiveMember("gh:former_employee")).toBe(false);
  // Verified @company.example member is retained in the domain-mapped org.
  expect(await orgDo.isActiveMember("gh:domain_user")).toBe(true);
  expect(await orgDo.isActiveMember("gh:1119")).toBe(true);
  // Removed users had the org evicted from their UserProfileDO cache.
  expect(removedCachedOrgs.map((entry) => entry.userId)).toEqual(
    expect.arrayContaining(["gh:former_employee", "gh:removed_caller"]),
  );
  expect(removedCachedOrgs.some((entry) => entry.userId === "gh:domain_user")).toBe(false);
});

it("migrates account preferences once and keeps device and machine state out of browser sync", async () => {
  const { UserProfileDO } = await import("../durable-objects/user-profile-do.ts");
  const { alice } = await createTestOrgHarness();
  const state = createDurableObjectState();
  state.storage.sql.exec(
    "CREATE TABLE client_preferences (name TEXT PRIMARY KEY, value_json TEXT NOT NULL)",
  );
  state.storage.sql.exec(
    `INSERT INTO client_preferences VALUES ('wordWrap','false'), ('voiceMicrophone','"desk"'), ('cloud_machine_opt_out','true')`,
  );
  let ready = Promise.resolve();
  Object.assign(state, {
    blockConcurrencyWhile(fn: () => Promise<void>) {
      ready = fn();
      return ready;
    },
  });
  const profile = new UserProfileDO(state, {} as AppEnv);
  await ready;
  const env = { USER_PROFILE_DO: { getByName: () => profile } } as unknown as AppEnv;
  const request = (account: string) =>
    new Request("https://d7.example/api/dockyard/preferences", {
      method: "POST",
      headers: { Origin: "https://d7.example", "X-D7-Account": account },
      body: JSON.stringify({
        seed: { wordWrap: true, language: "fr" },
        voiceMicrophone: "other",
        loadBalancingWeights: { pc: 3 },
        cloud_machine_opt_out: false,
        foldBackgroundUpdates: true,
      }),
    });
  const session = { ...alice, sessionMethod: "browser-session-cookie" as const };
  expect((await handleDockyardRoutes(request("other"), env, session))?.status).toBe(403);
  expect((await handleDockyardRoutes(request(alice.userId), env, alice))?.status).toBe(403);
  const response = await handleDockyardRoutes(request(alice.userId), env, session);
  expect(await response?.json()).toEqual({
    wordWrap: false,
    language: "fr",
    foldBackgroundUpdates: true,
  });
  await profile.clientPreferences({ wordWrap: true });
  const reopened = new UserProfileDO(state, {} as AppEnv);
  await ready;
  expect(await reopened.clientPreferences({})).toEqual({
    wordWrap: true,
    language: "fr",
    foldBackgroundUpdates: true,
    cloud_machine_opt_out: true,
  });
});

it("revokes logout sessions across all organizations and closes live WebSockets in every org", async () => {
  const { handleAuthRoutes } = await import("../http/auth-routes.ts");
  const { readSessionFromRequest, sealSessionCookie } = await import("./session.ts");
  const { UserProfileDO } = await import("../durable-objects/user-profile-do.ts");

  const harnessA = await createTestOrgHarness();
  harnessA.db.exec("UPDATE org_profile SET org_id = 'org_a', slug = 'orga', name = 'Org A'");
  const harnessB = await createTestOrgHarness();
  harnessB.db.exec("UPDATE org_profile SET org_id = 'org_b', slug = 'orgb', name = 'Org B'");
  const profileState = createDurableObjectState();
  let profileReady: Promise<void> = Promise.resolve();
  Object.assign(profileState, {
    blockConcurrencyWhile(fn: () => Promise<void> | void) {
      profileReady = Promise.resolve(fn());
      return profileReady;
    },
  });
  const profileDo = new UserProfileDO(profileState, {} as AppEnv);
  await profileReady;

  const sharedSessionId = "ses_multi_org_logout";
  const orgMap = new Map([
    ["org_a", harnessA.orgDo],
    ["org_b", harnessB.orgDo],
  ]);

  const sharedEnv = {
    SESSION_SECRET: "test-session-secret-at-least-32-bytes!!",
    CREDENTIAL_ENCRYPTION_KEY: "test-cred-key-at-least-32-bytes-long!!",
    BASE_DOMAIN: "d7.example",
    ORG_DO: { getByName: (id: string) => orgMap.get(id)! },
    USER_PROFILE_DO: { getByName: () => profileDo },
  } as unknown as AppEnv;

  Object.assign(harnessA.orgEnv, { USER_PROFILE_DO: sharedEnv.USER_PROFILE_DO });
  Object.assign(harnessB.orgEnv, { USER_PROFILE_DO: sharedEnv.USER_PROFILE_DO });

  const wsA = await harnessA.connectLiveSocket({
    userId: harnessA.alice.userId,
    login: harnessA.alice.githubLogin,
    displayName: harnessA.alice.displayName,
    sessionId: sharedSessionId,
  });
  const wsB = await harnessB.connectLiveSocket({
    userId: harnessB.alice.userId,
    login: harnessB.alice.githubLogin,
    displayName: harnessB.alice.displayName,
    sessionId: sharedSessionId,
  });
  await profileDo.recordSessionOrg(sharedSessionId, "org_a");
  await profileDo.recordSessionOrg(sharedSessionId, "org_b");

  const { cookie } = await sealSessionCookie(
    sharedEnv,
    {
      sessionId: sharedSessionId,
      userId: harnessA.alice.userId,
      orgId: "org_a",
      orgSlug: "orga",
      orgName: "Org A",
      role: "admin",
      githubLogin: harnessA.alice.githubLogin,
      displayName: harnessA.alice.displayName,
      avatarUrl: null,
      email: null,
      authProvider: "github",
    },
    true,
  );

  const orgARecord = {
    orgId: "org_a",
    slug: "orga",
    name: "Org A",
    isPersonal: false,
    ownerUserId: harnessA.alice.userId,
    createdAt: 1,
    updatedAt: 1,
  };
  const orgBRecord = {
    orgId: "org_b",
    slug: "orgb",
    name: "Org B",
    isPersonal: false,
    ownerUserId: harnessB.alice.userId,
    createdAt: 1,
    updatedAt: 1,
  };

  // Before logout, session cookie is valid in both Org A and Org B.
  expect(
    await readSessionFromRequest(
      new Request("https://orga.d7.example/api/dockyard/context", { headers: { Cookie: cookie } }),
      sharedEnv,
      orgARecord,
    ),
  ).not.toBeNull();
  expect(
    await readSessionFromRequest(
      new Request("https://orgb.d7.example/api/dockyard/context", { headers: { Cookie: cookie } }),
      sharedEnv,
      orgBRecord,
    ),
  ).not.toBeNull();

  // Logging out in Org A must revoke the session and close live sockets in BOTH Org A and Org B.
  const logoutRes = await handleAuthRoutes(
    new Request("https://orga.d7.example/api/auth/logout", {
      method: "POST",
      headers: {
        Cookie: cookie,
        Origin: "https://orga.d7.example",
      },
    }),
    sharedEnv,
    orgARecord,
  );
  expect(logoutRes?.status).toBe(303);
  expect(wsA.closed).toBe(true);
  expect(wsB.closed).toBe(true);
  expect(await profileDo.isSessionRevoked(sharedSessionId)).toBe(true);

  expect(
    await readSessionFromRequest(
      new Request("https://orgb.d7.example/api/dockyard/context", { headers: { Cookie: cookie } }),
      sharedEnv,
      orgBRecord,
    ),
  ).toBeNull();
});

it("wakes cross-user workstream watchers on PR state changes, thread settled/unsettled, enforces visibility and thread/event filters, and coalesces updates", async () => {
  const { orgDo, orgEnv, env, alice, bob, carol } = await createTestOrgHarness();
  await orgDo.upsertMember({ userId: bob.userId, role: bob.role, permissions: bob.permissions });
  await orgDo.upsertMember({
    userId: carol.userId,
    role: carol.role,
    permissions: carol.permissions,
  });
  const aliceKey = "A".repeat(43);
  const bobKey = "B".repeat(43);
  const carolKey = "C".repeat(43);
  const aliceMachineId = (await requestingMachineId(
    new Request("https://acme.d7.example/", {
      headers: { Authorization: `D7-Machine ${aliceKey}` },
    }),
  ))!;
  const bobMachineId = (await requestingMachineId(
    new Request("https://acme.d7.example/", {
      headers: { Authorization: `D7-Machine ${bobKey}` },
    }),
  ))!;
  const carolMachineId = (await requestingMachineId(
    new Request("https://acme.d7.example/", {
      headers: { Authorization: `D7-Machine ${carolKey}` },
    }),
  ))!;

  const aliceState = createDurableObjectState();
  const bobState = createDurableObjectState();
  const carolState = createDurableObjectState();
  let aliceMachine!: InstanceType<typeof MachineDO>;
  let bobMachine!: InstanceType<typeof MachineDO>;
  let carolMachine!: InstanceType<typeof MachineDO>;

  const machinesByName: Record<string, () => InstanceType<typeof MachineDO>> = {
    [aliceMachineId]: () => aliceMachine,
    [bobMachineId]: () => bobMachine,
    [carolMachineId]: () => carolMachine,
  };
  const sharedEnv = {
    ...env,
    ORG_DO: { getByName: () => orgDo },
    USER_PROFILE_DO: {
      getByName: (userId: string) => ({
        machineList: async () =>
          userId === alice.userId
            ? [{ id: aliceMachineId, linked_at: "2026-01-01T00:00:00Z" }]
            : userId === bob.userId
              ? [{ id: bobMachineId, linked_at: "2026-01-01T00:00:00Z" }]
              : [{ id: carolMachineId, linked_at: "2026-01-01T00:00:00Z" }],
        listCachedOrgs: async () => [{ orgId: "org_acme" }],
      }),
    },
    MACHINE_DO: {
      getByName: (name: string) => {
        const getter = machinesByName[name];
        if (!getter) throw new Error(`Unknown machine ${name}`);
        return getter();
      },
    },
  } as unknown as typeof env;

  aliceMachine = new MachineDO(aliceState, sharedEnv);
  bobMachine = new MachineDO(bobState, sharedEnv);
  carolMachine = new MachineDO(carolState, sharedEnv);
  aliceMachine.enroll(alice.userId);
  bobMachine.enroll(bob.userId);
  carolMachine.enroll(carol.userId);
  Object.assign(orgEnv, {
    USER_PROFILE_DO: sharedEnv.USER_PROFILE_DO,
    MACHINE_DO: sharedEnv.MACHINE_DO,
  });

  const aliceHost = await upgradeSocket(() =>
    aliceMachine.fetch(new Request("https://host.internal/?id=env_alice&label=AliceMac")),
  );
  const bobHost = await upgradeSocket(() =>
    bobMachine.fetch(new Request("https://host.internal/?id=env_bob&label=BobMac")),
  );
  const carolHost = await upgradeSocket(() =>
    carolMachine.fetch(new Request("https://host.internal/?id=env_carol&label=CarolMac")),
  );
  const aliceSocket = await upgradeSocket(() =>
    aliceMachine.fetch(new Request("https://threads.internal/?id=env_alice")),
  );
  const bobSocket = await upgradeSocket(() =>
    bobMachine.fetch(new Request("https://threads.internal/?id=env_bob")),
  );
  const carolSocket = await upgradeSocket(() =>
    carolMachine.fetch(new Request("https://threads.internal/?id=env_carol")),
  );
  for (const [m, sock] of [
    [aliceMachine, aliceSocket],
    [bobMachine, bobSocket],
    [carolMachine, carolSocket],
  ] as const) {
    m.webSocketMessage(
      sock as unknown as WebSocket,
      encodeMachineFrame({ type: "hello", protocol: 3 }),
    );
  }

  const deliveriesFor = (sock: typeof bobSocket, threadId?: string) =>
    sock.sent
      .map((raw) => decodeCloudFrame(raw))
      .filter(
        (frame): frame is Extract<ReturnType<typeof decodeCloudFrame>, { type: "deliver" }> =>
          frame.type === "deliver" &&
          (threadId === undefined || frame.delivery.threadId === threadId),
      );

  const ackDeliveries = (machine: InstanceType<typeof MachineDO>, sock: typeof bobSocket) => {
    for (const raw of sock.sent) {
      const frame = decodeCloudFrame(raw);
      if (frame.type === "deliver") {
        machine.webSocketMessage(
          sock as unknown as WebSocket,
          encodeMachineFrame({
            type: "delivered",
            deliveryId: frame.delivery.id,
            outcome: { type: "accepted", sequence: 1 },
          }),
        );
      }
    }
  };

  let clock = 1_700_500_000_000;
  using _clock = vi.spyOn(Date, "now").mockImplementation(() => clock);

  const ws = await orgDo.createWorkstream({
    title: "Cross-Repo Release",
    goal: "Track sibling PRs across repos until merged",
    createdByUserId: alice.userId,
    participantUserIds: [alice.userId, bob.userId],
  });
  // Alice links two threads on aliceMachineId; Bob is a participant and can see them, Carol cannot.
  await orgDo.linkWorkstreamThread(ws.id, {
    threadId: "alice-pr-thread",
    environmentId: "env_alice",
    title: "Backend PR",
    ownerUserId: alice.userId,
    ownerDisplayName: alice.displayName,
  });
  await orgDo.linkWorkstreamThread(ws.id, {
    threadId: "alice-other-thread",
    environmentId: "env_alice",
    title: "Unrelated Thread",
    ownerUserId: alice.userId,
    ownerDisplayName: alice.displayName,
  });

  // Establish initial working baseline on alice-pr-thread with no PRs yet.
  await orgDo.recordWorkstreamThread(
    alice.userId,
    "alice-pr-thread",
    {
      status: "working",
      finishedAt: null,
      about: { title: "Backend PR", branch: "feat/backend", pullRequests: [] },
    },
    aliceMachineId,
  );
  await orgDo.recordWorkstreamThread(
    alice.userId,
    "alice-other-thread",
    {
      status: "idle",
      finishedAt: clock,
      about: { title: "Unrelated Thread", branch: "chore/other", pullRequests: [] },
    },
    aliceMachineId,
  );

  // Bob subscribes via d7_select on bobMachineId filtered to alice-pr-thread and PR/lifecycle events.
  const callTool = async (
    body: Record<string, unknown>,
    viewer: typeof bob,
    threadId: string,
    machineKey: string,
  ) =>
    handleDockyardRoutes(
      new Request(`https://acme.d7.example${DOCKYARD_THREAD_TOOLS_PATH}`, {
        method: "POST",
        headers: {
          Authorization: `D7-Machine ${machineKey}`,
          "X-D7-Thread-Id": threadId,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      }),
      sharedEnv,
      { ...viewer, sessionMethod: "machine-proxy" },
    );

  // Invalid filter values are rejected with 400 on BOTH MCP thread tools and HTTP PUT /watch.
  const badEventsRes = await callTool(
    {
      name: "d7_select",
      arguments: { action: "add", workstreamId: ws.id, events: ["invalid-category"] },
    },
    bob,
    "bob-coord",
    bobKey,
  );
  expect(badEventsRes?.status).toBe(400);

  const putWatch = (body: string, viewer = bob, threadId = "bob-coord", machineKey = bobKey) =>
    handleDockyardRoutes(
      new Request(`https://acme.d7.example/api/dockyard/workstreams/${ws.id}/watch`, {
        method: "PUT",
        headers: {
          Authorization: `D7-Machine ${machineKey}`,
          "X-D7-Thread-Id": threadId,
          "Content-Type": "application/json",
        },
        body,
      }),
      sharedEnv,
      { ...viewer, sessionMethod: "machine-proxy" },
    );
  expect((await putWatch("{invalid json"))?.status).toBe(400);
  expect((await putWatch(JSON.stringify({ events: ["bogus"] })))?.status).toBe(400);
  expect((await putWatch(JSON.stringify({ extra: true })))?.status).toBe(400);
  // Empty body preserves backwards-compatible watch-all.
  expect((await putWatch(""))?.status).toBe(200);

  // Queue a note on Bob's unfiltered watch, then narrow the watch before flush:
  // the pending note must be reconciled away and NOT delivered!
  await orgDo.addWorkstreamItem(ws.id, {
    kind: "note",
    title: "Queued before narrowing",
    author: { userId: alice.userId, displayName: alice.displayName, avatarUrl: null },
  });

  // Narrow Bob's watch to alice-pr-thread and PR/lifecycle events (cross-user, cross-machine).
  const bobWatchRes = await callTool(
    {
      name: "d7_select",
      arguments: {
        action: "add",
        workstreamId: ws.id,
        threadIds: ["alice-pr-thread"],
        events: ["pr", "lifecycle"],
      },
    },
    bob,
    "bob-coord",
    bobKey,
  );
  expect(bobWatchRes?.status).toBe(200);
  expect(await bobWatchRes!.json()).toMatchObject({
    watching: true,
    watchThreadIds: ["alice-pr-thread"],
    watchEvents: ["pr", "lifecycle"],
  });

  // Carol (not a participant) also watches the workstream — she must NEVER see Alice's private thread wakes.
  await orgDo.setWorkstreamWatch(
    ws.id,
    {
      machine: carolMachineId,
      watcher: "carol-coord",
      owner: carol.userId,
      login: carol.githubLogin,
    },
    true,
  );

  // 1. Workstream item note (both queued-before-narrowing & new) & unrelated thread completion must NOT wake Bob.
  await orgDo.addWorkstreamItem(ws.id, {
    kind: "note",
    title: "Routine note",
    author: { userId: alice.userId, displayName: alice.displayName, avatarUrl: null },
  });
  await orgDo.recordWorkstreamThread(
    alice.userId,
    "alice-other-thread",
    {
      status: "settled",
      finishedAt: clock,
      about: { title: "Unrelated Thread", branch: "chore/other", pullRequests: [] },
    },
    aliceMachineId,
  );
  // Routine run finish on alice-pr-thread is category "status", NOT in Bob's ["pr", "lifecycle"].
  clock += 1_000;
  await orgDo.recordWorkstreamThread(
    alice.userId,
    "alice-pr-thread",
    {
      status: "idle",
      finishedAt: clock,
      about: { title: "Backend PR", branch: "feat/backend", pullRequests: [] },
    },
    aliceMachineId,
  );
  clock += 20_000;
  await orgDo.alarm();
  expect(deliveriesFor(bobSocket, "bob-coord")).toHaveLength(0);

  // 2. PR opened (draft) -> ready for review -> MERGED while alice-pr-thread is STILL OPEN!
  const prBase = {
    url: "https://github.com/semistrict/d7/pull/456",
    repository: "semistrict/d7",
    number: 456,
    title: "Cross-repo backend",
    state: "open" as const,
    isDraft: true,
    checks: "pending" as const,
    review: null,
  };
  clock += 1_000;
  await orgDo.recordWorkstreamThread(
    alice.userId,
    "alice-pr-thread",
    {
      status: "idle",
      finishedAt: clock - 21_000,
      about: { title: "Backend PR", branch: "feat/backend", pullRequests: [prBase] },
    },
    aliceMachineId,
  );
  // Rapidly convert draft -> ready and merge within the same 15s debounce window -> coalesced into one wake!
  clock += 2_000;
  await orgDo.recordWorkstreamThread(
    alice.userId,
    "alice-pr-thread",
    {
      status: "idle",
      finishedAt: clock - 23_000,
      about: {
        title: "Backend PR",
        branch: "feat/backend",
        pullRequests: [{ ...prBase, isDraft: false }],
      },
    },
    aliceMachineId,
  );
  clock += 2_000;
  await orgDo.recordWorkstreamThread(
    alice.userId,
    "alice-pr-thread",
    {
      status: "idle",
      finishedAt: clock - 25_000,
      about: {
        title: "Backend PR",
        branch: "feat/backend",
        pullRequests: [{ ...prBase, isDraft: false, state: "merged" }],
      },
    },
    aliceMachineId,
  );
  clock += 16_000;
  await orgDo.alarm();

  const bobPrWakes = deliveriesFor(bobSocket, "bob-coord");
  expect(bobPrWakes).toHaveLength(1);
  expect(bobPrWakes[0]!.delivery.text).toContain("d7_select with remove");
  expect(bobPrWakes[0]!.delivery.text).toContain("pr.opened");
  expect(bobPrWakes[0]!.delivery.text).toContain("pr.state_changed");
  // Queued offline wake stays opaque (no private PR state/title/URL embedded); Bob reads full detail via events API.
  expect(bobPrWakes[0]!.delivery.text).not.toContain('"prState"');
  expect(bobPrWakes[0]!.delivery.text).not.toContain("Cross-repo backend");
  const bobEvents = orgDo.listWorkstreamEvents(ws.id, {
    userId: bob.userId,
    userLogin: bob.githubLogin,
    canWrite: true,
  });
  expect(
    bobEvents?.events.some((e) => e.type === "pr.state_changed" && e.payload?.state === "merged"),
  ).toBe(true);
  ackDeliveries(bobMachine, bobSocket);

  // If Alice's machine refuses the direct PR merge notice after local settlement, Bob must NOT get a duplicate wake!
  const alicePrDeliveries = deliveriesFor(aliceSocket, "alice-pr-thread");
  expect(alicePrDeliveries.length).toBeGreaterThanOrEqual(1);
  const mergedDirect = alicePrDeliveries.at(-1)!;
  aliceMachine.webSocketMessage(
    aliceSocket as unknown as WebSocket,
    encodeMachineFrame({
      type: "delivered",
      deliveryId: mergedDirect.delivery.id,
      outcome: { type: "refused", reason: "it is no longer waiting." },
    }),
  );
  await aliceState.background();
  clock += 20_000;
  await orgDo.alarm();
  expect(deliveriesFor(bobSocket, "bob-coord")).toHaveLength(1);

  // Carol never sees wakes for Alice's private thread.
  const carolThreadWakes = deliveriesFor(carolSocket, "carol-coord").filter((f) =>
    f.delivery.text.includes("alice-pr-thread"),
  );
  expect(carolThreadWakes).toHaveLength(0);

  // 3. Thread settled -> archived -> unarchived (archived -> settled) -> unsettled (even with fromWatch: true!).
  clock += 1_000;
  await orgDo.recordWorkstreamThread(
    alice.userId,
    "alice-pr-thread",
    {
      status: "settled",
      finishedAt: clock - 42_000,
      about: {
        title: "Backend PR",
        branch: "feat/backend",
        pullRequests: [{ ...prBase, isDraft: false, state: "merged" }],
      },
    },
    aliceMachineId,
  );
  clock += 16_000;
  await orgDo.alarm();
  const afterSettle = deliveriesFor(bobSocket, "bob-coord");
  expect(afterSettle).toHaveLength(2);
  expect(afterSettle[1]!.delivery.text).toContain('"topic":"settled"');
  ackDeliveries(bobMachine, bobSocket);

  // Archive while settled, then unarchive (reports archived -> settled) -> must report "unarchived", not "settled"!
  clock += 1_000;
  await orgDo.recordWorkstreamThread(
    alice.userId,
    "alice-pr-thread",
    {
      status: "archived",
      finishedAt: clock - 59_000,
      about: {
        title: "Backend PR",
        branch: "feat/backend",
        pullRequests: [{ ...prBase, isDraft: false, state: "merged" }],
      },
    },
    aliceMachineId,
  );
  clock += 16_000;
  await orgDo.alarm();
  const afterArchive = deliveriesFor(bobSocket, "bob-coord");
  expect(afterArchive).toHaveLength(3);
  expect(afterArchive[2]!.delivery.text).toContain('"topic":"archived"');
  ackDeliveries(bobMachine, bobSocket);

  clock += 1_000;
  await orgDo.recordWorkstreamThread(
    alice.userId,
    "alice-pr-thread",
    {
      status: "settled",
      finishedAt: clock - 76_000,
      about: {
        title: "Backend PR",
        branch: "feat/backend",
        pullRequests: [{ ...prBase, isDraft: false, state: "merged" }],
      },
    },
    aliceMachineId,
  );
  clock += 16_000;
  await orgDo.alarm();
  const afterUnarchiveSettled = deliveriesFor(bobSocket, "bob-coord");
  expect(afterUnarchiveSettled).toHaveLength(4);
  expect(afterUnarchiveSettled[3]!.delivery.text).toContain('"topic":"unarchived"');
  ackDeliveries(bobMachine, bobSocket);

  clock += 1_000;
  await orgDo.recordWorkstreamThread(
    alice.userId,
    "alice-pr-thread",
    {
      status: "idle",
      finishedAt: clock - 93_000,
      fromWatch: true,
      about: {
        title: "Backend PR",
        branch: "feat/backend",
        pullRequests: [{ ...prBase, isDraft: false, state: "merged" }],
      },
    },
    aliceMachineId,
  );
  clock += 16_000;
  await orgDo.alarm();
  const afterUnsettle = deliveriesFor(bobSocket, "bob-coord");
  expect(afterUnsettle).toHaveLength(5);
  expect(afterUnsettle[4]!.delivery.text).toContain('"topic":"unsettled"');
  ackDeliveries(bobMachine, bobSocket);

  // 4. Visibility revoked during debounce window suppresses delivery at flush, AND recalls queued offline deliveries!
  clock += 1_000;
  await orgDo.recordWorkstreamThread(
    alice.userId,
    "alice-pr-thread",
    {
      status: "archived",
      finishedAt: clock - 110_000,
      about: {
        title: "Backend PR",
        branch: "feat/backend",
        pullRequests: [{ ...prBase, isDraft: false, state: "merged" }],
      },
    },
    aliceMachineId,
  );
  await orgDo.updateWorkstreamParticipants(ws.id, { removeUserIds: [bob.userId] });
  clock += 16_000;
  await orgDo.alarm();
  expect(deliveriesFor(bobSocket, "bob-coord")).toHaveLength(5);

  // 5. Unwatching cleans up the watch row cleanly.
  const unwatchRes = await callTool(
    { name: "d7_select", arguments: { action: "remove", workstreamId: ws.id } },
    bob,
    "bob-coord",
    bobKey,
  );
  expect(unwatchRes?.status).toBe(200);
  expect(await unwatchRes!.json()).toEqual({ workstreamId: ws.id, watching: false });

  // 6. PR closure on an open thread that settles during debounce still triggers coordinator auto-start!
  const wsClosed = await orgDo.createWorkstream({
    title: "Closed PR Auto-Start",
    createdByUserId: alice.userId,
  });
  await orgDo.linkWorkstreamThread(wsClosed.id, {
    threadId: "alice-close-thread",
    environmentId: "env_alice",
    title: "Close PR Thread",
    ownerUserId: alice.userId,
    ownerDisplayName: alice.displayName,
  });
  const closePr = {
    url: "https://github.com/semistrict/d7/pull/999",
    repository: "semistrict/d7",
    number: 999,
    title: "Will be closed",
    state: "open" as const,
    isDraft: false,
    checks: "passing" as const,
    review: null,
  };
  await orgDo.recordWorkstreamThread(
    alice.userId,
    "alice-close-thread",
    {
      status: "idle",
      finishedAt: clock,
      about: { title: "Close PR Thread", branch: "feat/close", pullRequests: [closePr] },
    },
    aliceMachineId,
  );
  clock += 1_000;
  // PR closes while thread is still open -> direct PR notice queued, coordinator not started yet.
  await orgDo.recordWorkstreamThread(
    alice.userId,
    "alice-close-thread",
    {
      status: "idle",
      finishedAt: clock - 1_000,
      about: {
        title: "Close PR Thread",
        branch: "feat/close",
        pullRequests: [{ ...closePr, state: "closed" }],
      },
    },
    aliceMachineId,
  );
  // Thread settles during the 15s debounce window before flush.
  clock += 2_000;
  await orgDo.recordWorkstreamThread(
    alice.userId,
    "alice-close-thread",
    {
      status: "settled",
      finishedAt: clock,
      about: {
        title: "Close PR Thread",
        branch: "feat/close",
        pullRequests: [{ ...closePr, state: "closed" }],
      },
    },
    aliceMachineId,
  );
  clock += 16_000;
  await orgDo.alarm();
  const startCoordFrames = aliceSocket.sent
    .map((raw) => decodeCloudFrame(raw))
    .filter((f) => f.type === "start-coordinator" && f.workstreamId === wsClosed.id);
  expect(startCoordFrames).toHaveLength(1);

  // 7. Refused "closed → open" (reopen) PR notice must NOT trigger coordinator auto-start.
  const wsReopen = await orgDo.createWorkstream({
    title: "Reopen PR No Auto-Start",
    createdByUserId: alice.userId,
  });
  await orgDo.linkWorkstreamThread(wsReopen.id, {
    threadId: "alice-reopen-thread",
    environmentId: "env_alice",
    title: "Reopen PR Thread",
    ownerUserId: alice.userId,
    ownerDisplayName: alice.displayName,
  });
  await orgDo.handlePrNoticeRefused(
    wsReopen.id,
    "alice-reopen-thread",
    `Pull request update for workstream "${wsReopen.id}":\n- [https://github.com/semistrict/d7/pull/1000] PR semistrict/d7#1000 closed → open\n`,
    false,
  );
  const reopenCoordFrames = aliceSocket.sent
    .map((raw) => decodeCloudFrame(raw))
    .filter((f) => f.type === "start-coordinator" && f.workstreamId === wsReopen.id);
  expect(reopenCoordFrames).toHaveLength(0);

  // 8. Re-registering the same threadIds filter before debounce preserves pending unlink wakes.
  const wsUnlink = await orgDo.createWorkstream({
    title: "Unlink Filter Re-register",
    createdByUserId: alice.userId,
    participantUserIds: [alice.userId, bob.userId],
  });
  await orgDo.linkWorkstreamThread(wsUnlink.id, {
    threadId: "unlink-target",
    environmentId: "env_alice",
    title: "Unlink Target",
    ownerUserId: alice.userId,
    ownerDisplayName: alice.displayName,
  });
  await orgDo.setWorkstreamWatch(
    wsUnlink.id,
    {
      machine: bobMachineId,
      watcher: "bob-unlink-coord",
      owner: bob.userId,
      login: bob.githubLogin,
    },
    true,
    { threadIds: ["unlink-target"], events: ["lifecycle"] },
  );
  await orgDo.unlinkWorkstreamThread(wsUnlink.id, "unlink-target");
  // Re-register the identical watch before debounce expires -> unlink wake must still deliver.
  await orgDo.setWorkstreamWatch(
    wsUnlink.id,
    {
      machine: bobMachineId,
      watcher: "bob-unlink-coord",
      owner: bob.userId,
      login: bob.githubLogin,
    },
    true,
    { threadIds: ["unlink-target"], events: ["lifecycle"] },
  );
  clock += 16_000;
  await orgDo.alarm();
  expect(deliveriesFor(bobSocket, "bob-unlink-coord")).toHaveLength(1);
  expect(deliveriesFor(bobSocket, "bob-unlink-coord")[0]!.delivery.text).toContain(
    "thread.unlinked",
  );

  // 9. Cross-workstream team removal recalls affected offline notice on B without dropping unaffected owner wakes on B.
  const wsShareA = await orgDo.createWorkstream({
    title: "Shared A",
    createdByUserId: alice.userId,
    participantUserIds: [alice.userId],
    participantTeamIds: ["gt_team_core_eng"], // includes alice & bob
  });
  const wsShareB = await orgDo.createWorkstream({
    title: "Shared B",
    createdByUserId: carol.userId,
    participantUserIds: [carol.userId],
  });
  await orgDo.linkWorkstreamThread(wsShareA.id, {
    threadId: "shared-ab-thread",
    environmentId: "env_alice",
    title: "Shared AB",
    ownerUserId: alice.userId,
    ownerDisplayName: alice.displayName,
  });
  await orgDo.linkWorkstreamThread(wsShareB.id, {
    threadId: "shared-ab-thread",
    environmentId: "env_alice",
    title: "Shared AB",
    ownerUserId: alice.userId,
    ownerDisplayName: alice.displayName,
  });
  // Bob watches B (access to shared-ab-thread comes ONLY from gt_team_core_eng on A).
  // Alice (thread owner, not a participant of B) also watches B.
  await orgDo.setWorkstreamWatch(
    wsShareB.id,
    { machine: bobMachineId, watcher: "bob-b-watch", owner: bob.userId, login: bob.githubLogin },
    true,
    { events: ["pr"] },
  );
  await orgDo.setWorkstreamWatch(
    wsShareB.id,
    {
      machine: aliceMachineId,
      watcher: "alice-b-watch",
      owner: alice.userId,
      login: alice.githubLogin,
    },
    true,
    { events: ["pr"] },
  );
  // Disconnect Bob's and Alice's sockets so flushed notices queue offline in MachineDO.
  bobSocket.close();
  aliceSocket.close();
  const sharedAbPr = {
    url: "https://github.com/semistrict/d7/pull/1001",
    repository: "semistrict/d7",
    number: 1001,
    title: "Shared AB PR",
    state: "open" as const,
    isDraft: false,
    checks: "pending" as const,
    review: null,
  };
  await orgDo.recordWorkstreamThread(
    alice.userId,
    "shared-ab-thread",
    {
      status: "settled",
      finishedAt: clock,
      about: { title: "Shared AB", branch: "feat/ab", pullRequests: [sharedAbPr] },
    },
    aliceMachineId,
  );
  clock += 1_000;
  await orgDo.recordWorkstreamThread(
    alice.userId,
    "shared-ab-thread",
    {
      status: "settled",
      finishedAt: clock,
      about: {
        title: "Shared AB",
        branch: "feat/ab",
        pullRequests: [{ ...sharedAbPr, checks: "failing" }],
      },
    },
    aliceMachineId,
  );
  clock += 16_000;
  await orgDo.alarm();
  const queuedNoticeIds = (st: ReturnType<typeof createDurableObjectState>, threadId: string) =>
    st.storage.sql
      .exec<{ id: string }>("SELECT id FROM deliveries WHERE thread_id = ?", threadId)
      .toArray();
  expect(queuedNoticeIds(bobState, "bob-b-watch")).toHaveLength(1);
  expect(queuedNoticeIds(aliceState, "alice-b-watch")).toHaveLength(1);

  // Removing gt_team_core_eng from A must recall Bob's queued notice on B, while preserving Alice's!
  await orgDo.updateWorkstreamParticipants(wsShareA.id, { removeTeamIds: ["gt_team_core_eng"] });
  expect(queuedNoticeIds(bobState, "bob-b-watch")).toHaveLength(0);
  expect(queuedNoticeIds(aliceState, "alice-b-watch")).toHaveLength(1);

  aliceHost.close();
  bobHost.close();
  carolHost.close();
  aliceSocket.close();
  bobSocket.close();
  carolSocket.close();
});

it("persists, updates, clears, and filters workstream task priorities over HTTP routes", async () => {
  const { orgDo, env, alice: session } = await createTestOrgHarness();

  const ws = await orgDo.createWorkstream({
    title: "Security Minder",
    createdByUserId: session.userId,
  });

  // Create tasks with urgent, high, and default (null) priority.
  const createUrgent = await handleDockyardMultiplayerRoutes(
    new Request(`https://acme.d7.example/api/dockyard/workstreams/${ws.id}/items`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        kind: "task",
        title: "Fix bash command injection",
        body: "Escape absPath in read tool",
        priority: "urgent",
      }),
    }),
    env,
    session,
  );
  expect(createUrgent?.status).toBe(201);
  const urgentBody = (await createUrgent?.json()) as { item: WorkstreamItemRecord };
  expect(urgentBody.item.priority).toBe("urgent");

  const createUnprioritized = await handleDockyardMultiplayerRoutes(
    new Request(`https://acme.d7.example/api/dockyard/workstreams/${ws.id}/items`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        kind: "task",
        title: "Audit preview timeouts",
        status: "review",
      }),
    }),
    env,
    session,
  );
  expect(createUnprioritized?.status).toBe(201);
  const unprioritizedBody = (await createUnprioritized?.json()) as { item: WorkstreamItemRecord };
  expect(unprioritizedBody.item.priority).toBeNull();

  // Reject invalid priority and priority on non-task items.
  const badPriority = await handleDockyardMultiplayerRoutes(
    new Request(`https://acme.d7.example/api/dockyard/workstreams/${ws.id}/items`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "task", title: "Bad", priority: "critical" }),
    }),
    env,
    session,
  );
  expect(badPriority?.status).toBe(400);

  const noteWithPriority = await handleDockyardMultiplayerRoutes(
    new Request(`https://acme.d7.example/api/dockyard/workstreams/${ws.id}/items`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "note", title: "Note", priority: "high" }),
    }),
    env,
    session,
  );
  expect(noteWithPriority?.status).toBe(400);

  // Filter GET /api/dockyard/tasks by priority, status (review), and search.
  const byUrgent = await handleDockyardMultiplayerRoutes(
    new Request(`https://acme.d7.example/api/dockyard/tasks?workstreamId=${ws.id}&priority=urgent`),
    env,
    session,
  );
  expect(byUrgent?.status).toBe(200);
  const urgentTasks = (await byUrgent!.json()) as { tasks: ReadonlyArray<OrgPickupableTask> };
  expect(urgentTasks.tasks.map((t) => t.item.id)).toEqual([urgentBody.item.id]);

  const byReviewAndNone = await handleDockyardMultiplayerRoutes(
    new Request(
      `https://acme.d7.example/api/dockyard/tasks?workstreamId=${ws.id}&status=review&priority=none&search=timeouts`,
    ),
    env,
    session,
  );
  expect(byReviewAndNone?.status).toBe(200);
  const reviewTasks = (await byReviewAndNone!.json()) as {
    tasks: ReadonlyArray<OrgPickupableTask>;
  };
  expect(reviewTasks.tasks.map((t) => t.item.id)).toEqual([unprioritizedBody.item.id]);

  // Update priority and then clear back to null.
  const setHigh = await handleDockyardMultiplayerRoutes(
    new Request(
      `https://acme.d7.example/api/dockyard/workstreams/${ws.id}/items/${unprioritizedBody.item.id}`,
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ priority: "high" }),
      },
    ),
    env,
    session,
  );
  expect(setHigh?.status).toBe(200);
  const highUpdated = (await setHigh!.json()) as { item: WorkstreamItemRecord };
  expect(highUpdated.item.priority).toBe("high");

  const clearPriority = await handleDockyardMultiplayerRoutes(
    new Request(
      `https://acme.d7.example/api/dockyard/workstreams/${ws.id}/items/${unprioritizedBody.item.id}`,
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ priority: null }),
      },
    ),
    env,
    session,
  );
  expect(clearPriority?.status).toBe(200);
  const clearedUpdated = (await clearPriority!.json()) as { item: WorkstreamItemRecord };
  expect(clearedUpdated.item.priority).toBeNull();

  // Long search tokens (>50 bytes, where Cloudflare DO SQLite LIKE would throw) work cleanly via instr().
  const longToken = "apps/cloud/src/workstreams/very_long_file_path_over_fifty_bytes.ts";
  const createLong = await handleDockyardMultiplayerRoutes(
    new Request(`https://acme.d7.example/api/dockyard/workstreams/${ws.id}/items`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        kind: "task",
        title: `Inspect ${longToken}`,
        priority: "low",
      }),
    }),
    env,
    session,
  );
  expect(createLong?.status).toBe(201);
  const longCreated = (await createLong!.json()) as { item: WorkstreamItemRecord };
  const byLongToken = await handleDockyardMultiplayerRoutes(
    new Request(
      `https://acme.d7.example/api/dockyard/tasks?workstreamId=${ws.id}&search=${encodeURIComponent(longToken)}`,
    ),
    env,
    session,
  );
  expect(byLongToken?.status).toBe(200);
  const longMatches = (await byLongToken!.json()) as { tasks: ReadonlyArray<OrgPickupableTask> };
  expect(longMatches.tasks.map((t) => t.item.id)).toEqual([longCreated.item.id]);
});

it("computes workstream watch holds for explicit watches and launches while excluding passive coordinator watches", async () => {
  const { orgDo, orgEnv, env, alice, bob, carol } = await createTestOrgHarness();
  const machineId = "machine-holds";
  const machineState = createDurableObjectState();
  const machine = new MachineDO(machineState, env);
  machine.enroll(alice.userId);
  Object.assign(orgEnv, { MACHINE_DO: { getByName: () => machine } });

  const ws = await orgDo.createWorkstream({
    title: "Falsim coverage & exploration improvements",
    createdByUserId: alice.userId,
    participantUserIds: [alice.userId],
  });

  // Assigning a coordinator does not create a blocking watch hold on its own.
  await orgDo.setWorkstreamCoordinator(
    ws.id,
    {
      threadId: "coord-thread",
      environmentId: "env_alice",
      title: "Coordinator",
      ownerUserId: alice.userId,
      ownerDisplayName: alice.displayName,
      ownerAvatarUrl: null,
      ownerLogin: alice.githubLogin,
      machineId,
    },
    { userId: alice.userId, userLogin: alice.githubLogin, canWrite: true },
  );
  expect(await orgDo.workstreamWatchHoldsOf(alice.userId, machineId)).toEqual([]);

  // Calling d7_select with threadIds creates an active hold with the filtered summary.
  await orgDo.setWorkstreamWatch(
    ws.id,
    {
      machine: machineId,
      watcher: "watcher-thread",
      owner: alice.userId,
      login: alice.githubLogin,
    },
    true,
    { threadIds: ["t1", "t2", "t3", "t4"] },
  );
  const watcherHolds = await orgDo.workstreamWatchHoldsOf(alice.userId, machineId);
  expect(watcherHolds).toEqual([
    expect.objectContaining({
      threadId: "watcher-thread",
      hold: expect.objectContaining({
        id: expect.stringMatching(new RegExp(`^workstream-watch:${ws.id}:.+`)),
        summary: "Watching 4 threads in Falsim coverage & exploration improvements",
      }),
    }),
  ]);
  const watcherHoldGen = watcherHolds[0]!.hold.id.split(":").at(-1)!;

  // Linking a launched thread with followLaunch creates a launch watch hold for the launcher.
  await orgDo.linkWorkstreamThread(
    ws.id,
    {
      threadId: "launched-child",
      environmentId: "env_alice",
      title: "Child task",
      ownerUserId: alice.userId,
      ownerDisplayName: alice.displayName,
      followLaunch: true,
    },
    { userId: alice.userId, userLogin: alice.githubLogin, canWrite: true },
    {
      machine: machineId,
      watcher: "launcher-thread",
      owner: alice.userId,
      login: alice.githubLogin,
    },
  );
  expect(await orgDo.workstreamWatchHoldsOf(alice.userId, machineId)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        threadId: "watcher-thread",
        hold: expect.objectContaining({
          summary: "Watching 4 threads in Falsim coverage & exploration improvements",
        }),
      }),
      expect.objectContaining({
        threadId: "launcher-thread",
        hold: expect.objectContaining({
          summary: "Watching 1 launched thread in Falsim coverage & exploration improvements",
          threads: [
            {
              threadId: "launched-child",
              environmentId: "env_alice",
              title: "Child task",
            },
          ],
        }),
      }),
    ]),
  );

  const launcher = {
    machine: machineId,
    watcher: "launcher-thread",
    owner: alice.userId,
    login: alice.githubLogin,
  };
  await orgDo.setWorkstreamWatch(ws.id, launcher, true, { events: ["pr"] });
  await orgDo.setWorkstreamWatch(ws.id, launcher, false);
  expect(
    (await orgDo.workstreamWatchHoldsOf(alice.userId, machineId)).find(
      (entry) => entry.threadId === launcher.watcher,
    )?.hold,
  ).toMatchObject({
    launchOnly: true,
    threads: [expect.objectContaining({ threadId: "launched-child" })],
  });

  // Non-participant viewers see org-visible threads and have private threads redacted from watch hold targets.
  const carolMachineId = "machine-holds-carol";
  await orgDo.updateThreadAccess({
    threadId: "launched-child",
    actingUserId: alice.userId,
    actingDisplayName: alice.displayName,
    actingCanWrite: true,
    actingUserLogin: alice.githubLogin,
    environmentId: "env_alice",
    title: "Child task",
    accessMode: "org_view",
  });
  await orgDo.updateThreadAccess({
    threadId: "private-bob-thread",
    actingUserId: bob.userId,
    actingDisplayName: bob.displayName,
    actingCanWrite: true,
    actingUserLogin: bob.githubLogin,
    environmentId: "env_bob",
    title: "Secret roadmap",
    accessMode: "private",
  });
  await orgDo.linkWorkstreamThread(
    ws.id,
    {
      threadId: "private-bob-thread",
      environmentId: "env_bob",
      title: "Secret roadmap",
      ownerUserId: bob.userId,
      ownerDisplayName: bob.displayName,
    },
    { userId: bob.userId, userLogin: bob.githubLogin, canWrite: true },
  );
  await orgDo.setWorkstreamWatch(
    ws.id,
    {
      machine: carolMachineId,
      watcher: "carol-privacy-watcher",
      owner: carol.userId,
      login: carol.githubLogin,
    },
    true,
    { threadIds: ["private-bob-thread", "launched-child"] },
  );
  const privacyHolds = await orgDo.workstreamWatchHoldsOf(carol.userId, carolMachineId);
  const privacyHold = privacyHolds.find(
    (entry) => entry.threadId === "carol-privacy-watcher",
  )?.hold;
  expect(privacyHold?.threads).toEqual([
    {
      threadId: "launched-child",
      environmentId: "env_alice",
      title: "Child task",
    },
  ]);
  await orgDo.setWorkstreamWatch(
    ws.id,
    {
      machine: carolMachineId,
      watcher: "carol-privacy-watcher",
      owner: carol.userId,
      login: carol.githubLogin,
    },
    false,
  );

  // Releasing with a stale generation is a no-op; releasing with the live generation stops the watch.
  await orgDo.releaseWorkstreamWatchHold(ws.id, alice.userId, machineId, "watcher-thread", "stale");
  expect((await orgDo.workstreamWatchHoldsOf(alice.userId, machineId)).length).toBe(2);
  await orgDo.releaseWorkstreamWatchHold(
    ws.id,
    alice.userId,
    machineId,
    "watcher-thread",
    watcherHoldGen,
  );
  const afterRelease = await orgDo.workstreamWatchHoldsOf(alice.userId, machineId);
  expect(afterRelease.map((entry) => entry.threadId)).toEqual(["launcher-thread"]);

  // A coordinator that launches a child gets a hold, and releasing it preserves its passive coordinator watch.
  await orgDo.linkWorkstreamThread(
    ws.id,
    {
      threadId: "coord-child",
      environmentId: "env_alice",
      title: "Coord child",
      ownerUserId: alice.userId,
      ownerDisplayName: alice.displayName,
      followLaunch: true,
    },
    { userId: alice.userId, userLogin: alice.githubLogin, canWrite: true },
    {
      machine: machineId,
      watcher: "coord-thread",
      owner: alice.userId,
      login: alice.githubLogin,
    },
  );
  const holdsAfterCoordLaunch = await orgDo.workstreamWatchHoldsOf(alice.userId, machineId);
  const coordHold = holdsAfterCoordLaunch.find((entry) => entry.threadId === "coord-thread")?.hold;
  expect(coordHold?.summary).toBe(
    "Watching 1 launched thread in Falsim coverage & exploration improvements",
  );
  const coordHoldGen = coordHold!.id.split(":").at(-1)!;
  await orgDo.releaseWorkstreamWatchHold(
    ws.id,
    alice.userId,
    machineId,
    "coord-thread",
    coordHoldGen,
  );
  expect(
    (await orgDo.workstreamWatchHoldsOf(alice.userId, machineId)).find(
      (entry) => entry.threadId === "coord-thread",
    ),
  ).toBeUndefined();
  // Passive coordinator subscription remains active in org_workstream_watches (ongoing = 1).
  const coordDetail = await orgDo.getWorkstream(
    ws.id,
    { userId: alice.userId, userLogin: alice.githubLogin, canWrite: true },
    { machine: machineId, watcher: "coord-thread", owner: alice.userId, login: alice.githubLogin },
  );
  expect(coordDetail).toMatchObject({ watching: true, outstandingLaunches: 0 });

  // Renewing an explicit watch mints a fresh hold generation so an older Stop retry never deletes it.
  await orgDo.setWorkstreamWatch(
    ws.id,
    {
      machine: machineId,
      watcher: "watcher-thread",
      owner: alice.userId,
      login: alice.githubLogin,
    },
    true,
  );
  const watcherHoldsBefore = await orgDo.workstreamWatchHoldsOf(alice.userId, machineId);
  const oldWatcherHold = watcherHoldsBefore.find(
    (entry) => entry.threadId === "watcher-thread",
  )?.hold;
  expect(oldWatcherHold).toBeDefined();
  const oldWatcherGen = oldWatcherHold!.id.split(":").at(-1)!;
  await orgDo.setWorkstreamWatch(
    ws.id,
    {
      machine: machineId,
      watcher: "watcher-thread",
      owner: alice.userId,
      login: alice.githubLogin,
    },
    true,
  );
  const renewedWatcherHold = (await orgDo.workstreamWatchHoldsOf(alice.userId, machineId)).find(
    (entry) => entry.threadId === "watcher-thread",
  )?.hold;
  expect(renewedWatcherHold).toBeDefined();
  expect(renewedWatcherHold!.id).not.toBe(oldWatcherHold!.id);
  await orgDo.releaseWorkstreamWatchHold(
    ws.id,
    alice.userId,
    machineId,
    "watcher-thread",
    oldWatcherGen,
  );
  expect(
    (await orgDo.workstreamWatchHoldsOf(alice.userId, machineId)).find(
      (entry) => entry.threadId === "watcher-thread",
    )?.hold.id,
  ).toBe(renewedWatcherHold!.id);

  // Archiving the workstream clears all remaining watch holds.
  await orgDo.updateWorkstream(ws.id, { status: "archived" });
  expect(await orgDo.workstreamWatchHoldsOf(alice.userId, machineId)).toEqual([]);
});

it("suppresses self-triggered organize/interrupt wakes, coordinator noise, observed events, draft hydration, and completed-workstream wakes", async () => {
  const { orgDo, orgEnv, env, alice, bob } = await createTestOrgHarness();
  await orgDo.upsertMember({ userId: bob.userId, role: bob.role, permissions: bob.permissions });
  const baseNow = 1_700_600_000_000;
  let clock = baseNow;
  using _clock = vi.spyOn(Date, "now").mockImplementation(() => clock);

  const mkMachine = async (
    user: typeof alice,
    machineId: string,
    envId: string,
    machineKey: string,
  ) => {
    const state = createDurableObjectState();
    const machineEnv = {
      ...env,
      ORG_DO: { getByName: () => orgDo },
      USER_PROFILE_DO: {
        getByName: () => ({
          machineList: async () => [{ id: machineId, linked_at: "2026-01-01T00:00:00Z" }],
          listCachedOrgs: async () => [{ orgId: "org_acme" }],
        }),
      },
      MACHINE_DO: { getByName: () => machine },
    } as unknown as typeof env;
    const machine = new MachineDO(state, machineEnv);
    machine.enroll(user.userId);
    const host = await upgradeSocket(() =>
      machine.fetch(new Request(`https://host.internal/?id=${envId}&label=${user.displayName}`)),
    );
    const socket = await upgradeSocket(() =>
      machine.fetch(
        new Request(`https://threads.internal/?id=${envId}`, {
          headers: { "X-D7-Machine-Id": machineId },
        }),
      ),
    );
    machine.webSocketMessage(
      socket as unknown as WebSocket,
      encodeMachineFrame({ type: "hello", protocol: 4 }),
    );
    await state.background();
    return { machine, state, host, socket, machineId, machineKey };
  };

  const aliceKey = "D".repeat(43);
  const bobKey = "E".repeat(43);
  const aliceMachineId = (await requestingMachineId(
    new Request("https://acme.d7.example/", {
      headers: { Authorization: `D7-Machine ${aliceKey}` },
    }),
  ))!;
  const bobMachineId = (await requestingMachineId(
    new Request("https://acme.d7.example/", {
      headers: { Authorization: `D7-Machine ${bobKey}` },
    }),
  ))!;
  const a = await mkMachine(alice, aliceMachineId, "env_alice", aliceKey);
  const b = await mkMachine(bob, bobMachineId, "env_bob", bobKey);
  const machines = new Map([
    [aliceMachineId, a.machine],
    [bobMachineId, b.machine],
  ]);
  const sharedEnv = {
    ...env,
    ORG_DO: { getByName: () => orgDo },
    MACHINE_DO: { getByName: (id: string) => machines.get(id) ?? a.machine },
    USER_PROFILE_DO: {
      getByName: (uid: string) => ({
        machineList: async () => [
          {
            id: uid === alice.userId ? aliceMachineId : bobMachineId,
            linked_at: "2026-01-01T00:00:00Z",
          },
        ],
        listCachedOrgs: async () => [{ orgId: "org_acme" }],
      }),
    },
  } as unknown as typeof env;
  Object.assign(orgEnv, {
    MACHINE_DO: sharedEnv.MACHINE_DO,
    USER_PROFILE_DO: sharedEnv.USER_PROFILE_DO,
  });

  const deliveriesFor = (socket: typeof a.socket, threadId: string) =>
    socket.sent
      .map((raw) => decodeCloudFrame(raw))
      .filter(
        (f): f is Extract<ReturnType<typeof decodeCloudFrame>, { type: "deliver" }> =>
          f.type === "deliver" && f.delivery.threadId === threadId,
      );

  const ackDeliveries = (machine: InstanceType<typeof MachineDO>, sock: typeof a.socket) => {
    for (const raw of sock.sent) {
      const frame = decodeCloudFrame(raw);
      if (frame.type === "deliver") {
        machine.webSocketMessage(
          sock as unknown as WebSocket,
          encodeMachineFrame({
            type: "delivered",
            deliveryId: frame.delivery.id,
            outcome: { type: "accepted", sequence: 1 },
          }),
        );
      }
    }
  };

  const callTool = (
    body: Record<string, unknown>,
    viewer: typeof alice,
    threadId: string,
    machineKey: string,
  ) =>
    handleDockyardRoutes(
      new Request(`https://acme.d7.example${DOCKYARD_THREAD_TOOLS_PATH}`, {
        method: "POST",
        headers: {
          Authorization: `D7-Machine ${machineKey}`,
          "X-D7-Thread-Id": threadId,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      }),
      sharedEnv,
      { ...viewer, sessionMethod: "machine-proxy" },
    );

  const ws = await orgDo.createWorkstream({
    title: "Quiet Coordinator",
    goal: "Avoid self-echo and noise wakes",
    createdByUserId: alice.userId,
    participantUserIds: [alice.userId, bob.userId],
  });
  const aliceViewer = { userId: alice.userId, userLogin: alice.githubLogin, canWrite: true };
  const coordWatcher = {
    machine: aliceMachineId,
    watcher: "coord-new",
    owner: alice.userId,
    login: alice.githubLogin,
  };
  const bobWatcher = {
    machine: bobMachineId,
    watcher: "bob-watch",
    owner: bob.userId,
    login: bob.githubLogin,
  };

  await orgDo.setWorkstreamWatch(ws.id, bobWatcher, true);
  await orgDo.setWorkstreamCoordinator(
    ws.id,
    {
      threadId: "coord-new",
      environmentId: "env_alice",
      title: "Quiet Coordinator Coordinator",
      ownerUserId: alice.userId,
      ownerDisplayName: alice.displayName,
      ownerAvatarUrl: null,
      ownerLogin: alice.githubLogin,
      machineId: aliceMachineId,
    },
    aliceViewer,
  );
  // 1. Coordinator assignment and coordinator-only status/recap reports must NOT wake Bob.
  await orgDo.recordWorkstreamThread(
    alice.userId,
    "coord-new",
    {
      status: "idle",
      finishedAt: clock,
      about: {
        title: "Quiet Coordinator Coordinator",
        branch: null,
        pullRequests: [],
        recap: {
          turnId: "coord-t1",
          done: "Checked status",
          next: null,
          blocked: null,
          needsUser: null,
        },
      },
    },
    aliceMachineId,
  );
  clock += 20_000;
  await orgDo.alarm();
  expect(deliveriesFor(b.socket, "bob-watch")).toHaveLength(0);
  expect(deliveriesFor(a.socket, "coord-new")).toHaveLength(0);

  // 2. Self-originated settle (t3_thread_organize) & interrupt (t3_thread_interrupt) record sourceThreadId
  //    and do NOT wake the acting coordinator, while still waking Bob.
  await orgDo.linkWorkstreamThread(
    ws.id,
    {
      threadId: "worker-1",
      environmentId: "env_alice",
      title: "Worker 1",
      ownerUserId: alice.userId,
      ownerDisplayName: alice.displayName,
      followLaunch: true,
    },
    aliceViewer,
    coordWatcher,
  );
  await orgDo.recordWorkstreamThread(
    alice.userId,
    "worker-1",
    {
      status: "working",
      finishedAt: null,
      about: { title: "Worker 1", branch: "feat/w1", pullRequests: [] },
    },
    aliceMachineId,
  );
  clock += 1_000;
  await orgDo.recordWorkstreamThread(
    alice.userId,
    "worker-1",
    {
      status: "idle",
      finishedAt: clock,
      stoppedByThreadId: "coord-new",
      stoppedTurnId: "run:w1:stopped",
      about: { title: "Worker 1", branch: "feat/w1", pullRequests: [] },
    },
    aliceMachineId,
  );
  // A delayed recap for the stopped turn must also stay suppressed for the interrupting watcher.
  clock += 500;
  await orgDo.recordWorkstreamThread(
    alice.userId,
    "worker-1",
    {
      status: "idle",
      finishedAt: clock - 500,
      stoppedByThreadId: "coord-new",
      stoppedTurnId: "run:w1:stopped",
      about: {
        title: "Worker 1",
        branch: "feat/w1",
        pullRequests: [],
        recap: {
          turnId: "run:w1:stopped",
          done: "Stopped mid-run",
          next: null,
          blocked: null,
          needsUser: null,
        },
      },
    },
    aliceMachineId,
  );
  clock += 500;
  await orgDo.recordWorkstreamThread(
    alice.userId,
    "worker-1",
    {
      status: "settled",
      finishedAt: clock - 1_000,
      lifecycleActorThreadId: "coord-new",
      about: { title: "Worker 1", branch: "feat/w1", pullRequests: [] },
    },
    aliceMachineId,
  );
  const eventsAfterSettle = orgDo.listWorkstreamEvents(ws.id, aliceViewer)?.events ?? [];
  const settledEvent = eventsAfterSettle.find(
    (e) => e.type === "thread.status_changed" && e.payload?.transition === "settled",
  );
  expect(settledEvent?.sourceThreadId).toBe("coord-new");
  // Launch tracking for worker-1 was silently cleared even though the settle wake was suppressed.
  expect(await orgDo.getWorkstream(ws.id, aliceViewer, coordWatcher)).toMatchObject({
    outstandingLaunches: 0,
  });
  clock += 20_000;
  await orgDo.alarm();
  expect(deliveriesFor(a.socket, "coord-new")).toHaveLength(0);
  expect(deliveriesFor(b.socket, "bob-watch")).toHaveLength(1);
  expect(deliveriesFor(b.socket, "bob-watch")[0]!.delivery.text).toContain('"topic":"settled"');
  ackDeliveries(b.machine, b.socket);

  // 3. Initial draft PR hydration (null -> open, isDraft: true) must NOT fire a spurious "marked draft" wake.
  await orgDo.updateThreadAccess({
    threadId: "worker-draft",
    environmentId: "env_alice",
    title: "Draft PR worker",
    actingUserId: alice.userId,
    actingDisplayName: alice.displayName,
    actingAvatarUrl: null,
    actingCanWrite: true,
    actingUserLogin: alice.githubLogin,
    accessMode: "org_collaborate",
  });
  await orgDo.linkWorkstreamThread(
    ws.id,
    {
      threadId: "worker-draft",
      environmentId: "env_alice",
      title: "Draft PR worker",
      ownerUserId: alice.userId,
      ownerDisplayName: alice.displayName,
    },
    aliceViewer,
  );
  await orgDo.recordWorkstreamThread(
    alice.userId,
    "worker-draft",
    {
      status: "idle",
      finishedAt: clock,
      about: {
        title: "Draft PR worker",
        branch: "feat/draft",
        pullRequests: [
          {
            url: "https://github.com/semistrict/d7/pull/1234",
            repository: "semistrict/d7",
            number: 1234,
            title: null,
            state: null,
            isDraft: false,
            checks: null,
            review: null,
          },
        ],
      },
    },
    aliceMachineId,
  );
  clock += 20_000;
  await orgDo.alarm();
  ackDeliveries(a.machine, a.socket);
  ackDeliveries(b.machine, b.socket);
  const wakesBeforeHydration = deliveriesFor(a.socket, "coord-new").length;
  await orgDo.recordWorkstreamThread(
    alice.userId,
    "worker-draft",
    {
      status: "idle",
      finishedAt: clock - 20_000,
      about: {
        title: "Draft PR worker",
        branch: "feat/draft",
        pullRequests: [
          {
            url: "https://github.com/semistrict/d7/pull/1234",
            repository: "semistrict/d7",
            number: 1234,
            title: "Draft PR",
            state: "open",
            isDraft: true,
            checks: null,
            review: null,
          },
        ],
      },
    },
    aliceMachineId,
  );
  clock += 20_000;
  await orgDo.alarm();
  expect(deliveriesFor(a.socket, "coord-new")).toHaveLength(wakesBeforeHydration);

  // 4. Non-acknowledging getWorkstream (e.g. internal SpawnWorkstreams lookup) preserves pending wakes;
  //    explicit d7_get_workstream (acknowledgeObserved: true) prunes snapshot-reflected wakes,
  //    and d7_list_workstream_events acknowledges only the exact event seqs returned.
  const wakesBeforeObserved = deliveriesFor(a.socket, "coord-new").length;
  await orgDo.addWorkstreamItem(ws.id, {
    kind: "note",
    title: "Internal lookup note",
    author: { userId: bob.userId, displayName: bob.displayName, avatarUrl: null },
  });
  await orgDo.getWorkstream(ws.id, aliceViewer, coordWatcher);
  clock += 20_000;
  await orgDo.alarm();
  expect(deliveriesFor(a.socket, "coord-new")).toHaveLength(wakesBeforeObserved + 1);
  ackDeliveries(a.machine, a.socket);
  ackDeliveries(b.machine, b.socket);

  const wakesAfterInternal = deliveriesFor(a.socket, "coord-new").length;
  await orgDo.addWorkstreamItem(ws.id, {
    kind: "note",
    title: "Mid-turn note",
    author: { userId: bob.userId, displayName: bob.displayName, avatarUrl: null },
  });
  await orgDo.getWorkstream(ws.id, aliceViewer, coordWatcher, { acknowledgeObserved: true });
  clock += 20_000;
  await orgDo.alarm();
  expect(deliveriesFor(a.socket, "coord-new")).toHaveLength(wakesAfterInternal);

  // Queue an unlink and a newer note, then read events with limit: 1 (returns only the note):
  // the unreturned unlink must remain queued until actually read.
  await orgDo.unlinkWorkstreamThread(ws.id, "worker-draft", aliceViewer);
  await orgDo.addWorkstreamItem(ws.id, {
    kind: "note",
    title: "Newer note after unlink",
    author: { userId: bob.userId, displayName: bob.displayName, avatarUrl: null },
  });
  const limitedEventsRes = await callTool(
    { name: "d7_list_workstream_events", arguments: { workstreamId: ws.id, limit: 1 } },
    alice,
    "coord-new",
    aliceKey,
  );
  expect(limitedEventsRes?.status).toBe(200);
  clock += 20_000;
  await orgDo.alarm();
  expect(deliveriesFor(a.socket, "coord-new")).toHaveLength(wakesAfterInternal + 1);
  expect(deliveriesFor(a.socket, "coord-new").at(-1)!.delivery.text).toContain("thread.unlinked");
  expect(deliveriesFor(a.socket, "coord-new").at(-1)!.delivery.text).not.toContain(
    "Newer note after unlink",
  );
  ackDeliveries(a.machine, a.socket);
  ackDeliveries(b.machine, b.socket);

  // Reading full events acknowledges all returned seqs including unlinks.
  const wakesBeforeFullEvents = deliveriesFor(a.socket, "coord-new").length;
  await orgDo.linkWorkstreamThread(
    ws.id,
    {
      threadId: "worker-draft",
      environmentId: "env_alice",
      title: "Draft PR worker",
      ownerUserId: alice.userId,
      ownerDisplayName: alice.displayName,
    },
    aliceViewer,
  );
  await orgDo.unlinkWorkstreamThread(ws.id, "worker-draft", aliceViewer);
  const eventsRes = await callTool(
    { name: "d7_list_workstream_events", arguments: { workstreamId: ws.id } },
    alice,
    "coord-new",
    aliceKey,
  );
  expect(eventsRes?.status).toBe(200);
  clock += 20_000;
  await orgDo.alarm();
  ackDeliveries(b.machine, b.socket);
  expect(deliveriesFor(a.socket, "coord-new")).toHaveLength(wakesBeforeFullEvents);

  // 5. Completing a workstream retires its coordinator, clears launch holds, blocks assigning a
  //    new coordinator/watch, notifies non-coordinator watchers once, and suppresses subsequent
  //    thread status and unlink wakes.
  const bobWakesBeforeComplete = deliveriesFor(b.socket, "bob-watch").length;
  await orgDo.updateWorkstream(ws.id, { status: "completed" }, coordWatcher);
  expect(await orgDo.workstreamWatchHoldsOf(bob.userId, bobMachineId)).toEqual([]);
  const afterComplete = await orgDo.getWorkstream(ws.id, aliceViewer);
  expect(afterComplete?.workstream.coordinator).toBeNull();
  expect(
    a.socket.sent
      .map((raw) => decodeCloudFrame(raw))
      .some((f) => f.type === "retire-coordinator" && f.threadId === "coord-new"),
  ).toBe(true);
  expect(
    await orgDo.setWorkstreamCoordinator(
      ws.id,
      {
        threadId: "coord-after-complete",
        environmentId: "env_alice",
        ownerUserId: alice.userId,
        ownerDisplayName: alice.displayName,
        ownerAvatarUrl: null,
        ownerLogin: alice.githubLogin,
        machineId: aliceMachineId,
      },
      aliceViewer,
    ),
  ).toBeNull();
  expect(await orgDo.setWorkstreamWatch(ws.id, coordWatcher, true)).toBeNull();

  clock += 20_000;
  await orgDo.alarm();
  // Bob receives the completion transition wake; retired coordinator does not.
  expect(deliveriesFor(a.socket, "coord-new")).toHaveLength(wakesBeforeFullEvents);
  expect(deliveriesFor(b.socket, "bob-watch")).toHaveLength(bobWakesBeforeComplete + 1);
  ackDeliveries(b.machine, b.socket);

  // Subsequent thread status updates and unlinks on the already-completed workstream must not wake Bob.
  const bobWakesAfterComplete = deliveriesFor(b.socket, "bob-watch").length;
  await orgDo.recordWorkstreamThread(
    alice.userId,
    "worker-1",
    {
      status: "archived",
      finishedAt: clock,
      about: { title: "Worker 1", branch: "feat/w1", pullRequests: [] },
    },
    aliceMachineId,
  );
  await orgDo.unlinkWorkstreamThread(ws.id, "worker-1", aliceViewer);
  clock += 20_000;
  await orgDo.alarm();
  expect(deliveriesFor(b.socket, "bob-watch")).toHaveLength(bobWakesAfterComplete);

  a.host.close();
  a.socket.close();
  b.host.close();
  b.socket.close();
});

it("publishes persistent-agent workstreams into org workstream-context with unique slugs and reversible toggles", async () => {
  const { orgDo, env, alice } = await createTestOrgHarness();
  const session = alice;

  // Create a published persistent-agent workstream (slug auto-derived from title, description falls back to goal).
  const createRes = await handleDockyardMultiplayerRoutes(
    new Request("https://acme.d7.example/api/dockyard/workstreams", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "Hotbed Fixer",
        goal: "Owns Hotbed bugs, fleet health, and releases.",
        projectRepos: ["semistrict/hotbed"],
        persistentAgent: {},
      }),
    }),
    env,
    session,
  );
  expect(createRes?.status).toBe(201);
  const { workstream: hotbedWs } = (await createRes!.json()) as { workstream: WorkstreamSummary };
  expect(hotbedWs.persistentAgent).toEqual({
    slug: "hotbed-fixer",
    description: "Owns Hotbed bugs, fleet health, and releases.",
  });

  // Explicit duplicate slug returns 409 conflict.
  const dupRes = await handleDockyardMultiplayerRoutes(
    new Request("https://acme.d7.example/api/dockyard/workstreams", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "Another Hotbed",
        goal: "Duplicate slug attempt.",
        persistentAgent: { slug: "hotbed-fixer" },
      }),
    }),
    env,
    session,
  );
  expect(dupRes?.status).toBe(409);

  // Regular workstream (without persistentAgent) stays out of the global persistent-agent roster.
  await orgDo.createWorkstream({
    title: "Private Feature",
    goal: "Short-lived feature work.",
    createdByUserId: alice.userId,
    participantUserIds: [alice.userId],
  });

  // Assign a coordinator to Hotbed Fixer.
  await orgDo.setWorkstreamCoordinator(
    hotbedWs.id,
    {
      threadId: "coord-hotbed",
      environmentId: "env_alice",
      title: "Hotbed Fixer Coordinator",
      ownerUserId: alice.userId,
      ownerDisplayName: alice.displayName,
      ownerAvatarUrl: null,
      ownerLogin: alice.githubLogin,
      machineId: "machine-1",
    },
    { userId: alice.userId, userLogin: alice.githubLogin, canWrite: true },
  );

  // Any unlinked thread in the org receives the persistent-agent workstream roster.
  const unlinkedCtxRes = await handleDockyardMultiplayerRoutes(
    new Request("https://acme.d7.example/api/dockyard/threads/unlinked-thread/workstream-context"),
    env,
    session,
  );
  expect(unlinkedCtxRes?.status).toBe(200);
  const unlinkedCtx = (await unlinkedCtxRes!.json()) as {
    persistentAgents: ReadonlyArray<{
      workstreamId: string;
      slug: string;
      description: string;
      projectRepos: ReadonlyArray<string>;
      coordinatorThreadId: string | null;
      isCurrentThreadCoordinator: boolean;
    }>;
  };
  expect(unlinkedCtx.persistentAgents).toEqual([
    expect.objectContaining({
      workstreamId: hotbedWs.id,
      slug: "hotbed-fixer",
      description: "Owns Hotbed bugs, fleet health, and releases.",
      projectRepos: ["semistrict/hotbed"],
      coordinatorThreadId: "coord-hotbed",
      isCurrentThreadCoordinator: false,
    }),
  ]);

  // The coordinator thread itself is marked isCurrentThreadCoordinator: true.
  const coordCtxRes = await handleDockyardMultiplayerRoutes(
    new Request("https://acme.d7.example/api/dockyard/threads/coord-hotbed/workstream-context"),
    env,
    session,
  );
  expect(coordCtxRes?.status).toBe(200);
  const coordCtx = (await coordCtxRes!.json()) as {
    persistentAgents: ReadonlyArray<{ isCurrentThreadCoordinator: boolean }>;
  };
  expect(coordCtx.persistentAgents[0]?.isCurrentThreadCoordinator).toBe(true);

  // Pausing removes it from the active roster; reactivating brings it back; persistentAgent: null unpublishes it.
  await orgDo.updateWorkstream(hotbedWs.id, { status: "paused" });
  expect(await orgDo.getPersistentAgentWorkstreamsContext("unlinked-thread")).toEqual([]);
  await orgDo.updateWorkstream(hotbedWs.id, { status: "active" });
  expect(await orgDo.getPersistentAgentWorkstreamsContext("unlinked-thread")).toHaveLength(1);

  const unpublishRes = await handleDockyardMultiplayerRoutes(
    new Request(`https://acme.d7.example/api/dockyard/workstreams/${hotbedWs.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ persistentAgent: null }),
    }),
    env,
    session,
  );
  expect(unpublishRes?.status).toBe(200);
  const { workstream: unpublished } = (await unpublishRes!.json()) as {
    workstream: WorkstreamSummary;
  };
  expect(unpublished.persistentAgent).toBeNull();
  expect(await orgDo.getPersistentAgentWorkstreamsContext("unlinked-thread")).toEqual([]);
});

it("supports force-ordered task reordering, freeform and key:value tags, project associations, and filtering", async () => {
  const { orgDo, env, alice } = await createTestOrgHarness();
  const session = alice;

  const ws = await orgDo.createWorkstream({
    title: "Security Minder",
    goal: "Track security findings across repos.",
    projectRepos: ["semistrict/hotbed", "semistrict/d7", "semistrict/unkernel"],
    createdByUserId: alice.userId,
    participantUserIds: [alice.userId],
  });

  const postItem = async (body: Record<string, unknown>) =>
    handleDockyardMultiplayerRoutes(
      new Request(`https://acme.d7.example/api/dockyard/workstreams/${ws.id}/items`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
      env,
      session,
    );

  // Create tasks with freeform tags, key:value tags, and projectRepos.
  const res1 = await postItem({
    kind: "task",
    title: "Fix bash injection in cloud read tool",
    priority: "high",
    tags: ["security", "severity : high", "pr:9", "SECURITY"],
    projectRepos: ["semistrict/d7"],
  });
  expect(res1?.status).toBe(201);
  const { item: t1 } = (await res1!.json()) as { item: WorkstreamItemRecord };
  expect(t1.tags).toEqual(["security", "severity:high", "pr:9"]);
  expect(t1.projectRepos).toEqual(["semistrict/d7"]);

  const res2 = await postItem({
    kind: "task",
    title: "Enforce Module.imports allowlists",
    priority: "medium",
    tags: ["security", "severity:critical"],
    projectRepos: ["semistrict/unkernel"],
  });
  expect(res2?.status).toBe(201);
  const { item: t2 } = (await res2!.json()) as { item: WorkstreamItemRecord };

  const res3 = await postItem({
    kind: "task",
    title: "Rotate staging token",
    priority: "low",
    tags: ["ops", "severity:low"],
    projectRepos: [],
  });
  expect(res3?.status).toBe(201);
  const { item: t3 } = (await res3!.json()) as { item: WorkstreamItemRecord };

  // Invalid tags (empty key/value or reserved wildcard `*`), reserved `none` project, and non-task tags are rejected.
  const badTagRes = await postItem({ kind: "task", title: "Bad tag", tags: ["severity:"] });
  expect(badTagRes?.status).toBe(400);
  const wildcardTagRes = await postItem({
    kind: "task",
    title: "Wildcard tag",
    tags: ["severity:*"],
  });
  expect(wildcardTagRes?.status).toBe(400);
  const reservedProjectRes = await postItem({
    kind: "task",
    title: "Reserved project",
    projectRepos: ["none"],
  });
  expect(reservedProjectRes?.status).toBe(400);
  const noteTagRes = await postItem({ kind: "note", title: "Note", tags: ["security"] });
  expect(noteTagRes?.status).toBe(400);

  // Force-order all active tasks: [t3, t1, t2].
  const reorderRes = await handleDockyardMultiplayerRoutes(
    new Request(`https://acme.d7.example/api/dockyard/workstreams/${ws.id}/tasks/reorder`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ taskIds: [t3.id, t1.id, t2.id] }),
    }),
    env,
    session,
  );
  expect(reorderRes?.status).toBe(200);
  const reordered = (await reorderRes!.json()) as {
    taskIds: ReadonlyArray<string>;
    itemOrders: ReadonlyArray<{ id: string; sortOrder: number }>;
  };
  expect(reordered.taskIds).toEqual([t3.id, t1.id, t2.id]);
  expect(reordered.itemOrders).toEqual([
    { id: t3.id, sortOrder: 0 },
    { id: t1.id, sortOrder: 1 },
    { id: t2.id, sortOrder: 2 },
  ]);

  // Move t2 before t3 via relative anchor.
  const moveRes = await handleDockyardMultiplayerRoutes(
    new Request(`https://acme.d7.example/api/dockyard/workstreams/${ws.id}/tasks/reorder`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ taskIds: [t2.id], beforeTaskId: t3.id }),
    }),
    env,
    session,
  );
  expect(moveRes?.status).toBe(200);
  expect(((await moveRes!.json()) as { taskIds: ReadonlyArray<string> }).taskIds).toEqual([
    t2.id,
    t3.id,
    t1.id,
  ]);

  // Newly added task in an already force-ordered workstream appends at the end.
  const res4 = await postItem({
    kind: "task",
    title: "Audit preview redirects",
    tags: ["security", "pr:14"],
    projectRepos: ["semistrict/d7"],
  });
  expect(res4?.status).toBe(201);
  const { item: t4 } = (await res4!.json()) as { item: WorkstreamItemRecord };
  expect(t4.sortOrder).toBe(3);

  // GET /api/dockyard/tasks respects force order when workstreamId is passed and supports tag & projectRepo filters.
  const allWsTasksRes = await handleDockyardMultiplayerRoutes(
    new Request(`https://acme.d7.example/api/dockyard/tasks?workstreamId=${ws.id}`),
    env,
    session,
  );
  expect(allWsTasksRes?.status).toBe(200);
  const allWsTasks = (await allWsTasksRes!.json()) as { tasks: ReadonlyArray<OrgPickupableTask> };
  expect(allWsTasks.tasks.map((entry) => entry.item.id)).toEqual([t2.id, t3.id, t1.id, t4.id]);

  // Filter by tag wildcard pr:* + projectRepo semistrict/d7.
  const filteredRes = await handleDockyardMultiplayerRoutes(
    new Request(
      `https://acme.d7.example/api/dockyard/tasks?workstreamId=${ws.id}&tag=pr:*&projectRepo=semistrict/d7`,
    ),
    env,
    session,
  );
  expect(filteredRes?.status).toBe(200);
  const filtered = (await filteredRes!.json()) as { tasks: ReadonlyArray<OrgPickupableTask> };
  expect(filtered.tasks.map((entry) => entry.item.id)).toEqual([t1.id, t4.id]);

  // Filter by projectRepo=none returns only tasks without project associations.
  const unassignedRes = await handleDockyardMultiplayerRoutes(
    new Request(
      `https://acme.d7.example/api/dockyard/tasks?workstreamId=${ws.id}&projectRepo=none`,
    ),
    env,
    session,
  );
  expect(unassignedRes?.status).toBe(200);
  const unassigned = (await unassignedRes!.json()) as { tasks: ReadonlyArray<OrgPickupableTask> };
  expect(unassigned.tasks.map((entry) => entry.item.id)).toEqual([t3.id]);

  // PATCH updates tags and projectRepos cleanly.
  const patchRes = await handleDockyardMultiplayerRoutes(
    new Request(`https://acme.d7.example/api/dockyard/workstreams/${ws.id}/items/${t3.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tags: ["ops", "owner:ramon"],
        projectRepos: ["semistrict/hotbed"],
      }),
    }),
    env,
    session,
  );
  expect(patchRes?.status).toBe(200);
  const patched = (await patchRes!.json()) as { item: WorkstreamItemRecord };
  expect(patched.item.tags).toEqual(["ops", "owner:ramon"]);
  expect(patched.item.projectRepos).toEqual(["semistrict/hotbed"]);

  // Completing clears sortOrder and rejects reordering; reopening appends cleanly without rank collision.
  const completed = await orgDo.completeWorkstreamTask(ws.id, t4.id, {
    userId: alice.userId,
    displayName: alice.displayName,
    avatarUrl: null,
  });
  expect(completed.ok && completed.item.sortOrder).toBeNull();
  const doneReorderRes = await handleDockyardMultiplayerRoutes(
    new Request(`https://acme.d7.example/api/dockyard/workstreams/${ws.id}/tasks/reorder`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ taskIds: [t4.id] }),
    }),
    env,
    session,
  );
  expect(doneReorderRes?.status).toBe(400);

  // Reopening t4 assigns a fresh append rank (no collision with existing ranks).
  const reopenRes = await handleDockyardMultiplayerRoutes(
    new Request(`https://acme.d7.example/api/dockyard/workstreams/${ws.id}/items/${t4.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: "todo" }),
    }),
    env,
    session,
  );
  expect(reopenRes?.status).toBe(200);
  const reopened = (await reopenRes!.json()) as { item: WorkstreamItemRecord };
  expect(reopened.item.sortOrder).toBe(3);

  // Search does not match JSON punctuation and folds Unicode consistently.
  const quoteSearchRes = await handleDockyardMultiplayerRoutes(
    new Request(`https://acme.d7.example/api/dockyard/tasks?workstreamId=${ws.id}&search=%22`),
    env,
    session,
  );
  expect(
    ((await quoteSearchRes!.json()) as { tasks: ReadonlyArray<OrgPickupableTask> }).tasks,
  ).toHaveLength(0);
});

it("atomically moves tasks, checks, and notes between workstreams with dependency, permission, and event checks", async () => {
  const { orgDo, env, db, alice, bob, connectLiveSocket } = await createTestOrgHarness();
  const aliceViewer = { userId: alice.userId, userLogin: alice.githubLogin, canWrite: true };

  const sourceWs = await orgDo.createWorkstream({
    title: "Source Stream",
    goal: "Original home",
    createdByUserId: alice.userId,
    participantUserIds: [alice.userId, bob.userId],
  });
  const destWs = await orgDo.createWorkstream({
    title: "Destination Stream",
    goal: "New home",
    createdByUserId: alice.userId,
    participantUserIds: [alice.userId, bob.userId],
  });
  const archivedWs = await orgDo.createWorkstream({
    title: "Archived Stream",
    goal: "Frozen",
    createdByUserId: alice.userId,
    participantUserIds: [alice.userId],
  });
  await orgDo.updateWorkstream(archivedWs.id, { status: "archived" });

  const postMove = (fromWsId: string, body: Record<string, unknown>, actingSession = alice) =>
    handleDockyardMultiplayerRoutes(
      new Request(`https://acme.d7.example/api/dockyard/workstreams/${fromWsId}/items/move`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
      env,
      actingSession,
    );

  // Create a rich task, a failing check, a note, and a chained task pair in sourceWs.
  const createdTask = (await orgDo.addWorkstreamItem(sourceWs.id, {
    kind: "task",
    title: "Migrate auth tokens",
    body: "Preserve provenance and claim when moving @bob",
    status: "in_progress",
    priority: "urgent",
    tags: ["auth", "severity:high"],
    projectRepos: ["semistrict/d7"],
    prompt: "Run the token migration safely.",
    provenance: {
      filedByKind: "agent",
      relevantPaths: ["apps/cloud/src/durable-objects/org-do.ts"],
      checkouts: [],
    },
    author: { userId: alice.userId, displayName: alice.displayName, avatarUrl: null },
  }))!;
  await orgDo.claimWorkstreamTask(
    sourceWs.id,
    createdTask.item.id,
    { userId: alice.userId, displayName: alice.displayName, avatarUrl: null },
    { linkedThreadId: "thr_claim_1", linkedEnvironmentId: "env_alice" },
  );
  await orgDo.recordMentions({
    actorUserId: alice.userId,
    actorDisplayName: alice.displayName,
    actorAvatarUrl: null,
    actorLogin: alice.githubLogin,
    actorCanWrite: true,
    targetKind: "workstream",
    workstreamId: sourceWs.id,
    workstreamItemId: createdTask.item.id,
    targetTitle: sourceWs.title,
    text: "Ping @bob on this task",
  });

  const createdCheck = (await orgDo.addWorkstreamItem(sourceWs.id, {
    kind: "check",
    title: "Migration dry-run passes",
    body: "Verify staging dry-run",
    status: "failing",
    author: { userId: alice.userId, displayName: alice.displayName, avatarUrl: null },
  }))!;
  const createdNote = (await orgDo.addWorkstreamItem(sourceWs.id, {
    kind: "note",
    title: "Token rotation runbook",
    body: "Always rotate secondary keys first.",
    author: { userId: alice.userId, displayName: alice.displayName, avatarUrl: null },
  }))!;
  const prereqTask = (await orgDo.addWorkstreamItem(sourceWs.id, {
    kind: "task",
    title: "Stage 1: Canary",
    prompt: "Roll out canary.",
    author: { userId: alice.userId, displayName: alice.displayName, avatarUrl: null },
  }))!;
  const dependentTask = (await orgDo.addWorkstreamItem(sourceWs.id, {
    kind: "task",
    title: "Stage 2: Full rollout",
    prompt: "Roll out 100%.",
    schedule: { triggerKind: "after_task", dependsOnTaskId: prereqTask.item.id, delayMs: 60_000 },
    author: { userId: alice.userId, displayName: alice.displayName, avatarUrl: null },
  }))!;
  const pendingSuggestion = (await orgDo.addWorkstreamItem(sourceWs.id, {
    kind: "task",
    title: "Pending suggestion",
    prompt: "Follow up later.",
    autoFileAfterMs: 30_000,
    author: { userId: alice.userId, displayName: alice.displayName, avatarUrl: null },
  }))!;

  // Force-order destination workstream with one existing task so we verify append sortOrder behavior.
  const existingDestTask = (await orgDo.addWorkstreamItem(destWs.id, {
    kind: "task",
    title: "Existing dest task",
    author: { userId: alice.userId, displayName: alice.displayName, avatarUrl: null },
  }))!;
  await orgDo.reorderWorkstreamTasks(destWs.id, { taskIds: [existingDestTask.item.id] });

  // 1. Permission and validation rejections.
  const readOnlySession = { ...bob, role: "member" as const, permissions: ["threads:read"] };
  const forbiddenRes = await postMove(
    sourceWs.id,
    { destinationWorkstreamId: destWs.id, itemIds: [createdTask.item.id] },
    readOnlySession,
  );
  expect(forbiddenRes?.status).toBe(403);

  const sameWsRes = await postMove(sourceWs.id, {
    destinationWorkstreamId: sourceWs.id,
    itemIds: [createdTask.item.id],
  });
  expect(sameWsRes?.status).toBe(400);

  const missingDestRes = await postMove(sourceWs.id, {
    destinationWorkstreamId: "ws_other_org_or_missing",
    itemIds: [createdTask.item.id],
  });
  expect(missingDestRes?.status).toBe(404);

  const archivedDestRes = await postMove(sourceWs.id, {
    destinationWorkstreamId: archivedWs.id,
    itemIds: [createdTask.item.id],
  });
  expect(archivedDestRes?.status).toBe(400);

  // Non-controlling non-admin cannot move someone else's pending suggestion.
  const pendingForbiddenRes = await postMove(
    sourceWs.id,
    { destinationWorkstreamId: destWs.id, itemIds: [pendingSuggestion.item.id] },
    { ...bob, isAdmin: false },
  );
  expect(pendingForbiddenRes?.status).toBe(403);

  // Missing item in a batch fails atomically without moving the valid item.
  const missingItemRes = await postMove(sourceWs.id, {
    destinationWorkstreamId: destWs.id,
    itemIds: [createdTask.item.id, "wsi_nonexistent"],
  });
  expect(missingItemRes?.status).toBe(404);
  expect(
    (await orgDo.getWorkstream(sourceWs.id, aliceViewer))?.items.some(
      (i) => i.id === createdTask.item.id,
    ),
  ).toBe(true);

  // 2. Dependency conflicts are rejected by default in both directions.
  const rejectDependentRes = await postMove(sourceWs.id, {
    destinationWorkstreamId: destWs.id,
    itemIds: [dependentTask.item.id],
  });
  expect(rejectDependentRes?.status).toBe(400);
  expect(((await rejectDependentRes!.json()) as { error: string }).error).toContain(
    prereqTask.item.id,
  );

  const rejectPrereqRes = await postMove(sourceWs.id, {
    destinationWorkstreamId: destWs.id,
    itemIds: [prereqTask.item.id],
  });
  expect(rejectPrereqRes?.status).toBe(400);
  expect(((await rejectPrereqRes!.json()) as { error: string }).error).toContain(
    dependentTask.item.id,
  );

  // 3. Batch move of task + check + note preserves all fields, updates counts/revisions/mentions, and emits events to both workstreams.
  const sourceBefore = (await orgDo.getWorkstream(sourceWs.id, aliceViewer))!.workstream;
  const destBefore = (await orgDo.getWorkstream(destWs.id, aliceViewer))!.workstream;
  const live = await connectLiveSocket({
    userId: alice.userId,
    login: alice.githubLogin,
    displayName: alice.displayName,
  });

  const batchMoveRes = await postMove(sourceWs.id, {
    destinationWorkstreamId: destWs.id,
    itemIds: [createdTask.item.id, createdCheck.item.id, createdNote.item.id],
  });
  expect(batchMoveRes?.status).toBe(200);
  const batchMoved = (await batchMoveRes!.json()) as {
    movedItems: ReadonlyArray<WorkstreamItemRecord>;
    clearedDependencyItemIds: ReadonlyArray<string>;
    sourceWorkstream: {
      taskCount: number;
      checkCount: number;
      noteCount: number;
      syncRevision?: number;
    };
    destinationWorkstream: {
      taskCount: number;
      checkCount: number;
      failingCheckCount: number;
      noteCount: number;
      syncRevision?: number;
    };
  };
  expect(batchMoved.clearedDependencyItemIds).toEqual([]);
  expect(batchMoved.movedItems.map((i) => i.id)).toEqual([
    createdTask.item.id,
    createdCheck.item.id,
    createdNote.item.id,
  ]);
  const movedTask = batchMoved.movedItems[0]!;
  expect(movedTask).toMatchObject({
    id: createdTask.item.id,
    workstreamId: destWs.id,
    kind: "task",
    title: "Migrate auth tokens",
    body: "Preserve provenance and claim when moving @bob",
    status: "in_progress",
    priority: "urgent",
    sortOrder: 1,
    tags: ["auth", "severity:high"],
    projectRepos: ["semistrict/d7"],
    prompt: "Run the token migration safely.",
    filingState: "filed",
    createdAt: createdTask.item.createdAt,
    author: { userId: alice.userId, displayName: alice.displayName },
    claim: {
      userId: alice.userId,
      linkedThreadId: "thr_claim_1",
      linkedEnvironmentId: "env_alice",
    },
    provenance: {
      filedByKind: "agent",
      relevantPaths: ["apps/cloud/src/durable-objects/org-do.ts"],
    },
  });
  expect(batchMoved.movedItems[1]).toMatchObject({
    id: createdCheck.item.id,
    workstreamId: destWs.id,
    kind: "check",
    status: "failing",
  });
  expect(batchMoved.movedItems[2]).toMatchObject({
    id: createdNote.item.id,
    workstreamId: destWs.id,
    kind: "note",
    title: "Token rotation runbook",
  });

  // Counts and sync revisions updated on both workstreams.
  expect(batchMoved.sourceWorkstream.taskCount).toBe(2);
  expect(batchMoved.sourceWorkstream.checkCount).toBe(0);
  expect(batchMoved.sourceWorkstream.noteCount).toBe(0);
  expect((batchMoved.sourceWorkstream.syncRevision ?? 0) > (sourceBefore.syncRevision ?? 0)).toBe(
    true,
  );
  expect(batchMoved.destinationWorkstream.taskCount).toBe(2);
  expect(batchMoved.destinationWorkstream.checkCount).toBe(1);
  expect(batchMoved.destinationWorkstream.failingCheckCount).toBe(1);
  expect(batchMoved.destinationWorkstream.noteCount).toBe(1);
  expect(
    (batchMoved.destinationWorkstream.syncRevision ?? 0) > (destBefore.syncRevision ?? 0),
  ).toBe(true);

  // Mention record followed the moved item to destination workstream.
  const mentionRow = db
    .prepare("SELECT workstream_id, target_title FROM org_mentions WHERE workstream_item_id = ?")
    .get(createdTask.item.id) as { workstream_id: string; target_title: string } | undefined;
  expect(mentionRow).toEqual({ workstream_id: destWs.id, target_title: destWs.title });

  // Events emitted to BOTH source and destination workstream event logs.
  const sourceEvents = orgDo.listWorkstreamEvents(sourceWs.id, aliceViewer)!.events;
  const destEvents = orgDo.listWorkstreamEvents(destWs.id, aliceViewer)!.events;
  expect(sourceEvents.map((e) => e.type)).toEqual(
    expect.arrayContaining(["task.moved_out", "check.moved_out", "note.moved_out"]),
  );
  expect(destEvents.map((e) => e.type)).toEqual(
    expect.arrayContaining(["task.moved_in", "check.moved_in", "note.moved_in"]),
  );

  // Live WS broadcasts remove from source and upsert in destination.
  expect(
    live.sent.some(
      (e) =>
        e.type === "workstream.item.deleted" &&
        e.workstreamId === sourceWs.id &&
        e.itemId === createdTask.item.id,
    ),
  ).toBe(true);
  expect(
    live.sent.some(
      (e) =>
        e.type === "workstream.item.upserted" &&
        e.workstreamId === destWs.id &&
        e.item.id === createdTask.item.id,
    ),
  ).toBe(true);
  expect(
    live.sent.some(
      (e) =>
        e.type === "task.deleted" &&
        e.workstreamId === sourceWs.id &&
        e.itemId === createdTask.item.id,
    ),
  ).toBe(true);
  expect(
    live.sent.some(
      (e) =>
        e.type === "task.updated" &&
        e.task.workstreamId === destWs.id &&
        e.task.item.id === createdTask.item.id,
    ),
  ).toBe(true);

  // 4. Moving prerequisite + dependent together in the same batch preserves dependsOnTaskId intact.
  const pairMoveRes = await postMove(sourceWs.id, {
    destinationWorkstreamId: destWs.id,
    itemIds: [prereqTask.item.id, dependentTask.item.id],
  });
  expect(pairMoveRes?.status).toBe(200);
  const pairMoved = (await pairMoveRes!.json()) as {
    movedItems: ReadonlyArray<WorkstreamItemRecord>;
    clearedDependencyItemIds: ReadonlyArray<string>;
  };
  expect(pairMoved.clearedDependencyItemIds).toEqual([]);
  expect(pairMoved.movedItems[1]?.schedule?.dependsOnTaskId).toBe(prereqTask.item.id);
  expect(pairMoved.movedItems[1]?.schedule?.state).toBe("waiting");

  // 5. Explicit onDependencyConflict: "clear" detaches cross-workstream dependencies cleanly,
  // normalizes triggerKind so subsequent partial schedule PATCHes succeed, and enforces pending ownership.
  const clearMoveRes = await postMove(destWs.id, {
    destinationWorkstreamId: sourceWs.id,
    itemIds: [prereqTask.item.id],
    onDependencyConflict: "clear",
  });
  expect(clearMoveRes?.status).toBe(200);
  const clearMoved = (await clearMoveRes!.json()) as {
    movedItems: ReadonlyArray<WorkstreamItemRecord>;
    clearedDependencyItemIds: ReadonlyArray<string>;
  };
  expect(clearMoved.clearedDependencyItemIds).toEqual([dependentTask.item.id]);
  const remainingDependent = (await orgDo.getWorkstream(destWs.id, aliceViewer))!.items.find(
    (item) => item.id === dependentTask.item.id,
  );
  expect(remainingDependent?.schedule?.dependsOnTaskId).toBeNull();
  expect(remainingDependent?.schedule?.state).toBe("none");
  expect(remainingDependent?.schedule?.triggerKind).toBe("immediate");

  // Partial schedule update on the detached dependent succeeds (triggerKind is no longer after_task).
  const patchDetachedRes = await handleDockyardMultiplayerRoutes(
    new Request(
      `https://acme.d7.example/api/dockyard/workstreams/${destWs.id}/items/${dependentTask.item.id}`,
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ schedule: { gateMode: "warn_on_failing_checks" } }),
      },
    ),
    env,
    alice,
  );
  expect(patchDetachedRes?.status).toBe(200);

  // 6. Pending suggestion dependent in source blocks non-owner moves without leaking its ID,
  // and refreshes privately when cleared by its owner.
  const pendingDependent = (await orgDo.addWorkstreamItem(sourceWs.id, {
    kind: "task",
    title: "Alice private dependent",
    prompt: "Private follow-up.",
    autoFileAfterMs: 30_000,
    schedule: { triggerKind: "after_task", dependsOnTaskId: prereqTask.item.id },
    author: { userId: alice.userId, displayName: alice.displayName, avatarUrl: null },
  }))!;
  const bobClearRes = await postMove(
    sourceWs.id,
    {
      destinationWorkstreamId: destWs.id,
      itemIds: [prereqTask.item.id],
      onDependencyConflict: "clear",
    },
    { ...bob, isAdmin: false },
  );
  expect(bobClearRes?.status).toBe(403);
  expect(((await bobClearRes!.json()) as { error: string }).error).not.toContain(
    pendingDependent.item.id,
  );

  const liveCountBeforeOwnerClear = live.sent.length;
  const aliceClearPendingRes = await postMove(sourceWs.id, {
    destinationWorkstreamId: destWs.id,
    itemIds: [prereqTask.item.id],
    onDependencyConflict: "clear",
  });
  expect(aliceClearPendingRes?.status).toBe(200);
  expect(
    live.sent
      .slice(liveCountBeforeOwnerClear)
      .some((e) => e.type === "task.suggested" && e.task.item.id === pendingDependent.item.id),
  ).toBe(true);

  // 7. Moving a pending prerequisite with clear emits task.updated on source for remaining filed dependents without leaking private details.
  const filedDepOnPending = (await orgDo.addWorkstreamItem(sourceWs.id, {
    kind: "task",
    title: "Filed waiting on pending",
    prompt: "Wait for pending.",
    schedule: { triggerKind: "after_task", dependsOnTaskId: pendingSuggestion.item.id },
    author: { userId: alice.userId, displayName: alice.displayName, avatarUrl: null },
  }))!;
  const sourceEventsBeforePendingMove = orgDo.listWorkstreamEvents(sourceWs.id, aliceViewer)!.events
    .length;
  const movePendingPrereqRes = await postMove(sourceWs.id, {
    destinationWorkstreamId: destWs.id,
    itemIds: [pendingSuggestion.item.id],
    onDependencyConflict: "clear",
  });
  expect(movePendingPrereqRes?.status).toBe(200);
  const newSourceEvents = orgDo
    .listWorkstreamEvents(sourceWs.id, aliceViewer)!
    .events.slice(sourceEventsBeforePendingMove);
  expect(
    newSourceEvents.some(
      (e) =>
        e.type === "task.updated" &&
        e.itemId === filedDepOnPending.item.id &&
        !e.summary.includes(pendingSuggestion.item.id),
    ),
  ).toBe(true);

  // 8. Full thread link enumeration returns >10 non-archived links without the context projection cap.
  const multiLinkThreadId = "thr_many_links";
  const createdLinkWsIds: Array<string> = [];
  for (let idx = 0; idx < 11; idx += 1) {
    const extraWs = await orgDo.createWorkstream({
      title: `Link WS ${idx}`,
      createdByUserId: alice.userId,
      participantUserIds: [alice.userId],
    });
    createdLinkWsIds.push(extraWs.id);
    await orgDo.linkWorkstreamThread(
      extraWs.id,
      {
        threadId: multiLinkThreadId,
        environmentId: "env_alice",
        title: "Many links thread",
        ownerUserId: alice.userId,
        ownerDisplayName: alice.displayName,
      },
      aliceViewer,
    );
  }
  await orgDo.linkWorkstreamThread(
    archivedWs.id,
    {
      threadId: multiLinkThreadId,
      environmentId: "env_alice",
      title: "Many links thread",
      ownerUserId: alice.userId,
      ownerDisplayName: alice.displayName,
    },
    aliceViewer,
  );
  const allLinksRes = await handleDockyardMultiplayerRoutes(
    new Request(
      `https://acme.d7.example/api/dockyard/threads/${multiLinkThreadId}/workstream-context?allLinks=1`,
    ),
    env,
    alice,
  );
  expect(allLinksRes?.status).toBe(200);
  const allLinksBody = (await allLinksRes!.json()) as {
    workstreams: ReadonlyArray<{ workstreamId: string }>;
  };
  expect(allLinksBody.workstreams.map((w) => w.workstreamId)).toEqual(createdLinkWsIds);
  expect(allLinksBody.workstreams.map((w) => w.workstreamId)).not.toContain(archivedWs.id);

  // 9. Cloud thread-tools catalog exposes d7_move_workstream_items and d7_reorder_workstream_tasks
  // dynamically so existing desktop installs get them without upgrading.
  const proxySession = { ...alice, sessionMethod: "machine-proxy" as const };
  const threadToolHeaders = {
    "Content-Type": "application/json",
    Authorization: `D7-Machine ${VALID_MACHINE_KEY}`,
    "X-D7-Thread-Id": "thr_cloud_catalog_caller",
    "X-D7-Environment-Id": "env_alice",
  };
  const catalogRes = await handleDockyardMultiplayerRoutes(
    new Request(`https://acme.d7.example${DOCKYARD_THREAD_TOOLS_PATH}`, {
      method: "GET",
      headers: threadToolHeaders,
    }),
    env,
    proxySession,
  );
  expect(catalogRes?.status).toBe(200);
  const catalogBody = (await catalogRes!.json()) as {
    tools: ReadonlyArray<{ name: string }>;
  };
  expect(catalogBody.tools.map((tool) => tool.name)).toEqual(
    expect.arrayContaining(["d7_move_workstream_items", "d7_reorder_workstream_tasks"]),
  );

  // Moving a task via POST /api/dockyard/thread-tools works end-to-end and rejects unknown keys.
  const badKeyRes = await handleDockyardMultiplayerRoutes(
    new Request(`https://acme.d7.example${DOCKYARD_THREAD_TOOLS_PATH}`, {
      method: "POST",
      headers: threadToolHeaders,
      body: JSON.stringify({
        name: "d7_move_workstream_items",
        arguments: {
          sourceWorkstreamId: destWs.id,
          destinationWorkstreamId: sourceWs.id,
          itemIds: [prereqTask.item.id],
          bogus: true,
        },
      }),
    }),
    env,
    proxySession,
  );
  expect(badKeyRes?.status).toBe(400);

  const cloudMoveRes = await handleDockyardMultiplayerRoutes(
    new Request(`https://acme.d7.example${DOCKYARD_THREAD_TOOLS_PATH}`, {
      method: "POST",
      headers: threadToolHeaders,
      body: JSON.stringify({
        name: "d7_move_workstream_items",
        arguments: {
          sourceWorkstreamId: destWs.id,
          destinationWorkstreamId: sourceWs.id,
          itemIds: [prereqTask.item.id],
        },
      }),
    }),
    env,
    proxySession,
  );
  expect(cloudMoveRes?.status).toBe(200);
  const cloudMoved = (await cloudMoveRes!.json()) as {
    movedItems: ReadonlyArray<WorkstreamItemRecord>;
  };
  expect(cloudMoved.movedItems[0]).toMatchObject({
    id: prereqTask.item.id,
    workstreamId: sourceWs.id,
  });

  // Reject blank/whitespace reorder anchors rather than silently falling back to top placement.
  const blankAnchorRes = await handleDockyardMultiplayerRoutes(
    new Request(`https://acme.d7.example${DOCKYARD_THREAD_TOOLS_PATH}`, {
      method: "POST",
      headers: threadToolHeaders,
      body: JSON.stringify({
        name: "d7_reorder_workstream_tasks",
        arguments: {
          workstreamId: sourceWs.id,
          taskIds: [prereqTask.item.id],
          afterTaskId: "   ",
        },
      }),
    }),
    env,
    proxySession,
  );
  expect(blankAnchorRes?.status).toBe(400);
  const sourceOrderBefore = (await orgDo.getWorkstream(sourceWs.id, aliceViewer))!.items
    .filter((i) => i.kind === "task" && i.filingState === "filed" && i.status !== "done")
    .map((i) => ({ id: i.id, sortOrder: i.sortOrder }));
  expect(sourceOrderBefore.find((entry) => entry.id === prereqTask.item.id)?.sortOrder).toBeNull();

  const cloudReorderRes = await handleDockyardMultiplayerRoutes(
    new Request(`https://acme.d7.example${DOCKYARD_THREAD_TOOLS_PATH}`, {
      method: "POST",
      headers: threadToolHeaders,
      body: JSON.stringify({
        name: "d7_reorder_workstream_tasks",
        arguments: {
          workstreamId: sourceWs.id,
          taskIds: [prereqTask.item.id],
        },
      }),
    }),
    env,
    proxySession,
  );
  expect(cloudReorderRes?.status).toBe(200);
  expect(((await cloudReorderRes!.json()) as { taskIds: ReadonlyArray<string> }).taskIds[0]).toBe(
    prereqTask.item.id,
  );

  // Threadless callers (voice without an open thread, write-capable outside MCP clients)
  // get non-thread-bound org tools and cannot invoke thread-bound tools.
  const threadlessHeaders = {
    "Content-Type": "application/json",
    Authorization: `D7-Machine ${VALID_MACHINE_KEY}`,
    "X-D7-Environment-Id": "env_alice",
  };
  const orgCatalogRes = await handleDockyardMultiplayerRoutes(
    new Request(`https://acme.d7.example${DOCKYARD_THREAD_TOOLS_PATH}`, {
      method: "GET",
      headers: threadlessHeaders,
    }),
    env,
    proxySession,
  );
  expect(orgCatalogRes?.status).toBe(200);
  const orgCatalogNames = (
    (await orgCatalogRes!.json()) as { tools: ReadonlyArray<{ name: string }> }
  ).tools.map((t) => t.name);
  expect(orgCatalogNames).toEqual(
    expect.arrayContaining(["d7_move_workstream_items", "d7_reorder_workstream_tasks"]),
  );
  expect(orgCatalogNames).not.toContain("d7_select");

  const threadlessWatchRes = await handleDockyardMultiplayerRoutes(
    new Request(`https://acme.d7.example${DOCKYARD_THREAD_TOOLS_PATH}`, {
      method: "POST",
      headers: threadlessHeaders,
      body: JSON.stringify({
        name: "d7_select",
        arguments: { action: "add", workstreamId: sourceWs.id },
      }),
    }),
    env,
    proxySession,
  );
  expect(threadlessWatchRes?.status).toBe(400);

  const threadlessMoveRes = await handleDockyardMultiplayerRoutes(
    new Request(`https://acme.d7.example${DOCKYARD_THREAD_TOOLS_PATH}`, {
      method: "POST",
      headers: threadlessHeaders,
      body: JSON.stringify({
        name: "d7_move_workstream_items",
        arguments: {
          sourceWorkstreamId: sourceWs.id,
          destinationWorkstreamId: destWs.id,
          itemIds: [prereqTask.item.id],
        },
      }),
    }),
    env,
    proxySession,
  );
  expect(threadlessMoveRes?.status).toBe(200);
  expect(
    ((await threadlessMoveRes!.json()) as { movedItems: ReadonlyArray<WorkstreamItemRecord> })
      .movedItems[0],
  ).toMatchObject({ id: prereqTask.item.id, workstreamId: destWs.id });
});

it("keeps task links reciprocal across workstreams and gates pickup on every unfinished blocker", async () => {
  const { orgDo, env, alice, db } = await createTestOrgHarness();
  const author = { userId: alice.userId, displayName: alice.displayName, avatarUrl: null };
  const create = (title: string) =>
    orgDo.createWorkstream({ title, goal: title, createdByUserId: alice.userId });
  const api = await create("API");
  const web = await create("Web");
  const add = async (id: string, title: string, body = "", autoFileAfterMs = 0) =>
    (await orgDo.addWorkstreamItem(id, {
      kind: "task",
      title,
      body,
      author,
      prompt: title,
      autoFileAfterMs,
    }))!.item.id;
  const schema = await add(api.id, "Define schema");
  const client = await add(web.id, "Generate client");
  const ship = await add(web.id, "Ship changes");
  const url = `/workstreams/${web.id}?item=${ship}`;
  const mention = await add(
    api.id,
    "Document release",
    `[ship](${url}) and [also](https://acme.d7.semistrict.com${url})`,
  );
  await add(
    api.id,
    "Examples",
    `\`[ship](${url})\` ![image](${url}) [other](https://example.org${url})`,
  );
  const pending = await add(api.id, "Private", `[ship](${url})`, 60_000);
  const links = async (id: string, task: string) =>
    (await orgDo.getWorkstream(id))!.items.find((row) => row.id === task)?.links ?? [];
  expect(await links(web.id, ship)).toEqual([
    expect.objectContaining({ relation: "mentioned_by", taskId: mention }),
  ]);
  expect(
    (await orgDo.setTaskLink({ taskId: ship, otherTaskId: pending, relation: "blocks" })).ok,
  ).toBe(false);
  // Simulate reopening saved workstreams from before link indexing existed.
  const cached = (await orgDo.getWorkstream(web.id))!.workstream;
  db.exec("DROP TABLE org_task_links");
  const upgraded = await createTestOrgHarness(db);
  const detail = (await upgraded.orgDo.getWorkstream(web.id))!;
  expect.soft(detail.workstream.syncRevision).toBeGreaterThan(cached.syncRevision!);
  expect(detail.items.find((row) => row.id === ship)?.links).toEqual([
    expect.objectContaining({ relation: "mentioned_by", taskId: mention }),
  ]);
  await orgDo.moveWorkstreamItems(web.id, { destinationWorkstreamId: api.id, itemIds: [ship] });
  await orgDo.updateWorkstreamItem(api.id, mention, { title: "Update release docs" });
  expect(await links(api.id, ship)).toEqual([
    expect.objectContaining({ relation: "mentioned_by", taskId: mention }),
  ]);
  await orgDo.moveWorkstreamItems(api.id, { destinationWorkstreamId: web.id, itemIds: [ship] });
  await orgDo.updateWorkstreamItem(api.id, mention, { body: "No longer linked" });
  expect(await links(web.id, ship)).toEqual([]);
  const link = async (taskId: string, otherTaskId: string, relation: string, remove = false) =>
    handleDockyardMultiplayerRoutes(
      new Request("https://acme.d7.example/api/dockyard/tasks/link", {
        method: "POST",
        body: JSON.stringify({ taskId, otherTaskId, relation, remove }),
      }),
      env,
      alice,
    );
  expect((await link(schema, ship, "blocks"))?.status).toBe(200);
  expect((await link(ship, client, "blocked_by"))?.status).toBe(200);
  expect((await link(ship, schema, "blocks"))?.status).toBe(400);
  expect((await link(client, client, "related"))?.status).toBe(400);
  expect((await link(schema, client, "related"))?.status).toBe(200);
  expect((await link(client, schema, "related"))?.status).toBe(200);
  expect(await links(api.id, schema)).toHaveLength(2);
  expect(await links(web.id, client)).toContainEqual(
    expect.objectContaining({ relation: "related", taskId: schema }),
  );
  expect((await link(client, schema, "related", true))?.status).toBe(200);
  expect(await links(api.id, schema)).toEqual([
    expect.objectContaining({ relation: "blocks", taskId: ship }),
  ]);
  await expect(
    orgDo.updateWorkstreamItem(web.id, client, {
      schedule: { triggerKind: "after_task", dependsOnTaskId: ship },
    }),
  ).rejects.toThrow(/cycle/);
  const ready = async () =>
    (await orgDo.listOrgTasks(alice.userId, { status: "ready" })).tasks.map((t) => t.item.id);
  expect(await ready()).not.toContain(ship);
  expect((await orgDo.claimWorkstreamTask(web.id, ship, author)).ok).toBe(false);
  await orgDo.completeWorkstreamTask(api.id, schema, author);
  expect(await ready()).not.toContain(ship);
  await orgDo.completeWorkstreamTask(web.id, client, author);
  expect(await ready()).toContain(ship);
  await orgDo.updateWorkstreamItem(api.id, schema, { status: "todo" });
  expect(await ready()).not.toContain(ship);
  await orgDo.deleteWorkstreamItem(api.id, schema);
  expect(await ready()).toContain(ship);
  const restarted = await createTestOrgHarness(db);
  expect(
    (await restarted.orgDo.getWorkstream(web.id))!.items.find((row) => row.id === ship)?.links,
  ).toEqual([expect.objectContaining({ relation: "blocked_by", taskId: client, done: true })]);
});

it("enforces task and thread preconditions for d7_suggest_close_workstream and closes workstream while settling all open threads", async () => {
  const { orgDo, orgEnv, env, alice, bob, carol } = await createTestOrgHarness();
  const settledCalls: Array<{
    readonly machineId: string;
    readonly owner: string;
    readonly threadId: string;
    readonly workstreamId: string;
  }> = [];
  const retiredCalls: Array<{
    readonly machineId: string;
    readonly owner: string;
    readonly threadId: string;
    readonly workstreamId: string;
  }> = [];
  (orgEnv as unknown as Record<string, unknown>).MACHINE_DO = {
    getByName: (machineId: string) => ({
      recallWorkstreamNotice: () => undefined,
      retireWorkstreamCoordinator: (owner: string, threadId: string, workstreamId: string) => {
        retiredCalls.push({ machineId, owner, threadId, workstreamId });
      },
      settleWorkstreamThread: (owner: string, threadId: string, workstreamId: string) => {
        if (machineId === "m_v4") {
          return { queued: false, reason: "protocol_lt_5" };
        }
        settledCalls.push({ machineId, owner, threadId, workstreamId });
        return { queued: true };
      },
    }),
  };

  await orgDo.handleMachineConnectivityChanged(alice.userId, "m_alice", true, {
    environmentId: "env_alice",
    label: "Alice Mac",
  });
  await orgDo.handleMachineConnectivityChanged(bob.userId, "m_bob", true, {
    environmentId: "env_bob",
    label: "Bob Linux",
  });
  await orgDo.handleMachineConnectivityChanged(alice.userId, "m_v4", true, {
    environmentId: "env_v4",
    label: "Old Desktop",
  });

  const ws = await orgDo.createWorkstream({
    title: "Close Flow",
    goal: "Finish all tasks and close cleanly",
    createdByUserId: alice.userId,
  });
  const author = { userId: alice.userId, displayName: alice.displayName, avatarUrl: null };
  const task1 = (await orgDo.addWorkstreamItem(ws.id, {
    kind: "task",
    title: "Task 1",
    author,
  }))!.item;
  const pendingSuggestion = (await orgDo.suggestTask({
    workstreamId: ws.id,
    title: "Pending task",
    prompt: "Do follow-up",
    author,
    autoFileAfterMs: 60_000,
  }))!;

  await orgDo.setWorkstreamCoordinator(
    ws.id,
    {
      threadId: "coord-1",
      environmentId: "env_alice",
      title: "Close Flow Coordinator",
      ownerUserId: alice.userId,
      ownerDisplayName: alice.displayName,
      ownerAvatarUrl: null,
      ownerLogin: alice.githubLogin,
      machineId: "m_alice",
    },
    { userId: alice.userId, userLogin: alice.githubLogin, canWrite: true },
  );
  await orgDo.linkWorkstreamThread(ws.id, {
    threadId: "worker-open",
    environmentId: "env_alice",
    title: "Worker Open",
    ownerUserId: alice.userId,
    ownerDisplayName: alice.displayName,
  });
  await orgDo.linkWorkstreamThread(ws.id, {
    threadId: "worker-bob",
    environmentId: "env_bob",
    title: "Bob Worker",
    ownerUserId: bob.userId,
    ownerDisplayName: bob.displayName,
  });
  await orgDo.linkWorkstreamThread(ws.id, {
    threadId: "worker-settled",
    environmentId: "env_alice",
    title: "Worker Settled",
    ownerUserId: alice.userId,
    ownerDisplayName: alice.displayName,
  });

  await orgDo.recordWorkstreamThread(alice.userId, "coord-1", {
    status: "working",
    finishedAt: null,
  });
  await orgDo.recordWorkstreamThread(alice.userId, "worker-open", {
    status: "working",
    finishedAt: null,
  });
  await orgDo.recordWorkstreamThread(bob.userId, "worker-bob", {
    status: "idle",
    finishedAt: null,
  });
  await orgDo.recordWorkstreamThread(alice.userId, "worker-settled", {
    status: "settled",
    finishedAt: null,
  });

  const coordCaller = {
    machine: "m_alice",
    watcher: "coord-1",
    owner: alice.userId,
    login: alice.githubLogin,
  };

  // Blocked by both incomplete tasks (filed + pending suggestion) and another working thread.
  const blockedAll = await orgDo.suggestCloseWorkstream(
    ws.id,
    { summary: "Almost done" },
    coordCaller,
  );
  expect(blockedAll.ok).toBe(false);
  if (!blockedAll.ok) {
    expect(blockedAll.status).toBe(409);
    expect(blockedAll.incompleteTasks?.map((t) => t.id).sort()).toEqual(
      [task1.id, pendingSuggestion.item.id].sort(),
    );
    expect(blockedAll.workingThreads).toEqual([{ threadId: "worker-open", title: "Worker Open" }]);
  }

  // Complete filed task and dismiss pending suggestion; still blocked by worker-open working.
  await orgDo.completeWorkstreamTask(ws.id, task1.id, author);
  await orgDo.deleteWorkstreamItem(ws.id, pendingSuggestion.item.id);
  const blockedWorking = await orgDo.suggestCloseWorkstream(ws.id, {}, coordCaller);
  expect(blockedWorking.ok).toBe(false);
  if (!blockedWorking.ok) {
    expect(blockedWorking.status).toBe(409);
    expect(blockedWorking.incompleteTasks).toEqual([]);
    expect(blockedWorking.workingThreads).toEqual([
      { threadId: "worker-open", title: "Worker Open" },
    ]);
  }

  // Once worker-open finishes, coordinator can suggest closing even while coord-1 itself is working.
  await orgDo.recordWorkstreamThread(alice.userId, "worker-open", {
    status: "idle",
    finishedAt: null,
  });
  const suggested = await orgDo.suggestCloseWorkstream(
    ws.id,
    { summary: "All tasks shipped." },
    coordCaller,
  );
  expect(suggested).toEqual({
    ok: true,
    suggestion: {
      workstreamId: ws.id,
      title: "Close Flow",
      summary: "All tasks shipped.",
      completedTaskCount: 1,
      openThreadCount: 3,
    },
  });

  // Read-only session cannot close the workstream via HTTP route.
  const readOnlyBob = { ...bob, isAdmin: false, permissions: ["threads:read"] };
  const forbiddenClose = await handleDockyardMultiplayerRoutes(
    new Request(`https://acme.d7.example/api/dockyard/workstreams/${ws.id}/close`, {
      method: "POST",
    }),
    env,
    readOnlyBob,
  );
  expect(forbiddenClose?.status).toBe(403);

  // Closing via HTTP route still blocks (409) while coord-1 itself is working.
  const blockedCloseRes = await handleDockyardMultiplayerRoutes(
    new Request(`https://acme.d7.example/api/dockyard/workstreams/${ws.id}/close`, {
      method: "POST",
    }),
    env,
    alice,
  );
  expect(blockedCloseRes?.status).toBe(409);
  const blockedCloseBody = (await blockedCloseRes!.json()) as {
    workingThreads?: ReadonlyArray<{ threadId: string }>;
  };
  expect(blockedCloseBody.workingThreads?.map((t) => t.threadId)).toEqual(["coord-1"]);

  // Once coord-1 goes idle, verify private blocker redaction & per-thread permissions for a
  // non-participant org member with threads:write (carol).
  await orgDo.recordWorkstreamThread(alice.userId, "coord-1", {
    status: "idle",
    finishedAt: null,
  });
  await orgDo.updateThreadAccess({
    threadId: "bob-private",
    environmentId: "env_bob",
    title: "Secret Salary Fix",
    actingUserId: bob.userId,
    actingDisplayName: bob.displayName,
    actingAvatarUrl: bob.avatarUrl,
    actingCanWrite: true,
    accessMode: "private",
  });
  await orgDo.linkWorkstreamThread(ws.id, {
    threadId: "bob-private",
    environmentId: "env_bob",
    title: "Secret Salary Fix",
    ownerUserId: bob.userId,
    ownerDisplayName: bob.displayName,
  });
  await orgDo.recordWorkstreamThread(bob.userId, "bob-private", {
    status: "working",
    finishedAt: null,
  });
  const carolCaller = {
    machine: "m_carol",
    watcher: "carol-thread",
    owner: carol.userId,
    login: carol.githubLogin,
  };
  const redactedSuggest = await orgDo.suggestCloseWorkstream(ws.id, {}, carolCaller);
  expect(redactedSuggest.ok).toBe(false);
  if (!redactedSuggest.ok) {
    expect(redactedSuggest.status).toBe(409);
    expect(redactedSuggest.workingThreads).toEqual([]);
    expect(redactedSuggest.hiddenWorkingThreadCount).toBe(1);
    expect(redactedSuggest.error).not.toContain("Secret Salary Fix");
    expect(redactedSuggest.error).not.toContain("bob-private");
  }

  // Once bob-private goes idle, carol STILL cannot close (403) because she lacks permission on bob-private.
  await orgDo.recordWorkstreamThread(bob.userId, "bob-private", {
    status: "idle",
    finishedAt: null,
  });
  const unpermittedCloseRes = await handleDockyardMultiplayerRoutes(
    new Request(`https://acme.d7.example/api/dockyard/workstreams/${ws.id}/close`, {
      method: "POST",
    }),
    env,
    carol,
  );
  expect(unpermittedCloseRes?.status).toBe(403);
  expect((await orgDo.getWorkstream(ws.id))?.workstream.status).toBe("active");

  // Unlink bob-private and link an open thread on an older v4 machine to verify partial-settlement reporting.
  await orgDo.unlinkWorkstreamThread(ws.id, "bob-private", {
    userId: bob.userId,
    userLogin: bob.githubLogin,
    canWrite: true,
  });
  await orgDo.linkWorkstreamThread(ws.id, {
    threadId: "worker-v4",
    environmentId: "env_v4",
    title: "Old Desktop Worker",
    ownerUserId: alice.userId,
    ownerDisplayName: alice.displayName,
  });
  await orgDo.recordWorkstreamThread(alice.userId, "worker-v4", {
    status: "idle",
    finishedAt: null,
  });

  // Closing succeeds, marks workstream completed, retires coordinator, explicitly settles volunteer coord-1
  // and open v5 threads, skips already-settled threads, and reports the v4 thread in unsettledThreads.
  const closeRes = await handleDockyardMultiplayerRoutes(
    new Request(`https://acme.d7.example/api/dockyard/workstreams/${ws.id}/close`, {
      method: "POST",
    }),
    env,
    alice,
  );
  expect(closeRes?.status).toBe(200);
  const closed = (await closeRes!.json()) as {
    workstream: WorkstreamSummary;
    settledThreadIds: string[];
    unsettledThreads: Array<{ threadId: string; environmentId: string | null; reason: string }>;
    threadsToSettle: Array<{ threadId: string; environmentId: string | null }>;
  };
  expect(closed.workstream.status).toBe("completed");
  expect(closed.settledThreadIds.sort()).toEqual(["coord-1", "worker-bob", "worker-open"]);
  expect(closed.unsettledThreads).toEqual([
    { threadId: "worker-v4", environmentId: "env_v4", reason: "protocol_lt_5" },
  ]);
  expect(closed.threadsToSettle).toEqual([{ threadId: "worker-v4", environmentId: "env_v4" }]);
  expect(retiredCalls).toEqual([
    { machineId: "m_alice", owner: alice.userId, threadId: "coord-1", workstreamId: ws.id },
  ]);
  expect(settledCalls).toEqual([
    { machineId: "m_alice", owner: alice.userId, threadId: "coord-1", workstreamId: ws.id },
    { machineId: "m_alice", owner: alice.userId, threadId: "worker-open", workstreamId: ws.id },
    { machineId: "m_bob", owner: bob.userId, threadId: "worker-bob", workstreamId: ws.id },
  ]);

  // Suggesting or closing an already-closed workstream returns 409.
  const afterCloseSuggest = await orgDo.suggestCloseWorkstream(ws.id, {}, coordCaller);
  expect(afterCloseSuggest.ok).toBe(false);
  const afterCloseApply = await orgDo.closeWorkstream(ws.id, {
    userId: alice.userId,
    userLogin: alice.githubLogin,
    canWrite: true,
  });
  expect(afterCloseApply.ok).toBe(false);
});
