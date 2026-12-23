import * as NodeNet from "node:net";

import { SidePanelError, type SidePanelPlugin } from "@t3tools/contracts/sidePanel";
import { stripAppImageRuntimeEnv } from "@t3tools/shared/appImageRuntimeEnv";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Net from "@t3tools/shared/Net";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { isServerOnlyEnvironmentKey } from "../process/serverOnlyEnvironment.ts";

const MAX_LOG_LINES = 80;
const MAX_LOG_LINE_CHARS = 512;

export interface SidePanelLaunch {
  readonly name: string;
  readonly command: string;
  readonly directory: string;
  readonly port: number | undefined;
  readonly env: Readonly<Record<string, string>>;
}

export interface SidePanelRun {
  readonly runId: string;
  readonly port: number;
}

type ProcessState = SidePanelPlugin["process"];

interface Process {
  readonly run: SidePanelRun;
  readonly scope: Scope.Closeable;
  readonly logs: Array<string>;
  state: ProcessState;
}

const NEVER_STARTED: ProcessState = { _tag: "stopped", byUser: false };

const isListening = (port: number) =>
  Effect.callback<boolean>((resume) => {
    const socket = NodeNet.createConnection({ host: "127.0.0.1", port });
    const done = (connected: boolean) => {
      socket.destroy();
      resume(Effect.succeed(connected));
    };
    socket.once("connect", () => done(true));
    socket.on("error", () => done(false));
    return Effect.sync(() => socket.destroy());
  });

const appendLogs = (logs: Array<string>, chunk: string) => {
  for (const line of chunk.split(/\r?\n/)) {
    if (line.trim() !== "") logs.push(line.trimEnd().slice(0, MAX_LOG_LINE_CHARS));
  }
  logs.splice(0, logs.length - MAX_LOG_LINES);
};

/** The processes behind side panels: at most one per key, shared by every thread and client. */
export class SidePanelProcesses extends Context.Service<
  SidePanelProcesses,
  {
    readonly read: (key: string) => {
      readonly state: ProcessState;
      readonly recentLogs: ReadonlyArray<string>;
    };
    readonly running: (key: string) => SidePanelRun | null;
    readonly isCurrent: (run: SidePanelRun) => boolean;
    readonly keys: () => ReadonlyArray<string>;
    /** Returns once the process exists. It runs once it listens on its port, however long that takes. */
    readonly start: (
      key: string,
      launch: SidePanelLaunch,
      options: { readonly restart: boolean },
    ) => Effect.Effect<void, SidePanelError>;
    readonly stop: (key: string, options: { readonly byUser: boolean }) => Effect.Effect<void>;
    /** One item each time any process changes state, or logs something while it starts. */
    readonly subscribeChanges: Effect.Effect<Stream.Stream<void>, never, Scope.Scope>;
  }
>()("t3/sidePanels/SidePanelProcesses") {}

