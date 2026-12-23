import type {
  DesktopLiveVoiceOrbExpressionPoint,
  DesktopLiveVoiceOrbExpressionTrack,
} from "@t3tools/contracts/ipc";
import { useEffect, useState } from "react";
import { EraserIcon } from "lucide-react";
import { T, useGT } from "gt-react";

import {
  useLiveVoiceStore,
  type LiveVoiceDoodleKind,
  type LiveVoiceDrawingColor,
  type LiveVoiceDrawingRect,
  type LiveVoiceDrawingStroke,
} from "../../liveVoice/liveVoiceStore";
import { Button } from "../ui/button";

const NEON_STROKE_COLORS: Readonly<
  Record<
    LiveVoiceDrawingColor,
    { readonly main: string; readonly core: string; readonly hueDeg: number }
  >
> = {
  red: { main: "#ff3b6b", core: "#ffe4ec", hueDeg: 145 },
  orange: { main: "#ff8a2b", core: "#fff0db", hueDeg: 175 },
  yellow: { main: "#ffe14d", core: "#fffbe0", hueDeg: -150 },
  green: { main: "#2bf598", core: "#e0fff0", hueDeg: -70 },
  cyan: { main: "#2be3ff", core: "#e6fbff", hueDeg: -18 },
  blue: { main: "#4c8dff", core: "#e5efff", hueDeg: 12 },
  violet: { main: "#b56bff", core: "#f3e8ff", hueDeg: 58 },
  pink: { main: "#ff5cd6", core: "#ffe6f9", hueDeg: 105 },
  gold: { main: "#ffd24c", core: "#fff8db", hueDeg: -162 },
  mint: { main: "#3cf5c8", core: "#e0fff7", hueDeg: -45 },
  orchid: { main: "#f06cff", core: "#fbe6ff", hueDeg: 86 },
  moonlight: { main: "#dff4ff", core: "#ffffff", hueDeg: -10 },
};

export interface ResolvedSparkle {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly size: number;
  readonly kind: "star" | "dot";
  readonly rotationDeg: number;
  readonly delayMs: number;
  readonly opacity: number;
}

export interface ResolvedPath {
  readonly id: string;
  readonly d: string;
  readonly stroke: string;
  readonly coreStroke: string;
  readonly strokeWidth: number;
  readonly fill: string;
}

export interface ResolvedStroke {
  readonly id: string;
  readonly seed: number;
  readonly color: string;
  readonly coreColor: string;
  readonly hueDeg: number;
  readonly paths: ReadonlyArray<ResolvedPath>;
  readonly label?: { readonly text: string; readonly x: number; readonly y: number } | undefined;
}

export interface ScheduledPath extends ResolvedPath {
  readonly delayMs: number;
  readonly durationMs: number;
  readonly sparkles: ReadonlyArray<ResolvedSparkle>;
}

export interface ScheduledStroke extends ResolvedStroke {
  readonly timedPaths: ReadonlyArray<ScheduledPath>;
  readonly labelDelayMs: number;
}

const LEAD_IN_SWOOP_MS = 260;
const INTER_PATH_HOP_MS = 140;

