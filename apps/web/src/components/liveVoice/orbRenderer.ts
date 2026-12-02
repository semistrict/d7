import type {
  LiveVoiceActiveDance,
  LiveVoiceActivity,
  LiveVoiceAudioTelemetry,
  LiveVoiceMood,
} from "../../liveVoice/liveVoiceStore";

type RgbaTuple = readonly [number, number, number, number];
type MutableRgbaTuple = [number, number, number, number];

interface MoodPreset {
  readonly deep: RgbaTuple;
  readonly body: RgbaTuple;
  readonly rim: RgbaTuple;
  readonly petalA: RgbaTuple;
  readonly petalB: RgbaTuple;
  readonly petalC: RgbaTuple;
  readonly petalD: RgbaTuple;
  readonly coreHot: RgbaTuple;
  readonly halo: RgbaTuple;
  readonly veil: RgbaTuple;
  readonly puff: RgbaTuple;
  // Kinematic personality — every mood has its own signature movement, fluidly morphed
  readonly speed: number;
  readonly fluff: number;
  readonly bounceAmp: number;
  readonly bounceFreq: number;
  readonly swayX: number;
  readonly swayFreq: number;
  readonly leanAmp: number;
  readonly pulseAmp: number;
  readonly coreOrbit: number;
  readonly sparkCount: number;
}

export interface OrbVisualState {
  deep: MutableRgbaTuple;
  body: MutableRgbaTuple;
  rim: MutableRgbaTuple;
  petalA: MutableRgbaTuple;
  petalB: MutableRgbaTuple;
  petalC: MutableRgbaTuple;
  petalD: MutableRgbaTuple;
  coreHot: MutableRgbaTuple;
  halo: MutableRgbaTuple;
  veil: MutableRgbaTuple;
  puff: MutableRgbaTuple;
  speed: number;
  fluff: number;
  bounceAmp: number;
  bounceFreq: number;
  swayX: number;
  swayFreq: number;
  leanAmp: number;
  pulseAmp: number;
  coreOrbit: number;
  sparkCount: number;
}

const MOOD_PRESETS: Readonly<Record<LiveVoiceMood, MoodPreset>> = {
  // Midnight indigo & sapphire with inquisitive head-tilt lean and curious peek
  curious: {
    deep: [17, 19, 56, 1],
    body: [59, 63, 212, 1],
    rim: [56, 189, 248, 1],
    petalA: [56, 189, 248, 0.9],
    petalB: [192, 132, 252, 0.84],
    petalC: [129, 140, 248, 0.78],
    petalD: [103, 232, 249, 0.74],
    coreHot: [240, 253, 255, 0.98],
    halo: [99, 102, 241, 0.48],
    veil: [56, 189, 248, 0.28],
    puff: [165, 180, 252, 0.3],
    speed: 1.08,
    fluff: 0.044,
    bounceAmp: 0.016,
    bounceFreq: 1.7,
    swayX: 0.022,
    swayFreq: 1.15,
    leanAmp: 0.14,
    pulseAmp: 0.02,
    coreOrbit: 0.2,
    sparkCount: 4,
  },
  // Cosmic violet & starlight cyan with energetic tribble hops + squash-and-stretch!
  excited: {
    deep: [30, 18, 82, 1],
    body: [109, 40, 217, 1],
    rim: [103, 232, 249, 1],
    petalA: [103, 232, 249, 0.94],
    petalB: [216, 180, 254, 0.9],
    petalC: [125, 211, 252, 0.84],
    petalD: [254, 249, 195, 0.74],
    coreHot: [248, 250, 255, 0.98],
    halo: [139, 92, 246, 0.52],
    veil: [103, 232, 249, 0.34],
    puff: [216, 180, 254, 0.34],
    speed: 1.65,
    fluff: 0.062,
    bounceAmp: 0.085,
    bounceFreq: 2.9,
    swayX: 0.032,
    swayFreq: 2.1,
    leanAmp: 0.12,
    pulseAmp: 0.038,
    coreOrbit: 0.22,
    sparkCount: 5,
  },
  // Deep space violet & royal amethyst with slow contemplative figure-8 nebula swirl
  thinking: {
    deep: [26, 16, 68, 1],
    body: [91, 33, 182, 1],
    rim: [167, 139, 250, 1],
    petalA: [167, 139, 250, 0.9],
    petalB: [125, 211, 252, 0.82],
    petalC: [254, 243, 199, 0.72],
    petalD: [196, 181, 253, 0.78],
    coreHot: [245, 243, 255, 0.96],
    halo: [139, 92, 246, 0.46],
    veil: [167, 139, 250, 0.28],
    puff: [221, 214, 254, 0.28],
    speed: 0.95,
    fluff: 0.048,
    bounceAmp: 0.008,
    bounceFreq: 1.1,
    swayX: 0.014,
    swayFreq: 0.8,
    leanAmp: 0.05,
    pulseAmp: 0.03,
    coreOrbit: 0.3,
    sparkCount: 4,
  },
  // Northern-lights aurora teal with cheerful side-to-side sway and gentle double-hop purr
  happy: {
    deep: [8, 47, 73, 1],
    body: [13, 148, 136, 1],
    rim: [94, 234, 212, 1],
    petalA: [94, 234, 212, 0.92],
    petalB: [56, 189, 248, 0.88],
    petalC: [165, 243, 252, 0.8],
    petalD: [196, 181, 253, 0.68],
    coreHot: [240, 253, 250, 0.98],
    halo: [20, 184, 166, 0.48],
    veil: [56, 189, 248, 0.3],
    puff: [153, 246, 228, 0.32],
    speed: 1.24,
    fluff: 0.054,
    bounceAmp: 0.042,
    bounceFreq: 2.2,
    swayX: 0.046,
    swayFreq: 1.65,
    leanAmp: 0.13,
    pulseAmp: 0.026,
    coreOrbit: 0.18,
    sparkCount: 5,
  },
  // Astral cobalt sapphire with taut, laser-poised stillness and crisp pulse
  focused: {
    deep: [12, 25, 68, 1],
    body: [29, 78, 216, 1],
    rim: [103, 232, 249, 1],
    petalA: [96, 165, 250, 0.9],
    petalB: [103, 232, 249, 0.86],
    petalC: [129, 140, 248, 0.78],
    petalD: [224, 242, 254, 0.72],
    coreHot: [239, 246, 255, 0.98],
    halo: [59, 130, 246, 0.46],
    veil: [103, 232, 249, 0.28],
    puff: [147, 197, 253, 0.26],
    speed: 1.05,
    fluff: 0.026,
    bounceAmp: 0.004,
    bounceFreq: 1.2,
    swayX: 0.006,
    swayFreq: 0.9,
    leanAmp: 0.025,
    pulseAmp: 0.015,
    coreOrbit: 0.08,
    sparkCount: 3,
  },
  // Supernova aurora of electric indigo, turquoise & orchid with joyful starburst hops & dance
  celebrating: {
    deep: [23, 20, 71, 1],
    body: [79, 70, 229, 1],
    rim: [45, 212, 191, 1],
    petalA: [45, 212, 191, 0.94],
    petalB: [192, 132, 252, 0.9],
    petalC: [254, 249, 195, 0.84],
    petalD: [103, 232, 249, 0.86],
    coreHot: [248, 250, 255, 0.98],
    halo: [45, 212, 191, 0.52],
    veil: [168, 85, 247, 0.34],
    puff: [165, 243, 252, 0.34],
    speed: 1.82,
    fluff: 0.068,
    bounceAmp: 0.095,
    bounceFreq: 3.1,
    swayX: 0.055,
    swayFreq: 2.3,
    leanAmp: 0.16,
    pulseAmp: 0.044,
    coreOrbit: 0.24,
    sparkCount: 6,
  },
  // Moonlit periwinkle & twilight lavender with slow, deep lunar-tide breathing
  calm: {
    deep: [21, 22, 58, 1],
    body: [79, 86, 201, 1],
    rim: [186, 230, 253, 1],
    petalA: [186, 230, 253, 0.84],
    petalB: [199, 210, 254, 0.82],
    petalC: [165, 243, 252, 0.74],
    petalD: [224, 231, 255, 0.66],
    coreHot: [248, 250, 252, 0.96],
    halo: [129, 140, 248, 0.36],
    veil: [186, 230, 253, 0.22],
    puff: [199, 210, 254, 0.24],
    speed: 0.65,
    fluff: 0.022,
    bounceAmp: 0.006,
    bounceFreq: 0.85,
    swayX: 0.008,
    swayFreq: 0.6,
    leanAmp: 0.03,
    pulseAmp: 0.018,
    coreOrbit: 0.1,
    sparkCount: 2,
  },
};

