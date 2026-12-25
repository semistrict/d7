import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

import { ProjectId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";

export const REALTIME_VOICE_PROVIDERS = ["openai", "google"] as const;
export const RealtimeVoiceProvider = Schema.Literals(REALTIME_VOICE_PROVIDERS);
export type RealtimeVoiceProvider = typeof RealtimeVoiceProvider.Type;
export const DEFAULT_REALTIME_VOICE_PROVIDER: RealtimeVoiceProvider = "openai";

export const REALTIME_VOICE_PROVIDER_LABELS: Record<RealtimeVoiceProvider, string> = {
  openai: "OpenAI GPT-Live",
  google: "Google Gemini Live",
};

const OPENAI_REALTIME_VOICE_MODELS = ["gpt-live-1.2", "gpt-live-1.1"] as const;

const LEGACY_OPENAI_REALTIME_VOICE_MODELS = [
  "gpt-realtime",
  "gpt-realtime-2.1",
  "gpt-realtime-2.1-mini",
  "gpt-realtime-1.5",
] as const;

const GOOGLE_REALTIME_VOICE_MODELS = [
  "gemini-4-live",
  "gemini-4-live-translate",
  "gemini-3.8-live",
  "gemini-3.1-flash-live-preview",
  "gemini-2.5-flash-native-audio-preview-12-2025",
] as const;

const REALTIME_VOICE_MODELS = [
  ...OPENAI_REALTIME_VOICE_MODELS,
  ...GOOGLE_REALTIME_VOICE_MODELS,
] as const;

export const RealtimeVoiceModel = Schema.Literals(REALTIME_VOICE_MODELS);
export type RealtimeVoiceModel = typeof RealtimeVoiceModel.Type;
export const DEFAULT_REALTIME_VOICE_MODEL: RealtimeVoiceModel = "gpt-live-1.2";
const DEFAULT_GOOGLE_REALTIME_VOICE_MODEL: RealtimeVoiceModel = "gemini-4-live";

const LegacyOpenAiRealtimeVoiceModel = Schema.Literals(LEGACY_OPENAI_REALTIME_VOICE_MODELS).pipe(
  Schema.decodeTo(
    RealtimeVoiceModel,
    SchemaTransformation.transform({
      decode: (): RealtimeVoiceModel => DEFAULT_REALTIME_VOICE_MODEL,
      encode: (): (typeof LEGACY_OPENAI_REALTIME_VOICE_MODELS)[number] => "gpt-realtime",
    }),
  ),
);

export const RealtimeVoiceModelSetting = Schema.Union([
  RealtimeVoiceModel,
  LegacyOpenAiRealtimeVoiceModel,
]);

export function realtimeVoiceModelSupportsVideo(model: RealtimeVoiceModel): boolean {
  return model === "gpt-live-1.2";
}

export const REALTIME_VOICE_SPEECH_EAGERNESS_LEVELS = ["low", "medium", "high"] as const;
export const RealtimeVoiceSpeechEagerness = Schema.Literals(REALTIME_VOICE_SPEECH_EAGERNESS_LEVELS);
export type RealtimeVoiceSpeechEagerness = typeof RealtimeVoiceSpeechEagerness.Type;
export const DEFAULT_REALTIME_VOICE_SPEECH_EAGERNESS: RealtimeVoiceSpeechEagerness = "medium";

export const REALTIME_VOICE_SPEECH_EAGERNESS_LABELS: Record<RealtimeVoiceSpeechEagerness, string> =
  {
    low: "Low (patient)",
    medium: "Medium (balanced)",
    high: "High (snappy)",
  };

export const REALTIME_VOICE_THINKING_LEVELS = ["minimal", "low", "medium", "high"] as const;
export const RealtimeVoiceThinkingLevel = Schema.Literals(REALTIME_VOICE_THINKING_LEVELS);
export type RealtimeVoiceThinkingLevel = typeof RealtimeVoiceThinkingLevel.Type;
export const DEFAULT_REALTIME_VOICE_THINKING_LEVEL: RealtimeVoiceThinkingLevel = "minimal";

export const REALTIME_VOICE_THINKING_LEVEL_LABELS: Record<RealtimeVoiceThinkingLevel, string> = {
  minimal: "Minimal (fastest)",
  low: "Low (balanced)",
  medium: "Medium",
  high: "High (deep reasoning)",
};

const OPENAI_REALTIME_VOICE_NAMES = [
  "marin",
  "cedar",
  "alloy",
  "ash",
  "ballad",
  "beacon",
  "bossa",
  "cinder",
  "coral",
  "delta",
  "echo",
  "gleam",
  "meridian",
  "quartz",
  "ripple",
  "sage",
  "shida",
  "shimmer",
  "stone",
  "tempo",
  "verse",
  "vesper",
  "willow",
] as const;

const GOOGLE_REALTIME_VOICE_NAMES = [
  "Puck",
  "Charon",
  "Kore",
  "Fenrir",
  "Aoede",
  "Leda",
  "Orus",
  "Zephyr",
] as const;

const REALTIME_VOICE_NAMES = [
  ...OPENAI_REALTIME_VOICE_NAMES,
  ...GOOGLE_REALTIME_VOICE_NAMES,
] as const;

export const RealtimeVoiceName = Schema.Literals(REALTIME_VOICE_NAMES);
export type RealtimeVoiceName = typeof RealtimeVoiceName.Type;
export const DEFAULT_REALTIME_VOICE_NAME: RealtimeVoiceName = "marin";
const DEFAULT_GOOGLE_REALTIME_VOICE_NAME: RealtimeVoiceName = "Puck";

export const DEFAULT_REALTIME_VOICE_SPEECH_RATE = 1;
const MIN_REALTIME_VOICE_SPEECH_RATE = 0.7;
const MAX_REALTIME_VOICE_SPEECH_RATE = 1.5;
export const REALTIME_VOICE_SPEECH_RATE_PRESETS = [0.75, 0.85, 1, 1.15, 1.25, 1.4, 1.5] as const;

export function clampRealtimeVoiceSpeechRate(rate: number | undefined): number {
  if (typeof rate !== "number" || !Number.isFinite(rate)) {
    return DEFAULT_REALTIME_VOICE_SPEECH_RATE;
  }
  const clamped = Math.min(
    MAX_REALTIME_VOICE_SPEECH_RATE,
    Math.max(MIN_REALTIME_VOICE_SPEECH_RATE, rate),
  );
  return Math.round(clamped * 100) / 100;
}

export const REALTIME_VOICE_MODEL_LABELS: Record<RealtimeVoiceModel, string> = {
  "gpt-live-1.2": "GPT-Live 1.2",
  "gpt-live-1.1": "GPT-Live 1.1",
  "gemini-4-live": "Gemini 4 Live",
  "gemini-4-live-translate": "Gemini 4 Live Translate",
  "gemini-3.8-live": "Gemini 3.8 Live",
  "gemini-3.1-flash-live-preview": "Gemini 3.1 Flash Live",
  "gemini-2.5-flash-native-audio-preview-12-2025": "Gemini 2.5 Flash Native Audio",
};

export const REALTIME_VOICE_NAME_LABELS: Record<RealtimeVoiceName, string> = {
  marin: "Marin",
  cedar: "Cedar",
  alloy: "Alloy",
  ash: "Ash",
  ballad: "Ballad",
  beacon: "Beacon",
  bossa: "Bossa",
  cinder: "Cinder",
  coral: "Coral",
  delta: "Delta",
  echo: "Echo",
  gleam: "Gleam",
  meridian: "Meridian",
  quartz: "Quartz",
  ripple: "Ripple",
  sage: "Sage",
  shida: "Shida",
  shimmer: "Shimmer",
  stone: "Stone",
  tempo: "Tempo",
  verse: "Verse",
  vesper: "Vesper",
  willow: "Willow",
  Puck: "Puck",
  Charon: "Charon",
  Kore: "Kore",
  Fenrir: "Fenrir",
  Aoede: "Aoede",
  Leda: "Leda",
  Orus: "Orus",
  Zephyr: "Zephyr",
};

const googleModelSet = new Set<string>(GOOGLE_REALTIME_VOICE_MODELS);
const googleVoiceSet = new Set<string>(GOOGLE_REALTIME_VOICE_NAMES);

export function realtimeVoiceProviderForModel(model: RealtimeVoiceModel): RealtimeVoiceProvider {
  return googleModelSet.has(model) ? "google" : "openai";
}

export function realtimeVoiceModelsForProvider(
  provider: RealtimeVoiceProvider,
): ReadonlyArray<RealtimeVoiceModel> {
  return provider === "google" ? GOOGLE_REALTIME_VOICE_MODELS : OPENAI_REALTIME_VOICE_MODELS;
}

export function realtimeVoiceNamesForProvider(
  provider: RealtimeVoiceProvider,
): ReadonlyArray<RealtimeVoiceName> {
  return provider === "google" ? GOOGLE_REALTIME_VOICE_NAMES : OPENAI_REALTIME_VOICE_NAMES;
}

export function normalizeRealtimeVoiceModel(
  provider: RealtimeVoiceProvider,
  model?: RealtimeVoiceModel,
): RealtimeVoiceModel {
  if (model && realtimeVoiceProviderForModel(model) === provider) return model;
  return provider === "google" ? DEFAULT_GOOGLE_REALTIME_VOICE_MODEL : DEFAULT_REALTIME_VOICE_MODEL;
}

export function normalizeRealtimeVoiceName(
  provider: RealtimeVoiceProvider,
  voice?: RealtimeVoiceName,
): RealtimeVoiceName {
  if (voice) {
    const isGoogleVoice = googleVoiceSet.has(voice);
    if ((provider === "google" && isGoogleVoice) || (provider === "openai" && !isGoogleVoice)) {
      return voice;
    }
  }
  return provider === "google" ? DEFAULT_GOOGLE_REALTIME_VOICE_NAME : DEFAULT_REALTIME_VOICE_NAME;
}

export const RealtimeVoiceKeys = Schema.Struct({
  openai: Schema.Boolean,
  google: Schema.Boolean,
  googleManaged: Schema.optionalKey(Schema.Boolean),
});
export type RealtimeVoiceKeys = typeof RealtimeVoiceKeys.Type;

export const RealtimeVoiceSessionRequest = Schema.Struct({
  provider: Schema.optionalKey(RealtimeVoiceProvider),
  sdp: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200_000))),
  model: Schema.optionalKey(RealtimeVoiceModelSetting),
  voice: Schema.optionalKey(RealtimeVoiceName),
  speechRate: Schema.optionalKey(Schema.Number),
  speechEagerness: Schema.optionalKey(RealtimeVoiceSpeechEagerness),
  thinkingLevel: Schema.optionalKey(RealtimeVoiceThinkingLevel),
  uiContext: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(16_000))),
  miniOrbEnabled: Schema.optionalKey(Schema.Boolean),
  resumptionHandle: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2048))),
  seedInitialHistory: Schema.optionalKey(Schema.Boolean),
});
export type RealtimeVoiceSessionRequest = typeof RealtimeVoiceSessionRequest.Type;

