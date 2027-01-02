import { DOCKYARD_VOICE_TRANSCRIBE_PATH } from "@t3tools/shared/dockyardVoice";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { BrowserVoiceSession } from "./session.ts";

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
    expect(fetchDockyard).toHaveBeenCalledTimes(1);
    expect(committed).toEqual(["prefix hello from cloud"]);
    expect(session.state.phase).toBe("idle");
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
      fetchDockyard: async () => Response.json({ text: "hello" }),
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
      fetchDockyard: async () => {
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
});
