import { NodeHttpServer } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { McpSchema, McpServer } from "effect/ai";
import {
  HttpBody,
  HttpClient,
  HttpRouter,
  HttpServer,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";

import * as ServerSettings from "../../../serverSettings.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpSessionRegistry from "../../McpSessionRegistry.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";

const WORKSTREAM_TOOL_NAMES = [
  "workstream_add_note",
  "workstream_attach_thread",
  "workstream_create",
  "workstream_get",
  "workstream_list",
  "workstream_spawn_track",
  "workstream_split",
  "workstream_update",
  "workstream_upsert_check",
  "workstream_upsert_task",
] as const;

const environmentId = EnvironmentId.make("env-workstream-test");
const threadId = ThreadId.make("thread-workstream-test");
const planThreadId = ThreadId.make("thread-workstream-plan");
const narrowedThreadId = ThreadId.make("thread-workstream-narrowed");

const makeThreadScope = (id: ThreadId): McpInvocationContext.McpThreadInvocationScope => ({
  environmentId,
  requestNamespace: `workstream-session:${id}`,
  thread: {
    threadId: id,
    providerSessionId: `workstream-session:${id}`,
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
});

const threadScope = makeThreadScope(threadId);
const planThreadScope = makeThreadScope(planThreadId);
const narrowedThreadScope = makeThreadScope(narrowedThreadId);

const workstreamTestThreadsLayer = McpToolAccessTestkit.liveThreadsLayerWith((id) =>
  id === planThreadId
    ? McpToolAccessTestkit.liveThreadShell(id, { interactionMode: "plan" })
    : id === narrowedThreadId
      ? McpToolAccessTestkit.liveThreadShell(id, { runtimeMode: "auto" })
      : McpToolAccessTestkit.liveThreadShell(id),
);

const readOnlyClientScope: McpInvocationContext.McpInvocationScope = {
  environmentId,
  requestNamespace: "client:read-only",
  thread: undefined,
  client: {
    sessionId: "client-ro",
    label: "Read-only client",
    access: "read-only",
  },
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "workstream-test", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "workstream-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

interface EnvSnapshot {
  readonly prevUrl: string | undefined;
  readonly prevToken: string | undefined;
}

function applyDistributedEnv(delegateUrl: string | undefined, token?: string): EnvSnapshot {
  const prevUrl = process.env.T3CODE_DISTRIBUTED_DELEGATE_URL;
  const prevToken = process.env.T3CODE_DISTRIBUTED_TOKEN;
  if (delegateUrl === undefined) {
    delete process.env.T3CODE_DISTRIBUTED_DELEGATE_URL;
  } else {
    process.env.T3CODE_DISTRIBUTED_DELEGATE_URL = delegateUrl;
  }
  if (token === undefined) {
    delete process.env.T3CODE_DISTRIBUTED_TOKEN;
  } else {
    process.env.T3CODE_DISTRIBUTED_TOKEN = token;
  }
  return { prevUrl, prevToken };
}

function restoreDistributedEnv({ prevUrl, prevToken }: EnvSnapshot): void {
  if (prevUrl === undefined) {
    delete process.env.T3CODE_DISTRIBUTED_DELEGATE_URL;
  } else {
    process.env.T3CODE_DISTRIBUTED_DELEGATE_URL = prevUrl;
  }
  if (prevToken === undefined) {
    delete process.env.T3CODE_DISTRIBUTED_TOKEN;
  } else {
    process.env.T3CODE_DISTRIBUTED_TOKEN = prevToken;
  }
}

const withDistributedEnv = (delegateUrl: string | undefined, token?: string) =>
  Effect.acquireRelease(
    Effect.sync(() => applyDistributedEnv(delegateUrl, token)),
    (snapshot) => Effect.sync(() => restoreDistributedEnv(snapshot)),
  );

interface CapturedBrokerRequest {
  readonly method: string;
  readonly url: string;
  readonly authorization: string | undefined;
  readonly body: unknown;
}

const layerSandboxSessionRegistry = Layer.succeed(
  McpSessionRegistry.McpSessionRegistry,
  McpSessionRegistry.McpSessionRegistry.of({
    issue: () => Effect.die("unused"),
    resolve: (token) => Effect.succeed(token === "sandbox-token" ? threadScope : undefined),
    touch: () => Effect.void,
    revokeProviderSession: () => Effect.void,
    revokeThread: () => Effect.void,
    revokeAll: Effect.void,
  }),
);

const parseToolResultJson = (result: McpSchema.CallToolResult): unknown => {
  const first = result.content[0];
  return first?.type === "text" ? JSON.parse(first.text) : undefined;
};

it.effect(
  "hides workstream tools outside distributed sandbox mode and serves all 10 under the 8 KB deferred-proxy budget when enabled",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const serverLayer = McpHttpServer.layerMcpTransport(
          Layer.mergeAll(McpHttpServer.layerWorkstreamToolkit, McpHttpServer.layerToolSearch),
        ).pipe(
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
          Layer.provide(layerSandboxSessionRegistry),
        );
        yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
          Layer.build,
        );
        const httpClient = yield* HttpClient.HttpClient;

        const openSession = (exposure?: "deferred-proxy") =>
          Effect.gen(function* () {
            const headers = {
              accept: "application/json, text/event-stream",
              authorization: "Bearer sandbox-token",
              ...(exposure ? { "t3-tool-exposure": exposure } : {}),
            };
            const init = yield* httpClient.post("/mcp", {
              headers,
              body: HttpBody.text(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: 1,
                  method: "initialize",
                  params: {
                    protocolVersion: "2025-06-18",
                    capabilities: {},
                    clientInfo: { name: "probe", version: "1.0.0" },
                  },
                }),
                "application/json",
              ),
            });
            const rpc = (method: string, params: object) =>
              httpClient
                .post("/mcp", {
                  headers: {
                    ...headers,
                    "mcp-session-id": init.headers["mcp-session-id"]!,
                    "mcp-protocol-version": "2025-06-18",
                  },
                  body: HttpBody.text(
                    JSON.stringify({ jsonrpc: "2.0", id: 2, method, params }),
                    "application/json",
                  ),
                })
                .pipe(
                  Effect.flatMap((response) => response.text),
                  Effect.map((text): unknown =>
                    text
                      .split("\n")
                      .filter((line) => line.startsWith("data: ") || line.startsWith("{"))
                      .map((line) => JSON.parse(line.replace(/^data: /u, "")) as { id?: number })
                      .find((message) => message.id === 2),
                  ),
                );
            return {
              listTools: () =>
                rpc("tools/list", {}).pipe(
                  Effect.map((body) =>
                    (body as { result: { tools: ReadonlyArray<{ name: string }> } }).result.tools
                      .map((entry) => entry.name)
                      .sort(),
                  ),
                ),
              call: (name: string, args: object) =>
                rpc("tools/call", { name, arguments: args }).pipe(
                  Effect.map(
                    (body) =>
                      body as {
                        readonly result?: {
                          readonly isError?: boolean;
                          readonly structuredContent?: unknown;
                        };
                        readonly error?: { readonly message: string };
                      },
                  ),
                ),
            };
          });

        const direct = yield* openSession();
        const proxying = yield* openSession("deferred-proxy");

        // Local/desktop/self-hosted: unset T3CODE_DISTRIBUTED_DELEGATE_URL hides all 10 tools.
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* withDistributedEnv(undefined);
            expect(yield* direct.listTools()).toEqual([]);
            const searchOff = yield* proxying.call("tool_search", { query: "workstream" });
            expect(searchOff.result?.structuredContent).toEqual({ tools: [] });
          }),
        );

        // Distributed sandbox mode: all 10 tools appear and fit inside MAX_PROXY_SCHEMA_BYTES (8,000 B).
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* withDistributedEnv("http://127.0.0.1:1/_sandbox-broker/orchestrator");
            expect(yield* direct.listTools()).toEqual([...WORKSTREAM_TOOL_NAMES]);

            const searchOn = yield* proxying.call("tool_search", { query: "workstream" });
            const payload = searchOn.result?.structuredContent as {
              readonly tools: ReadonlyArray<{
                readonly name: string;
                readonly description: string;
                readonly inputSchema?: {
                  readonly type?: string;
                  readonly properties?: Record<string, unknown>;
                };
              }>;
            };
            expect(payload.tools.map((tool) => tool.name).sort()).toEqual([
              ...WORKSTREAM_TOOL_NAMES,
            ]);
            for (const tool of payload.tools) {
              expect(tool.inputSchema, tool.name).toMatchObject({ type: "object" });
            }
            const totalBytes = Buffer.byteLength(JSON.stringify(payload), "utf8");
            expect(totalBytes).toBeLessThanOrEqual(8_000);

            const byName = new Map(payload.tools.map((tool) => [tool.name, tool]));
            const nullableString = { anyOf: [{ type: "string" }, { type: "null" }] };
            expect(byName.get("workstream_list")?.inputSchema?.properties).toMatchObject({
              teamSlug: { type: "string", description: expect.any(String) },
            });
            expect(byName.get("workstream_create")?.inputSchema?.properties).toMatchObject({
              defaultBranch: nullableString,
              projectId: nullableString,
              teamSlug: { ...nullableString, description: expect.any(String) },
              teamId: { ...nullableString, description: expect.any(String) },
              attachCurrentThread: { type: "boolean", description: expect.any(String) },
            });
            expect(byName.get("workstream_update")?.inputSchema?.properties).toMatchObject({
              defaultBranch: nullableString,
              projectId: nullableString,
              teamSlug: { ...nullableString, description: expect.any(String) },
              teamId: { ...nullableString, description: expect.any(String) },
              deleteItemIds: { type: "array", description: expect.any(String) },
            });
            expect(byName.get("workstream_attach_thread")?.inputSchema?.properties).toMatchObject({
              workstreamId: { ...nullableString, description: expect.any(String) },
              threadId: nullableString,
            });
            expect(byName.get("workstream_upsert_task")?.inputSchema?.properties).toMatchObject({
              title: { type: "string", description: expect.any(String) },
              evidence: nullableString,
              threadId: nullableString,
            });
            expect(byName.get("workstream_upsert_check")?.inputSchema?.properties).toMatchObject({
              title: { type: "string", description: expect.any(String) },
              evidence: nullableString,
            });
            expect(byName.get("workstream_add_note")?.inputSchema?.properties).toMatchObject({
              title: { type: "string", description: expect.any(String) },
              evidence: nullableString,
            });
            expect(byName.get("workstream_split")?.inputSchema?.properties).toMatchObject({
              sourceWorkstreamId: { type: "string" },
              workstreamId: { type: "string", description: expect.any(String) },
              sourcePatch: { type: "object", description: expect.any(String) },
              splits: {
                type: "array",
                items: {
                  properties: {
                    teamSlug: { type: "string" },
                    teamId: { type: "string" },
                    keepInSource: { type: "boolean", description: expect.any(String) },
                  },
                },
              },
            });
          }),
        );
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "forwards all 10 workstream tools to exact broker paths, query params, and payloads and surfaces broker errors cleanly",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const requests: Array<CapturedBrokerRequest> = [];
        let nextReply: { readonly status: number; readonly body: unknown } = {
          status: 200,
          body: { ok: true },
        };

        const brokerHandler = Effect.gen(function* () {
          const req = yield* HttpServerRequest.HttpServerRequest;
          const body =
            req.method === "POST"
              ? yield* req.json.pipe(Effect.orElseSucceed(() => undefined))
              : undefined;
          requests.push({
            method: req.method,
            url: req.url,
            authorization: req.headers.authorization,
            body,
          });
          return HttpServerResponse.jsonUnsafe(nextReply.body, { status: nextReply.status });
        });

        const brokerRoutes = Layer.mergeAll(
          HttpRouter.add("GET", "/_sandbox-broker/orchestrator/workstreams", brokerHandler),
          HttpRouter.add("GET", "/_sandbox-broker/orchestrator/workstream", brokerHandler),
          HttpRouter.add("POST", "/_sandbox-broker/orchestrator/workstream/*", brokerHandler),
        );
        yield* HttpRouter.serve(brokerRoutes, { disableListenLog: true, disableLogger: true }).pipe(
          Layer.build,
        );
        const port = new URL(HttpServer.formatAddress((yield* HttpServer.HttpServer).address)).port;
        yield* withDistributedEnv(
          `http://127.0.0.1:${port}/_sandbox-broker/orchestrator`,
          "broker-secret-token",
        );

        const server = yield* McpServer.McpServer;
        const call = (
          name: string,
          args: Record<string, unknown>,
          scope: McpInvocationContext.McpInvocationScope = threadScope,
        ) =>
          server
            .callTool({ name, arguments: args })
            .pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
              Effect.provideService(McpSchema.McpServerClient, mcpClient),
            );

        // 1. workstream_list (no status, then with status)
        nextReply = { status: 200, body: { workstreams: [], currentWorkstreamId: null } };
        const listAll = yield* call("workstream_list", {});
        expect(listAll.isError).toBe(false);
        expect(parseToolResultJson(listAll)).toEqual({
          workstreams: [],
          currentWorkstreamId: null,
        });

        const listActive = yield* call("workstream_list", {
          status: "active",
          teamSlug: "core-eng",
        });
        expect(listActive.isError).toBe(false);

        const listTeamEncoded = yield* call("workstream_list", { teamSlug: "core eng/1" });
        expect(listTeamEncoded.isError).toBe(false);

        // 2. workstream_get (default, then explicit workstreamId)
        nextReply = { status: 200, body: { workstream: { id: "ws-1" } } };
        expect((yield* call("workstream_get", {})).isError).toBe(false);
        expect((yield* call("workstream_get", { workstreamId: "ws/2" })).isError).toBe(false);

        // 3. workstream_create (default attachCurrentThread: true, and explicit false)
        nextReply = { status: 201, body: { workstream: { id: "ws-new" } } };
        expect(
          (yield* call("workstream_create", {
            title: "Launch Workstreams",
            goal: "Ship 10 tools",
            template: "feature",
            defaultBranch: null,
            initialTasks: ["Wire tools", { title: "Add tests", status: "in_progress" }],
            initialChecks: ["Check passes", { title: "Zero warnings", body: "vp run check" }],
          })).isError,
        ).toBe(false);
        expect(
          (yield* call("workstream_create", {
            title: "Detached Stream",
            teamSlug: "core-eng",
            teamId: "team-123",
            attachCurrentThread: false,
          })).isError,
        ).toBe(false);

        // 4. workstream_update (set, then clear with null and "")
        nextReply = { status: 200, body: { ok: true } };
        expect(
          (yield* call("workstream_update", {
            workstreamId: "ws-1",
            status: "paused",
            defaultBranch: "main",
            teamSlug: "platform",
            teamId: "team-456",
            deleteItemIds: ["item-1", "item-2"],
          })).isError,
        ).toBe(false);
        expect(
          (yield* call("workstream_update", {
            workstreamId: "ws-1",
            teamSlug: null,
            teamId: "",
          })).isError,
        ).toBe(false);

        // 5. workstream_attach_thread (null detaches)
        expect(
          (yield* call("workstream_attach_thread", { workstreamId: null, threadId: "t-9" }))
            .isError,
        ).toBe(false);

        // 6. workstream_upsert_task
        expect(
          (yield* call("workstream_upsert_task", {
            workstreamId: "ws-1",
            id: "task-1",
            title: "Implement toolkit",
            status: "done",
            evidence: "tests green",
            linkCurrentThread: true,
          })).isError,
        ).toBe(false);

        // 7. workstream_upsert_check
        expect(
          (yield* call("workstream_upsert_check", {
            title: "Schema budget",
            status: "passing",
            evidence: "under 8KB",
          })).isError,
        ).toBe(false);

        // 8. workstream_add_note
        expect(
          (yield* call("workstream_add_note", {
            id: "note-1",
            title: "Handoff",
            body: "Ready for review",
            evidence: null,
          })).isError,
        ).toBe(false);

        // 9. workstream_spawn_track
        expect(
          (yield* call("workstream_spawn_track", {
            workstreamId: "ws-1",
            title: "Docs track",
            prompt: "Update docs",
            branch: "feat/docs",
            taskId: "task-2",
          })).isError,
        ).toBe(false);

        // 10. workstream_split (sourceWorkstreamId, then workstreamId alias)
        expect(
          (yield* call("workstream_split", {
            sourceWorkstreamId: "ws-1",
            splits: [
              {
                title: "Backend slice",
                teamSlug: "core-eng",
                teamId: "team-123",
                itemIds: ["item-a"],
                threadIds: ["t-1"],
                keepInSource: false,
              },
            ],
            sourcePatch: { status: "archived" },
            note: "Split by subsystem",
          })).isError,
        ).toBe(false);
        expect(
          (yield* call("workstream_split", {
            workstreamId: "ws-alias",
            splits: [{ title: "Frontend slice", teamSlug: null, teamId: "" }],
          })).isError,
        ).toBe(false);

        expect(requests).toEqual([
          {
            method: "GET",
            url: `/_sandbox-broker/orchestrator/workstreams?callerThreadId=${threadId}`,
            authorization: "Bearer broker-secret-token",
            body: undefined,
          },
          {
            method: "GET",
            url: `/_sandbox-broker/orchestrator/workstreams?status=active&teamSlug=core-eng&callerThreadId=${threadId}`,
            authorization: "Bearer broker-secret-token",
            body: undefined,
          },
          {
            method: "GET",
            url: `/_sandbox-broker/orchestrator/workstreams?teamSlug=core%20eng%2F1&callerThreadId=${threadId}`,
            authorization: "Bearer broker-secret-token",
            body: undefined,
          },
          {
            method: "GET",
            url: `/_sandbox-broker/orchestrator/workstream?callerThreadId=${threadId}`,
            authorization: "Bearer broker-secret-token",
            body: undefined,
          },
          {
            method: "GET",
            url: `/_sandbox-broker/orchestrator/workstream?workstreamId=ws%2F2&callerThreadId=${threadId}`,
            authorization: "Bearer broker-secret-token",
            body: undefined,
          },
          {
            method: "POST",
            url: "/_sandbox-broker/orchestrator/workstream/create",
            authorization: "Bearer broker-secret-token",
            body: {
              title: "Launch Workstreams",
              goal: "Ship 10 tools",
              template: "feature",
              defaultBranch: null,
              initialTasks: ["Wire tools", { title: "Add tests", status: "in_progress" }],
              initialChecks: ["Check passes", { title: "Zero warnings", body: "vp run check" }],
              attachCurrentThread: true,
              callerThreadId: threadId,
            },
          },
          {
            method: "POST",
            url: "/_sandbox-broker/orchestrator/workstream/create",
            authorization: "Bearer broker-secret-token",
            body: {
              title: "Detached Stream",
              teamSlug: "core-eng",
              teamId: "team-123",
              attachCurrentThread: false,
              callerThreadId: threadId,
            },
          },
          {
            method: "POST",
            url: "/_sandbox-broker/orchestrator/workstream/update",
            authorization: "Bearer broker-secret-token",
            body: {
              workstreamId: "ws-1",
              status: "paused",
              defaultBranch: "main",
              teamSlug: "platform",
              teamId: "team-456",
              deleteItemIds: ["item-1", "item-2"],
              callerThreadId: threadId,
            },
          },
          {
            method: "POST",
            url: "/_sandbox-broker/orchestrator/workstream/update",
            authorization: "Bearer broker-secret-token",
            body: {
              workstreamId: "ws-1",
              teamSlug: null,
              teamId: "",
              callerThreadId: threadId,
            },
          },
          {
            method: "POST",
            url: "/_sandbox-broker/orchestrator/workstream/attach-thread",
            authorization: "Bearer broker-secret-token",
            body: {
              workstreamId: null,
              threadId: "t-9",
              callerThreadId: threadId,
            },
          },
          {
            method: "POST",
            url: "/_sandbox-broker/orchestrator/workstream/task",
            authorization: "Bearer broker-secret-token",
            body: {
              workstreamId: "ws-1",
              id: "task-1",
              title: "Implement toolkit",
              status: "done",
              evidence: "tests green",
              linkCurrentThread: true,
              callerThreadId: threadId,
            },
          },
          {
            method: "POST",
            url: "/_sandbox-broker/orchestrator/workstream/check",
            authorization: "Bearer broker-secret-token",
            body: {
              title: "Schema budget",
              status: "passing",
              evidence: "under 8KB",
              callerThreadId: threadId,
            },
          },
          {
            method: "POST",
            url: "/_sandbox-broker/orchestrator/workstream/note",
            authorization: "Bearer broker-secret-token",
            body: {
              id: "note-1",
              title: "Handoff",
              body: "Ready for review",
              evidence: null,
              callerThreadId: threadId,
            },
          },
          {
            method: "POST",
            url: "/_sandbox-broker/orchestrator/workstream/spawn-track",
            authorization: "Bearer broker-secret-token",
            body: {
              workstreamId: "ws-1",
              title: "Docs track",
              prompt: "Update docs",
              branch: "feat/docs",
              taskId: "task-2",
              callerThreadId: threadId,
            },
          },
          {
            method: "POST",
            url: "/_sandbox-broker/orchestrator/workstream/split",
            authorization: "Bearer broker-secret-token",
            body: {
              sourceWorkstreamId: "ws-1",
              splits: [
                {
                  title: "Backend slice",
                  teamSlug: "core-eng",
                  teamId: "team-123",
                  itemIds: ["item-a"],
                  threadIds: ["t-1"],
                  keepInSource: false,
                },
              ],
              sourcePatch: { status: "archived" },
              note: "Split by subsystem",
              callerThreadId: threadId,
            },
          },
          {
            method: "POST",
            url: "/_sandbox-broker/orchestrator/workstream/split",
            authorization: "Bearer broker-secret-token",
            body: {
              workstreamId: "ws-alias",
              sourceWorkstreamId: "ws-alias",
              splits: [{ title: "Frontend slice", teamSlug: null, teamId: "" }],
              callerThreadId: threadId,
            },
          },
        ]);

        // Broker HTTP error statuses map cleanly to OrchestratorMcpFailure.
        nextReply = { status: 400, body: { error: "title is required" } };
        const badReq = yield* call("workstream_update", { title: "" });
        expect(badReq.isError).toBe(true);
        expect(parseToolResultJson(badReq)).toMatchObject({
          _tag: "OrchestratorMcpFailure",
          code: "invalid_request",
          message: "title is required",
        });

        nextReply = { status: 403, body: { error: "Thread outside org" } };
        const forbidden = yield* call("workstream_attach_thread", { workstreamId: "ws-9" });
        expect(forbidden.isError).toBe(true);
        expect(parseToolResultJson(forbidden)).toMatchObject({
          _tag: "OrchestratorMcpFailure",
          code: "capability_denied",
          message: "Thread outside org",
        });

        nextReply = { status: 404, body: { error: "This thread is not part of a Workstream." } };
        const notFound = yield* call("workstream_get", {});
        expect(notFound.isError).toBe(true);
        expect(parseToolResultJson(notFound)).toMatchObject({
          _tag: "OrchestratorMcpFailure",
          code: "orchestration_error",
          message: "This thread is not part of a Workstream.",
        });

        // Read-only client may read workstreams (without callerThreadId), but writes are refused.
        nextReply = { status: 200, body: { workstreams: [] } };
        const roRead = yield* call("workstream_list", {}, readOnlyClientScope);
        expect(roRead.isError).toBe(false);
        expect(requests.at(-1)?.url).toBe("/_sandbox-broker/orchestrator/workstreams");
        const countBeforeWrite = requests.length;
        const roWrite = yield* call("workstream_create", { title: "Blocked" }, readOnlyClientScope);
        expect(roWrite.isError).toBe(true);
        expect(parseToolResultJson(roWrite)).toMatchObject({
          _tag: "OrchestratorMcpFailure",
          code: "capability_denied",
        });
        expect(requests.length).toBe(countBeforeWrite);

        // Plan-mode and narrowed threads cannot bypass mode limits via workstream_spawn_track.
        for (const restrictedScope of [planThreadScope, narrowedThreadScope]) {
          const deniedSpawn = yield* call(
            "workstream_spawn_track",
            { title: "Bypass track", prompt: "Run shell" },
            restrictedScope,
          );
          expect(deniedSpawn.isError).toBe(true);
          expect(parseToolResultJson(deniedSpawn)).toMatchObject({
            _tag: "OrchestratorMcpFailure",
            code: "capability_denied",
          });
        }
        expect(requests.length).toBe(countBeforeWrite);
      }),
    ).pipe(
      Effect.provide(
        McpHttpServer.layerWorkstreamToolkit.pipe(
          Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
          Layer.provide(workstreamTestThreadsLayer),
          Layer.provideMerge(NodeHttpServer.layerTest),
        ),
      ),
    ),
);
