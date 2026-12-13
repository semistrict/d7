import { useMemo } from "react";

export interface AudioStatus {
  playing: boolean;
  isBuffering: boolean;
  isLoaded: boolean;
  currentTime: number;
  duration: number;
  didJustFinish: boolean;
  playbackState?: string;
}

export interface RecordingStatus {
  isRecording: boolean;
  durationMillis: number;
  metering?: number;
}

export const RecordingPresets = {
  HIGH_QUALITY: {},
  LOW_QUALITY: {},
};

export const AudioModule = {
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
    addListener() {
      return { remove: () => {} };
    }
  },
};

export function createAudioPlayer(source?: string | { uri?: string }) {
  const uri = typeof source === "string" ? source : source?.uri;
  const audio = typeof Audio !== "undefined" && uri ? new Audio(uri) : null;
  const listeners = new Set<(status: AudioStatus) => void>();
  const status = (): AudioStatus => ({
    playing: Boolean(audio && !audio.paused),
    isBuffering: false,
    isLoaded: Boolean(audio),
    currentTime: audio?.currentTime ?? 0,
    duration: Number.isFinite(audio?.duration) ? (audio?.duration ?? 0) : 0,
    didJustFinish: Boolean(audio?.ended),
  });
  const notify = () => {
    const current = status();
    for (const cb of listeners) cb(current);
  };
  if (audio) {
    audio.addEventListener("ended", notify);
    audio.addEventListener("play", notify);
    audio.addEventListener("pause", notify);
    audio.addEventListener("timeupdate", notify);
  }
  return {
    get playing() {
      return Boolean(audio && !audio.paused);
    },
    get currentTime() {
      return audio?.currentTime ?? 0;
    },
    get duration() {
      return Number.isFinite(audio?.duration) ? (audio?.duration ?? 0) : 0;
    },
    play() {
      void audio?.play();
    },
    pause() {
      audio?.pause();
    },
    seekTo(seconds: number) {
      if (audio) audio.currentTime = seconds;
    },
    replace(nextSource?: string | { uri?: string }) {
      const nextUri = typeof nextSource === "string" ? nextSource : nextSource?.uri;
      if (audio && nextUri) audio.src = nextUri;
    },
    remove() {
      audio?.pause();
      listeners.clear();
    },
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

export function useAudioPlayerStatus(_player: unknown): AudioStatus {
  return useMemo(
    () => ({
      playing: false,
      isBuffering: false,
      isLoaded: false,
      currentTime: 0,
      duration: 0,
      didJustFinish: false,
    }),
    [],
  );
}

export async function getRecordingPermissionsAsync() {
  return { granted: false, status: "denied", canAskAgain: false };
}

export async function requestRecordingPermissionsAsync() {
  return { granted: false, status: "denied", canAskAgain: false };
}

export async function setAudioModeAsync(_mode: unknown): Promise<void> {}
export async function setIsAudioActiveAsync(_active: boolean): Promise<void> {}
