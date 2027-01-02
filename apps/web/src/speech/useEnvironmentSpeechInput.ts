import { useAtomValue } from "@effect/atom-react";
import {
  postProcessEnvironmentTranscript,
  voiceInputBlocksSubmission,
  type VoiceDraftSnapshot,
} from "@t3tools/client-runtime/voice-input";
import type { BrowserVoiceMode } from "@t3tools/client-runtime/voice-input/browser";
import { translatableError } from "@t3tools/client-runtime/errors";
import type { AttachmentAddition } from "@t3tools/client-runtime/state/attachments";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  EnvironmentSpeechModel,
  EnvironmentSpeechStatus,
  SpeechStreamText,
} from "@t3tools/contracts/speech";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveSpeechVocabulary } from "@t3tools/shared/speech";
import * as Option from "effect/Option";
import { msg, useGT } from "gt-react";
import { useEffect, useLayoutEffect, useRef } from "react";

import { toastManager } from "../components/ui/toast";
import { getClientSettings, readEnvironmentSettings } from "../hooks/useSettings";
import { environmentPresentations } from "../state/presentation";
import { usePreparedConnection } from "../state/session";
import { runEnvironmentSpeech } from "./runEnvironmentSpeech";
import { readCleanupGrant } from "./voiceConsent";
import {
  IDLE_VOICE_STATE,
  getBrowserVoiceSession,
  presentVoiceOwner,
  useDockyardVoiceStatus,
  useVoiceInputSessionActivity,
  useVoiceInputSessionSnapshot,
  type VoiceInputSessionActivity,
  type VoiceInputTarget,
} from "./voiceInputSession";

type DraftInput = Pick<VoiceDraftSnapshot, "text" | "selection">;

export type VoiceInputPersistentDraft = {
  readonly readStoredText: () => string | null;
  readonly commitStoredText: (text: string) => void;
  readonly attachStoredAudio?:
    | ((wav: Uint8Array<ArrayBuffer>, addition: AttachmentAddition) => void)
    | undefined;
  readonly open: () => void;
};

type HookInput = {
  /** Model support gates starting a direct raw-audio recording. */
  readonly acceptsAudio?: boolean;
  readonly attachAudio?:
    | ((wav: Uint8Array<ArrayBuffer>, addition: AttachmentAddition) => Promise<void>)
    | undefined;
  /** The draft's own environment. Optional transcript cleanup runs there. */
  readonly environmentId: EnvironmentId;
  /** The draft's project: its vocabulary on that environment and its name become recognition hints. */
  readonly projectId?: ProjectId | null | undefined;
  readonly projectName?: string | null | undefined;
  readonly ownerKey: string;
  readonly disabled?: boolean | undefined;
  readonly offerSetup?: boolean | undefined;
  readonly inlineSetup?: boolean | undefined;
  readonly readsActivity?: boolean | undefined;
  readonly allowDraftEdits?: boolean;
  readonly readsLevel?: boolean | undefined;
  readonly cleanup?: boolean | undefined;
  readonly waitForDraft?: VoiceInputTarget["waitForDraft"];
  readonly waitForSubmission?: VoiceInputTarget["waitForSubmission"];
  readonly readDraft: () => DraftInput;
  readonly appendBoundary?: VoiceDraftSnapshot["appendBoundary"];
  readonly commitDraft: (
    text: string,
    selection: { readonly start: number; readonly end: number },
  ) => void;
  readonly label?: string | null | undefined;
  readonly presented?: boolean | undefined;
  readonly persistentDraft?: VoiceInputPersistentDraft | undefined;
};

/**
 * Single cloud voice transcription status for the web and desktop app: all transcription
 * runs through Dockyard 7's shared OpenAI endpoint.
 */
export function useVoiceTranscriptionDestination() {
  const gt = useGT();
  const dockyard = useDockyardVoiceStatus();
  return {
    available: dockyard.available,
    checking: dockyard.checking,
    status: dockyard.status,
    refresh: dockyard.refresh,
    label: gt`Dockyard 7`,
  };
}

const selectLevel = (activity: VoiceInputSessionActivity) => activity.level;

function cleanupContext({ text, selection }: DraftInput): DraftInput {
  const limit = 1_024;
  const start = Math.max(0, Math.min(selection.start, text.length));
  const end = Math.max(start, Math.min(selection.end, text.length));
  const before = text.slice(Math.max(0, start - limit), start);
  const selected = text.slice(start, Math.min(end, start + limit));
  return {
    text: before + selected + text.slice(end, end + limit),
    selection: { start: before.length, end: before.length + selected.length },
  };
}

