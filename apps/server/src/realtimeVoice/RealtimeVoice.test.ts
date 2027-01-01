// oxlint-disable effecttsgo/global-fetch-in-effect -- Exercise the real HTTP boundary against NodeHttpServer.
import { it as effectIt } from "@effect/vitest";
import { expect } from "vite-plus/test";
import {
  type AuthEnvironmentScope,
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthTerminalOperateScope,
} from "@t3tools/contracts/auth";
import { AuthSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  EnvironmentAuthenticatedAuth,
  EnvironmentAuthenticatedPrincipal,
  EnvironmentRealtimeVoiceHttpApi,
} from "@t3tools/contracts/environmentHttp";
import { RealtimeVoiceModelSetting } from "@t3tools/contracts/realtimeVoice";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";
import type * as NetAddress from "effect/net/NetAddress";

import * as DockyardLink from "../cloud/DockyardLink.ts";
import type * as DockyardTaskClient from "../cloud/DockyardTaskClient.ts";
import { DockyardTaskToolkit } from "../mcp/toolkits/dockyardTask/tools.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CloudSpeech from "../speech/CloudSpeech.ts";
import * as OrbOpenAi from "./OrbOpenAi.ts";
import * as OrbSubagentService from "./OrbSubagentService.ts";
import * as RealtimeVoiceConversationStore from "./RealtimeVoiceConversationStore.ts";
import * as RealtimeVoiceService from "./RealtimeVoiceService.ts";
import * as RealtimeVoiceTools from "./RealtimeVoiceTools.ts";
import { runWorkstreamTool } from "./voiceWorkstreamTools.ts";
import * as ThreadDesk from "./ThreadDesk.ts";
import {
  buildGeminiLiveSetupPayload,
  DIRECT_REALTIME_SERVER_TOOL_NAMES,
  ORB_SUBAGENT_CLIENT_TOOLS,
  ORB_SUBAGENT_SERVER_TOOLS,
  REALTIME_VOICE_TOOLS,
  realtimeVoiceToolsForReach,
} from "./RealtimeVoiceToolDefinitions.ts";
import { realtimeVoiceHttpApiLayer } from "./http.ts";

const decodeSessionId = Schema.decodeUnknownSync(AuthSessionId);
const decodeRealtimeVoiceModelSetting = Schema.decodeEffect(RealtimeVoiceModelSetting);

const principal = (...scopes: AuthEnvironmentScope[]) =>
  Layer.succeed(EnvironmentAuthenticatedAuth, (effect) =>
    effect.pipe(
      Effect.provideService(EnvironmentAuthenticatedPrincipal, {
        sessionId: decodeSessionId("realtime-voice-test"),
        subject: "test",
        method: "bearer-access-token",
        scopes: new Set(scopes),
      }),
    ),
  );

