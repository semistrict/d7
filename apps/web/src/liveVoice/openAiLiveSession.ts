/* oxlint-disable t3code/no-untranslated-copy -- OpenAI GPT-Live protocol strings and internal context notes are not user-facing UI copy */
import { liveVoiceAudioTelemetry, resetLiveVoiceAudioTelemetry } from "./liveVoiceStore";

export type OpenAiLiveVideoMode = "off" | "camera" | "screen";

export interface OpenAiLiveToolCall {
  readonly callId: string;
  readonly name: string;
  readonly argumentsJson: string;
  readonly delegationId: string | null;
}

export interface OpenAiLiveToolCompletion {
  readonly callId: string;
  readonly outputJson: string;
  readonly previewImage?: {
    readonly dataUrl: string;
    readonly caption: string;
  };
}

export interface OpenAiLiveCallbacks {
  readonly onReady: (sessionId: string | null) => void;
  readonly onError: (message: string) => void;
  readonly onServerError?: (code: string | undefined, message: string) => void;
  readonly onClose: (reason?: string) => void;
  readonly onAssistantAudioActivity: (speaking: boolean) => void;
  readonly onUserSpeechChange: (speaking: boolean, confirmed?: boolean) => void;
  readonly onUserTranscriptDelta: (turnId: string, delta: string) => void;
  readonly onUserTranscriptFinalized: (turnId: string, fullText: string) => void;
  readonly onAssistantTranscriptDelta: (turnId: string, delta: string) => void;
  readonly onAssistantTranscriptFinalized: (turnId: string, fullText: string) => void;
  readonly onDelegationStateChange: (active: boolean, statusHint: string | null) => void;
  readonly onToolCall: (call: OpenAiLiveToolCall) => void;
  readonly onVideoStateChange: (mode: OpenAiLiveVideoMode, stream: MediaStream | null) => void;
  readonly onLog?: (
    level: "info" | "warn" | "error",
    event: string,
    detail?: Record<string, unknown>,
  ) => void;
}

interface LiveServerEventEnvelope {
  readonly type: string;
  readonly event_id?: string;
  readonly client_event_id?: string;
  readonly delta?: string;
  readonly start_ms?: number;
  readonly end_ms?: number;
  readonly offset_ms?: number;
  readonly reason?: string;
  readonly delegation_id?: string | null;
  readonly session?: {
    readonly id?: string;
    readonly model?: string;
    readonly speech_eagerness?: string;
    readonly audio?: { readonly output?: { readonly voice?: string } };
    readonly delegation?: { readonly type?: string };
  };
  readonly delegation?: {
    readonly id?: string;
    readonly target?: string;
    readonly type?: string;
    readonly response_id?: string;
  };
  readonly event?: Record<string, unknown>;
  readonly usage?: {
    readonly seconds?: number;
    readonly active_seconds?: number;
    readonly paused_seconds?: number;
  };
  readonly context_window?: {
    readonly usage_ratio?: number;
  };
  readonly error?: {
    readonly code?: string;
    readonly message?: string;
    readonly param?: string;
    readonly type?: string;
    readonly client_event_id?: string;
  };
}

interface ActiveResponseStep {
  readonly id: string;
  completed: boolean;
  readonly pendingCallIds: Set<string>;
  readonly completedOutputs: Array<OpenAiLiveToolCompletion>;
}

// OpenAI Live append events (commentary, thinking, instructions) enforce a 500-token cap.
const MAX_LIVE_APPEND_CHARS = 1600;
const TRANSCRIPT_TURN_GAP_MS = 2_200;
const USER_TRANSCRIPT_IDLE_FINALIZE_MS = 1_400;
const ASSISTANT_TRANSCRIPT_IDLE_FINALIZE_MS = 1_200;
const ASSISTANT_AUDIO_QUIET_HOLD_MS = 480;

export function clampLiveAppendContent(content: string): string {
  const normalized = content.trim();
  if (normalized.length <= MAX_LIVE_APPEND_CHARS) return normalized;
  return `${normalized.slice(0, MAX_LIVE_APPEND_CHARS - 1).trimEnd()}…`;
}

function preferH264VideoCodecs(transceiver: RTCRtpTransceiver): void {
  if (typeof transceiver.setCodecPreferences !== "function") return;
  const capabilities =
    typeof RTCRtpSender !== "undefined" && typeof RTCRtpSender.getCapabilities === "function"
      ? RTCRtpSender.getCapabilities("video")
      : null;
  if (!capabilities || capabilities.codecs.length === 0) return;

  const h264: Array<RTCRtpCodec> = [];
  const other: Array<RTCRtpCodec> = [];
  for (const codec of capabilities.codecs) {
    if (codec.mimeType.toLowerCase() === "video/h264") {
      h264.push(codec);
    } else {
      other.push(codec);
    }
  }
  if (h264.length === 0) return;
  try {
    transceiver.setCodecPreferences([...h264, ...other]);
  } catch {
    // Keep browser defaults if setCodecPreferences rejects the list.
  }
}

