import { createDesktopOverlayLabelCss } from "./overlayLabelCss.ts";

export const DESKTOP_BLACK_HOLE_WIDTH = 288;
export const DESKTOP_BLACK_HOLE_HEIGHT = 248;
export const DESKTOP_BLACK_HOLE_CENTER_X = 144;
export const DESKTOP_BLACK_HOLE_CENTER_Y = 106;

export function createDesktopBlackHoleOverlayHtml(): string {
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  html, body {
    margin: 0;
    padding: 0;
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: transparent;
    user-select: none;
    -webkit-user-select: none;
    pointer-events: none;
  }
  #wrap {
    position: relative;
    width: ${DESKTOP_BLACK_HOLE_WIDTH}px;
    height: ${DESKTOP_BLACK_HOLE_HEIGHT}px;
    background: transparent;
  }
  canvas {
    display: block;
    width: ${DESKTOP_BLACK_HOLE_WIDTH}px;
    height: ${DESKTOP_BLACK_HOLE_HEIGHT}px;
    background: transparent;
  }
${createDesktopOverlayLabelCss({
  selector: "#label",
  bottomPx: 8,
  borderColor: "rgba(251, 191, 36, 0.28)",
})}
  #label.captured {
    border-color: rgba(125, 211, 252, 0.62);
    color: #f0f9ff;
  }
  #label.hidden-fast {
    opacity: 0;
    transition: opacity 90ms ease;
  }
  #hint {
    display: none;
    font-size: 10px;
    font-weight: 400;
    color: rgba(186, 230, 253, 0.86);
  }
  #label.captured #hint {
    display: block;
  }
</style>
</head>
<body>
<div id="wrap">
  <canvas id="bh"></canvas>
  <div id="label"><span id="label-main">Drag here to remove</span><span id="hint"></span></div>
