import type {
  DesktopLiveVoiceOrbExpressionFrame,
  DesktopLiveVoiceOrbExpressionTrack,
  DesktopLiveVoiceOrbPosition,
} from "@t3tools/contracts/ipc";
import type {
  OrbSubagentRunSnapshot,
  RealtimeVoiceConversationSnapshot,
  RealtimeVoiceModel,
  RealtimeVoiceName,
} from "@t3tools/contracts/realtimeVoice";
import { create } from "zustand";

export type LiveVoicePhase = "idle" | "connecting" | "active" | "error";

export type LiveVoiceMood =
  | "curious"
  | "excited"
  | "thinking"
  | "happy"
  | "focused"
  | "celebrating"
  | "calm";

export type LiveVoiceDance = "bounce" | "pulsate" | "spin" | "wiggle" | "orbit" | "celebrate";

export interface LiveVoiceActiveDance {
  readonly id: string;
  readonly kind: LiveVoiceDance;
  readonly startedAt: number;
  readonly durationMs: number;
}

export interface LiveVoiceActiveExpression {
  readonly track: DesktopLiveVoiceOrbExpressionTrack;
  readonly startedAt: number;
}

export type LiveVoiceActivity = "idle" | "listening" | "thinking" | "speaking" | "tool";

export type LiveVoiceVideoMode = "off" | "camera" | "screen";

export type LiveVoicePanelMode = "collapsed" | "drawer" | "phone";

export interface LiveVoiceOrbPosition {
  readonly x: number;
  readonly y: number;
  /** True while smoothly gliding toward a spatial target rather than user-dragged. */
  readonly animated: boolean;
}

export interface LiveVoiceSpotlightState {
  readonly id: string;
  readonly label: string;
  readonly sublabel?: string | undefined;
  readonly rect: {
    readonly left: number;
    readonly top: number;
    readonly width: number;
    readonly height: number;
  };
  readonly targetElement: WeakRef<HTMLElement> | null;
}

export interface LiveVoiceRipple {
  readonly id: string;
  readonly x: number;
  readonly y: number;
}

export type LiveVoiceDrawingColor =
  | "red"
  | "orange"
  | "yellow"
  | "green"
  | "cyan"
  | "blue"
  | "violet"
  | "pink"
  | "gold"
  | "mint"
  | "orchid"
  | "moonlight";

export type LiveVoiceDoodleKind =
  | "star"
  | "heart"
  | "burst"
  | "check"
  | "paw"
  | "exclamation"
  | "question"
  | "smiley";

