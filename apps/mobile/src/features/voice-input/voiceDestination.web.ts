import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { CloudSpeechModelId, CloudSpeechProvider } from "@t3tools/contracts/speech";
import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import { VoiceTranscriptionError } from "@t3tools/client-runtime/voice-input";
import { translatableMessage } from "@t3tools/client-runtime/errors";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import type * as HttpClient from "effect/http/HttpClient";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { msg } from "gt-react-native";

import { connectionAtomRuntime } from "../../connection/runtime";
import { appAtomRegistry } from "../../state/atom-registry";
import type { VoiceGrant } from "./voiceGrantStorage";

/** Browser Web Audio captures 16 kHz mono WAV directly on mobile web. */
export const hasEnvironmentVoiceCapture = true;

export const voiceGrantAtom = Atom.make<VoiceGrant | null>(null).pipe(Atom.keepAlive);
export const voiceConnectionAtom = Atom.family((_id: EnvironmentId) =>
  Atom.make<PreparedConnection | null>(null),
);
export const cloudVoiceConnectionAtom = Atom.family((_id: EnvironmentId) =>
  Atom.make<PreparedConnection | null>(null),
);
export const voicePrewarmConnectionAtom = Atom.make<PreparedConnection | null>(null);
export const disconnectedVoiceDestinationAtom = Atom.make<string | null>(null);
export const voiceRouteAtom = Atom.make<null>(null);

export const voiceSpeechStatusAtom = Atom.family((_id: EnvironmentId) =>
  Atom.make(Effect.succeed(null)),
);
export const cloudVoiceKeysAtom = Atom.family((_id: EnvironmentId) =>
  Atom.make(Effect.succeed(null)),
);
export const cloudVoiceModelsAtom = Atom.family((_id: EnvironmentId | null) =>
  Atom.make(Effect.succeed(null)),
);
export const voiceSpeechModelsAtom = Atom.family((_id: EnvironmentId) =>
  Atom.make(Effect.succeed(null)),
);
export const voiceSpeechBenchmarksAtom = Atom.family((_id: EnvironmentId) =>
  Atom.make(Effect.succeed(null)),
);

export function chooseVoiceDestination(
  _environmentId: EnvironmentId | null,
  _provider?: CloudSpeechProvider,
  _model?: CloudSpeechModelId,
): void {}

export function pendingCloudVoiceChoice(
  _id: EnvironmentId,
  _provider: CloudSpeechProvider,
  _model?: CloudSpeechModelId,
) {
  return () => {};
}

export function prewarmVoiceDestination(_prepared: PreparedConnection, _canStart: () => boolean) {}

export function decodeRecording(_uri: string): Promise<Uint8Array> {
  return Promise.reject(
    new VoiceTranscriptionError({
      code: "unavailable",
      ...translatableMessage(msg("Direct audio capture is handled in the browser.")),
    }),
  );
}

export function runSpeech<A, E>(
  effect: Effect.Effect<A, E, HttpClient.HttpClient>,
  signal?: AbortSignal,
  canSend: () => boolean = () => true,
) {
  return Effect.runPromise(
    AtomRegistry.getResult(appAtomRegistry, connectionAtomRuntime).pipe(
      Effect.flatMap((context) =>
        effect.pipe(
          Effect.provideService(FetchHttpClient.Fetch, async (url, options) => {
            if (signal?.aborted || !canSend()) {
              throw new VoiceTranscriptionError({
                code: "cancelled",
                ...translatableMessage(msg("Your transcription choice changed.")),
              });
            }
            return globalThis.fetch(url, { ...options, credentials: "include" });
          }),
          Effect.provide(context),
        ),
      ),
    ),
    { signal },
  );
}
