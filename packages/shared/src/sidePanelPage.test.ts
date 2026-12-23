import { describe, expect, it } from "vite-plus/test";

import { parseSidePanelPageMessage } from "./sidePanelPage.ts";

describe("parseSidePanelPageMessage", () => {
  it("drops what a page may not send and keeps the rest", () => {
    const add = { name: "add", description: "Adds a card" };
    expect(parseSidePanelPageMessage({ type: "tools", tools: [add, { name: "" }, 7] })).toEqual({
      type: "tools",
      tools: [add],
    });
    expect(
      parseSidePanelPageMessage({ type: "suggest-prompt", text: "x".repeat(8_001) }),
    ).toBeNull();
    expect(parseSidePanelPageMessage({ type: "call-result", id: "1", ok: false })).toBeNull();
    expect(parseSidePanelPageMessage({ type: "from-a-later-version" })).toBeNull();
  });
});