const speechLayer = (
  http: Layer.Layer<HttpClient.HttpClient>,
  settings: Parameters<typeof ServerSettings.layerTest>[0] = {},
) =>
  OrbOpenAi.layer.pipe(
    Layer.provideMerge(CloudSpeech.layer),
    Layer.provideMerge(
      Layer.mergeAll(
        http,
        ServerSettings.layerTest(settings),
        SecretResolver.layer({ drivers: [], secretProviders: Effect.succeed({}) }).pipe(
          Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
  );

const emptyConversationStoreLayer = Layer.succeed(
  RealtimeVoiceConversationStore.RealtimeVoiceConversationStore,
  {
    getSnapshot: () =>
      Effect.succeed({
        summary: "",
        compactedUpToSeq: 0,
        compactedAt: null,
        totalMessages: 0,
        messages: [],
      }),
    append: () => Effect.void,
    buildPromptMemory: () => Effect.succeed(""),
    search: () => Effect.succeed([]),
    compactIfNeeded: () => Effect.succeed(false),
  },
);

const threadDeskLayer = (brief: ThreadDesk.ThreadDesk["Service"]["brief"]) =>
  Layer.succeed(ThreadDesk.ThreadDesk, { brief, reply: () => Effect.die("unused") });

const unreadableThreadDeskLayer = threadDeskLayer(() =>
  Effect.fail(new ThreadDesk.ThreadDeskError({ message: "unreadable" })),
);

effectIt.effect("brokers WebRTC SDP offer to OpenAI GPT-Live sessions endpoint", () =>
  Effect.gen(function* () {
    let seenAuth = "";
    let seenUrl = "";
    let seenBodyText = "";
    const fakeHttp = Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.sync(() => {
          seenUrl = request.url;
          seenAuth = request.headers.authorization ?? "";
          if (request.body._tag === "Uint8Array") {
            seenBodyText = new TextDecoder().decode(request.body.body);
          }
          return HttpClientResponse.fromWeb(
            request,
            new Response(
              JSON.stringify({
                session: { id: "live_test_123" },
                transport: { type: "webrtc", sdp: "v=0\r\na=answer-sdp\r\n" },
              }),
              {
                status: 201,
                headers: { "content-type": "application/json" },
              },
            ),
          );
        }),
      ),
    );
    const seededConversationStoreLayer = Layer.succeed(
      RealtimeVoiceConversationStore.RealtimeVoiceConversationStore,
      {
        getSnapshot: () =>
          Effect.succeed({
            summary: "",
            compactedUpToSeq: 0,
            compactedAt: null,
            totalMessages: 3,
            messages: [
              { seq: 1, id: "u1", role: "user", text: "Hey Orb", createdAt: 1 },
              { seq: 2, id: "a1", role: "assistant", text: "Hey! Ready to help.", createdAt: 2 },
              { seq: 3, id: "u2", role: "user", text: "Trailing unanswered turn", createdAt: 3 },
            ],
          }),
        append: () => Effect.void,
        buildPromptMemory: () => Effect.succeed(""),
        search: () => Effect.succeed([]),
        compactIfNeeded: () => Effect.succeed(false),
      },
    );
    const service = yield* RealtimeVoiceService.RealtimeVoiceService.pipe(
      Effect.provide(
        RealtimeVoiceService.layer.pipe(
          Layer.provide(
            threadDeskLayer(() =>
              Effect.succeed({
                needsYou: [
                  {
                    threadId: ThreadId.make("t-1"),
                    title: "Deploy hotbed",
                    project: "hotbed",
                    minutesAgo: 4,
                    request: { kind: "approval", requestId: "r-1", asks: "Run the deploy" },
                  },
                ],
                failed: [],
                running: [],
                finished: [],
                counts: { needsYou: 1, failed: 0, running: 0, finished: 0 },
              }),
            ),
          ),
          Layer.provide(
            speechLayer(fakeHttp, { cloudSpeechCredentials: { openai: "sk-test-realtime" } }),
          ),
          Layer.provide(seededConversationStoreLayer),
        ),
      ),
    );

    const result = yield* service.createSession({
      provider: "openai",
      sdp: "v=0\r\na=offer-sdp\r\n",
      model: "gpt-live-1.2",
      voice: "marin",
      speechRate: 1.3,
      speechEagerness: "high",
      uiContext: "Route: /",
    });
    expect(seenUrl).toBe("https://api.openai.com/v1/live/sessions");
    expect(seenAuth).toBe("Bearer sk-test-realtime");
    const parsedBody = JSON.parse(seenBodyText) as {
      transport?: { type?: string; sdp?: string };
      session?: {
        model?: string;
        speech_eagerness?: string;
        instructions?: string;
        audio?: { output?: { voice?: string } };
        input?: Array<{ role?: string; content?: Array<{ text?: string }> }>;
        delegation?: {
          type?: string;
          acknowledgement_delay_ms?: number;
          responses?: {
            model?: string;
            parallel_tool_calls?: boolean;
            tools?: Array<{ type?: string; name?: string }>;
          };
        };
      };
    };
    expect(parsedBody.transport?.type).toBe("webrtc");
    expect(parsedBody.transport?.sdp?.endsWith("\r\n")).toBe(true);
    expect(parsedBody.session?.model).toBe("gpt-live-1.2");
    expect(parsedBody.session?.speech_eagerness).toBe("high");
    expect(parsedBody.session?.audio?.output?.voice).toBe("marin");
    expect(parsedBody.session?.instructions).toContain("Full-duplex live vision");
    expect(parsedBody.session?.instructions).toContain("Run the deploy");
    expect(result.threadsNeedingUser).toBe(1);
    expect(parsedBody.session?.input).toHaveLength(2);
    expect(parsedBody.session?.input?.[0]?.role).toBe("user");
    expect(parsedBody.session?.input?.[1]?.role).toBe("assistant");
    expect(parsedBody.session?.delegation?.type).toBe("responses");
    expect(parsedBody.session?.delegation?.acknowledgement_delay_ms).toBe(400);
    expect(parsedBody.session?.delegation?.responses?.parallel_tool_calls).toBe(true);
    const tools = parsedBody.session?.delegation?.responses?.tools ?? [];
    expect(tools.some((tool) => tool.type === "web_search")).toBe(true);
    expect(tools.some((tool) => tool.name === "set_speaking_speed")).toBe(true);
    expect(tools.some((tool) => tool.name === "set_voice")).toBe(true);
    expect(tools.some((tool) => tool.name === "search_orb_history")).toBe(true);
    expect(result.transport).toBe("webrtc");
    if (result.transport === "webrtc") {
      expect(result.sessionId).toBe("live_test_123");
      expect(result.answerSdp).toContain("a=answer-sdp");
      expect(result.model).toBe("gpt-live-1.2");
      expect(result.voice).toBe("marin");
    }

    expect(yield* decodeRealtimeVoiceModelSetting("gpt-realtime")).toBe("gpt-live-1.2");
    expect(yield* decodeRealtimeVoiceModelSetting("gpt-realtime-2.1")).toBe("gpt-live-1.2");
  }),
);

effectIt.effect("mints a constrained ephemeral token for Google Gemini 3.8 Live", () =>
  Effect.gen(function* () {
    let seenKey = "";
    let seenUrl = "";
    const fakeHttp = Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.sync(() => {
          seenUrl = request.url;
          seenKey = request.headers["x-goog-api-key"] ?? "";
          return HttpClientResponse.fromWeb(
            request,
            new Response(JSON.stringify({ name: "auth_tokens/ephemeral-gemini-token" }), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          );
        }),
      ),
    );
    const service = yield* RealtimeVoiceService.RealtimeVoiceService.pipe(
      Effect.provide(
        RealtimeVoiceService.layer.pipe(
          Layer.provide(unreadableThreadDeskLayer),
          Layer.provide(
            speechLayer(fakeHttp, { realtimeVoiceCredentials: { google: "AIza-test-gemini-key" } }),
          ),
          Layer.provide(emptyConversationStoreLayer),
        ),
      ),
    );

    const result = yield* service.createSession({
      provider: "google",
      model: "gemini-3.8-live",
      voice: "Puck",
      speechRate: 1.3,
      uiContext: "Route: /local/thread-1",
    });
    expect(seenUrl).toBe("https://generativelanguage.googleapis.com/v1beta/auth_tokens");
    expect(seenKey).toBe("AIza-test-gemini-key");
    expect(result.transport).toBe("websocket");
    if (result.transport === "websocket") {
      expect(result.provider).toBe("google");
      expect(result.model).toBe("gemini-3.8-live");
      expect(result.voice).toBe("Puck");
      expect(result.websocketUrl).toContain(
        "v1beta.GenerativeService.BidiGenerateContentConstrained",
      );
      expect(result.websocketUrl).toContain("auth_tokens%2Fephemeral-gemini-token");
      expect(result.setupPayloadJson).toContain("models/gemini-3.8-live");
      expect(result.setupPayloadJson).toContain("point_to_element");
      expect(result.setupPayloadJson).toContain("1.3x");
      expect(result.setupPayloadJson).not.toContain("thinkingConfig");
      const parsedSetup = JSON.parse(result.setupPayloadJson) as {
        setup: {
          contextWindowCompression?: { slidingWindow?: Record<string, unknown> };
          tools: Array<{
            functionDeclarations: Array<{
              name: string;
              behavior?: string;
              parameters?: { type?: string; properties?: Record<string, { type?: string }> };
            }>;
          }>;
        };
      };
      expect(parsedSetup.setup.contextWindowCompression).toEqual({ slidingWindow: {} });
      const fnNames = new Set(
        parsedSetup.setup.tools[0]?.functionDeclarations.map((fn) => fn.name) ?? [],
      );
      expect(fnNames.has("set_speaking_speed")).toBe(true);
      expect(fnNames.has("set_voice")).toBe(true);
      expect(fnNames.has("search_orb_history")).toBe(true);
      const listProjects = parsedSetup.setup.tools[0]?.functionDeclarations.find(
        (fn) => fn.name === "list_projects",
      );
      expect(listProjects).toBeDefined();
      expect(listProjects?.behavior).toBe("BLOCKING");
      expect(listProjects?.parameters).toBeUndefined();
      const getUiCtx = parsedSetup.setup.tools[0]?.functionDeclarations.find(
        (fn) => fn.name === "get_ui_context",
      );
      expect(getUiCtx).toBeDefined();
      expect(getUiCtx?.parameters?.type).toBe("OBJECT");
      expect(getUiCtx?.parameters?.properties?.scope?.type).toBe("STRING");
    }

    // Verify Gemini 4 Live minimal vs low thinking, historyConfig, and sessionResumption handle
    const g4Minimal = yield* service.createSession({
      provider: "google",
      model: "gemini-4-live",
      voice: "Puck",
      thinkingLevel: "minimal",
      seedInitialHistory: true,
    });
    expect(g4Minimal.transport).toBe("websocket");
    if (g4Minimal.transport === "websocket") {
      const parsed = JSON.parse(g4Minimal.setupPayloadJson) as {
        setup: {
          generationConfig?: { thinkingConfig?: { thinkingLevel?: string } };
          historyConfig?: { initialHistoryInClientContent?: boolean };
          sessionResumption?: { handle?: string };
          tools: Array<{ functionDeclarations?: Array<{ behavior?: string }> }>;
        };
      };
      expect(parsed.setup.generationConfig?.thinkingConfig).toBeUndefined();
      expect(parsed.setup.historyConfig).toEqual({ initialHistoryInClientContent: true });
      expect(parsed.setup.sessionResumption).toEqual({});
      expect(parsed.setup.tools[0]?.functionDeclarations?.[0]?.behavior).toBe("BLOCKING");
    }

    const g4ResumedDeep = yield* service.createSession({
      provider: "google",
      model: "gemini-4-live",
      voice: "Puck",
      thinkingLevel: "low",
      resumptionHandle: "resume-handle-99",
      seedInitialHistory: true,
    });
    expect(g4ResumedDeep.transport).toBe("websocket");
    if (g4ResumedDeep.transport === "websocket") {
      const parsed = JSON.parse(g4ResumedDeep.setupPayloadJson) as {
        setup: {
          generationConfig?: { thinkingConfig?: { thinkingLevel?: string } };
          historyConfig?: { initialHistoryInClientContent?: boolean };
          sessionResumption?: { handle?: string };
          tools: Array<{ functionDeclarations?: Array<{ behavior?: string }> }>;
        };
      };
      expect(parsed.setup.generationConfig?.thinkingConfig).toEqual({ thinkingLevel: "LOW" });
      expect(parsed.setup.historyConfig).toBeUndefined();
      expect(parsed.setup.sessionResumption).toEqual({ handle: "resume-handle-99" });
      expect(parsed.setup.tools[0]?.functionDeclarations?.[0]?.behavior).toBe("NON_BLOCKING");
    }
  }),
);

