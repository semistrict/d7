/* oxlint-disable t3code/no-untranslated-copy -- protocol strings and inline AudioWorklet code are not user-facing UI copy */
import { liveVoiceAudioTelemetry, resetLiveVoiceAudioTelemetry } from "./liveVoiceStore";

const GEMINI_INPUT_SAMPLE_RATE = 16_000;
const GEMINI_OUTPUT_SAMPLE_RATE = 24_000;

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
    const ratio = sampleRate / this._targetRate;
    const outLength = Math.floor(channel.length / ratio);
    for (let i = 0; i < outLength; i++) {
      const idx = Math.min(channel.length - 1, Math.floor(i * ratio));
      const s = Math.max(-1, Math.min(1, channel[idx]));
      this._buffer.push(s < 0 ? Math.round(s * 32768) : Math.round(s * 32767));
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
  const ratio = sourceRate / GEMINI_INPUT_SAMPLE_RATE;
  const outLength = Math.max(1, Math.floor(samples.length / ratio));
  const out = new Int16Array(outLength);
  for (let i = 0; i < outLength; i++) {
    const idx = Math.min(samples.length - 1, Math.floor(i * ratio));
    const s = Math.max(-1, Math.min(1, samples[idx] ?? 0));
    out[i] = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
  }
  return out.buffer;
}

interface GeminiFunctionCall {
  readonly id?: string;
  readonly name?: string;
  readonly args?: Record<string, unknown>;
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
    readonly inputTranscription?: { readonly text?: string };
    readonly outputTranscription?: { readonly text?: string };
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
}

export interface GeminiLiveCallbacks {
  readonly onReady: () => void;
  readonly onError: (message: string) => void;
  readonly onClose: () => void;
  readonly onSpeakingStart: () => void;
  readonly onTurnComplete: () => void;
  readonly onUserSpeechChange: (speaking: boolean, confirmed?: boolean) => void;
  readonly onUserTranscriptDelta: (turnId: string, delta: string) => void;
  readonly onAssistantTranscriptDelta: (turnId: string, delta: string) => void;
  readonly onToolCall: (call: {
    readonly id: string;
    readonly name: string;
    readonly args: Record<string, unknown>;
  }) => void;
  readonly onLog?: (
    level: "info" | "warn" | "error",
    event: string,
    detail?: Record<string, unknown>,
  ) => void;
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
  private audioContext: AudioContext | null = null;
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
  private userTurnCounter = 0;
  private currentUserTurnId = `gemini-user-${this.sessionKey}-0`;
  private hasUserTranscriptInTurn = false;
  private sentAudioChunks = 0;
  private receivedAudioChunks = 0;
  private callbacks: GeminiLiveCallbacks | null = null;
  private ready = false;
  private micInitPromise: Promise<void> | null = null;

