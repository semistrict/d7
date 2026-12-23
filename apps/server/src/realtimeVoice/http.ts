import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
} from "@t3tools/contracts/auth";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import { requiredScopesForServerSettingsPatch } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import {
  annotateEnvironmentRequest,
  failEnvironmentInternal,
  failEnvironmentInvalidRequest,
  requireEnvironmentScope,
} from "../auth/http.ts";
import * as OrbSubagentService from "./OrbSubagentService.ts";
import * as RealtimeVoiceConversationStore from "./RealtimeVoiceConversationStore.ts";
import * as RealtimeVoiceService from "./RealtimeVoiceService.ts";
import { DIRECT_REALTIME_SERVER_TOOL_NAMES } from "./RealtimeVoiceToolDefinitions.ts";
import * as RealtimeVoiceTools from "./RealtimeVoiceTools.ts";

export const realtimeVoiceHttpApiLayer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "realtimeVoice",
  Effect.fnUntraced(function* (handlers) {
    const realtimeVoice = yield* RealtimeVoiceService.RealtimeVoiceService;
    const tools = yield* RealtimeVoiceTools.RealtimeVoiceTools;
    const conversationStore = yield* RealtimeVoiceConversationStore.RealtimeVoiceConversationStore;
    const orbSubagents = yield* OrbSubagentService.OrbSubagentService;
    return handlers
      .handle(
        "keys",
        Effect.fn("environment.realtimeVoice.keys")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          yield* requireEnvironmentScope(AuthOrchestrationOperateScope);
          return yield* realtimeVoice.configuredKeys.pipe(
            Effect.catchTags({
              ServerSettingsError: (error) => failEnvironmentInternal("internal_error", error),
            }),
          );
        }),
      )
      .handle(
        "setGoogleKey",
        Effect.fn("environment.realtimeVoice.setGoogleKey")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          yield* requireEnvironmentScope(AuthSettingsWriteScope);
          const { key } = args.payload;
          const value = key === null || Redacted.isRedacted(key) ? "" : key;
          for (const scope of requiredScopesForServerSettingsPatch({
            realtimeVoiceCredentials: { google: value },
          })) {
            yield* requireEnvironmentScope(scope);
          }
          yield* realtimeVoice.setGoogleKey(args.payload.key).pipe(
            Effect.catchTags({
              ServerSettingsError: (error) => failEnvironmentInternal("internal_error", error),
            }),
          );
        }),
      )
      .handle(
        "createSession",
        Effect.fn("environment.realtimeVoice.createSession")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          yield* requireEnvironmentScope(AuthOrchestrationOperateScope);
          return yield* realtimeVoice.createSession(args.payload).pipe(
            Effect.catchTags({
              ServerSettingsError: (error) => failEnvironmentInternal("internal_error", error),
            }),
          );
        }),
      )
      .handle(
        "executeTool",
        Effect.fn("environment.realtimeVoice.executeTool")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          const miniOrbEnabled = args.payload.miniOrbEnabled !== false;
          const scope = RealtimeVoiceTools.requiredScopeForRealtimeTool(args.payload.name);
          if (
            scope === null ||
            (miniOrbEnabled &&
              args.payload.name !== "read_thread" &&
              !DIRECT_REALTIME_SERVER_TOOL_NAMES.has(args.payload.name))
          ) {
            return yield* failEnvironmentInvalidRequest("invalid_command");
          }
          yield* requireEnvironmentScope(scope);
          if (miniOrbEnabled && args.payload.name === "read_thread") {
            const result = {
              ok: false,
              outputJson:
                '{"error":"Do not call read_thread directly. Use send_to_mini_orb instead so your persistent mini-orb thread (which has orb_read_thread) can inspect and summarize the thread for you."}',
            };
            yield* Effect.logInfo("liveVoice.server.tool", {
              name: args.payload.name,
              ok: result.ok,
              outputChars: result.outputJson.length,
            });
            return result;
          }
          const result = yield* tools.execute(args.payload);
          yield* Effect.logInfo("liveVoice.server.tool", {
            name: args.payload.name,
            ok: result.ok,
            outputChars: result.outputJson.length,
          });
          return result;
        }),
      )
      .handle(
        "logEvent",
        Effect.fn("environment.realtimeVoice.logEvent")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          yield* requireEnvironmentScope(AuthOrchestrationOperateScope);
          const fields = {
            event: args.payload.event,
            ...(args.payload.detail ? { detail: args.payload.detail.slice(0, 2000) } : {}),
          };
          if (args.payload.level === "error") {
            yield* Effect.logError("liveVoice.client", fields);
          } else if (args.payload.level === "warn") {
            yield* Effect.logWarning("liveVoice.client", fields);
          } else {
            yield* Effect.logInfo("liveVoice.client", fields);
          }
        }),
      )
      .handle(
        "getConversation",
        Effect.fn("environment.realtimeVoice.getConversation")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          return yield* conversationStore.getSnapshot().pipe(
            Effect.catchTags({
              RealtimeVoiceConversationPersistenceError: (error) =>
                failEnvironmentInternal("internal_error", error),
            }),
          );
        }),
      )
      .handle(
        "appendConversation",
        Effect.fn("environment.realtimeVoice.appendConversation")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          yield* requireEnvironmentScope(AuthOrchestrationOperateScope);
          yield* conversationStore.append(args.payload.entries).pipe(
            Effect.catchTags({
              RealtimeVoiceConversationPersistenceError: (error) =>
                failEnvironmentInternal("internal_error", error),
            }),
          );
        }),
      )
      .handle(
        "startSubagent",
        Effect.fn("environment.realtimeVoice.startSubagent")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          const session = yield* requireEnvironmentScope(AuthOrchestrationOperateScope);
          return yield* orbSubagents.startSubagent({
            ...args.payload,
            clientId: `${session.sessionId}:${args.payload.clientId}`,
          });
        }),
      )
      .handle(
        "cancelSubagent",
        Effect.fn("environment.realtimeVoice.cancelSubagent")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          yield* requireEnvironmentScope(AuthOrchestrationOperateScope);
          return yield* orbSubagents.cancelSubagent(args.payload);
        }),
      )
      .handle(
        "getSubagentStatus",
        Effect.fn("environment.realtimeVoice.getSubagentStatus")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          return yield* orbSubagents.getStatus();
        }),
      )
      .handle(
        "pollSubagentEvents",
        Effect.fn("environment.realtimeVoice.pollSubagentEvents")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          const session = yield* requireEnvironmentScope(AuthOrchestrationOperateScope);
          return yield* orbSubagents.pollEvents({
            ...args.payload,
            clientId: `${session.sessionId}:${args.payload.clientId}`,
          });
        }),
      )
      .handle(
        "respondClientTool",
        Effect.fn("environment.realtimeVoice.respondClientTool")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          const session = yield* requireEnvironmentScope(AuthOrchestrationOperateScope);
          yield* orbSubagents.respondClientTool({
            ...args.payload,
            clientId: `${session.sessionId}:${args.payload.clientId}`,
          });
        }),
      );
  }),
);
