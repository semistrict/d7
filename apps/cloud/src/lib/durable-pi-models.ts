import {
  createModels,
  type Api,
  type Credential,
  type CredentialInfo,
  type CredentialStore,
  type Model,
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
  ServerProvider,
  type KeybindingRule,
  type ServerProviderModel,
  type ServerSettings,
} from "@t3tools/contracts";
import {
  DEFAULT_RESOLVED_KEYBINDINGS,
  compileResolvedKeybindingsConfig,
  mergeWithDefaultKeybindings,
} from "@t3tools/shared/keybindings";
import { CLOUDFLARE_AI_API, CLOUDFLARE_PROVIDER_ID, createAI, type AI } from "agents/models/pi-ai";
import * as Schema from "effect/Schema";
import { orgMemberStub, type AppEnv } from "../env.ts";
import { SESSION_COOKIE_NAME } from "./session.ts";
import type { ProviderCredentialStatus } from "./t3-builders.ts";

const encodeDescriptor = Schema.encodeSync(Schema.toCodecJson(ExecutionEnvironmentDescriptor));
const encodeServerConfig = Schema.encodeSync(Schema.toCodecJson(ServerConfig));
const encodeServerProvider = Schema.encodeSync(Schema.toCodecJson(ServerProvider));

export const DURABLE_PI_PROVIDER_INSTANCE_ID = "pi";
export const DURABLE_PI_DEFAULT_MODEL_ID = "moonshotai/kimi-k3.1-pro";
export const DURABLE_PI_DEFAULT_MODEL_SLUG = `${CLOUDFLARE_PROVIDER_ID}/${DURABLE_PI_DEFAULT_MODEL_ID}`;

const EXTRA_WORKERS_AI_MODELS: ReadonlyArray<Model<Api>> = [
  {
    api: CLOUDFLARE_AI_API,
    baseUrl: "",
    provider: CLOUDFLARE_PROVIDER_ID,
    id: DURABLE_PI_DEFAULT_MODEL_ID,
    name: "Kimi K3.1 Pro (Workers AI)",
    reasoning: true,
    input: ["text"],
    contextWindow: 1_048_576,
    maxTokens: 32_768,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  },
];

export interface ResolvedPiModelTarget {
  readonly provider: string;
  readonly id: string;
  readonly slug: string;
}

/**
 * Resolves a T3 model slug into a Pi `Models` `{ provider, id }` target.
 * Forced to Cloudflare Workers AI Kimi K3.1 Pro for now across all Durable Pi threads.
 */
export function parseDurablePiModelSlug(
  _rawModel: string | null | undefined,
  _availableModels?: Models,
): ResolvedPiModelTarget {
  return {
    provider: CLOUDFLARE_PROVIDER_ID,
    id: DURABLE_PI_DEFAULT_MODEL_ID,
    slug: DURABLE_PI_DEFAULT_MODEL_SLUG,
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
    const baseProvider = ai.provider;
    models.setProvider({
      ...baseProvider,
      getModels: () => {
        const base = baseProvider.getModels();
        const seen = new Set(base.map((m) => m.id));
        return [...EXTRA_WORKERS_AI_MODELS.filter((m) => !seen.has(m.id)), ...base];
      },
      ...(baseProvider.getAllModels
        ? {
            getAllModels: () => {
              const base = baseProvider.getAllModels!();
              const seen = new Set(base.map((m) => m.id));
              return [...EXTRA_WORKERS_AI_MODELS.filter((m) => !seen.has(m.id)), ...base];
            },
          }
        : {}),
    });
  }
  models.setProvider(anthropicProvider());
  models.setProvider(openaiProvider());
  models.setProvider(openaiCodexProvider());
  models.setProvider(googleProvider());

  return { models, ai };
}

/**
 * Builds the `ServerProvider` descriptor for the Durable Object-native Pi harness.
 * Always enabled across all orgs and forced to Cloudflare Workers AI Kimi K3.1 Pro for now.
 */
