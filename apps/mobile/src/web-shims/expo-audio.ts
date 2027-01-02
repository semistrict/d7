import { useCallback, useSyncExternalStore } from "react";
import { File as WebFile } from "./expo-file-system";

export interface AudioStatus {
  playing: boolean;
  isBuffering: boolean;
  isLoaded: boolean;
  currentTime: number;
  duration: number;
  didJustFinish: boolean;
  error?: string | undefined;
  playbackState?: string;
}

export interface RecordingStatus {
  isRecording: boolean;
  durationMillis: number;
  metering?: number;
  isFinished?: boolean;
  hasError?: boolean;
  error?: string | null;
  url?: string | null;
  mediaServicesDidReset?: boolean;
}

export const RecordingPresets = {
  HIGH_QUALITY: {
    extension: ".m4a",
    sampleRate: 44_100,
    numberOfChannels: 1,
    bitRate: 128_000,
    ios: {},
    android: {},
  },
  LOW_QUALITY: {
    extension: ".m4a",
    sampleRate: 16_000,
    numberOfChannels: 1,
    bitRate: 64_000,
    ios: {},
    android: {},
  },
};

export const AudioModule = {
  setAudioSessionOwner(_owner: boolean) {},
  AudioRecorder: class AudioRecorder {
    uri: string | null = null;
    isRecording = false;
    async prepareToRecordAsync() {}
    record() {
      this.isRecording = true;
    }
    async stop() {
      this.isRecording = false;
    }
    getStatus(): RecordingStatus {
      return { isRecording: this.isRecording, durationMillis: 0 };
    }
    getAvailableInputs() {
      return [];
    }
    setInput(_uid: string) {}
    release() {}
    addListener() {
      return { remove: () => {} };
    }
  },
};

function guessAudioMime(uri: string): string {
  const lower = uri.toLowerCase();
  if (lower.endsWith(".wav")) return "audio/wav";
  if (lower.endsWith(".m4a") || lower.endsWith(".mp4")) return "audio/mp4";
  if (lower.endsWith(".mp3")) return "audio/mpeg";
  if (lower.endsWith(".ogg")) return "audio/ogg";
  if (lower.endsWith(".webm") || lower.endsWith(".weba")) return "audio/webm";
  return "audio/wav";
}

export interface WebAudioPlayer {
  readonly playing: boolean;
  readonly currentTime: number;
  readonly duration: number;
  getStatus(): AudioStatus;
  play(): void;
  pause(deactivateSession?: boolean): void;
  seekTo(seconds: number): Promise<void>;
  replace(nextSource?: string | { uri?: string } | null): void;
  remove(): void;
  release(): void;
  addListener(event: string, cb: (s: AudioStatus) => void): { remove(): void };
}

