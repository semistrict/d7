import {
  DEFAULT_REALTIME_VOICE_SPEECH_EAGERNESS,
  type OpenAiLiveSessionInput,
  type RealtimeVoiceConversationMessage,
  RealtimeVoiceError,
  type RealtimeVoiceKeys,
  type RealtimeVoiceProvider,
  type RealtimeVoiceSessionRequest,
  type RealtimeVoiceSessionResult,
  clampRealtimeVoiceSpeechRate,
  isRealtimeVoiceError,
  normalizeRealtimeVoiceModel,
  normalizeRealtimeVoiceName,
  realtimeVoiceModelSupportsVideo,
  realtimeVoiceProviderForModel,
} from "@t3tools/contracts/realtimeVoice";
import type { SecretReference } from "@t3tools/contracts/secretReference";
import type { ServerSettingsError } from "@t3tools/contracts/settings";
import { isSecretReference } from "@t3tools/contracts/settingsSecretValue";
import { CloudSpeechApiKey } from "@t3tools/contracts/speech";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as OrbOpenAi from "./OrbOpenAi.ts";
import * as RealtimeVoiceConversationStore from "./RealtimeVoiceConversationStore.ts";
import {
  buildGeminiLiveSetupPayload,
  buildOpenAiLiveBackendInstructions,
  buildOpenAiLiveFrontendInstructions,
  realtimeVoiceToolsForMode,
} from "./RealtimeVoiceToolDefinitions.ts";

const GOOGLE_AUTH_TOKENS_URL = "https://generativelanguage.googleapis.com/v1beta/auth_tokens";
const GOOGLE_LIVE_CONSTRAINED_WS_BASE =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained";

const isApiKey = Schema.is(CloudSpeechApiKey);
const encodeUnknownJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const GoogleAuthTokenResponse = Schema.Struct({
  name: Schema.String,
});

function buildOpenAiLiveHistory(
  messages: ReadonlyArray<RealtimeVoiceConversationMessage>,
): OpenAiLiveSessionInput["history"] {
  const recentTurns = messages
    .flatMap(({ role, text }) =>
      role === "tool" || text.trim().length === 0
        ? []
        : [{ role, text: text.trim().slice(0, 800) }],
    )
    .slice(-16);
  // Never seed an unanswered trailing user turn as startup history.
  while (recentTurns.at(-1)?.role === "user") recentTurns.pop();
  return recentTurns;
}

export class RealtimeVoiceService extends Context.Service<
  RealtimeVoiceService,
  {
    readonly configuredKeys: Effect.Effect<RealtimeVoiceKeys, ServerSettingsError>;
    readonly setGoogleKey: (
      key: Redacted.Redacted<string> | SecretReference | null,
    ) => Effect.Effect<void, ServerSettingsError>;
    readonly createSession: (
      input: RealtimeVoiceSessionRequest,
    ) => Effect.Effect<RealtimeVoiceSessionResult, RealtimeVoiceError | ServerSettingsError>;
  }
>()("t3/realtimeVoice/RealtimeVoiceService") {}

