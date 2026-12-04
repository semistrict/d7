import {
  createModels,
  type Credential,
  type CredentialInfo,
  type CredentialStore,
  type Models,
  type MutableModels,
} from "@earendil-works/pi-ai";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import {
  DEFAULT_SERVER_SETTINGS,
  ExecutionEnvironmentDescriptor,
  ProviderDriverKind,
  ProviderInstanceId,
  ServerConfig,
  type KeybindingRule,
  type ServerProvider,
  type ServerProviderModel,
  type ServerSettings,
} from "@t3tools/contracts";
import {
  DEFAULT_RESOLVED_KEYBINDINGS,
  compileResolvedKeybindingsConfig,
  mergeWithDefaultKeybindings,
} from "@t3tools/shared/keybindings";
import { CLOUDFLARE_PROVIDER_ID, createAI, type AI } from "agents/models/pi-ai";
import * as Schema from "effect/Schema";
import { orgMemberStub, type AppEnv } from "../env.ts";
import { loadCloudflareAiModels } from "./cloudflare-models.ts";
import { SESSION_COOKIE_NAME } from "./session.ts";
import type { ProviderCredentialStatus } from "./t3-builders.ts";

const encodeDescriptor = Schema.encodeSync(Schema.toCodecJson(ExecutionEnvironmentDescriptor));
const encodeServerConfig = Schema.encodeSync(Schema.toCodecJson(ServerConfig));

export const DURABLE_PI_PROVIDER_INSTANCE_ID = "pi";
export const DURABLE_PI_DEFAULT_MODEL_ID = "@cf/zai-org/glm-4.7-flash";
export const DURABLE_PI_DEFAULT_MODEL_SLUG = `${CLOUDFLARE_PROVIDER_ID}/${DURABLE_PI_DEFAULT_MODEL_ID}`;

export interface ResolvedPiModelTarget {
  readonly provider: string;
  readonly id: string;
  readonly slug: string;
}

/**
 * Parses a T3 model slug (e.g. `cloudflare/@cf/zai-org/glm-4.7-flash`, `anthropic/claude-sonnet-4-5`,
 * `openai/gpt-5.4`, `openai-codex/gpt-5.4`, `google/gemini-2.5-pro`, or bare `@cf/...`) into a
 * Pi `Models` `{ provider, id }` target.
 */
export function parseDurablePiModelSlug(
  rawModel: string | null | undefined,
  availableModels?: Models,
): ResolvedPiModelTarget {
  const trimmed = (rawModel ?? "").trim();
  if (!trimmed) {
    return {
      provider: CLOUDFLARE_PROVIDER_ID,
      id: DURABLE_PI_DEFAULT_MODEL_ID,
      slug: DURABLE_PI_DEFAULT_MODEL_SLUG,
    };
  }

  // Workers AI ids passed directly or with legacy `workers-ai/` prefix
  if (trimmed.startsWith("@cf/")) {
    return {
      provider: CLOUDFLARE_PROVIDER_ID,
      id: trimmed,
      slug: `${CLOUDFLARE_PROVIDER_ID}/${trimmed}`,
    };
  }
  if (trimmed.startsWith("workers-ai/")) {
    const rest = trimmed.slice("workers-ai/".length);
    return {
      provider: CLOUDFLARE_PROVIDER_ID,
      id: rest,
      slug: `${CLOUDFLARE_PROVIDER_ID}/${rest}`,
    };
  }

  const slashIdx = trimmed.indexOf("/");
  if (slashIdx > 0) {
    const prefix = trimmed.slice(0, slashIdx);
    const id = trimmed.slice(slashIdx + 1);
    if (
      prefix === CLOUDFLARE_PROVIDER_ID ||
      prefix === "anthropic" ||
      prefix === "openai" ||
      prefix === "openai-codex" ||
      prefix === "google"
    ) {
      return { provider: prefix, id, slug: `${prefix}/${id}` };
    }
  }

  // Fallback: match against known providers in the Pi Models registry
  if (availableModels) {
    for (const providerId of [
      "anthropic",
      "openai-codex",
      "openai",
      "google",
      CLOUDFLARE_PROVIDER_ID,
    ]) {
      const hit = availableModels.getModel(providerId, trimmed);
      if (hit) {
        return { provider: hit.provider, id: hit.id, slug: `${hit.provider}/${hit.id}` };
      }
    }
  }

  if (trimmed.startsWith("claude-")) {
    return { provider: "anthropic", id: trimmed, slug: `anthropic/${trimmed}` };
  }
  if (trimmed.startsWith("gemini-")) {
    return { provider: "google", id: trimmed, slug: `google/${trimmed}` };
  }
  if (trimmed.startsWith("gpt-") || trimmed.startsWith("o3") || trimmed.startsWith("o4")) {
    return { provider: "openai", id: trimmed, slug: `openai/${trimmed}` };
  }

  return {
    provider: CLOUDFLARE_PROVIDER_ID,
    id: trimmed,
    slug: `${CLOUDFLARE_PROVIDER_ID}/${trimmed}`,
  };
}

