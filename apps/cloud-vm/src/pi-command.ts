import type { HostCommandContext, WorkerLinuxVmInstance } from "virtual:d7-cloud-vm-guest";

import type { PiService } from "../../cloud-pi/src/process.ts";

export function createPiCommand(
  service: PiService,
  getVm: () => Pick<WorkerLinuxVmInstance, "exec">,
) {
  let active: AbortSignal | undefined;
  return async (ctx: HostCommandContext) => {
    const [mode, arg] = ctx.args;
    const rpc = mode === "--mode" && arg === "rpc";
    const print = (mode === "-p" || mode === "--print") && arg?.trim();
    const stderr = ctx.stderr.getWriter();
    if (ctx.args.length !== 2 || (!rpc && !print)) {
      await stderr.write('Usage: pi --mode rpc | pi -p "prompt"\n');
      return 2;
    }
    if (active && !active.aborted) {
      await stderr.write("A Pi process is already running on this machine.\n");
      return 1;
    }
    const stdin = ctx.stdin.getReader();
    const stdout = ctx.stdout.getWriter();
    const children = new Map<number, AbortController>();
    const lifetime = new AbortController();
    const signal = AbortSignal.any([lifetime.signal, ctx.signal]);
    const closed = Promise.withResolvers<void>();
    signal.addEventListener("abort", () => closed.resolve(), { once: true });
    active = signal;
    try {
      signal.throwIfAborted();
      return await service.run({
        pid: ctx.pid,
        cwd: ctx.cwd,
        prompt: rpc ? null : arg!,
        closed: () => closed.promise,
        async read() {
          const chunk = await stdin.read();
          return chunk.done ? null : chunk.value;
        },
        write(chunk, isError) {
          return (isError ? stderr : stdout).write(chunk);
        },
        async bash(id, command) {
          signal.throwIfAborted();
          const controller = new AbortController();
          children.set(id, controller);
          try {
            const result = await getVm().exec("/bin/bash", ["-c", command], {
              cwd: ctx.cwd,
              signal: AbortSignal.any([signal, controller.signal, AbortSignal.timeout(180_000)]),
              maxBuffer: 1024 * 1024,
            });
            return {
              stdout: result.stdout,
              stderr: result.stderr,
              exitCode: result.exitCode ?? 128 + (result.signal ?? 0),
            };
          } finally {
            children.delete(id);
          }
        },
        async kill(id) {
          children.get(id)?.abort();
        },
      });
    } finally {
      lifetime.abort();
      if (active === signal) active = undefined;
    }
  };
}
