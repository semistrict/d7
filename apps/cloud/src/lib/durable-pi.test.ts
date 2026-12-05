import { describe, expect, it, vi } from "vite-plus/test";
import {
  latestProviderTurnForAttempt,
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadShell,
  OrchestratorMcpThreadReadResult,
  ProviderInstanceId,
  resolveProjectProviderInstanceEnabled,
  ServerConfig,
} from "@t3tools/contracts";
import {
  AssistantEntry,
  ToolResultEntry,
  UserEntry,
  type ConversationView,
  type EntryRecord,
  type LiveState,
} from "@earendil-works/pi-durable";
import * as Schema from "effect/Schema";
import { isHotbedSystemOrg, resolveDefaultNewOrgBackendKind, type AppEnv } from "../env.ts";
import { HOTBED_ISOLATION_CUTOFF_MS, syncHotbedProjectsForOrg } from "./hotbed-project-sync.ts";
import {
  buildDurablePiServerConfig,
  buildDurablePiServerProvider,
  DURABLE_PI_DEFAULT_MODEL_ID,
  DURABLE_PI_DEFAULT_MODEL_SLUG,
  mergeDurablePiProviderIntoServerConfig,
  parseDurablePiModelSlug,
} from "./durable-pi-models.ts";
import {
  authorizeDurablePiDistributedMutation,
  buildDurablePiMcpThreadReadResult,
  buildDurablePiProjectionAndShell,
  extractLiveStateFromView,
  type DurablePiThreadMeta,
} from "./durable-pi-protocol.ts";
import {
  isExcludedSyncPath,
  resolveWorkspacePath,
  runHybridBash,
  shouldEscalateBashToContainer,
  type DurablePiToolHost,
} from "./durable-pi-tools.ts";
import { isDurablePiSandboxId, vmIdForDurablePiThread, vmIdForThread } from "./sandbox-ids.ts";

const decodeServerConfig = Schema.decodeUnknownSync(Schema.toCodecJson(ServerConfig));
const decodeProjection = Schema.decodeUnknownSync(
  Schema.toCodecJson(OrchestrationV2ThreadProjection),
);
const decodeShell = Schema.decodeUnknownSync(Schema.toCodecJson(OrchestrationV2ThreadShell));

describe("per-org backend routing & sandbox IDs", () => {
  it("distinguishes Durable Pi sandbox IDs from legacy VM sandbox IDs", () => {
    const piId = vmIdForDurablePiThread("org_abc123", "usr_def456", "thr_789");
    const vmId = vmIdForThread("org_abc123", "usr_def456", "thr_789");

    expect(piId.startsWith("dy7-pi-")).toBe(true);
    expect(vmId.startsWith("dy7-t-")).toBe(true);
    expect(isDurablePiSandboxId(piId)).toBe(true);
    expect(isDurablePiSandboxId(vmId)).toBe(false);
    expect(isDurablePiSandboxId(null)).toBe(false);
  });

  it("defaults new orgs to durable-pi and restricts global Hotbed to HOTBED_SYSTEM_ORGS", () => {
    expect(resolveDefaultNewOrgBackendKind({} as AppEnv)).toBe("durable-pi");
    expect(
      resolveDefaultNewOrgBackendKind({ DEFAULT_NEW_ORG_BACKEND: "cloudflare" } as AppEnv),
    ).toBe("cloudflare");
    expect(resolveDefaultNewOrgBackendKind({ DEFAULT_NEW_ORG_BACKEND: "hotbed" } as AppEnv)).toBe(
      "hotbed",
    );

    const hotbedEnv = {
      SANDBOX_BACKEND: "hotbed",
      HOTBED_URL: "https://hotbed.internal",
      HOTBED_TOKEN: "hbu_secret",
      HOTBED_SYSTEM_ORGS: "semistrict, org_internal",
    } as AppEnv;

    expect(isHotbedSystemOrg(hotbedEnv, { orgId: "org_1", slug: "semistrict" })).toBe(true);
    expect(isHotbedSystemOrg(hotbedEnv, { orgId: "org_1", slug: "SEMISTRICT" })).toBe(true);
    expect(isHotbedSystemOrg(hotbedEnv, { orgId: "org_internal", slug: "other" })).toBe(true);
    expect(isHotbedSystemOrg(hotbedEnv, { orgId: "org_new", slug: "acme" })).toBe(false);

    // Without global Hotbed credentials, even an allowlisted org cannot use system Hotbed
    const noTokenEnv = {
      SANDBOX_BACKEND: "hotbed",
      HOTBED_SYSTEM_ORGS: "semistrict",
    } as AppEnv;
    expect(isHotbedSystemOrg(noTokenEnv, { orgId: "org_1", slug: "semistrict" })).toBe(false);
  });
});

