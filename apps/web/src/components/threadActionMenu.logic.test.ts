import { describe, expect, it } from "vite-plus/test";

import type { ContextMenuItem } from "@t3tools/contracts/ipc";

import {
  buildSidebarThreadMenuItems,
  buildThreadActionMenuItems,
  type ThreadActionMenuState,
} from "./threadActionMenu.logic";

const baseState: ThreadActionMenuState = {
  canOperate: true,
  branch: null,
  isPinned: false,
  isSettled: false,
  autoSettleEnabled: true,
  isSnoozed: false,
  canSnoozeNow: true,
  isRegeneratingTitle: false,
  isRunning: false,
  hasCompletedRun: true,
  supports: {
    settlement: true,
    autoSettleOptOut: true,
    snooze: true,
    pinning: true,
    titleRegeneration: true,
  },
  snoozePresets: [
    { id: "hour", label: "In 1 hour", whenLabel: "3:00 PM", snoozedUntil: "2026-08-07T15:00:00Z" },
  ],
};

describe("buildThreadActionMenuItems", () => {
  it.each([false, true])(
    "disables both lifecycle directions without permission (reversed: %s)",
    (reversed) => {
      const items = buildThreadActionMenuItems({
        ...baseState,
        canOperate: false,
        isPinned: reversed,
        isSettled: reversed,
        isSnoozed: reversed,
      });
      const expected = reversed
        ? [
            "unpin",
            "unsettle",
            "unsnooze",
            "rename",
            "regenerate-title",
            "auto-settle",
            "archive",
            "delete",
          ]
        : [
            "pin",
            "settle",
            "snooze",
            "rename",
            "regenerate-title",
            "auto-settle",
            "archive",
            "delete",
          ];
      expect(items.filter((item) => item.disabled).map((item) => item.id)).toEqual(expected);
      expect(
        items.find((item) => item.id === "snooze")?.children?.every((child) => child.disabled) ??
          true,
      ).toBe(true);
    },
  );

  it("disables archive, moving and turning into a project while the thread is running", () => {
    const items = buildThreadActionMenuItems({
      ...baseState,
      isRunning: true,
      canTurnIntoProject: true,
      canContinueElsewhere: true,
    });
    expect(items.find((item) => item.id === "archive")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "turn-into-project")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "continue-elsewhere")?.disabled).toBe(true);
  });
});

describe("buildSidebarThreadMenuItems", () => {
  it("keeps guest sharing, copying and triage open to read-only clients", () => {
    const items = buildSidebarThreadMenuItems({
      ...baseState,
      canOperate: false,
      canTriage: true,
      grouped: false,
      branch: "main",
      canShareWithGuest: true,
      canContinueElsewhere: true,
      canMoveWorkspace: true,
      confirmsDelete: true,
    });
    const disabled = (list: ReadonlyArray<ContextMenuItem>): string[] =>
      list.flatMap((item) => [
        ...(item.disabled ? [item.id] : []),
        ...disabled(item.children ?? []),
      ]);
    expect(disabled(items)).toEqual([
      "pin",
      "rename",
      "regenerate-title",
      "organize",
      "group",
      "move-workspace",
      "continue-elsewhere",
      "archive",
      "delete",
    ]);
  });

  it("hides guest sharing and disables owner-only mutations (including triage) when isOwner is false", () => {
    const headerItems = buildThreadActionMenuItems({
      ...baseState,
      canOperate: true,
      canTriage: true,
      canShareWithGuest: true,
      isOwner: false,
    });
    expect(headerItems.some((item) => item.id === "share-guest")).toBe(false);
    expect(headerItems.filter((item) => item.disabled).map((item) => item.id)).toEqual([
      "pin",
      "settle",
      "snooze",
      "rename",
      "regenerate-title",
      "auto-settle",
      "archive",
      "delete",
    ]);

    const sidebarItems = buildSidebarThreadMenuItems({
      ...baseState,
      canOperate: true,
      canTriage: true,
      canShareWithGuest: true,
      isOwner: false,
      confirmsDelete: true,
    });
    expect(sidebarItems.some((item) => item.id === "share-guest")).toBe(false);
    expect(sidebarItems.filter((item) => item.disabled).map((item) => item.id)).toEqual([
      "pin",
      "snooze",
      "settle",
      "rename",
      "regenerate-title",
      "archive",
      "delete",
    ]);
  });

  it("keeps offline settle, snooze, and disconnect enabled when the remote host is offline", () => {
    const sidebarItems = buildSidebarThreadMenuItems({
      ...baseState,
      canOperate: false,
      canTriage: true,
      supports: {
        settlement: true,
        snooze: true,
        pinning: false,
        titleRegeneration: false,
      },
      confirmsDelete: true,
      disconnectEnvironmentLabel: "Ramon's MacBook Pro (a9a8)",
    });
    const enabledIds = sidebarItems.filter((item) => !item.disabled).map((item) => item.id);
    expect(enabledIds).toContain("settle");
    expect(enabledIds).toContain("snooze");
    expect(enabledIds).toContain("disconnect-environment");
    expect(sidebarItems.find((item) => item.id === "disconnect-environment")?.label).toBe(
      "Disconnect Ramon's MacBook Pro (a9a8)",
    );
    expect(sidebarItems.find((item) => item.id === "archive")?.disabled).toBe(true);
    expect(sidebarItems.find((item) => item.id === "delete")?.disabled).toBe(true);
  });

  it("keeps continue-elsewhere enabled for offline threads even when canOperate is false and isRunning is true", () => {
    const sidebarItems = buildSidebarThreadMenuItems({
      ...baseState,
      canOperate: false,
      canTriage: true,
      isRunning: true,
      canContinueElsewhere: true,
      canContinueElsewhereOffline: true,
      confirmsDelete: true,
    });
    const handoffItem = sidebarItems.find((item) => item.id === "continue-elsewhere");
    expect(handoffItem?.disabled).toBe(false);

    const headerItems = buildThreadActionMenuItems({
      ...baseState,
      canOperate: false,
      canTriage: true,
      isRunning: true,
      canContinueElsewhere: true,
      canContinueElsewhereOffline: true,
    });
    expect(headerItems.find((item) => item.id === "continue-elsewhere")?.disabled).toBe(false);
  });
});
