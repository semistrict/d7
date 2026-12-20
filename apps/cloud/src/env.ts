import type { DirectoryBackupGatewayBinding } from "@cloudflare/sandbox";
import type { DurablePiThreadDO } from "./durable-objects/durable-pi-thread-do.ts";
import type { MachineDO } from "./durable-objects/machine-do.ts";
import type { OrgDO } from "./durable-objects/org-do.ts";
import type { OrgMemberDO } from "./durable-objects/org-member-do.ts";
import type { OrgRegistryDO } from "./durable-objects/org-registry-do.ts";
import type { SandboxVmDO } from "./durable-objects/sandbox-vm-do.ts";
import type { UserProfileDO } from "./durable-objects/user-profile-do.ts";
import type { UserRegistryDO } from "./durable-objects/user-registry-do.ts";
import type { WorkspaceHubDO } from "./durable-objects/workspace-hub-do.ts";

export interface WorkersAiBinding {
  run(
    model: string,
    input: Record<string, unknown>,
    options?: Record<string, unknown>,
  ): Promise<unknown>;
}

export interface AppEnv {
  ASSETS?: Fetcher;
  AI?: WorkersAiBinding;
  BACKUPS: R2Bucket;

  ORG_REGISTRY_DO: DurableObjectNamespace<OrgRegistryDO>;
  USER_REGISTRY_DO: DurableObjectNamespace<UserRegistryDO>;
  USER_PROFILE_DO: DurableObjectNamespace<UserProfileDO>;
  ORG_MEMBER_DO: DurableObjectNamespace<OrgMemberDO>;
  MACHINE_DO: DurableObjectNamespace<MachineDO>;
  ORG_DO: DurableObjectNamespace<OrgDO>;
  WORKSPACE_HUB_DO: DurableObjectNamespace<WorkspaceHubDO>;
  SANDBOX_VM_DO: DurableObjectNamespace<SandboxVmDO>;
  DURABLE_PI_THREAD_DO?: DurableObjectNamespace<DurablePiThreadDO>;

  /** Forge OAuth provider: "github" (default), "gitlab", or "gitea". */
  FORGE_PROVIDER?: string;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  GITHUB_HOST?: string;
  GITLAB_CLIENT_ID?: string;
  GITLAB_CLIENT_SECRET?: string;
  GITLAB_HOST?: string;
  GITEA_CLIENT_ID?: string;
  GITEA_CLIENT_SECRET?: string;
  GITEA_HOST?: string;
  APP_DISPLAY_NAME?: string;
  BASE_DOMAIN?: string;
  PREVIEW_DOMAIN?: string;

  /** Legacy/system sandbox compute backend: "cloudflare" (default) or "hotbed". */
  SANDBOX_BACKEND?: string;
  /** Default sandbox backend for new orgs: "durable-pi" (default), "cloudflare", or "hotbed". */
  DEFAULT_NEW_ORG_BACKEND?: string;
  /** Comma-separated org slugs or orgIds allowed to use the worker's global Hotbed cluster. */
  HOTBED_SYSTEM_ORGS?: string;
  /** Hotbed controller base URL (required when SANDBOX_BACKEND="hotbed"). */
  HOTBED_URL?: string;
  /** Hotbed API/owner bearer token (required when SANDBOX_BACKEND="hotbed"). */
  HOTBED_TOKEN?: string;
  /** Hotbed scratch project name for Dockyard workspaces (default: "dockyard7"). */
  HOTBED_PROJECT?: string;
  /** Optional target CPU architecture for Hotbed VM placement ("amd64" | "arm64"). */
  HOTBED_ARCH?: string;
  /** Optional vCPU count for Hotbed VMs. */
  HOTBED_VM_CPUS?: string;
  /** Optional RAM in MiB for Hotbed VMs. */
  HOTBED_VM_MEM_MB?: string;
  /** Optional override for the T3 server entrypoint inside Hotbed VMs. */
  HOTBED_T3_BIN?: string;

  SESSION_SECRET: string;
  CREDENTIAL_ENCRYPTION_KEY: string;
  DEV_ALLOW_LOCAL_LOGIN?: string;
  GEMINI_API_KEY?: string;

  /** Enables invite-only waitlist gating when set to "true", "1", or "yes". */
  WAITLIST_ENABLED?: string;
  /** Comma/whitespace-separated Forge logins always allowed past the waitlist and granted app-admin access. */
  WAITLIST_ALLOWED_LOGINS?: string;
  /** Comma/whitespace-separated verified email domains allowed past the waitlist. */
  WAITLIST_ALLOWED_DOMAINS?: string;
  /** Comma/whitespace-separated `domain=org-login` mappings (e.g. `acme.example=acme-org`). */
  WAITLIST_DOMAIN_ORGS?: string;
}

export type SandboxBackendKind = "cloudflare" | "hotbed";
export type OrgSandboxBackendKind = "durable-pi" | "cloudflare" | "hotbed";