export class OpenAiLiveTransport {
  private pc: RTCPeerConnection | null = null;
  private dc: RTCDataChannel | null = null;
  private audioSender: RTCRtpSender | null = null;
  private videoSender: RTCRtpSender | null = null;
  private micStream: MediaStream | null = null;
  private micInitPromise: Promise<void> | null = null;
  private videoStream: MediaStream | null = null;
  private videoMode: OpenAiLiveVideoMode = "off";
  private remoteAudioEl: HTMLAudioElement | null = null;
  private remoteAudioCloneStream: MediaStream | null = null;
  private audioContext: AudioContext | null = null;
  private inputAnalyser: AnalyserNode | null = null;
  private outputAnalyser: AnalyserNode | null = null;
  private analyserFrameId: number | null = null;

  private callbacks: OpenAiLiveCallbacks | null = null;
  private muted = false;
  private serverInputMuted = false;
  private speakerMuted = false;
  private supportsVideo = false;
  private ready = false;
  private closed = false;
  private sessionId: string | null = null;
  private readyFallbackTimer: ReturnType<typeof setTimeout> | null = null;

  private readonly sessionKey = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  private userTurnCounter = 0;
  private currentUserTurnId: string | null = null;
  private currentUserText = "";
  private lastUserEndMs: number | null = null;
  private userFinalizeTimer: ReturnType<typeof setTimeout> | null = null;

  private assistantTurnCounter = 0;
  private currentAssistantTurnId: string | null = null;
  private currentAssistantText = "";
  private lastAssistantEndMs: number | null = null;
  private lastAssistantTranscriptAtMs = 0;
  private assistantFinalizeTimer: ReturnType<typeof setTimeout> | null = null;
  private assistantAudioSpeaking = false;
  private lastAssistantAudioAtMs = 0;

  private activeSteps = new Map<string, ActiveResponseStep>();
  private latestStepId: string | null = null;
  private stepIdByCallId = new Map<string, string>();
  private seenCallIds = new Set<string>();
  private syntheticStepCounter = 0;
  private clientEventCounter = 0;

  public get isReady(): boolean {
    return this.ready && !this.closed;
  }

  public get isAssistantSpeaking(): boolean {
    return this.assistantAudioSpeaking;
  }

  public get currentVideoMode(): OpenAiLiveVideoMode {
    return this.videoMode;
  }

  public get currentVideoStream(): MediaStream | null {
    return this.videoStream;
  }

  public get canSendVideo(): boolean {
    return this.supportsVideo && this.videoSender !== null && !this.closed;
  }

