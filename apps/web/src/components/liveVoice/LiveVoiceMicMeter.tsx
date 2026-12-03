import { useEffect, useRef } from "react";

import { liveVoiceAudioTelemetry } from "../../liveVoice/liveVoiceStore";

const BAR_WEIGHTS = [0.55, 0.85, 1, 0.8, 0.5] as const;

/**
 * Real-time 5-bar mic input meter driven directly from high-frequency audio telemetry.
 * Runs a requestAnimationFrame loop only while active and unmuted so idle renders cost zero GPU.
 */
export function LiveVoiceMicMeter({
  active,
  muted,
  speaking,
}: {
  readonly active: boolean;
  readonly muted: boolean;
  readonly speaking: boolean;
}) {
  const barRefs = useRef<Array<HTMLSpanElement | null>>([]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- updates imperative bar transforms from audio telemetry during active voice calls
  useEffect(() => {
    const bars = barRefs.current;
    if (!active || muted) {
      for (const bar of bars) {
        if (bar) bar.style.transform = "scaleY(0.22)";
      }
      return;
    }

    let rafId = 0;
    const tick = (now: number) => {
      const level = liveVoiceAudioTelemetry.inputLevel;
      const t = now * 0.012;
      for (let i = 0; i < BAR_WEIGHTS.length; i++) {
        const bar = barRefs.current[i];
        if (!bar) continue;
        const weight = BAR_WEIGHTS[i] ?? 0.6;
        const ripple = 0.85 + Math.sin(t + i * 1.15) * 0.15;
        const scale = Math.min(1, Math.max(0.2, 0.2 + level * weight * ripple * 1.15));
        bar.style.transform = `scaleY(${scale.toFixed(3)})`;
      }
      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);
    return () => {
      window.cancelAnimationFrame(rafId);
    };
  }, [active, muted]);

  return (
    <span
      aria-hidden="true"
      className="inline-flex h-3.5 items-center gap-0.5 px-0.5"
      data-testid="live-voice-mic-meter"
    >
      {BAR_WEIGHTS.map((weight, index) => (
        <span
          key={weight}
          ref={(el) => {
            barRefs.current[index] = el;
          }}
          className={
            muted
              ? "h-full w-0.5 origin-center rounded-full bg-muted-foreground/30"
              : speaking
                ? "h-full w-0.5 origin-center rounded-full bg-success transition-colors"
                : "h-full w-0.5 origin-center rounded-full bg-primary/70 transition-colors"
          }
          style={{ transform: "scaleY(0.22)" }}
        />
      ))}
    </span>
  );
}