</div>
<script>
(() => {
  const W = ${DESKTOP_BLACK_HOLE_WIDTH};
  const H = ${DESKTOP_BLACK_HOLE_HEIGHT};
  const CX = ${DESKTOP_BLACK_HOLE_CENTER_X};
  const CY = ${DESKTOP_BLACK_HOLE_CENTER_Y};
  const MIN_FRAME_MS = 15.5;
  const canvas = document.getElementById("bh");
  const ctx = canvas.getContext("2d");
  const label = document.getElementById("label");
  const labelMain = document.getElementById("label-main");
  const hint = document.getElementById("hint");
  const isMac = /mac/i.test(navigator.platform || navigator.userAgent || "");
  hint.textContent = (isMac ? "⌘⇧L" : "Ctrl+Shift+L") + " to bring Orb back";
  const bridge = window.desktopBridge && window.desktopBridge.liveVoiceOrb;

  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.round(W * dpr);
  canvas.height = Math.round(H * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  function makeRadialSprite(size, stops) {
    const c = document.createElement("canvas");
    c.width = size;
    c.height = size;
    const gctx = c.getContext("2d");
    const r = size / 2;
    const g = gctx.createRadialGradient(r, r, 0, r, r, r);
    for (let i = 0; i < stops.length; i++) g.addColorStop(stops[i][0], stops[i][1]);
    gctx.fillStyle = g;
    gctx.fillRect(0, 0, size, size);
    return c;
  }

  // Pre-bake DS9 nebula layers ONCE into 2 composite ring sprites (replaces 24 overlapping screen-blended draw calls/frame!)
  function bakeNebulaOuter() {
    const size = 192;
    const half = size / 2;
    const c = document.createElement("canvas");
    c.width = size;
    c.height = size;
    const g = c.getContext("2d");
    // Base gravity well halo
    const well = g.createRadialGradient(half, half, 12, half, half, half);
    well.addColorStop(0, "rgba(2, 5, 18, 0.94)");
    well.addColorStop(0.32, "rgba(14, 28, 72, 0.72)");
    well.addColorStop(0.62, "rgba(217, 119, 6, 0.28)");
    well.addColorStop(0.84, "rgba(56, 189, 248, 0.12)");
    well.addColorStop(1, "rgba(0, 0, 0, 0)");
    g.fillStyle = well;
    g.fillRect(0, 0, size, size);

    g.globalCompositeOperation = "screen";
    for (let i = 0; i < 12; i++) {
      const a = (i / 12) * Math.PI * 2 + (i % 3) * 0.14;
      const dist = half * (0.48 + (i % 4) * 0.065);
      const px = half + Math.cos(a) * dist;
      const py = half + Math.sin(a) * dist * 0.88;
      const pr = 22 + (i % 5) * 4.5;
      const puff = g.createRadialGradient(px, py, 0, px, py, pr);
      if (i % 3 === 0) {
        puff.addColorStop(0, "rgba(254, 240, 138, 0.56)");
        puff.addColorStop(0.45, "rgba(245, 158, 11, 0.36)");
        puff.addColorStop(1, "rgba(180, 83, 9, 0)");
      } else if (i % 3 === 1) {
        puff.addColorStop(0, "rgba(253, 224, 71, 0.50)");
        puff.addColorStop(0.45, "rgba(217, 119, 6, 0.30)");
        puff.addColorStop(1, "rgba(30, 58, 138, 0)");
      } else {
        puff.addColorStop(0, "rgba(186, 230, 253, 0.44)");
        puff.addColorStop(0.5, "rgba(56, 189, 248, 0.26)");
        puff.addColorStop(1, "rgba(37, 99, 235, 0)");
      }
      g.fillStyle = puff;
      g.beginPath();
      g.arc(px, py, pr, 0, Math.PI * 2);
      g.fill();
    }
    return c;
  }

  function bakeNebulaInner() {
    const size = 160;
    const half = size / 2;
    const c = document.createElement("canvas");
    c.width = size;
    c.height = size;
    const g = c.getContext("2d");
    g.globalCompositeOperation = "screen";
    for (let i = 0; i < 12; i++) {
      const inner = i >= 6;
      const a = ((i % 6) / 6) * Math.PI * 2 + (inner ? 0.52 : 0.22);
      const dist = half * (inner ? 0.34 + (i % 3) * 0.05 : 0.52 + (i % 3) * 0.06);
      const px = half + Math.cos(a) * dist;
      const py = half + Math.sin(a) * dist * 0.88;
      const pr = inner ? 18 + (i % 3) * 3 : 22 + (i % 3) * 4;
      const puff = g.createRadialGradient(px, py, 0, px, py, pr);
      if (inner) {
        puff.addColorStop(0, "rgba(240, 249, 255, 0.64)");
        puff.addColorStop(0.45, "rgba(125, 211, 252, 0.40)");
        puff.addColorStop(1, "rgba(37, 99, 235, 0)");
      } else {
        puff.addColorStop(0, "rgba(125, 211, 252, 0.52)");
        puff.addColorStop(0.5, "rgba(37, 99, 235, 0.28)");
        puff.addColorStop(1, "rgba(15, 23, 42, 0)");
      }
      g.fillStyle = puff;
      g.beginPath();
      g.arc(px, py, pr, 0, Math.PI * 2);
      g.fill();
    }
    return c;
  }

  // Pre-baked aperture (radiant photon rim + deep indigo-obsidian throat combined into ONE sprite!)
  function bakeAperture() {
    const size = 128;
    const half = size / 2;
    const c = document.createElement("canvas");
    c.width = size;
    c.height = size;
    const g = c.getContext("2d");
    const horizon = half * 0.64;

    const rim = g.createRadialGradient(half, half, horizon * 0.8, half, half, half);
    rim.addColorStop(0, "rgba(0, 0, 0, 0)");
    rim.addColorStop(0.28, "rgba(255, 255, 255, 0.92)");
    rim.addColorStop(0.48, "rgba(125, 211, 252, 0.78)");
    rim.addColorStop(0.76, "rgba(251, 191, 36, 0.44)");
    rim.addColorStop(1, "rgba(37, 99, 235, 0)");
    g.fillStyle = rim;
    g.fillRect(0, 0, size, size);

    const throat = g.createRadialGradient(half, half, 0, half, half, horizon);
    throat.addColorStop(0, "#01030b");
    throat.addColorStop(0.68, "#040a1f");
    throat.addColorStop(0.92, "#0c1d4a");
    throat.addColorStop(1, "rgba(56, 189, 248, 0.45)");
    g.fillStyle = throat;
    g.beginPath();
    g.arc(half, half, horizon, 0, Math.PI * 2);
    g.fill();
    return c;
  }

  const SPRITE_NEBULA_OUTER = bakeNebulaOuter();
  const SPRITE_NEBULA_INNER = bakeNebulaInner();
  const SPRITE_APERTURE = bakeAperture();
  const SPRITE_WAVE_CYAN = makeRadialSprite(96, [
    [0, "rgba(56, 189, 248, 0)"],
    [0.72, "rgba(56, 189, 248, 0)"],
    [0.86, "rgba(125, 211, 252, 0.82)"],
    [1, "rgba(37, 99, 235, 0)"],
  ]);
  const SPRITE_WAVE_GOLD = makeRadialSprite(96, [
    [0, "rgba(253, 224, 71, 0)"],
    [0.72, "rgba(253, 224, 71, 0)"],
    [0.86, "rgba(253, 224, 71, 0.70)"],
    [1, "rgba(217, 119, 6, 0)"],
  ]);
  const SPRITE_FLARE_HALO = makeRadialSprite(128, [
    [0, "rgba(255, 255, 255, 0.98)"],
    [0.2, "rgba(186, 230, 253, 0.82)"],
    [0.48, "rgba(56, 189, 248, 0.4)"],
    [0.76, "rgba(251, 191, 36, 0.16)"],
    [1, "rgba(0, 0, 0, 0)"],
  ]);
  const SPRITE_MOTE_CYAN = makeRadialSprite(32, [
    [0, "rgba(255, 255, 255, 0.98)"],
    [0.28, "rgba(186, 230, 253, 0.78)"],
    [0.65, "rgba(56, 189, 248, 0.24)"],
    [1, "rgba(56, 189, 248, 0)"],
  ]);
  const SPRITE_MOTE_GOLD = makeRadialSprite(32, [
    [0, "rgba(255, 255, 255, 0.96)"],
    [0.28, "rgba(254, 240, 138, 0.78)"],
    [0.65, "rgba(251, 191, 36, 0.24)"],
    [1, "rgba(251, 191, 36, 0)"],
  ]);

  let targetVisible = false;
  let targetProximity = 0;
  let captured = false;
  let swallowProgress = 0;
  let pullAngle = -Math.PI * 0.75;
  let smoothPullAngle = pullAngle;

  let appear = 0;
  let smoothProx = 0;
  let flareActive = false;
  let flareProgress = 0;
  let t = 0;
  let lastMs = performance.now();
  let lastPaintMs = 0;
  let rafId = null;

  // 52 accelerating Hoover inflow ribbons batched into 3 crisp tone buckets (ZERO per-stream gradients!)
  const STREAM_TONES = [
    { tail: "rgba(125, 211, 252, 0.36)", tip: "rgba(224, 242, 254, 0.82)" },
    { tail: "rgba(253, 224, 71, 0.32)", tip: "rgba(254, 249, 195, 0.78)" },
    { tail: "rgba(186, 230, 253, 0.34)", tip: "rgba(255, 255, 255, 0.84)" },
  ];
  const streamsByTone = [[], [], []];
  const allStreams = [];
  for (let i = 0; i < 52; i++) {
    const s = {
      angle: (i * 2.399963) % (Math.PI * 2),
      radiusFrac: (i * 0.173) % 1,
      speed: 0.66 + (i % 9) * 0.09,
      curveSign: i % 2 === 0 ? 1 : 0.72,
    };
    streamsByTone[i % 3].push(s);
    allStreams.push(s);
  }

  // 16 soft glowing plasma motes drawn inward on the side facing Orb
  const pullMotes = [];
  for (let i = 0; i < 16; i++) {
    const norm = i / 15 - 0.5;
    pullMotes.push({
      spread: norm * 0.92,
      phase: (i * 0.293) % 1,
      speed: 1.05 + (i % 5) * 0.18,
      size: 4.5 + (i % 4) * 1.9,
      gold: i % 3 === 1,
      swirlSign: i % 2 === 0 ? 1 : -1,
    });
  }

  const flareSparks = [];
  for (let i = 0; i < 16; i++) {
    flareSparks.push({
      angle: (i / 16) * Math.PI * 2 + (i % 3) * 0.17,
      dist: 20 + (i % 5) * 15,
      size: 1.1 + (i % 3) * 0.75,
      gold: i % 3 === 0,
    });
  }

  function easeOutCubic(u) {
    const c = Math.max(0, Math.min(1, u));
    return 1 - (1 - c) * (1 - c) * (1 - c);
  }

  function easeInOutQuad(u) {
    const c = Math.max(0, Math.min(1, u));
    return c < 0.5 ? 2 * c * c : 1 - Math.pow(-2 * c + 2, 2) / 2;
  }

  function drawStarSpike(angle, length, thickness, alpha, tint) {
    if (length <= 1 || alpha <= 0.01) return;
    ctx.save();
    ctx.rotate(angle);
    const grad = ctx.createLinearGradient(-length, 0, length, 0);
    grad.addColorStop(0, "rgba(" + tint + ", 0)");
    grad.addColorStop(0.32, "rgba(" + tint + ", " + (alpha * 0.36).toFixed(3) + ")");
    grad.addColorStop(0.46, "rgba(255, 255, 255, " + Math.min(1, alpha * 0.96).toFixed(3) + ")");
    grad.addColorStop(0.5, "rgba(255, 255, 255, " + Math.min(1, alpha * 1.2).toFixed(3) + ")");
    grad.addColorStop(0.54, "rgba(255, 255, 255, " + Math.min(1, alpha * 0.96).toFixed(3) + ")");
    grad.addColorStop(0.68, "rgba(" + tint + ", " + (alpha * 0.36).toFixed(3) + ")");
    grad.addColorStop(1, "rgba(" + tint + ", 0)");
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.moveTo(-length, 0);
    ctx.quadraticCurveTo(0, -thickness, length, 0);
    ctx.quadraticCurveTo(0, thickness, -length, 0);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }

  function drawIgnitionStar(peak, sizeScale) {
    if (peak <= 0.01) return;
    ctx.save();
    ctx.globalCompositeOperation = "lighter";
    const glowR = (24 + peak * 24) * sizeScale;
    ctx.globalAlpha = Math.min(1, peak * 0.95);
    ctx.drawImage(SPRITE_FLARE_HALO, -glowR, -glowR, glowR * 2, glowR * 2);
    ctx.globalAlpha = 1;
    drawStarSpike(0, (34 + peak * 54) * sizeScale, (2.2 * peak + 0.5) * sizeScale, peak * 0.98, "125, 211, 252");
    drawStarSpike(Math.PI / 2, (20 + peak * 34) * sizeScale, (1.6 * peak + 0.35) * sizeScale, peak * 0.9, "254, 240, 138");
    drawStarSpike(Math.PI / 4, (12 + peak * 20) * sizeScale, (1.1 * peak + 0.2) * sizeScale, peak * 0.65, "186, 230, 253");
    drawStarSpike(-Math.PI / 4, (12 + peak * 20) * sizeScale, (1.1 * peak + 0.2) * sizeScale, peak * 0.65, "253, 224, 71");
    ctx.restore();
  }

  function drawWarpFlare(u) {
    const rise = Math.min(1, u / 0.14);
    const fall = u < 0.14 ? 1 : Math.pow(Math.max(0, 1 - (u - 0.14) / 0.86), 1.55);
    const intensity = easeOutCubic(rise) * fall;
    if (intensity <= 0.005) return;

    ctx.save();
    ctx.translate(CX, CY);
    ctx.globalCompositeOperation = "lighter";

    const haloR = (22 + easeOutCubic(Math.min(1, u * 1.7)) * 72) * (0.65 + intensity * 0.35);
    ctx.globalAlpha = intensity;
    ctx.drawImage(SPRITE_FLARE_HALO, -haloR, -haloR, haloR * 2, haloR * 2);

    if (u < 0.68) {
      const waveU = u / 0.68;
      const waveOuter = 14 + easeOutCubic(waveU) * 74;
      ctx.globalAlpha = Math.sin(waveU * Math.PI) * 0.36 * (1 - waveU * 0.5);
      ctx.drawImage(SPRITE_WAVE_CYAN, -waveOuter, -waveOuter, waveOuter * 2, waveOuter * 2);
    }
    ctx.globalAlpha = 1;

    const streakLen = (58 + easeOutCubic(rise) * 80) * (0.42 + 0.58 * fall);
    drawStarSpike(0, streakLen, 4.0 * intensity + 0.6, intensity * 0.98, "125, 211, 252");
    drawStarSpike(0, streakLen * 0.82, 1.9 * intensity + 0.3, intensity, "254, 243, 199");

    const vertLen = (30 + easeOutCubic(rise) * 52) * (0.34 + 0.66 * fall);
    drawStarSpike(Math.PI / 2, vertLen, 2.8 * intensity + 0.4, intensity * 0.94, "186, 230, 253");

    const diagRot = u * 0.32;
    const diagLen = (20 + easeOutCubic(rise) * 34) * (0.28 + 0.72 * fall);
    drawStarSpike(Math.PI / 4 + diagRot, diagLen, 1.6 * intensity + 0.25, intensity * 0.72, "253, 224, 71");
    drawStarSpike(-Math.PI / 4 + diagRot, diagLen, 1.6 * intensity + 0.25, intensity * 0.72, "125, 211, 252");

    const coreR = Math.max(1.5, 13 * intensity);
    ctx.globalAlpha = Math.min(1, intensity * 1.15);
    ctx.drawImage(SPRITE_FLARE_HALO, -coreR, -coreR, coreR * 2, coreR * 2);

    const sparkU = easeOutCubic(u);
    for (let i = 0; i < flareSparks.length; i++) {
      const s = flareSparks[i];
      const sr = 6 + s.dist * sparkU;
      const twinkle = 0.45 + 0.55 * Math.sin(u * 28 + i * 2.3);
      const sa = intensity * twinkle * (1 - u * 0.3);
      if (sa <= 0.02) continue;
      const sx = Math.cos(s.angle + u * 0.24) * sr;
      const sy = Math.sin(s.angle + u * 0.24) * sr * 0.72;
      ctx.globalAlpha = sa;
      ctx.fillStyle = s.gold ? "#fef08a" : "#e0f2fe";
      ctx.beginPath();
      ctx.arc(sx, sy, s.size * (0.35 + 0.65 * fall), 0, Math.PI * 2);
      ctx.fill();
    }

    ctx.restore();
  }

  function renderFrame() {
    ctx.clearRect(0, 0, W, H);

    const isCalmExit = !targetVisible && !flareActive && swallowProgress <= 0;
    const open = easeInOutQuad(appear);
    const swallowCollapse = swallowProgress > 0.7 ? (swallowProgress - 0.7) / 0.3 : 0;
    const exitScale = isCalmExit ? 0.58 + 0.42 * open : open;
    const bodyScale = exitScale * (1 - swallowCollapse * 0.88);
    const bodyAlpha = isCalmExit ? Math.pow(open, 1.35) : Math.min(1, open * 1.18);

    if (bodyScale > 0.008 && bodyAlpha > 0.008) {
      const gulpPulse = swallowProgress > 0 ? Math.sin(swallowProgress * Math.PI) : 0;
      const entranceBloom = appear < 0.99 && targetVisible
        ? 1 + Math.sin(appear * Math.PI) * 0.1
        : 1;

      const scale = bodyScale * entranceBloom * (1 + smoothProx * 0.1 + gulpPulse * 0.14);
      const horizonR = Math.max(2, (18 + smoothProx * 4.5 + gulpPulse * 5.5) * scale);
      const outerR = Math.max(6, (66 + smoothProx * 10 + gulpPulse * 6) * scale);

      ctx.save();
      ctx.translate(CX, CY);

      // 1. Pre-baked outer DS9 golden-amber nebula + gravity well (1 drawImage!)
      const outerDrawR = Math.min(92, outerR * 1.24) * (1 - swallowCollapse * 0.28);
      ctx.save();
      ctx.rotate(-t * (0.34 + smoothProx * 0.18));
      const breatheA = 0.96 + 0.04 * Math.sin(t * 2.1);
      ctx.scale(breatheA, breatheA * 0.92);
      ctx.globalAlpha = bodyAlpha;
      ctx.drawImage(SPRITE_NEBULA_OUTER, -outerDrawR, -outerDrawR, outerDrawR * 2, outerDrawR * 2);
      ctx.restore();

      // 2. Pre-baked inner electric-sapphire nebula crown (1 drawImage, faster counter-phase swirl!)
      ctx.save();
      ctx.globalCompositeOperation = "lighter";
      const innerDrawR = outerR * 0.92 * (1 - swallowCollapse * 0.32);
      ctx.save();
      ctx.rotate(-t * (0.72 + smoothProx * 0.35));
      const breatheB = 0.95 + 0.05 * Math.cos(t * 2.6);
      ctx.scale(breatheB, breatheB * 0.9);
      ctx.globalAlpha = (0.72 + smoothProx * 0.24 + gulpPulse * 0.2) * bodyAlpha;
      ctx.drawImage(SPRITE_NEBULA_INNER, -innerDrawR, -innerDrawR, innerDrawR * 2, innerDrawR * 2);
      ctx.restore();

      // 3. Soft feathered inward-collapsing plasma waves (2 cached sprite rings)
      for (let wave = 0; wave < 2; wave++) {
        const phase = 1 - ((t * (0.58 + smoothProx * 0.68) + wave * 0.5) % 1);
        const rr = horizonR * 0.92 + (outerR * 0.94 - horizonR * 0.92) * Math.pow(phase, 1.3);
        const drawR = rr + 5.5 * scale;
        ctx.globalAlpha = Math.sin(phase * Math.PI) * (0.24 + smoothProx * 0.18) * bodyAlpha;
        ctx.drawImage(wave === 0 ? SPRITE_WAVE_CYAN : SPRITE_WAVE_GOLD, -drawR, -drawR, drawR * 2, drawR * 2);
      }

      // 4. Delicate gossamer stardust wisps swirling inside the nebula clouds
      const streamAlphaScale = (0.34 + smoothProx * 0.18 + gulpPulse * 0.14) * bodyAlpha;
      ctx.lineCap = "round";
      const baseSpin = t * (0.38 + smoothProx * 0.45);
      for (let toneIdx = 0; toneIdx < 3; toneIdx++) {
        const bucket = streamsByTone[toneIdx];
        const palette = STREAM_TONES[toneIdx];

        ctx.globalAlpha = streamAlphaScale * 0.72;
        ctx.strokeStyle = palette.tail;
        ctx.lineWidth = Math.max(0.55, (0.72 + smoothProx * 0.22) * scale);
        ctx.beginPath();
        for (let i = 0; i < bucket.length; i++) {
          const s = bucket[i];
          const u = s.radiusFrac;
          const accel = 1 - u;
          const rOuter = horizonR * 0.9 + (outerR * 0.98 - horizonR * 0.9) * Math.pow(u, 1.25);
          const streakLen = (8 + accel * 14 + smoothProx * 6 + gulpPulse * 6) * scale;
          const rInner = Math.max(horizonR * 0.72, rOuter - streakLen);
          const swirl = accel * accel * 0.92 * s.curveSign;
          const aOuter = s.angle - baseSpin + swirl * 0.35;
          const aInner = aOuter + (0.1 + accel * 0.22) * s.curveSign;
          const aMid = (aOuter + aInner) * 0.5 + 0.04 * s.curveSign;
          const rMid = (rOuter + rInner) * 0.5;
          ctx.moveTo(Math.cos(aOuter) * rOuter, Math.sin(aOuter) * rOuter * 0.86);
          ctx.quadraticCurveTo(
            Math.cos(aMid) * rMid,
            Math.sin(aMid) * rMid * 0.86,
            Math.cos(aInner) * rInner,
            Math.sin(aInner) * rInner * 0.86,
          );
        }
        ctx.stroke();

        ctx.globalAlpha = streamAlphaScale * 0.65;
        ctx.strokeStyle = palette.tip;
        ctx.lineWidth = Math.max(0.45, (0.62 + smoothProx * 0.18) * scale);
        ctx.beginPath();
        for (let i = 0; i < bucket.length; i++) {
          const s = bucket[i];
          const u = s.radiusFrac;
          if (u > 0.84) continue;
          const accel = 1 - u;
          const rOuter = horizonR * 0.9 + (outerR * 0.98 - horizonR * 0.9) * Math.pow(u, 1.25);
          const streakLen = (8 + accel * 14 + smoothProx * 6 + gulpPulse * 6) * scale;
          const rInner = Math.max(horizonR * 0.72, rOuter - streakLen);
          const rTipStart = (rOuter + rInner) * 0.5;
          const swirl = accel * accel * 0.92 * s.curveSign;
          const aOuter = s.angle - baseSpin + swirl * 0.35;
          const aInner = aOuter + (0.1 + accel * 0.22) * s.curveSign;
          const aTipStart = (aOuter + aInner) * 0.5 + 0.04 * s.curveSign;
          ctx.moveTo(Math.cos(aTipStart) * rTipStart, Math.sin(aTipStart) * rTipStart * 0.86);
          ctx.lineTo(Math.cos(aInner) * rInner, Math.sin(aInner) * rInner * 0.86);
        }
        ctx.stroke();
      }

      // 5. Soft luminous tidal bloom + spiraling plasma motes drawn gently from Orb's direction
      const funnelStrength = isCalmExit ? 0 : Math.max(smoothProx, gulpPulse);
      if (funnelStrength > 0.04) {
        const reach = (34 + funnelStrength * 34) * scale;
        ctx.save();
        ctx.rotate(smoothPullAngle);
        ctx.globalAlpha = funnelStrength * 0.34 * bodyAlpha;
        ctx.drawImage(
          SPRITE_FLARE_HALO,
          horizonR * 0.2 - reach * 0.45,
          -reach * 0.48,
          reach * 1.55,
          reach * 0.96,
        );
        ctx.restore();

        for (let i = 0; i < pullMotes.length; i++) {
          const m = pullMotes[i];
          const progress = (m.phase + t * m.speed) % 1;
          const inv = 1 - progress;
          const r = horizonR * 0.78 + reach * 1.25 * Math.pow(inv, 1.35);
          const angle =
            smoothPullAngle +
            m.spread * (0.14 + 0.86 * inv) +
            progress * progress * 0.45 * m.swirlSign;
          const mx = Math.cos(angle) * r;
          const my = Math.sin(angle) * r * 0.9;
          const fade = Math.sin(progress * Math.PI);
          const moteR = m.size * scale * (0.45 + inv * 0.65) * (0.75 + funnelStrength * 0.35);
          ctx.globalAlpha = fade * funnelStrength * 0.72 * bodyAlpha;
          ctx.drawImage(
            m.gold ? SPRITE_MOTE_GOLD : SPRITE_MOTE_CYAN,
            mx - moteR,
            my - moteR,
            moteR * 2,
            moteR * 2,
          );
        }
      }
      ctx.restore();

      // 6. Pre-baked radiant aperture + deep indigo-obsidian wormhole throat (1 drawImage!)
      const apR = horizonR * 1.56;
      ctx.globalAlpha = bodyAlpha;
      ctx.drawImage(SPRITE_APERTURE, -apR, -apR, apR * 2, apR * 2);

      // Subtle directional lensing gleam on the event horizon facing Orb
      if (!isCalmExit && funnelStrength > 0.05) {
        ctx.save();
        ctx.globalCompositeOperation = "lighter";
        ctx.globalAlpha = funnelStrength * 0.42 * bodyAlpha;
        const rimX = Math.cos(smoothPullAngle) * horizonR * 0.96;
        const rimY = Math.sin(smoothPullAngle) * horizonR * 0.96;
        const gleamR = horizonR * 0.82;
        ctx.drawImage(SPRITE_MOTE_CYAN, rimX - gleamR, rimY - gleamR, gleamR * 2, gleamR * 2);
        ctx.restore();
      }

      ctx.restore();
    }

    // 7. Bright DS9 ignition star-flash ONLY on enter (cancel-exit stays calm & understated!)
    if (targetVisible && appear > 0.01 && appear < 0.48 && !flareActive) {
      const peak = Math.sin((appear / 0.48) * Math.PI);
      ctx.save();
      ctx.translate(CX, CY);
      drawIgnitionStar(peak, 0.92);
      ctx.restore();
    }

    // 8. Star Trek Warp Flare burst ONLY when Orb disappears into the wormhole!
    if (flareActive && flareProgress > 0 && flareProgress < 1) {
      drawWarpFlare(flareProgress);
    }
  }

  function stepSimulation(dt) {
    const appearTarget = targetVisible ? 1 : 0;
    const rate = targetVisible ? 9.5 : 8.2;
    appear += (appearTarget - appear) * (1 - Math.exp(-dt * rate));
    if (Math.abs(appearTarget - appear) < 0.004) appear = appearTarget;

    smoothProx += (targetProximity - smoothProx) * (1 - Math.exp(-dt * 11));
    const angleDiff = Math.atan2(Math.sin(pullAngle - smoothPullAngle), Math.cos(pullAngle - smoothPullAngle));
    smoothPullAngle += angleDiff * (1 - Math.exp(-dt * 14));

    const speedBoost = targetVisible ? (1 + smoothProx * 2.1 + swallowProgress * 3.0) : (0.55 + 0.45 * appear);
    t += dt * speedBoost;

    const inflowBase = targetVisible
      ? (0.76 + smoothProx * 1.7 + swallowProgress * 2.8)
      : (0.45 * appear);
    for (let i = 0; i < allStreams.length; i++) {
      const s = allStreams[i];
      const accel = 1.9 - s.radiusFrac * 1.08;
      s.radiusFrac -= dt * s.speed * inflowBase * accel;
      if (s.radiusFrac <= 0.02) {
        s.radiusFrac = 0.95 + (i % 4) * 0.03;
        s.angle = (s.angle + 2.399963) % (Math.PI * 2);
      }
    }

    if (flareActive) {
      flareProgress += dt / 0.58;
      if (flareProgress >= 1) {
        flareProgress = 1;
        flareActive = false;
      }
    }
  }

  function frame(nowMs) {
    if (nowMs - lastPaintMs < MIN_FRAME_MS) {
      rafId = requestAnimationFrame(frame);
      return;
    }
    const dt = Math.min(0.05, Math.max(0.001, (nowMs - lastMs) / 1000));
    lastMs = nowMs;
    lastPaintMs = nowMs;
    stepSimulation(dt);
    renderFrame();
    if (targetVisible || appear > 0.005 || flareActive) {
      rafId = requestAnimationFrame(frame);
    } else {
      rafId = null;
    }
  }

  function ensureRunning() {
    if (rafId === null) {
      lastMs = performance.now();
      lastPaintMs = 0;
      rafId = requestAnimationFrame(frame);
    }
  }

  function syncLabel(isVis, isCap, isFlare) {
    if (isFlare || !isVis) {
      label.className = "hidden-fast";
      return;
    }
    labelMain.textContent = isCap ? "Release to remove" : "Drag here to remove";
    label.className = "visible" + (isCap ? " captured" : "");
  }

  window.__renderBlackHoleFrame = function (opts) {
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    targetVisible = opts.visible !== undefined ? Boolean(opts.visible) : true;
    appear = opts.appear !== undefined ? opts.appear : (targetVisible ? 1 : 0);
    targetProximity = opts.proximity || 0;
    smoothProx = targetProximity;
    captured = Boolean(opts.captured);
    swallowProgress = opts.swallowProgress || 0;
    pullAngle = opts.pullAngle !== undefined ? opts.pullAngle : -Math.PI * 0.72;
    smoothPullAngle = pullAngle;
    flareActive = Boolean(opts.flareProgress && opts.flareProgress > 0 && opts.flareProgress < 1);
    flareProgress = opts.flareProgress || 0;
    t = opts.time || 0;
    if (opts.advanceDt) {
      const steps = Math.max(1, Math.round(opts.advanceDt / 0.016));
      const subDt = opts.advanceDt / steps;
      for (let k = 0; k < steps; k++) {
        const inflowBase = targetVisible ? (0.76 + smoothProx * 1.7 + swallowProgress * 2.8) : (0.45 * appear);
        for (let i = 0; i < allStreams.length; i++) {
          const s = allStreams[i];
          s.radiusFrac -= subDt * s.speed * inflowBase * (1.9 - s.radiusFrac * 1.08);
          if (s.radiusFrac <= 0.02) {
            s.radiusFrac = 0.95 + (i % 4) * 0.03;
          }
        }
      }
    }
    label.style.transition = "none";
    syncLabel(targetVisible, captured || swallowProgress > 0, flareActive);
    renderFrame();
  };

  if (bridge && bridge.onRenderState) {
    bridge.onRenderState((state) => {
      targetVisible = Boolean(state.visible);
      targetProximity = Math.max(0, Math.min(1, state.proximity || 0));
      captured = Boolean(state.captured);
      swallowProgress = Math.max(0, Math.min(1, state.swallowProgress || 0));
      if (typeof state.pullAngle === "number" && Number.isFinite(state.pullAngle)) {
        pullAngle = state.pullAngle;
      }
      if (state.warpFlare && !flareActive) {
        flareActive = true;
        flareProgress = 0.001;
        appear = 0;
      }

      syncLabel(targetVisible, captured || swallowProgress > 0, flareActive);
      if (targetVisible || appear > 0.005 || flareActive) {
        ensureRunning();
      }
    });
  }
})();
</script>
</body>
</html>`;
}
