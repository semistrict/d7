import * as NodeChildProcessSpawner from "@effect/platform-node/NodeChildProcessSpawner";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  SidePanelPluginId,
  sidePanelPluginKey,
  type ServerSettings,
  type T3ProjectFile,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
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
}) {
  const settings: ServerSettings = {
    ...DEFAULT_SERVER_SETTINGS,
    ...input.settings,
  };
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
    Layer.succeed(ServerSettingsService, {
      getSettings: Effect.succeed(settings),
      subscribeChanges: Effect.succeed(Stream.empty),
    } as unknown as ServerSettingsService["Service"]),
    Layer.succeed(ProjectStore.ProjectStoreV2, {
      get: (id: ProjectId) =>
        Effect.succeed(
          id === projectId
            ? Option.some({
                projectId,
                workspaceRoot: process.cwd(),
              } as ProjectStore.ProjectRow)
            : Option.none(),
        ),
    } as unknown as ProjectStore.ProjectStoreV2["Service"]),
    Layer.succeed(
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
});
