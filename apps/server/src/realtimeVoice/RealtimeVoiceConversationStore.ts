import {
  type RealtimeVoiceConversationAppendEntry,
  RealtimeVoiceConversationMessage,
  type RealtimeVoiceConversationSnapshot,
  type RealtimeVoiceProvider,
} from "@t3tools/contracts/realtimeVoice";
import { isSecretReference } from "@t3tools/contracts/settingsSecretValue";
import { CloudSpeechApiKey } from "@t3tools/contracts/speech";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ServerConfig from "../config.ts";
import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CloudSpeech from "../speech/CloudSpeech.ts";

const CONVERSATION_FILE_NAME = "orb-conversation.json";
const COMPACT_MIN_TURNS = 20;
const COMPACT_MIN_CHARS = 6_000;
const KEEP_RECENT_TURNS = 8;
const PROMPT_SUMMARY_MAX_CHARS = 2_600;
const PROMPT_RECENT_MAX_TURNS = 18;
const PROMPT_RECENT_MAX_CHARS = 5_200;
const SNAPSHOT_DEFAULT_LIMIT = 80;
const SUMMARY_REQUEST_TIMEOUT = "25 seconds";

const GOOGLE_COMPACT_MODEL = "gemini-2.5-flash";
const OPENAI_COMPACT_MODEL = "gpt-4.1-mini";
const OPENAI_CHAT_COMPLETIONS_URL = "https://api.openai.com/v1/chat/completions";

const isApiKey = Schema.is(CloudSpeechApiKey);

const PersistedConversationState = Schema.Struct({
  version: Schema.Literal(1),
  summary: Schema.String,
  compactedUpToSeq: Schema.Int,
  compactedAt: Schema.NullOr(Schema.String),
  nextSeq: Schema.Int,
  messages: Schema.Array(RealtimeVoiceConversationMessage),
});
type PersistedConversationState = typeof PersistedConversationState.Type;

const decodeStateJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(PersistedConversationState),
);
const encodeStateJson = Schema.encodeSync(Schema.fromJsonString(PersistedConversationState));

const GoogleGenerateContentResponse = Schema.Struct({
  candidates: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        content: Schema.optionalKey(
          Schema.Struct({
            parts: Schema.optionalKey(
              Schema.Array(
                Schema.Struct({
                  text: Schema.optionalKey(Schema.String),
                }),
              ),
            ),
          }),
        ),
      }),
    ),
  ),
});

const OpenAiChatCompletionsResponse = Schema.Struct({
  choices: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        message: Schema.optionalKey(
          Schema.Struct({
            content: Schema.optionalKey(Schema.NullOr(Schema.String)),
          }),
        ),
      }),
    ),
  ),
});

interface MutableConversationState {
  version: 1;
  summary: string;
  compactedUpToSeq: number;
  compactedAt: string | null;
  nextSeq: number;
  messages: Array<RealtimeVoiceConversationMessage>;
}

function emptyState(): MutableConversationState {
  return {
    version: 1,
    summary: "",
    compactedUpToSeq: 0,
    compactedAt: null,
    nextSeq: 1,
    messages: [],
  };
}

function formatTimestamp(epochMs: number): string {
  if (!Number.isFinite(epochMs)) return "";
  try {
    return DateTime.formatIso(DateTime.makeUnsafe(epochMs)).slice(0, 16).replace("T", " ");
  } catch {
    return "";
  }
}

function isConversationalTurn(message: RealtimeVoiceConversationMessage): boolean {
  return (
    (message.role === "user" || message.role === "assistant") && message.text.trim().length > 0
  );
}

function formatTurnLine(message: RealtimeVoiceConversationMessage): string {
  const speaker = message.role === "user" ? "User" : "Orb";
  const stamp = formatTimestamp(message.createdAt);
  const text = message.text.replace(/\s+/g, " ").trim().slice(0, 600);
  return stamp ? `[${stamp}] ${speaker}: ${text}` : `${speaker}: ${text}`;
}

