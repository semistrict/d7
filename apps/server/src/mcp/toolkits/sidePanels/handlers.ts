import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import {
  type SidePanelContent,
  type SidePanelError,
  SidePanelId,
  type SidePanelPlugin,
  type SidePanelStatus,
  type ThreadSidePanel,
  isPluginSidePanel,
} from "@t3tools/contracts/sidePanel";
import { flamingoPageUrl } from "@t3tools/shared/flamingoEmbed";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { flamingoText, type FlamingoTool } from "../../../cloud/FlamingoClient.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as SidePanelBroker from "../../../sidePanels/SidePanelBroker.ts";
import * as SidePanelPlugins from "../../../sidePanels/SidePanelPlugins.ts";
import * as ThreadFlamingo from "../../../sidePanels/ThreadFlamingo.ts";
import { matchTools, searchTerms } from "../../matchTools.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { dispatchFailure, newCommandId } from "../../threadAccess.ts";
import { SidePanelToolkit } from "./tools.ts";

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const callingThread = Effect.gen(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const { thread } = yield* McpInvocationContext.requireThreadScope(scope, "This tool");
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const { thread: record } = yield* threads
    .getThreadRecords(thread.threadId, [])
    .pipe(Effect.mapError(dispatchFailure));
  return {
    threadId: thread.threadId,
    projectId: record.projectId,
    worktreePath: record.worktreePath,
    panels: record.sidePanels ?? [],
  };
});

const pluginFailure = (error: SidePanelError) =>
  new OrchestratorMcpFailure({
    code:
      error.reason === "not-found" || error.reason === "invalid-config"
        ? "invalid_request"
        : error.reason === "approval-required"
          ? "capability_denied"
          : "orchestration_error",
    message: error.message,
  });

const projectPlugins = Effect.fnUntraced(function* (projectId: ProjectId | null) {
  if (projectId === null) return [];
  const plugins = yield* SidePanelPlugins.SidePanelPlugins;
  return yield* plugins.list(projectId).pipe(Effect.mapError(pluginFailure));
});

/** A page the thread already has is the same panel, however it is named. */
const findPanel = (panels: ReadonlyArray<ThreadSidePanel>, reference: string) => {
  const url = flamingoPageUrl(reference);
  const name = reference.toLowerCase();
  return (
    panels.find(
      (panel) =>
        panel.id === reference ||
        (isPluginSidePanel(panel) ? panel.plugin === reference : panel.url === url),
    ) ?? panels.find((panel) => panel.name.toLowerCase() === name)
  );
};

const findPlugin = (plugins: ReadonlyArray<SidePanelPlugin>, reference: string) => {
  const name = reference.toLowerCase();
  return (
    plugins.find((plugin) => plugin.id === reference) ??
    plugins.find((plugin) => plugin.name.toLowerCase() === name)
  );
};

const requirePanel = Effect.fnUntraced(function* (reference: string) {
  const { threadId, panels } = yield* callingThread;
  const panel = findPanel(panels, reference);
  if (panel === undefined) {
    return yield* invalid(`This thread has no side panel "${reference}". See side_panel_list.`);
  }
  return { threadId, panel };
});

type PanelStatus = SidePanelStatus | "closed";
const HINTS: Partial<Record<PanelStatus, string>> = {
  closed:
    "The panel is on the thread, but its page runs only in a window that shows this thread, and none does now. Its tools appear when the user opens the thread. Until then, read and write the page's data with flamingo_call.",
  "needs-approval":
    "Ask the user to click Trust & launch in the panel. Only they can: its command was written by an agent or comes from t3.json.",
  starting: "Its server has not opened its port yet. Look again with side_panel_list.",
  stopped: "Its server is stopped. side_panel_open starts it.",
  failed: "Fix what the error and logs show, then call side_panel_open or side_panel_add again.",
  "sign-in": "Ask the user to sign in to Dockyard 7, which the panel offers.",
  "no-access":
    "The user cannot open this page: it belongs to a workspace they are not in, or was made outside Dockyard 7. Publish it again with flamingo_call.",
  "not-found": "Flamingo has no page at this URL.",
  "copy-failed": "The fork could not copy this page. Ask the user to try again in the panel.",
  unreachable: "The page did not load, or is not a Flamingo page.",
};

const CLOSED_PLUGIN_HINT =
  "The page runs only in a window that shows this thread, and none does now. Its tools appear when the user opens the thread.";
const MISSING_PLUGIN_HINT =
  "This project no longer has the local page this panel shows. Remove the panel, or install the page again with side_panel_add.";
const FAILED_LOG_LINES = 20;

/** The page's process says whether there is anything to show before any window can. */
const pluginStatus = (
  plugin: SidePanelPlugin | undefined,
  shown: SidePanelBroker.ShownSidePanel | null,
): PanelStatus => {
  if (plugin === undefined) return "not-found";
  if (plugin.approval !== null) return "needs-approval";
  if (plugin.process._tag !== "running") return plugin.process._tag;
  return shown?.status ?? "closed";
};