export function createAudioPlayer(
  source?: string | { uri?: string } | null,
  _options?: { readonly updateInterval?: number },
): WebAudioPlayer {
  const audio = typeof Audio !== "undefined" ? new Audio() : null;
  const listeners = new Set<(status: AudioStatus) => void>();
  let objectUrl: string | null = null;
  let loadError: string | undefined;
  let loaded = false;
  let sourceGeneration = 0;

  let currentStatus: AudioStatus = {
    playing: false,
    isBuffering: false,
    isLoaded: false,
    currentTime: 0,
    duration: 0,
    didJustFinish: false,
  };

  const computeStatus = (): AudioStatus => ({
    playing: Boolean(audio && !audio.paused && !audio.ended),
    isBuffering: Boolean(audio && audio.readyState < 3 && !audio.paused),
    isLoaded: Boolean(audio && loaded && !loadError),
    currentTime: audio?.currentTime ?? 0,
    duration: Number.isFinite(audio?.duration) ? (audio?.duration ?? 0) : 0,
    didJustFinish: Boolean(audio?.ended),
    ...(loadError ? { error: loadError } : {}),
  });

  const status = (): AudioStatus => currentStatus;

  const notify = () => {
    currentStatus = computeStatus();
    for (const cb of listeners) cb(currentStatus);
  };

  const revokeObjectUrl = () => {
    if (objectUrl) {
      URL.revokeObjectURL(objectUrl);
      objectUrl = null;
    }
  };

  const loadSource = (nextSource?: string | { uri?: string } | null) => {
    const uri = typeof nextSource === "string" ? nextSource : nextSource?.uri;
    const gen = ++sourceGeneration;
    loadError = undefined;
    loaded = false;
    revokeObjectUrl();
    if (!audio || !uri) {
      if (audio) audio.removeAttribute("src");
      notify();
      return;
    }
    if (uri.startsWith("memory://")) {
      void new WebFile(uri)
        .bytes()
        .then((bytes) => {
          if (gen !== sourceGeneration) return;
          if (bytes.byteLength === 0) {
            loadError = "Audio file is empty.";
            notify();
            return;
          }
          const copy = new Uint8Array(bytes.byteLength);
          copy.set(bytes);
          objectUrl = URL.createObjectURL(new Blob([copy], { type: guessAudioMime(uri) }));
          audio.src = objectUrl;
          audio.load();
        })
        .catch(() => {
          if (gen !== sourceGeneration) return;
          loadError = "Could not load audio.";
          notify();
        });
      return;
    }
    audio.src = uri;
    audio.load();
  };

  if (audio) {
    const onLoaded = () => {
      loaded = true;
      loadError = undefined;
      notify();
    };
    const onError = () => {
      loaded = false;
      loadError = "This audio could not be played.";
      notify();
    };
    audio.addEventListener("loadedmetadata", onLoaded);
    audio.addEventListener("canplay", onLoaded);
    audio.addEventListener("ended", notify);
    audio.addEventListener("play", notify);
    audio.addEventListener("pause", notify);
    audio.addEventListener("timeupdate", notify);
    audio.addEventListener("error", onError);
    loadSource(source);
  }

  const cleanup = () => {
    sourceGeneration += 1;
    audio?.pause();
    if (audio) audio.removeAttribute("src");
    revokeObjectUrl();
    listeners.clear();
  };

  return {
    get playing() {
      return Boolean(audio && !audio.paused && !audio.ended);
    },
    get currentTime() {
      return audio?.currentTime ?? 0;
    },
    get duration() {
      return Number.isFinite(audio?.duration) ? (audio?.duration ?? 0) : 0;
    },
    getStatus: status,
    play() {
      void audio?.play().catch(() => {
        loadError = "Could not start playback.";
        notify();
      });
    },
    pause() {
      audio?.pause();
    },
    async seekTo(seconds: number) {
      if (!audio) return;
      audio.currentTime = Math.max(0, seconds);
      notify();
    },
    replace(nextSource?: string | { uri?: string } | null) {
      loadSource(nextSource);
    },
    remove: cleanup,
    release: cleanup,
    addListener(_event: string, cb: (s: AudioStatus) => void) {
      listeners.add(cb);
      return {
        remove: () => {
          listeners.delete(cb);
        },
      };
    },
  };
}

const EMPTY_AUDIO_STATUS: AudioStatus = {
  playing: false,
  isBuffering: false,
  isLoaded: false,
  currentTime: 0,
  duration: 0,
  didJustFinish: false,
};

export function useAudioPlayerStatus(player: WebAudioPlayer | null | undefined): AudioStatus {
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!player) return () => {};
      const sub = player.addListener("playbackStatusUpdate", onStoreChange);
      return () => sub.remove();
    },
    [player],
  );
  const getSnapshot = useCallback(
    () => (player?.getStatus ? player.getStatus() : EMPTY_AUDIO_STATUS),
    [player],
  );
  return useSyncExternalStore(subscribe, getSnapshot, () => EMPTY_AUDIO_STATUS);
}

export async function getRecordingPermissionsAsync(): Promise<{
  granted: boolean;
  status: "granted" | "undetermined" | "denied";
  canAskAgain: boolean;
}> {
  if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
    return { granted: false, status: "denied", canAskAgain: false };
  }
  try {
    const query = await navigator.permissions?.query?.({
      name: "microphone" as PermissionName,
    });
    if (query?.state === "granted") {
      return { granted: true, status: "granted", canAskAgain: true };
    }
    if (query?.state === "denied") {
      return { granted: false, status: "denied", canAskAgain: false };
    }
  } catch {
    // Safari does not always implement permissions.query("microphone"); treat as askable.
  }
  return { granted: false, status: "undetermined", canAskAgain: true };
}

export async function requestRecordingPermissionsAsync(): Promise<{
  granted: boolean;
  status: "granted" | "denied";
  canAskAgain: boolean;
}> {
  if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
    return { granted: false, status: "denied", canAskAgain: false };
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    stream.getTracks().forEach((track) => track.stop());
    return { granted: true, status: "granted", canAskAgain: true };
  } catch {
    return { granted: false, status: "denied", canAskAgain: false };
  }
}

export async function setAudioModeAsync(_mode: unknown): Promise<void> {}
export async function setIsAudioActiveAsync(_active: boolean): Promise<void> {}