const openAiLiveCallFields = {
  sdp: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200_000)),
  model: RealtimeVoiceModel.check(
    Schema.makeFilter((model) => realtimeVoiceProviderForModel(model) === "openai"),
  ),
  voice: RealtimeVoiceName,
  speechEagerness: RealtimeVoiceSpeechEagerness,
  history: Schema.Array(
    Schema.Struct({
      role: Schema.Literals(["user", "assistant"]),
      text: Schema.String.check(Schema.isMaxLength(2_000)),
    }),
  ).check(Schema.isMaxLength(32)),
};

/**
 * What the orb asks OpenAI GPT-Live for. A server linked to Dockyard 7 sends this there, and
 * Dockyard 7 adds the key, so it holds only what the orb may choose.
 */
export const OpenAiLiveSessionInput = Schema.Struct({
  ...openAiLiveCallFields,
  instructions: Schema.String.check(Schema.isMaxLength(100_000)),
  delegation: Schema.Struct({
    instructions: Schema.String.check(Schema.isMaxLength(100_000)),
    effort: Schema.Literals(["low", "medium"]),
    tools: Schema.Array(
      Schema.Struct({
        type: Schema.Literal("function"),
        name: Schema.String.check(Schema.isMaxLength(120)),
        description: Schema.String.check(Schema.isMaxLength(10_000)),
        parameters: Schema.Record(Schema.String, Schema.Unknown),
      }),
    ).check(Schema.isMaxLength(128)),
  }),
});
export type OpenAiLiveSessionInput = typeof OpenAiLiveSessionInput.Type;

