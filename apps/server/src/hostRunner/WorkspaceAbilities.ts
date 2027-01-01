// oxlint-disable effecttsgo/node-builtin-import -- Host Runner is a standalone Node daemon for local checkout abilities.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type * as NodeStream from "node:stream";

import type {
  DiscoveredHostProvider,
  FsListEntry,
  FsListParams,
  FsReadParams,
  FsSearchMatch,
  FsSearchParams,
  FsWriteParams,
  GitBranchesParams,
  GitCheckpointCaptureParams,
  GitCheckpointRestoreParams,
  GitDiffParams,
  GitStatusParams,
  GitWorktreeCreateParams,
  GitWorktreeRemoveParams,
  HostWorkspaceRoot,
} from "@t3tools/contracts/hostRunner";

const DEFAULT_MAX_READ_BYTES = 256 * 1024;
const DEFAULT_MAX_DIFF_BYTES = 512 * 1024;
const DEFAULT_MAX_SEARCH_RESULTS = 200;
const MAX_SEARCH_RESULTS_CAP = 2_000;
const MAX_FALLBACK_SCAN_FILES = 10_000;
const MAX_FALLBACK_FILE_BYTES = 1024 * 1024;
const MAX_SEARCH_LINE_CHARS = 2_000;
const GIT_TIMEOUT_MS = 15_000;
const SEARCH_TIMEOUT_MS = 15_000;
const PROVIDER_VERSION_TIMEOUT_MS = 3_000;

const SKIP_SEARCH_DIRS = new Set([".git", "node_modules"]);

const DISCOVERABLE_PROVIDERS: ReadonlyArray<{ readonly id: string; readonly command: string }> = [
  { id: "claude", command: "claude" },
  { id: "codex", command: "codex" },
  { id: "antigravity", command: "antigravity" },
  { id: "opencode", command: "opencode" },
  { id: "copilot", command: "copilot" },
  { id: "cursor", command: "cursor" },
  { id: "pi", command: "pi" },
];

function isInsideRoot(root: string, candidate: string): boolean {
  const rel = NodePath.relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !NodePath.isAbsolute(rel));
}

function toPosixRelative(root: string, fullPath: string): string {
  return NodePath.relative(root, fullPath).split(NodePath.sep).join("/");
}

function assertSafeGitArg(value: string, label: string): void {
  if (value.length === 0 || value.startsWith("-") || value.includes("\0")) {
    throw new Error(`Invalid git ${label}: "${value}"`);
  }
}

