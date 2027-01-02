import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/** Availability probe for Dockyard 7's shared OpenAI voice transcription. */
export const DOCKYARD_VOICE_STATUS_PATH = "/api/dockyard/voice/status";
/** Uploads recorded audio for batch transcription on Dockyard 7's shared OpenAI key. */
export const DOCKYARD_VOICE_TRANSCRIBE_PATH = "/api/dockyard/voice/transcribe";
/** Mints an ephemeral OpenAI Realtime transcription client secret for live word-by-word dictation. */
export const DOCKYARD_VOICE_SESSION_PATH = "/api/dockyard/voice/session";

export const DOCKYARD_VOICE_OPENAI_URL = "https://api.openai.com/v1/audio/transcriptions";
export const DOCKYARD_VOICE_OPENAI_MODEL = "gpt-transcribe";

export const DOCKYARD_VOICE_REALTIME_CLIENT_SECRETS_URL =
  "https://api.openai.com/v1/realtime/client_secrets";
export const DOCKYARD_VOICE_REALTIME_WS_URL =
  "wss://api.openai.com/v1/realtime?intent=transcription";
export const DOCKYARD_VOICE_REALTIME_MODEL = "gpt-live-transcribe";
export const DOCKYARD_VOICE_REALTIME_SAMPLE_RATE = 24_000;
const DOCKYARD_VOICE_REALTIME_SECRET_TTL_SECONDS = 120;

/** Stays safely under OpenAI's 25 MB upload limit after multipart framing. */
export const DOCKYARD_VOICE_MAX_AUDIO_BYTES = 24 * 1024 * 1024;
const DOCKYARD_VOICE_MAX_KEYWORDS = 64;
const DOCKYARD_VOICE_MAX_KEYWORD_LENGTH = 80;
const LANGUAGE_TAG_PATTERN = /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;

export const DockyardVoiceErrorReason = Schema.Literals([
  "missing-key",
  "rejected-key",
  "rate-limit",
  "too-large",
  "invalid-audio",
  "unavailable",
]);
export type DockyardVoiceErrorReason = typeof DockyardVoiceErrorReason.Type;

export const DockyardVoiceStatusResponse = Schema.Struct({
  available: Schema.Boolean,
});
export type DockyardVoiceStatusResponse = typeof DockyardVoiceStatusResponse.Type;

export const DockyardVoiceTranscribeResponse = Schema.Struct({
  text: Schema.String,
});
export type DockyardVoiceTranscribeResponse = typeof DockyardVoiceTranscribeResponse.Type;

