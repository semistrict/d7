// oxlint-disable effecttsgo/global-date -- imperative browser recording session stamps wall-clock start time for elapsed UI counters.
import { DOCKYARD_VOICE_REALTIME_SAMPLE_RATE } from "@t3tools/shared/dockyardVoice";
import {
  type AttachmentAddition,
  beginAttachmentAddition,
  endAttachmentAddition,
} from "../../state/attachments.ts";
import {
  resolveTranscriptCommit,
  VoiceInputController,
  voiceInputBlocksSubmission,
  type VoiceDraftSnapshot,
  type VoiceInputControllerDependencies,
  type VoiceInputFailure,
  type VoiceInputState,
} from "../controller.ts";
import { throwIfVoiceTranscriptionAborted } from "../transcription.ts";
import {
  createBrowserVoiceRecorder,
  readCapturedBrowserAudio,
  type BrowserVoiceRecorder,
} from "./capture.ts";
import {
  createDockyardVoiceTranscriber,
  type DockyardTranscriptionHints,
  type DockyardVoiceFetch,
} from "./dockyardTranscription.ts";
import {
  createRealtimeTranscriptionStream,
  type RealtimeTranscriptionStream,
  type RealtimeVoiceWebSocketFactory,
} from "./realtimeTranscription.ts";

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
  readonly createWebSocket?: RealtimeVoiceWebSocketFactory | undefined;
  readonly realtimeConnectTimeoutMs?: number | undefined;
  readonly realtimeCommitTimeoutMs?: number | undefined;
  readonly canStart?: ((mode: BrowserVoiceMode) => boolean) | undefined;
  readonly keepAwake?: (() => () => void) | undefined;
}

interface LivePreviewState {
  readonly ownerKey: string;
  readonly baseDraft: BrowserVoiceDraftInput;
  readonly insertedStart: number;
  readonly insertedText: string;
  readonly replacedText: string;
  readonly renderedText: string;
}

/**
 * Locate the live preview slice inside `current.text` even after edits outside the preview span,
 * and return the draft with only the preview text removed (restoring any replaced selection).
 */
