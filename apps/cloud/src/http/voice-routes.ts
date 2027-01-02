import {
  DOCKYARD_VOICE_MAX_AUDIO_BYTES,
  DOCKYARD_VOICE_OPENAI_MODEL,
  DOCKYARD_VOICE_OPENAI_URL,
  DOCKYARD_VOICE_STATUS_PATH,
  DOCKYARD_VOICE_TRANSCRIBE_PATH,
  type DockyardVoiceErrorReason,
  buildOpenAiTranscriptionFormData,
  dockyardVoiceFailureReason,
  readOpenAiTranscriptionText,
} from "@t3tools/shared/dockyardVoice";

import type { AppEnv } from "../env.ts";
import { emitLog } from "../lib/observability.ts";
import type { CloudSession } from "../lib/session.ts";

const OPENAI_TRANSCRIBE_TIMEOUT_MS = 90_000;
const ALLOWED_SESSION_METHODS: ReadonlySet<CloudSession["sessionMethod"]> = new Set([
  "browser-session-cookie",
  "machine-proxy",
]);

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
  if (pathname !== DOCKYARD_VOICE_STATUS_PATH && pathname !== DOCKYARD_VOICE_TRANSCRIBE_PATH) {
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

  const who = { userId: session.userId, orgId: session.orgId, caller: session.sessionMethod };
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
