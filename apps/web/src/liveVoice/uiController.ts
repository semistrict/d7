/* oxlint-disable t3code/no-untranslated-copy -- tool outputs in this module are JSON payloads sent back to the Realtime model, not user-facing UI copy */
import type { AnyRouter } from "@tanstack/react-router";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";

import {
  clampOrbPosition,
  useLiveVoiceStore,
  type LiveVoiceBoardItem,
  type LiveVoiceDance,
  type LiveVoiceDoodleKind,
  type LiveVoiceDrawingColor,
  type LiveVoiceDrawingStroke,
  type LiveVoiceMood,
  type LiveVoiceVisual,
} from "./liveVoiceStore";
import { buildOrbDrawingFlightTrack } from "../components/liveVoice/LiveVoiceCanvasOverlay";
import { buildAccessibilityTree, computeAccessibleName, type A11yNodeGeometry } from "./a11yTree";
import { evaluateOrbExpression, type OrbExpressionTrack } from "./orbExpressionEngine";
import { renderCrayonDrawingPreview, renderOrbExpressionPreview } from "./orbPreviewRenderer";
import {
  playOrbWhistle,
  type OrbSynthPatch,
  type OrbWhistleNoteInput,
  type OrbWhistlePreset,
} from "./orbWhistleSynth";

export interface LiveVoiceRouteContext {
  readonly pathname: string;
  readonly environmentId: EnvironmentId | null;
  readonly projectId: ProjectId | null;
  readonly projectTitle: string | null;
  readonly threadId: ThreadId | null;
  readonly threadTitle: string | null;
}

const elementRegistry = new Map<string, WeakRef<HTMLElement>>();

function isInsideLiveVoice(el: Element | null): boolean {
  return Boolean(el?.closest("[data-live-voice-root]"));
}

const HUMAN_ONLY_CONTROL_SELECTOR =
  "[data-orb-human-only='true'], [data-v2-item-type='approval_request'], [data-v2-item-type='secret_request']";

const HUMAN_ONLY_ERROR_RESULT = {
  ok: false,
  result: {
    error:
      "Approval and secret controls require direct human interaction and cannot be operated by Orb.",
  },
} as const;

function isHumanOnlyControl(el: Element | null): boolean {
  return Boolean(el?.closest(HUMAN_ONLY_CONTROL_SELECTOR));
}

function isVisibleElement(el: HTMLElement): boolean {
  if (!el.isConnected || isInsideLiveVoice(el)) return false;
  const style = window.getComputedStyle(el);
  if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
    return false;
  }
  const rect = el.getBoundingClientRect();
  return (
    rect.width > 4 &&
    rect.height > 4 &&
    rect.bottom > 0 &&
    rect.right > 0 &&
    rect.top < window.innerHeight &&
    rect.left < window.innerWidth
  );
}

