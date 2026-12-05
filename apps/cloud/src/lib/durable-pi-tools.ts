import type { Workspace } from "@cloudflare/computer";
import { defineExtension, defineTool, section, type Extension } from "@earendil-works/pi-durable";
import { int, lit, obj, opt, str, union } from "@earendil-works/pi-schema";
import { Bash, getCommandNames, type IFileSystem } from "just-bash";

export const WORKSPACE_SYNC_EXCLUDES = new Set([
  "node_modules",
  "target",
  "build",
  "out",
  "vendor",
  "coverage",
  ".venv",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".go",
  "go-build",
  ".next",
  ".nuxt",
  ".turbo",
  "dist",
  ".wrangler",
  ".cloudflare",
  ".cache",
]);

const SHELL_KEYWORDS_AND_BUILTINS = new Set([
  "if",
  "then",
  "else",
  "elif",
  "fi",
  "for",
  "in",
  "while",
  "until",
  "do",
  "done",
  "case",
  "esac",
  "function",
  "select",
  "time",
  "!",
  "{",
  "}",
  "[[",
  "]]",
  "[",
  "test",
  "true",
  "false",
  "cd",
  "pwd",
  "echo",
  "printf",
  "export",
  "unset",
  "local",
  "readonly",
  "declare",
  "typeset",
  "set",
  "shopt",
  "shift",
  "return",
  "exit",
  "break",
  "continue",
  "eval",
  "exec",
  "source",
  ".",
  "read",
  "alias",
  "unalias",
  "type",
  "command",
  "builtin",
  "which",
  "trap",
  "wait",
  "jobs",
  "bg",
  "fg",
  "kill",
  "umask",
  "let",
  "getopts",
  "mapfile",
  "readarray",
  "pushd",
  "popd",
  "dirs",
  ":",
  "git",
]);

const JUST_BASH_BUILTINS: ReadonlySet<string> = new Set([
  ...getCommandNames(),
  ...SHELL_KEYWORDS_AND_BUILTINS,
]);

/** Commands that always require a real Linux container (network, native toolchains, package managers, git hooks/push). */
const ALWAYS_CONTAINER_COMMANDS = new Set([
  "node",
  "npm",
  "npx",
  "pnpm",
  "pnpx",
  "yarn",
  "bun",
  "bunx",
  "deno",
  "vp",
  "vpr",
  "vite",
  "vitest",
  "tsc",
  "tsx",
  "esbuild",
  "python",
  "python3",
  "pip",
  "pip3",
  "uv",
  "pytest",
  "poetry",
  "cargo",
  "rustc",
  "rustup",
  "go",
  "gcc",
  "g++",
  "clang",
  "make",
  "cmake",
  "ninja",
  "curl",
  "wget",
  "ssh",
  "scp",
  "rsync",
  "gh",
  "rg",
  "fd",
  "sqlite3",
  "psql",
  "docker",
  "tmux",
  "apt",
  "apt-get",
  "dpkg",
  "sudo",
  "playwright",
  "chromium",
]);

export type BashRuntimePreference = "auto" | "just-bash" | "container";

export interface BashEscalationDecision {
  readonly escalate: boolean;
  readonly reason: string;
}

/**
 * Extracts leading command tokens from a shell script segment list so we can decide before
 * running whether `just-bash` can handle it natively in the DO or whether it needs a Linux container.
 */
function extractLeadingCommands(command: string): Array<string> {
  const found: Array<string> = [];
  // Strip single- and double-quoted string bodies before splitting on control operators.
  const stripped = command.replace(/'[^']*'/g, " '' ").replace(/"(?:\\.|[^"\\])*"/g, ' "" ');
  const segments = stripped.split(/(?:&&|\|\||[;|\n&])/);
  for (const rawSeg of segments) {
    const tokens = rawSeg
      .trim()
      .split(/\s+/)
      .filter((tok) => tok.length > 0 && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok));
    for (const tok of tokens) {
      if (
        tok === "!" ||
        tok === "time" ||
        tok === "command" ||
        tok === "builtin" ||
        tok === "exec" ||
        tok === "if" ||
        tok === "elif" ||
        tok === "while" ||
        tok === "until" ||
        tok === "then" ||
        tok === "else" ||
        tok === "do" ||
        tok === "{"
      ) {
        continue;
      }
      if (tok.startsWith("#")) break;
      // Normalize path-qualified binaries like `/usr/bin/node` -> `node`
      const base = tok.includes("/") ? (tok.split("/").at(-1) ?? tok) : tok;
      if (base) {
        found.push(base);
      }
      break;
    }
  }
  return found;
}