function seededRand(seed: number): () => number {
  let s = (seed * 1664525 + 1013904223) >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function getLiveRect(
  ref: WeakRef<HTMLElement> | null | undefined,
  fallback?: LiveVoiceDrawingRect,
): LiveVoiceDrawingRect | null {
  const el = ref?.deref();
  if (el && el.isConnected) {
    const r = el.getBoundingClientRect();
    if (r.width > 1 && r.height > 1) {
      return { left: r.left, top: r.top, width: r.width, height: r.height };
    }
  }
  return fallback ?? null;
}

function getAnchorPoint(
  ref: WeakRef<HTMLElement> | null | undefined,
  fallback: { readonly x: number; readonly y: number } | undefined,
  toward?: { readonly x: number; readonly y: number } | null,
): { readonly x: number; readonly y: number } | null {
  const el = ref?.deref();
  if (el && el.isConnected) {
    const r = el.getBoundingClientRect();
    if (r.width > 1 && r.height > 1) {
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      if (!toward) return { x: cx, y: cy };
      const dx = toward.x - cx;
      const dy = toward.y - cy;
      const pad = 8;
      if (Math.abs(dx) > Math.abs(dy)) {
        return {
          x: dx >= 0 ? r.right + pad : r.left - pad,
          y: Math.min(r.bottom, Math.max(r.top, cy + dy * 0.18)),
        };
      }
      return {
        x: Math.min(r.right, Math.max(r.left, cx + dx * 0.18)),
        y: dy >= 0 ? r.bottom + pad : r.top - pad,
      };
    }
  }
  return fallback ?? null;
}

function ellipsePath(cx: number, cy: number, rx: number, ry: number): string {
  const leftX = (cx - rx).toFixed(1);
  const rightX = (cx + rx).toFixed(1);
  const midY = cy.toFixed(1);
  const rxs = rx.toFixed(1);
  const rys = ry.toFixed(1);
  return `M ${leftX} ${midY} A ${rxs} ${rys} 0 1 0 ${rightX} ${midY} A ${rxs} ${rys} 0 1 0 ${leftX} ${midY} Z`;
}

function roundedRectPath(x: number, y: number, w: number, h: number, r: number): string {
  const rr = Math.min(r, w / 2, h / 2);
  return [
    `M ${(x + rr).toFixed(1)} ${y.toFixed(1)}`,
    `L ${(x + w - rr).toFixed(1)} ${y.toFixed(1)}`,
    `Q ${(x + w).toFixed(1)} ${y.toFixed(1)} ${(x + w).toFixed(1)} ${(y + rr).toFixed(1)}`,
    `L ${(x + w).toFixed(1)} ${(y + h - rr).toFixed(1)}`,
    `Q ${(x + w).toFixed(1)} ${(y + h).toFixed(1)} ${(x + w - rr).toFixed(1)} ${(y + h).toFixed(1)}`,
    `L ${(x + rr).toFixed(1)} ${(y + h).toFixed(1)}`,
    `Q ${x.toFixed(1)} ${(y + h).toFixed(1)} ${x.toFixed(1)} ${(y + h - rr).toFixed(1)}`,
    `L ${x.toFixed(1)} ${(y + rr).toFixed(1)}`,
    `Q ${x.toFixed(1)} ${y.toFixed(1)} ${(x + rr).toFixed(1)} ${y.toFixed(1)}`,
    "Z",
  ].join(" ");
}

function smoothSplinePath(
  points: ReadonlyArray<readonly [number, number]>,
  closed = false,
): string {
  if (points.length < 2) return "";
  if (points.length === 2) {
    return `M ${points[0]![0].toFixed(1)} ${points[0]![1].toFixed(1)} L ${points[1]![0].toFixed(1)} ${points[1]![1].toFixed(1)}${closed ? " Z" : ""}`;
  }
  const pts = closed ? [...points, points[0]!] : points;
  const segments: Array<string> = [`M ${pts[0]![0].toFixed(1)} ${pts[0]![1].toFixed(1)}`];
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[Math.max(0, i - 1)]!;
    const p1 = pts[i]!;
    const p2 = pts[i + 1]!;
    const p3 = pts[Math.min(pts.length - 1, i + 2)]!;
    const cp1x = p1[0] + (p2[0] - p0[0]) / 6;
    const cp1y = p1[1] + (p2[1] - p0[1]) / 6;
    const cp2x = p2[0] - (p3[0] - p1[0]) / 6;
    const cp2y = p2[1] - (p3[1] - p1[1]) / 6;
    segments.push(
      `C ${cp1x.toFixed(1)} ${cp1y.toFixed(1)}, ${cp2x.toFixed(1)} ${cp2y.toFixed(1)}, ${p2[0].toFixed(1)} ${p2[1].toFixed(1)}`,
    );
  }
  if (closed) segments.push("Z");
  return segments.join(" ");
}

function polygonPath(points: ReadonlyArray<readonly [number, number]>, closed = true): string {
  if (points.length < 2) return "";
  const parts = points.map(
    ([x, y], idx) => `${idx === 0 ? "M" : "L"} ${x.toFixed(1)} ${y.toFixed(1)}`,
  );
  if (closed) parts.push("Z");
  return parts.join(" ");
}

