import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { GeminiLiveTransport, type GeminiLiveCallbacks } from "./geminiLiveSession";

class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: Array<FakeWebSocket> = [];

  readonly url: string;
  readyState = FakeWebSocket.CONNECTING;
  readonly sent: Array<string> = [];
  private listeners = new Map<string, Array<(event: unknown) => void>>();

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = FakeWebSocket.CLOSED;
  }

  emitOpen(): void {
    this.readyState = FakeWebSocket.OPEN;
    for (const listener of this.listeners.get("open") ?? []) {
      listener({});
    }
  }

  emitServerMessage(payload: Record<string, unknown>): void {
    const data = JSON.stringify(payload);
    for (const listener of this.listeners.get("message") ?? []) {
      listener({ data });
    }
  }

  sentJson(): Array<Record<string, unknown>> {
    return this.sent.map((raw) => JSON.parse(raw) as Record<string, unknown>);
  }
}

class FakeAudioContext {
  state: AudioContextState = "running";
  sampleRate: number;
  currentTime = 0;
  destination = {};
  audioWorklet = undefined;

  constructor(options?: AudioContextOptions) {
    this.sampleRate = options?.sampleRate ?? 48_000;
  }

  resume = vi.fn(async () => undefined);
  close = vi.fn(async () => undefined);

  createGain() {
    return {
      gain: { value: 1 },
      connect: vi.fn(),
      disconnect: vi.fn(),
    };
  }

  createAnalyser() {
    return {
      fftSize: 256,
      smoothingTimeConstant: 0.7,
      connect: vi.fn(),
      getByteTimeDomainData: vi.fn(),
      getByteFrequencyData: vi.fn(),
    };
  }

  createMediaStreamSource() {
    return { connect: vi.fn() };
  }

  createScriptProcessor() {
    return {
      onaudioprocess: null as ((event: unknown) => void) | null,
      connect: vi.fn(),
      disconnect: vi.fn(),
    };
  }

  createBuffer(_channels: number, length: number, sampleRate: number) {
    const data = new Float32Array(length);
    return {
      duration: length / sampleRate,
      getChannelData: () => data,
    };
  }

  createBufferSource() {
    return {
      buffer: null as unknown,
      onended: null as (() => void) | null,
      connect: vi.fn(),
      disconnect: vi.fn(),
      start: vi.fn(),
      stop: vi.fn(),
    };
  }
}

function createCallbacks(overrides?: Partial<GeminiLiveCallbacks>): GeminiLiveCallbacks {
  return {
    onReady: vi.fn(),
    onError: vi.fn(),
    onClose: vi.fn(),
    onSpeakingStart: vi.fn(),
    onTurnComplete: vi.fn(),
    onUserSpeechChange: vi.fn(),
    onUserTranscriptDelta: vi.fn(),
    onAssistantTranscriptDelta: vi.fn(),
    onToolCalls: vi.fn(),
    ...overrides,
  };
}

