import {
  DOCKYARD_VOICE_REALTIME_MODEL,
  DOCKYARD_VOICE_REALTIME_SAMPLE_RATE,
  DOCKYARD_VOICE_REALTIME_WS_URL,
  DOCKYARD_VOICE_SESSION_PATH,
  DOCKYARD_VOICE_TRANSCRIBE_PATH,
} from "@t3tools/shared/dockyardVoice";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { RealtimeVoiceWebSocket } from "./realtimeTranscription.ts";
import { BrowserVoiceSession } from "./session.ts";

class FakeWebSocket implements RealtimeVoiceWebSocket {
  readyState = 0;
  readonly sent: Array<Record<string, unknown>> = [];
  closed = false;
  readonly url: string;
  readonly protocols: ReadonlyArray<string>;
  private readonly listeners = new Map<string, Array<(event?: unknown) => void>>();

  constructor(url: string, protocols: ReadonlyArray<string>) {
    this.url = url;
    this.protocols = protocols;
  }

  addEventListener(type: "open", listener: () => void): void;
  addEventListener(type: "message", listener: (event: { readonly data: unknown }) => void): void;
  addEventListener(type: "error", listener: () => void): void;
  addEventListener(type: "close", listener: () => void): void;
  addEventListener(
    type: string,
    listener: ((event: { readonly data: unknown }) => void) | (() => void),
  ): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener as (event?: unknown) => void);
    this.listeners.set(type, list);
  }

  send(data: string) {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  close() {
    this.closed = true;
    this.readyState = 3;
    for (const listener of this.listeners.get("close") ?? []) listener();
  }

  emitOpen() {
    this.readyState = 1;
    for (const listener of this.listeners.get("open") ?? []) listener();
  }

  emitServerEvent(payload: Record<string, unknown>) {
    const event = { data: JSON.stringify(payload) };
    for (const listener of this.listeners.get("message") ?? []) listener(event);
  }

  emitError() {
    for (const listener of this.listeners.get("error") ?? []) listener();
  }
}

class FakeTrack {
  readyState: MediaStreamTrackState = "live";
  muted = false;
  stopped = false;
  addEventListener() {}
  removeEventListener() {}
  stop() {
    this.stopped = true;
    this.readyState = "ended";
  }
}

class FakeAudioContext {
  sampleRate = 16_000;
  state: AudioContextState = "running";
  destination = {};
  audioWorklet = undefined;
  private processor: FakeScriptProcessor | null = null;
  createMediaStreamSource() {
    return { connect: () => {} };
  }
  createScriptProcessor() {
    this.processor = new FakeScriptProcessor();
    return this.processor;
  }
  async resume() {}
  async close() {
    this.state = "closed";
  }
  addEventListener() {}
  emitAudio(samples: Float32Array) {
    this.processor?.emit(samples);
  }
}

class FakeScriptProcessor {
  onaudioprocess:
    | ((event: { inputBuffer: { getChannelData: () => Float32Array } }) => void)
    | null = null;
  connect() {}
  disconnect() {}
  emit(samples: Float32Array) {
    this.onaudioprocess?.({
      inputBuffer: { getChannelData: () => samples },
    });
  }
}