effectIt.effect(
  "runs a linked machine's orb on Dockyard 7's key, and its own only without one",
  () =>
    Effect.gen(function* () {
      const link = Layer.succeed(
        DockyardLink.DockyardLink,
        DockyardLink.DockyardLink.of({
          command: () => Effect.succeed({ status: "linked", origin: "https://d7.test" }),
          credentials: Effect.succeed({
            origin: "https://d7.test",
            key: "machine-key",
            environmentId: "environment",
          }),
          prepareBrowserLogin: Effect.succeed(null),
          completeBrowserLogin: () =>
            Effect.succeed({ status: "linked", origin: "https://d7.test" }),
        }),
      );
      const start = Effect.fnUntraced(function* (dockyard: { status: number; body: object }) {
        const seen: Array<{ readonly url: string; readonly auth: string | undefined }> = [];
        const fakeHttp = Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.sync(() => {
              seen.push({ url: request.url, auth: request.headers.authorization });
              return HttpClientResponse.fromWeb(
                request,
                request.url.startsWith("https://d7.test/")
                  ? Response.json(dockyard.body, { status: dockyard.status })
                  : Response.json({
                      session: { id: "own" },
                      transport: { type: "webrtc", sdp: "v=0\r\n" },
                    }),
              );
            }),
          ),
        );
        const service = yield* RealtimeVoiceService.RealtimeVoiceService.pipe(
          Effect.provide(
            RealtimeVoiceService.layer.pipe(
              Layer.provide(unreadableThreadDeskLayer),
              Layer.provide(
                speechLayer(fakeHttp, { cloudSpeechCredentials: { openai: "sk-own-key" } }).pipe(
                  Layer.provide(link),
                ),
              ),
              Layer.provide(emptyConversationStoreLayer),
            ),
          ),
        );
        const result = yield* Effect.result(service.createSession({ sdp: "v=0\r\n" }));
        return { seen, result };
      });
      const viaDockyard = {
        url: "https://d7.test/api/dockyard/orb/session",
        auth: "D7-Machine machine-key",
      };

      const shared = yield* start({ status: 200, body: { sessionId: "shared", answerSdp: "v=0" } });
      expect(shared.seen).toEqual([viaDockyard]);
      expect(shared.result).toMatchObject({ success: { sessionId: "shared" } });

      const noSharedKey = yield* start({ status: 503, body: { reason: "missing-key" } });
      expect(noSharedKey.seen).toEqual([
        viaDockyard,
        { url: "https://api.openai.com/v1/live/sessions", auth: "Bearer sk-own-key" },
      ]);
      expect(noSharedKey.result).toMatchObject({ success: { sessionId: "own" } });

      // The person here cannot fix Dockyard 7's key, and must not be billed for its outage.
      const badSharedKey = yield* start({ status: 502, body: { reason: "rejected-key" } });
      expect(badSharedKey.seen).toEqual([viaDockyard]);
      expect(badSharedKey.result).toMatchObject({ failure: { reason: "unavailable" } });
    }),
);

