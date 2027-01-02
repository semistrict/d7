import {
  BrowserVoiceSession,
  IDLE_BROWSER_VOICE_STATE,
  SILENT_BROWSER_VOICE_LEVEL_HISTORY,
  probeDockyardVoiceStatus,
  type BrowserVoiceMode,
  type BrowserVoiceSessionSnapshot,
  type BrowserVoiceTarget,
} from "@t3tools/client-runtime/voice-input/browser";
import {
  resolveVoiceInputState,
  voiceInputBlocksSubmission,
} from "@t3tools/client-runtime/voice-input";
import { useMessages } from "gt-react";
import { useEffect, useSyncExternalStore } from "react";

import { fetchDockyard } from "../lib/dockyardTransport";
import { chooseRecordingMicrophone } from "./browserMicrophones";
import { requestMicrophone } from "./requestMicrophone";

export const IDLE_VOICE_STATE = IDLE_BROWSER_VOICE_STATE;
export const SILENT_LEVEL_HISTORY = SILENT_BROWSER_VOICE_LEVEL_HISTORY;

export type VoiceInputTarget = BrowserVoiceTarget;
export type VoiceInputSessionSnapshot = BrowserVoiceSessionSnapshot;
export type VoiceInputSession = BrowserVoiceSession;
export type VoiceInputMode = BrowserVoiceMode;

export type VoiceInputSessionActivity = {
  readonly level: number;
  readonly levels: number;
  readonly preview: null;
};

const SILENT_ACTIVITY: VoiceInputSessionActivity = { level: 0, levels: 0, preview: null };

let singletonSession: BrowserVoiceSession | null = null;

export function getBrowserVoiceSession(): BrowserVoiceSession | null {
  if (typeof navigator === "undefined") return null;
  if (!singletonSession) {
    singletonSession = new BrowserVoiceSession({
      fetchDockyard,
      getMicrophoneId: chooseRecordingMicrophone,
      openMicrophone: requestMicrophone,
    });
  }
  return singletonSession;
}

export type DockyardVoiceAvailability = "checking" | "available" | "unavailable";

let dockyardVoiceStatus: DockyardVoiceAvailability = "checking";
let dockyardVoiceInFlight: Promise<boolean> | null = null;
const dockyardVoiceListeners = new Set<() => void>();

function setDockyardVoiceStatus(next: DockyardVoiceAvailability) {
  if (dockyardVoiceStatus === next) return;
  dockyardVoiceStatus = next;
  for (const listener of dockyardVoiceListeners) listener();
}

function refreshDockyardVoiceStatus(): Promise<boolean> {
  if (typeof window === "undefined") return Promise.resolve(false);
  if (dockyardVoiceInFlight) return dockyardVoiceInFlight;
  const run = probeDockyardVoiceStatus(fetchDockyard)
    .then((available) => {
      setDockyardVoiceStatus(available ? "available" : "unavailable");
      return available;
    })
    .finally(() => {
      if (dockyardVoiceInFlight === run) dockyardVoiceInFlight = null;
    });
  dockyardVoiceInFlight = run;
  return run;
}

function subscribeDockyardVoiceStatus(listener: () => void): () => void {
  dockyardVoiceListeners.add(listener);
  return () => dockyardVoiceListeners.delete(listener);
}