function buildCompactionPrompt(
  existingSummary: string,
  turnsToFold: ReadonlyArray<RealtimeVoiceConversationMessage>,
): string {
  const transcriptBlock = turnsToFold.map(formatTurnLine).join("\n");
  return [
    "You maintain Orb's permanent long-term memory across a single continuous voice conversation with the user.",
    "Merge the newly folded conversation turns into the existing memory summary.",
    "Rules:",
    "- Keep it concise, dense, and factual (maximum 1,800 characters).",
    "- Preserve the user's name, preferences, communication style, recurring projects/repos, technical decisions, open tasks/promises, and memorable moments.",
    "- Update or replace outdated facts instead of duplicating them.",
    "- Drop greetings, filler, and transient UI navigation noise.",
    "- Output ONLY the updated plain-text bulleted memory notes (no preamble or markdown code fences).",
    "",
    existingSummary.trim()
      ? `Existing long-term memory:\n${existingSummary.trim()}`
      : "Existing long-term memory: (none yet)",
    "",
    `Conversation turns to fold into memory:\n${transcriptBlock}`,
  ].join("\n");
}

export class RealtimeVoiceConversationPersistenceError extends Schema.TaggedError<RealtimeVoiceConversationPersistenceError>()(
  "RealtimeVoiceConversationPersistenceError",
  {
    operation: Schema.String,
    detail: Schema.String,
  },
) {}

function isNotFoundPlatformError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const reason = (error as { reason?: { _tag?: string } }).reason;
  if (reason?._tag === "NotFound") return true;
  const code = (error as { code?: string }).code;
  return code === "ENOENT";
}

function cloneState(state: MutableConversationState): MutableConversationState {
  return {
    version: 1,
    summary: state.summary,
    compactedUpToSeq: state.compactedUpToSeq,
    compactedAt: state.compactedAt,
    nextSeq: state.nextSeq,
    messages: [...state.messages],
  };
}

export class RealtimeVoiceConversationStore extends Context.Service<
  RealtimeVoiceConversationStore,
  {
    readonly getSnapshot: (
      limit?: number,
    ) => Effect.Effect<
      RealtimeVoiceConversationSnapshot,
      RealtimeVoiceConversationPersistenceError
    >;
    readonly append: (
      entries: ReadonlyArray<RealtimeVoiceConversationAppendEntry>,
    ) => Effect.Effect<void, RealtimeVoiceConversationPersistenceError>;
    readonly buildPromptMemory: () => Effect.Effect<string>;
    readonly search: (
      query: string,
      limit?: number,
    ) => Effect.Effect<ReadonlyArray<RealtimeVoiceConversationMessage>>;
    readonly compactIfNeeded: (force?: boolean) => Effect.Effect<boolean>;
  }
>()("t3/realtimeVoice/RealtimeVoiceConversationStore") {}

