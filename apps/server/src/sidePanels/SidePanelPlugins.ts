import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { canonicalJsonDigest } from "@t3tools/contracts/canonicalDigest";
import {
  MAX_SIDE_PANEL_PLUGINS_PER_SCOPE,
  SidePanelError,
  type SidePanelPlugin,
  type SidePanelPluginConfig,
  type SidePanelPluginId,
  type SidePanelPluginInput,
  type SidePanelPluginSource,
  type SidePanelStartPluginInput,
} from "@t3tools/contracts/sidePanel";
import { T3_PROJECT_FILE_NAME } from "@t3tools/contracts/t3ProjectFile";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as JsoncParser from "jsonc-parser";

import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as T3ProjectFileLoader from "../project/T3ProjectFileLoader.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as SidePanelApprovals from "./SidePanelApprovals.ts";
import * as SidePanelProcesses from "./SidePanelProcesses.ts";

interface DeclaredPlugin {
  /** Names its process and its storage folder. */
  readonly key: string;
  readonly config: SidePanelPluginConfig;
  readonly source: SidePanelPluginSource;
  readonly directory: string;
  /** Unset for a plugin from the global settings, which has no project. */
  readonly checkout?: string;
}

const ALL_PROJECTS = "all-projects";
const pluginKey = (projectId: ProjectId | null, id: SidePanelPluginId) =>
  `${projectId === null ? ALL_PROJECTS : `project-${encodeURIComponent(projectId)}`}/${id}`;

/** Someone other than the user wrote the command, so the user approves it before it runs. */
const needsTrust = ({ source, config }: DeclaredPlugin) =>
  source === "repo" || config.addedByAgent !== undefined;

/** Everything that decides what runs. Any change asks the user again. */
const launchDigest = ({ command, cwd, env, port, addedByAgent }: SidePanelPluginConfig) =>
  canonicalJsonDigest({
    command,
    cwd: cwd ?? null,
    env: env ?? {},
    port: port ?? null,
    worktreePath: addedByAgent?.worktreePath ?? null,
  });

const invalid = (message: string) => new SidePanelError({ reason: "invalid-config", message });
const notFound = (id: string) =>
  new SidePanelError({
    reason: "not-found",
    message: `This project has no side panel plugin "${id}".`,
  });
const unreadable = (cause: unknown) =>
  new SidePanelError({
    reason: "not-found",
    message: "Could not read this project's side panel plugins.",
    cause,
  });
const unsaved = (cause: unknown) =>
  new SidePanelError({
    reason: "save-failed",
    message: "Could not save the side panel plugin.",
    cause,
  });

/** The web pages a project can show beside its threads, each served by one process on this machine. */
export class SidePanelPlugins extends Context.Service<
  SidePanelPlugins,
  {
    readonly list: (
      projectId: ProjectId,
    ) => Effect.Effect<ReadonlyArray<SidePanelPlugin>, SidePanelError>;
    /** The current list, then the list after each change. */
    readonly subscribe: (
      projectId: ProjectId,
    ) => Stream.Stream<ReadonlyArray<SidePanelPlugin>, SidePanelError>;
    /** Returns once the process exists; `subscribe` says when it serves its page. */
    readonly start: (input: SidePanelStartPluginInput) => Effect.Effect<void, SidePanelError>;
    /** Stops it until someone starts it: showing the panel again does not. */
    readonly stop: (input: SidePanelPluginInput) => Effect.Effect<void, SidePanelError>;
    readonly run: (
      input: SidePanelPluginInput,
    ) => Effect.Effect<SidePanelProcesses.SidePanelRun, SidePanelError>;
    /** Saves an agent's plugin to the project, replacing an earlier one of an agent's with its id. */
    readonly addFromAgent: (input: {
      readonly projectId: ProjectId;
      readonly worktreePath: string | null;
      readonly config: Omit<SidePanelPluginConfig, "addedByAgent" | "cwd"> & {
        readonly cwd: string;
      };
    }) => Effect.Effect<void, SidePanelError>;
    /** Deletes a plugin from wherever it is declared and stops it. Its files and storage stay. */
    readonly remove: (
      input: SidePanelPluginInput,
    ) => Effect.Effect<{ readonly editedProjectFile: string | null }, SidePanelError>;
  }
>()("t3/sidePanels/SidePanelPlugins") {}

