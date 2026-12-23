import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { type SidePanelPlugin, SidePanelPluginId } from "@t3tools/contracts/sidePanel";
import * as NetService from "@t3tools/shared/Net";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { assert, describe, expect, it } from "@effect/vitest";

import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as T3ProjectFileLoader from "../project/T3ProjectFileLoader.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as SidePanelApprovals from "./SidePanelApprovals.ts";
import * as SidePanelPlugins from "./SidePanelPlugins.ts";
import * as SidePanelProcesses from "./SidePanelProcesses.ts";

const projectId = ProjectId.make("project-1");
const id = SidePanelPluginId.make("board");
const panel = (name: string) => ({ id: SidePanelPluginId.make(name), name, command: name });

/** Serves pages, and first records in its storage folder that it started. */
const SERVER = `${JSON.stringify(process.execPath)} -e "const fs=require('fs');fs.appendFileSync(process.env.T3_SIDE_PANEL_STORAGE_DIR+'/starts','x');require('http').createServer((q,s)=>s.end('ok')).listen(Number(process.env.PORT),'127.0.0.1')"`;

const layerTest = (workspaceRoot: string, settings: Partial<ServerSettings> = {}) =>
  SidePanelPlugins.layer.pipe(
    Layer.provideMerge(SidePanelProcesses.layer),
    Layer.provide(
      Layer.mergeAll(
        SidePanelApprovals.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
        ServerSettingsService.layerTest(settings),
        T3ProjectFileLoader.layer,
        NetService.layer,
        NodeCrypto.layer,
        Layer.succeed(ProjectStore.ProjectStoreV2, {
          get: () => Effect.succeedSome({ projectId, workspaceRoot } as ProjectStore.ProjectRow),
          list: () => Effect.succeed([{ projectId, workspaceRoot } as ProjectStore.ProjectRow]),
        } as unknown as ProjectStore.ProjectStoreV2["Service"]),
      ),
    ),
    Layer.provideMerge(ServerConfig.layerTest(workspaceRoot, { prefix: "side-panel-state-" })),
    Layer.provideMerge(NodeServices.layer),
  );

const makeCheckout = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.makeTempDirectoryScoped({ prefix: "side-panel-" });
});

const only = Effect.fnUntraced(function* () {
  const plugins = yield* SidePanelPlugins.SidePanelPlugins;
  return (yield* plugins.list(projectId))[0]!;
});

const reached = Effect.fnUntraced(function* (state: SidePanelPlugin["process"]["_tag"]) {
  const plugins = yield* SidePanelPlugins.SidePanelPlugins;
  return yield* plugins.subscribe(projectId).pipe(
    Stream.filter(([plugin]) => plugin?.process._tag === state),
    Stream.runHead,
    Effect.map((list) => Option.getOrThrow(list)[0]!),
  );
});