/**
 * What a signed-in page asks Dockyard 7 for when no machine of the person's is connected.
 * Dockyard 7 writes the instructions and tools itself.
 */
export const OrbCallInput = Schema.Struct({
  ...openAiLiveCallFields,
  speechRate: Schema.Finite,
  uiContext: Schema.String.check(Schema.isMaxLength(16_000)),
});
export type OrbCallInput = typeof OrbCallInput.Type;

export const OpenAiLiveSession = Schema.Struct({
  sessionId: Schema.String,
  answerSdp: Schema.String,
});
export type OpenAiLiveSession = typeof OpenAiLiveSession.Type;

export const OrbSummaryInput = Schema.Struct({
  prompt: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200_000)),
});
export const OrbSummary = Schema.Struct({ text: Schema.String });

const sessionBriefingFields = {
  /** Threads that waited on the user when the call started. Absent when unknown. */
  threadsNeedingUser: Schema.optionalKey(Schema.Int),
};

export const RealtimeVoiceWebRtcSessionResult = Schema.Struct({
  ...sessionBriefingFields,
  transport: Schema.Literal("webrtc"),
  provider: Schema.Literal("openai"),
  sessionId: Schema.optionalKey(Schema.String),
  answerSdp: Schema.String,
  model: RealtimeVoiceModel,
  voice: RealtimeVoiceName,
});

