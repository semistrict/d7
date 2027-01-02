import type { DoSqlStorage } from "@t3tools/shared/doSqliteClient";

import type { DoAgentToolExec } from "../../../server/src/cloudflare/doAgentLoop.ts";
import type { AppEnv, LinuxVmDoNamespace, LinuxVmDoStub } from "../env.ts";
import {
  CLOUD_WORKSPACE_BASE_DIR,
  createWorktree,
  hasWorkInWorktrees,
  listCloudProjectRepos,
  normalizeCloudCloneDestinationPath,
  readCloudProjectRepoByProjectId,
  removeRootCheckout,
  updateRootCheckout,
  warmCheckout,
  type CloudProjectRepoRow,
} from "./cloud-github-clone.ts";
import { CloudThreadMachines } from "./cloud-thread-machines.ts";

const WORKTREES_DIR = "/home/agent/worktrees";

/**
 * The project as the thread has it: with its checkout at a path of the thread's own, in the thread's
 * own machine. As with git worktrees on other machines, the path tells whose files are meant.
 */
export function repoInWorktree(repo: CloudProjectRepoRow, threadId: string): CloudProjectRepoRow {
  const root = `${WORKTREES_DIR}/${repo.name}/${encodeURIComponent(threadId)}`;
  return {
    ...repo,
    repo_root: root,
    workspace_root: root + repo.workspace_root.slice(repo.repo_root.length),
  };
}

/** The thread whose worktree `path` is in. Null for paths in the root machine. */
export function worktreeOwner(path: string): string | null {
  const [name, threadId] = path.startsWith(`${WORKTREES_DIR}/`)
    ? path.slice(WORKTREES_DIR.length + 1).split("/")
    : [];
  return name && threadId ? decodeURIComponent(threadId) : null;
}

/** A folder that a client names: in a worktree, or else in the root machine's workspace. */
export function normalizeCloudWorkspacePath(path: string): string {
  const trimmed = path.trim().replace(/\/+$/, "");
  if (trimmed === CLOUD_WORKSPACE_BASE_DIR || worktreeOwner(trimmed) !== null) return trimmed;
  return normalizeCloudCloneDestinationPath(trimmed, "workspace");
}

interface CloudThreadWorkspacesDeps {
  readonly sql: DoSqlStorage;
  readonly env: AppEnv;
  readonly machines: LinuxVmDoNamespace;
  /** The name of the machine that the others are forks of. */
  readonly rootName: string;
  readonly owner: () => string;
  readonly exec: (machine: LinuxVmDoStub) => DoAgentToolExec;
  /** Null if its project, or every thread in the worktree, was deleted. */
  readonly worktreeOf: (
    threadId: string,
  ) => { readonly repo: CloudProjectRepoRow; readonly branch: string | null } | null;
  /** Whether all threads in the worktree were deleted long ago. */
  readonly isAbandoned: (threadId: string) => boolean;
  readonly background: (work: Promise<unknown>) => void;
}

/**
 * The files of one linked cloud machine: every project checked out in the root machine, and a fork
 * of that for each worktree, with its project brought to the newest commit first.
 */
export class CloudThreadWorkspaces {
  readonly #deps: CloudThreadWorkspacesDeps;
  readonly #machines: CloudThreadMachines;
  #rootChanges: Promise<unknown> = Promise.resolve();
  #spareWork: Promise<unknown> = Promise.resolve();
  #spareRequested = false;
  #unlinked = false;

