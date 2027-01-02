// oxlint-disable effecttsgo/global-date, effecttsgo/global-timers -- imperative browser Web Audio capture tracks elapsed recording duration and stop/mute deadlines.
import { encodeSpeechPcm16, encodeSpeechWav } from "@t3tools/shared/speech";
import { msg } from "gt-i18n";

import {
  messageFromError,
  translatableError,
  translatableMessage,
} from "../../errors/translatable.ts";
import type { VoiceInputFailure, VoiceRecorder } from "../controller.ts";
import { PcmResampler } from "./pcmResampler.ts";

/** A track can mute briefly while renegotiating and still recover with the take intact. */
const MUTE_GRACE_MS = 1_000;
const SOUND_THRESHOLD = 1 / 32_768;
const DEFAULT_TARGET_SAMPLE_RATE = 16_000;

const PCM_WORKLET_PROCESSOR_NAME = "d7-voice-pcm-capture";

// Self-contained worklet so both apps/web and apps/mobile (web) load it without bundler-specific worker URLs.
const PCM_WORKLET_SOURCE = `
class D7VoicePcmCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.recording = false;
    this.levelSamples = 0;
    this.levelEnergy = 0;
    this.level = 0;
    this.silentFrames = Infinity;
    this.levelInterval = Math.max(128, Math.round(sampleRate / 20));
    this.chunkSize = Math.max(512, Math.round(sampleRate / 10));
    this.chunk = new Float32Array(this.chunkSize);
    this.length = 0;
    this.port.onmessage = ({ data }) => {
      if (data === "start") this.recording = true;
      if (data === "check-sound") {
        this.port.postMessage(this.silentFrames < sampleRate / 2 ? "sound" : "silence");
      }
      if (data === "stop") {
        this.recording = false;
        if (this.length > 0) {
          const out = this.chunk.slice(0, this.length);
          this.port.postMessage(out, [out.buffer]);
          this.length = 0;
        }
        this.port.postMessage("stopped");
      }
    };
  }
  process(inputs) {
    if (!this.recording) return true;
    const channels = inputs[0];
    const first = channels && channels[0];
    if (!first) {
      this.silentFrames += 128;
      return true;
    }
    const frames = first.length;
    let heard = false;
    for (let i = 0; i < frames; i++) {
      let sample = first[i];
      if (channels.length > 1) {
        for (let ch = 1; ch < channels.length; ch++) sample += channels[ch][i];
        sample /= channels.length;
      }
      if (Math.abs(sample) >= ${SOUND_THRESHOLD}) heard = true;
      this.levelEnergy += sample * sample;
      this.levelSamples++;
      if (this.levelSamples >= this.levelInterval) {
        const target = Math.min(1, Math.sqrt(this.levelEnergy / this.levelSamples) * 4);
        const tc = target > this.level ? 0.075 : 0.2;
        const decay = Math.exp(-this.levelSamples / sampleRate / tc);
        this.level = target + (this.level - target) * decay;
        this.port.postMessage(this.level);
        this.levelEnergy = 0;
        this.levelSamples = 0;
      }
      this.chunk[this.length++] = sample;
      if (this.length === this.chunk.length) {
        const out = this.chunk.slice(0, this.length);
        this.port.postMessage(out, [out.buffer]);
        this.length = 0;
      }
    }
    this.silentFrames = heard ? 0 : this.silentFrames + frames;
    return true;
  }
}
registerProcessor(${JSON.stringify(PCM_WORKLET_PROCESSOR_NAME)}, D7VoicePcmCaptureProcessor);
`;

export interface CapturedBrowserAudio {
  readonly wav: Uint8Array<ArrayBuffer>;
  readonly durationMillis: number;
}

const capturedAudioStore = new Map<string, CapturedBrowserAudio>();
let nextCapturedAudioId = 0;

export function readCapturedBrowserAudio(uri: string): CapturedBrowserAudio | null {
  return capturedAudioStore.get(uri) ?? null;
}

function deleteCapturedBrowserAudio(uri: string): void {
  capturedAudioStore.delete(uri);
}