  /**
   * Prepare the WebRTC PeerConnection, audio track, optional H.264 sendonly video transceiver,
   * and `oai-events` data channel, returning the local SDP offer to POST to `/v1/live/sessions`.
   */
  public async prepareOffer(options: {
    readonly muted: boolean;
    readonly speakerMuted: boolean;
    readonly enableVideo: boolean;
    readonly callbacks: OpenAiLiveCallbacks;
  }): Promise<string> {
    this.muted = options.muted;
    this.speakerMuted = options.speakerMuted;
    this.supportsVideo = options.enableVideo;
    this.callbacks = options.callbacks;

    let micStream: MediaStream | null = null;
    if (!this.muted) {
      micStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
      if (this.closed) {
        micStream.getTracks().forEach((track) => track.stop());
        throw new Error("Live session closed during microphone setup.");
      }
      this.micStream = micStream;
    }

    const pc = new RTCPeerConnection();
    this.pc = pc;

    const audioEl = document.createElement("audio");
    audioEl.autoplay = true;
    audioEl.muted = this.speakerMuted;
    audioEl.style.display = "none";
    document.body.appendChild(audioEl);
    this.remoteAudioEl = audioEl;

    const audioCtx = new AudioContext();
    this.audioContext = audioCtx;
    if (micStream) {
      this.attachMicAnalyser(audioCtx, micStream);
    }

    pc.ontrack = (event) => {
      if (this.closed) return;
      const remoteStream = event.streams[0];
      if (!remoteStream) return;
      audioEl.srcObject = remoteStream;
      void audioEl.play().catch(() => undefined);
      // Clone the remote stream for telemetry so Chromium's WebRTC AEC reference on audioEl stays intact.
      if (this.audioContext) {
        if (this.remoteAudioCloneStream) {
          this.remoteAudioCloneStream.getTracks().forEach((track) => track.stop());
        }
        const clone = remoteStream.clone();
        this.remoteAudioCloneStream = clone;
        const outputSource = this.audioContext.createMediaStreamSource(clone);
        const outputAnalyser = this.audioContext.createAnalyser();
        outputAnalyser.fftSize = 256;
        outputAnalyser.smoothingTimeConstant = 0.68;
        outputSource.connect(outputAnalyser);
        this.outputAnalyser = outputAnalyser;
      }
    };

    pc.onconnectionstatechange = () => {
      if (this.closed) return;
      this.callbacks?.onLog?.("info", "openai.live.pcState", { state: pc.connectionState });
      if (pc.connectionState === "failed" || pc.connectionState === "disconnected") {
        this.callbacks?.onError("Live Voice connection dropped.");
      }
    };

    // Keep mic disabled until `session.started` arrives over `oai-events`.
    if (micStream) {
      for (const track of micStream.getAudioTracks()) {
        track.enabled = false;
        this.audioSender = pc.addTrack(track, micStream);
      }
    } else {
      const audioTransceiver = pc.addTransceiver("audio", { direction: "sendrecv" });
      this.audioSender = audioTransceiver.sender;
    }

    // Pre-negotiate an H.264 sendonly video transceiver for GPT-Live-1.2 full-duplex vision
    // without prompting for camera/screen permissions until the user opts in mid-call.
    if (options.enableVideo) {
      const videoTransceiver = pc.addTransceiver("video", { direction: "sendonly" });
      preferH264VideoCodecs(videoTransceiver);
      this.videoSender = videoTransceiver.sender;
    }

    const dc = pc.createDataChannel("oai-events");
    this.dc = dc;
    dc.addEventListener("open", () => {
      if (this.closed) return;
      this.callbacks?.onLog?.("info", "openai.live.dcOpen");
      this.readyFallbackTimer = setTimeout(() => {
        this.readyFallbackTimer = null;
        if (this.closed || this.ready) return;
        this.callbacks?.onLog?.("warn", "openai.live.sessionStartedFallback");
        this.markSessionReady(this.sessionId);
      }, 2_000);
    });
    dc.addEventListener("message", (event) => {
      if (this.closed || typeof event.data !== "string") return;
      this.handleServerEvent(event.data);
    });
    dc.addEventListener("close", () => {
      if (this.closed) return;
      this.callbacks?.onClose("data_channel_closed");
    });

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    if (!offer.sdp) {
      throw new Error("Browser failed to create a WebRTC offer.");
    }
    return offer.sdp;
  }

  public async applyAnswer(answerSdp: string, sessionId?: string): Promise<void> {
    if (this.closed || !this.pc) return;
    if (sessionId) {
      this.sessionId = sessionId;
    }
    await this.pc.setRemoteDescription({
      type: "answer",
      sdp: answerSdp,
    });
  }

  /**
   * Bind an externally created data channel & callbacks (used by unit tests to exercise the
   * GPT-Live event protocol directly without requiring full WebRTC ICE negotiation).
   */
  public attachDataChannelForTest(
    channel: {
      readonly readyState: RTCDataChannelState;
      send(data: string): void;
      close(): void;
    },
    callbacks: OpenAiLiveCallbacks,
    options?: { readonly enableVideo?: boolean; readonly videoSender?: RTCRtpSender },
  ): void {
    this.dc = channel as RTCDataChannel;
    this.callbacks = callbacks;
    this.supportsVideo = options?.enableVideo ?? false;
    this.videoSender = options?.videoSender ?? null;
  }

  private attachMicAnalyser(audioCtx: AudioContext, stream: MediaStream): void {
    const inputSource = audioCtx.createMediaStreamSource(stream);
    const inputAnalyser = audioCtx.createAnalyser();
    inputAnalyser.fftSize = 256;
    inputAnalyser.smoothingTimeConstant = 0.72;
    inputSource.connect(inputAnalyser);
    this.inputAnalyser = inputAnalyser;
  }

  private async ensureMicCapture(): Promise<void> {
    if (this.closed || this.micStream) return;
    if (this.micInitPromise) {
      await this.micInitPromise;
      return;
    }
    const task = (async () => {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
      if (this.closed) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      this.micStream = stream;
      const track = stream.getAudioTracks()[0] ?? null;
      for (const audioTrack of stream.getAudioTracks()) {
        audioTrack.enabled = this.ready && !this.muted;
      }
      if (this.audioContext) {
        this.attachMicAnalyser(this.audioContext, stream);
      }
      if (this.audioSender && track) {
        await this.audioSender.replaceTrack(track);
      }
    })();
    this.micInitPromise = task;
    try {
      await task;
    } finally {
      if (this.micInitPromise === task) {
        this.micInitPromise = null;
      }
    }
  }

  private nextClientEventId(prefix: string): string {
    this.clientEventCounter += 1;
    return `t3_${prefix}_${this.clientEventCounter}`;
  }

  private sendEvent(payload: Record<string, unknown>): boolean {
    if (this.closed || !this.dc || this.dc.readyState !== "open") return false;
    this.dc.send(JSON.stringify(payload));
    return true;
  }

