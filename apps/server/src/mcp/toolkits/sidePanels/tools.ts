import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import {
  SidePanelId,
  SidePanelName,
  SidePanelPluginConfig,
  SidePanelPluginId,
  SidePanelStatus,
  SidePanelTool,
} from "@t3tools/contracts/sidePanel";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadFlamingo from "../../../sidePanels/ThreadFlamingo.ts";
import * as SidePanelBroker from "../../../sidePanels/SidePanelBroker.ts";
import * as SidePanelPlugins from "../../../sidePanels/SidePanelPlugins.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  SidePanelBroker.SidePanelBroker,
  SidePanelPlugins.SidePanelPlugins,
  SecureRandom.SecureRandom,
  ThreadFlamingo.ThreadFlamingo,
];

const common = {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
} as const;

const panel = TrimmedNonEmptyString.annotate({
  description: "Its id, name or url from side_panel_list.",
});

const SidePanel = Schema.Struct({
  id: SidePanelId,
  name: Schema.String,
  /** The Flamingo page it shows. A local page has none. */
  url: Schema.optionalKey(Schema.String),
  status: Schema.Union([SidePanelStatus, Schema.Literal("closed")]),
  /** What to do while the page cannot be used. */
  hint: Schema.optionalKey(Schema.String),
  error: Schema.optionalKey(Schema.String),
  recentLogs: Schema.optionalKey(Schema.Array(Schema.String)),
  tools: Schema.Array(SidePanelTool),
});

const InstalledPage = Schema.Struct({
  id: SidePanelPluginId,
  name: Schema.String,
  description: Schema.optionalKey(Schema.String),
});

const SidePanelListTool = Tool.make("side_panel_list", {
  ...common,
  description:
    "List this thread's side panels, with the tools each open page registered, and `available`: local pages installed for this project that side_panel_open can add.",
  success: Schema.Struct({
    panels: Schema.Array(SidePanel),
    available: Schema.Array(InstalledPage),
  }),
})
  .annotate(Tool.Title, "List side panels")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const SidePanelOpenTool = Tool.make("side_panel_open", {
  ...common,
  description:
    "Show a page beside this thread's chat: a Flamingo page by its URL, or a panel or `available` local page of side_panel_list by its id or name. For a page that needs this machine's files, commands or a server of its own, use side_panel_add. Otherwise make a Flamingo page. Build the page first with the Flamingo tools that flamingo_search finds: it runs entirely in the browser and keeps its state in its own database, which you read and write with flamingo_call. The open page reloads when you change its files. For actions only the page can do, have it call `document.modelContext.registerTool({ name, description, inputSchema, execute })`, then use side_panel_call. Teammates who can see this thread see the panel, signed in as themselves. The page's Security Rules decide who may change its data, and by default only its owner can. A fork of this thread gets its own copy of the page and its data.",
  parameters: Schema.Struct({
    panel: TrimmedNonEmptyString.annotate({
      description: "A Flamingo page URL, or an id or name from side_panel_list.",
    }),
    name: Schema.optionalKey(
      SidePanelName.annotate({ description: "Tab title. Pass one when adding a page." }),
    ),
  }),
  success: SidePanel,
})
  .annotate(Tool.Title, "Open side panel")
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const SidePanelAddTool = Tool.make("side_panel_add", {
  ...common,
  description:
    "Install a local page you built for this thread's project, and show it beside the chat. `command` serves it from this machine, so it can read files and run commands here, which a Flamingo page cannot. Give it its own folder in this thread's checkout. Serve it with a Vite dev server, so later edits hot reload with no further call, and keep UI components out of the entry file, or each edit resets what the user typed. Keep data in the folder T3_SIDE_PANEL_STORAGE_DIR names, for example in SQLite. The page reaches only its own server: bundle scripts and fonts. It registers tools with `document.modelContext.registerTool({ name, description, inputSchema, execute })` and takes the app's colors from CSS variables such as `var(--background)`. The user clicks Trust & launch once, and again if the command, folder or port changes. The same `id` updates the page and restarts its server. Teammates can look at it but not use it.",
  parameters: Schema.Struct({
    id: SidePanelPluginConfig.fields.id,
    name: SidePanelPluginConfig.fields.name,
    description: SidePanelPluginConfig.fields.description,
    directory: TrimmedNonEmptyString.annotate({
      description: "The page's folder in this thread's checkout.",
    }),
    command: TrimmedNonEmptyString.check(Schema.isMaxLength(4096)).annotate({
      description:
        "Only what starts the server, such as `npx vite --host 127.0.0.1 --port $PORT`. It already runs in `directory`, on every launch: no `cd`, and run `npm install` yourself before this call.",
    }),
    port: SidePanelPluginConfig.fields.port,
  }),
  success: SidePanel,
})
  .annotate(Tool.Title, "Add side panel")
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const SidePanelCallTool = Tool.make("side_panel_call", {
  ...common,
  description:
    "Call a tool that an open side panel's page registered. side_panel_list gives the names and input schemas.",
  parameters: Schema.Struct({
    panel,
    tool: TrimmedNonEmptyString,
    arguments: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  }),
  success: Schema.Struct({ result: Schema.Unknown }),
})
  .annotate(Tool.Title, "Call side panel tool")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const SidePanelRemoveTool = Tool.make("side_panel_remove", {
  ...common,
  description:
    "Remove a side panel from this thread, whoever added it. Its page, files and data stay. `uninstall` instead stops a local page and removes it from the project, for every thread. One from t3.json is deleted from that file in the project's main folder, and one from the global settings goes from every project.",
  parameters: Schema.Struct({
    panel,
    uninstall: Schema.optionalKey(Schema.Boolean),
  }),
  success: Schema.Struct({
    id: Schema.String,
    name: Schema.String,
    /** The file it was deleted from, which the user has yet to commit. */
    editedFile: Schema.optionalKey(Schema.String),
  }),
})
  .annotate(Tool.Title, "Remove side panel")
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const FlamingoSearchTool = Tool.make("flamingo_search", {
  ...common,
  description:
    "Find the Flamingo tools that build and change side panel pages and their data, by name or purpose, with their input schemas. You already act as the user: no login or API key. To build a page: database_manage makes a database, pages_manage publishes HTML in it, side_panel_open shows the page's url. assets_write edits part of a page, records_mutate and records_query work on its data, rules_manage says who may change it, and docs_get explains pages, data and rules. Use these, not the `flamingo` CLI, which signs in to a separate account.",
  parameters: Schema.Struct({ query: TrimmedNonEmptyString.check(Schema.isMaxLength(500)) }),
  success: Schema.Struct({
    tools: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        description: Schema.String,
        inputSchema: Schema.optionalKey(Schema.Unknown),
      }),
    ),
  }),
})
  .annotate(Tool.Title, "Find Flamingo tools")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutDockyardThread);

const FlamingoCallTool = Tool.make("flamingo_call", {
  ...common,
  description: "Call a Flamingo tool that flamingo_search found.",
  parameters: Schema.Struct({
    tool: TrimmedNonEmptyString,
    arguments: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  }),
  success: Schema.Struct({ result: Schema.Unknown }),
})
  .annotate(Tool.Title, "Call Flamingo tool")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutDockyardThread);

export const SidePanelToolkit = Toolkit.make(
  SidePanelListTool,
  SidePanelOpenTool,
  SidePanelAddTool,
  SidePanelCallTool,
  SidePanelRemoveTool,
  FlamingoSearchTool,
  FlamingoCallTool,
);
