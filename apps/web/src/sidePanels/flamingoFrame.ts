import type { SidePanelTool } from "@t3tools/contracts";
import {
  FLAMINGO_EMBED_PROTOCOL,
  isFlamingoReady,
  parseFlamingoFrameMessage,
  type FlamingoEmbedInit,
  type FlamingoEmbedState,
  type FlamingoFrameMessage,
  type FlamingoHostMessage,
  type FlamingoIdentity,
} from "@t3tools/shared/flamingoEmbed";

const LOAD_TIMEOUT_MS = 15_000;
// Under the server's own limit, so an agent hears that the page did not answer.
const CALL_TIMEOUT_MS = 28_000;
const CLONE_TIMEOUT_MS = 120_000;

type Reply = Extract<FlamingoFrameMessage, { readonly ok: boolean }>;
type Request = Extract<FlamingoHostMessage, { readonly type: "call" | "clone" }>;
export type FlamingoReply<Type extends Reply["type"]> =
  | Extract<Reply, { readonly type: Type; readonly ok: true }>
  | { readonly ok: false; readonly error: string };

export interface FlamingoFrameEvents {
  /** `unreachable`: the frame never spoke, so it shows nothing or not a Flamingo page. */
  readonly onState: (state: FlamingoEmbedState | "unreachable") => void;
  readonly onTools: (tools: ReadonlyArray<SidePanelTool>) => void;
  readonly onSuggestPrompt: (suggestion: {
    readonly text: string;
    readonly label?: string;
  }) => void;
}

export interface FlamingoFrame {
  readonly setTheme: (theme: Pick<FlamingoEmbedInit, "appearance" | "tokens">) => void;
  readonly call: (
    name: string,
    args: Readonly<Record<string, unknown>>,
  ) => Promise<FlamingoReply<"call-result">>;
  readonly clone: (name: string, key: string) => Promise<FlamingoReply<"clone-result">>;
  readonly disconnect: () => void;
}

const sendIdentity = (port: MessagePort, id: string, identity: FlamingoIdentity) =>
  port.postMessage({ type: "identity", id, ...identity } satisfies FlamingoHostMessage);

/** Talks to the Flamingo page in `frame`, through its reloads, until `disconnect`. */
export function connectFlamingoFrame(
  frame: HTMLIFrameElement,
  options: FlamingoFrameEvents & {
    readonly init: () => Omit<FlamingoEmbedInit, "protocol" | "type">;
    readonly identify: (organization: string) => Promise<FlamingoIdentity>;
  },
): FlamingoFrame {
  const pageOrigin = new URL(frame.src).origin;
  const ownerWindow = frame.ownerDocument.defaultView ?? window;
  const pending = new Map<string, (reply: FlamingoReply<Reply["type"]>) => void>();
  let port: MessagePort | null = null;
  let nextId = 0;
  options.onState("loading");
  options.onTools([]);
  const loadTimer = setTimeout(() => options.onState("unreachable"), LOAD_TIMEOUT_MS);

  const dropPort = (error: string) => {
    port?.close();
    port = null;
    for (const settle of pending.values()) settle({ ok: false, error });
  };

  const receive = (from: MessagePort, data: unknown) => {
    const message = parseFlamingoFrameMessage(data);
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
          .identify(message.organization)
          .then((identity) => sendIdentity(from, message.id, identity));
        break;
    }
  };

  const onWindowMessage = (event: MessageEvent) => {
    const page = frame.contentWindow;
    if (page === null || event.source !== page || event.origin !== pageOrigin) return;
    if (!isFlamingoReady(event.data)) return;
    clearTimeout(loadTimer);
    dropPort("The page reloaded before it answered.");
    options.onState("loading");
    options.onTools([]);
    const channel = new MessageChannel();
    const ownPort = channel.port1;
    port = ownPort;
    ownPort.onmessage = ({ data }) => receive(ownPort, data);
    page.postMessage(
      {
        ...options.init(),
        protocol: FLAMINGO_EMBED_PROTOCOL,
        type: "init",
      } satisfies FlamingoEmbedInit,
      pageOrigin,
      [channel.port2],
    );
  };
  ownerWindow.addEventListener("message", onWindowMessage);

  const request = <Type extends Reply["type"]>(message: Request, timeoutMs: number) =>
    new Promise<FlamingoReply<Type>>((resolve) => {
      const settle = (reply: FlamingoReply<Reply["type"]>) => {
        clearTimeout(timer);
        pending.delete(message.id);
        resolve(reply as FlamingoReply<Type>);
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
      port?.postMessage({ type: "theme", ...theme } satisfies FlamingoHostMessage),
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
      dropPort("The side panel closed before it answered.");
    },
  };
}
