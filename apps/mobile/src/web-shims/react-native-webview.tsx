import { useEffect, useImperativeHandle, useRef, type Ref } from "react";
import { View, type ViewProps } from "react-native";

export interface WebViewMessageEvent {
  nativeEvent: { data: string; url?: string };
}

export interface WebViewProps extends ViewProps {
  ref?: Ref<{
    injectJavaScript: (script: string) => void;
    reload: () => void;
    goBack: () => void;
    goForward: () => void;
    postMessage: (data: string) => void;
  }>;
  source?: { uri?: string; html?: string; baseUrl?: string; headers?: Record<string, string> };
  onMessage?: (event: WebViewMessageEvent) => void;
  onLoadEnd?: () => void;
  onLoadStart?: () => void;
  onError?: (event: unknown) => void;
  onShouldStartLoadWithRequest?: (request: { url: string }) => boolean;
  injectedJavaScript?: string;
  injectedJavaScriptBeforeContentLoaded?: string;
  [key: string]: unknown;
}

export function WebView({ ref, source, style, onMessage, onLoadEnd }: WebViewProps) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);

  useImperativeHandle(
    ref,
    () => ({
      injectJavaScript: () => {},
      reload: () => {
        iframeRef.current?.contentWindow?.location.reload();
      },
      goBack: () => {
        iframeRef.current?.contentWindow?.history.back();
      },
      goForward: () => {
        iframeRef.current?.contentWindow?.history.forward();
      },
      postMessage: (data: string) => {
        iframeRef.current?.contentWindow?.postMessage(data, "*");
      },
    }),
    [],
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to cross-frame window postMessage events from the iframe WebView
  useEffect(() => {
    if (!onMessage) return;
    const handler = (event: MessageEvent) => {
      if (iframeRef.current && event.source === iframeRef.current.contentWindow) {
        onMessage({
          nativeEvent: {
            data: typeof event.data === "string" ? event.data : JSON.stringify(event.data),
          },
        });
      }
    };
    window.addEventListener("message", handler);
    return () => window.removeEventListener("message", handler);
  }, [onMessage]);

  return (
    <View style={[{ flex: 1, overflow: "hidden" }, style]}>
      <iframe
        ref={iframeRef}
        src={source?.uri}
        srcDoc={source?.html}
        onLoad={() => onLoadEnd?.()}
        style={{ width: "100%", height: "100%", border: "none", display: "block" }}
        sandbox="allow-scripts allow-forms allow-popups"
      />
    </View>
  );
}

export default WebView;