function stripLivePreviewFromDraft(
  current: BrowserVoiceDraftInput,
  preview: LivePreviewState,
): {
  readonly draft: BrowserVoiceDraftInput;
  readonly mappedStart: number;
} | null {
  if (current.text === preview.renderedText) {
    return { draft: preview.baseDraft, mappedStart: preview.insertedStart };
  }

  const prevText = preview.renderedText;
  const curText = current.text;
  const previewEnd = preview.insertedStart + preview.insertedText.length;

  // Compute common prefix and suffix between the last rendered text and the current draft.
  const minLen = Math.min(prevText.length, curText.length);
  let prefix = 0;
  while (prefix < minLen && prevText[prefix] === curText[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    prevText[prevText.length - 1 - suffix] === curText[curText.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const delta = curText.length - prevText.length;
  let mappedStart: number;
  if (previewEnd <= prefix) {
    // Edit occurred strictly after the preview span.
    mappedStart = preview.insertedStart;
  } else if (preview.insertedStart >= prevText.length - suffix) {
    // Edit occurred strictly before the preview span.
    mappedStart = preview.insertedStart + delta;
  } else {
    return null;
  }

  const mappedEnd = mappedStart + preview.insertedText.length;
  if (
    mappedStart < 0 ||
    mappedEnd > curText.length ||
    curText.slice(mappedStart, mappedEnd) !== preview.insertedText
  ) {
    return null;
  }

  const strippedText =
    curText.slice(0, mappedStart) + preview.replacedText + curText.slice(mappedEnd);
  const shift = preview.replacedText.length - preview.insertedText.length;
  const mapSelectionEdge = (edge: number) => {
    if (edge <= mappedStart) return edge;
    if (edge >= mappedEnd) return edge + shift;
    return mappedStart + preview.replacedText.length;
  };
  return {
    draft: {
      text: strippedText,
      selection: {
        start: mapSelectionEdge(current.selection.start),
        end: mapSelectionEdge(current.selection.end),
      },
      appendBoundary: current.appendBoundary,
    },
    mappedStart,
  };
}

/**
 * Single browser-wide voice input session shared by desktop web, hosted web, and mobile web.
 * Captures 24 kHz mono PCM, streams it live to OpenAI Realtime (`gpt-live-transcribe`) for
 * word-by-word draft previews, and falls back seamlessly to Dockyard 7's batch transcription
 * endpoint (`gpt-transcribe`) if the realtime stream is unavailable or drops mid-take.
 */
export class BrowserVoiceSession {
  readonly recorder: BrowserVoiceRecorder;
  private readonly controller: VoiceInputController;
  private readonly options: BrowserVoiceSessionOptions;
  private target: BrowserVoiceTarget | null = null;
  private realtimeStream: RealtimeTranscriptionStream | null = null;
  private livePreview: LivePreviewState | null = null;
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
      sampleRate: DOCKYARD_VOICE_REALTIME_SAMPLE_RATE,
      getMicrophoneId: options.getMicrophoneId,
      openMicrophone: options.openMicrophone,
      onPcmChunk: (samples) => {
        this.realtimeStream?.pushSamples(samples);
      },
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

    const batchTranscriber = createDockyardVoiceTranscriber({
      fetchDockyard: options.fetchDockyard,
      getHints: () => this.target?.readTranscriptionHints?.() ?? {},
      transformTranscript: (text) =>
        this.target?.transformTranscript ? this.target.transformTranscript(text) : text,
    });

    const transcriber = {
      prepare: async (prepareInput: { readonly signal: AbortSignal }) => {
        const preparedBatch = await batchTranscriber.prepare(prepareInput);
        return {
          locale: preparedBatch.locale,
          transcribe: async (uri: string, transcribeInput: { readonly signal: AbortSignal }) => {
            const stream = this.realtimeStream;
            this.realtimeStream = null;
            if (stream) {
              const streamed = await stream.commit(transcribeInput.signal);
              throwIfVoiceTranscriptionAborted(transcribeInput.signal);
              if (streamed !== null && streamed.trim().length > 0) {
                const raw = streamed.trim();
                return this.target?.transformTranscript
                  ? this.target.transformTranscript(raw)
                  : raw;
              }
            }
            return preparedBatch.transcribe(uri, transcribeInput);
          },
        };
      },
    };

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
        if (!draft) return null;
        // Strip the owned live preview span (even if the user edited outside it) so the final transcript never duplicates it.
        if (this.livePreview && this.livePreview.ownerKey === target.ownerKey) {
          const stripped = stripLivePreviewFromDraft(draft, this.livePreview);
          if (stripped) {
            return { ...stripped.draft, ownerKey: target.ownerKey };
          }
        }
        return { ...draft, ownerKey: target.ownerKey };
      },
      commitDraft: (text, selection) => {
        this.livePreview = null;
        this.target?.commitDraft(text, selection);
        if (this.pendingSubmission && this.pendingSubmission.ownerKey === this.target?.ownerKey) {
          this.pendingSubmission.text = text;
        }
      },
      onDraftCommitted: () => {
        this.livePreview = null;
        if (this.pendingSubmission && this.pendingSubmission.ownerKey === this.target?.ownerKey) {
          this.pendingSubmission.text ??= this.target?.readDraft()?.text ?? "";
        }
      },
      onStateChange: (state) => {
        const previousPhase = this.snapshot.state.phase;
        if (state.phase === "recording" && previousPhase !== "recording") {
          this.releaseKeepAwake = this.options.keepAwake?.() ?? null;
          this.startRealtimeStream();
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
        if (state.phase === "idle" || state.phase === "error") {
          this.cancelRealtimeStream();
          this.revertLivePreview();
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
    this.cancelRealtimeStream();
    this.revertLivePreview();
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
    this.cancelRealtimeStream();
    this.revertLivePreview();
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
    this.cancelRealtimeStream();
    this.revertLivePreview();
    this.pendingSubmission = null;
    this.controller.ownerChanged();
  }

  dispose(): void {
    this.disposed = true;
    this.abortSubmissionBarrier();
    this.cancelRealtimeStream();
    this.revertLivePreview();
    this.pendingSubmission = null;
    this.releaseKeepAwake?.();
    this.releaseKeepAwake = null;
    this.controller.dispose();
    this.recorder.cancel();
    this.listeners.clear();
    this.levelListeners.clear();
  }

  private startRealtimeStream(): void {
    this.cancelRealtimeStream();
    const target = this.target;
    if (!target || target.mode !== "transcribe") return;
    const baseDraft = target.readDraft();
    const hints = target.readTranscriptionHints?.() ?? {};
    const locale = hints.language && hints.language !== "auto" ? hints.language : "auto";
    const ownerKey = target.ownerKey;

    this.realtimeStream = createRealtimeTranscriptionStream({
      fetchDockyard: this.options.fetchDockyard,
      hints,
      createWebSocket: this.options.createWebSocket,
      connectTimeoutMs: this.options.realtimeConnectTimeoutMs,
      commitTimeoutMs: this.options.realtimeCommitTimeoutMs,
      onPartial: (transcript) => {
        if (this.disposed || this.target?.ownerKey !== ownerKey || !baseDraft) return;
        const phase = this.controller.currentState.phase;
        if (phase !== "recording" && phase !== "transcribing") return;
        const raw = this.target.transformTranscript
          ? this.target.transformTranscript(transcript)
          : transcript;
        const current = this.target.readDraft();
        if (!current) return;

        let workingBase = baseDraft;
        let insertAt: number | null = null;
        let replacedText = "";
        if (this.livePreview && this.livePreview.ownerKey === ownerKey) {
          const stripped = stripLivePreviewFromDraft(current, this.livePreview);
          if (!stripped) return;
          workingBase = stripped.draft;
          insertAt = stripped.mappedStart;
          replacedText = this.livePreview.replacedText;
        } else if (current.text !== baseDraft.text) {
          // User edited before any partial arrived; anchor against the original capture snapshot.
          workingBase = current;
        }

        const capturedSnapshot: VoiceDraftSnapshot = { ...baseDraft, ownerKey };
        const currentSnapshot: VoiceDraftSnapshot =
          insertAt !== null
            ? {
                ...workingBase,
                ownerKey,
                selection: { start: insertAt, end: insertAt + replacedText.length },
              }
            : { ...workingBase, ownerKey };
        const result = resolveTranscriptCommit(
          insertAt !== null ? currentSnapshot : capturedSnapshot,
          currentSnapshot,
          raw,
          locale,
        );
        if (result.kind !== "commit") return;

        const baseText = workingBase.text;
        const minLen = Math.min(baseText.length, result.text.length);
        let commonPrefix = 0;
        while (commonPrefix < minLen && baseText[commonPrefix] === result.text[commonPrefix]) {
          commonPrefix += 1;
        }
        let commonSuffix = 0;
        while (
          commonSuffix < minLen - commonPrefix &&
          baseText[baseText.length - 1 - commonSuffix] ===
            result.text[result.text.length - 1 - commonSuffix]
        ) {
          commonSuffix += 1;
        }
        const insertedStart = commonPrefix;
        const insertedText = result.text.slice(commonPrefix, result.text.length - commonSuffix);
        const actualReplaced = baseText.slice(commonPrefix, baseText.length - commonSuffix);

        this.livePreview = {
          ownerKey,
          baseDraft: workingBase,
          insertedStart,
          insertedText,
          replacedText: actualReplaced,
          renderedText: result.text,
        };
        this.target.commitDraft(result.text, result.selection);
      },
    });
  }

  private cancelRealtimeStream(): void {
    const stream = this.realtimeStream;
    this.realtimeStream = null;
    stream?.cancel();
  }

  private revertLivePreview(): void {
    const preview = this.livePreview;
    this.livePreview = null;
    if (!preview || !this.target || this.target.ownerKey !== preview.ownerKey) return;
    const current = this.target.readDraft();
    if (!current) return;
    const stripped = stripLivePreviewFromDraft(current, preview);
    if (stripped) {
      this.target.commitDraft(stripped.draft.text, stripped.draft.selection);
    }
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
