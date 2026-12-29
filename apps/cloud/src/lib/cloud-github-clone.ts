import { GitRefName, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import type {
  SourceControlDiscoveryResult,
  SourceControlRepositoryInfo,
} from "@t3tools/contracts/sourceControl";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { withoutRemoteUrlCredentials } from "@t3tools/shared/cloneUrl";
import type { DoSqlStorage } from "@t3tools/shared/doSqliteClient";
import * as Option from "effect/Option";

import type { DoAgentToolExec } from "../../../server/src/cloudflare/doAgentLoop.ts";
import { userProfileStub, type AppEnv, type LinuxVmDoStub } from "../env.ts";

export const CLOUD_WORKSPACE_BASE_DIR = "/home/agent/workspace";

export interface ParsedGitHubRepoSpec {
  readonly owner: string;
  readonly name: string;
  readonly nameWithOwner: string;
  readonly canonicalKey: string;
  readonly httpsUrl: string;
  readonly sshUrl: string;
  readonly webUrl: string;
}

export interface CloudProjectRepoRow {
  readonly project_id: string;
  readonly workspace_root: string;
  readonly repo_root: string;
  readonly canonical_key: string;
  readonly provider: string;
  readonly owner: string;
  readonly name: string;
  readonly remote_url: string;
  readonly web_url: string;
  readonly default_branch: string | null;
  readonly created_at: number;
}

export interface CloudGitHubRepositoryLookupResult {
  readonly repository: SourceControlRepositoryInfo;
  readonly spec: ParsedGitHubRepoSpec;
  readonly defaultBranch: string | null;
  readonly isPrivate: boolean;
}

const GITHUB_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;

function buildGitHubSpec(owner: string, rawName: string): ParsedGitHubRepoSpec | null {
  const cleanOwner = owner.trim();
  const cleanName = rawName.trim().replace(/\.git$/i, "");
  if (
    !cleanOwner ||
    !cleanName ||
    cleanOwner === "." ||
    cleanOwner === ".." ||
    cleanName === "." ||
    cleanName === ".." ||
    !GITHUB_SEGMENT_RE.test(cleanOwner) ||
    !GITHUB_SEGMENT_RE.test(cleanName)
  ) {
    return null;
  }
  const nameWithOwner = `${cleanOwner}/${cleanName}`;
  return {
    owner: cleanOwner,
    name: cleanName,
    nameWithOwner,
    canonicalKey: `github.com/${cleanOwner.toLowerCase()}/${cleanName.toLowerCase()}`,
    httpsUrl: `https://github.com/${nameWithOwner}.git`,
    sshUrl: `git@github.com:${nameWithOwner}.git`,
    webUrl: `https://github.com/${nameWithOwner}`,
  };
}

/**
 * Parses a GitHub `owner/repo`, HTTPS URL, or SSH URL into a credential-free GitHub HTTPS spec.
 */
export function parseGitHubRepoSpec(raw: string | null | undefined): ParsedGitHubRepoSpec | null {
  const input = withoutRemoteUrlCredentials((raw ?? "").trim());
  if (!input) return null;

  const scpMatch = /^(?:[^@\s]+@)?github\.com:([^/\s]+)\/([^/\s]+?)(?:\/)?$/i.exec(input);
  if (scpMatch?.[1] && scpMatch[2]) {
    return buildGitHubSpec(scpMatch[1], scpMatch[2]);
  }

  if (/^https?:\/\//i.test(input) || /^ssh:\/\//i.test(input)) {
    try {
      const parsed = new URL(input);
      if (parsed.hostname.toLowerCase() !== "github.com") return null;
      const parts = parsed.pathname.split("/").filter(Boolean);
      if (parts.length < 2) return null;
      return buildGitHubSpec(parts[0]!, parts[1]!);
    } catch {
      return null;
    }
  }

  const slug = input.replace(/^github\.com\//i, "").replace(/^\/+|\/+$/g, "");
  const parts = slug.split("/").filter(Boolean);
  if (parts.length === 2) {
    return buildGitHubSpec(parts[0]!, parts[1]!);
  }
  return null;
}

/**
 * Normalizes a requested cloud clone path under `/home/agent/workspace` without allowing traversal.
 */
export function normalizeCloudCloneDestinationPath(
  rawDestinationPath: string | null | undefined,
  fallbackRepoName: string,
): string {
  const safeRepo = fallbackRepoName.replace(/[^A-Za-z0-9._-]/g, "-") || "repo";
  const trimmed = (rawDestinationPath ?? "").trim().replaceAll("\\", "/");
  if (!trimmed || trimmed === "~" || trimmed === "~/" || trimmed === CLOUD_WORKSPACE_BASE_DIR) {
    return `${CLOUD_WORKSPACE_BASE_DIR}/${safeRepo}`;
  }
  let candidate = trimmed;
  if (candidate.startsWith("~/")) {
    candidate = `${CLOUD_WORKSPACE_BASE_DIR}/${candidate.slice(2)}`;
  } else if (!candidate.startsWith("/")) {
    candidate = `${CLOUD_WORKSPACE_BASE_DIR}/${candidate}`;
  }
  const normalizedSegments: Array<string> = [];
  for (const segment of candidate.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      throw new Error("Destination path cannot contain parent directory traversal ('..').");
    }
    normalizedSegments.push(segment);
  }
  const normalized = `/${normalizedSegments.join("/")}`;
  if (
    normalized !== CLOUD_WORKSPACE_BASE_DIR &&
    !normalized.startsWith(`${CLOUD_WORKSPACE_BASE_DIR}/`)
  ) {
    throw new Error(`Destination path must be inside ${CLOUD_WORKSPACE_BASE_DIR}.`);
  }
  return normalized === CLOUD_WORKSPACE_BASE_DIR
    ? `${CLOUD_WORKSPACE_BASE_DIR}/${safeRepo}`
    : normalized;
}

export function buildCloudRepositoryIdentity(row: CloudProjectRepoRow): RepositoryIdentity {
  const remoteUrl = TrimmedNonEmptyString.make(withoutRemoteUrlCredentials(row.remote_url));
  const canonicalKey = TrimmedNonEmptyString.make(row.canonical_key);
  const displayName = TrimmedNonEmptyString.make(`${row.owner}/${row.name}`);
  return {
    canonicalKey,
    locator: {
      source: "git-remote",
      remoteName: GitRefName.make("origin"),
      remoteUrl,
    },
    webUrl: TrimmedNonEmptyString.make(row.web_url),
    rootPath: TrimmedNonEmptyString.make(row.repo_root || row.workspace_root),
    displayName,
    provider: SourceControlProviderKind.make(row.provider),
    owner: TrimmedNonEmptyString.make(row.owner),
    name: TrimmedNonEmptyString.make(row.name),
    origin: {
      canonicalKey,
      remoteUrl,
      displayName,
    },
  };
}

export function upsertCloudProjectRepo(
  sql: DoSqlStorage,
  input: {
    readonly projectId: string;
    readonly workspaceRoot: string;
    readonly repoRoot: string;
    readonly spec: ParsedGitHubRepoSpec;
    readonly defaultBranch: string | null;
  },
): CloudProjectRepoRow {
  const now = Date.now();
  sql.exec(
    `INSERT OR REPLACE INTO d7_cloud_do_project_repos
     (project_id, workspace_root, repo_root, canonical_key, provider, owner, name, remote_url, web_url, default_branch, created_at)
     VALUES (?, ?, ?, ?, 'github', ?, ?, ?, ?, ?, ?)`,
    input.projectId,
    input.workspaceRoot,
    input.repoRoot,
    input.spec.canonicalKey,
    input.spec.owner,
    input.spec.name,
    input.spec.httpsUrl,
    input.spec.webUrl,
    input.defaultBranch,
    now,
  );
  return {
    project_id: input.projectId,
    workspace_root: input.workspaceRoot,
    repo_root: input.repoRoot,
    canonical_key: input.spec.canonicalKey,
    provider: "github",
    owner: input.spec.owner,
    name: input.spec.name,
    remote_url: input.spec.httpsUrl,
    web_url: input.spec.webUrl,
    default_branch: input.defaultBranch,
    created_at: now,
  };
}

export function readCloudProjectRepoByProjectId(
  sql: DoSqlStorage,
  projectId: string,
): CloudProjectRepoRow | null {
  const row = sql
    .exec("SELECT * FROM d7_cloud_do_project_repos WHERE project_id = ? LIMIT 1", projectId)
    .toArray()[0] as CloudProjectRepoRow | undefined;
  return row ?? null;
}

export function readCloudProjectRepoByWorkspaceRoot(
  sql: DoSqlStorage,
  workspaceRoot: string,
): CloudProjectRepoRow | null {
  const row = sql
    .exec("SELECT * FROM d7_cloud_do_project_repos WHERE workspace_root = ? LIMIT 1", workspaceRoot)
    .toArray()[0] as CloudProjectRepoRow | undefined;
  return row ?? null;
}

export function listCloudProjectRepos(sql: DoSqlStorage): ReadonlyArray<CloudProjectRepoRow> {
  return sql
    .exec("SELECT * FROM d7_cloud_do_project_repos ORDER BY created_at DESC")
    .toArray() as unknown as Array<CloudProjectRepoRow>;
}

async function readOwnerGitHubToken(
  env: AppEnv,
  ownerUserId: string,
): Promise<{ readonly token: string | null; readonly login: string | null }> {
  if (!env.USER_PROFILE_DO) return { token: null, login: null };
  const profile = userProfileStub(env, ownerUserId);
  const [fresh, userProfile] = await Promise.all([
    typeof profile.getFreshForgeToken === "function"
      ? Promise.resolve(profile.getFreshForgeToken()).catch(() => null)
      : Promise.resolve(null),
    typeof profile.getProfile === "function"
      ? Promise.resolve(profile.getProfile()).catch(() => null)
      : Promise.resolve(null),
  ]);
  return {
    token: fresh?.accessToken ?? null,
    login: userProfile?.login ?? null,
  };
}

export async function discoverCloudSourceControl(
  env: AppEnv,
  ownerUserId: string,
): Promise<SourceControlDiscoveryResult> {
  const { token, login } = await readOwnerGitHubToken(env, ownerUserId);
  const authenticated = Boolean(token);
  const accountLabel = login?.trim() || null;
  return {
    versionControlSystems: [
      {
        kind: "git",
        implemented: true,
        label: TrimmedNonEmptyString.make("Git"),
        status: "available",
        version: Option.some(TrimmedNonEmptyString.make("cloud-https")),
        installHint: TrimmedNonEmptyString.make("Built into Dockyard Cloud"),
        detail: Option.none(),
      },
    ],
    sourceControlProviders: [
      {
        kind: SourceControlProviderKind.make("github"),
        label: TrimmedNonEmptyString.make("GitHub"),
        status: "available",
        version: Option.some(TrimmedNonEmptyString.make("oauth-https")),
        installHint: TrimmedNonEmptyString.make("Sign in to Dockyard 7 with GitHub"),
        detail: Option.none(),
        auth: authenticated
          ? {
              status: "authenticated",
              account: accountLabel
                ? Option.some(TrimmedNonEmptyString.make(accountLabel))
                : Option.none(),
              host: Option.some(TrimmedNonEmptyString.make("github.com")),
              detail: Option.none(),
              ...(accountLabel
                ? {
                    accounts: [
                      {
                        host: TrimmedNonEmptyString.make("github.com"),
                        account: TrimmedNonEmptyString.make(accountLabel),
                        active: true,
                        authenticated: true,
                      },
                    ],
                  }
                : {}),
            }
          : {
              status: "unauthenticated",
              account: Option.none(),
              host: Option.some(TrimmedNonEmptyString.make("github.com")),
              detail: Option.some(
                TrimmedNonEmptyString.make("Sign in with GitHub to clone private repositories."),
              ),
            },
      },
    ],
  };
}

export async function lookupCloudGitHubRepository(
  env: AppEnv,
  ownerUserId: string,
  input: { readonly repository?: string | undefined; readonly remoteUrl?: string | undefined },
): Promise<CloudGitHubRepositoryLookupResult> {
  const parsed = parseGitHubRepoSpec(input.repository ?? input.remoteUrl);
  if (!parsed) {
    throw new Error(
      "Dockyard Cloud currently supports cloning GitHub repositories over HTTPS (owner/repo or https://github.com/owner/repo).",
    );
  }

  const { token } = await readOwnerGitHubToken(env, ownerUserId);
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": "Dockyard7-Cloud",
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  const response = await fetch(`https://api.github.com/repos/${parsed.owner}/${parsed.name}`, {
    headers,
  });
  if (response.status === 403) {
    const remaining = response.headers.get("x-ratelimit-remaining");
    const bodyText = await response.text().catch(() => "");
    if (remaining === "0" || /rate limit/i.test(bodyText)) {
      throw new Error(
        token
          ? "GitHub API rate limit exceeded. Try again shortly."
          : "GitHub API rate limit exceeded. Sign in with GitHub or try again shortly.",
      );
    }
    throw new Error(
      token
        ? `GitHub repository ${parsed.nameWithOwner} was not found or your GitHub account cannot access it.`
        : `GitHub repository ${parsed.nameWithOwner} was not found or requires GitHub sign-in.`,
    );
  }
  if (response.status === 404) {
    throw new Error(
      token
        ? `GitHub repository ${parsed.nameWithOwner} was not found or your GitHub account cannot access it.`
        : `GitHub repository ${parsed.nameWithOwner} was not found or requires GitHub sign-in.`,
    );
  }
  if (!response.ok) {
    throw new Error(`GitHub repository lookup failed (${response.status}).`);
  }

  const data = (await response.json()) as {
    readonly full_name?: string;
    readonly default_branch?: string;
    readonly html_url?: string;
    readonly private?: boolean;
  };
  const resolved = parseGitHubRepoSpec(data.full_name ?? parsed.nameWithOwner) ?? parsed;
  const repository: SourceControlRepositoryInfo = {
    provider: SourceControlProviderKind.make("github"),
    nameWithOwner: TrimmedNonEmptyString.make(resolved.nameWithOwner),
    url: TrimmedNonEmptyString.make(resolved.httpsUrl),
    sshUrl: TrimmedNonEmptyString.make(resolved.sshUrl),
  };
  return {
    repository,
    spec: resolved,
    defaultBranch:
      typeof data.default_branch === "string" && data.default_branch.trim().length > 0
        ? data.default_branch.trim()
        : null,
    isPrivate: data.private === true,
  };
}

export async function listCloudGitHubBranches(
  env: AppEnv,
  ownerUserId: string,
  repo: CloudProjectRepoRow,
): Promise<{
  readonly branches: ReadonlyArray<{
    readonly name: string;
    readonly current: boolean;
    readonly isDefault: boolean;
    readonly worktreePath: null;
  }>;
  readonly isRepo: boolean;
  readonly hasOriginRemote: boolean;
}> {
  const { token } = await readOwnerGitHubToken(env, ownerUserId);
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": "Dockyard7-Cloud",
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  try {
    const response = await fetch(
      `https://api.github.com/repos/${repo.owner}/${repo.name}/branches?per_page=100`,
      { headers },
    );
    if (!response.ok) {
      return {
        branches: repo.default_branch
          ? [
              {
                name: repo.default_branch,
                current: true,
                isDefault: true,
                worktreePath: null,
              },
            ]
          : [],
        isRepo: true,
        hasOriginRemote: true,
      };
    }
    const items = (await response.json()) as ReadonlyArray<{ readonly name?: string }>;
    const names = items
      .map((item) => item.name?.trim())
      .filter((name): name is string => Boolean(name));
    const defaultBranch = repo.default_branch ?? names[0] ?? null;
    if (defaultBranch && !names.includes(defaultBranch)) {
      names.unshift(defaultBranch);
    }
    return {
      branches: names.map((name) => ({
        name,
        current: name === defaultBranch,
        isDefault: name === defaultBranch,
        worktreePath: null,
      })),
      isRepo: true,
      hasOriginRemote: true,
    };
  } catch {
    return {
      branches: repo.default_branch
        ? [
            {
              name: repo.default_branch,
              current: true,
              isDefault: true,
              worktreePath: null,
            },
          ]
        : [],
      isRepo: true,
      hasOriginRemote: true,
    };
  }
}

function redactSecret(text: string, token: string | null): string {
  let out = withoutRemoteUrlCredentials(text);
  if (token) {
    out = out.replaceAll(token, "[redacted]");
    const basic = btoa(`x-access-token:${token}`);
    out = out.replaceAll(basic, "[redacted]");
  }
  return out;
}

function resolveGitHubApiBaseUrl(env: AppEnv): string {
  const host = env.GITHUB_HOST?.trim().replace(/\/+$/, "");
  if (!host || host === "https://github.com" || host === "github.com") {
    return "https://api.github.com";
  }
  const normalized = host.startsWith("http") ? host : `https://${host}`;
  return `${normalized}/api/v3`;
}

/**
 * Materializes or clones a GitHub repository over HTTPS inside the Linux 7.4 guest without
 * persisting tokens into `.git/config`, process argv, or returned error messages.
 */
export async function cloneGitHubRepoIntoVm(input: {
  readonly vm: DoAgentToolExec;
  readonly linuxVmStub?: LinuxVmDoStub | null;
  readonly env: AppEnv;
  readonly ownerUserId: string;
  readonly httpsUrl: string;
  readonly destinationPath: string;
  readonly spec?: ParsedGitHubRepoSpec;
  readonly ref?: string | null;
}): Promise<{ readonly detail?: string }> {
  const { token } = await readOwnerGitHubToken(input.env, input.ownerUserId);

  if (input.linuxVmStub && typeof input.linuxVmStub.materializeGitHubRepo === "function") {
    const spec = input.spec ?? parseGitHubRepoSpec(input.httpsUrl);
    if (!spec) {
      throw new Error("Invalid GitHub repository URL.");
    }
    try {
      const result = await input.linuxVmStub.materializeGitHubRepo({
        owner: spec.owner,
        repo: spec.name,
        ...(input.ref ? { ref: input.ref } : {}),
        destinationPath: input.destinationPath,
        token,
        apiBaseUrl: resolveGitHubApiBaseUrl(input.env),
      });
      return result.detail ? { detail: result.detail } : {};
    } catch (err) {
      const detail = redactSecret(err instanceof Error ? err.message : String(err), token);
      // oxlint-disable-next-line eslint/preserve-caught-error -- drop raw error so GitHub tokens cannot leak in cause
      throw new Error(detail || "Failed to materialize GitHub repository in Linux workspace.");
    }
  }

  const authEnv: Record<string, string> = {
    GIT_TERMINAL_PROMPT: "0",
  };
  if (token) {
    const basic = btoa(`x-access-token:${token}`);
    authEnv.GIT_CONFIG_COUNT = "1";
    authEnv.GIT_CONFIG_KEY_0 = "http.https://github.com/.extraheader";
    authEnv.GIT_CONFIG_VALUE_0 = `AUTHORIZATION: basic ${basic}`;
  }

  const parentDir = input.destinationPath.slice(0, input.destinationPath.lastIndexOf("/")) || "/";
  await input.vm.exec("mkdir", ["-p", parentDir], { timeout: 10_000 });
  const result = await input.vm.exec(
    "git",
    ["clone", "--", input.httpsUrl, input.destinationPath],
    {
      cwd: parentDir,
      env: authEnv,
      timeout: 120_000,
    },
  );
  if ((result.exitCode ?? 1) !== 0) {
    const detail = redactSecret((result.stderr || result.stdout || "").trim(), token);
    throw new Error(detail || `git clone failed with exit code ${result.exitCode ?? 1}`);
  }
  return {};
}
