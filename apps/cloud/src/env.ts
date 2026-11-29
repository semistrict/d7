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
  PAIRING_INDEX: KVNamespace;

  ORG_REGISTRY_DO: DurableObjectNamespace<OrgRegistryDO>;
  USER_REGISTRY_DO: DurableObjectNamespace<UserRegistryDO>;
  USER_PROFILE_DO: DurableObjectNamespace<UserProfileDO>;
  ORG_MEMBER_DO: DurableObjectNamespace<OrgMemberDO>;
  ORG_DO: DurableObjectNamespace<OrgDO>;
  WORKSPACE_HUB_DO: DurableObjectNamespace<WorkspaceHubDO>;
  SANDBOX_VM_DO: DurableObjectNamespace<SandboxVmDO>;

  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  APP_DISPLAY_NAME?: string;
  PREVIEW_DOMAIN?: string;

  SESSION_SECRET: string;
  CREDENTIAL_ENCRYPTION_KEY: string;
  SIGNUP_CODE?: string;
  DEV_ALLOW_LOCAL_LOGIN?: string;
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
