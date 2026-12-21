import * as NodeChildProcessSpawner from "@effect/platform-node/NodeChildProcessSpawner";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import {
  ProjectId,
  SidePanelPluginId,
  sidePanelPluginKey,
  type ServerSettings,
  type T3ProjectFile,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import { describe, expect, it } from "@effect/vitest";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as T3ProjectFileLoader from "../project/T3ProjectFileLoader.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as SidePanelApprovals from "./SidePanelApprovals.ts";
import * as SidePanelManager from "./SidePanelManager.ts";

const TINY_HTTP_SERVER_CMD = `${JSON.stringify(process.execPath)} -e "require('http').createServer((req,res)=>{res.writeHead(200,{'content-type':'text/html'});res.end('<html><head></head><body>ok</body></html>');}).listen(Number(process.env.PORT),'127.0.0.1')"`;

function makeTestLayer(input: {
  readonly settings?: Partial<ServerSettings>;
  readonly projectFile?: T3ProjectFile;
  readonly workspaceRoot?: string;
}) {
  const projectId = ProjectId.make("proj-1");
  const sqlite = SqlitePersistence.layerMemory;
  const base = Layer.mergeAll(
    sqlite,
    NodeFileSystem.layer,
    NodePath.layer,
    NodeChildProcessSpawner.layer.pipe(
      Layer.provide(NodeFileSystem.layer),
      Layer.provide(NodePath.layer),
    ),
    ServerSettingsService.layerTest(input.settings),
    Layer.succeed(ProjectStore.ProjectStoreV2, {
      get: (id: ProjectId) =>
        Effect.succeed(
          id === projectId
            ? Option.some({
                projectId,
                workspaceRoot: input.workspaceRoot ?? process.cwd(),
              } as ProjectStore.ProjectRow)
            : Option.none(),
        ),
    } as unknown as ProjectStore.ProjectStoreV2["Service"]),
    input.projectFile === undefined
      ? T3ProjectFileLoader.layer.pipe(
          Layer.provide(NodeFileSystem.layer),
          Layer.provide(NodePath.layer),
        )
      : Layer.succeed(
          T3ProjectFileLoader.T3ProjectFileLoader,
          T3ProjectFileLoader.T3ProjectFileLoader.of({
            load: () => Effect.succeed(Option.fromNullishOr(input.projectFile)),
          }),
        ),
  );
  return SidePanelManager.layer.pipe(Layer.provide(SidePanelApprovals.layer), Layer.provide(base));
}

describe("SidePanelManager", () => {
  const projectId = ProjectId.make("proj-1");

  it.live(
    "requires explicit approval for repo t3.json plugins and shares one subprocess across starts",
    () =>
      Effect.gen(function* () {
        const manager = yield* SidePanelManager.SidePanelManager;
        const key = sidePanelPluginKey("repo", SidePanelPluginId.make("demo"), projectId);

        const initial = yield* manager.list({ projectId });
        expect(initial).toHaveLength(1);
        expect(initial[0]?.requiresApproval).toBe(true);
        expect(initial[0]?.status).toBe("stopped");

        // Starting without approveRepoPlugin must fail closed.
        const refused = yield* manager
          .start({ pluginKey: key, projectId, approveRepoPlugin: false })
          .pipe(Effect.result);
        expect(Result.isFailure(refused)).toBe(true);
        if (Result.isFailure(refused)) {
          expect(refused.failure.reason).toBe("approval-required");
        }

        // Approving starts a single subprocess and persists approval.
        const started = yield* manager.start({
          pluginKey: key,
          projectId,
          approveRepoPlugin: true,
        });
        expect(started.status).toBe("running");
        expect(started.requiresApproval).toBe(false);
        expect(started.port).not.toBeNull();
        expect(started.pid).not.toBeNull();

        // A second start reuses the exact same subprocess (same pid and port).
        const second = yield* manager.start({ pluginKey: key, projectId });
        expect(second.pid).toBe(started.pid);
        expect(second.port).toBe(started.port);

        const upstream = yield* manager.resolveUpstream(key);
        expect(Option.isSome(upstream)).toBe(true);
        if (Option.isSome(upstream)) {
          expect(upstream.value.port).toBe(started.port);
        }

        const stopped = yield* manager.stop({ pluginKey: key });
        expect(stopped.status).toBe("stopped");
        expect(stopped.pid).toBeNull();
        expect(stopped.port).toBeNull();
      }).pipe(
        Effect.provide(
          makeTestLayer({
            projectFile: {
              sidePanels: [
                {
                  id: SidePanelPluginId.make("demo"),
                  name: "Demo Panel",
                  command: TINY_HTTP_SERVER_CMD,
                },
              ],
            },
          }),
        ),
      ),
  );

  it.live("runs an agent's panel from its worktree, only after the user approves the command", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "side-panel-agent-" });
      const workspaceRoot = path.join(root, "main");
      const worktreePath = path.join(root, "worktree");
      yield* fileSystem.makeDirectory(workspaceRoot);
      yield* fileSystem.makeDirectory(path.join(worktreePath, "panels/board"), { recursive: true });

      yield* Effect.gen(function* () {
        const manager = yield* SidePanelManager.SidePanelManager;
        const add = (command: string, cwd = "panels/board") =>
          manager.addFromAgent({
            projectId,
            worktreePath,
            config: { id: SidePanelPluginId.make("board"), name: "Board", command, cwd },
          });
        const only = manager.list({ projectId }).pipe(Effect.map((panels) => panels[0]!));

        expect((yield* add(TINY_HTTP_SERVER_CMD, "../main").pipe(Effect.flip)).reason).toBe(
          "invalid-config",
        );
        const { pluginKey } = yield* add(TINY_HTTP_SERVER_CMD);
        expect(yield* only).toMatchObject({
          requiresApproval: true,
          addedByAgent: true,
          cwd: path.join(worktreePath, "panels/board"),
        });
        const refused = yield* manager.start({ pluginKey, projectId }).pipe(Effect.flip);
        expect(refused.reason).toBe("approval-required");
        const started = yield* manager.start({ pluginKey, projectId, approveRepoPlugin: true });
        expect(started.status).toBe("running");

        // Installing the same panel again keeps it running; a new command stops it and asks again.
        yield* add(TINY_HTTP_SERVER_CMD);
        expect((yield* only).pid).toBe(started.pid);
        yield* add(`${TINY_HTTP_SERVER_CMD} --changed`);
        expect(yield* only).toMatchObject({ status: "stopped", requiresApproval: true });

        // The worktree is merged and removed.
        yield* fileSystem.remove(worktreePath, { recursive: true });
        yield* fileSystem.makeDirectory(path.join(workspaceRoot, "panels/board"), {
          recursive: true,
        });
        expect((yield* only).cwd).toBe(path.join(workspaceRoot, "panels/board"));
      }).pipe(Effect.provide(makeTestLayer({ workspaceRoot })));
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(NodeFileSystem.layer, NodePath.layer))),
  );

  it.live("removes panels wherever they are declared and keeps the rest of t3.json", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "side-panel-remove-",
      });
      const projectFile = path.join(workspaceRoot, "t3.json");
      yield* fileSystem.writeFileString(
        projectFile,
        `{
  // Shared with the team.
  "sidePanels": [
    { "id": "repo-one", "name": "One", "command": "one" },
    { "id": "repo-two", "name": "Two", "command": "two" }
  ]
}
`,
      );
      const panel = (id: string) => ({ id: SidePanelPluginId.make(id), name: id, command: id });

      yield* Effect.gen(function* () {
        const manager = yield* SidePanelManager.SidePanelManager;
        const ids = manager
          .list({ projectId })
          .pipe(Effect.map((panels) => panels.map((entry) => entry.id)));
        expect(yield* ids).toEqual(["repo-one", "repo-two", "mine", "everywhere"]);
        for (const id of ["repo-one", "mine", "everywhere"]) {
          const resolved = yield* manager.resolvePlugin({ panel: id, projectId });
          yield* manager.remove(Option.getOrThrow(resolved));
        }
        expect(yield* ids).toEqual(["repo-two"]);
      }).pipe(
        Effect.provide(
          makeTestLayer({
            workspaceRoot,
            settings: {
              sidePanels: [panel("everywhere")],
              projectSettingsOverrides: { [projectId]: { sidePanels: [panel("mine")] } },
            },
          }),
        ),
      );
      expect(yield* fileSystem.readFileString(projectFile)).toBe(`{
  // Shared with the team.
  "sidePanels": [
    { "id": "repo-two", "name": "Two", "command": "two" }
  ]
}
`);
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(NodeFileSystem.layer, NodePath.layer))),
  );
});