export function shouldEscalateBashToContainer(
  command: string,
  preference: BashRuntimePreference = "auto",
): BashEscalationDecision {
  if (preference === "container") {
    return { escalate: true, reason: "explicit-container" };
  }
  if (preference === "just-bash") {
    return { escalate: false, reason: "explicit-just-bash" };
  }
  const trimmed = command.trim();
  if (!trimmed) {
    return { escalate: false, reason: "empty" };
  }
  // Subshell invocations like `$(npm ...)` or local script execution `./script.sh`
  if (/(?:^|\s)\.\/[^\s]+/.test(trimmed)) {
    return { escalate: true, reason: "local-executable" };
  }

  const cmds = extractLeadingCommands(trimmed);
  for (const cmd of cmds) {
    if (ALWAYS_CONTAINER_COMMANDS.has(cmd)) {
      return { escalate: true, reason: `native-binary:${cmd}` };
    }
    if (!JUST_BASH_BUILTINS.has(cmd)) {
      return { escalate: true, reason: `non-builtin:${cmd}` };
    }
  }
  return { escalate: false, reason: "just-bash-compatible" };
}

export function resolveWorkspacePath(workspaceRoot: string, inputPath: string): string {
  const root = workspaceRoot.replace(/\/+$/, "") || "/workspace";
  const raw = inputPath.trim();
  const joined = raw.startsWith("/") ? raw : `${root}/${raw}`;
  const parts: Array<string> = [];
  for (const seg of joined.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      parts.pop();
    } else {
      parts.push(seg);
    }
  }
  const normalized = `/${parts.join("/")}`;
  if (
    normalized !== root &&
    !normalized.startsWith(`${root}/`) &&
    !normalized.startsWith("/workspace/")
  ) {
    throw new Error(`Path "${inputPath}" escapes the workspace root "${root}".`);
  }
  return normalized;
}

export function isExcludedSyncPath(relPath: string): boolean {
  const parts = relPath.split("/").filter(Boolean);
  for (const part of parts) {
    if (WORKSPACE_SYNC_EXCLUDES.has(part)) return true;
  }
  return false;
}

export interface HybridBashResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
  readonly backend: "just-bash" | "container" | "browser-unkernel";
  readonly escalated: boolean;
  readonly escalationReason: string | null;
}