const EMPTY_SETUP = {
  open: false,
  step: 0,
  model: null as EnvironmentSpeechModel | null,
  language: null as string | null,
  downloading: false,
  inline: false,
  catalogFailed: false,
  error: null as string | null,
  setOpen: (_open: boolean) => {},
  retryCatalog: () => {},
  download: async () => {},
  cancelDownload: async () => {},
  startRecording: async () => {},
};

export function useEnvironmentSpeechInput(input: HookInput) {
  const gt = useGT();
  const dockyard = useDockyardVoiceStatus();
  const session = getBrowserVoiceSession();
  const draftSupportsCleanup = useAtomValue(
    environmentPresentations.presentationAtom(input.environmentId),
    (presentation) => {
      const capabilities = presentation?.serverConfig?.environment.capabilities;
      return Boolean(capabilities?.voiceTranscription || capabilities?.cloudVoiceTranscription);
    },
  );
  const cleanupPrepared = Option.getOrNull(
    usePreparedConnection(draftSupportsCleanup ? input.environmentId : null),
  );

  const snapshot = useVoiceInputSessionSnapshot(session);
  const owns = snapshot.target?.ownerKey === input.ownerKey;
  const state = owns ? snapshot.state : IDLE_VOICE_STATE;
  const rawAudio = owns && snapshot.mode === "audio";
  const level = useVoiceInputSessionActivity(
    input.readsLevel ? session : null,
    input.ownerKey,
    selectLevel,
  );
  const canRecordAudio = Boolean(
    input.acceptsAudio && (input.attachAudio || input.persistentDraft?.attachStoredAudio),
  );

  const latestRef = useRef({
    ...input,
    cleanupPrepared,
    dockyardAvailable: dockyard.available,
    canRecordAudio,
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes committed callbacks to the shared browser voice session
  useLayoutEffect(() => {
    latestRef.current = {
      ...input,
      cleanupPrepared,
      dockyardAvailable: dockyard.available,
      canRecordAudio,
    };
  });

  const activeOwnerRef = useRef<string | null>(input.ownerKey);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels non-persistent recordings when the editor unmounts or switches owners
  useEffect(() => {
    const owner = input.ownerKey;
    activeOwnerRef.current = owner;
    return () => {
      if (activeOwnerRef.current === owner) activeOwnerRef.current = null;
      session?.ownerChanged(owner);
    };
  }, [session, input.ownerKey]);

  const presented = input.presented !== false;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers the visible draft owner so the global off-screen indicator stays hidden
  useEffect(() => {
    if (!presented) return;
    return presentVoiceOwner(input.ownerKey);
  }, [presented, input.ownerKey]);

  const buildTarget = (mode: BrowserVoiceMode): VoiceInputTarget => {
    const owner = latestRef.current.ownerKey;
    const persistent = latestRef.current.persistentDraft;
    const projectId = latestRef.current.projectId ?? null;
    const projectName = latestRef.current.projectName ?? null;
    const environmentId = latestRef.current.environmentId;
    const cleanupAllowed = latestRef.current.cleanup !== false;
    const cleanupConn = latestRef.current.cleanupPrepared;
    const mounted = () => activeOwnerRef.current === owner;

    return {
      ownerKey: owner,
      mode,
      label: latestRef.current.label ?? null,
      persistent: Boolean(persistent),
      open: persistent?.open ?? null,
      waitForDraft: (signal) => (mounted() ? latestRef.current.waitForDraft?.(signal) : undefined),
      waitForSubmission: (signal) =>
        mounted() ? latestRef.current.waitForSubmission?.(signal) : undefined,
      readDraft: () => {
        if (mounted()) {
          const draft = latestRef.current.readDraft();
          return { ...draft, appendBoundary: latestRef.current.appendBoundary };
        }
        const stored = persistent?.readStoredText();
        if (stored == null) return null;
        return { text: stored, selection: { start: stored.length, end: stored.length } };
      },
      commitDraft: (text, selection) => {
        if (mounted()) latestRef.current.commitDraft(text, selection);
        else persistent?.commitStoredText(text);
      },
      attachAudio:
        mode === "audio"
          ? async (wav, addition) => {
              if (mounted() && latestRef.current.attachAudio) {
                await latestRef.current.attachAudio(wav, addition);
              } else if (persistent?.attachStoredAudio) {
                persistent.attachStoredAudio(wav, addition);
              } else {
                throw translatableError(msg("Could not attach voice recording."));
              }
            }
          : null,
      readTranscriptionHints: () => {
        const settings = getClientSettings();
        const projectSettings = projectId
          ? resolveProjectSettings(readEnvironmentSettings(environmentId), projectId)
          : undefined;
        const cleanupGrant = cleanupAllowed ? readCleanupGrant() : null;
        const cue = cleanupGrant && cleanupConn ? settings.speechCorrectionWord : "";
        const { speechCustomWords, speechHints } = resolveSpeechVocabulary({
          personal: settings.speechCustomWords,
          project: projectSettings?.settings.speechProjectCustomWords ?? [],
          hints: [cue, projectName ?? ""],
        });
        return {
          language: settings.speechLanguage,
          keywords: [...speechCustomWords.map((w) => w.term), ...speechHints],
        };
      },
      postProcess: (transcript, { signal, draft }) => {
        if (!cleanupAllowed) return null;
        const cleanupGrant = readCleanupGrant();
        if (!cleanupGrant) return null;
        if (!cleanupConn) return null;
        const settings = getClientSettings();
        const projectSettings = projectId
          ? resolveProjectSettings(readEnvironmentSettings(environmentId), projectId)
          : undefined;
        const cue = settings.speechCorrectionWord;
        const { speechCustomWords } = resolveSpeechVocabulary({
          personal: settings.speechCustomWords,
          project: projectSettings?.settings.speechProjectCustomWords ?? [],
          hints: [cue, projectName ?? ""],
        });
        return runEnvironmentSpeech(
          postProcessEnvironmentTranscript(
            cleanupConn,
            transcript,
            cleanupContext(draft),
            {
              speechCustomWords,
              speechPostProcessingPrompt: settings.speechPostProcessingPrompt,
              ...(cue.trim() ? { speechCorrectionWord: cue } : {}),
            },
            () => readCleanupGrant() === cleanupGrant,
          ),
          { signal },
        ).then((result) => result.text);
      },
      onPostProcessingError: () => {
        toastManager.add({
          type: "error",
          title: gt`Couldn’t clean up transcript`,
          description: gt`Inserted the original transcript instead.`,
        });
      },
    };
  };

  const start = async (mode: BrowserVoiceMode = "transcribe") => {
    const current = latestRef.current;
    if (current.disabled || !session) return;
    if (mode === "audio" && !current.canRecordAudio) return;
    if (mode === "transcribe" && !current.dockyardAvailable) {
      const available = await dockyard.refresh();
      if (!available) {
        toastManager.add({
          type: "error",
          title: gt`Voice transcription unavailable`,
          description: gt`Sign in to Dockyard 7 to use voice transcription.`,
        });
        return;
      }
    }
    await session.start(buildTarget(mode));
  };

  const stop = async () => {
    if (owns) await session?.stop();
  };

  const cancel = () => {
    if (owns) session?.cancel();
  };

  const skipPostProcessing = () => {
    if (owns) session?.skipPostProcessing();
  };

  const busy = voiceInputBlocksSubmission(state);
  const preparing = state.phase === "preparing";
  const busyElsewhere = !owns && Boolean(session && voiceInputBlocksSubmission(snapshot.state));

  return {
    available: dockyard.available,
    canRecordAudio,
    state,
    rawAudio,
    preparing,
    destinationDisconnected: false,
    download: null as { downloaded: number; total: number } | null,
    level,
    preview: null as SpeechStreamText | null,
    status: null as EnvironmentSpeechStatus | null,
    transcriptionEnvironmentId: input.environmentId,
    draftHadText: owns && snapshot.draftHadText,
    recordingStartedAt: owns ? snapshot.recordingStartedAt : null,
    sendPending: owns && snapshot.sendPending,
    freezesEditor: busy && input.allowDraftEdits !== true,
    blocksSubmission: busy,
    busyElsewhere,
    setup: EMPTY_SETUP,
    start,
    stop,
    cancel,
    skipPostProcessing,
    prewarm: () => {},
    bindRecording: () => ({
      stop: async () => {
        if (session?.ownerKey === input.ownerKey) await session.stop();
      },
      cancel: () => {
        if (session?.ownerKey === input.ownerKey) session.cancel();
      },
    }),
    submitAfterDictation: (submit: (text: string) => void) => {
      if (!owns || !busy) {
        submit(latestRef.current.readDraft().text);
        return;
      }
      if (!session?.queueSubmission(input.ownerKey, submit)) {
        submit(latestRef.current.readDraft().text);
      }
    },
    queueSubmission: (submit: (text: string) => void) =>
      Boolean(owns && session?.queueSubmission(input.ownerKey, submit)),
  };
}