const describe = (
  panel: ThreadSidePanel,
  shown: SidePanelBroker.ShownSidePanel | null,
  plugins: ReadonlyArray<SidePanelPlugin>,
) => {
  if (!isPluginSidePanel(panel)) {
    const status: PanelStatus = shown?.status ?? "closed";
    const hint = HINTS[status];
    return {
      id: panel.id,
      name: panel.name,
      url: panel.url,
      status,
      ...(hint === undefined ? {} : { hint }),
      tools: shown?.tools ?? [],
    };
  }
  const plugin = plugins.find(({ id }) => id === panel.plugin);
  const status = pluginStatus(plugin, shown);
  const hint =
    status === "closed"
      ? CLOSED_PLUGIN_HINT
      : status === "not-found"
        ? MISSING_PLUGIN_HINT
        : HINTS[status];
  return {
    id: panel.id,
    name: panel.name,
    status,
    ...(hint === undefined ? {} : { hint }),
    ...(plugin?.process._tag === "failed"
      ? {
          error: plugin.process.error,
          recentLogs: plugin.recentLogs.slice(-FAILED_LOG_LINES),
        }
      : {}),
    tools: status === "ready" ? (shown?.tools ?? []) : [],
  };
};

const nameFromUrl = (url: string) =>
  decodeURIComponent(new URL(url).pathname.split("/").findLast((part) => part !== "") ?? "").slice(
    0,
    80,
  ) || "Flamingo page";

const setPanel = Effect.fnUntraced(function* (
  threadId: ThreadId,
  panelId: SidePanelId,
  panel: SidePanelContent | null,
) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  yield* threads
    .dispatch({
      type: "thread.side-panel.set",
      commandId: yield* newCommandId(),
      threadId,
      panelId,
      panel,
    })
    .pipe(Effect.mapError(dispatchFailure));
});

/** Starts the page's server, or leaves it for the user to trust, and shows it in every window. */
const openPlugin = Effect.fnUntraced(function* (input: {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly panels: ReadonlyArray<ThreadSidePanel>;
  readonly plugin: Pick<SidePanelPlugin, "id" | "name">;
  readonly name?: string | undefined;
  readonly restart: boolean;
}) {
  const { threadId, projectId, panels, plugin, restart } = input;
  const broker = yield* SidePanelBroker.SidePanelBroker;
  const plugins = yield* SidePanelPlugins.SidePanelPlugins;
  // Never passes `approve`: only the user's click trusts a command.
  yield* plugins.start({ projectId, plugin: plugin.id, restart }).pipe(
    Effect.catchIf(
      (error) => error.reason === "approval-required",
      () => Effect.void,
    ),
    Effect.mapError(pluginFailure),
  );
  const known = panels.find((panel) => isPluginSidePanel(panel) && panel.plugin === plugin.id);
  const panel: ThreadSidePanel = {
    id: known?.id ?? SidePanelId.make(plugin.id),
    name: input.name ?? known?.name ?? plugin.name,
    plugin: plugin.id,
  };
  if (known?.name !== panel.name) {
    yield* setPanel(threadId, panel.id, { name: panel.name, plugin: panel.plugin });
  }
  const shown = yield* broker.open(threadId, panel.id);
  return describe(panel, shown, yield* projectPlugins(projectId));
});

const MAX_FLAMINGO_TOOLS = 5;
/** Flamingo describes its tools at length. The best match always keeps its schema. */
const MAX_FLAMINGO_SCHEMA_BYTES = 20_000;

const describeFlamingoTools = (tools: ReadonlyArray<FlamingoTool>) => {
  let left = MAX_FLAMINGO_SCHEMA_BYTES;
  return tools.map(({ name, description, inputSchema }, index) => {
    left -= JSON.stringify(inputSchema).length + description.length;
    return index === 0 || left >= 0
      ? { name, description, inputSchema }
      : { name, description: description.slice(0, 200) };
  });
};

const parseJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