const make = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const net = yield* Net.NetService;
  const random = yield* SecureRandom.SecureRandom;
  const hostEnvironment = yield* HostProcess.Environment;
  const processes = new Map<string, Process>();
  const changes = yield* PubSub.sliding<void>(1);
  const changed = PubSub.publish(changes, undefined);
  // One at a time, so two threads opening the same panel cannot start it twice.
  const transition = yield* Semaphore.make(1);

  yield* Effect.addFinalizer(() =>
    Effect.forEach([...processes.values()], ({ scope }) => Scope.close(scope, Exit.void), {
      concurrency: "unbounded",
      discard: true,
    }),
  );

  // Read at each launch: the server can pick up the login shell's PATH after it starts.
  const userEnvironment = () =>
    Object.fromEntries(
      Object.entries(stripAppImageRuntimeEnv(hostEnvironment)).filter(
        (entry): entry is [string, string] =>
          entry[1] !== undefined && !isServerOnlyEnvironmentKey(entry[0]),
      ),
    );

  const setState = (process: Process, state: ProcessState) =>
    Effect.suspend(() => {
      process.state = state;
      return changed;
    });

  const isLive = (process: Process | undefined) =>
    process?.state._tag === "starting" || process?.state._tag === "running";

  const end = Effect.fn("SidePanelProcesses.end")(function* (process: Process, byUser: boolean) {
    // First, so the exit that follows is not taken for a crash.
    yield* setState(process, { _tag: "stopped", byUser });
    yield* Scope.close(process.scope, Exit.void);
  });

  const launchProcess = Effect.fn("SidePanelProcesses.launch")(function* (
    key: string,
    { name, command, directory, port: fixedPort, env }: SidePanelLaunch,
  ) {
    const port = fixedPort ?? (yield* net.reserveLoopbackPort());
    const scope = yield* Scope.make();
    const handle = yield* spawner
      .spawn(
        ChildProcess.make(command, [], {
          cwd: directory,
          env: { ...userEnvironment(), ...env, PORT: String(port), HOST: "127.0.0.1" },
          extendEnv: false,
          shell: true,
          stdin: "ignore",
          forceKillAfter: "2 seconds",
        }),
      )
      .pipe(
        Scope.provide(scope),
        Effect.onError(() => Scope.close(scope, Exit.void)),
      );
    const process: Process = {
      run: { runId: yield* random.uuidV4(), port },
      scope,
      logs: [],
      state: { _tag: "starting" },
    };
    processes.set(key, process);
    yield* changed;

    const logging = yield* handle.all.pipe(
      Stream.decodeText(),
      Stream.runForEach((chunk) => Effect.sync(() => appendLogs(process.logs, chunk))),
      Effect.ignore,
      Effect.forkIn(scope),
    );
    yield* handle.exitCode.pipe(
      Effect.matchEffect({
        onSuccess: (code) =>
          // The last output says why it ended. Something it left behind can hold the pipe open.
          Fiber.join(logging).pipe(
            Effect.timeoutOption("1 second"),
            Effect.as(`${name} exited with code ${code}.`),
          ),
        onFailure: () => Effect.succeed(`${name} was ended by the system.`),
      }),
      Effect.flatMap((error) =>
        isLive(process) ? setState(process, { _tag: "failed", error }) : Effect.void,
      ),
      Effect.forkIn(scope),
    );
    yield* Effect.gen(function* () {
      let shown = "";
      while (process.state._tag === "starting") {
        if (yield* isListening(port)) {
          return yield* setState(process, { _tag: "running", runId: process.run.runId });
        }
        const logs = process.logs.join("\n");
        if (logs !== shown) yield* changed;
        shown = logs;
        yield* Effect.sleep("200 millis");
      }
    }).pipe(Effect.forkIn(scope));
  });

  const start: SidePanelProcesses["Service"]["start"] = Effect.fn("SidePanelProcesses.start")(
    function* (key, launch, { restart }) {
      const current = processes.get(key);
      if (current !== undefined && isLive(current)) {
        if (!restart) return;
        yield* end(current, false);
      }
      yield* launchProcess(key, launch).pipe(
        Effect.mapError(
          (cause) =>
            new SidePanelError({
              reason: "start-failed",
              message: `Could not start ${launch.name}.`,
              cause,
            }),
        ),
      );
    },
    transition.withPermit,
    Effect.uninterruptible,
  );

  const stop: SidePanelProcesses["Service"]["stop"] = Effect.fn("SidePanelProcesses.stop")(
    function* (key, { byUser }) {
      const process = processes.get(key);
      if (process === undefined) return;
      if (isLive(process)) yield* end(process, byUser);
      else yield* setState(process, { _tag: "stopped", byUser });
    },
    transition.withPermit,
    Effect.uninterruptible,
  );

  return SidePanelProcesses.of({
    read: (key) => {
      const process = processes.get(key);
      return { state: process?.state ?? NEVER_STARTED, recentLogs: [...(process?.logs ?? [])] };
    },
    running: (key) => {
      const process = processes.get(key);
      return process?.state._tag === "running" ? process.run : null;
    },
    isCurrent: (run) =>
      [...processes.values()].some(
        (process) => process.run === run && process.state._tag === "running",
      ),
    keys: () => [...processes.keys()],
    start,
    stop,
    subscribeChanges: PubSub.subscribe(changes).pipe(Effect.map(Stream.fromSubscription)),
  });
});

export const layer = Layer.effect(SidePanelProcesses, make);
