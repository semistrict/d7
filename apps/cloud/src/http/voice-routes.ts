import {
  DOCKYARD_VOICE_MAX_AUDIO_BYTES,
  DOCKYARD_VOICE_OPENAI_MODEL,
  DOCKYARD_VOICE_OPENAI_URL,
  DOCKYARD_VOICE_REALTIME_CLIENT_SECRETS_URL,
  DOCKYARD_VOICE_REALTIME_MODEL,
  DOCKYARD_VOICE_REALTIME_SAMPLE_RATE,
  DOCKYARD_VOICE_SESSION_PATH,
  DOCKYARD_VOICE_STATUS_PATH,
  DOCKYARD_VOICE_TRANSCRIBE_PATH,
  DockyardVoiceSessionRequest,
  type DockyardVoiceErrorReason,
  buildOpenAiRealtimeTranscriptionSessionBody,
  buildOpenAiTranscriptionFormData,
  dockyardVoiceFailureReason,
  readOpenAiRealtimeClientSecret,
  readOpenAiTranscriptionText,
} from "@t3tools/shared/dockyardVoice";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { AppEnv } from "../env.ts";
import { sha256Hex } from "../lib/crypto.ts";
import { emitLog } from "../lib/observability.ts";
import type { CloudSession } from "../lib/session.ts";

const OPENAI_TRANSCRIBE_TIMEOUT_MS = 90_000;
const OPENAI_SESSION_TIMEOUT_MS = 20_000;
const MAX_SESSION_REQUEST_BYTES = 16 * 1024;
const ALLOWED_SESSION_METHODS: ReadonlySet<CloudSession["sessionMethod"]> = new Set([
  "browser-session-cookie",
  "machine-proxy",
]);

const decodeSessionRequest = Schema.decodeUnknownOption(DockyardVoiceSessionRequest);

function extractSafeOpenAiErrorMeta(body: string): {
  readonly openAiErrorType?: string;
  readonly openAiErrorCode?: string;
} {
  try {
    const parsed: unknown = JSON.parse(body);
    if (!parsed || typeof parsed !== "object" || !("error" in parsed)) return {};
    const err = (parsed as { error?: unknown }).error;
    if (!err || typeof err !== "object") return {};
    const record = err as Record<string, unknown>;
    const openAiErrorType =
      typeof record.type === "string" && record.type.length <= 64 ? record.type : undefined;
    const openAiErrorCode =
      typeof record.code === "string" && record.code.length <= 64 ? record.code : undefined;
    return {
      ...(openAiErrorType ? { openAiErrorType } : {}),
      ...(openAiErrorCode ? { openAiErrorCode } : {}),
    };
  } catch {
    return {};
  }
}

const json = (data: unknown, status = 200) =>
  Response.json(data, { status, headers: { "Cache-Control": "no-store" } });

const failed = (reason: DockyardVoiceErrorReason, status: number) =>
  json({ error: `Voice transcription failed (${reason}).`, reason }, status);

function isSupportedAudioFilename(name: string): string {
  const lower = name.toLowerCase();
  if (lower.endsWith(".m4a")) return "dictation.m4a";
  if (lower.endsWith(".mp4")) return "dictation.mp4";
  if (lower.endsWith(".webm")) return "dictation.webm";
  if (lower.endsWith(".ogg")) return "dictation.ogg";
  if (lower.endsWith(".mp3")) return "dictation.mp3";
  return "dictation.wav";
}

/**
 * Runs voice transcription on this Worker's OpenAI key (the same key used by the orb)
 * for signed-in browser pages (web + mobile web) and linked machines via machine-proxy.
 */
