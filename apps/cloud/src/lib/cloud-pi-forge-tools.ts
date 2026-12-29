import { defineExtension, defineTool, section, type Extension } from "@earendil-works/pi-durable";
import { arr, bool, int, lit, obj, opt, str, union } from "@earendil-works/pi-schema";
import { userProfileStub, type AppEnv } from "../env.ts";

export interface CloudPiForgeHost {
  readonly env: AppEnv;
  readonly getOwner: () => string | null;
  readonly fetch?: typeof globalThis.fetch;
  readonly canMutate?: (conversationId?: string) => boolean;
  readonly onToolStart?: (call: {
    readonly conversationId?: string;
    readonly name: string;
    readonly input: string;
  }) => void;
  readonly onToolEnd?: (call: {
    readonly conversationId?: string;
    readonly name: string;
    readonly input: string;
    readonly output: string;
    readonly isError?: boolean;
  }) => void;
}

interface ParsedRepo {
  readonly owner: string;
  readonly repo: string;
  readonly fullName: string;
}

function parseRepository(raw: string): ParsedRepo {
  const cleaned = raw
    .trim()
    .replace(/^https?:\/\/[^/]+\//i, "")
    .replace(/\.git$/i, "")
    .replace(/^\/+|\/+$/g, "");
  const parts = cleaned.split("/");
  if (parts.length < 2 || !parts[0] || !parts[1]) {
    throw new Error(`Invalid repository "${raw}". Expected "owner/repo".`);
  }
  return {
    owner: parts[0],
    repo: parts[1],
    fullName: `${parts[0]}/${parts[1]}`,
  };
}

function parseIssueUrl(url: string): { readonly repository: ParsedRepo; readonly number: number } {
  const parsed = new URL(url);
  const parts = parsed.pathname.split("/").filter(Boolean);
  if (parts.length < 4 || (parts[2] !== "issues" && parts[2] !== "pull")) {
    throw new Error(`Unsupported issue/PR URL: ${url}`);
  }
  const number = Number.parseInt(parts[3]!, 10);
  if (!Number.isFinite(number) || number <= 0) {
    throw new Error(`Invalid issue/PR number in URL: ${url}`);
  }
  return {
    repository: {
      owner: parts[0]!,
      repo: parts[1]!,
      fullName: `${parts[0]}/${parts[1]}`,
    },
    number,
  };
}

function resolveGitHubApiBase(env: AppEnv): string {
  const host = env.GITHUB_HOST?.trim().replace(/\/+$/, "");
  if (!host || host === "https://github.com" || host === "github.com") {
    return "https://api.github.com";
  }
  const normalized = host.startsWith("http") ? host : `https://${host}`;
  return `${normalized}/api/v3`;
}

function truncateText(text: string, maxChars = 24_000): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n... [truncated ${text.length - maxChars} chars]`;
}

/**
 * Registers GitHub Pull Request, CI, and Issues tools for `CloudMachineDO` using the signed-in
 * user's OAuth token from `UserProfileDO.getFreshForgeToken()`.
 */
export function createCloudPiForgeExtension(host: CloudPiForgeHost): Extension {
  const fetchFn = host.fetch ?? globalThis.fetch.bind(globalThis);

  const getToken = async (): Promise<string> => {
    const owner = host.getOwner();
    if (!owner) {
      throw new Error("Cloud environment is not enrolled with a Dockyard 7 account.");
    }
    const token = await userProfileStub(host.env, owner).getFreshForgeToken();
    if (!token?.accessToken) {
      throw new Error(
        "No GitHub OAuth token is linked to this account. Sign in with GitHub in Dockyard 7 first.",
      );
    }
    if (token.provider !== "github") {
      throw new Error(
        `Cloud PR and issue tools only support GitHub credentials (account uses ${token.provider}).`,
      );
    }
    return token.accessToken;
  };

  const ghRequest = async <T = unknown>(
    path: string,
    init?: {
      readonly method?: string;
      readonly body?: unknown;
      readonly accept?: string;
      readonly rawText?: boolean;
    },
  ): Promise<T> => {
    const token = await getToken();
    const base = resolveGitHubApiBase(host.env);
    const url = path.startsWith("http")
      ? path
      : `${base}${path.startsWith("/") ? path : `/${path}`}`;
    const headers = new Headers({
      Authorization: `Bearer ${token}`,
      Accept: init?.accept ?? "application/vnd.github+json",
      "User-Agent": "dockyard7-cloud-do",
      "X-GitHub-Api-Version": "2022-11-28",
    });
    let body: string | undefined;
    if (init?.body !== undefined) {
      headers.set("Content-Type", "application/json");
      body = JSON.stringify(init.body);
    }
    const res = await fetchFn(url, {
      method: init?.method ?? "GET",
      headers,
      ...(body !== undefined ? { body } : {}),
    });
    if (res.status === 204) return {} as T;
    if (!res.ok) {
      const errText = await res.text().catch(() => res.statusText);
      throw new Error(`GitHub API ${res.status}: ${errText.slice(0, 500)}`);
    }
    if (init?.rawText) {
      return (await res.text()) as T;
    }
    return (await res.json()) as T;
  };

  const runTool = async <T>(
    name: string,
    args: unknown,
    fn: () => Promise<T>,
    options?: { readonly conversationId?: string | number; readonly mutating?: boolean },
  ) => {
    const inputSummary = JSON.stringify(args);
    const conversationId =
      options?.conversationId !== undefined ? String(options.conversationId) : undefined;
    if (options?.mutating && host.canMutate && !host.canMutate(conversationId)) {
      return {
        output: [
          {
            type: "text" as const,
            text: "Error: Mutating tools are disabled in plan / read-only mode.",
          },
        ],
        isError: true,
      };
    }
    host.onToolStart?.({
      ...(conversationId ? { conversationId } : {}),
      name,
      input: inputSummary,
    });
    try {
      const result = await fn();
      const text = truncateText(
        typeof result === "string" ? result : JSON.stringify(result, null, 2),
      );
      host.onToolEnd?.({
        ...(conversationId ? { conversationId } : {}),
        name,
        input: inputSummary,
        output: text,
        isError: false,
      });
      return { output: [{ type: "text" as const, text }] };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      host.onToolEnd?.({
        ...(conversationId ? { conversationId } : {}),
        name,
        input: inputSummary,
        output: message,
        isError: true,
      });
      return { output: [{ type: "text" as const, text: `Error: ${message}` }], isError: true };
    }
  };

  const pullRequestList = defineTool({
    name: "pull_request_list",
    description: "List pull requests in a GitHub repository, recently updated first.",
    replay: "safe",
    parameters: obj({
      repository: str({ description: "Repository slug (owner/repo)." }),
      state: opt(union([lit("open"), lit("closed"), lit("all")])),
      limit: opt(int({ minimum: 1, maximum: 100 })),
    }),
    execute: (args, api) =>
      runTool(
        "pull_request_list",
        args,
        async () => {
          const repo = parseRepository(args.repository);
          const state = args.state ?? "open";
          const perPage = Math.min(args.limit ?? 30, 100);
          const items = await ghRequest<
            Array<{
              number: number;
              title: string;
              state: string;
              draft?: boolean;
              html_url: string;
              user?: { login?: string };
              head?: { ref?: string; sha?: string };
              base?: { ref?: string };
              updated_at?: string;
              merged_at?: string | null;
            }>
          >(
            `/repos/${repo.owner}/${repo.repo}/pulls?state=${encodeURIComponent(state)}&sort=updated&direction=desc&per_page=${perPage}`,
          );
          return {
            repository: repo.fullName,
            pullRequests: items.map((pr) => ({
              number: pr.number,
              title: pr.title,
              state: pr.merged_at ? "merged" : pr.state,
              draft: Boolean(pr.draft),
              url: pr.html_url,
              author: pr.user?.login ?? null,
              headBranch: pr.head?.ref ?? null,
              headSha: pr.head?.sha ?? null,
              baseBranch: pr.base?.ref ?? null,
              updatedAt: pr.updated_at ?? null,
            })),
          };
        },
        { conversationId: api?.conversationId },
      ),
  });

  const pullRequestRead = defineTool({
    name: "pull_request_read",
    description:
      "Read a GitHub pull request's status, checks, reviews, comments, and optional diff.",
    replay: "safe",
    parameters: obj({
      repository: str({ description: "Repository slug (owner/repo)." }),
      number: int({ minimum: 1, description: "Pull request number." }),
      include: opt(
        arr(union([lit("body"), lit("checks"), lit("comments"), lit("reviews"), lit("diff")])),
      ),
    }),
    execute: (args, api) =>
      runTool(
        "pull_request_read",
        args,
        async () => {
          const repo = parseRepository(args.repository);
          const include = new Set(args.include ?? ["body", "checks"]);
          const pr = await ghRequest<{
            number: number;
            title: string;
            body?: string | null;
            state: string;
            draft?: boolean;
            mergeable?: boolean | null;
            mergeable_state?: string;
            merged_at?: string | null;
            html_url: string;
            user?: { login?: string };
            head?: { ref?: string; sha?: string };
            base?: { ref?: string };
            additions?: number;
            deletions?: number;
            changed_files?: number;
          }>(`/repos/${repo.owner}/${repo.repo}/pulls/${args.number}`);

          const headSha = pr.head?.sha ?? "";
          const [checks, comments, reviews, diff] = await Promise.all([
            include.has("checks") && headSha
              ? ghRequest<{
                  check_runs?: Array<{
                    id: number;
                    name: string;
                    status: string;
                    conclusion: string | null;
                    html_url?: string;
                  }>;
                }>(
                  `/repos/${repo.owner}/${repo.repo}/commits/${headSha}/check-runs?per_page=100`,
                ).catch(() => ({ check_runs: [] }))
              : Promise.resolve(null),
            include.has("comments")
              ? ghRequest<
                  Array<{
                    id: number;
                    user?: { login?: string };
                    body?: string;
                    created_at?: string;
                  }>
                >(
                  `/repos/${repo.owner}/${repo.repo}/issues/${args.number}/comments?per_page=50`,
                ).catch(() => [])
              : Promise.resolve(null),
            include.has("reviews")
              ? ghRequest<
                  Array<{
                    id: number;
                    user?: { login?: string };
                    state?: string;
                    body?: string;
                    submitted_at?: string;
                  }>
                >(
                  `/repos/${repo.owner}/${repo.repo}/pulls/${args.number}/reviews?per_page=50`,
                ).catch(() => [])
              : Promise.resolve(null),
            include.has("diff")
              ? ghRequest<string>(`/repos/${repo.owner}/${repo.repo}/pulls/${args.number}`, {
                  accept: "application/vnd.github.v3.diff",
                  rawText: true,
                }).catch(() => "")
              : Promise.resolve(null),
          ]);

          return {
            repository: repo.fullName,
            number: pr.number,
            title: pr.title,
            state: pr.merged_at ? "merged" : pr.state,
            draft: Boolean(pr.draft),
            mergeable: pr.mergeable ?? null,
            mergeableState: pr.mergeable_state ?? null,
            url: pr.html_url,
            author: pr.user?.login ?? null,
            headBranch: pr.head?.ref ?? null,
            headSha: headSha || null,
            baseBranch: pr.base?.ref ?? null,
            additions: pr.additions ?? 0,
            deletions: pr.deletions ?? 0,
            changedFiles: pr.changed_files ?? 0,
            ...(include.has("body") ? { body: pr.body ?? "" } : {}),
            ...(checks
              ? {
                  checks: (checks.check_runs ?? []).map((run) => ({
                    id: run.id,
                    name: run.name,
                    status: run.status,
                    conclusion: run.conclusion,
                    url: run.html_url ?? null,
                  })),
                }
              : {}),
            ...(comments
              ? {
                  comments: comments.map((c) => ({
                    id: c.id,
                    author: c.user?.login ?? null,
                    body: c.body ?? "",
                    createdAt: c.created_at ?? null,
                  })),
                }
              : {}),
            ...(reviews
              ? {
                  reviews: reviews.map((r) => ({
                    id: r.id,
                    author: r.user?.login ?? null,
                    state: r.state ?? null,
                    body: r.body ?? "",
                    submittedAt: r.submitted_at ?? null,
                  })),
                }
              : {}),
            ...(diff !== null ? { diff: truncateText(diff, 16_000) } : {}),
          };
        },
        { conversationId: api?.conversationId },
      ),
  });

  const pullRequestCreate = defineTool({
    name: "pull_request_create",
    description: "Create a GitHub pull request.",
    replay: "unsafe",
    parameters: obj({
      repository: str({ description: "Repository slug (owner/repo)." }),
      title: str(),
      body: str(),
      head: str({ description: "Head branch name." }),
      base: opt(str({ description: "Base branch name (defaults to main)." })),
      draft: opt(bool()),
    }),
    execute: (args, api) =>
      runTool(
        "pull_request_create",
        args,
        async () => {
          const repo = parseRepository(args.repository);
          const created = await ghRequest<{
            number: number;
            html_url: string;
            state: string;
            head?: { sha?: string };
          }>(`/repos/${repo.owner}/${repo.repo}/pulls`, {
            method: "POST",
            body: {
              title: args.title,
              body: args.body,
              head: args.head,
              base: args.base ?? "main",
              draft: Boolean(args.draft),
            },
          });
          return {
            repository: repo.fullName,
            number: created.number,
            url: created.html_url,
            state: created.state,
            headSha: created.head?.sha ?? null,
          };
        },
        { conversationId: api?.conversationId, mutating: true },
      ),
  });

  const pullRequestUpdate = defineTool({
    name: "pull_request_update",
    description: "Update a GitHub pull request's title, body, state, or base branch.",
    replay: "unsafe",
    parameters: obj({
      repository: str({ description: "Repository slug (owner/repo)." }),
      number: int({ minimum: 1 }),
      title: opt(str()),
      body: opt(str()),
      state: opt(union([lit("open"), lit("closed")])),
      base: opt(str()),
    }),
    execute: (args, api) =>
      runTool(
        "pull_request_update",
        args,
        async () => {
          const repo = parseRepository(args.repository);
          const updated = await ghRequest<{ number: number; html_url: string; state: string }>(
            `/repos/${repo.owner}/${repo.repo}/pulls/${args.number}`,
            {
              method: "PATCH",
              body: {
                ...(args.title !== undefined ? { title: args.title } : {}),
                ...(args.body !== undefined ? { body: args.body } : {}),
                ...(args.state !== undefined ? { state: args.state } : {}),
                ...(args.base !== undefined ? { base: args.base } : {}),
              },
            },
          );
          return {
            repository: repo.fullName,
            number: updated.number,
            url: updated.html_url,
            state: updated.state,
          };
        },
        { conversationId: api?.conversationId, mutating: true },
      ),
  });

  const pullRequestRespond = defineTool({
    name: "pull_request_respond",
    description: "Comment on a pull request or reply to an inline review comment.",
    replay: "unsafe",
    parameters: obj({
      repository: str({ description: "Repository slug (owner/repo)." }),
      number: int({ minimum: 1 }),
      body: str(),
      inReplyToCommentId: opt(int({ minimum: 1 })),
    }),
    execute: (args, api) =>
      runTool(
        "pull_request_respond",
        args,
        async () => {
          const repo = parseRepository(args.repository);
          if (args.inReplyToCommentId !== undefined) {
            const reply = await ghRequest<{ id: number; html_url: string }>(
              `/repos/${repo.owner}/${repo.repo}/pulls/${args.number}/comments/${args.inReplyToCommentId}/replies`,
              { method: "POST", body: { body: args.body } },
            );
            return { id: reply.id, url: reply.html_url };
          }
          const comment = await ghRequest<{ id: number; html_url: string }>(
            `/repos/${repo.owner}/${repo.repo}/issues/${args.number}/comments`,
            { method: "POST", body: { body: args.body } },
          );
          return { id: comment.id, url: comment.html_url };
        },
        { conversationId: api?.conversationId, mutating: true },
      ),
  });

  const pullRequestReview = defineTool({
    name: "pull_request_review",
    description: "Submit a pull request review (approve, request-changes, or comment).",
    replay: "unsafe",
    parameters: obj({
      repository: str({ description: "Repository slug (owner/repo)." }),
      number: int({ minimum: 1 }),
      verdict: union([lit("approve"), lit("request-changes"), lit("comment")]),
      body: opt(str()),
      expectedHeadSha: opt(str()),
    }),
    execute: (args, api) =>
      runTool(
        "pull_request_review",
        args,
        async () => {
          const repo = parseRepository(args.repository);
          const event =
            args.verdict === "approve"
              ? "APPROVE"
              : args.verdict === "request-changes"
                ? "REQUEST_CHANGES"
                : "COMMENT";
          const created = await ghRequest<{ id: number; state: string; html_url: string }>(
            `/repos/${repo.owner}/${repo.repo}/pulls/${args.number}/reviews`,
            {
              method: "POST",
              body: {
                event,
                ...(args.body ? { body: args.body } : {}),
                ...(args.expectedHeadSha ? { commit_id: args.expectedHeadSha } : {}),
              },
            },
          );
          return { id: created.id, state: created.state, url: created.html_url };
        },
        { conversationId: api?.conversationId, mutating: true },
      ),
  });

  const pullRequestMerge = defineTool({
    name: "pull_request_merge",
    description: "Merge a GitHub pull request (requires expectedHeadSha).",
    replay: "unsafe",
    parameters: obj({
      repository: str({ description: "Repository slug (owner/repo)." }),
      number: int({ minimum: 1 }),
      expectedHeadSha: str({ description: "Expected head commit SHA." }),
      method: opt(union([lit("merge"), lit("squash"), lit("rebase")])),
    }),
    execute: (args, api) =>
      runTool(
        "pull_request_merge",
        args,
        async () => {
          const repo = parseRepository(args.repository);
          const merged = await ghRequest<{ sha?: string; merged?: boolean; message?: string }>(
            `/repos/${repo.owner}/${repo.repo}/pulls/${args.number}/merge`,
            {
              method: "PUT",
              body: {
                sha: args.expectedHeadSha,
                merge_method: args.method ?? "squash",
              },
            },
          );
          return merged;
        },
        { conversationId: api?.conversationId, mutating: true },
      ),
  });

  const ciLogs = defineTool({
    name: "ci_logs",
    description: "Fetch GitHub Actions job logs for a check run / job ID.",
    replay: "safe",
    parameters: obj({
      repository: str({ description: "Repository slug (owner/repo)." }),
      jobId: int({
        minimum: 1,
        description: "GitHub Actions job ID from pull_request_read checks.",
      }),
    }),
    execute: (args, api) =>
      runTool(
        "ci_logs",
        args,
        async () => {
          const repo = parseRepository(args.repository);
          const logText = await ghRequest<string>(
            `/repos/${repo.owner}/${repo.repo}/actions/jobs/${args.jobId}/logs`,
            { rawText: true },
          );
          return truncateText(logText, 24_000);
        },
        { conversationId: api?.conversationId },
      ),
  });

  const ciRerun = defineTool({
    name: "ci_rerun",
    description: "Rerun a GitHub Actions workflow run or failed jobs.",
    replay: "unsafe",
    parameters: obj({
      repository: str({ description: "Repository slug (owner/repo)." }),
      runId: int({ minimum: 1, description: "GitHub Actions workflow run ID." }),
      failedOnly: opt(bool({ description: "Rerun failed jobs only (default true)." })),
    }),
    execute: (args, api) =>
      runTool(
        "ci_rerun",
        args,
        async () => {
          const repo = parseRepository(args.repository);
          const suffix = args.failedOnly === false ? "rerun" : "rerun-failed-jobs";
          await ghRequest(
            `/repos/${repo.owner}/${repo.repo}/actions/runs/${args.runId}/${suffix}`,
            {
              method: "POST",
            },
          );
          return { repository: repo.fullName, runId: args.runId, reran: suffix };
        },
        { conversationId: api?.conversationId, mutating: true },
      ),
  });

  const listIssues = defineTool({
    name: "list_issues",
    description: "List GitHub issues in a repository, newest updated first.",
    replay: "safe",
    parameters: obj({
      repository: str({ description: "Repository slug (owner/repo)." }),
      state: opt(union([lit("open"), lit("closed"), lit("all")])),
      limit: opt(int({ minimum: 1, maximum: 100 })),
    }),
    execute: (args, api) =>
      runTool(
        "list_issues",
        args,
        async () => {
          const repo = parseRepository(args.repository);
          const state = args.state ?? "open";
          const perPage = Math.min(args.limit ?? 30, 100);
          const rows = await ghRequest<
            Array<{
              number: number;
              title: string;
              state: string;
              html_url: string;
              pull_request?: unknown;
              user?: { login?: string };
              labels?: Array<{ name?: string }>;
              assignees?: Array<{ login?: string }>;
              updated_at?: string;
              comments?: number;
            }>
          >(
            `/repos/${repo.owner}/${repo.repo}/issues?state=${encodeURIComponent(state)}&sort=updated&direction=desc&per_page=${perPage}`,
          );
          return {
            repository: repo.fullName,
            issues: rows
              .filter((row) => !row.pull_request)
              .map((issue) => ({
                number: issue.number,
                title: issue.title,
                state: issue.state,
                url: issue.html_url,
                author: issue.user?.login ?? null,
                labels: (issue.labels ?? []).map((l) => l.name ?? "").filter(Boolean),
                assignees: (issue.assignees ?? []).map((a) => a.login ?? "").filter(Boolean),
                updatedAt: issue.updated_at ?? null,
                commentCount: issue.comments ?? 0,
              })),
          };
        },
        { conversationId: api?.conversationId },
      ),
  });

  const readIssue = defineTool({
    name: "read_issue",
    description: "Read a GitHub issue's body, state, labels, assignees, and comments.",
    replay: "safe",
    parameters: obj({
      url: opt(str({ description: "Issue URL (preferred)." })),
      repository: opt(str({ description: "Repository slug (owner/repo) when passing number." })),
      number: opt(int({ minimum: 1, description: "Issue number." })),
    }),
    execute: (args, api) =>
      runTool(
        "read_issue",
        args,
        async () => {
          const target = args.url
            ? parseIssueUrl(args.url)
            : args.repository && args.number
              ? { repository: parseRepository(args.repository), number: args.number }
              : null;
          if (!target) {
            throw new Error("Pass either url or both repository and number.");
          }
          const [issue, comments] = await Promise.all([
            ghRequest<{
              number: number;
              title: string;
              body?: string | null;
              state: string;
              html_url: string;
              user?: { login?: string };
              labels?: Array<{ name?: string }>;
              assignees?: Array<{ login?: string }>;
              created_at?: string;
              updated_at?: string;
              closed_at?: string | null;
            }>(
              `/repos/${target.repository.owner}/${target.repository.repo}/issues/${target.number}`,
            ),
            ghRequest<
              Array<{ id: number; user?: { login?: string }; body?: string; created_at?: string }>
            >(
              `/repos/${target.repository.owner}/${target.repository.repo}/issues/${target.number}/comments?per_page=50`,
            ).catch(() => []),
          ]);
          return {
            repository: target.repository.fullName,
            number: issue.number,
            title: issue.title,
            state: issue.state,
            url: issue.html_url,
            author: issue.user?.login ?? null,
            labels: (issue.labels ?? []).map((l) => l.name ?? "").filter(Boolean),
            assignees: (issue.assignees ?? []).map((a) => a.login ?? "").filter(Boolean),
            createdAt: issue.created_at ?? null,
            updatedAt: issue.updated_at ?? null,
            closedAt: issue.closed_at ?? null,
            body: issue.body ?? "",
            comments: comments.map((c) => ({
              id: c.id,
              author: c.user?.login ?? null,
              body: c.body ?? "",
              createdAt: c.created_at ?? null,
            })),
          };
        },
        { conversationId: api?.conversationId },
      ),
  });

  const createIssue = defineTool({
    name: "create_issue",
    description: "Create a GitHub issue in a repository.",
    replay: "unsafe",
    parameters: obj({
      repository: str({ description: "Repository slug (owner/repo)." }),
      title: str(),
      body: opt(str()),
      labels: opt(arr(str())),
      assignees: opt(arr(str())),
    }),
    execute: (args, api) =>
      runTool(
        "create_issue",
        args,
        async () => {
          const repo = parseRepository(args.repository);
          const created = await ghRequest<{ number: number; html_url: string; title: string }>(
            `/repos/${repo.owner}/${repo.repo}/issues`,
            {
              method: "POST",
              body: {
                title: args.title,
                ...(args.body !== undefined ? { body: args.body } : {}),
                ...(args.labels !== undefined ? { labels: args.labels } : {}),
                ...(args.assignees !== undefined ? { assignees: args.assignees } : {}),
              },
            },
          );
          return {
            repository: repo.fullName,
            number: created.number,
            title: created.title,
            url: created.html_url,
          };
        },
        { conversationId: api?.conversationId, mutating: true },
      ),
  });

  const commentOnIssue = defineTool({
    name: "comment_on_issue",
    description: "Add a comment to a GitHub issue.",
    replay: "unsafe",
    parameters: obj({
      url: opt(str({ description: "Issue URL." })),
      repository: opt(str({ description: "Repository slug (owner/repo) when passing number." })),
      number: opt(int({ minimum: 1 })),
      body: str(),
    }),
    execute: (args, api) =>
      runTool(
        "comment_on_issue",
        args,
        async () => {
          const target = args.url
            ? parseIssueUrl(args.url)
            : args.repository && args.number
              ? { repository: parseRepository(args.repository), number: args.number }
              : null;
          if (!target) {
            throw new Error("Pass either url or both repository and number.");
          }
          const created = await ghRequest<{ id: number; html_url: string }>(
            `/repos/${target.repository.owner}/${target.repository.repo}/issues/${target.number}/comments`,
            { method: "POST", body: { body: args.body } },
          );
          return {
            repository: target.repository.fullName,
            number: target.number,
            commentId: created.id,
            url: created.html_url,
          };
        },
        { conversationId: api?.conversationId, mutating: true },
      ),
  });

  return defineExtension({
    name: "d7-cloud-forge",
    tools: [
      pullRequestList,
      pullRequestRead,
      pullRequestCreate,
      pullRequestUpdate,
      pullRequestRespond,
      pullRequestReview,
      pullRequestMerge,
      ciLogs,
      ciRerun,
      listIssues,
      readIssue,
      createIssue,
      commentOnIssue,
    ],
    sections: [
      section(
        "dockyard-forge",
        () =>
          "You have direct GitHub PR, CI, and Issues tools (`pull_request_list`, `pull_request_read`, `pull_request_create`, `pull_request_update`, `pull_request_respond`, `pull_request_review`, `pull_request_merge`, `ci_logs`, `ci_rerun`, `list_issues`, `read_issue`, `create_issue`, `comment_on_issue`) authenticated via the user's connected GitHub account.",
      ),
    ],
  });
}