/** Extra canvas margin factor so atmospheric bloom, bounces, ripples, and sparks fade to 0 alpha without ever hitting a square canvas edge. */
export const ORB_CANVAS_BLEED_SCALE = 1.95;

function cloneTuple(tuple: RgbaTuple): MutableRgbaTuple {
  return [tuple[0], tuple[1], tuple[2], tuple[3]];
}

function lerpTuple(current: MutableRgbaTuple, target: RgbaTuple, alpha: number): void {
  current[0] += (target[0] - current[0]) * alpha;
  current[1] += (target[1] - current[1]) * alpha;
  current[2] += (target[2] - current[2]) * alpha;
  current[3] += (target[3] - current[3]) * alpha;
}

function rgba(tuple: RgbaTuple, alphaOverride?: number): string {
  const a = alphaOverride !== undefined ? alphaOverride : tuple[3];
  return `rgba(${Math.round(tuple[0])}, ${Math.round(tuple[1])}, ${Math.round(tuple[2])}, ${a.toFixed(3)})`;
}

export function createMoodVisualState(mood: LiveVoiceMood): OrbVisualState {
  const p = MOOD_PRESETS[mood];
  return {
    deep: cloneTuple(p.deep),
    body: cloneTuple(p.body),
    rim: cloneTuple(p.rim),
    petalA: cloneTuple(p.petalA),
    petalB: cloneTuple(p.petalB),
    petalC: cloneTuple(p.petalC),
    petalD: cloneTuple(p.petalD),
    coreHot: cloneTuple(p.coreHot),
    halo: cloneTuple(p.halo),
    veil: cloneTuple(p.veil),
    puff: cloneTuple(p.puff),
    speed: p.speed,
    fluff: p.fluff,
    bounceAmp: p.bounceAmp,
    bounceFreq: p.bounceFreq,
    swayX: p.swayX,
    swayFreq: p.swayFreq,
    leanAmp: p.leanAmp,
    pulseAmp: p.pulseAmp,
    coreOrbit: p.coreOrbit,
    sparkCount: p.sparkCount,
  };
}

/** Smooth exponential morph (~0.55s settle) of every color channel and kinematic motion parameter. */
export function stepMoodVisualState(
  state: OrbVisualState,
  targetMood: LiveVoiceMood,
  dt: number,
): void {
  const target = MOOD_PRESETS[targetMood];
  const alpha = 1 - Math.exp(-Math.max(0.001, dt) * 4.2);
  lerpTuple(state.deep, target.deep, alpha);
  lerpTuple(state.body, target.body, alpha);
  lerpTuple(state.rim, target.rim, alpha);
  lerpTuple(state.petalA, target.petalA, alpha);
  lerpTuple(state.petalB, target.petalB, alpha);
  lerpTuple(state.petalC, target.petalC, alpha);
  lerpTuple(state.petalD, target.petalD, alpha);
  lerpTuple(state.coreHot, target.coreHot, alpha);
  lerpTuple(state.halo, target.halo, alpha);
  lerpTuple(state.veil, target.veil, alpha);
  lerpTuple(state.puff, target.puff, alpha);

  state.speed += (target.speed - state.speed) * alpha;
  state.fluff += (target.fluff - state.fluff) * alpha;
  state.bounceAmp += (target.bounceAmp - state.bounceAmp) * alpha;
  state.bounceFreq += (target.bounceFreq - state.bounceFreq) * alpha;
  state.swayX += (target.swayX - state.swayX) * alpha;
  state.swayFreq += (target.swayFreq - state.swayFreq) * alpha;
  state.leanAmp += (target.leanAmp - state.leanAmp) * alpha;
  state.pulseAmp += (target.pulseAmp - state.pulseAmp) * alpha;
  state.coreOrbit += (target.coreOrbit - state.coreOrbit) * alpha;
  state.sparkCount += (target.sparkCount - state.sparkCount) * alpha;
}

