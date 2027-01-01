import { describe, expect, it } from "vite-plus/test";

import { literalMarkdown } from "./literalMarkdown";
import { wordsHast } from "./wordsHast";

const text = (node: unknown): string => {
  const { value, children } = node as { value?: string; children?: ReadonlyArray<unknown> };
  return value ?? (children ?? []).map(text).join("");
};
const render = (source: string) =>
  wordsHast(literalMarkdown(source), {
    math: false,
    localFileLinks: false,
    breaks: true,
    escapeHtml: true,
    insights: false,
    extensions: { userMessage: true, leadingWhitespace: true },
  });

describe("literalMarkdown", () => {
  it.each([
    "open '/repo/src/__tests__/login.test.ts'",
    "src/*.ts or lib/*.ts",
    "C:\\repo\\_build\\[id].tsx",
    "Promise<void> and <Suspense> &amp; `code`",
    "1. not a list",
    "# not a heading",
  ])("shows %j as written", (source) => {
    expect(text(render(source))).toBe(source);
  });

  it("keeps a first line that reads as a link definition", () => {
    const shown = text(render("[warn]: deprecated\nreal error"));
    expect(shown).toContain("[warn]: deprecated");
    expect(shown).toContain("real error");
  });

  it("links a web address", () => {
    expect(JSON.stringify(render("See https://example.com/a_b_c?x=1."))).toContain(
      '"href":"https://example.com/a_b_c?x=1"',
    );
  });
});
