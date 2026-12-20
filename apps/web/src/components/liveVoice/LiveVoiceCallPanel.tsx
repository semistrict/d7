import {
  CheckCircle2Icon,
  CornerDownLeftIcon,
  LayoutGridIcon,
  Loader2Icon,
  Maximize2Icon,
  MicIcon,
  MicOffIcon,
  Minimize2Icon,
  MonitorOffIcon,
  MonitorUpIcon,
  SquareIcon,
  VideoIcon,
  VideoOffIcon,
  Volume2Icon,
  VolumeXIcon,
  WrenchIcon,
  XCircleIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { T, useGT } from "gt-react";

import { useClientSettings } from "../../hooks/useSettings";
import { liveVoiceController } from "../../liveVoice/realtimeClient";
import { useLiveVoiceStore } from "../../liveVoice/liveVoiceStore";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { EtherealOrbCanvas } from "./EtherealOrbCanvas";
import { LiveVoiceMicMeter } from "./LiveVoiceMicMeter";

function formatCallDuration(startedAt: number | null, now: number): string {
  if (!startedAt) return "00:00";
  const elapsed = Math.max(0, Math.floor((now - startedAt) / 1000));
  const mins = Math.floor(elapsed / 60);
  const secs = elapsed % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

export function LiveVoiceCallPanel({
  onSendText,
}: {
  readonly onSendText?: (text: string) => void;
} = {}) {
  const gt = useGT();
  const desktopFloatSetting = useClientSettings((settings) => settings.liveVoiceDesktopFloat);
  const desktopFloating =
    typeof window !== "undefined" &&
    Boolean(window.desktopBridge?.liveVoiceOrb) &&
    desktopFloatSetting;
  const phase = useLiveVoiceStore((state) => state.phase);
  const startedAt = useLiveVoiceStore((state) => state.startedAt);
  const model = useLiveVoiceStore((state) => state.model);
  const muted = useLiveVoiceStore((state) => state.muted);
  const speakerMuted = useLiveVoiceStore((state) => state.speakerMuted);
  const videoMode = useLiveVoiceStore((state) => state.videoMode);
  const supportsVideo = useLiveVoiceStore((state) => state.supportsVideo);
  const panelMode = useLiveVoiceStore((state) => state.panelMode);
  const mood = useLiveVoiceStore((state) => state.mood);
  const activeDance = useLiveVoiceStore((state) => state.activeDance);
  const activity = useLiveVoiceStore((state) => state.activity);
  const userSpeaking = useLiveVoiceStore((state) => state.userSpeaking);
  const userSpeechConfirmed = useLiveVoiceStore((state) => state.userSpeechConfirmed);
  const statusHint = useLiveVoiceStore((state) => state.statusHint);
  const transcript = useLiveVoiceStore((state) => state.transcript);
  const compactedUpToSeq = useLiveVoiceStore((state) => state.compactedUpToSeq);
  const visuals = useLiveVoiceStore((state) => state.visuals);
  const activeOrbSubagents = useLiveVoiceStore((state) => state.activeOrbSubagents);
  const orbPosition = useLiveVoiceStore((state) => state.orbPosition);

  const [draft, setDraft] = useState("");
  const [now, setNow] = useState(() => Date.now());
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const videoPreviewRef = useRef<HTMLVideoElement | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- binds the live WebRTC outbound camera or screen MediaStream to the preview video element
  useEffect(() => {
    const videoEl = videoPreviewRef.current;
    if (!videoEl || videoMode === "off") return;
    return liveVoiceController.subscribeVideoStream((stream) => {
      videoEl.srcObject = stream;
      if (stream) {
        void videoEl.play().catch(() => undefined);
      }
    });
  }, [videoMode]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to a 1-second timer to advance the visible call duration clock while the panel is open
  useEffect(() => {
    if (panelMode === "collapsed" || !startedAt) return;
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [panelMode, startedAt]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the transcript DOM scroll container pinned to the latest entry
  useEffect(() => {
    const el = scrollRef.current;
    if (el && transcript.length >= 0) {
      el.scrollTop = el.scrollHeight;
    }
  }, [transcript.length]);

  if (desktopFloating || panelMode === "collapsed") {
    return null;
  }

  const isPhone = panelMode === "phone";
  const viewportW = window.innerWidth;
  const viewportH = window.innerHeight;
  const panelWidth = isPhone ? 400 : 352;
  const preferLeft = orbPosition.x > viewportW / 2;
  const placeAbove = orbPosition.y > viewportH * 0.48;
  const orbHalf = 48;
  const verticalClearance = orbHalf + 12;

  const rawLeft = preferLeft ? orbPosition.x + orbHalf - panelWidth : orbPosition.x - orbHalf;
  const left = isPhone
    ? Math.max(16, (viewportW - panelWidth) / 2)
    : Math.min(Math.max(16, rawLeft), Math.max(16, viewportW - panelWidth - 16));

  const verticalStyle: React.CSSProperties = isPhone
    ? {
        top: Math.max(48, (viewportH - 520) / 2),
        maxHeight: "min(560px, calc(100vh - 80px))",
      }
    : placeAbove
      ? {
          bottom: Math.min(
            Math.max(16, viewportH - (orbPosition.y - verticalClearance)),
            Math.max(16, viewportH - 180),
          ),
          maxHeight: Math.min(420, Math.max(200, orbPosition.y - verticalClearance - 16)),
        }
      : {
          top: Math.min(orbPosition.y + verticalClearance, Math.max(16, viewportH - 220)),
          maxHeight: Math.min(
            420,
            Math.max(200, viewportH - (orbPosition.y + verticalClearance) - 16),
          ),
        };

  const handleSubmitText = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmed = draft.trim();
    if (!trimmed) return;
    if (onSendText) {
      onSendText(trimmed);
      setDraft("");
    } else if (liveVoiceController.sendTextMessage(trimmed)) {
      setDraft("");
    }
  };

  return (
    <div
      data-live-voice-root
      role="dialog"
      aria-label={gt`Orb`}
      className="fixed z-96 flex flex-col overflow-hidden rounded-2xl border border-border/80 bg-popover/95 text-popover-foreground shadow-2xl backdrop-blur-xl"
      style={{
        left,
        ...verticalStyle,
        width: panelWidth,
        maxWidth: "calc(100vw - 32px)",
      }}
    >
      <div className="flex items-center justify-between gap-2 border-b border-border/70 px-3.5 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <span className="size-2 shrink-0 rounded-full bg-success" />
          <span className="truncate text-xs font-semibold">
            <T>Orb</T>
          </span>
          <span className="font-mono text-2xs text-muted-foreground tabular-nums">
            {formatCallDuration(startedAt, now)}
          </span>
          {model ? <Badge variant="outline">{model}</Badge> : null}
        </div>
        <div className="flex items-center gap-0.5">
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label={isPhone ? gt`Compact view` : gt`Expanded view`}
            onClick={() => useLiveVoiceStore.getState().setPanelMode(isPhone ? "drawer" : "phone")}
          >
            {isPhone ? (
              <Minimize2Icon className="size-3.5" />
            ) : (
              <Maximize2Icon className="size-3.5" />
            )}
          </Button>
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label={gt`Collapse Orb`}
            onClick={() => useLiveVoiceStore.getState().setPanelMode("collapsed")}
          >
            <XIcon className="size-3.5" />
          </Button>
        </div>
      </div>

      {isPhone ? (
        <div className="flex flex-col items-center justify-center overflow-hidden border-b border-border/60 bg-muted/20 px-4 py-6">
          <EtherealOrbCanvas
            size={140}
            mood={mood}
            activity={activity}
            muted={muted}
            animated={phase === "active" || phase === "connecting"}
            connecting={phase === "connecting"}
            userSpeaking={userSpeaking}
            activeDance={activeDance}
            subagentCount={activeOrbSubagents.length}
          />
          <div className="mt-2 text-xs font-medium text-muted-foreground">
            {statusHint ??
              (phase === "connecting"
                ? gt`Manifesting...`
                : muted
                  ? gt`Microphone muted`
                  : userSpeaking
                    ? userSpeechConfirmed
                      ? gt`Speech detected`
                      : gt`Hearing you…`
                    : activity === "speaking"
                      ? gt`Speaking…`
                      : activity === "tool"
                        ? gt`Working in workspace…`
                        : activity === "thinking"
                          ? gt`Thinking…`
                          : gt`Listening…`)}
          </div>
        </div>
      ) : null}

      {videoMode !== "off" ? (
        <div className="relative flex items-center gap-2.5 border-b border-border/60 bg-muted/25 px-3 py-2">
          <video
            ref={videoPreviewRef}
            autoPlay
            muted
            playsInline
            className="h-14 w-24 shrink-0 rounded-md border border-border/70 bg-black object-cover"
          />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
              <span className="size-1.5 shrink-0 rounded-full bg-success" />
              <span>{videoMode === "screen" ? gt`Sharing screen` : gt`Live camera`}</span>
            </div>
            <p className="text-2xs text-muted-foreground">
              <T>Orb can see this live while you talk.</T>
            </p>
          </div>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            aria-label={gt`Stop video`}
            onClick={() => void liveVoiceController.setVideoMode("off")}
          >
            <XIcon className="size-3.5" />
          </Button>
        </div>
      ) : null}

      {activeOrbSubagents.length > 0 ? (
        <div className="flex flex-col gap-1.5 border-b border-border/60 bg-muted/25 px-3 py-2">
          {activeOrbSubagents.map((run) => (
            <div
              key={run.runId}
              className="flex items-center gap-2 rounded-lg border border-border/60 bg-background/70 px-2.5 py-1.5 text-2xs"
            >
              <Loader2Icon className="size-3 shrink-0 animate-spin text-primary" />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  <span className="truncate font-medium text-foreground">{run.label}</span>
                  <Badge variant="outline" className="shrink-0">
                    {run.providerName}
                  </Badge>
                </div>
                <div className="truncate text-muted-foreground">{run.statusText}</div>
              </div>
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label={gt`Stop mini-orb subagent`}
                onClick={() => void liveVoiceController.cancelOrbSubagentRun(run.runId)}
              >
                <SquareIcon className="size-2.5 fill-current" />
              </Button>
            </div>
          ))}
        </div>
      ) : null}

      {visuals.length > 0 ? (
        <div className="flex items-center gap-1.5 overflow-x-auto border-b border-border/60 px-3 py-1.5">
          <LayoutGridIcon className="size-3 shrink-0 text-primary" />
          {visuals.map((visual) => (
            <Button
              key={visual.id}
              type="button"
              size="xs"
              variant="ghost"
              onClick={() => useLiveVoiceStore.getState().selectVisual(visual.id)}
            >
              <span className="max-w-28 truncate">{visual.title}</span>
            </Button>
          ))}
        </div>
      ) : null}

      <div
        ref={scrollRef}
        className="flex min-h-28 flex-1 flex-col gap-2 overflow-y-auto px-3.5 py-3"
      >
        {compactedUpToSeq > 0 ? (
          <div className="mb-1 flex items-center justify-center">
            <span className="rounded-full border border-border/60 bg-muted/40 px-2.5 py-0.5 text-2xs text-muted-foreground">
              <T>Earlier conversation compacted into memory</T>
            </span>
          </div>
        ) : null}
        {transcript.length === 0 ? (
          <p className="py-4 text-center text-xs text-muted-foreground">
            <T>
              Speak naturally: ask me to explore files, explain with a diagram, scroll around, or
              kick off an agent thread.
            </T>
          </p>
        ) : (
          transcript.map((entry) => {
            if (entry.kind === "tool") {
              return (
                <div
                  key={entry.id}
                  className="flex items-center gap-2 rounded-lg border border-border/60 bg-muted/35 px-2.5 py-1.5 text-2xs"
                >
                  <WrenchIcon className="size-3 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1 truncate font-mono text-foreground">
                    {entry.summary}
                  </span>
                  {entry.status === "running" ? (
                    <Loader2Icon className="size-3 shrink-0 animate-spin text-primary" />
                  ) : entry.status === "done" ? (
                    <CheckCircle2Icon className="size-3 shrink-0 text-success" />
                  ) : (
                    <XCircleIcon className="size-3 shrink-0 text-destructive" />
                  )}
                </div>
              );
            }

            const isUser = entry.kind === "user";
            return (
              <div
                key={entry.id}
                className={
                  isUser
                    ? "ml-6 self-end rounded-2xl rounded-br-sm bg-primary px-3 py-1.5 text-xs text-primary-foreground"
                    : "mr-6 self-start rounded-2xl rounded-bl-sm bg-muted/60 px-3 py-1.5 text-xs text-foreground"
                }
              >
                {entry.text}
              </div>
            );
          })
        )}
      </div>

      <form
        onSubmit={handleSubmitText}
        className="flex items-center gap-1.5 border-t border-border/70 px-3 py-2"
      >
        <Input
          size="sm"
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          placeholder={gt`Type a note…`}
          aria-label={gt`Send a text message to Orb`}
        />
        <Button
          type="submit"
          size="icon-sm"
          variant="ghost"
          aria-label={gt`Send`}
          disabled={!draft.trim()}
        >
          <CornerDownLeftIcon className="size-3.5" />
        </Button>
      </form>

      <div className="flex items-center justify-between gap-2 border-t border-border/70 bg-muted/20 px-3 py-2">
        <div className="flex items-center gap-1.5">
          <Button
            type="button"
            size="sm"
            variant={muted ? "destructive" : "secondary"}
            aria-label={muted ? gt`Unmute microphone` : gt`Mute microphone`}
            onClick={() => liveVoiceController.toggleMute()}
          >
            {muted ? <MicOffIcon className="size-3.5" /> : <MicIcon className="size-3.5" />}
            <span>{muted ? gt`Muted` : gt`Mic`}</span>
            <LiveVoiceMicMeter active={phase === "active"} muted={muted} speaking={userSpeaking} />
          </Button>
          {userSpeaking && !muted ? (
            <span className="flex items-center gap-1 text-2xs font-medium text-success">
              <span className="size-1.5 rounded-full bg-success" />
              {userSpeechConfirmed ? gt`Heard` : gt`Hearing you`}
            </span>
          ) : null}
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            aria-label={speakerMuted ? gt`Unmute assistant audio` : gt`Mute assistant audio`}
            onClick={() => liveVoiceController.toggleSpeakerMuted()}
          >
            {speakerMuted ? (
              <VolumeXIcon className="size-3.5" />
            ) : (
              <Volume2Icon className="size-3.5" />
            )}
          </Button>
          {supportsVideo && phase === "active" ? (
            <>
              <Button
                type="button"
                size="icon-sm"
                variant={videoMode === "screen" ? "secondary" : "ghost"}
                aria-label={
                  videoMode === "screen" ? gt`Stop sharing screen` : gt`Share screen with Orb`
                }
                aria-pressed={videoMode === "screen"}
                onClick={() => void liveVoiceController.toggleScreenShare()}
              >
                {videoMode === "screen" ? (
                  <MonitorOffIcon className="size-3.5 text-success" />
                ) : (
                  <MonitorUpIcon className="size-3.5" />
                )}
              </Button>
              <Button
                type="button"
                size="icon-sm"
                variant={videoMode === "camera" ? "secondary" : "ghost"}
                aria-label={
                  videoMode === "camera" ? gt`Turn off camera` : gt`Share camera with Orb`
                }
                aria-pressed={videoMode === "camera"}
                onClick={() => void liveVoiceController.toggleCamera()}
              >
                {videoMode === "camera" ? (
                  <VideoOffIcon className="size-3.5 text-success" />
                ) : (
                  <VideoIcon className="size-3.5" />
                )}
              </Button>
            </>
          ) : null}
        </div>

        <Button
          type="button"
          size="sm"
          variant="destructive"
          onClick={() => liveVoiceController.stop()}
        >
          <SquareIcon className="size-3 fill-current" />
          <span>
            <T>Stop</T>
          </span>
        </Button>
      </div>
    </div>
  );
}
