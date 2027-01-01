// oxlint-disable effecttsgo/node-builtin-import -- Integration tests exercise real git repos, local PTYs, and loopback HTTP RPCs.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  HostToCloudFrameJson,
  type DiscoveredHostProvider,
  type HostId,
  type HostToCloudFrame,
  type PtyId,
} from "@t3tools/contracts/hostRunner";
import * as Schema from "effect/Schema";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { HostRunner } from "./HostRunner.ts";
import { PtySupervisor } from "./PtySupervisor.ts";
import { WorkspaceAbilities } from "./WorkspaceAbilities.ts";

const decodeHostFrame = Schema.decodeUnknownSync(HostToCloudFrameJson);

async function waitFor(predicate: () => boolean, timeout = 10_000): Promise<void> {
  await expect.poll(predicate, { timeout, interval: 20 }).toBe(true);
}

function postJson(
  url: string,
  body: unknown,
  headers?: Readonly<Record<string, string>>,
): Promise<{ readonly status: number; readonly json: () => unknown }> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = NodeHttp.request(
      url,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": String(Buffer.byteLength(payload)),
          ...headers,
        },
      },
      (res) => {
        const chunks: Array<Buffer> = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({
            status: res.statusCode ?? 0,
            json: () => JSON.parse(text),
          });
        });
      },
    );
    req.on("error", reject);
    req.end(payload);
  });
}

function initGitRepo(dir: string): void {
  NodeChildProcess.execFileSync("git", ["init", "-b", "main"], { cwd: dir });
  NodeChildProcess.execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  NodeChildProcess.execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir });
}