function buildDoodlePaths(
  kind: LiveVoiceDoodleKind,
  cx: number,
  cy: number,
  size: number,
): ReadonlyArray<string> {
  const r = Math.max(18, size / 2);
  switch (kind) {
    case "star": {
      const pts: Array<[number, number]> = [];
      for (let i = 0; i < 10; i++) {
        const a = -Math.PI / 2 + (i * Math.PI) / 5;
        const rad = i % 2 === 0 ? r : r * 0.42;
        pts.push([cx + Math.cos(a) * rad, cy + Math.sin(a) * rad]);
      }
      return [polygonPath(pts, true)];
    }
    case "burst": {
      const pts: Array<[number, number]> = [];
      for (let i = 0; i < 8; i++) {
        const a = -Math.PI / 2 + (i * Math.PI) / 4;
        const rad = i % 2 === 0 ? r * 1.15 : r * 0.22;
        pts.push([cx + Math.cos(a) * rad, cy + Math.sin(a) * rad]);
      }
      return [polygonPath(pts, true)];
    }
    case "heart": {
      const s = r * 0.96;
      return [
        [
          `M ${cx.toFixed(1)} ${(cy + s * 0.78).toFixed(1)}`,
          `C ${(cx - s * 1.15).toFixed(1)} ${(cy + s * 0.1).toFixed(1)}, ${(cx - s * 1.05).toFixed(1)} ${(cy - s * 0.95).toFixed(1)}, ${cx.toFixed(1)} ${(cy - s * 0.28).toFixed(1)}`,
          `C ${(cx + s * 1.05).toFixed(1)} ${(cy - s * 0.95).toFixed(1)}, ${(cx + s * 1.15).toFixed(1)} ${(cy + s * 0.1).toFixed(1)}, ${cx.toFixed(1)} ${(cy + s * 0.78).toFixed(1)} Z`,
        ].join(" "),
      ];
    }
    case "check":
      return [
        polygonPath(
          [
            [cx - r * 0.72, cy + r * 0.05],
            [cx - r * 0.18, cy + r * 0.62],
            [cx + r * 0.84, cy - r * 0.64],
          ],
          false,
        ),
      ];
    case "paw": {
      const toeOffsets: ReadonlyArray<readonly [number, number]> = [
        [-0.58, -0.25],
        [-0.2, -0.56],
        [0.2, -0.56],
        [0.58, -0.25],
      ];
      return [
        ellipsePath(cx, cy + r * 0.26, r * 0.48, r * 0.36),
        ...toeOffsets.map(([ox, oy]) => ellipsePath(cx + ox * r, cy + oy * r, r * 0.18, r * 0.18)),
      ];
    }
    case "exclamation":
      return [
        `M ${cx.toFixed(1)} ${(cy - r * 0.86).toFixed(1)} L ${cx.toFixed(1)} ${(cy + r * 0.22).toFixed(1)}`,
        ellipsePath(cx, cy + r * 0.68, Math.max(4, r * 0.14), Math.max(4, r * 0.14)),
      ];
    case "question":
      return [
        `M ${(cx - r * 0.42).toFixed(1)} ${(cy - r * 0.38).toFixed(1)} C ${(cx - r * 0.42).toFixed(1)} ${(cy - r * 0.95).toFixed(1)}, ${(cx + r * 0.52).toFixed(1)} ${(cy - r * 0.95).toFixed(1)}, ${(cx + r * 0.48).toFixed(1)} ${(cy - r * 0.35).toFixed(1)} C ${(cx + r * 0.44).toFixed(1)} ${(cy + r * 0.05).toFixed(1)}, ${cx.toFixed(1)} ${(cy + r * 0.02).toFixed(1)}, ${cx.toFixed(1)} ${(cy + r * 0.32).toFixed(1)}`,
        ellipsePath(cx, cy + r * 0.72, Math.max(4, r * 0.13), Math.max(4, r * 0.13)),
      ];
    case "smiley": {
      const smileStart = [cx - r * 0.46, cy + r * 0.22] as const;
      const smileEnd = [cx + r * 0.46, cy + r * 0.22] as const;
      return [
        ellipsePath(cx, cy, r * 0.95, r * 0.95),
        ellipsePath(cx - r * 0.34, cy - r * 0.22, Math.max(3, r * 0.09), Math.max(3, r * 0.09)),
        ellipsePath(cx + r * 0.34, cy - r * 0.22, Math.max(3, r * 0.09), Math.max(3, r * 0.09)),
        `M ${smileStart[0].toFixed(1)} ${smileStart[1].toFixed(1)} Q ${cx.toFixed(1)} ${(cy + r * 0.66).toFixed(1)} ${smileEnd[0].toFixed(1)} ${smileEnd[1].toFixed(1)}`,
      ];
    }
  }
}

function sampleSvgPathPoints(
  d: string,
  sampleCount: number,
): ReadonlyArray<{ readonly x: number; readonly y: number; readonly u: number }> {
  if (typeof document !== "undefined" && typeof SVGPathElement !== "undefined") {
    try {
      const pathEl = document.createElementNS("http://www.w3.org/2000/svg", "path");
      pathEl.setAttribute("d", d);
      const total = pathEl.getTotalLength();
      if (Number.isFinite(total) && total > 0.5) {
        const count = Math.max(2, sampleCount);
        const pts: Array<{ x: number; y: number; u: number }> = [];
        for (let i = 0; i < count; i++) {
          const u = i / (count - 1);
          const pt = pathEl.getPointAtLength(total * u);
          if (Number.isFinite(pt.x) && Number.isFinite(pt.y)) {
            pts.push({ x: pt.x, y: pt.y, u });
          }
        }
        if (pts.length >= 2) return pts;
      }
    } catch {
      // Fallback to coordinate extraction below if running in JSDOM without SVGPathElement geometry.
    }
  }
  const nums =
    d
      .match(/-?\d+(?:\.\d+)?/g)
      ?.map(Number)
      .filter(Number.isFinite) ?? [];
  const fallback: Array<{ x: number; y: number; u: number }> = [];
  for (let i = 0; i + 1 < nums.length; i += 2) {
    fallback.push({ x: nums[i]!, y: nums[i + 1]!, u: 0 });
  }
  if (fallback.length >= 2) {
    return fallback.map((pt, idx) => ({ ...pt, u: idx / (fallback.length - 1) }));
  }
  return fallback;
}

