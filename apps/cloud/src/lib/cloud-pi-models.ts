import {
  createModels,
  createProvider,
  type Credential,
  type CredentialInfo,
  type CredentialStore,
  type Models,
  type MutableModels,
} from "@earendil-works/pi-ai";
import * as anthropicMessagesApi from "@earendil-works/pi-ai/api/anthropic-messages";
import * as googleGenAiApi from "@earendil-works/pi-ai/api/google-generative-ai";
import * as codexResponsesApi from "@earendil-works/pi-ai/api/openai-codex-responses";
import * as openaiResponsesApi from "@earendil-works/pi-ai/api/openai-responses";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import { CLOUDFLARE_PROVIDER_ID, createAI } from "agents/models/pi-ai";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider, ServerProviderModel } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import type { DoSqlStorage } from "@t3tools/shared/doSqliteClient";
import * as DateTime from "effect/DateTime";
import type { AppEnv } from "../env.ts";
import {
  deleteCodexOAuthCredentialIfMatch,
  loadCodexOAuthCredentialWithVersion,
  readCodexAccountLabel,
  refreshCodexOAuthToken,
  saveCodexOAuthCredential,
} from "./cloud-codex-oauth.ts";

export const CLOUD_PI_PROVIDER_INSTANCE_ID = ProviderInstanceId.make("pi");
export const CLOUD_PI_PROVIDER_DRIVER = ProviderDriverKind.make("pi");
export const CLOUD_PI_WORKERS_AI_DEFAULT_ID = "@cf/deepseek-ai/deepseek-v4.1-flash-1214";
export const CLOUD_PI_DEFAULT_MODEL_SLUG = `${CLOUDFLARE_PROVIDER_ID}/${CLOUD_PI_WORKERS_AI_DEFAULT_ID}`;

export type CloudPiProviderId = "cloudflare" | "openai-codex" | "anthropic" | "openai" | "google";

export interface ResolvedCloudPiModel {
  readonly provider: CloudPiProviderId;
  readonly id: string;
  readonly slug: string;
}

interface CloudPiModelSpec {
  readonly provider: CloudPiProviderId;
  readonly subProvider:
    | "Cloudflare Workers AI"
    | "OpenAI Codex (ChatGPT OAuth)"
    | "Anthropic"
    | "OpenAI"
    | "Google";
  readonly id: string;
  readonly name: string;
  readonly shortName: string;
  readonly isDefault?: boolean;
}

