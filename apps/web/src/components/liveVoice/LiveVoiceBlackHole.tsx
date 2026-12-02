import { useEffect, useRef, useState } from "react";
import { useGT } from "gt-react";

import { LiveVoicePillLabel } from "./LiveVoicePillLabel";

const WEB_BLACK_HOLE_WIDTH = 288;
const WEB_BLACK_HOLE_HEIGHT = 248;
const WEB_BLACK_HOLE_CENTER_X = 144;
const WEB_BLACK_HOLE_CENTER_Y = 106;
const WEB_BLACK_HOLE_MARGIN_RIGHT = 14;
const WEB_BLACK_HOLE_MARGIN_BOTTOM = 10;
const MIN_FRAME_MS = 15.5;

export function getWebBlackHoleCenter(side: "left" | "right"): {
  readonly x: number;
  readonly y: number;
} {
  if (typeof window === "undefined") {
    return { x: 800, y: 600 };
  }
  const left =
    side === "left"
      ? WEB_BLACK_HOLE_MARGIN_RIGHT
      : window.innerWidth - WEB_BLACK_HOLE_WIDTH - WEB_BLACK_HOLE_MARGIN_RIGHT;
  const top = window.innerHeight - WEB_BLACK_HOLE_HEIGHT - WEB_BLACK_HOLE_MARGIN_BOTTOM;
  return {
    x: left + WEB_BLACK_HOLE_CENTER_X,
    y: top + WEB_BLACK_HOLE_CENTER_Y,
  };
}

function easeOutCubic(u: number): number {
  const c = Math.max(0, Math.min(1, u));
  return 1 - (1 - c) * (1 - c) * (1 - c);
}

function easeInOutQuad(u: number): number {
  const c = Math.max(0, Math.min(1, u));
  return c < 0.5 ? 2 * c * c : 1 - Math.pow(-2 * c + 2, 2) / 2;
}

interface WormholeSprites {
  readonly nebulaOuter: HTMLCanvasElement;
  readonly nebulaInner: HTMLCanvasElement;
  readonly aperture: HTMLCanvasElement;
  readonly waveCyan: HTMLCanvasElement;
  readonly waveGold: HTMLCanvasElement;
  readonly flareHalo: HTMLCanvasElement;
  readonly moteCyan: HTMLCanvasElement;
  readonly moteGold: HTMLCanvasElement;
}

let cachedSprites: WormholeSprites | null = null;

function makeRadialSprite(
  size: number,
  stops: ReadonlyArray<readonly [number, string]>,
): HTMLCanvasElement {
  const c = document.createElement("canvas");
  c.width = size;
  c.height = size;
  const gctx = c.getContext("2d");
  if (!gctx) return c;
  const r = size / 2;
  const g = gctx.createRadialGradient(r, r, 0, r, r, r);
  for (const [stop, color] of stops) g.addColorStop(stop, color);
  gctx.fillStyle = g;
  gctx.fillRect(0, 0, size, size);
  return c;
}

