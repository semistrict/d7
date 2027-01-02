import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodePath from "@effect/platform-node/NodePath";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ComposerContextId } from "@t3tools/contracts/composerContext";
import { TRANSACT_TOOL_NAME } from "@t3tools/contracts/dockyardProtocol";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import type {
  OrchestrationV2RuntimeRequest,
  OrchestrationV2ThreadShell,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { Project } from "@t3tools/contracts/project";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { UserQuestionId, type UserQuestionRecord } from "@t3tools/contracts/userQuestion";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpRouter from "effect/http/HttpRouter";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as McpToolAccessTestkit from "../mcp/McpToolAccess.testkit.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as UserQuestions from "../questions/UserQuestions.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { CallingThread } from "./dockyardApi.ts";
import * as DockyardLink from "./DockyardLink.ts";
import * as DockyardTaskClient from "./DockyardTaskClient.ts";
import {
  formatReviewUserGuidance,
  MAX_USER_GUIDANCE_BYTES,
  utf8ByteLength,
} from "./reviewUserGuidance.ts";

const EPOCH = DateTime.makeUnsafe("2026-12-21T05:00:00.000Z");
const TEST_ENV_ID = EnvironmentId.make("env-d7-test");
const TEST_THREAD_ID = ThreadId.make("thread-d7-test");
const TEST_PROJECT_ID = ProjectId.make("project-d7-test");
const TEST_INSTANCE_ID = ProviderInstanceId.make("codex");
const TOOLS_URL = "https://d7.example.test/api/dockyard/thread-tools";

interface RecordedRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: unknown;
}

const makeThreadShell = (
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell => ({
  ...McpToolAccessTestkit.liveThreadShell(TEST_THREAD_ID, {
    activeRunId: RunId.make("run-d7-test"),
  }),
  projectId: TEST_PROJECT_ID,
  title: "Investigate checkout flake",
  modelSelection: {
    instanceId: TEST_INSTANCE_ID,
    model: "gpt-6.3-astra",
    options: [{ id: "reasoningEffort", value: "high" }],
  },
  worktreePath: "/repo/worktrees/feature-a",
  ...overrides,
});

const makeCredentials = (): DockyardLink.DockyardMachineCredentials => ({
  origin: "https://d7.example.test",
  key: "machine-secret-key",
  environmentId: TEST_ENV_ID,
});

const decodeRequestBody = (request: HttpClientRequest.HttpClientRequest): unknown => {
  if (request.body._tag === "Uint8Array") {
    const text = Buffer.from(request.body.body).toString("utf8");
    return text.length > 0 ? JSON.parse(text) : undefined;
  }
  return undefined;
};

const makeMockHttpClient = (
  handler: (req: RecordedRequest) => { readonly status: number; readonly body: unknown },
) => {
  const requests: Array<RecordedRequest> = [];
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      const headers = Object.fromEntries(
        Object.entries(request.headers).map(([key, value]) => [key.toLowerCase(), value]),
      );
      const recorded: RecordedRequest = {
        method: request.method,
        url: request.url,
        headers,
        body: decodeRequestBody(request),
      };
      requests.push(recorded);
      const reply = handler(recorded);
      return HttpClientResponse.fromWeb(
        request,
        new Response(JSON.stringify(reply.body), {
          status: reply.status,
          headers: { "content-type": "application/json" },
        }),
      );
    }),
  );
  return { requests, layer: Layer.succeed(HttpClient.HttpClient, client) };
};

const makeGitDriverLayer = (
  execute: (
    args: ReadonlyArray<string>,
    cwd: string,
  ) => {
    readonly exitCode: number;
    readonly stdout: string;
  },
) =>
  Layer.succeed(
    GitVcsDriver.GitVcsDriver,
    GitVcsDriver.GitVcsDriver.of({
      execute: (input: GitVcsDriver.ExecuteGitInput) =>
        Effect.sync(() => {
          const out = execute(input.args, input.cwd);
          return {
            exitCode: ChildProcessSpawner.ExitCode(out.exitCode),
            stdout: out.stdout,
            stderr: "",
            stdoutTruncated: false,
            stderrTruncated: false,
          };
        }),
    } as unknown as GitVcsDriver.GitVcsDriver["Service"]),
  );

const linkLayer = (credentials: Effect.Effect<DockyardLink.DockyardMachineCredentials | null>) =>
  Layer.succeed(
    DockyardLink.DockyardLink,
    DockyardLink.DockyardLink.of({
      command: () => Effect.succeed({ status: "idle", origin: "https://d7.example.test" }),
      credentials,
      prepareBrowserLogin: Effect.succeed(null),
      completeBrowserLogin: () =>
        Effect.succeed({ status: "idle", origin: "https://d7.example.test" }),
    }),
  );

const environmentLayer = Layer.succeed(
  ServerEnvironment.ServerEnvironment,
  ServerEnvironment.ServerEnvironment.of({
    getEnvironmentId: Effect.succeed(TEST_ENV_ID),
    getDescriptor: Effect.succeed({
      environmentId: TEST_ENV_ID,
      label: "ramon-mbp",
    } as unknown as ExecutionEnvironmentDescriptor),
  }),
);

