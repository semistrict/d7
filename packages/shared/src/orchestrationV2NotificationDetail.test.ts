import { MessageId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  formatLegacyNotificationDetail,
  formatWorkstreamWakeDetail,
  hydrateLegacyNotificationDetail,
} from "./orchestrationV2NotificationDetail.ts";

describe("orchestrationV2NotificationDetail", () => {
  it("formats structured workstream wake changes with clickable thread links", () => {
    const detail = formatWorkstreamWakeDetail({
      workstreamId: "ws_123",
      changes: [
        { topic: "completed", eventType: "thread.status_changed", threadId: "t-worker-1", seq: 7 },
        { topic: "updated", summary: 'Task completed: "Ship L0"', seq: 8 },
      ],
      outstandingLaunches: 2,
    });
    expect(detail).toBe(
      [
        "Workstream `ws_123`",
        "- <t3-thread://v1/t-worker-1>: completed (thread status changed) (#7)",
        '- Task completed: "Ship L0" (#8)',
        "Outstanding launches: 2",
      ].join("\n"),
    );
  });

  it("parses legacy workstream wake messages and strips agent boilerplate from watch wakes", () => {
    const legacyWorkstream = [
      'D7 workstream update. Read d7_get_workstream (and d7_list_workstream_events for recent history) with workstreamId "ws_abc" for current tasks, notes, results, and blockers. Changes: [{"topic":"updated","eventType":"task.updated","seq":4,"summary":"Check updated: smoke"}].',
      "Outstanding launches here: 1. Check all results since your last update.",
      "Surface actionable blockers or failures promptly.",
    ].join("\n");
    expect(formatLegacyNotificationDetail(legacyWorkstream)).toBe(
      ["Workstream `ws_abc`", "- Check updated: smoke (#4)", "Outstanding launches: 1"].join("\n"),
    );

    const legacyWatch = [
      "Update on a watched thread:",
      "- [Runner](t3-thread://v1/t-1) (threadId: t-1, status: idle):",
      "  - Run completed (running -> completed), still waiting on background tasks.",
      "",
      "Active thread watches stay on; do not call t3_thread_watch again for them.",
    ].join("\n");
    expect(formatLegacyNotificationDetail(legacyWatch)).toBe(
      [
        "Update on a watched thread:",
        "- [Runner](t3-thread://v1/t-1) (threadId: t-1, status: idle):",
        "  - Run completed (running -> completed), still waiting on background tasks.",
      ].join("\n"),
    );
  });

  it("hydrates missing detail on legacy system/monitor notifications from message text", () => {
    const messageId = MessageId.make("d7:workstream-watch:ws_1:seq:9");
    const item: OrchestrationV2TurnItem = {
      id: TurnItemId.make(`turn-item:message:${messageId}`),
      threadId: ThreadId.make("t-main"),
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed",
      title: null,
      startedAt: null,
      completedAt: null,
      updatedAt: DateTime.makeUnsafe("2026-12-29T00:00:00Z"),
      type: "notification",
      source: { kind: "system" },
      outcome: "updated",
      summary: "Workstream update",
    };

    const hydrated = hydrateLegacyNotificationDetail(item, (id) =>
      id === messageId
        ? 'D7 workstream update. Read d7_get_workstream with workstreamId "ws_1" for current tasks. Changes: [{"topic":"updated","summary":"Note added"}].'
        : undefined,
    );
    expect(hydrated.type === "notification" ? hydrated.detail : undefined).toBe(
      "Workstream `ws_1`\n- Note added",
    );
  });
});
