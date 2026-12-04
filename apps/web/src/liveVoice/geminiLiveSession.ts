/* oxlint-disable t3code/no-untranslated-copy -- protocol strings and inline AudioWorklet code are not user-facing UI copy */
import { liveVoiceAudioTelemetry, resetLiveVoiceAudioTelemetry } from "./liveVoiceStore";

const GEMINI_INPUT_SAMPLE_RATE = 16_000;
const GEMINI_OUTPUT_SAMPLE_RATE = 24_000;
const DEFERRED_TURN_WATCHDOG_MS = 30_000;

const PCM_CAPTURE_WORKLET_SOURCE = `
class Pcm16CaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._buffer = [];
    this._targetRate = 16000;
    this._chunkSamples = 1600;
  }
  process(inputs) {
    const input = inputs[0];
    if (!input || !input[0]) return true;
    const channel = input[0];
    if (sampleRate === this._targetRate) {
      for (let i = 0; i < channel.length; i++) {
        const s = Math.max(-1, Math.min(1, channel[i]));
        this._buffer.push(s < 0 ? Math.round(s * 32768) : Math.round(s * 32767));
      }
    } else {
      const ratio = sampleRate / this._targetRate;
      const outLength = Math.floor(channel.length / ratio);
      for (let i = 0; i < outLength; i++) {
        const pos = i * ratio;
        const idx = Math.floor(pos);
        const frac = pos - idx;
        const a = channel[Math.min(channel.length - 1, idx)];
        const b = channel[Math.min(channel.length - 1, idx + 1)];
        const s = Math.max(-1, Math.min(1, a + (b - a) * frac));
        this._buffer.push(s < 0 ? Math.round(s * 32768) : Math.round(s * 32767));
      }
    }
    while (this._buffer.length >= this._chunkSamples) {
      const slice = this._buffer.splice(0, this._chunkSamples);
      const pcm = new Int16Array(slice);
      this.port.postMessage(pcm.buffer, [pcm.buffer]);
    }
    return true;
  }
}
registerProcessor("t3-pcm16-capture", Pcm16CaptureProcessor);
`;

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const sub = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...sub);
  }
  return btoa(binary);
}

function base64ToInt16Array(base64: string): Int16Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Int16Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.byteLength / 2));
}

function downsampleToInt16(samples: Float32Array, sourceRate: number): ArrayBuffer {
  if (sourceRate === GEMINI_INPUT_SAMPLE_RATE) {
    const out = new Int16Array(samples.length);
    for (let i = 0; i < samples.length; i++) {
      const s = Math.max(-1, Math.min(1, samples[i] ?? 0));
      out[i] = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
    }
    return out.buffer;
  }
  const ratio = sourceRate / GEMINI_INPUT_SAMPLE_RATE;
  const outLength = Math.max(1, Math.floor(samples.length / ratio));
  const out = new Int16Array(outLength);
  for (let i = 0; i < outLength; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const a = samples[Math.min(samples.length - 1, idx)] ?? 0;
    const b = samples[Math.min(samples.length - 1, idx + 1)] ?? 0;
    const s = Math.max(-1, Math.min(1, a + (b - a) * frac));
    out[i] = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
  }
  return out.buffer;
}

function createPreferredAudioContext(sampleRate: number): AudioContext {
  try {
    return new AudioContext({ sampleRate });
  } catch {
    return new AudioContext();
  }
}

interface GeminiFunctionCall {
  readonly id?: string;
  readonly name?: string;
  readonly args?: Record<string, unknown>;
}

interface GeminiTranscription {
  readonly text?: string;
  readonly finished?: boolean;
}