function buildSparklesForPath(
  pathId: string,
  d: string,
  seed: number,
  delayMs: number,
  durationMs: number,
): ReadonlyArray<ResolvedSparkle> {
  const sampled = sampleSvgPathPoints(d, 10);
  if (sampled.length < 2) return [];
  const rand = seededRand(seed * 97 + 13);
  const sparkles: Array<ResolvedSparkle> = [];
  const count = Math.min(9, Math.max(4, Math.floor(sampled.length * 0.85)));
  for (let i = 0; i < count; i++) {
    const pickIdx = Math.min(
      sampled.length - 1,
      Math.max(0, Math.round(((i + 0.35 + rand() * 0.3) / count) * (sampled.length - 1))),
    );
    const base = sampled[pickIdx]!;
    const angle = rand() * Math.PI * 2;
    const spread = 5 + rand() * 14;
    const isStar = i % 2 === 0;
    sparkles.push({
      id: `${pathId}-sp${i}`,
      x: base.x + Math.cos(angle) * spread,
      y: base.y + Math.sin(angle) * spread,
      size: isStar ? 4.5 + rand() * 4.5 : 1.6 + rand() * 1.9,
      kind: isStar ? "star" : "dot",
      rotationDeg: Math.round(rand() * 45),
      delayMs: Math.round(delayMs + base.u * durationMs),
      opacity: 0.72 + rand() * 0.28,
    });
  }
  return sparkles;
}