/** Runs one tool call from the test thread and returns what the cloud was sent. */
const callFromThread = Effect.fn(function* (
  code: string,
  options: {
    readonly threads?: ReadonlyArray<OrchestrationV2ThreadShell>;
    readonly reply?: object;
    readonly dispatched?: Array<unknown>;
    readonly limit?: DockyardTaskClient.ThreadToolCallOptions["limit"];
  } = {},
) {
  const threads = options.threads ?? [makeThreadShell()];
  const git: Array<string> = [];
  const http = makeMockHttpClient(() => ({ status: 200, body: options.reply ?? { result: null } }));
  const layer = DockyardTaskClient.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        NodePath.layer,
        http.layer,
        linkLayer(Effect.succeed(makeCredentials())),
        environmentLayer,
        Layer.succeed(
          Orchestrator.OrchestratorV2,
          Orchestrator.OrchestratorV2.of({
            getThreadShell: (threadId: ThreadId) =>
              Effect.succeed(threads.find(({ id }) => id === threadId) ?? null),
            dispatch: (command: unknown) =>
              Effect.sync(() => {
                options.dispatched?.push(command);
                return { sequence: 1 };
              }),
          } as unknown as Orchestrator.OrchestratorV2["Service"]),
        ),
        Layer.succeed(
          ProjectService.ProjectService,
          ProjectService.ProjectService.of({
            getById: () =>
              Effect.succeedSome({ id: TEST_PROJECT_ID, workspaceRoot: "/repo/main" } as Project),
          } as unknown as ProjectService.ProjectService["Service"]),
        ),
        makeGitDriverLayer(([command]) => {
          git.push(command!);
          const stdout =
            command === "status"
              ? PORCELAIN
              : command === "remote"
                ? "https://ghp_secret_token@github.com/semistrict/d7.git\n"
                : command === "merge-base"
                  ? "base123\n"
                  : "";
          return { exitCode: stdout ? 0 : 1, stdout };
        }),
      ),
    ),
  );
  const result = yield* Effect.gen(function* () {
    const client = yield* DockyardTaskClient.DockyardTaskClient;
    return yield* client.callThreadTool(
      TRANSACT_TOOL_NAME,
      { code },
      {
        provenance: client.collectContextProvenance({
          threadId: TEST_THREAD_ID,
          agentProvider: "codex",
        }),
        limit: options.limit,
      },
    );
  }).pipe(Effect.provideService(CallingThread, TEST_THREAD_ID), Effect.provide(layer));
  expect(http.requests).toHaveLength(1);
  const request = http.requests[0]!;
  return {
    result,
    git,
    request,
    context: (request.body as { readonly context: Record<string, unknown> }).context,
  };
});

const PORCELAIN = [
  "# branch.oid 0123456789abcdef0123456789abcdef01234567",
  "# branch.head feat/workstream-tasks",
  "# branch.upstream origin/feat/workstream-tasks",
  "# branch.ab +2 -1",
  "1 M. N... 100644 100644 100644 aaa bbb apps/server/src/cloud/DockyardTaskClient.ts",
  "1 .M N... 100644 100644 100644 aaa bbb apps/server/src/mcp/McpHttpServer.ts",
  "? notes.md",
  "",
].join("\0");

it.effect("sends code with only the local facts it may need", () =>
  Effect.gen(function* () {
    const read = yield* callFromThread("async (d7) => d7.workstreams.list()");
    expect(read.request).toMatchObject({
      method: "POST",
      url: TOOLS_URL,
      headers: {
        authorization: "D7-Machine machine-secret-key",
        "x-d7-thread-id": TEST_THREAD_ID,
        "x-d7-environment-id": TEST_ENV_ID,
      },
      body: { name: "d7_transact", arguments: { code: "async (d7) => d7.workstreams.list()" } },
    });
    expect(read.context).toEqual({ model: "gpt-6.3-astra", localProjectId: TEST_PROJECT_ID });
    expect(read.git).toEqual([]);

    const filing = yield* callFromThread(
      'async (d7) => d7.workstreams.get("ws_1").addItem({ kind: "task" })',
    );
    expect(filing.context.provenance).toEqual({
      filedByKind: "agent",
      agent: expect.objectContaining({ provider: "codex" }),
      source: {
        threadId: TEST_THREAD_ID,
        environmentId: TEST_ENV_ID,
        machineLabel: "ramon-mbp",
        threadTitle: "Investigate checkout flake",
        turnId: "run-d7-test",
      },
      checkouts: [
        {
          path: "/repo/worktrees/feature-a",
          repoFullName: "semistrict/d7",
          remoteUrl: "https://github.com/semistrict/d7.git",
          branch: "feat/workstream-tasks",
          headSha: "0123456789abcdef0123456789abcdef01234567",
          upstreamBranch: "origin/feat/workstream-tasks",
          aheadCount: 2,
          behindCount: 1,
          isDirty: true,
          stagedCount: 1,
          unstagedCount: 1,
          untrackedCount: 1,
          dirtyFiles: [
            "apps/server/src/cloud/DockyardTaskClient.ts",
            "apps/server/src/mcp/McpHttpServer.ts",
            "notes.md",
          ],
          isWorktree: false,
        },
      ],
    });

    const review = yield* callFromThread('async (d7) => d7.reviews.request({ title: "Check" })');
    expect(review.context.checkout).toEqual({
      repo: "https://github.com/semistrict/d7.git",
      branch: "feat/workstream-tasks",
      head: "0123456789abcdef0123456789abcdef01234567",
      base: "base123",
    });
  }),
);

it.effect("describes this machine's threads that the code names, so they can be linked", () =>
  Effect.gen(function* () {
    const cart = makeThreadShell({
      id: ThreadId.make("thread-cart"),
      title: "Fix the cart",
      branch: "fix/cart",
    });
    const { context } = yield* callFromThread(
      `async (d7) => d7.workstreams.get("ws_1").linkThreads({ threadIds: ["thread-cart", 'thread-elsewhere'] })`,
      { threads: [makeThreadShell({ branch: "feat/a" }), cart] },
    );
    expect(context.threads).toEqual([
      {
        threadId: TEST_THREAD_ID,
        environmentId: TEST_ENV_ID,
        title: "Investigate checkout flake",
        branch: "feat/a",
      },
      {
        threadId: "thread-cart",
        environmentId: TEST_ENV_ID,
        title: "Fix the cart",
        branch: "fix/cart",
      },
    ]);
  }),
);

