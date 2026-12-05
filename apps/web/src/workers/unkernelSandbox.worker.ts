import {
  autoMemoryMiB,
  bundledBoot,
  checkSupport,
  createKernel,
  wispBackend,
  type KernelInstance,
} from "unkernel-web";
import {
  CladefsBlockDevice,
  createHttpCladefsTransport,
  type CladefsSyncStats,
} from "../lib/cladefsBlockDevice";
import { createDockyardHostCommands, type BrokerTokenSnapshot } from "../lib/unkernelHostCommands";

export interface BootWorkerRequest {
  readonly type: "boot";
  readonly origin: string;
  readonly threadId: string;
  readonly cellId: string;
  readonly workspaceDir: string;
  readonly repoFullName: string | null;
  readonly defaultBranch: string;
  readonly kernelUrl: string;
  readonly distroUrl: string;
  readonly wispUrl: string;
}

export interface ToolCallWorkerRequest {
  readonly type: "tool.call";
  readonly callId: string;
  readonly tool: string;
  readonly args: Record<string, unknown>;
}

export interface FlushWorkerRequest {
  readonly type: "flush";
  readonly reqId?: string;
}

export interface StopWorkerRequest {
  readonly type: "stop";
}

export type UnkernelWorkerRequest =
  | BootWorkerRequest
  | ToolCallWorkerRequest
  | FlushWorkerRequest
  | StopWorkerRequest;

export type UnkernelWorkerStage =
  | "loading-kernel"
  | "init-disk"
  | "booting-linux"
  | "starting-init"
  | "configuring-git"
  | "cloning-repo"
  | "ready"
  | "unsupported"
  | "disk-error"
  | "boot-error";

export type UnkernelWorkerResponse =
  | {
      readonly type: "status";
      readonly phase: "booting" | "ready" | "error" | "unsupported";
      readonly stage: UnkernelWorkerStage;
      readonly info?: string;
      readonly cellId?: string;
      readonly workspaceDir?: string;
    }
  | {
      readonly type: "sync";
      readonly stats: CladefsSyncStats;
    }
  | {
      readonly type: "tool.result";
      readonly callId: string;
      readonly ok: true;
      readonly result: unknown;
    }
  | {
      readonly type: "tool.result";
      readonly callId: string;
      readonly ok: false;
      readonly error: string;
    }
  | {
      readonly type: "terminal.event";
      readonly terminalId: string;
      readonly kind: "output" | "exited";
      readonly data?: string;
      readonly exitCode?: number | null;
      readonly exitSignal?: number | null;
    }
  | {
      readonly type: "flushed";
      readonly reqId?: string;
      readonly ok: boolean;
      readonly error?: string;
    };

interface KernelPtyHandle {
  readonly pid: number;
  readonly cols: number;
  readonly rows: number;
  readonly output: ReadableStream<Uint8Array>;
  write(data: Uint8Array | string): Promise<void>;
  resize(cols: number, rows: number): void;
  close(): Promise<void>;
  readonly ended: Promise<
    | { readonly type: "exit"; readonly code: number }
    | { readonly type: "signal"; readonly signal: number; readonly coreDumped: boolean }
    | { readonly type: "closed" }
    | { readonly type: "lost" }
  >;
}

interface KernelSubprocessHandle {
  readonly pid: number;
  readonly stdin: WritableStream<Uint8Array | string>;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  close(): Promise<void>;
  readonly ended: Promise<
    | { readonly type: "exit"; readonly code: number }
    | { readonly type: "signal"; readonly signal: number; readonly coreDumped: boolean }
    | { readonly type: "closed" }
    | { readonly type: "lost" }
  >;
}

interface KernelWithPty extends KernelInstance {
  spawn(
    file: string,
    args: readonly string[] | undefined,
    opts: {
      readonly pty: false;
      readonly cwd?: string;
      readonly env?: Record<string, string>;
      readonly user?: string | number;
    },
  ): Promise<KernelSubprocessHandle>;
  spawn(
    file?: string,
    args?: readonly string[],
    opts?: {
      readonly cwd?: string;
      readonly cols?: number;
      readonly rows?: number;
      readonly env?: Record<string, string>;
      readonly user?: string | number;
    },
  ): Promise<KernelPtyHandle>;
}

let kernel: KernelInstance | null = null;
let disk: CladefsBlockDevice | null = null;
let activeOrigin = "";
let activeThreadId = "";
let activeWorkspaceDir = "/workspace/scratch";
let activeRepoFullName: string | null = null;
let cachedBrokerToken: BrokerTokenSnapshot | null = null;
let flushTimer: ReturnType<typeof setTimeout> | null = null;
const activePtys = new Map<string, KernelPtyHandle>();

