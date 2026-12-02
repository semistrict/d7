import { describe, expect, it } from "vite-plus/test";

import {
  BASELINE_ORB_EXPRESSION,
  bakeOrbExpressionTrack,
  sampleOrbExpressionTrack,
} from "./orbExpressionEngine";

describe("orbExpressionEngine", () => {
  it("clamps extreme values within reason, smooths paths, preserves end goal, and returns color/structure to baseline", () => {
    const rawSamples = Array.from({ length: 61 }, (_, i) => {
      const u = i / 60;
      return {
        x: i === 20 ? 99999 : 0.2 + u * 0.6,
        y: 0.5 + Math.sin(u * Math.PI * 2) * 0.25,
        hueShift: 2000,
        saturation: 99,
        glow: 50,
        scale: 10,
        stretchX: 0.1,
        lobes: 25,
        lobeDepth: 5,
        puffSpread: 9,
        turbulence: 100,
        coreScale: 0.01,
        rings: 99,
        sparkRate: 50,
      };
    });

    const track = bakeOrbExpressionTrack(rawSamples, {
      durationSeconds: 3,
      width: 1200,
      height: 800,
      start: { x: 1000, y: 650 },
      endGoal: { x: 320, y: 240 },
    });

    expect(track.durationMs).toBe(3000);
    expect(track.frames.length).toBe(61);

    // Starts smoothly at Orb's actual start position and baseline appearance
    expect(track.frames[0]?.x).toBeCloseTo(1000, 1);
    expect(track.frames[0]?.y).toBeCloseTo(650, 1);
    expect(track.frames[0]?.expr.lobeDepth).toBeCloseTo(0, 4);
    expect(track.frames[0]?.expr.hueShift).toBeCloseTo(0, 4);

    // Mid-flight stays within aesthetic safety clamps
    const mid = track.frames[30]!;
    expect(mid.expr.scale).toBeLessThanOrEqual(1.42);
    expect(mid.expr.saturation).toBeLessThanOrEqual(1.45);
    expect(mid.expr.lobeDepth).toBeLessThanOrEqual(0.24);
    expect(mid.expr.lobes).toBeLessThanOrEqual(8);
    expect(mid.expr.ringCount).toBeLessThanOrEqual(3);
    expect(mid.expr.puffSpread).toBeLessThanOrEqual(1.38);

    // Ends at the explicit end position goal while color & structure return to exact baseline
    const end = sampleOrbExpressionTrack(track, 3000);
    expect(end.done).toBe(true);
    expect(end.x).toBeCloseTo(320, 1);
    expect(end.y).toBeCloseTo(240, 1);
    expect(end.expr).toEqual(BASELINE_ORB_EXPRESSION);
  });

  it("supports normalized coordinates and leaves position at the final curve coordinate when no endGoal is set", () => {
    const rawSamples = Array.from({ length: 31 }, (_, i) => {
      const u = i / 30;
      return { x: 0.25 + u * 0.5, y: 0.3 + u * 0.2, hueShift: 120, lobes: 5 };
    });

    const track = bakeOrbExpressionTrack(rawSamples, {
      durationSeconds: 2,
      width: 1000,
      height: 800,
      start: { x: 250, y: 240 },
    });

    const end = sampleOrbExpressionTrack(track, 2000);
    expect(end.x).toBeGreaterThan(700);
    expect(end.y).toBeGreaterThan(380);
    expect(end.expr.hueShift).toBe(0);
    expect(end.expr.lobeDepth).toBe(0);
  });
});
