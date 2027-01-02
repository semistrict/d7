// oxlint-disable effecttsgo/global-date -- imperative browser recording session stamps wall-clock start time for elapsed UI counters.
import {
  type AttachmentAddition,
  beginAttachmentAddition,
  endAttachmentAddition,
} from "../../state/attachments.ts";
// oxlint-disable effecttsgo/global-date -- imperative browser recording session stamps wall-clock start time for elapsed UI counters.
import {
  VoiceInputController,
  voiceInputBlocksSubmission,
  type VoiceDraftSnapshot,
  type VoiceInputControllerDependencies,
  type VoiceInputFailure,
  type VoiceInputState,
} from "../controller.ts";
// oxlint-disable effecttsgo/global-date -- imperative browser recording session stamps wall-clock start time for elapsed UI counters.
import {
  createBrowserVoiceRecorder,
  readCapturedBrowserAudio,
  type BrowserVoiceRecorder,
} from "./capture.ts";
// oxlint-disable effecttsgo/global-date -- imperative browser recording session stamps wall-clock start time for elapsed UI counters.
import {
  createDockyardVoiceTranscriber,
  type DockyardTranscriptionHints,
  type DockyardVoiceFetch,
} from "./dockyardTranscription.ts";

export type BrowserVoiceMode = "transcribe" | "audio";

export const IDLE_BROWSER_VOICE_STATE: VoiceInputState = {
  phase: "idle",
  error: null,
  errorAction: null,
};

const VOICE_LEVEL_HISTORY_SIZE = 512;
export const SILENT_BROWSER_VOICE_LEVEL_HISTORY: Float32Array = new Float32Array(
  VOICE_LEVEL_HISTORY_SIZE,
);

export type BrowserVoiceDraftInput = {
  readonly text: string;
  readonly selection: VoiceDraftSnapshot["selection"];
  readonly appendBoundary?: VoiceDraftSnapshot["appendBoundary"];
};

export interface BrowserVoiceTarget {
  readonly ownerKey: string;
  readonly mode: BrowserVoiceMode;
  readonly label?: string | null | undefined;
  readonly persistent?: boolean | undefined;
  readonly open?: (() => void) | null | undefined;
  readonly readDraft: () => BrowserVoiceDraftInput | null;
  readonly commitDraft: (text: string, selection: VoiceDraftSnapshot["selection"]) => void;
  readonly attachAudio?:
    | ((
        wav: Uint8Array<ArrayBuffer>,
        addition: AttachmentAddition,
        durationMillis: number,
        signal: AbortSignal,
      ) => Promise<void | "cancelled">)
    | null
    | undefined;
  readonly waitForDraft?: VoiceInputControllerDependencies["waitForDraft"];
  readonly waitForSubmission?: VoiceInputControllerDependencies["waitForDraft"];
  readonly readTranscriptionHints?: (() => DockyardTranscriptionHints) | undefined;
  readonly transformTranscript?: ((text: string) => string) | undefined;
  readonly postProcess?: VoiceInputControllerDependencies["postProcess"];
  readonly onPostProcessingError?: VoiceInputControllerDependencies["onPostProcessingError"];
}

export interface BrowserVoiceSessionSnapshot {
  readonly state: VoiceInputState;
  readonly target: BrowserVoiceTarget | null;
  readonly ownerKey: string | null;
  readonly label: string | null;
  readonly mode: BrowserVoiceMode;
  readonly recordingStartedAt: number | null;
  readonly draftHadText: boolean;
  readonly sendPending: boolean;
}

export interface BrowserVoiceSessionOptions {
  readonly fetchDockyard: DockyardVoiceFetch;
  readonly getMicrophoneId?: (() => string | Promise<string>) | undefined;
  readonly openMicrophone?:
    | ((microphoneId: string, signal?: AbortSignal) => Promise<MediaStream>)
    | undefined;
  readonly canStart?: ((mode: BrowserVoiceMode) => boolean) | undefined;
  readonly keepAwake?: (() => () => void) | undefined;
}

