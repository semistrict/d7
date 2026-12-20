import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  clampLiveAppendContent,
  OpenAiLiveTransport,
  type OpenAiLiveCallbacks,
  type OpenAiLiveToolCall,
} from "./openAiLiveSession";

function createHarness(options?: {
  readonly enableVideo?: boolean;
  readonly videoSender?: RTCRtpSender;
}) {
  const sent: Array<Record<string, unknown>> = [];
  const channel = {
    readyState: "open" as RTCDataChannelState,
    send: vi.fn((raw: string) => {
      sent.push(JSON.parse(raw) as Record<string, unknown>);
    }),
    close: vi.fn(() => {
      channel.readyState = "closed";
    }),
  };

  const events = {
    readyIds: [] as Array<string | null>,
    userDeltas: [] as Array<{ readonly turnId: string; readonly delta: string }>,
    userFinals: [] as Array<{ readonly turnId: string; readonly text: string }>,
    assistantDeltas: [] as Array<{ readonly turnId: string; readonly delta: string }>,
    assistantFinals: [] as Array<{ readonly turnId: string; readonly text: string }>,
    assistantSpeaking: [] as Array<boolean>,
    userSpeech: [] as Array<{ readonly speaking: boolean; readonly confirmed?: boolean }>,
    delegations: [] as Array<{ readonly active: boolean; readonly hint: string | null }>,
    toolCalls: [] as Array<OpenAiLiveToolCall>,
    videoChanges: [] as Array<{ readonly mode: string; readonly hasStream: boolean }>,
    closedReasons: [] as Array<string | undefined>,
    serverErrors: [] as Array<{ readonly code: string | undefined; readonly message: string }>,
  };

  const callbacks: OpenAiLiveCallbacks = {
    onReady: (sessionId) => events.readyIds.push(sessionId),
    onError: vi.fn(),
    onServerError: (code, message) => events.serverErrors.push({ code, message }),
    onClose: (reason) => events.closedReasons.push(reason),
    onAssistantAudioActivity: (speaking) => events.assistantSpeaking.push(speaking),
    onUserSpeechChange: (speaking, confirmed) =>
      events.userSpeech.push(confirmed === undefined ? { speaking } : { speaking, confirmed }),
    onUserTranscriptDelta: (turnId, delta) => events.userDeltas.push({ turnId, delta }),
    onUserTranscriptFinalized: (turnId, text) => events.userFinals.push({ turnId, text }),
    onAssistantTranscriptDelta: (turnId, delta) => events.assistantDeltas.push({ turnId, delta }),
    onAssistantTranscriptFinalized: (turnId, text) => events.assistantFinals.push({ turnId, text }),
    onDelegationStateChange: (active, hint) => events.delegations.push({ active, hint }),
    onToolCall: (call) => events.toolCalls.push(call),
    onVideoStateChange: (mode, stream) =>
      events.videoChanges.push({ mode, hasStream: stream !== null }),
  };

  const transport = new OpenAiLiveTransport();
  transport.attachDataChannelForTest(channel, callbacks, options);
  return { transport, sent, channel, events };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("OpenAiLiveTransport", () => {
  it("starts ready on session.started, syncs logical mute/unmute, and closes cleanly with session.close", () => {
    const { transport, sent, events } = createHarness();
    transport.setMuted(true);
    transport.handleServerEvent(
      JSON.stringify({
        type: "session.started",
        event_id: "evt_1",
        session: {
          id: "live_abc",
          model: "gpt-live-1.2",
          speech_eagerness: "medium",
          audio: { output: { voice: "marin" } },
          delegation: { type: "responses" },
        },
      }),
    );

    expect(transport.isReady).toBe(true);
    expect(events.readyIds).toEqual(["live_abc"]);
    expect(sent.map((e) => e.type)).toEqual(["session.input_audio.mute"]);

    transport.setMuted(false);
    expect(sent.map((e) => e.type)).toEqual([
      "session.input_audio.mute",
      "session.input_audio.unmute",
    ]);

    transport.close();
    expect(sent.at(-1)?.type).toBe("session.close");
  });

  it("accumulates simultaneous full-duplex input and output transcript deltas into independent turns", () => {
    vi.useFakeTimers();
    const { transport, events } = createHarness();
    transport.handleServerEvent(
      JSON.stringify({ type: "session.started", event_id: "evt_1", session: { id: "live_1" } }),
    );

    // Overlapping user + assistant speech in full-duplex
    transport.handleServerEvent(
      JSON.stringify({
        type: "session.output_transcript.delta",
        event_id: "e1",
        delta: "Sure, looking at ",
        start_ms: 1000,
        end_ms: 1400,
      }),
    );
    transport.handleServerEvent(
      JSON.stringify({
        type: "session.input_transcript.delta",
        event_id: "e2",
        delta: "Actually check ",
        start_ms: 1200,
        end_ms: 1500,
      }),
    );
    transport.handleServerEvent(
      JSON.stringify({
        type: "session.output_transcript.delta",
        event_id: "e3",
        delta: "the diff now.",
        start_ms: 1450,
        end_ms: 1800,
      }),
    );
    transport.handleServerEvent(
      JSON.stringify({
        type: "session.input_transcript.delta",
        event_id: "e4",
        delta: "the tests first.",
        start_ms: 1550,
        end_ms: 1900,
      }),
    );

    expect(events.userDeltas[0]?.turnId).toBe(events.userDeltas[1]?.turnId);
    expect(events.assistantDeltas[0]?.turnId).toBe(events.assistantDeltas[1]?.turnId);
    expect(events.assistantSpeaking).toEqual([true]);

    // A large timeline gap rotates to a fresh user turn and finalizes the prior one
    transport.handleServerEvent(
      JSON.stringify({
        type: "session.input_transcript.delta",
        event_id: "e5",
        delta: "Thanks!",
        start_ms: 5200,
        end_ms: 5500,
      }),
    );
    expect(events.userFinals).toEqual([
      { turnId: events.userDeltas[0]!.turnId, text: "Actually check the tests first." },
    ]);
    expect(events.userDeltas[2]?.turnId).not.toBe(events.userDeltas[0]?.turnId);

    vi.advanceTimersByTime(1500);
    expect(events.assistantFinals).toEqual([
      { turnId: events.assistantDeltas[0]!.turnId, text: "Sure, looking at the diff now." },
    ]);
    expect(events.userFinals.at(-1)?.text).toBe("Thanks!");
  });

  it("batches parallel Responses delegation function calls and sends one response.create after all settle", () => {
    const { transport, sent, events } = createHarness();
    transport.handleServerEvent(
      JSON.stringify({ type: "session.started", event_id: "e0", session: { id: "live_2" } }),
    );
    transport.handleServerEvent(
      JSON.stringify({
        type: "session.delegation.created",
        event_id: "e1",
        offset_ms: 500,
        delegation: {
          id: "dlg_1",
          type: "delegation",
          target: "responses",
          response_id: "resp_1",
        },
      }),
    );
    transport.handleServerEvent(
      JSON.stringify({
        type: "response.event",
        event_id: "e2",
        delegation_id: "dlg_1",
        event: { type: "response.created", response: { id: "resp_1" } },
      }),
    );
    transport.handleServerEvent(
      JSON.stringify({
        type: "response.event",
        event_id: "e3",
        delegation_id: "dlg_1",
        event: {
          type: "response.output_item.done",
          item: {
            type: "function_call",
            call_id: "call_a",
            name: "move_orb",
            arguments: '{"anchor":"top-right"}',
          },
        },
      }),
    );
    transport.handleServerEvent(
      JSON.stringify({
        type: "response.event",
        event_id: "e4",
        delegation_id: "dlg_1",
        event: {
          type: "response.output_item.done",
          item: {
            type: "function_call",
            call_id: "call_b",
            name: "dance_orb",
            arguments: '{"dance":"spin"}',
          },
        },
      }),
    );
    transport.handleServerEvent(
      JSON.stringify({
        type: "response.event",
        event_id: "e5",
        delegation_id: "dlg_1",
        event: { type: "response.completed", response: { id: "resp_1" } },
      }),
    );

    expect(events.toolCalls.map((c) => c.callId)).toEqual(["call_a", "call_b"]);
    expect(sent).toHaveLength(0);

    // Completing only the first call waits for the second parallel call
    transport.completeToolCall({ callId: "call_a", outputJson: '{"ok":true}' });
    expect(sent).toHaveLength(0);

    // Completing the second call flushes both function_call_output items + preview image + ONE response.create
    transport.completeToolCall({
      callId: "call_b",
      outputJson: '{"ok":true}',
      previewImage: {
        dataUrl: "data:image/png;base64,AAAA",
        caption: "Preview snapshot",
      },
    });
    expect(sent.map((e) => e.type)).toEqual([
      "response.item.create",
      "response.item.create",
      "response.item.create",
      "response.create",
    ]);
    expect((sent[0]?.item as { call_id?: string } | undefined)?.call_id).toBe("call_a");
    expect((sent[1]?.item as { call_id?: string } | undefined)?.call_id).toBe("call_b");
    expect((sent[2]?.item as { type?: string } | undefined)?.type).toBe("message");
  });

  it("emits commentary, thinking, instructions, and user text events with safe clamping", () => {
    const { transport, sent } = createHarness();
    transport.appendCommentary("Mini-Orb finished building the chart.");
    transport.appendThinking("Navigated to /settings.");
    transport.appendInstructions("Speak slightly faster.");
    transport.sendUserText("Show me open threads");

    expect(sent.map((e) => e.type)).toEqual([
      "session.commentary.append",
      "session.thinking.append",
      "session.instructions.append",
      "session.thinking.append",
      "response.item.create",
      "response.create",
    ]);
    expect(sent[0]?.delegation_id).toBeNull();
    expect(clampLiveAppendContent("a".repeat(2500)).length).toBeLessThanOrEqual(1600);
  });

  it("toggles live video track on the pre-negotiated H.264 sender and handles track end", async () => {
    const replaceTrack = vi.fn(async () => undefined);
    const stopTrack = vi.fn();
    const endedHandlers: Array<() => void> = [];
    const fakeTrack = {
      stop: stopTrack,
      addEventListener: vi.fn((event: string, listener: () => void) => {
        if (event === "ended") endedHandlers.push(listener);
      }),
    } as unknown as MediaStreamTrack;
    const fakeStream = {
      getTracks: () => [fakeTrack],
      getVideoTracks: () => [fakeTrack],
    } as unknown as MediaStream;

    const prevMediaDevices = navigator.mediaDevices;
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getDisplayMedia: vi.fn(async () => fakeStream),
      },
    });

    try {
      const { transport, sent, events } = createHarness({
        enableVideo: true,
        videoSender: { replaceTrack } as unknown as RTCRtpSender,
      });

      const mode = await transport.setVideoMode("screen");
      expect(mode).toBe("screen");
      expect(replaceTrack).toHaveBeenCalledWith(fakeTrack);
      expect(events.videoChanges).toEqual([{ mode: "screen", hasStream: true }]);
      expect(sent.at(-1)?.type).toBe("session.thinking.append");

      // Browser "Stop sharing" ends the track automatically
      for (const handler of endedHandlers) {
        handler();
      }
      expect(transport.currentVideoMode).toBe("off");
      expect(stopTrack).toHaveBeenCalledTimes(1);
      expect(replaceTrack).toHaveBeenLastCalledWith(null);
      expect(events.videoChanges.at(-1)).toEqual({ mode: "off", hasStream: false });
    } finally {
      Object.defineProperty(navigator, "mediaDevices", {
        configurable: true,
        value: prevMediaDevices,
      });
    }
  });
});
