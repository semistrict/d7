import { useAtomValue } from "@effect/atom-react";
import {
  resolveVoiceInputState,
  voiceInputBlocksSubmission,
  type VoiceInputState,
  type VoiceTranscriber,
} from "@t3tools/client-runtime/voice-input";
import {
  BrowserVoiceSession,
  IDLE_BROWSER_VOICE_STATE,
  probeDockyardVoiceStatus,
  type BrowserVoiceMode,
  type BrowserVoiceTarget,
} from "@t3tools/client-runtime/voice-input/browser";
import * as Atom from "effect/reactivity/Atom";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useMessages } from "gt-react-native";
import { useCallback, useEffect, useSyncExternalStore } from "react";
import { makeMutable } from "react-native-reanimated";

import { subscribeAppActive } from "../../lib/appState";
import { type MicrophoneEntry, microphoneOrder } from "../../lib/microphonePriority";
import { mobilePreferencesAtom } from "../../state/preferences";
import { VOICE_WAVEFORM_SAMPLE_COUNT } from "./voiceInputMetering";

const NO_SPEECH_NOTE_MS = 2_500;
const SILENT_LEVELS: ReadonlyArray<number> = Array<number>(VOICE_WAVEFORM_SAMPLE_COUNT).fill(0);

function fetchDockyardSameOrigin(path: string, init?: RequestInit): Promise<Response> {
  return globalThis.fetch(path, { credentials: "include", ...init });
}

export type DockyardVoiceAvailability = "checking" | "available" | "unavailable";

let dockyardStatus: DockyardVoiceAvailability = "checking";
let dockyardStatusInFlight: Promise<boolean> | null = null;
const dockyardStatusListeners = new Set<() => void>();

function setDockyardStatus(next: DockyardVoiceAvailability) {
  if (dockyardStatus === next) return;
  dockyardStatus = next;
  for (const listener of dockyardStatusListeners) listener();
}

export function refreshDockyardVoiceStatus(): Promise<boolean> {
  if (typeof window === "undefined") return Promise.resolve(false);
  if (dockyardStatusInFlight) return dockyardStatusInFlight;
  const run = probeDockyardVoiceStatus(fetchDockyardSameOrigin)
    .then((available) => {
      setDockyardStatus(available ? "available" : "unavailable");
      return available;
    })
    .finally(() => {
      if (dockyardStatusInFlight === run) dockyardStatusInFlight = null;
    });
  dockyardStatusInFlight = run;
  return run;
}