  private syncServerMuteState(): void {
    if (!this.ready || this.closed) return;
    if (this.muted && !this.serverInputMuted) {
      if (
        this.sendEvent({
          type: "session.input_audio.mute",
          event_id: this.nextClientEventId("mute"),
        })
      ) {
        this.serverInputMuted = true;
      }
    } else if (!this.muted && this.serverInputMuted) {
      if (
        this.sendEvent({
          type: "session.input_audio.unmute",
          event_id: this.nextClientEventId("unmute"),
        })
      ) {
        this.serverInputMuted = false;
      }
    }
  }

  private markSessionReady(sessionId: string | null): void {
    if (this.ready || this.closed) return;
    if (this.readyFallbackTimer !== null) {
      clearTimeout(this.readyFallbackTimer);
      this.readyFallbackTimer = null;
    }
    this.ready = true;
    this.sessionId = sessionId;
    if (this.micStream) {
      for (const track of this.micStream.getAudioTracks()) {
        track.enabled = !this.muted;
      }
    }
    this.syncServerMuteState();
    this.startTelemetryLoop();
    this.callbacks?.onReady(sessionId);
  }

  public setMuted(muted: boolean): void {
    this.muted = muted;
    if (this.micStream) {
      for (const track of this.micStream.getAudioTracks()) {
        track.enabled = this.ready && !muted;
      }
    } else if (!muted && this.pc && this.audioSender && !this.closed) {
      void this.ensureMicCapture().catch((error) => {
        this.callbacks?.onLog?.("warn", "openai.live.micLazyInitFailed", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }
    this.syncServerMuteState();
  }

  public setSpeakerMuted(muted: boolean): void {
    this.speakerMuted = muted;
    if (this.remoteAudioEl) {
      this.remoteAudioEl.muted = muted;
    }
  }

  public async setVideoMode(nextMode: OpenAiLiveVideoMode): Promise<OpenAiLiveVideoMode> {
    if (this.closed) return "off";
    if (nextMode === this.videoMode) return this.videoMode;
    if (nextMode !== "off" && !this.canSendVideo) {
      throw new Error("Live video is only available with GPT-Live 1.2.");
    }

    const previousMode = this.videoMode;
    this.stopLocalVideoTrack();

    if (nextMode === "off") {
      if (this.videoSender) {
        await this.videoSender.replaceTrack(null).catch(() => undefined);
      }
      this.videoMode = "off";
      this.callbacks?.onVideoStateChange("off", null);
      if (previousMode !== "off") {
        this.appendThinking("The user stopped sharing live video.");
      }
      this.callbacks?.onLog?.("info", "openai.live.video.stopped", { from: previousMode });
      return "off";
    }

    let stream: MediaStream;
    try {
      stream =
        nextMode === "camera"
          ? await navigator.mediaDevices.getUserMedia({
              video: {
                width: { ideal: 1280 },
                height: { ideal: 720 },
                frameRate: { ideal: 15, max: 30 },
              },
              audio: false,
            })
          : await navigator.mediaDevices.getDisplayMedia({
              video: {
                frameRate: { ideal: 15, max: 30 },
              },
              audio: false,
            });
    } catch (error) {
      if (previousMode !== "off") {
        if (this.videoSender) {
          await this.videoSender.replaceTrack(null).catch(() => undefined);
        }
        this.videoMode = "off";
        this.callbacks?.onVideoStateChange("off", null);
      }
      throw error;
    }

    if (this.closed || !this.videoSender) {
      stream.getTracks().forEach((track) => track.stop());
      return "off";
    }

    const track = stream.getVideoTracks()[0];
    if (!track) {
      stream.getTracks().forEach((item) => item.stop());
      this.videoMode = "off";
      this.callbacks?.onVideoStateChange("off", null);
      return "off";
    }

    this.videoStream = stream;
    this.videoMode = nextMode;
    await this.videoSender.replaceTrack(track);

    track.addEventListener("ended", () => {
      if (this.closed || this.videoStream !== stream) return;
      this.stopLocalVideoTrack();
      this.videoMode = "off";
      void this.videoSender?.replaceTrack(null).catch(() => undefined);
      this.callbacks?.onVideoStateChange("off", null);
      this.appendThinking("The user stopped sharing live video.");
      this.callbacks?.onLog?.("info", "openai.live.video.trackEnded", { mode: nextMode });
    });

    this.callbacks?.onVideoStateChange(nextMode, stream);
    this.appendThinking(
      nextMode === "camera"
        ? "The user turned on their live camera feed. You can now see them continuously in real time."
        : "The user started sharing their live screen. You can now see their screen continuously in real time.",
    );
    this.callbacks?.onLog?.("info", "openai.live.video.started", { mode: nextMode });
    return nextMode;
  }

  private stopLocalVideoTrack(): void {
    if (!this.videoStream) return;
    for (const track of this.videoStream.getTracks()) {
      track.stop();
    }
    this.videoStream = null;
  }

  public appendCommentary(content: string): boolean {
    const clamped = clampLiveAppendContent(content);
    if (!clamped) return false;
    return this.sendEvent({
      type: "session.commentary.append",
      event_id: this.nextClientEventId("commentary"),
      delegation_id: null,
      content: clamped,
    });
  }

  public appendThinking(content: string): boolean {
    const clamped = clampLiveAppendContent(content);
    if (!clamped) return false;
    return this.sendEvent({
      type: "session.thinking.append",
      event_id: this.nextClientEventId("thinking"),
      delegation_id: null,
      content: clamped,
    });
  }

  public appendInstructions(content: string): boolean {
    const clamped = clampLiveAppendContent(content);
    if (!clamped) return false;
    return this.sendEvent({
      type: "session.instructions.append",
      event_id: this.nextClientEventId("instructions"),
      delegation_id: null,
      content: clamped,
    });
  }

  public sendUserText(text: string): boolean {
    const trimmed = text.trim();
    if (!trimmed || !this.dc || this.dc.readyState !== "open") return false;
    // Keep the live voice model silently aware while routing through the Responses backend
    // so typed notes can trigger tools and produce a spoken + transcribed reply cleanly.
    this.appendThinking(`User typed in Orb panel: ${trimmed}`);
    const itemSent = this.sendEvent({
      type: "response.item.create",
      event_id: this.nextClientEventId("user_text"),
      item: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: trimmed }],
      },
    });
    if (!itemSent) return false;
    return this.sendEvent({
      type: "response.create",
      event_id: this.nextClientEventId("resp_create"),
    });
  }