  constructor(deps: CloudThreadWorkspacesDeps) {
    this.#deps = deps;
    this.#machines = new CloudThreadMachines(
      deps.sql,
      deps.machines,
      deps.rootName,
      deps.isAbandoned,
      (machine) => hasWorkInWorktrees(deps.exec(machine), WORKTREES_DIR),
    );
  }

  get root(): LinuxVmDoStub {
    return this.#machines.root;
  }

  /** Starts on a worktree for a thread without work, so that its first command waits less. */
  createWorktree(threadId: string, baseRef: string | null): void {
    const repo = this.#deps.worktreeOf(threadId)?.repo;
    if (!repo) return;
    this.#machines.delete(threadId);
    this.#machines.assign(threadId, repo.project_id, baseRef);
    this.#deps.background(this.#openWorktree(threadId).catch(() => {})); // Its first turn tries again.
  }

  /** The machine with the files at `path`, ready to run commands there. */
  async open(path: string): Promise<LinuxVmDoStub> {
    const owner = worktreeOwner(path);
    return owner === null ? this.root : this.#openWorktree(owner);
  }

  /** Whether commands at `path` have a machine. If not, one would start that nobody removes. */
  has(path: string): boolean {
    const owner = worktreeOwner(path);
    return owner === null ? !this.#unlinked : this.#machines.has(owner);
  }

  /** Has the machine of `path` running by the time its next command comes. */
  wake(path: string): void {
    const owner = worktreeOwner(path);
    const machine = owner === null ? this.root : this.#machines.find(owner);
    if (machine && !this.#unlinked) this.#deps.background(machine.exec("true").catch(() => {}));
  }

  /** Waits for the worktree, because its branch may have another version than the root has. */
  async readFile(path: string): ReturnType<LinuxVmDoStub["readFile"]> {
    return (await this.open(path)).readFile(path);
  }

  async writeFile(path: string, contentBase64: string): Promise<void> {
    if (worktreeOwner(path) !== null) {
      return (await this.open(path)).writeFile(path, contentBase64);
    }
    await this.changeRoot(() => this.root.writeFile(path, contentBase64));
  }

  /** Brings a project of the root, or all of them, to the newest commit on GitHub. */
  async refresh(projectId?: string): Promise<void> {
    const projectIds = projectId
      ? [projectId]
      : listCloudProjectRepos(this.#deps.sql).map((repo) => repo.project_id);
    for (const id of projectIds) {
      await this.changeRoot(async (vm) => {
        const repo = readCloudProjectRepoByProjectId(this.#deps.sql, id);
        if (repo) await updateRootCheckout({ ...this.#checkout(vm, repo), sql: this.#deps.sql });
      }).catch((error) => console.warn(`[cloud-thread-workspaces] ${String(error)}`));
    }
  }

  /** Whether `refresh` and `prepareSpare` may have something to do tomorrow. */
  get needsMaintenance(): boolean {
    return this.#machines.needsCleaning || listCloudProjectRepos(this.#deps.sql).length > 0;
  }

  /** One change at a time. New worktrees get the projects as they are after it. */
  async changeRoot<T>(change: (vm: DoAgentToolExec) => Promise<T>): Promise<T> {
    const changed = this.#rootChanges.then(() => {
      if (this.#unlinked) throw new Error("The machine was unlinked.");
      return change(this.#deps.exec(this.root));
    });
    this.#rootChanges = changed.catch(() => {});
    try {
      return await changed;
    } finally {
      this.prepareSpare();
    }
  }

  /** Removes the checkout of a project that was deleted, unless there is work in it. */
  async removeCheckout(removed: CloudProjectRepoRow): Promise<void> {
    await this.changeRoot(async (vm) => {
      const repos = listCloudProjectRepos(this.#deps.sql);
      if (repos.some((repo) => repo.repo_root === removed.repo_root)) return;
      await removeRootCheckout(vm, removed);
    });
  }

  /** In the background, has a machine ready for the next new worktree, and no more than needed. */
  prepareSpare(): void {
    if (this.#spareRequested) return;
    this.#spareRequested = true;
    this.#spareWork = this.#spareWork
      .then(async () => {
        this.#spareRequested = false;
        if (this.#unlinked) return;
        await this.#machines.prepareSpare(listCloudProjectRepos(this.#deps.sql), (machine, repo) =>
          warmCheckout(this.#deps.exec(machine), repo),
        );
        await this.destroyDeleted();
      })
      .catch((error) => console.warn(`[cloud-thread-workspaces] ${String(error)}`));
    this.#deps.background(this.#spareWork);
  }

  /** False if a machine that nobody needs could not be destroyed, and has to be later. */
  destroyDeleted(): Promise<boolean> {
    return this.#machines.destroyDeleted();
  }

  /** Destroys all files. If `destroyDeleted` is false after this, some are left. */
  async unlink(): Promise<void> {
    this.#unlinked = true;
    await this.#machines.destroyAll();
  }

  async #openWorktree(threadId: string): Promise<LinuxVmDoStub> {
    const worktree = this.#deps.worktreeOf(threadId);
    if (this.#unlinked || !worktree) throw new Error("This worktree was deleted.");
    const { repo, branch } = worktree;
    return this.#machines.open(threadId, repo.project_id, async (machine, { heads, baseRef }) => {
      const head = heads[repo.project_id] ?? null;
      const wasOld = await createWorktree({
        ...this.#checkout(this.#deps.exec(machine), repo),
        worktreePath: repoInWorktree(repo, threadId).repo_root,
        branch,
        baseRef,
        head,
      });
      if (wasOld) this.#deps.background(this.refresh(repo.project_id));
      else this.prepareSpare();
    });
  }

  #checkout(vm: DoAgentToolExec, repo: CloudProjectRepoRow) {
    return { vm, repo, env: this.#deps.env, ownerUserId: this.#deps.owner() };
  }
}