it.effect("keeps what the cloud tells the machine from the agent, and acts on it", () =>
  Effect.gen(function* () {
    const reply = {
      result: { ok: true },
      machine: {
        createdWorkstreamIds: ["ws_new"],
        coordinating: {
          workstreamId: "ws_sec",
          title: "Security Minder",
          description: "",
          avatarSeed: "workstream-coordinator:ws_sec",
        },
      },
    };
    const coordinate = Effect.fn(function* (shell: Partial<OrchestrationV2ThreadShell>) {
      const dispatched: Array<unknown> = [];
      const { result } = yield* callFromThread("async (d7) => 1", {
        reply,
        dispatched,
        threads: [makeThreadShell(shell)],
      });
      expect(result).toEqual({ reply: { result: { ok: true } }, createdWorkstreamIds: ["ws_new"] });
      return dispatched;
    });
    expect(yield* coordinate({ title: "Guard the gate" })).toMatchObject([
      {
        type: "thread.persistent-identity.set",
        threadId: TEST_THREAD_ID,
        persistentIdentity: {
          name: "Guard the gate",
          description:
            'Coordinates workstream "Security Minder" (ws_sec): keeps tasks, checks, notes, and linked thread states accurate and drives work forward.',
          avatarSeed: "workstream-coordinator:ws_sec",
        },
      },
    ]);
    expect(yield* coordinate({ title: "New thread" })).toMatchObject([
      { persistentIdentity: { name: "Security Minder Coordinator" } },
    ]);
    const persistentIdentity = { name: "Bouncer" as never, description: "Owns bugs." as never };
    expect(yield* coordinate({ persistentIdentity })).toEqual([]);
  }),
);

