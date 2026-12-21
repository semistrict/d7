import {
  OrchestratorMcpFailure,
  SidePanelPluginConfig,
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
  error: Schema.optionalKey(Schema.String),
  recentLogs: Schema.optionalKey(Schema.Array(Schema.String)),
});

const SidePanelOpened = Schema.Struct({
  pluginKey: SidePanelPluginKey,
  id: Schema.String,
  name: Schema.String,
  status: Schema.Literals(["running", "approval_required", "starting"]),
  openedInClient: Schema.Boolean,
  tools: Schema.Array(SidePanelWebMcpTool),
  message: Schema.String,
});

const SidePanelListTool = Tool.make("side_panel_list", {
  description:
    "List pluggable side panels available in this thread (from t3.json, server settings and agents), including process status, whether a panel still needs user approval, how many WebMCP tools are registered, and the error and recent output of one that failed.",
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
    "Open a pluggable side panel in this thread. Pass `panel` (its id, pluginKey, or name). Panels the user set up start automatically; an unapproved one from t3.json or an agent opens the tab and waits for the user to click Trust & launch.",
  parameters: Schema.Struct({
    panel: TrimmedNonEmptyString.annotate({
      description: "Plugin id, pluginKey, or display name from side_panel_list.",
    }),
  }),
  success: SidePanelOpened,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Open side panel")
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const SidePanelAddTool = Tool.make("side_panel_add", {
  description:
    "Install a side panel you built in this thread for its project, and open it. A panel is a web page served by `command`, shown beside the chat. Give it its own folder in this thread's checkout. Serve it with a Vite dev server, so later edits to its files hot reload with no further call. Keep UI components out of the entry file, or each edit resets what the user typed. The page gives you tools with `document.modelContext.registerTool({ name, description, inputSchema, execute })`, takes the app's colors from CSS variables such as `var(--background)`, and reaches only its own server: bundle scripts and fonts, and read files or run commands in that server. The user clicks Trust & launch once, and again if the command, folder or port changes. The same `id` updates the panel.",
  parameters: Schema.Struct({
    id: SidePanelPluginConfig.fields.id,
    name: SidePanelPluginConfig.fields.name,
    description: SidePanelPluginConfig.fields.description,
    directory: TrimmedNonEmptyString.annotate({
      description: "The panel's folder in this thread's checkout.",
    }),
    command: TrimmedNonEmptyString.check(Schema.isMaxLength(4096)).annotate({
      description:
        "Only what starts the server, such as `npx vite --host 127.0.0.1 --port $PORT`. It already runs in `directory`, on every launch: no `cd`, and run `npm install` yourself before this call.",
    }),
    port: SidePanelPluginConfig.fields.port,
  }),
  success: SidePanelOpened,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Add side panel")
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const SidePanelRemoveTool = Tool.make("side_panel_remove", {
  description:
    "Remove a side panel and stop it, whoever added it. One from server settings goes from every project; one from t3.json is deleted from that file in the project's main folder. The panel's own files stay.",
  parameters: Schema.Struct({
    panel: TrimmedNonEmptyString.annotate({
      description: "Plugin id, pluginKey, or name from side_panel_list.",
    }),
  }),
  success: Schema.Struct({ pluginKey: SidePanelPluginKey, message: Schema.String }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Remove side panel")
  .annotate(Tool.Destructive, true)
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
  SidePanelAddTool,
  SidePanelRemoveTool,
  SidePanelToolsTool,
  SidePanelCallTool,
);
