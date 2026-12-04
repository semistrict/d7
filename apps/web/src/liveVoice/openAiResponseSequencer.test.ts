import { describe, expect, it } from "vite-plus/test";

import { OpenAiResponseSequencer } from "./openAiResponseSequencer";

describe("OpenAiResponseSequencer", () => {
  it("prevents duplicate response.create after user barge-in supersedes a queued notification", () => {
    const seq = new OpenAiResponseSequencer();
    seq.onResponseCreated();
    seq.onAudioBufferStarted(1000);
    seq.onAssistantItemActivity("item-assistant-1");
    seq.requestCreate("notification");

    const truncate = seq.onSpeechStarted(2450);
    expect(truncate).toEqual({
      item_id: "item-assistant-1",
      content_index: 0,
      audio_end_ms: 1450,
    });
    expect(seq.hasQueuedCreate).toBe(false);

    seq.onResponseDone();
    seq.onAudioBufferStopped();
    expect(seq.tryDispatch({ pendingTools: 0, blocked: false })).toBeNull();
  });

  it("re-arms once when a tool_output response.create races with an active server-VAD response, but never re-arms greetings", () => {
    const seq = new OpenAiResponseSequencer();

    seq.requestCreate("greeting");
    const first = seq.tryDispatch({ pendingTools: 0, blocked: false });
    expect(first).not.toBeNull();
    expect(seq.onAlreadyActiveResponseError(first!.eventId)).toBe(false);
    seq.onResponseDone();
    expect(seq.tryDispatch({ pendingTools: 0, blocked: false })).toBeNull();

    seq.requestCreate("tool_output");
    const toolDispatch = seq.tryDispatch({ pendingTools: 0, blocked: false });
    expect(toolDispatch).not.toBeNull();
    expect(seq.onAlreadyActiveResponseError(toolDispatch!.eventId)).toBe(true);
    // A second collision during the same active response must not double-rearm.
    expect(seq.onAlreadyActiveResponseError("unrelated")).toBe(false);

    seq.onResponseDone();
    const retry = seq.tryDispatch({ pendingTools: 0, blocked: false });
    expect(retry?.reason).toBe("tool_output");
  });

  it("keeps tool_output queued across user speech_started until tools finish and active response ends", () => {
    const seq = new OpenAiResponseSequencer();
    seq.onResponseCreated();
    seq.requestCreate("tool_output");
    seq.onSpeechStarted(500);

    expect(seq.hasQueuedCreate).toBe(true);
    expect(seq.tryDispatch({ pendingTools: 1, blocked: false })).toBeNull();

    seq.onResponseDone();
    expect(seq.tryDispatch({ pendingTools: 1, blocked: false })).toBeNull();
    expect(seq.tryDispatch({ pendingTools: 0, blocked: false })?.reason).toBe("tool_output");
  });
});