describe("GeminiLiveTransport protocol compliance", () => {
  const originalWebSocket = globalThis.WebSocket;
  const originalAudioContext = globalThis.AudioContext;
  const originalWindow = globalThis.window;

  beforeEach(() => {
    FakeWebSocket.instances = [];
    vi.stubGlobal("WebSocket", FakeWebSocket);
    vi.stubGlobal("AudioContext", FakeAudioContext);
    vi.stubGlobal("window", {
      requestAnimationFrame: vi.fn(() => 1),
      cancelAnimationFrame: vi.fn(),
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    if (originalWebSocket) globalThis.WebSocket = originalWebSocket;
    if (originalAudioContext) globalThis.AudioContext = originalAudioContext;
    if (originalWindow) globalThis.window = originalWindow;
  });

  it("sends mid-session text via realtimeInput.text instead of clientContent", async () => {
    const transport = new GeminiLiveTransport();
    const callbacks = createCallbacks();
    await transport.connect({
      websocketUrl: "wss://example.test/live",
      setupPayloadJson: JSON.stringify({ setup: { model: "models/gemini-4-live" } }),
      muted: true,
      speakerMuted: true,
      callbacks,
    });
    const ws = FakeWebSocket.instances[0]!;
    ws.emitOpen();
    ws.emitServerMessage({ setupComplete: {} });

    expect(transport.sendTextMessage("Hey Orb")).toBe(true);
    const messages = ws.sentJson();
    expect(messages[1]).toEqual({ realtimeInput: { text: "Hey Orb" } });
    transport.close();
  });

  it("sends preview images via realtimeInput.video without leaving an uncompleted clientContent turn", async () => {
    const transport = new GeminiLiveTransport();
    const callbacks = createCallbacks();
    await transport.connect({
      websocketUrl: "wss://example.test/live",
      setupPayloadJson: JSON.stringify({ setup: { model: "models/gemini-4-live" } }),
      muted: true,
      speakerMuted: true,
      callbacks,
    });
    const ws = FakeWebSocket.instances[0]!;
    ws.emitOpen();
    ws.emitServerMessage({ setupComplete: {} });

    expect(transport.sendPreviewImage("data:image/jpeg;base64,QUJD", "preview")).toBe(true);
    const messages = ws.sentJson();
    expect(messages[1]).toEqual({
      realtimeInput: {
        video: {
          mimeType: "image/jpeg",
          data: "QUJD",
        },
      },
    });
    transport.close();
  });

  it("holds turn completion while Gemini 4 Live reports interactionStatus=IN_PROGRESS until IDLE", async () => {
    const transport = new GeminiLiveTransport();
    const assistantDeltas: Array<{ turnId: string; delta: string }> = [];
    const onTurnComplete = vi.fn();
    const callbacks = createCallbacks({
      onTurnComplete,
      onAssistantTranscriptDelta: (turnId, delta) => {
        assistantDeltas.push({ turnId, delta });
      },
    });
    await transport.connect({
      websocketUrl: "wss://example.test/live",
      setupPayloadJson: JSON.stringify({ setup: { model: "models/gemini-4-live" } }),
      muted: true,
      speakerMuted: true,
      callbacks,
    });
    const ws = FakeWebSocket.instances[0]!;
    ws.emitOpen();
    ws.emitServerMessage({ setupComplete: {} });

    ws.emitServerMessage({
      serverContent: {
        outputTranscription: { text: "Checking that now. " },
        turnComplete: true,
        interactionStatus: "IN_PROGRESS",
      },
    });
    expect(onTurnComplete).toHaveBeenCalledTimes(0);

    ws.emitServerMessage({
      serverContent: {
        outputTranscription: { text: "Here is the answer." },
        turnComplete: true,
        interactionStatus: "IDLE",
      },
    });
    expect(onTurnComplete).toHaveBeenCalledTimes(1);
    expect(assistantDeltas.map((entry) => entry.turnId)).toEqual([
      assistantDeltas[0]!.turnId,
      assistantDeltas[0]!.turnId,
    ]);
    transport.close();
  });

  it("batches multi-call toolCall messages and filters out IDs cancelled by toolCallCancellation", async () => {
    const transport = new GeminiLiveTransport();
    const onToolCalls = vi.fn();
    const onToolCallCancellation = vi.fn();
    const callbacks = createCallbacks({
      onToolCalls,
      onToolCallCancellation,
    });
    await transport.connect({
      websocketUrl: "wss://example.test/live",
      setupPayloadJson: JSON.stringify({ setup: { model: "models/gemini-4-live" } }),
      muted: true,
      speakerMuted: true,
      callbacks,
    });
    const ws = FakeWebSocket.instances[0]!;
    ws.emitOpen();
    ws.emitServerMessage({ setupComplete: {} });

    ws.emitServerMessage({
      toolCall: {
        functionCalls: [
          { id: "call-1", name: "move_orb", args: { anchor: "top-right" } },
          { id: "call-2", name: "set_orb_mood", args: { mood: "happy" } },
        ],
      },
    });
    expect(onToolCalls).toHaveBeenCalledTimes(1);
    expect(onToolCalls).toHaveBeenCalledWith([
      { id: "call-1", name: "move_orb", args: { anchor: "top-right" } },
      { id: "call-2", name: "set_orb_mood", args: { mood: "happy" } },
    ]);

    ws.emitServerMessage({
      toolCallCancellation: { ids: ["call-1"] },
    });
    expect(onToolCallCancellation).toHaveBeenCalledWith(["call-1"]);

    transport.sendToolResponses([
      { id: "call-1", name: "move_orb", outputJson: '{"ok":true}' },
      { id: "call-2", name: "set_orb_mood", outputJson: '{"ok":true}' },
    ]);

    const messages = ws.sentJson();
    expect(messages[1]).toEqual({
      toolResponse: {
        functionResponses: [{ id: "call-2", name: "set_orb_mood", response: { ok: true } }],
      },
    });
    transport.close();
  });

  it("seeds initial history via clientContent + audioStreamEnd before emitting onReady", async () => {
    const transport = new GeminiLiveTransport();
    const onReady = vi.fn();
    const callbacks = createCallbacks({ onReady });
    await transport.connect({
      websocketUrl: "wss://example.test/live",
      setupPayloadJson: JSON.stringify({ setup: { model: "models/gemini-4-live" } }),
      muted: true,
      speakerMuted: true,
      initialHistoryTurns: [
        { role: "user", text: "Remember codename Nebula." },
        { role: "model", text: "Got it, Nebula!" },
      ],
      callbacks,
    });
    const ws = FakeWebSocket.instances[0]!;
    ws.emitOpen();
    ws.emitServerMessage({ setupComplete: {} });

    expect(onReady).toHaveBeenCalledTimes(1);
    const messages = ws.sentJson();
    expect(messages[1]).toEqual({
      clientContent: {
        turns: [
          { role: "user", parts: [{ text: "Remember codename Nebula." }] },
          { role: "model", parts: [{ text: "Got it, Nebula!" }] },
        ],
        turnComplete: true,
      },
    });
    expect(messages[2]).toEqual({
      realtimeInput: { audioStreamEnd: true },
    });
    transport.close();
  });

  it("surfaces sessionResumptionUpdate and goAway callbacks and rotates assistant turn IDs on interruption", async () => {
    const transport = new GeminiLiveTransport();
    const assistantTurnIds: Array<string> = [];
    const onSessionResumptionUpdate = vi.fn();
    const onGoAway = vi.fn();
    const callbacks = createCallbacks({
      onSessionResumptionUpdate,
      onGoAway,
      onAssistantTranscriptDelta: (turnId) => {
        assistantTurnIds.push(turnId);
      },
    });
    await transport.connect({
      websocketUrl: "wss://example.test/live",
      setupPayloadJson: JSON.stringify({ setup: { model: "models/gemini-4-live" } }),
      muted: true,
      speakerMuted: true,
      callbacks,
    });
    const ws = FakeWebSocket.instances[0]!;
    ws.emitOpen();
    ws.emitServerMessage({ setupComplete: {} });

    ws.emitServerMessage({
      sessionResumptionUpdate: { newHandle: "resume-handle-42", resumable: true },
    });
    expect(onSessionResumptionUpdate).toHaveBeenCalledWith({
      handle: "resume-handle-42",
      resumable: true,
    });

    ws.emitServerMessage({ goAway: { timeLeft: "30s" } });
    expect(onGoAway).toHaveBeenCalledWith("30s");

    ws.emitServerMessage({
      serverContent: { outputTranscription: { text: "First reply..." } },
    });
    ws.emitServerMessage({
      serverContent: { interrupted: true },
    });
    ws.emitServerMessage({
      serverContent: { outputTranscription: { text: "Second reply after barge-in." } },
    });

    expect(assistantTurnIds).toHaveLength(2);
    expect(assistantTurnIds[0]).not.toBe(assistantTurnIds[1]);
    transport.close();
  });

  it("rotates user turn IDs on inputTranscription.finished and supports mid-session contextUpdate", async () => {
    const transport = new GeminiLiveTransport();
    const userTurnIds: Array<string> = [];
    const callbacks = createCallbacks({
      onUserTranscriptDelta: (turnId) => {
        userTurnIds.push(turnId);
      },
    });
    await transport.connect({
      websocketUrl: "wss://example.test/live",
      setupPayloadJson: JSON.stringify({ setup: { model: "models/gemini-4-live" } }),
      muted: true,
      speakerMuted: true,
      callbacks,
    });
    const ws = FakeWebSocket.instances[0]!;
    ws.emitOpen();
    ws.emitServerMessage({ setupComplete: {} });

    ws.emitServerMessage({
      serverContent: { inputTranscription: { text: "First question", finished: true } },
    });
    ws.emitServerMessage({
      serverContent: { inputTranscription: { text: "Second question", finished: true } },
    });

    expect(userTurnIds).toHaveLength(2);
    expect(userTurnIds[0]).not.toBe(userTurnIds[1]);

    expect(transport.sendContextUpdate("Updated UI context")).toBe(true);
    expect(ws.sentJson().at(-1)).toEqual({
      contextUpdate: {
        systemInstruction: {
          parts: [{ text: "Updated UI context" }],
        },
      },
    });
    transport.close();
  });
});