describe("durable-pi model routing & ServerConfig", () => {
  it("forces Cloudflare Workers AI DeepSeek V4.1 Flash for Durable Pi threads", () => {
    const expected = {
      provider: "cloudflare",
      id: "@cf/deepseek-ai/deepseek-v4.1-flash-1017",
      slug: "cloudflare/@cf/deepseek-ai/deepseek-v4.1-flash-1017",
    };
    expect(DURABLE_PI_DEFAULT_MODEL_ID).toBe("@cf/deepseek-ai/deepseek-v4.1-flash-1017");
    expect(DURABLE_PI_DEFAULT_MODEL_SLUG).toBe(
      "cloudflare/@cf/deepseek-ai/deepseek-v4.1-flash-1017",
    );
    expect(parseDurablePiModelSlug(null)).toEqual(expected);
    expect(parseDurablePiModelSlug("anthropic/claude-sonnet-4-5")).toEqual(expected);
    expect(parseDurablePiModelSlug("openai-codex/gpt-5.3-codex")).toEqual(expected);
    expect(parseDurablePiModelSlug("cloudflare/@cf/zai-org/glm-4.7-flash")).toEqual(expected);
  });

  it("builds a schema-valid ServerConfig at the edge and merges Pi Durable into VM org configs", async () => {
    const raw = await buildDurablePiServerConfig({
      environmentId: "env_test_pi",
      label: "Dockyard 7",
      connectedCredentials: [],
    });

    const decoded = decodeServerConfig(raw);
    expect(decoded.providers).toHaveLength(1);
    const pi = decoded.providers[0]!;
    expect(pi.instanceId).toBe("pi");
    expect(pi.driver).toBe("pi");
    expect(pi.status).toBe("ready");
    expect(pi.models).toHaveLength(1);
    expect(pi.models[0]!.slug).toBe("cloudflare/@cf/deepseek-ai/deepseek-v4.1-flash-1017");
    expect(pi.models[0]!.isDefault).toBe(true);
    expect(
      resolveProjectProviderInstanceEnabled(decoded.settings, null, ProviderInstanceId.make("pi")),
    ).toBe(true);

    // Merging into a Hotbed/VM ServerConfig replaces any unready CLI pi entry, enables pi in settings, and keeps other providers
    const piProvider = await buildDurablePiServerProvider({});
    const merged = mergeDurablePiProviderIntoServerConfig(
      {
        ...raw,
        settings: { ...(raw.settings as Record<string, unknown>), providerInstances: {} },
        providers: [
          { instanceId: "claudeAgent", driver: "claudeAgent", status: "ready" },
          { instanceId: "pi", driver: "pi", status: "error", installed: false },
          { instanceId: "codex", driver: "codex", status: "ready" },
        ],
      },
      piProvider,
    );
    const mergedProviders = merged.providers as Array<Record<string, unknown>>;
    expect(mergedProviders).toHaveLength(3);
    expect(mergedProviders.map((p) => p.instanceId)).toEqual(["claudeAgent", "pi", "codex"]);
    expect(mergedProviders[1]!.status).toBe("ready");
    expect(mergedProviders[1]!.installed).toBe(true);
    const decodedMerged = decodeServerConfig(merged);
    expect(
      resolveProjectProviderInstanceEnabled(
        decodedMerged.settings,
        null,
        ProviderInstanceId.make("pi"),
      ),
    ).toBe(true);
  });
});

