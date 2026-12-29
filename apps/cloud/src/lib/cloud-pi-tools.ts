import { defineExtension, defineTool, section, type Extension } from "@earendil-works/pi-durable";
import { int, lit, obj, opt, str, union } from "@earendil-works/pi-schema";
import type { DoAgentToolExec } from "../../../server/src/cloudflare/doAgentLoop.ts";

const DEFAULT_WORKSPACE_ROOT = "/home/agent/workspace";
const MAX_TOOL_OUTPUT_CHARS = 32_000;
const BASE64_WRITE_CHUNK_CHARS = 48_000;

function utf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function base64ToUtf8(b64: string): string {
  const bin = atob(b64.replace(/\s+/g, ""));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    bytes[i] = bin.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

function truncateOutput(text: string): string {
  if (text.length <= MAX_TOOL_OUTPUT_CHARS) return text;
  return `${text.slice(0, MAX_TOOL_OUTPUT_CHARS)}\n... [truncated ${text.length - MAX_TOOL_OUTPUT_CHARS} chars]`;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function resolvePath(root: string, inputPath: string): string {
  const trimmed = inputPath.trim();
  if (!trimmed || trimmed === ".") return root;
  const raw = trimmed.startsWith("/") ? trimmed : `${root.replace(/\/+$/, "")}/${trimmed}`;
  const parts: Array<string> = [];
  for (const seg of raw.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") parts.pop();
    else parts.push(seg);
  }
  return `/${parts.join("/")}`;
}

export interface CloudPiLinuxHost {
  readonly getVm: () => Promise<DoAgentToolExec>;
  readonly getWorkspaceRoot?: (conversationId?: string) => string;
  readonly getExtraEnv?: () => Record<string, string>;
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
    readonly exitCode?: number;
    readonly isError?: boolean;
  }) => void;
}

/**
 * Registers the coding toolset (`bash`, `read`, `write`, `edit`, `ls`, `find`, `grep`)
 * backed directly by the in-DO `--mode separate` Linux 7.4 + CladeFS guest VM.
 */