function buildResolvedStroke(stroke: LiveVoiceDrawingStroke): ResolvedStroke | null {
  const palette = NEON_STROKE_COLORS[stroke.color] ?? NEON_STROKE_COLORS.cyan;
  const strokeWidth = Math.max(2.6, Math.min(5.2, stroke.strokeWidth * 0.92));
  const fill = stroke.fill ? `${palette.main}1a` : "none";

  const rawPaths: Array<{ readonly d: string; readonly fillable?: boolean }> = [];
  let label: { readonly text: string; readonly x: number; readonly y: number } | undefined;

  const rect = getLiveRect(stroke.targetElement, stroke.rect);

  if (stroke.shape === "circle" || stroke.shape === "ellipse") {
    if (!rect) return null;
    const padX = Math.max(12, Math.min(22, rect.width * 0.14));
    const padY = Math.max(10, Math.min(18, rect.height * 0.2));
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const rx = (rect.width + padX * 2) / 2;
    const ry = (rect.height + padY * 2) / 2;
    const rad = Math.max(rx, ry);
    rawPaths.push({
      d:
        stroke.shape === "circle" && Math.abs(rx - ry) < 16
          ? ellipsePath(cx, cy, rad, rad)
          : ellipsePath(cx, cy, rx, ry),
      fillable: true,
    });
    if (stroke.label) {
      label = { text: stroke.label, x: cx, y: Math.max(24, rect.top - padY - 14) };
    }
  } else if (stroke.shape === "box") {
    if (!rect) return null;
    const pad = 8;
    rawPaths.push({
      d: roundedRectPath(
        rect.left - pad,
        rect.top - pad,
        rect.width + pad * 2,
        rect.height + pad * 2,
        8,
      ),
      fillable: true,
    });
    if (stroke.label) {
      label = {
        text: stroke.label,
        x: rect.left + rect.width / 2,
        y: Math.max(24, rect.top - pad - 14),
      };
    }
  } else if (stroke.shape === "underline") {
    if (!rect) return null;
    const y = rect.top + rect.height + 5;
    rawPaths.push({
      d: `M ${(rect.left - 3).toFixed(1)} ${y.toFixed(1)} Q ${(rect.left + rect.width / 2).toFixed(1)} ${(y + 3).toFixed(1)} ${(rect.left + rect.width + 3).toFixed(1)} ${y.toFixed(1)}`,
    });
    if (stroke.label) {
      label = { text: stroke.label, x: rect.left + rect.width / 2, y: y + 20 };
    }
  } else if (stroke.shape === "arrow" || stroke.shape === "line") {
    const rawTo = getAnchorPoint(stroke.toElement, stroke.to);
    const rawFrom = getAnchorPoint(stroke.fromElement, stroke.from, rawTo);
    const start = rawFrom;
    const end = getAnchorPoint(stroke.toElement, stroke.to, start);
    if (!start || !end) return null;

    if (stroke.shape === "line") {
      rawPaths.push({
        d: `M ${start.x.toFixed(1)} ${start.y.toFixed(1)} L ${end.x.toFixed(1)} ${end.y.toFixed(1)}`,
      });
    } else {
      const dx = end.x - start.x;
      const dy = end.y - start.y;
      const dist = Math.hypot(dx, dy);
      const bend = Math.min(48, Math.max(16, dist * 0.18));
      const nx = dist > 1 ? -dy / dist : 0;
      const ny = dist > 1 ? dx / dist : -1;
      const ctrlX = (start.x + end.x) / 2 + nx * bend;
      const ctrlY = (start.y + end.y) / 2 + ny * bend;

      rawPaths.push({
        d: `M ${start.x.toFixed(1)} ${start.y.toFixed(1)} Q ${ctrlX.toFixed(1)} ${ctrlY.toFixed(1)} ${end.x.toFixed(1)} ${end.y.toFixed(1)}`,
      });
      const angle = Math.atan2(end.y - ctrlY, end.x - ctrlX);
      const headLen = Math.min(18, Math.max(11, dist * 0.16));
      const wing1: [number, number] = [
        end.x - Math.cos(angle - 0.5) * headLen,
        end.y - Math.sin(angle - 0.5) * headLen,
      ];
      const wing2: [number, number] = [
        end.x - Math.cos(angle + 0.5) * headLen,
        end.y - Math.sin(angle + 0.5) * headLen,
      ];
      rawPaths.push({
        d: polygonPath([wing1, [end.x, end.y], wing2], false),
      });
      if (stroke.label) {
        label = { text: stroke.label, x: ctrlX, y: ctrlY - 14 };
      }
    }
  } else if (stroke.shape === "curve" && stroke.points && stroke.points.length >= 2) {
    rawPaths.push({ d: smoothSplinePath(stroke.points, false) });
    if (stroke.label) {
      const mid = stroke.points[Math.floor(stroke.points.length / 2)]!;
      label = { text: stroke.label, x: mid[0], y: mid[1] - 16 };
    }
  } else if (stroke.shape === "polygon" && stroke.points && stroke.points.length >= 3) {
    rawPaths.push({ d: polygonPath(stroke.points, true), fillable: true });
    if (stroke.label) {
      const first = stroke.points[0]!;
      label = { text: stroke.label, x: first[0], y: first[1] - 16 };
    }
  } else if (stroke.shape === "path" && stroke.svgPath) {
    rawPaths.push({ d: stroke.svgPath, fillable: true });
    if (stroke.label && rect) {
      label = { text: stroke.label, x: rect.left + rect.width / 2, y: Math.max(24, rect.top - 16) };
    }
  } else if (stroke.shape === "doodle") {
    const vw = typeof window !== "undefined" ? window.innerWidth : 1280;
    const vh = typeof window !== "undefined" ? window.innerHeight : 800;
    const cx = rect ? rect.left + rect.width / 2 : (stroke.to?.x ?? stroke.from?.x ?? vw * 0.5);
    const cy = rect ? rect.top + rect.height / 2 : (stroke.to?.y ?? stroke.from?.y ?? vh * 0.46);
    const maxDoodleSize = Math.max(240, Math.min(vw, vh) * 0.94);
    const size = rect
      ? Math.max(24, Math.min(maxDoodleSize, Math.max(rect.width, rect.height)))
      : 88;
    for (const d of buildDoodlePaths(stroke.doodle ?? "star", cx, cy, size)) {
      rawPaths.push({ d, fillable: true });
    }
    if (stroke.label) {
      label = { text: stroke.label, x: cx, y: Math.max(24, cy - size / 2 - 16) };
    }
  } else if (stroke.shape === "note" && stroke.label) {
    const x = rect ? rect.left + rect.width / 2 : (stroke.to?.x ?? stroke.from?.x ?? 240);
    const y = rect ? Math.max(28, rect.top - 18) : (stroke.to?.y ?? stroke.from?.y ?? 200);
    label = { text: stroke.label, x, y };
  }

  const paths: Array<ResolvedPath> = rawPaths
    .filter((entry) => entry.d.trim().length > 0)
    .map((entry, idx) => ({
      id: `${stroke.id}-p${idx}`,
      d: entry.d,
      stroke: palette.main,
      coreStroke: palette.core,
      strokeWidth,
      fill: entry.fillable ? fill : "none",
    }));

  if (paths.length === 0 && !label) return null;
  return {
    id: stroke.id,
    seed: stroke.seed,
    color: palette.main,
    coreColor: palette.core,
    hueDeg: palette.hueDeg,
    paths,
    label,
  };
}

export function scheduleResolvedDrawings(
  strokes: ReadonlyArray<LiveVoiceDrawingStroke>,
): ReadonlyArray<ScheduledStroke> {
  const resolved: Array<ResolvedStroke> = [];
  for (const stroke of strokes) {
    const built = buildResolvedStroke(stroke);
    if (built) resolved.push(built);
  }

  const scheduled: Array<ScheduledStroke> = [];
  let cursorMs = LEAD_IN_SWOOP_MS;
  for (const item of resolved) {
    const timedPaths: Array<ScheduledPath> = [];
    for (let pathIdx = 0; pathIdx < item.paths.length; pathIdx++) {
      const path = item.paths[pathIdx]!;
      const durationMs = pathIdx === 0 ? 540 : 340;
      const sparkles = buildSparklesForPath(
        path.id,
        path.d,
        item.seed + pathIdx * 31,
        cursorMs,
        durationMs,
      );
      timedPaths.push({ ...path, delayMs: cursorMs, durationMs, sparkles });
      cursorMs += durationMs + INTER_PATH_HOP_MS;
    }
    const labelDelayMs = Math.max(LEAD_IN_SWOOP_MS, cursorMs - INTER_PATH_HOP_MS + 40);
    scheduled.push({ ...item, timedPaths, labelDelayMs });
  }
  return scheduled;
}