const CLOUD_PI_MODEL_SPECS: ReadonlyArray<CloudPiModelSpec> = [
  // Latest native Cloudflare Workers AI (@cf/*) tool-calling chat models only (no third-party gateway models).
  {
    provider: "cloudflare",
    subProvider: "Cloudflare Workers AI",
    id: "@cf/deepseek-ai/deepseek-v4.1-flash-1214",
    name: "DeepSeek V4.1 Flash (1214)",
    shortName: "DeepSeek V4.1",
    isDefault: true,
  },
  {
    provider: "cloudflare",
    subProvider: "Cloudflare Workers AI",
    id: "@cf/thinkingmachines/inkling-2-small",
    name: "Inkling 2 Small",
    shortName: "Inkling 2 Small",
  },
  {
    provider: "cloudflare",
    subProvider: "Cloudflare Workers AI",
    id: "@cf/zai-org/glm-5.3",
    name: "GLM 5.3",
    shortName: "GLM 5.3",
  },
  {
    provider: "cloudflare",
    subProvider: "Cloudflare Workers AI",
    id: "@cf/qwen/qwen3.8-27b",
    name: "Qwen 3.8 27B",
    shortName: "Qwen 3.8",
  },
  {
    provider: "cloudflare",
    subProvider: "Cloudflare Workers AI",
    id: "@cf/google/gemma-4-26b-a4b-it",
    name: "Gemma 4 26B",
    shortName: "Gemma 4 26B",
  },
  {
    provider: "cloudflare",
    subProvider: "Cloudflare Workers AI",
    id: "@cf/openai/gpt-oss-120b",
    name: "GPT-OSS 120B",
    shortName: "GPT-OSS 120B",
  },
  {
    provider: "cloudflare",
    subProvider: "Cloudflare Workers AI",
    id: "@cf/meta/llama-4-scout-17b-16e-instruct",
    name: "Llama 4 Scout 17B",
    shortName: "Llama 4 Scout",
  },
  {
    provider: "cloudflare",
    subProvider: "Cloudflare Workers AI",
    id: "@cf/mistralai/mistral-small-3.1-24b-instruct",
    name: "Mistral Small 3.1 24B",
    shortName: "Mistral Small 3.1",
  },
  {
    provider: "openai-codex",
    subProvider: "OpenAI Codex (ChatGPT OAuth)",
    id: "gpt-6.3-astra",
    name: "GPT-6.3 Astra (Codex OAuth)",
    shortName: "GPT-6.3 Astra",
  },
  {
    provider: "openai-codex",
    subProvider: "OpenAI Codex (ChatGPT OAuth)",
    id: "gpt-6.2-astra",
    name: "GPT-6.2 Astra (Codex OAuth)",
    shortName: "GPT-6.2 Astra",
  },
  {
    provider: "openai-codex",
    subProvider: "OpenAI Codex (ChatGPT OAuth)",
    id: "gpt-6.2-sol",
    name: "GPT-6.2 Sol (Codex OAuth)",
    shortName: "GPT-6.2 Sol",
  },
  {
    provider: "openai-codex",
    subProvider: "OpenAI Codex (ChatGPT OAuth)",
    id: "gpt-6.1-terra",
    name: "GPT-6.1 Terra (Codex OAuth)",
    shortName: "GPT-6.1 Terra",
  },
  {
    provider: "openai-codex",
    subProvider: "OpenAI Codex (ChatGPT OAuth)",
    id: "gpt-6-luna",
    name: "GPT-6 Luna (Codex OAuth)",
    shortName: "GPT-6 Luna",
  },
  {
    provider: "anthropic",
    subProvider: "Anthropic",
    id: "claude-opus-5-6",
    name: "Claude Opus 5.6",
    shortName: "Opus 5.6",
  },
  {
    provider: "anthropic",
    subProvider: "Anthropic",
    id: "claude-sonnet-5-6",
    name: "Claude Sonnet 5.6",
    shortName: "Sonnet 5.6",
  },
  {
    provider: "anthropic",
    subProvider: "Anthropic",
    id: "claude-haiku-5-5",
    name: "Claude Haiku 5.5",
    shortName: "Haiku 5.5",
  },
  {
    provider: "openai",
    subProvider: "OpenAI",
    id: "gpt-6.3-astra",
    name: "GPT-6.3 Astra (API Key)",
    shortName: "GPT-6.3 Astra",
  },
  {
    provider: "openai",
    subProvider: "OpenAI",
    id: "gpt-6.2-sol",
    name: "GPT-6.2 Sol (API Key)",
    shortName: "GPT-6.2 Sol",
  },
  {
    provider: "google",
    subProvider: "Google",
    id: "gemini-4-neon",
    name: "Gemini 4 Neon",
    shortName: "Gemini 4 Neon",
  },
  {
    provider: "google",
    subProvider: "Google",
    id: "gemini-4-carbon",
    name: "Gemini 4 Carbon",
    shortName: "Gemini 4 Carbon",
  },
  {
    provider: "google",
    subProvider: "Google",
    id: "gemini-3.8-flash",
    name: "Gemini 3.8 Flash",
    shortName: "Gemini 3.8 Flash",
  },
];

export function resolveEnvApiKeyForPiProvider(env: AppEnv, provider: string): string | undefined {
  if (provider === "anthropic") {
    return env.ANTHROPIC_API_KEY?.trim() || undefined;
  }
  if (provider === "openai") {
    return env.OPENAI_API_KEY?.trim() || undefined;
  }
  if (provider === "google") {
    return env.GEMINI_API_KEY?.trim() || env.GOOGLE_API_KEY?.trim() || undefined;
  }
  return undefined;
}

