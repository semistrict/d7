/* oxlint-disable t3code/no-untranslated-copy -- inline Blob Web Worker source and script evaluation diagnostics are model-facing, not user-facing UI */
import type {
  DesktopLiveVoiceOrbExpressionFrame,
  DesktopLiveVoiceOrbExpressionPoint,
  DesktopLiveVoiceOrbExpressionTrack,
} from "@t3tools/contracts/ipc";

export type OrbExpressionFrame = DesktopLiveVoiceOrbExpressionFrame;
export type OrbExpressionPoint = DesktopLiveVoiceOrbExpressionPoint;
export type OrbExpressionTrack = DesktopLiveVoiceOrbExpressionTrack;

export const BASELINE_ORB_EXPRESSION: OrbExpressionFrame = {
  hueShift: 0,
  accentHueShift: 0,
  saturation: 1,
  glow: 1,
  scale: 1,
  stretchX: 1,
  stretchY: 1,
  tilt: 0,
  lobes: 0,
  lobeDepth: 0,
  lobeSpin: 0,
  puffSpread: 1,
  turbulence: 1,
  coreScale: 1,
  ringCount: 0,
  ringOpacity: 0,
  ringTilt: 0,
  sparkRate: 1,
};

const MAX_SCRIPT_CHARS = 4_000;
const WORKER_TIMEOUT_MS = 260;
const MIN_DURATION_S = 0.8;
const MAX_DURATION_S = 12;
const DEFAULT_DURATION_S = 3.6;
const SAMPLES_PER_SECOND = 30;
const MARGIN_PX = 54;

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

function finiteOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  if (edge1 <= edge0) return x >= edge1 ? 1 : 0;
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

export interface OrbExpressionEvalInput {
  readonly script: string;
  readonly durationSeconds?: number;
  readonly width: number;
  readonly height: number;
  readonly start: { readonly x: number; readonly y: number };
  readonly target?: { readonly x: number; readonly y: number } | null;
  readonly endGoal?: { readonly x: number; readonly y: number } | null;
  readonly returnToStart?: boolean;
  readonly space?: "viewport" | "screen";
}

interface RawScriptSample {
  readonly x?: unknown;
  readonly y?: unknown;
  readonly dx?: unknown;
  readonly dy?: unknown;
  readonly hueShift?: unknown;
  readonly accentHueShift?: unknown;
  readonly saturation?: unknown;
  readonly brightness?: unknown;
  readonly glow?: unknown;
  readonly scale?: unknown;
  readonly stretchX?: unknown;
  readonly stretchY?: unknown;
  readonly tilt?: unknown;
  readonly lobes?: unknown;
  readonly lobeDepth?: unknown;
  readonly lobeSpin?: unknown;
  readonly puffSpread?: unknown;
  readonly turbulence?: unknown;
  readonly coreScale?: unknown;
  readonly rings?: unknown;
  readonly ringCount?: unknown;
  readonly ringTilt?: unknown;
  readonly sparkRate?: unknown;
}

function buildSandboxedWorkerCode(scriptBody: string): string {
  return `"use strict";
const __post = self.postMessage.bind(self);
const __close = self.close.bind(self);
const __stepFn = (function(
  fetch, XMLHttpRequest, WebSocket, EventSource, importScripts,
  Worker, SharedWorker, BroadcastChannel, caches, indexedDB,
  navigator, location, performance, setTimeout, setInterval,
  postMessage, close, self, globalThis
) {
  return function(ctx) {
    const { u, t, dt, width, height, start, target, end, center, state } = ctx;
    ${scriptBody}
  };
})();

self.onmessage = function(event) {
  try {
    const cfg = event.data;
    const count = Math.max(8, Math.min(400, cfg.sampleCount | 0));
    const duration = cfg.durationSeconds;
    const dt = duration / Math.max(1, count - 1);
    const state = {};
    const out = new Array(count);
    for (let i = 0; i < count; i++) {
      const u = count <= 1 ? 1 : i / (count - 1);
      const t = u * duration;
      const res = __stepFn({
        u,
        t,
        dt,
        width: cfg.width,
        height: cfg.height,
        start: { x: cfg.start.x, y: cfg.start.y },
        target: cfg.target ? { x: cfg.target.x, y: cfg.target.y } : null,
        end: cfg.end ? { x: cfg.end.x, y: cfg.end.y } : null,
        center: { x: cfg.width * 0.5, y: cfg.height * 0.5 },
        state,
      });
      if (res && typeof res === "object") {
        out[i] = {
          x: res.x,
          y: res.y,
          dx: res.dx,
          dy: res.dy,
          hueShift: res.hueShift,
          accentHueShift: res.accentHueShift,
          saturation: res.saturation,
          brightness: res.brightness,
          glow: res.glow,
          scale: res.scale,
          stretchX: res.stretchX,
          stretchY: res.stretchY,
          tilt: res.tilt,
          lobes: res.lobes,
          lobeDepth: res.lobeDepth,
          lobeSpin: res.lobeSpin,
          puffSpread: res.puffSpread,
          turbulence: res.turbulence,
          coreScale: res.coreScale,
          rings: res.rings,
          ringCount: res.ringCount,
          ringTilt: res.ringTilt,
          sparkRate: res.sparkRate,
        };
      } else {
        out[i] = {};
      }
    }
    __post({ ok: true, samples: out });
  } catch (err) {
    __post({ ok: false, error: err && err.message ? String(err.message) : "Script error" });
  } finally {
    __close();
  }
};`;
}