/**
 * Org-scoped Pi `CredentialStore` reading fresh encrypted tokens from `OrgMemberDO`.
 * Never leaks credentials across organizations or touches process env.
 */
export function createOrgMemberPiCredentialStore(
  env: AppEnv,
  getIdentity: () => { readonly orgId: string; readonly userId: string } | null,
): CredentialStore {
  const readCred = async (providerId: string): Promise<Credential | undefined> => {
    const ident = getIdentity();
    if (!ident?.orgId || !ident.userId) return undefined;
    const member = orgMemberStub(env, ident.orgId, ident.userId);

    if (providerId === "anthropic") {
      const cred = await member
        .getFreshProviderCredential("claudeAgent", ident.userId)
        .catch(() => null);
      if (!cred?.accessToken) return undefined;
      if (cred.authType === "oauth") {
        return {
          type: "oauth",
          access: cred.accessToken,
          refresh: "",
          expires: Date.now() + 30 * 60 * 1000,
        };
      }
      return { type: "api_key", key: cred.accessToken };
    }

    if (providerId === "openai") {
      const cred = await member.getFreshProviderCredential("codex", ident.userId).catch(() => null);
      if (!cred?.accessToken || cred.authType !== "api-key") return undefined;
      return { type: "api_key", key: cred.accessToken };
    }

    if (providerId === "openai-codex") {
      const cred = await member.getFreshProviderCredential("codex", ident.userId).catch(() => null);
      if (!cred?.accessToken || cred.authType !== "oauth") return undefined;
      return {
        type: "oauth",
        access: cred.accessToken,
        refresh: "",
        expires: Date.now() + 30 * 60 * 1000,
        ...(cred.accountId ? { accountId: cred.accountId } : {}),
      };
    }

    if (providerId === "google") {
      const cred = await member
        .getFreshProviderCredential("antigravity", ident.userId)
        .catch(() => null);
      if (!cred?.accessToken || cred.authType !== "api-key") return undefined;
      return { type: "api_key", key: cred.accessToken };
    }

    return undefined;
  };

  return {
    read: (providerId) => readCred(providerId),
    list: async (): Promise<readonly CredentialInfo[]> => {
      const ident = getIdentity();
      if (!ident?.orgId || !ident.userId) return [];
      const statuses = await orgMemberStub(env, ident.orgId, ident.userId)
        .listProviderStatuses(ident.userId)
        .catch(() => [] as Array<ProviderCredentialStatus>);
      const infos: Array<CredentialInfo> = [];
      for (const s of statuses) {
        if (!s.connected) continue;
        if (s.driver === "claudeAgent") {
          infos.push({
            providerId: "anthropic",
            type: s.authType === "oauth" ? "oauth" : "api_key",
          });
        } else if (s.driver === "codex") {
          infos.push({
            providerId: s.authType === "oauth" ? "openai-codex" : "openai",
            type: s.authType === "oauth" ? "oauth" : "api_key",
          });
        } else if (s.driver === "antigravity" && s.authType === "api-key") {
          infos.push({ providerId: "google", type: "api_key" });
        }
      }
      return infos;
    },
    modify: async (providerId, fn) => {
      const cur = await readCred(providerId);
      return fn(cur);
    },
    delete: async () => {},
  };
}