export interface DurablePiToolHost {
  getWorkspace(): Workspace;
  getWorkspaceRoot(): string;
  getRepoInfo(): { readonly repoFullName: string | null; readonly defaultBranch: string };
  hasContainerBackend(): boolean;
  hasBrowserSandbox?(): boolean;
  callBrowserSandbox?<T = unknown>(
    tool: string,
    args: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<T>;
  execInContainer(input: {
    readonly command: string;
    readonly cwd: string;
    readonly timeoutMs?: number;
  }): Promise<{ readonly stdout: string; readonly stderr: string; readonly exitCode: number }>;
  onWorkspaceMutated(): void;
}

const MAX_TOOL_OUTPUT_CHARS = 32_000;

function truncateToolOutput(text: string): { readonly text: string; readonly truncated: boolean } {
  if (text.length <= MAX_TOOL_OUTPUT_CHARS) {
    return { text, truncated: false };
  }
  const head = text.slice(0, MAX_TOOL_OUTPUT_CHARS);
  return {
    text: `${head}\n... [truncated ${text.length - MAX_TOOL_OUTPUT_CHARS} chars]`,
    truncated: true,
  };
}

/**
 * Runs a shell command using `just-bash` directly inside the Durable Object over the
 * `@cloudflare/computer` SQLite VFS, escalating lazily to the attached Cloudflare Container
 * only when native Linux binaries, package managers, or build/test toolchains are needed.
 */
export async function runHybridBash(
  host: DurablePiToolHost,
  input: {
    readonly command: string;
    readonly cwd?: string;
    readonly runtime?: BashRuntimePreference;
    readonly timeoutMs?: number;
  },
): Promise<HybridBashResult> {
  const root = host.getWorkspaceRoot();
  const cwd = input.cwd ? resolveWorkspacePath(root, input.cwd) : root;
  const preference = input.runtime ?? "auto";

  // Browser unkernel + cladefs fast path: full Linux VM running in the user's browser tab.
  // Handles both "auto" and "container" so bash and structured file tools never split across two VMs.
  if (preference !== "just-bash" && host.hasBrowserSandbox?.() && host.callBrowserSandbox) {
    const res = await host.callBrowserSandbox<{
      readonly stdout: string;
      readonly stderr: string;
      readonly exitCode: number;
    }>(
      "bash",
      {
        command: input.command,
        cwd,
        ...(input.timeoutMs ? { timeoutMs: input.timeoutMs } : {}),
      },
      input.timeoutMs ? input.timeoutMs + 10_000 : 130_000,
    );
    host.onWorkspaceMutated();
    return {
      stdout: res.stdout,
      stderr: res.stderr,
      exitCode: res.exitCode,
      backend: "browser-unkernel",
      escalated: false,
      escalationReason: null,
    };
  }

  const decision = shouldEscalateBashToContainer(input.command, preference);

  if (decision.escalate && host.hasContainerBackend()) {
    const res = await host.execInContainer({
      command: input.command,
      cwd,
      ...(input.timeoutMs ? { timeoutMs: input.timeoutMs } : {}),
    });
    host.onWorkspaceMutated();
    return {
      stdout: res.stdout,
      stderr: res.stderr,
      exitCode: res.exitCode,
      backend: "container",
      escalated: true,
      escalationReason: decision.reason,
    };
  }

  // Fast path: execute directly in DO via `just-bash` + `@cloudflare/computer` SQLite VFS + git
  const workspace = host.getWorkspace();
  await workspace.fs.mkdir(cwd, { recursive: true }).catch(() => {});
  const fs = workspace.fs;
  const workspaceFsProxy = {
    readFile: fs.readFile.bind(fs),
    stat: fs.stat.bind(fs),
    lstat: fs.lstat.bind(fs),
    readdir: fs.readdir.bind(fs),
    find: fs.find.bind(fs),
    ls: fs.ls.bind(fs),
    grep: fs.grep.bind(fs),
    readlink: fs.readlink.bind(fs),
    writeFile: fs.writeFile.bind(fs),
    mkdir: fs.mkdir.bind(fs),
    rm: fs.rm.bind(fs),
    chmod: fs.chmod.bind(fs),
    symlink: fs.symlink.bind(fs),
    rename: fs.rename.bind(fs),
    exists: async (p: string) => {
      try {
        await fs.stat(p);
        return true;
      } catch {
        return false;
      }
    },
    statOrNull: async (p: string) => {
      try {
        return await fs.stat(p);
      } catch {
        return null;
      }
    },
    lstatOrNull: async (p: string) => {
      try {
        return await fs.lstat(p);
      } catch {
        return null;
      }
    },
  };
  const { defineGitCommand, WorkspaceFsAdapter } =
    await import("@cloudflare/computer/backends/worker-shell");
  const adapter = new WorkspaceFsAdapter(workspaceFsProxy);
  const bash = new Bash({
    fs: adapter as unknown as IFileSystem,
    cwd,
    customCommands: [defineGitCommand(workspace)],
  });

  let jbRes: { stdout: string; stderr: string; exitCode: number };
  try {
    const executed = await bash.exec(input.command);
    jbRes = {
      stdout: executed.stdout ?? "",
      stderr: executed.stderr ?? "",
      exitCode: executed.exitCode ?? 0,
    };
  } catch (err) {
    if (preference !== "just-bash" && host.hasContainerBackend()) {
      const res = await host.execInContainer({
        command: input.command,
        cwd,
        ...(input.timeoutMs ? { timeoutMs: input.timeoutMs } : {}),
      });
      host.onWorkspaceMutated();
      return {
        stdout: res.stdout,
        stderr: res.stderr,
        exitCode: res.exitCode,
        backend: "container",
        escalated: true,
        escalationReason: `just-bash-error:${err instanceof Error ? err.message.slice(0, 80) : "error"}`,
      };
    }
    throw err;
  }

  // Reactive escalation fallback: if just-bash hit `command not found` (127), retry in container
  if (
    jbRes.exitCode === 127 &&
    preference !== "just-bash" &&
    host.hasContainerBackend() &&
    /command not found|not found/i.test(jbRes.stderr)
  ) {
    const res = await host.execInContainer({
      command: input.command,
      cwd,
      ...(input.timeoutMs ? { timeoutMs: input.timeoutMs } : {}),
    });
    host.onWorkspaceMutated();
    return {
      stdout: res.stdout,
      stderr: res.stderr,
      exitCode: res.exitCode,
      backend: "container",
      escalated: true,
      escalationReason: "just-bash-exit-127",
    };
  }

  host.onWorkspaceMutated();
  return {
    stdout: jbRes.stdout,
    stderr: jbRes.stderr,
    exitCode: jbRes.exitCode,
    backend: "just-bash",
    escalated: false,
    escalationReason: decision.escalate && !host.hasContainerBackend() ? "no-container" : null,
  };
}

/**
 * Registers the coding toolset (`read`, `write`, `edit`, `ls`, `find`, `grep`, `bash`)
 * and workspace system prompt section as a `pi-durable` Extension.
 */
export function createDurablePiExtension(host: DurablePiToolHost): Extension {
  const readTool = defineTool({
    name: "read",
    description:
      "Read a text file from the workspace (line-numbered). Runs directly on Durable Object storage with zero container overhead.",
    replay: "safe",
    parameters: obj({
      path: str({
        description: "File path relative to workspace root or absolute under /workspace.",
      }),
      offset: opt(int({ description: "1-based starting line number (default: 1).", minimum: 1 })),
      limit: opt(
        int({ description: "Maximum number of lines to return (default: 200).", minimum: 1 }),
      ),
    }),
    async execute(args) {
      const absPath = resolveWorkspacePath(host.getWorkspaceRoot(), args.path);
      if (host.hasBrowserSandbox?.() && host.callBrowserSandbox) {
        try {
          const res = await host.callBrowserSandbox<{
            readonly text: string;
            readonly totalLines: number;
          }>("read", {
            path: absPath,
            ...(args.offset !== undefined ? { offset: args.offset } : {}),
            ...(args.limit !== undefined ? { limit: args.limit } : {}),
          });
          const { text } = truncateToolOutput(res.text);
          return {
            output: [{ type: "text", text }],
            details: { path: absPath, totalLines: res.totalLines },
          };
        } catch (err) {
          return {
            output: [
              {
                type: "text",
                text: `Failed to read ${absPath}: ${err instanceof Error ? err.message : String(err)}`,
              },
            ],
            isError: true,
          };
        }
      }
      const ws = host.getWorkspace();
      try {
        const content = await ws.fs.readFile(absPath, "utf8");
        const lines = content.split("\n");
        const startIdx = Math.max(0, (args.offset ?? 1) - 1);
        const count = Math.min(lines.length - startIdx, args.limit ?? 200);
        const slice = lines.slice(startIdx, startIdx + Math.max(0, count));
        const numbered = slice.map((line, i) => `${startIdx + i + 1}: ${line}`).join("\n");
        const { text } = truncateToolOutput(
          `File: ${absPath} (lines ${startIdx + 1}-${startIdx + slice.length} of ${lines.length})\n${numbered}`,
        );
        return {
          output: [{ type: "text", text }],
          details: { path: absPath, totalLines: lines.length },
        };
      } catch (err) {
        return {
          output: [
            {
              type: "text",
              text: `Failed to read ${absPath}: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        };
      }
    },
  });

  const writeTool = defineTool({
    name: "write",
    description:
      "Create or overwrite a file in the workspace (creates parent directories automatically).",
    replay: "unsafe",
    parameters: obj({
      path: str({
        description: "File path relative to workspace root or absolute under /workspace.",
      }),
      content: str({ description: "Complete UTF-8 file contents to write." }),
    }),
    async execute(args) {
      const absPath = resolveWorkspacePath(host.getWorkspaceRoot(), args.path);
      if (host.hasBrowserSandbox?.() && host.callBrowserSandbox) {
        const res = await host.callBrowserSandbox<{
          readonly bytes: number;
          readonly lines: number;
          readonly additions: number;
          readonly deletions: number;
          readonly created: boolean;
        }>("write", { path: absPath, content: args.content });
        host.onWorkspaceMutated();
        return {
          output: [
            {
              type: "text",
              text: `Wrote ${absPath} (${res.bytes} bytes, ${res.lines} lines).`,
            },
          ],
          details: {
            path: absPath,
            additions: res.additions,
            deletions: res.deletions,
            created: res.created,
          },
        };
      }
      const ws = host.getWorkspace();
      const parent = absPath.slice(0, absPath.lastIndexOf("/")) || "/";
      if (parent !== "/") {
        await ws.fs.mkdir(parent, { recursive: true });
      }
      const prev = await ws.fs.readFile(absPath, "utf8").catch(() => null);
      await ws.fs.writeFile(absPath, args.content);
      host.onWorkspaceMutated();
      const newLines = args.content.split("\n").length;
      const prevLines = prev === null ? 0 : prev.split("\n").length;
      return {
        output: [
          {
            type: "text",
            text: `Wrote ${absPath} (${args.content.length} bytes, ${newLines} lines).`,
          },
        ],
        details: {
          path: absPath,
          additions: Math.max(0, newLines - prevLines),
          deletions: Math.max(0, prevLines - newLines),
          created: prev === null,
        },
      };
    },
  });

  const editTool = defineTool({
    name: "edit",
    description:
      "Replace an exact target substring in a workspace file. Fails if the target is not found.",
    replay: "unsafe",
    parameters: obj({
      path: str({
        description: "File path relative to workspace root or absolute under /workspace.",
      }),
      oldText: str({ description: "Exact existing text to replace." }),
      newText: str({ description: "Replacement text." }),
      replaceAll: opt(
        union([lit(true), lit(false)], {
          description:
            "Replace every occurrence instead of requiring a unique match (default: false).",
        }),
      ),
    }),
    async execute(args) {
      const absPath = resolveWorkspacePath(host.getWorkspaceRoot(), args.path);
      if (host.hasBrowserSandbox?.() && host.callBrowserSandbox) {
        try {
          const res = await host.callBrowserSandbox<{
            readonly replacements: number;
            readonly additions: number;
            readonly deletions: number;
          }>("edit", {
            path: absPath,
            oldText: args.oldText,
            newText: args.newText,
            ...(args.replaceAll !== undefined ? { replaceAll: args.replaceAll } : {}),
          });
          host.onWorkspaceMutated();
          return {
            output: [
              {
                type: "text",
                text: `Updated ${absPath} (${res.replacements} replacement${res.replacements === 1 ? "" : "s"}).`,
              },
            ],
            details: {
              path: absPath,
              oldStr: args.oldText,
              newStr: args.newText,
              additions: res.additions,
              deletions: res.deletions,
            },
          };
        } catch (err) {
          return {
            output: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
            isError: true,
          };
        }
      }
      const ws = host.getWorkspace();
      const existing = await ws.fs.readFile(absPath, "utf8").catch(() => null);
      if (existing === null) {
        return {
          output: [{ type: "text", text: `File not found: ${absPath}` }],
          isError: true,
        };
      }
      if (!existing.includes(args.oldText)) {
        return {
          output: [{ type: "text", text: `Target text not found in ${absPath}.` }],
          isError: true,
        };
      }
      const occurrences = existing.split(args.oldText).length - 1;
      if (!args.replaceAll && occurrences > 1) {
        return {
          output: [
            {
              type: "text",
              text: `Target text appears ${occurrences} times in ${absPath}. Provide more surrounding context or set replaceAll=true.`,
            },
          ],
          isError: true,
        };
      }
      const next = args.replaceAll
        ? existing.replaceAll(args.oldText, args.newText)
        : existing.replace(args.oldText, args.newText);
      await ws.fs.writeFile(absPath, next);
      host.onWorkspaceMutated();
      const oldLines = args.oldText.split("\n").length;
      const newLines = args.newText.split("\n").length;
      return {
        output: [
          {
            type: "text",
            text: `Updated ${absPath} (${args.replaceAll ? occurrences : 1} replacement${occurrences === 1 ? "" : "s"}).`,
          },
        ],
        details: {
          path: absPath,
          oldStr: args.oldText,
          newStr: args.newText,
          additions: newLines,
          deletions: oldLines,
        },
      };
    },
  });

  const lsTool = defineTool({
    name: "ls",
    description: "List directory entries in the workspace.",
    replay: "safe",
    parameters: obj({
      path: opt(str({ description: "Directory path (defaults to workspace root)." })),
    }),
    async execute(args) {
      const absPath = resolveWorkspacePath(host.getWorkspaceRoot(), args.path ?? ".");
      if (host.hasBrowserSandbox?.() && host.callBrowserSandbox) {
        try {
          const res = await host.callBrowserSandbox<{
            readonly text: string;
            readonly count: number;
          }>("ls", { path: absPath });
          return {
            output: [{ type: "text", text: res.text || "(empty directory)" }],
            details: { path: absPath, count: res.count },
          };
        } catch (err) {
          return {
            output: [
              {
                type: "text",
                text: `Failed to list ${absPath}: ${err instanceof Error ? err.message : String(err)}`,
              },
            ],
            isError: true,
          };
        }
      }
      const ws = host.getWorkspace();
      try {
        const entries = await ws.fs.readdir(absPath);
        const lines = entries
          .filter((e) => e.name !== ".git")
          .map((e) => `${e.isDirectory ? "d" : e.isSymbolicLink ? "l" : "-"} ${e.name}`)
          .sort();
        return {
          output: [{ type: "text", text: lines.join("\n") || "(empty directory)" }],
          details: { path: absPath, count: lines.length },
        };
      } catch (err) {
        return {
          output: [
            {
              type: "text",
              text: `Failed to list ${absPath}: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        };
      }
    },
  });

  const findTool = defineTool({
    name: "find",
    description: "Find files and directories matching a glob pattern inside the workspace.",
    replay: "safe",
    parameters: obj({
      path: opt(str({ description: "Directory to search (defaults to workspace root)." })),
      pattern: opt(str({ description: "Optional glob pattern such as '*.ts' or '**/*.json'." })),
      limit: opt(int({ description: "Maximum entries to return (default: 100).", minimum: 1 })),
    }),
    async execute(args) {
      const absPath = resolveWorkspacePath(host.getWorkspaceRoot(), args.path ?? ".");
      if (host.hasBrowserSandbox?.() && host.callBrowserSandbox) {
        const res = await host.callBrowserSandbox<{
          readonly text: string;
          readonly count: number;
        }>("find", {
          path: absPath,
          ...(args.pattern ? { pattern: args.pattern } : {}),
          ...(args.limit !== undefined ? { limit: args.limit } : {}),
        });
        return {
          output: [{ type: "text", text: res.text || "(no matches)" }],
          details: {
            path: absPath,
            pattern: args.pattern ?? null,
            count: res.count,
          },
        };
      }
      const ws = host.getWorkspace();
      const found = await ws.fs.find(absPath, args.pattern, {
        limit: Math.min(args.limit ?? 100, 500),
        exclude: [".git/**", "node_modules/**", "target/**", ".venv/**", "dist/**"],
      });
      const text = found
        .map((entry) => `${entry.type === "dir" ? "[dir] " : ""}${entry.path}`)
        .join("\n");
      return {
        output: [{ type: "text", text: text || "(no matches)" }],
        details: { path: absPath, pattern: args.pattern ?? null, count: found.length },
      };
    },
  });

  const grepTool = defineTool({
    name: "grep",
    description:
      "Search file contents in the workspace using literal or regular expression patterns.",
    replay: "safe",
    parameters: obj({
      pattern: str({ description: "Search string or regular expression." }),
      path: opt(str({ description: "File or directory path (defaults to workspace root)." })),
      regex: opt(union([lit(true), lit(false)], { description: "Interpret pattern as regex." })),
      ignoreCase: opt(union([lit(true), lit(false)], { description: "Case-insensitive search." })),
      limit: opt(int({ description: "Maximum matches to return (default: 80).", minimum: 1 })),
    }),
    async execute(args) {
      const absPath = resolveWorkspacePath(host.getWorkspaceRoot(), args.path ?? ".");
      if (host.hasBrowserSandbox?.() && host.callBrowserSandbox) {
        const res = await host.callBrowserSandbox<{
          readonly text: string;
          readonly matchCount: number;
        }>("grep", {
          pattern: args.pattern,
          path: absPath,
          ...(args.regex !== undefined ? { regex: args.regex } : {}),
          ...(args.ignoreCase !== undefined ? { ignoreCase: args.ignoreCase } : {}),
          ...(args.limit !== undefined ? { limit: args.limit } : {}),
        });
        const { text } = truncateToolOutput(res.text || "(no matches)");
        return {
          output: [{ type: "text", text }],
          details: {
            pattern: args.pattern,
            path: absPath,
            matchCount: res.matchCount,
          },
        };
      }
      const ws = host.getWorkspace();
      const matches = await ws.fs.grep(args.pattern, absPath, {
        ...(args.regex !== undefined ? { regex: args.regex } : {}),
        ...(args.ignoreCase !== undefined ? { ignoreCase: args.ignoreCase } : {}),
        limit: Math.min(args.limit ?? 80, 300),
        exclude: [".git/**", "node_modules/**", "target/**", ".venv/**", "dist/**"],
      });
      const lines = matches.map((m) => `${m.path}:${m.line}: ${m.text}`);
      const { text } = truncateToolOutput(lines.join("\n") || "(no matches)");
      return {
        output: [{ type: "text", text }],
        details: {
          pattern: args.pattern,
          path: absPath,
          matchCount: matches.length,
        },
      };
    },
  });

  const bashTool = defineTool({
    name: "bash",
    description:
      "Execute a shell command in the workspace. Fast built-in commands (cat, grep, sed, awk, jq, find, git, pipes, scripts) run instantly via just-bash inside the Durable Object with zero container startup. Commands needing native Linux binaries (node, npm, pnpm, python, cargo, tsc, tests, curl, etc.) automatically escalate to an on-demand Linux container with the workspace synced.",
    replay: "unsafe",
    parameters: obj({
      command: str({ description: "Shell command to execute." }),
      cwd: opt(str({ description: "Working directory (defaults to workspace root)." })),
      runtime: opt(
        union([lit("auto"), lit("just-bash"), lit("container")], {
          description:
            "Execution backend: 'auto' (default, uses just-bash and escalates to container when needed), 'just-bash', or 'container'.",
        }),
      ),
      timeoutMs: opt(int({ description: "Optional timeout in milliseconds.", minimum: 1000 })),
    }),
    async execute(args) {
      const res = await runHybridBash(host, {
        command: args.command,
        ...(args.cwd ? { cwd: args.cwd } : {}),
        ...(args.runtime ? { runtime: args.runtime } : {}),
        ...(args.timeoutMs ? { timeoutMs: args.timeoutMs } : {}),
      });
      const combined = [
        res.stdout ? res.stdout.trimEnd() : "",
        res.stderr
          ? res.stdout
            ? `\n[stderr]\n${res.stderr.trimEnd()}`
            : res.stderr.trimEnd()
          : "",
      ]
        .filter(Boolean)
        .join("\n");
      const { text } = truncateToolOutput(combined || `(exit ${res.exitCode})`);
      return {
        output: [{ type: "text", text }],
        isError: res.exitCode !== 0,
        details: {
          command: args.command,
          exitCode: res.exitCode,
          backend: res.backend,
          escalated: res.escalated,
          escalationReason: res.escalationReason,
        },
      };
    },
  });

  const workspaceSection = section("workspace", () => {
    const root = host.getWorkspaceRoot();
    const repo = host.getRepoInfo();
    const usingBrowserUnkernel = Boolean(host.hasBrowserSandbox?.());
    const lines = [
      usingBrowserUnkernel
        ? "You are a coding agent running inside Dockyard 7 (T3 Code Cloud) backed by a live browser-side unkernel Linux VM with cladefs persistent storage."
        : "You are a coding agent running inside Dockyard 7 (T3 Code Cloud) on a Cloudflare Durable Object powered by Pi Durable and @cloudflare/computer.",
      `Workspace root: ${root}`,
      ...(repo.repoFullName
        ? [`GitHub repository: ${repo.repoFullName} (default branch: ${repo.defaultBranch})`]
        : ["Workspace mode: scratch workspace (no remote repository configured yet)."]),
      "Prefer the structured file tools (read, write, edit, ls, find, grep) for inspecting and editing files.",
      usingBrowserUnkernel
        ? "The bash tool runs inside the user's browser unkernel Linux VM (with persistent ext4 /workspace synced to cladefs, outbound TCP via Wisp, and zero-secret `gh` + `git` auth via Dockyard broker host commands)."
        : "The bash tool runs lightweight Unix utilities and git directly inside the Durable Object via just-bash, and automatically escalates to an on-demand Linux container when you run native toolchains (node, npm, pnpm, python, cargo, compilers, test runners).",
    ];
    return lines.join("\n");
  });

  return defineExtension({
    name: "dockyard.durable-pi",
    tools: [readTool, writeTool, editTool, lsTool, findTool, grepTool, bashTool],
    sections: [workspaceSection],
  });
}