it.effect("offers agents the cloud's tool and holds each caller to what it may do", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const credentials = yield* Ref.make<DockyardLink.DockyardMachineCredentials | null>(null);
      const registryContext = yield* Layer.build(
        McpSessionRegistry.layer.pipe(
          Layer.provide(environmentLayer),
          Layer.provide(NodeCrypto.layer),
        ),
      );
      const registry = Context.get(registryContext, McpSessionRegistry.McpSessionRegistry);
      const offered = (name: string) => ({
        name,
        description: "Runs code in a transaction about workstreams",
        inputSchema: {
          type: "object",
          properties: { code: { type: "string" } },
          required: ["code"],
        },
      });
      let catalog: { readonly status: number; readonly body: unknown } = { status: 503, body: {} };
      const http = makeMockHttpClient((request) =>
        request.method === "GET" ? catalog : { status: 200, body: { result: 3, machine: {} } },
      );
      const serverLayer = McpHttpServer.layerMcpTransport(
        Layer.merge(
          McpHttpServer.layerCloudTools,
          McpHttpServer.layerToolSearch.pipe(Layer.provide(DockyardTaskClient.layer)),
        ),
      ).pipe(
        Layer.provide(linkLayer(Ref.get(credentials))),
        Layer.provide(http.layer),
        Layer.provide(NodePath.layer),
        Layer.provide(environmentLayer),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
        Layer.provide(
          Layer.succeed(McpHttpServer.McpClientAuthenticator, {
            authenticate: (request) =>
              Effect.succeed(
                request.headers.authorization === "Bearer outside-read-only"
                  ? {
                      environmentId: TEST_ENV_ID,
                      requestNamespace: "client:outside-read-only",
                      thread: undefined,
                      client: { sessionId: "s1", label: "Outside", access: "read-only" as const },
                      capabilities: new Set(["orchestration" as const]),
                      issuedAt: DateTime.toEpochMillis(EPOCH),
                      dockyardLinked: true,
                    }
                  : undefined,
              ),
          }),
        ),
        Layer.provide(Layer.succeedContext(registryContext)),
      );
      yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.build,
      );
      const httpClient = yield* HttpClient.HttpClient;
      const rpc = Effect.fn(function* (
        credential: string,
        method: string,
        params: object = {},
        proxy = false,
      ) {
        const headers = {
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${credential}`,
          ...(proxy ? { "t3-tool-exposure": "deferred-proxy" } : {}),
        };
        const post = (body: object, extra: Record<string, string> = {}) =>
          httpClient.post("/mcp", {
            headers: { ...headers, ...extra },
            body: HttpBody.text(JSON.stringify({ jsonrpc: "2.0", ...body }), "application/json"),
          });
        const init = yield* post({
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "probe", version: "1.0.0" },
          },
        });
        const response = yield* post(
          { id: 2, method, params },
          {
            "mcp-session-id": init.headers["mcp-session-id"]!,
            "mcp-protocol-version": "2025-06-18",
          },
        );
        const text = yield* response.text;
        const messages = text.startsWith("data:")
          ? text
              .split("\n")
              .filter((line) => line.startsWith("data:"))
              .map((line) => JSON.parse(line.slice(5)) as { readonly id?: number })
          : [JSON.parse(text) as { readonly id?: number }];
        return messages.find((message) => message.id === 2) as {
          readonly result?: {
            readonly tools?: ReadonlyArray<{ readonly name: string; readonly description: string }>;
            readonly structuredContent?: unknown;
          };
        };
      });
      const listed = (credential: string) =>
        rpc(credential, "tools/list").pipe(Effect.map(({ result }) => result?.tools));
      const issue = (id: string, subagent = false) =>
        registry
          .issue({
            threadId: ThreadId.make(id),
            providerInstanceId: TEST_INSTANCE_ID,
            capabilities: new Set(["orchestration"]),
            subagent,
          })
          .pipe(Effect.map(({ config }) => config.authorizationHeader.slice("Bearer ".length)));
      const thread = yield* issue(TEST_THREAD_ID);
      const call = { name: TRANSACT_TOOL_NAME, arguments: { code: "async (d7) => 3" } };
      const limitSent = () =>
        (http.requests.at(-1)?.body as { context?: { limit?: unknown } } | undefined)?.context
          ?.limit;

      expect(yield* listed(thread)).toEqual([]);
      expect(http.requests).toEqual([]);
      yield* Ref.set(credentials, makeCredentials());
      // Without the cloud's definition, one that tells the agent how to get it.
      expect(yield* listed(thread)).toMatchObject([
        { name: TRANSACT_TOOL_NAME, description: expect.stringContaining("d7.api") },
      ]);
      catalog = {
        status: 200,
        body: { tools: [offered(TRANSACT_TOOL_NAME), offered("d7_select")] },
      };
      yield* TestClock.adjust("6 seconds");
      expect(yield* listed(thread)).toMatchObject([
        { name: TRANSACT_TOOL_NAME, description: "Runs code in a transaction about workstreams" },
      ]);

      expect(yield* rpc(thread, "tools/call", call)).toMatchObject({
        result: { structuredContent: { result: 3 } },
      });
      expect(http.requests.at(-1)).toMatchObject({
        method: "POST",
        headers: { "x-d7-thread-id": TEST_THREAD_ID },
        body: call,
      });
      expect(limitSent()).toBeUndefined();

      const search = { name: "tool_search", arguments: { query: "workstreams" } };
      expect(JSON.stringify(yield* rpc(thread, "tools/call", search, true))).toContain(
        TRANSACT_TOOL_NAME,
      );
      const proxied = { name: "tool_call", arguments: call };
      expect(yield* rpc(thread, "tools/call", proxied, true)).toMatchObject({
        result: { structuredContent: { result: 3 } },
      });

      yield* rpc(yield* issue("child", true), "tools/call", call);
      expect(limitSent()).toMatchObject({ to: "delegated" });
      yield* rpc("outside-read-only", "tools/call", call);
      expect(limitSent()).toMatchObject({ to: "reads" });
      expect(http.requests.at(-1)?.headers["x-d7-thread-id"]).toBeUndefined();

      yield* Ref.set(credentials, null);
      expect(yield* rpc(thread, "tools/call", call)).toHaveProperty("error");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it("strips credentials from remote URLs and normalizes owner/repo names", () => {
  expect(DockyardTaskClient.sanitizeGitRemoteUrl("https://github.com/owner/repo.git")).toBe(
    "https://github.com/owner/repo.git",
  );
  expect(DockyardTaskClient.sanitizeGitRemoteUrl("https://token@github.com/owner/repo.git")).toBe(
    "https://github.com/owner/repo.git",
  );
  expect(
    DockyardTaskClient.sanitizeGitRemoteUrl("https://alice:s3cr3t@github.com/owner/repo.git"),
  ).toBe("https://github.com/owner/repo.git");
  expect(
    DockyardTaskClient.sanitizeGitRemoteUrl("ssh://user:secret@github.com:22/owner/repo.git"),
  ).toBe("ssh://github.com:22/owner/repo.git");
  expect(DockyardTaskClient.sanitizeGitRemoteUrl("git@github.com:owner/repo.git")).toBe(
    "git@github.com:owner/repo.git",
  );
  expect(DockyardTaskClient.sanitizeGitRemoteUrl("alice:secret@github.com:owner/repo.git")).toBe(
    "github.com:owner/repo.git",
  );

  expect(DockyardTaskClient.extractRepoFullName("https://github.com/owner/repo.git")).toBe(
    "owner/repo",
  );
  expect(DockyardTaskClient.extractRepoFullName("https://token@github.com/owner/repo.git")).toBe(
    "owner/repo",
  );
  expect(DockyardTaskClient.extractRepoFullName("ssh://git@github.com/owner/repo.git")).toBe(
    "owner/repo",
  );
  expect(DockyardTaskClient.extractRepoFullName("git@github.com:owner/repo.git")).toBe(
    "owner/repo",
  );
  expect(DockyardTaskClient.extractRepoFullName("git@gitlab.com:org/team/repo.git")).toBe(
    "org/team/repo",
  );
  expect(DockyardTaskClient.extractRepoFullName("/tmp/local-repo")).toBeNull();
});

it("formats user guidance verbatim under 32 KB and truncates clearly with t3_thread_read pointers above 32 KB", () => {
  const short = formatReviewUserGuidance({
    threadId: "thr_short",
    entries: [
      {
        kind: "user_request",
        label: "User request",
        body: "Fix the bug in foo.ts and do not rename public exports.",
        threadId: "thr_short",
        itemId: "ti_1",
      },
      {
        kind: "user_steer",
        label: "User steer",
        body: "Also keep the existing error code.",
        threadId: "thr_short",
        itemId: "ti_2",
      },
    ],
  });
  expect(short).toBeDefined();
  expect(short!.truncated).toBe(false);
  expect(short!.summary).toContain("Fix the bug in foo.ts and do not rename public exports.");
  expect(short!.summary).toContain("Also keep the existing error code.");
  expect(short!.summary).not.toContain("truncated to fit");

  // One huge message + short follow-ups: water-filling preserves short messages verbatim
  const giantBody = `IMPORTANT HEADER\n${"line of pasted logs with unicode 🚀\n".repeat(1500)}`;
  const mixed = formatReviewUserGuidance({
    threadId: "thr_mixed",
    entries: [
      {
        kind: "user_request",
        label: "User request",
        body: "Keep changes strictly inside src/auth.ts.",
        threadId: "thr_mixed",
        itemId: "ti_1",
      },
      {
        kind: "user_message",
        label: "User follow-up",
        body: giantBody,
        threadId: "thr_mixed",
        itemId: "ti_2",
      },
      {
        kind: "user_steer",
        label: "User steer",
        body: "Never change the wire protocol.",
        threadId: "thr_mixed",
        itemId: "ti_3",
      },
    ],
  });
  expect(mixed).toBeDefined();
  expect(mixed!.truncated).toBe(true);
  expect(utf8ByteLength(mixed!.summary)).toBeLessThanOrEqual(MAX_USER_GUIDANCE_BYTES);
  expect(mixed!.summary).toContain("Keep changes strictly inside src/auth.ts.");
  expect(mixed!.summary).toContain("Never change the wire protocol.");
  expect(mixed!.summary).toContain('itemId: "ti_2"');
  expect(mixed!.summary).toContain("t3_thread_read");

  // Very many messages: keeps initial request + most recent tail and marks omitted middle range
  const manyEntries = Array.from({ length: 120 }, (_, i) => ({
    kind: (i === 0 ? "user_request" : "user_message") as "user_request" | "user_message",
    label: i === 0 ? "User request" : "User follow-up",
    body: `Message #${i + 1}: ${"detail ".repeat(80)}`,
    threadId: "thr_many",
    itemId: `ti_${i + 1}`,
  }));
  const many = formatReviewUserGuidance({ threadId: "thr_many", entries: manyEntries });
  expect(many).toBeDefined();
  expect(many!.truncated).toBe(true);
  expect(utf8ByteLength(many!.summary)).toBeLessThanOrEqual(MAX_USER_GUIDANCE_BYTES);
  expect(many!.summary).toContain("Message #1:");
  expect(many!.summary).toContain("Message #120:");
  expect(many!.summary).toContain("middle entries omitted");
  expect(many!.summary).toContain("t3_thread_read");
});

