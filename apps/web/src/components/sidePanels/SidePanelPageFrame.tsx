import {
  SIDE_PANEL_THEME_TOKENS,
  type SidePanelAppearance,
  type SidePanelPageInit,
} from "@t3tools/shared/sidePanelPage";
import { useEffect, useEffectEvent, useLayoutEffect, useRef } from "react";

import { useTheme } from "~/hooks/useTheme";
import { identifyToFlamingo } from "~/lib/dockyardApi";
import { useOwnerWindow } from "~/lib/ownerWindow";
import {
  connectSidePanelFrame,
  type SidePanelFrame,
  type SidePanelFrameEvents,
} from "~/sidePanels/sidePanelFrame";

function themeOf(view: Window, appearance: SidePanelAppearance) {
  const styles = view.getComputedStyle(view.document.documentElement);
  const tokens = Object.fromEntries(
    SIDE_PANEL_THEME_TOKENS.flatMap((name) => {
      const value = styles.getPropertyValue(`--${name}`).trim();
      return value === "" ? [] : [[name, value]];
    }),
  );
  return { appearance, tokens };
}

/**
 * Flamingo's pages need their own origin to reach their data, and are never on the app's. A plugin's
 * page comes from this environment's own address, so it gets no origin at all: with one it could
 * act as the user.
 */
const SANDBOX = {
  flamingo:
    "allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads",
  plugin: "allow-scripts allow-forms",
};

/** A side panel's page in the app's colors. `onConnect` gets null once the frame is gone. */
export function SidePanelPageFrame({
  kind,
  src,
  title,
  context,
  onConnect,
  ...events
}: SidePanelFrameEvents & {
  readonly kind: keyof typeof SANDBOX;
  readonly src: string;
  readonly title: string;
  readonly context: SidePanelPageInit["context"];
  readonly onConnect?: (frame: SidePanelFrame | null) => void;
}) {
  const view = useOwnerWindow();
  const appearance = useTheme().resolvedTheme === "light" ? "light" : "dark";
  const iframe = useRef<HTMLIFrameElement>(null);
  const connection = useRef<SidePanelFrame>(null);

  const initEvent = useEffectEvent(() => ({ ...themeOf(view, appearance), context }));
  const stateEvent = useEffectEvent(events.onState);
  const toolsEvent = useEffectEvent(events.onTools);
  const suggestPromptEvent = useEffectEvent(events.onSuggestPrompt);
  const connect = useEffectEvent((element: HTMLIFrameElement) => {
    const frame = connectSidePanelFrame(element, {
      init: initEvent,
      ...(kind === "flamingo"
        ? {
            identify: (organization: string) => identifyToFlamingo(element.src, organization),
          }
        : {}),
      onState: stateEvent,
      onTools: toolsEvent,
      onSuggestPrompt: suggestPromptEvent,
    });
    connection.current = frame;
    onConnect?.(frame);
    return frame;
  });
  const disconnected = useEffectEvent(() => onConnect?.(null));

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
      sandbox={SANDBOX[kind]}
      allow={kind === "flamingo" ? "clipboard-write; fullscreen" : "clipboard-write"}
      referrerPolicy={kind === "flamingo" ? "origin" : "no-referrer"}
      style={{ colorScheme: appearance }}
      className="block size-full border-0 bg-background"
    />
  );
}
