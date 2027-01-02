import {
  DOCKYARD_VOICE_STATUS_PATH,
  DOCKYARD_VOICE_TRANSCRIBE_PATH,
} from "@t3tools/shared/dockyardVoice";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useLayoutEffect } from "react";
import { expect, it, vi } from "vite-plus/test";

import { act, render, stubGlobal } from "../../test/render";
import { useEnvironmentSpeechInput } from "./useEnvironmentSpeechInput";

const mocks = vi.hoisted(() => ({
  voice: undefined as unknown as ReturnType<typeof useEnvironmentSpeechInput>,
  draft: "",
  committed: vi.fn(),
  attached: vi.fn<(wav: Uint8Array<ArrayBuffer>) => Promise<void>>(async () => {}),
}));

class FakeTrack {
  readyState: MediaStreamTrackState = "live";
  muted = false;
  addEventListener() {}
  removeEventListener() {}
  stop() {
    this.readyState = "ended";
  }
}

class FakeScriptProcessor {
  onaudioprocess:
    | ((event: { inputBuffer: { getChannelData: () => Float32Array } }) => void)
    | null = null;
  connect() {}
  disconnect() {}
  emit(samples: Float32Array) {
    this.onaudioprocess?.({ inputBuffer: { getChannelData: () => samples } });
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

function Probe(props: { readonly ownerKey?: string; readonly acceptsAudio?: boolean }) {
  const value = useEnvironmentSpeechInput({
    environmentId: EnvironmentId.make("env-1"),
    ownerKey: props.ownerKey ?? "draft-1",
    acceptsAudio: props.acceptsAudio === true,
    attachAudio: async (wav) => {
      await mocks.attached(wav);
    },
    readDraft: () => ({
      text: mocks.draft,
      selection: { start: mocks.draft.length, end: mocks.draft.length },
    }),
    commitDraft: (text) => {
      mocks.draft = text;
      mocks.committed(text);
    },
  });
  useLayoutEffect(() => {
    mocks.voice = value;
  });
  return null;
}

it("transcribes through Dockyard 7 in transcribe mode and attaches raw WAV in audio mode", async () => {
  using cleanup = new DisposableStack();
  cleanup.defer(() => {
    mocks.draft = "";
    mocks.committed.mockReset();
    mocks.attached.mockReset();
    mocks.voice?.cancel();
  });
  let activeCtx: FakeAudioContext | null = null;
  using _audioCtx = stubGlobal(
    "AudioContext",
    class extends FakeAudioContext {
      constructor() {
        super();
        activeCtx = this;
      }
    },
  );
  using _getUserMedia = vi
    .spyOn(navigator.mediaDevices, "getUserMedia")
    .mockResolvedValue({ getTracks: () => [new FakeTrack()] } as unknown as MediaStream);
  const fetchSpy = vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(typeof input === "string" ? input : input.toString(), window.location.href);
    if (url.pathname === DOCKYARD_VOICE_STATUS_PATH) {
      return Response.json({ available: true });
    }
    if (url.pathname === DOCKYARD_VOICE_TRANSCRIBE_PATH) {
      return Response.json({ text: "hello dockyard" });
    }
    return new Response(null, { status: 404 });
  });
  using _fetch = stubGlobal("fetch", fetchSpy);

  await using _screen = await render(<Probe acceptsAudio />);
  await vi.waitFor(() => expect(mocks.voice.available).toBe(true));
  expect(mocks.voice.canRecordAudio).toBe(true);

  await act(async () => {
    await mocks.voice.start("transcribe");
  });
  expect(mocks.voice.state.phase).toBe("recording");
  expect(mocks.voice.rawAudio).toBe(false);
  activeCtx!.emitAudio(new Float32Array(1_600).fill(0.2));

  await act(async () => {
    await mocks.voice.stop();
  });
  expect(mocks.committed).toHaveBeenCalledWith("hello dockyard");

  await act(async () => {
    await mocks.voice.start("audio");
  });
  expect(mocks.voice.state.phase).toBe("recording");
  expect(mocks.voice.rawAudio).toBe(true);
  activeCtx!.emitAudio(new Float32Array(1_600).fill(0.2));

  await act(async () => {
    await mocks.voice.stop();
  });
  expect(mocks.attached).toHaveBeenCalledTimes(1);
  expect(new TextDecoder().decode(mocks.attached.mock.calls[0]![0].subarray(0, 4))).toBe("RIFF");
});