function getWormholeSprites(): WormholeSprites {
  if (cachedSprites) return cachedSprites;

  const nebulaOuter = document.createElement("canvas");
  nebulaOuter.width = 192;
  nebulaOuter.height = 192;
  const og = nebulaOuter.getContext("2d");
  if (og) {
    const half = 96;
    const well = og.createRadialGradient(half, half, 12, half, half, half);
    well.addColorStop(0, "rgba(2, 5, 18, 0.94)");
    well.addColorStop(0.32, "rgba(14, 28, 72, 0.72)");
    well.addColorStop(0.62, "rgba(217, 119, 6, 0.28)");
    well.addColorStop(0.84, "rgba(56, 189, 248, 0.12)");
    well.addColorStop(1, "rgba(0, 0, 0, 0)");
    og.fillStyle = well;
    og.fillRect(0, 0, 192, 192);
    og.globalCompositeOperation = "screen";
    for (let i = 0; i < 12; i++) {
      const a = (i / 12) * Math.PI * 2 + (i % 3) * 0.14;
      const dist = half * (0.48 + (i % 4) * 0.065);
      const px = half + Math.cos(a) * dist;
      const py = half + Math.sin(a) * dist * 0.88;
      const pr = 22 + (i % 5) * 4.5;
      const puff = og.createRadialGradient(px, py, 0, px, py, pr);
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
      og.fillStyle = puff;
      og.beginPath();
      og.arc(px, py, pr, 0, Math.PI * 2);
      og.fill();
    }
  }

  const nebulaInner = document.createElement("canvas");
  nebulaInner.width = 160;
  nebulaInner.height = 160;
  const ig = nebulaInner.getContext("2d");
  if (ig) {
    const half = 80;
    ig.globalCompositeOperation = "screen";
    for (let i = 0; i < 12; i++) {
      const inner = i >= 6;
      const a = ((i % 6) / 6) * Math.PI * 2 + (inner ? 0.52 : 0.22);
      const dist = half * (inner ? 0.34 + (i % 3) * 0.05 : 0.52 + (i % 3) * 0.06);
      const px = half + Math.cos(a) * dist;
      const py = half + Math.sin(a) * dist * 0.88;
      const pr = inner ? 18 + (i % 3) * 3 : 22 + (i % 3) * 4;
      const puff = ig.createRadialGradient(px, py, 0, px, py, pr);
      if (inner) {
        puff.addColorStop(0, "rgba(240, 249, 255, 0.64)");
        puff.addColorStop(0.45, "rgba(125, 211, 252, 0.40)");
        puff.addColorStop(1, "rgba(37, 99, 235, 0)");
      } else {
        puff.addColorStop(0, "rgba(125, 211, 252, 0.52)");
        puff.addColorStop(0.5, "rgba(37, 99, 235, 0.28)");
        puff.addColorStop(1, "rgba(15, 23, 42, 0)");
      }
      ig.fillStyle = puff;
      ig.beginPath();
      ig.arc(px, py, pr, 0, Math.PI * 2);
      ig.fill();
    }
  }

  const aperture = document.createElement("canvas");
  aperture.width = 128;
  aperture.height = 128;
  const ag = aperture.getContext("2d");
  if (ag) {
    const half = 64;
    const horizon = half * 0.64;
    const rim = ag.createRadialGradient(half, half, horizon * 0.8, half, half, half);
    rim.addColorStop(0, "rgba(0, 0, 0, 0)");
    rim.addColorStop(0.28, "rgba(255, 255, 255, 0.92)");
    rim.addColorStop(0.48, "rgba(125, 211, 252, 0.78)");
    rim.addColorStop(0.76, "rgba(251, 191, 36, 0.44)");
    rim.addColorStop(1, "rgba(37, 99, 235, 0)");
    ag.fillStyle = rim;
    ag.fillRect(0, 0, 128, 128);

    const throat = ag.createRadialGradient(half, half, 0, half, half, horizon);
    throat.addColorStop(0, "#01030b");
    throat.addColorStop(0.68, "#040a1f");
    throat.addColorStop(0.92, "#0c1d4a");
    throat.addColorStop(1, "rgba(56, 189, 248, 0.45)");
    ag.fillStyle = throat;
    ag.beginPath();
    ag.arc(half, half, horizon, 0, Math.PI * 2);
    ag.fill();
  }

  cachedSprites = {
    nebulaOuter,
    nebulaInner,
    aperture,
    waveCyan: makeRadialSprite(96, [
      [0, "rgba(56, 189, 248, 0)"],
      [0.72, "rgba(56, 189, 248, 0)"],
      [0.86, "rgba(125, 211, 252, 0.82)"],
      [1, "rgba(37, 99, 235, 0)"],
    ]),
    waveGold: makeRadialSprite(96, [
      [0, "rgba(253, 224, 71, 0)"],
      [0.72, "rgba(253, 224, 71, 0)"],
      [0.86, "rgba(253, 224, 71, 0.70)"],
      [1, "rgba(217, 119, 6, 0)"],
    ]),
    flareHalo: makeRadialSprite(128, [
      [0, "rgba(255, 255, 255, 0.98)"],
      [0.2, "rgba(186, 230, 253, 0.82)"],
      [0.48, "rgba(56, 189, 248, 0.4)"],
      [0.76, "rgba(251, 191, 36, 0.16)"],
      [1, "rgba(0, 0, 0, 0)"],
    ]),
    moteCyan: makeRadialSprite(32, [
      [0, "rgba(255, 255, 255, 0.98)"],
      [0.28, "rgba(186, 230, 253, 0.78)"],
      [0.65, "rgba(56, 189, 248, 0.24)"],
      [1, "rgba(56, 189, 248, 0)"],
    ]),
    moteGold: makeRadialSprite(32, [
      [0, "rgba(255, 255, 255, 0.96)"],
      [0.28, "rgba(254, 240, 138, 0.78)"],
      [0.65, "rgba(251, 191, 36, 0.24)"],
      [1, "rgba(251, 191, 36, 0)"],
    ]),
  };
  return cachedSprites;
}

