import type { AppEnv } from "../../env.ts";
import { GitHubForgeProvider } from "./github.ts";
import { GitLabForgeProvider } from "./gitlab.ts";
import type { ForgeKind, ForgeProvider } from "./types.ts";

export type ForgeProviderEnv = Pick<
  AppEnv,
  | "FORGE_PROVIDER"
  | "GITHUB_CLIENT_ID"
  | "GITHUB_CLIENT_SECRET"
  | "GITHUB_HOST"
  | "GITLAB_CLIENT_ID"
  | "GITLAB_CLIENT_SECRET"
  | "GITLAB_HOST"
>;

export function resolveForgeKind(env: Pick<ForgeProviderEnv, "FORGE_PROVIDER">): ForgeKind {
  const raw = (env.FORGE_PROVIDER ?? "").trim().toLowerCase();
  if (raw === "gitlab") return "gitlab";
  return "github";
}

export function isForgeAuthProvider(provider: string | undefined): provider is ForgeKind {
  return provider === "github" || provider === "gitlab";
}

export function createForgeProvider(
  env: ForgeProviderEnv,
  overrides?: { readonly fetch?: typeof fetch; readonly kind?: ForgeKind },
): ForgeProvider {
  const kind = overrides?.kind ?? resolveForgeKind(env);
  if (kind === "gitlab") {
    return new GitLabForgeProvider({
      ...(env.GITLAB_CLIENT_ID ? { clientId: env.GITLAB_CLIENT_ID } : {}),
      ...(env.GITLAB_CLIENT_SECRET ? { clientSecret: env.GITLAB_CLIENT_SECRET } : {}),
      ...(env.GITLAB_HOST ? { host: env.GITLAB_HOST } : {}),
      ...(overrides?.fetch ? { fetch: overrides.fetch } : {}),
    });
  }
  return new GitHubForgeProvider({
    ...(env.GITHUB_CLIENT_ID ? { clientId: env.GITHUB_CLIENT_ID } : {}),
    ...(env.GITHUB_CLIENT_SECRET ? { clientSecret: env.GITHUB_CLIENT_SECRET } : {}),
    ...(env.GITHUB_HOST ? { host: env.GITHUB_HOST } : {}),
    ...(overrides?.fetch ? { fetch: overrides.fetch } : {}),
  });
}

export { GitHubForgeProvider, GITHUB_OAUTH_SCOPE } from "./github.ts";
export { GitLabForgeProvider, GITLAB_OAUTH_SCOPE } from "./gitlab.ts";
export {
  enterForgeOrg,
  resolveEffectiveForgeOrgs,
  resolveUserForgeAccess,
  syncOrgDirectoryFromForge,
  syncUserForgeOrgs,
  type SyncedForgeOrg,
} from "./sync.ts";
export type {
  ForgeAuthorizeParams,
  ForgeExchangeCodeParams,
  ForgeInfo,
  ForgeKind,
  ForgeOrg,
  ForgeOrgMember,
  ForgeProvider,
  ForgeRepo,
  ForgeTeam,
  ForgeTokenSet,
  ForgeUser,
} from "./types.ts";
