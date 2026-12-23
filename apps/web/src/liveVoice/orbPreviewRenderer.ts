import type { DesktopLiveVoiceOrbExpressionTrack } from "@t3tools/contracts/ipc";

import { scheduleResolvedDrawings } from "../components/liveVoice/LiveVoiceCanvasOverlay";
import { paintOrb } from "../components/liveVoice/orbRenderer";
import type {
  LiveVoiceAudioTelemetry,
  LiveVoiceDrawingStroke,
  LiveVoiceMood,
} from "./liveVoiceStore";
import { sampleOrbExpressionTrack } from "./orbExpressionEngine";

export interface OrbVisualPreviewImage {
  readonly dataUrl: string;
  readonly width: number;
  readonly height: number;
  readonly byteLength: number;
}

function estimateDataUrlBytes(dataUrl: string): number {
  const comma = dataUrl.indexOf(",");
  if (comma === -1) return dataUrl.length;
  return Math.round(((dataUrl.length - comma - 1) * 3) / 4);
}

function formatFrameMetrics(frame: {
  readonly hueShift: number;
  readonly scale: number;
  readonly lobes: number;
  readonly lobeDepth: number;
  readonly ringCount: number;
  readonly ringOpacity: number;
  readonly tilt: number;
}): string {
  const parts: string[] = [];
  if (Math.abs(frame.hueShift) >= 4) {
    parts.push(`hue ${frame.hueShift > 0 ? "+" : ""}${Math.round(frame.hueShift)}°`);
  }
  if (Math.abs(frame.scale - 1) >= 0.04) {
    parts.push(`${frame.scale.toFixed(2)}x`);
  }
  if (frame.lobes >= 2 && frame.lobeDepth >= 0.03) {
    parts.push(`${Math.round(frame.lobes)} lobes`);
  }
  if (frame.ringCount >= 1 && frame.ringOpacity >= 0.08) {
    parts.push(`${Math.round(frame.ringCount)} ring${frame.ringCount >= 2 ? "s" : ""}`);
  }
  if (parts.length === 0 && Math.abs(frame.tilt) >= 0.08) {
    parts.push(`tilt ${Math.round((frame.tilt * 180) / Math.PI)}°`);
  }
  return parts.length > 0 ? parts.slice(0, 3).join(" · ") : "baseline";
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, r);
}

