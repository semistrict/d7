import type {
  GuestProgram,
  WorkerLinuxVmInstance,
  WorkerVmExecOptions,
  WorkerVmExecResult,
} from "virtual:d7-cloud-vm-guest";

/** Of stdout and stderr each. A Durable Object has 128 MB, of which the guest takes 48. */
const MAX_OUTPUT_CHARS = 8 * 1024 * 1024;
/** What a shell reports for a program that SIGKILL ended. */
const KILLED_EXIT_CODE = 137;

async function readText(
  stream: ReadableStream<Uint8Array>,
  onTooMuch: () => void,
): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";
  for await (const bytes of stream) {
    // Read to the end in any case, for how the program ended comes after its output.
    if (text.length < MAX_OUTPUT_CHARS) text += decoder.decode(bytes, { stream: true });
    else onTooMuch();
  }
  return text + decoder.decode();
}

/** Gives the program its input, and waits for its output and its end. */
export async function finishProgram(
  program: GuestProgram,
  input: string | Uint8Array = "",
  onTooMuchOutput: () => void = () => {},
): Promise<WorkerVmExecResult> {
  const feed = async () => {
    const writer = program.stdin.getWriter();
    // A program may end or close its stdin without reading all of it.
    if (input.length > 0) await writer.write(input).catch(() => {});
    await writer.close().catch(() => {});
  };
  const [stdout, stderr] = await Promise.all([
    readText(program.stdout, onTooMuchOutput),
    readText(program.stderr, onTooMuchOutput),
    feed(),
  ]);
  const end = await program.ended;
  return {
    stdout,
    stderr,
    exitCode: end.type === "exit" ? end.code : null,
    signal: end.type === "signal" ? end.signal : null,
  };
}

/**
 * Runs a program. After `timeout` ms, or too much output, it is killed with everything it started
 * and the result says so after what it printed. When `signal` aborts it is killed too, and this throws.
 */
export async function runCommand(
  vm: WorkerLinuxVmInstance,
  cmd: string,
  args: ReadonlyArray<string>,
  { input, signal, timeout, ...options }: WorkerVmExecOptions,
): Promise<WorkerVmExecResult> {
  const stop = new AbortController();
  let stopped: string | null = null;
  const stopBecause = (reason: string) => {
    stopped ??= reason;
    stop.abort();
  };
  const cancel = () => stop.abort();
  signal?.addEventListener("abort", cancel, { once: true });
  const timer =
    timeout === undefined
      ? undefined
      : setTimeout(() => stopBecause(`Killed after ${timeout / 1000} s.`), timeout);
  const killed = (stdout: string, stderr: string): WorkerVmExecResult => ({
    stdout,
    stderr: `${stderr}${stderr && !stderr.endsWith("\n") ? "\n" : ""}${stopped}\n`,
    exitCode: KILLED_EXIT_CODE,
    signal: null,
  });

  try {
    signal?.throwIfAborted();
    const program = await vm.spawn(cmd, [...args], {
      ...options,
      ...(timeout === undefined ? {} : { timeout }),
      signal: stop.signal,
    });
    // It leads a process group. Without the group its children would run on.
    const kill = () =>
      void vm
        .exec("/bin/bash", ["-c", `kill -KILL -- -${program.pid}`], { timeout: 10_000 })
        .catch(() => program.close());
    stop.signal.addEventListener("abort", kill, { once: true });
    if (stop.signal.aborted) kill();

    const result = await finishProgram(program, input, () =>
      stopBecause("Killed because it printed too much."),
    );
    signal?.throwIfAborted();
    if (result.exitCode !== null) return result;
    if (stopped) return killed(result.stdout, result.stderr);
    if (result.signal === null) throw new Error("The Linux guest stopped during the command.");
    return result;
  } catch (error) {
    signal?.throwIfAborted();
    if (stopped) return killed("", "");
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
  }
}
