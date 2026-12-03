import {
  CheckCircle2Icon,
  CheckIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CircleAlertIcon,
  CircleDotIcon,
  CopyIcon,
  LayoutGridIcon,
  Maximize2Icon,
  Minimize2Icon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { T, useGT } from "gt-react";

import { APP_BASE_NAME } from "../../branding";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useTheme } from "../../hooks/useTheme";
import { observeResize } from "../../lib/observeResize";
import { useLiveVoiceStore, type LiveVoiceBoardItem } from "../../liveVoice/liveVoiceStore";
import { scootOrbClearOfRects } from "../../liveVoice/uiController";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";

const VISUAL_RESIZE_MSG_TYPE = "t3-live-voice-visual-size";

function buildThemedSrcDoc(
  html: string,
  resolvedTheme: "light" | "dark",
  visualId: string,
): string {
  const isDark = resolvedTheme === "dark";
  const dockyard = APP_BASE_NAME.toLowerCase().includes("dockyard");
  const cssVars = dockyard
    ? isDark
      ? `--bg:#0c1220;--surface:#121b2e;--fg:#eaecef;--muted:#7f8fa8;--border:#22304d;--accent:#3b6ef5;--accent-2:#6ea0ff;`
      : `--bg:#f3f0e6;--surface:#fbf9f2;--fg:#14213d;--muted:#5b657a;--border:#c4bfb0;--accent:#1e44c8;--accent-2:#3b6ef5;`
    : isDark
      ? `--bg:#0f1117;--surface:#171a23;--fg:#f4f4f6;--muted:#9ca3af;--border:rgba(255,255,255,0.12);--accent:#818cf8;--accent-2:#38bdf8;`
      : `--bg:#ffffff;--surface:#f8fafc;--fg:#0f172a;--muted:#64748b;--border:rgba(15,23,42,0.12);--accent:#4f46e5;--accent-2:#0284c7;`;

  const safeIdJson = JSON.stringify(visualId);
  // oxlint-disable-next-line t3code/no-untranslated-copy -- HTML document wrapper for sandboxed visual iframe, not user-facing copy
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<style>
  :root { ${cssVars} color-scheme: ${resolvedTheme}; }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    background: var(--bg);
    color: var(--fg);
    font-family: ${dockyard ? '"Archivo Variable", "Archivo", ' : ""}-apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif;
    font-size: 13px;
    line-height: 1.5;
    overflow-x: hidden;
  }
  #t3-visual-root {
    padding: 14px 16px;
    width: 100%;
  }
  svg { max-width: 100% !important; height: auto !important; display: block; margin: 0 auto; }
  img { max-width: 100%; height: auto; }
  pre, code { font-family: ${dockyard ? '"Martian Mono Variable", "Martian Mono", ' : ""}ui-monospace, SFMono-Regular, Menlo, monospace; }