async function defaultOpenBrowserMicrophone(
  microphoneId: string,
  signal?: AbortSignal,
): Promise<MediaStream> {
  if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
    throw translatableError(
      msg("Microphone capture isn’t supported in this browser or requires HTTPS."),
    );
  }
  const constraints: MediaStreamConstraints = {
    audio: microphoneId ? { deviceId: { exact: microphoneId } } : true,
  };
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia(constraints);
  } catch (error) {
    const name = typeof error === "object" && error !== null && "name" in error ? error.name : "";
    if (!microphoneId || (name !== "OverconstrainedError" && name !== "NotFoundError")) {
      throw error;
    }
    signal?.throwIfAborted();
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  }
  if (signal?.aborted) {
    stream.getTracks().forEach((track) => track.stop());
    signal.throwIfAborted();
  }
  return stream;
}

export interface BrowserVoiceRecorder extends VoiceRecorder {
  /** Call synchronously inside a user tap/click handler so iOS Safari unlocks AudioContext. */
  primeAudioContext(): void;
  /** Closes any primed AudioContext that was not consumed by a new recording (e.g., retry). */
  releasePrimedAudioContext(): void;
  getDurationMillis(): number | undefined;
  cancel(): void;
  deleteRecording(uri: string): void;
}

export function createBrowserVoiceRecorder(input: {
  readonly sampleRate?: number | undefined;
  readonly getMicrophoneId?: (() => string | Promise<string>) | undefined;
  readonly openMicrophone?:
    | ((microphoneId: string, signal?: AbortSignal) => Promise<MediaStream>)
    | undefined;
  readonly onPcmChunk?: ((samples: Float32Array) => void) | undefined;
  readonly onLevel: (level: number) => void;
  readonly onError: (failure: VoiceInputFailure) => void;
}): BrowserVoiceRecorder {
  const targetSampleRate = input.sampleRate ?? DEFAULT_TARGET_SAMPLE_RATE;
  let stream: MediaStream | undefined;
  let audioContext: AudioContext | undefined;
  let primedContext: AudioContext | undefined;
  let worklet: AudioWorkletNode | undefined;
  let scriptProcessor: ScriptProcessorNode | undefined;
  let workletBlobUrl: string | undefined;
  let resampler: PcmResampler | undefined;
  let resampledChunks: Float32Array[] = [];
  let resampledSamples = 0;
  let recordingUri: string | null = null;
  let recordingActive = false;
  let recordingStartedAt: number | null = null;
  let lastDurationMillis: number | undefined;
  let signal: AbortSignal | undefined;
  let muteTimeout: ReturnType<typeof setTimeout> | undefined;
  let checkingMute = false;
  let silentFrames = Infinity;
  let onRecord: (() => void) | undefined;
  let stopped:
    | { readonly resolve: () => void; readonly reject: (error: Error) => void }
    | undefined;

  const pushMonoSamples = (mono: Float32Array) => {
    if (!resampler) return;
    resampler.pushInto(mono, (out, count) => {
      if (count <= 0) return;
      const chunk = out.slice(0, count);
      resampledChunks.push(chunk);
      resampledSamples += count;
      input.onPcmChunk?.(chunk);
    });
  };

  const cleanupCapture = () => {
    clearTimeout(muteTimeout);
    muteTimeout = undefined;
    checkingMute = false;
    recordingActive = false;
    recordingStartedAt = null;
    onRecord = undefined;
    silentFrames = Infinity;

    worklet?.disconnect();
    worklet?.port.close();
    worklet = undefined;

    scriptProcessor?.disconnect();
    if (scriptProcessor) scriptProcessor.onaudioprocess = null;
    scriptProcessor = undefined;

    if (workletBlobUrl) {
      URL.revokeObjectURL(workletBlobUrl);
      workletBlobUrl = undefined;
    }

    stream?.getTracks().forEach((track) => track.stop());
    stream = undefined;

    const ctx = audioContext;
    audioContext = undefined;
    void ctx?.close().catch(() => {});

    const primed = primedContext;
    primedContext = undefined;
    if (primed && primed !== ctx) void primed.close().catch(() => {});

    stopped?.resolve();
    stopped = undefined;
    resampler = undefined;
    resampledChunks = [];
    resampledSamples = 0;
    input.onLevel(0);
  };

  const buildCapturedWav = (): CapturedBrowserAudio | null => {
    if (resampler) {
      const tail = resampler.flush();
      if (tail.length > 0) {
        resampledChunks.push(tail);
        resampledSamples += tail.length;
        input.onPcmChunk?.(tail);
      }
    }
    if (resampledSamples === 0) return null;
    const merged = new Float32Array(resampledSamples);
    let offset = 0;
    for (const chunk of resampledChunks) {
      merged.set(chunk, offset);
      offset += chunk.length;
    }
    const s16le = encodeSpeechPcm16(merged);
    const wav = encodeSpeechWav({ s16le, sampleRate: targetSampleRate });
    const durationMillis = Math.max(1, Math.round((resampledSamples / targetSampleRate) * 1_000));
    return { wav, durationMillis };
  };

  const openAudioContext = (): AudioContext => {
    if (primedContext && primedContext.state !== "closed") {
      const reused = primedContext;
      primedContext = undefined;
      return reused;
    }
    const AudioCtx =
      globalThis.AudioContext ??
      (globalThis as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) {
      throw translatableError(msg("Audio capture isn’t supported in this browser."));
    }
    return new AudioCtx();
  };

  return {
    get uri() {
      return recordingUri;
    },
    primeAudioContext() {
      if (typeof window === "undefined") return;
      if (primedContext && primedContext.state !== "closed") {
        void primedContext.resume().catch(() => {});
        return;
      }
      try {
        const AudioCtx =
          globalThis.AudioContext ??
          (globalThis as unknown as { webkitAudioContext?: typeof AudioContext })
            .webkitAudioContext;
        if (!AudioCtx) return;
        const ctx = new AudioCtx();
        primedContext = ctx;
        void ctx.resume().catch(() => {});
      } catch {
        // Ignore; prepareToRecordAsync will create or report errors cleanly.
      }
    },
    releasePrimedAudioContext() {
      const primed = primedContext;
      primedContext = undefined;
      if (primed && primed !== audioContext) {
        void primed.close().catch(() => {});
      }
    },
    getDurationMillis() {
      if (recordingActive && recordingStartedAt !== null) {
        return Math.max(0, Date.now() - recordingStartedAt);
      }
      return lastDurationMillis;
    },
    async prepareToRecordAsync(captureSignal) {
      signal = captureSignal;
      captureSignal?.throwIfAborted();
      if (recordingUri) {
        deleteCapturedBrowserAudio(recordingUri);
        recordingUri = null;
      }
      lastDurationMillis = undefined;
      resampledChunks = [];
      resampledSamples = 0;

      // Capture or reuse a primed AudioContext before async boundaries for iOS Safari.
      const context = openAudioContext();
      audioContext = context;

      try {
        const microphoneId = input.getMicrophoneId ? await input.getMicrophoneId() : "";
        captureSignal?.throwIfAborted();

        const openMic = input.openMicrophone ?? defaultOpenBrowserMicrophone;
        const captured = await new Promise<MediaStream>((resolve, reject) => {
          const onAbort = () => reject(captureSignal?.reason);
          const permission = openMic(microphoneId, captureSignal);
          captureSignal?.addEventListener("abort", onAbort, { once: true });
          void permission.then(
            (media) => {
              captureSignal?.removeEventListener("abort", onAbort);
              if (captureSignal?.aborted) {
                media.getTracks().forEach((track) => track.stop());
              } else {
                resolve(media);
              }
            },
            (error: unknown) => {
              captureSignal?.removeEventListener("abort", onAbort);
              reject(error);
            },
          );
        });
        if (captureSignal?.aborted) {
          captured.getTracks().forEach((track) => track.stop());
          captureSignal.throwIfAborted();
        }
        stream = captured;

        const onTrackSilenced = () => {
          clearTimeout(muteTimeout);
          muteTimeout = undefined;
          checkingMute = false;
          if (captureSignal?.aborted) return;
          input.onError({
            ...translatableMessage(msg("The microphone disconnected.")),
            code: "microphone-disconnected",
          });
        };

        const onTrackMuted = () => {
          if (!recordingActive || muteTimeout !== undefined) return;
          muteTimeout = setTimeout(() => {
            muteTimeout = undefined;
            checkingMute = true;
            if (worklet) {
              // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
              worklet.port.postMessage("check-sound");
            } else {
              const heard = silentFrames < context.sampleRate / 2;
              if (!heard) onTrackSilenced();
              checkingMute = false;
            }
          }, MUTE_GRACE_MS);
        };

        onRecord = () => {
          if (captured.getTracks().some((track) => track.muted)) onTrackMuted();
        };

        for (const track of captured.getTracks()) {
          track.addEventListener("ended", onTrackSilenced, { once: true });
          track.addEventListener("mute", onTrackMuted);
          track.addEventListener("unmute", () => {
            clearTimeout(muteTimeout);
            muteTimeout = undefined;
            checkingMute = false;
          });
          if (track.readyState === "ended") onTrackSilenced();
        }

        resampler = new PcmResampler(context.sampleRate, targetSampleRate);
        const source = context.createMediaStreamSource(captured);

        let workletReady = false;
        if (typeof AudioWorkletNode !== "undefined" && context.audioWorklet) {
          try {
            const blob = new Blob([PCM_WORKLET_SOURCE], { type: "application/javascript" });
            workletBlobUrl = URL.createObjectURL(blob);
            await context.audioWorklet.addModule(workletBlobUrl);
            captureSignal?.throwIfAborted();
            const node = new AudioWorkletNode(context, PCM_WORKLET_PROCESSOR_NAME, {
              channelCount: 1,
            });
            worklet = node;
            node.port.onmessage = ({
              data,
            }: MessageEvent<Float32Array | number | "stopped" | "sound" | "silence">) => {
              if (captureSignal?.aborted) return;
              if (data === "sound" || data === "silence") {
                if (checkingMute && data === "silence") onTrackSilenced();
                checkingMute = false;
                return;
              }
              if (data === "stopped") {
                stopped?.resolve();
                return;
              }
              if (typeof data === "number") {
                input.onLevel(data);
                return;
              }
              pushMonoSamples(data);
            };
            node.onprocessorerror = () => {
              const error = translatableError(msg("Microphone processing failed."));
              stopped?.reject(error);
              input.onError({ ...messageFromError(error), code: "microphone-failed" });
            };
            source.connect(node);
            node.connect(context.destination);
            workletReady = true;
          } catch {
            // Fall back to ScriptProcessorNode if AudioWorklet is blocked or unsupported.
            if (workletBlobUrl) {
              URL.revokeObjectURL(workletBlobUrl);
              workletBlobUrl = undefined;
            }
          }
        }

        if (!workletReady) {
          let level = 0;
          const processor = context.createScriptProcessor(4_096, 1, 1);
          scriptProcessor = processor;
          processor.onaudioprocess = (event) => {
            if (!recordingActive || captureSignal?.aborted) return;
            const channel = event.inputBuffer.getChannelData(0);
            const frames = channel.length;
            let energy = 0;
            let heard = false;
            for (let i = 0; i < frames; i++) {
              const s = channel[i]!;
              if (Math.abs(s) >= SOUND_THRESHOLD) heard = true;
              energy += s * s;
            }
            silentFrames = heard ? 0 : silentFrames + frames;
            const target = Math.min(1, Math.sqrt(energy / Math.max(1, frames)) * 4);
            const tc = target > level ? 0.075 : 0.2;
            const decay = Math.exp(-frames / context.sampleRate / tc);
            level = target + (level - target) * decay;
            input.onLevel(level);
            pushMonoSamples(channel);
          };
          source.connect(processor);
          processor.connect(context.destination);
        }

        await context.resume();
        captureSignal?.throwIfAborted();
        context.addEventListener("statechange", () => {
          if (audioContext !== context || context.state === "running") return;
          const error = translatableError(msg("Microphone processing failed."));
          stopped?.reject(error);
          input.onError({ ...messageFromError(error), code: "microphone-failed" });
        });
      } catch (error) {
        cleanupCapture();
        throw error;
      }
    },
    record() {
      recordingActive = true;
      recordingStartedAt = Date.now();
      if (worklet) {
        // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
        worklet.port.postMessage("start");
      }
      onRecord?.();
    },
    async stop() {
      if (!worklet && !scriptProcessor) return;
      if (signal?.aborted) {
        cleanupCapture();
        return;
      }
      recordingActive = false;
      try {
        if (worklet) {
          const pending = new Promise<void>((resolve, reject) => {
            stopped = { resolve, reject };
          });
          const timeout = setTimeout(
            () => stopped?.reject(translatableError(msg("Microphone capture did not stop."))),
            5_000,
          );
          // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
          worklet.port.postMessage("stop");
          try {
            await pending;
          } finally {
            clearTimeout(timeout);
          }
        }
        const captured = buildCapturedWav();
        if (captured) {
          const uri = `d7-voice://capture/${++nextCapturedAudioId}`;
          capturedAudioStore.set(uri, captured);
          recordingUri = uri;
          lastDurationMillis = captured.durationMillis;
        }
      } finally {
        cleanupCapture();
      }
    },
    cancel: cleanupCapture,
    deleteRecording(uri: string) {
      deleteCapturedBrowserAudio(uri);
      if (recordingUri === uri) recordingUri = null;
    },
  };
}
