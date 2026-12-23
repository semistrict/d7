import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { type SidePanelId, isPluginSidePanel } from "@t3tools/contracts/sidePanel";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SidePanelPages from "./SidePanelPages.ts";
import * as SidePanelPlugins from "./SidePanelPlugins.ts";
import type * as SidePanelProcesses from "./SidePanelProcesses.ts";

interface ViewerPage {
  readonly panelId: SidePanelId;
  readonly path: string;
}

/**
 * For someone who follows a thread from elsewhere: where they can look at each of its local pages
 * that is running, now and after each change. An address ends with its panel, its run or the stream.
 */
export const make = Effect.gen(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const plugins = yield* SidePanelPlugins.SidePanelPlugins;
  const pages = yield* SidePanelPages.SidePanelPages;

  const pluginPanels = Effect.fnUntraced(function* (threadId: ThreadId) {
    const { thread } = yield* threads.getThreadRecords(threadId, []);
    return {
      projectId: thread.projectId,
      panels: (thread.sidePanels ?? [])
        .filter(isPluginSidePanel)
        .map(({ id, plugin }) => ({ id, plugin })),
    };
  });

  const runningPanels = (threadId: ThreadId) =>
    threads.streamDomainEvents.pipe(
      Stream.filter((event) => event.threadId === threadId && event.type.startsWith("thread.")),
      Stream.map(() => undefined),
      (changes) => Stream.concat(Stream.succeed(undefined), changes),
      Stream.mapEffect(() => pluginPanels(threadId)),
      Stream.changesWith((left, right) => Equal.equals(left, right)),
      Stream.switchMap(({ projectId, panels }) =>
        projectId === null || panels.length === 0
          ? Stream.succeed([])
          : plugins.subscribe(projectId).pipe(
              Stream.mapEffect(() =>
                Effect.forEach(panels, ({ id, plugin }) =>
                  plugins.run({ projectId, plugin }).pipe(
                    Effect.map((run) => [{ panelId: id, run }]),
                    Effect.orElseSucceed(() => []),
                  ),
                ),
              ),
              Stream.map((running) => running.flat()),
            ),
      ),
    );

  return (threadId: ThreadId): Stream.Stream<ReadonlyArray<ViewerPage>> =>
    Stream.unwrap(
      Effect.gen(function* () {
        const viewer = yield* Effect.scope;
        const shown = new Map<
          SidePanelId,
          { readonly run: SidePanelProcesses.SidePanelRun; path: string; scope: Scope.Closeable }
        >();
        const show = Effect.fnUntraced(function* (
          running: ReadonlyArray<{
            readonly panelId: SidePanelId;
            readonly run: SidePanelProcesses.SidePanelRun;
          }>,
        ) {
          for (const [panelId, { run, scope }] of shown) {
            if (running.some((panel) => panel.panelId === panelId && panel.run === run)) continue;
            shown.delete(panelId);
            yield* Scope.close(scope, Exit.void);
          }
          for (const { panelId, run } of running) {
            if (shown.has(panelId)) continue;
            const scope = yield* Scope.fork(viewer);
            const { path } = yield* pages.forViewer(run).pipe(Scope.provide(scope));
            shown.set(panelId, { run, path, scope });
          }
          return [...shown].map(([panelId, { path }]) => ({ panelId, path }));
        });
        return runningPanels(threadId).pipe(
          Stream.mapEffect(show),
          Stream.changesWith((left, right) => Equal.equals(left, right)),
        );
      }),
    ).pipe(Stream.catchCause(() => Stream.empty));
});