describe("HostRunner capabilities (PTY, WorkspaceAbilities, LoopbackServer)", () => {
  const tempDirs: Array<string> = [];
  const runners: Array<HostRunner> = [];
  const ptySupervisors: Array<PtySupervisor> = [];

  afterEach(async () => {
    for (const runner of runners.splice(0)) {
      await runner.stop();
    }
    for (const sup of ptySupervisors.splice(0)) {
      await sup.shutdown();
    }
    for (const dir of tempDirs.splice(0)) {
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  });

  it("supervises PTY spawn/write/resize/output/resume/ack/kill with deploy-survival replay semantics", async () => {
    const workspaceDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "d7-pty-test-"));
    tempDirs.push(workspaceDir);

    const abilities = new WorkspaceAbilities([
      { id: "ws-1", label: "Test WS", path: workspaceDir },
    ]);
    const frames: Array<HostToCloudFrame> = [];
    const supervisor = new PtySupervisor({
      workspaceAbilities: abilities,
      emit: (frame) => frames.push(frame),
      // Force piped fallback so the test is deterministic in headless CI containers.
      loadNodePty: () => null,
    });
    ptySupervisors.push(supervisor);

    const ptyId = "pty-1" as PtyId;
    const threadId = "thr-pty-1" as ThreadId;
    const spawned = await supervisor.spawn({
      ptyId,
      threadId,
      workspacePath: workspaceDir,
      shell: process.execPath,
      args: [
        "-e",
        [
          "process.stdout.write('READY\\n');",
          "process.stdin.setEncoding('utf8');",
          "process.stdin.on('data', (chunk) => {",
          "  const trimmed = chunk.trim();",
          "  if (trimmed === 'QUIT') { process.stdout.write('BYE\\n'); process.exit(0); }",
          "  process.stdout.write('ECHO:' + trimmed + '\\n');",
          "});",
        ].join(" "),
      ],
      cols: 100,
      rows: 30,
    });
    expect(spawned.ptyId).toBe(ptyId);
    expect(spawned.pid).toBeGreaterThan(0);
    expect(spawned.cols).toBe(100);
    expect(spawned.rows).toBe(30);

    await waitFor(() => frames.some((f) => f.type === "pty.output" && f.data.includes("READY")));

    const resized = supervisor.resize({ ptyId, cols: 120, rows: 40 });
    expect(resized).toEqual({ ok: true, cols: 120, rows: 40 });
    expect(supervisor.listActive()[0]).toMatchObject({
      ptyId,
      threadId,
      cols: 120,
      rows: 40,
      exited: false,
    });

    const readySeq = Math.max(...frames.filter((f) => f.type === "pty.output").map((f) => f.seq));

    supervisor.write({ ptyId, data: "hello-world\n" });
    await waitFor(() =>
      frames.some((f) => f.type === "pty.output" && f.data.includes("ECHO:hello-world")),
    );

    // Simulate reconnect: clear received frames and resume from readySeq.
    const beforeResumeCount = frames.length;
    const resumed = supervisor.resume({ ptyId, fromSeq: readySeq });
    expect(resumed.replayedCount).toBeGreaterThanOrEqual(1);
    expect(resumed.exited).toBe(false);
    expect(resumed.truncated).toBe(false);
    const replayedFrames = frames.slice(beforeResumeCount);
    expect(
      replayedFrames.some((f) => f.type === "pty.output" && f.data.includes("ECHO:hello-world")),
    ).toBe(true);

    // Exit cleanly and verify ack reclaims the completed PTY entry.
    supervisor.write({ ptyId, data: "QUIT\n" });
    await waitFor(() => frames.some((f) => f.type === "pty.exit" && f.ptyId === ptyId));
    const exitFrame = frames.find((f) => f.type === "pty.exit" && f.ptyId === ptyId);
    expect(exitFrame?.type).toBe("pty.exit");
    if (exitFrame?.type === "pty.exit") {
      expect(exitFrame.exitCode).toBe(0);
      expect(supervisor.listActive()).toHaveLength(1);
      expect(supervisor.listActive()[0]?.exited).toBe(true);

      supervisor.ack({ ptyId, seq: exitFrame.seq });
      expect(supervisor.listActive()).toHaveLength(0);
    }

    // Spawn a second long-running PTY and test kill().
    const pty2 = "pty-kill" as PtyId;
    await supervisor.spawn({
      ptyId: pty2,
      workspacePath: workspaceDir,
      shell: process.execPath,
      args: ["-e", "setInterval(() => {}, 1000)"],
    });
    expect(supervisor.kill({ ptyId: pty2, signal: "SIGTERM" })).toEqual({ ok: true });
    await waitFor(() => frames.some((f) => f.type === "pty.exit" && f.ptyId === pty2));
  });

  it("enforces bounded PTY ring buffer truncation when output exceeds maxBufferBytes", async () => {
    const workspaceDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "d7-pty-ring-"));
    tempDirs.push(workspaceDir);

    const abilities = new WorkspaceAbilities([
      { id: "ws-1", label: "Test WS", path: workspaceDir },
    ]);
    const frames: Array<HostToCloudFrame> = [];
    const supervisor = new PtySupervisor({
      workspaceAbilities: abilities,
      emit: (frame) => frames.push(frame),
      maxBufferBytes: 128,
      loadNodePty: () => null,
    });
    ptySupervisors.push(supervisor);

    const ptyId = "pty-ring" as PtyId;
    await supervisor.spawn({
      ptyId,
      workspacePath: workspaceDir,
      shell: process.execPath,
      args: [
        "-e",
        "for (let i = 0; i < 20; i++) process.stdout.write('LINE_' + i + '_' + 'x'.repeat(40) + '\\n');",
      ],
    });
    await waitFor(() => frames.some((f) => f.type === "pty.exit" && f.ptyId === ptyId));

    const resumed = supervisor.resume({ ptyId, fromSeq: 0 });
    expect(resumed.truncated).toBe(true);
    expect(resumed.exited).toBe(true);
  });

  it("supports fs.search (rg + fallback), git.branches, git.worktreeCreate/Remove, off-branch checkpoints, provider discovery, and path-traversal rejection", async () => {
    const parentDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "d7-ws-abilities-"));
    tempDirs.push(parentDir);
    const repoDir = NodePath.join(parentDir, "repo");
    const outsideDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "d7-outside-"));
    tempDirs.push(outsideDir);
    await NodeFSP.mkdir(repoDir, { recursive: true });
    initGitRepo(repoDir);

    await NodeFSP.writeFile(
      NodePath.join(repoDir, "alpha.txt"),
      "first line\nNeedleInHaystack\nthird line\n",
      "utf8",
    );
    await NodeFSP.writeFile(NodePath.join(repoDir, "beta.txt"), "needle lowercase\n", "utf8");
    await NodeFSP.mkdir(NodePath.join(repoDir, "node_modules", "pkg"), { recursive: true });
    await NodeFSP.writeFile(
      NodePath.join(repoDir, "node_modules", "pkg", "ignored.js"),
      "NeedleInHaystack should be skipped\n",
      "utf8",
    );
    NodeChildProcess.execFileSync("git", ["add", "alpha.txt", "beta.txt"], { cwd: repoDir });
    NodeChildProcess.execFileSync("git", ["commit", "-m", "initial"], { cwd: repoDir });
    NodeChildProcess.execFileSync("git", ["branch", "feature/demo"], { cwd: repoDir });

    // Register parentDir so worktrees created as siblings under parentDir stay inside registered roots.
    const abilities = new WorkspaceAbilities([{ id: "ws-root", label: "Root", path: parentDir }]);

    // 1. fs.search (default path + forced JS fallback)
    const searchAuto = await abilities.fsSearch({
      workspacePath: repoDir,
      query: "NeedleInHaystack",
    });
    expect(searchAuto.truncated).toBe(false);
    expect(searchAuto.matches).toEqual([{ path: "alpha.txt", line: 2, text: "NeedleInHaystack" }]);

    const searchFallback = await abilities.fsSearch(
      { workspacePath: repoDir, query: "needle", maxResults: 1 },
      { disableRg: true },
    );
    expect(searchFallback.truncated).toBe(true);
    expect(searchFallback.matches).toHaveLength(1);
    expect(searchFallback.matches[0]?.path).not.toContain("node_modules");

    // 2. git.branches
    const branches = await abilities.gitBranches({ workspacePath: repoDir });
    expect(branches.current).toBe("main");
    expect(branches.branches).toContain("main");
    expect(branches.branches).toContain("feature/demo");

    // 3. git.worktreeCreate & git.worktreeRemove + path-traversal rejection
    const wtPath = NodePath.join(parentDir, "wt-feature");
    const createdWt = await abilities.gitWorktreeCreate({
      workspacePath: repoDir,
      branch: "wt-branch-1",
      baseRef: "main",
      worktreePath: wtPath,
    });
    expect(createdWt.branch).toBe("wt-branch-1");
    expect(createdWt.headSha).toMatch(/^[0-9a-f]{40}$/);
    const wtReadme = await NodeFSP.readFile(NodePath.join(wtPath, "alpha.txt"), "utf8");
    expect(wtReadme).toContain("NeedleInHaystack");

    const removedWt = await abilities.gitWorktreeRemove({
      workspacePath: repoDir,
      worktreePath: wtPath,
    });
    expect(removedWt.removed).toBe(true);

    // Reject path traversal outside registered roots for worktreeCreate/Remove and fsRead.
    await expect(
      abilities.gitWorktreeCreate({
        workspacePath: repoDir,
        branch: "escape-branch",
        worktreePath: NodePath.join(outsideDir, "escaped-wt"),
      }),
    ).rejects.toThrow(/escapes registered Host Runner workspace roots/i);

    await expect(
      abilities.gitWorktreeRemove({
        workspacePath: repoDir,
        worktreePath: NodePath.join(outsideDir, "escaped-wt"),
      }),
    ).rejects.toThrow(/escapes registered Host Runner workspace roots/i);

    await expect(
      abilities.fsRead({
        workspacePath: repoDir,
        relativePath: "../../outside.txt",
      }),
    ).rejects.toThrow(/escapes workspace root/i);

    // 4. Off-branch git.checkpointCapture & git.checkpointRestore (HEAD and real index untouched!)
    const headBefore = NodeChildProcess.execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: repoDir,
      encoding: "utf8",
    }).trim();
    // Stage a specific change in the real git index BEFORE capturing checkpoint.
    await NodeFSP.writeFile(NodePath.join(repoDir, "staged.txt"), "staged-content\n", "utf8");
    NodeChildProcess.execFileSync("git", ["add", "staged.txt"], { cwd: repoDir });
    const stagedBefore = NodeChildProcess.execFileSync("git", ["diff", "--cached"], {
      cwd: repoDir,
      encoding: "utf8",
    });

    // Also make an unstaged edit and an untracked file.
    await NodeFSP.writeFile(NodePath.join(repoDir, "alpha.txt"), "modified-for-cp\n", "utf8");
    await NodeFSP.writeFile(NodePath.join(repoDir, "untracked.txt"), "hello-untracked\n", "utf8");

    const captured = await abilities.gitCheckpointCapture({
      workspacePath: repoDir,
      refName: "refs/d7/checkpoints/turn-1",
      message: "Snapshot turn 1",
    });
    expect(captured.refName).toBe("refs/d7/checkpoints/turn-1");
    expect(captured.commitSha).toMatch(/^[0-9a-f]{40}$/);

    // Verify HEAD, branch, and real git index are completely untouched!
    const headAfterCapture = NodeChildProcess.execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: repoDir,
      encoding: "utf8",
    }).trim();
    const branchAfterCapture = NodeChildProcess.execFileSync(
      "git",
      ["rev-parse", "--abbrev-ref", "HEAD"],
      { cwd: repoDir, encoding: "utf8" },
    ).trim();
    const stagedAfterCapture = NodeChildProcess.execFileSync("git", ["diff", "--cached"], {
      cwd: repoDir,
      encoding: "utf8",
    });
    expect(headAfterCapture).toBe(headBefore);
    expect(branchAfterCapture).toBe("main");
    expect(stagedAfterCapture).toBe(stagedBefore);

    // Reject capturing into a branch ref under refs/heads/.
    await expect(
      abilities.gitCheckpointCapture({
        workspacePath: repoDir,
        refName: "refs/heads/main",
      }),
    ).rejects.toThrow(/off-branch/i);

    // Now mutate working tree: edit alpha.txt, delete untracked.txt, add extra.txt.
    await NodeFSP.writeFile(NodePath.join(repoDir, "alpha.txt"), "corrupted-later\n", "utf8");
    await NodeFSP.unlink(NodePath.join(repoDir, "untracked.txt"));
    await NodeFSP.writeFile(NodePath.join(repoDir, "extra.txt"), "should-disappear\n", "utf8");

    const restored = await abilities.gitCheckpointRestore({
      workspacePath: repoDir,
      commitSha: captured.commitSha,
    });
    expect(restored).toEqual({ restored: true, commitSha: captured.commitSha });

    expect(await NodeFSP.readFile(NodePath.join(repoDir, "alpha.txt"), "utf8")).toBe(
      "modified-for-cp\n",
    );
    expect(await NodeFSP.readFile(NodePath.join(repoDir, "untracked.txt"), "utf8")).toBe(
      "hello-untracked\n",
    );
    await expect(NodeFSP.access(NodePath.join(repoDir, "extra.txt"))).rejects.toThrow();

    // HEAD and real index still untouched after restore!
    const headAfterRestore = NodeChildProcess.execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: repoDir,
      encoding: "utf8",
    }).trim();
    const stagedAfterRestore = NodeChildProcess.execFileSync("git", ["diff", "--cached"], {
      cwd: repoDir,
      encoding: "utf8",
    });
    expect(headAfterRestore).toBe(headBefore);
    expect(stagedAfterRestore).toBe(stagedBefore);

    // 5. discoverProviders against a synthetic PATH
    const fakeBinDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "d7-fake-bin-"));
    tempDirs.push(fakeBinDir);
    const fakeClaude = NodePath.join(fakeBinDir, "claude");
    await NodeFSP.writeFile(fakeClaude, "#!/bin/sh\necho 'claude 2.1.0'\n", "utf8");
    await NodeFSP.chmod(fakeClaude, 0o755);

    const discovered = await abilities.discoverProviders({ pathEnv: fakeBinDir });
    expect(discovered.map((p) => p.id)).toEqual([
      "claude",
      "codex",
      "antigravity",
      "opencode",
      "copilot",
      "cursor",
      "pi",
    ]);
    const claudeEntry = discovered.find((p) => p.id === "claude");
    const codexEntry = discovered.find((p) => p.id === "codex");
    expect(claudeEntry).toEqual({
      id: "claude",
      command: "claude",
      installed: true,
      resolvedPath: fakeClaude,
      version: "claude 2.1.0",
    });
    expect(codexEntry).toEqual({
      id: "codex",
      command: "codex",
      installed: false,
      resolvedPath: null,
      version: null,
    });
  });

  it("exposes LoopbackServer with bearer auth enforcement and dispatches direct + tunneled HostRunner RPCs", async () => {
    const workspaceDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "d7-loopback-"));
    tempDirs.push(workspaceDir);
    initGitRepo(workspaceDir);
    await NodeFSP.writeFile(
      NodePath.join(workspaceDir, "hello.ts"),
      "export const x = 42;\n",
      "utf8",
    );
    NodeChildProcess.execFileSync("git", ["add", "hello.ts"], { cwd: workspaceDir });
    NodeChildProcess.execFileSync("git", ["commit", "-m", "init"], { cwd: workspaceDir });

    const runner = new HostRunner({
      hostId: "host-loopback" as HostId,
      label: "Loopback Test Host",
      workspaces: [{ id: "ws-1", label: "WS", path: workspaceDir }],
      enableLoopback: true,
      loadNodePty: () => null,
    });
    runners.push(runner);
    expect(runner.loopbackCredentials()).toBeNull();

    await runner.start();
    const creds = runner.loopbackCredentials();
    expect(creds).not.toBeNull();
    expect(creds!.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(creds!.token.length).toBeGreaterThanOrEqual(32);

    const caps = runner.capabilities();
    expect(caps.loopbackUrl).toBe(creds!.url);
    expect(caps.activePtys).toEqual([]);

    // Unauthorized request is rejected with 401.
    const unauthRes = await postJson(`${creds!.url}/rpc`, {
      method: "git.branches",
      params: { workspacePath: workspaceDir },
    });
    expect(unauthRes.status).toBe(401);

    // Wrong token is rejected with 401.
    const badTokenRes = await postJson(
      `${creds!.url}/rpc`,
      { method: "git.branches", params: { workspacePath: workspaceDir } },
      { Authorization: "Bearer wrong-token" },
    );
    expect(badTokenRes.status).toBe(401);

    // Harness RPCs are forbidden on LoopbackServer (403).
    const forbiddenRes = await postJson(
      `${creds!.url}/rpc`,
      { method: "harness.kill", params: { harnessId: "h-1" } },
      { Authorization: `Bearer ${creds!.token}` },
    );
    expect(forbiddenRes.status).toBe(403);

    // Direct fs.search over LoopbackServer succeeds.
    const searchRes = await postJson(
      `${creds!.url}/rpc`,
      {
        method: "fs.search",
        params: { workspacePath: workspaceDir, query: "export const x" },
      },
      { Authorization: `Bearer ${creds!.token}` },
    );
    expect(searchRes.status).toBe(200);
    const searchJson = searchRes.json() as {
      ok: boolean;
      result: { matches: Array<{ path: string; line: number; text: string }> };
    };
    expect(searchJson.ok).toBe(true);
    expect(searchJson.result.matches).toEqual([
      { path: "hello.ts", line: 1, text: "export const x = 42;" },
    ]);

    // Direct host.discoverProviders over LoopbackServer succeeds.
    const providersRes = await postJson(
      `${creds!.url}/rpc`,
      { method: "host.discoverProviders", params: {} },
      { Authorization: `Bearer ${creds!.token}` },
    );
    expect(providersRes.status).toBe(200);
    const providersJson = providersRes.json() as {
      ok: boolean;
      result: ReadonlyArray<DiscoveredHostProvider>;
    };
    expect(providersJson.ok).toBe(true);
    expect(providersJson.result).toHaveLength(7);

    // Exercise HostRunner tunneled dispatch for pty.spawn / pty.list / pty.kill.
    const outbound: Array<HostToCloudFrame> = [];
    runner.attachTransport({
      send(raw) {
        outbound.push(decodeHostFrame(raw));
      },
    });
    expect(outbound[0]?.type).toBe("host.hello");

    await runner.handleCloudFrame({
      type: "host.rpc.request",
      requestId: "req-pty-spawn",
      method: "pty.spawn",
      params: {
        ptyId: "pty-via-runner",
        workspacePath: workspaceDir,
        shell: process.execPath,
        args: ["-e", "process.stdout.write('HI_RUNNER\\n'); setTimeout(() => {}, 5000);"],
      },
    });
    const spawnReply = outbound.find(
      (f) => f.type === "host.rpc.response" && f.requestId === "req-pty-spawn",
    );
    expect(spawnReply?.type === "host.rpc.response" && spawnReply.ok).toBe(true);

    await waitFor(() =>
      outbound.some((f) => f.type === "pty.output" && f.data.includes("HI_RUNNER")),
    );

    // Loopback pty.list sees the live PTY spawned over the Cloud tunnel.
    const ptyListRes = await postJson(
      `${creds!.url}/rpc`,
      { method: "pty.list", params: {} },
      { Authorization: `Bearer ${creds!.token}` },
    );
    expect(ptyListRes.status).toBe(200);
    const ptyListJson = ptyListRes.json() as {
      ok: boolean;
      result: { ptys: Array<{ ptyId: string }> };
    };
    expect(ptyListJson.result.ptys.map((p) => p.ptyId)).toContain("pty-via-runner");

    await runner.handleCloudFrame({
      type: "host.rpc.request",
      requestId: "req-pty-kill",
      method: "pty.kill",
      params: { ptyId: "pty-via-runner", signal: "SIGKILL" },
    });
  });
});