function buildSandboxedIframeSrcDoc(
  scriptBody: string,
  nonce: string,
  config: {
    readonly sampleCount: number;
    readonly durationSeconds: number;
    readonly width: number;
    readonly height: number;
    readonly start: { readonly x: number; readonly y: number };
    readonly target: { readonly x: number; readonly y: number } | null;
    readonly end: { readonly x: number; readonly y: number } | null;
  },
): string {
  // Runs a dedicated Blob Worker INSIDE an opaque-origin `<iframe sandbox="allow-scripts">`
  // (no `allow-same-origin`) with CSP `connect-src 'none'`: the Worker inherits the opaque
  // "null" origin and zero network authority while running off the parent UI thread so
  // non-terminating loops remain immediately preemptible via `worker.terminate()`.
  const safeNonceJson = JSON.stringify(nonce);
  const safeConfigJson = JSON.stringify(config).replace(/</g, "\\u003c");
  const safeWorkerCodeJson = JSON.stringify(buildSandboxedWorkerCode(scriptBody)).replace(
    /</g,
    "\\u003c",
  );
  // oxlint-disable-next-line t3code/no-untranslated-copy -- Sandboxed opaque-origin iframe harness HTML, not user-facing copy
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' blob:; worker-src blob:; connect-src 'none'; img-src 'none'; media-src 'none'; style-src 'none'; font-src 'none'; object-src 'none'; frame-src 'none'; form-action 'none';" />
</head>
<body>
<script>
"use strict";
(function() {
  const __nonce = ${safeNonceJson};
  const __cfg = ${safeConfigJson};
  const __workerSrc = ${safeWorkerCodeJson};
  let __settled = false;
  let __worker = null;
  let __blobUrl = null;
  let __timer = null;
  const __cleanup = function() {
    if (__timer !== null) {
      clearTimeout(__timer);
      __timer = null;
    }
    if (__worker) {
      try { __worker.terminate(); } catch (_) {}
      __worker = null;
    }
    if (__blobUrl) {
      try { URL.revokeObjectURL(__blobUrl); } catch (_) {}
      __blobUrl = null;
    }
  };
  const __reply = function(payload) {
    if (__settled) return;
    __settled = true;
    __cleanup();
    try {
      window.parent.postMessage(Object.assign({ __t3OrbExprNonce: __nonce }, payload), "*");
    } catch (_) {}
  };
  try {
    const blob = new Blob([__workerSrc], { type: "application/javascript" });
    __blobUrl = URL.createObjectURL(blob);
    __worker = new Worker(__blobUrl);
    __timer = setTimeout(function() {
      __reply({ ok: false, error: "Orb expression script timed out (exceeded 260ms)." });
    }, 220);
    __worker.onmessage = function(ev) {
      __reply(ev.data && typeof ev.data === "object" ? ev.data : { ok: false, error: "Invalid worker reply" });
    };
    __worker.onerror = function(ev) {
      __reply({ ok: false, error: (ev && ev.message) ? String(ev.message) : "Script error" });
    };
    __worker.postMessage(__cfg);
  } catch (err) {
    __reply({ ok: false, error: err && err.message ? String(err.message) : "Sandbox worker error" });
  }
})();
</script>
</body>
</html>`;
}

async function runInIsolatedSandbox(
  scriptBody: string,
  config: {
    readonly sampleCount: number;
    readonly durationSeconds: number;
    readonly width: number;
    readonly height: number;
    readonly start: { readonly x: number; readonly y: number };
    readonly target: { readonly x: number; readonly y: number } | null;
    readonly end: { readonly x: number; readonly y: number } | null;
  },
): Promise<ReadonlyArray<RawScriptSample>> {
  if (typeof window === "undefined" || typeof document === "undefined" || !document.body) {
    throw new Error("Opaque-origin sandbox is unavailable in this environment.");
  }

  const nonce =
    typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function"
      ? Array.from(crypto.getRandomValues(new Uint32Array(4)), (n) =>
          n.toString(16).padStart(8, "0"),
        ).join("-")
      : `${Date.now()}-${Math.random().toString(36).slice(2)}`;

  return await new Promise<ReadonlyArray<RawScriptSample>>((resolve, reject) => {
    let settled = false;
    const iframe = document.createElement("iframe");
    iframe.setAttribute("sandbox", "allow-scripts");
    iframe.setAttribute("aria-hidden", "true");
    iframe.tabIndex = -1;
    iframe.style.position = "fixed";
    iframe.style.width = "0";
    iframe.style.height = "0";
    iframe.style.border = "0";
    iframe.style.opacity = "0";
    iframe.style.pointerEvents = "none";

    const cleanup = () => {
      window.clearTimeout(timer);
      window.removeEventListener("message", onMessage);
      try {
        iframe.remove();
      } catch {
        // Ignore removal errors.
      }
    };

    const onMessage = (event: MessageEvent) => {
      if (settled) return;
      if (event.source !== iframe.contentWindow || event.origin !== "null") return;
      const data = event.data as {
        __t3OrbExprNonce?: unknown;
        ok?: unknown;
        samples?: unknown;
        error?: unknown;
      } | null;
      if (!data || data.__t3OrbExprNonce !== nonce) return;
      settled = true;
      cleanup();
      if (data.ok === true && Array.isArray(data.samples)) {
        resolve(data.samples as RawScriptSample[]);
      } else {
        reject(
          new Error(
            typeof data.error === "string" && data.error.length > 0
              ? data.error
              : "Orb expression script failed.",
          ),
        );
      }
    };

    const timer = window.setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error("Orb expression script timed out (exceeded 260ms)."));
    }, WORKER_TIMEOUT_MS);

    window.addEventListener("message", onMessage);
    iframe.srcdoc = buildSandboxedIframeSrcDoc(scriptBody, nonce, config);
    document.body.appendChild(iframe);
  });
}

function normalizeScriptBody(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Expression script cannot be empty.");
  }
  if (trimmed.length > MAX_SCRIPT_CHARS) {
    throw new Error(`Expression script must be at most ${MAX_SCRIPT_CHARS} characters.`);
  }
  if (/<\/script/i.test(trimmed) || trimmed.includes("<!--")) {
    throw new Error("Expression script contains disallowed HTML delimiter sequence.");
  }
  // Allow either an explicit `return { ... }` body or a concise object/expression body like `({ x: ..., hueShift: ... })`.
  if (/\breturn\b/.test(trimmed)) {
    return trimmed;
  }
  return `return (${trimmed});`;
}

function smoothSeries(values: ReadonlyArray<number>, passes = 2): Array<number> {
  let cur = [...values];
  const n = cur.length;
  if (n < 3) return cur;
  for (let pass = 0; pass < passes; pass++) {
    const next = [...cur];
    for (let i = 1; i < n - 1; i++) {
      next[i] = cur[i - 1]! * 0.22 + cur[i]! * 0.56 + cur[i + 1]! * 0.22;
    }
    cur = next;
  }
  return cur;
}

/**
 * Pure post-processor that clamps every channel within aesthetic reason, smooths discontinuities,
 * adds subtle organic motion so Orb is always animated, and smoothly returns ALL color & structure
 * channels back to baseline while honoring any end position goal.
 */
export function bakeOrbExpressionTrack(
  rawSamples: ReadonlyArray<RawScriptSample>,
  input: Omit<OrbExpressionEvalInput, "script">,
): OrbExpressionTrack {
  const durationSeconds = clamp(
    input.durationSeconds ?? DEFAULT_DURATION_S,
    MIN_DURATION_S,
    MAX_DURATION_S,
  );
  const count = Math.max(8, rawSamples.length);
  const width = Math.max(240, input.width);
  const height = Math.max(200, input.height);
  const minX = MARGIN_PX;
  const maxX = Math.max(minX, width - MARGIN_PX);
  const minY = MARGIN_PX;
  const maxY = Math.max(minY, height - MARGIN_PX);
  const startX = clamp(input.start.x, minX, maxX);
  const startY = clamp(input.start.y, minY, maxY);

  // Detect whether script outputs normalized [0..1] coordinates when x & y stay small.
  let hasAbsCoords = false;
  let allNormalized = true;
  for (const sample of rawSamples) {
    const sx = typeof sample.x === "number" && Number.isFinite(sample.x) ? sample.x : null;
    const sy = typeof sample.y === "number" && Number.isFinite(sample.y) ? sample.y : null;
    if (sx !== null || sy !== null) {
      hasAbsCoords = true;
      if (
        (sx !== null && (sx < -0.15 || sx > 1.15)) ||
        (sy !== null && (sy < -0.15 || sy > 1.15))
      ) {
        allNormalized = false;
      }
    }
  }
  const treatAsNormalized = hasAbsCoords && allNormalized;

  const rawX: Array<number> = [];
  const rawY: Array<number> = [];
  const rawHue: Array<number> = [];
  const rawAccentHue: Array<number> = [];
  const rawSat: Array<number> = [];
  const rawGlow: Array<number> = [];
  const rawScale: Array<number> = [];
  const rawStretchX: Array<number> = [];
  const rawStretchY: Array<number> = [];
  const rawTilt: Array<number> = [];
  const rawLobes: Array<number> = [];
  const rawLobeDepth: Array<number> = [];
  const rawLobeSpin: Array<number> = [];
  const rawPuffSpread: Array<number> = [];
  const rawTurbulence: Array<number> = [];
  const rawCoreScale: Array<number> = [];
  const rawRingCount: Array<number> = [];
  const rawRingTilt: Array<number> = [];
  const rawSparkRate: Array<number> = [];

  for (let i = 0; i < count; i++) {
    const s = rawSamples[i] ?? {};
    const u = count <= 1 ? 1 : i / (count - 1);
    const t = u * durationSeconds;

    let px = startX;
    let py = startY;
    const sx = typeof s.x === "number" && Number.isFinite(s.x) ? s.x : null;
    const sy = typeof s.y === "number" && Number.isFinite(s.y) ? s.y : null;
    const dx = typeof s.dx === "number" && Number.isFinite(s.dx) ? s.dx : null;
    const dy = typeof s.dy === "number" && Number.isFinite(s.dy) ? s.dy : null;

    if (sx !== null) {
      px = treatAsNormalized ? sx * width : sx;
    } else if (dx !== null) {
      const originX = input.target ? input.target.x : startX;
      px = originX + dx;
    }

    if (sy !== null) {
      py = treatAsNormalized ? sy * height : sy;
    } else if (dy !== null) {
      const originY = input.target ? input.target.y : startY;
      py = originY + dy;
    }

    rawX.push(clamp(px, minX, maxX));
    rawY.push(clamp(py, minY, maxY));

    rawHue.push(clamp(finiteOr(s.hueShift, 0), -720, 720));
    rawAccentHue.push(clamp(finiteOr(s.accentHueShift, 0), -360, 360));
    rawSat.push(clamp(finiteOr(s.saturation, 1), 0.55, 1.45));
    const glowVal =
      typeof s.glow === "number" && Number.isFinite(s.glow) ? s.glow : finiteOr(s.brightness, 1);
    rawGlow.push(clamp(glowVal, 0.75, 1.45));

    rawScale.push(clamp(finiteOr(s.scale, 1), 0.74, 1.38));
    rawStretchX.push(clamp(finiteOr(s.stretchX, 1), 0.76, 1.34));
    rawStretchY.push(clamp(finiteOr(s.stretchY, 1), 0.76, 1.34));
    rawTilt.push(clamp(finiteOr(s.tilt, 0), -Math.PI * 6, Math.PI * 6));

    const lobesVal = clamp(finiteOr(s.lobes, 0), 0, 8);
    rawLobes.push(lobesVal);
    const defaultLobeDepth = lobesVal >= 2 ? 0.14 : 0;
    rawLobeDepth.push(clamp(finiteOr(s.lobeDepth, defaultLobeDepth), 0, 0.24));
    rawLobeSpin.push(clamp(finiteOr(s.lobeSpin, t * 1.4), -Math.PI * 10, Math.PI * 10));

    rawPuffSpread.push(clamp(finiteOr(s.puffSpread, 1), 0.72, 1.38));
    rawTurbulence.push(clamp(finiteOr(s.turbulence, 1), 0.35, 2.2));
    rawCoreScale.push(clamp(finiteOr(s.coreScale, 1), 0.62, 1.48));

    const ringVal =
      typeof s.ringCount === "number" && Number.isFinite(s.ringCount)
        ? s.ringCount
        : finiteOr(s.rings, 0);
    rawRingCount.push(clamp(Math.round(ringVal), 0, 3));
    rawRingTilt.push(
      clamp(finiteOr(s.ringTilt, 0.35 * Math.sin(t * 1.6)), -Math.PI * 4, Math.PI * 4),
    );
    rawSparkRate.push(clamp(finiteOr(s.sparkRate, 1), 0.25, 2.2));
  }

  // Smooth every channel so discontinuities or harsh math steps become silky fluid motion.
  const smX = smoothSeries(rawX, 2);
  const smY = smoothSeries(rawY, 2);
  const smHue = smoothSeries(rawHue, 2);
  const smAccentHue = smoothSeries(rawAccentHue, 2);
  const smSat = smoothSeries(rawSat, 2);
  const smGlow = smoothSeries(rawGlow, 2);
  const smScale = smoothSeries(rawScale, 2);
  const smStretchX = smoothSeries(rawStretchX, 2);
  const smStretchY = smoothSeries(rawStretchY, 2);
  const smTilt = smoothSeries(rawTilt, 2);
  const smLobeDepth = smoothSeries(rawLobeDepth, 2);
  const smLobeSpin = smoothSeries(rawLobeSpin, 1);
  const smPuffSpread = smoothSeries(rawPuffSpread, 2);
  const smTurbulence = smoothSeries(rawTurbulence, 2);
  const smCoreScale = smoothSeries(rawCoreScale, 2);
  const smRingTilt = smoothSeries(rawRingTilt, 1);
  const smSparkRate = smoothSeries(rawSparkRate, 2);

  const explicitEnd = input.endGoal
    ? {
        x: clamp(input.endGoal.x, minX, maxX),
        y: clamp(input.endGoal.y, minY, maxY),
      }
    : input.returnToStart
      ? { x: startX, y: startY }
      : null;

  const frames: Array<OrbExpressionPoint> = [];
  for (let i = 0; i < count; i++) {
    const u = count <= 1 ? 1 : i / (count - 1);
    const t = u * durationSeconds;

    // Smooth entry blend from Orb's real start position (never teleports!).
    const enterBlend = smoothstep(0, 0.14, u);
    let x = lerp(startX, smX[i]!, enterBlend);
    let y = lerp(startY, smY[i]!, enterBlend);

    // Smooth convergence onto explicit end position goal (or return-to-start).
    if (explicitEnd) {
      const exitPosBlend = smoothstep(0.76, 1, u);
      x = lerp(x, explicitEnd.x, exitPosBlend);
      y = lerp(y, explicitEnd.y, exitPosBlend);
    }

    // Color & structure ALWAYS ease smoothly in and ALWAYS return smoothly to baseline at u = 1.
    const styleEnv = smoothstep(0, 0.14, u) * (1 - smoothstep(0.78, 1, u));
    const livingBreath = Math.sin(t * 2.5) * 0.035 * styleEnv;
    const rings = rawRingCount[i]!;

    frames.push({
      u,
      x: Math.round(clamp(x, minX, maxX) * 10) / 10,
      y: Math.round(clamp(y, minY, maxY) * 10) / 10,
      expr: {
        hueShift: smHue[i]! * styleEnv,
        accentHueShift: smAccentHue[i]! * styleEnv,
        saturation: clamp(lerp(1, smSat[i]!, styleEnv), 0.55, 1.45),
        glow: clamp(lerp(1, smGlow[i]!, styleEnv) + livingBreath * 0.6, 0.72, 1.5),
        scale: clamp(lerp(1, smScale[i]!, styleEnv) + livingBreath, 0.72, 1.42),
        stretchX: clamp(lerp(1, smStretchX[i]!, styleEnv), 0.74, 1.36),
        stretchY: clamp(lerp(1, smStretchY[i]!, styleEnv), 0.74, 1.36),
        tilt: smTilt[i]! * styleEnv,
        lobes: rawLobes[i]!,
        lobeDepth: clamp(smLobeDepth[i]! * styleEnv, 0, 0.24),
        lobeSpin: smLobeSpin[i]! + t * 0.35,
        puffSpread: clamp(lerp(1, smPuffSpread[i]!, styleEnv), 0.7, 1.4),
        turbulence: clamp(lerp(1, smTurbulence[i]!, styleEnv), 0.35, 2.2),
        coreScale: clamp(lerp(1, smCoreScale[i]!, styleEnv), 0.6, 1.5),
        ringCount: rings,
        ringOpacity: clamp(rings > 0 ? styleEnv : 0, 0, 0.95),
        ringTilt: smRingTilt[i]!,
        sparkRate: clamp(lerp(1, smSparkRate[i]!, styleEnv), 0.25, 2.2),
      },
    });
  }

  // Guarantee exact baseline frame at u = 1 so there is zero residual drift.
  const last = frames[frames.length - 1];
  if (last) {
    frames[frames.length - 1] = {
      u: 1,
      x: explicitEnd ? explicitEnd.x : last.x,
      y: explicitEnd ? explicitEnd.y : last.y,
      expr: { ...BASELINE_ORB_EXPRESSION },
    };
  }

  return {
    id: `expr-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    durationMs: Math.round(durationSeconds * 1000),
    space: input.space ?? "viewport",
    frames,
  };
}

