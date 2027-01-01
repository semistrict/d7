// oxlint-disable effecttsgo/node-builtin-import -- Host Runner is a standalone Node daemon for local checkout abilities.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import type {
  FsListEntry,
  FsListParams,
  FsReadParams,
  FsWriteParams,
  GitDiffParams,
  GitStatusParams,
  HostWorkspaceRoot,
} from "@t3tools/contracts/hostRunner";

const DEFAULT_MAX_READ_BYTES = 256 * 1024;
const DEFAULT_MAX_DIFF_BYTES = 512 * 1024;
const GIT_TIMEOUT_MS = 15_000;

function isInsideRoot(root: string, candidate: string): boolean {
  const rel = NodePath.relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !NodePath.isAbsolute(rel));
}

function runGit(
  cwd: string,
  args: ReadonlyArray<string>,
  maxBytes = DEFAULT_MAX_DIFF_BYTES,
): Promise<{ readonly stdout: string; readonly truncated: boolean }> {
  return new Promise((resolve, reject) => {
    const child = NodeChildProcess.spawn("git", [...args], {
      cwd,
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
      const rel = NodePath.relative(root, entryPath).split(NodePath.sep).join("/");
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
    const { stdout, truncated } = await runGit(
      root,
      args,
      Math.max(1, Math.min(params.maxBytes ?? DEFAULT_MAX_DIFF_BYTES, 4 * 1024 * 1024)),
    );
    return { diff: stdout, truncated };
  }
}
