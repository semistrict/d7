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
      readonly type: "flushed";
      readonly reqId?: string;
      readonly ok: boolean;
      readonly error?: string;
    };

let kernel: KernelInstance | null = null;
let disk: CladefsBlockDevice | null = null;
let activeOrigin = "";
let activeThreadId = "";
let activeWorkspaceDir = "/workspace/scratch";
let activeRepoFullName: string | null = null;
let cachedBrokerToken: BrokerTokenSnapshot | null = null;
let flushTimer: ReturnType<typeof setTimeout> | null = null;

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
  options?: { readonly cwd?: string; readonly timeoutMs?: number },
): Promise<{ readonly stdout: string; readonly stderr: string; readonly exitCode: number }> {
  if (!kernel) {
    throw new Error("Browser unkernel VM is not running.");
  }
  const cwd = options?.cwd || activeWorkspaceDir;
  const fullCmd = `mkdir -p ${shellQuote(cwd)} && cd ${shellQuote(cwd)} && ${command}`;
  const res = await kernel.exec("/bin/sh", ["-lc", fullCmd], {
    user: "root",
    timeout: 60_000,
    signal: AbortSignal.timeout(options?.timeoutMs ?? 120_000),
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

  throw new Error(`Unsupported browser sandbox tool: ${tool}`);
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

  // Clone repository on first boot if configured and not yet present on the cladefs disk.
  if (activeRepoFullName) {
    const hasGitDir = await execGuest(`test -d ${shellQuote(`${activeWorkspaceDir}/.git`)}`, {
      cwd: "/",
    });
    if (hasGitDir.exitCode !== 0) {
      post({
        type: "status",
        phase: "booting",
        stage: "cloning-repo",
        info: activeRepoFullName,
      });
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
  }

  await syncAndFlushDisk().catch(() => {});

  post({
    type: "status",
    phase: "ready",
    stage: "ready",
    cellId: req.cellId,
    workspaceDir: activeWorkspaceDir,
  });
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
    void syncAndFlushDisk()
      .catch(() => {})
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
