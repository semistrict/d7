import { useEffect, useRef, useState } from "react";

import {
  liveVoiceAudioTelemetry,
  type LiveVoiceActiveDance,
  type LiveVoiceActivity,
  type LiveVoiceMood,
} from "../../liveVoice/liveVoiceStore";
import {
  createMoodVisualState,
  ORB_CANVAS_BLEED_SCALE,
  paintOrb,
  stepMoodVisualState,
  type OrbVisualState,
} from "./orbRenderer";

const MIN_FRAME_MS = 15.5;
const ENTER_DURATION_MS = 680;
const WAKE_DURATION_MS = 520;

export function EtherealOrbCanvas(props: {
  readonly size: number;
  readonly mood: LiveVoiceMood;
  readonly activity: LiveVoiceActivity;
  readonly muted: boolean;
  readonly animated: boolean;
  readonly connecting?: boolean;
  readonly dragging?: boolean;
  readonly userSpeaking?: boolean;
  readonly activeDance?: LiveVoiceActiveDance | null;
  readonly subagentCount?: number;
  readonly className?: string;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const {
    size,
    mood,
    activity,
    muted,
    animated,
    connecting = false,
    dragging = false,
    userSpeaking = false,
    activeDance = null,
    subagentCount = 0,
  } = props;
  const [entering, setEntering] = useState(true);
  const enterProgressRef = useRef(0);
  const wakeProgressRef = useRef(1);
  const wasConnectingRef = useRef(connecting);
  const loopActive = animated || connecting || dragging || entering || subagentCount > 0;
  const canvasSize = Math.round(size * ORB_CANVAS_BLEED_SCALE);

  // Store dynamic visual inputs in a ref so mood/activity/dance updates morph fluidly
  // inside the running animation loop without resetting phase or tearing down RAF.
  const liveInputsRef = useRef({
    mood,
    activity,
    muted,
    animated,
    connecting,
    userSpeaking,
    activeDance,
    subagentCount,
  });
  const visualStateRef = useRef<OrbVisualState | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- syncs latest reactive props into the imperative canvas animation loop without restarting it
  useEffect(() => {
    if (wasConnectingRef.current && !connecting && animated) {
      wakeProgressRef.current = 0;
    }
    wasConnectingRef.current = connecting;
    liveInputsRef.current = {
      mood,
      activity,
      muted,
      animated,
      connecting,
      userSpeaking,
      activeDance,
      subagentCount,
    };
  }, [mood, activity, muted, animated, connecting, userSpeaking, activeDance, subagentCount]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- repaints one static frame when idle props change while keeping zero idle GPU cost
  useEffect(() => {
    if (loopActive) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(canvasSize * dpr);
    canvas.height = Math.round(canvasSize * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const staticState = createMoodVisualState(mood);
    visualStateRef.current = staticState;
    paintOrb(
      ctx,
      size,
      0.8,
      staticState,
      activity,
      muted,
      false,
      false,
      liveVoiceAudioTelemetry,
      canvasSize,
      null,
      0,
    );
  }, [loopActive, size, canvasSize, mood, activity, muted]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drives persistent imperative 2D canvas loop with liquid mood morphing and cancels on unmount or idle
  useEffect(() => {
    if (!loopActive) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(canvasSize * dpr);
    canvas.height = Math.round(canvasSize * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const visualState = visualStateRef.current ?? createMoodVisualState(liveInputsRef.current.mood);
    visualStateRef.current = visualState;

    let rafId = 0;
    let time = 0.8;
    let lastTimestamp = performance.now();
    let lastPaintMs = 0;

    const tick = (now: number) => {
      if (now - lastPaintMs < MIN_FRAME_MS) {
        rafId = window.requestAnimationFrame(tick);
        return;
      }
      const dt = Math.min(0.05, Math.max(0.001, (now - lastTimestamp) / 1000));
      lastTimestamp = now;
      lastPaintMs = now;

      if (enterProgressRef.current < 1) {
        enterProgressRef.current = Math.min(
          1,
          enterProgressRef.current + (dt * 1000) / ENTER_DURATION_MS,
        );
        if (enterProgressRef.current >= 1) {
          setEntering(false);
        }
      }

      if (wakeProgressRef.current < 1) {
        wakeProgressRef.current = Math.min(
          1,
          wakeProgressRef.current + (dt * 1000) / WAKE_DURATION_MS,
        );
      }

      const current = liveInputsRef.current;
      stepMoodVisualState(visualState, current.mood, dt);

      if (current.animated || current.connecting || current.subagentCount > 0) {
        const boost = current.connecting
          ? 1.15
          : current.activity === "speaking"
            ? 1.5
            : current.activity === "tool" || current.activity === "thinking"
              ? 1.28
              : 0.92;
        time += dt * visualState.speed * boost;
      }

      paintOrb(
        ctx,
        size,
        time,
        visualState,
        current.activity,
        current.muted,
        current.animated,
        current.userSpeaking,
        liveVoiceAudioTelemetry,
        canvasSize,
        current.activeDance,
        now,
        enterProgressRef.current,
        current.connecting,
        wakeProgressRef.current,
        current.subagentCount,
      );
      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);
    return () => {
      window.cancelAnimationFrame(rafId);
    };
  }, [loopActive, size, canvasSize]);

  return (
    <span
      aria-hidden="true"
      className={
        props.className
          ? `pointer-events-none relative inline-flex items-center justify-center overflow-visible ${props.className}`
          : "pointer-events-none relative inline-flex items-center justify-center overflow-visible"
      }
      style={{ width: size, height: size }}
    >
      <canvas
        ref={canvasRef}
        width={canvasSize}
        height={canvasSize}
        className="pointer-events-none absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2"
        style={{ width: canvasSize, height: canvasSize }}
      />
    </span>
  );
}
