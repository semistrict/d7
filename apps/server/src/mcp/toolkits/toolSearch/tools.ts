import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolExposure from "../../McpToolExposure.ts";

const ToolSearchTool = Tool.make(McpToolExposure.TOOL_SEARCH, {
  description:
    "Find T3 Code tools you do not have yet. If tool_call is available, pass it the returned tool's name and your arguments. Otherwise search loads the tools so you can call them by name. Search by name or purpose: threads (t3_thread_*), d7_select (watch/monitor PRs, threads, commands, workstreams, Hotbed, timers, MCP events), projects (t3_project_*), worktrees, workstreams & team tasks (d7_create_workstream, d7_list_workstreams, d7_add_workstream_item, d7_move_workstream_items, d7_reorder_workstream_tasks, d7_suggest_task, d7_suggest_close_workstream, d7_schedule_rollout, d7_list_tasks), code reviews (d7_review_request, d7_review_list, d7_review_show, d7_review_start, d7_review_findings, d7_review_finish, d7_review_triage), side_panel_* and flamingo_* (build and show Flamingo or local pages beside this thread), terminal_* (this thread's terminals), preview_* browser, device_*, html_preview/html_render, schedule_task, pull requests and guides, attachments, ask_user_question, record_question_assumption, keep_question_open, request_secret, environment links. Exact names work too.",
  parameters: Schema.Struct({ query: Schema.String.check(Schema.isMaxLength(500)) }),
  success: Schema.Struct({
    tools: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        description: Schema.String,
        inputSchema: Schema.optional(Schema.Unknown),
      }),
    ),
    notice: Schema.optional(Schema.String),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [McpInvocationContext.McpInvocationContext, McpToolExposure.McpToolExposure],
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const ToolSearchToolkit = Toolkit.make(ToolSearchTool);