  public completeToolCall(completion: OpenAiLiveToolCompletion): void {
    if (this.closed) return;
    const stepId = this.stepIdByCallId.get(completion.callId);
    this.stepIdByCallId.delete(completion.callId);
    const step = stepId ? this.activeSteps.get(stepId) : undefined;
    if (!step) {
      // Fallback if step tracking was cleared: still submit the tool output cleanly.
      this.flushToolCompletions([completion]);
      return;
    }
    step.pendingCallIds.delete(completion.callId);
    step.completedOutputs.push(completion);
    this.maybeFlushStepOutputs(step);
  }

  private maybeFlushStepOutputs(step: ActiveResponseStep): void {
    if (!step.completed || step.pendingCallIds.size > 0) return;
    this.activeSteps.delete(step.id);
    if (this.latestStepId === step.id) {
      this.latestStepId = null;
    }
    if (step.completedOutputs.length === 0) return;
    const batch = step.completedOutputs.splice(0);
    this.flushToolCompletions(batch);
  }

  private flushToolCompletions(completions: ReadonlyArray<OpenAiLiveToolCompletion>): void {
    if (this.closed || !this.dc || this.dc.readyState !== "open") return;
    for (const item of completions) {
      this.sendEvent({
        type: "response.item.create",
        event_id: this.nextClientEventId("fn_out"),
        item: {
          type: "function_call_output",
          call_id: item.callId,
          output: item.outputJson,
        },
      });
      if (item.previewImage) {
        this.callbacks?.onLog?.("info", "openai.live.previewImageSent", {
          dataUrlChars: item.previewImage.dataUrl.length,
        });
        this.sendEvent({
          type: "response.item.create",
          event_id: this.nextClientEventId("preview_img"),
          item: {
            type: "message",
            role: "user",
            content: [
              { type: "input_text", text: item.previewImage.caption },
              { type: "input_image", image_url: item.previewImage.dataUrl, detail: "auto" },
            ],
          },
        });
      }
    }
    this.sendEvent({
      type: "response.create",
      event_id: this.nextClientEventId("resp_continue"),
    });
  }

  private getOrCreateStep(preferredId?: string): ActiveResponseStep {
    const id = preferredId ?? this.latestStepId ?? `step-${++this.syntheticStepCounter}`;
    let step = this.activeSteps.get(id);
    if (!step) {
      step = {
        id,
        completed: false,
        pendingCallIds: new Set(),
        completedOutputs: [],
      };
      this.activeSteps.set(id, step);
    }
    this.latestStepId = id;
    return step;
  }

  private finalizeUserTurn(): void {
    if (this.userFinalizeTimer !== null) {
      clearTimeout(this.userFinalizeTimer);
      this.userFinalizeTimer = null;
    }
    const turnId = this.currentUserTurnId;
    const text = this.currentUserText.trim();
    this.currentUserTurnId = null;
    this.currentUserText = "";
    this.lastUserEndMs = null;
    if (turnId && text) {
      this.callbacks?.onUserTranscriptFinalized(turnId, text);
    }
  }