effectIt.effect("maps missing OpenAI and Google keys to RealtimeVoiceError(missing-key)", () =>
  Effect.gen(function* () {
    const fakeHttp = Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die("should not call HTTP")),
    );
    const service = yield* RealtimeVoiceService.RealtimeVoiceService.pipe(
      Effect.provide(
        RealtimeVoiceService.layer.pipe(
          Layer.provide(unreadableThreadDeskLayer),
          Layer.provide(speechLayer(fakeHttp)),
          Layer.provide(emptyConversationStoreLayer),
        ),
      ),
    );

    const openAiError = yield* Effect.flip(service.createSession({ sdp: "v=0\r\n" }));
    expect(openAiError._tag).toBe("RealtimeVoiceError");
    if (openAiError._tag === "RealtimeVoiceError") {
      expect(openAiError.reason).toBe("missing-key");
      expect(openAiError.provider).toBe("openai");
    }

    const googleError = yield* Effect.flip(
      service.createSession({ provider: "google", model: "gemini-3.8-live" }),
    );
    expect(googleError._tag).toBe("RealtimeVoiceError");
    if (googleError._tag === "RealtimeVoiceError") {
      expect(googleError.reason).toBe("missing-key");
      expect(googleError.provider).toBe("google");
      expect(googleError.message).toContain("Google AI (Gemini)");
    }
  }),
);

