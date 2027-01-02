// oxlint-disable effecttsgo/global-timers -- imperative browser WebSocket streaming requires commit/connect timeouts.
import {
  DOCKYARD_VOICE_REALTIME_WS_URL,
  DOCKYARD_VOICE_SESSION_PATH,
  DockyardVoiceSessionResponse,
  sanitizeDockyardVoiceKeywords,
  sanitizeDockyardVoiceLanguage,
} from "@t3tools/shared/dockyardVoice";
import { encodeSpeechPcm16 } from "@t3tools/shared/speech";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { DockyardTranscriptionHints, DockyardVoiceFetch } from "./dockyardTranscription.ts";

const decodeSessionResponse = Schema.decodeUnknownOption(
  Schema.fromJsonString(DockyardVoiceSessionResponse),
);

const REALTIME_CONNECT_WAIT_MS = 1_500;
const REALTIME_COMMIT_WAIT_MS = 3_000;
/** Cap buffered chunks while waiting for WS open (~30 s at 24 kHz mono PCM16). */
const MAX_PENDING_PCM_BYTES = 24_000 * 2 * 30;

export interface RealtimeVoiceWebSocket {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open", listener: () => void): void;
  addEventListener(type: "message", listener: (event: { readonly data: unknown }) => void): void;
  addEventListener(type: "error", listener: () => void): void;
  addEventListener(type: "close", listener: () => void): void;
}

export type RealtimeVoiceWebSocketFactory = (
  url: string,
  protocols: ReadonlyArray<string>,
) => RealtimeVoiceWebSocket;

const WS_OPEN = 1;

function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const slice = bytes.subarray(offset, Math.min(offset + chunkSize, bytes.length));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

interface RealtimeTranscriptionItem {
  delta: string;
  completed?: string;
}

export interface RealtimeTranscriptionStream {
  /** Feed resampled 24 kHz mono float samples as they arrive from capture. */
  pushSamples(samples: Float32Array): void;
  /**
   * Commit the audio buffer and wait for OpenAI Realtime to finalize the transcript.
   * Returns `null` if streaming did not connect or errored, so the caller can fall back to batch upload.
   */
  commit(signal: AbortSignal): Promise<string | null>;
  /** Abort immediately and close the socket without emitting further updates. */
  cancel(): void;
}

async function mintRealtimeSession(
  fetchDockyard: DockyardVoiceFetch,
  hints: DockyardTranscriptionHints,
  signal: AbortSignal,
): Promise<DockyardVoiceSessionResponse | null> {
  const language = sanitizeDockyardVoiceLanguage(hints.language);
  const keywords = sanitizeDockyardVoiceKeywords(hints.keywords);
  try {
    const response = await fetchDockyard(DOCKYARD_VOICE_SESSION_PATH, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...(language ? { language } : {}),
        ...(keywords.length > 0 ? { keywords } : {}),
      }),
      signal,
    });
    if (!response.ok) return null;
    const text = await response.text();
    return Option.getOrNull(decodeSessionResponse(text));
  } catch {
    return null;
  }
}

function defaultCreateWebSocket(
  url: string,
  protocols: ReadonlyArray<string>,
): RealtimeVoiceWebSocket {
  return new WebSocket(url, [...protocols]);
}

/**
 * Streams live 24 kHz mono PCM16 audio to OpenAI's Realtime transcription endpoint
 * (`gpt-live-transcribe`) using an ephemeral client secret minted by Dockyard 7, emitting
 * word-by-word transcript previews via `onPartial`.
 */