function runGit(
  cwd: string,
  args: ReadonlyArray<string>,
  options?: {
    readonly maxBytes?: number;
    readonly env?: Readonly<Record<string, string | undefined>>;
  },
): Promise<{ readonly stdout: string; readonly truncated: boolean }> {
  const maxBytes = options?.maxBytes ?? DEFAULT_MAX_DIFF_BYTES;
  return new Promise((resolve, reject) => {
    const child = NodeChildProcess.spawn("git", [...args], {
      cwd,
      env: options?.env ? { ...process.env, ...options.env } : process.env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      signal: AbortSignal.timeout(GIT_TIMEOUT_MS),
    });
    const stdoutChunks: Array<Buffer> = [];
    const stderrChunks: Array<Buffer> = [];
    let stdoutBytes = 0;
    let truncated = false;

    child.stdout.on("data", (chunk: Buffer) => {
      if (stdoutBytes >= maxBytes) {
        truncated = true;
        return;
      }
      const remaining = maxBytes - stdoutBytes;
      if (chunk.byteLength > remaining) {
        stdoutChunks.push(chunk.subarray(0, remaining));
        stdoutBytes += remaining;
        truncated = true;
      } else {
        stdoutChunks.push(chunk);
        stdoutBytes += chunk.byteLength;
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      stderrChunks.push(chunk);
    });

    child.on("error", (error) => {
      reject(error);
    });

    child.on("close", (code) => {
      if (code !== 0) {
        const errText = Buffer.concat(stderrChunks).toString("utf8").trim();
        reject(new Error(errText || `git ${args[0] ?? ""} exited with code ${code ?? -1}`));
        return;
      }
      resolve({
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        truncated,
      });
    });
  });
}

function runRgSearch(
  root: string,
  query: string,
  maxResults: number,
): Promise<{ readonly matches: Array<FsSearchMatch>; readonly truncated: boolean } | null> {
  return new Promise((resolve) => {
    const args = [
      "--json",
      "--fixed-strings",
      "--smart-case",
      "--no-messages",
      "--glob",
      "!.git",
      "--glob",
      "!node_modules",
      "--",
      query,
      ".",
    ];
    let child: NodeChildProcess.ChildProcessByStdio<null, NodeStream.Readable, null>;
    try {
      child = NodeChildProcess.spawn("rg", args, {
        cwd: root,
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
        signal: AbortSignal.timeout(SEARCH_TIMEOUT_MS),
      });
    } catch {
      resolve(null);
      return;
    }

    const matches: Array<FsSearchMatch> = [];
    let truncated = false;
    let remainder = "";
    let settled = false;

    const finish = (
      result: { readonly matches: Array<FsSearchMatch>; readonly truncated: boolean } | null,
    ) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const processLine = (line: string) => {
      if (line.length === 0 || truncated) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        return;
      }
      if (typeof parsed !== "object" || parsed === null) return;
      const obj = parsed as {
        readonly type?: unknown;
        readonly data?: {
          readonly path?: { readonly text?: unknown };
          readonly line_number?: unknown;
          readonly lines?: { readonly text?: unknown };
        };
      };
      if (obj.type !== "match") return;
      const rawPath = obj.data?.path?.text;
      const lineNumber = obj.data?.line_number;
      const lineText = obj.data?.lines?.text;
      if (typeof rawPath !== "string" || typeof lineNumber !== "number") return;

      if (matches.length >= maxResults) {
        truncated = true;
        try {
          child.kill("SIGTERM");
        } catch {
          // Ignore kill races.
        }
        return;
      }

      const normalizedPath = rawPath
        .replace(/^\.[\\/]/, "")
        .split(NodePath.sep)
        .join("/");
      const cleanedText = (typeof lineText === "string" ? lineText : "")
        .replace(/\r?\n$/, "")
        .slice(0, MAX_SEARCH_LINE_CHARS);
      matches.push({
        path: normalizedPath,
        line: lineNumber,
        text: cleanedText,
      });
    };

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (truncated) return;
      remainder += chunk;
      let newlineIdx = remainder.indexOf("\n");
      while (newlineIdx !== -1) {
        processLine(remainder.slice(0, newlineIdx));
        remainder = remainder.slice(newlineIdx + 1);
        if (truncated) return;
        newlineIdx = remainder.indexOf("\n");
      }
    });

    child.on("error", () => {
      finish(null);
    });

    child.on("close", (code) => {
      if (remainder.length > 0 && !truncated) {
        processLine(remainder);
      }
      if (truncated || code === 0 || code === 1) {
        finish({ matches, truncated });
      } else {
        finish(null);
      }
    });
  });
}

async function fallbackRecursiveSearch(
  root: string,
  query: string,
  maxResults: number,
): Promise<{ readonly matches: Array<FsSearchMatch>; readonly truncated: boolean }> {
  const caseSensitive = query !== query.toLowerCase();
  const needle = caseSensitive ? query : query.toLowerCase();
  const matches: Array<FsSearchMatch> = [];
  let truncated = false;
  let scannedFiles = 0;

  const walk = async (dir: string): Promise<void> => {
    if (truncated || scannedFiles >= MAX_FALLBACK_SCAN_FILES) return;
    let dirents: Array<NodeFS.Dirent>;
    try {
      dirents = await NodeFSP.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    dirents.sort((a, b) => a.name.localeCompare(b.name));

    for (const dirent of dirents) {
      if (truncated || scannedFiles >= MAX_FALLBACK_SCAN_FILES) return;
      if (dirent.isSymbolicLink()) continue;
      const fullPath = NodePath.join(dir, dirent.name);
      if (dirent.isDirectory()) {
        if (SKIP_SEARCH_DIRS.has(dirent.name)) continue;
        await walk(fullPath);
        continue;
      }
      if (!dirent.isFile()) continue;

      scannedFiles += 1;
      let stat: NodeFS.Stats;
      try {
        stat = await NodeFSP.stat(fullPath);
      } catch {
        continue;
      }
      if (stat.size === 0 || stat.size > MAX_FALLBACK_FILE_BYTES) continue;

      let buf: Buffer;
      try {
        buf = await NodeFSP.readFile(fullPath);
      } catch {
        continue;
      }
      // Skip binary files containing NUL bytes in the leading sample.
      const sampleLen = Math.min(buf.byteLength, 8_192);
      if (buf.subarray(0, sampleLen).includes(0)) continue;

      const text = buf.toString("utf8");
      const lines = text.split(/\r?\n/);
      const relPath = toPosixRelative(root, fullPath);
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i]!;
        const haystack = caseSensitive ? line : line.toLowerCase();
        if (!haystack.includes(needle)) continue;
        if (matches.length >= maxResults) {
          truncated = true;
          return;
        }
        matches.push({
          path: relPath,
          line: i + 1,
          text: line.slice(0, MAX_SEARCH_LINE_CHARS),
        });
      }
    }
  };

  await walk(root);
  return { matches, truncated };
}

