import type { DoSqlStorage } from "@t3tools/shared/doSqliteClient";

import type { LinuxVmDoNamespace, LinuxVmDoStub } from "../env.ts";

export const CLOUD_THREAD_MACHINES_MIGRATION = {
  id: "016_cloud_thread_machines",
  statements: [
    `CREATE TABLE IF NOT EXISTS d7_cloud_do_thread_machines (
      machine TEXT PRIMARY KEY,
      thread_id TEXT UNIQUE,
      state TEXT NOT NULL,
      heads TEXT NOT NULL DEFAULT '{}',
      base_ref TEXT
    )`,
    // The commit of the root's checkout, while nothing else is in it.
    "ALTER TABLE d7_cloud_do_project_repos ADD COLUMN head TEXT",
  ],
};

/** The commit of each project's checkout, by project id. Without those that may have work in them. */
export type ProjectHeads = Readonly<Record<string, string>>;

type MachineRow = {
  readonly machine: string;
  /**
   * `new`: may have no disk yet. `ready`: has started, with the root's files. `open`: also has its
   * thread's project as the thread needs it. `deleted`: still has to be destroyed.
   */
  readonly state: "new" | "ready" | "open" | "deleted";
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
  readonly #beforeFork: () => Promise<void>;
  /** What is being done to a machine, for whoever else needs it done. */
  readonly #starting = new Map<string, Promise<void>>();
  readonly #opening = new Map<string, Promise<void>>();

  /** `beforeFork` clears the head of each project of the root that has work in its checkout. */
  constructor(
    sql: DoSqlStorage,
    machines: LinuxVmDoNamespace,
    rootName: string,
    beforeFork: () => Promise<void>,
  ) {
    this.#sql = sql;
    this.#machines = machines;
    this.#rootName = rootName;
    this.#beforeFork = beforeFork;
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
   * `warm` has it do `work`, one after the other, while it is a spare one.
   */
  async prepareSpare<T>(
    work: Iterable<T>,
    warm: (machine: LinuxVmDoStub, item: T) => Promise<void>,
  ): Promise<void> {
    const spares = this.#spares();
    const heads = JSON.stringify(this.#rootHeads());
    const { machine } =
      spares.find((spare) => spare.state === "new" || spare.heads === heads) ?? this.#insert();
    await this.#start(machine);
    await this.#stub(machine).exec("true"); // It may have stopped since.
    this.#sql.exec(
      "UPDATE d7_cloud_do_thread_machines SET state = 'deleted' WHERE thread_id IS NULL AND machine <> ?",
      machine,
    );
    await this.destroyDeleted();
    for (const item of work) {
      if (!this.#spares().some((spare) => spare.machine === machine)) return;
      await warm(this.#stub(machine), item);
    }
  }

  /** At once. It is destroyed with `destroyDeleted`, or with the next machine that is. */
  delete(threadId: string): void {
    this.#sql.exec(
      "UPDATE d7_cloud_do_thread_machines SET state = 'deleted', thread_id = NULL WHERE thread_id = ?",
      threadId,
    );
  }

  /** Destroys the root too. Only for all of them at once, for the others read parts of its disk. */
  async destroyAll(): Promise<void> {
    this.#sql.exec("UPDATE d7_cloud_do_thread_machines SET state = 'deleted', thread_id = NULL");
    await Promise.allSettled([this.root.destroy(), this.destroyDeleted()]);
  }

  #start(machine: string): Promise<void> {
    const isNew = () => this.#select("machine = ?", machine)[0]?.state === "new";
    return once(this.#starting, machine, async () => {
      if (!isNew()) return;
      const stub = this.#stub(machine);
      await this.#beforeFork();
      const before = this.#rootHeads();
      const forked = await stub.forkFrom(this.#rootName);
      if (!isNew()) {
        await stub.destroy();
        throw new Error("The machine was deleted.");
      }
      const after = forked ? this.#rootHeads() : {};
      // A head is cleared while its checkout changes, so one that stayed is that of the fork too.
      const heads = Object.fromEntries(
        Object.entries(after).filter(([projectId, head]) => before[projectId] === head),
      );
      await stub.exec("true");
      this.#sql.exec(
        "UPDATE d7_cloud_do_thread_machines SET state = 'ready', heads = ? WHERE machine = ? AND state = 'new'",
        JSON.stringify(heads),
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

  async destroyDeleted(): Promise<void> {
    await Promise.allSettled(
      this.#select("state = 'deleted'").map(async ({ machine }) => {
        await this.#stub(machine).destroy();
        this.#sql.exec("DELETE FROM d7_cloud_do_thread_machines WHERE machine = ?", machine);
      }),
    );
  }

  #rootHeads(): ProjectHeads {
    return Object.fromEntries(
      this.#sql
        .exec(
          "SELECT project_id, head FROM d7_cloud_do_project_repos WHERE head IS NOT NULL ORDER BY project_id",
        )
        .toArray()
        .map((row) => [String(row.project_id), String(row.head)]),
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
        `SELECT machine, state, heads, base_ref FROM d7_cloud_do_thread_machines WHERE ${where}`,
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
