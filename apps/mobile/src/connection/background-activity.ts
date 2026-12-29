import { BackgroundActivity } from "@t3tools/client-runtime/rpc";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import { AppState } from "react-native";

import * as MobileStorage from "../persistence/mobile-storage";

export const appState: BackgroundActivity.AppStateSource = {
  current: () => AppState.currentState,
  onChange: (listener) => {
    const subscription = AppState.addEventListener("change", listener);
    return () => subscription.remove();
  },
};

const activity = BackgroundActivity.makeBackgroundActivity({
  clientKind: "mobile",
  clientId: MobileStorage.MobileStorage.pipe(
    Effect.flatMap((storage) => storage.loadOrCreateAgentAwarenessDeviceId),
    Effect.map((deviceId) => `mobile-${deviceId}`),
    Effect.orElseSucceed(() => "ephemeral-mobile-client"),
  ),
  appState,
});

export function recordThreadInteraction(
  ref: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId } | null | undefined,
): void {
  if (!ref) return;
  activity.recordInteraction(ref);
}

export const layerObserver = activity.layerObserver;
export const layerReporter = activity.layerReporter;