async function resolveExecutableOnPath(
  command: string,
  pathEnv: string | undefined,
): Promise<string | null> {
  if (!pathEnv) return null;
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Windows PATHEXT resolution depends on host OS.
  const isWin = NodeOS.platform() === "win32";
  const pathExts = isWin
    ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM")
        .split(";")
        .map((ext) => ext.trim())
        .filter((ext) => ext.length > 0)
    : [""];
  const dirs = pathEnv.split(NodePath.delimiter).filter((dir) => dir.length > 0);
  const accessMode = isWin ? NodeFS.constants.F_OK : NodeFS.constants.X_OK;

  for (const dir of dirs) {
    for (const ext of pathExts) {
      const candidate = NodePath.join(dir, ext ? `${command}${ext}` : command);
      try {
        await NodeFSP.access(candidate, accessMode);
        const stat = await NodeFSP.stat(candidate);
        if (stat.isFile()) {
          return candidate;
        }
      } catch {
        // Continue scanning PATH entries.
      }
    }
  }
  return null;
}

function probeBinaryVersion(executablePath: string): Promise<string | null> {
  return new Promise((resolve) => {
    let child: NodeChildProcess.ChildProcessByStdio<null, NodeStream.Readable, NodeStream.Readable>;
    try {
      child = NodeChildProcess.spawn(executablePath, ["--version"], {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        signal: AbortSignal.timeout(PROVIDER_VERSION_TIMEOUT_MS),
      });
    } catch {
      resolve(null);
      return;
    }

    const stdoutChunks: Array<Buffer> = [];
    const stderrChunks: Array<Buffer> = [];
    let totalBytes = 0;
    const maxBytes = 8 * 1024;

    const push = (target: Array<Buffer>, chunk: Buffer) => {
      if (totalBytes >= maxBytes) return;
      const slice = chunk.subarray(0, maxBytes - totalBytes);
      target.push(slice);
      totalBytes += slice.byteLength;
    };

    child.stdout.on("data", (chunk: Buffer) => push(stdoutChunks, chunk));
    child.stderr.on("data", (chunk: Buffer) => push(stderrChunks, chunk));
    child.on("error", () => resolve(null));
    child.on("close", (code) => {
      const combined =
        Buffer.concat(stdoutChunks).toString("utf8").trim() ||
        Buffer.concat(stderrChunks).toString("utf8").trim();
      if (code !== 0 && combined.length === 0) {
        resolve(null);
        return;
      }
      const firstLine = combined
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line.length > 0);
      resolve(firstLine ? firstLine.slice(0, 200) : null);
    });
  });
}

