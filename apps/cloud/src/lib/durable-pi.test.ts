import { describe, expect, it, vi } from "vite-plus/test";
import { ServerConfig } from "@t3tools/contracts";
import { OrchestrationV2ThreadProjection, OrchestrationV2ThreadShell } from "@t3tools/contracts";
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
import {
  buildDurablePiServerConfig,
  DURABLE_PI_DEFAULT_MODEL_ID,
  DURABLE_PI_DEFAULT_MODEL_SLUG,
  parseDurablePiModelSlug,
} from "./durable-pi-models.ts";
import {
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
  it("parses provider-prefixed and bare model slugs accurately", () => {
    expect(parseDurablePiModelSlug(null)).toEqual({
      provider: "cloudflare",
      id: DURABLE_PI_DEFAULT_MODEL_ID,
      slug: DURABLE_PI_DEFAULT_MODEL_SLUG,
    });
    expect(parseDurablePiModelSlug("@cf/zai-org/glm-4.7-flash")).toEqual({
      provider: "cloudflare",
      id: "@cf/zai-org/glm-4.7-flash",
      slug: "cloudflare/@cf/zai-org/glm-4.7-flash",
    });
    expect(parseDurablePiModelSlug("anthropic/claude-sonnet-4-5")).toEqual({
      provider: "anthropic",
      id: "claude-sonnet-4-5",
      slug: "anthropic/claude-sonnet-4-5",
    });
    expect(parseDurablePiModelSlug("claude-opus-4-6")).toEqual({
      provider: "anthropic",
      id: "claude-opus-4-6",
      slug: "anthropic/claude-opus-4-6",
    });
    expect(parseDurablePiModelSlug("openai-codex/gpt-5.3-codex")).toEqual({
      provider: "openai-codex",
      id: "gpt-5.3-codex",
      slug: "openai-codex/gpt-5.3-codex",
    });
    expect(parseDurablePiModelSlug("gemini-2.5-pro")).toEqual({
      provider: "google",
      id: "gemini-2.5-pro",
      slug: "google/gemini-2.5-pro",
    });
  });

  it("builds a schema-valid ServerConfig at the edge for Durable Pi orgs", async () => {
    const fixedNow = 1_750_000_000_000;
    const raw = await buildDurablePiServerConfig({
      environmentId: "env_test_pi",
      label: "Dockyard 7",
      connectedCredentials: [
        {
          instanceId: "claudeAgent",
          driver: "claudeAgent",
          connected: true,
          authType: "api-key",
          accountLabel: "Anthropic Key",
          updatedAt: fixedNow,
        },
        {
          instanceId: "codex",
          driver: "codex",
          connected: true,
          authType: "oauth",
          accountLabel: "ChatGPT OAuth",
          updatedAt: fixedNow,
        },
      ],
    });

    const decoded = decodeServerConfig(raw);
    expect(decoded.providers).toHaveLength(1);
    const pi = decoded.providers[0]!;
    expect(pi.instanceId).toBe("pi");
    expect(pi.driver).toBe("pi");
    expect(pi.status).toBe("ready");
    expect(pi.models.some((m) => m.slug.startsWith("cloudflare/@cf/"))).toBe(true);
    expect(pi.models.some((m) => m.slug.startsWith("anthropic/"))).toBe(true);
    expect(pi.models.some((m) => m.slug.startsWith("openai-codex/"))).toBe(true);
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
    expect(decodedProjection.runs).toHaveLength(1);
    expect(decodedProjection.runs[0]!.status).toBe("running");

    const itemTypes = decodedProjection.turnItems.map((i) => i.type);
    expect(itemTypes).toContain("user_message");
    expect(itemTypes).toContain("reasoning");
    expect(itemTypes).toContain("dynamic_tool");
    expect(itemTypes).toContain("command_execution");
    expect(itemTypes).toContain("file_change");
    expect(itemTypes).toContain("assistant_message");

    expect(decodedShell.status).toBe("running");
    expect(decodedShell.latestVisibleMessage?.text).toContain("Tests passed");

    const fakeView = {
      docs: { "pi.live": live },
    } as unknown as ConversationView;
    expect(extractLiveStateFromView(fakeView)).toEqual(live);
  });
});
