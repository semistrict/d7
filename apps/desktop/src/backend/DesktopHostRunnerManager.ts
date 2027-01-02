import {
  type DesktopCloudShellConfigureHostRunnerInput,
  type DesktopCloudShellState,
  type DesktopHostRunnerState,
} from "@t3tools/contracts/ipc";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import { fromLenientJson } from "@t3tools/shared/schemaJson";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  detectLegacyStateDatabase,
  resolveEffectiveCloudShellConfig,
} from "../app/DesktopCloudShell.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { makeComponentLogger } from "../app/DesktopObservability.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";

const HOST_RUNNER_CONFIG_FILE_NAME = "host-runner-config.json";
const HOST_RUNNER_TERMINATE_GRACE = Duration.seconds(5);
const LOOPBACK_HOST = "127.0.0.1";

const { logInfo, logWarning } = makeComponentLogger("desktop-host-runner");

const PersistedHostRunnerConfigSchema = Schema.Struct({
  hostId: Schema.NonEmptyString,
  token: Schema.NonEmptyString,
  workspaces: Schema.Array(Schema.NonEmptyString),
});
type PersistedHostRunnerConfig = typeof PersistedHostRunnerConfigSchema.Type;

const PersistedHostRunnerConfigJson = fromLenientJson(PersistedHostRunnerConfigSchema);
const decodePersistedHostRunnerConfig = Schema.decodeEffect(PersistedHostRunnerConfigJson);
const encodePersistedHostRunnerConfig = Schema.encodeEffect(PersistedHostRunnerConfigJson);

export interface HostRunnerLaunchSpec {
  readonly hostId: string;
  readonly token: string;
  readonly workspaces: ReadonlyArray<string>;
  readonly cloudOrigin: string;
  readonly loopbackUrl: string;
  readonly loopbackToken: string;
  readonly legacyStateDbPath?: string | null;
}

export interface HostRunnerProcessExit {
  readonly code: number | null;
  readonly error?: string | undefined;
}

export interface ManagedHostRunnerProcess {
  readonly exit: Effect.Effect<HostRunnerProcessExit>;
  readonly stop: Effect.Effect<void>;
}

export class DesktopHostRunnerSpawnError extends Schema.TaggedError<DesktopHostRunnerSpawnError>()(
  "DesktopHostRunnerSpawnError",
  {
    hostId: Schema.String,
    reason: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.reason;
  }
}

export type SpawnHostRunnerProcess = (
  spec: HostRunnerLaunchSpec,
) => Effect.Effect<ManagedHostRunnerProcess, DesktopHostRunnerSpawnError>;

