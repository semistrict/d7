import type { DirectoryBackupGatewayBinding } from "@cloudflare/sandbox";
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
  ORG_DO: DurableObjectNamespace<OrgDO>;
  WORKSPACE_HUB_DO: DurableObjectNamespace<WorkspaceHubDO>;
  SANDBOX_VM_DO: DurableObjectNamespace<SandboxVmDO>;

  /** Bouncer OIDC issuer URL (default: "https://bouncer.semistrict.com"). */
  BOUNCER_ISSUER?: string;
  /** Optional explicit OIDC client_id / origin override (defaults to canonical apex origin). */
  BOUNCER_ORIGIN?: string;
  /** Set "true" to require admin approval in Bouncer before issuing tokens. */
  BOUNCER_WAITLIST?: string;
  /** Optional comma-separated admin emails (hashed locally with origin-salted SHA-256 into bouncer_policy). */
  BOUNCER_ADMINS?: string;

  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  APP_DISPLAY_NAME?: string;
  BASE_DOMAIN?: string;
  PREVIEW_DOMAIN?: string;

  /** Sandbox compute backend: "cloudflare" (default) or "hotbed". */
  SANDBOX_BACKEND?: string;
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
}

export type SandboxBackendKind = "cloudflare" | "hotbed";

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