export interface LiveVoiceDrawingRect {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

export interface LiveVoiceDrawingStroke {
  readonly id: string;
  readonly seed: number;
  readonly shape:
    | "circle"
    | "ellipse"
    | "box"
    | "underline"
    | "arrow"
    | "line"
    | "curve"
    | "polygon"
    | "path"
    | "doodle"
    | "note";
  readonly color: LiveVoiceDrawingColor;
  readonly strokeWidth: number;
  readonly roughness: number;
  readonly fill?: boolean | undefined;
  readonly label?: string | undefined;
  readonly doodle?: LiveVoiceDoodleKind | undefined;
  readonly rect?: LiveVoiceDrawingRect | undefined;
  readonly targetElement?: WeakRef<HTMLElement> | null | undefined;
  readonly from?: { readonly x: number; readonly y: number } | undefined;
  readonly to?: { readonly x: number; readonly y: number } | undefined;
  readonly fromElement?: WeakRef<HTMLElement> | null | undefined;
  readonly toElement?: WeakRef<HTMLElement> | null | undefined;
  readonly points?: ReadonlyArray<readonly [number, number]> | undefined;
  readonly svgPath?: string | undefined;
  readonly createdAt: number;
}

export interface LiveVoiceBoardItem {
  readonly label: string;
  readonly value?: string | undefined;
  readonly detail?: string | undefined;
  readonly status?: "neutral" | "done" | "active" | "warn" | "error" | undefined;
}

export type LiveVoiceVisual =
  | {
      readonly id: string;
      readonly kind: "html";
      readonly title: string;
      readonly subtitle?: string | undefined;
      readonly html: string;
      readonly createdAt: number;
    }
  | {
      readonly id: string;
      readonly kind: "code";
      readonly title: string;
      readonly subtitle?: string | undefined;
      readonly code: string;
      readonly language?: string | undefined;
      readonly createdAt: number;
    }
  | {
      readonly id: string;
      readonly kind: "board";
      readonly title: string;
      readonly subtitle?: string | undefined;
      readonly items: ReadonlyArray<LiveVoiceBoardItem>;
      readonly createdAt: number;
    };

export type LiveVoiceTranscriptEntry =
  | {
      readonly id: string;
      readonly kind: "user" | "assistant";
      readonly text: string;
      readonly streaming?: boolean;
      readonly createdAt: number;
    }
  | {
      readonly id: string;
      readonly kind: "tool";
      readonly name: string;
      readonly summary: string;
      readonly status: "running" | "done" | "error";
      readonly outputPreview?: string;
      readonly createdAt: number;
    };

export interface LiveVoiceAudioTelemetry {
  inputLevel: number;
  outputLevel: number;
  bass: number;
  mid: number;
  treble: number;
  dragVx: number;
  dragVy: number;
  expression: DesktopLiveVoiceOrbExpressionFrame | null;
}

/**
 * Mutable high-frequency audio telemetry read directly by the canvas animation loop
 * so 30-60fps audio reactivity never triggers React re-renders.
 */
export const liveVoiceAudioTelemetry: LiveVoiceAudioTelemetry = {
  inputLevel: 0,
  outputLevel: 0,
  bass: 0,
  mid: 0,
  treble: 0,
  dragVx: 0,
  dragVy: 0,
  expression: null,
};

export function resetLiveVoiceAudioTelemetry(): void {
  liveVoiceAudioTelemetry.inputLevel = 0;
  liveVoiceAudioTelemetry.outputLevel = 0;
  liveVoiceAudioTelemetry.bass = 0;
  liveVoiceAudioTelemetry.mid = 0;
  liveVoiceAudioTelemetry.treble = 0;
  liveVoiceAudioTelemetry.dragVx = 0;
  liveVoiceAudioTelemetry.dragVy = 0;
  liveVoiceAudioTelemetry.expression = null;
}

function defaultOrbPosition(): LiveVoiceOrbPosition {
  if (typeof window === "undefined") {
    return { x: 800, y: 600, animated: false };
  }
  return {
    x: Math.max(64, window.innerWidth - 68),
    y: Math.max(84, window.innerHeight - 118),
    animated: false,
  };
}

export interface LiveVoiceWatchedThread {
  readonly environmentId: string;
  readonly threadId: string;
  readonly title: string;
  readonly addedAt: number;
  readonly sawRunning: boolean;
}

export function clampOrbPosition(x: number, y: number): { readonly x: number; readonly y: number } {
  if (typeof window === "undefined") return { x, y };
  const margin = 24;
  return {
    x: Math.min(Math.max(margin, x), Math.max(margin, window.innerWidth - margin)),
    y: Math.min(Math.max(margin, y), Math.max(margin, window.innerHeight - margin)),
  };
}

interface LiveVoiceStoreState {
  readonly phase: LiveVoicePhase;
  readonly errorMessage: string | null;
  readonly errorNeedsOpenAiKey: boolean;
  readonly startedAt: number | null;
  readonly model: RealtimeVoiceModel | null;
  readonly voice: RealtimeVoiceName | null;
  readonly muted: boolean;
  readonly backgroundPaused: boolean;
  readonly speakerMuted: boolean;
  readonly videoMode: LiveVoiceVideoMode;
  readonly supportsVideo: boolean;
  readonly watchedThreads: ReadonlyArray<LiveVoiceWatchedThread>;
  readonly activeOrbSubagents: ReadonlyArray<OrbSubagentRunSnapshot>;
  readonly panelMode: LiveVoicePanelMode;
  readonly mood: LiveVoiceMood;
  readonly activeDance: LiveVoiceActiveDance | null;
  readonly activeExpression: LiveVoiceActiveExpression | null;
  readonly activity: LiveVoiceActivity;
  readonly userSpeaking: boolean;
  readonly userSpeechConfirmed: boolean;
  readonly statusHint: string | null;
  readonly orbPosition: LiveVoiceOrbPosition;
  readonly desktopOrbPosition: DesktopLiveVoiceOrbPosition | null;
  readonly spotlight: LiveVoiceSpotlightState | null;
  readonly ripple: LiveVoiceRipple | null;
  readonly drawings: ReadonlyArray<LiveVoiceDrawingStroke>;
  readonly visuals: ReadonlyArray<LiveVoiceVisual>;
  readonly activeVisualId: string | null;
  readonly visualExpanded: boolean;
  readonly transcript: ReadonlyArray<LiveVoiceTranscriptEntry>;
  readonly compactedUpToSeq: number;
  readonly totalPersistedMessages: number;
  readonly conversationSummary: string;