describe("BrowserVoiceSession", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("transcribes recorded WAV audio via Dockyard 7 in transcribe mode", async () => {
    let activeCtx: FakeAudioContext | null = null;
    vi.stubGlobal("window", globalThis);
    vi.stubGlobal(
      "AudioContext",
      class extends FakeAudioContext {
        constructor() {
          super();
          activeCtx = this;
        }
      },
    );

    const fetchDockyard = vi.fn(async (path: string, init?: RequestInit) => {
      if (path === DOCKYARD_VOICE_SESSION_PATH) {
        return new Response(null, { status: 503 });
      }
      expect(path).toBe(DOCKYARD_VOICE_TRANSCRIBE_PATH);
      expect(init?.method).toBe("POST");
      const form = init?.body as FormData;
      const file = form.get("file") as Blob;
      expect(file.size).toBeGreaterThan(44);
      return Response.json({ text: "hello from cloud" });
    });

    const session = new BrowserVoiceSession({
      fetchDockyard,
      openMicrophone: async () =>
        ({ getTracks: () => [new FakeTrack()] }) as unknown as MediaStream,
    });

    let draft = "prefix";
    const committed: string[] = [];

    await session.start({
      ownerKey: "draft-1",
      mode: "transcribe",
      readDraft: () => ({ text: draft, selection: { start: draft.length, end: draft.length } }),
      commitDraft: (text) => {
        draft = text;
        committed.push(text);
      },
    });

    expect(session.state.phase).toBe("recording");
    const tone = new Float32Array(1_600);
    for (let i = 0; i < tone.length; i++) tone[i] = Math.sin(i / 5) * 0.25;
    activeCtx!.emitAudio(tone);

    await session.stop();
    expect(
      fetchDockyard.mock.calls.filter(([path]) => path === DOCKYARD_VOICE_TRANSCRIBE_PATH),
    ).toHaveLength(1);
    expect(committed).toEqual(["prefix hello from cloud"]);
    expect(session.state.phase).toBe("idle");
    session.dispose();
  });

  it("streams word-by-word partials via OpenAI Realtime and finalizes without batch upload", async () => {
    let activeCtx: FakeAudioContext | null = null;
    vi.stubGlobal("window", globalThis);
    vi.stubGlobal(
      "AudioContext",
      class extends FakeAudioContext {
        constructor() {
          super();
          activeCtx = this;
        }
      },
    );

    let ws: FakeWebSocket | null = null;
    const fetchDockyard = vi.fn(async (path: string) => {
      if (path === DOCKYARD_VOICE_SESSION_PATH) {
        return Response.json({
          clientSecret: "ek_stream_secret",
          model: DOCKYARD_VOICE_REALTIME_MODEL,
          sampleRate: DOCKYARD_VOICE_REALTIME_SAMPLE_RATE,
        });
      }
      throw new Error(`Unexpected batch upload to ${path}`);
    });

    const session = new BrowserVoiceSession({
      fetchDockyard,
      createWebSocket: (url, protocols) => {
        ws = new FakeWebSocket(url, protocols);
        return ws;
      },
      openMicrophone: async () =>
        ({ getTracks: () => [new FakeTrack()] }) as unknown as MediaStream,
    });

    let draft = "prefix";
    const updates: string[] = [];

    await session.start({
      ownerKey: "draft-stream",
      mode: "transcribe",
      readDraft: () => ({ text: draft, selection: { start: draft.length, end: draft.length } }),
      commitDraft: (text) => {
        draft = text;
        updates.push(text);
      },
    });

    await vi.waitFor(() => expect(ws).not.toBeNull());
    expect(ws!.url).toBe(DOCKYARD_VOICE_REALTIME_WS_URL);
    expect(ws!.protocols).toEqual(["realtime", "openai-insecure-api-key.ek_stream_secret"]);

    // Audio pushed before open is buffered and flushed on open.
    activeCtx!.emitAudio(new Float32Array(1_600).fill(0.2));
    ws!.emitOpen();
    expect(ws!.sent.some((m) => m.type === "input_audio_buffer.append")).toBe(true);

    // Stream word-by-word deltas into the live draft.
    ws!.emitServerEvent({
      type: "conversation.item.input_audio_transcription.delta",
      item_id: "item_1",
      delta: "hello",
    });
    expect(draft).toBe("prefix hello");
    ws!.emitServerEvent({
      type: "conversation.item.input_audio_transcription.delta",
      item_id: "item_1",
      delta: " world",
    });
    expect(draft).toBe("prefix hello world");

    const stopPromise = session.stop();
    await vi.waitFor(() =>
      expect(ws!.sent.some((m) => m.type === "input_audio_buffer.commit")).toBe(true),
    );
    ws!.emitServerEvent({
      type: "input_audio_buffer.committed",
      item_id: "item_1",
    });
    ws!.emitServerEvent({
      type: "conversation.item.input_audio_transcription.completed",
      item_id: "item_1",
      transcript: "Hello, world!",
    });

    await stopPromise;
    expect(draft).toBe("prefix Hello, world!");
    expect(updates).toEqual(["prefix hello", "prefix hello world", "prefix Hello, world!"]);
    expect(ws!.closed).toBe(true);
    expect(fetchDockyard).toHaveBeenCalledTimes(1);
    expect(session.state.phase).toBe("idle");
    session.dispose();
  });

  it("reverts streamed live preview text when recording is cancelled", async () => {
    let activeCtx: FakeAudioContext | null = null;
    vi.stubGlobal("window", globalThis);
    vi.stubGlobal(
      "AudioContext",
      class extends FakeAudioContext {
        constructor() {
          super();
          activeCtx = this;
        }
      },
    );

    let ws: FakeWebSocket | null = null;
    const session = new BrowserVoiceSession({
      fetchDockyard: async (path) => {
        if (path === DOCKYARD_VOICE_SESSION_PATH) {
          return Response.json({
            clientSecret: "ek_cancel_secret",
            model: DOCKYARD_VOICE_REALTIME_MODEL,
            sampleRate: DOCKYARD_VOICE_REALTIME_SAMPLE_RATE,
          });
        }
        return new Response(null, { status: 500 });
      },
      createWebSocket: (url, protocols) => {
        ws = new FakeWebSocket(url, protocols);
        return ws;
      },
      openMicrophone: async () =>
        ({ getTracks: () => [new FakeTrack()] }) as unknown as MediaStream,
    });

    let draft = "keep me";
    await session.start({
      ownerKey: "draft-cancel-stream",
      mode: "transcribe",
      readDraft: () => ({ text: draft, selection: { start: draft.length, end: draft.length } }),
      commitDraft: (text) => {
        draft = text;
      },
    });
    await vi.waitFor(() => expect(ws).not.toBeNull());
    ws!.emitOpen();
    activeCtx!.emitAudio(new Float32Array(1_600).fill(0.2));
    ws!.emitServerEvent({
      type: "conversation.item.input_audio_transcription.delta",
      item_id: "item_1",
      delta: "temporary words",
    });
    expect(draft).toBe("keep me temporary words");

    session.cancel();
    expect(draft).toBe("keep me");
    expect(ws!.closed).toBe(true);
    expect(session.state.phase).toBe("idle");
    session.dispose();
  });

  it("falls back to batch transcription without duplicating partial text when realtime errors", async () => {
    let activeCtx: FakeAudioContext | null = null;
    vi.stubGlobal("window", globalThis);
    vi.stubGlobal(
      "AudioContext",
      class extends FakeAudioContext {
        constructor() {
          super();
          activeCtx = this;
        }
      },
    );

    let ws: FakeWebSocket | null = null;
    const fetchDockyard = vi.fn(async (path: string) => {
      if (path === DOCKYARD_VOICE_SESSION_PATH) {
        return Response.json({
          clientSecret: "ek_fallback_secret",
          model: DOCKYARD_VOICE_REALTIME_MODEL,
          sampleRate: DOCKYARD_VOICE_REALTIME_SAMPLE_RATE,
        });
      }
      if (path === DOCKYARD_VOICE_TRANSCRIBE_PATH) {
        return Response.json({ text: "fallback transcript" });
      }
      return new Response(null, { status: 404 });
    });

    const session = new BrowserVoiceSession({
      fetchDockyard,
      createWebSocket: (url, protocols) => {
        ws = new FakeWebSocket(url, protocols);
        return ws;
      },
      openMicrophone: async () =>
        ({ getTracks: () => [new FakeTrack()] }) as unknown as MediaStream,
    });

    let draft = "start";
    await session.start({
      ownerKey: "draft-fallback",
      mode: "transcribe",
      readDraft: () => ({ text: draft, selection: { start: draft.length, end: draft.length } }),
      commitDraft: (text) => {
        draft = text;
      },
    });
    await vi.waitFor(() => expect(ws).not.toBeNull());
    ws!.emitOpen();
    activeCtx!.emitAudio(new Float32Array(1_600).fill(0.2));
    ws!.emitServerEvent({
      type: "conversation.item.input_audio_transcription.delta",
      item_id: "item_1",
      delta: "partial",
    });
    expect(draft).toBe("start partial");

    ws!.emitError();
    await session.stop();
    expect(draft).toBe("start fallback transcript");
    expect(
      fetchDockyard.mock.calls.filter(([path]) => path === DOCKYARD_VOICE_TRANSCRIBE_PATH),
    ).toHaveLength(1);
    session.dispose();
  });

  it("attaches raw WAV directly without calling Dockyard 7 in audio mode", async () => {
    let activeCtx: FakeAudioContext | null = null;
    vi.stubGlobal("window", globalThis);
    vi.stubGlobal(
      "AudioContext",
      class extends FakeAudioContext {
        constructor() {
          super();
          activeCtx = this;
        }
      },
    );

    const fetchDockyard = vi.fn(async () => Response.json({ text: "should not be called" }));
    const attached: Uint8Array[] = [];

    const session = new BrowserVoiceSession({
      fetchDockyard,
      openMicrophone: async () =>
        ({ getTracks: () => [new FakeTrack()] }) as unknown as MediaStream,
    });

    await session.start({
      ownerKey: "draft-audio",
      mode: "audio",
      readDraft: () => ({ text: "", selection: { start: 0, end: 0 } }),
      commitDraft: () => {},
      attachAudio: async (wav) => {
        attached.push(wav);
      },
    });

    expect(session.state.phase).toBe("recording");
    expect(session.getSnapshot().mode).toBe("audio");
    const tone = new Float32Array(1_600).fill(0.15);
    activeCtx!.emitAudio(tone);

    await session.stop();
    expect(fetchDockyard).not.toHaveBeenCalled();
    expect(attached).toHaveLength(1);
    // RIFF header + 1600 * 2 bytes PCM16
    expect(new TextDecoder().decode(attached[0]!.subarray(0, 4))).toBe("RIFF");
    expect(attached[0]!.byteLength).toBeGreaterThan(44);
    expect(session.state.phase).toBe("idle");
    session.dispose();
  });

  it("awaits waitForSubmission before finalizing a queued send", async () => {
    let activeCtx: FakeAudioContext | null = null;
    vi.stubGlobal("window", globalThis);
    vi.stubGlobal(
      "AudioContext",
      class extends FakeAudioContext {
        constructor() {
          super();
          activeCtx = this;
        }
      },
    );

    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    const submitted: string[] = [];

    const session = new BrowserVoiceSession({
      fetchDockyard: async (path) =>
        path === DOCKYARD_VOICE_SESSION_PATH
          ? new Response(null, { status: 503 })
          : Response.json({ text: "hello" }),
      openMicrophone: async () =>
        ({ getTracks: () => [new FakeTrack()] }) as unknown as MediaStream,
    });

    let draft = "";
    await session.start({
      ownerKey: "draft-barrier",
      mode: "transcribe",
      waitForSubmission: () => barrier,
      readDraft: () => ({ text: draft, selection: { start: draft.length, end: draft.length } }),
      commitDraft: (text) => {
        draft = text;
      },
    });
    activeCtx!.emitAudio(new Float32Array(1_600).fill(0.2));

    expect(session.queueSubmission("draft-barrier", (text) => submitted.push(text))).toBe(true);
    await vi.waitFor(() => expect(session.state.phase).toBe("idle"));
    expect(submitted).toEqual([]);

    releaseBarrier();
    await vi.waitFor(() => expect(submitted).toEqual(["hello"]));
    session.dispose();
  });

  it("does not trigger a queued send when attachAudio returns cancelled", async () => {
    let activeCtx: FakeAudioContext | null = null;
    vi.stubGlobal("window", globalThis);
    vi.stubGlobal(
      "AudioContext",
      class extends FakeAudioContext {
        constructor() {
          super();
          activeCtx = this;
        }
      },
    );

    const submitted = vi.fn();
    const session = new BrowserVoiceSession({
      fetchDockyard: async () => Response.json({ text: "unused" }),
      openMicrophone: async () =>
        ({ getTracks: () => [new FakeTrack()] }) as unknown as MediaStream,
    });

    await session.start({
      ownerKey: "draft-cancelled-audio",
      mode: "audio",
      readDraft: () => ({ text: "", selection: { start: 0, end: 0 } }),
      commitDraft: () => {},
      attachAudio: async () => "cancelled",
    });
    activeCtx!.emitAudio(new Float32Array(1_600).fill(0.2));

    expect(session.queueSubmission("draft-cancelled-audio", submitted)).toBe(true);
    await vi.waitFor(() => expect(session.state.phase).toBe("idle"));
    expect(submitted).not.toHaveBeenCalled();
    session.dispose();
  });

  it("does not leave an open AudioContext after retrying a failed transcription", async () => {
    const contexts: FakeAudioContext[] = [];
    vi.stubGlobal("window", globalThis);
    vi.stubGlobal(
      "AudioContext",
      class extends FakeAudioContext {
        constructor() {
          super();
          contexts.push(this);
        }
      },
    );

    let attempt = 0;
    const session = new BrowserVoiceSession({
      fetchDockyard: async (path) => {
        if (path === DOCKYARD_VOICE_SESSION_PATH) return new Response(null, { status: 503 });
        attempt += 1;
        if (attempt === 1) return Response.json({ reason: "unavailable" }, { status: 502 });
        return Response.json({ text: "retried ok" });
      },
      openMicrophone: async () =>
        ({ getTracks: () => [new FakeTrack()] }) as unknown as MediaStream,
    });

    let draft = "";
    await session.start({
      ownerKey: "draft-retry",
      mode: "transcribe",
      readDraft: () => ({ text: draft, selection: { start: draft.length, end: draft.length } }),
      commitDraft: (text) => {
        draft = text;
      },
    });
    contexts.at(-1)!.emitAudio(new Float32Array(1_600).fill(0.2));
    await session.stop();
    expect(session.state.phase).toBe("error");
    expect(session.state.errorCode).toBe("transcription-failed");

    await session.retry();
    expect(session.state.phase).toBe("idle");
    expect(draft).toBe("retried ok");
    expect(contexts.every((ctx) => ctx.state === "closed")).toBe(true);
    session.dispose();
  });

  it("retires the realtime stream before batch fallback so a late mint never opens a socket", async () => {
    let activeCtx: FakeAudioContext | null = null;
    vi.stubGlobal("window", globalThis);
    vi.stubGlobal(
      "AudioContext",
      class extends FakeAudioContext {
        constructor() {
          super();
          activeCtx = this;
        }
      },
    );

    let resolveMint!: (response: Response) => void;
    let mintAborted = false;
    const createWebSocket = vi.fn((url: string, protocols: ReadonlyArray<string>) => {
      return new FakeWebSocket(url, protocols);
    });

    const session = new BrowserVoiceSession({
      realtimeConnectTimeoutMs: 25,
      createWebSocket,
      fetchDockyard: async (path, init) => {
        if (path === DOCKYARD_VOICE_SESSION_PATH) {
          init?.signal?.addEventListener("abort", () => {
            mintAborted = true;
          });
          return await new Promise<Response>((resolve) => {
            resolveMint = resolve;
          });
        }
        return Response.json({ text: "batch fallback ok" });
      },
      openMicrophone: async () =>
        ({ getTracks: () => [new FakeTrack()] }) as unknown as MediaStream,
    });

    let draft = "";
    await session.start({
      ownerKey: "draft-late-mint",
      mode: "transcribe",
      readDraft: () => ({ text: draft, selection: { start: draft.length, end: draft.length } }),
      commitDraft: (text) => {
        draft = text;
      },
    });
    activeCtx!.emitAudio(new Float32Array(1_600).fill(0.2));

    await session.stop();
    expect(draft).toBe("batch fallback ok");
    expect(mintAborted).toBe(true);

    // Resolving the mint late after fallback must never open a WebSocket.
    resolveMint(
      Response.json({
        clientSecret: "ek_too_late",
        model: DOCKYARD_VOICE_REALTIME_MODEL,
        sampleRate: DOCKYARD_VOICE_REALTIME_SAMPLE_RATE,
      }),
    );
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(createWebSocket).not.toHaveBeenCalled();
    session.dispose();
  });

  it("tracks the live preview span across user edits on Done, queued Send, and Cancel", async () => {
    let activeCtx: FakeAudioContext | null = null;
    vi.stubGlobal("window", globalThis);
    vi.stubGlobal(
      "AudioContext",
      class extends FakeAudioContext {
        constructor() {
          super();
          activeCtx = this;
        }
      },
    );

    let ws: FakeWebSocket | null = null;
    const session = new BrowserVoiceSession({
      fetchDockyard: async (path) => {
        if (path === DOCKYARD_VOICE_SESSION_PATH) {
          return Response.json({
            clientSecret: "ek_edit_secret",
            model: DOCKYARD_VOICE_REALTIME_MODEL,
            sampleRate: DOCKYARD_VOICE_REALTIME_SAMPLE_RATE,
          });
        }
        return new Response(null, { status: 500 });
      },
      createWebSocket: (url, protocols) => {
        ws = new FakeWebSocket(url, protocols);
        return ws;
      },
      openMicrophone: async () =>
        ({ getTracks: () => [new FakeTrack()] }) as unknown as MediaStream,
    });

    // 1. User types "!" after streamed preview, then finishes with Done: no duplication and "!" survives.
    let draft = "";
    await session.start({
      ownerKey: "draft-edit-done",
      mode: "transcribe",
      readDraft: () => ({ text: draft, selection: { start: draft.length, end: draft.length } }),
      commitDraft: (text) => {
        draft = text;
      },
    });
    await vi.waitFor(() => expect(ws).not.toBeNull());
    ws!.emitOpen();
    activeCtx!.emitAudio(new Float32Array(1_600).fill(0.2));
    ws!.emitServerEvent({
      type: "conversation.item.input_audio_transcription.delta",
      item_id: "item_1",
      delta: "hello",
    });
    expect(draft).toBe("hello");
    draft = "hello!";

    const stopPromise = session.stop();
    await vi.waitFor(() =>
      expect(ws!.sent.some((m) => m.type === "input_audio_buffer.commit")).toBe(true),
    );
    ws!.emitServerEvent({
      type: "conversation.item.input_audio_transcription.completed",
      item_id: "item_1",
      transcript: "hello world",
    });
    await stopPromise;
    expect(draft).toContain("hello world");
    expect(draft).toContain("!");
    expect(draft.match(/hello/g)).toHaveLength(1);

    // 2. User types "!" after streamed preview, then cancels: preview is removed and "!" survives.
    ws = null;
    draft = "";
    await session.start({
      ownerKey: "draft-edit-cancel",
      mode: "transcribe",
      readDraft: () => ({ text: draft, selection: { start: draft.length, end: draft.length } }),
      commitDraft: (text) => {
        draft = text;
      },
    });
    await vi.waitFor(() => expect(ws).not.toBeNull());
    ws!.emitOpen();
    activeCtx!.emitAudio(new Float32Array(1_600).fill(0.2));
    ws!.emitServerEvent({
      type: "conversation.item.input_audio_transcription.delta",
      item_id: "item_2",
      delta: "hello",
    });
    expect(draft).toBe("hello");
    draft = "hello!";
    session.cancel();
    expect(draft).toBe("!");

    // 3. User types "!" after streamed preview, then queues Send: no duplication and "!" survives.
    ws = null;
    draft = "";
    const submitted: string[] = [];
    await session.start({
      ownerKey: "draft-edit-send",
      mode: "transcribe",
      readDraft: () => ({ text: draft, selection: { start: draft.length, end: draft.length } }),
      commitDraft: (text) => {
        draft = text;
      },
    });
    await vi.waitFor(() => expect(ws).not.toBeNull());
    ws!.emitOpen();
    activeCtx!.emitAudio(new Float32Array(1_600).fill(0.2));
    ws!.emitServerEvent({
      type: "conversation.item.input_audio_transcription.delta",
      item_id: "item_3",
      delta: "hello",
    });
    draft = "hello!";
    expect(session.queueSubmission("draft-edit-send", (text) => submitted.push(text))).toBe(true);
    await vi.waitFor(() =>
      expect(ws!.sent.some((m) => m.type === "input_audio_buffer.commit")).toBe(true),
    );
    ws!.emitServerEvent({
      type: "conversation.item.input_audio_transcription.completed",
      item_id: "item_3",
      transcript: "hello world",
    });
    await vi.waitFor(() => expect(submitted).toHaveLength(1));
    expect(submitted[0]).toContain("hello world");
    expect(submitted[0]).toContain("!");
    expect(submitted[0]!.match(/hello/g)).toHaveLength(1);
    session.dispose();
  });
});
