import type { LinuxVmDoExecOptions, LinuxVmDoNamespace, LinuxVmDoStub } from "../env.ts";

export interface FakeLinuxVm {
  /** The machine it is a fork of. */
  readonly parent: string | null;
  /** Each as one line, oldest first. */
  readonly commands: string[];
  /** Contents in base64, by path. */
  readonly files: Map<string, string>;
}

const succeeded = { stdout: "", stderr: "", exitCode: 0, signal: null };

/** Linux machines whose commands do nothing and succeed, except for what `exec` answers. */
export function createLinuxVms(
  options: {
    readonly exec?: (
      cmd: string,
      args: ReadonlyArray<string>,
      opts: LinuxVmDoExecOptions | undefined,
      machine: string,
    ) =>
      | Partial<Awaited<ReturnType<LinuxVmDoStub["exec"]>>>
      | undefined
      | Promise<Partial<Awaited<ReturnType<LinuxVmDoStub["exec"]>>> | undefined>;
    readonly runPi?: (
      ...args: [...Parameters<LinuxVmDoStub["runPi"]>, machine: string]
    ) => ReturnType<LinuxVmDoStub["runPi"]>;
    /** The machine stays if this throws. */
    readonly destroy?: (machine: string) => void;
  } = {},
): { readonly namespace: LinuxVmDoNamespace; readonly machines: Map<string, FakeLinuxVm> } {
  /** Without those that were destroyed. */
  const machines = new Map<string, FakeLinuxVm>();
  const start = (name: string, parent: string | null = null) => {
    const machine: FakeLinuxVm = machines.get(name) ?? { parent, commands: [], files: new Map() };
    machines.set(name, machine);
    return machine;
  };
  const stub = (name: string): LinuxVmDoStub => ({
    async exec(cmd, args = [], opts) {
      start(name).commands.push([cmd, ...args].join(" "));
      return { ...succeeded, ...(await options.exec?.(cmd, args, opts, name)) };
    },
    async runPi(cwd, turn) {
      start(name);
      return options.runPi ? options.runPi(cwd, turn, name) : succeeded;
    },
    async writeFile(path, contentBase64) {
      start(name).files.set(path, contentBase64);
    },
    async readFile(path) {
      const contentBase64 = start(name).files.get(path);
      if (contentBase64 === undefined) return { exists: false };
      return {
        exists: true,
        isDirectory: false,
        contentBase64,
        sizeBytes: atob(contentBase64).length,
        truncated: false,
      };
    },
    async flush() {},
    async forkFrom(parent) {
      const files = [...start(parent).files];
      for (const [path, contents] of files) start(name, parent).files.set(path, contents);
      start(name, parent);
      return true;
    },
    async status() {
      return {
        booted: machines.has(name),
        cellId: null,
        cladefsBacked: true,
        diskSizeBytes: 0,
        memoryMiB: 48,
      };
    },
    async destroy() {
      options.destroy?.(name);
      machines.delete(name);
    },
  });
  return {
    namespace: {
      idFromName: (name) => ({ toString: () => name }) as DurableObjectId,
      get: (id) => stub(id.toString()),
    },
    machines,
  };
}