/**
 * Single browser-wide voice input session shared by desktop web, hosted web, and mobile web.
 * Captures 16 kHz mono WAV once and either transcribes it through Dockyard 7's OpenAI endpoint
 * or attaches the WAV directly when the user chose direct audio input for a supporting model.
 */
export class BrowserVoiceSession {
  readonly recorder: BrowserVoiceRecorder;
  private readonly controller: VoiceInputController;
  private readonly options: BrowserVoiceSessionOptions;
  private target: BrowserVoiceTarget | null = null;
  private pendingSubmission: {
    readonly ownerKey: string;
    readonly submit: (text: string) => void;
    text?: string;
  } | null = null;
  private pendingSubmissionBarrier: {
    readonly ownerKey: string;
    readonly controller: AbortController;
  } | null = null;
  private snapshot: BrowserVoiceSessionSnapshot = {
    state: IDLE_BROWSER_VOICE_STATE,
    target: null,
    ownerKey: null,
    label: null,
    mode: "transcribe",
    recordingStartedAt: null,
    draftHadText: false,
    sendPending: false,
  };
  private readonly levelHistory = new Float32Array(VOICE_LEVEL_HISTORY_SIZE);
  private levelCount = 0;
  private currentLevel = 0;
  private releaseKeepAwake: (() => void) | null = null;
  private readonly listeners = new Set<() => void>();
  private readonly levelListeners = new Set<() => void>();
  private disposed = false;

