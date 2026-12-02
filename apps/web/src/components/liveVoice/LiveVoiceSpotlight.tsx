import { useEffect, useState } from "react";
import { XIcon } from "lucide-react";
import { useGT } from "gt-react";

import { useLiveVoiceStore, type LiveVoiceSpotlightState } from "../../liveVoice/liveVoiceStore";
import { Button } from "../ui/button";

function SpotlightOverlay({ spotlight }: { readonly spotlight: LiveVoiceSpotlightState }) {
  const gt = useGT();
  const [liveRect, setLiveRect] = useState(spotlight.rect);
  const orbPosition = useLiveVoiceStore((state) => state.orbPosition);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to viewport scroll and resize events to keep the spotlight aligned with the target DOM element
  useEffect(() => {
    const updateRect = () => {
      const target = spotlight.targetElement?.deref();
      if (target && target.isConnected) {
        const rect = target.getBoundingClientRect();
        setLiveRect({
          left: rect.left,
          top: rect.top,
          width: rect.width,
          height: rect.height,
        });
      }
    };
    window.addEventListener("resize", updateRect);
    window.addEventListener("scroll", updateRect, true);
    return () => {
      window.removeEventListener("resize", updateRect);
      window.removeEventListener("scroll", updateRect, true);
    };
  }, [spotlight]);

  const calloutWidth = 280;
  const orbOnRight = orbPosition.x >= liveRect.left + liveRect.width / 2;
  const maxRightBeforeOrb = orbOnRight
    ? Math.max(calloutWidth + 12, orbPosition.x - 62)
    : window.innerWidth - 12;
  const minLeftAfterOrb = orbOnRight
    ? 12
    : Math.min(window.innerWidth - calloutWidth - 12, orbPosition.x + 62);
  const calloutLeft = Math.min(
    Math.max(minLeftAfterOrb, liveRect.left),
    Math.max(12, maxRightBeforeOrb - calloutWidth),
  );
  const calloutTop =
    liveRect.top > 92
      ? liveRect.top - 78
      : Math.min(window.innerHeight - 84, liveRect.top + liveRect.height + 16);

  return (
    <>
      <div
        className="live-voice-spotlight-ring fixed rounded-xl border-2 border-primary bg-primary/10 transition-all duration-300"
        style={{
          left: Math.max(4, liveRect.left - 6),
          top: Math.max(4, liveRect.top - 6),
          width: liveRect.width + 12,
          height: liveRect.height + 12,
        }}
      />
      <div
        className="pointer-events-auto fixed flex max-w-xs items-start gap-2 rounded-xl border border-primary/40 bg-popover/95 px-3 py-2 text-popover-foreground shadow-xl backdrop-blur-md transition-all duration-300"
        style={{
          left: calloutLeft,
          top: calloutTop,
        }}
      >
        <div className="min-w-0 flex-1">
          <div className="truncate text-xs font-medium">{spotlight.label}</div>
          {spotlight.sublabel ? (
            <div className="mt-0.5 line-clamp-2 text-2xs text-muted-foreground">
              {spotlight.sublabel}
            </div>
          ) : null}
        </div>
        <Button
          type="button"
          size="icon-xs"
          variant="ghost"
          aria-label={gt("Dismiss highlight")}
          onClick={() => useLiveVoiceStore.getState().setSpotlight(null)}
        >
          <XIcon className="size-3" />
        </Button>
      </div>
    </>
  );
}

export function LiveVoiceSpotlight() {
  const spotlight = useLiveVoiceStore((state) => state.spotlight);
  const ripple = useLiveVoiceStore((state) => state.ripple);

  return (
    <div data-live-voice-root className="pointer-events-none fixed inset-0 z-90">
      {spotlight ? <SpotlightOverlay key={spotlight.id} spotlight={spotlight} /> : null}

      {ripple ? (
        <div
          key={ripple.id}
          className="live-voice-ripple fixed size-10 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-primary bg-primary/20"
          style={{ left: ripple.x, top: ripple.y }}
        />
      ) : null}
    </div>
  );
}
