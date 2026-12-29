import type { CloudMachineDO } from "./durable-objects/cloud-machine-do.ts";
import type { IntegrationDO } from "./durable-objects/integration-do.ts";
import type { MachineDO } from "./durable-objects/machine-do.ts";
import type { OrgDO } from "./durable-objects/org-do.ts";
import type { OrgRegistryDO } from "./durable-objects/org-registry-do.ts";
import type { UserProfileDO } from "./durable-objects/user-profile-do.ts";
import type { UserRegistryDO } from "./durable-objects/user-registry-do.ts";

export interface AppEnv {
  ASSETS?: Fetcher;
  AI?: Ai;
  BROWSER?: Fetcher;

  ORG_REGISTRY_DO: DurableObjectNamespace<OrgRegistryDO>;
  USER_REGISTRY_DO: DurableObjectNamespace<UserRegistryDO>;
  USER_PROFILE_DO: DurableObjectNamespace<UserProfileDO>;
  INTEGRATION_DO: DurableObjectNamespace<IntegrationDO>;
  MACHINE_DO: DurableObjectNamespace<MachineDO>;
  CLOUD_MACHINE_DO: DurableObjectNamespace<CloudMachineDO>;
  ORG_DO: DurableObjectNamespace<OrgDO>;
  WORKSPACE_DISK?: R2Bucket;
  HOTBED_URL?: string;
  HOTBED_TOKEN?: string;
  CLADEFS_MASTER_KEY?: string;
  CLADEFS_CELL_ID?: string;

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

  SESSION_SECRET: string;
  CREDENTIAL_ENCRYPTION_KEY: string;
  DEV_ALLOW_LOCAL_LOGIN?: string;
  /** Pays for the orb of every linked machine. Without it, each machine uses a key of its own. */
  OPENAI_API_KEY?: string;
  OPENAI_BASE_URL?: string;
  ANTHROPIC_API_KEY?: string;
  GEMINI_API_KEY?: string;
  GOOGLE_API_KEY?: string;

  /** Enables invite-only waitlist gating when set to "true", "1", or "yes". */
  WAITLIST_ENABLED?: string;
  /** Comma/whitespace-separated Forge logins always allowed past the waitlist and granted app-admin access. */
  WAITLIST_ALLOWED_LOGINS?: string;
  /** Comma/whitespace-separated verified email domains allowed past the waitlist. */
  WAITLIST_ALLOWED_DOMAINS?: string;
  /** Comma/whitespace-separated `domain=org-login` mappings (e.g. `acme.example=acme-org`). */
  WAITLIST_DOMAIN_ORGS?: string;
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

export function orgStub(env: AppEnv, orgId: string): DurableObjectStub<OrgDO> {
  return env.ORG_DO.getByName(orgId);
}