export function createCloudPiLinuxExtension(host: CloudPiLinuxHost): Extension {
  const root = (conversationId?: string) =>
    host.getWorkspaceRoot?.(conversationId) || DEFAULT_WORKSPACE_ROOT;

  const execBash = async (
    command: string,
    cwd?: string,
    timeoutMs?: number,
    conversationId?: string,
  ) => {
    const vm = await host.getVm();
    const extraEnv = host.getExtraEnv?.() ?? {};
    const baseRoot = root(conversationId);
    return vm.exec("/bin/bash", ["-c", command], {
      cwd: cwd ? resolvePath(baseRoot, cwd) : baseRoot,
      ...(Object.keys(extraEnv).length > 0 ? { env: extraEnv } : {}),
      timeout: Math.min(Math.max(timeoutMs ?? 60_000, 1_000), 180_000),
    });
  };

  const bashTool = defineTool({
    name: "bash",
    description:
      "Execute a shell command in the persistent Linux 7.4 (wasm64, CladeFS) guest environment. Supports full GNU bash, pipes, subshells, fork(), coreutils, and hotbed.",
    replay: "unsafe",
    parameters: obj({
      command: str({ description: "Bash command to execute." }),
      cwd: opt(str({ description: "Working directory (defaults to /home/agent/workspace)." })),
      timeoutMs: opt(
        int({ description: "Timeout in milliseconds (default 60000).", minimum: 1000 }),
      ),
    }),
    async execute(args, api) {
      const conversationId =
        api?.conversationId !== undefined ? String(api.conversationId) : undefined;
      if (host.canMutate && !host.canMutate(conversationId)) {
        return {
          output: [
            {
              type: "text",
              text: "Error: Mutating tools are disabled in plan / read-only mode.",
            },
          ],
          isError: true,
        };
      }
      host.onToolStart?.({
        ...(conversationId ? { conversationId } : {}),
        name: "bash",
        input: args.command,
      });
      const res = await execBash(args.command, args.cwd, args.timeoutMs, conversationId);
      const chunks: Array<string> = [];
      if (res.stdout) chunks.push(res.stdout.trimEnd());
      if (res.stderr) chunks.push(`[stderr]\n${res.stderr.trimEnd()}`);
      if (chunks.length === 0) chunks.push("(no output)");
      const output = truncateOutput(chunks.join("\n"));
      const exitCode = res.exitCode ?? 0;
      host.onToolEnd?.({
        ...(conversationId ? { conversationId } : {}),
        name: "bash",
        input: args.command,
        output,
        exitCode,
        isError: exitCode !== 0,
      });
      return {
        output: [{ type: "text", text: `exit ${exitCode}\n${output}` }],
        details: { exitCode, cwd: args.cwd ?? root(conversationId) },
        ...(exitCode !== 0 ? { isError: true } : {}),
      };
    },
  });

  const readTool = defineTool({
    name: "read",
    description: "Read a file from the Linux 7.4 + CladeFS filesystem with 1-based line numbers.",
    replay: "safe",
    parameters: obj({
      path: str({ description: "File path relative to workspace root or absolute." }),
      offset: opt(int({ description: "1-based starting line (default 1).", minimum: 1 })),
      limit: opt(int({ description: "Max lines to read (default 200).", minimum: 1 })),
    }),
    async execute(args, api) {
      const conversationId =
        api?.conversationId !== undefined ? String(api.conversationId) : undefined;
      const absPath = resolvePath(root(conversationId), args.path);
      const start = Math.max(1, args.offset ?? 1);
      const limit = Math.min(args.limit ?? 200, 1000);
      const end = start + limit - 1;
      const res = await execBash(
        `if [ ! -f ${shellQuote(absPath)} ]; then echo "File not found: ${absPath}" >&2; exit 1; fi; nl -ba ${shellQuote(absPath)} | sed -n '${start},${end}p'`,
        undefined,
        undefined,
        conversationId,
      );
      if ((res.exitCode ?? 0) !== 0) {
        return {
          output: [{ type: "text", text: res.stderr.trim() || `Failed to read ${absPath}` }],
          isError: true,
        };
      }
      const text = truncateOutput(`File: ${absPath} (lines ${start}-${end})\n${res.stdout}`);
      return { output: [{ type: "text", text }], details: { path: absPath } };
    },
  });

  const writeTool = defineTool({
    name: "write",
    description:
      "Create or overwrite a UTF-8 file in the Linux 7.4 + CladeFS filesystem (creates parent directories automatically).",
    replay: "unsafe",
    parameters: obj({
      path: str({ description: "File path relative to workspace root or absolute." }),
      content: str({ description: "Complete UTF-8 file contents." }),
    }),
    async execute(args, api) {
      const conversationId =
        api?.conversationId !== undefined ? String(api.conversationId) : undefined;
      if (host.canMutate && !host.canMutate(conversationId)) {
        return {
          output: [
            {
              type: "text",
              text: "Error: Mutating tools are disabled in plan / read-only mode.",
            },
          ],
          isError: true,
        };
      }
      const absPath = resolvePath(root(conversationId), args.path);
      const b64 = utf8ToBase64(args.content);
      const parent = absPath.slice(0, absPath.lastIndexOf("/")) || "/";
      let writeErr: string | null = null;
      if (b64.length <= BASE64_WRITE_CHUNK_CHARS) {
        const res = await execBash(
          `mkdir -p ${shellQuote(parent)} && printf '%s' ${shellQuote(b64)} | base64 -d > ${shellQuote(absPath)}`,
          undefined,
          undefined,
          conversationId,
        );
        if ((res.exitCode ?? 0) !== 0) {
          writeErr = res.stderr.trim() || `Failed to write ${absPath}`;
        }
      } else {
        const initRes = await execBash(
          `mkdir -p ${shellQuote(parent)} && : > ${shellQuote(absPath)}`,
          undefined,
          undefined,
          conversationId,
        );
        if ((initRes.exitCode ?? 0) !== 0) {
          writeErr = initRes.stderr.trim() || `Failed to create ${absPath}`;
        }
        for (let offset = 0; !writeErr && offset < b64.length; offset += BASE64_WRITE_CHUNK_CHARS) {
          const chunk = b64.slice(offset, offset + BASE64_WRITE_CHUNK_CHARS);
          const res = await execBash(
            `printf '%s' ${shellQuote(chunk)} | base64 -d >> ${shellQuote(absPath)}`,
            undefined,
            undefined,
            conversationId,
          );
          if ((res.exitCode ?? 0) !== 0) {
            writeErr = res.stderr.trim() || `Failed to write ${absPath}`;
          }
        }
      }
      if (writeErr) {
        return {
          output: [{ type: "text", text: writeErr }],
          isError: true,
        };
      }
      const lines = args.content.split("\n").length;
      return {
        output: [
          {
            type: "text",
            text: `Wrote ${absPath} (${args.content.length} bytes, ${lines} lines).`,
          },
        ],
        details: { path: absPath, bytes: args.content.length, lines },
      };
    },
  });

  const editTool = defineTool({
    name: "edit",
    description: "Replace an exact substring in a file on the Linux 7.4 + CladeFS filesystem.",
    replay: "unsafe",
    parameters: obj({
      path: str({ description: "File path relative to workspace root or absolute." }),
      oldText: str({ description: "Exact existing substring to replace." }),
      newText: str({ description: "Replacement substring." }),
      replaceAll: opt(
        union([lit(true), lit(false)], {
          description: "Replace every occurrence instead of requiring a unique match.",
        }),
      ),
    }),
    async execute(args, api) {
      const conversationId =
        api?.conversationId !== undefined ? String(api.conversationId) : undefined;
      if (host.canMutate && !host.canMutate(conversationId)) {
        return {
          output: [
            {
              type: "text",
              text: "Error: Mutating tools are disabled in plan / read-only mode.",
            },
          ],
          isError: true,
        };
      }
      const absPath = resolvePath(root(conversationId), args.path);
      const readRes = await execBash(
        `base64 ${shellQuote(absPath)}`,
        undefined,
        undefined,
        conversationId,
      );
      if ((readRes.exitCode ?? 0) !== 0) {
        return {
          output: [{ type: "text", text: `File not found: ${absPath}` }],
          isError: true,
        };
      }
      const existing = base64ToUtf8(readRes.stdout);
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
              text: `Target text appears ${occurrences} times in ${absPath}. Provide more context or set replaceAll=true.`,
            },
          ],
          isError: true,
        };
      }
      const next = args.replaceAll
        ? existing.replaceAll(args.oldText, () => args.newText)
        : existing.replace(args.oldText, () => args.newText);
      const b64 = utf8ToBase64(next);
      let writeErr: string | null = null;
      if (b64.length <= BASE64_WRITE_CHUNK_CHARS) {
        const writeRes = await execBash(
          `printf '%s' ${shellQuote(b64)} | base64 -d > ${shellQuote(absPath)}`,
          undefined,
          undefined,
          conversationId,
        );
        if ((writeRes.exitCode ?? 0) !== 0) {
          writeErr = writeRes.stderr.trim() || `Failed to write ${absPath}`;
        }
      } else {
        const initRes = await execBash(
          `: > ${shellQuote(absPath)}`,
          undefined,
          undefined,
          conversationId,
        );
        if ((initRes.exitCode ?? 0) !== 0) {
          writeErr = initRes.stderr.trim() || `Failed to truncate ${absPath}`;
        }
        for (let offset = 0; !writeErr && offset < b64.length; offset += BASE64_WRITE_CHUNK_CHARS) {
          const chunk = b64.slice(offset, offset + BASE64_WRITE_CHUNK_CHARS);
          const writeRes = await execBash(
            `printf '%s' ${shellQuote(chunk)} | base64 -d >> ${shellQuote(absPath)}`,
            undefined,
            undefined,
            conversationId,
          );
          if ((writeRes.exitCode ?? 0) !== 0) {
            writeErr = writeRes.stderr.trim() || `Failed to write ${absPath}`;
          }
        }
      }
      if (writeErr) {
        return {
          output: [{ type: "text", text: writeErr }],
          isError: true,
        };
      }
      return {
        output: [
          {
            type: "text",
            text: `Updated ${absPath} (${args.replaceAll ? occurrences : 1} replacement(s)).`,
          },
        ],
        details: { path: absPath, oldStr: args.oldText, newStr: args.newText },
      };
    },
  });

  const lsTool = defineTool({
    name: "ls",
    description: "List directory entries in the Linux 7.4 + CladeFS workspace.",
    replay: "safe",
    parameters: obj({
      path: opt(str({ description: "Directory path (defaults to workspace root)." })),
    }),
    async execute(args, api) {
      const conversationId =
        api?.conversationId !== undefined ? String(api.conversationId) : undefined;
      const absPath = resolvePath(root(conversationId), args.path ?? ".");
      const res = await execBash(
        `ls -la ${shellQuote(absPath)}`,
        undefined,
        undefined,
        conversationId,
      );
      if ((res.exitCode ?? 0) !== 0) {
        return {
          output: [{ type: "text", text: res.stderr.trim() || `Failed to list ${absPath}` }],
          isError: true,
        };
      }
      return {
        output: [{ type: "text", text: truncateOutput(res.stdout.trim() || "(empty directory)") }],
        details: { path: absPath },
      };
    },
  });

  const findTool = defineTool({
    name: "find",
    description: "Find files matching a pattern inside the Linux 7.4 + CladeFS workspace.",
    replay: "safe",
    parameters: obj({
      path: opt(str({ description: "Directory to search (defaults to workspace root)." })),
      pattern: opt(str({ description: "Filename glob pattern such as '*.ts'." })),
      limit: opt(int({ description: "Max results (default 100).", minimum: 1 })),
    }),
    async execute(args, api) {
      const conversationId =
        api?.conversationId !== undefined ? String(api.conversationId) : undefined;
      const absPath = resolvePath(root(conversationId), args.path ?? ".");
      const nameArg = args.pattern ? `-name ${shellQuote(args.pattern)}` : "";
      const limit = Math.min(args.limit ?? 100, 500);
      const res = await execBash(
        `find ${shellQuote(absPath)} -maxdepth 8 -not -path '*/.git/*' -not -path '*/node_modules/*' ${nameArg} | head -n ${limit}`,
        undefined,
        undefined,
        conversationId,
      );
      return {
        output: [{ type: "text", text: truncateOutput(res.stdout.trim() || "(no matches)") }],
        details: { path: absPath },
      };
    },
  });

  const grepTool = defineTool({
    name: "grep",
    description: "Search file contents in the Linux 7.4 + CladeFS workspace.",
    replay: "safe",
    parameters: obj({
      pattern: str({ description: "Pattern to search for." }),
      path: opt(str({ description: "File or directory path (defaults to workspace root)." })),
      ignoreCase: opt(union([lit(true), lit(false)], { description: "Case-insensitive search." })),
      limit: opt(int({ description: "Max matches (default 80).", minimum: 1 })),
    }),
    async execute(args, api) {
      const conversationId =
        api?.conversationId !== undefined ? String(api.conversationId) : undefined;
      const absPath = resolvePath(root(conversationId), args.path ?? ".");
      const flags = args.ignoreCase ? "-rnIi" : "-rnI";
      const limit = Math.min(args.limit ?? 80, 300);
      const res = await execBash(
        `grep ${flags} --exclude-dir=.git --exclude-dir=node_modules -- ${shellQuote(args.pattern)} ${shellQuote(absPath)} | head -n ${limit}`,
        undefined,
        undefined,
        conversationId,
      );
      return {
        output: [{ type: "text", text: truncateOutput(res.stdout.trim() || "(no matches)") }],
        details: { path: absPath, pattern: args.pattern },
      };
    },
  });

  return defineExtension({
    name: "d7-cloud-do-linux",
    sections: [
      section("workspace", () =>
        [
          "You are running in Dockyard 7 Cloud on a Cloudflare Durable Object with a persistent Linux 7.4 (wasm64, --mode separate) environment backed by encrypted CladeFS storage.",
          `Workspace root: ${root()}`,
          "Use the bash, read, write, edit, ls, find, and grep tools to inspect and modify local files or run commands (including hotbed and curl).",
          "If the active project is a large GitHub repository that was not materialized in full onto local disk, you can also browse or search its remote GitHub files using github_ls, github_read, github_find, and github_grep.",
        ].join("\n"),
      ),
    ],
    tools: [bashTool, readTool, writeTool, editTool, lsTool, findTool, grepTool],
  });
}