export type RealtimeVoiceWebRtcSessionResult = typeof RealtimeVoiceWebRtcSessionResult.Type;

export const RealtimeVoiceWebSocketSessionResult = Schema.Struct({
  ...sessionBriefingFields,
  transport: Schema.Literal("websocket"),
  provider: Schema.Literal("google"),
  websocketUrl: Schema.String,
  setupPayloadJson: Schema.String,
  model: RealtimeVoiceModel,
  voice: RealtimeVoiceName,
});

export const RealtimeVoiceSessionResult = Schema.Union([
  RealtimeVoiceWebRtcSessionResult,
  RealtimeVoiceWebSocketSessionResult,
]);
export type RealtimeVoiceSessionResult = typeof RealtimeVoiceSessionResult.Type;

export const RealtimeVoiceToolRequest = Schema.Struct({
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
  argumentsJson: Schema.String.check(Schema.isMaxLength(120_000)),
  projectId: Schema.optionalKey(ProjectId),
  threadId: Schema.optionalKey(ThreadId),
  miniOrbEnabled: Schema.optionalKey(Schema.Boolean),
});
export type RealtimeVoiceToolRequest = typeof RealtimeVoiceToolRequest.Type;

export const RealtimeVoiceToolResult = Schema.Struct({
  ok: Schema.Boolean,
  outputJson: Schema.String,
});
export type RealtimeVoiceToolResult = typeof RealtimeVoiceToolResult.Type;

export const RealtimeVoiceLogEventRequest = Schema.Struct({
  level: Schema.Literals(["info", "warn", "error"]),
  event: TrimmedNonEmptyString,
  detail: Schema.optionalKey(Schema.String),
});
export type RealtimeVoiceLogEventRequest = typeof RealtimeVoiceLogEventRequest.Type;

export const RealtimeVoiceConversationRole = Schema.Literals(["user", "assistant", "tool"]);

export const RealtimeVoiceConversationMessage = Schema.Struct({
  seq: Schema.Int,
  id: Schema.String,
  role: RealtimeVoiceConversationRole,
  text: Schema.String,
  toolName: Schema.optionalKey(Schema.String),
  toolSummary: Schema.optionalKey(Schema.String),
  toolStatus: Schema.optionalKey(Schema.Literals(["done", "error"])),
  createdAt: Schema.Number,
  provider: Schema.optionalKey(RealtimeVoiceProvider),
});
export type RealtimeVoiceConversationMessage = typeof RealtimeVoiceConversationMessage.Type;

