import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/** Availability probe for Dockyard 7's shared OpenAI voice transcription. */
export const DOCKYARD_VOICE_STATUS_PATH = "/api/dockyard/voice/status";
/** Uploads recorded audio for transcription on Dockyard 7's shared OpenAI key. */
export const DOCKYARD_VOICE_TRANSCRIBE_PATH = "/api/dockyard/voice/transcribe";

export const DOCKYARD_VOICE_OPENAI_URL = "https://api.openai.com/v1/audio/transcriptions";
export const DOCKYARD_VOICE_OPENAI_MODEL = "gpt-transcribe";

/** Stays safely under OpenAI's 25 MB upload limit after multipart framing. */
export const DOCKYARD_VOICE_MAX_AUDIO_BYTES = 24 * 1024 * 1024;
const DOCKYARD_VOICE_MAX_KEYWORDS = 64;
const DOCKYARD_VOICE_MAX_KEYWORD_LENGTH = 80;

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

export const DockyardVoiceErrorResponse = Schema.Struct({
  error: Schema.optionalKey(Schema.String),
  reason: DockyardVoiceErrorReason,
});
export type DockyardVoiceErrorResponse = typeof DockyardVoiceErrorResponse.Type;

const decodeTranscriptionBody = Schema.decodeUnknownOption(
  Schema.fromJsonString(DockyardVoiceTranscribeResponse),
);

export function readOpenAiTranscriptionText(body: string): string | null {
  const decoded = Option.getOrNull(decodeTranscriptionBody(body));
  return decoded === null ? null : decoded.text;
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
  const language = input.language?.trim();
  if (language && language !== "auto" && /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(language)) {
    form.set("languages[]", language);
  }
  for (const keyword of sanitizeDockyardVoiceKeywords(input.keywords)) {
    form.append("keywords[]", keyword);
  }
  form.set("file", input.file, input.filename ?? "dictation.wav");
  return form;
}