export function envVarNameForPiProvider(provider: string): string {
  if (provider === "cloudflare") return "Cloudflare Workers AI (`env.AI` binding)";
  if (provider === "openai-codex") return "OpenAI Codex OAuth (Settings → Providers → Pi)";
  if (provider === "anthropic") return "ANTHROPIC_API_KEY";
  if (provider === "openai") return "OPENAI_API_KEY";
  if (provider === "google") return "GEMINI_API_KEY";
  return `${provider.toUpperCase()}_API_KEY`;
}

export function parseCloudPiModelSlug(
  rawModel: string | null | undefined,
  options?: { readonly env?: AppEnv; readonly hasCodexOAuth?: boolean },
): ResolvedCloudPiModel {
  const trimmed = (rawModel ?? "").trim();
  if (trimmed && trimmed !== "default") {
    if (trimmed.startsWith("@cf/")) {
      return {
        provider: "cloudflare",
        id: trimmed,
        slug: `${CLOUDFLARE_PROVIDER_ID}/${trimmed}`,
      };
    }
    const slash = trimmed.indexOf("/");
    if (slash > 0) {
      const provider = trimmed.slice(0, slash);
      const id = trimmed.slice(slash + 1);
      if (provider === "cloudflare") {
        // Only allow native Workers AI (@cf/*) models; never route third-party gateway models.
        if (id.startsWith("@cf/")) {
          return { provider, id, slug: `${provider}/${id}` };
        }
      } else if (
        (provider === "openai-codex" ||
          provider === "anthropic" ||
          provider === "openai" ||
          provider === "google") &&
        id
      ) {
        return { provider, id, slug: `${provider}/${id}` };
      }
    }
    const byId = CLOUD_PI_MODEL_SPECS.find((m) => m.id === trimmed);
    if (byId) {
      return { provider: byId.provider, id: byId.id, slug: `${byId.provider}/${byId.id}` };
    }
    if (trimmed.startsWith("claude")) {
      return { provider: "anthropic", id: trimmed, slug: `anthropic/${trimmed}` };
    }
    if (trimmed.startsWith("gemini") || trimmed.startsWith("gemma")) {
      return { provider: "google", id: trimmed, slug: `google/${trimmed}` };
    }
    if (trimmed.startsWith("gpt-") || trimmed.startsWith("o3") || trimmed.startsWith("o4")) {
      const provider: CloudPiProviderId = options?.hasCodexOAuth ? "openai-codex" : "openai";
      return { provider, id: trimmed, slug: `${provider}/${trimmed}` };
    }
  }

  if (options?.env?.AI) {
    return {
      provider: "cloudflare",
      id: CLOUD_PI_WORKERS_AI_DEFAULT_ID,
      slug: CLOUD_PI_DEFAULT_MODEL_SLUG,
    };
  }
  if (options?.env) {
    const withKey = CLOUD_PI_MODEL_SPECS.find(
      (m) =>
        m.provider !== "cloudflare" &&
        m.provider !== "openai-codex" &&
        resolveEnvApiKeyForPiProvider(options.env!, m.provider) !== undefined,
    );
    if (withKey) {
      return {
        provider: withKey.provider,
        id: withKey.id,
        slug: `${withKey.provider}/${withKey.id}`,
      };
    }
  }
  if (options?.hasCodexOAuth) {
    return {
      provider: "openai-codex",
      id: "gpt-6.3-astra",
      slug: "openai-codex/gpt-6.3-astra",
    };
  }
  const fallback = CLOUD_PI_MODEL_SPECS[0]!;
  return {
    provider: fallback.provider,
    id: fallback.id,
    slug: `${fallback.provider}/${fallback.id}`,
  };
}