  private finalizeAssistantTurn(): void {
    if (this.assistantFinalizeTimer !== null) {
      clearTimeout(this.assistantFinalizeTimer);
      this.assistantFinalizeTimer = null;
    }
    const turnId = this.currentAssistantTurnId;
    const text = this.currentAssistantText.trim();
    this.currentAssistantTurnId = null;
    this.currentAssistantText = "";
    this.lastAssistantEndMs = null;
    if (turnId && text) {
      this.callbacks?.onAssistantTranscriptFinalized(turnId, text);
    }
  }

  private handleInputTranscriptDelta(delta: string, startMs?: number, endMs?: number): void {
    if (!delta) return;
    if (
      this.currentUserTurnId !== null &&
      this.lastUserEndMs !== null &&
      typeof startMs === "number" &&
      startMs - this.lastUserEndMs > TRANSCRIPT_TURN_GAP_MS
    ) {
      this.finalizeUserTurn();
    }
    if (this.currentUserTurnId === null) {
      this.userTurnCounter += 1;
      this.currentUserTurnId = `live-user-${this.sessionKey}-${this.userTurnCounter}`;
      this.currentUserText = "";
    }
    this.currentUserText += delta;
    if (typeof endMs === "number") {
      this.lastUserEndMs = endMs;
    }
    this.callbacks?.onUserSpeechChange(true, true);
    this.callbacks?.onUserTranscriptDelta(this.currentUserTurnId, delta);

    if (this.userFinalizeTimer !== null) {
      clearTimeout(this.userFinalizeTimer);
    }
    this.userFinalizeTimer = setTimeout(() => {
      this.userFinalizeTimer = null;
      if (this.closed) return;
      this.finalizeUserTurn();
    }, USER_TRANSCRIPT_IDLE_FINALIZE_MS);
  }

  private handleOutputTranscriptDelta(delta: string, startMs?: number, endMs?: number): void {
    if (!delta) return;
    if (
      this.currentAssistantTurnId !== null &&
      this.lastAssistantEndMs !== null &&
      typeof startMs === "number" &&
      startMs - this.lastAssistantEndMs > TRANSCRIPT_TURN_GAP_MS
    ) {
      this.finalizeAssistantTurn();
    }
    if (this.currentAssistantTurnId === null) {
      this.assistantTurnCounter += 1;
      this.currentAssistantTurnId = `live-asst-${this.sessionKey}-${this.assistantTurnCounter}`;
      this.currentAssistantText = "";
    }
    this.currentAssistantText += delta;
    if (typeof endMs === "number") {
      this.lastAssistantEndMs = endMs;
    }
    this.lastAssistantTranscriptAtMs = performance.now();
    if (!this.assistantAudioSpeaking) {
      this.assistantAudioSpeaking = true;
      this.callbacks?.onAssistantAudioActivity(true);
    }
    this.callbacks?.onAssistantTranscriptDelta(this.currentAssistantTurnId, delta);

    if (this.assistantFinalizeTimer !== null) {
      clearTimeout(this.assistantFinalizeTimer);
    }
    this.assistantFinalizeTimer = setTimeout(() => {
      this.assistantFinalizeTimer = null;
      if (this.closed) return;
      this.finalizeAssistantTurn();
    }, ASSISTANT_TRANSCRIPT_IDLE_FINALIZE_MS);
  }

  public handleServerEvent(raw: string): void {
    let event: LiveServerEventEnvelope;
    try {
      event = JSON.parse(raw) as LiveServerEventEnvelope;
    } catch {
      return;
    }

    switch (event.type) {
      case "session.started": {
        const sessionId = event.session?.id ?? this.sessionId;
        this.callbacks?.onLog?.("info", "openai.live.sessionStarted", {
          sessionId,
          model: event.session?.model,
          voice: event.session?.audio?.output?.voice,
          speechEagerness: event.session?.speech_eagerness,
          delegationType: event.session?.delegation?.type,
        });
        this.markSessionReady(sessionId);
        break;
      }
      case "session.updated": {
        this.callbacks?.onLog?.("info", "openai.live.sessionUpdated");
        break;
      }
      case "session.input_audio.muted":
      case "session.input_audio.unmuted": {
        this.callbacks?.onLog?.("info", `openai.live.${event.type}`);
        break;
      }
      case "session.input_transcript.delta": {
        if (typeof event.delta === "string") {
          this.handleInputTranscriptDelta(event.delta, event.start_ms, event.end_ms);
        }
        break;
      }
      case "session.output_transcript.delta": {
        if (typeof event.delta === "string") {
          this.handleOutputTranscriptDelta(event.delta, event.start_ms, event.end_ms);
        }
        break;
      }
      case "session.delegation.created": {
        const delegation = event.delegation;
        this.callbacks?.onLog?.("info", "openai.live.delegationCreated", {
          delegationId: delegation?.id,
          target: delegation?.target,
          responseId: delegation?.response_id,
          offsetMs: event.offset_ms,
        });
        if (delegation?.response_id) {
          this.getOrCreateStep(delegation.response_id);
        }
        this.callbacks?.onDelegationStateChange(true, null);
        break;
      }
      case "response.event": {
        this.handleNestedResponseEvent(event.delegation_id ?? null, event.event);
        break;
      }
      case "session.usage.updated": {
        this.callbacks?.onLog?.("info", "openai.live.usageUpdated", {
          seconds: event.usage?.seconds,
          usageRatio: event.context_window?.usage_ratio,
        });
        break;
      }
      case "session.closed": {
        this.callbacks?.onLog?.("info", "openai.live.sessionClosed", {
          reason: event.reason,
          seconds: event.usage?.seconds,
        });
        this.finalizeUserTurn();
        this.finalizeAssistantTurn();
        this.callbacks?.onClose(event.reason);
        break;
      }
      case "error": {
        const message = event.error?.message;
        const code = event.error?.code;
        this.callbacks?.onLog?.("warn", "openai.live.serverError", {
          code,
          type: event.error?.type,
          param: event.error?.param,
          clientEventId: event.error?.client_event_id ?? event.client_event_id,
          message,
        });
        if (message) {
          this.callbacks?.onServerError?.(code, message);
        }
        break;
      }
      default:
        break;
    }
  }