describe("durable-pi hybrid bash routing", () => {
  it("keeps pure shell, text processing, and git commands in just-bash", () => {
    expect(shouldEscalateBashToContainer("ls -la src/").escalate).toBe(false);
    expect(shouldEscalateBashToContainer("cat package.json | jq .name").escalate).toBe(false);
    expect(shouldEscalateBashToContainer("grep -rn 'TODO' src | head -20").escalate).toBe(false);
    expect(shouldEscalateBashToContainer("git status && git diff --stat").escalate).toBe(false);
    expect(shouldEscalateBashToContainer("FOO=bar echo $FOO").escalate).toBe(false);
    expect(
      shouldEscalateBashToContainer("mkdir -p src/foo && sed -n '1,10p' README.md").escalate,
    ).toBe(false);
  });

  it("proactively escalates native toolchains and binaries to container", () => {
    expect(shouldEscalateBashToContainer("pnpm test").escalate).toBe(true);
    expect(shouldEscalateBashToContainer("npm run build").escalate).toBe(true);
    expect(shouldEscalateBashToContainer("node -e 'console.log(1)'").escalate).toBe(true);
    expect(shouldEscalateBashToContainer("cargo test --workspace").escalate).toBe(true);
    expect(shouldEscalateBashToContainer("python3 -m pytest").escalate).toBe(true);
    expect(shouldEscalateBashToContainer("./scripts/check.sh").escalate).toBe(true);
    expect(shouldEscalateBashToContainer("cat foo.txt && pnpm test").escalate).toBe(true);
  });

  it("honors explicit runtime preference overrides", () => {
    expect(shouldEscalateBashToContainer("ls -la", "container").escalate).toBe(true);
    expect(shouldEscalateBashToContainer("pnpm test", "just-bash").escalate).toBe(false);
  });

  it("normalizes workspace paths and filters excluded container sync paths", () => {
    expect(resolveWorkspacePath("/workspace/repo", "src/index.ts")).toBe(
      "/workspace/repo/src/index.ts",
    );
    expect(resolveWorkspacePath("/workspace/repo", "../etc/passwd")).toBe("/workspace/etc/passwd");
    expect(resolveWorkspacePath("/workspace/repo", "/workspace/repo/a/b")).toBe(
      "/workspace/repo/a/b",
    );
    expect(isExcludedSyncPath("node_modules/pkg/index.js")).toBe(true);
    expect(isExcludedSyncPath("apps/web/dist/main.js")).toBe(true);
    expect(isExcludedSyncPath("build/go/current/bin/go")).toBe(true);
    expect(isExcludedSyncPath("vendor/github.com/pkg/errors/errors.go")).toBe(true);
    expect(isExcludedSyncPath("src/index.ts")).toBe(false);
  });

  it("proactively runs escalated commands in container without invoking just-bash", async () => {
    const execInContainer = vi.fn(async () => ({
      stdout: "all tests passed\n",
      stderr: "",
      exitCode: 0,
    }));
    const onWorkspaceMutated = vi.fn();
    const host: DurablePiToolHost = {
      getWorkspace: () => {
        throw new Error("should not touch workspace on proactive escalation");
      },
      getWorkspaceRoot: () => "/workspace/repo",
      getRepoInfo: () => ({ repoFullName: "acme/app", defaultBranch: "main" }),
      hasContainerBackend: () => true,
      execInContainer,
      onWorkspaceMutated,
    };

    const result = await runHybridBash(host, { command: "pnpm test" });
    expect(result.backend).toBe("container");
    expect(result.escalated).toBe(true);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("all tests passed\n");
    expect(execInContainer).toHaveBeenCalledTimes(1);
    expect(onWorkspaceMutated).toHaveBeenCalledTimes(1);
  });
});

