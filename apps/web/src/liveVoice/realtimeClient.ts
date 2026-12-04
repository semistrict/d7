import type { AnyRouter } from "@tanstack/react-router";
import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  appendRealtimeVoiceConversation,
  createRealtimeVoiceSession,
  executeRealtimeVoiceTool,
  getRealtimeVoiceConversation,
  logRealtimeVoiceEvent,
  pollOrbSubagentEvents,
  respondOrbClientTool,
} from "@t3tools/client-runtime/voice-input";
import {
  clampRealtimeVoiceSpeechRate,
  DEFAULT_REALTIME_VOICE_SPEECH_RATE,
  DEFAULT_REALTIME_VOICE_THINKING_LEVEL,
  isRealtimeVoiceError,
  normalizeRealtimeVoiceModel,
  normalizeRealtimeVoiceName,
  realtimeVoiceNamesForProvider,
  type ModelSelection,
  type OrbSubagentRunSnapshot,
  type RealtimeVoiceConversationAppendEntry,
  type RealtimeVoiceModel,
  type RealtimeVoiceName,
  type RealtimeVoiceProvider,
  type RealtimeVoiceThinkingLevel,
} from "@t3tools/contracts";

import {
  ALL_REALTIME_SERVER_TOOL_NAMES,
  DELEGATED_CLIENT_TOOL_NAMES,
  DIRECT_REALTIME_SERVER_TOOL_NAMES,
} from "@t3tools/shared/realtimeVoiceTools";

import { updateClientSettings } from "../hooks/useSettings";
import { runEnvironmentSpeech } from "../speech/runEnvironmentSpeech";
import {
  GeminiLiveTransport,
  type GeminiLiveHistoryTurn,
  type GeminiLiveToolCall,
} from "./geminiLiveSession";
import { OpenAiResponseSequencer } from "./openAiResponseSequencer";
import {
  liveVoiceAudioTelemetry,
  resetLiveVoiceAudioTelemetry,
  useLiveVoiceStore,
} from "./liveVoiceStore";
import { isOrbWhistlePlaying, stopOrbWhistle, subscribeOrbWhistleState } from "./orbWhistleSynth";
import {
  buildUiContextSummary,
  executeClientRealtimeTool,
  type LiveVoiceRouteContext,
} from "./uiController";

const ORB_LAST_ACTIVE_STORAGE_KEY = "t3code:live-voice:last-active-at";
const ORB_GREETING_COOLDOWN_MS = 2 * 60 * 60 * 1000;

function readLastOrbActiveAt(): number | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(ORB_LAST_ACTIVE_STORAGE_KEY);
    if (!raw) return null;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  } catch {
    return null;
  }
}

function recordOrbActiveAt(now = Date.now()): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(ORB_LAST_ACTIVE_STORAGE_KEY, String(now));
  } catch {
    // Ignore storage errors (private browsing / quota).
  }
}

function buildFirstInvocationGreetingPrompt(now: number, lastActiveAt: number | null): string {
  const hour = new Date(now).getHours();
  const partOfDay =
    hour < 5
      ? "late night"
      : hour < 12
        ? "morning"
        : hour < 17
          ? "afternoon"
          : hour < 21
            ? "evening"
            : "night";
  const localTime = new Date(now).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const gapPhrase =
    lastActiveAt === null
      ? "for the first time"
      : `after about ${Math.max(2, Math.round((now - lastActiveAt) / (60 * 60 * 1000)))} hours away`;
  // oxlint-disable-next-line t3code/no-untranslated-copy -- model-facing realtime prompt
  return `[System: The user just summoned you ${gapPhrase} (local time is ${localTime}, ${partOfDay}). Give a warm, brief, playful one-sentence greeting tailored to the time of day and invite them to jump in. Do not mention this system note.]`;
}

const DIRECT_CLIENT_TOOL_NAMES = new Set<string>([
  "get_ui_context",
  "move_orb",
  "point_to_element",
  "clear_spotlight",
  "clear_drawings",
  "scroll_ui",
  "interact_ui",
  "navigate_ui",
  "dismiss_visual",
  "set_orb_mood",
  "dance_orb",
  "guide_app_tour",
]);

const DIRECT_SERVER_TOOL_NAMES = new Set<string>(
  [...DIRECT_REALTIME_SERVER_TOOL_NAMES].filter((name) => name !== "read_thread"),
);

const TOOL_STATUS_LABELS: Readonly<Record<string, string>> = {
  get_ui_context: "Looking around…",
  move_orb: "Hopping over…",
  point_to_element: "Look right here…",
  draw_on_screen: "Sketching with crayons…",
  preview_drawing: "Checking crayon sketch…",
  clear_drawings: "Clearing sketches…",
  scroll_ui: "Scrolling view…",
  interact_ui: "Tapping UI…",
  navigate_ui: "Navigating…",
  show_visual: "Sketching visual…",
  dance_orb: "Dancing…",
  express_orb: "Expressing…",
  preview_orb_expression: "Previewing animation…",
  whistle_orb: "Whistling…",
  set_speaking_speed: "Adjusting speaking speed…",
  set_voice: "Switching voice…",
  control_call: "Wrapping up…",
  list_projects: "Checking projects…",
  list_threads: "Checking threads…",
  read_thread: "Reading thread…",
  create_thread: "Launching agent thread…",
  send_to_thread: "Sending to thread…",
  interrupt_thread: "Interrupting thread…",
  list_files: "Browsing files…",
  read_file: "Reading file…",
  search_code: "Searching codebase…",
  write_file: "Writing file…",
  edit_file: "Editing file…",
  git_status: "Checking git status…",
  git_diff: "Inspecting git diff…",
  run_command: "Running command…",
  search_orb_history: "Searching memory…",
  send_to_mini_orb: "Messaging mini-orb…",
  read_mini_orb: "Reading mini-orb…",
  file_system_issue: "Filing system issue…",
  list_system_issues: "Reading system issues…",
};

export interface MiniOrbThreadBridge {
  readonly sendMessage: (input: {
    readonly message: string;
    readonly label?: string | undefined;
    readonly uiContext?: string | undefined;
    readonly activeProjectId?: string | null | undefined;
    readonly activeThreadId?: string | null | undefined;
    readonly workspaceCwd?: string | null | undefined;
  }) => Promise<{
    readonly threadId: string;
    readonly label: string;
    readonly providerName: string;
    readonly model: string;
    readonly created: boolean;
  }>;
  readonly readResponses: (input: { readonly limit?: number | undefined }) => Promise<{
    readonly exists: boolean;
    readonly threadId: string;
    readonly status: "running" | "idle";
    readonly latestRunStatus: string | null;
    readonly turnCount: number;
    readonly messages: ReadonlyArray<{
      readonly role: "user" | "assistant" | "system";
      readonly text: string;
      readonly createdAt: string;
    }>;
  }>;
  readonly interruptActiveRun: () => Promise<void>;
}

interface RealtimeServerEvent {
  readonly type: string;
  readonly call_id?: string;
  readonly item_id?: string;
  readonly response_id?: string;
  readonly audio_start_ms?: number;
  readonly audio_end_ms?: number;
  readonly name?: string;
  readonly arguments?: string;
  readonly delta?: string;
  readonly transcript?: string;
  readonly session?: Record<string, unknown>;
  readonly response?: {
    readonly id?: string;
    readonly status?: string;
    readonly status_details?: unknown;
    readonly output?: ReadonlyArray<{
      readonly type?: string;
      readonly role?: string;
      readonly name?: string;
    }>;
    readonly usage?: unknown;
  };
  readonly error?: {
    readonly code?: string;
    readonly message?: string;
    readonly param?: string;
    readonly event_id?: string;
  };
}

function summarizeToolArgs(name: string, args: Record<string, unknown>): string {
  const path = typeof args.path === "string" ? args.path : null;
  const query = typeof args.query === "string" ? args.query : null;
  const target = typeof args.target === "string" ? args.target : null;
  const command = typeof args.command === "string" ? args.command : null;
  const title = typeof args.title === "string" ? args.title : null;
  const voice = typeof args.voice === "string" ? args.voice : null;
  const direction = typeof args.direction === "string" ? args.direction : null;
  const speed = typeof args.speed === "number" && Number.isFinite(args.speed) ? args.speed : null;
  if (path) return `${name} · ${path}`;
  if (query) return `${name} · "${query}"`;
  if (target) return `${name} · ${target}`;
  if (command) return `${name} · ${command.slice(0, 48)}`;
  if (title) return `${name} · ${title}`;
  if (voice) return `${name} · ${voice}`;
  if (speed !== null) return `${name} · ${clampRealtimeVoiceSpeechRate(speed)}x`;
  if (direction) return `${name} · ${direction}`;
  return name;
}

function pacingGuidanceForRate(rate: number): string {
  if (rate >= 1.35) {
    // oxlint-disable-next-line t3code/no-untranslated-copy -- model-facing pacing guidance, not user-facing UI
    return "Speak briskly and energetically, noticeably faster than normal.";
  }
  if (rate >= 1.12) {
    // oxlint-disable-next-line t3code/no-untranslated-copy -- model-facing pacing guidance, not user-facing UI
    return "Speak slightly faster and snappier than normal.";
  }
  if (rate <= 0.78) {
    // oxlint-disable-next-line t3code/no-untranslated-copy -- model-facing pacing guidance, not user-facing UI
    return "Speak slowly, calmly, and unhurriedly.";
  }
  if (rate <= 0.92) {
    // oxlint-disable-next-line t3code/no-untranslated-copy -- model-facing pacing guidance, not user-facing UI
    return "Speak slightly slower and more relaxed than normal.";
  }
  // oxlint-disable-next-line t3code/no-untranslated-copy -- model-facing pacing guidance, not user-facing UI
  return "Speak at a natural, balanced normal pace.";
}

function extractRealtimeErrorInfo(error: unknown): {
  readonly message: string;
  readonly needsApiKey: boolean;
} {
  if (isRealtimeVoiceError(error)) {
    return {
      message: error.message,
      needsApiKey: error.reason === "missing-key" || error.reason === "rejected-key",
    };
  }
  if (
    error !== null &&
    typeof error === "object" &&
    "cause" in error &&
    isRealtimeVoiceError((error as { cause: unknown }).cause)
  ) {
    const inner = (error as { cause: unknown }).cause;
    if (isRealtimeVoiceError(inner)) {
      return {
        message: inner.message,
        needsApiKey: inner.reason === "missing-key" || inner.reason === "rejected-key",
      };
    }
  }
  const message = thrownErrorMessage(error) ?? "Could not start Live Voice session.";
  return {
    message,
    needsApiKey: /api key|missing-key/i.test(message),
  };
}

const GLOBAL_CLEANUP_KEY = "__t3LiveVoiceCleanup";

function runGlobalLiveVoiceCleanup(): void {
  const holder = globalThis as Record<string, unknown>;
  const prev = holder[GLOBAL_CLEANUP_KEY];
  if (typeof prev === "function") {
    try {
      (prev as () => void)();
    } catch {
      // Ignore cleanup errors from superseded instances.
    }
    delete holder[GLOBAL_CLEANUP_KEY];
  }
}

function registerGlobalLiveVoiceCleanup(cleanup: () => void): void {
  (globalThis as Record<string, unknown>)[GLOBAL_CLEANUP_KEY] = cleanup;
}