/**
 * Builds a synchronized Orb flight track that flies from Orb's current position,
 * physically traces along every neon stroke path in real time as it draws, and
 * gracefully parks beside the finished artwork.
 */
export function buildOrbDrawingFlightTrack(input: {
  readonly strokes: ReadonlyArray<LiveVoiceDrawingStroke>;
  readonly startX: number;
  readonly startY: number;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
}): DesktopLiveVoiceOrbExpressionTrack | null {
  const scheduled = scheduleResolvedDrawings(input.strokes);
  const segments: Array<{
    readonly delayMs: number;
    readonly durationMs: number;
    readonly hueDeg: number;
    readonly pts: ReadonlyArray<{ readonly x: number; readonly y: number; readonly u: number }>;
  }> = [];

  for (const item of scheduled) {
    for (const path of item.timedPaths) {
      const pts = sampleSvgPathPoints(path.d, 16);
      if (pts.length >= 2) {
        segments.push({
          delayMs: path.delayMs,
          durationMs: path.durationMs,
          hueDeg: item.hueDeg,
          pts,
        });
      }
    }
  }
  if (segments.length === 0) return null;

  const vw = Math.max(320, input.viewportWidth);
  const vh = Math.max(240, input.viewportHeight);
  const clampX = (x: number) => Math.min(vw - 16, Math.max(16, x));
  const clampY = (y: number) => Math.min(vh - 16, Math.max(16, y));

  const lastSeg = segments[segments.length - 1]!;
  const lastPt = lastSeg.pts[lastSeg.pts.length - 1]!;
  const settleOffsetX = lastPt.x > vw * 0.72 ? -86 : 86;
  const parkX = clampX(lastPt.x + settleOffsetX);
  const parkY = clampY(lastPt.y - 24);
  const settleMs = 340;
  const totalDurationMs = Math.min(
    9000,
    Math.max(900, lastSeg.delayMs + lastSeg.durationMs + settleMs),
  );

  const sampleAtMs = (
    ms: number,
  ): {
    readonly x: number;
    readonly y: number;
    readonly scale: number;
    readonly hueShift: number;
    readonly ringCount: number;
    readonly ringOpacity: number;
    readonly lobes: number;
    readonly lobeDepth: number;
  } => {
    const firstSeg = segments[0]!;
    const firstPt = firstSeg.pts[0]!;
    // Initial swoop to start of first stroke
    if (ms <= firstSeg.delayMs) {
      const u = firstSeg.delayMs > 0 ? Math.min(1, Math.max(0, ms / firstSeg.delayMs)) : 1;
      const e = u * u * (3 - 2 * u);
      return {
        x: clampX(input.startX + (firstPt.x - input.startX) * e),
        y: clampY(input.startY + (firstPt.y - input.startY) * e),
        scale: 1 - 0.34 * e,
        hueShift: firstSeg.hueDeg * 0.55 * e,
        ringCount: 1,
        ringOpacity: 0.45 * e,
        lobes: 4,
        lobeDepth: 0.04 * e,
      };
    }

    for (let s = 0; s < segments.length; s++) {
      const seg = segments[s]!;
      const segEnd = seg.delayMs + seg.durationMs;
      if (ms <= segEnd) {
        const u =
          seg.durationMs > 0 ? Math.min(1, Math.max(0, (ms - seg.delayMs) / seg.durationMs)) : 1;
        const scaledIdx = u * (seg.pts.length - 1);
        const i0 = Math.floor(scaledIdx);
        const i1 = Math.min(seg.pts.length - 1, i0 + 1);
        const frac = scaledIdx - i0;
        const p0 = seg.pts[i0]!;
        const p1 = seg.pts[i1]!;
        return {
          x: clampX(p0.x + (p1.x - p0.x) * frac),
          y: clampY(p0.y + (p1.y - p0.y) * frac),
          scale: 0.64,
          hueShift: seg.hueDeg * 0.62,
          ringCount: 1,
          ringOpacity: 0.62,
          lobes: 4,
          lobeDepth: 0.055,
        };
      }
      const next = segments[s + 1];
      if (next && ms < next.delayMs) {
        const gap = Math.max(1, next.delayMs - segEnd);
        const u = Math.min(1, Math.max(0, (ms - segEnd) / gap));
        const e = u * u * (3 - 2 * u);
        const fromPt = seg.pts[seg.pts.length - 1]!;
        const toPt = next.pts[0]!;
        const arcLift = Math.sin(u * Math.PI) * 18;
        return {
          x: clampX(fromPt.x + (toPt.x - fromPt.x) * e),
          y: clampY(fromPt.y + (toPt.y - fromPt.y) * e - arcLift),
          scale: 0.68 + Math.sin(u * Math.PI) * 0.1,
          hueShift: (seg.hueDeg + (next.hueDeg - seg.hueDeg) * e) * 0.55,
          ringCount: 1,
          ringOpacity: 0.42,
          lobes: 4,
          lobeDepth: 0.035,
        };
      }
    }

    // Final flourish & park cleanly beside the drawing
    const endStart = lastSeg.delayMs + lastSeg.durationMs;
    const u = Math.min(1, Math.max(0, (ms - endStart) / Math.max(1, totalDurationMs - endStart)));
    const e = 1 - Math.pow(1 - u, 3);
    const pop = Math.sin(u * Math.PI) * 0.12;
    return {
      x: clampX(lastPt.x + (parkX - lastPt.x) * e),
      y: clampY(lastPt.y + (parkY - lastPt.y) * e),
      scale: 0.64 + (1 - 0.64) * e + pop,
      hueShift: lastSeg.hueDeg * 0.55 * (1 - e),
      ringCount: u < 0.85 ? 1 : 0,
      ringOpacity: 0.52 * (1 - e),
      lobes: 0,
      lobeDepth: 0,
    };
  };

  const frameCount = Math.min(220, Math.max(36, Math.round(totalDurationMs / 24)));
  const frames: Array<DesktopLiveVoiceOrbExpressionPoint> = [];
  for (let i = 0; i < frameCount; i++) {
    const u = i / (frameCount - 1);
    const ms = u * totalDurationMs;
    const sample = sampleAtMs(ms);
    frames.push({
      u,
      x: sample.x,
      y: sample.y,
      expr: {
        hueShift: sample.hueShift,
        accentHueShift: sample.hueShift * 0.65,
        saturation: 1.22,
        glow: 1.32,
        scale: sample.scale,
        stretchX: 1,
        stretchY: 1,
        tilt: 0,
        lobes: sample.lobes,
        lobeDepth: sample.lobeDepth,
        lobeSpin: u * Math.PI * 3.5,
        puffSpread: 1.05,
        turbulence: 0.9,
        coreScale: 1.12,
        ringCount: sample.ringCount,
        ringOpacity: sample.ringOpacity,
        ringTilt: u * Math.PI * 2.2,
        sparkRate: 1.45,
      },
    });
  }

  return {
    id: `draw-trace-${Date.now()}-${Math.floor(Math.random() * 10000)}`,
    durationMs: totalDurationMs,
    space: "viewport",
    frames,
  };
}