function post(msg: UnkernelWorkerResponse): void {
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- DedicatedWorkerGlobalScope.postMessage takes no targetOrigin
  self.postMessage(msg);
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function toBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

async function fetchBrokerToken(): Promise<BrokerTokenSnapshot> {
  if (cachedBrokerToken && cachedBrokerToken.expiresAt - Date.now() > 120_000) {
    return cachedBrokerToken;
  }
  const res = await fetch(`${activeOrigin}/api/dockyard/unkernel/broker-token`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      threadId: activeThreadId,
      repoFullName: activeRepoFullName,
    }),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => `HTTP ${res.status}`);
    throw new Error(`Failed to mint Dockyard broker token (${res.status}): ${text}`);
  }
  const data = (await res.json()) as BrokerTokenSnapshot;
  cachedBrokerToken = data;
  return data;
}

function scheduleCladefsFlush(): void {
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
  }
  flushTimer = setTimeout(() => {
    flushTimer = null;
    void syncAndFlushDisk().catch(() => {});
  }, 1_200);
}

async function syncAndFlushDisk(): Promise<void> {
  if (!kernel || !disk) return;
  await kernel.requestSync().catch(() => {});
  await disk.flush();
}

async function execGuest(
  command: string,
  options?: {
    readonly cwd?: string;
    readonly timeoutMs?: number;
    readonly input?: Uint8Array | string;
  },
): Promise<{ readonly stdout: string; readonly stderr: string; readonly exitCode: number }> {
  if (!kernel) {
    throw new Error("Browser unkernel VM is not running.");
  }
  const cwd = options?.cwd || activeWorkspaceDir;
  const timeoutMs = options?.timeoutMs ?? 120_000;
  const fullCmd = `mkdir -p ${shellQuote(cwd)} && cd ${shellQuote(cwd)} && ${command}`;
  const res = await kernel.exec("/bin/sh", ["-lc", fullCmd], {
    user: "root",
    timeout: timeoutMs,
    signal: AbortSignal.timeout(timeoutMs),
    ...(options?.input !== undefined ? { input: options.input } : {}),
    env: {
      HOME: "/root",
      PATH: "/run/kw/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
      LANG: "C.UTF-8",
      ...(activeRepoFullName ? { DOCKYARD_REPO: activeRepoFullName } : {}),
    },
  });
  return {
    stdout: res.stdout,
    stderr: res.stderr,
    exitCode: res.exitCode ?? (res.signal ? 128 + res.signal : 1),
  };
}

async function closeAllPtys(): Promise<void> {
  const entries = [...activePtys.entries()];
  activePtys.clear();
  await Promise.all(entries.map(([, pty]) => pty.close().catch(() => {})));
}

