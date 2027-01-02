import type { DoSqlStorage } from "@t3tools/shared/doSqliteClient";

import type { LinuxVmDoNamespace, LinuxVmDoStub } from "../env.ts";

export const CLOUD_THREAD_MACHINES_MIGRATION = {
  id: "016_cloud_thread_machines",
  statements: [
    `CREATE TABLE IF NOT EXISTS d7_cloud_do_thread_machines (
      machine TEXT PRIMARY KEY,
      thread_id TEXT UNIQUE,
      state TEXT NOT NULL,
      root_heads TEXT,
      heads TEXT NOT NULL DEFAULT '{}',
      base_ref TEXT
    )`,
    // The commit that the root's checkout was last brought to. Null while that is not known.
    "ALTER TABLE d7_cloud_do_project_repos ADD COLUMN head TEXT",
  ],
};

/** The commit of each project's checkout, by project id. */
export type ProjectHeads = Readonly<Record<string, string>>;

type MachineRow = {
  readonly machine: string;
  readonly thread_id: string | null;
  /**
   * `new`: may have no disk yet. `ready`: has started, with the root's files. `open`: also has its
   * thread's project as the thread needs it. `deleted`: still has to be destroyed.
   */
  readonly state: "new" | "ready" | "open" | "deleted";
  /** The heads that the root had when the disk was forked, or before. Null if it was not yet. */
  readonly root_heads: string | null;
  /** The heads of its own checkouts that are known to have nothing else in them. */
  readonly heads: string;
  /** What the thread's branch starts at, if it is a new one. Null for the default branch. */
  readonly base_ref: string | null;
};

/** What a machine has of its project before the thread's branch is checked out. */
export interface ThreadMachineStart {
  readonly heads: ProjectHeads;
  readonly baseRef: string | null;
}

/**
 * The Linux machines of one cloud machine. The root has all projects checked out. A thread with a
 * worktree has a machine of its own, whose disk is a fork of the root's. It takes seconds to fork and
 * start one, so a spare one waits for the next thread.
 */
export class CloudThreadMachines {
  readonly #sql: DoSqlStorage;
  readonly #machines: LinuxVmDoNamespace;
  readonly #rootName: string;
  readonly #isAbandoned: (threadId: string) => boolean;
  /** What is being done to a machine, for whoever else needs it done. */
  readonly #starting = new Map<string, Promise<void>>();
  readonly #opening = new Map<string, Promise<void>>();

  /** `isAbandoned` tells whether nobody can want the files of a thread back. */
  constructor(
    sql: DoSqlStorage,
    machines: LinuxVmDoNamespace,
    rootName: string,
    isAbandoned: (threadId: string) => boolean,
  ) {
    this.#sql = sql;
    this.#machines = machines;
    this.#rootName = rootName;
    this.#isAbandoned = isAbandoned;
  }

  get root(): LinuxVmDoStub {
    return this.#stub(this.#rootName);
  }

  /** The thread's machine, if it has one that is open. */
  find(threadId: string): LinuxVmDoStub | null {
    const row = this.#rowOf(threadId);
    return row?.state === "open" ? this.#stub(row.machine) : null;
  }

  /** Whether the thread has a machine. If not, a command would start a new one that nobody removes. */
  has(threadId: string): boolean {
    return this.#rowOf(threadId) !== undefined;
  }