class LiveVoiceSessionController {
  private pc: RTCPeerConnection | null = null;
  private dc: RTCDataChannel | null = null;
  private micStream: MediaStream | null = null;
  private remoteAudioEl: HTMLAudioElement | null = null;
  private remoteAudioCloneStream: MediaStream | null = null;
  private audioContext: AudioContext | null = null;
  private inputAnalyser: AnalyserNode | null = null;
  private outputAnalyser: AnalyserNode | null = null;
  private analyserFrameId: number | null = null;
  private geminiTransport: GeminiLiveTransport | null = null;
  private geminiResumptionHandle: string | null = null;
  private geminiResumptionReconnectAttempts = 0;
  private geminiReconnecting = false;
  private pendingEndAction: { readonly hideOrb: boolean; sawSpeech: boolean } | null = null;
  private pendingEndTimer: number | null = null;
  private readonly openAiSequencer = new OpenAiResponseSequencer();
  private openAiAudioWaitTimer: number | null = null;
  private openAiSessionSeeded = false;
  private openAiPendingGreetPrompt: string | null = null;
  private pendingUserTextMessages: Array<string> = [];
  private openAiPendingToolCalls = 0;
  private pendingOpenAiPreviewImages: Array<{
    readonly dataUrl: string;
    readonly caption: string;
  }> = [];
  private backgroundPaused = false;
  private unsubscribeWhistleState: (() => void) | null = null;
  private pendingThreadNotifications: Array<{
    readonly threadId: string;
    readonly title: string;
    readonly status: string;
    readonly summary: string;
    readonly kind?: "thread" | "orb_subagent";
  }> = [];
  private sessionToken = 0;

  private prepared: PreparedConnection | null = null;
  private activeProvider: RealtimeVoiceProvider = "openai";
  private activeModel: RealtimeVoiceModel | null = null;
  private activeVoice: RealtimeVoiceName | null = null;
  private speechRate: number = DEFAULT_REALTIME_VOICE_SPEECH_RATE;
  private thinkingLevel: RealtimeVoiceThinkingLevel = DEFAULT_REALTIME_VOICE_THINKING_LEVEL;
  private miniOrbEnabled = true;
  private router: AnyRouter | null = null;
  private getRouteContext: (() => LiveVoiceRouteContext) | null = null;
  private getActiveWorkspaceCwd: (() => string | null) | null = null;
  private miniOrbBridge: MiniOrbThreadBridge | null = null;
  private subagentModelSelection: ModelSelection | null = null;
  private subagentClientId = `orb-client-${Math.random().toString(36).slice(2, 10)}`;
  private subagentPollToken = 0;
  private subagentPollActive = false;
  private subagentAfterSeq: number | undefined = undefined;
  private hydratedEnvironmentId: string | null = null;
  private hydrateGeneration = 0;
  private persistedTextById = new Map<string, string>();
  private openAiAudioSender: RTCRtpSender | null = null;
  private openAiMicInitPromise: Promise<void> | null = null;

  public getActiveEnvironmentId(): string | null {
    return this.prepared?.environmentId ?? null;
  }

  public getSessionGeneration(): number {
    return this.sessionToken;
  }

  public resetTranscriptForEnvironment(environmentId: string | null): void {
    if (
      this.hydratedEnvironmentId === environmentId &&
      useLiveVoiceStore.getState().transcriptEnvironmentId === environmentId
    ) {
      return;
    }
    this.hydrateGeneration += 1;
    this.hydratedEnvironmentId = null;
    this.persistedTextById.clear();
    useLiveVoiceStore.getState().switchTranscriptEnvironment(environmentId);
  }

  public async hydrateConversation(prepared: PreparedConnection): Promise<void> {
    if (this.hydratedEnvironmentId === prepared.environmentId) return;
    this.hydratedEnvironmentId = prepared.environmentId;
    const generation = ++this.hydrateGeneration;
    this.persistedTextById.clear();
    useLiveVoiceStore.getState().switchTranscriptEnvironment(prepared.environmentId);
    try {
      const snapshot = await runEnvironmentSpeech(getRealtimeVoiceConversation(prepared));
      if (generation !== this.hydrateGeneration) return;
      for (const message of snapshot.messages) {
        this.persistedTextById.set(
          message.id,
          message.role === "tool"
            ? `${message.toolStatus ?? "done"}:${message.text}`
            : message.text,
        );
      }
      useLiveVoiceStore.getState().hydrateConversation(prepared.environmentId, snapshot);
      this.logEvent("info", "conversation.hydrated", {
        environmentId: prepared.environmentId,
        totalMessages: snapshot.totalMessages,
        loadedMessages: snapshot.messages.length,
        compactedUpToSeq: snapshot.compactedUpToSeq,
        summaryChars: snapshot.summary.length,
      });
    } catch (error) {
      if (generation !== this.hydrateGeneration) return;
      this.hydratedEnvironmentId = null;
      this.logEvent("warn", "conversation.hydrateFailed", {
        environmentId: prepared.environmentId,
        error: thrownErrorMessage(error) ?? String(error),
      });
    }
  }

  private persistEntries(
    entries: ReadonlyArray<RealtimeVoiceConversationAppendEntry>,
  ): Promise<void> {
    const prepared = this.prepared;
    if (!prepared || entries.length === 0) return Promise.resolve();
    const storeEnvId = useLiveVoiceStore.getState().transcriptEnvironmentId;
    if (storeEnvId !== null && storeEnvId !== prepared.environmentId) return Promise.resolve();
    const toSend: Array<RealtimeVoiceConversationAppendEntry> = [];
    for (const entry of entries) {
      const fingerprint =
        entry.role === "tool" ? `${entry.toolStatus ?? "done"}:${entry.text}` : entry.text.trim();
      if (entry.role !== "tool" && !fingerprint) continue;
      if (this.persistedTextById.get(entry.id) === fingerprint) continue;
      this.persistedTextById.set(entry.id, fingerprint);
      toSend.push(entry);
    }
    if (toSend.length === 0) return Promise.resolve();
    const boundEnvId = prepared.environmentId;
    return runEnvironmentSpeech(
      appendRealtimeVoiceConversation(prepared, { entries: toSend }),
    ).then(
      () => undefined,
      (error) => {
        if (this.hydratedEnvironmentId === boundEnvId) {
          for (const entry of toSend) {
            this.persistedTextById.delete(entry.id);
          }
        }
        this.logEvent("warn", "conversation.persistFailed", {
          count: toSend.length,
          error: thrownErrorMessage(error) ?? String(error),
        });
      },
    );
  }

  private flushPendingTranscriptToServer(): Promise<void> {
    if (!this.prepared) return Promise.resolve();
    const entries: Array<RealtimeVoiceConversationAppendEntry> = [];
    for (const item of useLiveVoiceStore.getState().transcript) {
      if (item.kind === "tool") {
        if (item.status === "running") continue;
        entries.push({
          id: item.id,
          role: "tool",
          text: (item.outputPreview ?? "").slice(0, 420),
          toolName: item.name,
          toolSummary: item.summary,
          toolStatus: item.status,
          createdAt: item.createdAt,
          provider: this.activeProvider,
        });
      } else {
        if (item.id.startsWith("err-")) continue;
        const text = item.text.trim();
        if (!text) continue;
        entries.push({
          id: item.id,
          role: item.kind,
          text,
          createdAt: item.createdAt,
          provider: this.activeProvider,
        });
      }
    }
    return this.persistEntries(entries);
  }

  private async flushPendingTranscriptBounded(timeoutMs = 1500): Promise<void> {
    await Promise.race([
      this.flushPendingTranscriptToServer(),
      new Promise<void>((resolve) => {
        window.setTimeout(resolve, timeoutMs);
      }),
    ]);
  }

  public async start(options: {
    readonly prepared: PreparedConnection;
    readonly provider: RealtimeVoiceProvider;
    readonly model: RealtimeVoiceModel;
    readonly voice: RealtimeVoiceName;
    readonly speechRate?: number;
    readonly thinkingLevel?: RealtimeVoiceThinkingLevel;
    readonly miniOrbEnabled?: boolean;
    readonly router: AnyRouter;
    readonly getRouteContext: () => LiveVoiceRouteContext;
    readonly getActiveWorkspaceCwd?: () => string | null;
    readonly miniOrbBridge?: MiniOrbThreadBridge;
    readonly subagentModelSelection?: ModelSelection | null;
    readonly resumeNote?: string;
    readonly greetOnReadyPrompt?: string;
    readonly startMuted?: boolean;
    readonly startSpeakerMuted?: boolean;
    readonly initialTextMessage?: string;
  }): Promise<void> {
    const store = useLiveVoiceStore.getState();
    if (!options.resumeNote && (store.phase === "connecting" || store.phase === "active")) {
      if (options.initialTextMessage) {
        this.queueTextMessage(options.initialTextMessage);
      }
      return;
    }

    // Ensure no superseded session (including pre-HMR instances) stays alive in the background.
    runGlobalLiveVoiceCleanup();
    this.cleanupResources();
    registerGlobalLiveVoiceCleanup(() => {
      this.sessionToken += 1;
      this.cleanupResources();
    });

    this.unsubscribeWhistleState = subscribeOrbWhistleState((playing) => {
      if (token !== this.sessionToken) return;
      const current = useLiveVoiceStore.getState();
      const effectiveMicEnabled = !playing && !current.muted && !this.backgroundPaused;
      if (this.micStream) {
        for (const track of this.micStream.getAudioTracks()) {
          track.enabled = effectiveMicEnabled;
        }
      }
      if (this.geminiTransport) {
        this.geminiTransport.setMuted(!effectiveMicEnabled);
      }
      if (playing) {
        if (this.dc && this.dc.readyState === "open") {
          this.sendOpenAiEvent({ type: "input_audio_buffer.clear" });
        }
        if (current.userSpeaking) {
          current.setUserSpeaking(false, false);
        }
      } else {
        this.flushPendingThreadNotifications();
        this.maybeSendOpenAiResponseCreate();
      }
    });

    if (options.startMuted !== undefined) {
      store.setMuted(options.startMuted);
    }
    if (options.startSpeakerMuted !== undefined) {
      store.setSpeakerMuted(options.startSpeakerMuted);
    }
    if (options.initialTextMessage?.trim()) {
      this.pendingUserTextMessages.push(options.initialTextMessage.trim());
    }

    const token = ++this.sessionToken;
    const provider = options.provider;
    const model = normalizeRealtimeVoiceModel(provider, options.model);
    const voice = normalizeRealtimeVoiceName(provider, options.voice);
    const speechRate = clampRealtimeVoiceSpeechRate(options.speechRate ?? this.speechRate);
    const thinkingLevel = options.thinkingLevel ?? this.thinkingLevel;
    const miniOrbEnabled = options.miniOrbEnabled ?? this.miniOrbEnabled;

    const hasDesktopOrb =
      typeof window !== "undefined" && Boolean(window.desktopBridge?.liveVoiceOrb);
    const initiallyBackgrounded =
      !hasDesktopOrb &&
      typeof document !== "undefined" &&
      (document.visibilityState === "hidden" || !document.hasFocus());
    this.backgroundPaused = initiallyBackgrounded;
    store.setBackgroundPaused(initiallyBackgrounded);

    this.prepared = options.prepared;
    useLiveVoiceStore.getState().switchTranscriptEnvironment(options.prepared.environmentId);
    this.activeProvider = provider;
    this.activeModel = model;
    this.activeVoice = voice;
    this.speechRate = speechRate;
    this.thinkingLevel = thinkingLevel;
    this.miniOrbEnabled = miniOrbEnabled;
    this.router = options.router;
    this.getRouteContext = options.getRouteContext;
    if (options.getActiveWorkspaceCwd !== undefined) {
      this.getActiveWorkspaceCwd = options.getActiveWorkspaceCwd;
    }
    if (options.miniOrbBridge !== undefined) {
      this.miniOrbBridge = options.miniOrbBridge;
    }
    if (options.subagentModelSelection !== undefined) {
      this.subagentModelSelection = options.subagentModelSelection;
    }

    const now = Date.now();
    const lastActiveAt = readLastOrbActiveAt();
    const shouldAutoGreet =
      !options.resumeNote &&
      !options.greetOnReadyPrompt &&
      !options.startMuted &&
      !options.startSpeakerMuted &&
      !options.initialTextMessage &&
      (lastActiveAt === null || now - lastActiveAt >= ORB_GREETING_COOLDOWN_MS);
    const greetOnReadyPrompt =
      options.greetOnReadyPrompt ??
      (shouldAutoGreet ? buildFirstInvocationGreetingPrompt(now, lastActiveAt) : undefined);

    this.logEvent("info", "session.start", {
      provider,
      model,
      voice,
      speechRate,
      autoGreet: shouldAutoGreet,
    });

    store.setPhase("connecting", {
      errorMessage: null,
      errorNeedsOpenAiKey: false,
      model,
      voice,
    });
    store.setMood(options.resumeNote ? "excited" : "curious");
    store.setActivity(
      "thinking",
      options.resumeNote ? `Switching voice to ${voice}…` : "Manifesting...",
    );

    try {
      if (this.hydratedEnvironmentId !== options.prepared.environmentId) {
        await this.hydrateConversation(options.prepared);
        if (token !== this.sessionToken) return;
      }
      if (options.resumeNote) {
        await this.flushPendingTranscriptBounded();
        if (token !== this.sessionToken) return;
      }
      if (provider === "google") {
        await this.startGoogleSession(token, {
          prepared: options.prepared,
          model,
          voice,
          speechRate,
          thinkingLevel,
          getRouteContext: options.getRouteContext,
          ...(options.resumeNote ? { resumeNote: options.resumeNote } : {}),
          ...(greetOnReadyPrompt ? { greetOnReadyPrompt } : {}),
        });
      } else {
        await this.startOpenAiSession(token, {
          prepared: options.prepared,
          model,
          voice,
          speechRate,
          getRouteContext: options.getRouteContext,
          ...(options.resumeNote ? { resumeNote: options.resumeNote } : {}),
          ...(greetOnReadyPrompt ? { greetOnReadyPrompt } : {}),
        });
      }
    } catch (error) {
      if (token !== this.sessionToken) return;
      const info = extractRealtimeErrorInfo(error);
      this.logEvent("error", "session.startError", {
        provider,
        model,
        message: info.message,
        needsApiKey: info.needsApiKey,
      });
      this.cleanupResources();
      useLiveVoiceStore.getState().setPhase("error", {
        errorMessage: info.message,
        errorNeedsOpenAiKey: info.needsApiKey,
      });
    }
  }