async function handleToolCall(tool: string, args: Record<string, unknown>): Promise<unknown> {
  if (!kernel) {
    throw new Error("Browser unkernel VM is not booted.");
  }

  if (tool === "bash") {
    const command = String(args.command ?? "");
    const cwd = typeof args.cwd === "string" && args.cwd ? args.cwd : activeWorkspaceDir;
    const timeoutMs = typeof args.timeoutMs === "number" ? args.timeoutMs : 120_000;
    const res = await execGuest(command, { cwd, timeoutMs });
    scheduleCladefsFlush();
    return res;
  }

  if (tool === "read") {
    const absPath = String(args.path ?? "");
    const offset = typeof args.offset === "number" ? Math.max(1, args.offset) : 1;
    const limit = typeof args.limit === "number" ? Math.max(1, args.limit) : 200;
    const res = await execGuest(`cat -- ${shellQuote(absPath)}`, { cwd: "/" });
    if (res.exitCode !== 0) {
      throw new Error(res.stderr.trim() || `File not found: ${absPath}`);
    }
    const lines = res.stdout.split("\n");
    const startIdx = offset - 1;
    const slice = lines.slice(startIdx, startIdx + limit);
    const numbered = slice.map((line, i) => `${startIdx + i + 1}: ${line}`).join("\n");
    const header = `File: ${absPath} (lines ${startIdx + 1}-${startIdx + slice.length} of ${lines.length})`;
    return {
      text: `${header}\n${numbered}`,
      totalLines: lines.length,
    };
  }

  if (tool === "write") {
    const absPath = String(args.path ?? "");
    const content = String(args.content ?? "");
    const prevRes = await execGuest(`cat -- ${shellQuote(absPath)}`, { cwd: "/" });
    const prev = prevRes.exitCode === 0 ? prevRes.stdout : null;
    const b64 = toBase64(content);
    const parent = absPath.slice(0, absPath.lastIndexOf("/")) || "/";
    const writeRes = await execGuest(
      `mkdir -p ${shellQuote(parent)} && printf '%s' ${shellQuote(b64)} | base64 -d > ${shellQuote(absPath)}`,
      { cwd: "/" },
    );
    if (writeRes.exitCode !== 0) {
      throw new Error(writeRes.stderr.trim() || `Failed to write ${absPath}`);
    }
    scheduleCladefsFlush();
    const newLines = content.split("\n").length;
    const prevLines = prev === null ? 0 : prev.split("\n").length;
    return {
      bytes: new TextEncoder().encode(content).byteLength,
      lines: newLines,
      additions: Math.max(0, newLines - prevLines),
      deletions: Math.max(0, prevLines - newLines),
      created: prev === null,
    };
  }

  if (tool === "edit") {
    const absPath = String(args.path ?? "");
    const oldText = String(args.oldText ?? "");
    const newText = String(args.newText ?? "");
    const replaceAll = Boolean(args.replaceAll);
    const readRes = await execGuest(`cat -- ${shellQuote(absPath)}`, { cwd: "/" });
    if (readRes.exitCode !== 0) {
      throw new Error(`File not found: ${absPath}`);
    }
    const existing = readRes.stdout;
    if (!existing.includes(oldText)) {
      throw new Error(`Target text not found in ${absPath}.`);
    }
    const occurrences = existing.split(oldText).length - 1;
    if (!replaceAll && occurrences > 1) {
      throw new Error(
        `Target text appears ${occurrences} times in ${absPath}. Provide more surrounding context or set replaceAll=true.`,
      );
    }
    const next = replaceAll
      ? existing.replaceAll(oldText, newText)
      : existing.replace(oldText, newText);
    const b64 = toBase64(next);
    const writeRes = await execGuest(
      `printf '%s' ${shellQuote(b64)} | base64 -d > ${shellQuote(absPath)}`,
      { cwd: "/" },
    );
    if (writeRes.exitCode !== 0) {
      throw new Error(writeRes.stderr.trim() || `Failed to write ${absPath}`);
    }
    scheduleCladefsFlush();
    return {
      replacements: replaceAll ? occurrences : 1,
      additions: newText.split("\n").length,
      deletions: oldText.split("\n").length,
    };
  }

  if (tool === "ls") {
    const absPath = String(args.path ?? activeWorkspaceDir);
    const res = await execGuest(
      `for f in $(ls -A -- ${shellQuote(absPath)}); do [ "$f" = ".git" ] && continue; p=${shellQuote(absPath)}/"$f"; if [ -L "$p" ]; then echo "l $f"; elif [ -d "$p" ]; then echo "d $f"; else echo "- $f"; fi; done | sort`,
      { cwd: "/" },
    );
    if (res.exitCode !== 0) {
      throw new Error(res.stderr.trim() || `Failed to list ${absPath}`);
    }
    const lines = res.stdout.trim() ? res.stdout.trim().split("\n") : [];
    return { text: lines.join("\n"), count: lines.length };
  }

  if (tool === "find") {
    const absPath = String(args.path ?? activeWorkspaceDir);
    const pattern = typeof args.pattern === "string" && args.pattern ? args.pattern : null;
    const limit = typeof args.limit === "number" ? Math.min(args.limit, 500) : 100;
    const nameFilter = pattern ? `-name ${shellQuote(pattern.replace(/^\*\*\//, ""))}` : "";
    const res = await execGuest(
      `find ${shellQuote(absPath)} \\( -name .git -o -name node_modules -o -name target -o -name .venv -o -name dist \\) -prune -o ${nameFilter} -print | head -n ${limit + 1}`,
      { cwd: "/" },
    );
    const rawLines = res.stdout
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l && l !== absPath)
      .slice(0, limit);
    return { text: rawLines.join("\n"), count: rawLines.length };
  }

  if (tool === "grep") {
    const pattern = String(args.pattern ?? "");
    const absPath = String(args.path ?? activeWorkspaceDir);
    const ignoreCase = Boolean(args.ignoreCase);
    const regex = Boolean(args.regex);
    const limit = typeof args.limit === "number" ? Math.min(args.limit, 300) : 80;
    const flags = `${regex ? "-E" : "-F"} ${ignoreCase ? "-i" : ""} -rn --exclude-dir=.git --exclude-dir=node_modules --exclude-dir=target --exclude-dir=.venv --exclude-dir=dist`;
    const res = await execGuest(
      `grep ${flags} -- ${shellQuote(pattern)} ${shellQuote(absPath)} | head -n ${limit}`,
      { cwd: "/" },
    );
    const lines = res.stdout
      .split("\n")
      .map((l) => l.trimEnd())
      .filter(Boolean);
    return { text: lines.join("\n"), matchCount: lines.length };
  }

  if (tool === "projects.listEntries") {
    const root = String(args.root ?? activeWorkspaceDir);
    const sub = String(args.directoryPath ?? "").trim();
    const targetDir = sub ? `${root.replace(/\/+$/, "")}/${sub.replace(/^\/+/, "")}` : root;
    const res = await execGuest(
      `for f in $(ls -A -- ${shellQuote(targetDir)} 2>/dev/null); do [ "$f" = ".git" ] && continue; p=${shellQuote(targetDir)}/"$f"; if [ -d "$p" ]; then printf 'd\t%s\n' "$f"; else printf 'f\t%s\n' "$f"; fi; done | sort`,
      { cwd: "/" },
    );
    const entries = res.stdout
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [kind, name] = line.split("\t");
        const rel = sub ? `${sub.replace(/\/+$/, "")}/${name}` : (name ?? "");
        return { path: rel, kind: kind === "d" ? ("directory" as const) : ("file" as const) };
      });
    return { entries, truncated: false };
  }

  if (tool === "projects.readFile") {
    const root = String(args.root ?? activeWorkspaceDir);
    const relPath = String(args.relativePath ?? "");
    const allowMissing = Boolean(args.allowMissing);
    const absPath = relPath.startsWith("/") ? relPath : `${root.replace(/\/+$/, "")}/${relPath}`;
    const res = await execGuest(`cat -- ${shellQuote(absPath)}`, { cwd: "/" });
    if (res.exitCode !== 0) {
      if (allowMissing) {
        return {
          relativePath: relPath,
          contents: "",
          byteLength: 0,
          truncated: false,
          exists: false,
        };
      }
      throw new Error(`File not found: ${relPath}`);
    }
    return {
      relativePath: relPath,
      contents: res.stdout,
      byteLength: new TextEncoder().encode(res.stdout).byteLength,
      truncated: false,
      exists: true,
    };
  }

  if (tool === "projects.writeFile") {
    const root = String(args.root ?? activeWorkspaceDir);
    const relPath = String(args.relativePath ?? "");
    const contents = String(args.contents ?? "");
    const absPath = relPath.startsWith("/") ? relPath : `${root.replace(/\/+$/, "")}/${relPath}`;
    await handleToolCall("write", { path: absPath, content: contents });
    return { relativePath: relPath };
  }

  if (tool === "projects.searchEntries") {
    const root = String(args.root ?? activeWorkspaceDir);
    const query = String(args.query ?? "")
      .trim()
      .toLowerCase();
    const limit = typeof args.limit === "number" ? Math.min(args.limit, 200) : 100;
    const res = await execGuest(
      `find ${shellQuote(root)} \\( -name .git -o -name node_modules -o -name target -o -name .venv -o -name dist \\) -prune -o -print | head -n 1000`,
      { cwd: "/" },
    );
    const matched = res.stdout
      .split("\n")
      .map((p) => p.trim())
      .filter((p) => p && p !== root)
      .map((p) => {
        const rel = p.startsWith(`${root}/`) ? p.slice(root.length + 1) : p;
        return { path: rel, kind: "file" as const };
      })
      .filter((e) => !query || e.path.toLowerCase().includes(query));
    return { entries: matched.slice(0, limit), truncated: matched.length > limit };
  }

  if (tool === "projects.searchContents") {
    const root = String(args.root ?? activeWorkspaceDir);
    const query = String(args.query ?? "");
    const limit = typeof args.limit === "number" ? Math.min(args.limit, 200) : 100;
    const res = (await handleToolCall("grep", {
      pattern: query,
      path: root,
      ignoreCase: !args.caseSensitive,
      regex: Boolean(args.useRegex),
      limit: limit + 1,
    })) as { readonly text: string };
    const lines = res.text ? res.text.split("\n") : [];
    const truncated = lines.length > limit;
    const matches = lines.slice(0, limit).flatMap((line) => {
      const m = /^([^:]+):(\d+):(.*)$/.exec(line);
      if (!m) return [];
      const abs = m[1]!;
      const rel = abs.startsWith(`${root}/`) ? abs.slice(root.length + 1) : abs;
      const lineContent = m[3] ?? "";
      const idx = lineContent.toLowerCase().indexOf(query.toLowerCase());
      return [
        {
          path: rel,
          lineNumber: Math.max(1, Number(m[2])),
          lineContent,
          matchRanges: idx >= 0 ? [{ start: idx, end: idx + query.length }] : [],
        },
      ];
    });
    return { matches, truncated };
  }

  if (tool === "vcs.localStatus") {
    const root = String(args.root ?? activeWorkspaceDir);
    const defaultBranch = String(args.defaultBranch ?? "main");
    const hasPrimaryRemote = Boolean(args.hasPrimaryRemote);
    const check = await execGuest(`test -d ${shellQuote(`${root}/.git`)}`, { cwd: "/" });
    if (check.exitCode !== 0) {
      return {
        isRepo: false,
        hasPrimaryRemote: false,
        isDefaultRef: true,
        refName: null,
        hasWorkingTreeChanges: false,
        workingTree: { rootPath: root, files: [], insertions: 0, deletions: 0 },
      };
    }
    const [branchRes, statusRes] = await Promise.all([
      execGuest("git rev-parse --abbrev-ref HEAD 2>/dev/null || echo main", { cwd: root }),
      execGuest("git status --porcelain=v1 2>/dev/null", { cwd: root }),
    ]);
    const refName = branchRes.stdout.trim() || defaultBranch;
    const files = statusRes.stdout
      .split("\n")
      .filter((l) => l.length > 3)
      .map((l) => ({
        path: l.slice(3).trim(),
        insertions: 0,
        deletions: 0,
      }));
    return {
      isRepo: true,
      hasPrimaryRemote,
      isDefaultRef: refName === defaultBranch,
      refName,
      hasWorkingTreeChanges: files.length > 0,
      workingTree: { rootPath: root, files, insertions: 0, deletions: 0 },
    };
  }

  if (tool === "vcs.diff") {
    const root = String(args.root ?? activeWorkspaceDir);
    const res = await execGuest("git diff 2>/dev/null", { cwd: root });
    return res.stdout;
  }

  if (tool === "terminal.open") {
    const terminalId = String(args.terminalId ?? "term-1");
    const cwd = typeof args.cwd === "string" && args.cwd ? args.cwd : activeWorkspaceDir;
    const cols = typeof args.cols === "number" && args.cols > 0 ? args.cols : 80;
    const rows = typeof args.rows === "number" && args.rows > 0 ? args.rows : 24;
    const prev = activePtys.get(terminalId);
    if (prev) {
      activePtys.delete(terminalId);
      await prev.close().catch(() => {});
    }
    await execGuest(`mkdir -p ${shellQuote(cwd)}`, { cwd: "/" });
    const k = kernel as KernelWithPty;
    const pty = await k.spawn("/bin/sh", ["-l"], {
      cwd,
      cols,
      rows,
      user: "root",
      env: {
        HOME: "/root",
        TERM: "xterm-256color",
        LANG: "C.UTF-8",
        PATH: "/run/kw/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
        ...(activeRepoFullName ? { DOCKYARD_REPO: activeRepoFullName } : {}),
      },
    });
    activePtys.set(terminalId, pty);

    void (async () => {
      const reader = pty.output.getReader();
      const decoder = new TextDecoder("utf-8", { fatal: false });
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          const text = decoder.decode(value, { stream: true });
          if (text) {
            post({ type: "terminal.event", terminalId, kind: "output", data: text });
          }
        }
        const tail = decoder.decode();
        if (tail) {
          post({ type: "terminal.event", terminalId, kind: "output", data: tail });
        }
      } catch {
        // pty stream closed
      } finally {
        reader.releaseLock();
      }
      const end = await pty.ended.catch(() => ({ type: "lost" as const }));
      if (activePtys.get(terminalId) === pty) {
        activePtys.delete(terminalId);
      }
      if (end.type !== "closed") {
        post({
          type: "terminal.event",
          terminalId,
          kind: "exited",
          exitCode: end.type === "exit" ? end.code : null,
          exitSignal: end.type === "signal" ? end.signal : null,
        });
      }
      scheduleCladefsFlush();
    })();

    return {
      pid: pty.pid,
      cols: pty.cols,
      rows: pty.rows,
      cwd,
      label: "sh",
    };
  }

  if (tool === "terminal.write") {
    const terminalId = String(args.terminalId ?? "");
    const data = String(args.data ?? "");
    const pty = activePtys.get(terminalId);
    if (!pty) {
      throw new Error(`Terminal '${terminalId}' is not running.`);
    }
    if (args.binary) {
      const bytes = new Uint8Array(data.length);
      for (let i = 0; i < data.length; i++) {
        bytes[i] = data.charCodeAt(i) & 0xff;
      }
      await pty.write(bytes);
    } else {
      await pty.write(data);
    }
    scheduleCladefsFlush();
    return { ok: true };
  }

  if (tool === "terminal.resize") {
    const terminalId = String(args.terminalId ?? "");
    const cols = typeof args.cols === "number" && args.cols > 0 ? args.cols : 80;
    const rows = typeof args.rows === "number" && args.rows > 0 ? args.rows : 24;
    const pty = activePtys.get(terminalId);
    if (pty) {
      pty.resize(cols, rows);
    }
    return { ok: true };
  }

  if (tool === "terminal.close") {
    const terminalId = String(args.terminalId ?? "");
    const pty = activePtys.get(terminalId);
    if (pty) {
      activePtys.delete(terminalId);
      await pty.close().catch(() => {});
    }
    return { ok: true };
  }

  throw new Error(`Unsupported browser sandbox tool: ${tool}`);
}