</style>
</head>
<body>
<div id="t3-visual-root">${html}</div>
<script>
(() => {
  const visualId = ${safeIdJson};
  const root = document.getElementById("t3-visual-root");
  function normalizeSvgs() {
    if (!root) return;
    for (const svg of root.querySelectorAll("svg")) {
      if (!svg.getAttribute("viewBox")) {
        const wAttr = parseFloat(svg.getAttribute("width") || "");
        const hAttr = parseFloat(svg.getAttribute("height") || "");
        if (Number.isFinite(wAttr) && Number.isFinite(hAttr) && wAttr > 0 && hAttr > 0) {
          svg.setAttribute("viewBox", "0 0 " + wAttr + " " + hAttr);
          svg.removeAttribute("width");
          svg.removeAttribute("height");
        } else {
          try {
            const box = svg.getBBox();
            if (box.width > 0 && box.height > 0) {
              const pad = 8;
              svg.setAttribute(
                "viewBox",
                (box.x - pad) + " " + (box.y - pad) + " " + (box.width + pad * 2) + " " + (box.height + pad * 2),
              );
            }
          } catch {}
        }
      }
      svg.setAttribute("preserveAspectRatio", svg.getAttribute("preserveAspectRatio") || "xMidYMid meet");
    }
  }
  let lastHeight = 0;
  function report() {
    normalizeSvgs();
    const h = Math.ceil(Math.max(root ? root.scrollHeight : 0, document.body.scrollHeight));
    if (h > 0 && Math.abs(h - lastHeight) >= 2) {
      lastHeight = h;
      window.parent.postMessage({ type: "${VISUAL_RESIZE_MSG_TYPE}", visualId, height: h }, "*");
    }
  }
  normalizeSvgs();
  report();
  if (typeof ResizeObserver !== "undefined" && root) {
    new ResizeObserver(report).observe(root);
  }
  window.addEventListener("load", report);
  setTimeout(report, 60);
  setTimeout(report, 220);
})();
</script>
</body>
</html>`;
}

function BoardStatusIcon({ status }: { readonly status: LiveVoiceBoardItem["status"] }) {
  switch (status) {
    case "done":
      return <CheckCircle2Icon className="size-3.5 shrink-0 text-success" />;
    case "active":
      return <CircleDotIcon className="size-3.5 shrink-0 text-primary" />;
    case "warn":
      return <CircleAlertIcon className="size-3.5 shrink-0 text-warning" />;
    case "error":
      return <CircleAlertIcon className="size-3.5 shrink-0 text-destructive" />;
    default:
      return <CircleDotIcon className="size-3.5 shrink-0 text-muted-foreground" />;
  }
}

export function LiveVoiceVisualCard() {
  const gt = useGT();
  const { resolvedTheme } = useTheme();
  const visuals = useLiveVoiceStore((state) => state.visuals);
  const activeVisualId = useLiveVoiceStore((state) => state.activeVisualId);
  const visualExpanded = useLiveVoiceStore((state) => state.visualExpanded);
  const panelMode = useLiveVoiceStore((state) => state.panelMode);
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  const cardRef = useRef<HTMLDivElement | null>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const [measuredHtmlHeights, setMeasuredHtmlHeights] = useState<Readonly<Record<string, number>>>(
    {},
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to sandboxed visual iframe ResizeObserver postMessage events
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const activeIframeWindow = iframeRef.current?.contentWindow;
      if (!activeIframeWindow || event.source !== activeIframeWindow) return;
      const data = event.data as
        | { readonly type?: unknown; readonly visualId?: unknown; readonly height?: unknown }
        | null
        | undefined;
      if (
        !data ||
        data.type !== VISUAL_RESIZE_MSG_TYPE ||
        typeof data.visualId !== "string" ||
        data.visualId !== activeVisualId ||
        typeof data.height !== "number" ||
        !Number.isFinite(data.height)
      ) {
        return;
      }
      const nextHeight = Math.round(Math.min(1200, Math.max(80, data.height)));
      const id = data.visualId;
      const liveIds = new Set(useLiveVoiceStore.getState().visuals.map((v) => v.id));
      if (!liveIds.has(id)) return;
      setMeasuredHtmlHeights((prev) => {
        const hasStale = Object.keys(prev).some((key) => !liveIds.has(key));
        if (!hasStale && prev[id] === nextHeight) return prev;
        const next: Record<string, number> = {};
        for (const [key, value] of Object.entries(prev)) {
          if (liveIds.has(key)) next[key] = value;
        }
        next[id] = nextHeight;
        return next;
      });
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [activeVisualId]);

  const activeIndex = activeVisualId
    ? visuals.findIndex((visual) => visual.id === activeVisualId)
    : -1;
  const activeVisual = activeIndex >= 0 ? visuals[activeIndex] : null;
  const measuredBodyHeight =
    activeVisual && activeVisual.kind === "html" ? measuredHtmlHeights[activeVisual.id] : undefined;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- observes rendered visual card bounds so Orb scoots clear when a card opens or resizes
  useEffect(() => {
    if (!activeVisualId) return;
    const scootIfOverlapping = () => {
      const el = cardRef.current;
      if (!el) return;
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        scootOrbClearOfRects([{ left: r.left, top: r.top, right: r.right, bottom: r.bottom }]);
      }
    };
    const rafId = window.requestAnimationFrame(scootIfOverlapping);
    const el = cardRef.current;
    const stopObserving = el ? observeResize(el, scootIfOverlapping) : () => {};
    return () => {
      window.cancelAnimationFrame(rafId);
      stopObserving();
    };
  }, [activeVisualId]);

  if (!activeVisual) return null;

  const viewportW = window.innerWidth;
  const viewportH = window.innerHeight;
  const headerHeight = activeVisual.subtitle ? 56 : 44;
  const cardWidth = visualExpanded
    ? Math.min(820, viewportW - 48)
    : Math.min(540, Math.max(360, viewportW - 48));
  const drawerOpen = panelMode === "drawer";
  const maxViewportCardHeight = Math.max(280, Math.min(680, viewportH - 64));

  const desiredBodyHeight = visualExpanded
    ? Math.min(620, viewportH - 120)
    : measuredBodyHeight !== undefined
      ? Math.max(160, measuredBodyHeight + 10)
      : 360;
  const desiredCardHeight = Math.min(maxViewportCardHeight, desiredBodyHeight + headerHeight);

  // Anchor the visual card cleanly in the viewport (independent of Orb so Orb can scoot away cleanly).
  const availableCardHeight = visualExpanded
    ? Math.max(300, viewportH - 80)
    : maxViewportCardHeight;
  const actualCardHeight = Math.min(desiredCardHeight, availableCardHeight);
  const top = Math.max(visualExpanded ? 40 : 24, Math.round((viewportH - actualCardHeight) / 2));
  const centeredLeft = Math.round((viewportW - cardWidth) / 2);
  const left =
    !visualExpanded && drawerOpen && viewportW > cardWidth + 400
      ? Math.max(24, Math.min(centeredLeft, viewportW - cardWidth - 380))
      : Math.max(24, centeredLeft);

  const bodyHeight = Math.max(140, Math.min(desiredBodyHeight, availableCardHeight - headerHeight));

  return (
    <div
      ref={cardRef}
      data-live-voice-root
      data-testid="live-voice-visual-card"
      className="fixed z-95 flex flex-col overflow-hidden rounded-2xl border border-border/80 bg-popover/95 text-popover-foreground shadow-2xl backdrop-blur-xl transition-all duration-200"
      style={{
        left,
        top,
        width: cardWidth,
        maxWidth: "calc(100vw - 32px)",
        maxHeight: availableCardHeight,
      }}
    >
      <div className="flex items-center justify-between gap-2 border-b border-border/70 px-3.5 py-2.5">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <LayoutGridIcon className="size-3.5 shrink-0 text-primary" />
            <span className="truncate text-xs font-semibold">{activeVisual.title}</span>
            {activeVisual.kind === "code" && activeVisual.language ? (
              <Badge variant="outline">{activeVisual.language}</Badge>
            ) : null}
          </div>
          {activeVisual.subtitle ? (
            <div className="truncate text-2xs text-muted-foreground">{activeVisual.subtitle}</div>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          {visuals.length > 1 ? (
            <div className="mr-1 flex items-center gap-0.5 text-2xs text-muted-foreground">
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label={gt("Previous visual")}
                disabled={activeIndex <= 0}
                onClick={() => {
                  const prev = visuals[activeIndex - 1];
                  if (prev) useLiveVoiceStore.getState().selectVisual(prev.id);
                }}
              >
                <ChevronLeftIcon className="size-3.5" />
              </Button>
              <span className="tabular-nums">
                {activeIndex + 1}/{visuals.length}
              </span>
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label={gt("Next visual")}
                disabled={activeIndex >= visuals.length - 1}
                onClick={() => {
                  const next = visuals[activeIndex + 1];
                  if (next) useLiveVoiceStore.getState().selectVisual(next.id);
                }}
              >
                <ChevronRightIcon className="size-3.5" />
              </Button>
            </div>
          ) : null}

          {activeVisual.kind === "code" ? (
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              aria-label={gt("Copy code")}
              onClick={() => copyToClipboard(activeVisual.code)}
            >
              {isCopied ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
            </Button>
          ) : null}

          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label={visualExpanded ? gt("Collapse visual") : gt("Expand visual")}
            onClick={() => useLiveVoiceStore.getState().setVisualExpanded(!visualExpanded)}
          >
            {visualExpanded ? (
              <Minimize2Icon className="size-3.5" />
            ) : (
              <Maximize2Icon className="size-3.5" />
            )}
          </Button>

          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label={gt("Close visual")}
            onClick={() => useLiveVoiceStore.getState().selectVisual(null)}
          >
            <XIcon className="size-3.5" />
          </Button>
        </div>
      </div>

      <div className="min-h-0 overflow-auto" style={{ height: bodyHeight }}>
        {activeVisual.kind === "html" ? (
          <iframe
            ref={iframeRef}
            title={activeVisual.title}
            sandbox="allow-scripts"
            srcDoc={buildThemedSrcDoc(activeVisual.html, resolvedTheme, activeVisual.id)}
            className="block w-full border-0"
            style={{ height: bodyHeight }}
          />
        ) : activeVisual.kind === "code" ? (
          <pre className="m-0 overflow-auto p-3.5 font-mono text-xs leading-relaxed text-foreground">
            <code>{activeVisual.code}</code>
          </pre>
        ) : activeVisual.items.length === 0 ? (
          <div className="flex h-full items-center justify-center p-4 text-xs text-muted-foreground">
            <T>No items to display.</T>
          </div>
        ) : (
          <div className="grid gap-2 p-3">
            {activeVisual.items.map((item) => (
              <div
                key={`${item.label}:${item.value ?? ""}:${item.detail ?? ""}`}
                className="flex items-start justify-between gap-3 rounded-xl border border-border/60 bg-muted/30 px-3 py-2"
              >
                <div className="flex min-w-0 items-start gap-2">
                  <div className="mt-0.5">
                    <BoardStatusIcon status={item.status} />
                  </div>
                  <div className="min-w-0">
                    <div className="text-xs font-medium">{item.label}</div>
                    {item.detail ? (
                      <div className="mt-0.5 text-2xs text-muted-foreground">{item.detail}</div>
                    ) : null}
                  </div>
                </div>
                {item.value ? (
                  <span className="shrink-0 font-mono text-2xs text-muted-foreground">
                    {item.value}
                  </span>
                ) : null}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
