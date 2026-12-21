import { describe, expect, it } from "vite-plus/test";

import { terminalKey, terminalScreenText, terminalTypedText } from "./terminalText.ts";

describe("terminalScreenText", () => {
  it("shows a full-screen program while it runs and drops it once it ends", () => {
    const running = "$ vim\r\n\x1b[?1049h\x1b[H\x1b[2Jscreen one\x1b[2;1Hstatus";
    expect(terminalScreenText(running)).toMatchObject({
      text: "screen one\nstatus",
      fullScreen: true,
    });
    expect(terminalScreenText(`${running}\x1b[?1049l$ done`)).toMatchObject({
      text: "$ vim\n$ done",
      fullScreen: false,
    });
  });

  it("drops the frames of a program whose start was cut from the history", () => {
    expect(terminalScreenText("\x1b[5;1Hframe\x1b[?1049l$ done").text).toBe("$ done");
  });

  it("keeps only the terminal's height of a full-screen program", () => {
    expect(terminalScreenText("\x1b[?1049ha\r\nb\r\nc", 2).text).toBe("b\nc");
  });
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