export async function handleVoiceRoutes(
  request: Request,
  env: AppEnv,
  session: CloudSession,
): Promise<Response | null> {
  const { pathname } = new URL(request.url);
  if (
    pathname !== DOCKYARD_VOICE_STATUS_PATH &&
    pathname !== DOCKYARD_VOICE_TRANSCRIBE_PATH &&
    pathname !== DOCKYARD_VOICE_SESSION_PATH
  ) {
    return null;
  }

  if (!ALLOWED_SESSION_METHODS.has(session.sessionMethod)) {
    return json({ error: "Forbidden." }, 403);
  }

  const key = env.OPENAI_API_KEY?.trim();

  if (pathname === DOCKYARD_VOICE_STATUS_PATH) {
    if (request.method !== "GET") return json({ error: "Method not allowed." }, 405);
    return json({ available: Boolean(key) });
  }

  if (request.method !== "POST") return json({ error: "Method not allowed." }, 405);
  if (!key) return failed("missing-key", 503);

  const who = { userId: session.userId, orgId: session.orgId, caller: session.sessionMethod };

  if (pathname === DOCKYARD_VOICE_SESSION_PATH) {
    const contentLengthHeader = request.headers.get("Content-Length");
    if (contentLengthHeader !== null) {
      const declaredBytes = Number(contentLengthHeader);
      if (Number.isFinite(declaredBytes) && declaredBytes > MAX_SESSION_REQUEST_BYTES) {
        return failed("too-large", 413);
      }
    }

    const rawText = await request.text().catch(() => null);
    if (rawText === null) return json({ error: "Invalid voice session request." }, 400);
    if (new TextEncoder().encode(rawText).byteLength > MAX_SESSION_REQUEST_BYTES) {
      return failed("too-large", 413);
    }

    let rawBody: unknown = {};
    if (rawText.trim().length > 0) {
      try {
        rawBody = JSON.parse(rawText);
      } catch {
        return json({ error: "Invalid voice session request." }, 400);
      }
    }
    const decodedInput = Option.getOrNull(decodeSessionRequest(rawBody));
    if (decodedInput === null) {
      return json({ error: "Invalid voice session request." }, 400);
    }

    const safetyIdentifier = await sha256Hex(`${env.SESSION_SECRET}|voice|${session.userId}`);
    const body = buildOpenAiRealtimeTranscriptionSessionBody(decodedInput);

    let status = 0;
    let responseText = "";
    try {
      const response = await fetch(DOCKYARD_VOICE_REALTIME_CLIENT_SECRETS_URL, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${key}`,
          "Content-Type": "application/json",
          "OpenAI-Safety-Identifier": safetyIdentifier,
        },
        body: JSON.stringify(body),
        redirect: "manual",
        signal: AbortSignal.timeout(OPENAI_SESSION_TIMEOUT_MS),
      });
      status = response.status;
      responseText = await response.text();
    } catch (error) {
      emitLog("error", "dockyard.voice.sessionFailed", {
        ...who,
        status: 0,
        reason: "unavailable",
        errorName: error instanceof Error ? error.name : "Error",
      });
      return failed("unavailable", 502);
    }

    const minted =
      status >= 200 && status < 300 ? readOpenAiRealtimeClientSecret(responseText) : null;
    if (minted === null) {
      const reason = dockyardVoiceFailureReason(status);
      emitLog("error", "dockyard.voice.sessionFailed", {
        ...who,
        status,
        reason,
        ...extractSafeOpenAiErrorMeta(responseText),
      });
      return failed(reason, 502);
    }

    emitLog("info", "dockyard.voice.session", {
      ...who,
      model: DOCKYARD_VOICE_REALTIME_MODEL,
    });
    return json({
      clientSecret: minted.clientSecret,
      ...(minted.expiresAt !== undefined ? { expiresAt: minted.expiresAt } : {}),
      model: DOCKYARD_VOICE_REALTIME_MODEL,
      sampleRate: DOCKYARD_VOICE_REALTIME_SAMPLE_RATE,
    });
  }

  const contentLengthHeader = request.headers.get("Content-Length");
  if (contentLengthHeader !== null) {
    const declaredBytes = Number(contentLengthHeader);
    // Allow small multipart envelope overhead above the raw audio cap.
    if (
      Number.isFinite(declaredBytes) &&
      declaredBytes > DOCKYARD_VOICE_MAX_AUDIO_BYTES + 256 * 1024
    ) {
      return failed("too-large", 413);
    }
  }

  const contentType = (request.headers.get("Content-Type") ?? "").toLowerCase();
  let audioBlob: Blob | null = null;
  let filename = "dictation.wav";
  let language: string | undefined;
  const keywords: string[] = [];

  if (contentType.includes("multipart/form-data")) {
    const form = await request.formData().catch(() => null);
    if (!form) return failed("invalid-audio", 400);
    const fileEntry = form.get("file");
    if (!(fileEntry instanceof Blob)) return failed("invalid-audio", 400);
    audioBlob = fileEntry;
    if ("name" in fileEntry && typeof fileEntry.name === "string" && fileEntry.name) {
      filename = isSupportedAudioFilename(fileEntry.name);
    }
    const langEntry = form.get("language");
    if (typeof langEntry === "string" && langEntry.trim()) {
      language = langEntry.trim();
    }
    for (const kw of form.getAll("keywords")) {
      if (typeof kw === "string" && kw.trim()) keywords.push(kw.trim());
    }
  } else if (contentType.startsWith("audio/")) {
    const bytes = await request.arrayBuffer().catch(() => null);
    if (!bytes) return failed("invalid-audio", 400);
    audioBlob = new Blob([bytes], { type: contentType.split(";")[0] || "audio/wav" });
    language = request.headers.get("X-D7-Voice-Language")?.trim() || undefined;
  } else {
    return failed("invalid-audio", 400);
  }

  if (audioBlob.size <= 0) return failed("invalid-audio", 400);
  if (audioBlob.size > DOCKYARD_VOICE_MAX_AUDIO_BYTES) return failed("too-large", 413);

  const upstreamForm = buildOpenAiTranscriptionFormData({
    file: audioBlob,
    filename,
    language,
    keywords,
  });

  let status = 0;
  let responseText = "";
  try {
    const response = await fetch(DOCKYARD_VOICE_OPENAI_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}` },
      body: upstreamForm,
      redirect: "manual",
      signal: AbortSignal.timeout(OPENAI_TRANSCRIBE_TIMEOUT_MS),
    });
    status = response.status;
    responseText = await response.text();
  } catch (error) {
    emitLog("error", "dockyard.voice.transcribeFailed", {
      ...who,
      status: 0,
      reason: "unavailable",
      detail: String(error).slice(0, 600),
    });
    return failed("unavailable", 502);
  }

  const text = status >= 200 && status < 300 ? readOpenAiTranscriptionText(responseText) : null;
  if (text === null) {
    const reason = dockyardVoiceFailureReason(status);
    emitLog("error", "dockyard.voice.transcribeFailed", {
      ...who,
      status,
      reason,
      detail: responseText.replaceAll(key, "[redacted]").slice(0, 600),
    });
    return failed(reason, status === 413 ? 413 : 502);
  }

  emitLog("info", "dockyard.voice.transcribe", {
    ...who,
    model: DOCKYARD_VOICE_OPENAI_MODEL,
    audioBytes: audioBlob.size,
  });
  return json({ text: text.trim() });
}