  readonly setPhase: (
    phase: LiveVoicePhase,
    options?: {
      readonly errorMessage?: string | null;
      readonly errorNeedsOpenAiKey?: boolean;
      readonly model?: RealtimeVoiceModel | null;
      readonly voice?: RealtimeVoiceName | null;
      readonly supportsVideo?: boolean;
    },
  ) => void;
  readonly setMuted: (muted: boolean) => void;
  readonly setBackgroundPaused: (paused: boolean) => void;
  readonly setSpeakerMuted: (muted: boolean) => void;
  readonly setVideoMode: (mode: LiveVoiceVideoMode) => void;
  readonly watchThread: (environmentId: string, threadId: string, title: string) => void;
  readonly markWatchedThreadRunning: (environmentId: string, threadId: string) => void;
  readonly unwatchThread: (environmentId: string, threadId: string) => void;
  readonly setActiveOrbSubagents: (runs: ReadonlyArray<OrbSubagentRunSnapshot>) => void;
  readonly upsertOrbSubagent: (run: OrbSubagentRunSnapshot) => void;
  readonly updateOrbSubagentStatus: (runId: string, statusText: string) => void;
  readonly removeOrbSubagent: (runId: string) => void;
  readonly setPanelMode: (mode: LiveVoicePanelMode) => void;
  readonly setMood: (mood: LiveVoiceMood) => void;
  readonly triggerDance: (kind: LiveVoiceDance, durationMs?: number) => void;
  readonly clearDance: () => void;
  readonly triggerExpression: (track: DesktopLiveVoiceOrbExpressionTrack) => void;
  readonly clearExpression: () => void;
  readonly setActivity: (activity: LiveVoiceActivity, statusHint?: string | null) => void;
  readonly setUserSpeaking: (speaking: boolean, confirmed?: boolean) => void;
  readonly setOrbPosition: (x: number, y: number, animated: boolean) => void;
  readonly setDesktopOrbPosition: (position: DesktopLiveVoiceOrbPosition | null) => void;
  readonly parkOrb: () => void;
  readonly setSpotlight: (spotlight: LiveVoiceSpotlightState | null) => void;
  readonly triggerRipple: (x: number, y: number) => void;
  readonly addDrawings: (
    strokes: ReadonlyArray<LiveVoiceDrawingStroke>,
    clearPrevious?: boolean,
  ) => void;
  readonly clearDrawings: () => void;
  readonly pushVisual: (visual: LiveVoiceVisual) => void;
  readonly selectVisual: (id: string | null) => void;
  readonly setVisualExpanded: (expanded: boolean) => void;
  readonly appendTranscript: (entry: LiveVoiceTranscriptEntry) => void;
  readonly upsertStreamingTranscript: (
    id: string,
    kind: "user" | "assistant",
    deltaOrText: string,
    mode: "delta" | "done",
  ) => void;
  readonly updateToolTranscript: (
    id: string,
    status: "done" | "error",
    outputPreview?: string,
  ) => void;
  readonly transcriptEnvironmentId: string | null;
  readonly switchTranscriptEnvironment: (environmentId: string | null) => void;
  readonly hydrateConversation: (
    environmentId: string,
    snapshot: RealtimeVoiceConversationSnapshot,
  ) => void;
  readonly resetSession: () => void;
}

export const useLiveVoiceStore = create<LiveVoiceStoreState>((set) => ({
  phase: "idle",
  errorMessage: null,
  errorNeedsOpenAiKey: false,
  startedAt: null,
  model: null,
  voice: null,
  muted: false,
  backgroundPaused: false,
  speakerMuted: false,
  videoMode: "off",
  supportsVideo: false,
  watchedThreads: [],
  activeOrbSubagents: [],
  panelMode: "collapsed",
  mood: "curious",
  activeDance: null,
  activeExpression: null,
  activity: "idle",
  userSpeaking: false,
  userSpeechConfirmed: false,
  statusHint: null,
  orbPosition: defaultOrbPosition(),
  desktopOrbPosition: null,
  spotlight: null,
  ripple: null,
  drawings: [],
  visuals: [],
  activeVisualId: null,
  visualExpanded: false,
  transcript: [],
  transcriptEnvironmentId: null,
  compactedUpToSeq: 0,
  totalPersistedMessages: 0,
  conversationSummary: "",

  setPhase: (phase, options) =>
    set((state) => ({
      phase,
      errorMessage: options?.errorMessage ?? (phase === "error" ? state.errorMessage : null),
      errorNeedsOpenAiKey:
        options?.errorNeedsOpenAiKey ?? (phase === "error" ? state.errorNeedsOpenAiKey : false),
      startedAt:
        phase === "active"
          ? (state.startedAt ?? Date.now())
          : phase === "idle"
            ? null
            : state.startedAt,
      model: options?.model !== undefined ? options.model : state.model,
      voice: options?.voice !== undefined ? options.voice : state.voice,
      supportsVideo:
        options?.supportsVideo !== undefined
          ? options.supportsVideo
          : phase === "idle"
            ? false
            : state.supportsVideo,
      activity: phase === "active" ? "listening" : phase === "connecting" ? "thinking" : "idle",
    })),

  setMuted: (muted) =>
    set((state) => ({
      muted,
      userSpeaking: muted ? false : state.userSpeaking,
      userSpeechConfirmed: muted ? false : state.userSpeechConfirmed,
    })),
  setBackgroundPaused: (backgroundPaused) =>
    set((state) => {
      if (state.backgroundPaused === backgroundPaused) return state;
      return {
        backgroundPaused,
        userSpeaking: backgroundPaused ? false : state.userSpeaking,
        userSpeechConfirmed: backgroundPaused ? false : state.userSpeechConfirmed,
      };
    }),
  setSpeakerMuted: (speakerMuted) => set({ speakerMuted }),
  setVideoMode: (videoMode) => set({ videoMode }),
  watchThread: (environmentId, threadId, title) =>
    set((state) => {
      const trimmedEnv = environmentId.trim();
      const trimmedId = threadId.trim();
      if (!trimmedEnv || !trimmedId) return state;
      const existing = state.watchedThreads.find(
        (t) => t.environmentId === trimmedEnv && t.threadId === trimmedId,
      );
      const nextItem: LiveVoiceWatchedThread = {
        environmentId: trimmedEnv,
        threadId: trimmedId,
        title: title.trim() || existing?.title || trimmedId,
        addedAt: Date.now(),
        sawRunning: false,
      };
      return {
        watchedThreads: [
          ...state.watchedThreads
            .filter((t) => !(t.environmentId === trimmedEnv && t.threadId === trimmedId))
            .slice(-15),
          nextItem,
        ],
      };
    }),
  markWatchedThreadRunning: (environmentId, threadId) =>
    set((state) => {
      const idx = state.watchedThreads.findIndex(
        (t) => t.environmentId === environmentId && t.threadId === threadId,
      );
      if (idx === -1 || state.watchedThreads[idx]!.sawRunning) return state;
      const next = [...state.watchedThreads];
      next[idx] = { ...next[idx]!, sawRunning: true };
      return { watchedThreads: next };
    }),
  unwatchThread: (environmentId, threadId) =>
    set((state) => {
      if (
        !state.watchedThreads.some(
          (t) => t.environmentId === environmentId && t.threadId === threadId,
        )
      ) {
        return state;
      }
      return {
        watchedThreads: state.watchedThreads.filter(
          (t) => !(t.environmentId === environmentId && t.threadId === threadId),
        ),
      };
    }),
  setActiveOrbSubagents: (runs) =>
    set({
      activeOrbSubagents: runs.filter((r) => r.status === "running"),
    }),
  upsertOrbSubagent: (run) =>
    set((state) => {
      if (run.status !== "running") {
        return {
          activeOrbSubagents: state.activeOrbSubagents.filter((r) => r.runId !== run.runId),
        };
      }
      const idx = state.activeOrbSubagents.findIndex((r) => r.runId === run.runId);
      if (idx === -1) {
        return { activeOrbSubagents: [...state.activeOrbSubagents, run] };
      }
      const next = [...state.activeOrbSubagents];
      next[idx] = run;
      return { activeOrbSubagents: next };
    }),
  updateOrbSubagentStatus: (runId, statusText) =>
    set((state) => {
      const idx = state.activeOrbSubagents.findIndex((r) => r.runId === runId);
      if (idx === -1) return state;
      if (state.activeOrbSubagents[idx]!.statusText === statusText) return state;
      const next = [...state.activeOrbSubagents];
      next[idx] = { ...next[idx]!, statusText };
      return { activeOrbSubagents: next };
    }),
  removeOrbSubagent: (runId) =>
    set((state) => {
      if (!state.activeOrbSubagents.some((r) => r.runId === runId)) return state;
      return {
        activeOrbSubagents: state.activeOrbSubagents.filter((r) => r.runId !== runId),
      };
    }),
  setPanelMode: (panelMode) => set({ panelMode }),
  setMood: (mood) => set({ mood }),
  triggerDance: (kind, durationMs = 3400) =>
    set({
      activeDance: {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        kind,
        startedAt: performance.now(),
        durationMs,
      },
    }),
  clearDance: () => set({ activeDance: null }),
  triggerExpression: (track) =>
    set({
      activeExpression: {
        track,
        startedAt: performance.now(),
      },
    }),
  clearExpression: () => {
    liveVoiceAudioTelemetry.expression = null;
    set({ activeExpression: null });
  },
  setActivity: (activity, statusHint) =>
    set((state) => ({
      activity,
      statusHint: statusHint !== undefined ? statusHint : state.statusHint,
    })),
  setUserSpeaking: (userSpeaking, confirmed) =>
    set((state) => {
      const nextConfirmed = userSpeaking
        ? (confirmed ?? state.userSpeechConfirmed)
        : (confirmed ?? false);
      if (state.userSpeaking === userSpeaking && state.userSpeechConfirmed === nextConfirmed) {
        return state;
      }
      return {
        userSpeaking,
        userSpeechConfirmed: nextConfirmed,
      };
    }),

  setOrbPosition: (x, y, animated) => {
    const clamped = clampOrbPosition(x, y);
    set((state) => ({
      orbPosition: { x: clamped.x, y: clamped.y, animated },
      ...(state.desktopOrbPosition
        ? {
            desktopOrbPosition: {
              ...state.desktopOrbPosition,
              viewportX: clamped.x,
              viewportY: clamped.y,
              overMainWindow: true,
              dragging: false,
            },
          }
        : {}),
    }));
  },

  setDesktopOrbPosition: (desktopOrbPosition) => set({ desktopOrbPosition }),

  parkOrb: () => {
    const parked = defaultOrbPosition();
    set({ orbPosition: { ...parked, animated: true } });
  },

  setSpotlight: (spotlight) => set({ spotlight }),

  triggerRipple: (x, y) =>
    set({
      ripple: { id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, x, y },
    }),

  addDrawings: (strokes, clearPrevious = false) =>
    set((state) => ({
      drawings: clearPrevious ? strokes.slice(-24) : [...state.drawings, ...strokes].slice(-24),
    })),

  clearDrawings: () => set({ drawings: [] }),

  pushVisual: (visual) =>
    set((state) => ({
      visuals: [...state.visuals.slice(-11), visual],
      activeVisualId: visual.id,
      visualExpanded: false,
    })),

  selectVisual: (activeVisualId) => set({ activeVisualId, visualExpanded: false }),
  setVisualExpanded: (visualExpanded) => set({ visualExpanded }),

  appendTranscript: (entry) =>
    set((state) => ({
      transcript: [...state.transcript.slice(-79), entry],
    })),

  upsertStreamingTranscript: (id, kind, deltaOrText, mode) =>
    set((state) => {
      const existingIndex = state.transcript.findIndex((entry) => entry.id === id);
      if (existingIndex === -1) {
        return {
          transcript: [
            ...state.transcript.slice(-79),
            {
              id,
              kind,
              text: deltaOrText,
              streaming: mode === "delta",
              createdAt: Date.now(),
            },
          ],
        };
      }
      const existing = state.transcript[existingIndex];
      if (!existing || existing.kind !== kind) return state;
      const next = [...state.transcript];
      next[existingIndex] = {
        ...existing,
        text: mode === "delta" ? `${existing.text}${deltaOrText}` : deltaOrText,
        streaming: mode === "delta",
      };
      return { transcript: next };
    }),

  updateToolTranscript: (id, status, outputPreview) =>
    set((state) => {
      const existingIndex = state.transcript.findIndex((entry) => entry.id === id);
      if (existingIndex === -1) return state;
      const existing = state.transcript[existingIndex];
      if (!existing || existing.kind !== "tool") return state;
      const next = [...state.transcript];
      next[existingIndex] = {
        ...existing,
        status,
        ...(outputPreview !== undefined ? { outputPreview } : {}),
      };
      return { transcript: next };
    }),

  switchTranscriptEnvironment: (environmentId) =>
    set((state) => {
      if (state.transcriptEnvironmentId === environmentId) return state;
      return {
        transcriptEnvironmentId: environmentId,
        transcript: [],
        compactedUpToSeq: 0,
        totalPersistedMessages: 0,
        conversationSummary: "",
      };
    }),

  hydrateConversation: (environmentId, snapshot) =>
    set((state) => {
      const hydrated: Array<LiveVoiceTranscriptEntry> = snapshot.messages.map((item) => {
        if (item.role === "tool") {
          return {
            id: item.id,
            kind: "tool",
            name: item.toolName ?? "tool",
            summary: item.toolSummary ?? item.toolName ?? "tool",
            status: item.toolStatus ?? "done",
            ...(item.text ? { outputPreview: item.text } : {}),
            createdAt: item.createdAt,
          };
        }
        return {
          id: item.id,
          kind: item.role,
          text: item.text,
          streaming: false,
          createdAt: item.createdAt,
        };
      });
      const sameEnvironment = state.transcriptEnvironmentId === environmentId;
      const seen = new Set(hydrated.map((entry) => entry.id));
      const extraLocal = sameEnvironment
        ? state.transcript.filter((entry) => !seen.has(entry.id))
        : [];
      return {
        transcriptEnvironmentId: environmentId,
        transcript: [...hydrated, ...extraLocal].slice(-80),
        compactedUpToSeq: snapshot.compactedUpToSeq,
        totalPersistedMessages: Math.max(
          snapshot.totalMessages,
          hydrated.length + extraLocal.length,
        ),
        conversationSummary: snapshot.summary,
      };
    }),

  resetSession: () => {
    resetLiveVoiceAudioTelemetry();
    set({
      phase: "idle",
      errorMessage: null,
      errorNeedsOpenAiKey: false,
      startedAt: null,
      muted: false,
      backgroundPaused: false,
      speakerMuted: false,
      videoMode: "off",
      supportsVideo: false,
      watchedThreads: [],
      activeOrbSubagents: [],
      panelMode: "collapsed",
      mood: "curious",
      activeDance: null,
      activeExpression: null,
      activity: "idle",
      userSpeaking: false,
      userSpeechConfirmed: false,
      statusHint: null,
      spotlight: null,
      ripple: null,
      drawings: [],
      visualExpanded: false,
    });
  },
}));
