import { ForwardCompatibleArray } from "@t3tools/contracts/baseSchemas";
import { SidePanelTool } from "@t3tools/contracts/sidePanel";
import * as Schema from "effect/Schema";

import type { FlamingoIdentity } from "./flamingoEmbed.ts";

/**
 * The channel between a page shown in a side panel and the app that frames it. The frame posts
 * `ready` to its parent each time it loads. The host answers with `init` and a MessagePort, which
 * carries everything after that. Flamingo's pages speak it themselves, which is where the name comes
 * from; the server adds it to the pages of side panel plugins.
 */
export const SIDE_PANEL_PAGE_PROTOCOL = "flamingo-embed-v1";

const MAX_TOOLS = 64;
const MAX_PROMPT_CHARS = 8_000;

export type SidePanelAppearance = "dark" | "light";

interface SidePanelTheme {
  readonly appearance: SidePanelAppearance;
  /** CSS custom properties by name, without the leading dashes. */
  readonly tokens: Readonly<Record<string, string>>;
}

export interface SidePanelPageInit extends SidePanelTheme {
  readonly protocol: typeof SIDE_PANEL_PAGE_PROTOCOL;
  readonly type: "init";
  readonly context: { readonly threadId: string; readonly title: string };
}

export type SidePanelHostMessage =
  | ({ readonly type: "theme" } & SidePanelTheme)
  | {
      readonly type: "call";
      readonly id: string;
      readonly name: string;
      readonly arguments: Readonly<Record<string, unknown>>;
    }
  /** Answers a Flamingo page's `identity-request`. */
  | ({ readonly type: "identity"; readonly id: string } & FlamingoIdentity)
  /** Copies a Flamingo page's database into one the viewer owns. The same `key` never makes a second. */
  | { readonly type: "clone"; readonly id: string; readonly name: string; readonly key: string };

/** `ready` means the page has loaded and, for Flamingo, that it knows the viewer. */
export const SidePanelPageState = Schema.Literals([
  "loading",
  "sign-in",
  "no-access",
  "not-found",
  "ready",
]);
export type SidePanelPageState = typeof SidePanelPageState.Type;

const SidePanelPageMessage = Schema.Union([
  Schema.Struct({ type: Schema.Literal("state"), state: SidePanelPageState }),
  Schema.Struct({ type: Schema.Literal("tools"), tools: ForwardCompatibleArray(SidePanelTool) }),
  Schema.Struct({
    type: Schema.Literal("call-result"),
    id: Schema.String,
    ok: Schema.Literal(true),
    result: Schema.optionalKey(Schema.Unknown),
  }),
  Schema.Struct({
    type: Schema.Literal("clone-result"),
    id: Schema.String,
    ok: Schema.Literal(true),
    url: Schema.String,
    /** Some records were left out, because the viewer may not read them. */
    partial: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    type: Schema.Literals(["call-result", "clone-result"]),
    id: Schema.String,
    ok: Schema.Literal(false),
    error: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("suggest-prompt"),
    text: Schema.String,
    label: Schema.optionalKey(Schema.String),
  }),
  /** Asks who the viewer is, as a member of the organization that owns the page. */
  Schema.Struct({
    type: Schema.Literal("identity-request"),
    id: Schema.String,
    organization: Schema.String,
  }),
]);
export type SidePanelPageMessage = typeof SidePanelPageMessage.Type;

const decodeFrameMessage = Schema.decodeUnknownOption(SidePanelPageMessage);

export function isSidePanelPageReady(data: unknown): boolean {
  return (
    typeof data === "object" &&
    data !== null &&
    "protocol" in data &&
    data.protocol === SIDE_PANEL_PAGE_PROTOCOL &&
    "type" in data &&
    data.type === "ready"
  );
}

/** Null for a message this version does not know, or one outside the limits. */
export function parseSidePanelPageMessage(data: unknown): SidePanelPageMessage | null {
  const decoded = decodeFrameMessage(data);
  if (decoded._tag === "None") return null;
  const message = decoded.value;
  switch (message.type) {
    case "tools":
      return { ...message, tools: message.tools.slice(0, MAX_TOOLS) };
    case "suggest-prompt": {
      const text = message.text.trim();
      const label = message.label?.trim().slice(0, 120);
      if (text === "" || text.length > MAX_PROMPT_CHARS) return null;
      return { type: "suggest-prompt", text, ...(label ? { label } : {}) };
    }
    default:
      return message;
  }
}

/** The app's CSS variables a page can use to match it. */
export const SIDE_PANEL_THEME_TOKENS = [
  "background",
  "foreground",
  "card",
  "card-foreground",
  "popover",
  "popover-foreground",
  "primary",
  "primary-foreground",
  "secondary",
  "secondary-foreground",
  "muted",
  "muted-foreground",
  "accent",
  "accent-foreground",
  "border",
  "input",
  "ring",
  "destructive",
  "destructive-foreground",
  "success",
  "success-foreground",
  "warning",
  "warning-foreground",
  "info",
  "info-foreground",
  "code-background",
  "code-foreground",
  "radius",
  "control-radius",
  "font-sans",
  "font-mono",
  "app-scrollbar-thumb",
  "app-scrollbar-thumb-hover",
] as const;