export const layer = McpToolAccess.toLayer(SidePanelToolkit, {
  side_panel_list: McpToolAccess.readsAsCaller(() =>
    Effect.gen(function* () {
      const { threadId, projectId, panels } = yield* callingThread;
      const broker = yield* SidePanelBroker.SidePanelBroker;
      const plugins = yield* projectPlugins(projectId);
      const added = new Set(
        panels.map((panel) => (isPluginSidePanel(panel) ? panel.plugin : null)),
      );
      return {
        panels: panels.map((panel) => describe(panel, broker.shown(threadId, panel.id), plugins)),
        available: plugins
          .filter(({ id }) => !added.has(id))
          .map(({ id, name, description }) => ({
            id,
            name,
            ...(description === undefined ? {} : { description }),
          })),
      };
    }),
  ),
  side_panel_open: McpToolAccess.actsAsCaller(({ panel: reference, name }) =>
    Effect.gen(function* () {
      const { threadId, projectId, panels } = yield* callingThread;
      const broker = yield* SidePanelBroker.SidePanelBroker;
      const random = yield* SecureRandom.SecureRandom;
      const known = findPanel(panels, reference);
      const url =
        known === undefined || isPluginSidePanel(known) ? flamingoPageUrl(reference) : known.url;
      if (url === null || (known !== undefined && isPluginSidePanel(known))) {
        const plugin = findPlugin(
          yield* projectPlugins(projectId),
          known !== undefined && isPluginSidePanel(known) ? known.plugin : reference,
        );
        if (plugin === undefined || projectId === null) {
          return yield* invalid(
            `"${reference}" is not in side_panel_list, and is not the URL of a Flamingo page.`,
          );
        }
        return yield* openPlugin({ threadId, projectId, panels, plugin, name, restart: false });
      }
      const panel: ThreadSidePanel = {
        ...known,
        id: known?.id ?? SidePanelId.make(yield* random.uuidV4()),
        name: name ?? known?.name ?? nameFromUrl(url),
        url,
      };
      // Setting a panel replaces it, which would drop a copy a fork is still waiting for.
      if (known === undefined || (known.name !== panel.name && !known.copyPending)) {
        yield* setPanel(threadId, panel.id, { name: panel.name, url });
      }
      return describe(panel, yield* broker.open(threadId, panel.id), []);
    }),
  ),
  side_panel_add: McpToolAccess.writesEnvironment(({ directory, ...config }) =>
    Effect.gen(function* () {
      const { threadId, projectId, worktreePath, panels } = yield* callingThread;
      if (projectId === null) {
        return yield* invalid("Local pages belong to a project, and this thread has none.");
      }
      const plugins = yield* SidePanelPlugins.SidePanelPlugins;
      yield* plugins
        .addFromAgent({ projectId, worktreePath, config: { ...config, cwd: directory } })
        .pipe(Effect.mapError(pluginFailure));
      return yield* openPlugin({
        threadId,
        projectId,
        panels,
        plugin: config,
        name: config.name,
        restart: true,
      });
    }),
  ),
  side_panel_call: McpToolAccess.actsAsCaller(({ panel: reference, tool, arguments: args }) =>
    Effect.gen(function* () {
      const { threadId, panel } = yield* requirePanel(reference);
      const broker = yield* SidePanelBroker.SidePanelBroker;
      const result = yield* broker
        .call({ threadId, panelId: panel.id, tool, arguments: args ?? {} })
        .pipe(
          Effect.mapError((error) =>
            error.reason === "failed"
              ? new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: error.message,
                })
              : invalid(error.message),
          ),
        );
      return { result: result ?? null };
    }),
  ),
  side_panel_remove: McpToolAccess.either(
    ({ uninstall }) => uninstall !== true,
    McpToolAccess.actsAsCaller(({ panel: reference }) =>
      Effect.gen(function* () {
        const { threadId, panel } = yield* requirePanel(reference);
        yield* setPanel(threadId, panel.id, null);
        return { id: panel.id, name: panel.name };
      }),
    ),
    McpToolAccess.writesEnvironment(({ panel: reference }) =>
      Effect.gen(function* () {
        const { threadId, projectId, panels } = yield* callingThread;
        const known = findPanel(panels, reference);
        const plugin = findPlugin(
          yield* projectPlugins(projectId),
          known !== undefined && isPluginSidePanel(known) ? known.plugin : reference,
        );
        if (plugin === undefined || projectId === null) {
          return yield* invalid(`This project has no local page "${reference}" to uninstall.`);
        }
        const plugins = yield* SidePanelPlugins.SidePanelPlugins;
        const { editedProjectFile } = yield* plugins
          .remove({ projectId, plugin: plugin.id })
          .pipe(Effect.mapError(pluginFailure));
        const shown = panels.find(
          (panel) => isPluginSidePanel(panel) && panel.plugin === plugin.id,
        );
        if (shown !== undefined) yield* setPanel(threadId, shown.id, null);
        return {
          id: plugin.id,
          name: plugin.name,
          ...(editedProjectFile === null ? {} : { editedFile: editedProjectFile }),
        };
      }),
    ),
  ),
  flamingo_search: McpToolAccess.readsAsCaller(({ query }) =>
    Effect.gen(function* () {
      const { threadId, panels } = yield* callingThread;
      const flamingo = yield* ThreadFlamingo.ThreadFlamingo;
      const found = matchTools(yield* flamingo.listTools(threadId, panels), searchTerms(query));
      return { tools: describeFlamingoTools(found.slice(0, MAX_FLAMINGO_TOOLS)) };
    }),
  ),
  flamingo_call: McpToolAccess.writes(
    ({ tool, arguments: args }) =>
      Effect.gen(function* () {
        const { threadId, panels } = yield* callingThread;
        const flamingo = yield* ThreadFlamingo.ThreadFlamingo;
        const text = flamingoText(yield* flamingo.callTool(threadId, panels, tool, args ?? {}));
        return { result: Option.getOrElse(parseJson(text), () => text) };
      }),
    { linkedCallers: { refused: "use Flamingo as this environment's owner" } },
  ),
});