interface GeminiServerMessage {
  readonly setupComplete?: Record<string, unknown>;
  readonly sessionResumptionUpdate?: {
    readonly newHandle?: string;
    readonly resumable?: boolean;
  };
  readonly goAway?: {
    readonly timeLeft?: string;
  };
  readonly voiceActivity?: {
    readonly type?: string;
    readonly audioOffset?: string;
  };
  readonly serverContent?: {
    readonly interrupted?: boolean;
    readonly turnComplete?: boolean;
    readonly generationComplete?: boolean;
    readonly interactionStatus?: string;
    readonly interaction_status?: string;
    readonly inputTranscription?: GeminiTranscription;
    readonly outputTranscription?: GeminiTranscription;
    readonly modelTurn?: {
      readonly parts?: ReadonlyArray<{
        readonly thought?: boolean;
        readonly text?: string;
        readonly inlineData?: {
          readonly mimeType?: string;
          readonly data?: string;
        };
      }>;
    };
  };
  readonly toolCall?: {
    readonly functionCalls?: ReadonlyArray<GeminiFunctionCall>;
  };
  readonly toolCallCancellation?: {
    readonly ids?: ReadonlyArray<string>;
  };
}

export interface GeminiLiveToolCall {
  readonly id: string;
  readonly name: string;
  readonly args: Record<string, unknown>;
}

export interface GeminiLiveHistoryTurn {
  readonly role: "user" | "model";
  readonly text: string;
}

export interface GeminiLiveCallbacks {
  readonly onReady: () => void;
  readonly onError: (message: string) => void;
  readonly onClose: (detail?: { readonly code: number; readonly reason: string }) => void;
  readonly onSpeakingStart: () => void;
  readonly onTurnComplete: () => void;
  readonly onUserSpeechChange: (speaking: boolean, confirmed?: boolean) => void;
  readonly onUserTranscriptDelta: (turnId: string, delta: string) => void;
  readonly onAssistantTranscriptDelta: (turnId: string, delta: string) => void;
  readonly onToolCalls: (calls: ReadonlyArray<GeminiLiveToolCall>) => void;
  readonly onToolCallCancellation?: (ids: ReadonlyArray<string>) => void;
  readonly onSessionResumptionUpdate?: (update: {
    readonly handle: string;
    readonly resumable: boolean;
  }) => void;
  readonly onGoAway?: (timeLeft: string | null) => void;
  readonly onLog?: (
    level: "info" | "warn" | "error",
    event: string,
    detail?: Record<string, unknown>,
  ) => void;
}

function readInteractionIdle(
  serverContent: GeminiServerMessage["serverContent"] | undefined,
): boolean | null {
  if (!serverContent) return null;
  const status = serverContent.interactionStatus ?? serverContent.interaction_status;
  if (typeof status !== "string") return null;
  const upper = status.toUpperCase();
  if (upper === "IDLE" || upper === "REQUIRES_ACTION") return true;
  if (upper === "IN_PROGRESS") return false;
  return null;
}

function summarizeGeminiServerMessage(raw: Record<string, unknown>): Record<string, unknown> {
  const summary: Record<string, unknown> = {
    keys: Object.keys(raw),
  };
  if (raw.setupComplete !== undefined) {
    summary.setupComplete = true;
  }
  if (raw.voiceActivity && typeof raw.voiceActivity === "object") {
    const type = (raw.voiceActivity as { type?: unknown }).type;
    if (typeof type === "string") {
      summary.voiceActivityType = type;
    }
  }
  if (raw.toolCall && typeof raw.toolCall === "object") {
    const calls = (raw.toolCall as { functionCalls?: ReadonlyArray<{ name?: unknown }> })
      .functionCalls;
    summary.toolCallCount = Array.isArray(calls) ? calls.length : 0;
    if (Array.isArray(calls)) {
      summary.toolNames = calls
        .map((c) => (typeof c?.name === "string" ? c.name : "unknown"))
        .slice(0, 16);
    }
  }
  if (raw.toolCallCancellation && typeof raw.toolCallCancellation === "object") {
    const ids = (raw.toolCallCancellation as { ids?: ReadonlyArray<unknown> }).ids;
    summary.cancelledToolCount = Array.isArray(ids) ? ids.length : 0;
  }
  if (raw.serverContent && typeof raw.serverContent === "object") {
    const sc = raw.serverContent as Record<string, unknown>;
    const scSummary: Record<string, unknown> = {
      keys: Object.keys(sc),
    };
    if (typeof sc.turnComplete === "boolean") scSummary.turnComplete = sc.turnComplete;
    if (typeof sc.generationComplete === "boolean") {
      scSummary.generationComplete = sc.generationComplete;
    }
    if (typeof sc.interrupted === "boolean") scSummary.interrupted = sc.interrupted;
    const interactionStatus = sc.interactionStatus ?? sc.interaction_status;
    if (typeof interactionStatus === "string") {
      scSummary.interactionStatus = interactionStatus;
    }
    if (sc.inputTranscription && typeof sc.inputTranscription === "object") {
      const text = (sc.inputTranscription as { text?: unknown }).text;
      scSummary.inputTranscriptionChars = typeof text === "string" ? text.length : 0;
    }
    if (sc.outputTranscription && typeof sc.outputTranscription === "object") {
      const text = (sc.outputTranscription as { text?: unknown }).text;
      scSummary.outputTranscriptionChars = typeof text === "string" ? text.length : 0;
    }
    if (sc.modelTurn && typeof sc.modelTurn === "object") {
      const parts = (sc.modelTurn as { parts?: ReadonlyArray<Record<string, unknown>> }).parts;
      if (Array.isArray(parts)) {
        let audioChunks = 0;
        let textParts = 0;
        for (const part of parts) {
          if (part.inlineData && typeof part.inlineData === "object") audioChunks += 1;
          if (typeof part.text === "string" && part.text.length > 0) textParts += 1;
        }
        scSummary.audioChunks = audioChunks;
        scSummary.textParts = textParts;
      }
    }
    summary.serverContent = scSummary;
  }
  return summary;
}