const make = Effect.gen(function* () {
  const orbOpenAi = yield* OrbOpenAi.OrbOpenAi;
  const settings = yield* ServerSettings.ServerSettingsService;
  const resolver = yield* SecretResolver.SecretResolver;
  const http = yield* HttpClient.HttpClient;
  const conversationStore = yield* RealtimeVoiceConversationStore.RealtimeVoiceConversationStore;

  const configuredKeys = Effect.all({
    openai: orbOpenAi.configured,
    server: settings.getSettings,
  }).pipe(
    Effect.map(({ openai, server }) => ({
      openai,
      google: Boolean(server.realtimeVoiceCredentials.google),
    })),
  );

  const setGoogleKey = Effect.fn("RealtimeVoiceService.setGoogleKey")(function* (
    key: Redacted.Redacted<string> | SecretReference | null,
  ) {
    yield* settings.updateSettings({
      realtimeVoiceCredentials: {
        google: Redacted.isRedacted(key) ? Redacted.value(key) : (key ?? ""),
      },
    });
  });

  const resolveGoogleKey = Effect.fn("RealtimeVoiceService.resolveGoogleKey")(function* () {
    const current = yield* settings.getSettings;
    const source = current.realtimeVoiceCredentials.google;
    if (!source) {
      return yield* new RealtimeVoiceError({ provider: "google", reason: "missing-key" });
    }
    if (isSecretReference(source)) yield* resolver.invalidate([source]);
    const unreadable = () =>
      new RealtimeVoiceError({ provider: "google", reason: "unreadable-key" });
    const key = yield* requireSettingsSecret(resolver, source).pipe(Effect.mapError(unreadable));
    if (!isApiKey(key)) return yield* unreadable();
    return Redacted.make(key);
  });

  const createOpenAiSession = Effect.fn("RealtimeVoiceService.createOpenAiSession")(function* (
    input: RealtimeVoiceSessionRequest,
  ) {
    const rawSdp = input.sdp;
    if (!rawSdp || !rawSdp.trim()) {
      return yield* new RealtimeVoiceError({ provider: "openai", reason: "invalid-sdp" });
    }
    // pion/sdp requires CRLF line endings with a trailing CRLF; trimming strips it and causes EOF.
    const sdp = `${rawSdp.replace(/\r?\n/g, "\r\n").replace(/(?:\r\n)+$/, "")}\r\n`;
    const model = normalizeRealtimeVoiceModel("openai", input.model);
    const voice = normalizeRealtimeVoiceName("openai", input.voice);
    const speechRate = clampRealtimeVoiceSpeechRate(input.speechRate);
    const speechEagerness = input.speechEagerness ?? DEFAULT_REALTIME_VOICE_SPEECH_EAGERNESS;
    const miniOrbEnabled = input.miniOrbEnabled !== false;
    const supportsVideo = realtimeVoiceModelSupportsVideo(model);
    const sessionTools = realtimeVoiceToolsForMode(miniOrbEnabled);
    const [memoryContext, conversationSnapshot] = yield* Effect.all([
      conversationStore.buildPromptMemory(),
      conversationStore.getSnapshot().pipe(
        Effect.orElseSucceed(() => ({
          summary: "",
          compactedUpToSeq: 0,
          compactedAt: null,
          totalMessages: 0,
          messages: [],
        })),
      ),
    ]);
    yield* Effect.forkDetach(conversationStore.compactIfNeeded(false).pipe(Effect.ignore));

    const history = buildOpenAiLiveHistory(conversationSnapshot.messages);
    const frontendInstructions = buildOpenAiLiveFrontendInstructions({
      ...(input.uiContext ? { uiContext: input.uiContext } : {}),
      speechRate,
      ...(memoryContext ? { memoryContext } : {}),
      miniOrbEnabled,
      supportsVideo,
    });
    const backendInstructions = buildOpenAiLiveBackendInstructions({
      ...(input.uiContext ? { uiContext: input.uiContext } : {}),
      ...(memoryContext ? { memoryContext } : {}),
      miniOrbEnabled,
    });

    const session = yield* orbOpenAi.createSession({
      sdp,
      model,
      voice,
      speechEagerness,
      instructions: frontendInstructions,
      history,
      delegation: {
        instructions: backendInstructions,
        effort: miniOrbEnabled ? "low" : "medium",
        tools: sessionTools,
      },
    });
    yield* Effect.logInfo("liveVoice.session.created", {
      provider: "openai",
      sessionId: session.sessionId,
      model,
      voice,
      speechRate,
      speechEagerness,
      miniOrbEnabled,
      supportsVideo,
      initialHistoryCount: history.length,
      memoryChars: memoryContext.length,
      uiContextChars: input.uiContext?.length ?? 0,
      toolCount: sessionTools.length,
    });
    return {
      transport: "webrtc",
      provider: "openai",
      sessionId: session.sessionId,
      answerSdp: session.answerSdp,
      model,
      voice,
    } satisfies RealtimeVoiceSessionResult;
  });

  const createGoogleSession = Effect.fn("RealtimeVoiceService.createGoogleSession")(function* (
    input: RealtimeVoiceSessionRequest,
  ) {
    const model = normalizeRealtimeVoiceModel("google", input.model);
    const voice = normalizeRealtimeVoiceName("google", input.voice);
    const key = yield* resolveGoogleKey();
    const now = yield* DateTime.now;
    const expireTime = DateTime.formatIso(DateTime.add(now, { minutes: 30 }));
    const newSessionExpireTime = DateTime.formatIso(DateTime.add(now, { minutes: 2 }));

    const speechRate = clampRealtimeVoiceSpeechRate(input.speechRate);
    const miniOrbEnabled = input.miniOrbEnabled !== false;
    const sessionTools = realtimeVoiceToolsForMode(miniOrbEnabled);
    const memoryContext = yield* conversationStore.buildPromptMemory();
    yield* Effect.forkDetach(conversationStore.compactIfNeeded(false).pipe(Effect.ignore));
    const setupPayload = buildGeminiLiveSetupPayload({
      model,
      voice,
      speechRate,
      miniOrbEnabled,
      ...(input.thinkingLevel ? { thinkingLevel: input.thinkingLevel } : {}),
      ...(memoryContext ? { memoryContext } : {}),
      ...(input.uiContext ? { uiContext: input.uiContext } : {}),
      ...(input.resumptionHandle ? { resumptionHandle: input.resumptionHandle } : {}),
      ...(input.seedInitialHistory !== undefined
        ? { seedInitialHistory: input.seedInitialHistory }
        : {}),
    });

    const executeAuthTokenRequest = (payload: Record<string, unknown>) => {
      const request = HttpClientRequest.post(GOOGLE_AUTH_TOKENS_URL).pipe(
        HttpClientRequest.setHeader("x-goog-api-key", Redacted.value(key)),
        HttpClientRequest.bodyJsonUnsafe(payload),
      );
      return http.execute(request).pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.provideService(HttpClient.TracerPropagationEnabled, false),
        Effect.timeoutOrElse({
          duration: "25 seconds",
          orElse: () =>
            Effect.fail(new RealtimeVoiceError({ provider: "google", reason: "unavailable" })),
        }),
        Effect.mapError((error) =>
          isRealtimeVoiceError(error)
            ? error
            : new RealtimeVoiceError({ provider: "google", reason: "unavailable" }),
        ),
      );
    };

    let response = yield* executeAuthTokenRequest({
      uses: 1,
      expireTime,
      newSessionExpireTime,
      bidiGenerateContentSetup: setupPayload.setup,
    });

    if (response.status === 400) {
      const firstError = yield* response.text.pipe(Effect.orElseSucceed(() => ""));
      if (/API_KEY_INVALID|API key not valid/i.test(firstError)) {
        return yield* new RealtimeVoiceError({ provider: "google", reason: "rejected-key" });
      }
      yield* Effect.logWarning("liveVoice.google.authTokenConstraintFallback", {
        status: response.status,
        model,
        voice,
        body: firstError.slice(0, 500),
      });
      response = yield* executeAuthTokenRequest({
        uses: 1,
        expireTime,
        newSessionExpireTime,
      });
    }

    if (response.status < 200 || response.status >= 300) {
      const errorBody = yield* response.text.pipe(Effect.orElseSucceed(() => ""));
      yield* Effect.logWarning("liveVoice.google.authTokenFailed", {
        status: response.status,
        model,
        voice,
        body: errorBody.slice(0, 600),
      });
      if (response.status === 429) {
        return yield* new RealtimeVoiceError({ provider: "google", reason: "rate-limit" });
      }
      if ([400, 401, 403].includes(response.status)) {
        return yield* new RealtimeVoiceError({ provider: "google", reason: "rejected-key" });
      }
      if (response.status === 404) {
        return yield* new RealtimeVoiceError({ provider: "google", reason: "model-unavailable" });
      }
      return yield* new RealtimeVoiceError({ provider: "google", reason: "unavailable" });
    }

    const token = yield* HttpClientResponse.schemaBodyJson(GoogleAuthTokenResponse)(response).pipe(
      Effect.tapError((error) =>
        Effect.logWarning("liveVoice.google.responseFailed", {
          status: response.status,
          reason: error._tag,
        }),
      ),
      Effect.mapError(() => new RealtimeVoiceError({ provider: "google", reason: "unavailable" })),
    );
    if (!token.name.trim()) {
      return yield* new RealtimeVoiceError({ provider: "google", reason: "unavailable" });
    }

    yield* Effect.logInfo("liveVoice.session.created", {
      provider: "google",
      model,
      voice,
      speechRate,
      miniOrbEnabled,
      memoryChars: memoryContext.length,
      uiContextChars: input.uiContext?.length ?? 0,
      toolCount: sessionTools.length,
    });

    return {
      transport: "websocket",
      provider: "google",
      websocketUrl: `${GOOGLE_LIVE_CONSTRAINED_WS_BASE}?access_token=${encodeURIComponent(token.name)}`,
      setupPayloadJson: encodeUnknownJson(setupPayload),
      model,
      voice,
    } satisfies RealtimeVoiceSessionResult;
  });

  const createSession = Effect.fn("RealtimeVoiceService.createSession")(function* (
    input: RealtimeVoiceSessionRequest,
  ) {
    const provider: RealtimeVoiceProvider =
      input.provider ?? (input.model ? realtimeVoiceProviderForModel(input.model) : "openai");
    return provider === "google"
      ? yield* createGoogleSession(input)
      : yield* createOpenAiSession(input);
  });

  return RealtimeVoiceService.of({ configuredKeys, setGoogleKey, createSession });
});

export const layer = Layer.effect(RealtimeVoiceService, make);
