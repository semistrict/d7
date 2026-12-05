import {
  isHotbedSystemOrg,
  orgRegistryStub,
  orgStub,
  resolveDefaultNewOrgBackendKind,
  type AppEnv,
  type OrgSandboxBackendKind,
} from "../env.ts";
import { resolveHotbedConfig, type HotbedConfig } from "./hotbed-client.ts";

export interface StoredOrgSandboxConfig {
  readonly backend: OrgSandboxBackendKind;
  readonly hotbedUrl?: string | null;
  readonly hotbedToken?: string | null;
  readonly hotbedProject?: string | null;
  readonly hotbedArch?: string | null;
  readonly syncHotbedProjects?: boolean;
  readonly updatedAt: number;
}

export interface PublicOrgSandboxConfig {
  readonly backend: OrgSandboxBackendKind;
  readonly source: "org" | "system-allowlist" | "default";
  readonly hotbedUrl: string | null;
  readonly hasHotbedToken: boolean;
  readonly hotbedProject: string | null;
  readonly hotbedArch: string | null;
  readonly syncHotbedProjects: boolean;
  readonly updatedAt: number | null;
}

export interface ResolvedOrgSandboxBackend {
  readonly backend: OrgSandboxBackendKind;
  readonly source: "org" | "system-allowlist" | "default";
  readonly hotbedConfig: HotbedConfig | null;
  readonly syncHotbedProjects: boolean;
}

/**
 * Resolves the effective compute backend for an organization:
 * 1. Explicit per-org setting stored in `OrgDO` (including optional BYO Hotbed credentials).
 * 2. System Hotbed allowlist (`HOTBED_SYSTEM_ORGS`, e.g. `"semistrict"`) when global Hotbed is configured.
 * 3. Default for all new orgs (`DEFAULT_NEW_ORG_BACKEND`, defaults to `"durable-pi"`).
 */
export async function resolveOrgSandboxBackend(
  env: AppEnv,
  orgId: string,
  orgSlug?: string | null,
): Promise<ResolvedOrgSandboxBackend> {
  const [stored, orgRecord] = await Promise.all([
    orgStub(env, orgId)
      .getSandboxConfig()
      .catch(() => null),
    orgSlug
      ? Promise.resolve(null)
      : orgRegistryStub(env)
          .getOrg(orgId)
          .catch(() => null),
  ]);

  const effectiveSlug = orgSlug ?? orgRecord?.slug ?? null;

  if (stored) {
    if (stored.backend === "hotbed") {
      const customUrl = stored.hotbedUrl?.trim() ?? "";
      const customToken = stored.hotbedToken?.trim() ?? "";
      if (customUrl && customToken) {
        return {
          backend: "hotbed",
          source: "org",
          hotbedConfig: {
            baseUrl: customUrl.replace(/\/+$/, ""),
            token: customToken,
            project: stored.hotbedProject?.trim() || "dockyard7",
            ...(stored.hotbedArch?.trim() ? { arch: stored.hotbedArch.trim() } : {}),
          },
          syncHotbedProjects: Boolean(stored.syncHotbedProjects),
        };
      }
      if (isHotbedSystemOrg(env, { orgId, slug: effectiveSlug })) {
        const sys = resolveHotbedConfig(env);
        return {
          backend: "hotbed",
          source: "org",
          hotbedConfig: {
            ...sys,
            ...(stored.hotbedProject?.trim() ? { project: stored.hotbedProject.trim() } : {}),
            ...(stored.hotbedArch?.trim() ? { arch: stored.hotbedArch.trim() } : {}),
          },
          syncHotbedProjects: stored.syncHotbedProjects ?? true,
        };
      }
      // Hotbed requested without credentials on a non-system org: fall back safely.
      return {
        backend: resolveDefaultNewOrgBackendKind(env),
        source: "default",
        hotbedConfig: null,
        syncHotbedProjects: false,
      };
    }
    return {
      backend: stored.backend,
      source: "org",
      hotbedConfig: null,
      syncHotbedProjects: false,
    };
  }

  if (isHotbedSystemOrg(env, { orgId, slug: effectiveSlug })) {
    return {
      backend: "hotbed",
      source: "system-allowlist",
      hotbedConfig: resolveHotbedConfig(env),
      syncHotbedProjects: true,
    };
  }

  const fallback = resolveDefaultNewOrgBackendKind(env);
  if (fallback === "hotbed" && env.HOTBED_URL?.trim() && env.HOTBED_TOKEN?.trim()) {
    return {
      backend: "hotbed",
      source: "default",
      hotbedConfig: resolveHotbedConfig(env),
      syncHotbedProjects: false,
    };
  }
  return {
    backend: fallback === "hotbed" ? "durable-pi" : fallback,
    source: "default",
    hotbedConfig: null,
    syncHotbedProjects: false,
  };
}

export async function getOrgPublicSandboxConfig(
  env: AppEnv,
  orgId: string,
  orgSlug?: string | null,
): Promise<PublicOrgSandboxConfig> {
  const [stored, resolved] = await Promise.all([
    orgStub(env, orgId)
      .getSandboxConfig()
      .catch(() => null),
    resolveOrgSandboxBackend(env, orgId, orgSlug),
  ]);
  return {
    backend: resolved.backend,
    source: resolved.source,
    hotbedUrl: stored?.hotbedUrl ?? null,
    hasHotbedToken: Boolean(stored?.hotbedToken),
    hotbedProject: stored?.hotbedProject ?? resolved.hotbedConfig?.project ?? null,
    hotbedArch: stored?.hotbedArch ?? resolved.hotbedConfig?.arch ?? null,
    syncHotbedProjects: resolved.syncHotbedProjects,
    updatedAt: stored?.updatedAt ?? null,
  };
}