  /** Gives the thread a machine, if it has none. At once, so that no two threads get the same one. */
  assign(threadId: string, baseRef: string | null = null): void {
    if (this.has(threadId)) return;
    const { machine } = this.#spares()[0] ?? this.#insert();
    this.#sql.exec(
      "UPDATE d7_cloud_do_thread_machines SET thread_id = ?, base_ref = ? WHERE machine = ?",
      threadId,
      baseRef,
      machine,
    );
  }

  /** The thread's machine. A new one is open once `prepare` has put the thread's project in place. */
  async open(
    threadId: string,
    prepare: (machine: LinuxVmDoStub, start: ThreadMachineStart) => Promise<void>,
  ): Promise<LinuxVmDoStub> {
    this.assign(threadId);
    const { machine, state } = this.#rowOf(threadId)!;
    const stub = this.#stub(machine);
    if (state !== "open") {
      await once(this.#opening, machine, () =>
        retryResets(async () => {
          await this.#start(machine);
          const row = this.#rowOf(threadId);
          if (!row) throw new Error("The thread was deleted.");
          const heads = JSON.parse(row.heads) as ProjectHeads;
          await prepare(stub, { heads, baseRef: row.base_ref });
          this.#sql.exec(
            "UPDATE d7_cloud_do_thread_machines SET state = 'open' WHERE machine = ? AND state = 'ready'",
            machine,
          );
        }),
      );
    }
    return stub;
  }

  /**
   * Has a machine with the root's files started for the next new thread. Until it has, which a large
   * change to the root can delay by minutes, threads get the one with the files from before. Then
   * `warm` has it load each project, for as long as it is a spare one, and returns the project's head.
   */
  async prepareSpare<T extends { readonly project_id: string }>(
    projects: Iterable<T>,
    warm: (machine: LinuxVmDoStub, project: T) => Promise<string | null>,
  ): Promise<void> {
    const rootHeads = this.#rootHeads();
    const { machine } =
      this.#spares().find((it) => it.root_heads === null || it.root_heads === rootHeads) ??
      this.#insert();
    await this.#start(machine);
    await this.#stub(machine).exec("true"); // It may have stopped since.
    this.#sql.exec(
      "UPDATE d7_cloud_do_thread_machines SET state = 'deleted' WHERE thread_id IS NULL AND machine <> ?",
      machine,
    );
    const readSpare = () => this.#spares().find((spare) => spare.machine === machine);
    for (const project of projects) {
      if (!readSpare()) return;
      const head = await warm(this.#stub(machine), project);
      const spare = readSpare();
      if (!spare || head === null) continue;
      this.#sql.exec(
        "UPDATE d7_cloud_do_thread_machines SET heads = ? WHERE machine = ?",
        JSON.stringify({ ...JSON.parse(spare.heads), [project.project_id]: head }),
        machine,
      );
    }
  }

  /** At once. `destroyDeleted` destroys it. */
  delete(threadId: string): void {
    this.#sql.exec(
      "UPDATE d7_cloud_do_thread_machines SET state = 'deleted', thread_id = NULL WHERE thread_id = ?",
      threadId,
    );
  }

  /** Destroys the root too, last, for the others read parts of its disk. */
  async destroyAll(): Promise<void> {
    this.#sql.exec("UPDATE d7_cloud_do_thread_machines SET state = 'deleted', thread_id = NULL");
    await this.destroyDeleted();
    await this.root.destroy().catch(() => {});
  }

  #start(machine: string): Promise<void> {
    const isNew = () => this.#select("machine = ?", machine)[0]?.state === "new";
    return once(this.#starting, machine, async () => {
      if (!isNew()) return;
      const stub = this.#stub(machine);
      // If this is not the first try, the disk may have been forked in an earlier one.
      this.#sql.exec(
        "UPDATE d7_cloud_do_thread_machines SET root_heads = COALESCE(root_heads, ?) WHERE machine = ?",
        this.#rootHeads(),
        machine,
      );
      await stub.forkFrom(this.#rootName);
      if (!isNew()) {
        await stub.destroy();
        throw new Error("The machine was deleted.");
      }
      await stub.exec("true");
      this.#sql.exec(
        "UPDATE d7_cloud_do_thread_machines SET state = 'ready' WHERE machine = ? AND state = 'new'",
        machine,
      );
    });
  }

  #insert(): Pick<MachineRow, "machine"> {
    const machine = `${this.#rootName}/${crypto.randomUUID()}`;
    this.#sql.exec(
      "INSERT INTO d7_cloud_do_thread_machines (machine, state) VALUES (?, 'new')",
      machine,
    );
    return { machine };
  }

  /** Also those of abandoned threads. False if one could not be destroyed, and has to be later. */
  async destroyDeleted(): Promise<boolean> {
    for (const { thread_id: threadId } of this.#select("thread_id IS NOT NULL")) {
      if (this.#isAbandoned(threadId!)) this.delete(threadId!);
    }
    await Promise.allSettled(
      this.#select("state = 'deleted'").map(async ({ machine }) => {
        await this.#stub(machine).destroy();
        this.#sql.exec("DELETE FROM d7_cloud_do_thread_machines WHERE machine = ?", machine);
      }),
    );
    return this.#select("state = 'deleted'").length === 0;
  }

  #rootHeads(): string {
    return JSON.stringify(
      this.#sql
        .exec(
          "SELECT project_id, head FROM d7_cloud_do_project_repos WHERE head IS NOT NULL ORDER BY project_id",
        )
        .toArray()
        .map((row) => [row.project_id, row.head]),
    );
  }

  /** Those that have started first. */
  #spares(): MachineRow[] {
    return this.#select(
      "thread_id IS NULL AND state <> 'deleted' ORDER BY state = 'ready' DESC, rowid DESC",
    );
  }

  #rowOf(threadId: string): MachineRow | undefined {
    return this.#select("thread_id = ?", threadId)[0];
  }

  #select(where: string, ...values: string[]): MachineRow[] {
    return this.#sql
      .exec(
        `SELECT machine, thread_id, state, root_heads, heads, base_ref FROM d7_cloud_do_thread_machines WHERE ${where}`,
        ...values,
      )
      .toArray() as unknown as MachineRow[];
  }

  #stub(name: string): LinuxVmDoStub {
    return this.#machines.get(this.#machines.idFromName(name));
  }
}

/**
 * Whether Cloudflare replaced the object that a request was made to. It does so to a new machine, or
 * after a deployment, with whatever runs in it.
 */
export function isMachineReset(error: unknown): boolean {
  const { durableObjectReset } = Object(error) as { readonly durableObjectReset?: boolean };
  return (
    durableObjectReset === true ||
    /Durable Object (was )?reset|code was updated/i.test(String(error))
  );
}

/** For work that can be repeated. */
async function retryResets(work: () => Promise<void>): Promise<void> {
  for (let resets = 0; ; resets++) {
    try {
      return await work();
    } catch (error) {
      if (resets === 2 || !isMachineReset(error)) throw error;
    }
  }
}

/** Runs `work`, or waits for the one that is running under the same key. */
function once(
  running: Map<string, Promise<void>>,
  key: string,
  work: () => Promise<void>,
): Promise<void> {
  const current = running.get(key);
  if (current) return current;
  const started = work().finally(() => running.delete(key));
  running.set(key, started);
  return started;
}
