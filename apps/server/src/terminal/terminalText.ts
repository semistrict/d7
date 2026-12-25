import {
  TERMINAL_BRACKETED_PASTE_END,
  TERMINAL_BRACKETED_PASTE_START,
} from "@t3tools/contracts/terminal";
import Xterm from "@xterm/headless";
import * as Effect from "effect/Effect";

import { lineEditorReading } from "./terminalModes.ts";

const FIRST_SCREEN_SWITCH = /\x1b\[\?(?:1049|1047|47)([hl])/;
const SCROLLBACK_LINES = 5_000;

export interface TerminalScreenText {
  /** What a full-screen program such as vim shows now, or the shell's own output without them. */
  readonly text: string;
  readonly fullScreen: boolean;
  /** A line editor or program that takes bracketed paste is reading input. */
  readonly bracketedPaste: boolean;
  readonly applicationCursor: boolean;
}

/** Plain text of raw terminal history, as a terminal of this size shows it with its scrollback. */
export const terminalScreenText = Effect.fnUntraced(function* (
  history: string,
  size: { readonly cols: number; readonly rows: number },
) {
  const terminal = yield* Effect.acquireRelease(
    Effect.sync(
      () =>
        new Xterm.Terminal({
          cols: size.cols,
          rows: size.rows,
          scrollback: SCROLLBACK_LINES,
          allowProposedApi: true,
        }),
    ),
    (opened) => Effect.sync(() => opened.dispose()),
  );
  // History cut inside a full-screen program begins with its frames, up to the switch back.
  const firstSwitch = FIRST_SCREEN_SWITCH.exec(history);
  const shown =
    firstSwitch?.[1] === "l" ? history.slice(firstSwitch.index + firstSwitch[0].length) : history;
  yield* Effect.callback<void>((resume) => terminal.write(shown, () => resume(Effect.void)));

  const buffer = terminal.buffer.active;
  let text = "";
  for (let row = 0; row < buffer.length; row += 1) {
    const wrapsOn = buffer.getLine(row + 1)?.isWrapped === true;
    text += (buffer.getLine(row)?.translateToString(!wrapsOn) ?? "") + (wrapsOn ? "" : "\n");
  }
  return {
    text: text.trimEnd(),
    fullScreen: buffer.type === "alternate",
    bracketedPaste: lineEditorReading(history, false),
    applicationCursor: terminal.modes.applicationCursorKeysMode,
  } satisfies TerminalScreenText;
}, Effect.scoped);

const CURSOR_KEYS: Readonly<Record<string, string>> = {
  up: "A",
  down: "B",
  right: "C",
  left: "D",
  end: "F",
  home: "H",
};

const KEYS: Readonly<Record<string, string>> = {
  enter: "\r",
  tab: "\t",
  "shift+tab": "\x1b[Z",
  escape: "\x1b",
  space: " ",
  backspace: "\x7f",
  delete: "\x1b[3~",
  pageup: "\x1b[5~",
  pagedown: "\x1b[6~",
};

/** What a keyboard sends for `key`, or undefined for a name this does not know. */
export function terminalKey(
  key: string,
  modes: Pick<TerminalScreenText, "applicationCursor">,
): string | undefined {
  const name = key.toLowerCase();
  const cursor = CURSOR_KEYS[name];
  if (cursor !== undefined) return `\x1b${modes.applicationCursor ? "O" : "["}${cursor}`;
  const control = /^ctrl\+([a-z])$/.exec(name)?.[1];
  if (control !== undefined) return String.fromCharCode(control.charCodeAt(0) - 96);
  return KEYS[name] ?? (/^[\x21-\x7e]$/.test(key) ? key : undefined);
}

/** Typed text. Several lines arrive as one paste where the reader supports it. */
export function terminalTypedText(
  text: string,
  modes: Pick<TerminalScreenText, "bracketedPaste">,
): string {
  const typed = text.replace(/\r?\n/g, "\r");
  if (!modes.bracketedPaste || !typed.includes("\r")) return typed;
  return `${TERMINAL_BRACKETED_PASTE_START}${typed.replaceAll(TERMINAL_BRACKETED_PASTE_END, "")}${TERMINAL_BRACKETED_PASTE_END}`;
}
