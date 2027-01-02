import {
  DOCKYARD_VOICE_MAX_AUDIO_BYTES,
  DOCKYARD_VOICE_STATUS_PATH,
  DOCKYARD_VOICE_TRANSCRIBE_PATH,
  DockyardVoiceErrorResponse,
  DockyardVoiceStatusResponse,
  DockyardVoiceTranscribeResponse,
  type DockyardVoiceErrorReason,
  sanitizeDockyardVoiceKeywords,
} from "@t3tools/shared/dockyardVoice";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

import { translatableMessage } from "../../errors/translatable.ts";
import {
  throwIfVoiceTranscriptionAborted,
  VoiceTranscriptionError,
  type VoiceTranscriber,
} from "../transcription.ts";
import { readCapturedBrowserAudio } from "./capture.ts";

export type DockyardVoiceFetch = (path: string, init?: RequestInit) => Promise<Response>;

export interface DockyardTranscriptionHints {
  readonly language?: string | undefined;
  readonly keywords?: ReadonlyArray<string> | undefined;
}

const decodeStatus = Schema.decodeUnknownOption(Schema.fromJsonString(DockyardVoiceStatusResponse));
const decodeTranscript = Schema.decodeUnknownOption(
  Schema.fromJsonString(DockyardVoiceTranscribeResponse),
);
const decodeError = Schema.decodeUnknownOption(Schema.fromJsonString(DockyardVoiceErrorResponse));

function errorForDockyardVoiceReason(reason: DockyardVoiceErrorReason): VoiceTranscriptionError {
  switch (reason) {
    case "missing-key":
      return new VoiceTranscriptionError({
        code: "unavailable",
        ...translatableMessage(msg("Voice transcription is not configured on Dockyard 7.")),
      });
    case "rejected-key":
      return new VoiceTranscriptionError({
        code: "unavailable",
        ...translatableMessage(msg("Dockyard 7’s voice transcription key was rejected.")),
      });
    case "rate-limit":
      return new VoiceTranscriptionError({
        code: "transcription-failed",
        ...translatableMessage(
          msg("Too many voice transcription requests. Try again in a moment."),
        ),
      });
    case "too-large":
      return new VoiceTranscriptionError({
        code: "transcription-failed",
        ...translatableMessage(msg("This recording is too long to transcribe.")),
      });
    case "invalid-audio":
      return new VoiceTranscriptionError({
        code: "transcription-failed",
        ...translatableMessage(msg("This recording couldn’t be read. Try recording again.")),
      });
    case "unavailable":
      return new VoiceTranscriptionError({
        code: "transcription-failed",
        ...translatableMessage(msg("Voice transcription is temporarily unavailable. Try again.")),
      });
  }
}

export async function probeDockyardVoiceStatus(
  fetchDockyard: DockyardVoiceFetch,
  signal?: AbortSignal,
): Promise<boolean> {
  try {
    const response = await fetchDockyard(DOCKYARD_VOICE_STATUS_PATH, {
      method: "GET",
      ...(signal ? { signal } : {}),
    });
    if (!response.ok) return false;
    const text = await response.text();
    const parsed = Option.getOrNull(decodeStatus(text));
    return parsed?.available === true;
  } catch {
    return false;
  }
}

export async function transcribeAudioWithDockyard(input: {
  readonly fetchDockyard: DockyardVoiceFetch;
  readonly wav: Uint8Array<ArrayBuffer>;
  readonly language?: string | undefined;
  readonly keywords?: ReadonlyArray<string> | undefined;
  readonly signal: AbortSignal;
}): Promise<string> {
  throwIfVoiceTranscriptionAborted(input.signal);
  if (input.wav.byteLength === 0) {
    throw errorForDockyardVoiceReason("invalid-audio");
  }
  if (input.wav.byteLength > DOCKYARD_VOICE_MAX_AUDIO_BYTES) {
    throw errorForDockyardVoiceReason("too-large");
  }

  const form = new FormData();
  form.set("file", new Blob([input.wav], { type: "audio/wav" }), "dictation.wav");
  const language = input.language?.trim();
  if (language && language !== "auto") {
    form.set("language", language);
  }
  for (const keyword of sanitizeDockyardVoiceKeywords(input.keywords)) {
    form.append("keywords", keyword);
  }

  let response: Response;
  try {
    response = await input.fetchDockyard(DOCKYARD_VOICE_TRANSCRIBE_PATH, {
      method: "POST",
      body: form,
      signal: input.signal,
    });
  } catch (cause) {
    throwIfVoiceTranscriptionAborted(input.signal);
    throw new VoiceTranscriptionError({
      code: "transcription-failed",
      ...translatableMessage(msg("Could not reach Dockyard 7 for voice transcription.")),
      cause,
    });
  }

  throwIfVoiceTranscriptionAborted(input.signal);
  const body = await response.text().catch(() => "");
  throwIfVoiceTranscriptionAborted(input.signal);

  if (response.status === 401 || response.status === 403) {
    throw new VoiceTranscriptionError({
      code: "unavailable",
      ...translatableMessage(msg("Sign in to Dockyard 7 to use voice transcription.")),
    });
  }

  if (!response.ok) {
    const parsedError = Option.getOrNull(decodeError(body));
    if (parsedError) {
      throw errorForDockyardVoiceReason(parsedError.reason);
    }
    if (response.status === 413) throw errorForDockyardVoiceReason("too-large");
    if (response.status === 429) throw errorForDockyardVoiceReason("rate-limit");
    throw errorForDockyardVoiceReason("unavailable");
  }

  const parsed = Option.getOrNull(decodeTranscript(body));
  if (parsed === null) {
    throw errorForDockyardVoiceReason("unavailable");
  }
  return parsed.text.trim();
}

export function createDockyardVoiceTranscriber(input: {
  readonly fetchDockyard: DockyardVoiceFetch;
  readonly getHints?: (() => DockyardTranscriptionHints) | undefined;
  readonly transformTranscript?: ((text: string) => string) | undefined;
}): VoiceTranscriber {
  return {
    async prepare({ signal }) {
      throwIfVoiceTranscriptionAborted(signal);
      const hints = input.getHints?.() ?? {};
      const locale = hints.language && hints.language !== "auto" ? hints.language : "auto";
      return {
        locale,
        async transcribe(uri, { signal: transcribeSignal }) {
          throwIfVoiceTranscriptionAborted(transcribeSignal);
          const captured = readCapturedBrowserAudio(uri);
          if (!captured) {
            throw errorForDockyardVoiceReason("invalid-audio");
          }
          const currentHints = input.getHints?.() ?? hints;
          const raw = await transcribeAudioWithDockyard({
            fetchDockyard: input.fetchDockyard,
            wav: captured.wav,
            language: currentHints.language,
            keywords: currentHints.keywords,
            signal: transcribeSignal,
          });
          throwIfVoiceTranscriptionAborted(transcribeSignal);
          return input.transformTranscript ? input.transformTranscript(raw) : raw;
        },
      };
    },
  };
}
