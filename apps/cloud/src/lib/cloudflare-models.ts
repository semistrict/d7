import { WORKERS_AI_OPENCODE_MODELS } from "./t3-builders.ts";

export const OPENCODE_CATALOG_VERSION = "v4-native-workers-ai";

export interface CloudflareAiModelEntry {
  readonly slug: string;
  readonly name: string;
  readonly toolCall: boolean;
  readonly reasoning: boolean;
  readonly context: number;
  readonly output: number;
  readonly source: "cloudflare-workers-ai" | "cloudflare-ai-gateway";
}

interface ModelsDevModel {
  readonly id?: string;
  readonly name?: string;
  readonly tool_call?: boolean;
  readonly reasoning?: boolean;
  readonly modalities?: {
    readonly input?: ReadonlyArray<string>;
    readonly output?: ReadonlyArray<string>;
  };
  readonly limit?: { readonly context?: number; readonly output?: number };
}

interface ModelsDevCatalog {
  readonly "cloudflare-workers-ai"?: { readonly models?: Record<string, ModelsDevModel> };
  readonly "cloudflare-ai-gateway"?: { readonly models?: Record<string, ModelsDevModel> };
}

const MODELS_DEV_URL = "https://models.dev/api.json";
const CACHE_TTL_MS = 60 * 60 * 1000;

let cachedModels: ReadonlyArray<CloudflareAiModelEntry> | null = null;
let cachedAt = 0;
let inflightFetch: Promise<ReadonlyArray<CloudflareAiModelEntry>> | null = null;

function fallbackModels(): ReadonlyArray<CloudflareAiModelEntry> {
  return WORKERS_AI_OPENCODE_MODELS.map((m) => ({
    slug: m.slug,
    name: m.name,
    toolCall: true,
    reasoning: m.slug !== "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
    context: m.contextWindow,
    output: Math.min(32768, Math.floor(m.contextWindow / 4)),
    source: m.slug.startsWith("@cf/") ? "cloudflare-workers-ai" : "cloudflare-ai-gateway",
  }));
}

function extractProviderModels(
  providerModels: Record<string, ModelsDevModel> | undefined,
  source: "cloudflare-workers-ai" | "cloudflare-ai-gateway",
  seen: Set<string>,
  out: Array<CloudflareAiModelEntry>,
): void {
  if (!providerModels || typeof providerModels !== "object") return;
  for (const [key, m] of Object.entries(providerModels)) {
    const slug = (typeof m?.id === "string" && m.id.trim()) || key.trim();
    if (!slug || seen.has(slug)) continue;
    const outputModalities = m?.modalities?.output;
    if (Array.isArray(outputModalities) && !outputModalities.includes("text")) {
      continue;
    }
    seen.add(slug);
    const context =
      typeof m?.limit?.context === "number" && m.limit.context > 0 ? m.limit.context : 131072;
    const output =
      typeof m?.limit?.output === "number" && m.limit.output > 0 ? m.limit.output : 16384;
    const baseName = (typeof m?.name === "string" && m.name.trim()) || slug;
    const suffix = source === "cloudflare-workers-ai" ? "Workers AI" : "AI Gateway";
    const name = baseName.includes("(") ? baseName : `${baseName} (${suffix})`;
    out.push({
      slug,
      name,
      toolCall: m?.tool_call !== false,
      reasoning: Boolean(m?.reasoning),
      context,
      output,
      source,
    });
  }
}

async function fetchModelsFromCatalog(): Promise<ReadonlyArray<CloudflareAiModelEntry>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6000);
  try {
    const res = await fetch(MODELS_DEV_URL, {
      signal: controller.signal,
      headers: { Accept: "application/json", "User-Agent": "dockyard7" },
    });
    if (!res.ok) return fallbackModels();
    const data = (await res.json()) as ModelsDevCatalog;
    const seen = new Set<string>();
    const out: Array<CloudflareAiModelEntry> = [];
    // Prioritize known-working native Workers AI (@cf/*) models first so the default OpenCode
    // selection never lands on an AI Gateway unified-billing model that fails with error 2021.
    for (const fb of fallbackModels()) {
      if (fb.source === "cloudflare-workers-ai" && !seen.has(fb.slug)) {
        seen.add(fb.slug);
        out.push(fb);
      }
    }
    extractProviderModels(
      data["cloudflare-workers-ai"]?.models,
      "cloudflare-workers-ai",
      seen,
      out,
    );
    return out.length > 0 ? out : fallbackModels();
  } catch {
    return fallbackModels();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Dynamically discovers available Cloudflare Workers AI and AI Gateway Unified Billing models
 * from `models.dev/api.json` with a 1-hour cache and static fallback.
 */
export async function loadCloudflareAiModels(): Promise<ReadonlyArray<CloudflareAiModelEntry>> {
  const now = Date.now();
  if (cachedModels && now - cachedAt < CACHE_TTL_MS) {
    return cachedModels;
  }
  if (!inflightFetch) {
    inflightFetch = fetchModelsFromCatalog()
      .then((models) => {
        cachedModels = models;
        cachedAt = Date.now();
        return models;
      })
      .finally(() => {
        inflightFetch = null;
      });
  }
  return inflightFetch;
}
