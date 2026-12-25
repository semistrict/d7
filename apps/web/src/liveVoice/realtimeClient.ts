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
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  DEFAULT_REALTIME_VOICE_SPEECH_EAGERNESS,
  DEFAULT_REALTIME_VOICE_SPEECH_RATE,
  DEFAULT_REALTIME_VOICE_THINKING_LEVEL,
  type OrbCallInput,
  type OrbSubagentRunSnapshot,
  type RealtimeVoiceConversationAppendEntry,
  type RealtimeVoiceError,
  type RealtimeVoiceModel,
  type RealtimeVoiceName,
  type RealtimeVoiceProvider,
  type RealtimeVoiceSpeechEagerness,
  type RealtimeVoiceThinkingLevel,
  type RealtimeVoiceWebRtcSessionResult,
  clampRealtimeVoiceSpeechRate,
  isMiniOrbThreadId,
  isRealtimeVoiceError,
  normalizeRealtimeVoiceModel,
  normalizeRealtimeVoiceName,
  realtimeVoiceModelSupportsVideo,
  realtimeVoiceNamesForProvider,
} from "@t3tools/contracts/realtimeVoice";

import { orbCallHistory } from "@t3tools/shared/orbOpenAi";
import {
  ALL_REALTIME_SERVER_TOOL_NAMES,
  DELEGATED_CLIENT_TOOL_NAMES,
  DIRECT_REALTIME_SERVER_TOOL_NAMES,
} from "@t3tools/shared/realtimeVoiceTools";

import { isDockyardCloud } from "../cloud/publicConfig";
import { updateClientSettings } from "../hooks/useSettings";
import { startDockyardOrbCall } from "../lib/dockyardApi";
import { runEnvironmentSpeech } from "../speech/runEnvironmentSpeech";
import { subscribeThreadAlerts, type ThreadAlert } from "../threadAlertFeed";
import {
  GeminiLiveTransport,
  type GeminiLiveHistoryTurn,
  type GeminiLiveToolCall,
} from "./geminiLiveSession";
import { OpenAiLiveTransport, type OpenAiLiveVideoMode } from "./openAiLiveSession";
import { resetLiveVoiceAudioTelemetry, useLiveVoiceStore } from "./liveVoiceStore";
import { isOrbWhistlePlaying, stopOrbWhistle, subscribeOrbWhistleState } from "./orbWhistleSynth";
import { SpokenApprovalGate } from "./spokenApproval";
import { describeThreadNeedingUser } from "./threadAlertSpeech";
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

type OpeningPrompt = (threadsNeedingUser: number) => string | undefined;

/** Orb speaks first when threads wait on the user, or when the user has been away a while. */
function buildOpeningPrompt(
  now: number,
  lastActiveAt: number | null,
  threadsNeedingUser: number,
): string | undefined {
  const awayMs = lastActiveAt === null ? null : now - lastActiveAt;
  const beenAway = awayMs === null || awayMs >= ORB_GREETING_COOLDOWN_MS;
  if (!beenAway && threadsNeedingUser === 0) return undefined;
  const localTime = new Date(now).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const gapPhrase =
    awayMs === null
      ? "for the first time"
      : beenAway
        ? `after about ${Math.round(awayMs / (60 * 60 * 1000))} hours away`
        : "again after a short break";
  const opening =
    threadsNeedingUser > 0
      ? `${threadsNeedingUser} of their threads ${threadsNeedingUser === 1 ? "is" : "are"} waiting on them. Skip the small talk: in 1-3 short sentences, say what each waiting thread needs, using the thread status in your instructions, then offer to pass on their answer.`
      : "Nothing is waiting on them. In 1-2 short sentences, greet them and say what failed, is running or finished, using the thread status in your instructions. If you have no thread status, just greet them briefly.";
  // oxlint-disable-next-line t3code/no-untranslated-copy -- model-facing realtime prompt
  return `[System: The user just summoned you ${gapPhrase} (local time is ${localTime}). ${opening} Do not mention this system note.]`;
}