  private buildSessionContext(
    getRouteContext: () => LiveVoiceRouteContext,
    resumeNote?: string,
  ): string {
    const base = buildUiContextSummary(getRouteContext());
    if (!resumeNote) return base;
    return `${base}\n\n${resumeNote}`;
  }

  private buildGeminiInitialHistoryTurns(model: RealtimeVoiceModel): Array<GeminiLiveHistoryTurn> {
    if (model.includes("2.5")) return [];
    const storeState = useLiveVoiceStore.getState();
    const sameEnvironment =
      this.prepared !== null && storeState.transcriptEnvironmentId === this.prepared.environmentId;
    if (!sameEnvironment) return [];
    const recentTurns = storeState.transcript
      .filter(
        (entry): entry is Extract<typeof entry, { kind: "user" | "assistant" }> =>
          (entry.kind === "user" || entry.kind === "assistant") &&
          !entry.id.startsWith("err-") &&
          entry.text.trim().length > 0,
      )
      .slice(-12);
    // Never leave an unanswered user turn dangling at the end of seeded history.
    while (recentTurns.length > 0 && recentTurns[recentTurns.length - 1]?.kind === "user") {
      recentTurns.pop();
    }
    return recentTurns.map((entry) => ({
      role: entry.kind === "user" ? "user" : "model",
      text: entry.text.trim().slice(0, 800),
    }));
  }

  private async resumeGoogleSessionTransparently(
    token: number,
    trigger: "goAway" | "close",
    detail: string | null,
  ): Promise<void> {
    if (
      this.geminiReconnecting ||
      token !== this.sessionToken ||
      !this.prepared ||
      !this.getRouteContext ||
      !this.activeModel ||
      !this.activeVoice ||
      !this.geminiResumptionHandle
    ) {
      return;
    }
    if (this.geminiResumptionReconnectAttempts >= 3) {
      this.logEvent("warn", "gemini.sessionResumption.exhausted", { trigger, detail });
      if (trigger === "close") {
        this.stop();
      }
      return;
    }
    this.geminiReconnecting = true;
    this.geminiResumptionReconnectAttempts += 1;
    const handle = this.geminiResumptionHandle;
    const previousTransport = this.geminiTransport;
    this.logEvent("info", "gemini.sessionResumption.reconnecting", {
      trigger,
      detail,
      attempt: this.geminiResumptionReconnectAttempts,
    });
    try {
      await this.flushPendingTranscriptBounded();
      if (token !== this.sessionToken) return;
      await this.startGoogleSession(token, {
        prepared: this.prepared,
        model: this.activeModel,
        voice: this.activeVoice,
        speechRate: this.speechRate,
        thinkingLevel: this.thinkingLevel,
        getRouteContext: this.getRouteContext,
        resumptionHandle: handle,
        isTransparentResume: true,
        previousTransport,
      });
    } catch (error) {
      if (token !== this.sessionToken) return;
      this.logEvent("warn", "gemini.sessionResumption.failed", {
        trigger,
        error: thrownErrorMessage(error) ?? String(error),
      });
      this.geminiResumptionHandle = null;
      if (trigger === "close") {
        this.stop("Google Gemini Live connection closed.");
      }
    } finally {
      if (token === this.sessionToken) {
        this.geminiReconnecting = false;
      }
    }
  }

  private async startGoogleSession(
    token: number,
    options: {
      readonly prepared: PreparedConnection;
      readonly model: RealtimeVoiceModel;
      readonly voice: RealtimeVoiceName;
      readonly speechRate: number;
      readonly thinkingLevel: RealtimeVoiceThinkingLevel;
      readonly getRouteContext: () => LiveVoiceRouteContext;
      readonly resumeNote?: string;
      readonly greetOnReadyPrompt?: string;
      readonly resumptionHandle?: string;
      readonly isTransparentResume?: boolean;
      readonly previousTransport?: GeminiLiveTransport | null;
    },
  ): Promise<void> {
    const uiContext = this.buildSessionContext(options.getRouteContext, options.resumeNote);
    const initialHistoryTurns = options.resumptionHandle
      ? []
      : this.buildGeminiInitialHistoryTurns(options.model);
    const session = await runEnvironmentSpeech(
      createRealtimeVoiceSession(options.prepared, {
        provider: "google",
        model: options.model,
        voice: options.voice,
        speechRate: options.speechRate,
        thinkingLevel: options.thinkingLevel,
        miniOrbEnabled: this.miniOrbEnabled,
        uiContext,
        ...(options.resumptionHandle ? { resumptionHandle: options.resumptionHandle } : {}),
        ...(initialHistoryTurns.length > 0 ? { seedInitialHistory: true } : {}),
      }),
    );
    if (token !== this.sessionToken) return;
    if (session.transport !== "websocket") {
      throw new Error("Expected a WebSocket session for Google Gemini Live.");
    }

    const transport = new GeminiLiveTransport();
    this.geminiTransport = transport;
    if (options.previousTransport && options.previousTransport !== transport) {
      options.previousTransport.close();
    }
    const state = useLiveVoiceStore.getState();
    await transport.connect({
      websocketUrl: session.websocketUrl,
      setupPayloadJson: session.setupPayloadJson,
      muted: state.muted || this.backgroundPaused,
      speakerMuted: state.speakerMuted || this.backgroundPaused,
      ...(initialHistoryTurns.length > 0 ? { initialHistoryTurns } : {}),
      callbacks: {
        onReady: () => {
          if (token !== this.sessionToken || this.geminiTransport !== transport) return;
          recordOrbActiveAt();
          useLiveVoiceStore.getState().setPhase("active", {
            model: session.model,
            voice: session.voice,
          });
          useLiveVoiceStore.getState().setActivity("listening", null);
          if (this.pendingUserTextMessages.length > 0) {
            const queued = this.pendingUserTextMessages.splice(0);
            for (const msg of queued) {
              this.sendTextMessage(msg);
            }
          } else if (
            !options.isTransparentResume &&
            options.greetOnReadyPrompt &&
            !this.backgroundPaused
          ) {
            transport.sendTextMessage(options.greetOnReadyPrompt);
          }
        },
        onError: (message) => {
          if (token !== this.sessionToken || this.geminiTransport !== transport) return;
          this.stop(message);
        },
        onClose: (detail) => {
          if (token !== this.sessionToken || this.geminiTransport !== transport) return;
          if (useLiveVoiceStore.getState().phase !== "active") return;
          const isFatalProtocolClose = detail?.code === 1007 || detail?.code === 1008;
          if (
            !isFatalProtocolClose &&
            this.geminiResumptionHandle &&
            this.geminiResumptionReconnectAttempts < 3
          ) {
            void this.resumeGoogleSessionTransparently(token, "close", detail?.reason ?? null);
          } else {
            this.stop();
          }
        },
        onSessionResumptionUpdate: ({ handle, resumable }) => {
          if (token !== this.sessionToken || this.geminiTransport !== transport) return;
          if (resumable && handle) {
            this.geminiResumptionHandle = handle;
            this.geminiResumptionReconnectAttempts = 0;
          }
        },
        onGoAway: (timeLeft) => {
          if (token !== this.sessionToken || this.geminiTransport !== transport) return;
          if (this.geminiResumptionHandle) {
            void this.resumeGoogleSessionTransparently(token, "goAway", timeLeft);
          }
        },
        onSpeakingStart: () => {
          if (token !== this.sessionToken || this.geminiTransport !== transport) return;
          useLiveVoiceStore.getState().setActivity("speaking", null);
          void this.flushPendingTranscriptToServer();
          if (this.pendingEndAction) {
            this.extendPendingEndWhileSpeaking(token);
          }
        },
        onTurnComplete: () => {
          if (token !== this.sessionToken || this.geminiTransport !== transport) return;
          void this.flushPendingTranscriptToServer();
          if (this.pendingEndAction) {
            const remainingMs = this.geminiTransport?.getRemainingPlaybackMs() ?? 0;
            this.finishPendingEndAfter(token, Math.max(380, remainingMs + 420));
            return;
          }
          const current = useLiveVoiceStore.getState().activity;
          if (current === "speaking" || current === "thinking") {
            useLiveVoiceStore.getState().setActivity("listening", null);
          }
        },
        onUserSpeechChange: (speaking, confirmed) => {
          if (token !== this.sessionToken || this.geminiTransport !== transport) return;
          useLiveVoiceStore.getState().setUserSpeaking(speaking, confirmed);
        },
        onUserTranscriptDelta: (turnId, delta) => {
          if (token !== this.sessionToken || this.geminiTransport !== transport) return;
          useLiveVoiceStore.getState().upsertStreamingTranscript(turnId, "user", delta, "delta");
        },
        onAssistantTranscriptDelta: (turnId, delta) => {
          if (token !== this.sessionToken || this.geminiTransport !== transport) return;
          useLiveVoiceStore
            .getState()
            .upsertStreamingTranscript(turnId, "assistant", delta, "delta");
        },
        onToolCalls: (calls) => {
          if (token !== this.sessionToken || this.geminiTransport !== transport) return;
          void this.runGeminiToolCallBatch(token, transport, calls);
        },
        onToolCallCancellation: (ids) => {
          if (token !== this.sessionToken || this.geminiTransport !== transport) return;
          this.logEvent("info", "gemini.toolCall.cancelled", { count: ids.length, ids });
        },
        onLog: (level, event, detail) => {
          if (token !== this.sessionToken) return;
          this.logEvent(level, event, detail);
        },
      },
    });
  }