effectIt.live("enforces per-tool auth scopes on HTTP tool execution", () =>
  Effect.gen(function* () {
    const routes = HttpApiBuilder.layer(
      HttpApi.make("environment").add(EnvironmentRealtimeVoiceHttpApi),
    ).pipe(
      Layer.provide(realtimeVoiceHttpApiLayer),
      Layer.provide(principal(AuthOrchestrationReadScope)),
      Layer.provide(
        Layer.succeed(RealtimeVoiceService.RealtimeVoiceService, {
          configuredKeys: Effect.succeed({ openai: true, google: false }),
          setGoogleKey: () => Effect.void,
          createSession: () =>
            Effect.succeed({
              transport: "webrtc" as const,
              provider: "openai" as const,
              answerSdp: "v=0",
              model: "gpt-live-1.2" as const,
              voice: "marin" as const,
            }),
        }),
      ),
      Layer.provide(
        Layer.succeed(RealtimeVoiceTools.RealtimeVoiceTools, {
          execute: (input) =>
            Effect.succeed({ ok: true, outputJson: JSON.stringify({ echoed: input.name }) }),
        }),
      ),
      Layer.provide(emptyConversationStoreLayer),
      Layer.provide(
        Layer.succeed(OrbSubagentService.OrbSubagentService, {
          startSubagent: () => Effect.die("unused"),
          cancelSubagent: () => Effect.succeed({ cancelledRunIds: [] }),
          getStatus: () =>
            Effect.succeed({
              state: "idle" as const,
              activeRun: null,
              lastRun: null,
              turnCount: 0,
              queuedCount: 0,
              providerName: null,
              model: null,
            }),
          pollEvents: () => Effect.succeed({ latestSeq: 0, activeRuns: [], events: [] }),
          respondClientTool: () => Effect.void,
          invokeClientTool: () => Effect.succeed({ ok: true, outputJson: "{}" }),
          getRunContext: () => Effect.succeed(null),
        }),
      ),
    );

    yield* Effect.gen(function* () {
      yield* Layer.build(HttpRouter.serve(routes, { disableLogger: true, disableListenLog: true }));
      const server = yield* HttpServer.HttpServer;
      const address = server.address as NetAddress.InetAddress;
      const host = address._tag === "InetAddressV6" ? "[::1]" : "127.0.0.1";
      const base = `http://${host}:${address.port}`;

      // Allowed with orchestration:read
      const okRes = yield* Effect.promise(() =>
        fetch(`${base}/api/voice/realtime/tool`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: "list_projects", argumentsJson: "{}" }),
        }),
      );
      expect(okRes.status).toBe(200);
      expect(yield* Effect.promise(() => okRes.json())).toEqual({
        ok: true,
        outputJson: JSON.stringify({ echoed: "list_projects" }),
      });

      // Direct read_thread redirects Orb to delegate_orb_subagent
      const redirectRes = yield* Effect.promise(() =>
        fetch(`${base}/api/voice/realtime/tool`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: "read_thread", argumentsJson: '{"threadId":"t-1"}' }),
        }),
      );
      expect(redirectRes.status).toBe(200);
      const redirectBody = (yield* Effect.promise(() => redirectRes.json())) as {
        ok: boolean;
        outputJson: string;
      };
      expect(redirectBody.ok).toBe(false);
      expect(redirectBody.outputJson).toContain("send_to_mini_orb");

      // Rejected without orchestration:operate for direct allowlisted tool
      const deniedRes = yield* Effect.promise(() =>
        fetch(`${base}/api/voice/realtime/tool`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: "create_thread", argumentsJson: '{"title":"t"}' }),
        }),
      );
      expect(deniedRes.status).toBe(403);

      // Delegated-only tool rejected at direct HTTP tool boundary when Mini-Orb is enabled
      const delegatedRes = yield* Effect.promise(() =>
        fetch(`${base}/api/voice/realtime/tool`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: "run_command", argumentsJson: '{"command":"ls"}' }),
        }),
      );
      expect(delegatedRes.status).toBe(400);

      // With miniOrbEnabled: false, read_thread executes directly under orchestration:read
      const directReadThreadRes = yield* Effect.promise(() =>
        fetch(`${base}/api/voice/realtime/tool`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            name: "read_thread",
            argumentsJson: '{"threadId":"t-1"}',
            miniOrbEnabled: false,
          }),
        }),
      );
      expect(directReadThreadRes.status).toBe(200);
      expect(yield* Effect.promise(() => directReadThreadRes.json())).toEqual({
        ok: true,
        outputJson: JSON.stringify({ echoed: "read_thread" }),
      });

      // With miniOrbEnabled: false, delegated server tools require their exact scope (403, not 400)
      const directRunCommandRes = yield* Effect.promise(() =>
        fetch(`${base}/api/voice/realtime/tool`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            name: "run_command",
            argumentsJson: '{"command":"ls"}',
            miniOrbEnabled: false,
          }),
        }),
      );
      expect(directRunCommandRes.status).toBe(403);

      // Rejected for unknown tool name
      const unknownRes = yield* Effect.promise(() =>
        fetch(`${base}/api/voice/realtime/tool`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: "not_a_real_tool", argumentsJson: "{}" }),
        }),
      );
      expect(unknownRes.status).toBe(400);
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(NodeHttpServer.layerTest, NodeServices.layer)),
    );

    expect(RealtimeVoiceTools.requiredScopeForRealtimeTool("list_files")).toBe(
      AuthFilesystemReadScope,
    );
    expect(RealtimeVoiceTools.requiredScopeForRealtimeTool("create_thread")).toBe(
      AuthOrchestrationOperateScope,
    );
    expect(RealtimeVoiceTools.requiredScopeForRealtimeTool("run_command")).toBe(
      AuthTerminalOperateScope,
    );
    expect(RealtimeVoiceTools.requiredScopeForRealtimeTool("search_orb_history")).toBe(
      AuthOrchestrationReadScope,
    );
  }),
);