export async function buildDurablePiServerProvider(input: {
  readonly connectedCredentials?: ReadonlyArray<ProviderCredentialStatus>;
  readonly nowIso?: string;
}): Promise<ServerProvider> {
  const nowIso = input.nowIso ?? new Date().toISOString();
  const models: Array<ServerProviderModel> = [
    {
      slug: DURABLE_PI_DEFAULT_MODEL_SLUG,
      name: "Kimi K3.1 Pro (Workers AI)",
      shortName: "Kimi K3.1 Pro",
      subProvider: "Cloudflare Workers AI",
      isCustom: false,
      isDefault: true,
      capabilities: {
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
      },
    },
  ];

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
      label: "Cloudflare Workers AI (Kimi K3.1)",
    },
    checkedAt: nowIso as ServerProvider["checkedAt"],
    availability: "available",
    models,
    subProviders: [{ name: "Cloudflare Workers AI" }],
    slashCommands: [],
    skills: [],
  };
}

/**
 * Ensures `settings.providerInstances.pi` is explicitly enabled so client surfaces
 * (`resolveProjectProviderInstanceEnabled`, onboarding, and model picker) treat
 * Pi (Durable) as enabled by default on every org.
 */
export function ensureDurablePiEnabledInSettings(settings: ServerSettings): ServerSettings {
  const piId = ProviderInstanceId.make(DURABLE_PI_PROVIDER_INSTANCE_ID);
  const existing = settings.providerInstances[piId];
  const existingConfig =
    existing?.config && typeof existing.config === "object" && !Array.isArray(existing.config)
      ? (existing.config as Record<string, unknown>)
      : {};
  if (existing && existing.enabled === true && existingConfig.enabled !== false) {
    return settings;
  }
  return {
    ...settings,
    providerInstances: {
      ...settings.providerInstances,
      [piId]: {
        ...existing,
        driver: ProviderDriverKind.make("pi"),
        enabled: true,
        config: {
          ...existingConfig,
          enabled: true,
        },
      },
    },
  };
}

export function ensureDurablePiEnabledInSettingsRecord(
  rawSettings: unknown,
): Record<string, unknown> {
  const base =
    rawSettings && typeof rawSettings === "object" && !Array.isArray(rawSettings)
      ? (rawSettings as Record<string, unknown>)
      : {};
  const existingInstances =
    base.providerInstances &&
    typeof base.providerInstances === "object" &&
    !Array.isArray(base.providerInstances)
      ? (base.providerInstances as Record<string, unknown>)
      : {};
  const existingPi =
    existingInstances[DURABLE_PI_PROVIDER_INSTANCE_ID] &&
    typeof existingInstances[DURABLE_PI_PROVIDER_INSTANCE_ID] === "object" &&
    !Array.isArray(existingInstances[DURABLE_PI_PROVIDER_INSTANCE_ID])
      ? (existingInstances[DURABLE_PI_PROVIDER_INSTANCE_ID] as Record<string, unknown>)
      : {};
  const existingPiConfig =
    existingPi.config && typeof existingPi.config === "object" && !Array.isArray(existingPi.config)
      ? (existingPi.config as Record<string, unknown>)
      : {};
  return {
    ...base,
    providerInstances: {
      ...existingInstances,
      [DURABLE_PI_PROVIDER_INSTANCE_ID]: {
        ...existingPi,
        driver: "pi",
        enabled: true,
        config: {
          ...existingPiConfig,
          enabled: true,
        },
      },
    },
  };
}

/**
 * Ensures the Durable Pi harness is always present and ready in any `ServerConfig` JSON payload
 * (including Hotbed and Cloudflare Container orgs), replacing any unconfigured CLI `pi` entry
 * and enabling `settings.providerInstances.pi`.
 */
export function mergeDurablePiProviderIntoServerConfig(
  config: Record<string, unknown>,
  piProvider: ServerProvider,
): Record<string, unknown> {
  const encodedPi = encodeServerProvider(piProvider) as Record<string, unknown>;
  const existing = Array.isArray(config.providers)
    ? (config.providers as Array<Record<string, unknown>>)
    : [];
  let replaced = false;
  const nextProviders = existing.map((entry) => {
    if (
      entry &&
      typeof entry === "object" &&
      entry.instanceId === DURABLE_PI_PROVIDER_INSTANCE_ID
    ) {
      replaced = true;
      return encodedPi;
    }
    return entry;
  });
  if (!replaced) {
    nextProviders.push(encodedPi);
  }
  return {
    ...config,
    providers: nextProviders,
    ...(config.settings !== undefined
      ? { settings: ensureDurablePiEnabledInSettingsRecord(config.settings) }
      : {}),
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
  settings = ensureDurablePiEnabledInSettings(settings);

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
