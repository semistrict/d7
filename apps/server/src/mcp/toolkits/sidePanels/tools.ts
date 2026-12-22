import {
  OrchestratorMcpFailure,
  SidePanelId,
  SidePanelName,
  SidePanelStatus,
  SidePanelTool,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadFlamingo from "../../../sidePanels/ThreadFlamingo.ts";
import * as SidePanelBroker from "../../../sidePanels/SidePanelBroker.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  SidePanelBroker.SidePanelBroker,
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
  url: Schema.String,
  status: Schema.Union([SidePanelStatus, Schema.Literal("closed")]),
  /** What to do while the page cannot be used. */
  hint: Schema.optionalKey(Schema.String),
  tools: Schema.Array(SidePanelTool),
});

const SidePanelListTool = Tool.make("side_panel_list", {
  ...common,
  description: "List this thread's side panels, with the tools each open page registered.",
  success: Schema.Struct({ panels: Schema.Array(SidePanel) }),
})
  .annotate(Tool.Title, "List side panels")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const SidePanelOpenTool = Tool.make("side_panel_open", {
  ...common,
  description:
    "Show a Flamingo page beside this thread's chat. Pass the page's URL to add it, or an existing panel's id or name to show it again. Build the page first with the Flamingo tools that flamingo_search finds: it runs entirely in the browser and keeps its state in its own database, which you read and write with flamingo_call. The open page reloads when you change its files. For actions only the page can do, have it call `document.modelContext.registerTool({ name, description, inputSchema, execute })`, then use side_panel_call. Teammates who can see this thread see the panel, signed in as themselves. The page's Security Rules decide who may change its data, and by default only its owner can. A fork of this thread gets its own copy of the page and its data.",
  parameters: Schema.Struct({
    panel: TrimmedNonEmptyString.annotate({
      description: "A Flamingo page URL, or a panel's id or name.",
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
    "Remove a side panel from this thread, whoever added it. The Flamingo page and its data stay.",
  parameters: Schema.Struct({ panel }),
  success: Schema.Struct({ id: SidePanelId, name: Schema.String }),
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
  SidePanelCallTool,
  SidePanelRemoveTool,
  FlamingoSearchTool,
  FlamingoCallTool,
);
