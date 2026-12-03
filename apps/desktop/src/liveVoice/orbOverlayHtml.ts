import { createDesktopOverlayLabelCss } from "./overlayLabelCss.ts";

export const DESKTOP_ORB_WINDOW_SIZE = 220;

export function createDesktopOrbOverlayHtml(): string {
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
  }
  #stage {
    position: relative;
    width: 100%;
    height: 100%;
    display: flex;
    align-items: center;
    justify-content: center;
    background: transparent;
  }
  canvas {
    display: block;
    width: ${DESKTOP_ORB_WINDOW_SIZE}px;
    height: ${DESKTOP_ORB_WINDOW_SIZE}px;
    background: transparent;
    cursor: grab;
  }
  canvas.dragging {
    cursor: grabbing;
  }
${createDesktopOverlayLabelCss({
  selector: "#manifesting-label",
  bottomPx: 8,
  borderColor: "rgba(148, 163, 184, 0.28)",
})}
</style>
</head>
<body>
<div id="stage"><canvas id="orb"></canvas><div id="manifesting-label" aria-live="polite">Manifesting...</div></div>
<script>
(() => {
  const WINDOW_SIZE = ${DESKTOP_ORB_WINDOW_SIZE};
  const CENTER = WINDOW_SIZE / 2;
  const MIN_FRAME_MS = 15.5;
  const ENTER_DURATION_MS = 680;
  const WAKE_DURATION_MS = 520;
  const canvas = document.getElementById("orb");
  const manifestingLabel = document.getElementById("manifesting-label");
  const ctx = canvas.getContext("2d");
  const bridge = window.desktopBridge && window.desktopBridge.liveVoiceOrb;

  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.round(WINDOW_SIZE * dpr);
  canvas.height = Math.round(WINDOW_SIZE * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  // Precomputed plush silhouette LUT + reusable vertex buffer (zero per-frame allocations)
  const PLUSH_POINTS = 36;
  const PLUSH_A = new Float64Array(PLUSH_POINTS);
  const PLUSH_COS = new Float64Array(PLUSH_POINTS);
  const PLUSH_SIN = new Float64Array(PLUSH_POINTS);
  const PLUSH_A2 = new Float64Array(PLUSH_POINTS);
  const PLUSH_A3 = new Float64Array(PLUSH_POINTS);
  const PLUSH_A4 = new Float64Array(PLUSH_POINTS);
  const PLUSH_XY = new Float64Array(PLUSH_POINTS * 2);
  for (let i = 0; i < PLUSH_POINTS; i++) {
    const a = (i / PLUSH_POINTS) * Math.PI * 2;
    PLUSH_A[i] = a;
    PLUSH_COS[i] = Math.cos(a);
    PLUSH_SIN[i] = Math.sin(a);
    PLUSH_A2[i] = a * 2;
    PLUSH_A3[i] = a * 3;
    PLUSH_A4[i] = a * 4;
  }

  // Pre-rendered static soft sprites (eliminates ~20 createRadialGradient calls per frame!)
  function makeRadialSprite(size, stops) {
    const c = document.createElement("canvas");
    c.width = size;
    c.height = size;
    const g = c.getContext("2d");
    const r = size / 2;
    const grad = g.createRadialGradient(r, r, 0, r, r, r);
    for (let i = 0; i < stops.length; i++) grad.addColorStop(stops[i][0], stops[i][1]);
    g.fillStyle = grad;
    g.fillRect(0, 0, size, size);
    return c;
  }

  const SPRITE_SHEEN = makeRadialSprite(64, [
    [0, "rgba(255,255,255,0.56)"],
    [0.55, "rgba(255,255,255,0.12)"],
    [1, "rgba(255,255,255,0)"],
  ]);
  const SPRITE_SPARK = makeRadialSprite(32, [
    [0, "rgba(255,255,255,0.95)"],
    [0.42, "rgba(186,230,253,0.45)"],
    [1, "rgba(0,0,0,0)"],
  ]);
  const SPRITE_ENTER_RING = makeRadialSprite(128, [
    [0, "rgba(125,211,252,0)"],
    [0.82, "rgba(125,211,252,0)"],
    [0.9, "rgba(186,230,253,0.58)"],
    [0.96, "rgba(167,139,250,0.28)"],
    [1, "rgba(56,189,248,0)"],
  ]);

  // Cached mood-tinted downy puff sprite (only re-baked when rounded RGB shifts!)
  const puffSprite = document.createElement("canvas");
  puffSprite.width = 64;
  puffSprite.height = 64;
  const puffCtx = puffSprite.getContext("2d");
  let lastPuffKey = "";
  function getPuffSprite(tuple) {
    const r = Math.round(tuple[0] / 4) * 4;
    const g = Math.round(tuple[1] / 4) * 4;
    const b = Math.round(tuple[2] / 4) * 4;
    const a = Math.round(tuple[3] * 25) / 25;
    const key = r + "," + g + "," + b + "," + a;
    if (key !== lastPuffKey) {
      lastPuffKey = key;
      puffCtx.clearRect(0, 0, 64, 64);
      const grad = puffCtx.createRadialGradient(32, 32, 0, 32, 32, 32);
      grad.addColorStop(0, "rgba(" + r + "," + g + "," + b + "," + a.toFixed(2) + ")");
      grad.addColorStop(0.46, "rgba(" + r + "," + g + "," + b + ",0.09)");
      grad.addColorStop(1, "rgba(0,0,0,0)");
      puffCtx.fillStyle = grad;
      puffCtx.fillRect(0, 0, 64, 64);
    }
    return puffSprite;
  }

  const MOODS = {
    curious: {
      deep: [17, 19, 56, 1], body: [59, 63, 212, 1], rim: [56, 189, 248, 1],
      petalA: [56, 189, 248, 0.9], petalB: [192, 132, 252, 0.84], petalC: [129, 140, 248, 0.78], petalD: [103, 232, 249, 0.74],
      coreHot: [240, 253, 255, 0.98], halo: [99, 102, 241, 0.48], veil: [56, 189, 248, 0.28], puff: [165, 180, 252, 0.3],
      speed: 1.08, fluff: 0.044, bounceAmp: 0.016, bounceFreq: 1.7, swayX: 0.022, swayFreq: 1.15, leanAmp: 0.14, pulseAmp: 0.02, coreOrbit: 0.2, sparkCount: 4,
    },
    excited: {
      deep: [30, 18, 82, 1], body: [109, 40, 217, 1], rim: [103, 232, 249, 1],
      petalA: [103, 232, 249, 0.94], petalB: [216, 180, 254, 0.9], petalC: [125, 211, 252, 0.84], petalD: [254, 249, 195, 0.74],
      coreHot: [248, 250, 255, 0.98], halo: [139, 92, 246, 0.52], veil: [103, 232, 249, 0.34], puff: [216, 180, 254, 0.34],
      speed: 1.65, fluff: 0.062, bounceAmp: 0.085, bounceFreq: 2.9, swayX: 0.032, swayFreq: 2.1, leanAmp: 0.12, pulseAmp: 0.038, coreOrbit: 0.22, sparkCount: 5,
    },
    thinking: {
      deep: [26, 16, 68, 1], body: [91, 33, 182, 1], rim: [167, 139, 250, 1],
      petalA: [167, 139, 250, 0.9], petalB: [125, 211, 252, 0.82], petalC: [254, 243, 199, 0.72], petalD: [196, 181, 253, 0.78],
      coreHot: [245, 243, 255, 0.96], halo: [139, 92, 246, 0.46], veil: [167, 139, 250, 0.28], puff: [221, 214, 254, 0.28],
      speed: 0.95, fluff: 0.048, bounceAmp: 0.008, bounceFreq: 1.1, swayX: 0.014, swayFreq: 0.8, leanAmp: 0.05, pulseAmp: 0.03, coreOrbit: 0.3, sparkCount: 4,
    },
    happy: {
      deep: [8, 47, 73, 1], body: [13, 148, 136, 1], rim: [94, 234, 212, 1],
      petalA: [94, 234, 212, 0.92], petalB: [56, 189, 248, 0.88], petalC: [165, 243, 252, 0.8], petalD: [196, 181, 253, 0.68],
      coreHot: [240, 253, 250, 0.98], halo: [20, 184, 166, 0.48], veil: [56, 189, 248, 0.3], puff: [153, 246, 228, 0.32],
      speed: 1.24, fluff: 0.054, bounceAmp: 0.042, bounceFreq: 2.2, swayX: 0.046, swayFreq: 1.65, leanAmp: 0.13, pulseAmp: 0.026, coreOrbit: 0.18, sparkCount: 5,
    },
    focused: {
      deep: [12, 25, 68, 1], body: [29, 78, 216, 1], rim: [103, 232, 249, 1],
      petalA: [96, 165, 250, 0.9], petalB: [103, 232, 249, 0.86], petalC: [129, 140, 248, 0.78], petalD: [224, 242, 254, 0.72],
      coreHot: [239, 246, 255, 0.98], halo: [59, 130, 246, 0.46], veil: [103, 232, 249, 0.28], puff: [147, 197, 253, 0.26],
      speed: 1.05, fluff: 0.026, bounceAmp: 0.004, bounceFreq: 1.2, swayX: 0.006, swayFreq: 0.9, leanAmp: 0.025, pulseAmp: 0.015, coreOrbit: 0.08, sparkCount: 3,
    },
    celebrating: {
      deep: [23, 20, 71, 1], body: [79, 70, 229, 1], rim: [45, 212, 191, 1],
      petalA: [45, 212, 191, 0.94], petalB: [192, 132, 252, 0.9], petalC: [254, 249, 195, 0.84], petalD: [103, 232, 249, 0.86],
      coreHot: [248, 250, 255, 0.98], halo: [45, 212, 191, 0.52], veil: [168, 85, 247, 0.34], puff: [165, 243, 252, 0.34],
      speed: 1.82, fluff: 0.068, bounceAmp: 0.095, bounceFreq: 3.1, swayX: 0.055, swayFreq: 2.3, leanAmp: 0.16, pulseAmp: 0.044, coreOrbit: 0.24, sparkCount: 6,
    },
    calm: {
      deep: [21, 22, 58, 1], body: [79, 86, 201, 1], rim: [186, 230, 253, 1],
      petalA: [186, 230, 253, 0.84], petalB: [199, 210, 254, 0.82], petalC: [165, 243, 252, 0.74], petalD: [224, 231, 255, 0.66],
      coreHot: [248, 250, 252, 0.96], halo: [129, 140, 248, 0.36], veil: [186, 230, 253, 0.22], puff: [199, 210, 254, 0.24],
      speed: 0.65, fluff: 0.022, bounceAmp: 0.006, bounceFreq: 0.85, swayX: 0.008, swayFreq: 0.6, leanAmp: 0.03, pulseAmp: 0.018, coreOrbit: 0.1, sparkCount: 2,
    },
  };

  function cloneMood(name) {
    const p = MOODS[name] || MOODS.curious;
    return {
      deep: [...p.deep], body: [...p.body], rim: [...p.rim],
      petalA: [...p.petalA], petalB: [...p.petalB], petalC: [...p.petalC], petalD: [...p.petalD],
      coreHot: [...p.coreHot], halo: [...p.halo], veil: [...p.veil], puff: [...p.puff],
      speed: p.speed, fluff: p.fluff, bounceAmp: p.bounceAmp, bounceFreq: p.bounceFreq,
      swayX: p.swayX, swayFreq: p.swayFreq, leanAmp: p.leanAmp, pulseAmp: p.pulseAmp,
      coreOrbit: p.coreOrbit, sparkCount: p.sparkCount,
    };
  }

  function lerpTuple(curr, target, a) {
    let diff = 0;
    for (let i = 0; i < 4; i++) {
      const d = target[i] - curr[i];
      curr[i] += d * a;
      diff = Math.max(diff, Math.abs(d));
    }
    return diff;
  }

  function rgba(t, alphaOverride) {
    const a = alphaOverride !== undefined ? alphaOverride : t[3];
    return "rgba(" + Math.round(t[0]) + "," + Math.round(t[1]) + "," + Math.round(t[2]) + "," + a.toFixed(3) + ")";
  }

  function transformRgbTuple(tuple, hueDeg, sat, glow) {
    if (Math.abs(hueDeg) < 0.05 && Math.abs(sat - 1) < 0.005 && Math.abs(glow - 1) < 0.005) {
      return tuple;
    }
    let r = tuple[0] / 255;
    let g = tuple[1] / 255;
    let b = tuple[2] / 255;
    if (Math.abs(hueDeg) >= 0.05) {
      const rad = (hueDeg * Math.PI) / 180;
      const cosA = Math.cos(rad);
      const sinA = Math.sin(rad);
      const k = (1 - cosA) / 3;
      const s = Math.sqrt(1 / 3) * sinA;
      const nr = r * (cosA + k) + g * (k - s) + b * (k + s);
      const ng = r * (k + s) + g * (cosA + k) + b * (k - s);
      const nb = r * (k - s) + g * (k + s) + b * (cosA + k);
      r = nr;
      g = ng;
      b = nb;
    }
    if (Math.abs(sat - 1) >= 0.005) {
      const luma = 0.299 * r + 0.587 * g + 0.114 * b;
      r = luma + (r - luma) * sat;
      g = luma + (g - luma) * sat;
      b = luma + (b - luma) * sat;
    }
    if (Math.abs(glow - 1) >= 0.005) {
      r *= glow;
      g *= glow;
      b *= glow;
    }
    return [
      Math.round(Math.min(255, Math.max(0, r * 255))),
      Math.round(Math.min(255, Math.max(0, g * 255))),
      Math.round(Math.min(255, Math.max(0, b * 255))),
      tuple[3],
    ];
  }

  let renderState = {
    visible: true,
    phase: "idle",
    mood: "curious",
    activity: "idle",
    muted: false,
    userSpeaking: false,
    userSpeechConfirmed: false,
    inputLevel: 0,
    outputLevel: 0,
    bass: 0,
    mid: 0,
    treble: 0,
    dragVx: 0,
    dragVy: 0,
  };

  const visual = cloneMood("curious");
  let moodConverged = true;
  let lastMoodName = "curious";
  let wasVisible = false;
  let wasConnecting = false;
  let enterProgress = 0; // 0..1 joyful puppy entrance animation
  let wakeProgress = 1; // 0..1 crisp "awake!" starlight bloom when connecting -> active
  let currentSize = 56;
  let activeDance = null;
  let lastDanceId = null;
  let simTime = 1.6;
  let lastFrameMs = performance.now();
  let lastPaintMs = 0;
  let rafId = null;

  let smoothDragVx = 0;
  let smoothDragVy = 0;

  const ENTER_SPARKS = [
    { angle: -2.4, dist: 54, size: 7 },
    { angle: -1.1, dist: 60, size: 6 },
    { angle: -0.25, dist: 52, size: 7 },
    { angle: 0.75, dist: 56, size: 5.5 },
    { angle: 2.05, dist: 50, size: 6 },
    { angle: 2.95, dist: 46, size: 5.5 },
  ];

  const SPARK_SEEDS = [
    { speed: 0.85, offset: 0.35, dist: 1.24, scale: 1.15 },
    { speed: -1.02, offset: 1.55, dist: 1.32, scale: 0.8 },
    { speed: 1.18, offset: 2.75, dist: 1.2, scale: 0.95 },
    { speed: -0.72, offset: 3.95, dist: 1.36, scale: 0.68 },
    { speed: 0.96, offset: 5.05, dist: 1.28, scale: 0.88 },
    { speed: -1.14, offset: 5.85, dist: 1.22, scale: 0.76 },
  ];

  function samplePlushRadius(baseRadius, angle, t, wobble, phaseOffset, lobes, lobeDepth, lobeSpin) {
    const h2 = Math.sin(angle * 2 + t * 1.2 + phaseOffset) * (wobble * 0.68);
    const h3 = Math.cos(angle * 3 - t * 1.65 + phaseOffset * 1.3) * (wobble * 0.46);
    const h4 = Math.sin(angle * 4 + t * 2.15 - phaseOffset * 0.7) * (wobble * 0.16);
    const harmonic = lobeDepth > 0.002 && lobes >= 1 ? Math.cos(angle * lobes + (lobeSpin || 0)) * lobeDepth : 0;
    return baseRadius * (1 + h2 + h3 + h4 + harmonic);
  }

  function tracePlush(cx, cy, baseRadius, t, wobble, stretchX, stretchY, phaseOffset, lobes, lobeDepth, lobeSpin) {
    const p = phaseOffset || 0;
    const t2 = t * 1.2 + p;
    const t3 = -t * 1.65 + p * 1.3;
    const t4 = t * 2.15 - p * 0.7;
    const w2 = wobble * 0.68;
    const w3 = wobble * 0.46;
    const w4 = wobble * 0.16;
    const useLobes = (lobeDepth || 0) > 0.002 && (lobes || 0) >= 1;
    const spin = lobeSpin || 0;
    for (let i = 0; i < PLUSH_POINTS; i++) {
      const harmonic = useLobes ? Math.cos(PLUSH_A[i] * lobes + spin) * lobeDepth : 0;
      const r =
        baseRadius *
        (1 + Math.sin(PLUSH_A2[i] + t2) * w2 + Math.cos(PLUSH_A3[i] + t3) * w3 + Math.sin(PLUSH_A4[i] + t4) * w4 + harmonic);
      PLUSH_XY[i * 2] = cx + PLUSH_COS[i] * r * stretchX;
      PLUSH_XY[i * 2 + 1] = cy + PLUSH_SIN[i] * r * stretchY;
    }
    ctx.beginPath();
    const lastIdx = (PLUSH_POINTS - 1) * 2;
    ctx.moveTo((PLUSH_XY[lastIdx] + PLUSH_XY[0]) * 0.5, (PLUSH_XY[lastIdx + 1] + PLUSH_XY[1]) * 0.5);
    for (let i = 0; i < PLUSH_POINTS; i++) {
      const ci = i * 2;
      const ni = ((i + 1) % PLUSH_POINTS) * 2;
      ctx.quadraticCurveTo(
        PLUSH_XY[ci],
        PLUSH_XY[ci + 1],
        (PLUSH_XY[ci] + PLUSH_XY[ni]) * 0.5,
        (PLUSH_XY[ci + 1] + PLUSH_XY[ni + 1]) * 0.5,
      );
    }
    ctx.closePath();
  }

  function drawPlasmaPetal(x, y, rx, ry, rot, tuple) {
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(rot);
    ctx.scale(1, ry / Math.max(1, rx));
    const grad = ctx.createRadialGradient(0, 0, 0, 0, 0, rx);
    grad.addColorStop(0, rgba(tuple));
    grad.addColorStop(0.5, rgba(tuple, 0.28));
    grad.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(0, 0, rx, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  function stepMood(dt) {
    if (moodConverged) return;
    const target = MOODS[renderState.mood] || MOODS.curious;
    const alpha = 1 - Math.exp(-Math.max(0.001, dt) * 4.2);
    let maxDiff = 0;
    maxDiff = Math.max(maxDiff, lerpTuple(visual.deep, target.deep, alpha));
    maxDiff = Math.max(maxDiff, lerpTuple(visual.body, target.body, alpha));
    maxDiff = Math.max(maxDiff, lerpTuple(visual.rim, target.rim, alpha));
    maxDiff = Math.max(maxDiff, lerpTuple(visual.petalA, target.petalA, alpha));
    maxDiff = Math.max(maxDiff, lerpTuple(visual.petalB, target.petalB, alpha));
    maxDiff = Math.max(maxDiff, lerpTuple(visual.petalC, target.petalC, alpha));
    maxDiff = Math.max(maxDiff, lerpTuple(visual.petalD, target.petalD, alpha));
    maxDiff = Math.max(maxDiff, lerpTuple(visual.coreHot, target.coreHot, alpha));
    maxDiff = Math.max(maxDiff, lerpTuple(visual.halo, target.halo, alpha));
    maxDiff = Math.max(maxDiff, lerpTuple(visual.veil, target.veil, alpha));
    maxDiff = Math.max(maxDiff, lerpTuple(visual.puff, target.puff, alpha));
    visual.speed += (target.speed - visual.speed) * alpha;
    visual.fluff += (target.fluff - visual.fluff) * alpha;
    visual.bounceAmp += (target.bounceAmp - visual.bounceAmp) * alpha;
    visual.bounceFreq += (target.bounceFreq - visual.bounceFreq) * alpha;
    visual.swayX += (target.swayX - visual.swayX) * alpha;
    visual.swayFreq += (target.swayFreq - visual.swayFreq) * alpha;
    visual.leanAmp += (target.leanAmp - visual.leanAmp) * alpha;
    visual.pulseAmp += (target.pulseAmp - visual.pulseAmp) * alpha;
    visual.coreOrbit += (target.coreOrbit - visual.coreOrbit) * alpha;
    visual.sparkCount += (target.sparkCount - visual.sparkCount) * alpha;
    if (maxDiff < 0.25) {
      moodConverged = true;
    }
  }

  const SUBAGENT_MINI_ORB_PALETTES = [
    { body: [56, 189, 248, 0.96], rim: [224, 242, 254, 1], glow: [56, 189, 248, 0.55] },
    { body: [192, 132, 252, 0.96], rim: [243, 232, 255, 1], glow: [168, 85, 247, 0.55] },
    { body: [45, 212, 191, 0.96], rim: [204, 251, 241, 1], glow: [45, 212, 191, 0.55] },
    { body: [250, 204, 21, 0.96], rim: [254, 249, 195, 1], glow: [250, 204, 21, 0.52] },
    { body: [244, 114, 182, 0.96], rim: [252, 231, 243, 1], glow: [244, 114, 182, 0.54] },
    { body: [129, 140, 248, 0.96], rim: [224, 231, 255, 1], glow: [129, 140, 248, 0.55] },
    { body: [52, 211, 153, 0.96], rim: [209, 250, 229, 1], glow: [52, 211, 153, 0.52] },
    { body: [251, 146, 60, 0.96], rim: [255, 237, 213, 1], glow: [251, 146, 60, 0.52] },
  ];

  function paintOrbitingSubagentOrbs(centerX, centerY, size, baseRadius, maxSafeRadius, t, countRaw, pass) {
    const count = Math.min(8, Math.max(0, Math.round(countRaw || 0)));
    if (count <= 0) return;
    const orbitRx = Math.min(maxSafeRadius - 8, baseRadius * 1.56);
    const orbitRy = orbitRx * 0.54;
    const tilt = 0.28 + Math.sin(t * 0.45) * 0.08;

    ctx.save();
    ctx.translate(centerX, centerY);
    ctx.rotate(tilt);

    if (pass === "back") {
      ctx.beginPath();
      ctx.ellipse(0, 0, orbitRx, orbitRy, 0, 0, Math.PI * 2);
      ctx.strokeStyle = "rgba(125,211,252,0.16)";
      ctx.lineWidth = Math.max(0.9, size * 0.011);
      ctx.stroke();
    }

    for (let i = 0; i < count; i++) {
      const phase = (i / count) * Math.PI * 2;
      const speed = 1.48 + (i % 3) * 0.14;
      const angle = t * speed + phase;
      const sinA = Math.sin(angle);
      if (pass === "back" ? sinA >= 0 : sinA < 0) continue;

      const pal = SUBAGENT_MINI_ORB_PALETTES[i % SUBAGENT_MINI_ORB_PALETTES.length];
      const depth = (sinA + 1) * 0.5;
      const bob = Math.sin(t * 3.1 + i * 1.9) * (size * 0.025);
      const px = Math.cos(angle) * orbitRx;
      const py = sinA * orbitRy + bob;

      ctx.save();
      ctx.globalCompositeOperation = "lighter";
      ctx.beginPath();
      ctx.ellipse(0, bob * 0.4, orbitRx, orbitRy, 0, angle - 0.58, angle);
      ctx.strokeStyle = rgba(pal.body, (0.2 + depth * 0.34) * (pass === "back" ? 0.65 : 1));
      ctx.lineWidth = Math.max(1.1, size * (0.016 + depth * 0.008));
      ctx.lineCap = "round";
      ctx.stroke();
      ctx.restore();

      const miniR = Math.max(3.2, size * (0.056 + depth * 0.032));
      const alpha = pass === "back" ? 0.62 + depth * 0.25 : 0.88 + depth * 0.12;

      ctx.save();
      ctx.globalCompositeOperation = "lighter";
      const glowR = miniR * 2.5;
      const halo = ctx.createRadialGradient(px, py, miniR * 0.15, px, py, glowR);
      halo.addColorStop(0, rgba(pal.glow, pal.glow[3] * alpha));
      halo.addColorStop(0.55, rgba(pal.body, 0.18 * alpha));
      halo.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = halo;
      ctx.beginPath();
      ctx.arc(px, py, glowR, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();

      const bodyGrad = ctx.createRadialGradient(
        px - miniR * 0.28, py - miniR * 0.28, miniR * 0.08,
        px, py, miniR,
      );
      bodyGrad.addColorStop(0, rgba(pal.rim, alpha));
      bodyGrad.addColorStop(0.55, rgba(pal.body, alpha));
      bodyGrad.addColorStop(1, rgba(pal.body, 0.72 * alpha));
      ctx.fillStyle = bodyGrad;
      ctx.beginPath();
      ctx.arc(px, py, miniR, 0, Math.PI * 2);
      ctx.fill();

      ctx.fillStyle = "rgba(255,255,255," + (0.9 * alpha).toFixed(3) + ")";
      ctx.beginPath();
      ctx.arc(px - miniR * 0.24, py - miniR * 0.24, miniR * 0.34, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  function paint(nowMs, dt) {
    const isLive = renderState.phase === "active" || renderState.phase === "connecting";
    const targetSize = isLive ? 96 : 56;
    currentSize += (targetSize - currentSize) * (1 - Math.exp(-dt * 9));
    if (Math.abs(targetSize - currentSize) < 0.15) currentSize = targetSize;

    const dragAlpha = 1 - Math.exp(-dt * 14);
    smoothDragVx += ((renderState.dragVx || 0) - smoothDragVx) * dragAlpha;
    smoothDragVy += ((renderState.dragVy || 0) - smoothDragVy) * dragAlpha;

    const dragSpeed = Math.hypot(smoothDragVx, smoothDragVy);
    const dragNorm = Math.min(1, dragSpeed / 950);
    const dragAngle = dragSpeed > 12 ? Math.atan2(smoothDragVy, smoothDragVx) : 0;

    const size = currentSize;
    const t = simTime;
    const muted = Boolean(renderState.muted || renderState.backgroundPaused);
    const subagentCount = renderState.subagentCount || 0;
    const animated = isLive;
    const maxSafeRadius = WINDOW_SIZE * 0.485;
    const suckProgress = Math.max(0, Math.min(1, renderState.suckProgress || 0));
    const blackHolePull = Math.max(0, Math.min(1, renderState.blackHolePull || 0));

    ctx.clearRect(0, 0, WINDOW_SIZE, WINDOW_SIZE);
    if (suckProgress >= 0.995) return;

    // Joyful puppy-like entrance transform (starlight drop -> elastic squash-and-stretch hop -> curious wiggle settle!)
    let enterScaleX = 1;
    let enterScaleY = 1;
    let enterYOffset = 0;
    let enterTilt = 0;
    let enterAlpha = 1;
    if (enterProgress < 1) {
      const u = Math.max(0, Math.min(1, enterProgress));
      // Elastic pop-in curve with lively puppy overshoot around u=0.42
      const spring =
        u < 0.15
          ? 0.06 + (u / 0.15) * 0.24
          : 1 - Math.exp(-7.2 * (u - 0.12)) * Math.cos((u - 0.12) * Math.PI * 3.1) * 0.72;
      const bounceHop = u < 0.5 ? -Math.sin((u / 0.5) * Math.PI) * 18 : -Math.sin(((u - 0.5) / 0.5) * Math.PI) * 4 * (1 - u);
      const squashWave = Math.sin(u * Math.PI * 2.6) * Math.exp(-u * 3.2) * 0.18;
      enterScaleX = Math.max(0.05, spring * (1 + squashWave));
      enterScaleY = Math.max(0.05, spring * (1 - squashWave));
      enterYOffset = bounceHop;
      enterTilt = Math.sin(u * Math.PI * 3.2) * (1 - u) * 0.19;
      enterAlpha = Math.min(1, u / 0.16);
    }

    ctx.save();
    if (enterProgress < 1) {
      const u = enterProgress;
      // Expanding delicate aurora welcome whisper + celebratory stardust motes
      if (u > 0.1 && u < 0.72) {
        const ringU = (u - 0.1) / 0.62;
        const ringR = Math.min(maxSafeRadius - 8, size * (0.28 + (1 - Math.pow(1 - ringU, 3)) * 0.68));
        ctx.save();
        ctx.globalCompositeOperation = "lighter";
        ctx.globalAlpha = Math.sin(ringU * Math.PI) * 0.36 * (1 - ringU * 0.45);
        ctx.drawImage(SPRITE_ENTER_RING, CENTER - ringR, CENTER - ringR, ringR * 2, ringR * 2);
        for (let i = 0; i < ENTER_SPARKS.length; i++) {
          const sp = ENTER_SPARKS[i];
          const ease = 1 - Math.pow(1 - ringU, 2.5);
          const dist = sp.dist * (size / 84) * ease;
          const sx = CENTER + Math.cos(sp.angle + ringU * 0.35) * dist;
          const sy = CENTER + Math.sin(sp.angle + ringU * 0.35) * dist;
          const sr = sp.size * (1 - ringU * 0.65);
          ctx.globalAlpha = Math.sin(ringU * Math.PI) * 0.85;
          ctx.drawImage(SPRITE_SPARK, sx - sr, sy - sr, sr * 2, sr * 2);
        }
        ctx.restore();
      }
      ctx.translate(CENTER, CENTER + enterYOffset);
      ctx.rotate(enterTilt);
      ctx.scale(enterScaleX, enterScaleY);
      ctx.translate(-CENTER, -CENTER);
      ctx.globalAlpha = enterAlpha;
    }

    if (suckProgress > 0 || blackHolePull > 0.01) {
      const pullScale = 1 - blackHolePull * 0.16;
      const suckEase = 1 - Math.pow(suckProgress, 1.6);
      const totalScale = Math.max(0.02, pullScale * suckEase);
      const suckSpin = suckProgress * suckProgress * Math.PI * 3.5;
      ctx.translate(CENTER, CENTER);
      ctx.rotate(suckSpin);
      ctx.scale(totalScale * (1 + suckProgress * 0.32), totalScale * (1 - suckProgress * 0.25));
      ctx.translate(-CENTER, -CENTER);
      ctx.globalAlpha *= Math.max(0, 1 - Math.pow(suckProgress, 2.2));
    }

    const rawOutputEnergy = animated ? Math.min(1, renderState.outputLevel || 0) : 0;
    const syntheticVoice =
      animated && renderState.activity === "speaking" && rawOutputEnergy < 0.08
        ? 0.24 + 0.14 * (0.5 + 0.5 * Math.sin(t * 6.8)) + 0.08 * (0.5 + 0.5 * Math.sin(t * 11.3))
        : 0;
    const inputEnergy = animated && !muted ? Math.min(1, renderState.inputLevel || 0) : 0;
    const outputEnergy = Math.max(rawOutputEnergy, syntheticVoice);
    const bass = Math.max(animated ? Math.min(1, renderState.bass || 0) : 0, syntheticVoice * 0.9);
    const mid = Math.max(animated ? Math.min(1, renderState.mid || 0) : 0, syntheticVoice * 0.72);
    const treble = Math.max(
      animated ? Math.min(1, renderState.treble || 0) : 0,
      syntheticVoice * 0.55,
    );
    const listeningGlow = animated && !muted ? Math.max(renderState.userSpeaking ? 0.56 : 0, inputEnergy) : 0;

    let danceProgress = 0;
    let danceEnvelope = 0;
    let danceKind = null;
    if (animated && activeDance && activeDance.durationMs > 0) {
      const elapsed = Math.max(0, nowMs - activeDance.startedAt);
      if (elapsed < activeDance.durationMs) {
        danceProgress = elapsed / activeDance.durationMs;
        danceEnvelope = Math.sin(danceProgress * Math.PI);
        danceKind = activeDance.kind;
      } else {
        activeDance = null;
      }
    }

    let extraBounce = 0, extraSwayX = 0, extraLean = 0, extraSpinBoost = 1, extraPulse = 0, extraSquish = 0, beaconPulseStrength = 0;
    if (danceKind && danceEnvelope > 0.01) {
      const dtPhase = danceProgress * Math.PI * 2;
      if (danceKind === "bounce") {
        const hop = Math.abs(Math.sin(dtPhase * 3.5));
        extraBounce = -hop * size * 0.14 * danceEnvelope;
        extraSquish = (0.5 - hop) * 0.22 * danceEnvelope;
        extraSwayX = Math.sin(dtPhase * 1.75) * size * 0.06 * danceEnvelope;
      } else if (danceKind === "pulsate") {
        const beat = Math.pow(0.5 + 0.5 * Math.sin(dtPhase * 4), 2);
        extraPulse = beat * 0.095 * danceEnvelope;
        beaconPulseStrength = danceEnvelope;
      } else if (danceKind === "spin") {
        extraSpinBoost = 1 + 2.8 * danceEnvelope;
        extraLean = dtPhase * 2 * danceEnvelope;
        extraPulse = 0.03 * danceEnvelope;
      } else if (danceKind === "wiggle") {
        extraSwayX = Math.sin(dtPhase * 5.5) * size * 0.09 * danceEnvelope;
        extraLean = Math.sin(dtPhase * 5.5) * 0.26 * danceEnvelope;
        extraSquish = Math.cos(dtPhase * 5.5) * 0.12 * danceEnvelope;
      } else if (danceKind === "orbit") {
        extraSwayX = Math.sin(dtPhase * 2) * size * 0.11 * danceEnvelope;
        extraBounce = Math.sin(dtPhase * 4) * size * 0.07 * danceEnvelope;
        extraLean = Math.cos(dtPhase * 2) * 0.18 * danceEnvelope;
        extraSpinBoost = 1 + 1.4 * danceEnvelope;
      } else if (danceKind === "celebrate") {
        const hop = Math.abs(Math.sin(dtPhase * 4));
        extraBounce = -hop * size * 0.13 * danceEnvelope;
        extraSwayX = Math.sin(dtPhase * 2.5) * size * 0.08 * danceEnvelope;
        extraSquish = (0.5 - hop) * 0.18 * danceEnvelope;
        extraSpinBoost = 1 + 1.8 * danceEnvelope;
        beaconPulseStrength = 0.7 * danceEnvelope;
      }
    }

    const moodHopWave = animated ? Math.abs(Math.sin(t * visual.bounceFreq)) : 0;
    const moodBounceY = animated ? -(moodHopWave - 0.35) * size * (visual.bounceAmp + bass * 0.024) : 0;
    const moodLandingSquish = animated ? (0.45 - moodHopWave) * Math.min(0.16, visual.bounceAmp * 1.4) : 0;
    const moodSwayX = animated ? Math.sin(t * visual.swayFreq) * size * visual.swayX : 0;
    const breath = animated ? Math.sin(t * 1.7) * visual.pulseAmp : 0;
    const voiceLift =
      renderState.activity === "speaking" ? bass * 0.056 + outputEnergy * 0.032
        : listeningGlow > 0 ? listeningGlow * 0.044
        : renderState.activity === "tool" || renderState.activity === "thinking" ? 0.018
        : 0;

    const expr = renderState.expression || null;
    const exprHue = expr ? expr.hueShift : 0;
    const exprAccentHue = expr ? expr.accentHueShift : 0;
    const exprSat = expr ? expr.saturation : 1;
    const exprGlow = expr ? expr.glow : 1;
    const exprScale = expr ? expr.scale : 1;
    const exprStretchX = expr ? expr.stretchX : 1;
    const exprStretchY = expr ? expr.stretchY : 1;
    const exprTilt = expr ? expr.tilt : 0;
    const exprLobes = expr ? expr.lobes : 0;
    const exprLobeDepth = expr ? expr.lobeDepth : 0;
    const exprLobeSpin = expr ? expr.lobeSpin : 0;
    const exprPuffSpread = expr ? expr.puffSpread : 1;
    const exprTurbulence = expr ? expr.turbulence : 1;
    const exprCoreScale = expr ? expr.coreScale : 1;
    const exprRingCount = expr ? expr.ringCount : 0;
    const exprRingOpacity = expr ? expr.ringOpacity : 0;
    const exprRingTilt = expr ? expr.ringTilt : 0;
    const exprSparkRate = expr ? expr.sparkRate : 1;

    const hasColorTransform =
      Math.abs(exprHue) >= 0.05 ||
      Math.abs(exprAccentHue) >= 0.05 ||
      Math.abs(exprSat - 1) >= 0.005 ||
      Math.abs(exprGlow - 1) >= 0.005;
    const vis = hasColorTransform
      ? {
          deep: transformRgbTuple(visual.deep, exprHue, exprSat, Math.min(1.2, exprGlow)),
          body: transformRgbTuple(visual.body, exprHue, exprSat, exprGlow),
          rim: transformRgbTuple(visual.rim, exprHue + exprAccentHue * 0.5, exprSat, exprGlow),
          petalA: transformRgbTuple(visual.petalA, exprHue, exprSat, exprGlow),
          petalB: transformRgbTuple(visual.petalB, exprHue + exprAccentHue, exprSat, exprGlow),
          petalC: transformRgbTuple(visual.petalC, exprHue + exprAccentHue * 0.65, exprSat, exprGlow),
          petalD: transformRgbTuple(visual.petalD, exprHue - exprAccentHue * 0.5, exprSat, exprGlow),
          coreHot: transformRgbTuple(visual.coreHot, exprHue + exprAccentHue * 0.25, Math.min(1.2, exprSat), exprGlow),
          halo: transformRgbTuple(visual.halo, exprHue, exprSat, exprGlow),
          veil: transformRgbTuple(visual.veil, exprHue + exprAccentHue * 0.5, exprSat, exprGlow),
          puff: transformRgbTuple(visual.puff, exprHue + exprAccentHue * 0.35, exprSat, exprGlow),
        }
      : visual;

    const connecting = renderState.phase === "connecting";
    const connectHeartbeat = connecting
      ? Math.pow(0.5 + 0.5 * Math.sin(t * 2.8), 3) * 0.055 +
        Math.pow(0.5 + 0.5 * Math.sin(t * 2.8 + 1.15), 5) * 0.03
      : 0;
    const wakePop =
      wakeProgress < 1
        ? Math.sin(Math.max(0, Math.min(1, wakeProgress)) * Math.PI) *
          Math.exp(-wakeProgress * 2.6) *
          0.16
        : 0;
    const baseRadius = Math.min(
      maxSafeRadius * 0.72,
      size *
        (animated
          ? connecting
            ? 0.275 + connectHeartbeat
            : 0.33 + voiceLift + breath + extraPulse
          : 0.37) *
        exprScale *
        (1 + wakePop),
    );
    const wobble =
      (animated
        ? Math.min(0.115, visual.fluff + bass * 0.042 + mid * 0.026 + listeningGlow * 0.026 + dragNorm * 0.024)
        : 0.018 + dragNorm * 0.028) * exprTurbulence;

    const squishBase = animated
      ? Math.sin(t * 1.55) * (0.032 + bass * 0.062 + mid * 0.028 + listeningGlow * 0.024)
      : 0;
    const totalSquish = Math.max(-0.22, Math.min(0.24, squishBase + moodLandingSquish + extraSquish));
    const stretchX = (1 + totalSquish) * exprStretchX;
    const stretchY = (1 / (1 + totalSquish)) * exprStretchY;

    const aeroTilt = Math.max(-0.22, Math.min(0.22, (smoothDragVx / 900) * 0.2));
    const leanAngle =
      (animated ? Math.sin(t * 1.15) * (visual.leanAmp + mid * 0.07 + bass * 0.05) + extraLean : 0) +
      aeroTilt +
      exprTilt;

    const trailLagX = Math.max(-10, Math.min(10, -(smoothDragVx / 900) * 8));
    const trailLagY = Math.max(-10, Math.min(10, -(smoothDragVy / 900) * 8));

    const offsetX = Math.max(-size * 0.14, Math.min(size * 0.14, moodSwayX + extraSwayX));
    const offsetY = Math.max(-size * 0.16, Math.min(size * 0.12, moodBounceY + extraBounce));
    const centerX = CENTER + offsetX;
    const centerY = CENTER + offsetY;

    // 1. Atmospheric bloom
    const edgeClearance = maxSafeRadius - Math.max(Math.abs(offsetX + trailLagX * 0.6), Math.abs(offsetY + trailLagY * 0.6));
    const haloRadius = Math.max(
      baseRadius * 1.1,
      Math.min(edgeClearance, baseRadius * (animated ? 1.9 + voiceLift * 2.2 + extraPulse * 2.8 : 1.72)),
    );
    const haloX = centerX + trailLagX * 0.55;
    const haloY = centerY + trailLagY * 0.55;
    const haloGrad = ctx.createRadialGradient(haloX, haloY, baseRadius * 0.24, haloX, haloY, haloRadius);
    haloGrad.addColorStop(
      0,
      muted ? "rgba(148,163,184,0.26)"
        : listeningGlow > 0.22 ? "rgba(45,212,191," + (0.36 + listeningGlow * 0.3).toFixed(2) + ")"
        : rgba(vis.halo, Math.min(0.72, vis.halo[3] + beaconPulseStrength * 0.2)),
    );
    haloGrad.addColorStop(0.5, muted ? "rgba(100,116,139,0.09)" : rgba(vis.veil));
    haloGrad.addColorStop(0.84, "rgba(0,0,0,0)");
    haloGrad.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = haloGrad;
    ctx.beginPath();
    ctx.arc(haloX, haloY, haloRadius, 0, Math.PI * 2);
    ctx.fill();

    if (subagentCount > 0) {
      paintOrbitingSubagentOrbs(centerX, centerY, size, baseRadius, maxSafeRadius, t, subagentCount, "back");
    }

    ctx.save();
    ctx.translate(centerX, centerY);

    if (dragNorm > 0.015) {
      const aeroStretch = 1 + dragNorm * 0.11;
      const aeroCompress = 1 / Math.sqrt(aeroStretch);
      ctx.rotate(dragAngle);
      ctx.scale(aeroStretch, aeroCompress);
      ctx.rotate(-dragAngle);
    }

    ctx.rotate(leanAngle);

    // 2. Velvety downy cloud-corona (10 cached offscreen puff sprite stamps, ZERO per-puff gradients!)
    if (!muted) {
      const puffCount = 10;
      const puffTuple = listeningGlow > 0.28 ? [94, 234, 212, 0.34] : vis.puff;
      const sprite = getPuffSprite(puffTuple);
      for (let i = 0; i < puffCount; i++) {
        const angle = (i / puffCount) * Math.PI * 2 + (animated ? t * 0.26 * extraSpinBoost : 0.2);
        const rEdge = samplePlushRadius(baseRadius, angle, t * exprTurbulence, wobble, 0, exprLobes, exprLobeDepth, exprLobeSpin);
        const breathe = 0.86 + 0.14 * Math.sin(t * 2.2 + i * 1.35);
        const wakeScale = 0.32 + (i % 3) * 0.12;
        const px = Math.cos(angle) * rEdge * 0.88 * exprPuffSpread * stretchX + trailLagX * wakeScale;
        const py = Math.sin(angle) * rEdge * 0.88 * exprPuffSpread * stretchY + trailLagY * wakeScale;
        const pr =
          baseRadius *
          (0.37 + (i % 2) * 0.06 + treble * 0.09 + bass * 0.05 + listeningGlow * 0.05) *
          breathe *
          (0.75 + exprPuffSpread * 0.25);
        ctx.drawImage(sprite, px - pr, py - pr, pr * 2, pr * 2);
      }
    }

    // 3. Resonance ripples
    const rippleEnergy = Math.max(listeningGlow, beaconPulseStrength * 0.9);
    if (rippleEnergy > 0.14) {
      const isBeacon = beaconPulseStrength > listeningGlow;
      for (let wave = 0; wave < 3; wave++) {
        const cycle = (t * (isBeacon ? 0.95 : 0.68) + wave / 3) % 1;
        const expand = 1.1 + cycle * (0.32 + rippleEnergy * 0.2);
        const alpha = (1 - cycle) * (0.22 + rippleEnergy * 0.44);
        ctx.save();
        tracePlush(0, 0, baseRadius * expand, -t * 0.9 + wave, wobble * 0.82, stretchX, stretchY, wave * 1.5, 0, 0, 0);
        ctx.strokeStyle = isBeacon ? rgba(vis.rim, alpha) : "rgba(94,234,212," + alpha.toFixed(3) + ")";
        ctx.lineWidth = Math.max(1.2, size * ((isBeacon ? 0.026 : 0.02) * (1 - cycle * 0.45)));
        ctx.stroke();
        ctx.restore();
      }
    }

    // 4. Primary volumetric body + clipped aurora petals
    ctx.save();
    tracePlush(0, 0, baseRadius, t * exprTurbulence, wobble, stretchX, stretchY, 0, exprLobes, exprLobeDepth, exprLobeSpin);
    const coreOrbitScale = renderState.activity === "thinking" || renderState.activity === "tool" ? Math.max(0.26, visual.coreOrbit) : visual.coreOrbit;
    const coreDriftX = animated && !muted ? Math.cos(t * 0.9 * extraSpinBoost) * baseRadius * coreOrbitScale : -baseRadius * 0.1;
    const coreDriftY = animated && !muted ? Math.sin(t * 1.35 * extraSpinBoost) * baseRadius * (coreOrbitScale * 0.85) : -baseRadius * 0.12;

    const baseGrad = ctx.createRadialGradient(
      coreDriftX * 0.5 - baseRadius * 0.12, coreDriftY * 0.5 - baseRadius * 0.14, baseRadius * 0.04,
      0, 0, baseRadius * 1.1,
    );
    if (muted) {
      baseGrad.addColorStop(0, "#e2e8f0");
      baseGrad.addColorStop(0.58, "#64748b");
      baseGrad.addColorStop(1, "#334155");
    } else {
      baseGrad.addColorStop(0, rgba(vis.rim));
      baseGrad.addColorStop(0.45, rgba(vis.body));
      baseGrad.addColorStop(1, rgba(vis.deep));
    }
    ctx.fillStyle = baseGrad;
    ctx.fill();
    ctx.clip();

    ctx.globalCompositeOperation = "screen";
    const spinT = t * extraSpinBoost;
    const mutedPetal = [203, 213, 225, 0.34];
    const listenPetal = [94, 234, 212, 0.9];
    const petals = [
      { orbit: 0.26, speed: 0.76, rotSpeed: 0.48, phase: 0.2, rx: 0.88 + bass * 0.22, ry: 0.44 + mid * 0.14, tuple: muted ? mutedPetal : listeningGlow > 0.32 ? listenPetal : vis.petalA },
      { orbit: 0.3, speed: -0.9, rotSpeed: -0.62, phase: 1.8, rx: 0.84 + mid * 0.2, ry: 0.4 + treble * 0.16, tuple: muted ? [226, 232, 240, 0.28] : vis.petalB },
      { orbit: 0.24, speed: 1.08, rotSpeed: 0.72, phase: 3.6, rx: 0.78 + treble * 0.2, ry: 0.46 + bass * 0.14, tuple: muted ? [148, 163, 184, 0.24] : vis.petalC },
      { orbit: 0.2, speed: -1.24, rotSpeed: -0.82, phase: 5.1, rx: 0.7 + outputEnergy * 0.22 + listeningGlow * 0.16, ry: 0.36 + treble * 0.16, tuple: muted ? [241, 245, 249, 0.22] : vis.petalD },
    ];
    for (let i = 0; i < petals.length; i++) {
      const p = petals[i];
      const a = spinT * p.speed + p.phase;
      drawPlasmaPetal(
        Math.cos(a) * baseRadius * p.orbit,
        Math.sin(a * 1.18) * baseRadius * p.orbit,
        baseRadius * p.rx,
        baseRadius * p.ry,
        spinT * p.rotSpeed + p.phase,
        p.tuple,
      );
    }

    const heartR = baseRadius * (0.46 + bass * 0.18 + outputEnergy * 0.1 + listeningGlow * 0.14 + extraPulse * 1.8) * exprCoreScale;
    const heartGrad = ctx.createRadialGradient(coreDriftX * 0.85, coreDriftY * 0.85, 0, coreDriftX * 0.85, coreDriftY * 0.85, heartR);
    heartGrad.addColorStop(0, muted ? "rgba(241,245,249,0.56)" : rgba(vis.coreHot));
    heartGrad.addColorStop(0.46, muted ? "rgba(203,213,225,0.16)" : rgba(vis.petalA, 0.32));
    heartGrad.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = heartGrad;
    ctx.beginPath();
    ctx.arc(coreDriftX * 0.85, coreDriftY * 0.85, heartR, 0, Math.PI * 2);
    ctx.fill();

    ctx.save();
    ctx.globalCompositeOperation = "source-over";
    ctx.scale(stretchX, stretchY);
    const innerBloom = ctx.createRadialGradient(0, 0, baseRadius * 0.7, 0, 0, baseRadius * 1.06);
    innerBloom.addColorStop(0, "rgba(255,255,255,0)");
    innerBloom.addColorStop(0.72, muted ? "rgba(226,232,240,0.14)" : rgba(vis.petalA, 0.24));
    innerBloom.addColorStop(1, "rgba(255,255,255,0.3)");
    ctx.fillStyle = innerBloom;
    ctx.fillRect(-baseRadius * 1.4, -baseRadius * 1.4, baseRadius * 2.8, baseRadius * 2.8);
    ctx.restore();

    // Cached sheen highlight sprite (zero gradient allocation!)
    ctx.save();
    ctx.translate(-baseRadius * 0.25, -baseRadius * 0.28);
    ctx.rotate(-0.62);
    ctx.scale(1.28, 0.58);
    const sheenR = baseRadius * 0.35;
    ctx.drawImage(SPRITE_SHEEN, -sheenR, -sheenR, sheenR * 2, sheenR * 2);
    ctx.restore();

    ctx.restore();

    // 4b. Optional shimmering orbital starlight rings from custom expression
    if (!muted && exprRingCount > 0 && exprRingOpacity > 0.02) {
      const ringTotal = Math.min(3, Math.round(exprRingCount));
      ctx.save();
      ctx.globalCompositeOperation = "lighter";
      for (let rIdx = 0; rIdx < ringTotal; rIdx++) {
        const rx = Math.min(maxSafeRadius * 0.9, baseRadius * (1.28 + rIdx * 0.22));
        const ry = rx * (0.28 + rIdx * 0.06);
        const rot = exprRingTilt + (rIdx * Math.PI) / ringTotal + t * (0.45 + rIdx * 0.2);
        ctx.save();
        ctx.rotate(rot);
        ctx.beginPath();
        ctx.ellipse(0, 0, rx, ry, 0, 0, Math.PI * 2);
        ctx.strokeStyle = rgba(
          rIdx % 2 === 0 ? vis.rim : vis.petalB,
          Math.min(0.85, exprRingOpacity * (0.72 - rIdx * 0.14)),
        );
        ctx.lineWidth = Math.max(1.1, size * (0.018 - rIdx * 0.003));
        ctx.stroke();
        ctx.restore();
      }
      ctx.restore();
    }

    ctx.restore();

    // 5. Bioluminescent firefly sparks (cached sprite stamps!)
    const showSparks = animated && !muted && !connecting && (danceKind !== null || exprSparkRate > 1.08 || renderState.activity === "speaking" || renderState.activity === "tool" || renderState.activity === "thinking" || visual.sparkCount >= 4.5);
    if (showSparks) {
      const count = Math.min(SPARK_SEEDS.length, Math.max(danceKind === "celebrate" || danceKind === "spin" ? 6 : 3, Math.round(visual.sparkCount * exprSparkRate)));
      for (let i = 0; i < count; i++) {
        const s = SPARK_SEEDS[i];
        const a = t * s.speed * extraSpinBoost + s.offset;
        const r = Math.min(maxSafeRadius - 6, baseRadius * (s.dist + Math.sin(t * 2 + i) * 0.08 + bass * 0.1));
        const sx = centerX + Math.cos(a) * r + trailLagX * 0.75;
        const sy = centerY + Math.sin(a * 0.94) * r + trailLagY * 0.75;
        const sr = Math.max(1.8, size * 0.025 * s.scale * (0.85 + treble * 0.45)) * 2.8;
        ctx.drawImage(SPRITE_SPARK, sx - sr, sy - sr, sr * 2, sr * 2);
      }
    }

    // 6. Celestial waking-up / tuning-in loading state while realtime socket & session connect
    if (connecting) {
      ctx.save();
      ctx.translate(centerX, centerY);
      ctx.globalCompositeOperation = "lighter";

      const outerR = Math.min(maxSafeRadius - 5, baseRadius * 1.56);
      const innerR = Math.min(maxSafeRadius - 8, baseRadius * 1.3);
      const outerAngle = t * 2.15;
      const innerAngle = -t * 1.68 + 1.1;

      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.arc(0, 0, outerR, outerAngle, outerAngle + Math.PI * 0.78);
      ctx.strokeStyle = "rgba(125,211,252,0.72)";
      ctx.lineWidth = Math.max(1.8, size * 0.026);
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(0, 0, innerR, innerAngle, innerAngle + Math.PI * 0.62);
      ctx.strokeStyle = "rgba(196,181,253,0.64)";
      ctx.lineWidth = Math.max(1.5, size * 0.021);
      ctx.stroke();

      const tip1X = Math.cos(outerAngle + Math.PI * 0.78) * outerR;
      const tip1Y = Math.sin(outerAngle + Math.PI * 0.78) * outerR;
      const tip2X = Math.cos(innerAngle + Math.PI * 0.62) * innerR;
      const tip2Y = Math.sin(innerAngle + Math.PI * 0.62) * innerR;
      const tipR = Math.max(4, size * 0.075);
      ctx.drawImage(SPRITE_SPARK, tip1X - tipR, tip1Y - tipR, tipR * 2, tipR * 2);
      ctx.drawImage(SPRITE_SPARK, tip2X - tipR * 0.85, tip2Y - tipR * 0.85, tipR * 1.7, tipR * 1.7);

      for (let i = 0; i < 8; i++) {
        const cycle = (t * 0.62 + i / 8) % 1;
        const dist = baseRadius * (1.92 - cycle * 1.56);
        const angle = i * ((Math.PI * 2) / 8) + cycle * 2.4 + t * 0.55;
        const mx = Math.cos(angle) * dist;
        const my = Math.sin(angle) * dist;
        const mr = Math.max(2.2, size * (0.048 * (1 - cycle * 0.45)));
        ctx.globalAlpha = Math.sin(cycle * Math.PI) * 0.85;
        ctx.drawImage(SPRITE_SPARK, mx - mr, my - mr, mr * 2, mr * 2);
      }
      ctx.restore();
    }

    // 6b. Visual thinking / working orbital constellation of 3 glowing thought-pearls
    if (!connecting && !muted && animated && (renderState.activity === "thinking" || renderState.activity === "tool")) {
      const isTool = renderState.activity === "tool";
      ctx.save();
      ctx.translate(centerX, centerY);
      ctx.globalCompositeOperation = "lighter";

      const orbitRx = Math.min(maxSafeRadius - 5, baseRadius * 1.44);
      const orbitRy = orbitRx * 0.44;
      const tilt = isTool ? -0.38 + Math.sin(t * 0.9) * 0.08 : -0.26;
      ctx.rotate(tilt);

      ctx.beginPath();
      ctx.ellipse(0, 0, orbitRx, orbitRy, 0, 0, Math.PI * 2);
      ctx.strokeStyle = isTool ? "rgba(250,204,21,0.24)" : "rgba(167,139,250,0.28)";
      ctx.lineWidth = Math.max(1, size * 0.014);
      ctx.stroke();

      const speed = isTool ? 3.2 : 2.15;
      ctx.lineCap = "round";
      for (let i = 0; i < 3; i++) {
        const a = t * speed + (i * Math.PI * 2) / 3;
        ctx.beginPath();
        ctx.ellipse(0, 0, orbitRx, orbitRy, 0, a - 0.55, a);
        ctx.strokeStyle = isTool
          ? i === 0 ? "rgba(253,224,71,0.72)" : "rgba(56,189,248,0.62)"
          : i === 0 ? "rgba(196,181,253,0.72)" : "rgba(125,211,252,0.64)";
        ctx.lineWidth = Math.max(1.4, size * 0.02);
        ctx.stroke();

        const px = Math.cos(a) * orbitRx;
        const py = Math.sin(a) * orbitRy;
        const depthScale = 0.78 + 0.32 * ((Math.sin(a) + 1) * 0.5);
        const pulse = 0.8 + 0.2 * Math.sin(t * 4.5 + i * 2.1);
        const pr = Math.max(3.6, size * 0.056 * depthScale * pulse);
        ctx.globalAlpha = 0.7 + 0.3 * depthScale;
        ctx.drawImage(SPRITE_SPARK, px - pr, py - pr, pr * 2, pr * 2);
      }
      ctx.restore();
    }

    // 6c. Orbiting miniature subagent orbs (front half passing in front of Orb)
    if (subagentCount > 0) {
      paintOrbitingSubagentOrbs(centerX, centerY, size, baseRadius, maxSafeRadius, t, subagentCount, "front");
    }

    // 7. Crisp "Awake!" starlight bloom ring the moment Orb finishes connecting
    if (!connecting && wakeProgress < 1) {
      const wu = Math.max(0, Math.min(1, wakeProgress));
      const wakeR = Math.min(maxSafeRadius - 4, baseRadius * (1.05 + (1 - Math.pow(1 - wu, 3)) * 0.92));
      ctx.save();
      ctx.globalCompositeOperation = "lighter";
      ctx.globalAlpha = (1 - wu) * Math.sin(Math.min(1, wu * 2.2) * Math.PI * 0.5) * 0.78;
      ctx.drawImage(SPRITE_ENTER_RING, centerX - wakeR, centerY - wakeR, wakeR * 2, wakeR * 2);
      ctx.restore();
    }
    ctx.restore();
  }

  function needsLoop() {
    if (enterProgress < 1 || wakeProgress < 1) return true;
    const isLive = renderState.phase === "active" || renderState.phase === "connecting";
    if (isLive) return true;
    if ((renderState.subagentCount || 0) > 0) return true;
    if (renderState.expression) return true;
    if (!moodConverged) return true;
    if ((renderState.suckProgress || 0) > 0 || (renderState.blackHolePull || 0) > 0.01) return true;
    if (Math.hypot(smoothDragVx, smoothDragVy) > 4 || Math.hypot(renderState.dragVx || 0, renderState.dragVy || 0) > 4) return true;
    if (Math.abs((isLive ? 96 : 56) - currentSize) > 0.25) return true;
    return false;
  }

  function frame(nowMs) {
    if (nowMs - lastPaintMs < MIN_FRAME_MS) {
      rafId = requestAnimationFrame(frame);
      return;
    }
    const dt = Math.min(0.05, Math.max(0.001, (nowMs - lastFrameMs) / 1000));
    lastFrameMs = nowMs;
    lastPaintMs = nowMs;
    if (enterProgress < 1) {
      enterProgress = Math.min(1, enterProgress + (dt * 1000) / ENTER_DURATION_MS);
    }
    if (wakeProgress < 1) {
      wakeProgress = Math.min(1, wakeProgress + (dt * 1000) / WAKE_DURATION_MS);
    }
    const isLive = renderState.phase === "active" || renderState.phase === "connecting";
    if (isLive || (renderState.subagentCount || 0) > 0) {
      const rate = 0.7 + (renderState.outputLevel || 0) * 0.75 + (renderState.inputLevel || 0) * 0.55;
      simTime += dt * visual.speed * rate;
    }
    stepMood(dt);
    paint(nowMs, dt);
    if (needsLoop()) {
      rafId = requestAnimationFrame(frame);
    } else {
      rafId = null;
    }
  }

  function ensureRunning() {
    if (rafId === null) {
      lastFrameMs = performance.now();
      lastPaintMs = 0;
      rafId = requestAnimationFrame(frame);
    }
  }

  // Deterministic frame stepper hook for visual inspection & profiling
  window.__renderOrbFrame = function (opts) {
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (opts.state) {
      renderState = Object.assign({}, renderState, opts.state);
      if (opts.state.mood && opts.state.mood !== lastMoodName) {
        lastMoodName = opts.state.mood;
        Object.assign(visual, cloneMood(opts.state.mood));
        moodConverged = true;
      }
    }
    enterProgress = opts.enterProgress !== undefined ? opts.enterProgress : 1;
    currentSize = opts.size !== undefined ? opts.size : (renderState.phase === "active" ? 96 : 56);
    simTime = opts.time !== undefined ? opts.time : 1.6;
    paint(performance.now(), 0.016);
  };

  let interactive = false;
  let drag = null;

  function setInteractive(next) {
    if (interactive === next) return;
    interactive = next;
    bridge && bridge.setInteractive(next);
  }

  function isInsideOrb(clientX, clientY) {
    const hitRadius = Math.max(30, currentSize * 0.58);
    return Math.hypot(clientX - CENTER, clientY - CENTER) <= hitRadius;
  }

  window.addEventListener("pointermove", (e) => {
    if (drag) {
      const dx = e.screenX - drag.startScreenX;
      const dy = e.screenY - drag.startScreenY;
      if (!drag.moved && Math.hypot(dx, dy) > 5) {
        drag.moved = true;
        canvas.classList.add("dragging");
        bridge && bridge.sendDrag({ phase: "start", screenX: e.screenX, screenY: e.screenY });
      }
      if (drag.moved) {
        bridge && bridge.sendDrag({ phase: "move", screenX: e.screenX, screenY: e.screenY });
      }
      return;
    }
    setInteractive(isInsideOrb(e.clientX, e.clientY));
  });

  window.addEventListener("pointerleave", () => {
    if (!drag) setInteractive(false);
  });

  canvas.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    if (!isInsideOrb(e.clientX, e.clientY)) return;
    canvas.setPointerCapture(e.pointerId);
    setInteractive(true);
    drag = {
      pointerId: e.pointerId,
      startScreenX: e.screenX,
      startScreenY: e.screenY,
      moved: false,
    };
  });

  let pendingSingleClickTimer = null;
  let lastLiveToggleMs = 0;

  function finishPointer(e) {
    if (!drag || drag.pointerId !== e.pointerId) return;
    const wasMoved = drag.moved;
    drag = null;
    canvas.classList.remove("dragging");
    if (canvas.hasPointerCapture(e.pointerId)) {
      canvas.releasePointerCapture(e.pointerId);
    }
    if (wasMoved) {
      if (pendingSingleClickTimer !== null) {
        clearTimeout(pendingSingleClickTimer);
        pendingSingleClickTimer = null;
      }
      bridge && bridge.sendDrag({ phase: "end", screenX: e.screenX, screenY: e.screenY });
      ensureRunning();
      return;
    }
    if (!bridge) return;
    const isLive = renderState.phase === "active" || renderState.phase === "connecting";
    if (isLive) {
      // Ignore the second tap of a double-click so it doesn't immediately re-close the drawer.
      const nowMs = performance.now();
      if (nowMs - lastLiveToggleMs < 260) return;
      lastLiveToggleMs = nowMs;
      bridge.emitAction("openDrawer");
      return;
    }
    if (pendingSingleClickTimer !== null) {
      clearTimeout(pendingSingleClickTimer);
      pendingSingleClickTimer = null;
      bridge.emitAction("openDrawer");
      return;
    }
    pendingSingleClickTimer = setTimeout(() => {
      pendingSingleClickTimer = null;
      const liveNow = renderState.phase === "active" || renderState.phase === "connecting";
      bridge.emitAction(liveNow ? "openDrawer" : "startCall");
    }, 240);
  }

  canvas.addEventListener("pointerup", finishPointer);
  canvas.addEventListener("pointercancel", finishPointer);

  let thinkingSinceMs = null;
  let thinkingLabelTimer = null;

  function updateStatusLabel(state) {
    if (!manifestingLabel) return;
    const nowVisible = Boolean(state.visible);
    const nowConnecting = state.phase === "connecting";
    const isThinking = nowVisible && state.phase === "active" && !state.backgroundPaused && state.activity === "thinking";
    if (!isThinking) {
      thinkingSinceMs = null;
      if (thinkingLabelTimer !== null) {
        clearTimeout(thinkingLabelTimer);
        thinkingLabelTimer = null;
      }
    } else if (thinkingSinceMs === null) {
      thinkingSinceMs = performance.now();
    }

    let showThinking = false;
    if (isThinking && thinkingSinceMs !== null) {
      const elapsed = performance.now() - thinkingSinceMs;
      if (elapsed >= 5000) {
        showThinking = true;
      } else if (thinkingLabelTimer === null) {
        thinkingLabelTimer = setTimeout(() => {
          thinkingLabelTimer = null;
          updateStatusLabel(renderState);
        }, Math.max(50, 5000 - elapsed));
      }
    }

    const subCount = state.subagentCount || 0;
    const subStatus = typeof state.subagentStatus === "string" && state.subagentStatus.trim() ? state.subagentStatus.trim() : "";
    const statusText = !nowVisible
      ? ""
      : nowConnecting
        ? "Manifesting..."
        : state.phase === "active" && state.backgroundPaused
          ? "Paused"
          : state.phase === "active" && state.activity === "tool"
            ? "Working..."
            : showThinking
              ? "Thinking..."
              : subStatus
                ? subStatus
                : subCount > 0
                  ? subCount === 1
                    ? "1 subagent"
                    : subCount + " subagents"
                  : "";
    if (statusText) {
      manifestingLabel.textContent = statusText;
    }
    manifestingLabel.classList.toggle("visible", statusText.length > 0);
  }

  if (bridge && bridge.onRenderState) {
    bridge.onRenderState((next) => {
      const nowVisible = Boolean(next.visible);
      if (nowVisible && !wasVisible) {
        enterProgress = 0;
      }
      wasVisible = nowVisible;
      const nowConnecting = next.phase === "connecting";
      if (wasConnecting && !nowConnecting && next.phase === "active") {
        wakeProgress = 0;
      }
      wasConnecting = nowConnecting;
      if (next.mood && next.mood !== lastMoodName) {
        lastMoodName = next.mood;
        moodConverged = false;
      }
      renderState = next;
      updateStatusLabel(next);
      if (next.danceId && next.danceId !== lastDanceId && next.danceKind) {
        lastDanceId = next.danceId;
        activeDance = {
          id: next.danceId,
          kind: next.danceKind,
          startedAt: performance.now(),
          durationMs: next.danceDurationMs || 3400,
        };
      } else if (!next.danceId) {
        lastDanceId = null;
        activeDance = null;
      }
      if (needsLoop()) {
        ensureRunning();
      } else {
        // Single clean static repaint with zero ongoing RAF spin!
        paint(performance.now(), 0.016);
      }
    });
  }

  // Trigger joyful entrance on initial load
  enterProgress = 0;
  wasVisible = true;
  ensureRunning();
})();
</script>
</body>
</html>`;
}
