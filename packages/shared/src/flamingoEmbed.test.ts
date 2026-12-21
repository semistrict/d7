import { describe, expect, it } from "vite-plus/test";

import { flamingoEmbedUrl, flamingoPageUrl, parseFlamingoFrameMessage } from "./flamingoEmbed.ts";

describe("flamingoPageUrl", () => {
  it.each([
    [
      "https://flamingo.semistrict.com/s/acme/board/?flamingo_embed=1",
      "https://flamingo.semistrict.com/s/acme/board/",
    ],
    ["https://acme.flamingo.semistrict.com/board/", "https://acme.flamingo.semistrict.com/board/"],
    ["http://localhost:8787/s/acme/board/", "http://localhost:8787/s/acme/board/"],
    ["http://flamingo.semistrict.com/s/acme/board/", null],
    ["https://flamingo.semistrict.com.evil.example/s/a/b/", null],
    ["https://evilflamingo.semistrict.com/s/a/b/", null],
    ["https://flamingo.semistrict.com@evil.example/", null],
    ["https://user@flamingo.semistrict.com/", null],
    ["javascript:alert(1)//flamingo.semistrict.com", null],
    ["board", null],
  ])("reads %s as %s", (input, expected) => {
    expect(flamingoPageUrl(input)).toBe(expected);
    expect(flamingoEmbedUrl(input) === null).toBe(expected === null);
  });
});

describe("parseFlamingoFrameMessage", () => {
  it("drops what a page may not send and keeps the rest", () => {
    const add = { name: "add", description: "Adds a card" };
    expect(parseFlamingoFrameMessage({ type: "tools", tools: [add, { name: "" }, 7] })).toEqual({
      type: "tools",
      tools: [add],
    });
    expect(
      parseFlamingoFrameMessage({ type: "suggest-prompt", text: "x".repeat(8_001) }),
    ).toBeNull();
    expect(parseFlamingoFrameMessage({ type: "clone-result", id: "1", ok: true })).toBeNull();
    expect(parseFlamingoFrameMessage({ type: "from-a-later-version" })).toBeNull();
  });
});