describe("SidePanelPlugins", () => {
  it.live("runs a repository's command once, and only the command the user was shown", () =>
    Effect.gen(function* () {
      const root = yield* makeCheckout;
      yield* Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { stateDir } = yield* ServerConfig.ServerConfig;
        const plugins = yield* SidePanelPlugins.SidePanelPlugins;
        const declare = (command: string) =>
          fileSystem.writeFileString(
            path.join(root, "t3.json"),
            JSON.stringify({ sidePanels: [{ id, name: "Board", command }] }),
          );
        const input = { projectId, plugin: id };

        // An open list follows the file, which a pull or an editor changes.
        const appeared = yield* plugins.subscribe(projectId).pipe(
          Stream.tap((list) => (list.length === 0 ? declare("echo before") : Effect.void)),
          Stream.filter((list) => list.length > 0),
          Stream.runHead,
        );
        assert.equal(Option.getOrThrow(appeared)[0]?.command, "echo before");
        const seen = (yield* only()).approval!.digest;
        assert.equal((yield* plugins.start(input).pipe(Effect.flip)).reason, "approval-required");
        // The file changed between the user reading it and clicking.
        yield* declare(SERVER);
        assert.equal(
          (yield* plugins.start({ ...input, approve: seen }).pipe(Effect.flip)).reason,
          "approval-required",
        );

        yield* plugins.start({ ...input, approve: (yield* only()).approval!.digest });
        const running = yield* reached("running");
        assert.isNull(running.approval);
        const run = yield* plugins.run(input);
        yield* Effect.all([plugins.start(input), plugins.start(input)], {
          concurrency: "unbounded",
        });
        assert.strictEqual(yield* plugins.run(input), run);
        const storage = path.join(stateDir, "side-panels", `project-${projectId}`, id);
        assert.equal(yield* fileSystem.readFileString(path.join(storage, "starts")), "x");

        yield* plugins.stop(input);
        assert.deepEqual((yield* only()).process, { _tag: "stopped", byUser: true });
        assert.equal((yield* plugins.run(input).pipe(Effect.flip)).reason, "not-running");
        // Trusted already, and its data is still there.
        yield* plugins.start(input);
        yield* reached("running");
        assert.equal(yield* fileSystem.readFileString(path.join(storage, "starts")), "xx");
      }).pipe(Effect.provide(layerTest(root)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("runs an agent's plugin from its worktree, and asks again when the command changes", () =>
    Effect.gen(function* () {
      const root = yield* makeCheckout;
      const worktreePath = yield* makeCheckout;
      yield* Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const plugins = yield* SidePanelPlugins.SidePanelPlugins;
        const add = (command: string, cwd = "panels/board") =>
          plugins.addFromAgent({
            projectId,
            worktreePath,
            config: { id, name: "Board", command, cwd },
          });
        yield* fileSystem.makeDirectory(path.join(worktreePath, "panels/board"), {
          recursive: true,
        });

        assert.equal((yield* add(SERVER, "..").pipe(Effect.flip)).reason, "invalid-config");
        yield* add(SERVER);
        const added = yield* only();
        expect(added).toMatchObject({
          addedByAgent: true,
          directory: path.join(worktreePath, "panels/board"),
        });
        yield* plugins.start({ projectId, plugin: id, approve: added.approval!.digest });
        yield* reached("running");

        yield* add(SERVER);
        assert.equal((yield* only()).process._tag, "running");
        yield* add(`${SERVER} --changed`);
        const changed = yield* only();
        assert.equal(changed.process._tag, "stopped");
        assert.isNotNull(changed.approval);

        // The worktree is merged and removed.
        yield* fileSystem.remove(worktreePath, { recursive: true });
        assert.equal((yield* only()).directory, path.join(root, "panels/board"));
      }).pipe(Effect.provide(layerTest(root)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("removes plugins wherever they are declared and keeps the rest of t3.json", () =>
    Effect.gen(function* () {
      const root = yield* makeCheckout;
      yield* Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const plugins = yield* SidePanelPlugins.SidePanelPlugins;
        const file = path.join(root, "t3.json");
        yield* fileSystem.writeFileString(
          file,
          `{
  // Shared with the team.
  "sidePanels": [
    { "id": "repo-one", "name": "One", "command": "one" },
    { "id": "repo-two", "name": "Two", "command": "two" }
  ]
}
`,
        );
        const ids = plugins
          .list(projectId)
          .pipe(Effect.map((list) => list.map((plugin): string => plugin.id)));
        assert.deepEqual(yield* ids, ["mine", "repo-one", "repo-two", "everywhere"]);
        for (const name of ["repo-one", "mine", "everywhere"]) {
          yield* plugins.remove({ projectId, plugin: SidePanelPluginId.make(name) });
        }
        assert.deepEqual(yield* ids, ["repo-two"]);
        assert.equal(
          yield* fileSystem.readFileString(file),
          `{
  // Shared with the team.
  "sidePanels": [
    { "id": "repo-two", "name": "Two", "command": "two" }
  ]
}
`,
        );
      }).pipe(
        Effect.provide(
          layerTest(root, {
            sidePanels: [panel("everywhere")],
            projectSettingsOverrides: { [projectId]: { sidePanels: [panel("mine")] } },
          }),
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