async function hydrateGitMetadataInBackground(
  repoFullName: string,
  workspaceDir: string,
  defaultBranch: string,
): Promise<void> {
  const k = kernel;
  if (!k) return;
  try {
    await execGuest(
      `if ! command -v git >/dev/null 2>&1; then apk add --no-cache git ca-certificates >/dev/null 2>&1 || true; fi`,
      { cwd: "/", timeoutMs: 120_000 },
    );
    if (kernel !== k) return;
    const hasGit = await execGuest(`test -d ${shellQuote(`${workspaceDir}/.git`)}`, { cwd: "/" });
    if (hasGit.exitCode === 0) return;
    const cloneUrl = `https://github.com/${repoFullName}.git`;
    const branch = defaultBranch || "main";
    // Non-destructively attach .git metadata without touching files already unpacked or edited.
    await execGuest(
      `if command -v git >/dev/null 2>&1; then ` +
        `git init -b ${shellQuote(branch)} >/dev/null 2>&1 && ` +
        `git remote add origin ${shellQuote(cloneUrl)} >/dev/null 2>&1 && ` +
        `git fetch --depth 1 origin ${shellQuote(branch)} >/dev/null 2>&1 && ` +
        `git read-tree FETCH_HEAD >/dev/null 2>&1 && ` +
        `git update-ref HEAD FETCH_HEAD >/dev/null 2>&1 || true; fi`,
      { cwd: workspaceDir, timeoutMs: 180_000 },
    );
    if (kernel === k) {
      scheduleCladefsFlush();
    }
  } catch {
    // Non-fatal: working tree files are already present via tarball bootstrap.
  }
}

