import { defineExtension, defineTool, section, type Extension } from "@earendil-works/pi-durable";
import { int, obj, opt, str } from "@earendil-works/pi-schema";

import { userProfileStub, type AppEnv } from "../env.ts";
import { parseGitHubRepoSpec, type CloudProjectRepoRow } from "./cloud-github-clone.ts";

const MAX_TOOL_OUTPUT_CHARS = 32_000;
const MAX_READ_BYTES = 1024 * 1024;
const TREE_CACHE_TTL_MS = 30_000;
const TREE_CACHE_MAX_ENTRIES = 16;

export interface CloudGithubWorkspaceContext {
  readonly workspaceRoot: string;
  readonly repoRoot: string;
  readonly repoFullName: string;
  readonly owner: string;
  readonly name: string;
  readonly ref: string;
  readonly subdirectory: string;
}

export interface CloudPiGithubWorkspaceHost {
  readonly env: AppEnv;
  readonly getOwner: () => string | null;
  readonly getWorkspaceContext: (conversationId?: string) => CloudGithubWorkspaceContext | null;
  /** Optional prefix (e.g. `"github_"`) when mounted alongside Linux VM workspace tools. */
  readonly toolPrefix?: string;
  readonly fetch?: typeof globalThis.fetch;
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

export interface GitHubProjectEntry {
  readonly path: string;
  readonly kind: "file" | "directory";
}

interface CachedTree {
  readonly expiresAt: number;
  readonly entries: ReadonlyArray<GitHubProjectEntry>;
  readonly truncated: boolean;
}

const treeCache = new Map<string, CachedTree>();

export function buildGithubWorkspaceContext(
  repo: CloudProjectRepoRow,
  branch?: string | null,
): CloudGithubWorkspaceContext {
  const repoRoot = (repo.repo_root || repo.workspace_root).replace(/\/+$/, "");
  const workspaceRoot = repo.workspace_root.replace(/\/+$/, "");
  let subdirectory = "";
  if (workspaceRoot.startsWith(`${repoRoot}/`)) {
    subdirectory = workspaceRoot.slice(repoRoot.length + 1);
  }
  return {
    workspaceRoot,
    repoRoot,
    repoFullName: `${repo.owner}/${repo.name}`,
    owner: repo.owner,
    name: repo.name,
    ref: branch?.trim() || repo.default_branch?.trim() || "main",
    subdirectory,
  };
}

function truncateOutput(text: string): string {
  if (text.length <= MAX_TOOL_OUTPUT_CHARS) return text;
  return `${text.slice(0, MAX_TOOL_OUTPUT_CHARS)}\n... [truncated ${text.length - MAX_TOOL_OUTPUT_CHARS} chars]`;
}

function resolveGitHubApiBase(env: AppEnv): string {
  const host = env.GITHUB_HOST?.trim().replace(/\/+$/, "");
  if (!host || host === "https://github.com" || host === "github.com") {
    return "https://api.github.com";
  }
  const normalized = host.startsWith("http") ? host : `https://${host}`;
  return `${normalized}/api/v3`;
}

function normalizeRelativeRepoPath(
  rawPath: string | null | undefined,
  options?: {
    readonly subdirectory?: string;
    readonly workspaceRoot?: string;
    readonly repoRoot?: string;
  },
): string {
  const trimmed = (rawPath ?? "").trim().replaceAll("\\", "/");
  const subSegments = (options?.subdirectory ?? "")
    .trim()
    .replaceAll("\\", "/")
    .split("/")
    .filter(Boolean);
  const workspaceRoot = options?.workspaceRoot?.trim().replaceAll("\\", "/").replace(/\/+$/, "");
  const repoRoot = options?.repoRoot?.trim().replaceAll("\\", "/").replace(/\/+$/, "");

  if (!trimmed || trimmed === "." || trimmed === "./") {
    return subSegments.join("/");
  }

  let relative = trimmed;
  let baseSegments = subSegments;
  if (trimmed.startsWith("/")) {
    const cleanAbs = trimmed.replace(/\/+$/, "") || "/";
    if (workspaceRoot && (cleanAbs === workspaceRoot || cleanAbs.startsWith(`${workspaceRoot}/`))) {
      relative = cleanAbs.slice(workspaceRoot.length).replace(/^\/+/, "");
      baseSegments = subSegments;
    } else if (repoRoot && (cleanAbs === repoRoot || cleanAbs.startsWith(`${repoRoot}/`))) {
      relative = cleanAbs.slice(repoRoot.length).replace(/^\/+/, "");
      baseSegments = [];
    } else if (workspaceRoot || repoRoot) {
      throw new Error(
        `Absolute path "${trimmed}" must be inside ${workspaceRoot || repoRoot}. Pass a path relative to the repository root.`,
      );
    } else {
      relative = trimmed.replace(/^\/+/, "");
    }
  }

  const segments: Array<string> = [...baseSegments];
  for (const segment of relative.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      throw new Error("Path cannot contain parent directory traversal ('..').");
    }
    segments.push(segment);
  }
  return segments.join("/");
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

async function readBoundedResponseBytes(
  res: Response,
  maxBytes: number,
): Promise<{
  readonly bytes: Uint8Array;
  readonly byteLength: number;
  readonly truncated: boolean;
}> {
  const headerLen = Number.parseInt(res.headers.get("content-length") ?? "", 10);
  if (!res.body) {
    const buf = new Uint8Array(await res.arrayBuffer());
    const truncated = buf.byteLength > maxBytes;
    return {
      bytes: truncated ? buf.subarray(0, maxBytes) : buf,
      byteLength:
        Number.isFinite(headerLen) && headerLen > buf.byteLength ? headerLen : buf.byteLength,
      truncated,
    };
  }
  const reader = res.body.getReader();
  const chunks: Array<Uint8Array> = [];
  let totalRead = 0;
  let truncated = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (totalRead + value.byteLength > maxBytes) {
        const remaining = maxBytes - totalRead;
        if (remaining > 0) {
          chunks.push(value.subarray(0, remaining));
          totalRead += remaining;
        }
        truncated = true;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
      totalRead += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(totalRead);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const byteLength = Number.isFinite(headerLen) && headerLen > totalRead ? headerLen : totalRead;
  return { bytes: combined, byteLength, truncated };
}

export function decodeStrictUtf8OrThrowBinary(bytes: Uint8Array, truncated: boolean): string {
  if (bytes.includes(0)) {
    throw new Error("Cannot read binary file as UTF-8 (binary_file).");
  }
  let view = bytes;
  if (truncated && view.length > 0) {
    let trim = 0;
    while (trim < 3 && trim < view.length && (view[view.length - 1 - trim]! & 0xc0) === 0x80) {
      trim += 1;
    }
    if (trim < view.length && (view[view.length - 1 - trim]! & 0xc0) === 0xc0) {
      view = view.subarray(0, view.length - 1 - trim);
    }
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(view);
  } catch {
    throw new Error("Cannot read binary file as UTF-8 (binary_file).");
  }
}

function encodeGitHubPath(repoPath: string): string {
  return repoPath
    .split("/")
    .filter(Boolean)
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

function globToRegExp(glob: string): RegExp {
  let out = "^";
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i]!;
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        out += ".*";
        i += 1;
        if (glob[i + 1] === "/") i += 1;
      } else {
        out += "[^/]*";
      }
    } else if (ch === "?") {
      out += "[^/]";
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  out += "$";
  return new RegExp(out, "i");
}

function matchesGlobPattern(filePath: string, pattern: string): boolean {
  const trimmed = pattern.trim();
  if (!trimmed) return true;
  const regex = globToRegExp(trimmed);
  if (trimmed.includes("/")) {
    return regex.test(filePath);
  }
  const basename = filePath.split("/").at(-1) ?? filePath;
  return regex.test(basename) || regex.test(filePath);
}

async function readOwnerGitHubToken(
  env: AppEnv,
  ownerUserId: string | null,
): Promise<string | null> {
  if (!ownerUserId || !env.USER_PROFILE_DO) return null;
  const profile = userProfileStub(env, ownerUserId);
  const token =
    typeof profile.getFreshForgeToken === "function"
      ? await Promise.resolve(profile.getFreshForgeToken()).catch(() => null)
      : null;
  if (!token?.accessToken) return null;
  if (token.provider && token.provider !== "github") return null;
  return token.accessToken;
}

async function githubFetch(input: {
  readonly env: AppEnv;
  readonly ownerUserId: string | null;
  readonly path: string;
  readonly accept?: string;
  readonly fetchFn: typeof globalThis.fetch;
}): Promise<Response> {
  const token = await readOwnerGitHubToken(input.env, input.ownerUserId);
  const base = resolveGitHubApiBase(input.env);
  const url = input.path.startsWith("http")
    ? input.path
    : `${base}${input.path.startsWith("/") ? input.path : `/${input.path}`}`;
  const headers = new Headers({
    Accept: input.accept ?? "application/vnd.github+json",
    "User-Agent": "dockyard7-cloud-do",
    "X-GitHub-Api-Version": "2022-11-28",
  });
  if (token) {
    headers.set("Authorization", `Bearer ${token}`);
  }
  const res = await input.fetchFn(url, { headers });
  if (res.status === 403) {
    const remaining = res.headers.get("x-ratelimit-remaining");
    const errText = await res.text().catch(() => "");
    if (remaining === "0" || /rate limit/i.test(errText)) {
      throw new Error("GitHub API rate limit exceeded. Try again shortly.");
    }
    throw new Error(`GitHub API 403: ${errText.slice(0, 300) || "Access denied."}`);
  }
  return res;
}

export async function listGitHubDirectoryEntries(input: {
  readonly env: AppEnv;
  readonly ownerUserId: string | null;
  readonly owner: string;
  readonly repo: string;
  readonly ref: string;
  readonly directoryPath?: string;
  readonly subdirectory?: string;
  readonly workspaceRoot?: string;
  readonly repoRoot?: string;
  readonly fetchFn?: typeof globalThis.fetch;
}): Promise<{
  readonly entries: ReadonlyArray<GitHubProjectEntry & { readonly size?: number }>;
  readonly truncated: boolean;
}> {
  const fetchFn = input.fetchFn ?? globalThis.fetch.bind(globalThis);
  const repoPath = normalizeRelativeRepoPath(input.directoryPath, {
    ...(input.subdirectory !== undefined ? { subdirectory: input.subdirectory } : {}),
    ...(input.workspaceRoot !== undefined ? { workspaceRoot: input.workspaceRoot } : {}),
    ...(input.repoRoot !== undefined ? { repoRoot: input.repoRoot } : {}),
  });
  const encodedPath = encodeGitHubPath(repoPath);
  const apiPath = encodedPath
    ? `/repos/${input.owner}/${input.repo}/contents/${encodedPath}?ref=${encodeURIComponent(input.ref)}`
    : `/repos/${input.owner}/${input.repo}/contents?ref=${encodeURIComponent(input.ref)}`;

  const res = await githubFetch({
    env: input.env,
    ownerUserId: input.ownerUserId,
    path: apiPath,
    fetchFn,
  });
  if (res.status === 404) {
    throw new Error(
      `Path not found in ${input.owner}/${input.repo}@${input.ref}: ${repoPath || "/"}`,
    );
  }
  if (!res.ok) {
    const errText = await res.text().catch(() => res.statusText);
    throw new Error(`GitHub API ${res.status}: ${errText.slice(0, 300)}`);
  }

  interface GitHubContentItem {
    readonly path?: string;
    readonly name?: string;
    readonly type?: string;
    readonly size?: number;
  }
  const data = (await res.json()) as Array<GitHubContentItem> | GitHubContentItem;

  const subPrefix = input.subdirectory ? `${input.subdirectory.replace(/\/+$/, "")}/` : "";
  const stripSub = (p: string) =>
    subPrefix && p.startsWith(subPrefix) ? p.slice(subPrefix.length) : p;

  if (!Array.isArray(data)) {
    const entryPath = stripSub(data.path ?? data.name ?? repoPath);
    return {
      entries: [
        {
          path: entryPath,
          kind: data.type === "dir" ? "directory" : "file",
          ...(typeof data.size === "number" ? { size: data.size } : {}),
        },
      ],
      truncated: false,
    };
  }

  const entries = data
    .filter((item) => typeof item.path === "string" && item.path.length > 0)
    .map((item) => ({
      path: stripSub(item.path!),
      kind: (item.type === "dir" ? "directory" : "file") as "file" | "directory",
      ...(typeof item.size === "number" ? { size: item.size } : {}),
    }))
    .toSorted((a, b) => {
      if (a.kind !== b.kind) return a.kind === "directory" ? -1 : 1;
      return a.path.localeCompare(b.path);
    });

  return { entries, truncated: false };
}

export async function listGitHubRepoTree(input: {
  readonly env: AppEnv;
  readonly ownerUserId: string | null;
  readonly owner: string;
  readonly repo: string;
  readonly ref: string;
  readonly subdirectory?: string;
  readonly fetchFn?: typeof globalThis.fetch;
}): Promise<{ readonly entries: ReadonlyArray<GitHubProjectEntry>; readonly truncated: boolean }> {
  const fetchFn = input.fetchFn ?? globalThis.fetch.bind(globalThis);
  const cacheKey = `${input.ownerUserId ?? ""}:${input.owner}/${input.repo}@${input.ref}`;
  const now = Date.now();
  let cached = treeCache.get(cacheKey);
  if (!cached || cached.expiresAt <= now) {
    const res = await githubFetch({
      env: input.env,
      ownerUserId: input.ownerUserId,
      path: `/repos/${input.owner}/${input.repo}/git/trees/${encodeURIComponent(input.ref)}?recursive=1`,
      fetchFn,
    });
    if (res.status === 404) {
      throw new Error(`Repository or ref not found: ${input.owner}/${input.repo}@${input.ref}`);
    }
    if (!res.ok) {
      const errText = await res.text().catch(() => res.statusText);
      throw new Error(`GitHub API ${res.status}: ${errText.slice(0, 300)}`);
    }
    const payload = (await res.json()) as {
      readonly tree?: ReadonlyArray<{ readonly path?: string; readonly type?: string }>;
      readonly truncated?: boolean;
    };
    const entries: Array<GitHubProjectEntry> = [];
    for (const item of payload.tree ?? []) {
      if (!item.path) continue;
      if (item.type === "blob") {
        entries.push({ path: item.path, kind: "file" });
      } else if (item.type === "tree") {
        entries.push({ path: item.path, kind: "directory" });
      }
    }
    cached = {
      expiresAt: now + TREE_CACHE_TTL_MS,
      entries,
      truncated: payload.truncated === true,
    };
    if (treeCache.size >= TREE_CACHE_MAX_ENTRIES) {
      const oldestKey = treeCache.keys().next().value;
      if (oldestKey !== undefined) treeCache.delete(oldestKey);
    }
    treeCache.set(cacheKey, cached);
  }

  const subPrefix = input.subdirectory ? `${input.subdirectory.replace(/\/+$/, "")}/` : "";
  if (!subPrefix) {
    return { entries: cached.entries, truncated: cached.truncated };
  }
  return {
    entries: cached.entries
      .filter((entry) => entry.path.startsWith(subPrefix))
      .map((entry) => ({
        path: entry.path.slice(subPrefix.length),
        kind: entry.kind,
      })),
    truncated: cached.truncated,
  };
}

export async function searchGitHubProjectEntries(input: {
  readonly env: AppEnv;
  readonly ownerUserId: string | null;
  readonly owner: string;
  readonly repo: string;
  readonly ref: string;
  readonly query: string;
  readonly limit: number;
  readonly kind?: "file" | "directory";
  readonly subdirectory?: string;
  readonly fetchFn?: typeof globalThis.fetch;
}): Promise<{ readonly entries: ReadonlyArray<GitHubProjectEntry>; readonly truncated: boolean }> {
  const tree = await listGitHubRepoTree(input);
  const q = input.query.trim().toLowerCase();
  const matched: Array<GitHubProjectEntry> = [];
  let truncated = tree.truncated;
  for (const entry of tree.entries) {
    if (input.kind && entry.kind !== input.kind) continue;
    if (q && !entry.path.toLowerCase().includes(q)) continue;
    if (matched.length >= input.limit) {
      truncated = true;
      break;
    }
    matched.push(entry);
  }
  return { entries: matched, truncated };
}

export async function readGitHubFileContents(input: {
  readonly env: AppEnv;
  readonly ownerUserId: string | null;
  readonly owner: string;
  readonly repo: string;
  readonly ref: string;
  readonly relativePath: string;
  readonly subdirectory?: string;
  readonly workspaceRoot?: string;
  readonly repoRoot?: string;
  readonly allowMissing?: boolean;
  readonly encoding?: "utf8" | "base64";
  readonly maxBytes?: number;
  readonly fetchFn?: typeof globalThis.fetch;
}): Promise<{
  readonly relativePath: string;
  readonly contents: string;
  readonly byteLength: number;
  readonly truncated: boolean;
  readonly exists: boolean;
}> {
  const fetchFn = input.fetchFn ?? globalThis.fetch.bind(globalThis);
  const repoPath = normalizeRelativeRepoPath(input.relativePath, {
    ...(input.subdirectory !== undefined ? { subdirectory: input.subdirectory } : {}),
    ...(input.workspaceRoot !== undefined ? { workspaceRoot: input.workspaceRoot } : {}),
    ...(input.repoRoot !== undefined ? { repoRoot: input.repoRoot } : {}),
  });
  if (!repoPath) {
    throw new Error("Path is a directory (path_not_file). Use ls to list directory contents.");
  }
  const res = await githubFetch({
    env: input.env,
    ownerUserId: input.ownerUserId,
    path: `/repos/${input.owner}/${input.repo}/contents/${encodeGitHubPath(repoPath)}?ref=${encodeURIComponent(input.ref)}`,
    accept: "application/vnd.github.raw+json",
    fetchFn,
  });
  if (res.status === 404) {
    if (input.allowMissing) {
      return {
        relativePath: input.relativePath,
        contents: "",
        byteLength: 0,
        truncated: false,
        exists: false,
      };
    }
    throw new Error(
      `File not found: ${input.relativePath} in ${input.owner}/${input.repo}@${input.ref}`,
    );
  }
  if (!res.ok) {
    const errText = await res.text().catch(() => res.statusText);
    throw new Error(`GitHub API ${res.status}: ${errText.slice(0, 300)}`);
  }

  const cap = input.maxBytes ?? MAX_READ_BYTES;
  const { bytes, byteLength, truncated } = await readBoundedResponseBytes(res, cap);

  const contentType = res.headers.get("content-type") ?? "";
  if (contentType.includes("application/json") && bytes[0] === 0x5b) {
    try {
      const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
      if (
        Array.isArray(parsed) &&
        parsed.every(
          (item) =>
            item !== null &&
            typeof item === "object" &&
            typeof (item as { type?: unknown }).type === "string" &&
            typeof (item as { path?: unknown }).path === "string",
        )
      ) {
        throw new Error(
          `Path "${input.relativePath}" is a directory (path_not_file). Use ls to list directory contents.`,
        );
      }
    } catch (err) {
      if (err instanceof Error && err.message.includes("path_not_file")) throw err;
    }
  }

  const contents =
    input.encoding === "base64"
      ? bytesToBase64(bytes)
      : decodeStrictUtf8OrThrowBinary(bytes, truncated);
  return {
    relativePath: input.relativePath,
    contents,
    byteLength,
    truncated,
    exists: true,
  };
}

/**
 * Registers GitHub-backed repository browsing tools (`ls`, `read`, `find`, `grep`) for
 * `CloudMachineDO` deployments that do not have a bundled Linux VM attached yet.
 */
export function createCloudPiGithubWorkspaceExtension(host: CloudPiGithubWorkspaceHost): Extension {
  const fetchFn = host.fetch ?? globalThis.fetch.bind(globalThis);

  const resolveRepoTarget = (
    conversationId: string | undefined,
    rawRepository?: string,
    rawRef?: string,
  ): {
    readonly owner: string;
    readonly repo: string;
    readonly fullName: string;
    readonly ref: string;
    readonly subdirectory: string;
    readonly workspaceRoot?: string;
    readonly repoRoot?: string;
  } => {
    const active = host.getWorkspaceContext(conversationId);
    if (rawRepository?.trim()) {
      const parsed = parseGitHubRepoSpec(rawRepository);
      if (!parsed) {
        throw new Error(`Invalid GitHub repository "${rawRepository}". Expected "owner/repo".`);
      }
      const sameAsActive =
        active &&
        active.owner.toLowerCase() === parsed.owner.toLowerCase() &&
        active.name.toLowerCase() === parsed.name.toLowerCase();
      return {
        owner: parsed.owner,
        repo: parsed.name,
        fullName: parsed.nameWithOwner,
        ref: rawRef?.trim() || (sameAsActive ? active.ref : "HEAD"),
        subdirectory: sameAsActive ? active.subdirectory : "",
        ...(sameAsActive ? { workspaceRoot: active.workspaceRoot, repoRoot: active.repoRoot } : {}),
      };
    }
    if (!active) {
      throw new Error(
        'This thread is not linked to a cloned GitHub repository yet. Pass `repository: "owner/repo"` or clone a GitHub repo to Dockyard Cloud first.',
      );
    }
    return {
      owner: active.owner,
      repo: active.name,
      fullName: active.repoFullName,
      ref: rawRef?.trim() || active.ref,
      subdirectory: active.subdirectory,
      workspaceRoot: active.workspaceRoot,
      repoRoot: active.repoRoot,
    };
  };

  const runTool = async <T>(
    name: string,
    args: unknown,
    fn: (conversationId?: string) => Promise<T>,
    rawConversationId?: string | number,
  ) => {
    const conversationId = rawConversationId !== undefined ? String(rawConversationId) : undefined;
    const inputSummary = JSON.stringify(args);
    host.onToolStart?.({
      ...(conversationId ? { conversationId } : {}),
      name,
      input: inputSummary,
    });
    try {
      const result = await fn(conversationId);
      const text = truncateOutput(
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

  const prefix = host.toolPrefix ?? "";
  const lsToolName = `${prefix}ls`;
  const readToolName = `${prefix}read`;
  const findToolName = `${prefix}find`;
  const grepToolName = `${prefix}grep`;

  const lsTool = defineTool({
    name: lsToolName,
    description:
      "List files and directories in the active cloned GitHub repository (or a specified GitHub repository) over HTTPS.",
    replay: "safe",
    parameters: obj({
      path: opt(str({ description: "Directory path relative to repository root (default '.')." })),
      ref: opt(str({ description: "Branch, tag, or commit SHA (defaults to the thread branch)." })),
      repository: opt(str({ description: "Optional GitHub owner/repo override." })),
    }),
    execute: (args, api) =>
      runTool(
        lsToolName,
        args,
        async (conversationId) => {
          const target = resolveRepoTarget(conversationId, args.repository, args.ref);
          const { entries } = await listGitHubDirectoryEntries({
            env: host.env,
            ownerUserId: host.getOwner(),
            owner: target.owner,
            repo: target.repo,
            ref: target.ref,
            ...(args.path !== undefined ? { directoryPath: args.path } : {}),
            subdirectory: target.subdirectory,
            ...(target.workspaceRoot ? { workspaceRoot: target.workspaceRoot } : {}),
            ...(target.repoRoot ? { repoRoot: target.repoRoot } : {}),
            fetchFn,
          });
          if (entries.length === 0) {
            return `${target.fullName}@${target.ref}:${args.path ?? "."}\n(empty directory)`;
          }
          const lines = entries.map((entry) =>
            entry.kind === "directory"
              ? `${entry.path}/`
              : entry.size !== undefined
                ? `${entry.path} (${entry.size} bytes)`
                : entry.path,
          );
          return `${target.fullName}@${target.ref}:${args.path ?? "."}\n${lines.join("\n")}`;
        },
        api?.conversationId,
      ),
  });

  const readTool = defineTool({
    name: readToolName,
    description:
      "Read a file from the active cloned GitHub repository (or a specified GitHub repository) with 1-based line numbers.",
    replay: "safe",
    parameters: obj({
      path: str({ description: "File path relative to repository root." }),
      offset: opt(int({ description: "1-based starting line (default 1).", minimum: 1 })),
      limit: opt(int({ description: "Max lines to read (default 200, max 1000).", minimum: 1 })),
      ref: opt(str({ description: "Branch, tag, or commit SHA (defaults to the thread branch)." })),
      repository: opt(str({ description: "Optional GitHub owner/repo override." })),
    }),
    execute: (args, api) =>
      runTool(
        readToolName,
        args,
        async (conversationId) => {
          const target = resolveRepoTarget(conversationId, args.repository, args.ref);
          const result = await readGitHubFileContents({
            env: host.env,
            ownerUserId: host.getOwner(),
            owner: target.owner,
            repo: target.repo,
            ref: target.ref,
            relativePath: args.path,
            subdirectory: target.subdirectory,
            ...(target.workspaceRoot ? { workspaceRoot: target.workspaceRoot } : {}),
            ...(target.repoRoot ? { repoRoot: target.repoRoot } : {}),
            fetchFn,
          });
          const allLines = result.contents.split("\n");
          const start = Math.max(1, args.offset ?? 1);
          const limit = Math.min(args.limit ?? 200, 1000);
          const end = Math.min(allLines.length, start + limit - 1);
          const numbered = allLines
            .slice(start - 1, end)
            .map((line, index) => `${String(start + index).padStart(6, " ")}\t${line}`)
            .join("\n");
          return `File: ${target.fullName}:${args.path}@${target.ref} (lines ${start}-${end} of ${allLines.length})${result.truncated ? " [truncated]" : ""}\n${numbered}`;
        },
        api?.conversationId,
      ),
  });

  const findTool = defineTool({
    name: findToolName,
    description:
      "Find files matching a path prefix or glob pattern in the active cloned GitHub repository.",
    replay: "safe",
    parameters: obj({
      path: opt(str({ description: "Subdirectory prefix to search under." })),
      pattern: opt(str({ description: "Optional glob pattern such as '*.ts' or 'apps/**'." })),
      limit: opt(int({ description: "Max results (default 100, max 500).", minimum: 1 })),
      ref: opt(str({ description: "Branch, tag, or commit SHA (defaults to the thread branch)." })),
      repository: opt(str({ description: "Optional GitHub owner/repo override." })),
    }),
    execute: (args, api) =>
      runTool(
        findToolName,
        args,
        async (conversationId) => {
          const target = resolveRepoTarget(conversationId, args.repository, args.ref);
          const tree = await listGitHubRepoTree({
            env: host.env,
            ownerUserId: host.getOwner(),
            owner: target.owner,
            repo: target.repo,
            ref: target.ref,
            subdirectory: target.subdirectory,
            fetchFn,
          });
          const prefix = args.path
            ? normalizeRelativeRepoPath(args.path, {
                ...(target.workspaceRoot ? { workspaceRoot: target.workspaceRoot } : {}),
                ...(target.repoRoot ? { repoRoot: target.repoRoot } : {}),
              }).replace(/\/+$/, "")
            : "";
          const maxResults = Math.min(args.limit ?? 100, 500);
          const matches: Array<string> = [];
          for (const entry of tree.entries) {
            if (entry.kind !== "file") continue;
            if (prefix && entry.path !== prefix && !entry.path.startsWith(`${prefix}/`)) continue;
            if (args.pattern && !matchesGlobPattern(entry.path, args.pattern)) continue;
            matches.push(entry.path);
            if (matches.length >= maxResults) break;
          }
          if (matches.length === 0) return "(no matches)";
          const suffix = tree.truncated ? "\n... [GitHub tree response was truncated]" : "";
          return `${matches.join("\n")}${suffix}`;
        },
        api?.conversationId,
      ),
  });

  const grepTool = defineTool({
    name: grepToolName,
    description:
      "Search code on the default branch of the active cloned GitHub repository using GitHub Code Search (requires GitHub authentication).",
    replay: "safe",
    parameters: obj({
      pattern: str({ description: "Text or symbol to search for." }),
      path: opt(str({ description: "Optional path prefix filter." })),
      limit: opt(int({ description: "Max matching files (default 30, max 100).", minimum: 1 })),
      repository: opt(str({ description: "Optional GitHub owner/repo override." })),
    }),
    execute: (args, api) =>
      runTool(
        grepToolName,
        args,
        async (conversationId) => {
          const target = resolveRepoTarget(conversationId, args.repository);
          const perPage = Math.min(args.limit ?? 30, 100);
          const pathFilter = normalizeRelativeRepoPath(args.path, {
            subdirectory: target.subdirectory,
            ...(target.workspaceRoot ? { workspaceRoot: target.workspaceRoot } : {}),
            ...(target.repoRoot ? { repoRoot: target.repoRoot } : {}),
          });
          const queryParts = [`repo:${target.fullName}`];
          if (pathFilter) queryParts.push(`path:${pathFilter}`);
          queryParts.push(args.pattern.trim());
          const res = await githubFetch({
            env: host.env,
            ownerUserId: host.getOwner(),
            path: `/search/code?q=${encodeURIComponent(queryParts.join(" "))}&per_page=${perPage}`,
            accept: "application/vnd.github.text-match+json",
            fetchFn,
          });
          if (res.status === 401) {
            throw new Error(
              "GitHub Code Search requires a connected GitHub account. Sign in with GitHub in Dockyard 7 first.",
            );
          }
          if (!res.ok) {
            const errText = await res.text().catch(() => res.statusText);
            throw new Error(`GitHub Code Search ${res.status}: ${errText.slice(0, 300)}`);
          }
          const payload = (await res.json()) as {
            readonly total_count?: number;
            readonly items?: ReadonlyArray<{
              readonly path?: string;
              readonly text_matches?: ReadonlyArray<{ readonly fragment?: string }>;
            }>;
          };
          const items = payload.items ?? [];
          if (items.length === 0) return "(no matches)";
          const subPrefix = target.subdirectory
            ? `${target.subdirectory.replace(/\/+$/, "")}/`
            : "";
          const stripSub = (p: string) =>
            subPrefix && p.startsWith(subPrefix) ? p.slice(subPrefix.length) : p;
          const blocks = items.map((item) => {
            const displayPath = stripSub(item.path ?? "");
            const fragments = (item.text_matches ?? [])
              .map((m) => m.fragment?.trim())
              .filter(Boolean)
              .join("\n---\n");
            return fragments ? `${displayPath}\n${fragments}` : displayPath;
          });
          return `Matches in ${target.fullName} (default branch; ${payload.total_count ?? items.length} total):\n\n${blocks.join("\n\n")}`;
        },
        api?.conversationId,
      ),
  });

  return defineExtension({
    name: prefix ? `d7-cloud-github-workspace-${prefix}` : "d7-cloud-github-workspace",
    sections: prefix
      ? []
      : [
          section("cloud-workspace", () => {
            const active = host.getWorkspaceContext();
            if (active) {
              return [
                `You are running in Dockyard 7 Cloud for GitHub repository \`${active.repoFullName}\` (branch \`${active.ref}\`, workspace \`${active.workspaceRoot}\`).`,
                `Use the \`ls\`, \`read\`, \`find\`, and \`grep\` tools to list, read, and search files in \`${active.repoFullName}\` directly over GitHub HTTPS (they default to \`${active.repoFullName}\` at \`${active.ref}\`).`,
                "A Linux shell guest is not attached to this cloud deployment yet, so shell commands and local disk writes are unavailable. Never use `preview_open` with `file:///` to browse files.",
              ].join("\n");
            }
            return [
              "You are running in Dockyard 7 Cloud (no Linux shell guest is attached to this deployment yet).",
              'Use `ls`, `read`, `find`, and `grep` to inspect files in the current thread\'s cloned GitHub repository (or pass `repository: "owner/repo"` to inspect another repository). Never use `preview_open` with `file:///` to browse files.',
            ].join("\n");
          }),
        ],
    tools: [lsTool, readTool, findTool, grepTool],
  });
}