export async function evaluateOrbExpression(
  input: OrbExpressionEvalInput,
): Promise<OrbExpressionTrack> {
  const durationSeconds = clamp(
    input.durationSeconds ?? DEFAULT_DURATION_S,
    MIN_DURATION_S,
    MAX_DURATION_S,
  );
  const sampleCount = Math.max(
    24,
    Math.min(360, Math.round(durationSeconds * SAMPLES_PER_SECOND) + 1),
  );
  const scriptBody = normalizeScriptBody(input.script);
  const rawSamples = await runInIsolatedSandbox(scriptBody, {
    sampleCount,
    durationSeconds,
    width: input.width,
    height: input.height,
    start: input.start,
    target: input.target ?? null,
    end: input.endGoal ?? null,
  });
  return bakeOrbExpressionTrack(rawSamples, { ...input, durationSeconds });
}

export function sampleOrbExpressionTrack(
  track: OrbExpressionTrack,
  elapsedMs: number,
): {
  readonly done: boolean;
  readonly x: number;
  readonly y: number;
  readonly expr: OrbExpressionFrame;
} {
  const frames = track.frames;
  if (frames.length === 0) {
    return { done: true, x: 0, y: 0, expr: BASELINE_ORB_EXPRESSION };
  }
  const u = clamp(elapsedMs / Math.max(1, track.durationMs), 0, 1);
  if (u >= 1 || frames.length === 1) {
    const last = frames[frames.length - 1]!;
    return { done: true, x: last.x, y: last.y, expr: BASELINE_ORB_EXPRESSION };
  }
  const scaled = u * (frames.length - 1);
  const idx = Math.min(frames.length - 2, Math.floor(scaled));
  const frac = scaled - idx;
  const a = frames[idx]!;
  const b = frames[idx + 1]!;
  return {
    done: false,
    x: lerp(a.x, b.x, frac),
    y: lerp(a.y, b.y, frac),
    expr: {
      hueShift: lerp(a.expr.hueShift, b.expr.hueShift, frac),
      accentHueShift: lerp(a.expr.accentHueShift, b.expr.accentHueShift, frac),
      saturation: lerp(a.expr.saturation, b.expr.saturation, frac),
      glow: lerp(a.expr.glow, b.expr.glow, frac),
      scale: lerp(a.expr.scale, b.expr.scale, frac),
      stretchX: lerp(a.expr.stretchX, b.expr.stretchX, frac),
      stretchY: lerp(a.expr.stretchY, b.expr.stretchY, frac),
      tilt: lerp(a.expr.tilt, b.expr.tilt, frac),
      lobes: b.expr.lobes,
      lobeDepth: lerp(a.expr.lobeDepth, b.expr.lobeDepth, frac),
      lobeSpin: lerp(a.expr.lobeSpin, b.expr.lobeSpin, frac),
      puffSpread: lerp(a.expr.puffSpread, b.expr.puffSpread, frac),
      turbulence: lerp(a.expr.turbulence, b.expr.turbulence, frac),
      coreScale: lerp(a.expr.coreScale, b.expr.coreScale, frac),
      ringCount: b.expr.ringCount,
      ringOpacity: lerp(a.expr.ringOpacity, b.expr.ringOpacity, frac),
      ringTilt: lerp(a.expr.ringTilt, b.expr.ringTilt, frac),
      sparkRate: lerp(a.expr.sparkRate, b.expr.sparkRate, frac),
    },
  };
}
