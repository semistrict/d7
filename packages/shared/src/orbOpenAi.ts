import type {
  OpenAiLiveSession,
  OpenAiLiveSessionInput,
  RealtimeVoiceErrorReason,
} from "@t3tools/contracts/realtimeVoice";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export const ORB_SESSION_PATH = "/api/dockyard/orb/session";
export const ORB_SUMMARY_PATH = "/api/dockyard/orb/summary";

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