type ThreadNotice =
  | ({ readonly type: "needs_user" } & ThreadAlert)
  | {
      readonly type: "finished";
      readonly threadId: string;
      readonly title: string;
      readonly status: string;
      readonly summary: string;
      readonly source: "thread" | "orb_subagent";
    };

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
  brief_threads: "Checking your threads…",
  answer_thread: "Replying to thread…",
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
  d7_list_workstreams: "Checking workstreams…",
  d7_create_workstream: "Creating workstream…",
  d7_get_workstream: "Reading workstream…",
  d7_update_workstream: "Updating workstream…",
  d7_add_workstream_item: "Adding workstream item…",
  d7_link_workstream_thread: "Linking thread to workstream…",
  d7_suggest_task: "Suggesting task…",
  d7_schedule_rollout: "Scheduling rollout…",
  d7_list_tasks: "Checking team tasks…",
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

function realtimeVoiceErrorOf(error: unknown): RealtimeVoiceError | null {
  if (isRealtimeVoiceError(error)) return error;
  if (error === null || typeof error !== "object" || !("cause" in error)) return null;
  return isRealtimeVoiceError(error.cause) ? error.cause : null;
}

/** Dockyard 7's own pages are always signed in, and it can run their calls without a machine. */
export const canCallWithoutMachine = isDockyardCloud;

