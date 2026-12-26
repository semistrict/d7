import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { TerminalSessionStatus } from "@t3tools/contracts/terminal";
import { TerminalLayout, TerminalPlacement } from "@t3tools/contracts/terminalLayout";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import {
  DEFAULT_PROGRAM_QUIET_MS,
  ThreadTerminalOutput,
} from "../../../terminal/ThreadTerminals.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { MAX_WAIT_TIMEOUT_MS } from "../../threadAccess.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
];

const terminalId = TrimmedNonEmptyString.check(Schema.isMaxLength(128));

const waiting = {
  waitFor: Schema.optionalKey(
    Schema.Literals(["idle", "text", "exit"]).annotate({
      description:
        "idle: the shell is back at a prompt. text: `waitText` appears, including in the echo of a command you typed. exit: the shell ends. Any wait ends early once nothing more is coming, and `waited` says so. idle: at a prompt without what you waited for; read the output. quiet: a program still runs but printed nothing for `quietMs`; it is working or waiting for input. exited: the shell ended.",
    }),
  ),
  waitText: Schema.optionalKey(Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(500))),
  timeoutMs: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_WAIT_TIMEOUT_MS })).annotate({
      description: "Longest wait. Default 30000.",
    }),
  ),
  quietMs: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1_000, maximum: MAX_WAIT_TIMEOUT_MS })).annotate({
      description: `Silence from a running program that ends the wait. Default ${DEFAULT_PROGRAM_QUIET_MS}; raise it for silent work such as compiling.`,
    }),
  ),
  lines: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1_000 })).annotate({
      description: "Last lines to return. Default 100.",
    }),
  ),
};

// A null layout means no web or desktop window is connected to show terminals.
const layout = Schema.NullOr(TerminalLayout);

const common = {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
} as const;

const TerminalListTool = Tool.make("terminal_list", {
  ...common,
  description:
    "List the terminals the user sees in this thread, what runs in each, and how the T3 Code window arranges them (drawer tabs, splits, right panel). `layout` is null when no window is connected.",
  success: Schema.Struct({
    terminals: Schema.Array(
      Schema.Struct({
        terminalId: Schema.String,
        label: Schema.String,
        cwd: Schema.String,
        status: TerminalSessionStatus,
        exitCode: Schema.NullOr(Schema.Int),
        busy: Schema.Boolean,
      }),
    ),
    layout,
  }),
})
  .annotate(Tool.Title, "List terminals")
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients)
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const TerminalOpenTool = Tool.make("terminal_open", {
  ...common,
  description:
    "Open a new terminal the user can see and type in, in this thread's folder, optionally running `command`. Use it for work the user should watch or share, such as a dev server or an interactive program; use your own shell for everything else. Needs Auto or Full access. `commandSent` is false when the shell was still starting: read it, then use terminal_write.",
  parameters: Schema.Struct({
    command: Schema.optionalKey(
      Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(32_768)),
    ),
    placement: Schema.optionalKey(
      TerminalPlacement.annotate({
        description: "Default tab, a new tab in the drawer. panel is the right panel.",
      }),
    ),
    besideTerminalId: Schema.optionalKey(
      terminalId.annotate({ description: "Terminal to split. Default: the active one." }),
    ),
    ...waiting,
  }),
  success: Schema.Struct({
    ...ThreadTerminalOutput.fields,
    commandSent: Schema.optionalKey(Schema.Boolean),
    layout,
  }),
})
  .annotate(Tool.Title, "Open terminal")
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

const TerminalReadTool = Tool.make("terminal_read", {
  ...common,
  description:
    "Read a terminal in this thread as plain text, optionally after waiting. Pass the `cursor` of an earlier call as `since` for only what came after it. While a full-screen program such as vim runs, `output` is its whole screen. `cursorExpired` means the terminal was cleared, restarted or printed too much, so `output` is its latest lines instead.",
  parameters: Schema.Struct({ terminalId, since: Schema.optionalKey(Schema.String), ...waiting }),
  success: ThreadTerminalOutput,
})
  .annotate(Tool.Title, "Read terminal")
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients)
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const TerminalWriteTool = Tool.make("terminal_write", {
  ...common,
  description:
    "Type `text` and press `keys` in a terminal in this thread, then return the output that followed, optionally after waiting. Enter follows `text` unless you pass `keys` or `enter: false`. Read the terminal first: the user may be using it. Needs Auto or Full access.",
  parameters: Schema.Struct({
    terminalId,
    text: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(32_768))),
    keys: Schema.optionalKey(
      Schema.Array(Schema.String).check(Schema.isMaxLength(64)).annotate({
        description:
          "Pressed in order after `text`: enter, tab, shift+tab, escape, space, backspace, delete, up, down, left, right, home, end, pageup, pagedown, ctrl+<letter>, or one character such as q.",
      }),
    ),
    enter: Schema.optionalKey(Schema.Boolean),
    ...waiting,
  }),
  success: ThreadTerminalOutput,
})
  .annotate(Tool.Title, "Type in terminal")
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

const TerminalShowTool = Tool.make("terminal_show", {
  ...common,
  description:
    "Switch the user's view to a terminal in this thread, or open the terminal drawer when `terminalId` is omitted. `visible: false` hides the drawer; its terminals keep running. Returns the new layout, or null when no window is connected.",
  parameters: Schema.Struct({
    terminalId: Schema.optionalKey(terminalId),
    visible: Schema.optionalKey(Schema.Boolean),
  }),
  success: Schema.Struct({ layout }),
})
  .annotate(Tool.Title, "Show or hide terminals")
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const TerminalClearTool = Tool.make("terminal_clear", {
  ...common,
  description:
    "Erase a terminal's screen and scrollback in this thread. What runs in it continues. Needs Auto or Full access.",
  parameters: Schema.Struct({ terminalId }),
  success: Schema.Struct({ terminalId: Schema.String }),
})
  .annotate(Tool.Title, "Clear terminal")
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true);

const TerminalCloseTool = Tool.make("terminal_close", {
  ...common,
  description:
    "Close a terminal in this thread, stopping what runs in it and deleting its output. Close only terminals you opened, unless the user asks. Needs Auto or Full access.",
  parameters: Schema.Struct({ terminalId }),
  success: Schema.Struct({ terminalId: Schema.String }),
})
  .annotate(Tool.Title, "Close terminal")
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients)
  .annotate(Tool.Destructive, true);

export const TerminalToolkit = Toolkit.make(
  TerminalListTool,
  TerminalOpenTool,
  TerminalReadTool,
  TerminalWriteTool,
  TerminalShowTool,
  TerminalClearTool,
  TerminalCloseTool,
);