export function useDockyardVoiceStatus(): {
  readonly status: DockyardVoiceAvailability;
  readonly available: boolean;
  readonly checking: boolean;
  readonly refresh: () => Promise<boolean>;
} {
  const status = useSyncExternalStore(
    (listener) => {
      dockyardStatusListeners.add(listener);
      return () => dockyardStatusListeners.delete(listener);
    },
    () => dockyardStatus,
    () => "checking" as const,
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- probes Dockyard 7 voice availability on mount and foreground return
  useEffect(() => {
    if (dockyardStatus === "checking") void refreshDockyardVoiceStatus();
    const unsub = subscribeAppActive(() => {
      if (dockyardStatus !== "available") void refreshDockyardVoiceStatus();
    });
    return unsub;
  }, []);
  return {
    status,
    available: status === "available",
    checking: status === "checking",
    refresh: refreshDockyardVoiceStatus,
  };
}

export const deviceMicrophoneOrder = (saved?: ReadonlyArray<MicrophoneEntry>) =>
  microphoneOrder(saved, "ios");

export const localVoiceTranscriberAtom = Atom.make<VoiceTranscriber | null | "checking">(null).pipe(
  Atom.keepAlive,
);

/** Per-message audio recording replaces the global Raw audio preference on mobile web. */
export const rawAudioChoiceAtom = Atom.make<boolean | undefined>(false);

const dictationEnabledAtom = Atom.make((get) => {
  const preferences = get(mobilePreferencesAtom);
  return !AsyncResult.isSuccess(preferences) || preferences.value.dictationEnabled !== false;
});

export const voiceInputAvailableAtom = Atom.make((get) => {
  return get(dictationEnabledAtom);
});

export interface MobileWebVoiceSnapshot {
  readonly state: VoiceInputState;
  readonly ownerKey: string | null;
  readonly label: string | null;
  readonly elapsedSeconds: number;
  readonly focusedOwners: ReadonlySet<string>;
  readonly pendingSendOwnerKey: string | null;
  readonly draftHadText: boolean;
  readonly rawAudio: boolean;
}

class MobileWebVoiceSessionBridge {
  readonly browserSession: BrowserVoiceSession;
  readonly audioLevels = makeMutable<ReadonlyArray<number>>(SILENT_LEVELS);
  private focusedOwners = new Set<string>();
  private pendingSendOwnerKey: string | null = null;
  private silenceTimer: ReturnType<typeof setTimeout> | undefined;
  private elapsedTimer: ReturnType<typeof setInterval> | undefined;
  private elapsedSeconds = 0;
  private levelBuffer: number[] = Array<number>(VOICE_WAVEFORM_SAMPLE_COUNT).fill(0);
  private readonly listeners = new Set<() => void>();
  private snapshot: MobileWebVoiceSnapshot = {
    state: IDLE_BROWSER_VOICE_STATE,
    ownerKey: null,
    label: null,
    elapsedSeconds: 0,
    focusedOwners: this.focusedOwners,
    pendingSendOwnerKey: null,
    draftHadText: false,
    rawAudio: false,
  };

  constructor(canTranscribe: () => boolean) {
    this.browserSession = new BrowserVoiceSession({
      fetchDockyard: fetchDockyardSameOrigin,
      canStart: (mode: BrowserVoiceMode) => (mode === "audio" ? true : canTranscribe()),
    });

    this.browserSession.subscribe(() => {
      const next = this.browserSession.getSnapshot();
      if (this.silenceTimer !== undefined && this.snapshot.state !== next.state) {
        clearTimeout(this.silenceTimer);
        this.silenceTimer = undefined;
      }
      if (next.state.phase === "recording") {
        if (this.elapsedTimer === undefined) {
          this.elapsedSeconds = 0;
          this.elapsedTimer = setInterval(() => {
            const startedAt = this.browserSession.getSnapshot().recordingStartedAt;
            if (startedAt === null) return;
            const secs = Math.max(0, Math.floor((Date.now() - startedAt) / 1_000));
            if (secs !== this.elapsedSeconds) {
              this.elapsedSeconds = secs;
              this.publish();
            }
          }, 250);
        }
      } else {
        if (this.elapsedTimer !== undefined) {
          clearInterval(this.elapsedTimer);
          this.elapsedTimer = undefined;
        }
        if (next.state.phase === "preparing" || next.state.phase === "idle") {
          this.elapsedSeconds = 0;
          this.levelBuffer = Array<number>(VOICE_WAVEFORM_SAMPLE_COUNT).fill(0);
          this.audioLevels.set?.(SILENT_LEVELS);
        }
      }
      if (!next.sendPending) {
        this.pendingSendOwnerKey = null;
      }
      this.publish();
    });

    this.browserSession.subscribeLevel(() => {
      const { level } = this.browserSession.getLevel();
      this.levelBuffer = [...this.levelBuffer.slice(1), level];
      this.audioLevels.set?.(this.levelBuffer);
    });
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly getSnapshot = (): MobileWebVoiceSnapshot => this.snapshot;

  setOwnerFocused(ownerKey: string, focused: boolean): void {
    const dropsSend = !focused && this.pendingSendOwnerKey === ownerKey;
    if (dropsSend) this.pendingSendOwnerKey = null;
    if (this.focusedOwners.has(ownerKey) === focused && !dropsSend) return;
    const next = new Set(this.focusedOwners);
    if (focused) next.add(ownerKey);
    else next.delete(ownerKey);
    this.focusedOwners = next;
    this.publish();
  }

  start(target: BrowserVoiceTarget): Promise<void> {
    return this.browserSession.start(target);
  }

  stop(): Promise<void> {
    return this.browserSession.stop();
  }

  cancel(ownerKey?: string | null): void {
    if (ownerKey != null && this.browserSession.ownerKey !== ownerKey) return;
    this.pendingSendOwnerKey = null;
    this.browserSession.cancel();
  }

  retry(): Promise<void> {
    return this.browserSession.retry();
  }

  openDraft(): void {
    this.browserSession.openTarget();
  }

  queueSend(ownerKey: string, send: () => void): boolean {
    const queued = this.browserSession.queueSubmission(ownerKey, () => send());
    if (queued) {
      this.pendingSendOwnerKey = ownerKey;
      this.publish();
    }
    return queued;
  }

  showSilenceNote(): boolean {
    const state = this.snapshot.state;
    if (state.errorCode !== "no-speech" || this.silenceTimer !== undefined) return false;
    this.silenceTimer = setTimeout(() => {
      if (this.snapshot.state === state) this.browserSession.cancel();
    }, NO_SPEECH_NOTE_MS);
    return true;
  }

  dictationEditFor(_ownerKey: string | null) {
    return {
      idFor: () => undefined,
      rebase: () => undefined,
    };
  }

  dispose(): void {
    clearTimeout(this.silenceTimer);
    if (this.elapsedTimer !== undefined) clearInterval(this.elapsedTimer);
    this.browserSession.dispose();
    this.listeners.clear();
  }

  private publish(): void {
    const base = this.browserSession.getSnapshot();
    this.snapshot = {
      state: base.state,
      ownerKey: base.ownerKey,
      label: base.label,
      elapsedSeconds: this.elapsedSeconds,
      focusedOwners: this.focusedOwners,
      pendingSendOwnerKey: this.pendingSendOwnerKey,
      draftHadText: base.draftHadText,
      rawAudio: base.mode === "audio",
    };
    for (const listener of this.listeners) listener();
  }
}

export const voiceInputAtom = Atom.make((get) => {
  const registry = get.registry;
  get.mount(mobilePreferencesAtom);
  const session = new MobileWebVoiceSessionBridge(() => registry.get(dictationEnabledAtom));
  get.addFinalizer(() => session.dispose());
  return { session, audioLevels: session.audioLevels };
}).pipe(Atom.keepAlive, Atom.withLabel("mobile-web:voice-input"));

export function useGlobalVoiceInput() {
  const { session, audioLevels } = useAtomValue(voiceInputAtom);
  const dictationEnabled = useAtomValue(dictationEnabledAtom);
  const dockyard = useDockyardVoiceStatus();
  const snapshot = useSyncExternalStore(session.subscribe, session.getSnapshot);
  const m = useMessages();
  const isAvailable = dictationEnabled && dockyard.available;
  return {
    ...snapshot,
    state: resolveVoiceInputState(snapshot.state, m),
    ownerFocused: snapshot.ownerKey !== null && snapshot.focusedOwners.has(snapshot.ownerKey),
    isAvailable,
    disconnectedDestination: null as string | null,
    canRetry: !snapshot.rawAudio && isAvailable,
    audioLevels,
    isBusy: voiceInputBlocksSubmission(snapshot.state),
    session,
    stop: () => void session.stop(),
    cancel: useCallback(() => {
      if (snapshot.state.phase === "error" && session.getSnapshot().state !== snapshot.state) {
        return;
      }
      session.cancel(snapshot.ownerKey);
    }, [session, snapshot.ownerKey, snapshot.state]),
  };
}
