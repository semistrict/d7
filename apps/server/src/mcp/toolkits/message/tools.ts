import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import {
  HTML_RENDER_LAYOUT_GUIDE,
  HTML_RENDER_MAX_HEIGHT,
  HTML_RENDER_MAX_TITLE_LENGTH,
  HTML_RENDER_MIN_HEIGHT,
  HTML_RENDER_THEME_GUIDE,
} from "@t3tools/shared/htmlRender";
import {
  REPLY_TO_MESSAGE_TOOL_NAME,
  SEND_TO_USER_MAX_LENGTH,
  SEND_TO_USER_TOOL_NAME,
} from "@t3tools/shared/toolOutput";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as HtmlRender from "../../../htmlRender/HtmlRender.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { Html, HtmlPath, HtmlRenderResultSchema } from "../html/tools.ts";

// Claude 5.1+ returns text written before a tool call only as a short summary; tool input arrives intact.
// It affects only the caller's thread, so read-only sandboxes and plan mode may use it.
const SendToUserTool = Tool.make(SEND_TO_USER_TOOL_NAME, {
  description:
    "Show the user a Markdown message in this thread, exactly as written, before your turn ends. Use it for content the user must read in full mid-turn, such as a draft, a code block, or what a question you are about to ask refers to. Don't repeat it in your reply.",
  parameters: Schema.Struct({
    message: Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(SEND_TO_USER_MAX_LENGTH),
    ).annotate({ description: "Markdown, shown verbatim." }),
  }),
  success: Schema.Struct({
    sentMessage: Schema.String,
    message: Schema.String,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Send a message to the user")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients)
  // Claude Code defers MCP tools behind ToolSearch; Anthropic says to declare this from the first request.
  .annotate(Tool.Meta, { "anthropic/alwaysLoad": true });

const ReplyHtmlInput = Schema.Struct({
  path: Schema.optional(HtmlPath),
  html: Schema.optional(Html),
  title: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(HTML_RENDER_MAX_TITLE_LENGTH),
  ),
  height: Schema.Int.annotate({
    description: `Frame height in CSS pixels, ${HTML_RENDER_MIN_HEIGHT} to ${HTML_RENDER_MAX_HEIGHT}. Use the contentHeight from html_preview.`,
  }),
});

// Affects only the caller's thread, so read-only sandboxes and plan mode may use it.
// `html.path` still checks runtimeMode === "full-access" via resolveHtmlPageSource.
const ReplyToMessageTool = Tool.make(REPLY_TO_MESSAGE_TOOL_NAME, {
  description: `Reply directly to a user's message in this thread as an iMessage-style inline reply quoting their original question. Use this when the user steers a question or comment while you are working and you will continue working afterward, so your answer is visibly attached to their question instead of getting lost in tool output. Pass Markdown (\`message\`), a self-contained HTML page (\`html\`, preview with \`html_preview\` first; ${HTML_RENDER_LAYOUT_GUIDE} ${HTML_RENDER_THEME_GUIDE}), or both. Don't repeat the answer in your final reply, and don't use this for ordinary turn-ending answers or routine progress notes.`,
  parameters: Schema.Struct({
    messageId: Schema.optional(Schema.String).annotate({
      description:
        "ID of the user message to reply to (provided on steered user messages, or from t3_thread_read). Omit to reply to the latest steered user message in this turn, or the latest user message in this thread.",
    }),
    message: Schema.optional(
      Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(SEND_TO_USER_MAX_LENGTH)),
    ).annotate({ description: "Markdown reply body, shown verbatim." }),
    html: Schema.optional(ReplyHtmlInput).annotate({
      description:
        "Optional self-contained HTML page (chart, diagram, mockup) rendered inline inside the reply.",
    }),
  }),
  success: Schema.Struct({
    replyTo: Schema.Struct({
      messageId: Schema.String,
      text: Schema.String,
      author: Schema.optional(Schema.String),
    }),
    sentMessage: Schema.optional(Schema.String),
    htmlRender: Schema.optional(HtmlRenderResultSchema),
    message: Schema.String,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    HtmlRender.HtmlRender,
  ],
})
  .annotate(Tool.Title, "Reply to a user message")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients)
  .annotate(Tool.Meta, { "anthropic/alwaysLoad": true });

export const MessageToolkit = Toolkit.make(SendToUserTool, ReplyToMessageTool);