export function createCloudPiCredentialStore(
  env: AppEnv,
  sql?: DoSqlStorage,
  options?: { readonly shouldCommitCredential?: () => boolean },
): CredentialStore {
  const encryptionSecret = env.CREDENTIAL_ENCRYPTION_KEY || env.SESSION_SECRET;
  const commitOptions = options?.shouldCommitCredential
    ? { shouldCommit: options.shouldCommitCredential }
    : undefined;

  const read = async (providerId: string): Promise<Credential | undefined> => {
    if (providerId === "openai-codex" && sql) {
      const loaded = await loadCodexOAuthCredentialWithVersion(sql, encryptionSecret);
      if (!loaded) return undefined;
      let stored = loaded.credential;
      if (stored.expires <= Date.now() + 60_000 && stored.refresh) {
        try {
          const refreshed = await refreshCodexOAuthToken(stored.refresh);
          const committed = await saveCodexOAuthCredential(sql, encryptionSecret, refreshed, {
            ...commitOptions,
            expectedCiphertext: loaded.ciphertext,
          });
          if (committed) {
            stored = refreshed;
          } else {
            const latest = await loadCodexOAuthCredentialWithVersion(sql, encryptionSecret);
            if (!latest) return undefined;
            stored = latest.credential;
          }
        } catch {
          // Return existing token if refresh transiently fails.
        }
      }
      return {
        type: "oauth",
        access: stored.access,
        refresh: stored.refresh,
        expires: stored.expires,
        accountId: stored.accountId,
      };
    }
    const key = resolveEnvApiKeyForPiProvider(env, providerId);
    return key ? { type: "api_key", key } : undefined;
  };

  return {
    read,
    list: async (): Promise<readonly CredentialInfo[]> => {
      const out: Array<CredentialInfo> = [];
      if (sql && readCodexAccountLabel(sql)) {
        out.push({ providerId: "openai-codex", type: "oauth" });
      }
      for (const providerId of ["anthropic", "openai", "google"]) {
        if (resolveEnvApiKeyForPiProvider(env, providerId)) {
          out.push({ providerId, type: "api_key" });
        }
      }
      return out;
    },
    modify: async (providerId, fn) => {
      const initialLoaded =
        providerId === "openai-codex" && sql
          ? await loadCodexOAuthCredentialWithVersion(sql, encryptionSecret)
          : null;
      const current: Credential | undefined =
        providerId === "openai-codex" && sql
          ? initialLoaded
            ? {
                type: "oauth",
                access: initialLoaded.credential.access,
                refresh: initialLoaded.credential.refresh,
                expires: initialLoaded.credential.expires,
                accountId: initialLoaded.credential.accountId,
              }
            : undefined
          : await read(providerId);
      const next = await fn(current);
      if (providerId === "openai-codex" && sql && initialLoaded) {
        if (next === undefined) {
          deleteCodexOAuthCredentialIfMatch(sql, initialLoaded.ciphertext);
        } else if (
          next.type === "oauth" &&
          typeof next.access === "string" &&
          typeof next.refresh === "string"
        ) {
          const accountId =
            typeof (next as { accountId?: unknown }).accountId === "string"
              ? String((next as { accountId?: string }).accountId)
              : initialLoaded.credential.accountId;
          if (accountId) {
            await saveCodexOAuthCredential(
              sql,
              encryptionSecret,
              {
                access: next.access,
                refresh: next.refresh,
                expires: next.expires,
                accountId,
              },
              {
                ...commitOptions,
                expectedCiphertext: initialLoaded.ciphertext,
              },
            );
          }
        }
      }
      return next;
    },
    delete: async () => {},
  };
}

