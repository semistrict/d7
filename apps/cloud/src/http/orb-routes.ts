import {
  OpenAiLiveSessionInput,
  OrbSummaryInput,
  type RealtimeVoiceErrorReason,
} from "@t3tools/contracts/realtimeVoice";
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
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { AppEnv } from "../env.ts";
import { sha256Hex } from "../lib/crypto.ts";
import { emitLog } from "../lib/observability.ts";
import type { CloudSession } from "../lib/session.ts";

const OPENAI_TIMEOUT_MS = 25_000;

const decodeSessionInput = Schema.decodeUnknownOption(OpenAiLiveSessionInput);
const decodeSummaryInput = Schema.decodeUnknownOption(OrbSummaryInput);

const json = (data: unknown, status = 200) =>
  Response.json(data, { status, headers: { "Cache-Control": "no-store" } });

const failed = (reason: RealtimeVoiceErrorReason, status: number) =>
  json({ error: `The orb could not reach OpenAI (${reason}).`, reason }, status);

async function askOpenAi(key: string, { url, body }: OrbOpenAiRequest) {
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      redirect: "manual",
      signal: AbortSignal.timeout(OPENAI_TIMEOUT_MS),
    });
    return { status: response.status, text: await response.text() };
  } catch (error) {
    return { status: 0, text: String(error) };
  }
}

/**
 * Runs the orb of every linked machine on this Worker's OpenAI key. The key stays here: a machine
 * sends its page's WebRTC offer and gets OpenAI's answer, and the call then goes page to OpenAI.
 */
export async function handleOrbRoutes(
  request: Request,
  env: AppEnv,
  session: CloudSession,
): Promise<Response | null> {
  const { pathname } = new URL(request.url);
  if (pathname !== ORB_SESSION_PATH && pathname !== ORB_SUMMARY_PATH) return null;
  if (request.method !== "POST") return json({ error: "Method not allowed." }, 405);
  if (session.sessionMethod !== "machine-proxy") {
    return json({ error: "Only a linked machine can ask for this." }, 403);
  }
  const key = env.OPENAI_API_KEY?.trim();
  if (!key) return failed("missing-key", 503);

  const body: unknown = await request.json().catch(() => null);
  const who = { userId: session.userId, orgId: session.orgId };

  if (pathname === ORB_SUMMARY_PATH) {
    const input = Option.getOrNull(decodeSummaryInput(body));
    if (input === null) return json({ error: "Invalid summary request." }, 400);
    const answer = await askOpenAi(key, openAiOrbSummaryRequest(input.prompt));
    const text = answer.status === 200 ? readOpenAiOrbSummary(answer.text) : null;
    if (text === null) {
      emitLog("error", "dockyard.orb.summaryFailed", {
        ...who,
        status: answer.status,
        detail: answer.text.slice(0, 600),
      });
      return failed("unavailable", 502);
    }
    return json({ text });
  }

  const input = Option.getOrNull(decodeSessionInput(body));
  if (input === null) return json({ error: "Invalid orb session request." }, 400);
  // Keyed, because a forge's user ids are few enough to guess from a plain hash.
  const person = await sha256Hex(`${env.SESSION_SECRET}|orb|${session.userId}`);
  const answer = await askOpenAi(key, openAiLiveSessionRequest(input, person));
  const live =
    answer.status >= 200 && answer.status < 300 ? readOpenAiLiveSession(answer.text) : null;
  if (live === null) {
    const reason = openAiLiveFailureReason(answer.status, answer.text);
    emitLog("error", "dockyard.orb.sessionFailed", {
      ...who,
      status: answer.status,
      reason,
      detail: answer.text.slice(0, 600),
    });
    return failed(reason, 502);
  }
  emitLog("info", "dockyard.orb.session", {
    ...who,
    openAiSessionId: live.sessionId,
    model: input.model,
  });
  return json(live);
}
