import {
  TERMINAL_BRACKETED_PASTE_END,
  TERMINAL_BRACKETED_PASTE_START,
} from "@t3tools/contracts/terminal";
import { normalizeTerminalOutput, terminalOutputPlainText } from "@t3tools/shared/terminalOutput";

import { lineEditorReading } from "./terminalModes.ts";

const ALTERNATE_SCREEN = /\x1b\[\?(?:1049|1047|47)([hl])/g;

export interface TerminalScreenText {
  /** What a full-screen program such as vim shows now, or the shell's own output without them. */
  readonly text: string;
  readonly fullScreen: boolean;
  /** A line editor or program that takes bracketed paste is reading input. */
  readonly bracketedPaste: boolean;
  readonly applicationCursor: boolean;
}

/** Plain text of raw terminal history, with redraws applied and full-screen programs separated. */
export function terminalScreenText(history: string, rows?: number): TerminalScreenText {
  let shell = "";
  let start = 0;
  let fullScreen = false;
  for (const match of history.matchAll(ALTERNATE_SCREEN)) {
    const entering = match[1] === "h";
    // History cut inside a full-screen program begins with its frames, up to the switch back.
    if (entering && !fullScreen) shell += history.slice(start, match.index);
    if (!entering && !fullScreen) shell = "";
    start = match.index + match[0].length;
    fullScreen = entering;
  }
  const visible = fullScreen ? history.slice(start) : shell + history.slice(start);
  const plain = terminalOutputPlainText(normalizeTerminalOutput(visible).text);
  return {
    // A full-screen program can scroll its own screen, which keeps no scrollback.
    text: (fullScreen && rows !== undefined
      ? plain.split("\n").slice(-rows).join("\n")
      : plain
    ).trimEnd(),
    fullScreen,
    bracketedPaste: lineEditorReading(history, false),
    applicationCursor: history.lastIndexOf("\x1b[?1h") > history.lastIndexOf("\x1b[?1l"),
  };
}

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