function transformRgbTuple(tuple: RgbaTuple, hueDeg: number, sat: number, glow: number): RgbaTuple {
  if (Math.abs(hueDeg) < 0.05 && Math.abs(sat - 1) < 0.005 && Math.abs(glow - 1) < 0.005) {
    return tuple;
  }
  let r = tuple[0] / 255;
  let g = tuple[1] / 255;
  let b = tuple[2] / 255;

  // Hue rotation around the (1,1,1) luma axis (Rodrigues formula, zero allocations)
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

  // Saturation around perceptual luma
  if (Math.abs(sat - 1) >= 0.005) {
    const luma = 0.299 * r + 0.587 * g + 0.114 * b;
    r = luma + (r - luma) * sat;
    g = luma + (g - luma) * sat;
    b = luma + (b - luma) * sat;
  }

  // Luminous brightness / glow multiplier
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

function samplePlushRadius(
  baseRadius: number,
  angle: number,
  t: number,
  wobble: number,
  phaseOffset: number,
  lobes = 0,
  lobeDepth = 0,
  lobeSpin = 0,
): number {
  const h2 = Math.sin(angle * 2 + t * 1.2 + phaseOffset) * (wobble * 0.68);
  const h3 = Math.cos(angle * 3 - t * 1.65 + phaseOffset * 1.3) * (wobble * 0.46);
  const h4 = Math.sin(angle * 4 + t * 2.15 - phaseOffset * 0.7) * (wobble * 0.16);
  const harmonic =
    lobeDepth > 0.002 && lobes >= 1 ? Math.cos(angle * lobes + lobeSpin) * lobeDepth : 0;
  return baseRadius * (1 + h2 + h3 + h4 + harmonic);
}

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

interface OrbSpriteCache {
  readonly sheen: HTMLCanvasElement;
  readonly spark: HTMLCanvasElement;
  readonly enterRing: HTMLCanvasElement;
  readonly puffCanvas: HTMLCanvasElement;
  readonly puffCtx: CanvasRenderingContext2D | null;
  lastPuffKey: string;
}

let orbSprites: OrbSpriteCache | null = null;

function makeOrbRadialSprite(
  size: number,
  stops: ReadonlyArray<readonly [number, string]>,
): HTMLCanvasElement {
  const c = document.createElement("canvas");
  c.width = size;
  c.height = size;
  const g = c.getContext("2d");
  if (!g) return c;
  const r = size / 2;
  const grad = g.createRadialGradient(r, r, 0, r, r, r);
  for (const [stop, color] of stops) grad.addColorStop(stop, color);
  g.fillStyle = grad;
  g.fillRect(0, 0, size, size);
  return c;
}

function getOrbSprites(): OrbSpriteCache | null {
  if (typeof document === "undefined") return null;
  if (orbSprites) return orbSprites;
  const puffCanvas = document.createElement("canvas");
  puffCanvas.width = 64;
  puffCanvas.height = 64;
  orbSprites = {
    sheen: makeOrbRadialSprite(64, [
      [0, "rgba(255,255,255,0.56)"],
      [0.55, "rgba(255,255,255,0.12)"],
      [1, "rgba(255,255,255,0)"],
    ]),
    spark: makeOrbRadialSprite(32, [
      [0, "rgba(255,255,255,0.95)"],
      [0.42, "rgba(186,230,253,0.45)"],
      [1, "rgba(0,0,0,0)"],
    ]),
    enterRing: makeOrbRadialSprite(128, [
      [0, "rgba(125,211,252,0)"],
      [0.82, "rgba(125,211,252,0)"],
      [0.9, "rgba(186,230,253,0.58)"],
      [0.96, "rgba(167,139,250,0.28)"],
      [1, "rgba(56,189,248,0)"],
    ]),
    puffCanvas,
    puffCtx: puffCanvas.getContext("2d"),
    lastPuffKey: "",
  };
  return orbSprites;
}

function getCachedPuffSprite(cache: OrbSpriteCache, tuple: RgbaTuple): HTMLCanvasElement {
  const r = Math.round(tuple[0] / 4) * 4;
  const g = Math.round(tuple[1] / 4) * 4;
  const b = Math.round(tuple[2] / 4) * 4;
  const a = Math.round(tuple[3] * 25) / 25;
  const key = `${r},${g},${b},${a}`;
  if (key !== cache.lastPuffKey && cache.puffCtx) {
    cache.lastPuffKey = key;
    cache.puffCtx.clearRect(0, 0, 64, 64);
    const grad = cache.puffCtx.createRadialGradient(32, 32, 0, 32, 32, 32);
    grad.addColorStop(0, `rgba(${r},${g},${b},${a.toFixed(2)})`);
    grad.addColorStop(0.46, `rgba(${r},${g},${b},0.09)`);
    grad.addColorStop(1, "rgba(0,0,0,0)");
    cache.puffCtx.fillStyle = grad;
    cache.puffCtx.fillRect(0, 0, 64, 64);
  }
  return cache.puffCanvas;
}

const ENTER_SPARKS = [
  { angle: -2.4, dist: 54, size: 7 },
  { angle: -1.1, dist: 60, size: 6 },
  { angle: -0.25, dist: 52, size: 7 },
  { angle: 0.75, dist: 56, size: 5.5 },
  { angle: 2.05, dist: 50, size: 6 },
  { angle: 2.95, dist: 46, size: 5.5 },
] as const;

const SPARK_SEEDS = [
  { speed: 0.85, offset: 0.35, dist: 1.24, scale: 1.15 },
  { speed: -1.02, offset: 1.55, dist: 1.32, scale: 0.8 },
  { speed: 1.18, offset: 2.75, dist: 1.2, scale: 0.95 },
  { speed: -0.72, offset: 3.95, dist: 1.36, scale: 0.68 },
  { speed: 0.96, offset: 5.05, dist: 1.28, scale: 0.88 },
  { speed: -1.14, offset: 5.85, dist: 1.22, scale: 0.76 },
] as const;

function tracePlushSilhouette(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  baseRadius: number,
  t: number,
  wobble: number,
  stretchX: number,
  stretchY: number,
  phaseOffset = 0,
  lobes = 0,
  lobeDepth = 0,
  lobeSpin = 0,
): void {
  const t2 = t * 1.2 + phaseOffset;
  const t3 = -t * 1.65 + phaseOffset * 1.3;
  const t4 = t * 2.15 - phaseOffset * 0.7;
  const w2 = wobble * 0.68;
  const w3 = wobble * 0.46;
  const w4 = wobble * 0.16;
  const useLobes = lobeDepth > 0.002 && lobes >= 1;
  for (let i = 0; i < PLUSH_POINTS; i++) {
    const harmonic = useLobes ? Math.cos(PLUSH_A[i]! * lobes + lobeSpin) * lobeDepth : 0;
    const r =
      baseRadius *
      (1 +
        Math.sin(PLUSH_A2[i]! + t2) * w2 +
        Math.cos(PLUSH_A3[i]! + t3) * w3 +
        Math.sin(PLUSH_A4[i]! + t4) * w4 +
        harmonic);
    PLUSH_XY[i * 2] = cx + PLUSH_COS[i]! * r * stretchX;
    PLUSH_XY[i * 2 + 1] = cy + PLUSH_SIN[i]! * r * stretchY;
  }

  ctx.beginPath();
  const lastIdx = (PLUSH_POINTS - 1) * 2;
  ctx.moveTo(
    (PLUSH_XY[lastIdx]! + PLUSH_XY[0]!) * 0.5,
    (PLUSH_XY[lastIdx + 1]! + PLUSH_XY[1]!) * 0.5,
  );
  for (let i = 0; i < PLUSH_POINTS; i++) {
    const ci = i * 2;
    const ni = ((i + 1) % PLUSH_POINTS) * 2;
    ctx.quadraticCurveTo(
      PLUSH_XY[ci]!,
      PLUSH_XY[ci + 1]!,
      (PLUSH_XY[ci]! + PLUSH_XY[ni]!) * 0.5,
      (PLUSH_XY[ci + 1]! + PLUSH_XY[ni + 1]!) * 0.5,
    );
  }
  ctx.closePath();
}

function drawSoftGlowSpot(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  radius: number,
  innerColor: string,
  midColor: string,
): void {
  const grad = ctx.createRadialGradient(x, y, 0, x, y, radius);
  grad.addColorStop(0, innerColor);
  grad.addColorStop(0.46, midColor);
  grad.addColorStop(1, "rgba(0, 0, 0, 0)");
  ctx.fillStyle = grad;
  ctx.beginPath();
  ctx.arc(x, y, radius, 0, Math.PI * 2);
  ctx.fill();
}

function drawPlasmaPetal(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  rx: number,
  ry: number,
  rotation: number,
  tuple: RgbaTuple,
): void {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(rotation);
  ctx.scale(1, ry / Math.max(1, rx));
  const grad = ctx.createRadialGradient(0, 0, 0, 0, 0, rx);
  grad.addColorStop(0, rgba(tuple));
  grad.addColorStop(0.5, rgba(tuple, 0.28));
  grad.addColorStop(1, "rgba(0, 0, 0, 0)");
  ctx.fillStyle = grad;
  ctx.beginPath();
  ctx.arc(0, 0, rx, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

const SUBAGENT_MINI_ORB_PALETTES: ReadonlyArray<{
  readonly body: RgbaTuple;
  readonly rim: RgbaTuple;
  readonly glow: RgbaTuple;
}> = [
  { body: [56, 189, 248, 0.96], rim: [224, 242, 254, 1], glow: [56, 189, 248, 0.55] },
  { body: [192, 132, 252, 0.96], rim: [243, 232, 255, 1], glow: [168, 85, 247, 0.55] },
  { body: [45, 212, 191, 0.96], rim: [204, 251, 241, 1], glow: [45, 212, 191, 0.55] },
  { body: [250, 204, 21, 0.96], rim: [254, 249, 195, 1], glow: [250, 204, 21, 0.52] },
  { body: [244, 114, 182, 0.96], rim: [252, 231, 243, 1], glow: [244, 114, 182, 0.54] },
  { body: [129, 140, 248, 0.96], rim: [224, 231, 255, 1], glow: [129, 140, 248, 0.55] },
  { body: [52, 211, 153, 0.96], rim: [209, 250, 229, 1], glow: [52, 211, 153, 0.52] },
  { body: [251, 146, 60, 0.96], rim: [255, 237, 213, 1], glow: [251, 146, 60, 0.52] },
];

function paintOrbitingSubagentOrbs(
  ctx: CanvasRenderingContext2D,
  centerX: number,
  centerY: number,
  size: number,
  baseRadius: number,
  maxSafeRadius: number,
  t: number,
  subagentCount: number,
  pass: "back" | "front",
): void {
  const count = Math.min(8, Math.max(0, Math.round(subagentCount)));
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
    ctx.strokeStyle = "rgba(125, 211, 252, 0.16)";
    ctx.lineWidth = Math.max(0.9, size * 0.011);
    ctx.stroke();
  }

  for (let i = 0; i < count; i++) {
    const phase = (i / count) * Math.PI * 2;
    const speed = 1.48 + (i % 3) * 0.14;
    const angle = t * speed + phase;
    const sinA = Math.sin(angle);
    if (pass === "back" ? sinA >= 0 : sinA < 0) continue;

    const pal = SUBAGENT_MINI_ORB_PALETTES[i % SUBAGENT_MINI_ORB_PALETTES.length]!;
    const depth = (sinA + 1) * 0.5; // 0 = far back, 1 = close front
    const bob = Math.sin(t * 3.1 + i * 1.9) * (size * 0.025);
    const px = Math.cos(angle) * orbitRx;
    const py = sinA * orbitRy + bob;

    // Curved neon orbital wake arc behind the mini-orb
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

    // Outer luminous halo
    ctx.save();
    ctx.globalCompositeOperation = "lighter";
    const glowR = miniR * 2.5;
    const halo = ctx.createRadialGradient(px, py, miniR * 0.15, px, py, glowR);
    halo.addColorStop(0, rgba(pal.glow, pal.glow[3] * alpha));
    halo.addColorStop(0.55, rgba(pal.body, 0.18 * alpha));
    halo.addColorStop(1, "rgba(0, 0, 0, 0)");
    ctx.fillStyle = halo;
    ctx.beginPath();
    ctx.arc(px, py, glowR, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    // Mini volumetric orb body
    const bodyGrad = ctx.createRadialGradient(
      px - miniR * 0.28,
      py - miniR * 0.28,
      miniR * 0.08,
      px,
      py,
      miniR,
    );
    bodyGrad.addColorStop(0, rgba(pal.rim, alpha));
    bodyGrad.addColorStop(0.55, rgba(pal.body, alpha));
    bodyGrad.addColorStop(1, rgba(pal.body, 0.72 * alpha));
    ctx.fillStyle = bodyGrad;
    ctx.beginPath();
    ctx.arc(px, py, miniR, 0, Math.PI * 2);
    ctx.fill();

    // Crisp white starlight core highlight
    ctx.fillStyle = `rgba(255, 255, 255, ${(0.9 * alpha).toFixed(3)})`;
    ctx.beginPath();
    ctx.arc(px - miniR * 0.24, py - miniR * 0.24, miniR * 0.34, 0, Math.PI * 2);
    ctx.fill();
  }

  ctx.restore();
}

export function paintOrb(
  ctx: CanvasRenderingContext2D,
  size: number,
  t: number,
  moodOrState: LiveVoiceMood | OrbVisualState,
  activity: LiveVoiceActivity,
  muted: boolean,
  animated: boolean,
  userSpeaking: boolean,
  telemetry: Readonly<LiveVoiceAudioTelemetry>,
  canvasSize = size,
  activeDance: LiveVoiceActiveDance | null = null,
  nowMs = 0,
  enterProgress = 1,
  connecting = false,
  wakeProgress = 1,
  subagentCount = 0,
): void {
  ctx.clearRect(0, 0, canvasSize, canvasSize);
  const rawVisual =
    typeof moodOrState === "string" ? createMoodVisualState(moodOrState) : moodOrState;
  const expr = telemetry.expression;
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
  const visual = hasColorTransform
    ? {
        ...rawVisual,
        deep: transformRgbTuple(rawVisual.deep, exprHue, exprSat, Math.min(1.2, exprGlow)),
        body: transformRgbTuple(rawVisual.body, exprHue, exprSat, exprGlow),
        rim: transformRgbTuple(rawVisual.rim, exprHue + exprAccentHue * 0.5, exprSat, exprGlow),
        petalA: transformRgbTuple(rawVisual.petalA, exprHue, exprSat, exprGlow),
        petalB: transformRgbTuple(rawVisual.petalB, exprHue + exprAccentHue, exprSat, exprGlow),
        petalC: transformRgbTuple(
          rawVisual.petalC,
          exprHue + exprAccentHue * 0.65,
          exprSat,
          exprGlow,
        ),
        petalD: transformRgbTuple(
          rawVisual.petalD,
          exprHue - exprAccentHue * 0.5,
          exprSat,
          exprGlow,
        ),
        coreHot: transformRgbTuple(
          rawVisual.coreHot,
          exprHue + exprAccentHue * 0.25,
          Math.min(1.2, exprSat),
          exprGlow,
        ),
        halo: transformRgbTuple(rawVisual.halo, exprHue, exprSat, exprGlow),
        veil: transformRgbTuple(rawVisual.veil, exprHue + exprAccentHue * 0.5, exprSat, exprGlow),
        puff: transformRgbTuple(rawVisual.puff, exprHue + exprAccentHue * 0.35, exprSat, exprGlow),
      }
    : rawVisual;
  const cx = canvasSize / 2;
  const cy = canvasSize / 2;
  const maxSafeRadius = canvasSize * 0.485;
  const sprites = getOrbSprites();

  ctx.save();
  if (enterProgress < 1) {
    const u = Math.max(0, Math.min(1, enterProgress));
    if (sprites && u > 0.1 && u < 0.72) {
      const ringU = (u - 0.1) / 0.62;
      const ringR = Math.min(
        maxSafeRadius - 8,
        size * (0.28 + (1 - Math.pow(1 - ringU, 3)) * 0.68),
      );
      ctx.save();
      ctx.globalCompositeOperation = "lighter";
      ctx.globalAlpha = Math.sin(ringU * Math.PI) * 0.36 * (1 - ringU * 0.45);
      ctx.drawImage(sprites.enterRing, cx - ringR, cy - ringR, ringR * 2, ringR * 2);
      for (const sp of ENTER_SPARKS) {
        const ease = 1 - Math.pow(1 - ringU, 2.5);
        const dist = sp.dist * (size / 84) * ease;
        const sx = cx + Math.cos(sp.angle + ringU * 0.35) * dist;
        const sy = cy + Math.sin(sp.angle + ringU * 0.35) * dist;
        const sr = sp.size * (1 - ringU * 0.65);
        ctx.globalAlpha = Math.sin(ringU * Math.PI) * 0.85;
        ctx.drawImage(sprites.spark, sx - sr, sy - sr, sr * 2, sr * 2);
      }
      ctx.restore();
    }
    const spring =
      u < 0.15
        ? 0.06 + (u / 0.15) * 0.24
        : 1 - Math.exp(-7.2 * (u - 0.12)) * Math.cos((u - 0.12) * Math.PI * 3.1) * 0.72;
    const bounceHop =
      u < 0.5
        ? -Math.sin((u / 0.5) * Math.PI) * 18
        : -Math.sin(((u - 0.5) / 0.5) * Math.PI) * 4 * (1 - u);
    const squashWave = Math.sin(u * Math.PI * 2.6) * Math.exp(-u * 3.2) * 0.18;
    const enterScaleX = Math.max(0.05, spring * (1 + squashWave));
    const enterScaleY = Math.max(0.05, spring * (1 - squashWave));
    const enterTilt = Math.sin(u * Math.PI * 3.2) * (1 - u) * 0.19;
    ctx.translate(cx, cy + bounceHop);
    ctx.rotate(enterTilt);
    ctx.scale(enterScaleX, enterScaleY);
    ctx.translate(-cx, -cy);
    ctx.globalAlpha = Math.min(1, u / 0.16);
  }

  const inputEnergy = animated && !muted ? Math.min(1, telemetry.inputLevel) : 0;
  const outputEnergy = animated ? Math.min(1, telemetry.outputLevel) : 0;
  const bass = animated ? Math.min(1, telemetry.bass) : 0;
  const mid = animated ? Math.min(1, telemetry.mid) : 0;
  const treble = animated ? Math.min(1, telemetry.treble) : 0;
  const listeningGlow = animated && !muted ? Math.max(userSpeaking ? 0.56 : 0, inputEnergy) : 0;

  const dragVx = telemetry.dragVx ?? 0;
  const dragVy = telemetry.dragVy ?? 0;
  const dragSpeed = Math.hypot(dragVx, dragVy);
  const dragNorm = Math.min(1, dragSpeed / 950);
  const dragAngle = dragSpeed > 12 ? Math.atan2(dragVy, dragVx) : 0;
  const aeroTilt = Math.max(-0.22, Math.min(0.22, (dragVx / 900) * 0.2));
  const trailLagX = Math.max(-10, Math.min(10, -(dragVx / 900) * 8));
  const trailLagY = Math.max(-10, Math.min(10, -(dragVy / 900) * 8));

  // Evaluate active choreographed dance envelope (smooth sine ease in/out)
  let danceProgress = 0;
  let danceEnvelope = 0;
  let danceKind: LiveVoiceActiveDance["kind"] | null = null;
  if (animated && activeDance && activeDance.durationMs > 0) {
    const elapsed = Math.max(0, nowMs - activeDance.startedAt);
    if (elapsed < activeDance.durationMs) {
      danceProgress = elapsed / activeDance.durationMs;
      danceEnvelope = Math.sin(danceProgress * Math.PI);
      danceKind = activeDance.kind;
    }
  }

  // Choreographed motion modifiers per dance + mood kinematics
  let extraBounce = 0;
  let extraSwayX = 0;
  let extraLean = 0;
  let extraSpinBoost = 1;
  let extraPulse = 0;
  let extraSquish = 0;
  let beaconPulseStrength = 0;

  if (danceKind && danceEnvelope > 0.01) {
    const dtPhase = danceProgress * Math.PI * 2;
    switch (danceKind) {
      case "bounce": {
        const hop = Math.abs(Math.sin(dtPhase * 3.5));
        extraBounce = -hop * size * 0.14 * danceEnvelope;
        extraSquish = (0.5 - hop) * 0.22 * danceEnvelope;
        extraSwayX = Math.sin(dtPhase * 1.75) * size * 0.06 * danceEnvelope;
        break;
      }
      case "pulsate": {
        const beat = Math.pow(0.5 + 0.5 * Math.sin(dtPhase * 4), 2);
        extraPulse = beat * 0.095 * danceEnvelope;
        beaconPulseStrength = danceEnvelope;
        break;
      }
      case "spin": {
        extraSpinBoost = 1 + 2.8 * danceEnvelope;
        extraLean = dtPhase * 2 * danceEnvelope;
        extraPulse = 0.03 * danceEnvelope;
        break;
      }
      case "wiggle": {
        extraSwayX = Math.sin(dtPhase * 5.5) * size * 0.09 * danceEnvelope;
        extraLean = Math.sin(dtPhase * 5.5) * 0.26 * danceEnvelope;
        extraSquish = Math.cos(dtPhase * 5.5) * 0.12 * danceEnvelope;
        break;
      }
      case "orbit": {
        extraSwayX = Math.sin(dtPhase * 2) * size * 0.11 * danceEnvelope;
        extraBounce = Math.sin(dtPhase * 4) * size * 0.07 * danceEnvelope;
        extraLean = Math.cos(dtPhase * 2) * 0.18 * danceEnvelope;
        extraSpinBoost = 1 + 1.4 * danceEnvelope;
        break;
      }
      case "celebrate": {
        const hop = Math.abs(Math.sin(dtPhase * 4));
        extraBounce = -hop * size * 0.13 * danceEnvelope;
        extraSwayX = Math.sin(dtPhase * 2.5) * size * 0.08 * danceEnvelope;
        extraSquish = (0.5 - hop) * 0.18 * danceEnvelope;
        extraSpinBoost = 1 + 1.8 * danceEnvelope;
        beaconPulseStrength = 0.7 * danceEnvelope;
        break;
      }
    }
  }

  // Mood-driven organic bounce (parabolic tribble hops on excited/celebrating, gentle float on calm/thinking)
  const moodHopWave = animated ? Math.abs(Math.sin(t * visual.bounceFreq)) : 0;
  const moodBounceY = animated
    ? -(moodHopWave - 0.35) * size * (visual.bounceAmp + bass * 0.024)
    : 0;
  const moodLandingSquish = animated
    ? (0.45 - moodHopWave) * Math.min(0.16, visual.bounceAmp * 1.4)
    : 0;
  const moodSwayX = animated ? Math.sin(t * visual.swayFreq) * size * visual.swayX : 0;

  const breath = animated ? Math.sin(t * 1.7) * visual.pulseAmp : 0;
  const voiceLift =
    activity === "speaking"
      ? bass * 0.056 + outputEnergy * 0.032
      : listeningGlow > 0
        ? listeningGlow * 0.044
        : activity === "tool" || activity === "thinking"
          ? 0.018
          : 0;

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
      ? Math.min(
          0.115,
          visual.fluff + bass * 0.042 + mid * 0.026 + listeningGlow * 0.026 + dragNorm * 0.024,
        )
      : 0.018 + dragNorm * 0.028) * exprTurbulence;

  const squishBase = animated
    ? Math.sin(t * 1.55) * (0.032 + bass * 0.062 + mid * 0.028 + listeningGlow * 0.024)
    : 0;
  const totalSquish = Math.max(-0.22, Math.min(0.24, squishBase + moodLandingSquish + extraSquish));
  const stretchX = (1 + totalSquish) * exprStretchX;
  const stretchY = (1 / (1 + totalSquish)) * exprStretchY;
  const leanAngle =
    (animated ? Math.sin(t * 1.15) * (visual.leanAmp + mid * 0.07 + bass * 0.05) + extraLean : 0) +
    aeroTilt +
    exprTilt;

  const offsetX = Math.max(-size * 0.14, Math.min(size * 0.14, moodSwayX + extraSwayX));
  const offsetY = Math.max(-size * 0.16, Math.min(size * 0.12, moodBounceY + extraBounce));
  const centerX = cx + offsetX;
  const centerY = cy + offsetY;

  // 1. Wide luminous atmospheric bloom (strictly clamped to fade to 0 alpha well before canvas edge)
  const edgeClearance =
    maxSafeRadius -
    Math.max(Math.abs(offsetX + trailLagX * 0.6), Math.abs(offsetY + trailLagY * 0.6));
  const haloRadius = Math.max(
    baseRadius * 1.1,
    Math.min(
      edgeClearance,
      baseRadius * (animated ? 1.9 + voiceLift * 2.2 + extraPulse * 2.8 : 1.72),
    ),
  );
  const haloX = centerX + trailLagX * 0.55;
  const haloY = centerY + trailLagY * 0.55;
  const haloGrad = ctx.createRadialGradient(
    haloX,
    haloY,
    baseRadius * 0.24,
    haloX,
    haloY,
    haloRadius,
  );
  haloGrad.addColorStop(
    0,
    muted
      ? "rgba(148, 163, 184, 0.26)"
      : listeningGlow > 0.22
        ? `rgba(45, 212, 191, ${(0.36 + listeningGlow * 0.3).toFixed(2)})`
        : rgba(visual.halo, Math.min(0.72, visual.halo[3] + beaconPulseStrength * 0.2)),
  );
  haloGrad.addColorStop(0.5, muted ? "rgba(100, 116, 139, 0.09)" : rgba(visual.veil));
  haloGrad.addColorStop(0.84, "rgba(0, 0, 0, 0)");
  haloGrad.addColorStop(1, "rgba(0, 0, 0, 0)");
  ctx.fillStyle = haloGrad;
  ctx.beginPath();
  ctx.arc(haloX, haloY, haloRadius, 0, Math.PI * 2);
  ctx.fill();

  if (subagentCount > 0) {
    paintOrbitingSubagentOrbs(
      ctx,
      centerX,
      centerY,
      size,
      baseRadius,
      maxSafeRadius,
      t,
      subagentCount,
      "back",
    );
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

  // 2. Velvety downy cloud-corona (10 cached sprite stamps)
  if (!muted) {
    const puffCount = 10;
    const puffTuple: RgbaTuple = listeningGlow > 0.28 ? [94, 234, 212, 0.34] : visual.puff;
    const cachedPuff = sprites ? getCachedPuffSprite(sprites, puffTuple) : null;
    for (let i = 0; i < puffCount; i++) {
      const angle = (i / puffCount) * Math.PI * 2 + (animated ? t * 0.26 * extraSpinBoost : 0.2);
      const rEdge = samplePlushRadius(
        baseRadius,
        angle,
        t * exprTurbulence,
        wobble,
        0,
        exprLobes,
        exprLobeDepth,
        exprLobeSpin,
      );
      const breathe = 0.86 + 0.14 * Math.sin(t * 2.2 + i * 1.35);
      const wakeScale = 0.32 + (i % 3) * 0.12;
      const px = Math.cos(angle) * rEdge * 0.88 * exprPuffSpread * stretchX + trailLagX * wakeScale;
      const py = Math.sin(angle) * rEdge * 0.88 * exprPuffSpread * stretchY + trailLagY * wakeScale;
      const pr =
        baseRadius *
        (0.37 + (i % 2) * 0.06 + treble * 0.09 + bass * 0.05 + listeningGlow * 0.05) *
        breathe *
        (0.75 + exprPuffSpread * 0.25);
      if (cachedPuff) {
        ctx.drawImage(cachedPuff, px - pr, py - pr, pr * 2, pr * 2);
      } else {
        drawSoftGlowSpot(ctx, px, py, pr, rgba(puffTuple), rgba(puffTuple, 0.09));
      }
    }
  }

  // 3. Organic resonance ripples (for user speech listening OR attention-grabbing pulsate dance!)
  const rippleEnergy = Math.max(listeningGlow, beaconPulseStrength * 0.9);
  if (rippleEnergy > 0.14) {
    const isBeacon = beaconPulseStrength > listeningGlow;
    for (let wave = 0; wave < 3; wave++) {
      const cycle = (t * (isBeacon ? 0.95 : 0.68) + wave / 3) % 1;
      const expand = 1.1 + cycle * (0.32 + rippleEnergy * 0.2);
      const alpha = (1 - cycle) * (0.22 + rippleEnergy * 0.44);
      ctx.save();
      tracePlushSilhouette(
        ctx,
        0,
        0,
        baseRadius * expand,
        -t * 0.9 + wave,
        wobble * 0.82,
        stretchX,
        stretchY,
        wave * 1.5,
      );
      ctx.strokeStyle = isBeacon
        ? rgba(visual.rim, alpha)
        : `rgba(94, 234, 212, ${alpha.toFixed(3)})`;
      ctx.lineWidth = Math.max(1.2, size * ((isBeacon ? 0.026 : 0.02) * (1 - cycle * 0.45)));
      ctx.stroke();
      ctx.restore();
    }
  }

  // 4. Primary volumetric body + clipped fluid aurora petals
  ctx.save();
  tracePlushSilhouette(
    ctx,
    0,
    0,
    baseRadius,
    t * exprTurbulence,
    wobble,
    stretchX,
    stretchY,
    0,
    exprLobes,
    exprLobeDepth,
    exprLobeSpin,
  );

  const coreOrbitScale =
    activity === "thinking" || activity === "tool"
      ? Math.max(0.26, visual.coreOrbit)
      : visual.coreOrbit;
  const coreDriftX =
    animated && !muted
      ? Math.cos(t * 0.9 * extraSpinBoost) * baseRadius * coreOrbitScale
      : -baseRadius * 0.1;
  const coreDriftY =
    animated && !muted
      ? Math.sin(t * 1.35 * extraSpinBoost) * baseRadius * (coreOrbitScale * 0.85)
      : -baseRadius * 0.12;

  const baseGrad = ctx.createRadialGradient(
    coreDriftX * 0.5 - baseRadius * 0.12,
    coreDriftY * 0.5 - baseRadius * 0.14,
    baseRadius * 0.04,
    0,
    0,
    baseRadius * 1.1,
  );
  if (muted) {
    baseGrad.addColorStop(0, "#e2e8f0");
    baseGrad.addColorStop(0.58, "#64748b");
    baseGrad.addColorStop(1, "#334155");
  } else {
    baseGrad.addColorStop(0, rgba(visual.rim));
    baseGrad.addColorStop(0.45, rgba(visual.body));
    baseGrad.addColorStop(1, rgba(visual.deep));
  }
  ctx.fillStyle = baseGrad;
  ctx.fill();

  ctx.clip();

  // 4 counter-rotating elliptical aurora petals
  ctx.globalCompositeOperation = "screen";
  const spinT = t * extraSpinBoost;
  const mutedPetal: RgbaTuple = [203, 213, 225, 0.34];
  const listenPetal: RgbaTuple = [94, 234, 212, 0.9];

  const petalConfigs: ReadonlyArray<{
    readonly orbit: number;
    readonly speed: number;
    readonly rotSpeed: number;
    readonly phase: number;
    readonly rx: number;
    readonly ry: number;
    readonly tuple: RgbaTuple;
  }> = [
    {
      orbit: 0.26,
      speed: 0.76,
      rotSpeed: 0.48,
      phase: 0.2,
      rx: 0.88 + bass * 0.22,
      ry: 0.44 + mid * 0.14,
      tuple: muted ? mutedPetal : listeningGlow > 0.32 ? listenPetal : visual.petalA,
    },
    {
      orbit: 0.3,
      speed: -0.9,
      rotSpeed: -0.62,
      phase: 1.8,
      rx: 0.84 + mid * 0.2,
      ry: 0.4 + treble * 0.16,
      tuple: muted ? [226, 232, 240, 0.28] : visual.petalB,
    },
    {
      orbit: 0.24,
      speed: 1.08,
      rotSpeed: 0.72,
      phase: 3.6,
      rx: 0.78 + treble * 0.2,
      ry: 0.46 + bass * 0.14,
      tuple: muted ? [148, 163, 184, 0.24] : visual.petalC,
    },
    {
      orbit: 0.2,
      speed: -1.24,
      rotSpeed: -0.82,
      phase: 5.1,
      rx: 0.7 + outputEnergy * 0.22 + listeningGlow * 0.16,
      ry: 0.36 + treble * 0.16,
      tuple: muted ? [241, 245, 249, 0.22] : visual.petalD,
    },
  ];

  for (const p of petalConfigs) {
    const a = spinT * p.speed + p.phase;
    const px = Math.cos(a) * baseRadius * p.orbit;
    const py = Math.sin(a * 1.18) * baseRadius * p.orbit;
    drawPlasmaPetal(
      ctx,
      px,
      py,
      baseRadius * p.rx,
      baseRadius * p.ry,
      spinT * p.rotSpeed + p.phase,
      p.tuple,
    );
  }

  // Vivid breathing inner heart flare
  const heartX = coreDriftX * 0.85;
  const heartY = coreDriftY * 0.85;
  const heartR =
    baseRadius *
    (0.46 + bass * 0.18 + outputEnergy * 0.1 + listeningGlow * 0.14 + extraPulse * 1.8) *
    exprCoreScale;
  drawSoftGlowSpot(
    ctx,
    heartX,
    heartY,
    heartR,
    muted ? "rgba(241, 245, 249, 0.56)" : rgba(visual.coreHot),
    muted ? "rgba(203, 213, 225, 0.16)" : rgba(visual.petalA, 0.32),
  );

  // Feathered backlit rim bloom scaled to match elastic squash-and-stretch
  ctx.save();
  ctx.globalCompositeOperation = "source-over";
  ctx.scale(stretchX, stretchY);
  const innerBloom = ctx.createRadialGradient(0, 0, baseRadius * 0.7, 0, 0, baseRadius * 1.06);
  innerBloom.addColorStop(0, "rgba(255, 255, 255, 0)");
  innerBloom.addColorStop(0.72, muted ? "rgba(226, 232, 240, 0.14)" : rgba(visual.petalA, 0.24));
  innerBloom.addColorStop(1, "rgba(255, 255, 255, 0.3)");
  ctx.fillStyle = innerBloom;
  ctx.fillRect(-baseRadius * 1.4, -baseRadius * 1.4, baseRadius * 2.8, baseRadius * 2.8);
  ctx.restore();

  // Curved pearlescent sheen (cached sprite)
  ctx.save();
  ctx.translate(-baseRadius * 0.25, -baseRadius * 0.28);
  ctx.rotate(-0.62);
  ctx.scale(1.28, 0.58);
  const sheenR = baseRadius * 0.35;
  if (sprites) {
    ctx.drawImage(sprites.sheen, -sheenR, -sheenR, sheenR * 2, sheenR * 2);
  } else {
    const sheenGrad = ctx.createRadialGradient(0, 0, 0, 0, 0, sheenR);
    sheenGrad.addColorStop(0, "rgba(255, 255, 255, 0.55)");
    sheenGrad.addColorStop(0.55, "rgba(255, 255, 255, 0.12)");
    sheenGrad.addColorStop(1, "rgba(255, 255, 255, 0)");
    ctx.fillStyle = sheenGrad;
    ctx.beginPath();
    ctx.arc(0, 0, sheenR, 0, Math.PI * 2);
    ctx.fill();
  }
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
        rIdx % 2 === 0 ? visual.rim : visual.petalB,
        Math.min(0.85, exprRingOpacity * (0.72 - rIdx * 0.14)),
      );
      ctx.lineWidth = Math.max(1.1, size * (0.018 - rIdx * 0.003));
      ctx.stroke();
      ctx.restore();
    }
    ctx.restore();
  }

  ctx.restore();

  // 5. Sweeping bioluminescent firefly sparks driven by mood sparkCount + active dance + expression
  const showSparks =
    animated &&
    !muted &&
    (danceKind !== null ||
      exprSparkRate > 1.08 ||
      activity === "speaking" ||
      activity === "tool" ||
      activity === "thinking" ||
      visual.sparkCount >= 4.5);
  if (showSparks) {
    const targetCount = Math.min(
      SPARK_SEEDS.length,
      Math.max(
        danceKind === "celebrate" || danceKind === "spin" ? 6 : 3,
        Math.round(visual.sparkCount * exprSparkRate),
      ),
    );
    for (let i = 0; i < targetCount; i++) {
      const seed = SPARK_SEEDS[i]!;
      const orbitAngle = t * seed.speed * extraSpinBoost + seed.offset;
      const breathe = 0.45 + 0.55 * Math.sin(t * 2.5 + i * 2.1);
      const orbitDist = Math.min(
        edgeClearance * 0.92,
        baseRadius *
          (seed.dist + Math.sin(t * 1.7 + i) * 0.09 + treble * 0.14 + danceEnvelope * 0.12),
      );
      const wx = centerX + Math.cos(orbitAngle) * orbitDist;
      const wy = centerY + Math.sin(orbitAngle) * orbitDist;
      const wr = size * (0.032 + breathe * 0.018 + treble * 0.016) * seed.scale;

      if (sprites) {
        ctx.drawImage(sprites.spark, wx - wr, wy - wr, wr * 2, wr * 2);
      } else {
        const tint = i % 2 === 0 ? visual.petalA : visual.petalB;
        drawSoftGlowSpot(
          ctx,
          wx,
          wy,
          wr,
          rgba(tint, 0.8 + breathe * 0.18),
          rgba(tint, 0.14 + breathe * 0.14),
        );
      }
    }
  }

  // 6. Celestial waking-up / tuning-in loading state while the realtime socket & session connect
  if (connecting) {
    ctx.save();
    ctx.translate(centerX, centerY);
    ctx.globalCompositeOperation = "lighter";

    // Two counter-rotating luminous astrolabe tuning arcs with comet-head tips
    const outerR = Math.min(maxSafeRadius - 5, baseRadius * 1.56);
    const innerR = Math.min(maxSafeRadius - 8, baseRadius * 1.3);
    const outerAngle = t * 2.15;
    const innerAngle = -t * 1.68 + 1.1;

    ctx.lineCap = "round";
    ctx.beginPath();
    ctx.arc(0, 0, outerR, outerAngle, outerAngle + Math.PI * 0.78);
    ctx.strokeStyle = "rgba(125, 211, 252, 0.72)";
    ctx.lineWidth = Math.max(1.8, size * 0.026);
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(0, 0, innerR, innerAngle, innerAngle + Math.PI * 0.62);
    ctx.strokeStyle = "rgba(196, 181, 253, 0.64)";
    ctx.lineWidth = Math.max(1.5, size * 0.021);
    ctx.stroke();

    // Glowing comet heads at the leading tips of both tuning arcs
    const tip1X = Math.cos(outerAngle + Math.PI * 0.78) * outerR;
    const tip1Y = Math.sin(outerAngle + Math.PI * 0.78) * outerR;
    const tip2X = Math.cos(innerAngle + Math.PI * 0.62) * innerR;
    const tip2Y = Math.sin(innerAngle + Math.PI * 0.62) * innerR;
    const tipR = Math.max(4, size * 0.075);
    if (sprites) {
      ctx.drawImage(sprites.spark, tip1X - tipR, tip1Y - tipR, tipR * 2, tipR * 2);
      ctx.drawImage(
        sprites.spark,
        tip2X - tipR * 0.85,
        tip2Y - tipR * 0.85,
        tipR * 1.7,
        tipR * 1.7,
      );
    }

    // 8 inward-spiraling starlight motes coalescing into Orb's core as it wakes up
    for (let i = 0; i < 8; i++) {
      const cycle = (t * 0.62 + i / 8) % 1;
      const dist = baseRadius * (1.92 - cycle * 1.56);
      const angle = i * ((Math.PI * 2) / 8) + cycle * 2.4 + t * 0.55;
      const mx = Math.cos(angle) * dist;
      const my = Math.sin(angle) * dist;
      const mr = Math.max(2.2, size * (0.048 * (1 - cycle * 0.45)));
      ctx.globalAlpha = Math.sin(cycle * Math.PI) * 0.85;
      if (sprites) {
        ctx.drawImage(sprites.spark, mx - mr, my - mr, mr * 2, mr * 2);
      }
    }
    ctx.restore();
  }

  // 6b. Visual thinking / working orbital constellation of 3 glowing thought-pearls
  if (!connecting && !muted && animated && (activity === "thinking" || activity === "tool")) {
    const isTool = activity === "tool";
    ctx.save();
    ctx.translate(centerX, centerY);
    ctx.globalCompositeOperation = "lighter";

    const orbitRx = Math.min(maxSafeRadius - 5, baseRadius * 1.44);
    const orbitRy = orbitRx * 0.44;
    const tilt = isTool ? -0.38 + Math.sin(t * 0.9) * 0.08 : -0.26;
    ctx.rotate(tilt);

    // Subtle luminous orbital track
    ctx.beginPath();
    ctx.ellipse(0, 0, orbitRx, orbitRy, 0, 0, Math.PI * 2);
    ctx.strokeStyle = isTool ? "rgba(250, 204, 21, 0.24)" : "rgba(167, 139, 250, 0.28)";
    ctx.lineWidth = Math.max(1, size * 0.014);
    ctx.stroke();

    // 3 orbiting thought-pearls with trailing light-arcs
    const speed = isTool ? 3.2 : 2.15;
    for (let i = 0; i < 3; i++) {
      const a = t * speed + (i * Math.PI * 2) / 3;
      const tailStart = a - 0.55;
      ctx.beginPath();
      ctx.ellipse(0, 0, orbitRx, orbitRy, 0, tailStart, a);
      ctx.strokeStyle = isTool
        ? i === 0
          ? "rgba(253, 224, 71, 0.72)"
          : "rgba(56, 189, 248, 0.62)"
        : i === 0
          ? "rgba(196, 181, 253, 0.72)"
          : "rgba(125, 211, 252, 0.64)";
      ctx.lineWidth = Math.max(1.4, size * 0.02);
      ctx.lineCap = "round";
      ctx.stroke();

      const px = Math.cos(a) * orbitRx;
      const py = Math.sin(a) * orbitRy;
      const depthScale = 0.78 + 0.32 * ((Math.sin(a) + 1) * 0.5);
      const pulse = 0.8 + 0.2 * Math.sin(t * 4.5 + i * 2.1);
      const pr = Math.max(3.6, size * 0.056 * depthScale * pulse);
      if (sprites) {
        ctx.globalAlpha = 0.7 + 0.3 * depthScale;
        ctx.drawImage(sprites.spark, px - pr, py - pr, pr * 2, pr * 2);
      } else {
        ctx.beginPath();
        ctx.arc(px, py, pr * 0.45, 0, Math.PI * 2);
        ctx.fillStyle = "rgba(255, 255, 255, 0.92)";
        ctx.fill();
      }
    }
    ctx.restore();
  }

  // 6c. Orbiting miniature subagent orbs (front half passing in front of Orb)
  if (subagentCount > 0) {
    paintOrbitingSubagentOrbs(
      ctx,
      centerX,
      centerY,
      size,
      baseRadius,
      maxSafeRadius,
      t,
      subagentCount,
      "front",
    );
  }

  // 7. Crisp "Awake!" iridescent starlight ring bloom the moment Orb finishes connecting
  if (!connecting && wakeProgress < 1) {
    const wu = Math.max(0, Math.min(1, wakeProgress));
    const wakeR = Math.min(
      maxSafeRadius - 4,
      baseRadius * (1.05 + (1 - Math.pow(1 - wu, 3)) * 0.92),
    );
    ctx.save();
    ctx.globalCompositeOperation = "lighter";
    ctx.globalAlpha = (1 - wu) * Math.sin(Math.min(1, wu * 2.2) * Math.PI * 0.5) * 0.78;
    if (sprites) {
      ctx.drawImage(sprites.enterRing, centerX - wakeR, centerY - wakeR, wakeR * 2, wakeR * 2);
    } else {
      ctx.beginPath();
      ctx.arc(centerX, centerY, wakeR, 0, Math.PI * 2);
      ctx.strokeStyle = "rgba(125, 211, 252, 0.75)";
      ctx.lineWidth = Math.max(1.5, size * 0.025 * (1 - wu * 0.5));
      ctx.stroke();
    }
    ctx.restore();
  }
  ctx.restore();
}
