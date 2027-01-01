// oxlint-disable effecttsgo/node-builtin-import -- Runs the real shell commands and git.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import type { DoAgentToolExec } from "../../../server/src/cloudflare/doAgentLoop.ts";
import type { AppEnv } from "../env.ts";
import { cloneGitHubRepoIntoVm, parseGitHubRepoSpec } from "./cloud-github-clone.ts";

describe("cloneGitHubRepoIntoVm", () => {
  let root: string;
  let workspace: string;
  let destinationPath: string;
  let beforeGit: () => void;

  /** Runs the real commands, with a repository on disk as GitHub. */
  const vm: DoAgentToolExec = {
    exec: (cmd, args, opts) =>
      new Promise((resolve, reject) => {
        if (cmd === "git") beforeGit();
        if (opts?.signal?.aborted) return reject(opts.signal.reason);
        const env = {
          ...process.env,
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: `url.file://${root}/github/.insteadOf`,
          GIT_CONFIG_VALUE_0: "https://github.com/",
        };
        NodeChildProcess.execFile(cmd, args, { env }, (error, stdout, stderr) => {
          resolve({ stdout, stderr, exitCode: error ? 1 : 0 });
        });
      }),
  };
  const clone = (signal?: AbortSignal) =>
    cloneGitHubRepoIntoVm({
      vm,
      env: {} as AppEnv,
      ownerUserId: "usr_alice",
      spec: parseGitHubRepoSpec("acme/app")!,
      destinationPath,
      ref: "main",
      ...(signal ? { signal } : {}),
    });

  beforeEach(() => {
    root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "d7-clone-"));
    workspace = NodePath.join(root, "workspace");
    destinationPath = NodePath.join(workspace, "app");
    beforeGit = () => {};
    const repository = NodePath.join(root, "github/acme/app.git");
    NodeFS.mkdirSync(repository, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(repository, "README.md"), "app");
    const git = (...args: string[]) =>
      NodeChildProcess.execFileSync(
        "git",
        ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
        {
          cwd: repository,
        },
      );
    git("init", "--quiet", "--initial-branch=main");
    git("add", ".");
    git("commit", "--quiet", "--message=first");
  });
  afterEach(() => NodeFS.rmSync(root, { recursive: true, force: true }));

  it("fills a missing folder, and one that holds only folders", async () => {
    await clone();
    expect(NodeFS.readdirSync(workspace)).toEqual(["app"]);
    expect(NodeFS.readdirSync(destinationPath).toSorted()).toEqual([".git", "README.md"]);

    NodeFS.rmSync(destinationPath, { recursive: true });
    NodeFS.mkdirSync(NodePath.join(destinationPath, "packages/web"), { recursive: true });
    await clone();
    expect(NodeFS.readdirSync(destinationPath).toSorted()).toEqual([".git", "README.md"]);
  });

  it("leaves files alone that are there before the clone, or appear during it", async () => {
    const notes = () => NodeFS.writeFileSync(NodePath.join(destinationPath, "notes.txt"), "mine");
    NodeFS.mkdirSync(destinationPath, { recursive: true });
    notes();
    await expect(clone()).rejects.toThrow("already has files in it");
    expect(NodeFS.readdirSync(destinationPath)).toEqual(["notes.txt"]);

    NodeFS.rmSync(NodePath.join(destinationPath, "notes.txt"));
    beforeGit = notes;
    await expect(clone()).rejects.toThrow("already has files in it");
    expect(NodeFS.readdirSync(destinationPath)).toEqual(["notes.txt"]);
    expect(NodeFS.readdirSync(workspace)).toEqual(["app"]);
  });

  it("leaves nothing behind when it is cancelled", async () => {
    const attempt = new AbortController();
    beforeGit = () => {
      NodeFS.mkdirSync(NodePath.join(workspace, ".app.cloning/.git"), { recursive: true });
      attempt.abort();
    };
    await expect(clone(attempt.signal)).rejects.toThrow();
    expect(NodeFS.readdirSync(workspace)).toEqual([]);
    expect(NodeFS.existsSync(destinationPath)).toBe(false);
  });
});
