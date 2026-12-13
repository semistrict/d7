import { useMemo } from "react";
import { View, type ViewProps } from "react-native";

export interface VideoPlayer {
  playing: boolean;
  muted: boolean;
  loop: boolean;
  currentTime: number;
  duration: number;
  play(): void;
  pause(): void;
  replace(source: unknown): void;
  addListener(event: string, cb: (...args: unknown[]) => void): { remove: () => void };
}

export interface VideoThumbnail {
  width: number;
  height: number;
}

export function useVideoPlayer(
  source: string | { uri?: string } | null,
  setup?: (player: VideoPlayer) => void,
): VideoPlayer & { _uri?: string } {
  const uri = typeof source === "string" ? source : source?.uri;
  return useMemo(() => {
    const player: VideoPlayer & { _uri?: string } = {
      _uri: uri,
      playing: false,
      muted: false,
      loop: false,
      currentTime: 0,
      duration: 0,
      play() {
        this.playing = true;
      },
      pause() {
        this.playing = false;
      },
      replace() {},
      addListener() {
        return { remove: () => {} };
      },
    };
    setup?.(player);
    return player;
  }, [setup, uri]);
}

export function VideoView({
  player,
  style,
}: ViewProps & {
  player?: VideoPlayer & { _uri?: string };
  nativeControls?: boolean;
  allowsPictureInPicture?: boolean;
  contentFit?: string;
}) {
  if (player?._uri) {
    return (
      <View style={[{ overflow: "hidden" }, style]}>
        <video
          src={player._uri}
          controls
          playsInline
          style={{ width: "100%", height: "100%", objectFit: "contain" }}
        />
      </View>
    );
  }
  return <View style={style} />;
}