export function createCloudPiModels(
  env: AppEnv,
  sql?: DoSqlStorage,
  options?: { readonly shouldCommitCredential?: () => boolean },
): MutableModels {
  const models = createModels({
    credentials: createCloudPiCredentialStore(env, sql, options),
    authContext: {
      env: async () => undefined,
      fileExists: async () => false,
    },
  });

  // Use eager API modules + pure Workers OAuth so Vite SSR dep optimizer and Cloudflare Workers
  // bundles never hit broken lazy dynamic sub-imports inside @earendil-works/pi-ai.
  if (env.AI) {
    const ai = createAI({ binding: env.AI });
    // Register native Workers AI (@cf/*) models only; never expose third-party AI Gateway models.
    const nativeWorkersAiModels = (ai.provider.getAllModels?.() ?? []).filter((model) =>
      model.id.startsWith("@cf/"),
    );
    models.setProvider(
      createProvider({
        id: CLOUDFLARE_PROVIDER_ID,
        name: "Cloudflare Workers AI",
        auth: ai.provider.auth,
        models: nativeWorkersAiModels,
        api: {
          stream: ai.provider.stream,
          streamSimple: ai.provider.streamSimple,
        },
      }),
    );
  }
  const baseCodex = openaiCodexProvider();
  const eagerCodexApi = {
    stream: (
      model: Parameters<typeof codexResponsesApi.stream>[0],
      context: Parameters<typeof codexResponsesApi.stream>[1],
      options?: Parameters<typeof codexResponsesApi.stream>[2],
    ) => codexResponsesApi.stream(model, context, { ...options, transport: "sse" }),
    streamSimple: (
      model: Parameters<typeof codexResponsesApi.streamSimple>[0],
      context: Parameters<typeof codexResponsesApi.streamSimple>[1],
      options?: Parameters<typeof codexResponsesApi.streamSimple>[2],
    ) => codexResponsesApi.streamSimple(model, context, { ...options, transport: "sse" }),
  };
  models.setProvider(
    createProvider({
      id: "openai-codex",
      name: "OpenAI Codex",
      baseUrl: "https://chatgpt.com/backend-api",
      auth: {
        oauth: {
          name: "OpenAI (ChatGPT Plus/Pro)",
          isSubscription: true,
          login: async () => {
            throw new Error("Sign in via Dockyard 7 Settings → Providers → Pi (Linux).");
          },
          refresh: async (credential) => {
            const refreshed = await refreshCodexOAuthToken(credential.refresh);
            return {
              type: "oauth",
              access: refreshed.access,
              refresh: refreshed.refresh,
              expires: refreshed.expires,
              accountId: refreshed.accountId,
            };
          },
          toAuth: async (credential) => ({ apiKey: credential.access }),
        },
      },
      models: baseCodex.getAllModels?.() ?? [],
      api: eagerCodexApi,
    }),
  );

  const baseAnthropic = anthropicProvider();
  models.setProvider(
    createProvider({
      id: "anthropic",
      name: "Anthropic",
      ...(baseAnthropic.baseUrl ? { baseUrl: baseAnthropic.baseUrl } : {}),
      auth: baseAnthropic.auth,
      models: baseAnthropic.getAllModels?.() ?? [],
      api: anthropicMessagesApi,
    }),
  );

  const baseOpenAi = openaiProvider();
  const openAiBaseUrl = env.OPENAI_BASE_URL || baseOpenAi.baseUrl;
  models.setProvider(
    createProvider({
      id: "openai",
      name: "OpenAI",
      ...(openAiBaseUrl ? { baseUrl: openAiBaseUrl } : {}),
      auth: baseOpenAi.auth,
      models: baseOpenAi.getAllModels?.() ?? [],
      api: openaiResponsesApi,
    }),
  );

  const baseGoogle = googleProvider();
  models.setProvider(
    createProvider({
      id: "google",
      name: "Google",
      ...(baseGoogle.baseUrl ? { baseUrl: baseGoogle.baseUrl } : {}),
      auth: baseGoogle.auth,
      models: baseGoogle.getAllModels?.() ?? [],
      api: googleGenAiApi,
    }),
  );

  return models;
}