export function createDurablePiModels(
  env: AppEnv,
  getIdentity: () => { readonly orgId: string; readonly userId: string } | null,
): { readonly models: MutableModels; readonly ai: AI | null } {
  const credentials = createOrgMemberPiCredentialStore(env, getIdentity);
  const models = createModels({
    credentials,
    authContext: {
      env: async () => undefined,
      fileExists: async () => false,
    },
  });

  let ai: AI | null = null;
  if (env.AI) {
    ai = createAI({ binding: env.AI as unknown as Ai });
    models.setProvider(ai.provider);
  }
  models.setProvider(anthropicProvider());
  models.setProvider(openaiProvider());
  models.setProvider(openaiCodexProvider());
  models.setProvider(googleProvider());

  return { models, ai };
}

const STATIC_CLOUD_PI_EXTERNAL_MODELS: Readonly<
  Record<
    "claudeAgent" | "codex-api" | "codex-oauth" | "google-api",
    ReadonlyArray<{
      readonly slug: string;
      readonly name: string;
      readonly shortName: string;
      readonly subProvider: string;
      readonly reasoning: boolean;
    }>
  >
> = {
  claudeAgent: [
    {
      slug: "anthropic/claude-sonnet-4-5",
      name: "Claude Sonnet 4.5",
      shortName: "Sonnet 4.5",
      subProvider: "Anthropic",
      reasoning: true,
    },
    {
      slug: "anthropic/claude-opus-4-6",
      name: "Claude Opus 4.6",
      shortName: "Opus 4.6",
      subProvider: "Anthropic",
      reasoning: true,
    },
    {
      slug: "anthropic/claude-haiku-4-5",
      name: "Claude Haiku 4.5",
      shortName: "Haiku 4.5",
      subProvider: "Anthropic",
      reasoning: true,
    },
  ],
  "codex-api": [
    {
      slug: "openai/gpt-5.4",
      name: "GPT-5.4",
      shortName: "GPT-5.4",
      subProvider: "OpenAI",
      reasoning: true,
    },
    {
      slug: "openai/gpt-5.4-mini",
      name: "GPT-5.4 Mini",
      shortName: "GPT-5.4 Mini",
      subProvider: "OpenAI",
      reasoning: true,
    },
  ],
  "codex-oauth": [
    {
      slug: "openai-codex/gpt-5.4",
      name: "GPT-5.4 (ChatGPT OAuth)",
      shortName: "GPT-5.4",
      subProvider: "OpenAI Codex",
      reasoning: true,
    },
    {
      slug: "openai-codex/gpt-5.4-mini",
      name: "GPT-5.4 Mini (ChatGPT OAuth)",
      shortName: "GPT-5.4 Mini",
      subProvider: "OpenAI Codex",
      reasoning: true,
    },
  ],
  "google-api": [
    {
      slug: "google/gemini-2.5-pro",
      name: "Gemini 2.5 Pro",
      shortName: "Gemini 2.5 Pro",
      subProvider: "Google",
      reasoning: true,
    },
    {
      slug: "google/gemini-2.5-flash",
      name: "Gemini 2.5 Flash",
      shortName: "Gemini 2.5 Flash",
      subProvider: "Google",
      reasoning: true,
    },
  ],
};

/**
 * Builds the `ServerProvider` descriptor for the Durable Object-native Pi harness.
 * Always includes ready Cloudflare Workers AI models plus any connected org-member credentials.
 */
