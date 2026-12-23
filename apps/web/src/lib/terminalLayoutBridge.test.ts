import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { TerminalPlacement } from "@t3tools/contracts/terminalLayout";
import { beforeEach, expect, it } from "vite-plus/test";

import { useRightPanelStore } from "../rightPanelStore";
import { useTerminalUiStateStore } from "../terminalUiStateStore";
import { applyTerminalLayoutAction } from "./terminalLayoutBridge";

const ref = scopeThreadRef(EnvironmentId.make("local"), ThreadId.make("agent-terminals"));

beforeEach(() => {
  useTerminalUiStateStore.setState({
    terminalUiStateByThreadKey: {},
    suppressedTerminalIdsByThreadKey: {},
  });
  useRightPanelStore.setState({ byThreadKey: {}, userActionRevisionByThreadKey: {} });
});

const place = (terminalId: string, placement: TerminalPlacement, besideTerminalId?: string) =>
  applyTerminalLayoutAction(ref, {
    _tag: "place",
    terminalId,
    placement,
    ...(besideTerminalId === undefined ? {} : { besideTerminalId }),
  });

const ids = (groups: ReadonlyArray<{ readonly terminalIds: ReadonlyArray<string> }>) =>
  groups.map((group) => group.terminalIds);

it("splits beside the named terminal until its tab is full, then opens a tab", () => {
  place("a", "tab");
  place("other", "tab");
  place("b", "split-down", "a");
  place("c", "split-down", "a");
  const full = place("d", "split-down", "a");
  expect(ids(full.drawer)).toEqual([["a", "d", "c", "b"], ["other"]]);
  expect(full.drawer[0]?.split).toBe("down");

  const layout = place("e", "split-down", "a");
  expect(ids(layout.drawer)).toEqual([["a", "d", "c", "b"], ["other"], ["e"]]);
  expect(layout.activeTerminalId).toBe("e");
});

it("moves a terminal the drawer already listed into the panel and splits it there", () => {
  useTerminalUiStateStore.getState().ensureTerminal(ref, "a", { open: false });
  place("a", "panel");
  const layout = place("b", "split-right", "a");

  expect(layout.drawer).toEqual([]);
  expect(layout.panel).toEqual([
    { terminalIds: ["a", "b"], activeTerminalId: "b", split: "right" },
  ]);
  // A user action would close popovers and count as the user choosing this panel.
  expect(useRightPanelStore.getState().userActionRevisionByThreadKey).toEqual({});
});

it("shows and hides the drawer without inventing a terminal", () => {
  expect(applyTerminalLayoutAction(ref, { _tag: "show" }).drawer).toEqual([]);
  place("a", "tab");
  place("b", "tab");
  expect(applyTerminalLayoutAction(ref, { _tag: "hide" }).drawerOpen).toBe(false);
  expect(applyTerminalLayoutAction(ref, { _tag: "show", terminalId: "a" })).toMatchObject({
    drawerOpen: true,
    activeTerminalId: "a",
  });
});