export function useDockyardVoiceStatus(): {
  readonly status: DockyardVoiceAvailability;
  readonly available: boolean;
  readonly checking: boolean;
  readonly refresh: () => Promise<boolean>;
} {
  const status = useSyncExternalStore(
    subscribeDockyardVoiceStatus,
    () => dockyardVoiceStatus,
    () => "checking" as const,
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- probes Dockyard 7 voice availability on mount and when focus/connectivity returns
  useEffect(() => {
    if (dockyardVoiceStatus === "checking") {
      void refreshDockyardVoiceStatus();
    }
    const onFocusOrOnline = () => {
      if (dockyardVoiceStatus !== "available") {
        void refreshDockyardVoiceStatus();
      }
    };
    window.addEventListener("focus", onFocusOrOnline);
    window.addEventListener("online", onFocusOrOnline);
    return () => {
      window.removeEventListener("focus", onFocusOrOnline);
      window.removeEventListener("online", onFocusOrOnline);
    };
  }, []);
  return {
    status,
    available: status === "available",
    checking: status === "checking",
    refresh: refreshDockyardVoiceStatus,
  };
}

export function hasActiveVoiceInput(ownerKey: string): boolean {
  const session = singletonSession;
  return Boolean(
    session && session.ownerKey === ownerKey && voiceInputBlocksSubmission(session.state),
  );
}

export function hasActiveVoiceInputMatching(predicate: (ownerKey: string) => boolean): boolean {
  const session = singletonSession;
  return Boolean(
    session &&
    session.ownerKey !== null &&
    voiceInputBlocksSubmission(session.state) &&
    predicate(session.ownerKey),
  );
}

export function cancelRawRecordingMatching(matches: (ownerKey: string) => boolean): void {
  const session = singletonSession;
  if (!session) return;
  const snapshot = session.getSnapshot();
  if (
    snapshot.mode === "audio" &&
    snapshot.ownerKey !== null &&
    snapshot.state.phase !== "idle" &&
    matches(snapshot.ownerKey)
  ) {
    session.cancel();
  }
}

const IDLE_SNAPSHOT: BrowserVoiceSessionSnapshot = {
  state: IDLE_VOICE_STATE,
  target: null,
  ownerKey: null,
  label: null,
  mode: "transcribe",
  recordingStartedAt: null,
  draftHadText: false,
  sendPending: false,
};
const noSubscription = () => () => {};

export function useVoiceInputSessionSnapshot(
  session: BrowserVoiceSession | null,
): BrowserVoiceSessionSnapshot {
  const m = useMessages();
  const snapshot = useSyncExternalStore(
    session?.subscribe ?? noSubscription,
    session ? session.getSnapshot : () => IDLE_SNAPSHOT,
  );
  const state = resolveVoiceInputState(snapshot.state, m);
  return state === snapshot.state ? snapshot : { ...snapshot, state };
}

export function useVoiceInputSessionActivity<T>(
  session: BrowserVoiceSession | null,
  ownerKey: string | null,
  select: (activity: VoiceInputSessionActivity) => T,
): T {
  const owns = useSyncExternalStore(
    session?.subscribe ?? noSubscription,
    () => session !== null && ownerKey !== null && session.ownerKey === ownerKey,
  );
  const levelTick = useSyncExternalStore(
    owns && session ? session.subscribeLevel : noSubscription,
    () => (owns && session ? session.getLevel().count : 0),
  );
  if (!owns || !session || levelTick === 0) return select(SILENT_ACTIVITY);
  const { level, count } = session.getLevel();
  return select({ level, levels: count, preview: null });
}

// Editors register the owner they show, so the global indicator appears only while its draft is off screen.
const presentedOwners = new Map<string, number>();
const presentationListeners = new Set<() => void>();

export function presentVoiceOwner(ownerKey: string): () => void {
  presentedOwners.set(ownerKey, (presentedOwners.get(ownerKey) ?? 0) + 1);
  for (const listener of presentationListeners) listener();
  return () => {
    const count = (presentedOwners.get(ownerKey) ?? 1) - 1;
    if (count > 0) presentedOwners.set(ownerKey, count);
    else presentedOwners.delete(ownerKey);
    for (const listener of presentationListeners) listener();
  };
}

function subscribePresentation(listener: () => void): () => void {
  presentationListeners.add(listener);
  return () => presentationListeners.delete(listener);
}

export function useVoiceOwnerPresented(ownerKey: string | null): boolean {
  return useSyncExternalStore(
    subscribePresentation,
    () => ownerKey !== null && presentedOwners.has(ownerKey),
  );
}

export function backgroundVoiceInput(): BrowserVoiceSession | null {
  const session = singletonSession;
  if (
    session &&
    session.ownerKey !== null &&
    !presentedOwners.has(session.ownerKey) &&
    voiceInputBlocksSubmission(session.state)
  ) {
    return session;
  }
  return null;
}

export function hasPresentedActiveVoiceInput(): boolean {
  const session = singletonSession;
  return Boolean(
    session &&
    session.ownerKey !== null &&
    presentedOwners.has(session.ownerKey) &&
    voiceInputBlocksSubmission(session.state),
  );
}