export function renderOrbExpressionPreview(input: {
  readonly track: DesktopLiveVoiceOrbExpressionTrack;
  readonly mood: LiveVoiceMood;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly frameCount?: number;
}): OrbVisualPreviewImage | null {
  if (typeof document === "undefined") return null;
  const count = Math.min(8, Math.max(4, Math.round(input.frameCount ?? 6)));
  const cols = count <= 4 ? 2 : count <= 6 ? 3 : 4;
  const rows = Math.ceil(count / cols);

  const pad = 16;
  const headerH = 32;
  const gap = 10;
  const sideW = 204;
  const tileW = cols === 4 ? 142 : cols === 3 ? 174 : 230;
  const tileH = 216;
  const gridW = cols * tileW + (cols - 1) * gap;
  const gridH = rows * tileH + (rows - 1) * gap;
  const width = pad * 2 + gridW + gap + sideW;
  const height = pad * 2 + headerH + gridH;

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  // Stage backdrop
  ctx.fillStyle = "#090e1c";
  ctx.fillRect(0, 0, width, height);

  // Header bar
  ctx.fillStyle = "#e2e8f0";
  ctx.font = "600 13px -apple-system, BlinkMacSystemFont, sans-serif";
  ctx.fillText(
    `Orb Expression Preview (${(input.track.durationMs / 1000).toFixed(2)}s · ${count} keyframes · mood: ${input.mood})`,
    pad,
    pad + 18,
  );

  // Scratch canvas for real paintOrb rendering
  const orbCanvas = document.createElement("canvas");
  const orbCanvasSize = 188;
  orbCanvas.width = orbCanvasSize;
  orbCanvas.height = orbCanvasSize;
  const orbCtx = orbCanvas.getContext("2d");
  if (!orbCtx) return null;

  const sampledPoints: Array<{ readonly x: number; readonly y: number; readonly u: number }> = [];

  for (let idx = 0; idx < count; idx++) {
    const u = count === 1 ? 0 : idx / (count - 1);
    const elapsedMs = u * input.track.durationMs;
    const sample = sampleOrbExpressionTrack(input.track, elapsedMs);
    sampledPoints.push({ x: sample.x, y: sample.y, u });

    const col = idx % cols;
    const row = Math.floor(idx / cols);
    const tx = pad + col * (tileW + gap);
    const ty = pad + headerH + row * (tileH + gap);

    drawRoundedRect(ctx, tx, ty, tileW, tileH, 12);
    ctx.fillStyle = "#111930";
    ctx.fill();
    ctx.strokeStyle = "rgba(148, 163, 184, 0.22)";
    ctx.lineWidth = 1;
    ctx.stroke();

    // Velocity cue for aerodynamic squash-and-stretch preview
    const prevSample = sampleOrbExpressionTrack(input.track, Math.max(0, elapsedMs - 32));
    const nextSample = sampleOrbExpressionTrack(
      input.track,
      Math.min(input.track.durationMs, elapsedMs + 32),
    );
    const dtSec = Math.max(
      0.016,
      (Math.min(input.track.durationMs, elapsedMs + 32) - Math.max(0, elapsedMs - 32)) / 1000,
    );
    const telemetry: LiveVoiceAudioTelemetry = {
      inputLevel: 0,
      outputLevel: 0.28,
      bass: 0.22,
      mid: 0.2,
      treble: 0.24,
      dragVx: (nextSample.x - prevSample.x) / dtSec,
      dragVy: (nextSample.y - prevSample.y) / dtSec,
      expression: sample.expr,
    };

    paintOrb(
      orbCtx,
      82,
      1.6 + u * 3.8,
      input.mood,
      "speaking",
      false,
      true,
      false,
      telemetry,
      orbCanvasSize,
      null,
      0,
      1,
    );

    const drawSize = Math.min(tileW - 8, tileH - 44);
    const ox = tx + (tileW - drawSize) / 2;
    const oy = ty + 20 + (tileH - 44 - drawSize) / 2;
    ctx.drawImage(orbCanvas, ox, oy, drawSize, drawSize);

    // Frame timestamp header
    ctx.fillStyle = "#94a3b8";
    ctx.font = "600 11px ui-monospace, SFMono-Regular, monospace";
    const secLabel = `${(elapsedMs / 1000).toFixed(2)}s`;
    const pctLabel = idx === 0 ? "START" : idx === count - 1 ? "END" : `${Math.round(u * 100)}%`;
    ctx.fillText(`#${idx + 1} ${secLabel}`, tx + 10, ty + 18);
    ctx.fillStyle = idx === 0 ? "#38bdf8" : idx === count - 1 ? "#fbbf24" : "#64748b";
    ctx.textAlign = "right";
    ctx.fillText(pctLabel, tx + tileW - 10, ty + 18);
    ctx.textAlign = "left";

    // Bottom metrics caption
    ctx.fillStyle = "#cbd5e1";
    ctx.font = "500 10.5px ui-monospace, SFMono-Regular, monospace";
    ctx.fillText(formatFrameMetrics(sample.expr), tx + 10, ty + tileH - 10);
  }

  // Right sidebar: Smooth Motion Path mini-map
  const sx = pad + gridW + gap;
  const sy = pad + headerH;
  drawRoundedRect(ctx, sx, sy, sideW, gridH, 12);
  ctx.fillStyle = "#111930";
  ctx.fill();
  ctx.strokeStyle = "rgba(148, 163, 184, 0.22)";
  ctx.lineWidth = 1;
  ctx.stroke();

  ctx.fillStyle = "#e2e8f0";
  ctx.font = "600 12px -apple-system, BlinkMacSystemFont, sans-serif";
  ctx.fillText("Motion Path (Viewport)", sx + 12, sy + 22);

  const vw = Math.max(320, input.viewportWidth);
  const vh = Math.max(240, input.viewportHeight);
  const mapMaxW = sideW - 24;
  const mapMaxH = 160;
  const mapScale = Math.min(mapMaxW / vw, mapMaxH / vh);
  const mapW = vw * mapScale;
  const mapH = vh * mapScale;
  const mapX = sx + (sideW - mapW) / 2;
  const mapY = sy + 36;

  drawRoundedRect(ctx, mapX, mapY, mapW, mapH, 8);
  ctx.fillStyle = "#090e1c";
  ctx.fill();
  ctx.strokeStyle = "rgba(148, 163, 184, 0.28)";
  ctx.stroke();

  // Subtle quarter grid
  ctx.strokeStyle = "rgba(148, 163, 184, 0.12)";
  ctx.lineWidth = 1;
  for (const frac of [0.25, 0.5, 0.75]) {
    ctx.beginPath();
    ctx.moveTo(mapX + mapW * frac, mapY);
    ctx.lineTo(mapX + mapW * frac, mapY + mapH);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(mapX, mapY + mapH * frac);
    ctx.lineTo(mapX + mapW, mapY + mapH * frac);
    ctx.stroke();
  }

  // Full smooth path curve
  const frames = input.track.frames;
  let totalTravelPx = 0;
  if (frames.length >= 2) {
    const first = frames[0]!;
    const last = frames[frames.length - 1]!;
    const grad = ctx.createLinearGradient(
      mapX + first.x * mapScale,
      mapY + first.y * mapScale,
      mapX + last.x * mapScale,
      mapY + last.y * mapScale,
    );
    grad.addColorStop(0, "#38bdf8");
    grad.addColorStop(0.5, "#c084fc");
    grad.addColorStop(1, "#fbbf24");
    ctx.strokeStyle = grad;
    ctx.lineWidth = 2.5;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.beginPath();
    for (let i = 0; i < frames.length; i++) {
      const pt = frames[i]!;
      const px = mapX + pt.x * mapScale;
      const py = mapY + pt.y * mapScale;
      if (i === 0) {
        ctx.moveTo(px, py);
      } else {
        const prev = frames[i - 1]!;
        totalTravelPx += Math.hypot(pt.x - prev.x, pt.y - prev.y);
        ctx.lineTo(px, py);
      }
    }
    ctx.stroke();

    // Keyframe markers on path
    for (let i = 0; i < sampledPoints.length; i++) {
      const sp = sampledPoints[i]!;
      const px = mapX + sp.x * mapScale;
      const py = mapY + sp.y * mapScale;
      ctx.beginPath();
      ctx.arc(px, py, i === 0 || i === sampledPoints.length - 1 ? 4.5 : 2.6, 0, Math.PI * 2);
      ctx.fillStyle = i === 0 ? "#38bdf8" : i === sampledPoints.length - 1 ? "#fbbf24" : "#e2e8f0";
      ctx.fill();
    }
  }

  // Path summary block
  const startPt = frames[0]!;
  const endPt = frames[frames.length - 1]!;
  let maxScale = 1;
  let maxHueAbs = 0;
  let maxRings = 0;
  let maxLobes = 0;
  for (const f of frames) {
    if (f.expr.scale > maxScale) maxScale = f.expr.scale;
    if (Math.abs(f.expr.hueShift) > maxHueAbs) maxHueAbs = Math.abs(f.expr.hueShift);
    if (f.expr.ringCount > maxRings) maxRings = f.expr.ringCount;
    if (f.expr.lobeDepth > 0.03 && f.expr.lobes > maxLobes) maxLobes = f.expr.lobes;
  }

  const infoY = mapY + mapH + 22;
  ctx.fillStyle = "#94a3b8";
  ctx.font = "500 11px ui-monospace, SFMono-Regular, monospace";
  const lines = [
    `Start: (${Math.round(startPt.x)}, ${Math.round(startPt.y)})`,
    `End:   (${Math.round(endPt.x)}, ${Math.round(endPt.y)})`,
    `Travel: ${Math.round(totalTravelPx)} px`,
    `Peak scale: ${maxScale.toFixed(2)}x`,
    `Peak hue: ±${Math.round(maxHueAbs)}°`,
    maxLobes > 0 ? `Shape lobes: ${Math.round(maxLobes)}` : "Shape: smooth plush",
    maxRings > 0 ? `Orbital rings: ${Math.round(maxRings)}` : "Orbital rings: none",
    "Baseline return: yes",
  ];
  lines.forEach((line, i) => {
    ctx.fillStyle = i === 0 ? "#38bdf8" : i === 1 ? "#fbbf24" : "#cbd5e1";
    ctx.fillText(line, sx + 12, infoY + i * 19);
  });

  const dataUrl = canvas.toDataURL("image/jpeg", 0.82);
  return {
    dataUrl,
    width,
    height,
    byteLength: estimateDataUrlBytes(dataUrl),
  };
}