  constructor(options: BrowserVoiceSessionOptions) {
    this.options = options;
    this.recorder = createBrowserVoiceRecorder({
      getMicrophoneId: options.getMicrophoneId,
      openMicrophone: options.openMicrophone,
      onLevel: (level) => {
        this.currentLevel = level;
        this.levelCount += 1;
        this.levelHistory.copyWithin(0, 1);
        this.levelHistory[VOICE_LEVEL_HISTORY_SIZE - 1] = level;
        for (const listener of this.levelListeners) listener();
      },
      onError: (failure: VoiceInputFailure) => {
        if (!this.disposed) void this.controller.interruptRecording(failure);
      },
    });

    const transcriber = createDockyardVoiceTranscriber({
      fetchDockyard: options.fetchDockyard,
      getHints: () => this.target?.readTranscriptionHints?.() ?? {},
      transformTranscript: (text) =>
        this.target?.transformTranscript ? this.target.transformTranscript(text) : text,
    });

    this.controller = new VoiceInputController({
      recorder: this.recorder,
      recordingDurationMillis: () => this.recorder.getDurationMillis(),
      retryFailedRecording: true,
      canStart: () => {
        const mode = this.target?.mode ?? "transcribe";
        return this.options.canStart ? this.options.canStart(mode) : true;
      },
      getRecordingHandler: () => {
        const target = this.target;
        if (!target || target.mode !== "audio" || !target.attachAudio) return null;
        const attachAudio = target.attachAudio;
        return async (uri, { signal }) => {
          const captured = readCapturedBrowserAudio(uri);
          if (!captured) return "cancelled" as const;
          const addition = beginAttachmentAddition();
          try {
            if (signal.aborted) return "cancelled" as const;
            const outcome = await attachAudio(
              captured.wav,
              addition,
              captured.durationMillis,
              signal,
            );
            if (signal.aborted || outcome === "cancelled") return "cancelled" as const;
          } finally {
            endAttachmentAddition(addition);
          }
        };
      },
      getTranscriber: () => transcriber,
      requestPermission: async () => ({ granted: true, canAskAgain: true }),
      configureRecording: async () => {},
      releaseRecording: async () => {
        this.recorder.cancel();
      },
      deleteRecording: (uri) => this.recorder.deleteRecording(uri),
      postProcess: (transcript, postOptions) => {
        const fn = this.target?.postProcess;
        return fn ? fn(transcript, postOptions) : null;
      },
      onPostProcessingError: (error) => {
        this.target?.onPostProcessingError?.(error);
      },
      waitForDraft: (signal) => this.target?.waitForDraft?.(signal),
      readDraft: () => {
        const target = this.target;
        if (!target) return null;
        const draft = target.readDraft();
        return draft ? { ...draft, ownerKey: target.ownerKey } : null;
      },
      commitDraft: (text, selection) => {
        this.target?.commitDraft(text, selection);
        if (this.pendingSubmission && this.pendingSubmission.ownerKey === this.target?.ownerKey) {
          this.pendingSubmission.text = text;
        }
      },
      onDraftCommitted: () => {
        if (this.pendingSubmission && this.pendingSubmission.ownerKey === this.target?.ownerKey) {
          this.pendingSubmission.text ??= this.target?.readDraft()?.text ?? "";
        }
      },
      onStateChange: (state) => {
        const previousPhase = this.snapshot.state.phase;
        if (state.phase === "recording" && previousPhase !== "recording") {
          this.releaseKeepAwake = this.options.keepAwake?.() ?? null;
        } else if (previousPhase === "recording" && state.phase !== "recording") {
          this.releaseKeepAwake?.();
          this.releaseKeepAwake = null;
        }
        if (state.phase === "preparing" && previousPhase !== "preparing") {
          this.levelHistory.fill(0);
          this.currentLevel = 0;
          this.levelCount += 1;
          for (const listener of this.levelListeners) listener();
        }
        if (state.phase === "idle" || state.phase === "error" || state.phase === "transcribing") {
          this.recorder.releasePrimedAudioContext();
        }
        const completedTarget = this.target;
        const pending = this.pendingSubmission;
        let submitNow: {
          readonly ownerKey: string;
          readonly submit: (text: string) => void;
          readonly text: string;
          readonly wait?: VoiceInputControllerDependencies["waitForDraft"];
        } | null = null;
        if (pending) {
          if (state.phase === "idle" && pending.text !== undefined) {
            this.pendingSubmission = null;
            submitNow = {
              ownerKey: pending.ownerKey,
              submit: pending.submit,
              text: pending.text,
              wait: completedTarget?.waitForSubmission,
            };
          } else if (state.phase === "idle" || state.phase === "error") {
            this.pendingSubmission = null;
          }
        }
        const nextTarget = state.phase === "idle" ? null : this.target;
        if (state.phase === "idle") {
          this.target = null;
        }
        const recordingStartedAt =
          state.phase === "recording"
            ? previousPhase === "recording"
              ? this.snapshot.recordingStartedAt
              : Date.now()
            : null;
        this.publish({
          state,
          target: nextTarget,
          ownerKey: nextTarget?.ownerKey ?? null,
          label: nextTarget?.label ?? null,
          mode: nextTarget?.mode ?? "transcribe",
          recordingStartedAt,
          draftHadText: nextTarget ? this.snapshot.draftHadText : false,
          sendPending: this.pendingSubmission !== null,
        });
        if (submitNow) {
          if (submitNow.wait) {
            this.abortSubmissionBarrier();
            const controller = new AbortController();
            const barrier = { ownerKey: submitNow.ownerKey, controller };
            this.pendingSubmissionBarrier = barrier;
            void Promise.resolve(submitNow.wait(controller.signal)).then(
              () => {
                if (this.pendingSubmissionBarrier === barrier) {
                  this.pendingSubmissionBarrier = null;
                }
                if (controller.signal.aborted || this.disposed) return;
                submitNow.submit(submitNow.text);
              },
              () => {
                if (this.pendingSubmissionBarrier === barrier) {
                  this.pendingSubmissionBarrier = null;
                }
              },
            );
          } else {
            submitNow.submit(submitNow.text);
          }
        }
      },
    });
  }

  get state(): VoiceInputState {
    return this.snapshot.state;
  }

