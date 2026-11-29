import {
  GitRefName,
  IssueListResult,
  PullRequestListResult,
  SourceControlDiscoveryResult,
  SourceControlProviderKind,
  VcsListRefsResult,
  type IssueListEntry,
  type IssueTrackerKind,
  type ProjectId,
  type PullRequestListEntry,
} from "@t3tools/contracts";

type GitRefNameValue = typeof GitRefName.Type;
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { StoredOrgProject } from "./t3-builders.ts";

const encodeDiscovery = Schema.encodeSync(Schema.toCodecJson(SourceControlDiscoveryResult));
const encodeVcsListRefs = Schema.encodeSync(Schema.toCodecJson(VcsListRefsResult));
const encodePrListResult = Schema.encodeSync(Schema.toCodecJson(PullRequestListResult));
const encodeIssueListResult = Schema.encodeSync(Schema.toCodecJson(IssueListResult));

const GITHUB_PROVIDER = SourceControlProviderKind.make("github");
const GITHUB_TRACKER = "github" as IssueTrackerKind;

function githubHeaders(token: string | null): Record<string, string> {
  return {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "dockyard7",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}

export function buildCloudSourceControlDiscovery(input: {
  readonly githubLogin: string | null;
  readonly hasToken: boolean;
}): unknown {
  const account = input.githubLogin?.trim() || "github";
  return encodeDiscovery({
    versionControlSystems: [
      {
        kind: "git",
        implemented: true,
        label: "Git",
        executable: "git",
        status: "available",
        version: Option.some("cloud-sandbox"),
        installHint: "Pre-installed in Dockyard 7 sandboxes.",
        detail: Option.none(),
      },
    ],
    sourceControlProviders: [
      {
        kind: GITHUB_PROVIDER,
        label: "GitHub",
        executable: "gh",
        status: "available",
        version: Option.some("dockyard7-api"),
        installHint: "Connected via your Dockyard 7 GitHub session.",
        detail: Option.none(),
        auth: {
          status: input.hasToken ? "authenticated" : "unauthenticated",
          account: input.hasToken ? Option.some(account) : Option.none(),
          host: Option.some("github.com"),
          detail: Option.none(),
          accounts: input.hasToken
            ? [
                {
                  host: "github.com",
                  account,
                  active: true,
                  authenticated: true,
                },
              ]
            : [],
        },
      },
    ],
  });
}

export async function fetchGitHubRepoRefs(input: {
  readonly token: string | null;
  readonly repoFullName: string;
  readonly defaultBranch: string;
  readonly query?: string;
}): Promise<unknown> {
  const defaultBranch = (input.defaultBranch || "main").trim();
  const refs: Array<{
    readonly name: GitRefNameValue;
    readonly isRemote?: boolean;
    readonly remoteName?: GitRefNameValue;
    readonly current: boolean;
    readonly isDefault: boolean;
    readonly worktreePath: string | null;
  }> = [];

  try {
    const res = await fetch(
      `https://api.github.com/repos/${input.repoFullName}/branches?per_page=100`,
      { headers: githubHeaders(input.token) },
    );
    if (res.ok) {
      const branches = (await res.json()) as Array<{ name?: string }>;
      const q = (input.query ?? "").trim().toLowerCase();
      for (const b of branches) {
        const name = b.name?.trim();
        if (!name) continue;
        if (q && !name.toLowerCase().includes(q)) continue;
        refs.push({
          name: GitRefName.make(name),
          current: name === defaultBranch,
          isDefault: name === defaultBranch,
          worktreePath: null,
        });
      }
    }
  } catch {
    // Fall back to default branch below
  }

  if (refs.length === 0) {
    refs.push({
      name: GitRefName.make(defaultBranch),
      current: true,
      isDefault: true,
      worktreePath: null,
    });
  }

  refs.sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || a.name.localeCompare(b.name));

  return encodeVcsListRefs({
    isAtRepositoryRoot: true,
    refs,
    isRepo: true,
    hasPrimaryRemote: true,
    nextCursor: null,
    totalCount: refs.length,
  });
}

interface GitHubPrApiItem {
  readonly number: number;
  readonly title: string;
  readonly html_url: string;
  readonly state: string;
  readonly draft?: boolean;
  readonly merged_at?: string | null;
  readonly closed_at?: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly comments?: number;
  readonly user?: {
    readonly login?: string;
    readonly avatar_url?: string | null;
    readonly type?: string;
  } | null;
  readonly labels?: ReadonlyArray<{
    readonly name?: string;
    readonly color?: string | null;
    readonly description?: string | null;
  }>;
  readonly head?: { readonly ref?: string; readonly sha?: string } | null;
  readonly base?: { readonly ref?: string } | null;
  readonly requested_reviewers?: ReadonlyArray<{ readonly login?: string }>;
}