export class DesktopHostRunnerConfigWriteError extends Schema.TaggedError<DesktopHostRunnerConfigWriteError>()(
  "DesktopHostRunnerConfigWriteError",
  {
    path: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to persist Host Runner credentials at ${this.path}.`;
  }
}

export class DesktopHostRunnerManager extends Context.Service<
  DesktopHostRunnerManager,
  {
    readonly getState: Effect.Effect<DesktopCloudShellState>;
    readonly getRunnerState: Effect.Effect<DesktopHostRunnerState>;
    readonly startIfConfigured: Effect.Effect<void>;
    readonly configure: (
      input: DesktopCloudShellConfigureHostRunnerInput,
    ) => Effect.Effect<DesktopCloudShellState, DesktopHostRunnerConfigWriteError>;
    readonly stop: Effect.Effect<void>;
    readonly notifyStateChange: Effect.Effect<void>;
    readonly subscribeStateChanges: (
      listener: (state: DesktopCloudShellState) => Effect.Effect<void>,
    ) => Effect.Effect<void, never, Scope.Scope>;
  }
>()("@t3tools/desktop/backend/DesktopHostRunnerManager") {}

interface ActiveHostRunnerHandle {
  readonly generation: number;
  readonly process: ManagedHostRunnerProcess;
  readonly watcherFiber: Fiber.Fiber<void, never>;
}

const INITIAL_RUNNER_STATE: DesktopHostRunnerState = {
  status: "stopped",
  hostId: null,
  loopbackUrl: null,
  loopbackToken: null,
  error: null,
};

function generateLoopbackToken(
  random: SecureRandom.SecureRandom["Service"],
): Effect.Effect<string> {
  return Effect.map(random.randomBytes(32), (bytes) =>
    Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(""),
  );
}

function makeDefaultHostRunnerSpawner(input: {
  readonly environment: DesktopEnvironment.DesktopEnvironment["Service"];
  readonly executablePath: string;
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
}): SpawnHostRunnerProcess {
  return (spec) =>
    Effect.gen(function* () {
      const processScope = yield* Scope.make();
      const workspaceArgs = spec.workspaces.flatMap((workspace) => ["--workspace", workspace]);
      const args = [
        input.environment.backendEntryPath,
        "host",
        "start",
        "--host-id",
        spec.hostId,
        "--cloud",
        spec.cloudOrigin,
        ...workspaceArgs,
      ];
      const command = ChildProcess.make(input.executablePath, args, {
        cwd: input.environment.backendCwd,
        env: {
          ELECTRON_RUN_AS_NODE: "1",
          D7_HOST_TOKEN: spec.token,
          D7_HOST_LOOPBACK_URL: spec.loopbackUrl,
          D7_HOST_LOOPBACK_TOKEN: spec.loopbackToken,
          ...(spec.legacyStateDbPath ? { D7_LEGACY_STATE_DB: spec.legacyStateDbPath } : {}),
        },
        extendEnv: true,
        stdin: "ignore",
        stdout: "inherit",
        stderr: "inherit",
        killSignal: "SIGTERM",
        forceKillAfter: HOST_RUNNER_TERMINATE_GRACE,
      });

      const handle = yield* input.spawner.spawn(command).pipe(
        Scope.provide(processScope),
        Effect.catchCause((cause) =>
          Scope.close(processScope, Exit.void).pipe(
            Effect.andThen(
              Effect.fail(
                new DesktopHostRunnerSpawnError({
                  hostId: spec.hostId,
                  reason: `Failed to spawn t3 host start process: ${String(cause)}`,
                  cause,
                }),
              ),
            ),
          ),
        ),
      );

      const closeScope = Scope.close(processScope, Exit.void).pipe(Effect.ignore);

      return {
        exit: handle.exitCode.pipe(
          Effect.map((code): HostRunnerProcessExit => ({ code })),
          Effect.catch((error) =>
            Effect.succeed<HostRunnerProcessExit>({
              code: null,
              error: error instanceof Error ? error.message : String(error),
            }),
          ),
          Effect.ensuring(closeScope),
        ),
        stop: closeScope,
      } satisfies ManagedHostRunnerProcess;
    });
}

export interface MakeDesktopHostRunnerManagerOptions {
  readonly spawnProcess?: SpawnHostRunnerProcess | undefined;
}

/** @public */
export const make = Effect.fn("DesktopHostRunnerManager.make")(function* (
  options?: MakeDesktopHostRunnerManagerOptions,
) {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const appSettings = yield* DesktopAppSettings.DesktopAppSettings;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const net = yield* NetService.NetService;
  const random = yield* SecureRandom.SecureRandom;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const executablePath = yield* HostProcess.ExecutablePath;
  const managerScope = yield* Effect.scope;

  const spawnProcess =
    options?.spawnProcess ??
    makeDefaultHostRunnerSpawner({
      environment,
      executablePath,
      spawner,
    });

  const configPath = path.join(environment.stateDir, HOST_RUNNER_CONFIG_FILE_NAME);
  const runnerStateRef = yield* Ref.make<DesktopHostRunnerState>(INITIAL_RUNNER_STATE);
  const activeHandleRef = yield* Ref.make<Option.Option<ActiveHostRunnerHandle>>(Option.none());
  const generationRef = yield* Ref.make(0);
  const operationLock = yield* Semaphore.make(1);
  const listeners = new Set<(state: DesktopCloudShellState) => Effect.Effect<void>>();

  const buildState = Effect.gen(function* () {
    const settings = yield* appSettings.get;
    const cloudShell = resolveEffectiveCloudShellConfig({ environment, settings });
    const runner = yield* Ref.get(runnerStateRef);
    const legacyStateDb = yield* detectLegacyStateDatabase(environment.stateDir).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
    return {
      enabled: cloudShell.enabled,
      cloudOrigin: cloudShell.cloudOrigin,
      runner,
      legacyStateDb,
    } satisfies DesktopCloudShellState;
  });

  const notifyListeners = Effect.gen(function* () {
    if (listeners.size === 0) return;
    const state = yield* buildState;
    for (const listener of Array.from(listeners)) {
      yield* listener(state).pipe(Effect.ignoreCause);
    }
  });

  const setRunnerState = (next: DesktopHostRunnerState) =>
    Ref.set(runnerStateRef, next).pipe(Effect.andThen(notifyListeners));

  const persistConfig = Effect.fn("desktop.hostRunner.persistConfig")(function* (
    config: PersistedHostRunnerConfig,
  ): Effect.fn.Return<void, DesktopHostRunnerConfigWriteError> {
    const suffix = (yield* random.uuidV4()).replaceAll("-", "");
    const directory = path.dirname(configPath);
    const tempPath = `${configPath}.${suffix}.tmp`;
    const encoded = yield* encodePersistedHostRunnerConfig(config).pipe(
      Effect.mapError(
        (cause) => new DesktopHostRunnerConfigWriteError({ path: configPath, cause }),
      ),
    );
    yield* fileSystem
      .makeDirectory(directory, { recursive: true })
      .pipe(
        Effect.mapError(
          (cause) => new DesktopHostRunnerConfigWriteError({ path: directory, cause }),
        ),
      );
    yield* Effect.gen(function* () {
      yield* fileSystem
        .writeFileString(tempPath, `${encoded}\n`, { mode: 0o600 })
        .pipe(
          Effect.mapError(
            (cause) => new DesktopHostRunnerConfigWriteError({ path: tempPath, cause }),
          ),
        );
      yield* fileSystem
        .rename(tempPath, configPath)
        .pipe(
          Effect.mapError(
            (cause) => new DesktopHostRunnerConfigWriteError({ path: configPath, cause }),
          ),
        );
    }).pipe(Effect.ensuring(fileSystem.remove(tempPath, { force: true }).pipe(Effect.ignore)));
  });

  const readPersistedConfig = fileSystem
    .readFileString(configPath)
    .pipe(Effect.flatMap(decodePersistedHostRunnerConfig), Effect.option);

  const stopActiveLocked = Effect.gen(function* () {
    yield* Ref.update(generationRef, (current) => current + 1);
    const active = yield* Ref.getAndSet(activeHandleRef, Option.none());
    if (Option.isNone(active)) return;
    yield* Fiber.interrupt(active.value.watcherFiber).pipe(Effect.ignoreCause);
    yield* active.value.process.stop.pipe(Effect.ignoreCause);
  });

  const startWithConfigLocked = Effect.fn("desktop.hostRunner.startLocked")(function* (
    config: PersistedHostRunnerConfig,
  ) {
    yield* stopActiveLocked;
    const generation = yield* Ref.updateAndGet(generationRef, (current) => current + 1);
    const settings = yield* appSettings.get;
    const cloudShell = resolveEffectiveCloudShellConfig({ environment, settings });

    yield* setRunnerState({
      status: "starting",
      hostId: config.hostId,
      loopbackUrl: null,
      loopbackToken: null,
      error: null,
    });

    const loopbackPortResult = yield* net.reserveLoopbackPort(LOOPBACK_HOST).pipe(Effect.result);
    if (loopbackPortResult._tag === "Failure") {
      const message = loopbackPortResult.failure.message;
      yield* logWarning("failed to reserve host runner loopback port", {
        hostId: config.hostId,
        message,
      });
      yield* setRunnerState({
        status: "error",
        hostId: config.hostId,
        loopbackUrl: null,
        loopbackToken: null,
        error: message,
      });
      return;
    }

    const loopbackUrl = `http://${LOOPBACK_HOST}:${loopbackPortResult.success}`;
    const loopbackToken = yield* generateLoopbackToken(random);
    const legacyStateDb = yield* detectLegacyStateDatabase(environment.stateDir).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );

    const spawnResult = yield* spawnProcess({
      hostId: config.hostId,
      token: config.token,
      workspaces: config.workspaces,
      cloudOrigin: cloudShell.cloudOrigin,
      loopbackUrl,
      loopbackToken,
      legacyStateDbPath: legacyStateDb.exists ? legacyStateDb.path : null,
    }).pipe(Effect.result);

    if (spawnResult._tag === "Failure") {
      const message = spawnResult.failure.message;
      yield* logWarning("failed to start host runner process", {
        hostId: config.hostId,
        message,
      });
      yield* setRunnerState({
        status: "error",
        hostId: config.hostId,
        loopbackUrl: null,
        loopbackToken: null,
        error: message,
      });
      return;
    }

    const managedProcess = spawnResult.success;
    const watcherFiber = yield* managedProcess.exit.pipe(
      Effect.flatMap((exit) =>
        Effect.gen(function* () {
          const currentGeneration = yield* Ref.get(generationRef);
          if (currentGeneration !== generation) return;
          yield* Ref.set(activeHandleRef, Option.none());
          if (exit.code === 0 && !exit.error) {
            yield* setRunnerState({
              status: "stopped",
              hostId: config.hostId,
              loopbackUrl: null,
              loopbackToken: null,
              error: null,
            });
            return;
          }
          const errorMessage =
            exit.error ?? `Host Runner exited with code ${exit.code ?? "unknown"}.`;
          yield* logWarning("host runner process exited unexpectedly", {
            hostId: config.hostId,
            code: exit.code,
            error: errorMessage,
          });
          yield* setRunnerState({
            status: "error",
            hostId: config.hostId,
            loopbackUrl: null,
            loopbackToken: null,
            error: errorMessage,
          });
        }),
      ),
      Effect.forkIn(managerScope),
    );

    yield* Ref.set(
      activeHandleRef,
      Option.some({
        generation,
        process: managedProcess,
        watcherFiber,
      }),
    );

    yield* logInfo("host runner started", {
      hostId: config.hostId,
      loopbackUrl,
      workspaceCount: config.workspaces.length,
    });

    yield* setRunnerState({
      status: "running",
      hostId: config.hostId,
      loopbackUrl,
      loopbackToken,
      error: null,
    });
  });

  const stop = operationLock.withPermits(1)(
    Effect.gen(function* () {
      yield* stopActiveLocked;
      const current = yield* Ref.get(runnerStateRef);
      if (
        current.status !== "stopped" ||
        current.loopbackUrl !== null ||
        current.loopbackToken !== null ||
        current.error !== null
      ) {
        yield* setRunnerState({
          status: "stopped",
          hostId: current.hostId,
          loopbackUrl: null,
          loopbackToken: null,
          error: null,
        });
      }
    }),
  );

  yield* Effect.addFinalizer(() => stop.pipe(Effect.ignoreCause));

  return DesktopHostRunnerManager.of({
    getState: buildState,
    getRunnerState: Ref.get(runnerStateRef),
    startIfConfigured: operationLock.withPermits(1)(
      Effect.gen(function* () {
        const settings = yield* appSettings.get;
        if (!resolveEffectiveCloudShellConfig({ environment, settings }).enabled) {
          return;
        }
        const active = yield* Ref.get(activeHandleRef);
        if (Option.isSome(active)) return;
        const persisted = yield* readPersistedConfig;
        if (Option.isNone(persisted)) return;
        yield* startWithConfigLocked(persisted.value);
      }),
    ),
    configure: Effect.fn("desktop.hostRunner.configure")(function* (input) {
      const config: PersistedHostRunnerConfig = {
        hostId: input.hostId,
        token: input.token,
        workspaces: [...input.workspaces],
      };
      yield* persistConfig(config);
      yield* operationLock.withPermits(1)(startWithConfigLocked(config));
      return yield* buildState;
    }),
    stop,
    notifyStateChange: notifyListeners,
    subscribeStateChanges: Effect.fn("DesktopHostRunnerManager.subscribeStateChanges")(
      function* (listener) {
        return yield* Effect.acquireRelease(
          Effect.sync(() => {
            listeners.add(listener);
          }),
          () =>
            Effect.sync(() => {
              listeners.delete(listener);
            }),
        ).pipe(Effect.asVoid);
      },
    ),
  });
});

export const layer = Layer.effect(DesktopHostRunnerManager, make());

export const layerWithSpawner = (spawnProcess: SpawnHostRunnerProcess) =>
  Layer.effect(DesktopHostRunnerManager, make({ spawnProcess }));