  private handleNestedResponseEvent(
    delegationId: string | null,
    nested: Record<string, unknown> | undefined,
  ): void {
    if (!nested || typeof nested.type !== "string") return;
    const responseObj =
      nested.response && typeof nested.response === "object"
        ? (nested.response as Record<string, unknown>)
        : null;
    const responseId = typeof responseObj?.id === "string" ? responseObj.id : undefined;

    switch (nested.type) {
      case "response.created": {
        const step = this.getOrCreateStep(responseId);
        this.callbacks?.onLog?.("info", "openai.live.responseCreated", {
          delegationId,
          responseId: step.id,
        });
        this.callbacks?.onDelegationStateChange(true, null);
        break;
      }
      case "response.web_search_call.in_progress":
      case "response.web_search_call.searching": {
        this.callbacks?.onDelegationStateChange(true, "Searching the web…");
        break;
      }
      case "response.output_item.done": {
        const item =
          nested.item && typeof nested.item === "object"
            ? (nested.item as Record<string, unknown>)
            : null;
        if (!item || item.type !== "function_call") break;
        const callId = typeof item.call_id === "string" ? item.call_id : null;
        const name = typeof item.name === "string" ? item.name : null;
        if (!callId || !name || this.seenCallIds.has(callId)) break;
        this.seenCallIds.add(callId);
        const argumentsJson = typeof item.arguments === "string" ? item.arguments : "{}";
        const step = this.getOrCreateStep(responseId);
        step.pendingCallIds.add(callId);
        this.stepIdByCallId.set(callId, step.id);
        this.callbacks?.onToolCall({
          callId,
          name,
          argumentsJson,
          delegationId,
        });
        break;
      }
      case "response.completed":
      case "response.incomplete":
      case "response.failed": {
        const step = responseId
          ? this.activeSteps.get(responseId)
          : this.latestStepId
            ? this.activeSteps.get(this.latestStepId)
            : undefined;
        this.callbacks?.onLog?.("info", "openai.live.responseFinished", {
          type: nested.type,
          delegationId,
          responseId: step?.id ?? responseId,
          pendingToolCalls: step?.pendingCallIds.size ?? 0,
          completedToolCalls: step?.completedOutputs.length ?? 0,
        });
        if (step) {
          step.completed = true;
          const hadTools = step.pendingCallIds.size > 0 || step.completedOutputs.length > 0;
          if (hadTools) {
            this.maybeFlushStepOutputs(step);
          } else {
            this.activeSteps.delete(step.id);
            if (this.latestStepId === step.id) {
              this.latestStepId = null;
            }
            if (this.activeSteps.size === 0) {
              this.callbacks?.onDelegationStateChange(false, null);
            }
          }
        } else if (this.activeSteps.size === 0) {
          this.callbacks?.onDelegationStateChange(false, null);
        }
        break;
      }
      default:
        break;
    }
  }

