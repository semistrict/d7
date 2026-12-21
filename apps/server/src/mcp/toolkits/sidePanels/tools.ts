import {
  OrchestratorMcpFailure,
  SidePanelPluginKey,
  SidePanelPluginSource,
  SidePanelRuntimeStatus,
  SidePanelWebMcpTool,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as SidePanelBroker from "../../../sidePanels/SidePanelBroker.ts";
import * as SidePanelManager from "../../../sidePanels/SidePanelManager.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  SidePanelManager.SidePanelManager,
  SidePanelBroker.SidePanelBroker,
];

const SidePanelListItem = Schema.Struct({
  pluginKey: SidePanelPluginKey,
  id: Schema.String,
  name: Schema.String,
  description: Schema.optionalKey(Schema.String),
  source: SidePanelPluginSource,
  status: SidePanelRuntimeStatus,
  requiresApproval: Schema.Boolean,
  openInThread: Schema.Boolean,
  toolCount: Schema.Int,
});

const SidePanelListTool = Tool.make("side_panel_list", {
  description:
    "List pluggable side panels available in this thread (from t3.json and server settings), including process status, whether a repo plugin still needs user approval, and how many WebMCP tools are currently registered.",
  success: Schema.Struct({
    panels: Schema.Array(SidePanelListItem),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "List side panels")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const SidePanelOpenTool = Tool.make("side_panel_open", {
  description:
    "Open a pluggable side panel in this thread. Pass `panel` (its id, pluginKey, or name). Settings plugins start automatically; unapproved repo (t3.json) plugins open the tab and wait for the user to click Launch.",
  parameters: Schema.Struct({
    panel: TrimmedNonEmptyString.annotate({
      description: "Plugin id, pluginKey, or display name from side_panel_list.",
    }),
  }),
  success: Schema.Struct({
    pluginKey: SidePanelPluginKey,
    id: Schema.String,
    name: Schema.String,
    status: Schema.Literals(["running", "approval_required", "starting"]),
    openedInClient: Schema.Boolean,
    tools: Schema.Array(SidePanelWebMcpTool),
    message: Schema.String,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Open side panel")
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const SidePanelToolsTool = Tool.make("side_panel_tools", {
  description:
    "List live WebMCP tools registered by open side panel(s) in this thread (name, description, inputSchema, annotations). Omit `panel` to inspect all open panels in this thread.",
  parameters: Schema.Struct({
    panel: Schema.optionalKey(
      TrimmedNonEmptyString.annotate({
        description: "Optional plugin id, pluginKey, or name to filter by.",
      }),
    ),
  }),
  success: Schema.Struct({
    panels: Schema.Array(
      Schema.Struct({
        pluginKey: SidePanelPluginKey,
        id: Schema.String,
        name: Schema.String,
        tools: Schema.Array(SidePanelWebMcpTool),
      }),
    ),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "List side panel WebMCP tools")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const SidePanelCallTool = Tool.make("side_panel_call", {
  description:
    "Invoke a WebMCP tool registered by an open side panel in this thread. Call side_panel_tools first to discover tool names and inputSchema.",
  parameters: Schema.Struct({
    panel: TrimmedNonEmptyString.annotate({
      description: "Plugin id, pluginKey, or name.",
    }),
    tool: TrimmedNonEmptyString.annotate({
      description: "Exact WebMCP tool name from side_panel_tools.",
    }),
    arguments: Schema.optionalKey(
      Schema.Record(Schema.String, Schema.Unknown).annotate({
        description: "JSON arguments matching the tool's inputSchema.",
      }),
    ),
  }),
  success: Schema.Struct({
    pluginKey: SidePanelPluginKey,
    tool: Schema.String,
    result: Schema.Unknown,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Call side panel WebMCP tool")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const SidePanelToolkit = Toolkit.make(
  SidePanelListTool,
  SidePanelOpenTool,
  SidePanelToolsTool,
  SidePanelCallTool,
);
