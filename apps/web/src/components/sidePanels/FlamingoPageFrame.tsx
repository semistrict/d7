import {
  FLAMINGO_THEME_TOKENS,
  type FlamingoAppearance,
  type FlamingoEmbedInit,
} from "@t3tools/shared/flamingoEmbed";
import { useEffect, useEffectEvent, useLayoutEffect, useRef } from "react";

import { useTheme } from "~/hooks/useTheme";
import { identifyToFlamingo } from "~/lib/dockyardApi";
import { useOwnerWindow } from "~/lib/ownerWindow";
import {
  connectFlamingoFrame,
  type FlamingoFrame,
  type FlamingoFrameEvents,
} from "~/sidePanels/flamingoFrame";

function themeOf(view: Window, appearance: FlamingoAppearance) {
  const styles = view.getComputedStyle(view.document.documentElement);
  const tokens = Object.fromEntries(
    FLAMINGO_THEME_TOKENS.flatMap((name) => {
      const value = styles.getPropertyValue(`--${name}`).trim();
      return value === "" ? [] : [[name, value]];
    }),
  );
  return { appearance, tokens };
}

/** A Flamingo page in the app's colors. `onConnect` gets null once the frame is gone. */
export function FlamingoPageFrame({
  src,
  title,
  context,
  onConnect,
  ...events
}: FlamingoFrameEvents & {
  readonly src: string;
  readonly title: string;
  readonly context: FlamingoEmbedInit["context"];
  readonly onConnect: (frame: FlamingoFrame | null) => void;
}) {
  const view = useOwnerWindow();
  const appearance = useTheme().resolvedTheme === "light" ? "light" : "dark";
  const iframe = useRef<HTMLIFrameElement>(null);
  const connection = useRef<FlamingoFrame>(null);

  const initEvent = useEffectEvent(() => ({ ...themeOf(view, appearance), context }));
  const stateEvent = useEffectEvent(events.onState);
  const toolsEvent = useEffectEvent(events.onTools);
  const suggestPromptEvent = useEffectEvent(events.onSuggestPrompt);
  const connect = useEffectEvent((element: HTMLIFrameElement) => {
    const frame = connectFlamingoFrame(element, {
      init: initEvent,
      identify: (organization) => identifyToFlamingo(element.src, organization),
      onState: stateEvent,
      onTools: toolsEvent,
      onSuggestPrompt: suggestPromptEvent,
    });
    connection.current = frame;
    onConnect(frame);
    return frame;
  });
  const disconnected = useEffectEvent(() => onConnect(null));

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- listens for the page before it can load and speak
  useLayoutEffect(() => {
    if (iframe.current === null) return;
    const frame = connect(iframe.current);
    return () => {
      frame.disconnect();
      connection.current = null;
      disconnected();
    };
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a framed page cannot see the app's theme, so each change is sent to it
  useEffect(() => {
    const send = () => connection.current?.setTheme(themeOf(view, appearance));
    send();
    const observer = new MutationObserver(send);
    observer.observe(view.document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "style", "data-theme-id"],
    });
    return () => observer.disconnect();
  }, [appearance, view]);

  return (
    <iframe
      ref={iframe}
      src={src}
      title={title}
      // oxlint-disable-next-line react/iframe-missing-sandbox -- Flamingo needs its own origin to reach its data; `src` is never on the app's origin
      sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads"
      allow="clipboard-write; fullscreen"
      referrerPolicy="origin"
      style={{ colorScheme: appearance }}
      className="block size-full border-0 bg-background"
    />
  );
}