it.effect(
  "attaches collected user guidance (messages, steers, Q&A, assumptions, approval feedback) on reviews.request",
  () =>
    Effect.gen(function* () {
      const http = makeMockHttpClient(() => ({ status: 200, body: { result: null } }));
      const run1 = RunId.make("run-1");
      const run2 = RunId.make("run-2");
      const rolledBackRun = RunId.make("run-rb");
      const node1 = NodeId.make("node-1");
      const t1 = DateTime.makeUnsafe("2026-12-21T05:01:00.000Z");
      const t2 = DateTime.makeUnsafe("2026-12-21T05:02:00.000Z");
      const t3 = DateTime.makeUnsafe("2026-12-21T05:03:00.000Z");
      const t4 = DateTime.makeUnsafe("2026-12-21T05:04:00.000Z");
      const t5 = DateTime.makeUnsafe("2026-12-21T05:05:00.000Z");

      const baseItem = (id: string, runId: RunId, ordinal: number, at: DateTime.Utc) => ({
        id: TurnItemId.make(id),
        threadId: TEST_THREAD_ID,
        runId,
        nodeId: node1,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal,
        status: "completed" as const,
        title: null,
        startedAt: at,
        completedAt: at,
        updatedAt: at,
      });

      const turnItems: ReadonlyArray<OrchestrationV2TurnItem> = [
        {
          ...baseItem("ti_user_1", run1, 1, t1),
          createdBy: "user",
          creationSource: "web",
          type: "user_message",
          messageId: MessageId.make("msg-1"),
          inputIntent: "turn_start",
          text: "",
          textOmitted: true,
          attachments: [],
        },
        {
          ...baseItem("ti_agent_noise", run1, 2, t1),
          createdBy: "agent",
          creationSource: "server",
          type: "user_message",
          messageId: MessageId.make("msg-agent"),
          inputIntent: "turn_start",
          text: "Automated agent wake message that must be ignored",
          attachments: [],
        },
        {
          ...baseItem("ti_qa", run1, 3, t2),
          type: "user_input_request",
          requestId: RuntimeRequestId.make("req-qa-1"),
          questions: [
            {
              id: "storage",
              header: "Storage",
              question: "Where should settings live?",
              options: [{ label: "Local", description: "Local only" }],
              multiSelect: false,
            },
          ],
          questionAnswer: {
            requestId: RuntimeRequestId.make("req-qa-1"),
            answers: { storage: "Local" },
            attachmentsByQuestionId: {},
          },
        },
        {
          ...baseItem("ti_steer", run2, 4, t3),
          createdBy: "user",
          creationSource: "web",
          type: "user_message",
          messageId: MessageId.make("msg-steer"),
          inputIntent: "steer",
          text: "Do not add any new CLI flags.",
          attachments: [],
        },
        {
          ...baseItem("ti_rolled_back", rolledBackRun, 5, t4),
          createdBy: "user",
          creationSource: "web",
          type: "user_message",
          messageId: MessageId.make("msg-rb"),
          inputIntent: "turn_start",
          text: "Rolled back request that must not appear",
          attachments: [],
        },
      ];

      const runtimeRequests: ReadonlyArray<OrchestrationV2RuntimeRequest> = [
        {
          id: RuntimeRequestId.make("req-approval-1"),
          nodeId: node1,
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "command",
          status: "resolved",
          responseCapability: { type: "live", providerSessionId: null },
          createdAt: t4,
          resolvedAt: t4,
          decision: "decline",
          feedback: "Never run rm -rf in tests.",
        },
      ];

      const userQuestionRecords: ReadonlyArray<UserQuestionRecord> = [
        {
          id: UserQuestionId.make("uq_accepted"),
          threadId: TEST_THREAD_ID,
          projectId: TEST_PROJECT_ID,
          threadTitle: "Test",
          runId: run1,
          nodeId: node1,
          requestId: null,
          status: "accepted",
          questions: [
            {
              id: "format",
              header: "Format",
              question: "Output JSON or YAML?",
              options: [{ label: "JSON", description: "JSON format" }],
              multiSelect: false,
            },
          ],
          waitingReason: null,
          assumption: {
            selections: { format: "JSON" },
            reasoning: "Matches existing endpoints.",
            recordedAt: "2026-12-21T05:05:00.000Z",
          },
          answer: null,
          acceptedAt: "2026-12-21T05:05:00.000Z",
          dismissedAt: null,
          createdAt: "2026-12-21T05:04:30.000Z",
          updatedAt: "2026-12-21T05:05:00.000Z",
        },
      ];

      const shell = makeThreadShell();
      const layer = DockyardTaskClient.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            NodePath.layer,
            http.layer,
            linkLayer(Effect.succeed(makeCredentials())),
            environmentLayer,
            Layer.succeed(
              Orchestrator.OrchestratorV2,
              Orchestrator.OrchestratorV2.of({
                getThreadShell: () => Effect.succeed(shell),
                getThreadRecords: () =>
                  Effect.succeed({
                    thread: { id: TEST_THREAD_ID, forkedFrom: null },
                    runs: [
                      {
                        id: run1,
                        ordinal: 1,
                        status: "completed",
                        freshContext: false,
                        startedAt: t1,
                        userMessageId: MessageId.make("msg-1"),
                      },
                      {
                        id: run2,
                        ordinal: 2,
                        status: "running",
                        freshContext: false,
                        startedAt: t3,
                        userMessageId: MessageId.make("msg-steer"),
                      },
                      {
                        id: rolledBackRun,
                        ordinal: 3,
                        status: "rolled_back",
                        freshContext: false,
                        startedAt: t4,
                        userMessageId: MessageId.make("msg-rb"),
                      },
                    ],
                    attempts: [],
                    turnItems,
                    runtimeRequests,
                  }),
                getMessagesById: () =>
                  Effect.succeed(
                    new Map([
                      [MessageId.make("msg-1"), { text: "Add a 32 KB user guidance summary." }],
                    ]),
                  ),
              } as unknown as Orchestrator.OrchestratorV2["Service"]),
            ),
            Layer.succeed(
              UserQuestions.UserQuestions,
              UserQuestions.UserQuestions.of({
                list: () => Effect.succeed({ questions: userQuestionRecords }),
              } as unknown as UserQuestions.UserQuestions["Service"]),
            ),
            Layer.succeed(
              ProjectService.ProjectService,
              ProjectService.ProjectService.of({
                getById: () =>
                  Effect.succeedSome({
                    id: TEST_PROJECT_ID,
                    workspaceRoot: "/repo/main",
                  } as Project),
              } as unknown as ProjectService.ProjectService["Service"]),
            ),
            makeGitDriverLayer(() => ({ exitCode: 1, stdout: "" })),
          ),
        ),
      );

      yield* Effect.gen(function* () {
        const client = yield* DockyardTaskClient.DockyardTaskClient;
        yield* client.callThreadTool(TRANSACT_TOOL_NAME, {
          code: 'async (d7) => d7.reviews.request({ title: "Check guidance" })',
        });
      }).pipe(Effect.provideService(CallingThread, TEST_THREAD_ID), Effect.provide(layer));

      const body = http.requests[0]?.body as {
        context?: { userGuidance?: { summary: string; truncated: boolean } };
      };
      expect(body.context?.userGuidance?.truncated).toBe(false);
      const summary = body.context?.userGuidance?.summary ?? "";
      expect(summary).toContain("Add a 32 KB user guidance summary.");
      expect(summary).toContain("Where should settings live?");
      expect(summary).toContain("User's answer: Local");
      expect(summary).toContain("Do not add any new CLI flags.");
      expect(summary).toContain("Never run rm -rf in tests.");
      expect(summary).toContain("User accepted assumption");
      expect(summary).toContain("Output JSON or YAML?");
      expect(summary).not.toContain("Automated agent wake message");
      expect(summary).not.toContain("Rolled back request");
      expect(t5).toBeDefined();
    }),
);

