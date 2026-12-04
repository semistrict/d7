import {
  AuthSessionId,
  AuthStandardClientScopes,
  DEFAULT_SERVER_SETTINGS,
  ExecutionEnvironmentDescriptor,
  ServerConfig,
  authScopeResponse,
  type AuthSessionState,
  type KeybindingRule,
  type ServerSettings,
} from "@t3tools/contracts";
import {
  DEFAULT_RESOLVED_KEYBINDINGS,
  compileResolvedKeybindingsConfig,
  mergeWithDefaultKeybindings,
} from "@t3tools/shared/keybindings";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import type { CloudHarnessDriver } from "./harness-oauth.ts";
import { SESSION_COOKIE_NAME, type CloudSession } from "./session.ts";

const encodeDescriptor = Schema.encodeSync(Schema.toCodecJson(ExecutionEnvironmentDescriptor));
const encodeServerConfig = Schema.encodeSync(Schema.toCodecJson(ServerConfig));

export const WORKERS_AI_OPENCODE_MODELS = [
  {
    slug: "moonshotai/kimi-k3.1-pro",
    name: "Kimi K3.1 Pro (Workers AI)",
    shortName: "Kimi K3.1 Pro",
    contextWindow: 1048576,
    isDefault: false,
  },
  {
    slug: "moonshotai/kimi-k3.1-pro-highspeed",
    name: "Kimi K3.1 Pro Highspeed (Workers AI)",
    shortName: "Kimi K3.1 Fast",
    contextWindow: 1048576,
    isDefault: false,
  },
  {
    slug: "moonshotai/kimi-k3",
    name: "Kimi K3 (Workers AI)",
    shortName: "Kimi K3",
    contextWindow: 1048576,
    isDefault: false,
  },
  {
    slug: "@cf/moonshotai/kimi-k2.7-code",
    name: "Kimi K2.7 Code (Workers AI)",
    shortName: "Kimi K2.7 Code",
    contextWindow: 262144,
    isDefault: false,
  },
  {
    slug: "@cf/zai-org/glm-4.7-flash",
    name: "GLM 4.7 Flash (Workers AI)",
    shortName: "GLM 4.7 Flash",
    contextWindow: 131072,
    isDefault: true,
  },
  {
    slug: "@cf/zai-org/glm-5.3",
    name: "GLM 5.3 (Workers AI)",
    shortName: "GLM 5.3",
    contextWindow: 1048576,
    isDefault: false,
  },
  {
    slug: "@cf/deepseek-ai/deepseek-v4.1-flash-1017",
    name: "DeepSeek V4.1 Flash (Workers AI)",
    shortName: "DeepSeek V4.1",
    contextWindow: 1048576,
    isDefault: false,
  },
  {
    slug: "@cf/qwen/qwen3.8-27b",
    name: "Qwen 3.8 27B (Workers AI)",
    shortName: "Qwen 3.8 27B",
    contextWindow: 262144,
    isDefault: false,
  },
  {
    slug: "@cf/openai/gpt-oss-120b",
    name: "GPT-OSS 120B (Workers AI)",
    shortName: "GPT-OSS 120B",
    contextWindow: 128000,
    isDefault: false,
  },
  {
    slug: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
    name: "Llama 3.3 70B Fast (Workers AI)",
    shortName: "Llama 3.3 70B",
    contextWindow: 24000,
    isDefault: false,
  },
] as const;

export interface StoredOrgProject {
  readonly id: string;
  readonly orgId: string;
  readonly title: string;
  readonly repoFullName: string | null;
  readonly defaultBranch: string;
  readonly workspaceRoot: string;
  readonly scriptsJson: string;
  readonly metadataJson?: string;
  readonly baseSnapshotId: string | null;
  readonly baseSnapshotImage: string | null;
  readonly baseSnapshotDaemonToken: string | null;
  readonly baseSnapshotAt: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly deletedAt: number | null;
}

export interface StoredThreadSummary {
  readonly id: string;
  readonly orgId: string;
  readonly ownerUserId: string;
  readonly ownerGithubLogin: string;
  readonly projectId: string;
  readonly title: string;
  readonly providerInstanceId: string;
  readonly model: string;
  readonly runtimeMode: "approval-required" | "auto-accept-edits" | "auto" | "full-access";
  readonly interactionMode: "default" | "plan";
  readonly branch: string | null;
  readonly worktreePath: string | null;
  readonly visibility: "private" | "org" | "members";
  readonly status: "idle" | "queued" | "preparing" | "starting" | "running" | "waiting";
  readonly itemCount: number;
  readonly lastMessageText: string | null;
  readonly lastMessageRole: "user" | "assistant" | "system" | null;
  readonly lastMessageAt: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly archivedAt: number | null;
  readonly pinnedAt: number | null;
  readonly deletedAt: number | null;
}

