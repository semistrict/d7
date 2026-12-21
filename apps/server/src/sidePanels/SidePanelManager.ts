import * as NodeNet from "node:net";

import {
  type IsoDateTime,
  type ProjectId,
  SIDE_PANEL_MAX_RECENT_LOGS,
  SidePanelError,
  type SidePanelPluginConfig,
  type SidePanelPluginKey,
  type SidePanelPluginSource,
  type SidePanelSnapshot,
  type SidePanelRuntimeStatus,
  sidePanelPluginKey,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as T3ProjectFileLoader from "../project/T3ProjectFileLoader.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as SidePanelApprovals from "./SidePanelApprovals.ts";

const MAX_LOG_LINE_CHARS = 512;
const READY_TIMEOUT_MS = 20_000;
const READY_POLL_INTERVAL_MS = 150;

export interface ResolvedSidePanelPlugin {
  readonly pluginKey: SidePanelPluginKey;
  readonly config: SidePanelPluginConfig;
  readonly source: SidePanelPluginSource;
  readonly projectId?: ProjectId;
  readonly workspaceRoot?: string;
}

export interface SidePanelUpstream {
  readonly pluginKey: SidePanelPluginKey;
  readonly pluginId: SidePanelPluginConfig["id"];
  readonly port: number;
}

interface ManagedProcess {
  readonly pluginKey: SidePanelPluginKey;
  readonly pluginId: SidePanelPluginConfig["id"];
  readonly scope: Scope.Closeable;
  readonly port: number;
  readonly pid: number | null;
  readonly startedAt: IsoDateTime;
  readonly ready: Deferred.Deferred<void, SidePanelError>;
  status: SidePanelRuntimeStatus;
  error: string | null;
  recentLogs: string[];
  exited: boolean;
}

export class SidePanelManager extends Context.Service<
  SidePanelManager,
  {
    readonly list: (input?: {
      readonly projectId?: ProjectId | undefined;
    }) => Effect.Effect<ReadonlyArray<SidePanelSnapshot>, SidePanelError>;
    readonly subscribe: (input?: {
      readonly projectId?: ProjectId | undefined;
    }) => Stream.Stream<ReadonlyArray<SidePanelSnapshot>, SidePanelError>;
    readonly resolvePlugin: (input: {
      readonly panel: string;
      readonly projectId?: ProjectId | undefined;
    }) => Effect.Effect<Option.Option<ResolvedSidePanelPlugin>, SidePanelError>;
    readonly start: (input: {
      readonly pluginKey: SidePanelPluginKey;
      readonly projectId?: ProjectId | undefined;
      readonly approveRepoPlugin?: boolean | undefined;
    }) => Effect.Effect<SidePanelSnapshot, SidePanelError>;
    readonly stop: (input: {
      readonly pluginKey: SidePanelPluginKey;
    }) => Effect.Effect<SidePanelSnapshot, SidePanelError>;
    readonly restart: (input: {
      readonly pluginKey: SidePanelPluginKey;
      readonly projectId?: ProjectId | undefined;
      readonly approveRepoPlugin?: boolean | undefined;
    }) => Effect.Effect<SidePanelSnapshot, SidePanelError>;
    readonly resolveUpstream: (
      pluginKey: SidePanelPluginKey,
    ) => Effect.Effect<Option.Option<SidePanelUpstream>>;
  }
>()("t3/sidePanels/SidePanelManager") {}

const allocateLoopbackPort = Effect.callback<number, SidePanelError>((resume) => {
  const server = NodeNet.createServer();
  server.unref();
  server.once("error", (cause) => {
    resume(
      Effect.fail(
        new SidePanelError({
          reason: "start-failed",
          message: "Could not allocate a loopback port for side panel.",
          cause,
        }),
      ),
    );
  });
  server.listen(0, "127.0.0.1", () => {
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    server.close(() => {
      if (port <= 0) {
        resume(
          Effect.fail(
            new SidePanelError({
              reason: "start-failed",
              message: "Allocated an invalid loopback port for side panel.",
            }),
          ),
        );
        return;
      }
      resume(Effect.succeed(port));
    });
  });
  return Effect.sync(() => {
    try {
      server.close();
    } catch {
      // Ignore close race on interruption.
    }
  });
});

const probeTcpLoopback = (port: number) =>
  Effect.callback<boolean>((resume) => {
    const socket = NodeNet.createConnection({ host: "127.0.0.1", port });
    const done = (connected: boolean) => {
      socket.removeAllListeners();
      socket.destroy();
      resume(Effect.succeed(connected));
    };
    socket.setTimeout(500, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
    return Effect.sync(() => {
      socket.removeAllListeners();
      socket.destroy();
    });
  });

const pushLogChunk = (buffer: string[], chunk: string) => {
  const lines = chunk.replaceAll("\r\n", "\n").split("\n");
  for (const raw of lines) {
    const line = raw.trimEnd();
    if (!line) continue;
    buffer.push(line.length > MAX_LOG_LINE_CHARS ? `${line.slice(0, MAX_LOG_LINE_CHARS)}…` : line);
    if (buffer.length > SIDE_PANEL_MAX_RECENT_LOGS) {
      buffer.splice(0, buffer.length - SIDE_PANEL_MAX_RECENT_LOGS);
    }
  }
};

const make = Effect.gen(function* () {
  const serverSettings = yield* ServerSettingsService;
  const projectStore = yield* ProjectStore.ProjectStoreV2;
  const projectFileLoader = yield* T3ProjectFileLoader.T3ProjectFileLoader;
  const approvals = yield* SidePanelApprovals.SidePanelApprovals;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const path = yield* Path.Path;
  const homeDirectory = yield* HostProcess.HomeDirectory;

  const processes = yield* Ref.make(new Map<SidePanelPluginKey, ManagedProcess>());
  const changes = yield* PubSub.sliding<void>(1);
  const notifyChanged = PubSub.publish(changes, undefined).pipe(Effect.asVoid);

  const settingsChanges = yield* serverSettings.subscribeChanges;
  yield* settingsChanges.pipe(
    Stream.runForEach(() => notifyChanged),
    Effect.forkScoped,
  );

  // Stop every spawned side panel process when the T3 server shuts down.
  yield* Effect.addFinalizer(() =>
    Ref.get(processes).pipe(
      Effect.flatMap((map) =>
        Effect.forEach(
          [...map.values()],
          (proc) => Scope.close(proc.scope, Exit.void).pipe(Effect.ignore),
          { concurrency: "unbounded", discard: true },
        ),
      ),
    ),
  );

  const discoverPlugins = Effect.fn("SidePanelManager.discoverPlugins")(function* (
    projectId?: ProjectId,
  ) {
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.mapError(
        (cause) =>
          new SidePanelError({
            reason: "execution-failed",
            message: "Could not read server settings for side panels.",
            cause,
          }),
      ),
    );
    const resolved: ResolvedSidePanelPlugin[] = [];
    const seen = new Set<SidePanelPluginKey>();
    const add = (entry: ResolvedSidePanelPlugin) => {
      if (seen.has(entry.pluginKey)) return;
      seen.add(entry.pluginKey);
      resolved.push(entry);
    };

    if (projectId !== undefined) {
      const project = yield* projectStore.get(projectId).pipe(
        Effect.mapError(
          (cause) =>
            new SidePanelError({
              reason: "execution-failed",
              message: "Could not read project information for side panels.",
              cause,
            }),
        ),
      );
      const workspaceRoot = Option.isSome(project) ? project.value.workspaceRoot : undefined;
      if (workspaceRoot !== undefined) {
        const projectFile = yield* projectFileLoader.load(workspaceRoot);
        if (Option.isSome(projectFile) && projectFile.value.sidePanels) {
          for (const config of projectFile.value.sidePanels) {
            add({
              pluginKey: sidePanelPluginKey("repo", config.id, projectId),
              config,
              source: "repo",
              projectId,
              workspaceRoot,
            });
          }
        }
      }
      const projectPanels = settings.projectSettingsOverrides[projectId]?.sidePanels ?? [];
      for (const config of projectPanels) {
        add({
          pluginKey: sidePanelPluginKey("project-settings", config.id, projectId),
          config,
          source: "project-settings",
          projectId,
          ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
        });
      }
    }

    for (const config of settings.sidePanels) {
      add({
        pluginKey: sidePanelPluginKey("settings", config.id),
        config,
        source: "settings",
      });
    }

    return resolved;
  });

  const toSnapshot = Effect.fnUntraced(function* (
    plugin: ResolvedSidePanelPlugin,
    proc: ManagedProcess | undefined,
  ) {
    const requiresApproval =
      plugin.source === "repo" && plugin.projectId !== undefined
        ? !(yield* approvals.isApproved({ projectId: plugin.projectId, config: plugin.config }))
        : false;
    const snapshot: SidePanelSnapshot = {
      pluginKey: plugin.pluginKey,
      id: plugin.config.id,
      name: plugin.config.name,
      ...(plugin.config.description === undefined
        ? {}
        : { description: plugin.config.description }),
      command: plugin.config.command,
      ...(plugin.config.cwd === undefined ? {} : { cwd: plugin.config.cwd }),
      source: plugin.source,
      ...(plugin.projectId === undefined ? {} : { projectId: plugin.projectId }),
      status: proc?.status ?? "stopped",
      requiresApproval,
      port: proc && (proc.status === "running" || proc.status === "starting") ? proc.port : null,
      pid: proc && (proc.status === "running" || proc.status === "starting") ? proc.pid : null,
      startedAt: proc?.startedAt ?? null,
      error: proc?.error ?? null,
      recentLogs: proc ? [...proc.recentLogs] : [],
    };
    return snapshot;
  });

  const list: SidePanelManager["Service"]["list"] = Effect.fn("SidePanelManager.list")(
    function* (input) {
      const discovered = yield* discoverPlugins(input?.projectId);
      const map = yield* Ref.get(processes);
      return yield* Effect.forEach(discovered, (plugin) =>
        toSnapshot(plugin, map.get(plugin.pluginKey)),
      );
    },
  );

  const subscribe: SidePanelManager["Service"]["subscribe"] = (input) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(changes);
        return Stream.concat(
          Stream.fromEffect(list(input)),
          Stream.fromSubscription(subscription).pipe(Stream.mapEffect(() => list(input))),
        );
      }),
    );

  const resolvePlugin: SidePanelManager["Service"]["resolvePlugin"] = Effect.fn(
    "SidePanelManager.resolvePlugin",
  )(function* ({ panel, projectId }) {
    const discovered = yield* discoverPlugins(projectId);
    const exactKey = discovered.find((entry) => entry.pluginKey === panel);
    if (exactKey) return Option.some(exactKey);
    const byId = discovered.find((entry) => entry.config.id === panel);
    if (byId) return Option.some(byId);
    const byName = discovered.find(
      (entry) => entry.config.name.toLowerCase() === panel.trim().toLowerCase(),
    );
    return Option.fromNullishOr(byName);
  });

  const findByPluginKey = Effect.fn("SidePanelManager.findByPluginKey")(function* (
    pluginKey: SidePanelPluginKey,
    projectId?: ProjectId,
  ) {
    if (projectId !== undefined) {
      const discovered = yield* discoverPlugins(projectId);
      const found = discovered.find((entry) => entry.pluginKey === pluginKey);
      if (found) return Option.some(found);
    }
    // Fall back to global plugins or extract projectId embedded in repo:/project: keys.
    const parts = pluginKey.split(":");
    const embeddedProjectId =
      (parts[0] === "repo" || parts[0] === "project") && parts.length >= 3
        ? (parts[1] as ProjectId)
        : undefined;
    const discovered = yield* discoverPlugins(embeddedProjectId);
    return Option.fromNullishOr(discovered.find((entry) => entry.pluginKey === pluginKey));
  });

  const stopInternal = Effect.fn("SidePanelManager.stopInternal")(function* (
    pluginKey: SidePanelPluginKey,
  ) {
    const existing = yield* Ref.modify(processes, (map) => {
      const current = map.get(pluginKey);
      if (!current) return [undefined, map] as const;
      const next = new Map(map);
      next.delete(pluginKey);
      return [current, next] as const;
    });
    if (existing) {
      existing.status = "stopped";
      existing.exited = true;
      yield* Deferred.fail(
        existing.ready,
        new SidePanelError({
          reason: "not-running",
          message: "Side panel was stopped before becoming ready.",
          pluginKey,
        }),
      ).pipe(Effect.ignore);
      yield* Scope.close(existing.scope, Exit.void).pipe(Effect.ignore);
      yield* notifyChanged;
    }
  });

  const start: SidePanelManager["Service"]["start"] = Effect.fn("SidePanelManager.start")(
    function* ({ pluginKey, projectId, approveRepoPlugin }) {
      const pluginOption = yield* findByPluginKey(pluginKey, projectId);
      if (Option.isNone(pluginOption)) {
        return yield* new SidePanelError({
          reason: "not-found",
          message: `Side panel plugin "${pluginKey}" was not found.`,
          pluginKey,
        });
      }
      const plugin = pluginOption.value;

      if (plugin.source === "repo" && plugin.projectId !== undefined) {
        const alreadyApproved = yield* approvals.isApproved({
          projectId: plugin.projectId,
          config: plugin.config,
        });
        if (!alreadyApproved) {
          if (approveRepoPlugin !== true) {
            return yield* new SidePanelError({
              reason: "approval-required",
              message: `Repo side panel "${plugin.config.name}" requires clicking Launch to approve before starting.`,
              pluginKey,
            });
          }
          yield* approvals.approve({
            projectId: plugin.projectId,
            config: plugin.config,
          });
          yield* notifyChanged;
        }
      }

      // Single subprocess per pluginKey across all threads/clients.
      const existing = (yield* Ref.get(processes)).get(pluginKey);
      if (existing && !existing.exited) {
        if (existing.status === "running") {
          return yield* toSnapshot(plugin, existing);
        }
        if (existing.status === "starting") {
          yield* Deferred.await(existing.ready);
          return yield* toSnapshot(plugin, existing);
        }
      }

      if (existing) {
        yield* stopInternal(pluginKey);
      }

      const port = plugin.config.port ?? (yield* allocateLoopbackPort);
      const cwd = plugin.config.cwd
        ? plugin.workspaceRoot && !path.isAbsolute(plugin.config.cwd)
          ? path.resolve(plugin.workspaceRoot, plugin.config.cwd)
          : plugin.config.cwd
        : (plugin.workspaceRoot ?? homeDirectory);

      const procScope = yield* Scope.make();
      const readyDeferred = yield* Deferred.make<void, SidePanelError>();
      const startedAt: IsoDateTime = DateTime.formatIso(yield* DateTime.now);

      const env: Record<string, string> = {
        ...plugin.config.env,
        PORT: String(port),
        HOST: "127.0.0.1",
        T3_SIDE_PANEL_PORT: String(port),
        T3_SIDE_PANEL_ID: plugin.config.id,
        T3_SIDE_PANEL_KEY: plugin.pluginKey,
        T3_SIDE_PANEL_NAME: plugin.config.name,
        ...(plugin.workspaceRoot ? { T3_PROJECT_ROOT: plugin.workspaceRoot } : {}),
      };

      const spawnResult = yield* spawner
        .spawn(
          ChildProcess.make(plugin.config.command, [], {
            cwd,
            env,
            extendEnv: true,
            shell: true,
            stdin: "ignore",
            stdout: "pipe",
            stderr: "pipe",
          }),
        )
        .pipe(
          Effect.provideService(Scope.Scope, procScope),
          Effect.mapError(
            (cause) =>
              new SidePanelError({
                reason: "start-failed",
                message: `Failed to start side panel "${plugin.config.name}".`,
                pluginKey,
                cause,
              }),
          ),
          Effect.onError(() => Scope.close(procScope, Exit.void).pipe(Effect.ignore)),
        );

      const managed: ManagedProcess = {
        pluginKey,
        pluginId: plugin.config.id,
        scope: procScope,
        port,
        pid: typeof spawnResult.pid === "number" ? spawnResult.pid : null,
        startedAt,
        ready: readyDeferred,
        status: "starting",
        error: null,
        recentLogs: [],
        exited: false,
      };

      yield* Ref.update(processes, (map) => new Map(map).set(pluginKey, managed));
      yield* notifyChanged;

      // Capture bounded stdout/stderr logs in the process scope.
      const attachLogStream = (stream: Stream.Stream<Uint8Array, unknown>) =>
        stream.pipe(
          Stream.decodeText(),
          Stream.runForEach((chunk) =>
            Effect.sync(() => {
              pushLogChunk(managed.recentLogs, chunk);
            }),
          ),
          Effect.ignore,
          Effect.forkIn(procScope),
        );
      yield* attachLogStream(spawnResult.stdout);
      yield* attachLogStream(spawnResult.stderr);

      // Watch process exit so unexpected crashes update state and fail pending startup immediately.
      yield* spawnResult.exitCode.pipe(
        Effect.flatMap((code) =>
          Effect.gen(function* () {
            managed.exited = true;
            const current = (yield* Ref.get(processes)).get(pluginKey);
            if (current !== managed) return;
            const wasStarting = managed.status === "starting";
            managed.status = code === 0 && !wasStarting ? "stopped" : "error";
            if (managed.status === "error") {
              managed.error = `Process exited with code ${Number(code)}.`;
            }
            if (wasStarting) {
              yield* Deferred.fail(
                managed.ready,
                new SidePanelError({
                  reason: "start-failed",
                  message: `Side panel "${plugin.config.name}" exited before listening on port ${port} (code ${Number(code)}).`,
                  pluginKey,
                }),
              ).pipe(Effect.ignore);
            }
            yield* notifyChanged;
          }),
        ),
        Effect.ignore,
        Effect.forkIn(procScope),
      );

      // Poll loopback TCP port until ready, process exits, or timeout elapses.
      const waitForReady = Effect.gen(function* () {
        const deadline = (yield* Clock.currentTimeMillis) + READY_TIMEOUT_MS;
        while ((yield* Clock.currentTimeMillis) < deadline) {
          if (managed.exited) {
            return yield* Deferred.await(managed.ready);
          }
          if (yield* probeTcpLoopback(port)) {
            managed.status = "running";
            managed.error = null;
            yield* Deferred.succeed(managed.ready, undefined).pipe(Effect.ignore);
            yield* notifyChanged;
            return;
          }
          yield* Effect.sleep(Duration.millis(READY_POLL_INTERVAL_MS));
        }
        const timeoutError = new SidePanelError({
          reason: "timeout",
          message: `Side panel "${plugin.config.name}" did not start listening on port ${port} within ${READY_TIMEOUT_MS / 1000}s.`,
          pluginKey,
        });
        managed.status = "error";
        managed.error = timeoutError.message;
        yield* Deferred.fail(managed.ready, timeoutError).pipe(Effect.ignore);
        yield* notifyChanged;
        return yield* timeoutError;
      });

      const readyFiber = yield* waitForReady.pipe(Effect.forkIn(procScope));
      yield* Fiber.join(readyFiber);
      return yield* toSnapshot(plugin, managed);
    },
  );

  const stop: SidePanelManager["Service"]["stop"] = Effect.fn("SidePanelManager.stop")(function* ({
    pluginKey,
  }) {
    yield* stopInternal(pluginKey);
    const pluginOption = yield* findByPluginKey(pluginKey);
    if (Option.isNone(pluginOption)) {
      return yield* new SidePanelError({
        reason: "not-found",
        message: `Side panel plugin "${pluginKey}" was not found.`,
        pluginKey,
      });
    }
    return yield* toSnapshot(pluginOption.value, undefined);
  });

  const restart: SidePanelManager["Service"]["restart"] = Effect.fn("SidePanelManager.restart")(
    function* (input) {
      yield* stopInternal(input.pluginKey);
      return yield* start(input);
    },
  );

  const resolveUpstream: SidePanelManager["Service"]["resolveUpstream"] = Effect.fnUntraced(
    function* (pluginKey) {
      const proc = (yield* Ref.get(processes)).get(pluginKey);
      if (!proc || proc.exited || proc.status !== "running") {
        return Option.none();
      }
      return Option.some({
        pluginKey: proc.pluginKey,
        pluginId: proc.pluginId,
        port: proc.port,
      });
    },
  );

  return SidePanelManager.of({
    list,
    subscribe,
    resolvePlugin,
    start,
    stop,
    restart,
    resolveUpstream,
  });
});

export const layer = Layer.effect(SidePanelManager, make);