const make = Effect.gen(function* () {
  const serverConfig = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const settings = yield* ServerSettings.ServerSettingsService;
  const cloudSpeech = yield* CloudSpeech.CloudSpeech;
  const resolver = yield* SecretResolver.SecretResolver;
  const http = yield* HttpClient.HttpClient;

  const filePath = path.join(serverConfig.stateDir, CONVERSATION_FILE_NAME);
  const lock = yield* Semaphore.make(1);
  let loaded: MutableConversationState | null = null;
  let activeCompaction: Fiber.Fiber<boolean, never> | null = null;

  const ensureLoadedLocked = Effect.fnUntraced(function* (): Effect.fn.Return<
    MutableConversationState,
    RealtimeVoiceConversationPersistenceError
  > {
    if (loaded !== null) return loaded;
    const raw = yield* fs.readFileString(filePath).pipe(
      Effect.catchIf(isNotFoundPlatformError, () => Effect.succeed(null)),
      Effect.mapError(
        (error) =>
          new RealtimeVoiceConversationPersistenceError({
            operation: "read",
            detail: String(error),
          }),
      ),
    );
    if (raw === null) {
      loaded = emptyState();
      return loaded;
    }
    const decoded = yield* decodeStateJson(raw).pipe(
      Effect.mapError(
        (error) =>
          new RealtimeVoiceConversationPersistenceError({
            operation: "decode",
            detail: String(error),
          }),
      ),
    );
    const maxSeq = decoded.messages.reduce((max, item) => Math.max(max, item.seq), 0);
    loaded = {
      version: 1,
      summary: decoded.summary,
      compactedUpToSeq: decoded.compactedUpToSeq,
      compactedAt: decoded.compactedAt,
      nextSeq: Math.max(decoded.nextSeq, maxSeq + 1),
      messages: [...decoded.messages],
    };
    return loaded;
  });

  const persistLocked = Effect.fnUntraced(function* (
    state: MutableConversationState,
  ): Effect.fn.Return<void, RealtimeVoiceConversationPersistenceError> {
    const dir = path.dirname(filePath);
    yield* fs.makeDirectory(dir, { recursive: true }).pipe(
      Effect.mapError(
        (error) =>
          new RealtimeVoiceConversationPersistenceError({
            operation: "mkdir",
            detail: String(error),
          }),
      ),
    );
    const tmpPath = `${filePath}.tmp`;
    const serialized = encodeStateJson({
      version: 1,
      summary: state.summary,
      compactedUpToSeq: state.compactedUpToSeq,
      compactedAt: state.compactedAt,
      nextSeq: state.nextSeq,
      messages: state.messages,
    });
    yield* fs.writeFileString(tmpPath, serialized).pipe(
      Effect.andThen(fs.rename(tmpPath, filePath)),
      Effect.mapError(
        (error) =>
          new RealtimeVoiceConversationPersistenceError({
            operation: "write",
            detail: String(error),
          }),
      ),
    );
  });

  const resolveGoogleKeyOptional = Effect.fnUntraced(function* () {
    const current = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => null));
    const source = current?.realtimeVoiceCredentials.google;
    if (!source) return null;
    if (isSecretReference(source)) yield* resolver.invalidate([source]);
    const key = yield* requireSettingsSecret(resolver, source).pipe(
      Effect.orElseSucceed(() => null),
    );
    if (!key || !isApiKey(key)) return null;
    return Redacted.make(key);
  });

  const resolveOpenAiKeyOptional = Effect.fnUntraced(function* () {
    return yield* cloudSpeech.resolveKey("openai").pipe(Effect.orElseSucceed(() => null));
  });

  const summarizeWithGoogle = Effect.fn("RealtimeVoiceConversationStore.summarizeWithGoogle")(
    function* (key: Redacted.Redacted<string>, prompt: string) {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${GOOGLE_COMPACT_MODEL}:generateContent`;
      const request = HttpClientRequest.post(url).pipe(
        HttpClientRequest.setHeader("x-goog-api-key", Redacted.value(key)),
        HttpClientRequest.bodyJsonUnsafe({
          contents: [{ role: "user", parts: [{ text: prompt }] }],
          generationConfig: {
            temperature: 0.2,
            maxOutputTokens: 700,
          },
        }),
      );
      const response = yield* http.execute(request).pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.provideService(HttpClient.TracerPropagationEnabled, false),
        Effect.timeoutOption(SUMMARY_REQUEST_TIMEOUT),
        Effect.orElseSucceed(() => null),
      );
      if (
        !response ||
        response._tag === "None" ||
        response.value.status < 200 ||
        response.value.status >= 300
      ) {
        return null;
      }
      const parsed = yield* HttpClientResponse.schemaBodyJson(GoogleGenerateContentResponse)(
        response.value,
      ).pipe(Effect.orElseSucceed(() => null));
      const text = parsed?.candidates?.[0]?.content?.parts
        ?.map((part) => part.text ?? "")
        .join("")
        .trim();
      return text && text.length > 0 ? text.slice(0, PROMPT_SUMMARY_MAX_CHARS) : null;
    },
  );

  const summarizeWithOpenAi = Effect.fn("RealtimeVoiceConversationStore.summarizeWithOpenAi")(
    function* (key: Redacted.Redacted<string>, prompt: string) {
      const request = HttpClientRequest.post(OPENAI_CHAT_COMPLETIONS_URL).pipe(
        HttpClientRequest.bearerToken(key),
        HttpClientRequest.bodyJsonUnsafe({
          model: OPENAI_COMPACT_MODEL,
          temperature: 0.2,
          max_tokens: 700,
          messages: [{ role: "user", content: prompt }],
        }),
      );
      const response = yield* http.execute(request).pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.provideService(HttpClient.TracerPropagationEnabled, false),
        Effect.timeoutOption(SUMMARY_REQUEST_TIMEOUT),
        Effect.orElseSucceed(() => null),
      );
      if (
        !response ||
        response._tag === "None" ||
        response.value.status < 200 ||
        response.value.status >= 300
      ) {
        return null;
      }
      const parsed = yield* HttpClientResponse.schemaBodyJson(OpenAiChatCompletionsResponse)(
        response.value,
      ).pipe(Effect.orElseSucceed(() => null));
      const text = parsed?.choices?.[0]?.message?.content?.trim();
      return text && text.length > 0 ? text.slice(0, PROMPT_SUMMARY_MAX_CHARS) : null;
    },
  );

  const summarizeTurns = Effect.fn("RealtimeVoiceConversationStore.summarizeTurns")(function* (
    preferredProvider: RealtimeVoiceProvider | undefined,
    existingSummary: string,
    turnsToFold: ReadonlyArray<RealtimeVoiceConversationMessage>,
  ) {
    const prompt = buildCompactionPrompt(existingSummary, turnsToFold);
    const tryGoogle = Effect.gen(function* () {
      const key = yield* resolveGoogleKeyOptional();
      if (!key) return null;
      return yield* summarizeWithGoogle(key, prompt);
    });
    const tryOpenAi = Effect.gen(function* () {
      const key = yield* resolveOpenAiKeyOptional();
      if (!key) return null;
      return yield* summarizeWithOpenAi(key, prompt);
    });
    if (preferredProvider === "google") {
      return yield* tryGoogle;
    }
    if (preferredProvider === "openai") {
      return yield* tryOpenAi;
    }
    return null;
  });

  const needsCompaction = (state: MutableConversationState): boolean => {
    const uncompacted = state.messages.filter(
      (item) => item.seq > state.compactedUpToSeq && isConversationalTurn(item),
    );
    if (uncompacted.length <= KEEP_RECENT_TURNS) return false;
    if (uncompacted.length >= COMPACT_MIN_TURNS) return true;
    const totalChars = uncompacted.reduce((sum, item) => sum + item.text.length, 0);
    return totalChars >= COMPACT_MIN_CHARS;
  };

  const runCompaction = Effect.fn("RealtimeVoiceConversationStore.runCompaction")(function* (
    force: boolean,
  ): Effect.fn.Return<boolean> {
    const snapshot = yield* lock
      .withPermits(1)(
        Effect.gen(function* () {
          const state = yield* ensureLoadedLocked();
          if (!force && !needsCompaction(state)) return null;
          const uncompacted = state.messages.filter(
            (item) => item.seq > state.compactedUpToSeq && isConversationalTurn(item),
          );
          const foldCount = uncompacted.length - KEEP_RECENT_TURNS;
          if (foldCount < 2) return null;
          const turnsToFold = uncompacted.slice(0, foldCount);
          const lastProvider = turnsToFold.at(-1)?.provider;
          return {
            existingSummary: state.summary,
            turnsToFold,
            targetSeq: turnsToFold.at(-1)!.seq,
            preferredProvider: lastProvider,
          };
        }),
      )
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("liveVoice.conversation.compactionReadFailed", {
            filePath,
            error: error.detail,
          }).pipe(Effect.as(null)),
        ),
      );
    if (!snapshot) return false;

    const nextSummary = yield* summarizeTurns(
      snapshot.preferredProvider,
      snapshot.existingSummary,
      snapshot.turnsToFold,
    );
    if (!nextSummary) {
      yield* Effect.logWarning("liveVoice.conversation.compactionSkipped", {
        turns: snapshot.turnsToFold.length,
      });
      return false;
    }

    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const persisted = yield* lock
      .withPermits(1)(
        Effect.gen(function* () {
          const state = yield* ensureLoadedLocked();
          if (snapshot.targetSeq > state.compactedUpToSeq) {
            const nextState = cloneState(state);
            nextState.summary = nextSummary;
            nextState.compactedUpToSeq = snapshot.targetSeq;
            nextState.compactedAt = nowIso;
            yield* persistLocked(nextState);
            loaded = nextState;
            return true;
          }
          return false;
        }),
      )
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("liveVoice.conversation.compactionPersistFailed", {
            filePath,
            error: error.detail,
          }).pipe(Effect.as(false)),
        ),
      );
    if (!persisted) return false;
    yield* Effect.logInfo("liveVoice.conversation.compacted", {
      foldedTurns: snapshot.turnsToFold.length,
      compactedUpToSeq: snapshot.targetSeq,
      summaryChars: nextSummary.length,
    });
    return true;
  });

  const startBackgroundCompaction = Effect.fn(
    "RealtimeVoiceConversationStore.startBackgroundCompaction",
  )(function* (force: boolean) {
    if (activeCompaction !== null) return activeCompaction;
    const fiber = yield* Effect.forkDetach(
      runCompaction(force).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            activeCompaction = null;
          }),
        ),
      ),
    );
    activeCompaction = fiber;
    return fiber;
  });

  const compactIfNeeded = Effect.fn("RealtimeVoiceConversationStore.compactIfNeeded")(function* (
    force = false,
  ): Effect.fn.Return<boolean> {
    if (activeCompaction !== null) {
      return yield* Fiber.join(activeCompaction);
    }
    const fiber = yield* startBackgroundCompaction(force);
    return yield* Fiber.join(fiber);
  });

  const getSnapshot = Effect.fn("RealtimeVoiceConversationStore.getSnapshot")(function* (
    limit = SNAPSHOT_DEFAULT_LIMIT,
  ): Effect.fn.Return<
    RealtimeVoiceConversationSnapshot,
    RealtimeVoiceConversationPersistenceError
  > {
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const state = yield* ensureLoadedLocked();
        const capped = Math.max(1, Math.min(300, Math.round(limit)));
        return {
          summary: state.summary,
          compactedUpToSeq: state.compactedUpToSeq,
          compactedAt: state.compactedAt,
          totalMessages: state.messages.length,
          messages: state.messages.slice(-capped),
        };
      }),
    );
  });

  const append = Effect.fn("RealtimeVoiceConversationStore.append")(function* (
    entries: ReadonlyArray<RealtimeVoiceConversationAppendEntry>,
  ): Effect.fn.Return<void, RealtimeVoiceConversationPersistenceError> {
    if (entries.length === 0) return;
    const shouldCompact = yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* ensureLoadedLocked();
        const nextState = cloneState(current);
        let mutated = false;
        for (const entry of entries) {
          const text = entry.text.trim();
          if (entry.role !== "tool" && !text) continue;
          const existingIndex = nextState.messages.findIndex((item) => item.id === entry.id);
          if (existingIndex >= 0) {
            const prev = nextState.messages[existingIndex]!;
            const next: RealtimeVoiceConversationMessage = {
              seq: prev.seq,
              id: prev.id,
              role: entry.role,
              text,
              createdAt: prev.createdAt,
              ...(entry.toolName !== undefined
                ? { toolName: entry.toolName }
                : prev.toolName !== undefined
                  ? { toolName: prev.toolName }
                  : {}),
              ...(entry.toolSummary !== undefined
                ? { toolSummary: entry.toolSummary }
                : prev.toolSummary !== undefined
                  ? { toolSummary: prev.toolSummary }
                  : {}),
              ...(entry.toolStatus !== undefined
                ? { toolStatus: entry.toolStatus }
                : prev.toolStatus !== undefined
                  ? { toolStatus: prev.toolStatus }
                  : {}),
              ...(entry.provider !== undefined
                ? { provider: entry.provider }
                : prev.provider !== undefined
                  ? { provider: prev.provider }
                  : {}),
            };
            if (
              prev.text !== next.text ||
              prev.toolStatus !== next.toolStatus ||
              prev.toolSummary !== next.toolSummary
            ) {
              nextState.messages[existingIndex] = next;
              mutated = true;
            }
          } else {
            const created: RealtimeVoiceConversationMessage = {
              seq: nextState.nextSeq++,
              id: entry.id,
              role: entry.role,
              text,
              createdAt: entry.createdAt,
              ...(entry.toolName !== undefined ? { toolName: entry.toolName } : {}),
              ...(entry.toolSummary !== undefined ? { toolSummary: entry.toolSummary } : {}),
              ...(entry.toolStatus !== undefined ? { toolStatus: entry.toolStatus } : {}),
              ...(entry.provider !== undefined ? { provider: entry.provider } : {}),
            };
            nextState.messages.push(created);
            mutated = true;
          }
        }
        if (mutated) {
          yield* persistLocked(nextState);
          loaded = nextState;
          const compactNow = needsCompaction(nextState);
          yield* Effect.logInfo("liveVoice.conversation.appended", {
            entries: entries.length,
            totalMessages: nextState.messages.length,
            compactedUpToSeq: nextState.compactedUpToSeq,
            shouldCompact: compactNow,
          });
          return compactNow;
        }
        return false;
      }),
    );

    if (shouldCompact && activeCompaction === null) {
      yield* startBackgroundCompaction(false);
    }
  });

  const buildPromptMemory = Effect.fn("RealtimeVoiceConversationStore.buildPromptMemory")(
    function* (): Effect.fn.Return<string> {
      return yield* lock
        .withPermits(1)(
          Effect.gen(function* () {
            const state = yield* ensureLoadedLocked();
            const sections: Array<string> = [];

            if (state.summary.trim().length > 0) {
              sections.push(
                `Compacted Long-Term Memory (earlier conversation summary):\n${state.summary.trim().slice(0, PROMPT_SUMMARY_MAX_CHARS)}`,
              );
            }

            const turns = state.messages.filter(isConversationalTurn);
            const uncompacted = turns.filter((item) => item.seq > state.compactedUpToSeq);
            const recentPool =
              uncompacted.length > 0 ? uncompacted : turns.slice(-KEEP_RECENT_TURNS);
            const recentSlice = recentPool.slice(-PROMPT_RECENT_MAX_TURNS);

            if (recentSlice.length > 0) {
              const lines: Array<string> = [];
              let charCount = 0;
              for (let i = recentSlice.length - 1; i >= 0; i--) {
                const line = formatTurnLine(recentSlice[i]!);
                if (charCount + line.length + 1 > PROMPT_RECENT_MAX_CHARS && lines.length > 0) {
                  break;
                }
                lines.unshift(line);
                charCount += line.length + 1;
              }
              sections.push(
                `Recent Turns From Your Continuous Conversation With The User (oldest to newest):\n${lines.join("\n")}`,
              );
            }

            return sections.join("\n\n");
          }),
        )
        .pipe(
          Effect.catch((error) =>
            Effect.logWarning("liveVoice.conversation.memoryReadFailed", {
              filePath,
              error: error.detail,
            }).pipe(Effect.as("")),
          ),
        );
    },
  );

  const search = Effect.fn("RealtimeVoiceConversationStore.search")(function* (
    query: string,
    limit = 12,
  ): Effect.fn.Return<ReadonlyArray<RealtimeVoiceConversationMessage>> {
    const tokens = query
      .toLowerCase()
      .split(/\s+/)
      .map((token) => token.trim())
      .filter((token) => token.length > 0);
    const capped = Math.max(1, Math.min(30, Math.round(limit)));
    return yield* lock
      .withPermits(1)(
        Effect.gen(function* () {
          const state = yield* ensureLoadedLocked();
          if (tokens.length === 0) {
            return state.messages.filter(isConversationalTurn).slice(-capped);
          }
          const scored: Array<{
            readonly message: RealtimeVoiceConversationMessage;
            readonly score: number;
          }> = [];
          for (const message of state.messages) {
            const haystack =
              `${message.text} ${message.toolName ?? ""} ${message.toolSummary ?? ""}`.toLowerCase();
            let hits = 0;
            for (const token of tokens) {
              if (haystack.includes(token)) hits += 1;
            }
            if (hits > 0) {
              scored.push({ message, score: hits });
            }
          }
          scored.sort((a, b) => b.score - a.score || b.message.seq - a.message.seq);
          return scored.slice(0, capped).map((item) => item.message);
        }),
      )
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("liveVoice.conversation.searchReadFailed", {
            filePath,
            error: error.detail,
          }).pipe(Effect.as([] as ReadonlyArray<RealtimeVoiceConversationMessage>)),
        ),
      );
  });

  return RealtimeVoiceConversationStore.of({
    getSnapshot,
    append,
    buildPromptMemory,
    search,
    compactIfNeeded,
  });
});

export const layer = Layer.effect(RealtimeVoiceConversationStore, make);