function sparkleStarPath(x: number, y: number, r: number): string {
  const inner = r * 0.24;
  return [
    `M ${x.toFixed(1)} ${(y - r).toFixed(1)}`,
    `Q ${(x + inner * 0.4).toFixed(1)} ${(y - inner * 0.4).toFixed(1)} ${(x + r).toFixed(1)} ${y.toFixed(1)}`,
    `Q ${(x + inner * 0.4).toFixed(1)} ${(y + inner * 0.4).toFixed(1)} ${x.toFixed(1)} ${(y + r).toFixed(1)}`,
    `Q ${(x - inner * 0.4).toFixed(1)} ${(y + inner * 0.4).toFixed(1)} ${(x - r).toFixed(1)} ${y.toFixed(1)}`,
    `Q ${(x - inner * 0.4).toFixed(1)} ${(y - inner * 0.4).toFixed(1)} ${x.toFixed(1)} ${(y - r).toFixed(1)} Z`,
  ].join(" ");
}

export function LiveVoiceCanvasOverlay() {
  const gt = useGT();
  const drawings = useLiveVoiceStore((state) => state.drawings);
  const [, setLayoutTick] = useState(0);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks scroll and resize events while neon overlays are visible so element-anchored drawings stay aligned
  useEffect(() => {
    if (drawings.length === 0) return;
    const onRelayout = () => setLayoutTick((n) => n + 1);
    window.addEventListener("resize", onRelayout);
    window.addEventListener("scroll", onRelayout, true);
    return () => {
      window.removeEventListener("resize", onRelayout);
      window.removeEventListener("scroll", onRelayout, true);
    };
  }, [drawings.length]);

  if (drawings.length === 0) return null;

  const scheduled = scheduleResolvedDrawings(drawings);

  return (
    <div
      data-live-voice-root
      data-testid="live-voice-canvas-overlay"
      className="pointer-events-none fixed inset-0 z-89 overflow-hidden"
    >
      <svg className="size-full overflow-visible" width="100%" height="100%" aria-hidden="true">
        <defs>
          <filter
            id="orb-neon-bloom-wide"
            x="-30%"
            y="-30%"
            width="160%"
            height="160%"
            colorInterpolationFilters="sRGB"
          >
            <feGaussianBlur stdDeviation="6.5" />
          </filter>
          <filter
            id="orb-neon-bloom-mid"
            x="-20%"
            y="-20%"
            width="140%"
            height="140%"
            colorInterpolationFilters="sRGB"
          >
            <feGaussianBlur stdDeviation="2.4" />
          </filter>
          <filter
            id="orb-sparkle-glow"
            x="-60%"
            y="-60%"
            width="220%"
            height="220%"
            colorInterpolationFilters="sRGB"
          >
            <feGaussianBlur stdDeviation="1.6" result="blur" />
            <feMerge>
              <feMergeNode in="blur" />
              <feMergeNode in="SourceGraphic" />
            </feMerge>
          </filter>
        </defs>

        {scheduled.map((item) => (
          <g key={item.id}>
            {item.timedPaths.map((path) => (
              <g key={path.id}>
                {/* 1. Optional translucent ethereal neon wash fill */}
                {path.fill !== "none" ? (
                  <path
                    d={path.d}
                    fill={path.fill}
                    stroke="none"
                    className="live-voice-neon-fill"
                    style={{
                      animationDelay: `${path.delayMs + Math.round(path.durationMs * 0.45)}ms`,
                    }}
                  />
                ) : null}

                {/* 2. Wide soft atmospheric neon halo */}
                <path
                  d={path.d}
                  stroke={path.stroke}
                  strokeWidth={path.strokeWidth * 3.5}
                  fill="none"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeOpacity={0.3}
                  filter="url(#orb-neon-bloom-wide)"
                  pathLength={1}
                  className="live-voice-sketch-path"
                  style={{
                    animationDelay: `${path.delayMs}ms`,
                    animationDuration: `${path.durationMs}ms`,
                  }}
                />

                {/* 3. Vivid mid-glow neon light tube */}
                <path
                  d={path.d}
                  stroke={path.stroke}
                  strokeWidth={path.strokeWidth * 1.65}
                  fill="none"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeOpacity={0.86}
                  filter="url(#orb-neon-bloom-mid)"
                  pathLength={1}
                  className="live-voice-sketch-path"
                  style={{
                    animationDelay: `${path.delayMs}ms`,
                    animationDuration: `${path.durationMs}ms`,
                  }}
                />

                {/* 4. Crisp luminous white-hot inner filament */}
                <path
                  d={path.d}
                  stroke={path.coreStroke}
                  strokeWidth={Math.max(1.4, path.strokeWidth * 0.56)}
                  fill="none"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeOpacity={0.96}
                  pathLength={1}
                  className="live-voice-sketch-path"
                  style={{
                    animationDelay: `${path.delayMs}ms`,
                    animationDuration: `${path.durationMs}ms`,
                  }}
                />

                {/* 5. Ethereal starlight sparkles & stardust motes popping in as Orb traces past */}
                <g filter="url(#orb-sparkle-glow)">
                  {path.sparkles.map((sp) =>
                    sp.kind === "star" ? (
                      <path
                        key={sp.id}
                        d={sparkleStarPath(sp.x, sp.y, sp.size)}
                        fill={path.coreStroke}
                        fillOpacity={sp.opacity}
                        className="live-voice-sparkle"
                        style={{
                          transformOrigin: `${sp.x.toFixed(1)}px ${sp.y.toFixed(1)}px`,
                          animationDelay: `${sp.delayMs}ms`,
                        }}
                      />
                    ) : (
                      <circle
                        key={sp.id}
                        cx={sp.x}
                        cy={sp.y}
                        r={sp.size}
                        fill={path.stroke}
                        fillOpacity={sp.opacity * 0.9}
                        className="live-voice-sparkle"
                        style={{
                          transformOrigin: `${sp.x.toFixed(1)}px ${sp.y.toFixed(1)}px`,
                          animationDelay: `${sp.delayMs}ms`,
                        }}
                      />
                    ),
                  )}
                </g>
              </g>
            ))}
          </g>
        ))}
      </svg>

      {scheduled.map((item) =>
        item.label ? (
          <div
            key={`${item.id}-label`}
            className="live-voice-sketch-label fixed -translate-x-1/2 -translate-y-1/2 rounded-full border bg-popover/90 px-3 py-1 font-mono text-xs font-semibold tracking-wide backdrop-blur-md"
            style={{
              left: Math.min(Math.max(84, item.label.x), window.innerWidth - 84),
              top: Math.min(Math.max(26, item.label.y), window.innerHeight - 30),
              borderColor: `${item.color}99`,
              color: item.coreColor,
              animationDelay: `${item.labelDelayMs}ms`,
              boxShadow: `0 0 16px ${item.color}44, inset 0 0 8px ${item.color}22`,
              textShadow: `0 0 10px ${item.color}cc`,
            }}
          >
            {item.label.text}
          </div>
        ) : null,
      )}

      <div className="pointer-events-auto fixed bottom-4 left-1/2 -translate-x-1/2">
        <Button
          type="button"
          size="xs"
          variant="outline"
          aria-label={gt`Clear drawings`}
          onClick={() => useLiveVoiceStore.getState().clearDrawings()}
        >
          <EraserIcon className="size-3" />
          <span>
            <T>Clear drawings</T>
          </span>
        </Button>
      </div>
    </div>
  );
}
