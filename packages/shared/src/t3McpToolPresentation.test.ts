import { describe, expect, it } from "vite-plus/test";

import {
  T3_MCP_TOOL_NAMES,
  isT3McpServerName,
  resolveT3McpSummaryAction,
  resolveT3McpToolDefinition,
  resolveT3McpToolPresentation,
} from "./t3McpToolPresentation.ts";

describe("resolveT3McpToolPresentation", () => {
  it("recognizes every T3 tool across provider prefixes and completion suffixes", () => {
    for (const tool of T3_MCP_TOOL_NAMES) {
      const presentation = resolveT3McpToolPresentation(tool);
      for (const prefix of [
        "mcp__t3-code__",
        "mcp__t3_code__",
        "mcp__t3code__",
        "mcp__t3-code_0699cb74__",
        "T3-code.",
        "t3code.",
        "t3-code_0699cb74.",
        "t3-code-direct.",
        "mcp__t3_code_direct__",
        "t3_code/",
        "t3code:",
        "mcp_t3-code_",
        "mcp_t3-code_0699cb74_",
        "Run mcp_t3-code_0699cb74_",
        "T3 Code ",
        "t3-code · ",
      ]) {
        expect(resolveT3McpToolPresentation(`${prefix}${tool} completed`), tool).toEqual(
          presentation,
        );
      }
      expect(resolveT3McpToolPresentation(`mcp__another-server__${tool}`), tool).toBeNull();
      expect(resolveT3McpToolPresentation(`Run mcp_other_0699cb74_${tool}`), tool).toBeNull();
    }
    expect(resolveT3McpToolPresentation("Run mcp_t3-code_0699cb74_tool_search?")).toEqual(
      resolveT3McpToolPresentation("tool_search"),
    );
    expect(resolveT3McpToolPresentation("Run mcp_t3-code_0699cb74_not_a_tool")).toBeNull();
    expect(resolveT3McpToolPresentation("t3-code-direct_0699cb74.delegate_task")).toBeNull();
    expect(isT3McpServerName("t3-code_0699cb74")).toBe(true);
    expect(isT3McpServerName("t3-code_nothex00")).toBe(false);
  });
});

describe("resolveT3McpSummaryAction", () => {
  it("summarizes an action tool by the action each call ran", () => {
    expect(resolveT3McpSummaryAction("mcp__t3-code__t3_queue", { action: "list" })).toBe(
      "queue-list",
    );
    expect(resolveT3McpSummaryAction("t3_queue", { action: "edit" })).toBe("queue-edit");
    expect(resolveT3McpSummaryAction("t3_thread_transfer", { action: "status" })).toBe(
      "thread-transfers",
    );
    expect(resolveT3McpSummaryAction("t3_thread_configure", {})).toBe("thread-configuration");
    const ran = (code: string) => resolveT3McpToolDefinition("d7_transact", { code })?.displayName;
    expect(ran("async (d7) => d7.workstreams.list()")).toBe("List workstreams");
    expect(ran('async (d7) => d7.workstreams.get("ws_1").threads()')).toBe(
      ran('async (d7) => d7.workstreams.get("ws_1")'),
    );
    expect(
      ran(`async (d7) => {
        const items = await d7.workstreams.get("ws_1").items();
        for (const item of items.filter((i) => i.status === "review")) await item.complete();
      }`),
    ).toBe("Update a workstream task");
    for (const code of [
      'async (d7) => { const w = await d7.workstreams.get("ws_1"); await w.addItem({}); await w.linkThreads(); }',
      'async (d7) => d7.tasks.get("wsi_1").update({ title: "T" })',
    ]) {
      expect(ran(code), code).toBe("Use Dockyard 7");
    }
    expect(
      resolveT3McpSummaryAction("t3_thread_configure", {
        toolName: "t3_thread_configure",
        args: { modelSelection: { provider: "codex", model: "gpt-5" } },
      }),
    ).toBe("thread-configure");
    expect(resolveT3McpSummaryAction("schedule_task", { scheduledTaskId: "task-1" })).toBe(
      "schedule-update",
    );
    expect(resolveT3McpSummaryAction("delegate_task", { task: "x" })).toBe("delegate");
  });
});
