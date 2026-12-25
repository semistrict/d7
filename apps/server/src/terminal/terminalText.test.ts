import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { terminalKey, terminalScreenText, terminalTypedText } from "./terminalText.ts";

const SIZE = { cols: 20, rows: 5 };

describe("terminalScreenText", () => {
  it.effect("shows a full-screen program while it runs and drops it once it ends", () =>
    Effect.gen(function* () {
      const running = "$ vim\r\n\x1b[?1049h\x1b[H\x1b[2Jscreen one\x1b[2;1Hstatus";
      expect(yield* terminalScreenText(running, SIZE)).toMatchObject({
        text: "screen one\nstatus",
        fullScreen: true,
      });
      expect(yield* terminalScreenText(`${running}\x1b[?1049l$ done`, SIZE)).toMatchObject({
        text: "$ vim\n$ done",
        fullScreen: false,
      });
    }),
  );

  it.effect.each([
    {
      name: "drops frames whose start was cut",
      history: "\x1b[5;1Hframe\x1b[?1049l$ done",
      expected: "$ done",
    },
    {
      name: "keeps only the screen of a full-screen program",
      history: "\x1b[?1049h1\r\n2\r\n3\r\n4\r\n5\r\n6",
      expected: "2\n3\n4\n5\n6",
    },
    {
      name: "keeps shell output that scrolled away",
      history: "1\r\n2\r\n3\r\n4\r\n5\r\n6",
      expected: "1\n2\n3\n4\n5\n6",
    },
    {
      name: "redraws rows in place",
      history: "a: 1%\r\nb: 1%\x1b[A\ra: ok\x1b[K\r\nb: ok\x1b[K",
      expected: "a: ok\nb: ok",
    },
    {
      name: "joins a line the terminal wrapped",
      history: `${"x".repeat(19)} yz\r\nend`,
      expected: `${"x".repeat(19)} yz\nend`,
    },
  ])("$name", ({ history, expected }) =>
    Effect.gen(function* () {
      expect((yield* terminalScreenText(history, SIZE)).text).toBe(expected);
    }),
  );
});

it("pastes several lines at once only where the reader supports it", () => {
  const pasteEnd = "\x1b[201~";
  expect(terminalTypedText(`a${pasteEnd}\nb`, { bracketedPaste: true })).toBe(
    `\x1b[200~a\rb${pasteEnd}`,
  );
  expect(terminalTypedText("a\nb", { bracketedPaste: false })).toBe("a\rb");
});

it("sends cursor keys in the mode the program asked for", () => {
  expect(terminalKey("up", { applicationCursor: false })).toBe("\x1b[A");
  expect(terminalKey("up", { applicationCursor: true })).toBe("\x1bOA");
  expect(terminalKey("ctrl+c", { applicationCursor: false })).toBe("\x03");
  expect(terminalKey("hyper", { applicationCursor: false })).toBeUndefined();
});