async function bootVm(req: BootWorkerRequest): Promise<void> {
  const support = await checkSupport();
  if (!support.ok) {
    post({
      type: "status",
      phase: "unsupported",
      stage: "unsupported",
      ...(support.problems.length > 0 ? { info: support.problems.join("; ") } : {}),
    });
    return;
  }

  if (kernel) {
    await closeAllPtys();
    await syncAndFlushDisk().catch(() => {});
    await kernel.stop().catch(() => {});
    kernel = null;
  }
  if (disk) {
    disk.close();
    disk = null;
  }

  activeOrigin = req.origin;
  activeThreadId = req.threadId;
  activeWorkspaceDir = req.workspaceDir || "/workspace/scratch";
  activeRepoFullName = req.repoFullName;
  cachedBrokerToken = null;

  post({ type: "status", phase: "booting", stage: "loading-kernel" });

  const repoBaseCellId = req.repoFullName
    ? `repo-base:${req.repoFullName.replace(/[^a-zA-Z0-9._-]/g, "_")}:${(req.defaultBranch || "main").replace(/[^a-zA-Z0-9._-]/g, "_")}`.slice(
        0,
        120,
      )
    : null;

  const transport = createHttpCladefsTransport(req.origin);
  const [wasmModule, openedDisk] = await Promise.all([
    fetch(req.kernelUrl, { credentials: "same-origin" }).then(async (res) => {
      if (!res.ok) throw new Error(`Failed to fetch kernel.wasm (HTTP ${res.status})`);
      return typeof WebAssembly.compileStreaming === "function"
        ? WebAssembly.compileStreaming(res)
        : WebAssembly.compile(await res.arrayBuffer());
    }),
    CladefsBlockDevice.open({
      transport,
      cellId: req.cellId,
      parentCellId: repoBaseCellId,
      onSyncState: (stats) => post({ type: "sync", stats }),
    }),
  ]);

  disk = openedDisk;

  // Seed empty cladefs cells from the bundled ext4 `kwdata` sparse template.
  if (disk.isEmpty) {
    const bundled = bundledBoot(wasmModule);
    if (bundled.datadisk) {
      post({ type: "status", phase: "booting", stage: "init-disk" });
      await disk.seedFromKwsparse(bundled.datadisk);
    }
  }

  post({ type: "status", phase: "booting", stage: "booting-linux" });

  const hostCommands = createDockyardHostCommands({
    getBrokerToken: fetchBrokerToken,
    getDefaultRepo: () => activeRepoFullName,
  });

  kernel = await createKernel({
    worker: false,
    kernel: wasmModule,
    distro: req.distroUrl,
    disks: [disk],
    net: wispBackend(req.wispUrl),
    commands: hostCommands,
    jit: true,
    cpus: 1,
    memoryMiB: Math.min(autoMemoryMiB().mib, 1024),
    onProgress: (p) => {
      if (p.stage === "start") {
        post({ type: "status", phase: "booting", stage: "starting-init" });
      }
    },
    onDiskError: (_idx, err) => {
      post({
        type: "status",
        phase: "error",
        stage: "disk-error",
        info: err instanceof Error ? err.message : String(err),
      });
    },
  });

  // Configure zero-secret git credential helper + workspace directory inside the guest.
  post({ type: "status", phase: "booting", stage: "configuring-git" });
  await execGuest(
    `mkdir -p ${shellQuote(activeWorkspaceDir)} /etc && ` +
      `cat > /etc/gitconfig <<'EOF'\n` +
      `[user]\n` +
      `\tname = Dockyard 7\n` +
      `\temail = dockyard7@users.noreply.d7.semistrict.com\n` +
      `[safe]\n` +
      `\tdirectory = *\n` +
      `[credential]\n` +
      `\thelper = !git-credential-dockyard\n` +
      `\tuseHttpPath = true\n` +
      `EOF\n`,
    { cwd: "/" },
  );

  // Fast repo bootstrap on first boot: stream GitHub tarball through native browser
  // DecompressionStream("gzip") straight into `tar -xf -` (zero Wasm gunzip CPU bottleneck).
  let needsBackgroundGit = false;
  let freshlyUnpackedRepo = false;
  if (activeRepoFullName) {
    // Recover from any interrupted legacy `.d7_unpack` staging dir inside the workspace root.
    const recovered = await execGuest(
      `if [ -d ${shellQuote(`${activeWorkspaceDir}/.d7_unpack`)} ]; then ` +
        `root=$(find ${shellQuote(`${activeWorkspaceDir}/.d7_unpack`)} -mindepth 1 -maxdepth 1 -type d | head -n 1); ` +
        `if [ -n "$root" ] && [ -z "$(ls -A -- ${shellQuote(activeWorkspaceDir)} | grep -v '^\\.d7_unpack$' | head -n 1)" ]; then ` +
        `for entry in "$root"/* "$root"/.[!.]* "$root"/..?*; do ` +
        `[ -e "$entry" ] || [ -L "$entry" ] || continue; ` +
        `mv "$entry" ${shellQuote(activeWorkspaceDir)}/; ` +
        `done; echo PROMOTED; fi; ` +
        `rm -rf ${shellQuote(`${activeWorkspaceDir}/.d7_unpack`)}; fi`,
      { cwd: "/", timeoutMs: 60_000 },
    ).catch(() => null);
    if (recovered?.stdout.includes("PROMOTED")) {
      freshlyUnpackedRepo = true;
    }

    const hasFiles = await execGuest(
      `[ -n "$(ls -A -- ${shellQuote(activeWorkspaceDir)} 2>/dev/null | head -n 1)" ]`,
      { cwd: "/" },
    );
    if (hasFiles.exitCode !== 0) {
      post({
        type: "status",
        phase: "booting",
        stage: "cloning-repo",
        info: activeRepoFullName,
      });
      const tarballUrl = `${activeOrigin}/api/dockyard/unkernel/repo-tarball?threadId=${encodeURIComponent(req.threadId)}&ref=${encodeURIComponent(req.defaultBranch || "main")}`;
      let unpackedViaTarball = false;
      const unpackDir = "/workspace/.d7_unpack";
      try {
        const res = await fetch(tarballUrl, { credentials: "same-origin" });
        if (res.ok && res.body) {
          await execGuest(
            `mkdir -p ${shellQuote(activeWorkspaceDir)} && rm -rf ${shellQuote(unpackDir)} && mkdir -p ${shellQuote(unpackDir)}`,
            { cwd: "/" },
          );
          const k = kernel as KernelWithPty;
          const canNativeGunzip = typeof DecompressionStream === "function";
          const tarHasExclude =
            (await execGuest("tar --help 2>&1 | grep -q -- --exclude", { cwd: "/" })).exitCode ===
            0;
          const tarArgs = [
            canNativeGunzip ? "-xf" : "-xzf",
            "-",
            "-C",
            unpackDir,
            ...(tarHasExclude ? ["--exclude=*/.repos/*"] : []),
          ];
          const proc = await k.spawn("/bin/tar", tarArgs, {
            pty: false,
            cwd: "/",
            user: "root",
          });
          // Drain stdout/stderr concurrently so kwtty backpressure never stalls stdin.
          void proc.stdout.cancel().catch(() => {});
          void proc.stderr.cancel().catch(() => {});
          const stream = canNativeGunzip
            ? res.body.pipeThrough(new DecompressionStream("gzip"))
            : res.body;
          await stream.pipeTo(proc.stdin);
          const end = await proc.ended;
          if (end.type === "exit" && end.code === 0) {
            const moved = await execGuest(
              `root=$(find ${shellQuote(unpackDir)} -mindepth 1 -maxdepth 1 -type d | head -n 1) && ` +
                `if [ -n "$root" ]; then ` +
                `for entry in "$root"/* "$root"/.[!.]* "$root"/..?*; do ` +
                `[ -e "$entry" ] || [ -L "$entry" ] || continue; ` +
                `mv "$entry" ${shellQuote(activeWorkspaceDir)}/; ` +
                `done; fi && ` +
                `rm -rf ${shellQuote(unpackDir)}`,
              { cwd: "/", timeoutMs: 60_000 },
            );
            unpackedViaTarball = moved.exitCode === 0;
          } else {
            await execGuest(`rm -rf ${shellQuote(unpackDir)}`, { cwd: "/" }).catch(() => {});
          }
        }
      } catch {
        unpackedViaTarball = false;
        await execGuest(`rm -rf ${shellQuote(unpackDir)}`, { cwd: "/" }).catch(() => {});
      }

      if (unpackedViaTarball) {
        needsBackgroundGit = true;
        freshlyUnpackedRepo = true;
      } else {
        // Fallback: clone directly over Wisp TCP if tarball proxy is unavailable.
        await execGuest(
          `if ! command -v git >/dev/null 2>&1; then apk add --no-cache git ca-certificates >/dev/null 2>&1 || true; fi`,
          { cwd: "/", timeoutMs: 120_000 },
        );
        const cloneUrl = `https://github.com/${activeRepoFullName}.git`;
        await execGuest(
          `if command -v git >/dev/null 2>&1; then git clone --depth 1 --branch ${shellQuote(req.defaultBranch || "main")} ${shellQuote(cloneUrl)} ${shellQuote(activeWorkspaceDir)} || git clone --depth 1 ${shellQuote(cloneUrl)} ${shellQuote(activeWorkspaceDir)}; fi`,
          { cwd: "/workspace", timeoutMs: 180_000 },
        );
      }
    } else {
      const hasGitDir = await execGuest(`test -d ${shellQuote(`${activeWorkspaceDir}/.git`)}`, {
        cwd: "/",
      });
      needsBackgroundGit = hasGitDir.exitCode !== 0;
    }
  }

  // Emit ready immediately; flush dirty cladefs extents asynchronously so the agent is not blocked.
  post({
    type: "status",
    phase: "ready",
    stage: "ready",
    cellId: req.cellId,
    workspaceDir: activeWorkspaceDir,
  });

  void syncAndFlushDisk()
    .then(async () => {
      // Seed the org-wide repo base cladefs cell once so future threads O(1)-fork in <100ms.
      if (freshlyUnpackedRepo && repoBaseCellId) {
        await transport
          .openCell({ cellId: repoBaseCellId, parentCellId: req.cellId })
          .catch(() => {});
      }
    })
    .catch(() => {});

  if (needsBackgroundGit && activeRepoFullName) {
    void hydrateGitMetadataInBackground(
      activeRepoFullName,
      activeWorkspaceDir,
      req.defaultBranch || "main",
    );
  }
}