describe("durable-pi protocol translation", () => {
  const baseMeta: DurablePiThreadMeta = {
    threadId: "thr_pi_1",
    projectId: "proj_1",
    title: "Fix sidebar bug",
    modelSlug: DURABLE_PI_DEFAULT_MODEL_SLUG,
    runtimeMode: "auto-accept-edits",
    interactionMode: "default",
    branch: "main",
    worktreePath: "/workspace/repo",
    createdAt: 1_750_000_000_000,
    updatedAt: 1_750_000_010_000,
    archivedAt: null,
    deletedAt: null,
    pinnedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
  };

  it("translates Pi Durable entries + live streaming state into schema-valid V2 projection and shell", () => {
    const entries: Array<EntryRecord> = [
      {
        id: 1 as EntryRecord["id"],
        conversationId: 1 as EntryRecord["conversationId"],
        kind: UserEntry.kind,
        model: [
          {
            role: "user",
            content: "Check package.json and run tests",
            timestamp: 1_750_000_001_000,
          },
        ],
      },
      {
        id: 2 as EntryRecord["id"],
        conversationId: 1 as EntryRecord["conversationId"],
        kind: AssistantEntry.kind,
        model: [
          {
            role: "assistant",
            api: "openai-completions",
            provider: "cloudflare",
            model: DURABLE_PI_DEFAULT_MODEL_ID,
            stopReason: "toolUse",
            timestamp: 1_750_000_002_000,
            usage: {
              input: 100,
              output: 40,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 140,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            content: [
              { type: "thinking", thinking: "Let me inspect package.json first." },
              {
                type: "toolCall",
                id: "call_read_1",
                name: "read",
                arguments: { path: "package.json" },
              },
              {
                type: "toolCall",
                id: "call_bash_1",
                name: "bash",
                arguments: { command: "pnpm test" },
              },
              {
                type: "toolCall",
                id: "call_edit_1",
                name: "edit",
                arguments: { path: "src/app.ts", oldText: "a", newText: "b" },
              },
            ],
          },
        ],
      },
      {
        id: 3 as EntryRecord["id"],
        conversationId: 1 as EntryRecord["conversationId"],
        kind: ToolResultEntry.kind,
        model: [
          {
            role: "toolResult",
            toolCallId: "call_read_1",
            toolName: "read",
            content: [{ type: "text", text: '{"name":"demo"}' }],
            isError: false,
            timestamp: 1_750_000_003_000,
          },
          {
            role: "toolResult",
            toolCallId: "call_bash_1",
            toolName: "bash",
            content: [{ type: "text", text: "ok\n" }],
            details: { exitCode: 0, backend: "container", escalated: true },
            isError: false,
            timestamp: 1_750_000_004_000,
          },
          {
            role: "toolResult",
            toolCallId: "call_edit_1",
            toolName: "edit",
            content: [{ type: "text", text: "Edited src/app.ts" }],
            details: { path: "src/app.ts" },
            isError: false,
            timestamp: 1_750_000_005_000,
          },
        ],
      },
    ];

    const live: LiveState = {
      run: {
        taskId: 10 as NonNullable<LiveState["run"]>["taskId"],
        inputs: [1 as NonNullable<LiveState["run"]>["inputs"][number]],
        turns: 2,
      },
      generation: {
        attempt: 1,
        message: {
          role: "assistant",
          api: "openai-completions",
          provider: "cloudflare",
          model: DURABLE_PI_DEFAULT_MODEL_ID,
          stopReason: "stop",
          timestamp: 1_750_000_006_000,
          usage: {
            input: 200,
            output: 20,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 220,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          content: [{ type: "text", text: "Tests passed after editing src/app.ts." }],
        },
      },
      tools: [],
    };

    const built = buildDurablePiProjectionAndShell({
      meta: baseMeta,
      entries,
      live,
    });

    const decodedProjection = decodeProjection(built.encodedProjection);
    const decodedShell = decodeShell(built.encodedShell);

    expect(decodedProjection.thread.id).toBe("thr_pi_1");
    expect(decodedProjection.thread.activeProviderThreadId).toBe("pthread_thr_pi_1");
    expect(decodedProjection.runs).toHaveLength(1);
    const activeRun = decodedProjection.runs[0]!;
    expect(activeRun.status).toBe("running");
    expect(activeRun.activeAttemptId).toBe("att_thr_pi_1_1");
    expect(activeRun.providerThreadId).toBe("pthread_thr_pi_1");
    expect(decodedProjection.providerSessions).toHaveLength(1);
    expect(decodedProjection.providerSessions[0]!.status).toBe("running");
    expect(decodedProjection.providerSessions[0]!.driver).toBe("pi");
    expect(decodedProjection.providerThreads).toHaveLength(1);
    expect(decodedProjection.providerThreads[0]!.status).toBe("active");
    expect(decodedProjection.attempts).toHaveLength(1);
    expect(decodedProjection.attempts[0]!.status).toBe("running");
    expect(decodedProjection.providerTurns).toHaveLength(1);
    const activeTurn = latestProviderTurnForAttempt(
      decodedProjection.providerTurns,
      activeRun.activeAttemptId,
    );
    // Ensures client-runtime's summarizeThreadRun never falls back to "Starting Pi" while running.
    expect(activeTurn?.status).toBe("running");

    const itemTypes = decodedProjection.turnItems.map((i) => i.type);
    expect(itemTypes).toContain("user_message");
    expect(itemTypes).toContain("reasoning");
    expect(itemTypes).toContain("dynamic_tool");
    expect(itemTypes).toContain("command_execution");
    expect(itemTypes).toContain("file_change");
    expect(itemTypes).toContain("assistant_message");

    expect(decodedShell.status).toBe("running");
    expect(decodedShell.activeProviderThreadId).toBe("pthread_thr_pi_1");
    expect(decodedShell.latestVisibleMessage?.text).toContain("Tests passed");

    // Settled/idle projections report a ready session and completed turn
    const settled = buildDurablePiProjectionAndShell({
      meta: { ...baseMeta, userMessageIds: ["msg_client_turn_1"] },
      entries,
      live: null,
    });
    const decodedSettled = decodeProjection(settled.encodedProjection);
    expect(decodedSettled.providerSessions[0]!.status).toBe("ready");
    expect(decodedSettled.providerThreads[0]!.status).toBe("idle");
    expect(decodedSettled.runs[0]!.status).toBe("completed");
    expect(decodedSettled.providerTurns[0]!.status).toBe("completed");
    // Preserving client-supplied messageIds lets optimistic user messages reconcile without duplicates.
    expect(decodedSettled.runs[0]!.userMessageId).toBe("msg_client_turn_1");
    expect(decodedSettled.messages[0]!.id).toBe("msg_client_turn_1");
    const firstUserTurnItem = decodedSettled.turnItems.find((i) => i.type === "user_message");
    expect(firstUserTurnItem?.type === "user_message" ? firstUserTurnItem.messageId : null).toBe(
      "msg_client_turn_1",
    );

    const fakeView = {
      docs: { "pi.live": live },
    } as unknown as ConversationView;
    expect(extractLiveStateFromView(fakeView)).toEqual(live);
  });

  it("prunes pre-isolation leaked global Hotbed projects once on non-system orgs", async () => {
    const prunedCalls: Array<{
      readonly repoFullNames: ReadonlyArray<string>;
      readonly createdBeforeMs: number;
      readonly maintenanceKey?: string;
    }> = [];
    const completedKeys = new Set<string>();
    const fakeOrgStub = {
      getSandboxConfig: async () => null,
      hasCompletedMaintenance: async (key: string) => completedKeys.has(key),
      pruneLeakedSystemHotbedProjects: async (input: {
        readonly repoFullNames: ReadonlyArray<string>;
        readonly createdBeforeMs: number;
        readonly maintenanceKey?: string;
      }) => {
        prunedCalls.push(input);
        completedKeys.add(input.maintenanceKey ?? "hotbed_leak_pruned_v1");
        return { prunedCount: 2, clearedBaseSnapshots: 0 };
      },
    };
    const fakeEnv = {
      SANDBOX_BACKEND: "hotbed",
      DEFAULT_NEW_ORG_BACKEND: "durable-pi",
      HOTBED_SYSTEM_ORGS: "semistrict",
      HOTBED_URL: "https://hotbed.example.test",
      HOTBED_TOKEN: "hbu_test_secret",
      ORG_DO: { getByName: () => fakeOrgStub },
      ORG_REGISTRY_DO: {
        getByName: () => ({
          getOrg: async () => ({ orgId: "org_work_1", slug: "langchain", name: "langchain" }),
        }),
      },
    } as unknown as AppEnv;

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/ListProjects")) {
        return Response.json({
          projects: [
            { name: "d7", repos: ["github.com/semistrict/d7"] },
            { name: "unkernel", repos: ["github.com/pithings/unkernel"] },
          ],
        });
      }
      if (url.endsWith("/ListRepos")) {
        return Response.json({
          repos: [{ id: "r1", url: "https://github.com/semistrict/omnigent.git", branch: "main" }],
        });
      }
      return Response.json({}, { status: 404 });
    }) as typeof fetch;

    try {
      await syncHotbedProjectsForOrg(fakeEnv, "org_work_1", { orgSlug: "langchain" });
      await syncHotbedProjectsForOrg(fakeEnv, "org_work_1", { orgSlug: "langchain" });
    } finally {
      globalThis.fetch = origFetch;
    }

    expect(prunedCalls).toHaveLength(1);
    expect(prunedCalls[0]!.createdBeforeMs).toBe(HOTBED_ISOLATION_CUTOFF_MS);
    expect(new Set(prunedCalls[0]!.repoFullNames)).toEqual(
      new Set(["semistrict/d7", "pithings/unkernel", "semistrict/omnigent"]),
    );
  });

  it("strips injected startup identity and queued context from projected user messages", () => {
    const rawSubmitted = [
      "<your_persistent_identity>",
      'You are the persistent agent "Triage" (threadId: thr_pi_1).',
      "Role: Triages issues.",
      "</your_persistent_identity>",
      "",
      "Queued context for this turn:",
      '[Message from another T3 thread "Builder" (threadId: thr_2)]\nHeads up on CI.',
      "",
      "User message:",
      "Check the latest failures.",
    ].join("\n");
    const entries: Array<EntryRecord> = [
      {
        id: 1 as EntryRecord["id"],
        conversationId: 1 as EntryRecord["conversationId"],
        kind: UserEntry.kind,
        model: [
          {
            role: "user",
            content: rawSubmitted,
            timestamp: 1_750_000_001_000,
          },
        ],
      },
    ];
    const built = buildDurablePiProjectionAndShell({
      meta: {
        threadId: "thr_pi_1",
        projectId: "proj_1",
        title: "Triage",
        modelSlug: DURABLE_PI_DEFAULT_MODEL_SLUG,
        runtimeMode: "auto-accept-edits",
        interactionMode: "default",
        branch: "main",
        worktreePath: "/workspace/repo",
        createdAt: 1_750_000_000_000,
        updatedAt: 1_750_000_010_000,
        archivedAt: null,
        deletedAt: null,
        pinnedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        userDisplayTextByPrompt: new Map([[rawSubmitted, "Check the latest failures."]]),
      },
      entries,
    });
    expect(built.projection.messages[0]?.text).toBe("Check the latest failures.");
    const userItem = built.projection.turnItems.find((item) => item.type === "user_message");
    expect(userItem?.type === "user_message" ? userItem.text : null).toBe(
      "Check the latest failures.",
    );

    const readResult = buildDurablePiMcpThreadReadResult({
      projection: built.projection,
      shell: built.shell,
    });
    const decodeReadResult = Schema.decodeUnknownSync(
      Schema.toCodecJson(OrchestratorMcpThreadReadResult),
    );
    const decodedRead = decodeReadResult(readResult);
    expect(decodedRead.thread.threadId).toBe("thr_pi_1");
    expect(decodedRead.items).toHaveLength(1);
    expect(decodedRead.items[0]?.text).toBe("Check the latest failures.");
  });

  it("enforces mode, interaction-mode, link, and owner checks for distributed Pi mutations", () => {
    // Restricted runtime mode cannot mutate a broader target thread.
    expect(
      authorizeDurablePiDistributedMutation({
        callerScope: {
          capabilities: ["orchestration"],
          client: {
            access: "auto",
            narrowedTo: { runtimeMode: "auto", interactionMode: "default" },
          },
        },
        targetRuntimeMode: "full-access",
        targetInteractionMode: "default",
      }),
    ).toMatchObject({ ok: false, code: "runtime_mode_escalation_denied" });

    // Plan caller cannot mutate a default-interaction target thread.
    expect(
      authorizeDurablePiDistributedMutation({
        callerScope: {
          capabilities: ["orchestration"],
          client: {
            access: "full-access",
            narrowedTo: { runtimeMode: "full-access", interactionMode: "plan" },
          },
        },
        targetRuntimeMode: "auto",
        targetInteractionMode: "default",
      }),
    ).toMatchObject({ ok: false, code: "interaction_mode_escalation_denied" });

    // Fenced linked caller cannot mutate a Durable Pi thread.
    expect(
      authorizeDurablePiDistributedMutation({
        callerScope: {
          capabilities: ["orchestration"],
          client: { access: "auto", linked: true },
        },
        targetRuntimeMode: "auto",
        targetInteractionMode: "default",
      }),
    ).toMatchObject({ ok: false, code: "capability_denied" });

    // Equal or broader unlinked caller succeeds for normal mutations.
    expect(
      authorizeDurablePiDistributedMutation({
        callerScope: {
          capabilities: ["orchestration"],
          client: {
            access: "auto",
            narrowedTo: { runtimeMode: "auto", interactionMode: "default" },
          },
        },
        targetRuntimeMode: "auto-accept-edits",
        targetInteractionMode: "default",
      }),
    ).toEqual({ ok: true });

    // Owner-only persistent rename requires full-access/default.
    expect(
      authorizeDurablePiDistributedMutation({
        callerScope: {
          capabilities: ["orchestration"],
          client: {
            access: "auto",
            narrowedTo: { runtimeMode: "auto", interactionMode: "default" },
          },
        },
        targetRuntimeMode: "auto",
        targetInteractionMode: "default",
        ownerOnly: true,
      }),
    ).toMatchObject({ ok: false, code: "capability_denied" });

    // narrowedTo cannot escalate above client.access grant.
    expect(
      authorizeDurablePiDistributedMutation({
        callerScope: {
          capabilities: ["orchestration"],
          client: {
            access: "auto",
            narrowedTo: { runtimeMode: "full-access", interactionMode: "default" },
          },
        },
        targetRuntimeMode: "auto",
        targetInteractionMode: "default",
        ownerOnly: true,
      }),
    ).toMatchObject({ ok: false, code: "capability_denied" });
  });
});