export function resolveDefaultNewOrgBackendKind(
  env: Pick<AppEnv, "DEFAULT_NEW_ORG_BACKEND">,
): OrgSandboxBackendKind {
  const raw = (env.DEFAULT_NEW_ORG_BACKEND ?? "").trim().toLowerCase();
  if (!raw || raw === "durable-pi" || raw === "pi") {
    return "durable-pi";
  }
  if (raw === "cloudflare") {
    return "cloudflare";
  }
  if (raw === "hotbed") {
    return "hotbed";
  }
  throw new Error(
    `Unsupported DEFAULT_NEW_ORG_BACKEND "${env.DEFAULT_NEW_ORG_BACKEND}" (expected "durable-pi", "cloudflare", or "hotbed").`,
  );
}

export function isHotbedSystemOrg(
  env: Pick<AppEnv, "HOTBED_SYSTEM_ORGS" | "SANDBOX_BACKEND" | "HOTBED_URL" | "HOTBED_TOKEN">,
  org: { readonly orgId?: string | null; readonly slug?: string | null },
): boolean {
  if (resolveSandboxBackendKind(env) !== "hotbed") return false;
  if (!env.HOTBED_URL?.trim() || !env.HOTBED_TOKEN?.trim()) return false;
  const rawList = (env.HOTBED_SYSTEM_ORGS ?? "").trim();
  if (!rawList) return false;
  const allowed = new Set(
    rawList
      .split(/[,\s]+/)
      .map((entry) => entry.trim().toLowerCase())
      .filter(Boolean),
  );
  if (allowed.has("*")) return true;
  const slug = org.slug?.trim().toLowerCase();
  const orgId = org.orgId?.trim().toLowerCase();
  return Boolean((slug && allowed.has(slug)) || (orgId && allowed.has(orgId)));
}

export function resolveSandboxBackendKind(
  env: Pick<AppEnv, "SANDBOX_BACKEND">,
): SandboxBackendKind {
  const raw = (env.SANDBOX_BACKEND ?? "").trim().toLowerCase();
  if (!raw || raw === "cloudflare") {
    return "cloudflare";
  }
  if (raw === "hotbed") {
    return "hotbed";
  }
  throw new Error(
    `Unsupported SANDBOX_BACKEND "${env.SANDBOX_BACKEND}" (expected "cloudflare" or "hotbed").`,
  );
}

export interface SandboxVmExports {
  readonly DirectoryBackupGateway: DirectoryBackupGatewayBinding;
}

export const GLOBAL_REGISTRY_NAME = "global";

export function orgRegistryStub(env: AppEnv): DurableObjectStub<OrgRegistryDO> {
  return env.ORG_REGISTRY_DO.getByName(GLOBAL_REGISTRY_NAME);
}

export function userRegistryStub(env: AppEnv): DurableObjectStub<UserRegistryDO> {
  return env.USER_REGISTRY_DO.getByName(GLOBAL_REGISTRY_NAME);
}

export function userProfileStub(env: AppEnv, userId: string): DurableObjectStub<UserProfileDO> {
  return env.USER_PROFILE_DO.getByName(userId);
}

export function orgMemberIdForUserOrg(orgId: string, userId: string): string {
  return `${orgId}:${userId}`;
}

export function orgMemberStub(
  env: AppEnv,
  orgId: string,
  userId: string,
): DurableObjectStub<OrgMemberDO> {
  return env.ORG_MEMBER_DO.getByName(orgMemberIdForUserOrg(orgId, userId));
}

export function orgStub(env: AppEnv, orgId: string): DurableObjectStub<OrgDO> {
  return env.ORG_DO.getByName(orgId);
}

export function workspaceHubStub(env: AppEnv, hubId: string): DurableObjectStub<WorkspaceHubDO> {
  return env.WORKSPACE_HUB_DO.getByName(hubId);
}

export function sandboxVmStub(env: AppEnv, sandboxId: string): DurableObjectStub<SandboxVmDO> {
  return env.SANDBOX_VM_DO.getByName(sandboxId);
}

export function durablePiThreadStub(
  env: AppEnv,
  sandboxId: string,
): DurableObjectStub<DurablePiThreadDO> {
  if (!env.DURABLE_PI_THREAD_DO) {
    throw new Error("DURABLE_PI_THREAD_DO binding is not configured.");
  }
  return env.DURABLE_PI_THREAD_DO.getByName(sandboxId);
}

export function threadComputeStub(
  env: AppEnv,
  sandboxId: string,
): DurableObjectStub<SandboxVmDO> | DurableObjectStub<DurablePiThreadDO> {
  if (sandboxId.startsWith("dy7-pi-") && env.DURABLE_PI_THREAD_DO) {
    return env.DURABLE_PI_THREAD_DO.getByName(sandboxId);
  }
  return env.SANDBOX_VM_DO.getByName(sandboxId);
}