it.effect(
  "scopes fork/cleared history, deduplicates async answers and approval feedback, includes attached comments and pasted-text omissions, and only attaches guidance on review requests",
  () =>
    Effect.gen(function* () {
      const http = makeMockHttpClient(() => ({ status: 200, body: { result: null } }));
      const parentThreadId = ThreadId.make("thread-parent-fork");
      const pRun1 = RunId.make("p-run-1");
      const pRunAfterFork = RunId.make("p-run-2");
      const cRun1 = RunId.make("c-run-1");
      const cRunRolledBack = RunId.make("c-run-rb");
      const pNode1 = NodeId.make("p-node-1");
      const pNodeAfterFork = NodeId.make("p-node-2");
      const cNode1 = NodeId.make("c-node-1");
      const cNodeRb = NodeId.make("c-node-rb");
      const t1 = DateTime.makeUnsafe("2026-12-21T05:01:00.000Z");
      const t2 = DateTime.makeUnsafe("2026-12-21T05:02:00.000Z");
      const t3 = DateTime.makeUnsafe("2026-12-21T05:03:00.000Z");
      const t4 = DateTime.makeUnsafe("2026-12-21T05:04:00.000Z");

      const baseItem = (
        threadId: ThreadId,
        id: string,
        runId: RunId,
        nodeId: NodeId,
        ordinal: number,
        at: DateTime.Utc,
      ) => ({
        id: TurnItemId.make(id),
        threadId,
        runId,
        nodeId,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal,
        status: "completed" as const,
        title: null,
        startedAt: at,
        completedAt: at,
        updatedAt: at,
      });

      const parentTurnItems: ReadonlyArray<OrchestrationV2TurnItem> = [
        {
          ...baseItem(parentThreadId, "ti_p1", pRun1, pNode1, 1, t1),
          createdBy: "user",
          creationSource: "web",
          type: "user_message",
          messageId: MessageId.make("msg-p1"),
          inputIntent: "turn_start",
          text: "Original pre-fork requirement.",
          attachments: [],
        },
        {
          ...baseItem(parentThreadId, "ti_p_post_fork", pRunAfterFork, pNodeAfterFork, 2, t4),
          createdBy: "user",
          creationSource: "web",
          type: "user_message",
          messageId: MessageId.make("msg-p2"),
          inputIntent: "turn_start",
          text: "Post-fork parent message that must NOT leak into child.",
          attachments: [],
        },
      ];

      const childTurnItems: ReadonlyArray<OrchestrationV2TurnItem> = [
        {
          ...baseItem(TEST_THREAD_ID, "ti_c_qa_card", cRun1, cNode1, 1, t2),
          type: "user_input_request",
          requestId: RuntimeRequestId.make("req-dup-qa"),
          questions: [
            {
              id: "mode",
              header: "Mode",
              question: "Sync or async?",
              options: [{ label: "Async", description: "Async" }],
              multiSelect: false,
            },
          ],
          questionAnswer: {
            requestId: RuntimeRequestId.make("req-dup-qa"),
            answers: { mode: "Async" },
            attachmentsByQuestionId: {},
          },
        },
        {
          ...baseItem(TEST_THREAD_ID, "ti_c_qa_mirror", cRun1, cNode1, 2, t2),
          createdBy: "user",
          creationSource: "web",
          type: "user_message",
          messageId: MessageId.make("async-answer:req-dup-qa"),
          inputIntent: "turn_start",
          text: "Duplicate async-answer mirror text.",
          attachments: [],
        },
        {
          ...baseItem(TEST_THREAD_ID, "ti_c_comment_and_paste", cRun1, cNode1, 3, t3),
          createdBy: "user",
          creationSource: "web",
          type: "user_message",
          messageId: MessageId.make("msg-c-ctx"),
          inputIntent: "turn_start",
          text: "Fix [cart.ts L4](t3-context://v1/review-comment/rc_1) using the pasted spec.",
          context: {
            version: 1,
            records: [
              {
                version: 1,
                kind: "review-comment",
                contextId: ComposerContextId.make("rc_1"),
                label: "cart.ts L4",
                sectionId: "working-tree",
                sectionTitle: "Working tree",
                filePath: "src/cart.ts",
                startIndex: 4,
                endIndex: 4,
                rangeLabel: "L4",
                text: "Rename totalCents to subtotalCents",
                diff: "+const totalCents = 0;",
              },
            ],
          },
          attachments: [
            {
              type: "file",
              id: "att_paste_1",
              name: "pasted-spec.txt",
              mimeType: "text/plain",
              sizeBytes: 40_000,
              source: { _tag: "pasted-text" },
            },
          ],
        },
        {
          ...baseItem(TEST_THREAD_ID, "ti_c_approval_mirror", cRun1, cNode1, 4, t3),
          createdBy: "user",
          creationSource: "web",
          type: "user_message",
          messageId: MessageId.make("approval-feedback:req-app-dup"),
          inputIntent: "turn_start",
          text: "Only touch src/cart.ts.",
          attachments: [],
        },
      ];

      const childRuntimeRequests: ReadonlyArray<OrchestrationV2RuntimeRequest> = [
        {
          id: RuntimeRequestId.make("req-app-dup"),
          nodeId: cNode1,
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "command",
          status: "resolved",
          responseCapability: { type: "live", providerSessionId: null },
          createdAt: t3,
          resolvedAt: t3,
          decision: "decline",
          feedback: "Only touch src/cart.ts.",
        },
        {
          id: RuntimeRequestId.make("req-app-rb"),
          nodeId: cNodeRb,
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "command",
          status: "resolved",
          responseCapability: { type: "live", providerSessionId: null },
          createdAt: t4,
          resolvedAt: t4,
          decision: "decline",
          feedback: "Rolled-back approval feedback that must NOT appear.",
        },
      ];

      const userQuestionsByThread = new Map<ThreadId, ReadonlyArray<UserQuestionRecord>>([
        [
          parentThreadId,
          [
            {
              id: UserQuestionId.make("uq_parent_kept"),
              threadId: parentThreadId,
              projectId: TEST_PROJECT_ID,
              threadTitle: "Parent",
              runId: pRun1,
              nodeId: pNode1,
              requestId: null,
              status: "accepted",
              questions: [
                {
                  id: "q1",
                  header: "ParentQ",
                  question: "Keep legacy header?",
                  options: [{ label: "Yes", description: "Keep" }],
                  multiSelect: false,
                },
              ],
              waitingReason: null,
              assumption: {
                selections: { q1: "Yes" },
                reasoning: "Parent assumption accepted before fork.",
                recordedAt: "2026-12-21T05:01:30.000Z",
              },
              answer: null,
              acceptedAt: "2026-12-21T05:01:30.000Z",
              dismissedAt: null,
              createdAt: "2026-12-21T05:01:00.000Z",
              updatedAt: "2026-12-21T05:01:30.000Z",
            },
          ],
        ],
        [
          TEST_THREAD_ID,
          [
            {
              id: UserQuestionId.make("uq_child_rb"),
              threadId: TEST_THREAD_ID,
              projectId: TEST_PROJECT_ID,
              threadTitle: "Child",
              runId: cRunRolledBack,
              nodeId: cNodeRb,
              requestId: null,
              status: "accepted",
              questions: [
                {
                  id: "qrb",
                  header: "RolledBackQ",
                  question: "Should rolled-back sidebar question appear?",
                  options: [{ label: "No", description: "No" }],
                  multiSelect: false,
                },
              ],
              waitingReason: null,
              assumption: {
                selections: { qrb: "No" },
                reasoning: "Belongs to rolled-back run.",
                recordedAt: "2026-12-21T05:04:00.000Z",
              },
              answer: null,
              acceptedAt: "2026-12-21T05:04:00.000Z",
              dismissedAt: null,
              createdAt: "2026-12-21T05:04:00.000Z",
              updatedAt: "2026-12-21T05:04:00.000Z",
            },
          ],
        ],
      ]);

      const shell = makeThreadShell();
      const layer = DockyardTaskClient.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            NodePath.layer,
            http.layer,
            linkLayer(Effect.succeed(makeCredentials())),
            environmentLayer,
            Layer.succeed(
              Orchestrator.OrchestratorV2,
              Orchestrator.OrchestratorV2.of({
                getThreadShell: () => Effect.succeed(shell),
                getThreadRecords: (threadId: ThreadId) => {
                  if (threadId === parentThreadId) {
                    return Effect.succeed({
                      thread: { id: parentThreadId, forkedFrom: null },
                      runs: [
                        {
                          id: pRun1,
                          ordinal: 1,
                          status: "completed",
                          freshContext: false,
                          startedAt: t1,
                          completedAt: t1,
                          requestedAt: t1,
                          userMessageId: MessageId.make("msg-p1"),
                        },
                        {
                          id: pRunAfterFork,
                          ordinal: 2,
                          status: "completed",
                          freshContext: false,
                          startedAt: t4,
                          completedAt: t4,
                          requestedAt: t4,
                          userMessageId: MessageId.make("msg-p2"),
                        },
                      ],
                      attempts: [],
                      nodes: [
                        { id: pNode1, runId: pRun1 },
                        { id: pNodeAfterFork, runId: pRunAfterFork },
                      ],
                      turnItems: parentTurnItems,
                      runtimeRequests: [],
                    });
                  }
                  return Effect.succeed({
                    thread: {
                      id: TEST_THREAD_ID,
                      forkedFrom: { type: "run", threadId: parentThreadId, runId: pRun1 },
                    },
                    runs: [
                      {
                        id: cRun1,
                        ordinal: 1,
                        status: "completed",
                        freshContext: false,
                        startedAt: t2,
                        completedAt: t3,
                        requestedAt: t2,
                        userMessageId: MessageId.make("msg-c-ctx"),
                      },
                      {
                        id: cRunRolledBack,
                        ordinal: 2,
                        status: "rolled_back",
                        freshContext: false,
                        startedAt: t4,
                        completedAt: t4,
                        requestedAt: t4,
                        userMessageId: MessageId.make("msg-rb"),
                      },
                    ],
                    attempts: [],
                    nodes: [
                      { id: cNode1, runId: cRun1 },
                      { id: cNodeRb, runId: cRunRolledBack },
                    ],
                    turnItems: childTurnItems,
                    runtimeRequests: childRuntimeRequests,
                  });
                },
              } as unknown as Orchestrator.OrchestratorV2["Service"]),
            ),
            Layer.succeed(
              UserQuestions.UserQuestions,
              UserQuestions.UserQuestions.of({
                list: (opts?: { readonly threadId?: ThreadId }) =>
                  Effect.succeed({
                    questions: (opts?.threadId && userQuestionsByThread.get(opts.threadId)) || [],
                  }),
              } as unknown as UserQuestions.UserQuestions["Service"]),
            ),
            Layer.succeed(
              ProjectService.ProjectService,
              ProjectService.ProjectService.of({
                getById: () =>
                  Effect.succeedSome({
                    id: TEST_PROJECT_ID,
                    workspaceRoot: "/repo/main",
                  } as Project),
              } as unknown as ProjectService.ProjectService["Service"]),
            ),
            makeGitDriverLayer(() => ({ exitCode: 1, stdout: "" })),
          ),
        ),
      );

      yield* Effect.gen(function* () {
        const client = yield* DockyardTaskClient.DockyardTaskClient;
        // 1. Unrelated call mentioning "user requests" in a string literal must NOT attach userGuidance
        yield* client.callThreadTool(TRANSACT_TOOL_NAME, {
          code: 'async (d7) => d7.memories.add({ slug: "s", summary: "reviews user requests", body: "b" })',
        });
        // 2. Listing reviews and reading requestedByUserId must NOT attach userGuidance
        yield* client.callThreadTool(TRANSACT_TOOL_NAME, {
          code: "async (d7) => (await d7.reviews.list()).map((r) => r.requestedByUserId)",
        });
        // 3. Legacy d7_review_request MUST attach userGuidance
        yield* client.callThreadTool("d7_review_request", { title: "Legacy review" });
      }).pipe(Effect.provideService(CallingThread, TEST_THREAD_ID), Effect.provide(layer));

      expect(http.requests).toHaveLength(3);
      const memCtx = (http.requests[0]!.body as { context?: { userGuidance?: unknown } }).context;
      const listCtx = (http.requests[1]!.body as { context?: { userGuidance?: unknown } }).context;
      const legacyCtx = (
        http.requests[2]!.body as {
          context?: { userGuidance?: { summary: string; truncated: boolean } };
        }
      ).context;
      expect(memCtx?.userGuidance).toBeUndefined();
      expect(listCtx?.userGuidance).toBeUndefined();
      expect(legacyCtx?.userGuidance?.truncated).toBe(true);
      const summary = legacyCtx?.userGuidance?.summary ?? "";
      // Pre-fork prompt & parent sidebar assumption kept; post-fork parent & rolled-back child excluded
      expect(summary).toContain("Original pre-fork requirement.");
      expect(summary).toContain("Keep legacy header?");
      expect(summary).not.toContain("Post-fork parent message that must NOT leak");
      expect(summary).not.toContain("Rolled-back approval feedback");
      expect(summary).not.toContain("Should rolled-back sidebar question appear?");
      // Deduplicated async-answer and approval-feedback appear only once
      expect(summary).toContain("Sync or async?");
      expect(summary).not.toContain("Duplicate async-answer mirror text.");
      expect(summary.split("Only touch src/cart.ts.").length - 1).toBe(1);
      // Review comment text from item.context.records is included
      expect(summary).toContain("Rename totalCents to subtotalCents");
      // Omitted pasted text marks truncated and points to t3_thread_read with itemId
      expect(summary).toContain('Pasted text "pasted-spec.txt" (40000 bytes) omitted');
      expect(summary).toContain('itemId: "ti_c_comment_and_paste"');
      expect(summary).toContain("t3_thread_read");
    }),
);