function extractRealtimeErrorInfo(error: unknown): {
  readonly message: string;
  readonly needsApiKey: boolean;
} {
  const voiceError = realtimeVoiceErrorOf(error);
  if (voiceError !== null) {
    return {
      message: voiceError.message,
      needsApiKey: voiceError.reason === "missing-key" || voiceError.reason === "rejected-key",
    };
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
  private openAiTransport: OpenAiLiveTransport | null = null;
  private geminiTransport: GeminiLiveTransport | null = null;
  private geminiResumptionHandle: string | null = null;
  private geminiResumptionReconnectAttempts = 0;
  private geminiReconnecting = false;
  private pendingEndAction: { readonly hideOrb: boolean; sawSpeech: boolean } | null = null;
  private pendingEndTimer: number | null = null;
  private pendingUserTextMessages: Array<string> = [];
  private backgroundPaused = false;
  private unsubscribeWhistleState: (() => void) | null = null;
  private activeVideoStream: MediaStream | null = null;
  private videoStreamListeners = new Set<(stream: MediaStream | null) => void>();
  private unsubscribeThreadAlerts: (() => void) | null = null;
  private pendingThreadNotices: Array<ThreadNotice> = [];
  private approvalGate = new SpokenApprovalGate();
  private sessionToken = 0;

  /** The call's machine. Null while a call runs without one, on Dockyard 7 and this page alone. */
  private prepared: PreparedConnection | null = null;
  private activeProvider: RealtimeVoiceProvider = "openai";
  private activeModel: RealtimeVoiceModel | null = null;
  private activeVoice: RealtimeVoiceName | null = null;
  private speechRate: number = DEFAULT_REALTIME_VOICE_SPEECH_RATE;
  private speechEagerness: RealtimeVoiceSpeechEagerness = DEFAULT_REALTIME_VOICE_SPEECH_EAGERNESS;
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

  private get usesMiniOrb(): boolean {
    return this.miniOrbEnabled && this.prepared !== null;
  }

  /** Such a call's transcript exists only on this page, so another environment must not replace it. */
  private get isLiveWithoutMachine(): boolean {
    const { phase } = useLiveVoiceStore.getState();
    return this.prepared === null && (phase === "active" || phase === "connecting");
  }

  public getVideoStream(): MediaStream | null {
    return this.activeVideoStream;
  }

  public subscribeVideoStream(listener: (stream: MediaStream | null) => void): () => void {
    this.videoStreamListeners.add(listener);
    listener(this.activeVideoStream);
    return () => {
      this.videoStreamListeners.delete(listener);
    };
  }

  private publishVideoStream(stream: MediaStream | null): void {
    this.activeVideoStream = stream;
    for (const listener of this.videoStreamListeners) {
      listener(stream);
    }
  }

  public async setVideoMode(mode: OpenAiLiveVideoMode): Promise<OpenAiLiveVideoMode> {
    if (!this.openAiTransport) {
      useLiveVoiceStore.getState().setVideoMode("off");
      this.publishVideoStream(null);
      return "off";
    }
    try {
      return await this.openAiTransport.setVideoMode(mode);
    } catch (error) {
      this.logEvent("warn", "openai.live.videoToggleFailed", {
        mode,
        error: thrownErrorMessage(error) ?? String(error),
      });
      return this.openAiTransport.currentVideoMode;
    }
  }

  public toggleCamera(): Promise<OpenAiLiveVideoMode> {
    const current = useLiveVoiceStore.getState().videoMode;
    return this.setVideoMode(current === "camera" ? "off" : "camera");
  }

  public toggleScreenShare(): Promise<OpenAiLiveVideoMode> {
    const current = useLiveVoiceStore.getState().videoMode;
    return this.setVideoMode(current === "screen" ? "off" : "screen");
  }

  public getActiveEnvironmentId(): string | null {
    return this.prepared?.environmentId ?? null;
  }

  public resetTranscriptForEnvironment(environmentId: string | null): void {
    if (this.isLiveWithoutMachine) return;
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
    if (this.isLiveWithoutMachine) return;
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
    /** Null only where `canCallWithoutMachine()`. */
    readonly prepared: PreparedConnection | null;
    readonly provider: RealtimeVoiceProvider;
    readonly model: RealtimeVoiceModel;
    readonly voice: RealtimeVoiceName;
    readonly speechRate?: number;
    readonly speechEagerness?: RealtimeVoiceSpeechEagerness;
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

    this.unsubscribeThreadAlerts = subscribeThreadAlerts((alert) => this.handleThreadAlert(alert));
    this.unsubscribeWhistleState = subscribeOrbWhistleState((playing) => {
      if (token !== this.sessionToken) return;
      const current = useLiveVoiceStore.getState();
      const effectiveMicEnabled = !playing && !current.muted && !this.backgroundPaused;
      if (this.openAiTransport) {
        this.openAiTransport.setMuted(!effectiveMicEnabled);
      }
      if (this.geminiTransport) {
        this.geminiTransport.setMuted(!effectiveMicEnabled);
      }
      if (playing) {
        if (current.userSpeaking) {
          current.setUserSpeaking(false, false);
        }
      } else {
        this.flushPendingThreadNotices();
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
    // A Gemini key lives on a machine, so a call without one runs on Dockyard 7's OpenAI key.
    const provider = options.prepared === null ? "openai" : options.provider;
    const model = normalizeRealtimeVoiceModel(provider, options.model);
    const voice = normalizeRealtimeVoiceName(provider, options.voice);
    const speechRate = clampRealtimeVoiceSpeechRate(options.speechRate ?? this.speechRate);
    const speechEagerness = options.speechEagerness ?? this.speechEagerness;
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
    useLiveVoiceStore
      .getState()
      .switchTranscriptEnvironment(
        options.prepared?.environmentId ?? options.getRouteContext().environmentId,
      );
    this.activeProvider = provider;
    this.activeModel = model;
    this.activeVoice = voice;
    this.speechRate = speechRate;
    this.speechEagerness = speechEagerness;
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
    const mayOpen =
      !options.resumeNote &&
      !options.startMuted &&
      !options.startSpeakerMuted &&
      !options.initialTextMessage;
    const openingPrompt: OpeningPrompt | undefined = options.greetOnReadyPrompt
      ? () => options.greetOnReadyPrompt
      : mayOpen
        ? (threadsNeedingUser) => buildOpeningPrompt(now, lastActiveAt, threadsNeedingUser)
        : undefined;

    this.logEvent("info", "session.start", {
      provider,
      model,
      voice,
      speechRate,
      speechEagerness,
      mayOpen,
    });

    store.setPhase("connecting", {
      errorMessage: null,
      errorNeedsOpenAiKey: false,
      model,
      voice,
      supportsVideo: provider === "openai" && realtimeVoiceModelSupportsVideo(model),
    });
    store.setMood(options.resumeNote ? "excited" : "curious");
    store.setActivity(
      "thinking",
      options.resumeNote ? `Switching voice to ${voice}…` : "Manifesting...",
    );

    try {
      if (
        options.prepared !== null &&
        this.hydratedEnvironmentId !== options.prepared.environmentId
      ) {
        await this.hydrateConversation(options.prepared);
        if (token !== this.sessionToken) return;
      }
      if (options.resumeNote) {
        await this.flushPendingTranscriptBounded();
        if (token !== this.sessionToken) return;
      }
      if (options.prepared !== null && provider === "google") {
        await this.startGoogleSession(token, {
          prepared: options.prepared,
          model,
          voice,
          speechRate,
          thinkingLevel,
          getRouteContext: options.getRouteContext,
          ...(options.resumeNote ? { resumeNote: options.resumeNote } : {}),
          ...(openingPrompt ? { openingPrompt } : {}),
        });
      } else {
        await this.startOpenAiSession(token, {
          model,
          voice,
          speechRate,
          speechEagerness,
          getRouteContext: options.getRouteContext,
          ...(options.resumeNote ? { resumeNote: options.resumeNote } : {}),
          ...(openingPrompt ? { openingPrompt } : {}),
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
      readonly openingPrompt?: OpeningPrompt;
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
    const opening = options.openingPrompt?.(session.threadsNeedingUser ?? 0);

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
          } else if (!options.isTransparentResume && opening && !this.backgroundPaused) {
            transport.sendTextMessage(opening);
          }
          this.flushPendingThreadNotices();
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

  /**
   * Starts the call through its machine, whose tools and memory it then has. Without a machine, or
   * with one that cannot start a call, Dockyard 7 starts it and only this page's tools work.
   */
  private async createOpenAiCall(
    token: number,
    call: Omit<OrbCallInput, "history">,
  ): Promise<
    Pick<RealtimeVoiceWebRtcSessionResult, "answerSdp" | "sessionId" | "threadsNeedingUser">
  > {
    if (this.prepared !== null) {
      try {
        const session = await runEnvironmentSpeech(
          createRealtimeVoiceSession(this.prepared, {
            provider: "openai",
            ...call,
            miniOrbEnabled: this.miniOrbEnabled,
          }),
        );
        if (session.transport !== "webrtc") {
          throw new Error("Expected a WebRTC answer for OpenAI GPT-Live.");
        }
        return session;
      } catch (error) {
        const refusal = realtimeVoiceErrorOf(error)?.reason;
        const machineCannotCall = refusal === undefined || refusal === "missing-key";
        if (token !== this.sessionToken || !machineCannotCall || !canCallWithoutMachine()) {
          throw error;
        }
        this.logEvent("warn", "session.machineCannotCall", {
          error: thrownErrorMessage(error) ?? String(error),
        });
        this.prepared = null;
      }
    }
    return startDockyardOrbCall({
      ...call,
      history: orbCallHistory(
        useLiveVoiceStore
          .getState()
          .transcript.flatMap((entry) =>
            entry.kind === "tool" || entry.id.startsWith("err-")
              ? []
              : [{ role: entry.kind, text: entry.text }],
          ),
      ),
    });
  }

  private async startOpenAiSession(
    token: number,
    options: {
      readonly model: RealtimeVoiceModel;
      readonly voice: RealtimeVoiceName;
      readonly speechRate: number;
      readonly speechEagerness: RealtimeVoiceSpeechEagerness;
      readonly getRouteContext: () => LiveVoiceRouteContext;
      readonly resumeNote?: string;
      readonly openingPrompt?: OpeningPrompt;
    },
  ): Promise<void> {
    const storeState = useLiveVoiceStore.getState();
    const supportsVideo = realtimeVoiceModelSupportsVideo(options.model);
    let opening: string | undefined;
    const transport = new OpenAiLiveTransport();
    this.openAiTransport = transport;

    const offerSdp = await transport.prepareOffer({
      muted: storeState.muted || this.backgroundPaused || isOrbWhistlePlaying(),
      speakerMuted: storeState.speakerMuted || this.backgroundPaused,
      enableVideo: supportsVideo,
      callbacks: {
        onReady: () => {
          if (token !== this.sessionToken || this.openAiTransport !== transport) return;
          recordOrbActiveAt();
          useLiveVoiceStore.getState().setPhase("active", {
            model: options.model,
            voice: options.voice,
            supportsVideo,
          });
          useLiveVoiceStore.getState().setActivity("listening", null);
          if (this.pendingUserTextMessages.length > 0) {
            const queued = this.pendingUserTextMessages.splice(0);
            for (const msg of queued) {
              this.sendTextMessage(msg);
            }
          } else if (opening && !this.backgroundPaused) {
            transport.appendCommentary(opening);
          }
          this.flushPendingThreadNotices();
        },
        onError: (message) => {
          if (token !== this.sessionToken || this.openAiTransport !== transport) return;
          this.stop(message);
        },
        onServerError: (_code, message) => {
          if (token !== this.sessionToken || this.openAiTransport !== transport) return;
          useLiveVoiceStore.getState().appendTranscript({
            id: `err-${Date.now()}`,
            kind: "assistant",
            text: `(${message})`,
            createdAt: Date.now(),
          });
        },
        onClose: () => {
          if (token !== this.sessionToken || this.openAiTransport !== transport) return;
          if (useLiveVoiceStore.getState().phase === "active") {
            this.stop();
          }
        },
        onAssistantAudioActivity: (speaking) => {
          if (token !== this.sessionToken || this.openAiTransport !== transport) return;
          const store = useLiveVoiceStore.getState();
          if (speaking) {
            store.setActivity("speaking", null);
            void this.flushPendingTranscriptToServer();
            if (this.pendingEndAction) {
              this.extendPendingEndWhileSpeaking(token);
            }
          } else {
            if (this.pendingEndAction) {
              this.finishPendingEndAfter(token, 420);
              return;
            }
            if (store.activity === "speaking") {
              store.setActivity("listening", null);
            }
          }
        },
        onUserSpeechChange: (speaking, confirmed) => {
          if (token !== this.sessionToken || this.openAiTransport !== transport) return;
          useLiveVoiceStore.getState().setUserSpeaking(speaking, confirmed);
        },
        onUserTranscriptDelta: (turnId, delta) => {
          if (token !== this.sessionToken || this.openAiTransport !== transport) return;
          useLiveVoiceStore.getState().upsertStreamingTranscript(turnId, "user", delta, "delta");
        },
        onUserTranscriptFinalized: (turnId, fullText) => {
          if (token !== this.sessionToken || this.openAiTransport !== transport) return;
          useLiveVoiceStore.getState().upsertStreamingTranscript(turnId, "user", fullText, "done");
          void this.persistEntries([
            {
              id: turnId,
              role: "user",
              text: fullText,
              createdAt: Date.now(),
              provider: "openai",
            },
          ]);
        },
        onAssistantTranscriptDelta: (turnId, delta) => {
          if (token !== this.sessionToken || this.openAiTransport !== transport) return;
          useLiveVoiceStore
            .getState()
            .upsertStreamingTranscript(turnId, "assistant", delta, "delta");
        },
        onAssistantTranscriptFinalized: (turnId, fullText) => {
          if (token !== this.sessionToken || this.openAiTransport !== transport) return;
          useLiveVoiceStore
            .getState()
            .upsertStreamingTranscript(turnId, "assistant", fullText, "done");
          void this.persistEntries([
            {
              id: turnId,
              role: "assistant",
              text: fullText,
              createdAt: Date.now(),
              provider: "openai",
            },
          ]);
        },
        onDelegationStateChange: (active, statusHint) => {
          if (token !== this.sessionToken || this.openAiTransport !== transport) return;
          const store = useLiveVoiceStore.getState();
          if (active) {
            if (!transport.isAssistantSpeaking && store.activity !== "speaking") {
              store.setActivity(statusHint ? "tool" : "thinking", statusHint);
            } else if (statusHint) {
              store.setActivity(store.activity, statusHint);
            }
          } else if (!transport.isAssistantSpeaking && store.activity !== "speaking") {
            store.setActivity("listening", null);
          }
        },
        onToolCall: (call) => {
          if (token !== this.sessionToken || this.openAiTransport !== transport) return;
          void this.runToolCall(token, call.callId, call.name, call.argumentsJson, "openai", {
            deferOpenAiResponse: true,
          }).then((outcome) => {
            if (token !== this.sessionToken || this.openAiTransport !== transport || !outcome) {
              return;
            }
            transport.completeToolCall({
              callId: outcome.callId,
              outputJson: outcome.outputJson,
              ...(outcome.previewImage ? { previewImage: outcome.previewImage } : {}),
            });
          });
        },
        onVideoStateChange: (mode, stream) => {
          if (token !== this.sessionToken || this.openAiTransport !== transport) return;
          useLiveVoiceStore.getState().setVideoMode(mode);
          this.publishVideoStream(stream);
        },
        onLog: (level, event, detail) => {
          if (token !== this.sessionToken) return;
          this.logEvent(level, event, detail);
        },
      },
    });

    if (token !== this.sessionToken || this.openAiTransport !== transport) {
      transport.close();
      return;
    }

    const uiContext = this.buildSessionContext(options.getRouteContext, options.resumeNote);
    const session = await this.createOpenAiCall(token, {
      sdp: offerSdp,
      model: options.model,
      voice: options.voice,
      speechRate: options.speechRate,
      speechEagerness: options.speechEagerness,
      uiContext,
    });

    if (token !== this.sessionToken || this.openAiTransport !== transport) {
      transport.close();
      return;
    }
    opening = options.openingPrompt?.(session.threadsNeedingUser ?? 0);
    await transport.applyAnswer(session.answerSdp, session.sessionId);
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
    const effectiveMuted = next || this.backgroundPaused || isOrbWhistlePlaying();
    if (this.openAiTransport) {
      this.openAiTransport.setMuted(effectiveMuted);
    }
    if (this.geminiTransport) {
      this.geminiTransport.setMuted(effectiveMuted);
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

    if (this.openAiTransport) {
      this.openAiTransport.setMuted(effectiveMicMuted);
      this.openAiTransport.setSpeakerMuted(effectiveSpeakerMuted);
    }
    if (this.geminiTransport) {
      this.geminiTransport.setMuted(effectiveMicMuted);
      this.geminiTransport.setSpeakerMuted(effectiveSpeakerMuted);
    }

    if (paused) {
      stopOrbWhistle();
      if (store.activity === "speaking" || store.activity === "thinking") {
        store.setActivity("listening", null);
      }
    } else {
      this.flushPendingThreadNotices();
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
          this.openAiTransport?.isAssistantSpeaking &&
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
    this.notify({
      type: "finished",
      threadId: run.runId,
      title: `${run.label} (${run.providerName})`,
      status: run.status,
      summary: summaryText,
      source: "orb_subagent",
    });
  }

  /** Any thread that needs the user is worth saying; only work Orb handed out is when it finishes. */
  private handleThreadAlert(alert: ThreadAlert): void {
    if (alert.environmentId !== this.prepared?.environmentId) return;
    if (isMiniOrbThreadId(alert.threadId)) return;
    if (alert.kind === "input") {
      this.notify({ type: "needs_user", ...alert });
      return;
    }
    const store = useLiveVoiceStore.getState();
    if (
      !store.watchedThreads.some(
        (watched) =>
          watched.environmentId === alert.environmentId && watched.threadId === alert.threadId,
      )
    ) {
      return;
    }
    store.unwatchThread(alert.environmentId, alert.threadId);
    this.notify({
      type: "finished",
      threadId: alert.threadId,
      title: alert.title,
      status: "completed",
      summary: alert.lastReply?.replace(/\s+/g, " ") ?? "",
      source: "thread",
    });
  }

  private get canSpeakNotices(): boolean {
    return (
      useLiveVoiceStore.getState().phase === "active" &&
      !this.backgroundPaused &&
      !isOrbWhistlePlaying()
    );
  }

  /** Speaks the notice, or holds the thread's latest one until Orb can. */
  private notify(notice: ThreadNotice): void {
    if (this.canSpeakNotices) {
      void this.deliverNotice(notice);
      return;
    }
    this.pendingThreadNotices = [
      ...this.pendingThreadNotices.filter(({ threadId }) => threadId !== notice.threadId),
      notice,
    ];
  }

  private flushPendingThreadNotices(): void {
    if (!this.canSpeakNotices) return;
    for (const notice of this.pendingThreadNotices.splice(0)) void this.deliverNotice(notice);
  }

  private async deliverNotice(notice: ThreadNotice): Promise<void> {
    if (notice.type === "finished") {
      this.speakFinished(notice);
      return;
    }
    const token = this.sessionToken;
    const waits = notice.status !== "failed" && notice.status !== "limited";
    const briefingJson = waits ? await this.readThreadBriefing() : null;
    if (token !== this.sessionToken) return;
    if (!this.canSpeakNotices) {
      this.notify(notice);
      return;
    }
    const message = describeThreadNeedingUser(notice, briefingJson);
    this.logEvent("info", "thread.needsUserNotified", {
      threadId: notice.threadId,
      status: notice.status,
      spoken: message !== null,
    });
    if (message === null) return;
    useLiveVoiceStore.getState().setMood("curious");
    if (this.geminiTransport) {
      this.geminiTransport.sendTextMessage(`[System: ${message} Do not mention this system note.]`);
      return;
    }
    this.openAiTransport?.appendCommentary(message);
  }

  private async readThreadBriefing(): Promise<string | null> {
    if (this.prepared === null) return null;
    try {
      const { ok, outputJson } = await runEnvironmentSpeech(
        executeRealtimeVoiceTool(this.prepared, {
          name: "brief_threads",
          argumentsJson: "{}",
          miniOrbEnabled: this.miniOrbEnabled,
        }),
      );
      return ok ? outputJson : null;
    } catch {
      return null;
    }
  }

  private speakFinished(info: Extract<ThreadNotice, { readonly type: "finished" }>): void {
    const store = useLiveVoiceStore.getState();
    const isOrbSubagent = info.source === "orb_subagent";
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
      kind: info.source,
      summaryChars: cleanSummary.length,
    });
    store.setMood(info.status === "error" || info.status === "failed" ? "curious" : "happy");
    if (this.geminiTransport) {
      this.geminiTransport.sendTextMessage(prompt);
      return;
    }
    if (this.openAiTransport) {
      const liveCommentary = isOrbSubagent
        ? info.status === "completed"
          ? `Mini-Orb "${info.title}" finished: ${cleanSummary.slice(0, 1200)}. Tell the user naturally in 1-3 crisp sentences (if a visual card or drawing was shown on screen, give a brief 1-sentence cue pointing to it).`
          : `Mini-Orb "${info.title}" failed (${info.status}): ${cleanSummary.slice(0, 1000)}. Let the user know briefly what went wrong.`
        : `Background thread "${info.title}" finished (${info.status}).${cleanSummary ? ` ${cleanSummary}` : ""} Give the user a quick, natural 1-sentence heads-up.`;
      this.openAiTransport.appendCommentary(liveCommentary);
    }
  }

  public toggleMute(): void {
    this.setMuted(!useLiveVoiceStore.getState().muted);
  }

  public setSpeechRate(nextRate: number): number {
    const clamped = clampRealtimeVoiceSpeechRate(nextRate);
    this.speechRate = clamped;
    if (this.openAiTransport) {
      this.openAiTransport.appendInstructions(
        `Speaking pace preference updated to ${clamped}x. ${pacingGuidanceForRate(clamped)}`,
      );
    }
    this.logEvent("info", "session.speechRate", {
      provider: this.activeProvider,
      speechRate: clamped,
    });
    return clamped;
  }

  public setSpeechEagerness(next: RealtimeVoiceSpeechEagerness): void {
    this.speechEagerness = next;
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
    if (!isLive || !this.router || !this.getRouteContext) {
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
      speechEagerness: this.speechEagerness,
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
    if (this.openAiTransport) {
      this.openAiTransport.setSpeakerMuted(effectiveSpeakerMuted);
    }
    if (this.geminiTransport) {
      this.geminiTransport.setSpeakerMuted(effectiveSpeakerMuted);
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

    if (!this.openAiTransport) return false;
    const sent = this.openAiTransport.sendUserText(trimmed);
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
          provider: "openai",
        },
      ]);
    }
    return sent;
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
    options?: { readonly deferGeminiResponse?: boolean; readonly deferOpenAiResponse?: boolean },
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
      if (
        name === "answer_thread" &&
        parsedArgs.decision === "approve" &&
        !this.approvalGate.confirm(
          `${String(parsedArgs.threadId)}:${String(parsedArgs.requestId)}`,
          useLiveVoiceStore.getState().transcript,
        )
      ) {
        ok = true;
        outputJson = JSON.stringify({
          sent: false,
          next: "Not approved yet. Tell the user which thread this is and exactly what it will be allowed to do, and ask for a yes or no. Call answer_thread again only after they say yes.",
        });
      } else if (name === "set_speaking_speed") {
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
        if (!this.usesMiniOrb) {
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
        if (!this.usesMiniOrb) {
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
        (!this.usesMiniOrb && DELEGATED_CLIENT_TOOL_NAMES.has(name))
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
        (!this.usesMiniOrb && ALL_REALTIME_SERVER_TOOL_NAMES.has(name))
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
        if (
          ok &&
          (name === "send_to_thread" || name === "create_thread" || name === "answer_thread")
        ) {
          try {
            const parsedOut = JSON.parse(outputJson) as Record<string, unknown>;
            const hasWork =
              name === "send_to_thread" ||
              name === "answer_thread" ||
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
    if (options?.deferOpenAiResponse) {
      return {
        callId,
        name,
        outputJson,
        ...(previewImage ? { previewImage } : {}),
      };
    }
    this.openAiTransport?.completeToolCall({
      callId,
      outputJson,
      ...(previewImage ? { previewImage } : {}),
    });
    return null;
  }

  private cleanupResources(): void {
    if (this.unsubscribeWhistleState) {
      this.unsubscribeWhistleState();
      this.unsubscribeWhistleState = null;
    }
    this.unsubscribeThreadAlerts?.();
    this.unsubscribeThreadAlerts = null;
    this.pendingEndAction = null;
    this.pendingUserTextMessages = [];
    this.pendingThreadNotices = [];
    this.approvalGate = new SpokenApprovalGate();
    this.geminiResumptionHandle = null;
    this.geminiResumptionReconnectAttempts = 0;
    this.geminiReconnecting = false;
    this.subagentPollActive = false;
    this.backgroundPaused = false;
    this.subagentPollToken += 1;
    this.subagentAfterSeq = undefined;
    if (this.pendingEndTimer !== null) {
      window.clearTimeout(this.pendingEndTimer);
      this.pendingEndTimer = null;
    }
    if (this.openAiTransport) {
      this.openAiTransport.close();
      this.openAiTransport = null;
    }
    if (this.geminiTransport) {
      this.geminiTransport.close();
      this.geminiTransport = null;
    }
    this.publishVideoStream(null);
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
