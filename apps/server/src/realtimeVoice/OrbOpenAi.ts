import {
  OpenAiLiveSession,
  type OpenAiLiveSessionInput,
  OrbSummary,
  RealtimeVoiceError,
  RealtimeVoiceErrorReason,
} from "@t3tools/contracts/realtimeVoice";
import type { ServerSettingsError } from "@t3tools/contracts/settings";
import {
  ORB_SESSION_PATH,
  ORB_SUMMARY_PATH,
  openAiLiveFailureReason,
  openAiLiveSessionRequest,
  openAiOrbSummaryRequest,
  readOpenAiLiveSession,
  readOpenAiOrbSummary,
  type OrbOpenAiRequest,
} from "@t3tools/shared/orbOpenAi";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import { makeDockyardApi } from "../cloud/dockyardApi.ts";
import * as CloudSpeech from "../speech/CloudSpeech.ts";

const REQUEST_TIMEOUT = "25 seconds";

const decodeSession = Schema.decodeUnknownOption(Schema.fromJsonString(OpenAiLiveSession));
const decodeSummary = Schema.decodeUnknownOption(Schema.fromJsonString(OrbSummary));
const decodeRefusal = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ reason: RealtimeVoiceErrorReason })),
);

const failure = (reason: RealtimeVoiceErrorReason) =>
  new RealtimeVoiceError({ provider: "openai", reason });

const succeeded = ({ status }: { readonly status: number }) => status >= 200 && status < 300;

/**
 * The orb's use of OpenAI. A machine linked to Dockyard 7 runs on Dockyard 7's key, which stays
 * there. Any other machine, or one whose Dockyard 7 has no key, runs on the key saved here.
 */
export class OrbOpenAi extends Context.Service<
  OrbOpenAi,
  {
    readonly configured: Effect.Effect<boolean, ServerSettingsError>;
    readonly createSession: (
      input: OpenAiLiveSessionInput,
    ) => Effect.Effect<OpenAiLiveSession, RealtimeVoiceError | ServerSettingsError>;
    /** Null when there is no key, or OpenAI gave no summary. */
    readonly summarize: (prompt: string) => Effect.Effect<string | null>;
  }
>()("t3/realtimeVoice/OrbOpenAi") {}

const make = Effect.gen(function* () {
  const http = yield* HttpClient.HttpClient;
  const cloudSpeech = yield* CloudSpeech.CloudSpeech;
  const dockyard = yield* makeDockyardApi;

  const linked = dockyard.credentials.pipe(Effect.map((credentials) => credentials !== null));

  /** Null when this machine must use its own key. */
  const askDockyard = Effect.fn("OrbOpenAi.askDockyard")(function* (path: string, body: unknown) {
    if (!(yield* linked)) return null;
    const answer = yield* dockyard
      .request("POST", path, body)
      .pipe(Effect.mapError(() => failure("unavailable")));
    if (succeeded(answer)) return answer.text;
    const reason = Option.getOrNull(decodeRefusal(answer.text))?.reason ?? "unavailable";
    if (reason === "missing-key") return null;
    yield* Effect.logWarning("liveVoice.dockyard.refused", { path, status: answer.status, reason });
    // The person here cannot fix Dockyard 7's key, so do not send them to their settings.
    return yield* failure(reason === "rejected-key" ? "unavailable" : reason);
  });

  const askOpenAi = Effect.fn("OrbOpenAi.askOpenAi")(function* (
    key: Redacted.Redacted<string>,
    { url, body }: OrbOpenAiRequest,
  ) {
    return yield* http
      .execute(
        HttpClientRequest.post(url).pipe(
          HttpClientRequest.bearerToken(key),
          HttpClientRequest.bodyJsonUnsafe(body),
        ),
      )
      .pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.provideService(HttpClient.TracerPropagationEnabled, false),
        Effect.flatMap((response) =>
          response.text.pipe(Effect.map((text) => ({ status: response.status, text }))),
        ),
        Effect.timeout(REQUEST_TIMEOUT),
        Effect.mapError(() => failure("unavailable")),
      );
  });

  const savedKey = cloudSpeech.resolveKey("openai").pipe(
    Effect.catchTags({
      CloudSpeechError: ({ reason }) =>
        Effect.fail(
          failure(
            reason === "missing-key" ||
              reason === "unreadable-key" ||
              reason === "rejected-key" ||
              reason === "rate-limit"
              ? reason
              : "unavailable",
          ),
        ),
    }),
  );

  return OrbOpenAi.of({
    configured: Effect.gen(function* () {
      return (yield* linked) || (yield* cloudSpeech.configured()).openai;
    }),
    createSession: Effect.fn("OrbOpenAi.createSession")(function* (input) {
      const shared = yield* askDockyard(ORB_SESSION_PATH, input);
      if (shared !== null) {
        const session = Option.getOrNull(decodeSession(shared));
        return session ?? (yield* failure("unavailable"));
      }
      const answer = yield* askOpenAi(yield* savedKey, openAiLiveSessionRequest(input));
      const session = succeeded(answer) ? readOpenAiLiveSession(answer.text) : null;
      if (session !== null) return session;
      yield* Effect.logWarning("liveVoice.openai.liveSessionFailed", {
        status: answer.status,
        model: input.model,
        voice: input.voice,
        body: answer.text.slice(0, 600),
      });
      return yield* failure(openAiLiveFailureReason(answer.status, answer.text));
    }),
    summarize: Effect.fn("OrbOpenAi.summarize")(function* (prompt) {
      return yield* Effect.gen(function* () {
        const shared = yield* askDockyard(ORB_SUMMARY_PATH, { prompt });
        if (shared !== null) return Option.getOrNull(decodeSummary(shared))?.text ?? null;
        const answer = yield* askOpenAi(yield* savedKey, openAiOrbSummaryRequest(prompt));
        return succeeded(answer) ? readOpenAiOrbSummary(answer.text) : null;
      }).pipe(Effect.orElseSucceed(() => null));
    }),
  });
});

export const layer = Layer.effect(OrbOpenAi, make);