export function renderCrayonDrawingPreview(input: {
  readonly strokes: ReadonlyArray<LiveVoiceDrawingStroke>;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly orbPosition?: { readonly x: number; readonly y: number } | undefined;
}): (OrbVisualPreviewImage & { readonly renderedCount: number }) | null {
  if (typeof document === "undefined") return null;

  const vw = Math.max(320, input.viewportWidth);
  const vh = Math.max(240, input.viewportHeight);
  const pad = 22;
  const headerH = 26;
  const maxStageW = 760;
  const maxStageH = 440;
  const scale = Math.min(maxStageW / vw, maxStageH / vh);
  const stageW = Math.round(vw * scale);
  const stageH = Math.round(vh * scale);
  const width = stageW + pad * 2;
  const height = stageH + pad * 2 + headerH;

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  // Dark matte paper backdrop
  ctx.fillStyle = "#0b0f1a";
  ctx.fillRect(0, 0, width, height);

  ctx.fillStyle = "#e2e8f0";
  ctx.font = "600 12.5px -apple-system, BlinkMacSystemFont, sans-serif";
  ctx.fillText(
    `Ethereal Neon Drawing Preview (${input.strokes.length} stroke${input.strokes.length === 1 ? "" : "s"} · viewport ${Math.round(vw)}×${Math.round(vh)})`,
    pad,
    pad + 12,
  );

  const stageX = pad;
  const stageY = pad + headerH;
  drawRoundedRect(ctx, stageX, stageY, stageW, stageH, 10);
  ctx.fillStyle = "#111726";
  ctx.fill();
  ctx.strokeStyle = "rgba(148, 163, 184, 0.25)";
  ctx.lineWidth = 1;
  ctx.stroke();

  // Subtle 10% normalized coordinate grid so Orb can visually verify positions
  ctx.save();
  drawRoundedRect(ctx, stageX, stageY, stageW, stageH, 10);
  ctx.clip();

  ctx.strokeStyle = "rgba(148, 163, 184, 0.08)";
  ctx.lineWidth = 1;
  ctx.fillStyle = "rgba(148, 163, 184, 0.42)";
  ctx.font = "500 9.5px ui-monospace, SFMono-Regular, monospace";
  for (let step = 1; step < 10; step++) {
    const frac = step / 10;
    const gx = stageX + stageW * frac;
    const gy = stageY + stageH * frac;
    ctx.beginPath();
    ctx.moveTo(gx, stageY);
    ctx.lineTo(gx, stageY + stageH);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(stageX, gy);
    ctx.lineTo(stageX + stageW, gy);
    ctx.stroke();
    if (step % 2 === 0) {
      ctx.fillText(frac.toFixed(1), gx + 3, stageY + 11);
      ctx.fillText(frac.toFixed(1), stageX + 4, gy - 3);
    }
  }

  // Subtle marker showing where Orb currently sits
  if (input.orbPosition) {
    const ox = stageX + input.orbPosition.x * scale;
    const oy = stageY + input.orbPosition.y * scale;
    ctx.beginPath();
    ctx.arc(ox, oy, 11, 0, Math.PI * 2);
    ctx.fillStyle = "rgba(56, 189, 248, 0.2)";
    ctx.fill();
    ctx.strokeStyle = "rgba(56, 189, 248, 0.65)";
    ctx.lineWidth = 1.4;
    ctx.stroke();
    ctx.fillStyle = "#7dd3fc";
    ctx.font = "600 9px -apple-system, BlinkMacSystemFont, sans-serif";
    ctx.textAlign = "center";
    ctx.fillText("Orb", ox, oy + 3);
    ctx.textAlign = "left";
  }

  // Render every ethereal neon light-trail stroke + starlight sparkles + glowing labels
  const scheduled = scheduleResolvedDrawings(input.strokes);
  const renderedCount = scheduled.length;
  const labels: Array<{
    readonly text: string;
    readonly x: number;
    readonly y: number;
    readonly color: string;
    readonly coreColor: string;
  }> = [];

  ctx.save();
  ctx.translate(stageX, stageY);
  ctx.scale(scale, scale);

  for (const resolved of scheduled) {
    ctx.save();
    ctx.lineCap = "round";
    ctx.lineJoin = "round";

    for (const path of resolved.timedPaths) {
      const p2d = new Path2D(path.d);
      if (path.fill && path.fill !== "none") {
        ctx.fillStyle = path.fill;
        // oxlint-disable-next-line unicorn/no-array-fill-with-reference-type -- CanvasRenderingContext2D.fill(Path2D), not Array.prototype.fill
        ctx.fill(p2d);
      }
      if (path.stroke && path.stroke !== "none") {
        // 1. Wide atmospheric neon halo
        ctx.save();
        ctx.strokeStyle = path.stroke;
        ctx.lineWidth = path.strokeWidth * 3.2;
        ctx.globalAlpha = 0.28;
        ctx.shadowColor = path.stroke;
        ctx.shadowBlur = 14;
        ctx.stroke(p2d);
        ctx.restore();

        // 2. Mid neon tube
        ctx.save();
        ctx.strokeStyle = path.stroke;
        ctx.lineWidth = path.strokeWidth * 1.5;
        ctx.globalAlpha = 0.88;
        ctx.shadowColor = path.stroke;
        ctx.shadowBlur = 6;
        ctx.stroke(p2d);
        ctx.restore();

        // 3. White-hot luminous core
        ctx.save();
        ctx.strokeStyle = path.coreStroke;
        ctx.lineWidth = Math.max(1.3, path.strokeWidth * 0.56);
        ctx.globalAlpha = 0.96;
        ctx.stroke(p2d);
        ctx.restore();
      }

      // 4. Starlight sparkles
      for (const sp of path.sparkles) {
        ctx.save();
        ctx.fillStyle = sp.kind === "star" ? path.coreStroke : path.stroke;
        ctx.globalAlpha = sp.opacity;
        ctx.shadowColor = path.stroke;
        ctx.shadowBlur = 5;
        if (sp.kind === "star") {
          const r = sp.size;
          const inner = r * 0.24;
          ctx.beginPath();
          ctx.moveTo(sp.x, sp.y - r);
          ctx.quadraticCurveTo(sp.x + inner * 0.4, sp.y - inner * 0.4, sp.x + r, sp.y);
          ctx.quadraticCurveTo(sp.x + inner * 0.4, sp.y + inner * 0.4, sp.x, sp.y + r);
          ctx.quadraticCurveTo(sp.x - inner * 0.4, sp.y + inner * 0.4, sp.x - r, sp.y);
          ctx.quadraticCurveTo(sp.x - inner * 0.4, sp.y - inner * 0.4, sp.x, sp.y - r);
          ctx.closePath();
          ctx.fill();
        } else {
          ctx.beginPath();
          ctx.arc(sp.x, sp.y, sp.size, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.restore();
      }
    }
    ctx.restore();

    if (resolved.label) {
      labels.push({
        text: resolved.label.text,
        x: resolved.label.x,
        y: resolved.label.y,
        color: resolved.color,
        coreColor: resolved.coreColor,
      });
    }
  }
  ctx.restore();

  // Render glowing neon glass labels in crisp screen space
  for (const lbl of labels) {
    const lx = Math.min(stageX + stageW - 44, Math.max(stageX + 44, stageX + lbl.x * scale));
    const ly = Math.min(stageY + stageH - 18, Math.max(stageY + 18, stageY + lbl.y * scale));
    ctx.save();
    ctx.translate(lx, ly);
    ctx.font = "600 11.5px ui-monospace, SFMono-Regular, Menlo, monospace";
    const textW = ctx.measureText(lbl.text).width;
    const pillW = textW + 18;
    const pillH = 22;
    drawRoundedRect(ctx, -pillW / 2, -pillH / 2, pillW, pillH, 11);
    ctx.fillStyle = "rgba(8, 13, 24, 0.88)";
    ctx.fill();
    ctx.strokeStyle = `${lbl.color}aa`;
    ctx.lineWidth = 1.4;
    ctx.shadowColor = lbl.color;
    ctx.shadowBlur = 8;
    ctx.stroke();
    ctx.fillStyle = lbl.coreColor;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(lbl.text, 0, 0.5);
    ctx.restore();
  }

  ctx.restore();

  const dataUrl = canvas.toDataURL("image/jpeg", 0.82);
  return {
    dataUrl,
    width,
    height,
    byteLength: estimateDataUrlBytes(dataUrl),
    renderedCount,
  };
}