export async function fetchGitHubPullRequestsForProjects(input: {
  readonly token: string | null;
  readonly viewerLogin: string | null;
  readonly projects: ReadonlyArray<StoredOrgProject>;
  readonly state?: string;
  readonly projectId?: string | null;
  readonly projectIds?: ReadonlyArray<string> | null;
  readonly query?: string | null;
}): Promise<unknown> {
  const filterSet = input.projectIds?.length
    ? new Set(input.projectIds)
    : input.projectId
      ? new Set([input.projectId])
      : null;

  const githubProjects = input.projects.filter(
    (p) => p.repoFullName && (!filterSet || filterSet.has(p.id)),
  );
  if (githubProjects.length === 0) {
    return encodePrListResult({
      viewers: input.viewerLogin ? { "github.com": input.viewerLogin } : {},
      providers: [],
      entries: [],
      errors: [],
      truncated: false,
      nextCursors: {},
    });
  }

  const reqState =
    input.state === "closed" || input.state === "merged"
      ? "closed"
      : input.state === "all"
        ? "all"
        : "open";
  const query = (input.query ?? "").trim().toLowerCase();
  const viewerLoginLower = input.viewerLogin?.trim().toLowerCase() || null;
  const entries: Array<PullRequestListEntry> = [];
  const errors: Array<{
    readonly projectId: ProjectId;
    readonly projectTitle: string;
    readonly message: string;
  }> = [];

  await Promise.all(
    githubProjects.slice(0, 10).map(async (project) => {
      const repo = project.repoFullName!;
      try {
        const res = await fetch(
          `https://api.github.com/repos/${repo}/pulls?state=${reqState}&sort=updated&direction=desc&per_page=30`,
          { headers: githubHeaders(input.token) },
        );
        if (!res.ok) {
          errors.push({
            projectId: project.id as ProjectId,
            projectTitle: project.title,
            message: `GitHub API returned HTTP ${res.status}`,
          });
          return;
        }
        const items = (await res.json()) as Array<GitHubPrApiItem>;
        for (const pr of items) {
          const derivedState = pr.merged_at ? "merged" : pr.state === "closed" ? "closed" : "open";
          if (input.state === "merged" && derivedState !== "merged") continue;
          if (input.state === "closed" && derivedState !== "closed") continue;
          if (
            query &&
            !pr.title.toLowerCase().includes(query) &&
            !String(pr.number).includes(query) &&
            !(pr.head?.ref ?? "").toLowerCase().includes(query)
          ) {
            continue;
          }
          const authorLogin = pr.user?.login?.trim();
          const viewerReviewRequested =
            viewerLoginLower !== null &&
            (pr.requested_reviewers ?? []).some(
              (reviewer) => reviewer.login?.trim().toLowerCase() === viewerLoginLower,
            );
          entries.push({
            projectId: project.id as ProjectId,
            projectTitle: project.title,
            provider: GITHUB_PROVIDER,
            host: "github.com",
            repository: repo,
            number: pr.number,
            title: pr.title.trim() || `#${pr.number}`,
            url: pr.html_url,
            author: authorLogin
              ? {
                  login: authorLogin,
                  name: null,
                  avatarUrl: pr.user?.avatar_url ?? null,
                  ...(pr.user?.type === "Bot" ? { isBot: true } : {}),
                }
              : null,
            state: derivedState,
            isDraft: Boolean(pr.draft),
            mergeability: "unknown",
            additions: 0,
            deletions: 0,
            headBranch: GitRefName.make(pr.head?.ref?.trim() || "HEAD"),
            baseBranch: GitRefName.make(pr.base?.ref?.trim() || project.defaultBranch || "main"),
            createdAt: pr.created_at,
            updatedAt: pr.updated_at,
            viewerReviewRequested,
            labels: (pr.labels ?? [])
              .filter((l) => Boolean(l.name?.trim()))
              .map((l) => ({
                name: l.name!.trim(),
                color: l.color ?? null,
                ...(l.description !== undefined ? { description: l.description } : {}),
              })),
          });
        }
      } catch (err) {
        errors.push({
          projectId: project.id as ProjectId,
          projectTitle: project.title,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }),
  );

  entries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

  return encodePrListResult({
    viewers: input.viewerLogin ? { "github.com": input.viewerLogin } : {},
    providers: [
      {
        host: "github.com",
        kind: GITHUB_PROVIDER,
        searchesOnHost: true,
        projectCount: githubProjects.length,
        projectIds: githubProjects.map((p) => p.id as ProjectId),
        configured: Boolean(input.token) || entries.length > 0,
        detail: Boolean(input.token) || entries.length > 0 ? null : "GitHub token unavailable",
      },
    ],
    entries,
    errors,
    truncated: false,
    nextCursors: {},
  });
}

interface GitHubIssueApiItem {
  readonly number: number;
  readonly title: string;
  readonly html_url: string;
  readonly state: string;
  readonly state_reason?: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly closed_at?: string | null;
  readonly comments?: number;
  readonly pull_request?: unknown;
  readonly user?: {
    readonly login?: string;
    readonly avatar_url?: string | null;
    readonly type?: string;
  } | null;
  readonly assignees?: ReadonlyArray<{
    readonly login?: string;
    readonly avatar_url?: string | null;
  }>;
  readonly labels?: ReadonlyArray<{
    readonly name?: string;
    readonly color?: string | null;
    readonly description?: string | null;
  }>;
}

export async function fetchGitHubIssuesForProjects(input: {
  readonly token: string | null;
  readonly viewerLogin: string | null;
  readonly projects: ReadonlyArray<StoredOrgProject>;
  readonly state?: string;
  readonly projectId?: string | null;
  readonly projectIds?: ReadonlyArray<string> | null;
  readonly query?: string | null;
}): Promise<unknown> {
  const filterSet = input.projectIds?.length
    ? new Set(input.projectIds)
    : input.projectId
      ? new Set([input.projectId])
      : null;

  const githubProjects = input.projects.filter(
    (p) => p.repoFullName && (!filterSet || filterSet.has(p.id)),
  );
  if (githubProjects.length === 0) {
    return encodeIssueListResult({
      viewers: input.viewerLogin ? { "github.com": input.viewerLogin } : {},
      trackers: [],
      entries: [],
      errors: [],
      nextCursors: {},
      scopes: [],
    });
  }

  const reqState = input.state === "closed" ? "closed" : input.state === "all" ? "all" : "open";
  const query = (input.query ?? "").trim().toLowerCase();
  const entries: Array<IssueListEntry> = [];
  const errors: Array<{
    readonly projectId: ProjectId;
    readonly projectTitle: string;
    readonly message: string;
  }> = [];

  await Promise.all(
    githubProjects.slice(0, 10).map(async (project) => {
      const repo = project.repoFullName!;
      try {
        const res = await fetch(
          `https://api.github.com/repos/${repo}/issues?state=${reqState}&sort=updated&direction=desc&per_page=30`,
          { headers: githubHeaders(input.token) },
        );
        if (!res.ok) {
          errors.push({
            projectId: project.id as ProjectId,
            projectTitle: project.title,
            message: `GitHub API returned HTTP ${res.status}`,
          });
          return;
        }
        const items = (await res.json()) as Array<GitHubIssueApiItem>;
        for (const issue of items) {
          if (issue.pull_request) continue;
          if (
            query &&
            !issue.title.toLowerCase().includes(query) &&
            !String(issue.number).includes(query)
          ) {
            continue;
          }
          const authorLogin = issue.user?.login?.trim();
          const closeReason = issue.state_reason?.trim();
          entries.push({
            projectId: project.id as ProjectId,
            projectTitle: project.title,
            tracker: GITHUB_TRACKER,
            host: "github.com",
            scope: repo,
            key: String(issue.number),
            displayKey: `#${issue.number}`,
            title: issue.title.trim() || `#${issue.number}`,
            url: issue.html_url,
            author: authorLogin
              ? {
                  login: authorLogin,
                  name: null,
                  avatarUrl: issue.user?.avatar_url ?? null,
                  ...(issue.user?.type === "Bot" ? { isBot: true } : {}),
                }
              : null,
            state: {
              category: issue.state === "closed" ? "closed" : "open",
              name: issue.state === "closed" ? "Closed" : "Open",
              ...(closeReason ? { closeReason } : {}),
            },
            createdAt: issue.created_at,
            updatedAt: issue.updated_at,
            closedAt: issue.closed_at ?? null,
            labels: (issue.labels ?? [])
              .filter((l) => Boolean(l.name?.trim()))
              .map((l) => ({
                name: l.name!.trim(),
                color: l.color ?? null,
                ...(l.description !== undefined ? { description: l.description } : {}),
              })),
            assignees: (issue.assignees ?? [])
              .filter((a) => Boolean(a.login?.trim()))
              .map((a) => ({
                login: a.login!.trim(),
                name: null,
                avatarUrl: a.avatar_url ?? null,
              })),
            commentCount: Math.max(0, Math.trunc(issue.comments ?? 0)),
          });
        }
      } catch (err) {
        errors.push({
          projectId: project.id as ProjectId,
          projectTitle: project.title,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }),
  );

  entries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

  return encodeIssueListResult({
    viewers: input.viewerLogin ? { "github.com": input.viewerLogin } : {},
    trackers: [
      {
        tracker: GITHUB_TRACKER,
        host: "github.com",
        projectCount: githubProjects.length,
        capabilities: {
          create: true,
          edit: true,
          comment: true,
          labels: true,
          assignees: true,
          reactions: true,
          templates: false,
          linkedPullRequests: false,
          events: false,
          search: true,
        },
        configured: Boolean(input.token) || entries.length > 0,
        detail: Boolean(input.token) || entries.length > 0 ? null : "GitHub token unavailable",
      },
    ],
    entries,
    errors,
    nextCursors: {},
    scopes: githubProjects.map((p) => ({
      projectId: p.id as ProjectId,
      tracker: GITHUB_TRACKER,
      host: "github.com",
      scope: p.repoFullName!,
    })),
  });
}
