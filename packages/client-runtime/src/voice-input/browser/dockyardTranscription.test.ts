import {
  DOCKYARD_VOICE_STATUS_PATH,
  DOCKYARD_VOICE_TRANSCRIBE_PATH,
} from "@t3tools/shared/dockyardVoice";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  probeDockyardVoiceStatus,
  transcribeAudioWithDockyard,
  type DockyardVoiceFetch,
} from "./dockyardTranscription.ts";

describe("dockyardTranscription", () => {
  it("probes Dockyard 7 voice availability", async () => {
    const fetchOk: DockyardVoiceFetch = vi.fn(async (path) => {
      expect(path).toBe(DOCKYARD_VOICE_STATUS_PATH);
      return Response.json({ available: true });
    });
    expect(await probeDockyardVoiceStatus(fetchOk)).toBe(true);

    const fetchDown: DockyardVoiceFetch = vi.fn(async () => new Response(null, { status: 401 }));
    expect(await probeDockyardVoiceStatus(fetchDown)).toBe(false);
  });

  it("uploads WAV audio with language and keywords to Dockyard 7", async () => {
    const fetchMock = vi.fn<DockyardVoiceFetch>(async (path, init) => {
      expect(path).toBe(DOCKYARD_VOICE_TRANSCRIBE_PATH);
      expect(init?.method).toBe("POST");
      const form = init?.body as FormData;
      expect(form.get("language")).toBe("en");
      expect(form.getAll("keywords")).toEqual(["Dockyard", "T3 Code"]);
      const file = form.get("file");
      expect(file).toBeInstanceOf(Blob);
      return Response.json({ text: "  ship it  " });
    });

    const text = await transcribeAudioWithDockyard({
      fetchDockyard: fetchMock,
      wav: new Uint8Array([82, 73, 70, 70]),
      language: "en",
      keywords: ["Dockyard", "T3 Code", "bad<tag>"],
      signal: new AbortController().signal,
    });
    expect(text).toBe("ship it");
  });

  it("maps Dockyard 7 auth and key errors to VoiceTranscriptionError", async () => {
    await expect(
      transcribeAudioWithDockyard({
        fetchDockyard: async () => new Response(null, { status: 401 }),
        wav: new Uint8Array([1, 2, 3, 4]),
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ code: "unavailable" });

    await expect(
      transcribeAudioWithDockyard({
        fetchDockyard: async () => Response.json({ reason: "rate-limit" }, { status: 502 }),
        wav: new Uint8Array([1, 2, 3, 4]),
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ code: "transcription-failed" });
  });
});
