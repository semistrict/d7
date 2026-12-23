import type { SidePanelTool } from "@t3tools/contracts/sidePanel";
import type { FlamingoIdentity } from "@t3tools/shared/flamingoEmbed";
import {
  isSidePanelPageReady,
  parseSidePanelPageMessage,
  SIDE_PANEL_PAGE_PROTOCOL,
  type SidePanelHostMessage,
  type SidePanelPageInit,
  type SidePanelPageMessage,
  type SidePanelPageState,
} from "@t3tools/shared/sidePanelPage";

const LOAD_TIMEOUT_MS = 15_000;
// Under the server's own limit, so an agent hears that the page did not answer.
const CALL_TIMEOUT_MS = 28_000;
const CLONE_TIMEOUT_MS = 120_000;

type Reply = Extract<SidePanelPageMessage, { readonly ok: boolean }>;
type Request = Extract<SidePanelHostMessage, { readonly type: "call" | "clone" }>;
export type SidePanelReply<Type extends Reply["type"]> =
  | Extract<Reply, { readonly type: Type; readonly ok: true }>
  | { readonly ok: false; readonly error: string };

export interface SidePanelFrameEvents {
  /** `unreachable`: the frame shows nothing, or a page that does not speak the protocol. */
  readonly onState: (state: SidePanelPageState | "unreachable") => void;
  readonly onTools: (tools: ReadonlyArray<SidePanelTool>) => void;
  readonly onSuggestPrompt: (suggestion: {
    readonly text: string;
    readonly label?: string;
  }) => void;
}

export interface SidePanelFrame {
  readonly setTheme: (theme: Pick<SidePanelPageInit, "appearance" | "tokens">) => void;
  readonly call: (
    name: string,
    args: Readonly<Record<string, unknown>>,
  ) => Promise<SidePanelReply<"call-result">>;
  readonly clone: (name: string, key: string) => Promise<SidePanelReply<"clone-result">>;
  readonly disconnect: () => void;
}

const sendIdentity = (port: MessagePort, id: string, identity: FlamingoIdentity) =>
  port.postMessage({ type: "identity", id, ...identity } satisfies SidePanelHostMessage);

/** Talks to the side panel page in `frame`, through its reloads, until `disconnect`. */
export function connectSidePanelFrame(
  frame: HTMLIFrameElement,
  options: SidePanelFrameEvents & {
    readonly init: () => Omit<SidePanelPageInit, "protocol" | "type">;
    /** Omit for a page that has no business knowing who the viewer is. */
    readonly identify?: (organization: string) => Promise<FlamingoIdentity>;
  },
): SidePanelFrame {
  // Without an origin of its own, a page can be told apart only by its window.
  const hasOrigin = frame.sandbox.contains("allow-same-origin");
  const pageOrigin = hasOrigin ? new URL(frame.src).origin : "null";
  const ownerWindow = frame.ownerDocument.defaultView ?? window;
  const pending = new Map<string, (reply: SidePanelReply<Reply["type"]>) => void>();
  let port: MessagePort | null = null;
  let nextId = 0;
  /** The page that loads next has spoken, or the one that loaded has yet to. */
  let spoke: "early" | "late" | null = null;
  let loadTimer: ReturnType<typeof setTimeout> | undefined;

  const awaitPage = () => {
    options.onState("loading");
    options.onTools([]);
    clearTimeout(loadTimer);
    loadTimer = setTimeout(() => options.onState("unreachable"), LOAD_TIMEOUT_MS);
  };
  awaitPage();

  const dropPort = (error: string) => {
    port?.close();
    port = null;
    for (const settle of pending.values()) settle({ ok: false, error });
  };

  const receive = (from: MessagePort, data: unknown) => {
    const message = parseSidePanelPageMessage(data);
    switch (message?.type) {
      case "state":
        options.onState(message.state);
        break;
      case "tools":
        options.onTools(message.tools);
        break;
      case "suggest-prompt":
        options.onSuggestPrompt(message);
        break;
      case "call-result":
      case "clone-result":
        pending.get(message.id)?.(message);
        break;
      case "identity-request":
        // Answers only the document that asked, not one the frame loaded meanwhile.
        void options
          .identify?.(message.organization)
          .then((identity) => sendIdentity(from, message.id, identity));
        break;
    }
  };

  const onWindowMessage = (event: MessageEvent) => {
    const page = frame.contentWindow;
    if (page === null || event.source !== page || event.origin !== pageOrigin) return;
    if (!isSidePanelPageReady(event.data)) return;
    spoke = spoke === "late" ? null : "early";
    dropPort("The page reloaded before it answered.");
    awaitPage();
    clearTimeout(loadTimer);
    const channel = new MessageChannel();
    const ownPort = channel.port1;
    port = ownPort;
    ownPort.onmessage = ({ data }) => receive(ownPort, data);
    page.postMessage(
      {
        ...options.init(),
        protocol: SIDE_PANEL_PAGE_PROTOCOL,
        type: "init",
      } satisfies SidePanelPageInit,
      hasOrigin ? pageOrigin : "*",
      [channel.port2],
    );
  };
  // A link can lead the frame to a page that says nothing. The last one's tools went with it.
  const onLoad = () => {
    if (spoke === "early") {
      spoke = null;
      return;
    }
    spoke = "late";
    dropPort("The page was replaced before it answered.");
    awaitPage();
  };
  ownerWindow.addEventListener("message", onWindowMessage);
  frame.addEventListener("load", onLoad);

  const request = <Type extends Reply["type"]>(message: Request, timeoutMs: number) =>
    new Promise<SidePanelReply<Type>>((resolve) => {
      const settle = (reply: SidePanelReply<Reply["type"]>) => {
        clearTimeout(timer);
        pending.delete(message.id);
        resolve(reply as SidePanelReply<Type>);
      };
      const timer = setTimeout(
        // oxlint-disable-next-line t3code/no-untranslated-copy -- tool error returned to the agent
        () => settle({ ok: false, error: "The page did not answer in time." }),
        timeoutMs,
      );
      pending.set(message.id, settle);
      // oxlint-disable-next-line t3code/no-untranslated-copy -- tool error returned to the agent
      if (port === null) settle({ ok: false, error: "The page has not loaded yet." });
      else port.postMessage(message);
    });

  return {
    setTheme: (theme) =>
      port?.postMessage({ type: "theme", ...theme } satisfies SidePanelHostMessage),
    call: (name, args) =>
      request<"call-result">(
        { type: "call", id: String(nextId++), name, arguments: args },
        CALL_TIMEOUT_MS,
      ),
    clone: (name, key) =>
      request<"clone-result">({ type: "clone", id: String(nextId++), name, key }, CLONE_TIMEOUT_MS),
    disconnect: () => {
      clearTimeout(loadTimer);
      ownerWindow.removeEventListener("message", onWindowMessage);
      frame.removeEventListener("load", onLoad);
      dropPort("The side panel closed before it answered.");
    },
  };
}
