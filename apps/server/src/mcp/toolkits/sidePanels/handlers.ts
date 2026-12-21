import { OrchestratorMcpFailure, type ProjectId, type SidePanelError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as SidePanelBroker from "../../../sidePanels/SidePanelBroker.ts";
import * as SidePanelManager from "../../../sidePanels/SidePanelManager.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { SidePanelToolkit } from "./tools.ts";

const toFailure = (error: SidePanelError) =>
  new OrchestratorMcpFailure({
    code:
      error.reason === "not-found" ||
      error.reason === "tool-not-found" ||
      error.reason === "invalid-config"
        ? "invalid_request"
        : error.reason === "approval-required" || error.reason === "client-unavailable"
          ? "capability_denied"
          : "orchestration_error",
    message: error.message,
  });

const resolveCallerProjectId = Effect.fnUntraced(function* (
  threadId: McpInvocationContext.McpThreadCaller["threadId"],
) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const shell = yield* threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));
  const projectId: ProjectId | undefined = shell?.projectId ?? undefined;
  return projectId;
});

export const layer = McpToolAccess.toLayer(SidePanelToolkit, {
  side_panel_list: McpToolAccess.readsAsCaller(() =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const { thread } = yield* McpInvocationContext.requireThreadScope(scope, "side_panel_list");
      const projectId = yield* resolveCallerProjectId(thread.threadId);
      const manager = yield* SidePanelManager.SidePanelManager;
      const broker = yield* SidePanelBroker.SidePanelBroker;

      const [snapshots, liveTools] = yield* Effect.all([
        manager.list({ projectId }).pipe(Effect.mapError(toFailure)),
        broker.getThreadTools({ threadId: thread.threadId }),
      ]);
      const toolsByKey = new Map(liveTools.map((entry) => [entry.pluginKey, entry]));
      return {
        panels: snapshots.map((panel) => {
          const live = toolsByKey.get(panel.pluginKey);
          return {
            pluginKey: panel.pluginKey,
            id: panel.id,
            name: panel.name,
            ...(panel.description === undefined ? {} : { description: panel.description }),
            source: panel.source,
            status: panel.status,
            requiresApproval: panel.requiresApproval,
            openInThread: live !== undefined,
            toolCount: live?.tools.length ?? 0,
          };
        }),
      };
    }),
  ),

  side_panel_open: McpToolAccess.actsAsCaller(({ panel }) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const { thread } = yield* McpInvocationContext.requireThreadScope(scope, "side_panel_open");
      const projectId = yield* resolveCallerProjectId(thread.threadId);
      const manager = yield* SidePanelManager.SidePanelManager;
      const broker = yield* SidePanelBroker.SidePanelBroker;

      const resolved = yield* manager
        .resolvePlugin({ panel, projectId })
        .pipe(Effect.mapError(toFailure));
      if (Option.isNone(resolved)) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `No side panel matching "${panel}" was found. Call side_panel_list to see available panels.`,
        });
      }
      const plugin = resolved.value;

      // Never pass approveRepoPlugin: true from an agent MCP tool; repo plugins require a human click.
      const startResult = yield* manager
        .start({
          pluginKey: plugin.pluginKey,
          projectId,
          approveRepoPlugin: false,
        })
        .pipe(Effect.result);

      if (Result.isFailure(startResult)) {
        if (startResult.failure.reason === "approval-required") {
          const openedInClient = yield* broker.openPanelOnClient({
            threadId: thread.threadId,
            pluginKey: plugin.pluginKey,
            title: plugin.config.name,
          });
          return {
            pluginKey: plugin.pluginKey,
            id: plugin.config.id,
            name: plugin.config.name,
            status: "approval_required" as const,
            openedInClient,
            tools: [],
            message: openedInClient
              ? `Opened the "${plugin.config.name}" side panel tab. Because it comes from t3.json, ask the user to click Launch to trust and start it before calling side_panel_tools.`
              : `Repo side panel "${plugin.config.name}" requires the user to open it in T3 Code and click Launch before it can start.`,
          };
        }
        return yield* toFailure(startResult.failure);
      }

      const openedInClient = yield* broker.openPanelOnClient({
        threadId: thread.threadId,
        pluginKey: plugin.pluginKey,
        title: plugin.config.name,
      });
      const live = yield* broker.getThreadTools({
        threadId: thread.threadId,
        pluginKey: plugin.pluginKey,
      });
      const tools = live[0]?.tools ?? [];
      return {
        pluginKey: plugin.pluginKey,
        id: plugin.config.id,
        name: plugin.config.name,
        status:
          startResult.success.status === "running" ? ("running" as const) : ("starting" as const),
        openedInClient,
        tools,
        message: openedInClient
          ? `Side panel "${plugin.config.name}" is running and open. Call side_panel_tools to inspect its WebMCP tools.`
          : `Side panel "${plugin.config.name}" is running on the server, but no client is currently attached to mount its iframe.`,
      };
    }),
  ),

  side_panel_tools: McpToolAccess.readsAsCaller(({ panel }) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const { thread } = yield* McpInvocationContext.requireThreadScope(scope, "side_panel_tools");
      const projectId = yield* resolveCallerProjectId(thread.threadId);
      const manager = yield* SidePanelManager.SidePanelManager;
      const broker = yield* SidePanelBroker.SidePanelBroker;

      const allSnapshots = yield* manager.list({ projectId }).pipe(Effect.mapError(toFailure));
      const snapshotByKey = new Map(allSnapshots.map((entry) => [entry.pluginKey, entry]));

      let filterKey: (typeof allSnapshots)[number]["pluginKey"] | undefined;
      if (panel !== undefined) {
        const resolved = yield* manager
          .resolvePlugin({ panel, projectId })
          .pipe(Effect.mapError(toFailure));
        if (Option.isNone(resolved)) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `No side panel matching "${panel}" was found.`,
          });
        }
        filterKey = resolved.value.pluginKey;
      }

      const live = yield* broker.getThreadTools({
        threadId: thread.threadId,
        ...(filterKey === undefined ? {} : { pluginKey: filterKey }),
      });

      return {
        panels: live.map((entry) => {
          const snapshot = snapshotByKey.get(entry.pluginKey);
          return {
            pluginKey: entry.pluginKey,
            id: snapshot?.id ?? entry.pluginKey,
            name: snapshot?.name ?? entry.pluginKey,
            tools: entry.tools,
          };
        }),
      };
    }),
  ),

  side_panel_call: McpToolAccess.actsAsCaller(({ panel, tool, arguments: args }) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const { thread } = yield* McpInvocationContext.requireThreadScope(scope, "side_panel_call");
      const projectId = yield* resolveCallerProjectId(thread.threadId);
      const manager = yield* SidePanelManager.SidePanelManager;
      const broker = yield* SidePanelBroker.SidePanelBroker;

      const resolved = yield* manager
        .resolvePlugin({ panel, projectId })
        .pipe(Effect.mapError(toFailure));
      if (Option.isNone(resolved)) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `No side panel matching "${panel}" was found.`,
        });
      }

      const result = yield* broker
        .callTool({
          threadId: thread.threadId,
          pluginKey: resolved.value.pluginKey,
          tool,
          arguments: args ?? {},
        })
        .pipe(Effect.mapError(toFailure));

      return {
        pluginKey: resolved.value.pluginKey,
        tool,
        result,
      };
    }),
  ),
});