export function createRealtimeTranscriptionStream(input: {
  readonly fetchDockyard: DockyardVoiceFetch;
  readonly hints: DockyardTranscriptionHints;
  readonly onPartial: (transcript: string) => void;
  readonly createWebSocket?: RealtimeVoiceWebSocketFactory | undefined;
  readonly connectTimeoutMs?: number | undefined;
  readonly commitTimeoutMs?: number | undefined;
}): RealtimeTranscriptionStream {
  const abortController = new AbortController();
  const createWs = input.createWebSocket ?? defaultCreateWebSocket;
  const connectTimeoutMs = input.connectTimeoutMs ?? REALTIME_CONNECT_WAIT_MS;
  const commitTimeoutMs = input.commitTimeoutMs ?? REALTIME_COMMIT_WAIT_MS;
  const items = new Map<string, RealtimeTranscriptionItem>();
  const pendingPcmChunks: string[] = [];
  let pendingPcmBytes = 0;
  let socket: RealtimeVoiceWebSocket | null = null;
  let socketOpen = false;
  let appendedAudio = false;
  let failed = false;
  let cancelled = false;
  let committed = false;
  let committedItemId: string | null = null;
  let openWaiters: Array<() => void> = [];
  let completionWaiter: {
    readonly resolve: (text: string | null) => void;
  } | null = null;

  const combinedTranscript = (): string => {
    const parts: string[] = [];
    for (const item of items.values()) {
      const text = (item.completed ?? item.delta).trim();
      if (text) parts.push(text);
    }
    return parts.join(" ").trim();
  };

  const resolveOpenWaiters = () => {
    const waiters = openWaiters;
    openWaiters = [];
    for (const resolve of waiters) resolve();
  };

  const closeSocket = () => {
    const ws = socket;
    socket = null;
    socketOpen = false;
    if (ws) {
      try {
        ws.close(1000, "done");
      } catch {
        // Ignore close errors.
      }
    }
  };

  const markFailed = () => {
    if (failed) return;
    failed = true;
    pendingPcmChunks.length = 0;
    pendingPcmBytes = 0;
    closeSocket();
    resolveOpenWaiters();
    if (completionWaiter) {
      const waiter = completionWaiter;
      completionWaiter = null;
      waiter.resolve(null);
    }
  };

  const maybeResolveCommitted = () => {
    if (!committed || !completionWaiter) return;
    if (committedItemId !== null) {
      const entry = items.get(committedItemId);
      if (entry?.completed === undefined) return;
    } else {
      let hasAnyCompleted = false;
      for (const entry of items.values()) {
        if (entry.completed === undefined) return;
        hasAnyCompleted = true;
      }
      if (!hasAnyCompleted) return;
    }
    const waiter = completionWaiter;
    completionWaiter = null;
    waiter.resolve(combinedTranscript());
  };

  const flushPendingChunks = () => {
    if (!socket || !socketOpen || socket.readyState !== WS_OPEN || failed || cancelled) return;
    while (pendingPcmChunks.length > 0) {
      const audio = pendingPcmChunks.shift()!;
      try {
        socket.send(JSON.stringify({ type: "input_audio_buffer.append", audio }));
        appendedAudio = true;
      } catch {
        markFailed();
        return;
      }
    }
    pendingPcmBytes = 0;
  };

  const handleServerEvent = (raw: unknown) => {
    if (cancelled || failed || typeof raw !== "string") return;
    let event: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object") return;
      event = parsed as Record<string, unknown>;
    } catch {
      return;
    }

    const type = typeof event.type === "string" ? event.type : "";
    const itemId =
      typeof event.item_id === "string" && event.item_id.length > 0 ? event.item_id : "default";

    if (type === "input_audio_buffer.committed") {
      if (typeof event.item_id === "string" && event.item_id.length > 0) {
        committedItemId = event.item_id;
        if (!items.has(committedItemId)) {
          items.set(committedItemId, { delta: "" });
        }
      }
      return;
    }

    if (
      type === "conversation.item.input_audio_transcription.delta" ||
      type === "input_audio_buffer.transcription.delta"
    ) {
      const delta = typeof event.delta === "string" ? event.delta : "";
      if (!delta) return;
      const existing = items.get(itemId) ?? { delta: "" };
      existing.delta += delta;
      items.set(itemId, existing);
      const preview = combinedTranscript();
      if (preview) input.onPartial(preview);
      return;
    }

    if (
      type === "conversation.item.input_audio_transcription.completed" ||
      type === "input_audio_buffer.transcription.completed"
    ) {
      const transcript = typeof event.transcript === "string" ? event.transcript : "";
      const existing = items.get(itemId) ?? { delta: "" };
      existing.completed = transcript;
      items.set(itemId, existing);
      if (!committed) {
        const preview = combinedTranscript();
        if (preview) input.onPartial(preview);
      }
      maybeResolveCommitted();
      return;
    }

    if (type === "conversation.item.input_audio_transcription.failed" || type === "error") {
      markFailed();
    }
  };

  void (async () => {
    if (typeof WebSocket === "undefined" && !input.createWebSocket) {
      markFailed();
      return;
    }
    const session = await mintRealtimeSession(
      input.fetchDockyard,
      input.hints,
      abortController.signal,
    );
    if (cancelled || failed || !session?.clientSecret) {
      markFailed();
      return;
    }
    try {
      const ws = createWs(DOCKYARD_VOICE_REALTIME_WS_URL, [
        "realtime",
        `openai-insecure-api-key.${session.clientSecret}`,
      ]);
      socket = ws;
      ws.addEventListener("open", () => {
        if (cancelled || failed || socket !== ws) {
          closeSocket();
          return;
        }
        socketOpen = true;
        flushPendingChunks();
        resolveOpenWaiters();
      });
      ws.addEventListener("message", (event) => handleServerEvent(event.data));
      ws.addEventListener("error", () => markFailed());
      ws.addEventListener("close", () => {
        if (!cancelled && !committed) markFailed();
        else if (completionWaiter) {
          const waiter = completionWaiter;
          completionWaiter = null;
          waiter.resolve(null);
        }
      });
    } catch {
      markFailed();
    }
  })();

  return {
    pushSamples(samples) {
      if (cancelled || failed || samples.length === 0) return;
      const pcm = encodeSpeechPcm16(samples);
      if (pcm.byteLength === 0) return;
      const audio = bytesToBase64(pcm);
      if (socket && socketOpen && socket.readyState === WS_OPEN) {
        try {
          socket.send(JSON.stringify({ type: "input_audio_buffer.append", audio }));
          appendedAudio = true;
        } catch {
          markFailed();
        }
        return;
      }
      if (pendingPcmBytes + pcm.byteLength > MAX_PENDING_PCM_BYTES) {
        markFailed();
        return;
      }
      pendingPcmChunks.push(audio);
      pendingPcmBytes += pcm.byteLength;
    },
    async commit(signal) {
      if (cancelled || failed) {
        this.cancel();
        return null;
      }
      if (signal.aborted) {
        this.cancel();
        return null;
      }
      try {
        if (!socketOpen) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(() => {
              openWaiters = openWaiters.filter((w) => w !== done);
              resolve();
            }, connectTimeoutMs);
            const onAbort = () => {
              clearTimeout(timer);
              openWaiters = openWaiters.filter((w) => w !== done);
              resolve();
            };
            const done = () => {
              clearTimeout(timer);
              signal.removeEventListener("abort", onAbort);
              resolve();
            };
            signal.addEventListener("abort", onAbort, { once: true });
            openWaiters.push(done);
          });
        }
        if (cancelled || failed || signal.aborted || !socket || !socketOpen) {
          return null;
        }

        flushPendingChunks();
        if (failed || !appendedAudio) {
          return null;
        }

        committed = true;
        try {
          socket.send(JSON.stringify({ type: "input_audio_buffer.commit" }));
        } catch {
          markFailed();
          return null;
        }

        return await new Promise<string | null>((resolve) => {
          const timer = setTimeout(() => {
            if (completionWaiter?.resolve === finish) completionWaiter = null;
            resolve(null);
          }, commitTimeoutMs);
          const onAbort = () => {
            clearTimeout(timer);
            if (completionWaiter?.resolve === finish) completionWaiter = null;
            resolve(null);
          };
          const finish = (text: string | null) => {
            clearTimeout(timer);
            signal.removeEventListener("abort", onAbort);
            resolve(text);
          };
          signal.addEventListener("abort", onAbort, { once: true });
          completionWaiter = { resolve: finish };
          maybeResolveCommitted();
        });
      } finally {
        // Retire the stream completely on every exit path so a late mint can never open a socket after fallback.
        this.cancel();
      }
    },
    cancel() {
      if (cancelled) return;
      cancelled = true;
      abortController.abort();
      pendingPcmChunks.length = 0;
      pendingPcmBytes = 0;
      closeSocket();
      resolveOpenWaiters();
      if (completionWaiter) {
        const waiter = completionWaiter;
        completionWaiter = null;
        waiter.resolve(null);
      }
    },
  };
}
