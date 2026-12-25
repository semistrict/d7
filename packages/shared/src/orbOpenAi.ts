import {
  type OpenAiLiveSession,
  type OpenAiLiveSessionInput,
  type OrbCallInput,
  type RealtimeVoiceErrorReason,
  realtimeVoiceModelSupportsVideo,
} from "@t3tools/contracts/realtimeVoice";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  type OrbReach,
  buildOpenAiLiveBackendInstructions,
  buildOpenAiLiveFrontendInstructions,
  realtimeVoiceToolsForReach,
} from "./realtimeVoiceTools.ts";

/** A linked machine starts its page's call here. */
export const ORB_SESSION_PATH = "/api/dockyard/orb/session";
export const ORB_SUMMARY_PATH = "/api/dockyard/orb/summary";
/** A signed-in page starts its own call here when no machine is connected. */
export const ORB_CALL_PATH = "/api/dockyard/orb/call";

const DELEGATION_MODEL = "gpt-5.4-mini";
const SUMMARY_MODEL = "gpt-4.1-mini";

/**
 * What the orb's page sends. OpenAI otherwise lets it send anything, `session.update` included,
 * which would let a page replace the backend's instructions, model and tools.
 */
export const ORB_CLIENT_EVENTS = [
  "session.input_audio.mute",
  "session.input_audio.unmute",
  "session.commentary.append",
  "session.thinking.append",
  "session.instructions.append",
  "response.item.create",
  "response.create",
  "session.close",
] as const;

export interface OrbOpenAiRequest {
  readonly url: string;
  readonly body: Readonly<Record<string, unknown>>;
}

/** The recent turns a new call starts from. Never ends on a user turn, which would get answered. */
export function orbCallHistory(
  messages: ReadonlyArray<{ readonly role: "user" | "assistant" | "tool"; readonly text: string }>,
): OpenAiLiveSessionInput["history"] {
  const recentTurns = messages
    .flatMap(({ role, text }) =>
      role === "tool" || text.trim().length === 0
        ? []
        : [{ role, text: text.trim().slice(0, 800) }],
    )
    .slice(-16);
  while (recentTurns.at(-1)?.role === "user") recentTurns.pop();
  return recentTurns;
}

/** Adds the orb's instructions and tools to a call. */
export function openAiLiveSessionInput(
  call: Omit<OrbCallInput, "uiContext"> & {
    readonly uiContext?: string | undefined;
    readonly memoryContext?: string;
    readonly threadBriefing?: string | undefined;
  },
  reach: OrbReach,
): OpenAiLiveSessionInput {
  const { sdp, model, voice, speechEagerness, history, speechRate } = call;
  const context = {
    reach,
    ...(call.uiContext ? { uiContext: call.uiContext } : {}),
    ...(call.memoryContext ? { memoryContext: call.memoryContext } : {}),
    ...(call.threadBriefing ? { threadBriefing: call.threadBriefing } : {}),
  };
  return {
    // pion/sdp requires CRLF line endings with a trailing CRLF; trimming strips it and causes EOF.
    sdp: `${sdp.replace(/\r?\n/g, "\r\n").replace(/(?:\r\n)+$/, "")}\r\n`,
    model,
    voice,
    speechEagerness,
    history,
    instructions: buildOpenAiLiveFrontendInstructions({
      ...context,
      speechRate,
      supportsVideo: realtimeVoiceModelSupportsVideo(model),
    }),
    delegation: {
      instructions: buildOpenAiLiveBackendInstructions(context),
      effort: reach === "mini-orb" ? "low" : "medium",
      tools: realtimeVoiceToolsForReach(reach),
    },
  };
}

/** `safetyIdentifier` names the person to OpenAI, so that abuse is not held against the whole key. */
export function openAiLiveSessionRequest(
  input: OpenAiLiveSessionInput,
  safetyIdentifier?: string,
): OrbOpenAiRequest {
  return {
    url: "https://api.openai.com/v1/live/sessions",
    body: {
      session: {
        model: input.model,
        instructions: input.instructions,
        speech_eagerness: input.speechEagerness,
        audio: { output: { voice: input.voice } },
        client: { data_channel: { allowed_client_events: ORB_CLIENT_EVENTS } },
        ...(safetyIdentifier === undefined ? {} : { safety_identifier: safetyIdentifier }),
        ...(input.history.length === 0
          ? {}
          : {
              input: input.history.map(({ role, text }) =>
                role === "user"
                  ? { type: "message", role, content: [{ type: "input_text", text }] }
                  : {
                      type: "message",
                      role,
                      status: "completed",
                      content: [{ type: "output_text", text }],
                    },
              ),
            }),
        delegation: {
          type: "responses",
          acknowledgement_delay_ms: 400,
          responses: {
            model: DELEGATION_MODEL,
            instructions: input.delegation.instructions,
            max_output_tokens: 2048,
            reasoning: { effort: input.delegation.effort },
            text: { verbosity: "low" },
            tools: [{ type: "web_search" }, ...input.delegation.tools],
            tool_choice: "auto",
            parallel_tool_calls: true,
          },
        },
      },
      transport: { type: "webrtc", sdp: input.sdp },
    },
  };
}

export function openAiOrbSummaryRequest(prompt: string): OrbOpenAiRequest {
  return {
    url: "https://api.openai.com/v1/chat/completions",
    body: {
      model: SUMMARY_MODEL,
      temperature: 0.2,
      max_tokens: 700,
      messages: [{ role: "user", content: prompt }],
    },
  };
}

const decodeLiveSession = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      session: Schema.Struct({ id: Schema.String }),
      transport: Schema.Struct({ type: Schema.Literal("webrtc"), sdp: Schema.String }),
    }),
  ),
);

export function readOpenAiLiveSession(body: string): OpenAiLiveSession | null {
  const decoded = Option.getOrNull(decodeLiveSession(body));
  return decoded === null || decoded.transport.sdp.trim() === ""
    ? null
    : { sessionId: decoded.session.id, answerSdp: decoded.transport.sdp };
}

const decodeSummary = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      choices: Schema.Array(
        Schema.Struct({ message: Schema.Struct({ content: Schema.NullOr(Schema.String) }) }),
      ),
    }),
  ),
);

export function readOpenAiOrbSummary(body: string): string | null {
  const text = Option.getOrNull(decodeSummary(body))?.choices[0]?.message.content?.trim();
  return text ? text : null;
}

/** Why OpenAI refused to start a session. */
export function openAiLiveFailureReason(status: number, body: string): RealtimeVoiceErrorReason {
  if (status === 429) return "rate-limit";
  if (status === 401 || status === 402 || status === 403) return "rejected-key";
  if (status === 404) return "model-unavailable";
  if (status === 400) {
    return /model/i.test(body) && !/sdp|offer/i.test(body) ? "model-unavailable" : "invalid-sdp";
  }
  return "unavailable";
}