const make = Effect.gen(function* () {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const settings = yield* ServerSettingsService;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const projectFiles = yield* T3ProjectFileLoader.T3ProjectFileLoader;
  const approvals = yield* SidePanelApprovals.SidePanelApprovals;
  const processes = yield* SidePanelProcesses.SidePanelProcesses;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  // A trusted command shows in no other event.
  const edits = yield* PubSub.sliding<void>(1);
  const edited = PubSub.publish(edits, undefined);

  const isDirectory = (directory: string) =>
    fileSystem.stat(directory).pipe(
      Effect.map((info) => info.type === "Directory"),
      Effect.orElseSucceed(() => false),
    );

  const checkoutOf = Effect.fnUntraced(function* (projectId: ProjectId) {
    const project = yield* projects.get(projectId).pipe(Effect.mapError(unreadable));
    if (Option.isNone(project)) {
      return yield* new SidePanelError({
        reason: "not-found",
        message: "This thread's project was not found.",
      });
    }
    return project.value.workspaceRoot;
  });

  /** The nearest declaration of an id wins: the project's settings, its t3.json, then all projects'. */
  const declared = Effect.fn("SidePanelPlugins.declared")(function* (projectId: ProjectId) {
    const { projectSettingsOverrides, sidePanels } = yield* settings.getSettings.pipe(
      Effect.mapError(unreadable),
    );
    const root = yield* checkoutOf(projectId);
    const file = yield* projectFiles.load(root).pipe(Effect.mapError(unreadable));
    const plugins = new Map<SidePanelPluginId, DeclaredPlugin>();
    const declare = (plugin: DeclaredPlugin) => {
      if (!plugins.has(plugin.config.id)) plugins.set(plugin.config.id, plugin);
    };
    for (const config of projectSettingsOverrides[projectId]?.sidePanels ?? []) {
      const cwd = config.cwd ?? ".";
      const worktree = config.addedByAgent?.worktreePath;
      // Once the worktree is merged and removed, the same folder is in the project's own checkout.
      const checkout =
        worktree !== undefined && (yield* isDirectory(path.resolve(worktree, cwd)))
          ? worktree
          : root;
      declare({
        key: pluginKey(projectId, config.id),
        config,
        source: "project-settings",
        directory: path.resolve(checkout, cwd),
        checkout,
      });
    }
    for (const config of Option.getOrUndefined(file)?.sidePanels ?? []) {
      declare({
        key: pluginKey(projectId, config.id),
        config,
        source: "repo",
        directory: path.resolve(root, config.cwd ?? "."),
        checkout: root,
      });
    }
    for (const config of sidePanels) {
      declare({
        key: pluginKey(null, config.id),
        config,
        source: "settings",
        directory: path.resolve(homeDirectory, config.cwd ?? "."),
      });
    }
    return plugins;
  });

  const find = Effect.fnUntraced(function* ({ projectId, plugin: id }: SidePanelPluginInput) {
    const plugin = (yield* declared(projectId)).get(id);
    return plugin ?? (yield* notFound(id));
  });

  const isTrusted = Effect.fnUntraced(function* (projectId: ProjectId, plugin: DeclaredPlugin) {
    if (!needsTrust(plugin)) return true;
    const approved = yield* approvals
      .approved({ projectId, pluginId: plugin.config.id })
      .pipe(Effect.mapError(unreadable));
    return approved === launchDigest(plugin.config);
  });

  const describe = Effect.fnUntraced(function* (projectId: ProjectId, plugin: DeclaredPlugin) {
    const { config, source, directory } = plugin;
    const { state, recentLogs } = processes.read(plugin.key);
    return {
      id: config.id,
      name: config.name,
      ...(config.description === undefined ? {} : { description: config.description }),
      source,
      addedByAgent: config.addedByAgent !== undefined,
      command: config.command,
      directory,
      approval: (yield* isTrusted(projectId, plugin))
        ? null
        : { digest: launchDigest(config), env: config.env ?? {} },
      process: state,
      recentLogs,
    } satisfies SidePanelPlugin;
  });

  const list: SidePanelPlugins["Service"]["list"] = Effect.fn("SidePanelPlugins.list")(
    function* (projectId) {
      const plugins = yield* declared(projectId);
      return yield* Effect.forEach([...plugins.values()], (plugin) => describe(projectId, plugin));
    },
  );

  /** Emits when someone edits the project's t3.json, or a pull or checkout replaces it. */
  const projectFileChanges = (root: string, watching: Deferred.Deferred<void>) => {
    const markWatching = () => Deferred.doneUnsafe(watching, Exit.void);
    return fileSystem.watch(root, { onReady: markWatching }).pipe(
      Stream.filter((event) => path.basename(event.path) === T3_PROJECT_FILE_NAME),
      Stream.as(undefined),
      // One save is several events, and the first can come before the file is whole.
      Stream.debounce("100 millis"),
      Stream.catchCause((cause) =>
        Stream.fromEffectDrain(
          Effect.logDebug("Not watching a project's side panel plugins", { root, cause }),
        ),
      ),
      Stream.ensuring(Effect.sync(markWatching)),
    );
  };

  const subscribe: SidePanelPlugins["Service"]["subscribe"] = (projectId) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const watching = yield* Deferred.make<void>();
        return Stream.mergeAll(
          [
            yield* processes.subscribeChanges,
            Stream.fromSubscription(yield* PubSub.subscribe(edits)),
            (yield* settings.subscribeChanges).pipe(Stream.map(() => undefined)),
            projectFileChanges(yield* checkoutOf(projectId), watching),
            // The current list, once no later change can be missed.
            Stream.fromEffect(Deferred.await(watching)),
          ],
          { concurrency: "unbounded" },
        ).pipe(Stream.mapEffect(() => list(projectId)));
      }),
    );

  const start: SidePanelPlugins["Service"]["start"] = Effect.fn("SidePanelPlugins.start")(
    function* (input) {
      const plugin = yield* find(input);
      const { config, key, directory, checkout } = plugin;
      if (!(yield* isTrusted(input.projectId, plugin))) {
        if (input.approve !== launchDigest(config)) {
          return yield* new SidePanelError({
            reason: "approval-required",
            message:
              input.approve === undefined
                ? `${config.name} runs only after the user trusts its command.`
                : `${config.name} changed since you looked at it. Check the command again.`,
          });
        }
        yield* approvals
          .approve({ projectId: input.projectId, pluginId: config.id }, input.approve)
          .pipe(Effect.mapError(unsaved));
        yield* edited;
      }
      if (!(yield* isDirectory(directory))) {
        return yield* new SidePanelError({
          reason: "start-failed",
          message: `${config.name} cannot start because its folder ${directory} does not exist.`,
        });
      }
      const storage = path.join(stateDir, "side-panels", key);
      yield* fileSystem.makeDirectory(storage, { recursive: true, mode: 0o700 }).pipe(
        Effect.mapError(
          (cause) =>
            new SidePanelError({
              reason: "start-failed",
              message: `Could not make the storage folder of ${config.name}.`,
              cause,
            }),
        ),
      );
      yield* processes.start(
        key,
        {
          name: config.name,
          command: config.command,
          directory,
          port: config.port,
          env: {
            ...config.env,
            T3_SIDE_PANEL_STORAGE_DIR: storage,
            ...(checkout === undefined ? {} : { T3_PROJECT_ROOT: checkout }),
          },
        },
        { restart: input.restart ?? false },
      );
    },
  );

  const stop: SidePanelPlugins["Service"]["stop"] = Effect.fn("SidePanelPlugins.stop")(
    function* (input) {
      yield* processes.stop((yield* find(input)).key, { byUser: true });
    },
  );

  const run: SidePanelPlugins["Service"]["run"] = Effect.fn("SidePanelPlugins.run")(
    function* (input) {
      const { key, config } = yield* find(input);
      const current = processes.running(key);
      if (current !== null) return current;
      return yield* new SidePanelError({
        reason: "not-running",
        message: `${config.name} is not running.`,
      });
    },
  );

  // A plugin deleted from the settings has no panel left to stop it from.
  const stopDeleted = Effect.gen(function* () {
    const { projectSettingsOverrides, sidePanels } = yield* settings.getSettings;
    const known = yield* projects.list();
    const kept = new Set(sidePanels.map(({ id }) => pluginKey(null, id)));
    for (const { projectId, workspaceRoot } of known) {
      const file = yield* projectFiles.load(workspaceRoot);
      for (const { id } of [
        ...(projectSettingsOverrides[projectId]?.sidePanels ?? []),
        ...(Option.getOrUndefined(file)?.sidePanels ?? []),
      ]) {
        kept.add(pluginKey(projectId, id));
      }
    }
    for (const key of processes.keys()) {
      if (!kept.has(key)) yield* processes.stop(key, { byUser: false });
    }
  });
  yield* (yield* settings.subscribeChanges).pipe(
    Stream.filter(() => processes.keys().length > 0),
    Stream.runForEach(() => Effect.ignore(stopDeleted)),
    Effect.forkScoped,
  );

  const addFromAgent: SidePanelPlugins["Service"]["addFromAgent"] = Effect.fn(
    "SidePanelPlugins.addFromAgent",
  )(function* ({ projectId, worktreePath, config: requested }) {
    const plugins = yield* declared(projectId);
    const previous = plugins.get(requested.id);
    if (previous !== undefined && previous.config.addedByAgent === undefined) {
      return yield* invalid(
        `The id "${requested.id}" belongs to "${previous.config.name}", which no agent added. Use another id, or uninstall that one first if the user wants it replaced.`,
      );
    }
    const inSettings = [...plugins.values()].filter(({ source }) => source === "project-settings");
    if (previous === undefined && inSettings.length >= MAX_SIDE_PANEL_PLUGINS_PER_SCOPE) {
      return yield* invalid(
        `This project already has ${MAX_SIDE_PANEL_PLUGINS_PER_SCOPE} side panel plugins. Uninstall one first.`,
      );
    }
    const checkout = worktreePath ?? (yield* checkoutOf(projectId));
    const directory = path.resolve(checkout, requested.cwd);
    const cwd = path.relative(checkout, directory) || ".";
    if (cwd === ".." || cwd.startsWith(`..${path.sep}`) || path.isAbsolute(cwd)) {
      return yield* invalid(
        `The panel's folder must be inside this thread's checkout, ${checkout}.`,
      );
    }
    if (!(yield* isDirectory(directory))) {
      return yield* invalid(
        `The folder ${directory} does not exist. Create the panel's files first.`,
      );
    }
    const config: SidePanelPluginConfig = {
      ...requested,
      cwd,
      addedByAgent: worktreePath === null ? {} : { worktreePath },
    };
    yield* settings
      .updateProjectSettingsOverrides(projectId, (current) => ({
        ...current,
        sidePanels: [
          ...(current?.sidePanels ?? []).filter((entry) => entry.id !== config.id),
          config,
        ],
      }))
      .pipe(Effect.mapError(unsaved));
    if (previous !== undefined && launchDigest(previous.config) !== launchDigest(config)) {
      yield* processes.stop(previous.key, { byUser: false });
    }
  });

  const removeFromProjectFile = Effect.fnUntraced(function* (file: string, id: SidePanelPluginId) {
    const contents = yield* fileSystem.readFileString(file);
    const entries: ReadonlyArray<{ readonly id?: unknown }> =
      JsoncParser.parse(contents)?.sidePanels ?? [];
    const index = entries.findIndex((entry) => entry.id === id);
    if (index === -1) return;
    // Edits the text in place so the file keeps its comments and formatting.
    const change = JsoncParser.modify(contents, ["sidePanels", index], undefined, {});
    yield* fileSystem.writeFileString(file, JsoncParser.applyEdits(contents, change));
  });

  const remove: SidePanelPlugins["Service"]["remove"] = Effect.fn("SidePanelPlugins.remove")(
    function* (input) {
      const { config, source, key, checkout } = yield* find(input);
      const without = (configs: ReadonlyArray<SidePanelPluginConfig>) =>
        configs.filter((entry) => entry.id !== config.id);
      let editedProjectFile: string | null = null;
      if (source === "repo" && checkout !== undefined) {
        editedProjectFile = path.join(checkout, T3_PROJECT_FILE_NAME);
        yield* removeFromProjectFile(editedProjectFile, config.id).pipe(Effect.mapError(unsaved));
        yield* edited;
      } else if (source === "project-settings") {
        yield* settings
          .updateProjectSettingsOverrides(input.projectId, (current) => {
            const { sidePanels, ...rest } = current ?? {};
            const remaining = without(sidePanels ?? []);
            return remaining.length === 0 ? rest : { ...rest, sidePanels: remaining };
          })
          .pipe(Effect.mapError(unsaved));
      } else {
        const { sidePanels } = yield* settings.getSettings.pipe(Effect.mapError(unsaved));
        yield* settings
          .updateSettings({ sidePanels: without(sidePanels) })
          .pipe(Effect.mapError(unsaved));
      }
      yield* processes.stop(key, { byUser: false });
      return { editedProjectFile };
    },
  );

  return SidePanelPlugins.of({
    list,
    subscribe,
    start,
    stop,
    run,
    addFromAgent,
    remove,
  });
});

export const layer = Layer.effect(SidePanelPlugins, make);