export function buildCloudPiServerProvider(
  env: AppEnv,
  options?: { readonly nowIso?: string; readonly sql?: DoSqlStorage; readonly hasVm?: boolean },
): ServerProvider {
  const checkedAt = (options?.nowIso ??
    DateTime.formatIso(DateTime.nowUnsafe())) as ServerProvider["checkedAt"];
  const codexLabel = options?.sql ? readCodexAccountLabel(options.sql) : null;
  const hasCodexOAuth = codexLabel !== null;
  const defaultTarget = parseCloudPiModelSlug(undefined, { env, hasCodexOAuth });

  const hasWorkersAi = Boolean(env.AI);
  const hasAnthropic = resolveEnvApiKeyForPiProvider(env, "anthropic") !== undefined;
  const hasOpenAiApi = resolveEnvApiKeyForPiProvider(env, "openai") !== undefined;
  const hasGoogle = resolveEnvApiKeyForPiProvider(env, "google") !== undefined;

  const configuredLabels: Array<string> = [];
  if (hasWorkersAi) configuredLabels.push("Cloudflare Workers AI");
  if (hasCodexOAuth) configuredLabels.push(`Codex OAuth (${codexLabel})`);
  if (hasAnthropic) configuredLabels.push("Anthropic");
  if (hasOpenAiApi) configuredLabels.push("OpenAI");
  if (hasGoogle) configuredLabels.push("Google");

  const isAuthenticated = configuredLabels.length > 0;

  // Only list models for providers that actually have credentials/bindings configured.
  const activeProviders = new Set<CloudPiProviderId>();
  if (hasWorkersAi) activeProviders.add("cloudflare");
  if (hasCodexOAuth || !isAuthenticated) activeProviders.add("openai-codex");
  if (hasAnthropic) activeProviders.add("anthropic");
  if (hasOpenAiApi) activeProviders.add("openai");
  if (hasGoogle) activeProviders.add("google");

  const visibleSpecs = CLOUD_PI_MODEL_SPECS.filter((spec) => activeProviders.has(spec.provider));
  const subProviderNames = Array.from(new Set(visibleSpecs.map((spec) => spec.subProvider)));

  const models: Array<ServerProviderModel> = visibleSpecs.map((spec) => {
    const slug = `${spec.provider}/${spec.id}`;
    return {
      slug,
      name: spec.name,
      shortName: spec.shortName,
      subProvider: spec.subProvider,
      isCustom: false,
      isDefault: slug === defaultTarget.slug,
      capabilities: null,
    };
  });

  return {
    instanceId: CLOUD_PI_PROVIDER_INSTANCE_ID,
    driver: CLOUD_PI_PROVIDER_DRIVER,
    displayName: "Pi (Linux)",
    badgeLabel: options?.hasVm ? "Linux 7.4 + CladeFS" : "Cloudflare Workers AI",
    showInteractionModeToggle: true,
    reportsContextWindow: true,
    supportedRuntimeModes: ["full-access"],
    supportsConversationRollback: false,
    supportsTextGeneration: true,
    enabled: true,
    installed: true,
    version: "1.11.0-durable",
    status: "ready",
    setup: {
      canInstall: false,
      canAuthenticate: true,
    },
    auth: isAuthenticated
      ? {
          status: "authenticated",
          type: hasCodexOAuth ? "chatgpt-oauth" : "api-key",
          label: configuredLabels.join(" · "),
          canLogout: hasCodexOAuth,
        }
      : {
          status: "unauthenticated",
          label: "Sign in with OpenAI Codex (ChatGPT Plus/Pro)",
          canLogout: false,
        },
    checkedAt,
    models,
    subProviders: subProviderNames.map((name) => ({ name })),
    slashCommands: [],
    skills: [],
  };
}

export function buildCloudPiServerSettings(): ServerSettings {
  return {
    ...DEFAULT_SERVER_SETTINGS,
    defaultThreadEnvMode: "worktree",
    // A worktree has a machine of its own, which goes some days after its last thread if it has no work.
    storageCleanup: { ...DEFAULT_SERVER_SETTINGS.storageCleanup, worktreeOnDelete: true },
    addProjectBaseDirectory: "/home/agent/workspace",
    providerInstances: {
      ...DEFAULT_SERVER_SETTINGS.providerInstances,
      [CLOUD_PI_PROVIDER_INSTANCE_ID]: {
        driver: CLOUD_PI_PROVIDER_DRIVER,
        enabled: true,
        config: {
          enabled: true,
        },
      },
    },
  };
}

export type { Models };