export class GeminiLiveTransport {
  private ws: WebSocket | null = null;
  private micStream: MediaStream | null = null;
  private captureAudioContext: AudioContext | null = null;
  private outputAudioContext: AudioContext | null = null;
  private inputAnalyser: AnalyserNode | null = null;
  private outputAnalyser: AnalyserNode | null = null;
  private outputGain: GainNode | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private workletUrl: string | null = null;
  private scriptProcessor: ScriptProcessorNode | null = null;
  private activeSources = new Set<AudioBufferSourceNode>();
  private nextPlaybackTime = 0;
  private analyserFrameId: number | null = null;
  private muted = false;
  private speakerMuted = false;
  private closed = false;
  private readonly sessionKey = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  private assistantTurnCounter = 0;
  private currentAssistantTurnId = `gemini-turn-${this.sessionKey}-0`;
  private hasAssistantContentInTurn = false;
  private userTurnCounter = 0;
  private currentUserTurnId = `gemini-user-${this.sessionKey}-0`;
  private hasUserTranscriptInTurn = false;
  private sentAudioChunks = 0;
  private sentAudioChunksSinceStreamStart = 0;
  private receivedAudioChunks = 0;
  private callbacks: GeminiLiveCallbacks | null = null;
  private ready = false;
  private micInitPromise: Promise<void> | null = null;
  private initialHistoryTurns: ReadonlyArray<GeminiLiveHistoryTurn> = [];
  private cancelledToolCallIds = new Set<string>();
  private deferredTurnComplete = false;
  private deferredTurnTimer: ReturnType<typeof setTimeout> | null = null;

  private async ensureMicCapture(): Promise<void> {
    if (this.closed || this.micStream) return;
    if (this.micInitPromise) {
      await this.micInitPromise;
      return;
    }
    const task = (async () => {
      const audioCtx =
        this.captureAudioContext ?? createPreferredAudioContext(GEMINI_INPUT_SAMPLE_RATE);
      this.captureAudioContext = audioCtx;
      if (audioCtx.state === "suspended") {
        await audioCtx.resume().catch(() => undefined);
      }
      if (this.closed) return;
      const micStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          sampleRate: GEMINI_INPUT_SAMPLE_RATE,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1,
        },
      });
      if (this.closed) {
        micStream.getTracks().forEach((track) => track.stop());
        return;
      }
      this.micStream = micStream;
      for (const track of micStream.getAudioTracks()) {
        track.enabled = !this.muted;
      }
      const inputSource = audioCtx.createMediaStreamSource(micStream);
      const inputAnalyser = audioCtx.createAnalyser();
      inputAnalyser.fftSize = 256;
      inputAnalyser.smoothingTimeConstant = 0.72;
      inputSource.connect(inputAnalyser);
      this.inputAnalyser = inputAnalyser;
      await this.setupMicCapture(audioCtx, inputSource);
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