export const DockyardVoiceSessionRequest = Schema.Struct({
  language: Schema.optionalKey(Schema.String),
  keywords: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type DockyardVoiceSessionRequest = typeof DockyardVoiceSessionRequest.Type;

export const DockyardVoiceSessionResponse = Schema.Struct({
  clientSecret: Schema.String,
  expiresAt: Schema.optionalKey(Schema.Number),
  model: Schema.String,
  sampleRate: Schema.Number,
});
export type DockyardVoiceSessionResponse = typeof DockyardVoiceSessionResponse.Type;

export const DockyardVoiceErrorResponse = Schema.Struct({
  error: Schema.optionalKey(Schema.String),
  reason: DockyardVoiceErrorReason,
});
export type DockyardVoiceErrorResponse = typeof DockyardVoiceErrorResponse.Type;

const decodeTranscriptionBody = Schema.decodeUnknownOption(
  Schema.fromJsonString(DockyardVoiceTranscribeResponse),
);

const OpenAiRealtimeClientSecretResponse = Schema.Struct({
  value: Schema.optionalKey(Schema.String),
  expires_at: Schema.optionalKey(Schema.Number),
  client_secret: Schema.optionalKey(
    Schema.Struct({
      value: Schema.String,
      expires_at: Schema.optionalKey(Schema.Number),
    }),
  ),
});

const decodeRealtimeClientSecretBody = Schema.decodeUnknownOption(
  Schema.fromJsonString(OpenAiRealtimeClientSecretResponse),
);

export function readOpenAiTranscriptionText(body: string): string | null {
  const decoded = Option.getOrNull(decodeTranscriptionBody(body));
  return decoded === null ? null : decoded.text;
}

export function readOpenAiRealtimeClientSecret(
  body: string,
): { readonly clientSecret: string; readonly expiresAt?: number } | null {
  const decoded = Option.getOrNull(decodeRealtimeClientSecretBody(body));
  if (decoded === null) return null;
  const value = decoded.value ?? decoded.client_secret?.value;
  if (!value) return null;
  const expiresAt = decoded.expires_at ?? decoded.client_secret?.expires_at;
  return expiresAt === undefined ? { clientSecret: value } : { clientSecret: value, expiresAt };
}

export function sanitizeDockyardVoiceLanguage(language: string | undefined): string | undefined {
  const trimmed = language?.trim();
  if (!trimmed || trimmed === "auto" || !LANGUAGE_TAG_PATTERN.test(trimmed)) return undefined;
  return trimmed;
}

export function dockyardVoiceFailureReason(status: number): DockyardVoiceErrorReason {
  if (status === 429) return "rate-limit";
  if (status === 401 || status === 402 || status === 403) return "rejected-key";
  if (status === 413) return "too-large";
  if (status === 400 || status === 415) return "invalid-audio";
  return "unavailable";
}

export function sanitizeDockyardVoiceKeywords(
  keywords: ReadonlyArray<string> | undefined,
): ReadonlyArray<string> {
  if (!keywords || keywords.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of keywords) {
    const trimmed = raw.trim();
    if (
      !trimmed ||
      trimmed.length > DOCKYARD_VOICE_MAX_KEYWORD_LENGTH ||
      /[<>\r\n]/.test(trimmed) ||
      seen.has(trimmed)
    ) {
      continue;
    }
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= DOCKYARD_VOICE_MAX_KEYWORDS) break;
  }
  return out;
}

export function buildOpenAiTranscriptionFormData(input: {
  readonly file: Blob;
  readonly filename?: string;
  readonly language?: string | undefined;
  readonly keywords?: ReadonlyArray<string> | undefined;
}): FormData {
  const form = new FormData();
  form.set("model", DOCKYARD_VOICE_OPENAI_MODEL);
  const language = sanitizeDockyardVoiceLanguage(input.language);
  if (language) {
    form.set("languages[]", language);
  }
  for (const keyword of sanitizeDockyardVoiceKeywords(input.keywords)) {
    form.append("keywords[]", keyword);
  }
  form.set("file", input.file, input.filename ?? "dictation.wav");
  return form;
}

/** Pre-configures a transcription-only OpenAI Realtime client secret so callers cannot escalate to a chat session. */
export function buildOpenAiRealtimeTranscriptionSessionBody(input?: {
  readonly language?: string | undefined;
  readonly keywords?: ReadonlyArray<string> | undefined;
}): Record<string, unknown> {
  const language = sanitizeDockyardVoiceLanguage(input?.language);
  const keywords = sanitizeDockyardVoiceKeywords(input?.keywords);
  return {
    expires_after: {
      anchor: "created_at",
      seconds: DOCKYARD_VOICE_REALTIME_SECRET_TTL_SECONDS,
    },
    session: {
      type: "transcription",
      audio: {
        input: {
          format: {
            type: "audio/pcm",
            rate: DOCKYARD_VOICE_REALTIME_SAMPLE_RATE,
          },
          transcription: {
            model: DOCKYARD_VOICE_REALTIME_MODEL,
            ...(language ? { languages: [{ code: language }] } : {}),
            ...(keywords.length > 0 ? { keywords } : {}),
          },
          turn_detection: null,
        },
      },
    },
  };
}