export function LiveVoiceBlackHole(props: {
  readonly visible: boolean;
  readonly side: "left" | "right";
  readonly proximity: number;
  readonly captured: boolean;
  readonly swallowProgress: number;
  readonly pullAngle?: number;
  readonly warpFlareId?: number;
}) {
  const gt = useGT();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const inputsRef = useRef(props);
  const [exiting, setExiting] = useState(false);
  const [completedFlareId, setCompletedFlareId] = useState(0);
  const prevFlareIdRef = useRef(props.warpFlareId ?? 0);
  const flareActiveRef = useRef(false);
  const flareProgressRef = useRef(0);
  const appearRef = useRef(0);

  const incomingFlareId = props.warpFlareId ?? 0;
  const flaring = incomingFlareId > completedFlareId;
  const shouldRunLoop = props.visible || props.swallowProgress > 0 || flaring || exiting;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- syncs latest proximity, pull angle, swallow, and warp-flare trigger into the imperative wormhole canvas loop
  useEffect(() => {
    inputsRef.current = props;
    if (incomingFlareId > prevFlareIdRef.current) {
      prevFlareIdRef.current = incomingFlareId;
      flareActiveRef.current = true;
      flareProgressRef.current = 0.001;
      appearRef.current = 0;
    }
  }, [props, incomingFlareId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- runs the pre-baked DS9 wormhole + Star Trek warp flare 2D canvas loop only while entering, active, or exiting
  useEffect(() => {
    if (!shouldRunLoop) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const sprites = getWormholeSprites();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(WEB_BLACK_HOLE_WIDTH * dpr);
    canvas.height = Math.round(WEB_BLACK_HOLE_HEIGHT * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const streamTones = [
      { tail: "rgba(125, 211, 252, 0.36)", tip: "rgba(224, 242, 254, 0.82)" },
      { tail: "rgba(253, 224, 71, 0.32)", tip: "rgba(254, 249, 195, 0.78)" },
      { tail: "rgba(186, 230, 253, 0.34)", tip: "rgba(255, 255, 255, 0.84)" },
    ] as const;
    const streamsByTone: Array<
      Array<{ angle: number; radiusFrac: number; speed: number; curveSign: number }>
    > = [[], [], []];
    const allStreams: Array<{
      angle: number;
      radiusFrac: number;
      speed: number;
      curveSign: number;
    }> = [];
    for (let i = 0; i < 52; i++) {
      const s = {
        angle: (i * 2.399963) % (Math.PI * 2),
        radiusFrac: (i * 0.173) % 1,
        speed: 0.66 + (i % 9) * 0.09,
        curveSign: i % 2 === 0 ? 1 : 0.72,
      };
      streamsByTone[i % 3]!.push(s);
      allStreams.push(s);
    }

    const pullMotes = Array.from({ length: 16 }, (_, i) => ({
      spread: (i / 15 - 0.5) * 0.92,
      phase: (i * 0.293) % 1,
      speed: 1.05 + (i % 5) * 0.18,
      size: 4.5 + (i % 4) * 1.9,
      gold: i % 3 === 1,
      swirlSign: i % 2 === 0 ? 1 : -1,
    }));

    const flareSparks = Array.from({ length: 16 }, (_, i) => ({
      angle: (i / 16) * Math.PI * 2 + (i % 3) * 0.17,
      dist: 20 + (i % 5) * 15,
      size: 1.1 + (i % 3) * 0.75,
      gold: i % 3 === 0,
    }));

    const drawStarSpike = (
      angle: number,
      length: number,
      thickness: number,
      alpha: number,
      tint: string,
    ) => {
      if (length <= 1 || alpha <= 0.01) return;
      ctx.save();
      ctx.rotate(angle);
      const grad = ctx.createLinearGradient(-length, 0, length, 0);
      grad.addColorStop(0, `rgba(${tint}, 0)`);
      grad.addColorStop(0.32, `rgba(${tint}, ${(alpha * 0.36).toFixed(3)})`);
      grad.addColorStop(0.46, `rgba(255, 255, 255, ${Math.min(1, alpha * 0.96).toFixed(3)})`);
      grad.addColorStop(0.5, `rgba(255, 255, 255, ${Math.min(1, alpha * 1.2).toFixed(3)})`);
      grad.addColorStop(0.54, `rgba(255, 255, 255, ${Math.min(1, alpha * 0.96).toFixed(3)})`);
      grad.addColorStop(0.68, `rgba(${tint}, ${(alpha * 0.36).toFixed(3)})`);
      grad.addColorStop(1, `rgba(${tint}, 0)`);
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.moveTo(-length, 0);
      ctx.quadraticCurveTo(0, -thickness, length, 0);
      ctx.quadraticCurveTo(0, thickness, -length, 0);
      ctx.closePath();
      ctx.fill();
      ctx.restore();
    };

    const drawIgnitionStar = (peak: number, sizeScale: number) => {
      if (peak <= 0.01) return;
      ctx.save();
      ctx.globalCompositeOperation = "lighter";
      const glowR = (24 + peak * 24) * sizeScale;
      ctx.globalAlpha = Math.min(1, peak * 0.95);
      ctx.drawImage(sprites.flareHalo, -glowR, -glowR, glowR * 2, glowR * 2);
      ctx.globalAlpha = 1;
      drawStarSpike(
        0,
        (34 + peak * 54) * sizeScale,
        (2.2 * peak + 0.5) * sizeScale,
        peak * 0.98,
        "125, 211, 252",
      );
      drawStarSpike(
        Math.PI / 2,
        (20 + peak * 34) * sizeScale,
        (1.6 * peak + 0.35) * sizeScale,
        peak * 0.9,
        "254, 240, 138",
      );
      drawStarSpike(
        Math.PI / 4,
        (12 + peak * 20) * sizeScale,
        (1.1 * peak + 0.2) * sizeScale,
        peak * 0.65,
        "186, 230, 253",
      );
      drawStarSpike(
        -Math.PI / 4,
        (12 + peak * 20) * sizeScale,
        (1.1 * peak + 0.2) * sizeScale,
        peak * 0.65,
        "253, 224, 71",
      );
      ctx.restore();
    };

    const drawWarpFlare = (u: number) => {
      const rise = Math.min(1, u / 0.14);
      const fall = u < 0.14 ? 1 : Math.pow(Math.max(0, 1 - (u - 0.14) / 0.86), 1.55);
      const intensity = easeOutCubic(rise) * fall;
      if (intensity <= 0.005) return;

      ctx.save();
      ctx.translate(WEB_BLACK_HOLE_CENTER_X, WEB_BLACK_HOLE_CENTER_Y);
      ctx.globalCompositeOperation = "lighter";

      const haloR = (22 + easeOutCubic(Math.min(1, u * 1.7)) * 72) * (0.65 + intensity * 0.35);
      ctx.globalAlpha = intensity;
      ctx.drawImage(sprites.flareHalo, -haloR, -haloR, haloR * 2, haloR * 2);

      if (u < 0.68) {
        const waveU = u / 0.68;
        const waveOuter = 14 + easeOutCubic(waveU) * 74;
        ctx.globalAlpha = Math.sin(waveU * Math.PI) * 0.36 * (1 - waveU * 0.5);
        ctx.drawImage(sprites.waveCyan, -waveOuter, -waveOuter, waveOuter * 2, waveOuter * 2);
      }
      ctx.globalAlpha = 1;

      const streakLen = (58 + easeOutCubic(rise) * 80) * (0.42 + 0.58 * fall);
      drawStarSpike(0, streakLen, 4.0 * intensity + 0.6, intensity * 0.98, "125, 211, 252");
      drawStarSpike(0, streakLen * 0.82, 1.9 * intensity + 0.3, intensity, "254, 243, 199");

      const vertLen = (30 + easeOutCubic(rise) * 52) * (0.34 + 0.66 * fall);
      drawStarSpike(Math.PI / 2, vertLen, 2.8 * intensity + 0.4, intensity * 0.94, "186, 230, 253");

      const diagRot = u * 0.32;
      const diagLen = (20 + easeOutCubic(rise) * 34) * (0.28 + 0.72 * fall);
      drawStarSpike(
        Math.PI / 4 + diagRot,
        diagLen,
        1.6 * intensity + 0.25,
        intensity * 0.72,
        "253, 224, 71",
      );
      drawStarSpike(
        -Math.PI / 4 + diagRot,
        diagLen,
        1.6 * intensity + 0.25,
        intensity * 0.72,
        "125, 211, 252",
      );

      const coreR = Math.max(1.5, 13 * intensity);
      ctx.globalAlpha = Math.min(1, intensity * 1.15);
      ctx.drawImage(sprites.flareHalo, -coreR, -coreR, coreR * 2, coreR * 2);

      const sparkU = easeOutCubic(u);
      for (const s of flareSparks) {
        const sr = 6 + s.dist * sparkU;
        const twinkle = 0.45 + 0.55 * Math.sin(u * 28 + s.angle * 3.1);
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
    };

    let rafId = 0;
    let smoothProx = 0;
    let smoothPullAngle = inputsRef.current.pullAngle ?? -Math.PI * 0.75;
    let t = 0;
    let lastMs = performance.now();
    let lastPaintMs = 0;

    const tick = (nowMs: number) => {
      if (nowMs - lastPaintMs < MIN_FRAME_MS) {
        rafId = window.requestAnimationFrame(tick);
        return;
      }
      const dt = Math.min(0.05, Math.max(0.001, (nowMs - lastMs) / 1000));
      lastMs = nowMs;
      lastPaintMs = nowMs;
      const current = inputsRef.current;

      const targetVis = current.visible && !flareActiveRef.current;
      const rate = targetVis ? 9.5 : 8.2;
      appearRef.current += ((targetVis ? 1 : 0) - appearRef.current) * (1 - Math.exp(-dt * rate));
      if (Math.abs((targetVis ? 1 : 0) - appearRef.current) < 0.004) {
        appearRef.current = targetVis ? 1 : 0;
      }

      smoothProx += (current.proximity - smoothProx) * (1 - Math.exp(-dt * 11));
      const targetAngle = current.pullAngle ?? -Math.PI * 0.75;
      const angleDiff = Math.atan2(
        Math.sin(targetAngle - smoothPullAngle),
        Math.cos(targetAngle - smoothPullAngle),
      );
      smoothPullAngle += angleDiff * (1 - Math.exp(-dt * 14));

      const gulp = current.swallowProgress > 0 ? Math.sin(current.swallowProgress * Math.PI) : 0;
      t +=
        dt *
        (targetVis
          ? 1 + smoothProx * 2.1 + current.swallowProgress * 3.0
          : 0.55 + 0.45 * appearRef.current);

      const inflowBase = targetVis
        ? 0.76 + smoothProx * 1.7 + current.swallowProgress * 2.8
        : 0.45 * appearRef.current;
      for (let i = 0; i < allStreams.length; i++) {
        const s = allStreams[i]!;
        s.radiusFrac -= dt * s.speed * inflowBase * (1.9 - s.radiusFrac * 1.08);
        if (s.radiusFrac <= 0.02) {
          s.radiusFrac = 0.95 + (i % 4) * 0.03;
          s.angle = (s.angle + 2.399963) % (Math.PI * 2);
        }
      }

      if (flareActiveRef.current) {
        flareProgressRef.current += dt / 0.58;
        if (flareProgressRef.current >= 1) {
          flareProgressRef.current = 1;
          flareActiveRef.current = false;
        }
      }

      ctx.clearRect(0, 0, WEB_BLACK_HOLE_WIDTH, WEB_BLACK_HOLE_HEIGHT);

      const isCalmExit = !targetVis && !flareActiveRef.current && current.swallowProgress <= 0;
      const open = easeInOutQuad(appearRef.current);
      const swallowCollapse =
        current.swallowProgress > 0.7 ? (current.swallowProgress - 0.7) / 0.3 : 0;
      const exitScale = isCalmExit ? 0.58 + 0.42 * open : open;
      const bodyScale = exitScale * (1 - swallowCollapse * 0.88);
      const bodyAlpha = isCalmExit ? Math.pow(open, 1.35) : Math.min(1, open * 1.18);

      if (bodyScale > 0.008 && bodyAlpha > 0.008) {
        const entranceBloom =
          appearRef.current < 0.99 && targetVis
            ? 1 + Math.sin(appearRef.current * Math.PI) * 0.1
            : 1;
        const scale = bodyScale * entranceBloom * (1 + smoothProx * 0.1 + gulp * 0.14);
        const horizonR = Math.max(2, (18 + smoothProx * 4.5 + gulp * 5.5) * scale);
        const outerR = Math.max(6, (66 + smoothProx * 10 + gulp * 6) * scale);

        ctx.save();
        ctx.translate(WEB_BLACK_HOLE_CENTER_X, WEB_BLACK_HOLE_CENTER_Y);

        const outerDrawR = Math.min(92, outerR * 1.24) * (1 - swallowCollapse * 0.28);
        ctx.save();
        ctx.rotate(-t * (0.34 + smoothProx * 0.18));
        const breatheA = 0.96 + 0.04 * Math.sin(t * 2.1);
        ctx.scale(breatheA, breatheA * 0.92);
        ctx.globalAlpha = bodyAlpha;
        ctx.drawImage(
          sprites.nebulaOuter,
          -outerDrawR,
          -outerDrawR,
          outerDrawR * 2,
          outerDrawR * 2,
        );
        ctx.restore();

        ctx.save();
        ctx.globalCompositeOperation = "lighter";
        const innerDrawR = outerR * 0.92 * (1 - swallowCollapse * 0.32);
        ctx.save();
        ctx.rotate(-t * (0.72 + smoothProx * 0.35));
        const breatheB = 0.95 + 0.05 * Math.cos(t * 2.6);
        ctx.scale(breatheB, breatheB * 0.9);
        ctx.globalAlpha = (0.72 + smoothProx * 0.24 + gulp * 0.2) * bodyAlpha;
        ctx.drawImage(
          sprites.nebulaInner,
          -innerDrawR,
          -innerDrawR,
          innerDrawR * 2,
          innerDrawR * 2,
        );
        ctx.restore();

        for (let wave = 0; wave < 2; wave++) {
          const phase = 1 - ((t * (0.58 + smoothProx * 0.68) + wave * 0.5) % 1);
          const rr = horizonR * 0.92 + (outerR * 0.94 - horizonR * 0.92) * Math.pow(phase, 1.3);
          const drawR = rr + 5.5 * scale;
          ctx.globalAlpha = Math.sin(phase * Math.PI) * (0.24 + smoothProx * 0.18) * bodyAlpha;
          ctx.drawImage(
            wave === 0 ? sprites.waveCyan : sprites.waveGold,
            -drawR,
            -drawR,
            drawR * 2,
            drawR * 2,
          );
        }

        const streamAlphaScale = (0.34 + smoothProx * 0.18 + gulp * 0.14) * bodyAlpha;
        ctx.lineCap = "round";
        const baseSpin = t * (0.38 + smoothProx * 0.45);
        for (let toneIdx = 0; toneIdx < 3; toneIdx++) {
          const bucket = streamsByTone[toneIdx]!;
          const palette = streamTones[toneIdx]!;

          ctx.globalAlpha = streamAlphaScale * 0.72;
          ctx.strokeStyle = palette.tail;
          ctx.lineWidth = Math.max(0.55, (0.72 + smoothProx * 0.22) * scale);
          ctx.beginPath();
          for (const s of bucket) {
            const u = s.radiusFrac;
            const accel = 1 - u;
            const rOuter = horizonR * 0.9 + (outerR * 0.98 - horizonR * 0.9) * Math.pow(u, 1.25);
            const streakLen = (8 + accel * 14 + smoothProx * 6 + gulp * 6) * scale;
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
          for (const s of bucket) {
            const u = s.radiusFrac;
            if (u > 0.84) continue;
            const accel = 1 - u;
            const rOuter = horizonR * 0.9 + (outerR * 0.98 - horizonR * 0.9) * Math.pow(u, 1.25);
            const streakLen = (8 + accel * 14 + smoothProx * 6 + gulp * 6) * scale;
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

        const funnelStrength = isCalmExit ? 0 : Math.max(smoothProx, gulp);
        if (funnelStrength > 0.04) {
          const reach = (34 + funnelStrength * 34) * scale;
          ctx.save();
          ctx.rotate(smoothPullAngle);
          ctx.globalAlpha = funnelStrength * 0.34 * bodyAlpha;
          ctx.drawImage(
            sprites.flareHalo,
            horizonR * 0.2 - reach * 0.45,
            -reach * 0.48,
            reach * 1.55,
            reach * 0.96,
          );
          ctx.restore();

          for (const m of pullMotes) {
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
              m.gold ? sprites.moteGold : sprites.moteCyan,
              mx - moteR,
              my - moteR,
              moteR * 2,
              moteR * 2,
            );
          }
        }
        ctx.restore();

        const apR = horizonR * 1.56;
        ctx.globalAlpha = bodyAlpha;
        ctx.drawImage(sprites.aperture, -apR, -apR, apR * 2, apR * 2);

        if (!isCalmExit && funnelStrength > 0.05) {
          ctx.save();
          ctx.globalCompositeOperation = "lighter";
          ctx.globalAlpha = funnelStrength * 0.42 * bodyAlpha;
          const rimX = Math.cos(smoothPullAngle) * horizonR * 0.96;
          const rimY = Math.sin(smoothPullAngle) * horizonR * 0.96;
          const gleamR = horizonR * 0.82;
          ctx.drawImage(sprites.moteCyan, rimX - gleamR, rimY - gleamR, gleamR * 2, gleamR * 2);
          ctx.restore();
        }
        ctx.restore();
      }

      if (
        targetVis &&
        appearRef.current > 0.01 &&
        appearRef.current < 0.48 &&
        !flareActiveRef.current
      ) {
        const peak = Math.sin((appearRef.current / 0.48) * Math.PI);
        ctx.save();
        ctx.translate(WEB_BLACK_HOLE_CENTER_X, WEB_BLACK_HOLE_CENTER_Y);
        drawIgnitionStar(peak, 0.92);
        ctx.restore();
      }

      if (flareActiveRef.current && flareProgressRef.current > 0 && flareProgressRef.current < 1) {
        drawWarpFlare(flareProgressRef.current);
      }

      if (targetVis || appearRef.current > 0.005 || flareActiveRef.current) {
        if (!targetVis && appearRef.current > 0.005) {
          setExiting(true);
        }
        rafId = window.requestAnimationFrame(tick);
      } else {
        setExiting(false);
        setCompletedFlareId(prevFlareIdRef.current);
      }
    };

    rafId = window.requestAnimationFrame(tick);
    return () => {
      window.cancelAnimationFrame(rafId);
    };
  }, [shouldRunLoop]);

  if (!shouldRunLoop) {
    return null;
  }

  const isMac =
    typeof navigator !== "undefined" &&
    /mac/i.test(navigator.platform || navigator.userAgent || "");
  const shortcutLabel = isMac ? "⌘⇧L" : "Ctrl+Shift+L";
  const isCaptured = props.captured || props.swallowProgress > 0;
  const showLabel = props.visible && !flaring;

  return (
    <div
      data-live-voice-root
      className="pointer-events-none fixed z-97 select-none"
      style={{
        ...(props.side === "left"
          ? { left: WEB_BLACK_HOLE_MARGIN_RIGHT }
          : { right: WEB_BLACK_HOLE_MARGIN_RIGHT }),
        bottom: WEB_BLACK_HOLE_MARGIN_BOTTOM,
        width: WEB_BLACK_HOLE_WIDTH,
        height: WEB_BLACK_HOLE_HEIGHT,
      }}
    >
      <canvas
        ref={canvasRef}
        width={WEB_BLACK_HOLE_WIDTH}
        height={WEB_BLACK_HOLE_HEIGHT}
        style={{ width: WEB_BLACK_HOLE_WIDTH, height: WEB_BLACK_HOLE_HEIGHT }}
      />
      <LiveVoicePillLabel
        className="absolute bottom-2 left-1/2 -translate-x-1/2"
        visible={showLabel}
        label={isCaptured ? gt("Release to remove") : gt("Drag here to remove")}
        sublabel={
          isCaptured ? gt("{shortcut} to bring Orb back", { shortcut: shortcutLabel }) : undefined
        }
      />
    </div>
  );
}