async function pruneEmptyParents(startDir: string, stopRoot: string): Promise<void> {
  let current = startDir;
  while (current !== stopRoot && isInsideRoot(stopRoot, current)) {
    try {
      const entries = await NodeFSP.readdir(current);
      if (entries.length > 0) break;
      await NodeFSP.rmdir(current);
    } catch {
      break;
    }
    const parent = NodePath.dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

export class WorkspaceAbilities {
  readonly #roots: ReadonlyArray<HostWorkspaceRoot>;
  #resolvedRootsPromise: Promise<ReadonlyArray<string>> | null = null;

  constructor(roots: ReadonlyArray<HostWorkspaceRoot>) {
    this.#roots = roots;
  }

  get workspaces(): ReadonlyArray<HostWorkspaceRoot> {
    return this.#roots;
  }

  async #resolvedRoots(): Promise<ReadonlyArray<string>> {
    if (!this.#resolvedRootsPromise) {
      this.#resolvedRootsPromise = Promise.all(
        this.#roots.map(async (root) => {
          try {
            return await NodeFSP.realpath(root.path);
          } catch {
            return NodePath.resolve(root.path);
          }
        }),
      );
    }
    return await this.#resolvedRootsPromise;
  }

  async resolveWorkspaceRoot(workspacePath: string): Promise<string> {
    const candidate = await NodeFSP.realpath(workspacePath).catch(() =>
      NodePath.resolve(workspacePath),
    );
    const roots = await this.#resolvedRoots();
    for (const root of roots) {
      if (isInsideRoot(root, candidate)) {
        return candidate;
      }
    }
    throw new Error(`Workspace path "${workspacePath}" is outside registered Host Runner roots`);
  }

  async #resolveInsideRegisteredRoots(
    baseWorkspaceRoot: string,
    targetPath: string,
    label: string,
  ): Promise<string> {
    if (targetPath.includes("\0") || targetPath.trim().length === 0) {
      throw new Error(`Invalid ${label} path`);
    }
    const resolved = NodePath.isAbsolute(targetPath)
      ? NodePath.resolve(targetPath)
      : NodePath.resolve(baseWorkspaceRoot, targetPath);

    // Canonicalize the nearest existing ancestor so symlinks cannot escape registered roots.
    let probe = resolved;
    let canonical = resolved;
    for (;;) {
      try {
        const realProbe = await NodeFSP.realpath(probe);
        const suffix = NodePath.relative(probe, resolved);
        canonical = suffix ? NodePath.join(realProbe, suffix) : realProbe;
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
        const parent = NodePath.dirname(probe);
        if (parent === probe) break;
        probe = parent;
      }
    }

    const roots = await this.#resolvedRoots();
    for (const root of roots) {
      if (isInsideRoot(root, canonical)) {
        return canonical;
      }
    }
    throw new Error(`${label} path "${targetPath}" escapes registered Host Runner workspace roots`);
  }

  async #resolveInsideWorkspace(
    workspacePath: string,
    relativePath: string,
    options?: { readonly mustExist?: boolean },
  ): Promise<{ readonly root: string; readonly fullPath: string }> {
    const root = await this.resolveWorkspaceRoot(workspacePath);
    if (NodePath.isAbsolute(relativePath) || relativePath.includes("\0")) {
      throw new Error("Invalid relative path");
    }
    const target = NodePath.resolve(root, relativePath);
    if (!isInsideRoot(root, target)) {
      throw new Error(`Path "${relativePath}" escapes workspace root`);
    }
    if (options?.mustExist) {
      const real = await NodeFSP.realpath(target);
      if (!isInsideRoot(root, real)) {
        throw new Error(`Symlink "${relativePath}" escapes workspace root`);
      }
      return { root, fullPath: real };
    }
    // For writes, verify the nearest existing ancestor doesn't escape via symlink.
    let probe = NodePath.dirname(target);
    for (;;) {
      try {
        const realAncestor = await NodeFSP.realpath(probe);
        if (!isInsideRoot(root, realAncestor)) {
          throw new Error(`Target parent "${relativePath}" escapes workspace root`);
        }
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
        const parent = NodePath.dirname(probe);
        if (parent === probe) break;
        probe = parent;
      }
    }
    return { root, fullPath: target };
  }

  async fsList(params: FsListParams): Promise<{ readonly entries: ReadonlyArray<FsListEntry> }> {
    const { root, fullPath } = await this.#resolveInsideWorkspace(
      params.workspacePath,
      params.relativePath ?? ".",
      { mustExist: true },
    );
    const dirents = await NodeFSP.readdir(fullPath, { withFileTypes: true });
    const entries: Array<FsListEntry> = [];
    for (const dirent of dirents) {
      const entryPath = NodePath.join(fullPath, dirent.name);
      const rel = toPosixRelative(root, entryPath);
      let kind: FsListEntry["kind"] = "other";
      let size: number | undefined;
      if (dirent.isDirectory()) {
        kind = "directory";
      } else if (dirent.isSymbolicLink()) {
        kind = "symlink";
      } else if (dirent.isFile()) {
        kind = "file";
        const stat = await NodeFSP.stat(entryPath).catch(() => null);
        if (stat) size = stat.size;
      }
      entries.push({
        name: dirent.name,
        path: rel,
        kind,
        ...(size !== undefined ? { size } : {}),
      });
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    return { entries };
  }

  async fsRead(params: FsReadParams): Promise<{
    readonly content: string;
    readonly truncated: boolean;
    readonly byteLength: number;
  }> {
    const { fullPath } = await this.#resolveInsideWorkspace(
      params.workspacePath,
      params.relativePath,
      { mustExist: true },
    );
    const maxBytes = Math.max(
      1,
      Math.min(params.maxBytes ?? DEFAULT_MAX_READ_BYTES, 4 * 1024 * 1024),
    );
    const handle = await NodeFSP.open(fullPath, "r");
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) {
        throw new Error(`Path "${params.relativePath}" is not a file`);
      }
      const toRead = Math.min(stat.size, maxBytes);
      const buffer = Buffer.alloc(toRead);
      const { bytesRead } = await handle.read(buffer, 0, toRead, 0);
      return {
        content: buffer.subarray(0, bytesRead).toString("utf8"),
        truncated: stat.size > bytesRead,
        byteLength: stat.size,
      };
    } finally {
      await handle.close();
    }
  }

  async fsWrite(params: FsWriteParams): Promise<{ readonly byteLength: number }> {
    const { fullPath } = await this.#resolveInsideWorkspace(
      params.workspacePath,
      params.relativePath,
      { mustExist: false },
    );
    await NodeFSP.mkdir(NodePath.dirname(fullPath), { recursive: true });
    const data = Buffer.from(params.content, "utf8");
    await NodeFSP.writeFile(fullPath, data);
    return { byteLength: data.byteLength };
  }

  async fsSearch(
    params: FsSearchParams,
    options?: { readonly disableRg?: boolean },
  ): Promise<{ readonly matches: ReadonlyArray<FsSearchMatch>; readonly truncated: boolean }> {
    const root = await this.resolveWorkspaceRoot(params.workspacePath);
    const maxResults = Math.max(
      1,
      Math.min(params.maxResults ?? DEFAULT_MAX_SEARCH_RESULTS, MAX_SEARCH_RESULTS_CAP),
    );
    if (!options?.disableRg) {
      const rgResult = await runRgSearch(root, params.query, maxResults);
      if (rgResult !== null) {
        return rgResult;
      }
    }
    return await fallbackRecursiveSearch(root, params.query, maxResults);
  }

  async gitStatus(params: GitStatusParams): Promise<{
    readonly branch: string;
    readonly clean: boolean;
    readonly files: ReadonlyArray<{ readonly path: string; readonly status: string }>;
  }> {
    const root = await this.resolveWorkspaceRoot(params.workspacePath);
    const { stdout } = await runGit(root, ["status", "--porcelain=v1", "-b"]);
    const lines = stdout.split(/\r?\n/).filter((line) => line.length > 0);
    let branch = "HEAD";
    const files: Array<{ readonly path: string; readonly status: string }> = [];
    for (const line of lines) {
      if (line.startsWith("## ")) {
        const header = line.slice(3).trim();
        const dotIdx = header.indexOf("...");
        branch = dotIdx >= 0 ? header.slice(0, dotIdx) : header;
        continue;
      }
      const status = line.slice(0, 2).trim() || "?";
      const filePath = line.slice(3).trim();
      if (filePath) {
        files.push({ path: filePath, status });
      }
    }
    return {
      branch,
      clean: files.length === 0,
      files,
    };
  }

  async gitDiff(params: GitDiffParams): Promise<{
    readonly diff: string;
    readonly truncated: boolean;
  }> {
    const root = await this.resolveWorkspaceRoot(params.workspacePath);
    const args: Array<string> = ["diff"];
    if (params.staged) args.push("--cached");
    if (params.path) {
      await this.#resolveInsideWorkspace(params.workspacePath, params.path, { mustExist: false });
      args.push("--", params.path);
    }
    const { stdout, truncated } = await runGit(root, args, {
      maxBytes: Math.max(1, Math.min(params.maxBytes ?? DEFAULT_MAX_DIFF_BYTES, 4 * 1024 * 1024)),
    });
    return { diff: stdout, truncated };
  }

  async gitBranches(params: GitBranchesParams): Promise<{
    readonly current: string | null;
    readonly branches: ReadonlyArray<string>;
  }> {
    const root = await this.resolveWorkspaceRoot(params.workspacePath);
    const { stdout } = await runGit(root, ["branch", "--format=%(HEAD)%09%(refname:short)"]);
    let current: string | null = null;
    const branches: Array<string> = [];
    for (const line of stdout.split(/\r?\n/)) {
      if (line.length === 0) continue;
      const tabIdx = line.indexOf("\t");
      if (tabIdx < 0) continue;
      const marker = line.slice(0, tabIdx).trim();
      const name = line.slice(tabIdx + 1).trim();
      if (!name) continue;
      branches.push(name);
      if (marker === "*") {
        current = name;
      }
    }
    if (current === null) {
      const unborn = await runGit(root, ["symbolic-ref", "--short", "-q", "HEAD"]).catch(
        () => null,
      );
      const name = unborn?.stdout.trim();
      if (name) current = name;
    }
    return { current, branches };
  }

  async gitWorktreeCreate(params: GitWorktreeCreateParams): Promise<{
    readonly worktreePath: string;
    readonly branch: string;
    readonly headSha: string;
  }> {
    const repoRoot = await this.resolveWorkspaceRoot(params.workspacePath);
    assertSafeGitArg(params.branch, "branch");
    if (params.baseRef !== undefined) {
      assertSafeGitArg(params.baseRef, "baseRef");
    }
    const worktreePath = await this.#resolveInsideRegisteredRoots(
      repoRoot,
      params.worktreePath,
      "Worktree",
    );
    if (worktreePath === repoRoot) {
      throw new Error("Worktree path cannot be the same as the main repository root");
    }

    const branchExists = await runGit(repoRoot, [
      "show-ref",
      "--verify",
      "--quiet",
      `refs/heads/${params.branch}`,
    ])
      .then(() => true)
      .catch(() => false);

    if (branchExists) {
      await runGit(repoRoot, ["worktree", "add", "--", worktreePath, params.branch]);
    } else {
      const args = ["worktree", "add", "-b", params.branch, "--", worktreePath];
      if (params.baseRef !== undefined) {
        args.push(params.baseRef);
      }
      await runGit(repoRoot, args);
    }

    const { stdout: headOut } = await runGit(worktreePath, ["rev-parse", "HEAD"]);
    return {
      worktreePath,
      branch: params.branch,
      headSha: headOut.trim(),
    };
  }

  async gitWorktreeRemove(params: GitWorktreeRemoveParams): Promise<{
    readonly removed: true;
    readonly worktreePath: string;
  }> {
    const repoRoot = await this.resolveWorkspaceRoot(params.workspacePath);
    const worktreePath = await this.#resolveInsideRegisteredRoots(
      repoRoot,
      params.worktreePath,
      "Worktree",
    );
    if (worktreePath === repoRoot) {
      throw new Error("Cannot remove the main repository root as a worktree");
    }
    const args = ["worktree", "remove"];
    if (params.force) args.push("--force");
    args.push("--", worktreePath);
    await runGit(repoRoot, args);
    return {
      removed: true,
      worktreePath,
    };
  }

  async gitCheckpointCapture(params: GitCheckpointCaptureParams): Promise<{
    readonly refName: string;
    readonly commitSha: string;
    readonly treeSha: string;
  }> {
    const repoRoot = await this.resolveWorkspaceRoot(params.workspacePath);
    assertSafeGitArg(params.refName, "refName");
    const fullRefName = params.refName.startsWith("refs/")
      ? params.refName
      : `refs/d7/checkpoints/${params.refName}`;
    if (fullRefName === "HEAD" || fullRefName.startsWith("refs/heads/")) {
      throw new Error(`Checkpoint ref "${fullRefName}" must be an off-branch ref`);
    }
    await runGit(repoRoot, ["check-ref-format", fullRefName]);

    const tmpDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "d7-git-checkpoint-"));
    const tempIndexPath = NodePath.join(tmpDir, "index");
    try {
      const indexEnv = { GIT_INDEX_FILE: tempIndexPath };
      // Starting from a nonexistent temporary index captures the entire working tree + untracked
      // files (respecting .gitignore) without ever touching .git/index or HEAD.
      await runGit(repoRoot, ["add", "-A"], { env: indexEnv });
      const { stdout: treeOut } = await runGit(repoRoot, ["write-tree"], { env: indexEnv });
      const treeSha = treeOut.trim();

      const headSha = await runGit(repoRoot, ["rev-parse", "--verify", "-q", "HEAD"])
        .then(({ stdout }) => stdout.trim() || null)
        .catch(() => null);

      const message = params.message ?? `D7 checkpoint ${fullRefName}`;
      const commitArgs = ["commit-tree", treeSha];
      if (headSha) {
        commitArgs.push("-p", headSha);
      }
      commitArgs.push("-m", message);

      let commitSha: string;
      try {
        const { stdout } = await runGit(repoRoot, commitArgs);
        commitSha = stdout.trim();
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (!/identity unknown|unable to auto-detect/i.test(msg)) {
          throw error;
        }
        const { stdout } = await runGit(repoRoot, commitArgs, {
          env: {
            GIT_AUTHOR_NAME: "Dockyard 7",
            GIT_AUTHOR_EMAIL: "checkpoint@d7.local",
            GIT_COMMITTER_NAME: "Dockyard 7",
            GIT_COMMITTER_EMAIL: "checkpoint@d7.local",
          },
        });
        commitSha = stdout.trim();
      }

      await runGit(repoRoot, ["update-ref", fullRefName, commitSha]);
      return {
        refName: fullRefName,
        commitSha,
        treeSha,
      };
    } finally {
      await NodeFSP.rm(tmpDir, { recursive: true, force: true });
    }
  }

  async gitCheckpointRestore(params: GitCheckpointRestoreParams): Promise<{
    readonly restored: true;
    readonly commitSha: string;
  }> {
    const repoRoot = await this.resolveWorkspaceRoot(params.workspacePath);
    assertSafeGitArg(params.commitSha, "commitSha");
    const { stdout: verifiedOut } = await runGit(repoRoot, [
      "rev-parse",
      "--verify",
      `${params.commitSha}^{commit}`,
    ]);
    const commitSha = verifiedOut.trim();

    const tmpDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "d7-git-restore-"));
    const curIndexPath = NodePath.join(tmpDir, "cur-index");
    const targetIndexPath = NodePath.join(tmpDir, "target-index");
    try {
      // Enumerate current non-ignored working-tree files using an isolated temporary index.
      await runGit(repoRoot, ["add", "-A"], { env: { GIT_INDEX_FILE: curIndexPath } });
      const { stdout: curFilesRaw } = await runGit(repoRoot, ["ls-files", "-z"], {
        env: { GIT_INDEX_FILE: curIndexPath },
        maxBytes: 16 * 1024 * 1024,
      });
      const { stdout: targetFilesRaw } = await runGit(
        repoRoot,
        ["ls-tree", "-r", "--name-only", "-z", commitSha],
        { maxBytes: 16 * 1024 * 1024 },
      );

      const targetFiles = new Set(targetFilesRaw.split("\0").filter((p) => p.length > 0));
      const currentFiles = curFilesRaw.split("\0").filter((p) => p.length > 0);

      // Remove working-tree files that did not exist in the checkpoint snapshot.
      for (const relPath of currentFiles) {
        if (targetFiles.has(relPath)) continue;
        const fullPath = NodePath.resolve(repoRoot, relPath);
        if (!isInsideRoot(repoRoot, fullPath)) continue;
        await NodeFSP.unlink(fullPath).catch(() => undefined);
        await pruneEmptyParents(NodePath.dirname(fullPath), repoRoot);
      }

      // Materialize checkpoint tree into the working tree via a temporary index without touching
      // HEAD or the user's real .git/index.
      const targetEnv = { GIT_INDEX_FILE: targetIndexPath };
      await runGit(repoRoot, ["read-tree", commitSha], { env: targetEnv });
      await runGit(repoRoot, ["checkout-index", "-a", "-f"], { env: targetEnv });

      return {
        restored: true,
        commitSha,
      };
    } finally {
      await NodeFSP.rm(tmpDir, { recursive: true, force: true });
    }
  }

  async discoverProviders(options?: {
    readonly pathEnv?: string;
  }): Promise<ReadonlyArray<DiscoveredHostProvider>> {
    const pathEnv = options?.pathEnv ?? process.env.PATH;
    return await Promise.all(
      DISCOVERABLE_PROVIDERS.map(async (provider): Promise<DiscoveredHostProvider> => {
        const resolvedPath = await resolveExecutableOnPath(provider.command, pathEnv);
        if (!resolvedPath) {
          return {
            id: provider.id,
            command: provider.command,
            installed: false,
            resolvedPath: null,
            version: null,
          };
        }
        const version = await probeBinaryVersion(resolvedPath);
        return {
          id: provider.id,
          command: provider.command,
          installed: true,
          resolvedPath,
          version,
        };
      }),
    );
  }
}