export async function buildDurablePiServerProvider(input: {
  readonly connectedCredentials: ReadonlyArray<ProviderCredentialStatus>;
  readonly nowIso?: string;
}): Promise<ServerProvider> {
  const nowIso = input.nowIso ?? new Date().toISOString();
  const cfCatalog = await loadCloudflareAiModels().catch(() => []);
  const models: Array<ServerProviderModel> = [];
  const subProviderNames = new Set<string>();

  const reasoningCapabilities = (reasoning: boolean): ServerProviderModel["capabilities"] =>
    reasoning
      ? {
          optionDescriptors: [
            {
              id: "reasoningEffort",
              label: "Reasoning",
              type: "select",
              role: "reasoning",
              options: [
                { id: "low", label: "Low" },
                { id: "medium", label: "Medium", isDefault: true },
                { id: "high", label: "High" },
              ],
            },
          ],
        }
      : {};

  for (const m of cfCatalog) {
    const slug = m.slug.startsWith("@cf/") ? `${CLOUDFLARE_PROVIDER_ID}/${m.slug}` : m.slug;
    const shortName = m.name.replace(/\s*\([^)]*\)\s*$/, "").trim() || m.name;
    subProviderNames.add("Cloudflare Workers AI");
    models.push({
      slug,
      name: m.name,
      shortName,
      subProvider: "Cloudflare Workers AI",
      isCustom: false,
      isDefault: m.slug === DURABLE_PI_DEFAULT_MODEL_ID,
      capabilities: reasoningCapabilities(m.reasoning),
    });
  }

  if (models.length === 0) {
    subProviderNames.add("Cloudflare Workers AI");
    models.push({
      slug: DURABLE_PI_DEFAULT_MODEL_SLUG,
      name: "GLM 4.7 Flash (Workers AI)",
      shortName: "GLM 4.7 Flash",
      subProvider: "Cloudflare Workers AI",
      isCustom: false,
      isDefault: true,
      capabilities: reasoningCapabilities(true),
    });
  }

  const pushExternal = (key: keyof typeof STATIC_CLOUD_PI_EXTERNAL_MODELS) => {
    for (const item of STATIC_CLOUD_PI_EXTERNAL_MODELS[key]) {
      subProviderNames.add(item.subProvider);
      models.push({
        slug: item.slug,
        name: item.name,
        shortName: item.shortName,
        subProvider: item.subProvider,
        isCustom: false,
        isDefault: false,
        capabilities: reasoningCapabilities(item.reasoning),
      });
    }
  };

  for (const cred of input.connectedCredentials) {
    if (!cred.connected) continue;
    if (cred.driver === "claudeAgent") {
      pushExternal("claudeAgent");
    } else if (cred.driver === "codex") {
      pushExternal(cred.authType === "oauth" ? "codex-oauth" : "codex-api");
    } else if (cred.driver === "antigravity" && cred.authType === "api-key") {
      pushExternal("google-api");
    }
  }

  return {
    instanceId: ProviderInstanceId.make(DURABLE_PI_PROVIDER_INSTANCE_ID),
    driver: ProviderDriverKind.make("pi"),
    displayName: "Pi (Durable)",
    badgeLabel: "DO + Hybrid Shell",
    showInteractionModeToggle: true,
    reportsContextWindow: true,
    supportedRuntimeModes: ["auto-accept-edits", "auto", "full-access"],
    supportsConversationRollback: false,
    supportsTextGeneration: true,
    enabled: true,
    installed: true,
    version: "1.8.0-durable",
    status: "ready",
    auth: {
      status: "authenticated",
      label: "Cloudflare Durable Pi",
    },
    checkedAt: nowIso as ServerProvider["checkedAt"],
    availability: "available",
    models,
    subProviders: [...subProviderNames].map((name) => ({ name })),
    slashCommands: [],
    skills: [],
  };
}

/**
 * Builds a complete, schema-valid `ServerConfig` for Durable Pi organizations directly at the edge
 * (zero VM or container boot needed on first page load).
 */
export async function buildDurablePiServerConfig(input: {
  readonly environmentId: string;
  readonly label: string;
  readonly connectedCredentials: ReadonlyArray<ProviderCredentialStatus>;
  readonly cachedSettingsJson?: string | null;
  readonly keybindingsJson?: string | null;
  readonly nowIso?: string;
}): Promise<Record<string, unknown>> {
  const nowIso = input.nowIso ?? new Date().toISOString();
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

  const piProvider = await buildDurablePiServerProvider({
    connectedCredentials: input.connectedCredentials,
    nowIso,
  });

  const environment = {
    environmentId: input.environmentId as ExecutionEnvironmentDescriptor["environmentId"],
    label: input.label,
    platform: { os: "linux" as const, arch: "x64" as const, machine: "cloud" as const },
    serverVersion: "0.1.12-dockyard7-pi",
    orchestrationProtocolVersion: 2 as const,
    capabilities: {
      repositoryIdentity: true,
      connectionProbe: true,
      accessTokenRenewal: true,
      attachmentUploads: true,
    },
  };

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
    providers: [piProvider],
    availableEditors: [],
    observability: {
      logsDirectoryPath: "/var/lib/dockyard/logs",
      localTracingEnabled: false,
      otlpTracesEnabled: false,
      otlpMetricsEnabled: false,
      otlpLogsEnabled: false,
    },
    settings,
    serverTime: nowIso,
  });

  return {
    ...(encoded as Record<string, unknown>),
    environment: encodeDescriptor(environment),
  };
}
