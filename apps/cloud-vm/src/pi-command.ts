import type { HostCommandContext, WorkerLinuxVmInstance } from "virtual:d7-cloud-vm-guest";

import type { PiService, PiTurn } from "@t3tools/contracts/cloudPiProcess";

export function createPiCommand(
  service: PiService,
  getVm: () => Pick<WorkerLinuxVmInstance, "spawn">,
  turns = new Map<number, PiTurn>(),
) {
  let active: AbortSignal | undefined;
  return async (ctx: HostCommandContext) => {
    const [mode, arg] = ctx.args;
    // The host closes stdin after registering the spawned PID. A shell invocation
    // cannot opt itself into a thread's tools or model by supplying the same argv.
    const managed = mode === "--mode" && arg === "d7";
    const stdin = ctx.stdin.getReader();
    if (managed && !(await stdin.read()).done) return 2;
    const turn = managed ? turns.get(ctx.pid) : undefined;
    const rpc = mode === "--mode" && arg === "rpc";
    const print = (mode === "-p" || mode === "--print") && arg?.trim();
    const stderr = ctx.stderr.getWriter();
    if (ctx.args.length !== 2 || (!rpc && !print && !turn)) {
      await stderr.write('Usage: pi --mode rpc | pi -p "prompt"\n');
      return 2;
    }
    if (!turn && active && !active.aborted) {
      await stderr.write("A Pi process is already running on this machine.\n");
      return 1;
    }
    const stdout = ctx.stdout.getWriter();
    const children = new Map<number, AbortController>();
    const lifetime = new AbortController();
    const signal = AbortSignal.any([lifetime.signal, ctx.signal]);
    const closed = Promise.withResolvers<void>();
    signal.addEventListener("abort", () => closed.resolve(), { once: true });
    if (!turn) active = signal;
    try {
      signal.throwIfAborted();
      return await service.run(
        {
          pid: ctx.pid,
          cwd: ctx.cwd,
          prompt: turn?.prompt ?? (rpc ? null : arg!),
          closed: () => closed.promise,
          async read() {
            const chunk = await stdin.read();
            return chunk.done ? null : chunk.value;
          },
          write(chunk, isError) {
            return (isError ? stderr : stdout).write(chunk);
          },
          async bash(id, command, write) {
            signal.throwIfAborted();
            const controller = new AbortController();
            children.set(id, controller);
            const childSignal = AbortSignal.any([signal, controller.signal]);
            try {
              const child = await getVm().spawn("/bin/bash", ["-c", command], {
                cwd: ctx.cwd,
                signal: childSignal,
              });
              const kill = () => child.kill("SIGKILL");
              childSignal.addEventListener("abort", kill, { once: true });
              try {
                childSignal.throwIfAborted();
                const [end] = await Promise.all([
                  child.ended,
                  child.stdin.close(),
                  child.stdout.pipeTo(
                    new WritableStream({ write: (chunk) => write(chunk, false) }),
                  ),
                  child.stderr.pipeTo(new WritableStream({ write: (chunk) => write(chunk, true) })),
                ]);
                if (end.type === "exit") return end.code;
                if (end.type === "signal") return 128 + end.signal;
                throw new Error("Lost guest shell connection");
              } finally {
                childSignal.removeEventListener("abort", kill);
                await child.close();
              }
            } finally {
              children.delete(id);
            }
          },
          async kill(id) {
            children.get(id)?.abort();
          },
        },
        turn,
      );
    } finally {
      lifetime.abort();
      if (active === signal) active = undefined;
    }
  };
}