  private startTelemetryLoop(): void {
    if (typeof window === "undefined" || typeof window.requestAnimationFrame !== "function") return;
    if (this.analyserFrameId !== null) return;

    const inputWave = new Uint8Array(256);
    const outputData = new Uint8Array(128);
    let localSpeechActive = false;
    let lastSpeechMs = 0;

    const sample = () => {
      if (this.closed) return;
      const now = performance.now();

      if (this.inputAnalyser) {
        if (this.muted) {
          liveVoiceAudioTelemetry.inputLevel = 0;
          if (localSpeechActive) {
            localSpeechActive = false;
            this.callbacks?.onUserSpeechChange(false, false);
          }
        } else {
          this.inputAnalyser.getByteTimeDomainData(inputWave);
          let sumSq = 0;
          for (let i = 0; i < inputWave.length; i++) {
            const centered = ((inputWave[i] ?? 128) - 128) / 128;
            sumSq += centered * centered;
          }
          const rms = Math.sqrt(sumSq / inputWave.length);
          const level = Math.min(1, rms * 5.2);
          liveVoiceAudioTelemetry.inputLevel =
            liveVoiceAudioTelemetry.inputLevel * 0.55 + level * 0.45;
          if (rms > 0.022) {
            lastSpeechMs = now;
            if (!localSpeechActive) {
              localSpeechActive = true;
              this.callbacks?.onUserSpeechChange(true);
            }
          } else if (localSpeechActive && now - lastSpeechMs > 550) {
            localSpeechActive = false;
            this.callbacks?.onUserSpeechChange(false);
          }
        }
      }

      if (this.outputAnalyser) {
        this.outputAnalyser.getByteFrequencyData(outputData);
        let bass = 0;
        let mid = 0;
        let treble = 0;
        for (let i = 0; i < 12; i++) bass += outputData[i] ?? 0;
        for (let i = 12; i < 44; i++) mid += outputData[i] ?? 0;
        for (let i = 44; i < 96; i++) treble += outputData[i] ?? 0;
        const nBass = Math.min(1, bass / (12 * 165));
        const nMid = Math.min(1, mid / (32 * 145));
        const nTreble = Math.min(1, treble / (52 * 120));
        liveVoiceAudioTelemetry.bass = liveVoiceAudioTelemetry.bass * 0.55 + nBass * 0.45;
        liveVoiceAudioTelemetry.mid = liveVoiceAudioTelemetry.mid * 0.55 + nMid * 0.45;
        liveVoiceAudioTelemetry.treble = liveVoiceAudioTelemetry.treble * 0.55 + nTreble * 0.45;
        const outputLevel = Math.max(nBass, nMid, nTreble);
        liveVoiceAudioTelemetry.outputLevel = outputLevel;

        if (outputLevel > 0.035) {
          this.lastAssistantAudioAtMs = now;
          if (!this.assistantAudioSpeaking) {
            this.assistantAudioSpeaking = true;
            this.callbacks?.onAssistantAudioActivity(true);
          }
        } else if (
          this.assistantAudioSpeaking &&
          now - this.lastAssistantAudioAtMs > ASSISTANT_AUDIO_QUIET_HOLD_MS &&
          now - this.lastAssistantTranscriptAtMs > ASSISTANT_AUDIO_QUIET_HOLD_MS
        ) {
          this.assistantAudioSpeaking = false;
          this.callbacks?.onAssistantAudioActivity(false);
        }
      }

      this.analyserFrameId = window.requestAnimationFrame(sample);
    };

    this.analyserFrameId = window.requestAnimationFrame(sample);
  }

  public close(): void {
    if (this.closed) return;
    this.finalizeUserTurn();
    this.finalizeAssistantTurn();
    if (this.dc && this.dc.readyState === "open") {
      try {
        this.dc.send(
          JSON.stringify({
            type: "session.close",
            event_id: this.nextClientEventId("close"),
          }),
        );
      } catch {
        // Ignore close-send errors on already closing channels.
      }
    }
    this.closed = true;
    this.ready = false;
    this.assistantAudioSpeaking = false;

    if (this.readyFallbackTimer !== null) {
      clearTimeout(this.readyFallbackTimer);
      this.readyFallbackTimer = null;
    }
    if (this.analyserFrameId !== null && typeof window !== "undefined") {
      window.cancelAnimationFrame(this.analyserFrameId);
      this.analyserFrameId = null;
    }

    this.stopLocalVideoTrack();
    if (this.videoMode !== "off") {
      this.videoMode = "off";
      this.callbacks?.onVideoStateChange("off", null);
    }

    try {
      this.dc?.close();
    } catch {
      // Ignore close errors.
    }
    this.dc = null;
    try {
      this.pc?.close();
    } catch {
      // Ignore close errors.
    }
    this.pc = null;
    this.audioSender = null;
    this.videoSender = null;
    this.micInitPromise = null;

    if (this.micStream) {
      for (const track of this.micStream.getAudioTracks()) {
        track.stop();
      }
      this.micStream = null;
    }
    if (this.remoteAudioCloneStream) {
      for (const track of this.remoteAudioCloneStream.getTracks()) {
        track.stop();
      }
      this.remoteAudioCloneStream = null;
    }
    if (this.remoteAudioEl) {
      this.remoteAudioEl.srcObject = null;
      this.remoteAudioEl.remove();
      this.remoteAudioEl = null;
    }
    if (this.audioContext) {
      void this.audioContext.close().catch(() => undefined);
      this.audioContext = null;
    }
    this.inputAnalyser = null;
    this.outputAnalyser = null;
    this.activeSteps.clear();
    this.stepIdByCallId.clear();
    this.seenCallIds.clear();
    resetLiveVoiceAudioTelemetry();
  }
}