self.addEventListener("message", (evt: MessageEvent<UnkernelWorkerRequest>) => {
  const msg = evt.data;
  if (!msg) return;

  if (msg.type === "boot") {
    void bootVm(msg).catch((err) => {
      post({
        type: "status",
        phase: "error",
        stage: "boot-error",
        info: err instanceof Error ? err.message : String(err),
      });
    });
    return;
  }

  if (msg.type === "tool.call") {
    void handleToolCall(msg.tool, msg.args).then(
      (result) => {
        post({ type: "tool.result", callId: msg.callId, ok: true, result });
      },
      (err) => {
        post({
          type: "tool.result",
          callId: msg.callId,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      },
    );
    return;
  }

  if (msg.type === "flush") {
    void syncAndFlushDisk().then(
      () => post({ type: "flushed", ...(msg.reqId ? { reqId: msg.reqId } : {}), ok: true }),
      (err) =>
        post({
          type: "flushed",
          ...(msg.reqId ? { reqId: msg.reqId } : {}),
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        }),
    );
    return;
  }

  if (msg.type === "stop") {
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    void closeAllPtys()
      .then(() => syncAndFlushDisk().catch(() => {}))
      .finally(() => {
        const k = kernel;
        kernel = null;
        if (disk) {
          disk.close();
          disk = null;
        }
        if (k) {
          void k.stop().catch(() => {});
        }
      });
  }
});