  private async ensureMicCapture(): Promise<void> {
    if (this.closed || this.micStream) return;
    if (this.micInitPromise) {
      await this.micInitPromise;
      return;
    }
    const task = (async () => {
      const audioCtx = this.audioContext;
      if (!audioCtx || this.closed) return;
      const micStream = await navigator.mediaDevices.getUserMedia({
        audio: {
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
    readonly callbacks: GeminiLiveCallbacks;
  }): Promise<void> {
    this.muted = options.muted;
    this.speakerMuted = options.speakerMuted;
    this.callbacks = options.callbacks;

    const audioCtx = new AudioContext();
    this.audioContext = audioCtx;
    if (audioCtx.state === "suspended") {
      await audioCtx.resume().catch(() => undefined);
    }

    const outputGain = audioCtx.createGain();
    outputGain.gain.value = this.speakerMuted ? 0 : 1;
    const outputAnalyser = audioCtx.createAnalyser();
    outputAnalyser.fftSize = 256;
    outputAnalyser.smoothingTimeConstant = 0.68;
    outputGain.connect(outputAnalyser);
    outputAnalyser.connect(audioCtx.destination);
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
        audioSampleRate: audioCtx.sampleRate,
        setupBytes: options.setupPayloadJson.length,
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
        options.callbacks.onClose();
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
      !message.voiceActivity &&
      !message.serverContent?.interrupted &&
      !message.serverContent?.turnComplete &&
      !message.serverContent?.inputTranscription &&
      !message.serverContent?.outputTranscription;
    if (!isPureAudioFrame && !isEmptyKeepalive) {
      callbacks.onLog?.("info", "gemini.ws.message", summarizeGeminiServerMessage(rawObj));
    }

    if (message.voiceActivity?.type === "ACTIVITY_START") {
      callbacks.onUserSpeechChange(true, true);
    } else if (message.voiceActivity?.type === "ACTIVITY_END") {
      callbacks.onUserSpeechChange(false, false);
    }

    if (message.setupComplete && !this.ready) {
      this.ready = true;
      this.startTelemetryLoop();
      callbacks.onReady();
      return;
    }

    if (message.sessionResumptionUpdate?.newHandle) {
      callbacks.onLog?.("info", "gemini.sessionResumption.updated", {
        resumable: message.sessionResumptionUpdate.resumable === true,
      });
    }

    if (message.goAway) {
      callbacks.onLog?.("warn", "gemini.goAway", {
        timeLeft: message.goAway.timeLeft ?? null,
      });
    }

    if (message.serverContent?.interrupted) {
      this.clearPlaybackQueue();
      callbacks.onTurnComplete();
    }

    const inputText = message.serverContent?.inputTranscription?.text;
    if (inputText && inputText.length > 0) {
      this.hasUserTranscriptInTurn = true;
      callbacks.onUserSpeechChange(true, true);
      callbacks.onUserTranscriptDelta(this.currentUserTurnId, inputText);
    }

    const outputText = message.serverContent?.outputTranscription?.text;
    if (outputText) {
      if (this.hasUserTranscriptInTurn) {
        this.hasUserTranscriptInTurn = false;
        this.userTurnCounter += 1;
        this.currentUserTurnId = `gemini-user-${this.sessionKey}-${this.userTurnCounter}`;
      }
      callbacks.onUserSpeechChange(false, false);
      callbacks.onAssistantTranscriptDelta(this.currentAssistantTurnId, outputText);
    }

    const parts = message.serverContent?.modelTurn?.parts;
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
          if (this.hasUserTranscriptInTurn) {
            this.hasUserTranscriptInTurn = false;
            this.userTurnCounter += 1;
            this.currentUserTurnId = `gemini-user-${this.sessionKey}-${this.userTurnCounter}`;
          }
          callbacks.onUserSpeechChange(false, false);
          callbacks.onSpeakingStart();
          this.schedulePcm24Playback(inline.data);
        }
      }
    }

    if (message.serverContent?.turnComplete) {
      this.assistantTurnCounter += 1;
      this.currentAssistantTurnId = `gemini-turn-${this.sessionKey}-${this.assistantTurnCounter}`;
      callbacks.onTurnComplete();
    }

    const calls = message.toolCall?.functionCalls;
    if (calls) {
      for (const call of calls) {
        if (!call.name) continue;
        callbacks.onToolCall({
          id: call.id ?? `gemini-call-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          name: call.name,
          args: call.args ?? {},
        });
      }
    }
  }

  private schedulePcm24Playback(base64Pcm: string): void {
    const audioCtx = this.audioContext;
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
    if (!this.audioContext || this.activeSources.size === 0) return 0;
    return Math.max(0, Math.ceil((this.nextPlaybackTime - this.audioContext.currentTime) * 1000));
  }

  public setMuted(muted: boolean): void {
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
        clientContent: {
          turns: [{ role: "user", parts: [{ text }] }],
          turnComplete: true,
        },
      }),
    );
    return true;
  }

  public sendPreviewImage(dataUrl: string, caption: string): boolean {
    if (this.closed || !this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    const match = /^data:([^;]+);base64,(.+)$/.exec(dataUrl);
    if (!match) return false;
    const mimeType = match[1]!;
    const data = match[2]!;
    this.ws.send(
      JSON.stringify({
        clientContent: {
          turns: [
            {
              role: "user",
              parts: [{ text: caption }, { inlineData: { mimeType, data } }],
            },
          ],
          turnComplete: false,
        },
      }),
    );
    return true;
  }

  public sendToolResponse(input: {
    readonly id: string;
    readonly name: string;
    readonly outputJson: string;
  }): void {
    if (this.closed || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(input.outputJson);
    } catch {
      parsed = { output: input.outputJson };
    }
    const responsePayload =
      parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
        ? parsed
        : { result: parsed };
    this.ws.send(
      JSON.stringify({
        toolResponse: {
          functionResponses: [
            {
              id: input.id,
              name: input.name,
              response: responsePayload,
            },
          ],
        },
      }),
    );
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
    if (this.audioContext) {
      void this.audioContext.close().catch(() => undefined);
      this.audioContext = null;
    }
    this.inputAnalyser = null;
    this.outputAnalyser = null;
    this.outputGain = null;
    resetLiveVoiceAudioTelemetry();
  }
}