  public async connect(options: {
    readonly websocketUrl: string;
    readonly setupPayloadJson: string;
    readonly muted: boolean;
    readonly speakerMuted: boolean;
    readonly initialHistoryTurns?: ReadonlyArray<GeminiLiveHistoryTurn>;
    readonly callbacks: GeminiLiveCallbacks;
  }): Promise<void> {
    this.muted = options.muted;
    this.speakerMuted = options.speakerMuted;
    this.callbacks = options.callbacks;
    this.initialHistoryTurns = options.initialHistoryTurns ?? [];

    const outputCtx = createPreferredAudioContext(GEMINI_OUTPUT_SAMPLE_RATE);
    this.outputAudioContext = outputCtx;
    if (outputCtx.state === "suspended") {
      await outputCtx.resume().catch(() => undefined);
    }

    const outputGain = outputCtx.createGain();
    outputGain.gain.value = this.speakerMuted ? 0 : 1;
    const outputAnalyser = outputCtx.createAnalyser();
    outputAnalyser.fftSize = 256;
    outputAnalyser.smoothingTimeConstant = 0.68;
    outputGain.connect(outputAnalyser);
    outputAnalyser.connect(outputCtx.destination);
    this.outputGain = outputGain;
    this.outputAnalyser = outputAnalyser;

    if (!this.muted) {
      await this.ensureMicCapture();
      if (this.closed) return;
    }

    const ws = new WebSocket(options.websocketUrl);
    this.ws = ws;

    ws.addEventListener("open", () => {
      if (this.closed) return;
      options.callbacks.onLog?.("info", "gemini.ws.open", {
        captureSampleRate: this.captureAudioContext?.sampleRate ?? null,
        outputSampleRate: outputCtx.sampleRate,
        setupBytes: options.setupPayloadJson.length,
        initialHistoryTurns: this.initialHistoryTurns.length,
      });
      ws.send(options.setupPayloadJson);
    });

    ws.addEventListener("message", (event) => {
      if (this.closed) return;
      if (typeof event.data === "string") {
        this.handleMessage(event.data, options.callbacks);
      } else if (event.data instanceof Blob) {
        void event.data.text().then((text) => {
          if (!this.closed) this.handleMessage(text, options.callbacks);
        });
      }
    });

    ws.addEventListener("error", () => {
      if (this.closed) return;
      options.callbacks.onLog?.("error", "gemini.ws.error", { ready: this.ready });
      options.callbacks.onError("Google Gemini Live WebSocket connection failed.");
    });

    ws.addEventListener("close", (event) => {
      if (this.closed) return;
      options.callbacks.onLog?.(event.wasClean ? "info" : "warn", "gemini.ws.close", {
        code: event.code,
        reason: event.reason,
        wasClean: event.wasClean,
        ready: this.ready,
        sentAudioChunks: this.sentAudioChunks,
        receivedAudioChunks: this.receivedAudioChunks,
      });
      if (!this.ready) {
        options.callbacks.onError(
          event.reason || "Google Gemini Live closed before the session became ready.",
        );
      } else {
        options.callbacks.onClose({ code: event.code, reason: event.reason });
      }
    });
  }