  get ownerKey(): string | null {
    return this.snapshot.ownerKey;
  }

  get isBusy(): boolean {
    return voiceInputBlocksSubmission(this.snapshot.state);
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly subscribeLevel = (listener: () => void): (() => void) => {
    this.levelListeners.add(listener);
    return () => this.levelListeners.delete(listener);
  };

  readonly getSnapshot = (): BrowserVoiceSessionSnapshot => this.snapshot;

  getLevelHistory(): Float32Array {
    return this.levelHistory;
  }

  getLevel(): { readonly level: number; readonly count: number } {
    return { level: this.currentLevel, count: this.levelCount };
  }

  /** Synchronously binds the active target and unlocks Web Audio inside the click/tap gesture. */
  start(target: BrowserVoiceTarget): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (voiceInputBlocksSubmission(this.controller.currentState)) return Promise.resolve();
    if (target.mode === "audio" && !target.attachAudio) return Promise.resolve();
    if (this.options.canStart && !this.options.canStart(target.mode)) return Promise.resolve();

    // Prime AudioContext synchronously in the gesture before any async awaits (required by iOS Safari),
    // unless retrying an already-recorded take where capture will not run again.
    if (this.snapshot.state.errorCode !== "transcription-failed") {
      this.recorder.primeAudioContext();
    }

    this.abortSubmissionBarrier();
    this.pendingSubmission = null;
    this.target = target;
    const draft = target.readDraft();
    this.publish({
      ...this.snapshot,
      target,
      ownerKey: target.ownerKey,
      label: target.label ?? null,
      mode: target.mode,
      draftHadText: (draft?.text.trim().length ?? 0) > 0,
      sendPending: false,
    });
    return this.controller.start();
  }

  retry(): Promise<void> {
    const target = this.target;
    if (!target || this.snapshot.state.phase !== "error") return Promise.resolve();
    return this.start(target);
  }

  stop(): Promise<void> {
    return this.controller.stop();
  }

  cancel(): void {
    this.abortSubmissionBarrier();
    this.pendingSubmission = null;
    this.controller.cancel();
  }

  skipPostProcessing(): void {
    this.controller.skipPostProcessing();
  }

  openTarget(): void {
    this.target?.open?.();
  }

  queueSubmission(ownerKey: string, submit: (text: string) => void): boolean {
    const phase = this.controller.currentState.phase;
    if (
      this.target?.ownerKey !== ownerKey ||
      this.pendingSubmission !== null ||
      (phase !== "recording" && phase !== "transcribing" && phase !== "post-processing")
    ) {
      return false;
    }
    this.pendingSubmission = { ownerKey, submit };
    this.publish({ ...this.snapshot, sendPending: true });
    if (phase === "recording") {
      void this.controller.stop();
    }
    return true;
  }

  ownerChanged(ownerKey: string): void {
    if (this.pendingSubmissionBarrier?.ownerKey === ownerKey) {
      this.abortSubmissionBarrier();
    }
    if (this.target?.ownerKey !== ownerKey) return;
    if (this.target.persistent && this.target.readDraft() !== null) return;
    this.pendingSubmission = null;
    this.controller.ownerChanged();
  }

  dispose(): void {
    this.disposed = true;
    this.abortSubmissionBarrier();
    this.pendingSubmission = null;
    this.releaseKeepAwake?.();
    this.releaseKeepAwake = null;
    this.controller.dispose();
    this.recorder.cancel();
    this.listeners.clear();
    this.levelListeners.clear();
  }

  private abortSubmissionBarrier(): void {
    if (!this.pendingSubmissionBarrier) return;
    const barrier = this.pendingSubmissionBarrier;
    this.pendingSubmissionBarrier = null;
    barrier.controller.abort();
  }

  private publish(snapshot: BrowserVoiceSessionSnapshot): void {
    this.snapshot = snapshot;
    for (const listener of this.listeners) listener();
  }
}