effectIt.live(
  "persists a single permanent Orb conversation, compacts older turns, and supports deep search",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-orb-convo-" });
      const fakeServerConfig = ServerConfig.layerTest(tempDir, tempDir);
      let summaryRequests = 0;
      const fakeHttp = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.sync(() => {
            summaryRequests += 1;
            return HttpClientResponse.fromWeb(
              request,
              new Response(
                JSON.stringify({
                  candidates: [
                    {
                      content: {
                        parts: [
                          {
                            text: "- User prefers concise answers and named the wormhole project DeepSpace.\n- Decided to keep Orb in one permanent conversation.",
                          },
                        ],
                      },
                    },
                  ],
                }),
                {
                  status: 200,
                  headers: { "content-type": "application/json" },
                },
              ),
            );
          }),
        ),
      );
      const makeStoreLayer = () =>
        RealtimeVoiceConversationStore.layer.pipe(
          Layer.provide(fakeServerConfig),
          Layer.provide(
            speechLayer(fakeHttp, {
              realtimeVoiceCredentials: { google: "AIza-test-compact-key" },
            }),
          ),
        );

      // 1. Append 22 turns and verify upsert idempotency + compaction
      yield* Effect.gen(function* () {
        const store = yield* RealtimeVoiceConversationStore.RealtimeVoiceConversationStore;
        const baseEpochMs = 1_764_620_000_000;
        const entries = Array.from({ length: 22 }, (_, index) => ({
          id: `turn-${index + 1}`,
          role: (index % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
          text:
            index === 0
              ? "Remember that our wormhole codename is DeepSpaceNine."
              : `Message number ${index + 1} in Orb's forever conversation.`,
          createdAt: baseEpochMs + index * 1000,
          provider: "google" as const,
        }));
        yield* store.append(entries);
        // Upsert existing turn-1 should update in place, not duplicate
        yield* store.append([
          {
            id: "turn-1",
            role: "user",
            text: "Remember that our wormhole codename is DeepSpaceNine forever.",
            createdAt: baseEpochMs,
            provider: "google",
          },
        ]);

        const compacted = yield* store.compactIfNeeded(true);
        expect(compacted || summaryRequests > 0).toBe(true);

        const snapshot = yield* store.getSnapshot();
        expect(snapshot.totalMessages).toBe(22);
        expect(snapshot.compactedUpToSeq).toBe(14);
        expect(snapshot.summary).toContain("DeepSpace");
      }).pipe(Effect.provide(makeStoreLayer()));

      // 2. Reload from disk in a fresh store instance and verify memory + deep search
      yield* Effect.gen(function* () {
        const reloaded = yield* RealtimeVoiceConversationStore.RealtimeVoiceConversationStore;
        const snapshot = yield* reloaded.getSnapshot();
        expect(snapshot.totalMessages).toBe(22);
        expect(snapshot.compactedUpToSeq).toBe(14);

        const promptMemory = yield* reloaded.buildPromptMemory();
        expect(promptMemory).toContain("Compacted Long-Term Memory");
        expect(promptMemory).toContain("DeepSpace");
        expect(promptMemory).toContain("Message number 22");

        const searchMatches = yield* reloaded.search("DeepSpaceNine");
        expect(searchMatches.length).toBe(1);
        expect(searchMatches[0]?.id).toBe("turn-1");
      }).pipe(Effect.provide(makeStoreLayer()));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

effectIt.effect("moves advanced creative and code tools from Orb to the Orb subagent toolkit", () =>
  Effect.sync(() => {
    const directNames = new Set(REALTIME_VOICE_TOOLS.map((t) => t.name));
    const subagentNames = new Set(ORB_SUBAGENT_CLIENT_TOOLS.map((t) => t.name));
    const subagentServerNames = new Set(ORB_SUBAGENT_SERVER_TOOLS.map((t) => t.name));

    expect(directNames.has("send_to_mini_orb")).toBe(true);
    expect(directNames.has("read_mini_orb")).toBe(true);
    expect(directNames.has("get_mini_orb_status")).toBe(false);
    expect(directNames.has("interrupt_mini_orb")).toBe(false);
    expect(directNames.has("reset_mini_orb")).toBe(false);
    expect(directNames.has("file_system_issue")).toBe(true);
    expect(directNames.has("list_system_issues")).toBe(true);
    expect(directNames.has("show_visual")).toBe(false);
    expect(directNames.has("draw_on_screen")).toBe(false);
    expect(directNames.has("express_orb")).toBe(false);
    expect(directNames.has("whistle_orb")).toBe(false);
    expect(directNames.has("run_command")).toBe(false);

    expect(subagentNames.has("show_visual")).toBe(true);
    expect(subagentNames.has("draw_on_screen")).toBe(true);
    expect(subagentNames.has("preview_drawing")).toBe(true);
    expect(subagentNames.has("express_orb")).toBe(true);
    expect(subagentNames.has("whistle_orb")).toBe(true);
    expect(subagentNames.has("get_ui_context")).toBe(true);

    // The mini-orb is a coding agent, so it may see what waits on the user but never answer it.
    expect(directNames.has("answer_thread")).toBe(true);
    expect(DIRECT_REALTIME_SERVER_TOOL_NAMES.has("answer_thread")).toBe(true);
    expect(subagentServerNames.has("answer_thread")).toBe(false);
    expect(realtimeVoiceToolsForReach("page").some((t) => t.name === "answer_thread")).toBe(false);
    expect(RealtimeVoiceTools.requiredScopeForRealtimeTool("answer_thread")).toBe(
      AuthOrchestrationOperateScope,
    );
    expect(subagentServerNames.has("brief_threads")).toBe(true);

    expect(subagentServerNames.has("list_projects")).toBe(true);
    expect(subagentServerNames.has("list_threads")).toBe(true);
    expect(subagentServerNames.has("read_thread")).toBe(true);
    expect(subagentServerNames.has("search_orb_history")).toBe(true);
    expect(subagentServerNames.has("file_system_issue")).toBe(true);
    expect(subagentServerNames.has("list_system_issues")).toBe(true);

    // Voice offers every workstream tool the MCP server does, with the same arguments.
    for (const tool of Object.values(DockyardTaskToolkit.tools)) {
      const spoken = REALTIME_VOICE_TOOLS.find(({ name }) => name === tool.name);
      const shape = (schema: unknown) => {
        const { properties = {}, required = [] } = schema as {
          properties?: object;
          required?: ReadonlyArray<string>;
        };
        return { properties: Object.keys(properties).sort(), required: [...required].sort() };
      };
      expect(shape(spoken?.parameters), tool.name).toEqual(shape(Tool.getJsonSchema(tool)));
      expect(DIRECT_REALTIME_SERVER_TOOL_NAMES.has(tool.name)).toBe(true);
      expect(subagentServerNames.has(tool.name)).toBe(true);
    }
    expect(RealtimeVoiceTools.requiredScopeForRealtimeTool("d7_list_workstreams")).toBe(
      AuthOrchestrationReadScope,
    );
    expect(RealtimeVoiceTools.requiredScopeForRealtimeTool("d7_delete_workstream")).toBe(
      AuthOrchestrationOperateScope,
    );
  }),
);

effectIt.effect(
  "gives all Mini-Orb tools directly to Orb and removes delegation tools when Mini-Orb is disabled",
  () =>
    Effect.sync(() => {
      const directAll = realtimeVoiceToolsForReach("machine");
      const names = new Set(directAll.map((t) => t.name));

      expect(names.has("send_to_mini_orb")).toBe(false);
      expect(names.has("read_mini_orb")).toBe(false);

      for (const expectedTool of [
        "show_visual",
        "draw_on_screen",
        "preview_drawing",
        "express_orb",
        "preview_orb_expression",
        "whistle_orb",
        "read_thread",
        "list_files",
        "read_file",
        "search_code",
        "write_file",
        "edit_file",
        "git_status",
        "git_diff",
        "run_command",
      ]) {
        expect(names.has(expectedTool)).toBe(true);
      }

      const setupPayload = buildGeminiLiveSetupPayload({
        model: "gemini-4-live",
        voice: "Puck",
        thinkingLevel: "high",
        miniOrbEnabled: false,
      }) as {
        setup: {
          generationConfig: { thinkingConfig?: { thinkingLevel?: string } };
          systemInstruction: { parts: Array<{ text: string }> };
          tools: Array<{ functionDeclarations?: Array<{ name: string; behavior?: string }> }>;
        };
      };

      expect(setupPayload.setup.generationConfig.thinkingConfig?.thinkingLevel).toBe("HIGH");
      const decls = setupPayload.setup.tools[0]?.functionDeclarations ?? [];
      const declNames = new Set(decls.map((d) => d.name));
      expect(declNames.has("send_to_mini_orb")).toBe(false);
      expect(declNames.has("read_mini_orb")).toBe(false);
      expect(declNames.has("show_visual")).toBe(true);
      expect(declNames.has("draw_on_screen")).toBe(true);
      expect(declNames.has("whistle_orb")).toBe(true);
      expect(declNames.has("run_command")).toBe(true);
      expect(declNames.has("read_thread")).toBe(true);
      expect(decls.every((d) => d.behavior === "NON_BLOCKING")).toBe(true);

      const instructionText = setupPayload.setup.systemInstruction.parts[0]?.text ?? "";
      expect(instructionText).not.toContain("send_to_mini_orb");
      expect(instructionText).toContain("show_visual");
      expect(instructionText).toContain("draw_on_screen");
      expect(instructionText).toContain("read_thread");
    }),
);

effectIt.effect(
  "defaults Orb subagent selection to Claude when available and respects overrides",
  () =>
    Effect.sync(() => {
      const mkProvider = (driver: string, instanceId: string, models: ReadonlyArray<string>) =>
        ({
          driver,
          instanceId,
          displayName: driver,
          enabled: true,
          status: "ready",
          installed: true,
          models: models.map((slug) => ({ slug, name: slug })),
        }) as unknown as import("@t3tools/contracts/server").ServerProvider;

      const codex = mkProvider("codex", "codex", ["gpt-6-astra", "gpt-5.4"]);
      const claude = mkProvider("claudeAgent", "claudeAgent", [
        "claude-haiku-5-5",
        "claude-sonnet-4-6",
        "claude-opus-5-5",
      ]);

      const autoWithClaude = OrbSubagentService.resolveOrbSubagentSelection([codex, claude], null);
      expect(autoWithClaude?.provider.driver).toBe("claudeAgent");
      expect(autoWithClaude?.selection.model).toBe("claude-sonnet-4-6");

      const autoWithoutClaude = OrbSubagentService.resolveOrbSubagentSelection([codex], null);
      expect(autoWithoutClaude?.provider.driver).toBe("codex");
      expect(autoWithoutClaude?.selection.model).toBe("gpt-6-astra");

      const autoCandidates = OrbSubagentService.resolveOrbSubagentCandidates([codex, claude], null);
      expect(autoCandidates.map((c) => `${c.provider.driver}:${c.selection.model}`)).toEqual([
        "claudeAgent:claude-sonnet-4-6",
        "claudeAgent:claude-opus-5-5",
        "codex:gpt-6-astra",
      ]);

      const explicitCodex = OrbSubagentService.resolveOrbSubagentCandidates([codex, claude], {
        instanceId: codex.instanceId,
        model: "gpt-5.4",
      });
      expect(explicitCodex.map((c) => `${c.provider.driver}:${c.selection.model}`)).toEqual([
        "codex:gpt-5.4",
      ]);

      // Unavailable explicit provider must fail closed rather than silently falling through.
      const unavailableExplicit = OrbSubagentService.resolveOrbSubagentCandidates([codex], {
        instanceId: claude.instanceId,
        model: "claude-sonnet-4-6",
      });
      expect(unavailableExplicit).toEqual([]);
    }),
);

effectIt.effect("reads a voice model's blank arguments as unset and refuses unknown ones", () =>
  Effect.gen(function* () {
    const updates: Array<unknown> = [];
    const itemUpdates: Array<unknown> = [];
    const reorders: Array<unknown> = [];
    const moves: Array<unknown> = [];
    const client = {
      updateWorkstream: (workstreamId: string, patch: unknown) =>
        Effect.sync(() => {
          updates.push({ workstreamId, patch });
          return {};
        }),
      updateWorkstreamItem: (workstreamId: string, itemId: string, patch: unknown) =>
        Effect.sync(() => {
          itemUpdates.push({ workstreamId, itemId, patch });
          return {};
        }),
      reorderWorkstreamTasks: (workstreamId: string, payload: unknown) =>
        Effect.sync(() => {
          reorders.push({ workstreamId, payload });
          return {};
        }),
      callThreadTool: (name: string, payload: unknown) =>
        Effect.sync(() => {
          moves.push({ name, payload });
          return {};
        }),
    } as unknown as DockyardTaskClient.DockyardTaskClient["Service"];
    const update = (args: Record<string, unknown>) =>
      runWorkstreamTool(client, "d7_update_workstream", args, {});

    yield* update({ workstreamId: " ws_1 ", title: "", goal: "", status: null, teamSlug: "" });
    expect(updates).toEqual([{ workstreamId: "ws_1", patch: { goal: "", teamSlug: null } }]);

    const refused = yield* Effect.flip(update({ workstreamId: "ws_1", threadId: "thread-1" }));
    expect(refused.code).toBe("invalid_request");
    expect(updates).toHaveLength(1);

    // Blank priority on d7_update_workstream_item must stay unset; explicit "none" clears it.
    yield* runWorkstreamTool(
      client,
      "d7_update_workstream_item",
      { workstreamId: "ws_1", itemId: "wsi_1", status: "done", priority: "" },
      {},
    );
    yield* runWorkstreamTool(
      client,
      "d7_update_workstream_item",
      { workstreamId: "ws_1", itemId: "wsi_1", priority: "none" },
      {},
    );
    expect(itemUpdates).toEqual([
      { workstreamId: "ws_1", itemId: "wsi_1", patch: { status: "done" } },
      { workstreamId: "ws_1", itemId: "wsi_1", patch: { priority: null } },
    ]);

    yield* runWorkstreamTool(
      client,
      "d7_reorder_workstream_tasks",
      { workstreamId: " ws_1 ", taskIds: ["wsi_2", "", "wsi_1"], beforeTaskId: "" },
      {},
    );
    expect(reorders).toEqual([{ workstreamId: "ws_1", payload: { taskIds: ["wsi_2", "wsi_1"] } }]);

    // Cloud-only move works both without an open thread (draft/non-thread page) and with one.
    yield* runWorkstreamTool(
      client,
      "d7_move_workstream_items",
      {
        sourceWorkstreamId: " ws_1 ",
        destinationWorkstreamId: " ws_2 ",
        itemIds: ["wsi_1", "", "wsi_2"],
        onDependencyConflict: "",
      },
      {},
    );
    yield* runWorkstreamTool(
      client,
      "d7_move_workstream_items",
      {
        sourceWorkstreamId: "ws_2",
        destinationWorkstreamId: "ws_1",
        itemIds: ["wsi_1"],
      },
      { threadId: ThreadId.make("thr_voice_1") },
    );
    expect(moves).toEqual([
      {
        name: "d7_move_workstream_items",
        payload: {
          sourceWorkstreamId: "ws_1",
          destinationWorkstreamId: "ws_2",
          itemIds: ["wsi_1", "wsi_2"],
        },
      },
      {
        name: "d7_move_workstream_items",
        payload: {
          sourceWorkstreamId: "ws_2",
          destinationWorkstreamId: "ws_1",
          itemIds: ["wsi_1"],
        },
      },
    ]);

    // Thread-bound cloud tools still require an open thread.
    const watchWithoutThread = yield* Effect.flip(
      runWorkstreamTool(client, "d7_select", { action: "add", workstreamId: "ws_1" }, {}),
    );
    expect(watchWithoutThread.code).toBe("invalid_request");
  }),
);
