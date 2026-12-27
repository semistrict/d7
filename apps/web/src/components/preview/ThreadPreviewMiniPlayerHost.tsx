import { lazy, Suspense } from "react";

import { preloadChunk, trackRequiredChunkLoad } from "~/lib/chunkReloadGuard";
import type { MiniPlayerProps } from "./ThreadPreviewMiniPlayer";

const loadThreadPreviewMiniPlayer = () =>
  import("./ThreadPreviewMiniPlayer").then((module) => ({
    default: module.ThreadPreviewMiniPlayer,
  }));

const LazyThreadPreviewMiniPlayer = lazy(() => trackRequiredChunkLoad(loadThreadPreviewMiniPlayer));

export function preloadThreadPreviewMiniPlayer(): void {
  preloadChunk(loadThreadPreviewMiniPlayer);
}

export function ThreadPreviewMiniPlayerHost(props: MiniPlayerProps) {
  return (
    <Suspense fallback={null}>
      <LazyThreadPreviewMiniPlayer {...props} />
    </Suspense>
  );
}