export interface ProviderCredentialStatus {
  readonly instanceId: string;
  readonly driver: CloudHarnessDriver;
  readonly connected: boolean;
  readonly accountLabel: string | null;
  readonly authType: string | null;
  readonly updatedAt: number;
}

export function buildAuthSessionState(session: CloudSession | null): AuthSessionState {
  const auth = {
    policy: "remote-reachable" as const,
    bootstrapMethods: ["one-time-token"] as const,
    sessionMethods: ["browser-session-cookie", "bearer-access-token", "dpop-access-token"] as const,
    sessionCookieName: SESSION_COOKIE_NAME,
  };
  if (!session) {
    return {
      authenticated: false,
      auth,
    };
  }
  const effectiveScopes =
    session.scopes && session.scopes.length > 0 ? session.scopes : AuthStandardClientScopes;
  return {
    authenticated: true,
    auth,
    ...authScopeResponse(effectiveScopes),
    sessionMethod: session.sessionMethod ?? "browser-session-cookie",
    sessionId: AuthSessionId.make(session.sessionId),
    expiresAt: DateTime.makeUnsafe(session.expiresAt),
  };
}

/**
 * Builds a schema-valid edge fallback `ServerConfig` so brand-new organizations render
 * immediately (including Orb and settings) even while sandbox/Hotbed VMs are cold or unhealthy.
 */
export function buildEdgeFallbackServerConfig(input: {
  readonly environmentId: string;
  readonly label: string;
  readonly cachedSettingsJson?: string | null;
  readonly keybindingsJson?: string | null;
  readonly nowIso?: string;
}): Record<string, unknown> {
  let settings: ServerSettings = DEFAULT_SERVER_SETTINGS;
  if (input.cachedSettingsJson) {
    try {
      const parsed = JSON.parse(input.cachedSettingsJson) as Partial<ServerSettings>;
      if (parsed && typeof parsed === "object") {
        settings = { ...DEFAULT_SERVER_SETTINGS, ...parsed };
      }
    } catch {
      // keep defaults
    }
  }

  let keybindings = DEFAULT_RESOLVED_KEYBINDINGS;
  if (input.keybindingsJson) {
    try {
      const rawRules = JSON.parse(input.keybindingsJson) as ReadonlyArray<KeybindingRule>;
      if (Array.isArray(rawRules)) {
        keybindings = mergeWithDefaultKeybindings(compileResolvedKeybindingsConfig(rawRules));
      }
    } catch {
      // keep defaults
    }
  }

  const environment = {
    environmentId: input.environmentId as ExecutionEnvironmentDescriptor["environmentId"],
    label: input.label,
    platform: { os: "linux" as const, arch: "x64" as const, machine: "cloud" as const },
    serverVersion: "0.1.12-dockyard7",
    orchestrationProtocolVersion: 2 as const,
    capabilities: {
      repositoryIdentity: true,
      connectionProbe: true,
      accessTokenRenewal: true,
      attachmentUploads: true,
    },
  };

  // Validate against contract schema to guarantee clients can always decode the fallback snapshot.
  const encoded = encodeServerConfig({
    environment,
    auth: {
      policy: "remote-reachable",
      bootstrapMethods: ["one-time-token"],
      sessionMethods: ["browser-session-cookie", "bearer-access-token", "dpop-access-token"],
      sessionCookieName: SESSION_COOKIE_NAME,
    },
    cwd: "/workspace",
    keybindingsConfigPath: "/var/lib/dockyard/keybindings.json",
    keybindings,
    issues: [],
    providers: [],
    availableEditors: [],
    observability: {
      logsDirectoryPath: "/var/lib/dockyard/logs",
      localTracingEnabled: false,
      otlpTracesEnabled: false,
      otlpMetricsEnabled: false,
      otlpLogsEnabled: false,
    },
    settings,
    serverTime: input.nowIso ?? new Date().toISOString(),
  });
  return {
    ...(encoded as Record<string, unknown>),
    environment: encodeDescriptor(environment),
  };
}
