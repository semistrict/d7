import { ForwardCompatibleArray, SidePanelTool } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

/**
 * The channel between a Flamingo page shown in a side panel and the app that frames it. The frame
 * posts `ready` to its parent each time it loads. The host answers with `init` and a MessagePort,
 * which carries everything after that.
 */
export const FLAMINGO_EMBED_PROTOCOL = "flamingo-embed-v1";
export const FLAMINGO_ORIGIN = "https://flamingo.semistrict.com";

const EMBED_PARAMETER = "flamingo_embed";
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const MAX_TOOLS = 64;
const MAX_PROMPT_CHARS = 8_000;

const flamingoHost = new URL(FLAMINGO_ORIGIN).host;

/**
 * The address to keep for a Flamingo page, or null for any other site: a panel's page can offer
 * tools to the agent and suggest prompts. Loopback is a Flamingo under development.
 */
export function flamingoPageUrl(input: string): string | null {
  const url = URL.parse(input.trim());
  if (url === null || url.username !== "" || url.password !== "") return null;
  const hosted =
    url.protocol === "https:" &&
    (url.host === flamingoHost || url.host.endsWith(`.${flamingoHost}`));
  const local = url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);
  if (!hosted && !local) return null;
  url.searchParams.delete(EMBED_PARAMETER);
  return url.href;
}

/**
 * The Flamingo a page's address belongs to: the only one an identity for that page is meant for.
 * Null for any other site.
 */
export function flamingoOriginOf(address: string): string | null {
  const page = flamingoPageUrl(address);
  if (page === null) return null;
  const url = new URL(page);
  return url.protocol === "https:" ? FLAMINGO_ORIGIN : url.origin;
}

/** The address to frame. Null when `pageUrl` came from elsewhere and is not a Flamingo page. */
export function flamingoEmbedUrl(pageUrl: string): string | null {
  const page = flamingoPageUrl(pageUrl);
  if (page === null) return null;
  const url = new URL(page);
  url.searchParams.set(EMBED_PARAMETER, "1");
  return url.href;
}

export type FlamingoAppearance = "dark" | "light";

interface FlamingoTheme {
  readonly appearance: FlamingoAppearance;
  /** CSS custom properties by name, without the leading dashes. */
  readonly tokens: Readonly<Record<string, string>>;
}

export interface FlamingoEmbedInit extends FlamingoTheme {
  readonly protocol: typeof FLAMINGO_EMBED_PROTOCOL;
  readonly type: "init";
  readonly context: { readonly threadId: string; readonly title: string };
}

/**
 * Who the viewer is, in Dockyard 7's words, or why it cannot say. The frame exchanges `assertion`
 * with Flamingo. A page's own code never sees it.
 */
export type FlamingoIdentity =
  | { readonly ok: true; readonly assertion: string }
  | { readonly ok: false; readonly reason: "signed-out" | "not-member" | "unavailable" };

export type FlamingoHostMessage =
  | ({ readonly type: "theme" } & FlamingoTheme)
  | {
      readonly type: "call";
      readonly id: string;
      readonly name: string;
      readonly arguments: Readonly<Record<string, unknown>>;
    }
  | ({ readonly type: "identity"; readonly id: string } & FlamingoIdentity)
  /** Copies the page's database into one the viewer owns. The same `key` never makes a second. */
  | { readonly type: "clone"; readonly id: string; readonly name: string; readonly key: string };

/** `ready` means Flamingo knows the viewer and the page has loaded. */
export const FlamingoEmbedState = Schema.Literals([
  "loading",
  "sign-in",
  "no-access",
  "not-found",
  "ready",
]);
export type FlamingoEmbedState = typeof FlamingoEmbedState.Type;

const FlamingoFrameMessage = Schema.Union([
  Schema.Struct({ type: Schema.Literal("state"), state: FlamingoEmbedState }),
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
export type FlamingoFrameMessage = typeof FlamingoFrameMessage.Type;

const decodeFrameMessage = Schema.decodeUnknownOption(FlamingoFrameMessage);

export function isFlamingoReady(data: unknown): boolean {
  return (
    typeof data === "object" &&
    data !== null &&
    "protocol" in data &&
    data.protocol === FLAMINGO_EMBED_PROTOCOL &&
    "type" in data &&
    data.type === "ready"
  );
}

/** Null for a message this version does not know, or one outside the limits. */
export function parseFlamingoFrameMessage(data: unknown): FlamingoFrameMessage | null {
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
export const FLAMINGO_THEME_TOKENS = [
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