function readableLabel(el: HTMLElement): string {
  const accessible = computeAccessibleName(el, el.getAttribute("role"));
  if (accessible) return accessible.slice(0, 80);
  const aria =
    el.getAttribute("aria-label") ?? el.getAttribute("title") ?? el.getAttribute("placeholder");
  if (aria && aria.trim().length > 0) return aria.trim().slice(0, 80);
  const text = (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
  return text.slice(0, 80);
}

function isScrollableElement(el: HTMLElement): boolean {
  if (!isVisibleElement(el)) return false;
  const style = window.getComputedStyle(el);
  const overflowY = style.overflowY;
  const canScrollY =
    (overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay") &&
    el.scrollHeight > el.clientHeight + 24;
  return canScrollY;
}

function classifyScrollRegion(el: HTMLElement): string {
  if (el.closest("[data-sidebar], aside, nav")) return "sidebar";
  if (el.closest("[data-right-panel]")) return "right-panel";
  if (el.closest("[data-chat-messages], [role='log'], main")) return "chat";
  return "panel";
}

function findLandmarkElement(target: string): HTMLElement | null {
  const normalized = target.trim().toLowerCase();
  const selectorMap: Readonly<Record<string, ReadonlyArray<string>>> = {
    composer: [
      "[data-chat-composer]",
      "[contenteditable='true'][role='textbox']",
      ".ProseMirror",
      "textarea",
    ],
    sidebar: ["[data-sidebar='sidebar']", "aside", "nav"],
    messages: ["[data-chat-messages]", "[role='log']", "main"],
    chat: ["[data-chat-messages]", "[role='log']", "main"],
    diff: ["[data-right-panel]", "[aria-label*='Diff' i]", "button[title*='Diff' i]"],
    files: ["[data-right-panel]", "[aria-label*='Files' i]", "button[title*='Files' i]"],
    terminal: ["[data-terminal-drawer]", "[aria-label*='Terminal' i]"],
    settings: ["a[href*='/settings']", "button[aria-label*='Settings' i]"],
    header: ["header"],
  };

  const candidates = selectorMap[normalized];
  if (candidates) {
    for (const selector of candidates) {
      const found = document.querySelector<HTMLElement>(selector);
      if (found && isVisibleElement(found)) return found;
    }
  }
  return null;
}

function resolveUiElement(target: string): HTMLElement | null {
  const trimmed = target.trim();
  if (!trimmed) return null;

  const registered = elementRegistry.get(trimmed)?.deref();
  if (registered && isVisibleElement(registered)) {
    return registered;
  }

  const landmark = findLandmarkElement(trimmed);
  if (landmark) return landmark;

  // Match visible interactive or structural elements by accessible name / text.
  const needle = trimmed.toLowerCase();
  const candidates = Array.from(
    document.querySelectorAll<HTMLElement>(
      "button, a, [role='button'], [role='tab'], [role='menuitem'], [role='option'], [role='switch'], [role='checkbox'], [role='textbox'], input, textarea, select, h1, h2, h3, h4, li, article, pre, p, [role='alert'], [role='status'], [data-slot]",
    ),
  );
  let partialMatch: HTMLElement | null = null;
  for (const el of candidates) {
    if (!isVisibleElement(el)) continue;
    const label = readableLabel(el).toLowerCase();
    if (!label) continue;
    if (label === needle) return el;
    if (!partialMatch && label.includes(needle)) {
      partialMatch = el;
    }
  }
  if (partialMatch) return partialMatch;

  // Safe CSS selector fallback
  try {
    const bySelector = document.querySelector<HTMLElement>(trimmed);
    if (bySelector && isVisibleElement(bySelector)) return bySelector;
  } catch {
    // Not a valid selector; ignore.
  }

  return null;
}

interface OrbSpatialPosition {
  readonly x: number;
  readonly y: number;
  readonly normalizedX: number;
  readonly normalizedY: number;
  readonly radius: number;
  readonly quadrant: "top-left" | "top-right" | "bottom-left" | "bottom-right" | "center";
  readonly mode: "floating-desktop" | "docked-window";
  readonly overMainWindow: boolean;
  readonly dragging: boolean;
}

interface OrbSpatialItem {
  readonly ref: string;
  readonly role: string;
  readonly name: string;
  readonly interactive: boolean;
  readonly overlapPercent?: number;
  readonly distancePx?: number;
  readonly direction?: string;
}

interface OrbOpenSpot {
  readonly label: string;
  readonly x: number;
  readonly y: number;
  readonly normalizedX: number;
  readonly normalizedY: number;
  readonly clear: boolean;
}

interface OrbSpatialContext {
  readonly position: OrbSpatialPosition;
  readonly obscuring: boolean;
  readonly underneath: ReadonlyArray<OrbSpatialItem>;
  readonly nearby: ReadonlyArray<OrbSpatialItem>;
  readonly openSpots: ReadonlyArray<OrbOpenSpot>;
}

let lastA11yNodes: ReadonlyArray<A11yNodeGeometry> = [];

function getLiveOrbSpatialPosition(): OrbSpatialPosition {
  const store = useLiveVoiceStore.getState();
  const desktopPos = store.desktopOrbPosition;
  const w = Math.max(1, window.innerWidth);
  const h = Math.max(1, window.innerHeight);
  const isLive = store.phase === "active" || store.phase === "connecting";
  const radius = isLive ? 52 : 34;

  const x = desktopPos ? desktopPos.viewportX : store.orbPosition.x;
  const y = desktopPos ? desktopPos.viewportY : store.orbPosition.y;
  const normalizedX = Math.round((x / w) * 100) / 100;
  const normalizedY = Math.round((y / h) * 100) / 100;

  let quadrant: OrbSpatialPosition["quadrant"] = "center";
  if (normalizedX < 0.38 && normalizedY < 0.42) quadrant = "top-left";
  else if (normalizedX > 0.62 && normalizedY < 0.42) quadrant = "top-right";
  else if (normalizedX < 0.38 && normalizedY > 0.58) quadrant = "bottom-left";
  else if (normalizedX > 0.62 && normalizedY > 0.58) quadrant = "bottom-right";
  else if (normalizedX <= 0.5 && normalizedY <= 0.5) quadrant = "top-left";
  else if (normalizedX > 0.5 && normalizedY <= 0.5) quadrant = "top-right";
  else if (normalizedX <= 0.5 && normalizedY > 0.5) quadrant = "bottom-left";
  else if (normalizedX > 0.5 && normalizedY > 0.5) quadrant = "bottom-right";
  if (normalizedX >= 0.36 && normalizedX <= 0.64 && normalizedY >= 0.36 && normalizedY <= 0.64) {
    quadrant = "center";
  }

  return {
    x: Math.round(x),
    y: Math.round(y),
    normalizedX,
    normalizedY,
    radius,
    quadrant,
    mode: desktopPos ? "floating-desktop" : "docked-window",
    overMainWindow: desktopPos ? desktopPos.overMainWindow : true,
    dragging: desktopPos ? desktopPos.dragging : false,
  };
}

function rectCircleDistance(
  cx: number,
  cy: number,
  rect: {
    readonly left: number;
    readonly top: number;
    readonly right: number;
    readonly bottom: number;
  },
): number {
  const nearestX = Math.max(rect.left, Math.min(cx, rect.right));
  const nearestY = Math.max(rect.top, Math.min(cy, rect.bottom));
  return Math.hypot(cx - nearestX, cy - nearestY);
}

function rectOverlapArea(
  a: {
    readonly left: number;
    readonly top: number;
    readonly right: number;
    readonly bottom: number;
  },
  b: {
    readonly left: number;
    readonly top: number;
    readonly right: number;
    readonly bottom: number;
  },
): number {
  const ox = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
  const oy = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
  return ox * oy;
}

function compassDirection(dx: number, dy: number): string {
  const angle = (Math.atan2(dy, dx) * 180) / Math.PI;
  if (angle >= -22.5 && angle < 22.5) return "right";
  if (angle >= 22.5 && angle < 67.5) return "below-right";
  if (angle >= 67.5 && angle < 112.5) return "below";
  if (angle >= 112.5 && angle < 157.5) return "below-left";
  if (angle >= 157.5 || angle < -157.5) return "left";
  if (angle >= -157.5 && angle < -112.5) return "above-left";
  if (angle >= -112.5 && angle < -67.5) return "above";
  return "above-right";
}

function scoreOrbSpotPenalty(
  x: number,
  y: number,
  radius: number,
  nodes: ReadonlyArray<A11yNodeGeometry>,
  avoidRects: ReadonlyArray<{
    readonly left: number;
    readonly top: number;
    readonly right: number;
    readonly bottom: number;
  }>,
): number {
  const orbBox = {
    left: x - radius,
    top: y - radius,
    right: x + radius,
    bottom: y + radius,
  };
  let penalty = 0;

  for (const avoid of avoidRects) {
    const dist = rectCircleDistance(x, y, avoid);
    if (dist < radius + 36) {
      penalty += 80 + (radius + 36 - dist) * 2;
    }
  }

  for (const node of nodes) {
    if (node.isContainer) continue;
    const overlap = rectOverlapArea(orbBox, node.rect);
    if (overlap <= 0) continue;
    const nodeArea = Math.max(1, node.rect.width * node.rect.height);
    const frac = Math.min(1, overlap / Math.min(nodeArea, radius * radius * 4));
    penalty += (node.interactive ? 14 : 7) * (0.4 + frac);
  }
  return penalty;
}

function findBestOpenSpots(
  nodes: ReadonlyArray<A11yNodeGeometry>,
  radius: number,
  avoidRects: ReadonlyArray<{
    readonly left: number;
    readonly top: number;
    readonly right: number;
    readonly bottom: number;
  }> = [],
  currentPos?: { readonly x: number; readonly y: number },
): ReadonlyArray<OrbOpenSpot> {
  const w = Math.max(240, window.innerWidth);
  const h = Math.max(200, window.innerHeight);
  const candidates: ReadonlyArray<{
    readonly label: string;
    readonly x: number;
    readonly y: number;
  }> = [
    { label: "top-right", x: w - 72, y: 78 },
    { label: "bottom-right", x: w - 72, y: h - 92 },
    { label: "mid-right", x: w - 68, y: Math.round(h * 0.46) },
    { label: "top-left", x: 74, y: 78 },
    { label: "bottom-left", x: 74, y: h - 92 },
    { label: "upper-center-right", x: Math.round(w * 0.78), y: 84 },
    { label: "lower-center-right", x: Math.round(w * 0.78), y: h - 88 },
    { label: "mid-left", x: 74, y: Math.round(h * 0.48) },
    { label: "top-center", x: Math.round(w * 0.5), y: 68 },
    { label: "bottom-center", x: Math.round(w * 0.5), y: h - 74 },
  ];

  const scored = candidates.map((c) => {
    const clamped = clampOrbPosition(c.x, c.y);
    let penalty = scoreOrbSpotPenalty(clamped.x, clamped.y, radius, nodes, avoidRects);
    // Prefer moving at least a little bit away when choosing an out-of-the-way spot from current position.
    if (currentPos) {
      const movedDist = Math.hypot(clamped.x - currentPos.x, clamped.y - currentPos.y);
      if (movedDist < 90) penalty += 18;
    }
    return {
      label: c.label,
      x: Math.round(clamped.x),
      y: Math.round(clamped.y),
      normalizedX: Math.round((clamped.x / w) * 100) / 100,
      normalizedY: Math.round((clamped.y / h) * 100) / 100,
      clear: penalty < 8,
      penalty,
    };
  });

  scored.sort((a, b) => a.penalty - b.penalty);
  return scored.slice(0, 4).map(({ penalty: _p, ...spot }) => spot);
}

/**
 * Smoothly scoots Orb to the clearest open corner/edge if its live position overlaps any
 * generated artifact rect (such as a visual card, summary, diagram, or neon drawing).
 */
export function scootOrbClearOfRects(
  avoidRects: ReadonlyArray<{
    readonly left: number;
    readonly top: number;
    readonly right: number;
    readonly bottom: number;
  }>,
  margin = 24,
): boolean {
  if (typeof window === "undefined" || avoidRects.length === 0) return false;
  const current = getLiveOrbSpatialPosition();
  const w = window.innerWidth;
  const h = window.innerHeight;
  // Already floating outside the main window; no need to pull Orb back inside.
  if (
    current.mode === "floating-desktop" &&
    (current.x < -current.radius ||
      current.x > w + current.radius ||
      current.y < -current.radius ||
      current.y > h + current.radius)
  ) {
    return false;
  }

  const orbLeft = current.x - current.radius - margin;
  const orbTop = current.y - current.radius - margin;
  const orbRight = current.x + current.radius + margin;
  const orbBottom = current.y + current.radius + margin;

  const overlaps = avoidRects.some(
    (r) =>
      r.right > r.left &&
      r.bottom > r.top &&
      orbRight > r.left &&
      orbLeft < r.right &&
      orbBottom > r.top &&
      orbTop < r.bottom,
  );
  if (!overlaps) return false;

  const spots = findBestOpenSpots(lastA11yNodes, current.radius, avoidRects, {
    x: current.x,
    y: current.y,
  });
  const chosen = spots[0];
  if (!chosen) return false;
  useLiveVoiceStore.getState().setOrbPosition(chosen.x, chosen.y, true);
  return true;
}

function computeOrbSpatialContext(nodes: ReadonlyArray<A11yNodeGeometry>): OrbSpatialContext {
  const position = getLiveOrbSpatialPosition();
  const { x, y, radius } = position;
  const orbBox = {
    left: x - radius,
    top: y - radius,
    right: x + radius,
    bottom: y + radius,
  };
  const orbArea = Math.max(1, Math.PI * radius * radius);

  const underneathCandidates: Array<OrbSpatialItem & { readonly priority: number }> = [];
  const nearbyCandidates: Array<OrbSpatialItem & { readonly rawDist: number }> = [];

  if (position.overMainWindow) {
    for (const node of nodes) {
      const dist = rectCircleDistance(x, y, node.rect);
      if (dist <= radius) {
        // Skip giant full-viewport wrappers unless nothing specific is underneath
        const nodeArea = Math.max(1, node.rect.width * node.rect.height);
        const viewportArea = Math.max(1, window.innerWidth * window.innerHeight);
        if (node.isContainer && nodeArea > viewportArea * 0.35) continue;
        const overlap = rectOverlapArea(orbBox, node.rect);
        const overlapPercent = Math.min(
          100,
          Math.round((overlap / Math.min(nodeArea, orbArea)) * 100),
        );
        underneathCandidates.push({
          ref: node.ref,
          role: node.role,
          name: node.name || node.role,
          interactive: node.interactive,
          overlapPercent,
          priority: (node.interactive ? 100 : node.isContainer ? 10 : 55) + overlapPercent,
        });
      } else if (dist <= 220 && !node.isContainer) {
        const cx = (node.rect.left + node.rect.right) / 2;
        const cy = (node.rect.top + node.rect.bottom) / 2;
        nearbyCandidates.push({
          ref: node.ref,
          role: node.role,
          name: node.name || node.role,
          interactive: node.interactive,
          distancePx: Math.round(dist - radius),
          direction: compassDirection(cx - x, cy - y),
          rawDist: dist,
        });
      }
    }
  }

  underneathCandidates.sort((a, b) => b.priority - a.priority);
  nearbyCandidates.sort((a, b) => a.rawDist - b.rawDist);

  const underneath = underneathCandidates.slice(0, 6).map(({ priority: _p, ...item }) => item);
  const nearby = nearbyCandidates.slice(0, 8).map(({ rawDist: _d, ...item }) => item);

  const avoidRects: Array<{ left: number; top: number; right: number; bottom: number }> = [];
  if (document.activeElement instanceof HTMLElement && !isInsideLiveVoice(document.activeElement)) {
    const r = document.activeElement.getBoundingClientRect();
    if (r.width > 4 && r.height > 4) {
      avoidRects.push({ left: r.left, top: r.top, right: r.right, bottom: r.bottom });
    }
  }
  const activeSpotlight = useLiveVoiceStore.getState().spotlight;
  if (activeSpotlight) {
    const r = activeSpotlight.rect;
    avoidRects.push({
      left: r.left,
      top: r.top,
      right: r.left + r.width,
      bottom: r.top + r.height,
    });
  }

  const openSpots = findBestOpenSpots(nodes, radius, avoidRects);

  return {
    position,
    obscuring: underneath.length > 0,
    underneath,
    nearby,
    openSpots,
  };
}

function orbPointBesideRect(rect: DOMRect): { readonly x: number; readonly y: number } {
  const gap = 74;
  const radius = 52;
  const targetBox = {
    left: rect.left - 8,
    top: rect.top - 8,
    right: rect.right + 8,
    bottom: rect.bottom + 8,
  };
  const midY = rect.top + Math.min(rect.height / 2, 120);
  const midX = rect.left + Math.min(rect.width / 2, 160);
  const rawCandidates = [
    { x: rect.right + gap, y: midY },
    { x: rect.left - gap, y: midY },
    { x: rect.right + gap, y: rect.top - 36 },
    { x: rect.left - gap, y: rect.top - 36 },
    { x: midX, y: rect.top - gap },
    { x: midX, y: rect.bottom + gap },
  ];

  let best = clampOrbPosition(rect.right + gap, midY);
  let bestScore = Number.POSITIVE_INFINITY;

  for (const raw of rawCandidates) {
    const clamped = clampOrbPosition(raw.x, raw.y);
    const clampedShift = Math.hypot(clamped.x - raw.x, clamped.y - raw.y);
    const targetDist = rectCircleDistance(clamped.x, clamped.y, targetBox);
    const overlapsTarget = targetDist < radius ? (radius - targetDist) * 10 + 400 : 0;
    const clutterPenalty = scoreOrbSpotPenalty(clamped.x, clamped.y, radius, lastA11yNodes, []);
    const score = overlapsTarget + clampedShift * 2.5 + clutterPenalty;
    if (score < bestScore) {
      bestScore = score;
      best = clamped;
    }
  }
  return best;
}

function resolveA11yScopeRoot(scope?: string): HTMLElement | null {
  const normalized = scope?.trim().toLowerCase();
  if (!normalized || normalized === "all") return document.body;

  const directRef = elementRegistry.get(scope!.trim())?.deref();
  if (directRef && isVisibleElement(directRef)) return directRef;

  if (normalized === "dialog") {
    const dialogs = Array.from(
      document.querySelectorAll<HTMLElement>("[role='dialog'], [role='alertdialog'], dialog[open]"),
    ).filter(isVisibleElement);
    return dialogs.at(-1) ?? document.body;
  }

  if (normalized === "main") {
    const main = document.querySelector<HTMLElement>("main");
    if (main && isVisibleElement(main)) return main;
  }

  if (normalized === "right-panel") {
    const rightPanel = document.querySelector<HTMLElement>("[data-right-panel]");
    if (rightPanel && isVisibleElement(rightPanel)) return rightPanel;
  }

  return findLandmarkElement(normalized) ?? document.body;
}

function inspectUiContext(
  routeContext: LiveVoiceRouteContext,
  options?: {
    readonly scope?: string | undefined;
    readonly maxChars?: number | undefined;
    readonly maxNodes?: number | undefined;
  },
): {
  readonly route: string;
  readonly project: { readonly id: string; readonly title: string } | null;
  readonly thread: { readonly id: string; readonly title: string } | null;
  readonly viewport: { readonly width: number; readonly height: number };
  readonly scope: string;
  readonly focusedElement: string | null;
  readonly openDialogs: ReadonlyArray<string>;
  readonly scrollRegions: ReadonlyArray<{
    readonly targetId: string;
    readonly region: string;
    readonly scrollPercent: number;
    readonly canScrollUp: boolean;
    readonly canScrollDown: boolean;
  }>;
  readonly orbSpatial: OrbSpatialContext;
  readonly activeDrawingsCount: number;
  readonly accessibilityTree: string;
  readonly nodeCount: number;
  readonly truncated: boolean;
} {
  // Resolve scope before clearing elementRegistry so `scope: "ui-N"` works.
  const scopeRoot = resolveA11yScopeRoot(options?.scope);

  elementRegistry.clear();
  const elementToRef = new WeakMap<HTMLElement, string>();
  let counter = 1;
  const register = (el: HTMLElement) => {
    const existing = elementToRef.get(el);
    if (existing) return existing;
    const id = `ui-${counter++}`;
    elementToRef.set(el, id);
    elementRegistry.set(id, new WeakRef(el));
    return id;
  };

  const a11y = buildAccessibilityTree({
    root: scopeRoot,
    ...(options?.maxChars !== undefined ? { maxChars: options.maxChars } : {}),
    ...(options?.maxNodes !== undefined ? { maxNodes: options.maxNodes } : {}),
    registerRef: register,
  });
  lastA11yNodes = a11y.nodes;

  const scrollRegions: Array<{
    readonly targetId: string;
    readonly region: string;
    readonly scrollPercent: number;
    readonly canScrollUp: boolean;
    readonly canScrollDown: boolean;
  }> = [];

  for (const el of Array.from(document.querySelectorAll<HTMLElement>("*"))) {
    if (scrollRegions.length >= 8) break;
    if (!isScrollableElement(el)) continue;
    const maxScroll = Math.max(1, el.scrollHeight - el.clientHeight);
    scrollRegions.push({
      targetId: register(el),
      region: classifyScrollRegion(el),
      scrollPercent: Math.round((el.scrollTop / maxScroll) * 100),
      canScrollUp: el.scrollTop > 4,
      canScrollDown: el.scrollTop < maxScroll - 4,
    });
  }

  const orbSpatial = computeOrbSpatialContext(a11y.nodes);

  return {
    route: routeContext.pathname,
    project: routeContext.projectId
      ? { id: routeContext.projectId, title: routeContext.projectTitle ?? routeContext.projectId }
      : null,
    thread: routeContext.threadId
      ? { id: routeContext.threadId, title: routeContext.threadTitle ?? routeContext.threadId }
      : null,
    viewport: { width: window.innerWidth, height: window.innerHeight },
    scope: options?.scope?.trim() || "all",
    focusedElement: a11y.focusedSummary,
    openDialogs: a11y.openDialogs,
    scrollRegions,
    orbSpatial,
    activeDrawingsCount: useLiveVoiceStore.getState().drawings.length,
    accessibilityTree: a11y.tree,
    nodeCount: a11y.nodeCount,
    truncated: a11y.truncated,
  };
}

export function buildUiContextSummary(routeContext: LiveVoiceRouteContext): string {
  const snapshot = inspectUiContext(routeContext, { maxChars: 4_500, maxNodes: 140 });
  const { orbSpatial } = snapshot;
  const spatialSummary = [
    `Orb position: ${orbSpatial.position.quadrant} (${orbSpatial.position.x},${orbSpatial.position.y} / ${orbSpatial.position.mode}${orbSpatial.position.overMainWindow ? "" : ", outside T3 window"})`,
    orbSpatial.underneath.length > 0
      ? `Currently sitting over: ${orbSpatial.underneath
          .slice(0, 3)
          .map((u) => `${u.role} "${u.name}" [${u.ref}]`)
          .join(", ")}`
      : "Not obscuring any UI controls",
    orbSpatial.nearby.length > 0
      ? `Nearby: ${orbSpatial.nearby
          .slice(0, 4)
          .map((n) => `${n.role} "${n.name}" [${n.ref}] (${n.direction}, ${n.distancePx}px)`)
          .join(", ")}`
      : null,
  ]
    .filter(Boolean)
    .join(" | ");

  const header = [
    `Route: ${snapshot.route}`,
    snapshot.project ? `Active project: ${snapshot.project.title} (${snapshot.project.id})` : null,
    snapshot.thread ? `Active thread: ${snapshot.thread.title} (${snapshot.thread.id})` : null,
    snapshot.focusedElement ? `Focused: ${snapshot.focusedElement}` : null,
    snapshot.openDialogs.length > 0 ? `Open dialogs: ${snapshot.openDialogs.join(", ")}` : null,
    snapshot.scrollRegions.length > 0
      ? `Scrollable regions: ${snapshot.scrollRegions
          .map((r) => `${r.region}[${r.targetId}]@${r.scrollPercent}%`)
          .join(", ")}`
      : null,
  ]
    .filter(Boolean)
    .join(" | ");

  const lines = [header, spatialSummary];
  if (snapshot.accessibilityTree) {
    lines.push(`Accessibility tree (visible in T3 Code):\n${snapshot.accessibilityTree}`);
  }
  return lines.join("\n");
}

function resolveScrollContainer(region?: string): HTMLElement | null {
  if (region) {
    const direct = elementRegistry.get(region.trim())?.deref();
    if (direct && isScrollableElement(direct)) return direct;
  }

  const normalized = (region ?? "chat").trim().toLowerCase();
  const allScrollable = Array.from(document.querySelectorAll<HTMLElement>("*")).filter(
    isScrollableElement,
  );

  if (normalized === "sidebar") {
    return allScrollable.find((el) => classifyScrollRegion(el) === "sidebar") ?? null;
  }
  if (normalized === "right-panel" || normalized === "diff" || normalized === "files") {
    return allScrollable.find((el) => classifyScrollRegion(el) === "right-panel") ?? null;
  }
  if (normalized === "chat" || normalized === "messages" || normalized === "main") {
    const chatContainers = allScrollable.filter((el) => classifyScrollRegion(el) === "chat");
    // Prefer the largest scrollable chat/main area.
    chatContainers.sort((a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight);
    return chatContainers[0] ?? allScrollable[0] ?? null;
  }

  const element = resolveUiElement(normalized);
  if (element) {
    let cursor: HTMLElement | null = element;
    while (cursor) {
      if (isScrollableElement(cursor)) return cursor;
      cursor = cursor.parentElement;
    }
  }

  allScrollable.sort((a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight);
  return allScrollable[0] ?? null;
}

const VALID_MOODS = new Set<LiveVoiceMood>([
  "curious",
  "excited",
  "thinking",
  "happy",
  "focused",
  "celebrating",
  "calm",
]);

function parseMood(value: unknown): LiveVoiceMood | null {
  return typeof value === "string" && VALID_MOODS.has(value as LiveVoiceMood)
    ? (value as LiveVoiceMood)
    : null;
}

const VALID_DANCES = new Set<LiveVoiceDance>([
  "bounce",
  "pulsate",
  "spin",
  "wiggle",
  "orbit",
  "celebrate",
]);

function parseDance(value: unknown): LiveVoiceDance | null {
  return typeof value === "string" && VALID_DANCES.has(value as LiveVoiceDance)
    ? (value as LiveVoiceDance)
    : null;
}

function setNativeControlValue(
  el: HTMLInputElement | HTMLTextAreaElement,
  nextValue: string,
): void {
  const proto =
    el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const descriptor = Object.getOwnPropertyDescriptor(proto, "value");
  if (descriptor?.set) {
    descriptor.set.call(el, nextValue);
  } else {
    el.value = nextValue;
  }
}

function typeIntoElement(
  el: HTMLElement,
  text: string,
  options?: { readonly append?: boolean; readonly submit?: boolean },
): boolean {
  el.focus();
  const append = options?.append === true;
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    const nextValue = append ? `${el.value}${text}` : text;
    setNativeControlValue(el, nextValue);
    el.dispatchEvent(
      new InputEvent("input", {
        bubbles: true,
        cancelable: true,
        inputType: "insertText",
        data: text,
      }),
    );
    el.dispatchEvent(new Event("change", { bubbles: true }));
  } else if (el.getAttribute("contenteditable") === "true" || el.isContentEditable) {
    if (!append) {
      const sel = window.getSelection();
      if (sel) {
        const range = document.createRange();
        range.selectNodeContents(el);
        sel.removeAllRanges();
        sel.addRange(range);
      }
    }
    const inserted =
      typeof document.execCommand === "function" && document.execCommand("insertText", false, text);
    if (!inserted) {
      el.textContent = append ? `${el.textContent ?? ""}${text}` : text;
      el.dispatchEvent(
        new InputEvent("input", {
          bubbles: true,
          cancelable: true,
          inputType: "insertText",
          data: text,
        }),
      );
    }
  } else {
    return false;
  }

  if (options?.submit) {
    dispatchKeyOnElement(el, "Enter");
    if (el instanceof HTMLInputElement && el.form) {
      el.form.requestSubmit();
    }
  }
  return true;
}

function dispatchKeyOnElement(el: HTMLElement, rawKey: string): void {
  const key = rawKey.trim() || "Enter";
  const code =
    key === "Enter"
      ? "Enter"
      : key === "Escape"
        ? "Escape"
        : key === "Tab"
          ? "Tab"
          : key === " " || key.toLowerCase() === "space"
            ? "Space"
            : key === "Backspace"
              ? "Backspace"
              : key.startsWith("Arrow")
                ? key
                : key.length === 1
                  ? `Key${key.toUpperCase()}`
                  : key;
  const normalizedKey = key.toLowerCase() === "space" ? " " : key;
  el.focus();
  const init: KeyboardEventInit = {
    key: normalizedKey,
    code,
    bubbles: true,
    cancelable: true,
  };
  el.dispatchEvent(new KeyboardEvent("keydown", init));
  el.dispatchEvent(new KeyboardEvent("keypress", init));
  el.dispatchEvent(new KeyboardEvent("keyup", init));
}

const VALID_DRAWING_COLORS = new Set<LiveVoiceDrawingColor>([
  "red",
  "orange",
  "yellow",
  "green",
  "cyan",
  "blue",
  "violet",
  "pink",
  "gold",
  "mint",
  "orchid",
  "moonlight",
]);

const VALID_WHISTLE_PRESETS = new Set<OrbWhistlePreset>([
  "hello",
  "curious",
  "excited",
  "eureka",
  "happy_chirp",
  "thinking",
  "celebrate",
  "sigh",
  "goodbye",
  "mystery",
]);

const VALID_DOODLES = new Set<LiveVoiceDoodleKind>([
  "star",
  "heart",
  "burst",
  "check",
  "paw",
  "exclamation",
  "question",
  "smiley",
]);

function parseDrawingColor(value: unknown): LiveVoiceDrawingColor {
  if (typeof value === "string" && VALID_DRAWING_COLORS.has(value as LiveVoiceDrawingColor)) {
    return value as LiveVoiceDrawingColor;
  }
  return "cyan";
}

function parseDoodleKind(value: unknown): LiveVoiceDoodleKind {
  if (typeof value === "string" && VALID_DOODLES.has(value as LiveVoiceDoodleKind)) {
    return value as LiveVoiceDoodleKind;
  }
  return "star";
}

function toViewportCoord(val: number, maxDim: number): number {
  if (val >= 0 && val <= 1) return Math.round(val * maxDim);
  return Math.round(val);
}

function resolveAnchorOrPoint(spec: unknown): {
  readonly point: { readonly x: number; readonly y: number };
  readonly element: WeakRef<HTMLElement> | null;
} | null {
  if (typeof spec === "string") {
    const trimmed = spec.trim();
    if (!trimmed) return null;
    if (trimmed.toLowerCase() === "orb") {
      const orbPos = getLiveOrbSpatialPosition();
      return { point: { x: orbPos.x, y: orbPos.y }, element: null };
    }
    const el = resolveUiElement(trimmed);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return {
      point: { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) },
      element: new WeakRef(el),
    };
  }
  if (spec && typeof spec === "object") {
    const obj = spec as Record<string, unknown>;
    const x = asNumber(obj.x);
    const y = asNumber(obj.y);
    if (x !== undefined && y !== undefined) {
      return {
        point: {
          x: toViewportCoord(x, window.innerWidth),
          y: toViewportCoord(y, window.innerHeight),
        },
        element: null,
      };
    }
  }
  return null;
}

function parseDrawingStrokeInput(
  raw: Record<string, unknown>,
  index: number,
): LiveVoiceDrawingStroke | null {
  const shapeRaw = asString(raw.shape)?.toLowerCase() ?? "circle";
  const allowedShapes = new Set([
    "circle",
    "ellipse",
    "box",
    "underline",
    "arrow",
    "line",
    "curve",
    "polygon",
    "path",
    "doodle",
    "note",
  ]);
  const shape = (
    allowedShapes.has(shapeRaw) ? shapeRaw : "circle"
  ) as LiveVoiceDrawingStroke["shape"];
  const color = parseDrawingColor(raw.color);
  const strokeWidth = Math.min(6, Math.max(1.5, asNumber(raw.strokeWidth) ?? 2.6));
  const roughness = Math.min(3.5, Math.max(0.4, asNumber(raw.roughness) ?? 1.7));
  const fill = raw.fill === true;
  const label = asString(raw.label);
  const targetStr = asString(raw.target);
  const targetEl = targetStr ? resolveUiElement(targetStr) : null;

  const explicitX = asNumber(raw.x);
  const explicitY = asNumber(raw.y);
  const explicitW = asNumber(raw.width);
  const explicitH = asNumber(raw.height);
  const explicitSize = asNumber(raw.size);
  const explicitRadius = asNumber(raw.radius);
  const minDim = Math.min(window.innerWidth, window.innerHeight);
  const sizePx =
    explicitSize !== undefined
      ? toViewportCoord(explicitSize, minDim)
      : explicitRadius !== undefined
        ? toViewportCoord(explicitRadius, minDim) * 2
        : undefined;

  let rect: { left: number; top: number; width: number; height: number } | undefined;
  if (targetEl) {
    targetEl.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "nearest" });
    const r = targetEl.getBoundingClientRect();
    if (
      shape === "doodle" &&
      (sizePx !== undefined || explicitW !== undefined || explicitH !== undefined)
    ) {
      const w =
        explicitW !== undefined
          ? toViewportCoord(explicitW, window.innerWidth)
          : (sizePx ?? r.width);
      const h =
        explicitH !== undefined
          ? toViewportCoord(explicitH, window.innerHeight)
          : (sizePx ?? r.height);
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      rect = { left: cx - w / 2, top: cy - h / 2, width: w, height: h };
    } else {
      rect = { left: r.left, top: r.top, width: r.width, height: r.height };
    }
  } else if (
    explicitX !== undefined ||
    explicitY !== undefined ||
    sizePx !== undefined ||
    explicitW !== undefined ||
    explicitH !== undefined
  ) {
    const cx =
      explicitX !== undefined
        ? toViewportCoord(explicitX, window.innerWidth)
        : Math.round(window.innerWidth * 0.5);
    const cy =
      explicitY !== undefined
        ? toViewportCoord(explicitY, window.innerHeight)
        : Math.round(window.innerHeight * 0.46);
    const defaultDim = shape === "doodle" ? 88 : 110;
    const w =
      explicitW !== undefined
        ? toViewportCoord(explicitW, window.innerWidth)
        : (sizePx ?? defaultDim);
    const h =
      explicitH !== undefined
        ? toViewportCoord(explicitH, window.innerHeight)
        : (sizePx ?? (shape === "doodle" || shape === "circle" ? w : 72));
    rect = { left: cx - w / 2, top: cy - h / 2, width: w, height: h };
  }

  const fromResolved = resolveAnchorOrPoint(raw.from ?? (shape === "arrow" ? "orb" : undefined));
  const toResolved = resolveAnchorOrPoint(raw.to ?? targetStr);

  let points: Array<readonly [number, number]> | undefined;
  if (Array.isArray(raw.points)) {
    const parsed: Array<readonly [number, number]> = [];
    for (const pt of raw.points) {
      if (Array.isArray(pt) && pt.length >= 2) {
        const px = asNumber(pt[0]);
        const py = asNumber(pt[1]);
        if (px !== undefined && py !== undefined) {
          parsed.push([
            toViewportCoord(px, window.innerWidth),
            toViewportCoord(py, window.innerHeight),
          ]);
        }
      } else if (pt && typeof pt === "object") {
        const o = pt as Record<string, unknown>;
        const px = asNumber(o.x);
        const py = asNumber(o.y);
        if (px !== undefined && py !== undefined) {
          parsed.push([
            toViewportCoord(px, window.innerWidth),
            toViewportCoord(py, window.innerHeight),
          ]);
        }
      }
    }
    if (parsed.length >= 2) points = parsed;
  }

  const svgPath = asString(raw.svgPath ?? raw.path);

  // Validate required geometry per shape
  if (
    (shape === "circle" || shape === "ellipse" || shape === "box" || shape === "underline") &&
    !rect
  ) {
    return null;
  }
  if ((shape === "arrow" || shape === "line") && (!fromResolved || !toResolved)) {
    return null;
  }
  if ((shape === "curve" || shape === "polygon") && (!points || points.length < 2)) {
    return null;
  }
  if (shape === "path" && !svgPath) {
    return null;
  }
  if (shape === "note" && !label) {
    return null;
  }

  return {
    id: `sketch-${Date.now()}-${index}-${Math.random().toString(36).slice(2, 6)}`,
    seed: Math.floor(Math.random() * 1_000_000) + 1,
    shape,
    color,
    strokeWidth,
    roughness,
    fill,
    ...(label ? { label } : {}),
    ...(shape === "doodle" ? { doodle: parseDoodleKind(raw.doodle) } : {}),
    ...(rect ? { rect } : {}),
    ...(targetEl ? { targetElement: new WeakRef(targetEl) } : {}),
    ...(fromResolved ? { from: fromResolved.point, fromElement: fromResolved.element } : {}),
    ...(toResolved ? { to: toResolved.point, toElement: toResolved.element } : {}),
    ...(points ? { points } : {}),
    ...(svgPath ? { svgPath } : {}),
    createdAt: Date.now(),
  };
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function resolveOptionalElementPoint(spec: string | undefined): {
  readonly x: number;
  readonly y: number;
} | null {
  if (!spec) return null;
  const resolved = resolveAnchorOrPoint(spec);
  return resolved ? resolved.point : null;
}

async function evaluateExpressionFromToolArgs(
  args: Record<string, unknown>,
): Promise<
  | { readonly ok: true; readonly track: OrbExpressionTrack }
  | { readonly ok: false; readonly error: string }
> {
  const script = asString(args.script);
  if (!script) {
    return {
      ok: false,
      error:
        "script is required: pass a JS expression or function body returning { dx, dy, hueShift, scale, stretchX, stretchY, tilt, lobes, lobeDepth, ringCount, ringOpacity, ... } for progress t in 0..1.",
    };
  }
  const vw = Math.max(320, window.innerWidth);
  const vh = Math.max(240, window.innerHeight);
  const orb = getLiveOrbSpatialPosition();
  const targetPoint = resolveOptionalElementPoint(asString(args.target));
  let endGoal: { readonly x: number; readonly y: number } | null = null;
  const endTarget = asString(args.endTarget);
  if (endTarget) {
    endGoal = resolveOptionalElementPoint(endTarget);
  }
  const endX = asNumber(args.endX);
  const endY = asNumber(args.endY);
  if (endGoal === null && endX !== undefined && endY !== undefined) {
    endGoal = {
      x: toViewportCoord(endX, vw),
      y: toViewportCoord(endY, vh),
    };
  }
  const durationSeconds = asNumber(args.durationSeconds);
  const returnToStart = args.returnToStart === true;

  try {
    const track = await evaluateOrbExpression({
      script,
      ...(durationSeconds !== undefined ? { durationSeconds } : {}),
      width: vw,
      height: vh,
      start: { x: orb.x, y: orb.y },
      target: targetPoint,
      endGoal,
      returnToStart,
      space: "viewport",
    });
    return { ok: true, track };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function executeClientRealtimeTool(
  name: string,
  args: Record<string, unknown>,
  deps: {
    readonly router: AnyRouter;
    readonly getRouteContext: () => LiveVoiceRouteContext;
  },
): Promise<{
  readonly ok: boolean;
  readonly result: unknown;
  readonly previewImage?: { readonly dataUrl: string; readonly caption: string };
}> {
  const store = useLiveVoiceStore.getState();

  switch (name) {
    case "get_ui_context": {
      const scope = asString(args.scope);
      return { ok: true, result: inspectUiContext(deps.getRouteContext(), { scope }) };
    }

    case "set_orb_mood": {
      const mood = parseMood(args.mood);
      if (!mood) return { ok: false, result: { error: "Unknown mood." } };
      store.setMood(mood);
      return { ok: true, result: { mood } };
    }

    case "dance_orb": {
      const dance = parseDance(args.dance);
      if (!dance) {
        return {
          ok: false,
          result: { error: "dance must be bounce, pulsate, spin, wiggle, orbit, or celebrate." },
        };
      }
      const durationSec = Math.min(7, Math.max(1.5, asNumber(args.durationSeconds) ?? 3.4));
      const durationMs = Math.round(durationSec * 1000);
      const roam = args.roam === true || dance === "orbit";
      store.triggerDance(dance, durationMs);
      if (dance === "celebrate") {
        store.setMood("celebrating");
      } else if (dance === "bounce" && store.mood === "calm") {
        store.setMood("excited");
      }
      if (roam) {
        const origin = store.orbPosition;
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        const dirX = origin.x > vw / 2 ? -1 : 1;
        const dirY = origin.y > vh / 2 ? -1 : 1;
        const waypoints =
          dance === "orbit"
            ? [
                { x: origin.x + dirX * 150, y: origin.y + dirY * 110 },
                { x: origin.x + dirX * 240, y: origin.y - dirY * 20 },
                { x: origin.x + dirX * 90, y: origin.y + dirY * 150 },
                { x: origin.x, y: origin.y },
              ]
            : [
                { x: origin.x + dirX * 110, y: origin.y - 95 },
                { x: origin.x + dirX * 200, y: origin.y - 30 },
                { x: origin.x + dirX * 95, y: origin.y - 110 },
                { x: origin.x, y: origin.y },
              ];
        const stepMs = Math.max(450, Math.floor(durationMs / waypoints.length));
        waypoints.forEach((point, idx) => {
          window.setTimeout(() => {
            const currentState = useLiveVoiceStore.getState();
            if (currentState.phase !== "active") return;
            currentState.setOrbPosition(point.x, point.y, true);
          }, idx * stepMs);
        });
      }
      return { ok: true, result: { dance, roam, durationSeconds: durationSec } };
    }

    case "express_orb": {
      const evaluated = await evaluateExpressionFromToolArgs(args);
      if (!evaluated.ok) {
        return { ok: false, result: { error: evaluated.error } };
      }
      const { track } = evaluated;
      store.triggerExpression(track);

      let trailDrawn = false;
      if (args.drawTrail === true && track.frames.length >= 2) {
        const stride = Math.max(1, Math.floor(track.frames.length / 26));
        const pts: Array<readonly [number, number]> = [];
        for (let i = 0; i < track.frames.length; i += stride) {
          const f = track.frames[i]!;
          pts.push([Math.round(f.x), Math.round(f.y)]);
        }
        const last = track.frames[track.frames.length - 1]!;
        pts.push([Math.round(last.x), Math.round(last.y)]);
        const trailColor = parseDrawingColor(args.trailColor ?? "gold");
        store.addDrawings(
          [
            {
              id: `trail-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
              seed: Math.floor(Math.random() * 1_000_000) + 1,
              shape: "curve",
              color: trailColor,
              strokeWidth: 3.2,
              roughness: 1.9,
              fill: false,
              points: pts,
              createdAt: Date.now(),
            },
          ],
          false,
        );
        trailDrawn = true;
      }

      const first = track.frames[0]!;
      const last = track.frames[track.frames.length - 1]!;
      return {
        ok: true,
        result: {
          durationMs: track.durationMs,
          frameCount: track.frames.length,
          start: { x: Math.round(first.x), y: Math.round(first.y) },
          end: { x: Math.round(last.x), y: Math.round(last.y) },
          trailDrawn,
        },
      };
    }

    case "preview_orb_expression": {
      const evaluated = await evaluateExpressionFromToolArgs(args);
      if (!evaluated.ok) {
        return { ok: false, result: { error: evaluated.error } };
      }
      const { track } = evaluated;
      const frameCount = asNumber(args.frameCount);
      const preview = renderOrbExpressionPreview({
        track,
        mood: store.mood,
        viewportWidth: Math.max(320, window.innerWidth),
        viewportHeight: Math.max(240, window.innerHeight),
        ...(frameCount !== undefined ? { frameCount } : {}),
      });
      if (!preview) {
        return { ok: false, result: { error: "Could not render offscreen orb preview." } };
      }
      const first = track.frames[0]!;
      const last = track.frames[track.frames.length - 1]!;
      return {
        ok: true,
        result: {
          previewSent: true,
          durationMs: track.durationMs,
          frameCount: Math.min(8, Math.max(4, Math.round(frameCount ?? 6))),
          imageSize: { width: preview.width, height: preview.height, bytes: preview.byteLength },
          start: { x: Math.round(first.x), y: Math.round(first.y) },
          end: { x: Math.round(last.x), y: Math.round(last.y) },
          note: "Look at the rendered storyboard image attached to see your keyframes and smooth motion path. Refine the script or call express_orb to perform it live.",
        },
        previewImage: {
          dataUrl: preview.dataUrl,
          caption:
            "[Orb self-preview: rendered storyboard keyframes and viewport motion path for your proposed express_orb animation script. Inspect how your colors, shape, rings, and trajectory look.]",
        },
      };
    }

    case "whistle_orb": {
      const sheet = asString(args.sheet) ?? asString(args.abc) ?? asString(args.score);
      const bpm = asNumber(args.bpm);
      const patchRaw = asString(args.patch)?.toLowerCase();
      const patch: OrbSynthPatch | undefined =
        patchRaw === "analog" ||
        patchRaw === "whistle" ||
        patchRaw === "bell" ||
        patchRaw === "pluck" ||
        patchRaw === "pad"
          ? patchRaw
          : undefined;
      const presetRaw = asString(args.preset)?.toLowerCase();
      const preset =
        presetRaw && VALID_WHISTLE_PRESETS.has(presetRaw as OrbWhistlePreset)
          ? (presetRaw as OrbWhistlePreset)
          : undefined;
      let notes: Array<OrbWhistleNoteInput> | undefined;
      if (Array.isArray(args.notes)) {
        notes = [];
        for (const raw of args.notes) {
          if (typeof raw === "string" || typeof raw === "number") {
            notes.push({ note: raw });
          } else if (raw && typeof raw === "object") {
            const obj = raw as Record<string, unknown>;
            const noteVal =
              typeof obj.note === "string" || typeof obj.note === "number" ? obj.note : undefined;
            const freqVal = asNumber(obj.freq);
            const durVal = asNumber(obj.duration);
            const vibVal = asNumber(obj.vibrato);
            const pauseVal = asNumber(obj.pause);
            notes.push({
              ...(noteVal !== undefined ? { note: noteVal } : {}),
              ...(freqVal !== undefined ? { freq: freqVal } : {}),
              ...(durVal !== undefined ? { duration: durVal } : {}),
              ...(typeof obj.glide === "boolean" ? { glide: obj.glide } : {}),
              ...(vibVal !== undefined ? { vibrato: vibVal } : {}),
              ...(pauseVal !== undefined ? { pause: pauseVal } : {}),
            });
          }
        }
      }
      const pitchShift = asNumber(args.pitchShift);
      const tempo = asNumber(args.tempo);
      const shimmer = asNumber(args.shimmer);
      const outcome = playOrbWhistle({
        ...(patch ? { patch } : {}),
        ...(sheet ? { sheet } : {}),
        ...(bpm !== undefined ? { bpm } : {}),
        ...(preset ? { preset } : {}),
        ...(notes && notes.length > 0 ? { notes } : {}),
        ...(pitchShift !== undefined ? { pitchShift } : {}),
        ...(tempo !== undefined ? { tempo } : {}),
        ...(shimmer !== undefined ? { shimmer } : {}),
      });
      return { ok: true, result: outcome };
    }

    case "guide_app_tour": {
      const topic = (asString(args.topic) ?? "overview").toLowerCase();
      const requestedStep = asNumber(args.step);
      const routeContext = deps.getRouteContext();
      // Refresh live DOM accessibility refs so every tour stop links to real visible [ref=ui-N] elements.
      inspectUiContext(routeContext, { maxNodes: 180 });
      const findLiveRef = (landmark: string, fallbackQuery?: string): string | null => {
        const candidate =
          findLandmarkElement(landmark) ?? (fallbackQuery ? resolveUiElement(fallbackQuery) : null);
        if (!candidate) return null;
        for (const [ref, weak] of elementRegistry) {
          const el = weak.deref();
          if (el && (el === candidate || el.contains(candidate) || candidate.contains(el))) {
            return ref;
          }
        }
        return null;
      };

      interface TourStop {
        readonly step: number;
        readonly id: string;
        readonly title: string;
        readonly liveRef: string | null;
        readonly landmark: string;
        readonly talkingPoints: string;
        readonly suggestedAction: string;
      }

      const allStops: ReadonlyArray<TourStop> = [
        {
          step: 1,
          id: "projects_and_threads",
          title: "Projects & Parallel Threads",
          liveRef: findLiveRef("sidebar", "new thread"),
          landmark: "sidebar",
          talkingPoints:
            "Every project in the left sidebar can run multiple coding-agent threads in parallel, and each thread can work in its own isolated git worktree so agents never step on each other.",
          suggestedAction:
            "Call `point_to_element({ target: 'sidebar', label: 'Projects & Threads' })` or circle a project/new-thread button with `draw_on_screen`.",
        },
        {
          step: 2,
          id: "composer_and_models",
          title: "Composer, Models & Providers",
          liveRef: findLiveRef("composer", "ask anything"),
          landmark: "composer",
          talkingPoints:
            "The composer lets you bring your own subscriptions across Claude Code, Codex, Antigravity, Cursor, OpenCode, and more: switch providers/models per thread, attach screenshots, or steer a running agent mid-turn.",
          suggestedAction:
            "Call `point_to_element({ target: 'composer', label: 'Prompt & Model Picker' })` and trace a glowing neon underline or box around the composer.",
        },
        {
          step: 3,
          id: "agents_and_worktrees",
          title: "Subagents, Worktrees & Checkpoints",
          liveRef: findLiveRef("messages") ?? findLiveRef("header"),
          landmark: "messages",
          talkingPoints:
            "Every agent turn captures automatic git checkpoints so you can inspect or rewind edits safely, and orchestrator threads can delegate parallel tasks into isolated git worktrees.",
          suggestedAction:
            "Point to the main conversation timeline or branch selector in the header, and mention checkpoint rewind.",
        },
        {
          step: 4,
          id: "diffs_and_terminals",
          title: "Live Diffs, Built-in Terminal & Browser Preview",
          liveRef: findLiveRef("diff") ?? findLiveRef("terminal") ?? findLiveRef("header"),
          landmark: "diff",
          talkingPoints:
            "Open the side panels to review live git diffs file-by-file, run commands in an integrated terminal, or inspect your running web app in the built-in Browser preview panel.",
          suggestedAction:
            "Highlight the diff/terminal/preview toolbar buttons with `point_to_element` or toggle the diff panel via `interact_ui`.",
        },
        {
          step: 5,
          id: "remote_and_mobile",
          title: "Remote Ready (Web, Tailscale & Mobile)",
          liveRef: findLiveRef("settings", "settings"),
          landmark: "settings",
          talkingPoints:
            "Your desktop host can be controlled remotely from another browser, Tailscale, T3 Connect tunnels, or the iOS/Android mobile app, so you can monitor or steer running agents from your phone.",
          suggestedAction:
            "Offer to navigate to Settings → Connections (`navigate_ui({ destination: 'settings' })`) to show pairing/remote options.",
        },
        {
          step: 6,
          id: "orb_and_voice",
          title: "Orb Voice Companion, Neon Drawings & Shortcuts",
          liveRef: null,
          landmark: "orb",
          talkingPoints:
            "Summon Orb anytime globally with Cmd+Shift+L (Ctrl+Shift+L on Windows/Linux), open the Command Palette with Cmd+K, ask Orb to inspect files, launch background coding threads, draw glowing neon explanations on screen, or whistle sheet music!",
          suggestedAction:
            "Do a celebratory little neon star doodle with `draw_on_screen({ shape: 'doodle', doodle: 'star', color: 'cyan' })` and a cheerful `whistle_orb({ preset: 'celebrate' })`!",
        },
      ];

      const filteredStops =
        topic === "overview"
          ? allStops
          : topic === "shortcuts_and_settings"
            ? allStops.filter((s) => s.id === "remote_and_mobile" || s.id === "orb_and_voice")
            : allStops.filter((s) => s.id === topic);
      const stops = filteredStops.length > 0 ? filteredStops : allStops;
      const activeStop =
        requestedStep !== undefined
          ? (stops.find((s) => s.step === Math.round(requestedStep)) ?? stops[0])
          : stops[0];

      store.setMood("excited");
      return {
        ok: true,
        result: {
          topic,
          currentPath: routeContext.pathname,
          totalStops: stops.length,
          currentStop: activeStop,
          allStops: stops,
          coaching:
            "Guide the user interactively ONE stop at a time! For the current stop, immediately fly there with `point_to_element` (or trace a glowing highlight with `draw_on_screen`), explain it in 1-2 lively sentences, then ask if they're ready for the next stop or want to try it out.",
        },
      };
    }

    case "move_orb": {
      const mood = parseMood(args.mood);
      if (mood) store.setMood(mood);
      const anchor = asString(args.anchor);
      const nearTarget = asString(args.near);
      const avoidTarget = asString(args.avoid);
      const nx = asNumber(args.x);
      const ny = asNumber(args.y);
      const w = window.innerWidth;
      const h = window.innerHeight;
      let targetX = w - 72;
      let targetY = h - 96;
      let resolvedAnchor = anchor ?? "custom";
      let movedClearOf: string | null = null;

      const currentOrb = getLiveOrbSpatialPosition();

      if (anchor === "out-of-the-way" || avoidTarget) {
        const avoidRects: Array<{ left: number; top: number; right: number; bottom: number }> = [];
        if (avoidTarget) {
          const avoidEl = resolveUiElement(avoidTarget);
          if (avoidEl) {
            const r = avoidEl.getBoundingClientRect();
            avoidRects.push({ left: r.left, top: r.top, right: r.right, bottom: r.bottom });
            movedClearOf = readableLabel(avoidEl) || avoidTarget;
          }
        }
        if (
          document.activeElement instanceof HTMLElement &&
          !isInsideLiveVoice(document.activeElement)
        ) {
          const r = document.activeElement.getBoundingClientRect();
          if (r.width > 4 && r.height > 4) {
            avoidRects.push({ left: r.left, top: r.top, right: r.right, bottom: r.bottom });
          }
        }
        const activeSpotlight = store.spotlight;
        if (activeSpotlight) {
          const r = activeSpotlight.rect;
          avoidRects.push({
            left: r.left,
            top: r.top,
            right: r.left + r.width,
            bottom: r.top + r.height,
          });
        }
        const spots = findBestOpenSpots(lastA11yNodes, currentOrb.radius, avoidRects, {
          x: currentOrb.x,
          y: currentOrb.y,
        });
        const chosen = spots[0];
        if (chosen) {
          targetX = chosen.x;
          targetY = chosen.y;
          resolvedAnchor = `out-of-the-way:${chosen.label}`;
        }
      } else if (nearTarget) {
        const el = resolveUiElement(nearTarget);
        if (!el) {
          return {
            ok: false,
            result: { error: `Could not find a visible UI element matching "${nearTarget}".` },
          };
        }
        el.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "nearest" });
        const beside = orbPointBesideRect(el.getBoundingClientRect());
        targetX = beside.x;
        targetY = beside.y;
        resolvedAnchor = `near:${readableLabel(el) || nearTarget}`;
      } else if (nx !== undefined && ny !== undefined) {
        targetX = Math.min(0.95, Math.max(0.05, nx)) * w;
        targetY = Math.min(0.95, Math.max(0.05, ny)) * h;
      } else if (anchor === "top-left") {
        targetX = 72;
        targetY = 82;
      } else if (anchor === "top-right") {
        targetX = w - 72;
        targetY = 82;
      } else if (anchor === "bottom-left") {
        targetX = 72;
        targetY = h - 96;
      } else if (anchor === "bottom-right") {
        targetX = w - 72;
        targetY = h - 96;
      } else if (anchor === "center") {
        targetX = w / 2;
        targetY = h / 2;
      } else if (anchor === "near-composer") {
        const composer = findLandmarkElement("composer");
        if (composer) {
          const rect = composer.getBoundingClientRect();
          const beside = orbPointBesideRect(rect);
          targetX = beside.x;
          targetY = beside.y;
        } else {
          targetX = w * 0.72;
          targetY = h - 140;
        }
      } else if (anchor === "near-sidebar") {
        const sidebar = findLandmarkElement("sidebar");
        if (sidebar) {
          const rect = sidebar.getBoundingClientRect();
          targetX = Math.min(w - 60, rect.right + 44);
          targetY = Math.max(120, Math.min(h - 120, h * 0.35));
        } else {
          targetX = 280;
          targetY = h * 0.35;
        }
      }

      store.setOrbPosition(targetX, targetY, true);
      const spatialAfter = computeOrbSpatialContext(lastA11yNodes);
      return {
        ok: true,
        result: {
          x: Math.round(targetX),
          y: Math.round(targetY),
          anchor: resolvedAnchor,
          ...(movedClearOf ? { movedClearOf } : {}),
          obscuring: spatialAfter.obscuring,
          underneath: spatialAfter.underneath.slice(0, 3),
          nearby: spatialAfter.nearby.slice(0, 4),
        },
      };
    }

    case "point_to_element": {
      const target = asString(args.target);
      if (!target) return { ok: false, result: { error: "target is required." } };
      const el = resolveUiElement(target);
      if (!el) {
        return {
          ok: false,
          result: { error: `Could not find a visible UI element matching "${target}".` },
        };
      }
      el.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "nearest" });
      const rect = el.getBoundingClientRect();
      const orbPos = orbPointBesideRect(rect);
      store.setOrbPosition(orbPos.x, orbPos.y, true);
      store.setMood("curious");
      store.setSpotlight({
        id: `${Date.now()}`,
        label: asString(args.label) ?? (readableLabel(el) || target),
        ...(asString(args.sublabel) ? { sublabel: asString(args.sublabel) } : {}),
        rect: {
          left: rect.left,
          top: rect.top,
          width: rect.width,
          height: rect.height,
        },
        targetElement: new WeakRef(el),
      });
      const spatialAfter = computeOrbSpatialContext(lastA11yNodes);
      return {
        ok: true,
        result: {
          pointedTo: readableLabel(el) || target,
          rect: {
            left: Math.round(rect.left),
            top: Math.round(rect.top),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
          },
          orbPosition: { x: Math.round(orbPos.x), y: Math.round(orbPos.y) },
          obscuring: spatialAfter.obscuring,
        },
      };
    }

    case "clear_spotlight": {
      store.setSpotlight(null);
      return { ok: true, result: { cleared: true } };
    }

    case "draw_on_screen": {
      const clearPrevious = args.clearPrevious === true;
      const rawStrokes = Array.isArray(args.strokes)
        ? args.strokes.filter(
            (item): item is Record<string, unknown> => item !== null && typeof item === "object",
          )
        : [args];

      const built: LiveVoiceDrawingStroke[] = [];
      for (let i = 0; i < rawStrokes.length; i++) {
        const stroke = parseDrawingStrokeInput(rawStrokes[i]!, i);
        if (stroke) built.push(stroke);
      }

      if (built.length === 0) {
        return {
          ok: false,
          result: {
            error:
              "Could not build any drawing stroke. Provide a valid target ref/label (e.g. 'ui-5'), from/to anchors, points, doodle, or svgPath.",
          },
        };
      }

      store.addDrawings(built, clearPrevious);
      const currentPos = useLiveVoiceStore.getState().orbPosition;
      const flightTrack = buildOrbDrawingFlightTrack({
        strokes: built,
        startX: currentPos.x,
        startY: currentPos.y,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
      });
      const drawingBounds = (() => {
        let minX = Number.POSITIVE_INFINITY;
        let minY = Number.POSITIVE_INFINITY;
        let maxX = Number.NEGATIVE_INFINITY;
        let maxY = Number.NEGATIVE_INFINITY;
        for (const s of built) {
          if (s.rect) {
            minX = Math.min(minX, s.rect.left);
            minY = Math.min(minY, s.rect.top);
            maxX = Math.max(maxX, s.rect.left + s.rect.width);
            maxY = Math.max(maxY, s.rect.top + s.rect.height);
          }
          if (s.from) {
            minX = Math.min(minX, s.from.x - 24);
            minY = Math.min(minY, s.from.y - 24);
            maxX = Math.max(maxX, s.from.x + 24);
            maxY = Math.max(maxY, s.from.y + 24);
          }
          if (s.to) {
            minX = Math.min(minX, s.to.x - 24);
            minY = Math.min(minY, s.to.y - 24);
            maxX = Math.max(maxX, s.to.x + 24);
            maxY = Math.max(maxY, s.to.y + 24);
          }
          if (s.points) {
            for (const [px, py] of s.points) {
              minX = Math.min(minX, px - 16);
              minY = Math.min(minY, py - 16);
              maxX = Math.max(maxX, px + 16);
              maxY = Math.max(maxY, py + 16);
            }
          }
        }
        if (
          !Number.isFinite(minX) ||
          !Number.isFinite(minY) ||
          !Number.isFinite(maxX) ||
          !Number.isFinite(maxY)
        ) {
          return null;
        }
        return { left: minX, top: minY, right: maxX, bottom: maxY };
      })();

      if (flightTrack) {
        store.triggerExpression(flightTrack);
        if (drawingBounds) {
          window.setTimeout(
            () => {
              scootOrbClearOfRects([drawingBounds]);
            },
            Math.min(6000, flightTrack.durationMs + 120),
          );
        }
      } else if (drawingBounds) {
        scootOrbClearOfRects([drawingBounds]);
      } else {
        const firstAnchor = built.find((s) => s.rect)?.rect;
        if (firstAnchor) {
          const beside = orbPointBesideRect(
            new DOMRect(firstAnchor.left, firstAnchor.top, firstAnchor.width, firstAnchor.height),
          );
          store.setOrbPosition(beside.x, beside.y, true);
        }
      }
      store.setMood("excited");
      return {
        ok: true,
        result: {
          drawnCount: built.length,
          totalActiveDrawings: useLiveVoiceStore.getState().drawings.length,
          shapes: built.map((s) => s.shape),
          orbTracedFlightMs: flightTrack?.durationMs ?? 0,
        },
      };
    }

    case "preview_drawing": {
      const clearPrevious = args.clearPrevious === true;
      const hasProposed =
        Array.isArray(args.strokes) ||
        asString(args.shape) !== undefined ||
        asString(args.label) !== undefined ||
        asString(args.svgPath) !== undefined ||
        Array.isArray(args.points);

      const proposed: LiveVoiceDrawingStroke[] = [];
      if (hasProposed) {
        const rawStrokes = Array.isArray(args.strokes)
          ? args.strokes.filter(
              (item): item is Record<string, unknown> => item !== null && typeof item === "object",
            )
          : [args];
        for (let i = 0; i < rawStrokes.length; i++) {
          const stroke = parseDrawingStrokeInput(rawStrokes[i]!, i);
          if (stroke) proposed.push(stroke);
        }
        if (proposed.length === 0) {
          return {
            ok: false,
            result: {
              error:
                "Could not build any preview stroke. Provide valid strokes (shape, points, target, from/to, doodle, or svgPath), or omit strokes to inspect current on-screen drawings.",
            },
          };
        }
      }

      const includeCurrent =
        args.includeCurrentDrawings === false ? false : !clearPrevious || !hasProposed;
      const combined = includeCurrent ? [...store.drawings, ...proposed] : proposed;
      if (combined.length === 0) {
        return {
          ok: false,
          result: {
            error:
              "There are no drawings to preview yet. Pass strokes (same format as draw_on_screen) to preview a draft sketch.",
          },
        };
      }

      const vw = Math.max(320, window.innerWidth);
      const vh = Math.max(240, window.innerHeight);
      const orbPos = getLiveOrbSpatialPosition();
      const preview = renderCrayonDrawingPreview({
        strokes: combined,
        viewportWidth: vw,
        viewportHeight: vh,
        orbPosition: { x: orbPos.x, y: orbPos.y },
      });
      if (!preview) {
        return { ok: false, result: { error: "Could not render offscreen drawing preview." } };
      }

      return {
        ok: true,
        result: {
          previewSent: true,
          renderedStrokes: preview.renderedCount,
          proposedStrokes: proposed.length,
          existingStrokesIncluded: includeCurrent ? store.drawings.length : 0,
          imageSize: { width: preview.width, height: preview.height, bytes: preview.byteLength },
          viewport: { width: vw, height: vh },
          note: "Look at the rendered crayon drawing preview image attached (with 0.0-1.0 normalized grid lines and Orb's position). Refine coordinates/colors or call draw_on_screen to sketch it live!",
        },
        previewImage: {
          dataUrl: preview.dataUrl,
          caption:
            "[Orb drawing self-preview: rendered wax-crayon sketch preview on the workspace coordinate grid (0.0 to 1.0). Inspect shapes, proportions, colors, and labels.]",
        },
      };
    }

    case "clear_drawings": {
      store.clearDrawings();
      return { ok: true, result: { cleared: true } };
    }

    case "scroll_ui": {
      const direction = asString(args.direction);
      if (!direction || !["up", "down", "top", "bottom"].includes(direction)) {
        return { ok: false, result: { error: "direction must be up, down, top, or bottom." } };
      }
      const container = resolveScrollContainer(asString(args.region));
      if (!container) {
        return { ok: false, result: { error: "No scrollable container found for that region." } };
      }
      const amount = asString(args.amount) ?? "page";
      const step =
        amount === "small"
          ? Math.max(180, container.clientHeight * 0.35)
          : amount === "large"
            ? Math.max(600, container.clientHeight * 1.4)
            : Math.max(320, container.clientHeight * 0.8);

      const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
      const nextTop =
        direction === "top"
          ? 0
          : direction === "bottom"
            ? maxScroll
            : direction === "up"
              ? Math.max(0, container.scrollTop - step)
              : Math.min(maxScroll, container.scrollTop + step);

      container.scrollTo({ top: nextTop, behavior: "smooth" });
      const rect = container.getBoundingClientRect();
      const orbTargetY =
        direction === "up" || direction === "top"
          ? Math.max(96, rect.top + rect.height * 0.28)
          : Math.min(window.innerHeight - 96, rect.top + rect.height * 0.72);
      const orbTargetX = Math.min(window.innerWidth - 56, Math.max(56, rect.right - 36));
      store.setOrbPosition(orbTargetX, orbTargetY, true);
      store.setMood("focused");
      store.triggerRipple(orbTargetX, orbTargetY);

      return {
        ok: true,
        result: {
          region: classifyScrollRegion(container),
          direction,
          scrollPercent: maxScroll > 0 ? Math.round((nextTop / maxScroll) * 100) : 0,
        },
      };
    }

    case "interact_ui": {
      const action = asString(args.action);
      if (action === "focus_composer" || action === "insert_composer_text") {
        const composer = findLandmarkElement("composer");
        if (!composer) return { ok: false, result: { error: "Chat composer is not visible." } };
        const rect = composer.getBoundingClientRect();
        const orbPos = orbPointBesideRect(rect);
        store.setOrbPosition(orbPos.x, orbPos.y, true);
        store.triggerRipple(rect.left + rect.width / 2, rect.top + rect.height / 2);
        const text = typeof args.text === "string" ? args.text : undefined;
        if (action === "insert_composer_text" && text !== undefined) {
          typeIntoElement(composer, text, {
            append: args.append === true,
            submit: args.submit === true,
          });
        } else {
          composer.focus();
        }
        return { ok: true, result: { action, focused: true } };
      }

      if (action === "type") {
        const text = typeof args.text === "string" ? args.text : "";
        const target = asString(args.target);
        let el: HTMLElement | null = target ? resolveUiElement(target) : null;
        if (
          !el &&
          document.activeElement instanceof HTMLElement &&
          !isInsideLiveVoice(document.activeElement)
        ) {
          el = document.activeElement;
        }
        if (!el) {
          el = findLandmarkElement("composer");
        }
        if (!el) {
          return {
            ok: false,
            result: {
              error: `Could not find a visible text input matching "${target ?? "focused"}".`,
            },
          };
        }
        if (isHumanOnlyControl(el)) {
          return HUMAN_ONLY_ERROR_RESULT;
        }
        // If target points to a wrapper (e.g. composer container), drill into its editable input.
        if (
          !(el instanceof HTMLInputElement) &&
          !(el instanceof HTMLTextAreaElement) &&
          el.getAttribute("contenteditable") !== "true" &&
          !el.isContentEditable
        ) {
          const innerEditable = el.querySelector<HTMLElement>(
            "input:not([type='hidden']), textarea, [contenteditable='true']",
          );
          if (innerEditable && isVisibleElement(innerEditable)) {
            if (isHumanOnlyControl(innerEditable)) {
              return HUMAN_ONLY_ERROR_RESULT;
            }
            el = innerEditable;
          }
        }
        el.scrollIntoView({ behavior: "smooth", block: "nearest" });
        const rect = el.getBoundingClientRect();
        const orbPos = orbPointBesideRect(rect);
        store.setOrbPosition(orbPos.x, orbPos.y, true);
        store.triggerRipple(rect.left + rect.width / 2, rect.top + rect.height / 2);
        const typed = typeIntoElement(el, text, {
          append: args.append === true,
          submit: args.submit === true,
        });
        if (!typed) {
          return {
            ok: false,
            result: { error: `"${readableLabel(el) || target}" is not an editable text field.` },
          };
        }
        const isPassword = el instanceof HTMLInputElement && el.type === "password";
        return {
          ok: true,
          result: {
            typedInto: readableLabel(el) || target || "input",
            ...(isPassword ? { value: "[masked]" } : { textLength: text.length }),
            submitted: args.submit === true,
          },
        };
      }

      if (action === "press_key") {
        const key = asString(args.key) ?? asString(args.text) ?? "Enter";
        const target = asString(args.target);
        const el =
          (target ? resolveUiElement(target) : null) ??
          (document.activeElement instanceof HTMLElement &&
          !isInsideLiveVoice(document.activeElement)
            ? document.activeElement
            : document.body);
        if (isHumanOnlyControl(el) || isHumanOnlyControl(document.activeElement)) {
          return HUMAN_ONLY_ERROR_RESULT;
        }
        dispatchKeyOnElement(el, key);
        return {
          ok: true,
          result: { pressed: key, target: readableLabel(el) || target || "active" },
        };
      }

      if (action === "focus" || action === "hover") {
        const target = asString(args.target);
        if (!target) return { ok: false, result: { error: `target is required for ${action}.` } };
        const el = resolveUiElement(target);
        if (!el) return { ok: false, result: { error: `No visible element matches "${target}".` } };
        if (isHumanOnlyControl(el)) return HUMAN_ONLY_ERROR_RESULT;
        el.scrollIntoView({ behavior: "smooth", block: "nearest" });
        const rect = el.getBoundingClientRect();
        const orbPos = orbPointBesideRect(rect);
        store.setOrbPosition(orbPos.x, orbPos.y, true);
        if (action === "focus") {
          el.focus();
        } else {
          const cx = rect.left + rect.width / 2;
          const cy = rect.top + rect.height / 2;
          el.dispatchEvent(
            new PointerEvent("pointerenter", { bubbles: false, clientX: cx, clientY: cy }),
          );
          el.dispatchEvent(
            new MouseEvent("mouseenter", { bubbles: false, clientX: cx, clientY: cy }),
          );
          el.dispatchEvent(
            new MouseEvent("mouseover", { bubbles: true, clientX: cx, clientY: cy }),
          );
        }
        return { ok: true, result: { action, target: readableLabel(el) || target } };
      }

      if (action === "select") {
        const target = asString(args.target);
        const value = asString(args.text);
        if (!target) return { ok: false, result: { error: "target is required for select." } };
        const el = resolveUiElement(target);
        if (!el) return { ok: false, result: { error: `No visible element matches "${target}".` } };
        if (isHumanOnlyControl(el)) return HUMAN_ONLY_ERROR_RESULT;
        el.scrollIntoView({ behavior: "smooth", block: "nearest" });
        const rect = el.getBoundingClientRect();
        const orbPos = orbPointBesideRect(rect);
        store.setOrbPosition(orbPos.x, orbPos.y, true);
        store.triggerRipple(rect.left + rect.width / 2, rect.top + rect.height / 2);
        if (el instanceof HTMLSelectElement && value) {
          const needle = value.toLowerCase();
          const matchedOption = Array.from(el.options).find(
            (opt) =>
              opt.value.toLowerCase() === needle ||
              (opt.textContent ?? "").trim().toLowerCase() === needle ||
              (opt.textContent ?? "").trim().toLowerCase().includes(needle),
          );
          if (!matchedOption) {
            return { ok: false, result: { error: `No option matching "${value}".` } };
          }
          el.value = matchedOption.value;
          el.dispatchEvent(new Event("input", { bubbles: true }));
          el.dispatchEvent(new Event("change", { bubbles: true }));
          return {
            ok: true,
            result: { selected: matchedOption.textContent?.trim() ?? matchedOption.value },
          };
        }
        el.click();
        return { ok: true, result: { selected: readableLabel(el) || target } };
      }

      if (action === "toggle_panel") {
        const panel = (asString(args.target) ?? "").toLowerCase();
        const labelHints: Readonly<Record<string, ReadonlyArray<string>>> = {
          sidebar: ["toggle sidebar", "sidebar"],
          diff: ["diff", "changes"],
          files: ["files", "explorer"],
          terminal: ["terminal"],
          preview: ["preview", "browser"],
        };
        const hints = labelHints[panel] ?? [panel];
        let button: HTMLElement | null = null;
        for (const hint of hints) {
          button = resolveUiElement(hint);
          if (button) break;
        }
        if (!button) {
          return { ok: false, result: { error: `Could not find toggle control for "${panel}".` } };
        }
        if (isHumanOnlyControl(button)) return HUMAN_ONLY_ERROR_RESULT;
        const rect = button.getBoundingClientRect();
        const orbPos = orbPointBesideRect(rect);
        store.setOrbPosition(orbPos.x, orbPos.y, true);
        store.triggerRipple(rect.left + rect.width / 2, rect.top + rect.height / 2);
        button.click();
        return { ok: true, result: { toggled: panel, clicked: readableLabel(button) } };
      }

      if (action === "click") {
        const target = asString(args.target);
        if (!target) return { ok: false, result: { error: "target is required for click." } };
        const el = resolveUiElement(target);
        if (!el) return { ok: false, result: { error: `No visible element matches "${target}".` } };
        if (isHumanOnlyControl(el)) return HUMAN_ONLY_ERROR_RESULT;
        el.scrollIntoView({ behavior: "smooth", block: "nearest" });
        const rect = el.getBoundingClientRect();
        const orbPos = orbPointBesideRect(rect);
        store.setOrbPosition(orbPos.x, orbPos.y, true);
        store.triggerRipple(rect.left + rect.width / 2, rect.top + rect.height / 2);
        el.click();
        return { ok: true, result: { clicked: readableLabel(el) || target } };
      }

      return { ok: false, result: { error: `Unsupported interact_ui action: ${action ?? ""}` } };
    }

    case "navigate_ui": {
      const destination = asString(args.destination);
      const current = deps.getRouteContext();
      if (destination === "thread") {
        const threadId = asString(args.threadId);
        const environmentId = asString(args.environmentId) ?? current.environmentId;
        if (!threadId || !environmentId) {
          return { ok: false, result: { error: "threadId and environmentId are required." } };
        }
        await deps.router.navigate({
          to: "/$environmentId/$threadId",
          params: { environmentId, threadId },
        });
        store.setMood("happy");
        return { ok: true, result: { navigatedTo: `/${environmentId}/${threadId}` } };
      }
      if (destination === "new_thread") {
        await deps.router.navigate({ to: "/new" });
        return { ok: true, result: { navigatedTo: "/new" } };
      }
      if (destination === "pull_requests") {
        await deps.router.navigate({ href: "/pull-requests" });
        return { ok: true, result: { navigatedTo: "/pull-requests" } };
      }
      if (destination === "issues") {
        await deps.router.navigate({ href: "/issues" });
        return { ok: true, result: { navigatedTo: "/issues" } };
      }
      if (destination === "settings") {
        await deps.router.navigate({ to: "/settings/general" });
        return { ok: true, result: { navigatedTo: "/settings/general" } };
      }
      if (destination === "voice_settings") {
        await deps.router.navigate({ to: "/settings/voice" });
        return { ok: true, result: { navigatedTo: "/settings/voice" } };
      }
      return { ok: false, result: { error: `Unknown destination: ${destination ?? ""}` } };
    }

    case "show_visual": {
      const kind = asString(args.kind);
      const title = asString(args.title) ?? "Visual";
      const subtitle = asString(args.subtitle);
      const id = `vis-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      let visual: LiveVoiceVisual | null = null;

      if (kind === "html") {
        const html = typeof args.html === "string" ? args.html : "";
        if (!html.trim()) return { ok: false, result: { error: "html content is required." } };
        visual = {
          id,
          kind: "html",
          title,
          ...(subtitle ? { subtitle } : {}),
          html,
          createdAt: Date.now(),
        };
      } else if (kind === "code") {
        const code = typeof args.code === "string" ? args.code : "";
        if (!code.trim()) return { ok: false, result: { error: "code content is required." } };
        const language = asString(args.language);
        visual = {
          id,
          kind: "code",
          title,
          ...(subtitle ? { subtitle } : {}),
          code,
          ...(language ? { language } : {}),
          createdAt: Date.now(),
        };
      } else if (kind === "board") {
        const rawItems = Array.isArray(args.items) ? args.items : [];
        const items: LiveVoiceBoardItem[] = rawItems
          .filter(
            (item): item is Record<string, unknown> => item !== null && typeof item === "object",
          )
          .map((item) => ({
            label: asString(item.label) ?? "Item",
            ...(asString(item.value) ? { value: asString(item.value) } : {}),
            ...(asString(item.detail) ? { detail: asString(item.detail) } : {}),
            ...(item.status === "done" ||
            item.status === "active" ||
            item.status === "warn" ||
            item.status === "error" ||
            item.status === "neutral"
              ? { status: item.status }
              : {}),
          }));
        visual = {
          id,
          kind: "board",
          title,
          ...(subtitle ? { subtitle } : {}),
          items,
          createdAt: Date.now(),
        };
      }

      if (!visual) {
        return { ok: false, result: { error: "kind must be 'html', 'code', or 'board'." } };
      }

      store.pushVisual(visual);
      store.setMood("excited");
      return { ok: true, result: { shown: true, visualId: visual.id, title: visual.title } };
    }

    case "dismiss_visual": {
      store.selectVisual(null);
      return { ok: true, result: { dismissed: true } };
    }

    default:
      return { ok: false, result: { error: `Unknown client tool: ${name}` } };
  }
}
