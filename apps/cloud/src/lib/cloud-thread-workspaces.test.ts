import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { runSqlMigrations } from "../db/migrate.ts";
import type { AppEnv } from "../env.ts";
import { createDurableObjectState } from "../testing/durableObject.ts";
import { createLinuxVms } from "../testing/linuxVms.ts";
import { parseGitHubRepoSpec, upsertCloudProjectRepo } from "./cloud-github-clone.ts";
import { CLOUD_THREAD_MACHINES_MIGRATION } from "./cloud-thread-machines.ts";
import { CloudThreadWorkspaces, repoInWorktree, worktreeOwner } from "./cloud-thread-workspaces.ts";

const [OLD, NEW] = ["a".repeat(40), "b".repeat(40)];

type Exec = NonNullable<NonNullable<Parameters<typeof createLinuxVms>[0]>["exec"]>;

function setUp(exec?: Exec) {
  let latest = OLD;
  let reached = true;
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(latest));
  const ctx = createDurableObjectState();
  runSqlMigrations(ctx.storage.sql, [
    {
      id: "repos",
      statements: [
        `CREATE TABLE d7_cloud_do_project_repos (project_id TEXT PRIMARY KEY, workspace_root TEXT,
          repo_root TEXT, canonical_key TEXT, provider TEXT, owner TEXT, name TEXT, remote_url TEXT,
          web_url TEXT, default_branch TEXT, created_at INTEGER)`,
      ],
    },
    CLOUD_THREAD_MACHINES_MIGRATION,
  ]);
  const sql = ctx.storage.sql as never;
  const repo = upsertCloudProjectRepo(sql, {
    projectId: "proj",
    workspaceRoot: "/home/agent/workspace/app/web",
    repoRoot: "/home/agent/workspace/app",
    spec: parseGitHubRepoSpec("acme/app")!,
    defaultBranch: "main",
    head: OLD,
  });
  const branches = new Map<string, string | null>();
  const abandoned = new Set<string>();
  const destroyed: string[] = [];
  const vms = createLinuxVms({
    exec: (cmd, args, opts, machine) =>
      exec?.(cmd, args, opts, machine) ??
      (/git reset|ls-tree/.test(args[1] ?? "") ? { stdout: `${latest}\n` } : undefined),
    destroy: (machine) => {
      destroyed.push(machine);
      if (!reached) throw new Error("Network connection lost.");
    },
  });
  const workspaces = new CloudThreadWorkspaces({
    sql,
    env: {
      USER_PROFILE_DO: { getByName: () => ({ getFreshForgeToken: async () => null }) },
    } as unknown as AppEnv,
    machines: vms.namespace,
    rootName: "root",
    owner: () => "usr",
    exec: (machine) => ({ exec: (cmd, args, opts) => machine.exec(cmd, args, opts) }),
    worktreeOf: (threadId) =>
      branches.has(threadId) ? { repo, branch: branches.get(threadId)! } : null,
    isAbandoned: (threadId) => abandoned.has(threadId),
    background: (work) => ctx.waitUntil(work),
  });
  const pathOf = (threadId: string) => repoInWorktree(repo, threadId).workspace_root;
  return {
    ...vms,
    workspaces,
    settle: () => ctx.background(),
    push: () => (latest = NEW),
    abandon: (threadId: string) => abandoned.add(threadId),
    destroyed,
    connect: (isConnected: boolean) => (reached = isConnected),
    commandsOf: (text: string) =>
      [...vms.machines].flatMap(([name, { commands }]) =>
        commands.filter((command) => command.includes(text)).map(() => name),
      ),
    addThread: (threadId: string, branch: string | null = null) => {
      branches.set(threadId, branch);
      return pathOf(threadId);
    },
    forks: () => [...vms.machines].filter(([, { parent }]) => parent === "root"),
  };
}