  private async setupMicCapture(
    audioCtx: AudioContext,
    inputSource: MediaStreamAudioSourceNode,
  ): Promise<void> {
    const sendPcmChunk = (buffer: ArrayBuffer) => {
      if (
        this.closed ||
        this.muted ||
        !this.ready ||
        !this.ws ||
        this.ws.readyState !== WebSocket.OPEN
      ) {
        return;
      }
      this.sentAudioChunks += 1;
      this.sentAudioChunksSinceStreamStart += 1;
      if (this.sentAudioChunks === 1) {
        this.callbacks?.onLog?.("info", "gemini.audio.firstChunkSent", {
          bytes: buffer.byteLength,
          sourceSampleRate: audioCtx.sampleRate,
        });
      }
      this.ws.send(
        JSON.stringify({
          realtimeInput: {
            audio: {
              mimeType: `audio/pcm;rate=${GEMINI_INPUT_SAMPLE_RATE}`,
              data: arrayBufferToBase64(buffer),
            },
          },
        }),
      );
    };

    try {
      if (audioCtx.audioWorklet) {
        const blob = new Blob([PCM_CAPTURE_WORKLET_SOURCE], { type: "application/javascript" });
        const url = URL.createObjectURL(blob);
        this.workletUrl = url;
        await audioCtx.audioWorklet.addModule(url);
        const worklet = new AudioWorkletNode(audioCtx, "t3-pcm16-capture");
        const silentGain = audioCtx.createGain();
        silentGain.gain.value = 0;
        worklet.port.onmessage = (event: MessageEvent<ArrayBuffer>) => {
          sendPcmChunk(event.data);
        };
        inputSource.connect(worklet);
        worklet.connect(silentGain);
        silentGain.connect(audioCtx.destination);
        this.workletNode = worklet;
        return;
      }
    } catch {
      // Fall back to ScriptProcessorNode if AudioWorklet is blocked by CSP or unsupported.
    }

    const processor = audioCtx.createScriptProcessor(4096, 1, 1);
    const silentGain = audioCtx.createGain();
    silentGain.gain.value = 0;
    processor.onaudioprocess = (event) => {
      const channel = event.inputBuffer.getChannelData(0);
      sendPcmChunk(downsampleToInt16(channel, audioCtx.sampleRate));
    };
    inputSource.connect(processor);
    processor.connect(silentGain);
    silentGain.connect(audioCtx.destination);
    this.scriptProcessor = processor;
  }

  private clearDeferredTurnTimer(): void {
    if (this.deferredTurnTimer !== null) {
      clearTimeout(this.deferredTurnTimer);
      this.deferredTurnTimer = null;
    }
  }

  private armDeferredTurnTimer(callbacks: GeminiLiveCallbacks): void {
    this.clearDeferredTurnTimer();
    this.deferredTurnTimer = setTimeout(() => {
      this.deferredTurnTimer = null;
      if (this.closed || !this.deferredTurnComplete) return;
      callbacks.onLog?.("warn", "gemini.deferredTurnComplete.timeout");
      this.finalizeAssistantTurn(callbacks);
    }, DEFERRED_TURN_WATCHDOG_MS);
  }

  private rotateAssistantTurn(): void {
    this.hasAssistantContentInTurn = false;
    this.assistantTurnCounter += 1;
    this.currentAssistantTurnId = `gemini-turn-${this.sessionKey}-${this.assistantTurnCounter}`;
  }

  private rotateUserTurn(): void {
    if (!this.hasUserTranscriptInTurn) return;
    this.hasUserTranscriptInTurn = false;
    this.userTurnCounter += 1;
    this.currentUserTurnId = `gemini-user-${this.sessionKey}-${this.userTurnCounter}`;
  }

  private finalizeAssistantTurn(callbacks: GeminiLiveCallbacks): void {
    this.deferredTurnComplete = false;
    this.clearDeferredTurnTimer();
    this.rotateAssistantTurn();
    callbacks.onTurnComplete();
  }