export const RealtimeVoiceConversationSnapshot = Schema.Struct({
  summary: Schema.String,
  compactedUpToSeq: Schema.Int,
  compactedAt: Schema.NullOr(Schema.String),
  totalMessages: Schema.Int,
  messages: Schema.Array(RealtimeVoiceConversationMessage),
});
export type RealtimeVoiceConversationSnapshot = typeof RealtimeVoiceConversationSnapshot.Type;

export const RealtimeVoiceConversationAppendEntry = Schema.Struct({
  id: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  role: RealtimeVoiceConversationRole,
  text: Schema.String.check(Schema.isMaxLength(20_000)),
  toolName: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(120))),
  toolSummary: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(400))),
  toolStatus: Schema.optionalKey(Schema.Literals(["done", "error"])),
  createdAt: Schema.Number,
  provider: Schema.optionalKey(RealtimeVoiceProvider),
});
export type RealtimeVoiceConversationAppendEntry = typeof RealtimeVoiceConversationAppendEntry.Type;

export const RealtimeVoiceConversationAppendRequest = Schema.Struct({
  entries: Schema.Array(RealtimeVoiceConversationAppendEntry).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(64),
  ),
});
export type RealtimeVoiceConversationAppendRequest =
  typeof RealtimeVoiceConversationAppendRequest.Type;

export const RealtimeVoiceErrorReason = Schema.Literals([
  "missing-key",
  "unreadable-key",
  "rejected-key",
  "rate-limit",
  "model-unavailable",
  "invalid-sdp",
  "unavailable",
  "tool-failed",
]);
export type RealtimeVoiceErrorReason = typeof RealtimeVoiceErrorReason.Type;

export class RealtimeVoiceError extends Schema.TaggedError<RealtimeVoiceError>()(
  "RealtimeVoiceError",
  {
    provider: Schema.optionalKey(RealtimeVoiceProvider),
    reason: RealtimeVoiceErrorReason,
  },
  { httpApiStatus: 422 },
) {
  override get message() {
    const providerName = this.provider === "google" ? "Google AI (Gemini)" : "OpenAI";
    switch (this.reason) {
      case "missing-key":
        return `Add your ${providerName} API key in Settings → Voice to start a Live Voice call.`;
      case "unreadable-key":
        return `Couldn’t read the ${providerName} API key. Unlock the vault on this environment or update the key in Settings → Voice.`;
      case "rejected-key":
        return `${providerName} rejected this API key for Live Voice. Check its permissions and billing in Settings → Voice.`;
      case "rate-limit":
        return `${providerName} Live Voice reached a usage limit. Check your account quota or try again shortly.`;
      case "model-unavailable":
        return `The selected Live Voice model isn’t available on your ${providerName} account. Choose another model in Settings → Voice.`;
      case "invalid-sdp":
        return "The browser WebRTC offer was rejected. Try starting the call again.";
      case "unavailable":
        return `${providerName} Live Voice couldn’t connect right now. Try again shortly.`;
      case "tool-failed":
        return "The workspace tool could not complete that request.";
    }
  }
}

export const isRealtimeVoiceError = Schema.is(RealtimeVoiceError);

/** Deterministic thread ID for the single persistent, hidden, immortal Mini-Orb thread. */
export const MINI_ORB_THREAD_ID = ThreadId.make("orb-mini-orb");

export function isMiniOrbThreadId(threadId: string | null | undefined): boolean {
  return threadId === MINI_ORB_THREAD_ID;
}

export const OrbSubagentRunStatus = Schema.Literals([
  "running",
  "completed",
  "failed",
  "cancelled",
]);
export type OrbSubagentRunStatus = typeof OrbSubagentRunStatus.Type;

export const OrbSubagentRunSnapshot = Schema.Struct({
  runId: Schema.String,
  label: Schema.String,
  instanceId: Schema.String,
  driver: Schema.String,
  providerName: Schema.String,
  model: Schema.String,
  status: OrbSubagentRunStatus,
  statusText: Schema.String,
  summary: Schema.optionalKey(Schema.String),
  error: Schema.optionalKey(Schema.String),
  startedAt: Schema.Number,
  finishedAt: Schema.optionalKey(Schema.Number),
});
export type OrbSubagentRunSnapshot = typeof OrbSubagentRunSnapshot.Type;

