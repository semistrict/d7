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
import { userProfileStub, type AppEnv } from "../env.ts";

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
  /** The commit that the root machine's checkout was last brought to. Null while that is not known. */
  readonly head: string | null;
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
    readonly head?: string;
  },
): CloudProjectRepoRow {
  const now = Date.now();
  sql.exec(
    `INSERT OR REPLACE INTO d7_cloud_do_project_repos
     (project_id, workspace_root, repo_root, canonical_key, provider, owner, name, remote_url, web_url, default_branch, created_at, head)
     VALUES (?, ?, ?, ?, 'github', ?, ?, ?, ?, ?, ?, ?)`,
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
    input.head ?? null,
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
    head: input.head ?? null,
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

export function deleteCloudProjectRepo(sql: DoSqlStorage, projectId: string): void {
  sql.exec("DELETE FROM d7_cloud_do_project_repos WHERE project_id = ?", projectId);
}

export function setCloudProjectHead(
  sql: DoSqlStorage,
  projectId: string,
  head: string | null,
): void {
  sql.exec("UPDATE d7_cloud_do_project_repos SET head = ? WHERE project_id = ?", head, projectId);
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

const CLONE_TIMEOUT_MS = 10 * 60_000;

/** The owner's GitHub token for git in the guest, for repositories that are projects of this machine. */
export async function readProjectGitHubToken(
  env: AppEnv,
  ownerUserId: string,
  sql: DoSqlStorage,
  repository: string,
): Promise<string | null> {
  const isProject =
    sql
      .exec(
        `SELECT 1 FROM d7_cloud_do_project_repos repo
         JOIN projection_projects project ON project.project_id = repo.project_id
         WHERE repo.canonical_key = ? AND project.deleted_at IS NULL LIMIT 1`,
        `github.com/${repository.toLowerCase()}`,
      )
      .toArray().length > 0;
  return isProject ? (await readOwnerGitHubToken(env, ownerUserId)).token : null;
}

const REFUSE_DESTINATION = `{ echo "$1 already has files in it. Choose a different folder." >&2; exit 1; }`;
// A thread makes its project's folder when it starts, so folders alone do not count as files.
const PREPARE_CLONE = `set -e
[ -z "$(find "$1" ! -type d -print -quit 2>/dev/null)" ] || ${REFUSE_DESTINATION}
rm -rf -- "$2"
mkdir -p -- "$(dirname -- "$1")"`;
const FINISH_CLONE = `set -e
if [ -d "$1" ]; then find "$1" -depth -type d -empty -delete; fi
[ ! -e "$1" ] || ${REFUSE_DESTINATION}
mv -- "$2" "$1"
git -C "$1" rev-parse HEAD`;

/**
 * Clones the newest commit of a GitHub repository in the guest, from where git can fetch the others.
 * The destination stays as it is until the clone is complete, and has to be empty.
 * Returns that commit.
 */
export async function cloneGitHubRepoIntoVm(input: {
  readonly vm: DoAgentToolExec;
  readonly env: AppEnv;
  readonly ownerUserId: string;
  readonly spec: ParsedGitHubRepoSpec;
  readonly destinationPath: string;
  readonly ref: string | null;
  readonly signal?: AbortSignal;
}): Promise<string> {
  const { vm, destinationPath } = input;
  const nameAt = destinationPath.lastIndexOf("/") + 1;
  const unfinishedPath = `${destinationPath.slice(0, nameAt)}.${destinationPath.slice(nameAt)}.cloning`;
  const run = async (cmd: string, args: string[], opts: Parameters<DoAgentToolExec["exec"]>[2]) => {
    const result = await vm.exec(cmd, args, {
      ...opts,
      ...(input.signal ? { signal: input.signal } : {}),
    });
    if (result.exitCode !== 0) {
      throw new Error(
        (result.stderr || result.stdout).trim() || `${cmd} failed (exit ${result.exitCode}).`,
      );
    }
    return result.stdout.trim();
  };
  const runScript = (script: string) =>
    run("/bin/bash", ["-c", script, "clone", destinationPath, unfinishedPath], {
      timeout: CLONE_TIMEOUT_MS,
    });

  await runScript(PREPARE_CLONE);
  try {
    await run(
      "git",
      [
        "clone",
        "--depth=1",
        ...(input.ref ? [`--branch=${input.ref}`] : []),
        "--",
        input.spec.httpsUrl,
        unfinishedPath,
      ],
      {
        timeout: CLONE_TIMEOUT_MS,
        githubToken: async (repository) =>
          repository.toLowerCase() === input.spec.nameWithOwner.toLowerCase()
            ? (await readOwnerGitHubToken(input.env, input.ownerUserId)).token
            : null,
      },
    );
    return await runScript(FINISH_CLONE);
  } catch (error) {
    await vm
      .exec("rm", ["-rf", "--", unfinishedPath], { timeout: CLONE_TIMEOUT_MS })
      .catch(() => {});
    throw error;
  }
}

interface ProjectCheckout {
  readonly vm: DoAgentToolExec;
  readonly env: AppEnv;
  readonly ownerUserId: string;
  readonly repo: CloudProjectRepoRow;
}

const defaultBranchOf = (repo: CloudProjectRepoRow) => repo.default_branch?.trim() || "main";

/** The newest commit of the default branch on GitHub, far sooner than git tells. Null if unknown. */
async function readGitHubHead({ env, ownerUserId, repo }: ProjectCheckout): Promise<string | null> {
  const branch = encodeURIComponent(defaultBranchOf(repo));
  try {
    const { token } = await readOwnerGitHubToken(env, ownerUserId);
    const response = await fetch(
      `https://api.github.com/repos/${repo.owner}/${repo.name}/commits/${branch}`,
      {
        headers: {
          Accept: "application/vnd.github.sha",
          "User-Agent": "Dockyard7-Cloud",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        signal: AbortSignal.timeout(5_000),
      },
    );
    const head = response.ok ? (await response.text()).trim() : "";
    return /^[0-9a-f]{40,64}$/.test(head) ? head : null;
  } catch {
    return null;
  }
}

/** Clones the project's default branch to `destinationPath`. Returns its commit. */
function cloneProject(checkout: ProjectCheckout, destinationPath: string): Promise<string> {
  const { vm, env, ownerUserId, repo } = checkout;
  return cloneGitHubRepoIntoVm({
    vm,
    env,
    ownerUserId,
    spec: parseGitHubRepoSpec(repo.remote_url)!,
    destinationPath,
    ref: repo.default_branch,
  });
}

// Agents may work in the checkout meanwhile. What was cut off in the middle has left its locks.
const UPDATE_ROOT_CHECKOUT = `set -e
cd -- "$1"
find .git -name '*.lock' -type f -mmin +60 -delete
refuse() { echo "The checkout has work in it that is not on GitHub: $PWD" >&2; exit 1; }
at() { echo "$(git symbolic-ref HEAD) $(git rev-parse HEAD)"; }
changes=$(git status --porcelain --untracked-files=normal)
commits=$(git rev-list --max-count=1 HEAD --not --remotes)
before=$(at)
[ -z "$changes$commits" ] && [ "\${before% *}" = "refs/heads/$2" ] || refuse
git fetch --quiet origin "$2"
[ "$(at)" = "$before" ] || refuse
git reset --quiet --keep "refs/remotes/origin/$2"
git rev-parse HEAD`;

/** Brings the root machine's checkout to the newest commit on GitHub, unless it has work in it. */
export async function updateRootCheckout(
  checkout: ProjectCheckout & { readonly sql: DoSqlStorage },
): Promise<void> {
  const { vm, repo, sql } = checkout;
  const latest = await readGitHubHead(checkout);
  if (!latest || latest === repo.head) return;
  setCloudProjectHead(sql, repo.project_id, null);
  const found = await vm.exec("test", ["-d", `${repo.repo_root}/.git`]);
  if (found.exitCode !== 0) {
    setCloudProjectHead(sql, repo.project_id, await cloneProject(checkout, repo.repo_root));
    return;
  }
  const updated = await vm.exec(
    "/bin/bash",
    ["-c", UPDATE_ROOT_CHECKOUT, "update", repo.repo_root, defaultBranchOf(repo)],
    { timeout: CLONE_TIMEOUT_MS },
  );
  if (updated.exitCode !== 0) throw new Error(updated.stderr.trim());
  setCloudProjectHead(sql, repo.project_id, updated.stdout.trim());
}

// Prints something if the checkout $1 has what no remote has. Git's settings can hide files from it.
const FIND_WORK = `find_work() (
  set -e
  cd -- "$1"
  git status --porcelain --untracked-files=normal $2
  git rev-list --max-count=1 HEAD --branches --not --remotes
  git for-each-ref refs/stash
)`;

const REMOVE_ROOT_CHECKOUT = `set -e
${FIND_WORK}
work=$(find_work "$1" --ignored)
[ -n "$work" ] || rm -rf -- "$1"`;

/** Removes the root machine's checkout, unless anything in it is not on GitHub. */
export async function removeRootCheckout(
  vm: DoAgentToolExec,
  repo: CloudProjectRepoRow,
): Promise<void> {
  await vm.exec("/bin/bash", ["-c", REMOVE_ROOT_CHECKOUT, "remove", repo.repo_root], {
    timeout: CLONE_TIMEOUT_MS,
  });
}

const WORK_IN_WORKTREES = `set -e
${FIND_WORK}
for checkout in "$1"/*/*/; do find_work "$checkout"; done`;

/** Whether the guest has work in a worktree below `path` that is not on GitHub. So if git can't tell. */
export async function hasWorkInWorktrees(vm: DoAgentToolExec, path: string): Promise<boolean> {
  const { exitCode, stdout } = await vm.exec("/bin/bash", ["-c", WORK_IN_WORKTREES, "work", path], {
    timeout: CLONE_TIMEOUT_MS,
  });
  return exitCode !== 0 || stdout !== "";
}

const WARM_CHECKOUT = `set -e
cd -- "$1"
changes=$(git --no-optional-locks status --porcelain --untracked-files=normal)
git ls-tree -r HEAD >/dev/null
locks=$(find .git -name '*.lock' -type f)
[ -n "$changes$locks" ] || [ "$(git symbolic-ref HEAD)" != "refs/heads/$2" ] || git rev-parse HEAD`;

/**
 * Has a new fork get what git reads for a status (each file's metadata) and for a fetch (each
 * directory of the commit), so that a thread doesn't wait for that. Changes nothing, for the thread
 * may come meanwhile. Returns the commit of the default branch that is checked out, if that is all.
 */
export async function warmCheckout(
  vm: DoAgentToolExec,
  repo: CloudProjectRepoRow,
): Promise<string | null> {
  const { stdout } = await vm.exec(
    "/bin/bash",
    ["-c", WARM_CHECKOUT, "warm", repo.repo_root, defaultBranchOf(repo)],
    { timeout: CLONE_TIMEOUT_MS },
  );
  return stdout.trim() || null;
}

// Another project may have been in the same folder when the disk was forked.
const NO_CHECKOUT = 3;
const MOVE_TO_WORKTREE = `set -e
[ ! -e "$2" ] || exit 0
[ -d "$1/.git" ] && [ "$(git -C "$1" config remote.origin.url)" = "$3" ] || exit ${NO_CHECKOUT}
mkdir -p -- "$(dirname -- "$2")"
mv -- "$1" "$2"`;

// Nothing in a new fork's checkout is the thread's work. Large repositories take a minute each for
// `git checkout`, which looks at every file, and for a fetch with a depth, which reads all of git's
// objects. So not if $4, the branch that is there as GitHub has it, will do, or to get what is new.
const CHECK_OUT_BRANCH = `set -e
cd -- "$1"
find .git -name '*.lock' -type f -delete
from=$3
[ "$3" = "$2" ] || git ls-remote --exit-code origin "refs/heads/$3" >/dev/null || { [ $? = 2 ]; from=$2; }
if [ "$from" = "$4" ]; then
  git update-ref "refs/heads/$3" HEAD
  git symbolic-ref HEAD "refs/heads/$3"
  exit
fi
git remote set-branches --add origin "$from"
depth=--depth=1
! git rev-parse --quiet --verify "refs/remotes/origin/$from" >/dev/null || depth=
git fetch --quiet $depth origin "$from"
track=--track
[ "$from" = "$3" ] || track=--no-track
git checkout --quiet --force $track -B "$3" "refs/remotes/origin/$from"
git clean -fdq`;

/**
 * Moves the project's checkout, in a fork of the root machine, to `worktreePath`, and brings it to
 * the newest commit of the thread's branch. A branch that GitHub does not have starts at `baseRef`.
 * `head` is the commit of the checkout, if that is known to be all there is. True if it is not the
 * newest one of the default branch.
 */
export async function createWorktree(
  checkout: ProjectCheckout & {
    readonly worktreePath: string;
    readonly branch: string | null;
    readonly baseRef: string | null;
    readonly head: string | null;
  },
): Promise<boolean> {
  const { vm, repo, worktreePath, head } = checkout;
  const defaultBranch = defaultBranchOf(repo);
  const baseRef = checkout.baseRef ?? defaultBranch;
  const branch = checkout.branch ?? baseRef;
  const succeed = (result: Awaited<ReturnType<DoAgentToolExec["exec"]>>) => {
    if (result.exitCode === 0) return;
    throw new Error(
      `${repo.owner}/${repo.name} could not be checked out: ${result.stderr.trim() || `exit ${result.exitCode}`}`,
    );
  };
  const [latest, moved] = await Promise.all([
    readGitHubHead(checkout),
    vm.exec("/bin/bash", [
      "-c",
      MOVE_TO_WORKTREE,
      "move",
      repo.repo_root,
      worktreePath,
      repo.remote_url,
    ]),
  ]);
  const isMissing = moved.exitCode === NO_CHECKOUT;
  if (isMissing) await cloneProject(checkout, worktreePath);
  else succeed(moved);
  const isOld = !isMissing && (head === null || head !== latest);
  const checkedOut = isOld ? "" : defaultBranch;
  if (branch !== checkedOut) {
    succeed(
      await vm.exec(
        "/bin/bash",
        ["-c", CHECK_OUT_BRANCH, "checkout", worktreePath, baseRef, branch, checkedOut],
        { timeout: CLONE_TIMEOUT_MS },
      ),
    );
  }
  return isMissing || isOld;
}