describe("CloudThreadWorkspaces", () => {
  afterEach(() => vi.restoreAllMocks());

  it("gives each thread a fork of the root, and keeps one ready for the next", async () => {
    const t = setUp();
    const one = t.addThread("one");
    expect(one).toBe("/home/agent/worktrees/app/one/web");
    expect(worktreeOwner(one)).toBe("one");
    await t.workspaces.writeFile("/home/agent/workspace/notes.txt", btoa("all"));
    await t.settle();
    const [spare] = t.forks();
    expect(spare![1].commands.at(-1)).toMatch(/ls-tree.* \/home\/agent\/workspace\/app main$/s);

    await t.workspaces.writeFile(`${one}/a.txt`, btoa("one"));
    await t.settle();
    expect(t.machines.get(spare![0])!.files.get(`${one}/a.txt`)).toBe(btoa("one"));
    expect(t.forks()).toHaveLength(2);

    const two = t.addThread("two");
    await Promise.all([t.workspaces.open(two), t.workspaces.open(two)]);
    await t.settle();
    expect(t.forks()).toHaveLength(3);
    expect(await t.workspaces.readFile(`${two}/a.txt`)).toEqual({ exists: false });
    expect(t.machines.get("root")!.files.has(`${one}/a.txt`)).toBe(false);

    t.abandon("one");
    t.workspaces.prepareSpare();
    await t.settle();
    expect(t.machines.has(spare![0])).toBe(false);
    expect(t.workspaces.has(one)).toBe(false);
  });

  it("destroys the root after its forks, and those that it could not destroy later", async () => {
    const t = setUp();
    const one = t.addThread("one");
    await t.workspaces.open(one);
    await t.settle();
    t.connect(false);
    await t.workspaces.unlink();
    expect(t.destroyed.at(-1)).toBe("root");
    expect(await t.workspaces.destroyDeleted()).toBe(false);
    t.connect(true);
    expect(await t.workspaces.destroyDeleted()).toBe(true);
    expect([...t.machines.keys()]).toEqual(["root"]);
    await expect(t.workspaces.open(one)).rejects.toThrow("deleted");
  });

  it("reads a file from the worktree, not from the root, while that is being made", async () => {
    const t = setUp();
    await t.workspaces.writeFile("/home/agent/workspace/app/web/a.txt", btoa("root"));
    const path = t.addThread("one", "feature");
    t.workspaces.createWorktree("one", null);
    expect(await t.workspaces.readFile(`${path}/a.txt`)).toEqual({ exists: false });
    expect(t.commandsOf("git checkout")).toHaveLength(1);
    await t.settle();
  });

  it("brings the thread's project to the newest commit, and then the root's too", async () => {
    const t = setUp();
    // Ends with the branch whose newest commit the checkout already has.
    const checkouts = () =>
      [...t.machines.values()].flatMap(({ commands }) =>
        commands
          .filter((command) => command.includes("git checkout"))
          .map((it) => it.split(" ").slice(-3)),
      );
    const { commandsOf } = t;
    t.workspaces.prepareSpare();
    await t.settle();
    await t.workspaces.open(t.addThread("current"));
    await t.settle();
    expect(commandsOf("git checkout")).toEqual([]);

    t.push();
    await t.workspaces.open(t.addThread("moved"));
    await t.settle();
    expect(commandsOf("git checkout")).toHaveLength(1);
    expect(commandsOf("git reset")).toEqual(["root"]);

    await t.workspaces.open(t.addThread("next"));
    await t.settle();
    expect(commandsOf("git checkout")).toHaveLength(1);

    await t.workspaces.open(t.addThread("branch", "feature"));
    expect(checkouts()).toEqual([
      ["main", "main", ""],
      ["main", "feature", "main"],
    ]);
  });

  it("checks a project out again in each thread whose fork may have work in it", async () => {
    const t = setUp((_cmd, args) => (args[1]?.includes("ls-tree") ? { stdout: "" } : undefined));
    t.workspaces.prepareSpare();
    await t.settle();
    await t.workspaces.open(t.addThread("one"));
    await t.settle();
    await Promise.all(["two", "three"].map((id) => t.workspaces.open(t.addThread(id))));
    await t.settle();
    expect(t.commandsOf("git checkout")).toHaveLength(3);
    // Nobody waits for the root to look at all of its projects.
    expect(t.commandsOf("git status").every((machine) => machine !== "root")).toBe(true);
  });

  it("starts again when Cloudflare resets a new machine", async () => {
    let resets = 0;
    const t = setUp((_cmd, args, _opts, machine) => {
      if (machine === "root" || !args[1]?.includes("mv --") || resets++ > 0) return;
      throw new Error("Durable Object reset because its code was updated.");
    });
    await t.workspaces.open(t.addThread("one"));
    expect(resets).toBe(2);
    await t.settle();
  });
});