export const OrbSubagentStartRequest = Schema.Struct({
  clientId: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
  task: TrimmedNonEmptyString.check(Schema.isMaxLength(16_000)),
  label: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(160))),
  interrupt: Schema.optionalKey(Schema.Boolean),
  modelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
  projectId: Schema.optionalKey(Schema.NullOr(ProjectId)),
  threadId: Schema.optionalKey(Schema.NullOr(ThreadId)),
  workspaceCwd: Schema.optionalKey(Schema.NullOr(Schema.String.check(Schema.isMaxLength(2000)))),
  uiContext: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(16_000))),
});
export type OrbSubagentStartRequest = typeof OrbSubagentStartRequest.Type;

export const OrbSubagentStartResult = Schema.Struct({
  run: OrbSubagentRunSnapshot,
  queued: Schema.optionalKey(Schema.Boolean),
});
export type OrbSubagentStartResult = typeof OrbSubagentStartResult.Type;

export const OrbSubagentCancelRequest = Schema.Struct({
  runId: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(120))),
  reset: Schema.optionalKey(Schema.Boolean),
});
export type OrbSubagentCancelRequest = typeof OrbSubagentCancelRequest.Type;

export const OrbSubagentCancelResult = Schema.Struct({
  cancelledRunIds: Schema.Array(Schema.String),
  reset: Schema.optionalKey(Schema.Boolean),
});
export type OrbSubagentCancelResult = typeof OrbSubagentCancelResult.Type;

export const OrbSubagentStatusResult = Schema.Struct({
  state: Schema.Literals(["idle", "running"]),
  activeRun: Schema.NullOr(OrbSubagentRunSnapshot),
  lastRun: Schema.NullOr(OrbSubagentRunSnapshot),
  turnCount: Schema.Int,
  queuedCount: Schema.Int,
  providerName: Schema.NullOr(Schema.String),
  model: Schema.NullOr(Schema.String),
});
export type OrbSubagentStatusResult = typeof OrbSubagentStatusResult.Type;

export const OrbClientToolResponseRequest = Schema.Struct({
  clientId: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
  requestId: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
  ok: Schema.Boolean,
  outputJson: Schema.String.check(Schema.isMaxLength(500_000)),
  previewImageDataUrl: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(4_000_000))),
});
export type OrbClientToolResponseRequest = typeof OrbClientToolResponseRequest.Type;

export const OrbSubagentPollRequest = Schema.Struct({
  clientId: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
  afterSeq: Schema.optionalKey(Schema.Int),
  waitMs: Schema.optionalKey(Schema.Int),
});
export type OrbSubagentPollRequest = typeof OrbSubagentPollRequest.Type;

export const OrbSubagentEvent = Schema.Union([
  Schema.Struct({
    seq: Schema.Int,
    type: Schema.Literal("subagent.started"),
    run: OrbSubagentRunSnapshot,
  }),
  Schema.Struct({
    seq: Schema.Int,
    type: Schema.Literal("subagent.status"),
    runId: Schema.String,
    statusText: Schema.String,
  }),
  Schema.Struct({
    seq: Schema.Int,
    type: Schema.Literal("subagent.completed"),
    run: OrbSubagentRunSnapshot,
  }),
  Schema.Struct({
    seq: Schema.Int,
    type: Schema.Literal("client_tool.request"),
    requestId: Schema.String,
    runId: Schema.String,
    name: Schema.String,
    argumentsJson: Schema.String,
  }),
]);
export type OrbSubagentEvent = typeof OrbSubagentEvent.Type;

export const OrbSubagentPollResponse = Schema.Struct({
  latestSeq: Schema.Int,
  activeRuns: Schema.Array(OrbSubagentRunSnapshot),
  events: Schema.Array(OrbSubagentEvent),
});
export type OrbSubagentPollResponse = typeof OrbSubagentPollResponse.Type;