  private handleMessage(raw: string, callbacks: GeminiLiveCallbacks): void {
    let message: GeminiServerMessage;
    try {
      message = JSON.parse(raw) as GeminiServerMessage;
    } catch {
      callbacks.onLog?.("warn", "gemini.ws.unparseableMessage", { bytes: raw.length });
      return;
    }

    const rawObj = message as unknown as Record<string, unknown>;
    const topKeys = Object.keys(rawObj);
    const isEmptyKeepalive =
      topKeys.length === 0 ||
      (topKeys.length === 1 &&
        topKeys[0] === "serverContent" &&
        Object.keys((message.serverContent ?? {}) as Record<string, unknown>).length === 0);
    const partsForAudioOnlyCheck = message.serverContent?.modelTurn?.parts;
    const isPureAudioFrame =
      Boolean(partsForAudioOnlyCheck && partsForAudioOnlyCheck.length > 0) &&
      partsForAudioOnlyCheck!.every((part) => Boolean(part.inlineData?.data) && !part.text) &&
      !message.setupComplete &&
      !message.toolCall &&
      !message.toolCallCancellation &&
      !message.voiceActivity &&
      !message.serverContent?.interrupted &&
      !message.serverContent?.turnComplete &&
      !message.serverContent?.interactionStatus &&
      !message.serverContent?.interaction_status &&
      !message.serverContent?.inputTranscription &&
      !message.serverContent?.outputTranscription;
    if (!isPureAudioFrame && !isEmptyKeepalive) {
      callbacks.onLog?.("info", "gemini.ws.message", summarizeGeminiServerMessage(rawObj));
    }

    if (this.deferredTurnComplete) {
      this.armDeferredTurnTimer(callbacks);
    }

    if (message.voiceActivity?.type === "ACTIVITY_START") {
      callbacks.onUserSpeechChange(true, true);
    } else if (message.voiceActivity?.type === "ACTIVITY_END") {
      callbacks.onUserSpeechChange(false, false);
    }

    if (message.setupComplete && !this.ready) {
      // In historyConfig.initialHistoryInClientContent mode, seed prior turns and
      // transition into live realtime input before exposing the session as ready.
      if (this.initialHistoryTurns.length > 0 && this.ws && this.ws.readyState === WebSocket.OPEN) {
        const turns = this.initialHistoryTurns.map((turn) => ({
          role: turn.role,
          parts: [{ text: turn.text }],
        }));
        this.ws.send(
          JSON.stringify({
            clientContent: {
              turns,
              turnComplete: true,
            },
          }),
        );
        this.ws.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }));
        callbacks.onLog?.("info", "gemini.seededHistory", { count: turns.length });
      }
      this.ready = true;
      this.startTelemetryLoop();
      callbacks.onReady();
      return;
    }

    if (message.sessionResumptionUpdate?.newHandle) {
      const resumable = message.sessionResumptionUpdate.resumable === true;
      callbacks.onLog?.("info", "gemini.sessionResumption.updated", { resumable });
      callbacks.onSessionResumptionUpdate?.({
        handle: message.sessionResumptionUpdate.newHandle,
        resumable,
      });
    }

    if (message.goAway) {
      const timeLeft = message.goAway.timeLeft ?? null;
      callbacks.onLog?.("warn", "gemini.goAway", { timeLeft });
      callbacks.onGoAway?.(timeLeft);
    }

    if (message.toolCallCancellation?.ids && message.toolCallCancellation.ids.length > 0) {
      const cancelledIds = message.toolCallCancellation.ids.filter(
        (id): id is string => typeof id === "string" && id.length > 0,
      );
      for (const id of cancelledIds) {
        this.cancelledToolCallIds.add(id);
      }
      if (cancelledIds.length > 0) {
        callbacks.onToolCallCancellation?.(cancelledIds);
      }
    }

    const sc = message.serverContent;
    const interactionIdle = readInteractionIdle(sc);

    if (sc?.interrupted) {
      this.clearPlaybackQueue();
      this.deferredTurnComplete = false;
      this.clearDeferredTurnTimer();
      if (this.hasAssistantContentInTurn) {
        this.rotateAssistantTurn();
      }
      callbacks.onTurnComplete();
    }

    if (sc?.inputTranscription) {
      const inputText = sc.inputTranscription.text;
      if (inputText && inputText.length > 0) {
        this.hasUserTranscriptInTurn = true;
        callbacks.onUserSpeechChange(true, true);
        callbacks.onUserTranscriptDelta(this.currentUserTurnId, inputText);
      }
      if (sc.inputTranscription.finished) {
        this.rotateUserTurn();
      }
    }

    if (sc?.outputTranscription) {
      const outputText = sc.outputTranscription.text;
      if (outputText && outputText.length > 0) {
        this.rotateUserTurn();
        callbacks.onUserSpeechChange(false, false);
        this.hasAssistantContentInTurn = true;
        callbacks.onAssistantTranscriptDelta(this.currentAssistantTurnId, outputText);
      }
    }

    const parts = sc?.modelTurn?.parts;
    if (parts) {
      for (const part of parts) {
        if (part.thought) continue;
        const inline = part.inlineData;
        if (inline?.data && inline.mimeType?.startsWith("audio/pcm")) {
          this.receivedAudioChunks += 1;
          if (this.receivedAudioChunks === 1) {
            callbacks.onLog?.("info", "gemini.audio.firstChunkReceived", {
              mimeType: inline.mimeType,
              base64Length: inline.data.length,
            });
          }
          this.rotateUserTurn();
          callbacks.onUserSpeechChange(false, false);
          this.hasAssistantContentInTurn = true;
          callbacks.onSpeakingStart();
          this.schedulePcm24Playback(inline.data);
        }
      }
    }

    if (sc?.turnComplete) {
      if (interactionIdle === false) {
        // Gemini 4 Live background reasoning emits intermediate turnComplete frames
        // while interactionStatus is still IN_PROGRESS; hold the turn open until IDLE.
        this.deferredTurnComplete = true;
        this.armDeferredTurnTimer(callbacks);
      } else {
        this.finalizeAssistantTurn(callbacks);
      }
    }

    const calls = message.toolCall?.functionCalls;
    if (calls && calls.length > 0) {
      const normalizedCalls: Array<GeminiLiveToolCall> = [];
      for (const call of calls) {
        if (!call.name) continue;
        const id = call.id ?? `gemini-call-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        this.cancelledToolCallIds.delete(id);
        normalizedCalls.push({
          id,
          name: call.name,
          args: call.args ?? {},
        });
      }
      if (normalizedCalls.length > 0) {
        callbacks.onToolCalls(normalizedCalls);
      }
    }

    if (interactionIdle === true && this.deferredTurnComplete) {
      this.finalizeAssistantTurn(callbacks);
    }
  }

  private schedulePcm24Playback(base64Pcm: string): void {
    const audioCtx = this.outputAudioContext;
    const outputGain = this.outputGain;
    if (!audioCtx || !outputGain) return;
    if (audioCtx.state === "suspended") {
      void audioCtx.resume();
    }

    const pcm16 = base64ToInt16Array(base64Pcm);
    if (pcm16.length === 0) return;
    const buffer = audioCtx.createBuffer(1, pcm16.length, GEMINI_OUTPUT_SAMPLE_RATE);
    const channel = buffer.getChannelData(0);
    for (let i = 0; i < pcm16.length; i++) {
      channel[i] = (pcm16[i] ?? 0) / 32768;
    }

    const source = audioCtx.createBufferSource();
    source.buffer = buffer;
    source.connect(outputGain);

    const now = audioCtx.currentTime;
    const startAt = Math.max(now + 0.01, this.nextPlaybackTime);
    this.nextPlaybackTime = startAt + buffer.duration;
    this.activeSources.add(source);
    source.onended = () => {
      this.activeSources.delete(source);
    };
    source.start(startAt);
  }

  private clearPlaybackQueue(): void {
    for (const source of this.activeSources) {
      try {
        source.stop();
        source.disconnect();
      } catch {
        // Already stopped.
      }
    }
    this.activeSources.clear();
    this.nextPlaybackTime = 0;
  }

  public getRemainingPlaybackMs(): number {
    if (!this.outputAudioContext || this.activeSources.size === 0) return 0;
    return Math.max(
      0,
      Math.ceil((this.nextPlaybackTime - this.outputAudioContext.currentTime) * 1000),
    );
  }

  public setMuted(muted: boolean): void {
    const wasMuted = this.muted;
    this.muted = muted;
    if (this.micStream) {
      for (const track of this.micStream.getAudioTracks()) {
        track.enabled = !muted;
      }
    } else if (!muted && !this.closed) {
      void this.ensureMicCapture().catch((error) => {
        this.callbacks?.onLog?.("warn", "gemini.micLazyInitFailed", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }
    // Flush Gemini's server VAD audio buffer when muting so partial audio never bleeds across pauses.
    if (
      !wasMuted &&
      muted &&
      this.ready &&
      this.sentAudioChunksSinceStreamStart > 0 &&
      this.ws &&
      this.ws.readyState === WebSocket.OPEN
    ) {
      this.sentAudioChunksSinceStreamStart = 0;
      this.ws.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }));
    }
  }

  public setSpeakerMuted(muted: boolean): void {
    this.speakerMuted = muted;
    if (this.outputGain) {
      this.outputGain.gain.value = muted ? 0 : 1;
    }
  }

  public sendTextMessage(text: string): boolean {
    if (this.closed || !this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(
      JSON.stringify({
        realtimeInput: {
          text,
        },
      }),
    );
    return true;
  }

  public sendPreviewImage(dataUrl: string, _caption: string): boolean {
    if (this.closed || !this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    const match = /^data:([^;]+);base64,(.+)$/.exec(dataUrl);
    if (!match) return false;
    const mimeType = match[1]!;
    const data = match[2]!;
    this.ws.send(
      JSON.stringify({
        realtimeInput: {
          video: { mimeType, data },
        },
      }),
    );
    return true;
  }

  public sendContextUpdate(systemInstruction: string): boolean {
    if (this.closed || !this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(
      JSON.stringify({
        contextUpdate: {
          systemInstruction: {
            parts: [{ text: systemInstruction }],
          },
        },
      }),
    );
    return true;
  }

  public isToolCallCancelled(id: string): boolean {
    return this.cancelledToolCallIds.has(id);
  }

  public sendToolResponses(
    responses: ReadonlyArray<{
      readonly id: string;
      readonly name: string;
      readonly outputJson: string;
    }>,
  ): void {
    if (this.closed || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const functionResponses: Array<{
      readonly id: string;
      readonly name: string;
      readonly response: Record<string, unknown>;
    }> = [];
    for (const input of responses) {
      if (this.cancelledToolCallIds.has(input.id)) {
        this.cancelledToolCallIds.delete(input.id);
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(input.outputJson);
      } catch {
        parsed = { output: input.outputJson };
      }
      const responsePayload: Record<string, unknown> =
        parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : { result: parsed };
      functionResponses.push({
        id: input.id,
        name: input.name,
        response: responsePayload,
      });
    }
    if (functionResponses.length === 0) return;
    this.ws.send(
      JSON.stringify({
        toolResponse: {
          functionResponses,
        },
      }),
    );
  }

  public sendToolResponse(input: {
    readonly id: string;
    readonly name: string;
    readonly outputJson: string;
  }): void {
    this.sendToolResponses([input]);
  }

  private startTelemetryLoop(): void {
    const inputWave = new Uint8Array(256);
    const outputData = new Uint8Array(128);
    let localSpeechActive = false;
    let lastSpeechMs = 0;

    const sample = () => {
      if (this.closed) return;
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
          const now = performance.now();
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
        liveVoiceAudioTelemetry.outputLevel = Math.max(nBass, nMid, nTreble);
      }
      this.analyserFrameId = window.requestAnimationFrame(sample);
    };

    this.analyserFrameId = window.requestAnimationFrame(sample);
  }

  public close(): void {
    this.closed = true;
    this.ready = false;
    this.deferredTurnComplete = false;
    this.clearDeferredTurnTimer();
    this.cancelledToolCallIds.clear();
    if (this.analyserFrameId !== null) {
      window.cancelAnimationFrame(this.analyserFrameId);
      this.analyserFrameId = null;
    }
    this.clearPlaybackQueue();
    try {
      this.ws?.close();
    } catch {
      // Ignore close error.
    }
    this.ws = null;
    try {
      this.workletNode?.disconnect();
    } catch {
      // Ignore.
    }
    this.workletNode = null;
    if (this.workletUrl) {
      URL.revokeObjectURL(this.workletUrl);
      this.workletUrl = null;
    }
    try {
      this.scriptProcessor?.disconnect();
    } catch {
      // Ignore.
    }
    this.scriptProcessor = null;
    if (this.micStream) {
      for (const track of this.micStream.getTracks()) {
        track.stop();
      }
      this.micStream = null;
    }
    if (this.captureAudioContext) {
      void this.captureAudioContext.close().catch(() => undefined);
      this.captureAudioContext = null;
    }
    if (this.outputAudioContext) {
      void this.outputAudioContext.close().catch(() => undefined);
      this.outputAudioContext = null;
    }
    this.inputAnalyser = null;
    this.outputAnalyser = null;
    this.outputGain = null;
    resetLiveVoiceAudioTelemetry();
  }
}