  private async ensureOpenAiMicCapture(token: number): Promise<void> {
    if (token !== this.sessionToken || this.micStream) return;
    if (this.openAiMicInitPromise) {
      await this.openAiMicInitPromise;
      return;
    }
    const task = (async () => {
      const audioConstraint: MediaTrackConstraints = {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      };
      const micStream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraint });
      if (token !== this.sessionToken) {
        micStream.getTracks().forEach((track) => track.stop());
        return;
      }
      this.micStream = micStream;
      const store = useLiveVoiceStore.getState();
      const effectiveMuted =
        !this.openAiSessionSeeded || store.muted || this.backgroundPaused || isOrbWhistlePlaying();
      const track = micStream.getAudioTracks()[0] ?? null;
      for (const audioTrack of micStream.getAudioTracks()) {
        audioTrack.enabled = !effectiveMuted;
      }
      if (this.audioContext) {
        const inputSource = this.audioContext.createMediaStreamSource(micStream);
        const inputAnalyser = this.audioContext.createAnalyser();
        inputAnalyser.fftSize = 256;
        inputAnalyser.smoothingTimeConstant = 0.72;
        inputSource.connect(inputAnalyser);
        this.inputAnalyser = inputAnalyser;
      }
      if (this.openAiAudioSender && track) {
        await this.openAiAudioSender.replaceTrack(track);
      }
    })();
    this.openAiMicInitPromise = task;
    try {
      await task;
    } finally {
      if (this.openAiMicInitPromise === task) {
        this.openAiMicInitPromise = null;
      }
    }
  }

  private async startOpenAiSession(
    token: number,
    options: {
      readonly prepared: PreparedConnection;
      readonly model: RealtimeVoiceModel;
      readonly voice: RealtimeVoiceName;
      readonly speechRate: number;
      readonly getRouteContext: () => LiveVoiceRouteContext;
      readonly resumeNote?: string;
      readonly greetOnReadyPrompt?: string;
    },
  ): Promise<void> {
    const startMuted = useLiveVoiceStore.getState().muted || this.backgroundPaused;
    let micStream: MediaStream | null = null;
    if (!startMuted) {
      const audioConstraint: MediaTrackConstraints = {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      };
      micStream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraint });
      if (token !== this.sessionToken) {
        micStream.getTracks().forEach((track) => track.stop());
        return;
      }
      this.micStream = micStream;
    }

    const pc = new RTCPeerConnection();
    this.pc = pc;

    const audioEl = document.createElement("audio");
    audioEl.autoplay = true;
    audioEl.muted = useLiveVoiceStore.getState().speakerMuted || this.backgroundPaused;
    audioEl.style.display = "none";
    document.body.appendChild(audioEl);
    this.remoteAudioEl = audioEl;

    const audioCtx = new AudioContext();
    this.audioContext = audioCtx;
    if (micStream) {
      const inputSource = audioCtx.createMediaStreamSource(micStream);
      const inputAnalyser = audioCtx.createAnalyser();
      inputAnalyser.fftSize = 256;
      inputAnalyser.smoothingTimeConstant = 0.72;
      inputSource.connect(inputAnalyser);
      this.inputAnalyser = inputAnalyser;
    }

    let dc: RTCDataChannel | null = null;
    const disposeLocalAttempt = () => {
      try {
        dc?.close();
      } catch {
        // Ignore close errors.
      }
      try {
        pc.close();
      } catch {
        // Ignore close errors.
      }
      if (micStream) {
        micStream.getTracks().forEach((track) => track.stop());
      }
      audioEl.srcObject = null;
      audioEl.remove();
      void audioCtx.close().catch(() => undefined);
    };

    pc.ontrack = (event) => {
      if (token !== this.sessionToken) return;
      const remoteStream = event.streams[0];
      if (!remoteStream) return;
      audioEl.srcObject = remoteStream;
      void audioEl.play().catch(() => undefined);
      // Clone the remote stream for the analyser so Chromium's native WebRTC AEC reference on audioEl stays untouched.
      if (this.audioContext) {
        if (this.remoteAudioCloneStream) {
          this.remoteAudioCloneStream.getTracks().forEach((t) => t.stop());
        }
        const clone = remoteStream.clone();
        this.remoteAudioCloneStream = clone;
        const outputSource = this.audioContext.createMediaStreamSource(clone);
        const outputAnalyser = this.audioContext.createAnalyser();
        outputAnalyser.fftSize = 256;
        outputAnalyser.smoothingTimeConstant = 0.68;
        outputSource.connect(outputAnalyser);
        this.outputAnalyser = outputAnalyser;
      }
    };

    pc.onconnectionstatechange = () => {
      if (token !== this.sessionToken) return;
      this.logEvent("info", "openai.pc.state", { state: pc.connectionState });
      if (pc.connectionState === "failed" || pc.connectionState === "disconnected") {
        this.stop("Live Voice connection dropped.");
      }
    };

    // Keep mic gated until session.created + history seeding complete so stray audio never races setup.
    if (micStream) {
      for (const track of micStream.getAudioTracks()) {
        track.enabled = false;
        this.openAiAudioSender = pc.addTrack(track, micStream);
      }
    } else {
      const transceiver = pc.addTransceiver("audio", { direction: "sendrecv" });
      this.openAiAudioSender = transceiver.sender;
    }

    this.openAiSessionSeeded = false;
    this.openAiPendingGreetPrompt = options.greetOnReadyPrompt ?? null;

    dc = pc.createDataChannel("oai-events");
    this.dc = dc;
    dc.addEventListener("open", () => {
      if (token !== this.sessionToken) return;
      this.logEvent("info", "openai.dc.open");
      useLiveVoiceStore.getState().setActivity("thinking", "Manifesting...");
      // Fallback: if session.created was already sent before dc.open settled or delayed >1.2s, seed and go live.
      window.setTimeout(() => {
        if (token !== this.sessionToken || this.openAiSessionSeeded) return;
        this.seedOpenAiHistoryAndEnableMic(token);
      }, 1200);
    });
    dc.addEventListener("message", (event) => {
      if (token !== this.sessionToken) return;
      if (typeof event.data !== "string") return;
      this.handleOpenAiEvent(token, event.data);
    });
    dc.addEventListener("close", () => {
      if (token !== this.sessionToken) return;
      if (useLiveVoiceStore.getState().phase === "active") {
        this.stop();
      }
    });

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    if (!offer.sdp) {
      throw new Error("Browser failed to create a WebRTC offer.");
    }

    const uiContext = this.buildSessionContext(options.getRouteContext, options.resumeNote);
    const session = await runEnvironmentSpeech(
      createRealtimeVoiceSession(options.prepared, {
        provider: "openai",
        sdp: offer.sdp,
        model: options.model,
        voice: options.voice,
        speechRate: options.speechRate,
        miniOrbEnabled: this.miniOrbEnabled,
        uiContext,
      }),
    );

    if (token !== this.sessionToken) {
      disposeLocalAttempt();
      return;
    }
    if (session.transport !== "webrtc") {
      throw new Error("Expected a WebRTC answer for OpenAI Realtime.");
    }

    await pc.setRemoteDescription({
      type: "answer",
      sdp: session.answerSdp,
    });
  }

  public stop(errorMessage?: string): void {
    if (useLiveVoiceStore.getState().phase === "active") {
      recordOrbActiveAt();
    }
    this.flushPendingTranscriptToServer();
    this.sessionToken += 1;
    runGlobalLiveVoiceCleanup();
    this.cleanupResources();
    if (errorMessage) {
      this.logEvent("error", "session.stopWithError", { errorMessage });
      useLiveVoiceStore.getState().setPhase("error", {
        errorMessage,
        errorNeedsOpenAiKey: false,
      });
    } else {
      this.logEvent("info", "session.stop");
      useLiveVoiceStore.getState().resetSession();
    }
  }

  public setMuted(next: boolean): void {
    useLiveVoiceStore.getState().setMuted(next);
    const effectiveMuted = next || this.backgroundPaused;
    if (this.geminiTransport) {
      this.geminiTransport.setMuted(effectiveMuted);
    }
    if (this.micStream) {
      for (const track of this.micStream.getAudioTracks()) {
        track.enabled = !effectiveMuted;
      }
    } else if (!effectiveMuted && this.pc && this.openAiAudioSender) {
      const currentToken = this.sessionToken;
      void this.ensureOpenAiMicCapture(currentToken).catch((error) => {
        this.logEvent("warn", "openai.micLazyInitFailed", {
          error: thrownErrorMessage(error) ?? String(error),
        });
      });
    }
  }

  public setBackgroundPaused(paused: boolean): void {
    if (this.backgroundPaused === paused) return;
    this.backgroundPaused = paused;
    const store = useLiveVoiceStore.getState();
    store.setBackgroundPaused(paused);
    const isLive = store.phase === "active" || store.phase === "connecting";
    if (!isLive) return;

    this.logEvent("info", paused ? "session.backgroundPaused" : "session.foregroundResumed");

    const effectiveMicMuted = store.muted || paused;
    const effectiveSpeakerMuted = store.speakerMuted || paused;

    if (this.geminiTransport) {
      this.geminiTransport.setMuted(effectiveMicMuted);
      this.geminiTransport.setSpeakerMuted(effectiveSpeakerMuted);
    }
    if (this.micStream) {
      for (const track of this.micStream.getAudioTracks()) {
        track.enabled = !effectiveMicMuted;
      }
    } else if (!effectiveMicMuted && this.pc && this.openAiAudioSender) {
      const currentToken = this.sessionToken;
      void this.ensureOpenAiMicCapture(currentToken).catch((error) => {
        this.logEvent("warn", "openai.micLazyInitFailed", {
          error: thrownErrorMessage(error) ?? String(error),
        });
      });
    }
    if (this.remoteAudioEl) {
      this.remoteAudioEl.muted = effectiveSpeakerMuted;
    }

    if (paused) {
      stopOrbWhistle();
      this.openAiPendingGreetPrompt = null;
      this.openAiSequencer.clearQueuedCreate();
      if (this.dc && this.dc.readyState === "open") {
        this.sendOpenAiEvent({ type: "input_audio_buffer.clear" });
        if (this.openAiSequencer.isResponseActive) {
          this.sendOpenAiEvent({ type: "response.cancel" });
        }
      }
      if (store.activity === "speaking" || store.activity === "thinking") {
        store.setActivity("listening", null);
      }
    } else {
      this.flushPendingThreadNotifications();
    }
  }

  public setSubagentModelSelection(selection: ModelSelection | null): void {
    this.subagentModelSelection = selection;
  }

  public setMiniOrbEnabled(enabled: boolean): void {
    this.miniOrbEnabled = enabled;
  }

  public async cancelOrbSubagentRun(runId?: string): Promise<void> {
    try {
      await this.miniOrbBridge?.interruptActiveRun();
      if (runId) {
        useLiveVoiceStore.getState().removeOrbSubagent(runId);
      } else {
        useLiveVoiceStore.getState().setActiveOrbSubagents([]);
      }
    } catch {
      // Ignore interrupt errors when disconnected.
    }
  }

  public notifyMiniOrbRunFinished(run: OrbSubagentRunSnapshot): void {
    this.subagentPollActive = false;
    this.notifyOrbSubagentFinished(run);
  }

  private ensureClientToolPollRunning(token: number): void {
    if (this.subagentPollActive && token === this.sessionToken) return;
    this.subagentPollActive = true;
    const pollToken = ++this.subagentPollToken;
    this.subagentAfterSeq = undefined;

    const runLoop = async () => {
      try {
        while (
          token === this.sessionToken &&
          pollToken === this.subagentPollToken &&
          this.subagentPollActive
        ) {
          const prepared = this.prepared;
          if (!prepared) return;
          const pollStartedAt = Date.now();
          try {
            const response = await runEnvironmentSpeech(
              pollOrbSubagentEvents(prepared, {
                clientId: this.subagentClientId,
                ...(this.subagentAfterSeq !== undefined
                  ? { afterSeq: this.subagentAfterSeq, waitMs: 20_000 }
                  : { waitMs: 0 }),
              }),
            );
            if (
              token !== this.sessionToken ||
              pollToken !== this.subagentPollToken ||
              !this.subagentPollActive
            ) {
              return;
            }

            const initialSync = this.subagentAfterSeq === undefined;
            this.subagentAfterSeq = response.latestSeq;

            for (const event of response.events) {
              if (event.type === "client_tool.request") {
                void this.handleOrbSubagentClientTool(token, {
                  requestId: event.requestId,
                  name: event.name,
                  argumentsJson: event.argumentsJson,
                });
              }
            }
            if (!initialSync && response.events.length === 0 && Date.now() - pollStartedAt < 1000) {
              await new Promise<void>((resolve) => {
                window.setTimeout(resolve, 1500);
              });
            }
          } catch {
            if (
              token !== this.sessionToken ||
              pollToken !== this.subagentPollToken ||
              !this.subagentPollActive
            ) {
              return;
            }
            await new Promise<void>((resolve) => {
              window.setTimeout(resolve, 1500);
            });
          }
        }
      } finally {
        if (pollToken === this.subagentPollToken) {
          this.subagentPollActive = false;
        }
      }
    };

    void runLoop();
  }

  private async handleOrbSubagentClientTool(
    token: number,
    request: {
      readonly requestId: string;
      readonly name: string;
      readonly argumentsJson: string;
    },
  ): Promise<void> {
    const prepared = this.prepared;
    if (!prepared || token !== this.sessionToken) return;

    let parsedArgs: Record<string, unknown> = {};
    try {
      const candidate: unknown = JSON.parse(request.argumentsJson || "{}");
      if (candidate !== null && typeof candidate === "object" && !Array.isArray(candidate)) {
        parsedArgs = candidate as Record<string, unknown>;
      }
    } catch {
      parsedArgs = {};
    }

    let ok = false;
    // oxlint-disable-next-line t3code/no-untranslated-copy -- MCP tool error JSON sent to subagent model
    let outputJson = JSON.stringify({ error: "Client UI controller unavailable." });
    let previewImageDataUrl: string | undefined;

    try {
      if (request.name === "whistle_orb") {
        // Wait briefly if Orb is mid-sentence so synth playback never overlaps spoken audio.
        const waitDeadline = performance.now() + 4_500;
        while (
          token === this.sessionToken &&
          (this.openAiSequencer.isAudioBufferActive || this.openAiSequencer.isResponseActive) &&
          performance.now() < waitDeadline
        ) {
          await new Promise<void>((resolve) => {
            window.setTimeout(resolve, 80);
          });
        }
        if (token !== this.sessionToken) return;
      }
      if (this.router && this.getRouteContext) {
        const res = await executeClientRealtimeTool(request.name, parsedArgs, {
          router: this.router,
          getRouteContext: this.getRouteContext,
        });
        ok = res.ok;
        outputJson = JSON.stringify(res.result);
        previewImageDataUrl = res.previewImage?.dataUrl;
      }
    } catch (error) {
      ok = false;
      outputJson = JSON.stringify({
        // oxlint-disable-next-line t3code/no-untranslated-copy -- MCP tool error JSON sent to subagent model
        error: thrownErrorMessage(error) ?? `Failed to execute ${request.name}.`,
      });
    }

    if (token !== this.sessionToken) return;
    try {
      await runEnvironmentSpeech(
        respondOrbClientTool(prepared, {
          clientId: this.subagentClientId,
          requestId: request.requestId,
          ok,
          outputJson,
          ...(previewImageDataUrl !== undefined ? { previewImageDataUrl } : {}),
        }),
      );
    } catch {
      // Ignore response send errors if session closed.
    }
  }

  private notifyOrbSubagentFinished(run: OrbSubagentRunSnapshot): void {
    const store = useLiveVoiceStore.getState();
    const summaryText =
      run.status === "completed"
        ? (run.summary ?? "Finished successfully.")
        : run.status === "cancelled"
          ? "Cancelled."
          : (run.error ?? "Failed to complete the task.");
    store.appendTranscript({
      id: `orb-subagent-${run.runId}-${run.status}`,
      kind: "tool",
      name: "orb_subagent",
      summary: `${run.label} (${run.providerName})`,
      status: run.status === "completed" ? "done" : "error",
      outputPreview: summaryText.slice(0, 600),
      createdAt: Date.now(),
    });
    if (run.status === "cancelled") {
      return;
    }
    this.notifyThreadFinished({
      threadId: run.runId,
      title: `${run.label} (${run.providerName})`,
      status: run.status,
      summary: summaryText,
      kind: "orb_subagent",
    });
  }

  public notifyThreadFinished(info: {
    readonly threadId: string;
    readonly title: string;
    readonly status: string;
    readonly summary: string;
    readonly kind?: "thread" | "orb_subagent";
  }): void {
    const store = useLiveVoiceStore.getState();
    if (store.phase !== "active") return;
    if (this.backgroundPaused || isOrbWhistlePlaying()) {
      const idx = this.pendingThreadNotifications.findIndex((n) => n.threadId === info.threadId);
      if (idx !== -1) {
        this.pendingThreadNotifications[idx] = info;
      } else {
        this.pendingThreadNotifications.push(info);
      }
      return;
    }
    this.deliverThreadNotification(info);
  }

  private flushPendingThreadNotifications(): void {
    if (
      this.backgroundPaused ||
      isOrbWhistlePlaying() ||
      this.pendingThreadNotifications.length === 0
    ) {
      return;
    }
    const queued = this.pendingThreadNotifications.splice(0);
    for (const item of queued) {
      this.deliverThreadNotification(item);
    }
  }

  private deliverThreadNotification(info: {
    readonly threadId: string;
    readonly title: string;
    readonly status: string;
    readonly summary: string;
    readonly kind?: "thread" | "orb_subagent";
  }): void {
    const store = useLiveVoiceStore.getState();
    if (store.phase !== "active" || this.backgroundPaused) return;
    const isOrbSubagent = info.kind === "orb_subagent";
    const cleanSummary = info.summary.trim().slice(0, isOrbSubagent ? 3500 : 320);
    const prompt = isOrbSubagent
      ? info.status === "completed"
        ? `[System: Your internal Orb subagent "${info.title}" just completed. Full report from the subagent:\n${cleanSummary}\n\nSpeak directly to the user right now: if the subagent displayed a visual card or drawing on screen, give a brief 1-sentence cue pointing them to it instead of reading the whole card aloud; otherwise report the concrete findings, key details, and takeaways in 2-4 crisp, natural sentences (do NOT just say "I have a summary ready"). Do not mention this system note.]`
        : `[System: Your internal Orb subagent "${info.title}" failed (status: ${info.status}). Error: ${cleanSummary}\n\nTell the user briefly and clearly what went wrong so they know. Do not mention this system note.]`
      : `[System: Background thread "${info.title}" (id: ${info.threadId}) just finished working (status: ${info.status}).${cleanSummary ? ` Summary: ${cleanSummary}` : ""} Give the user a quick, natural 1-sentence heads-up about what finished. Do not mention this system note.]`;
    this.logEvent("info", "thread.finishedNotified", {
      threadId: info.threadId,
      title: info.title,
      status: info.status,
      kind: info.kind ?? "thread",
      summaryChars: cleanSummary.length,
    });
    store.setMood(info.status === "error" || info.status === "failed" ? "curious" : "happy");
    if (this.geminiTransport) {
      this.geminiTransport.sendTextMessage(prompt);
      return;
    }
    if (!this.dc || this.dc.readyState !== "open") return;
    // Discard any stale ambient VAD buffer before injecting a system notification so room noise
    // or speaker bleed cannot commit a phantom user turn right after Orb reports the result.
    if (!store.userSpeaking || liveVoiceAudioTelemetry.inputLevel < 0.04) {
      this.sendOpenAiEvent({ type: "input_audio_buffer.clear" });
      if (store.userSpeaking) {
        store.setUserSpeaking(false, false);
      }
    }
    this.sendOpenAiEvent({
      type: "conversation.item.create",
      item: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: prompt }],
      },
    });
    this.openAiSequencer.requestCreate("notification");
    this.maybeSendOpenAiResponseCreate();
  }

  public toggleMute(): void {
    this.setMuted(!useLiveVoiceStore.getState().muted);
  }

  public setSpeechRate(nextRate: number): number {
    const clamped = clampRealtimeVoiceSpeechRate(nextRate);
    this.speechRate = clamped;
    if (this.dc && this.dc.readyState === "open") {
      this.sendOpenAiEvent({
        type: "session.update",
        session: {
          type: "realtime",
          audio: {
            output: {
              speed: clamped,
            },
          },
        },
      });
    }
    this.logEvent("info", "session.speechRate", {
      provider: this.activeProvider,
      speechRate: clamped,
    });
    return clamped;
  }

  public switchVoice(
    nextVoice: RealtimeVoiceName,
    options?: { readonly announce?: boolean },
  ): void {
    const normalized = normalizeRealtimeVoiceName(this.activeProvider, nextVoice);
    const prevVoice = this.activeVoice;
    this.activeVoice = normalized;

    const store = useLiveVoiceStore.getState();
    const isLive = store.phase === "active" || store.phase === "connecting";
    if (!isLive || !this.prepared || !this.router || !this.getRouteContext) {
      return;
    }
    if (prevVoice === normalized && store.phase === "active") {
      return;
    }

    this.flushPendingTranscriptToServer();

    const recentConversation = store.transcript
      .filter(
        (entry): entry is Extract<typeof entry, { kind: "user" | "assistant" }> =>
          entry.kind === "user" || entry.kind === "assistant",
      )
      .slice(-6)
      .map((entry) => `${entry.kind === "user" ? "User" : "Orb"}: ${entry.text.slice(0, 220)}`)
      .join("\n");

    const resumeNote = recentConversation
      ? `Voice-switch continuity: you just switched your spoken voice to ${normalized} mid-conversation. Continue naturally without re-introducing yourself from scratch.\nRecent transcript:\n${recentConversation}`
      : `Voice-switch continuity: you just switched your spoken voice to ${normalized} mid-conversation.`;

    const greetOnReadyPrompt =
      options?.announce === false
        ? undefined
        : `[System: You just switched your voice to ${normalized}. Say one quick, playful sentence in your new voice so the user can hear how you sound now, and pick up naturally.]`;

    this.logEvent("info", "session.switchVoice", {
      provider: this.activeProvider,
      from: prevVoice,
      to: normalized,
    });

    void this.start({
      prepared: this.prepared,
      provider: this.activeProvider,
      model: this.activeModel ?? normalizeRealtimeVoiceModel(this.activeProvider, undefined),
      voice: normalized,
      speechRate: this.speechRate,
      thinkingLevel: this.thinkingLevel,
      miniOrbEnabled: this.miniOrbEnabled,
      router: this.router,
      getRouteContext: this.getRouteContext,
      resumeNote,
      ...(greetOnReadyPrompt ? { greetOnReadyPrompt } : {}),
    });
  }

  private scheduleEndCall(token: number, hideOrb: boolean): void {
    this.setMuted(true);
    const store = useLiveVoiceStore.getState();
    store.setSpotlight(null);
    store.selectVisual(null);
    store.setMood("calm");
    store.parkOrb();
    this.pendingEndAction = { hideOrb, sawSpeech: false };
    if (this.pendingEndTimer !== null) {
      window.clearTimeout(this.pendingEndTimer);
    }
    // Generous safety fallback in case the model finishes silently or an audio-stop event is missed.
    this.pendingEndTimer = window.setTimeout(() => {
      if (token !== this.sessionToken) return;
      this.executePendingEnd();
    }, 10_000);
  }

  private extendPendingEndWhileSpeaking(token: number): void {
    if (!this.pendingEndAction) return;
    this.pendingEndAction.sawSpeech = true;
    if (this.pendingEndTimer !== null) {
      window.clearTimeout(this.pendingEndTimer);
    }
    this.pendingEndTimer = window.setTimeout(() => {
      if (token !== this.sessionToken) return;
      this.executePendingEnd();
    }, 15_000);
  }

  private finishPendingEndAfter(token: number, delayMs: number): void {
    if (!this.pendingEndAction) return;
    if (this.pendingEndTimer !== null) {
      window.clearTimeout(this.pendingEndTimer);
    }
    const clampedDelay = Math.max(250, Math.round(delayMs));
    this.pendingEndTimer = window.setTimeout(() => {
      if (token !== this.sessionToken) return;
      this.executePendingEnd();
    }, clampedDelay);
  }

  private executePendingEnd(): void {
    const action = this.pendingEndAction;
    this.pendingEndAction = null;
    if (this.pendingEndTimer !== null) {
      window.clearTimeout(this.pendingEndTimer);
      this.pendingEndTimer = null;
    }
    this.stop();
    if (action?.hideOrb) {
      void updateClientSettings({ liveVoiceOrbVisible: false });
    }
  }

  public toggleSpeakerMuted(): void {
    const next = !useLiveVoiceStore.getState().speakerMuted;
    useLiveVoiceStore.getState().setSpeakerMuted(next);
    const effectiveSpeakerMuted = next || this.backgroundPaused;
    if (this.geminiTransport) {
      this.geminiTransport.setSpeakerMuted(effectiveSpeakerMuted);
    }
    if (this.remoteAudioEl) {
      this.remoteAudioEl.muted = effectiveSpeakerMuted;
    }
  }

  public queueTextMessage(text: string): boolean {
    const trimmed = text.trim();
    if (!trimmed) return false;
    const phase = useLiveVoiceStore.getState().phase;
    if (phase === "active") {
      return this.sendTextMessage(trimmed);
    }
    if (phase === "connecting") {
      this.pendingUserTextMessages.push(trimmed);
      return true;
    }
    return false;
  }

  public sendTextMessage(text: string): boolean {
    const trimmed = text.trim();
    if (!trimmed) return false;
    const now = Date.now();
    const id = `user-text-${now}-${Math.random().toString(36).slice(2, 6)}`;

    if (this.geminiTransport) {
      const sent = this.geminiTransport.sendTextMessage(trimmed);
      if (sent) {
        useLiveVoiceStore.getState().appendTranscript({
          id,
          kind: "user",
          text: trimmed,
          createdAt: now,
        });
        this.persistEntries([
          {
            id,
            role: "user",
            text: trimmed,
            createdAt: now,
            provider: "google",
          },
        ]);
      }
      return sent;
    }

    if (!this.dc || this.dc.readyState !== "open") return false;
    useLiveVoiceStore.getState().appendTranscript({
      id,
      kind: "user",
      text: trimmed,
      createdAt: now,
    });
    this.persistEntries([
      {
        id,
        role: "user",
        text: trimmed,
        createdAt: now,
        provider: "openai",
      },
    ]);
    this.sendOpenAiEvent({
      type: "conversation.item.create",
      item: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: trimmed }],
      },
    });
    this.openAiSequencer.requestCreate("user_text");
    this.maybeSendOpenAiResponseCreate();
    return true;
  }

  private logEvent(
    level: "info" | "warn" | "error",
    event: string,
    detail?: Record<string, unknown>,
  ): void {
    const serialized = detail ? JSON.stringify(detail) : undefined;
    if (level === "error") {
      console.error(`[live-voice] ${event}`, detail ?? "");
    } else if (level === "warn") {
      console.warn(`[live-voice] ${event}`, detail ?? "");
    } else {
      console.info(`[live-voice] ${event}`, detail ?? "");
    }
    const prepared = this.prepared;
    if (!prepared) return;
    void runEnvironmentSpeech(
      logRealtimeVoiceEvent(prepared, {
        level,
        event,
        ...(serialized ? { detail: serialized.slice(0, 2000) } : {}),
      }),
    ).catch(() => undefined);
  }

  private sendOpenAiEvent(payload: Record<string, unknown>): void {
    if (!this.dc || this.dc.readyState !== "open") return;
    this.dc.send(JSON.stringify(payload));
  }

  private seedOpenAiHistoryAndEnableMic(token: number): void {
    if (this.openAiSessionSeeded || token !== this.sessionToken) return;
    this.openAiSessionSeeded = true;
    const storeState = useLiveVoiceStore.getState();
    const sameEnvironment =
      this.prepared !== null && storeState.transcriptEnvironmentId === this.prepared.environmentId;
    const recentTurns = sameEnvironment
      ? storeState.transcript
          .filter(
            (entry): entry is Extract<typeof entry, { kind: "user" | "assistant" }> =>
              (entry.kind === "user" || entry.kind === "assistant") &&
              !entry.id.startsWith("err-") &&
              entry.text.trim().length > 0,
          )
          .slice(-12)
      : [];
    // Never leave an unanswered user turn dangling at the end of seeded history.
    while (recentTurns.length > 0 && recentTurns[recentTurns.length - 1]?.kind === "user") {
      recentTurns.pop();
    }
    let seededChars = 0;
    let userCount = 0;
    let assistantCount = 0;
    for (const entry of recentTurns) {
      const text = entry.text.trim().slice(0, 800);
      seededChars += text.length;
      if (entry.kind === "user") {
        userCount += 1;
        this.sendOpenAiEvent({
          type: "conversation.item.create",
          item: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text }],
          },
        });
      } else {
        assistantCount += 1;
        this.sendOpenAiEvent({
          type: "conversation.item.create",
          item: {
            type: "message",
            role: "assistant",
            status: "completed",
            content: [{ type: "output_text", text }],
          },
        });
      }
    }
    if (recentTurns.length > 0) {
      this.logEvent("info", "openai.seededHistory", {
        count: recentTurns.length,
        userCount,
        assistantCount,
        totalChars: seededChars,
      });
    }
    if (this.micStream) {
      const unmuted = !useLiveVoiceStore.getState().muted && !this.backgroundPaused;
      for (const track of this.micStream.getAudioTracks()) {
        track.enabled = unmuted;
      }
    }
    const store = useLiveVoiceStore.getState();
    recordOrbActiveAt();
    store.setPhase("active", {
      ...(this.activeModel ? { model: this.activeModel } : {}),
      ...(this.activeVoice ? { voice: this.activeVoice } : {}),
    });
    store.setActivity("listening", null);
    this.startTelemetryLoop(token);
    const greet = this.openAiPendingGreetPrompt;
    this.openAiPendingGreetPrompt = null;
    if (this.pendingUserTextMessages.length > 0) {
      const queued = this.pendingUserTextMessages.splice(0);
      for (const msg of queued) {
        this.sendTextMessage(msg);
      }
    } else if (greet && !this.backgroundPaused) {
      this.sendOpenAiEvent({
        type: "conversation.item.create",
        item: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: greet }],
        },
      });
      this.openAiSequencer.requestCreate("greeting");
      this.maybeSendOpenAiResponseCreate();
    }
  }

  private clearOpenAiAudioWaitTimer(): void {
    if (this.openAiAudioWaitTimer !== null) {
      window.clearTimeout(this.openAiAudioWaitTimer);
      this.openAiAudioWaitTimer = null;
    }
  }

  private maybeSendOpenAiResponseCreate(): void {
    if (!this.openAiSequencer.hasQueuedCreate || this.backgroundPaused || isOrbWhistlePlaying()) {
      return;
    }
    const dispatched = this.openAiSequencer.tryDispatch({
      pendingTools: this.openAiPendingToolCalls,
      blocked: this.backgroundPaused || isOrbWhistlePlaying(),
    });
    if (!dispatched) {
      this.logEvent("info", "openai.responseCreate.deferred", {
        responseActive: this.openAiSequencer.isResponseActive,
        pendingTools: this.openAiPendingToolCalls,
        audioBufferActive: this.openAiSequencer.isAudioBufferActive,
      });
      // Safety fallback if output_audio_buffer.stopped is ever missed while waiting to speak post-tool.
      if (
        !this.openAiSequencer.isResponseActive &&
        this.openAiPendingToolCalls === 0 &&
        this.openAiSequencer.isAudioBufferActive &&
        this.openAiAudioWaitTimer === null
      ) {
        const expectedToken = this.sessionToken;
        this.openAiAudioWaitTimer = window.setTimeout(() => {
          this.openAiAudioWaitTimer = null;
          if (expectedToken !== this.sessionToken) return;
          if (this.openAiSequencer.isAudioBufferActive) {
            this.logEvent("warn", "openai.audioBuffer.waitTimeout");
            this.openAiSequencer.onAudioBufferStopped();
            this.maybeSendOpenAiResponseCreate();
          }
        }, 6_000);
      }
      return;
    }
    this.clearOpenAiAudioWaitTimer();
    if (!this.dc || this.dc.readyState !== "open") return;
    if (this.pendingOpenAiPreviewImages.length > 0) {
      const queued = this.pendingOpenAiPreviewImages.splice(0);
      for (const img of queued) {
        this.logEvent("info", "openai.previewImage.sent", {
          dataUrlChars: img.dataUrl.length,
        });
        this.sendOpenAiEvent({
          type: "conversation.item.create",
          item: {
            type: "message",
            role: "user",
            content: [
              { type: "input_text", text: img.caption },
              { type: "input_image", image_url: img.dataUrl },
            ],
          },
        });
      }
    }
    this.logEvent("info", "openai.responseCreate.sent", {
      eventId: dispatched.eventId,
      reason: dispatched.reason,
    });
    this.sendOpenAiEvent({ type: "response.create", event_id: dispatched.eventId });
  }

  private handleOpenAiEvent(token: number, raw: string): void {
    let event: RealtimeServerEvent;
    try {
      event = JSON.parse(raw) as RealtimeServerEvent;
    } catch {
      return;
    }

    const store = useLiveVoiceStore.getState();

    switch (event.type) {
      case "session.created": {
        const sess = event.session ?? {};
        const audio = (sess.audio ?? {}) as Record<string, unknown>;
        const audioIn = (audio.input ?? {}) as Record<string, unknown>;
        const audioOut = (audio.output ?? {}) as Record<string, unknown>;
        this.logEvent("info", "openai.session.created", {
          model: sess.model,
          voice: audioOut.voice,
          speed: audioOut.speed,
          outputModalities: sess.output_modalities,
          turnDetection: audioIn.turn_detection,
          noiseReduction: audioIn.noise_reduction,
          toolCount: Array.isArray(sess.tools) ? sess.tools.length : 0,
        });
        this.seedOpenAiHistoryAndEnableMic(token);
        break;
      }
      case "session.updated": {
        this.logEvent("info", "openai.session.updated");
        break;
      }
      case "input_audio_buffer.speech_started": {
        const truncate = this.openAiSequencer.onSpeechStarted(performance.now());
        if (truncate) {
          this.sendOpenAiEvent({
            type: "conversation.item.truncate",
            ...truncate,
          });
        }
        this.logEvent("info", "openai.vad.speechStarted", {
          itemId: event.item_id,
          audioStartMs: event.audio_start_ms,
          responseActive: this.openAiSequencer.isResponseActive,
          audioBufferActive: this.openAiSequencer.isAudioBufferActive,
          truncatedMs: truncate?.audio_end_ms ?? null,
        });
        store.setUserSpeaking(true, true);
        store.setActivity("listening", null);
        break;
      }
      case "input_audio_buffer.speech_stopped": {
        this.logEvent("info", "openai.vad.speechStopped", {
          itemId: event.item_id,
          audioEndMs: event.audio_end_ms,
        });
        store.setUserSpeaking(false, false);
        store.setActivity("thinking", "Thinking…");
        break;
      }
      case "conversation.item.truncated": {
        this.logEvent("info", "openai.item.truncated", {
          itemId: event.item_id,
          audioEndMs: event.audio_end_ms,
        });
        break;
      }
      case "conversation.item.input_audio_transcription.completed": {
        if (event.transcript && event.transcript.trim().length > 0) {
          const text = event.transcript.trim();
          this.logEvent("info", "openai.transcript.user", {
            itemId: event.item_id,
            chars: text.length,
          });
          const now = Date.now();
          const id = event.item_id ?? `user-${now}`;
          store.appendTranscript({
            id,
            kind: "user",
            text,
            createdAt: now,
          });
          this.persistEntries([
            {
              id,
              role: "user",
              text,
              createdAt: now,
              provider: "openai",
            },
          ]);
        }
        break;
      }
      case "output_audio_buffer.started": {
        this.openAiSequencer.onAudioBufferStarted(performance.now());
        this.logEvent("info", "openai.audioBuffer.started", { responseId: event.response_id });
        store.setActivity("speaking", null);
        if (this.pendingEndAction) {
          this.extendPendingEndWhileSpeaking(token);
        }
        break;
      }
      case "response.output_audio.delta": {
        this.openAiSequencer.onAssistantItemActivity(event.item_id);
        store.setActivity("speaking", null);
        if (this.pendingEndAction) {
          this.extendPendingEndWhileSpeaking(token);
        }
        break;
      }
      case "output_audio_buffer.cleared":
      case "output_audio_buffer.stopped": {
        this.openAiSequencer.onAudioBufferStopped();
        this.clearOpenAiAudioWaitTimer();
        this.logEvent(
          "info",
          event.type === "output_audio_buffer.cleared"
            ? "openai.audioBuffer.cleared"
            : "openai.audioBuffer.stopped",
          { responseId: event.response_id },
        );
        if (this.pendingEndAction) {
          this.finishPendingEndAfter(token, 420);
          break;
        }
        if (this.openAiSequencer.hasQueuedCreate) {
          this.maybeSendOpenAiResponseCreate();
          break;
        }
        if (store.activity === "speaking" || store.activity === "thinking") {
          store.setActivity("listening", null);
        }
        break;
      }
      case "response.created": {
        this.openAiSequencer.onResponseCreated();
        this.logEvent("info", "openai.response.created", {
          responseId: event.response?.id,
          status: event.response?.status,
        });
        break;
      }
      case "response.done": {
        this.openAiSequencer.onResponseDone();
        const outputTypes = Array.isArray(event.response?.output)
          ? event.response.output.map((o) => (o.name ? `${o.type}:${o.name}` : o.type))
          : [];
        this.logEvent("info", "openai.response.done", {
          responseId: event.response?.id,
          status: event.response?.status,
          statusDetails: event.response?.status_details,
          outputTypes,
          audioBufferActive: this.openAiSequencer.isAudioBufferActive,
          pendingTools: this.openAiPendingToolCalls,
        });
        if (this.pendingEndAction) {
          // Wait for output_audio_buffer.stopped when speech is actively draining over WebRTC.
          if (!this.pendingEndAction.sawSpeech) {
            this.finishPendingEndAfter(token, 700);
          } else {
            this.finishPendingEndAfter(token, 4500);
          }
          break;
        }
        if (this.openAiSequencer.hasQueuedCreate) {
          this.maybeSendOpenAiResponseCreate();
          break;
        }
        if (
          !this.openAiSequencer.isAudioBufferActive &&
          (store.activity === "speaking" || store.activity === "thinking")
        ) {
          store.setActivity("listening", null);
        }
        break;
      }
      case "response.output_audio_transcript.delta": {
        this.openAiSequencer.onAssistantItemActivity(event.item_id);
        if (event.delta) {
          store.upsertStreamingTranscript(
            event.item_id ?? "assistant-current",
            "assistant",
            event.delta,
            "delta",
          );
        }
        break;
      }
      case "response.output_audio_transcript.done": {
        if (event.transcript) {
          const text = event.transcript.trim();
          this.logEvent("info", "openai.transcript.assistant", {
            itemId: event.item_id,
            chars: text.length,
          });
          const now = Date.now();
          const id = event.item_id ?? `assistant-${now}`;
          store.upsertStreamingTranscript(id, "assistant", event.transcript, "done");
          if (text) {
            this.persistEntries([
              {
                id,
                role: "assistant",
                text,
                createdAt: now,
                provider: "openai",
              },
            ]);
          }
        }
        break;
      }
      case "response.function_call_arguments.done": {
        if (event.call_id && event.name) {
          this.openAiPendingToolCalls += 1;
          void this.runToolCall(
            token,
            event.call_id,
            event.name,
            event.arguments ?? "{}",
            "openai",
          ).finally(() => {
            if (token !== this.sessionToken) return;
            this.openAiPendingToolCalls = Math.max(0, this.openAiPendingToolCalls - 1);
            this.maybeSendOpenAiResponseCreate();
          });
        }
        break;
      }
      case "error": {
        const message = event.error?.message;
        const code = event.error?.code;
        if (
          code === "conversation_already_has_active_response" ||
          (message && /already has an active response/i.test(message))
        ) {
          const deferred = this.openAiSequencer.onAlreadyActiveResponseError(event.error?.event_id);
          this.logEvent("warn", "openai.responseRaceDeferred", {
            code,
            message,
            deferred,
          });
          break;
        }
        if (message) {
          this.logEvent("warn", "openai.serverError", {
            code,
            param: event.error?.param,
            eventId: event.error?.event_id,
            message,
          });
          store.appendTranscript({
            id: `err-${Date.now()}`,
            kind: "assistant",
            text: `(${message})`,
            createdAt: Date.now(),
          });
        }
        break;
      }
      default:
        break;
    }
  }

  private async runGeminiToolCallBatch(
    token: number,
    transport: GeminiLiveTransport,
    calls: ReadonlyArray<GeminiLiveToolCall>,
  ): Promise<void> {
    const settled = await Promise.all(
      calls.map((call) =>
        this.runToolCall(token, call.id, call.name, JSON.stringify(call.args), "google", {
          deferGeminiResponse: true,
        }),
      ),
    );
    if (token !== this.sessionToken || this.geminiTransport !== transport) return;
    const responses: Array<{
      readonly id: string;
      readonly name: string;
      readonly outputJson: string;
    }> = [];
    for (const item of settled) {
      if (!item) continue;
      if (transport.isToolCallCancelled(item.callId)) continue;
      if (item.previewImage) {
        transport.sendPreviewImage(item.previewImage.dataUrl, item.previewImage.caption);
        this.logEvent("info", "gemini.previewImage.sent", {
          dataUrlChars: item.previewImage.dataUrl.length,
        });
      }
      responses.push({
        id: item.callId,
        name: item.name,
        outputJson: item.outputJson,
      });
    }
    if (responses.length > 0) {
      transport.sendToolResponses(responses);
    }
  }

  private async runToolCall(
    token: number,
    callId: string,
    name: string,
    argumentsJson: string,
    provider: RealtimeVoiceProvider,
    options?: { readonly deferGeminiResponse?: boolean },
  ): Promise<{
    readonly callId: string;
    readonly name: string;
    readonly outputJson: string;
    readonly previewImage?: { readonly dataUrl: string; readonly caption: string };
  } | null> {
    const store = useLiveVoiceStore.getState();
    let parsedArgs: Record<string, unknown> = {};
    try {
      const candidate: unknown = JSON.parse(argumentsJson || "{}");
      if (candidate !== null && typeof candidate === "object" && !Array.isArray(candidate)) {
        parsedArgs = candidate as Record<string, unknown>;
      }
    } catch {
      parsedArgs = {};
    }

    const toolEntryId = `tool-${callId}`;
    this.logEvent("info", "tool.call", {
      provider,
      name,
      callId,
      argKeys: Object.keys(parsedArgs),
      argChars: argumentsJson.length,
    });
    store.setActivity("tool", TOOL_STATUS_LABELS[name] ?? `Running ${name}…`);
    store.appendTranscript({
      id: toolEntryId,
      kind: "tool",
      name,
      summary: summarizeToolArgs(name, parsedArgs),
      status: "running",
      createdAt: Date.now(),
    });

    let ok = false;
    // oxlint-disable-next-line t3code/no-untranslated-copy -- tool response payload sent to the Realtime model, not user-facing UI
    let outputJson = JSON.stringify({ error: "Tool execution failed." });
    let previewImage: { readonly dataUrl: string; readonly caption: string } | undefined;

    try {
      if (name === "set_speaking_speed") {
        const rawSpeed =
          typeof parsedArgs.speed === "number" && Number.isFinite(parsedArgs.speed)
            ? parsedArgs.speed
            : null;
        const direction =
          typeof parsedArgs.direction === "string" ? parsedArgs.direction.toLowerCase() : null;
        let targetRate = this.speechRate;
        if (rawSpeed !== null) {
          targetRate = rawSpeed;
        } else if (direction === "faster") {
          targetRate = this.speechRate + 0.15;
        } else if (direction === "slower") {
          targetRate = this.speechRate - 0.15;
        } else if (direction === "normal") {
          targetRate = DEFAULT_REALTIME_VOICE_SPEECH_RATE;
        } else {
          targetRate = this.speechRate;
        }
        const applied = this.setSpeechRate(targetRate);
        void updateClientSettings({ liveVoiceSpeechRate: applied });
        ok = true;
        outputJson = JSON.stringify({
          ok: true,
          speechRate: applied,
          saved: true,
          guidance: pacingGuidanceForRate(applied),
        });
      } else if (name === "set_voice") {
        const available = realtimeVoiceNamesForProvider(this.activeProvider);
        const currentVoice = this.activeVoice ?? available[0]!;
        const rawVoice = typeof parsedArgs.voice === "string" ? parsedArgs.voice.trim() : "";
        if (!rawVoice) {
          ok = true;
          outputJson = JSON.stringify({
            ok: true,
            provider: this.activeProvider,
            currentVoice,
            availableVoices: available,
          });
        } else {
          let resolved: RealtimeVoiceName | undefined;
          const lower = rawVoice.toLowerCase();
          if (lower === "next") {
            const idx = available.indexOf(currentVoice);
            resolved = available[(idx + 1) % available.length];
          } else if (lower === "random") {
            const others = available.filter((candidate) => candidate !== currentVoice);
            const pool = others.length > 0 ? others : available;
            resolved = pool[Math.floor(Math.random() * pool.length)];
          } else {
            resolved = available.find((candidate) => candidate.toLowerCase() === lower);
          }

          if (!resolved) {
            ok = false;
            outputJson = JSON.stringify({
              // oxlint-disable-next-line t3code/no-untranslated-copy -- tool error payload sent to the Realtime model, not user-facing UI
              error: `Voice '${rawVoice}' is not available for ${this.activeProvider}.`,
              currentVoice,
              availableVoices: available,
            });
          } else if (resolved === currentVoice) {
            ok = true;
            outputJson = JSON.stringify({
              ok: true,
              voice: resolved,
              unchanged: true,
              availableVoices: available,
            });
          } else {
            void updateClientSettings({ liveVoiceVoice: resolved });
            const switchedJson = JSON.stringify({
              ok: true,
              voice: resolved,
              saved: true,
              reconnecting: true,
            });
            this.logEvent("info", "tool.result", {
              provider,
              name,
              callId,
              ok: true,
              outputChars: switchedJson.length,
            });
            useLiveVoiceStore.getState().updateToolTranscript(toolEntryId, "done", switchedJson);
            this.switchVoice(resolved, { announce: true });
            return null;
          }
        }
      } else if (name === "control_call") {
        const action = typeof parsedArgs.action === "string" ? parsedArgs.action : "";
        if (action === "mute") {
          this.setMuted(true);
          store.setMood("calm");
          store.parkOrb();
          ok = true;
          outputJson = JSON.stringify({ ok: true, action: "muted" });
        } else if (action === "end_call" || action === "hide_orb") {
          this.scheduleEndCall(token, action === "hide_orb");
          ok = true;
          outputJson = JSON.stringify({ ok: true, action, closing: true });
        } else if (action === "float_desktop" || action === "dock_window") {
          const supported =
            typeof window !== "undefined" && Boolean(window.desktopBridge?.liveVoiceOrb);
          if (!supported) {
            ok = false;
            outputJson = JSON.stringify({
              // oxlint-disable-next-line t3code/no-untranslated-copy -- tool error payload sent to the Realtime model, not user-facing UI
              error: "Desktop floating orb is only supported in the T3 Code desktop app.",
            });
          } else {
            void updateClientSettings({ liveVoiceDesktopFloat: action === "float_desktop" });
            if (action === "dock_window") {
              void window.desktopBridge?.revealWindow?.();
            }
            ok = true;
            outputJson = JSON.stringify({ ok: true, action });
          }
        } else {
          ok = false;
          outputJson = JSON.stringify({
            // oxlint-disable-next-line t3code/no-untranslated-copy -- tool response payload sent to the Realtime model, not user-facing UI
            error: "action must be mute, end_call, hide_orb, float_desktop, or dock_window.",
          });
        }
      } else if (name === "send_to_mini_orb") {
        if (!this.miniOrbEnabled) {
          ok = false;
          outputJson = JSON.stringify({
            // oxlint-disable-next-line t3code/no-untranslated-copy -- tool error JSON sent to Realtime model
            error: "Mini-Orb is disabled in Settings → Voice. Call your direct tools instead.",
          });
        } else if (!this.prepared || !this.getRouteContext || !this.miniOrbBridge) {
          throw new Error("Environment connection unavailable.");
        } else {
          const message =
            typeof parsedArgs.message === "string" && parsedArgs.message.trim().length > 0
              ? parsedArgs.message.trim()
              : "";
          if (!message) {
            ok = false;
            // oxlint-disable-next-line t3code/no-untranslated-copy -- tool error JSON sent to Realtime model
            outputJson = JSON.stringify({ error: "message is required." });
          } else {
            const label =
              typeof parsedArgs.label === "string" && parsedArgs.label.trim().length > 0
                ? parsedArgs.label.trim().slice(0, 120)
                : undefined;
            const routeContext = this.getRouteContext();
            if (
              routeContext.environmentId &&
              routeContext.environmentId !== this.prepared.environmentId
            ) {
              throw new Error(
                "Active environment changed since Orb started. Reconnect Orb on the current environment before running workspace actions.",
              );
            }
            const uiContext = buildUiContextSummary(routeContext);
            const workspaceCwd = this.getActiveWorkspaceCwd?.() ?? null;
            this.ensureClientToolPollRunning(token);
            const sent = await this.miniOrbBridge.sendMessage({
              message,
              ...(label ? { label } : {}),
              uiContext,
              activeProjectId: routeContext.projectId,
              activeThreadId: routeContext.threadId,
              workspaceCwd,
            });
            useLiveVoiceStore.getState().setMood("excited");
            ok = true;
            outputJson = JSON.stringify({
              ok: true,
              threadId: sent.threadId,
              label: sent.label,
              provider: sent.providerName,
              model: sent.model,
              status: "running",
              note: "Message delivered to your single persistent mini-orb thread (steered if busy). Give the user a quick 1-sentence heads-up; you will automatically be notified when mini-orb finishes, or call read_mini_orb anytime.",
            });
          }
        }
      } else if (name === "read_mini_orb") {
        if (!this.miniOrbEnabled) {
          ok = false;
          outputJson = JSON.stringify({
            // oxlint-disable-next-line t3code/no-untranslated-copy -- tool error JSON sent to Realtime model
            error: "Mini-Orb is disabled in Settings → Voice. Call your direct tools instead.",
          });
        } else if (!this.prepared || !this.miniOrbBridge) {
          throw new Error("Environment connection unavailable.");
        } else {
          const limit =
            typeof parsedArgs.limit === "number" && Number.isFinite(parsedArgs.limit)
              ? parsedArgs.limit
              : undefined;
          const result = await this.miniOrbBridge.readResponses({ limit });
          ok = true;
          outputJson = JSON.stringify(result);
        }
      } else if (
        DIRECT_CLIENT_TOOL_NAMES.has(name) ||
        (!this.miniOrbEnabled && DELEGATED_CLIENT_TOOL_NAMES.has(name))
      ) {
        if (!this.router || !this.getRouteContext) {
          throw new Error("UI controller unavailable.");
        }
        const response = await executeClientRealtimeTool(name, parsedArgs, {
          router: this.router,
          getRouteContext: this.getRouteContext,
        });
        ok = response.ok;
        outputJson = JSON.stringify(response.result);
        previewImage = response.previewImage;
      } else if (
        DIRECT_SERVER_TOOL_NAMES.has(name) ||
        (!this.miniOrbEnabled && ALL_REALTIME_SERVER_TOOL_NAMES.has(name))
      ) {
        if (!this.prepared || !this.getRouteContext) {
          throw new Error("Environment connection unavailable.");
        }
        const routeContext = this.getRouteContext();
        if (
          routeContext.environmentId &&
          routeContext.environmentId !== this.prepared.environmentId
        ) {
          throw new Error(
            "Active environment changed since Orb started. Reconnect Orb on the current environment before running workspace actions.",
          );
        }
        const response = await runEnvironmentSpeech(
          executeRealtimeVoiceTool(this.prepared, {
            name,
            argumentsJson,
            miniOrbEnabled: this.miniOrbEnabled,
            ...(routeContext.projectId ? { projectId: routeContext.projectId } : {}),
            ...(routeContext.threadId ? { threadId: routeContext.threadId } : {}),
          }),
        );
        ok = response.ok;
        outputJson = response.outputJson;
        if (ok && (name === "send_to_thread" || name === "create_thread")) {
          try {
            const parsedOut = JSON.parse(outputJson) as Record<string, unknown>;
            const hasWork =
              name === "send_to_thread" ||
              (typeof parsedArgs.prompt === "string" && parsedArgs.prompt.trim().length > 0) ||
              parsedOut.started === true;
            const watchedId =
              (typeof parsedOut.threadId === "string" && parsedOut.threadId) ||
              (typeof parsedArgs.threadId === "string" && parsedArgs.threadId) ||
              routeContext.threadId ||
              null;
            const watchedTitle =
              (typeof parsedOut.title === "string" && parsedOut.title) ||
              (typeof parsedArgs.title === "string" && parsedArgs.title) ||
              routeContext.threadTitle ||
              "Thread";
            if (hasWork && watchedId && this.prepared) {
              useLiveVoiceStore
                .getState()
                .watchThread(this.prepared.environmentId, watchedId, watchedTitle);
            }
          } catch {
            // Ignore non-JSON tool output.
          }
        }
      } else {
        ok = false;
        outputJson = JSON.stringify({
          // oxlint-disable-next-line t3code/no-untranslated-copy -- tool error payload sent to the Realtime model, not user-facing UI
          error: `Tool '${name}' is not available directly to Orb; use send_to_mini_orb instead.`,
        });
      }
    } catch (error) {
      ok = false;
      outputJson = JSON.stringify({
        // oxlint-disable-next-line t3code/no-untranslated-copy -- tool error payload sent to the Realtime model, not user-facing UI
        error: thrownErrorMessage(error) ?? `Tool ${name} failed.`,
      });
    }

    if (token !== this.sessionToken) return null;

    this.logEvent(ok ? "info" : "warn", "tool.result", {
      provider,
      name,
      callId,
      ok,
      outputChars: outputJson.length,
    });

    useLiveVoiceStore
      .getState()
      .updateToolTranscript(toolEntryId, ok ? "done" : "error", outputJson.slice(0, 420));
    void this.persistEntries([
      {
        id: toolEntryId,
        role: "tool",
        text: outputJson.slice(0, 420),
        toolName: name,
        toolSummary: summarizeToolArgs(name, parsedArgs),
        toolStatus: ok ? "done" : "error",
        createdAt: Date.now(),
        provider,
      },
    ]);
    useLiveVoiceStore.getState().setActivity("thinking", null);

    if (provider === "google") {
      if (options?.deferGeminiResponse) {
        return {
          callId,
          name,
          outputJson,
          ...(previewImage ? { previewImage } : {}),
        };
      }
      if (previewImage) {
        this.geminiTransport?.sendPreviewImage(previewImage.dataUrl, previewImage.caption);
        this.logEvent("info", "gemini.previewImage.sent", {
          dataUrlChars: previewImage.dataUrl.length,
        });
      }
      this.geminiTransport?.sendToolResponse({
        id: callId,
        name,
        outputJson,
      });
      return null;
    }
    this.sendOpenAiEvent({
      type: "conversation.item.create",
      item: {
        type: "function_call_output",
        call_id: callId,
        output: outputJson,
      },
    });
    if (previewImage) {
      this.pendingOpenAiPreviewImages.push(previewImage);
    }
    this.openAiSequencer.requestCreate("tool_output");
    return null;
  }

  private startTelemetryLoop(token: number): void {
    const inputWave = new Uint8Array(256);
    const outputData = new Uint8Array(128);
    let localSpeechActive = false;
    let lastSpeechMs = 0;

    const sample = () => {
      if (token !== this.sessionToken) return;
      if (this.inputAnalyser) {
        const liveState = useLiveVoiceStore.getState();
        const muted = liveState.muted || liveState.backgroundPaused;
        if (muted) {
          liveVoiceAudioTelemetry.inputLevel = 0;
          if (localSpeechActive) {
            localSpeechActive = false;
            useLiveVoiceStore.getState().setUserSpeaking(false, false);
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
              useLiveVoiceStore.getState().setUserSpeaking(true);
            }
          } else if (localSpeechActive && now - lastSpeechMs > 550) {
            localSpeechActive = false;
            useLiveVoiceStore.getState().setUserSpeaking(false);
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

  private cleanupResources(): void {
    if (this.unsubscribeWhistleState) {
      this.unsubscribeWhistleState();
      this.unsubscribeWhistleState = null;
    }
    this.pendingEndAction = null;
    this.openAiSequencer.reset();
    this.openAiSessionSeeded = false;
    this.openAiPendingGreetPrompt = null;
    this.pendingUserTextMessages = [];
    this.openAiPendingToolCalls = 0;
    this.pendingOpenAiPreviewImages = [];
    this.pendingThreadNotifications = [];
    this.geminiResumptionHandle = null;
    this.geminiResumptionReconnectAttempts = 0;
    this.geminiReconnecting = false;
    this.subagentPollActive = false;
    this.backgroundPaused = false;
    this.subagentPollToken += 1;
    this.subagentAfterSeq = undefined;
    this.clearOpenAiAudioWaitTimer();
    if (this.pendingEndTimer !== null) {
      window.clearTimeout(this.pendingEndTimer);
      this.pendingEndTimer = null;
    }
    if (this.geminiTransport) {
      this.geminiTransport.close();
      this.geminiTransport = null;
    }
    if (this.analyserFrameId !== null) {
      window.cancelAnimationFrame(this.analyserFrameId);
      this.analyserFrameId = null;
    }
    try {
      this.dc?.close();
    } catch {
      // Ignore close errors.
    }
    this.dc = null;
    try {
      this.pc?.close();
    } catch {
      // Ignore close errors.
    }
    this.pc = null;
    this.openAiAudioSender = null;
    this.openAiMicInitPromise = null;
    if (this.micStream) {
      for (const track of this.micStream.getAudioTracks()) {
        track.stop();
      }
      this.micStream = null;
    }
    if (this.remoteAudioCloneStream) {
      for (const track of this.remoteAudioCloneStream.getTracks()) {
        track.stop();
      }
      this.remoteAudioCloneStream = null;
    }
    if (this.remoteAudioEl) {
      this.remoteAudioEl.srcObject = null;
      this.remoteAudioEl.remove();
      this.remoteAudioEl = null;
    }
    if (this.audioContext) {
      void this.audioContext.close().catch(() => undefined);
      this.audioContext = null;
    }
    this.inputAnalyser = null;
    this.outputAnalyser = null;
    resetLiveVoiceAudioTelemetry();
  }
}

export const liveVoiceController = new LiveVoiceSessionController();

if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    liveVoiceController.stop();
  });
}

if (typeof window !== "undefined") {
  window.addEventListener("beforeunload", () => {
    runGlobalLiveVoiceCleanup();
  });
}
