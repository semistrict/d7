import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import type { Project } from "@t3tools/contracts/project";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpRouter from "effect/http/HttpRouter";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as DockyardLink from "../../../cloud/DockyardLink.ts";
import { CallingThread } from "../../../cloud/dockyardApi.ts";
import * as DockyardTaskClient from "../../../cloud/DockyardTaskClient.ts";
import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import { advertisedJsonSchema } from "../../advertisedJsonSchema.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpSessionRegistry from "../../McpSessionRegistry.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as DockyardTaskHandlers from "./handlers.ts";
import { DockyardTaskToolkit } from "./tools.ts";

const EPOCH = DateTime.makeUnsafe("2026-12-21T05:00:00.000Z");
const TEST_ENV_ID = EnvironmentId.make("env-d7-test");
const TEST_THREAD_ID = ThreadId.make("thread-d7-test");
const TEST_PROJECT_ID = ProjectId.make("project-d7-test");
const TEST_RUN_ID = RunId.make("run-d7-test");
const TEST_INSTANCE_ID = ProviderInstanceId.make("claude-main");

interface RecordedRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: unknown;
}

const makeDescriptor = (): ExecutionEnvironmentDescriptor =>
  ({
    environmentId: TEST_ENV_ID,
    label: "ramon-mbp",
  }) as unknown as ExecutionEnvironmentDescriptor;

const makeThreadShell = (
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell => ({
  ...McpToolAccessTestkit.liveThreadShell(TEST_THREAD_ID, {
    runtimeMode: "auto",
    interactionMode: "default",
    activeRunId: TEST_RUN_ID,
  }),
  projectId: TEST_PROJECT_ID,
  title: "Investigate checkout flake",
  providerInstanceId: TEST_INSTANCE_ID,
  modelSelection: {
    instanceId: TEST_INSTANCE_ID,
    model: "claude-opus-5-5",
    options: [{ id: "reasoningEffort", value: "high" }],
  },
  worktreePath: "/repo/worktrees/feature-a",
  persistentIdentity: {
    name: "triage-bot",
    description: "Triages flakes",
  },
  ...overrides,
});

const makeProject = (workspaceRoot = "/repo/main"): Project =>
  ({
    id: TEST_PROJECT_ID,
    title: "d7",
    workspaceRoot,
    scripts: [],
  }) as unknown as Project;

const makeProvider = (): ServerProvider =>
  ({
    instanceId: TEST_INSTANCE_ID,
    driver: ProviderDriverKind.make("claudeAgent"),
  }) as unknown as ServerProvider;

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

const callTool = <Name extends keyof typeof DockyardTaskToolkit.tools>(
  name: Name,
  input: Record<string, unknown>,
) =>
  Effect.gen(function* () {
    const toolkit = yield* DockyardTaskToolkit;
    return yield* toolkit.handle(name, input as never).pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.map((parts) => parts.at(-1)?.result),
    );
  });

const makeHandlerTestLayer = (options: {
  readonly credentials: DockyardLink.DockyardMachineCredentials | null;
  readonly httpLayer: Layer.Layer<HttpClient.HttpClient>;
  readonly threadShell?: OrchestrationV2ThreadShell | null;
  /** Other threads on this machine. When given, any id that is not listed is unknown. */
  readonly otherThreads?: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly dispatched?: Array<unknown>;
  readonly gitLayer?: Layer.Layer<GitVcsDriver.GitVcsDriver>;
  readonly scope?: Partial<McpInvocationContext.McpInvocationScope>;
}) => {
  const shell = options.threadShell === undefined ? makeThreadShell() : options.threadShell;
  const dockyardLinkLayer = Layer.succeed(
    DockyardLink.DockyardLink,
    DockyardLink.DockyardLink.of({
      command: () => Effect.succeed({ status: "idle", origin: "https://d7.example.test" }),
      credentials: Effect.succeed(options.credentials),
      prepareBrowserLogin: Effect.succeed(null),
      completeBrowserLogin: () =>
        Effect.succeed({ status: "idle", origin: "https://d7.example.test" }),
    }),
  );
  const orchestratorLayer = Layer.succeed(
    Orchestrator.OrchestratorV2,
    Orchestrator.OrchestratorV2.of({
      getThreadShell: (threadId: ThreadId) =>
        Effect.succeed(
          options.otherThreads === undefined || threadId === TEST_THREAD_ID
            ? shell
            : (options.otherThreads.find(({ id }) => id === threadId) ?? null),
        ),
      dispatch: (command: unknown) =>
        Effect.sync(() => {
          options.dispatched?.push(command);
          return { sequence: 1 };
        }),
    } as unknown as Orchestrator.OrchestratorV2["Service"]),
  );
  const envLayer = Layer.succeed(
    ServerEnvironment.ServerEnvironment,
    ServerEnvironment.ServerEnvironment.of({
      getEnvironmentId: Effect.succeed(TEST_ENV_ID),
      getDescriptor: Effect.succeed(makeDescriptor()),
    }),
  );
  const projectLayer = Layer.succeed(
    ProjectService.ProjectService,
    ProjectService.ProjectService.of({
      getById: () => Effect.succeedSome(makeProject()),
    } as unknown as ProjectService.ProjectService["Service"]),
  );
  const providerLayer = Layer.succeed(
    ProviderRegistry.ProviderRegistry,
    ProviderRegistry.ProviderRegistry.of({
      getProviders: Effect.succeed([makeProvider()]),
    } as unknown as ProviderRegistry.ProviderRegistry["Service"]),
  );

  const taskClientDeps = Layer.mergeAll(
    NodePath.layer,
    options.httpLayer,
    dockyardLinkLayer,
    orchestratorLayer,
    envLayer,
    projectLayer,
    providerLayer,
    ...(options.gitLayer ? [options.gitLayer] : []),
  );

  const clientLayer = DockyardTaskClient.layer.pipe(Layer.provide(taskClientDeps));

  const threadScopeLayer = Layer.succeed(McpInvocationContext.McpInvocationContext, {
    environmentId: TEST_ENV_ID,
    requestNamespace: "thread:d7-test",
    thread: {
      threadId: TEST_THREAD_ID,
      providerSessionId: "provider-session-1",
      providerInstanceId: TEST_INSTANCE_ID,
    },
    client: undefined,
    capabilities: new Set(["orchestration" as const]),
    issuedAt: DateTime.toEpochMillis(EPOCH),
    dockyardLinked: options.credentials !== null,
    ...options.scope,
  });

  return McpToolAccess.HandlersLayer.layer(DockyardTaskHandlers.layer).pipe(
    Layer.provideMerge(
      Layer.mergeAll(clientLayer, threadScopeLayer, McpToolAccessTestkit.liveThreadsLayer),
    ),
  );
};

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

it("keeps advertised JSON schemas compact and Gemini-compatible", () => {
  const enumValues: Array<unknown> = [];
  const collect = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(collect);
    if (typeof node !== "object" || node === null) return;
    for (const [key, value] of Object.entries(node)) {
      if (key === "enum" && Array.isArray(value)) enumValues.push(...value);
      else collect(value);
    }
  };

  let totalBytes = 0;
  for (const tool of Object.values(DockyardTaskToolkit.tools)) {
    const schema = advertisedJsonSchema(tool);
    collect(schema);
    totalBytes += Buffer.byteLength(JSON.stringify(schema), "utf8");
  }

  expect(enumValues.filter((value) => typeof value !== "string")).toEqual([]);
  expect(totalBytes).toBeLessThan(9_000);
});

it("freezes static DockyardTaskToolkit so new cloud-only d7_* tools go in apps/cloud/src/workstreams/threadTools.ts", () => {
  // Adding a tool to DockyardTaskToolkit bakes it into the desktop/CLI binary and hides it from
  // existing installs until they upgrade. Add new cloud-only d7_* tools to apps/cloud/src/workstreams/threadTools.ts
  // instead so every linked thread gets them immediately via /api/dockyard/thread-tools.
  expect(Object.keys(DockyardTaskToolkit.tools).toSorted()).toEqual([
    "d7_add_workstream_item",
    "d7_catch_up",
    "d7_create_workstream",
    "d7_delete_workstream",
    "d7_delete_workstream_item",
    "d7_get_workstream",
    "d7_link_workstream_thread",
    "d7_list_members",
    "d7_list_tasks",
    "d7_list_workstreams",
    "d7_merge_workstreams",
    "d7_reorder_workstream_tasks",
    "d7_schedule_rollout",
    "d7_suggest_task",
    "d7_task_action",
    "d7_unlink_workstream_thread",
    "d7_update_workstream",
    "d7_update_workstream_item",
    "d7_update_workstream_participants",
  ]);
});

it.effect(
  "d7_suggest_task collects ground-truth provenance and forwards to /api/dockyard/tasks/suggest",
  () =>
    Effect.gen(function* () {
      const porcelain = [
        "# branch.oid 0123456789abcdef0123456789abcdef01234567",
        "# branch.head feat/workstream-tasks",
        "# branch.upstream origin/feat/workstream-tasks",
        "# branch.ab +2 -1",
        "1 M. N... 100644 100644 100644 aaa bbb apps/server/src/cloud/DockyardTaskClient.ts",
        "1 .M N... 100644 100644 100644 aaa bbb apps/server/src/mcp/McpHttpServer.ts",
        "? apps/server/src/mcp/toolkits/dockyardTask/tools.ts",
        "",
      ].join("\0");

      const gitLayer = makeGitDriverLayer((args) => {
        if (args[0] === "status") return { exitCode: 0, stdout: porcelain };
        if (args[0] === "remote") {
          return {
            exitCode: 0,
            stdout: "https://ghp_secret_token@github.com/semistrict/d7.git\n",
          };
        }
        if (args[0] === "rev-parse") {
          return {
            exitCode: 0,
            stdout: "/repo/main/.git/worktrees/feature-a\n/repo/main/.git\n",
          };
        }
        return { exitCode: 1, stdout: "" };
      });

      const http = makeMockHttpClient(() => ({
        status: 201,
        body: { id: "task-123", workstreamId: "ws-1", status: "pending" },
      }));

      // Use codex instanceId matching McpToolAccessTestkit.liveThreadsLayer's live caller check.
      const codexInstanceId = ProviderInstanceId.make("codex");
      const threadShell = makeThreadShell({
        providerInstanceId: codexInstanceId,
        modelSelection: {
          instanceId: codexInstanceId,
          model: "claude-opus-5-5",
          options: [{ id: "reasoningEffort", value: "high" }],
        },
      });

      const result = yield* callTool("d7_suggest_task", {
        title: "Fix retry backoff under rate limits",
        summary: "Found while inspecting checkout failures",
        prompt: "Add exponential backoff with jitter to checkout retries.",
        workstreamId: "ws-1",
        relevantPaths: [
          " apps/server/src/cloud/DockyardTaskClient.ts:42 ",
          "apps/server/src/cloud/DockyardTaskClient.ts:42",
          "apps/server/src/mcp/McpHttpServer.ts",
        ],
        schedule: {
          scheduledAtIso: "2026-12-22T15:00:00.000Z",
          delayHours: 2.5,
          avoidWeekends: true,
          timezone: "America/New_York",
          gateMode: "warn_on_failing_checks",
        },
      }).pipe(
        Effect.provide(
          makeHandlerTestLayer({
            credentials: makeCredentials(),
            httpLayer: http.layer,
            threadShell,
            gitLayer,
            scope: {
              thread: {
                threadId: TEST_THREAD_ID,
                providerSessionId: "provider-session-1",
                providerInstanceId: codexInstanceId,
              },
            },
          }),
        ),
      );

      expect(result).toEqual({ id: "task-123", workstreamId: "ws-1", status: "pending" });
      expect(http.requests).toHaveLength(1);
      const req = http.requests[0]!;
      expect(req.method).toBe("POST");
      expect(req.url).toBe("https://d7.example.test/api/dockyard/tasks/suggest");
      expect(req.headers.authorization).toBe("D7-Machine machine-secret-key");
      expect(req.headers["x-d7-environment-id"]).toBe(TEST_ENV_ID);
      expect(req.headers.origin).toBe("https://d7.example.test");

      expect(req.body).toEqual({
        title: "Fix retry backoff under rate limits",
        summary: "Found while inspecting checkout failures",
        prompt: "Add exponential backoff with jitter to checkout retries.",
        workstreamId: "ws-1",
        autoFileAfterMs: 6000,
        schedule: {
          triggerKind: "at_time",
          scheduledAt: Date.parse("2026-12-22T15:00:00.000Z"),
          delayMs: 9_000_000,
          avoidWeekends: true,
          timezone: "America/New_York",
          gateMode: "warn_on_failing_checks",
        },
        provenance: {
          filedByKind: "agent",
          agent: {
            provider: "codex",
            model: "claude-opus-5-5",
            effort: "high",
            providerInstanceId: "codex",
            runtimeMode: "auto",
            interactionMode: "default",
            persistentAgentName: "triage-bot",
          },
          source: {
            threadId: TEST_THREAD_ID,
            environmentId: TEST_ENV_ID,
            machineLabel: "ramon-mbp",
            threadTitle: "Investigate checkout flake",
            turnId: TEST_RUN_ID,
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
                "apps/server/src/mcp/toolkits/dockyardTask/tools.ts",
              ],
              isWorktree: true,
            },
          ],
          relevantPaths: [
            "apps/server/src/cloud/DockyardTaskClient.ts:42",
            "apps/server/src/mcp/McpHttpServer.ts",
          ],
        },
      });
    }),
);

it.effect(
  "d7_schedule_rollout chains dependsOnTaskId across 3 stages with delayMs and avoidWeekends",
  () =>
    Effect.gen(function* () {
      let nextId = 1;
      const http = makeMockHttpClient(() => {
        const id = `stage-item-${nextId++}`;
        return {
          status: 201,
          body: {
            item: { id, kind: "task" },
            workstream: { id: "ws-rollout", title: "Billing rollout" },
          },
        };
      });

      const codexInstanceId = ProviderInstanceId.make("codex");
      const threadShell = makeThreadShell({
        providerInstanceId: codexInstanceId,
        modelSelection: {
          instanceId: codexInstanceId,
          model: "gpt-6.3-astra",
          options: [{ id: "effort", value: "medium" }],
        },
      });

      const gitLayer = makeGitDriverLayer(() => ({ exitCode: 128, stdout: "" }));

      const result = yield* callTool("d7_schedule_rollout", {
        workstreamId: "ws-rollout",
        relevantPaths: ["apps/billing/rollout.ts"],
        stages: [
          {
            title: "Rollout 10%",
            prompt: "Enable feature flag for 10% of orgs and verify error rates.",
            scheduledAtIso: "2026-12-22T14:00:00.000Z",
            avoidWeekends: true,
            timezone: "UTC",
            gateMode: "warn_on_failing_checks",
          },
          {
            title: "Rollout 50%",
            prompt: "Bump feature flag from 10% to 50% after 24h bake.",
            delayHoursAfterPrevious: 24,
            avoidWeekends: true,
            timezone: "UTC",
            gateMode: "warn_on_failing_checks",
          },
          {
            title: "Rollout 100%",
            prompt: "Complete rollout to 100% after 48h bake.",
            delayHoursAfterPrevious: 48,
            avoidWeekends: true,
            timezone: "UTC",
          },
        ],
      }).pipe(
        Effect.provide(
          makeHandlerTestLayer({
            credentials: makeCredentials(),
            httpLayer: http.layer,
            threadShell,
            gitLayer,
            scope: {
              thread: {
                threadId: TEST_THREAD_ID,
                providerSessionId: "provider-session-1",
                providerInstanceId: codexInstanceId,
              },
            },
          }),
        ),
      );

      expect(result).toEqual({
        workstreamId: "ws-rollout",
        stages: [
          {
            index: 0,
            taskId: "stage-item-1",
            title: "Rollout 10%",
            dependsOnTaskId: null,
            scheduledAt: Date.parse("2026-12-22T14:00:00.000Z"),
            delayMs: null,
          },
          {
            index: 1,
            taskId: "stage-item-2",
            title: "Rollout 50%",
            dependsOnTaskId: "stage-item-1",
            scheduledAt: null,
            delayMs: 24 * 3_600_000,
          },
          {
            index: 2,
            taskId: "stage-item-3",
            title: "Rollout 100%",
            dependsOnTaskId: "stage-item-2",
            scheduledAt: null,
            delayMs: 48 * 3_600_000,
          },
        ],
      });

      expect(http.requests).toHaveLength(3);
      expect(http.requests.map((req) => req.url)).toEqual([
        "https://d7.example.test/api/dockyard/workstreams/ws-rollout/items",
        "https://d7.example.test/api/dockyard/workstreams/ws-rollout/items",
        "https://d7.example.test/api/dockyard/workstreams/ws-rollout/items",
      ]);

      const bodies = http.requests.map((req) => req.body as Record<string, unknown>);
      expect(bodies[0]?.schedule).toEqual({
        triggerKind: "at_time",
        scheduledAt: Date.parse("2026-12-22T14:00:00.000Z"),
        avoidWeekends: true,
        timezone: "UTC",
        gateMode: "warn_on_failing_checks",
      });
      expect(bodies[1]?.schedule).toEqual({
        triggerKind: "after_task",
        dependsOnTaskId: "stage-item-1",
        delayMs: 24 * 3_600_000,
        avoidWeekends: true,
        timezone: "UTC",
        gateMode: "warn_on_failing_checks",
      });
      expect(bodies[2]?.schedule).toEqual({
        triggerKind: "after_task",
        dependsOnTaskId: "stage-item-2",
        delayMs: 48 * 3_600_000,
        avoidWeekends: true,
        timezone: "UTC",
      });

      for (const body of bodies) {
        expect(body.provenance).toMatchObject({
          filedByKind: "agent",
          agent: { model: "gpt-6.3-astra", effort: "medium" },
          checkouts: [],
          relevantPaths: ["apps/billing/rollout.ts"],
        });
      }
    }),
);

it.effect("d7_list_tasks forwards filters and maps HTTP errors cleanly", () =>
  Effect.gen(function* () {
    const httpOk = makeMockHttpClient(() => ({
      status: 200,
      body: { tasks: [{ id: "t-1", title: "Ready task", status: "ready" }] },
    }));

    const listed = yield* callTool("d7_list_tasks", {
      workstreamId: "ws-42",
      status: "ready",
    }).pipe(
      Effect.provide(
        makeHandlerTestLayer({
          credentials: makeCredentials(),
          httpLayer: httpOk.layer,
        }),
      ),
    );

    expect(listed).toEqual({ tasks: [{ id: "t-1", title: "Ready task", status: "ready" }] });
    expect(httpOk.requests[0]?.url).toBe(
      "https://d7.example.test/api/dockyard/tasks?workstreamId=ws-42&status=ready",
    );

    const httpDenied = makeMockHttpClient(() => ({
      status: 403,
      body: { error: "Organization write permission required." },
    }));

    const denied = yield* callTool("d7_list_tasks", {}).pipe(
      Effect.provide(
        makeHandlerTestLayer({
          credentials: makeCredentials(),
          httpLayer: httpDenied.layer,
        }),
      ),
    );

    expect(denied).toMatchObject({
      code: "capability_denied",
      message: "Organization write permission required.",
    });
  }),
);

it.effect(
  "discovers new D7 tools per linked thread, including deferred calls, without restarting",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const credentialsRef = yield* Ref.make<DockyardLink.DockyardMachineCredentials | null>(
          null,
        );
        const dockyardLinkLayer = Layer.succeed(
          DockyardLink.DockyardLink,
          DockyardLink.DockyardLink.of({
            command: () => Effect.succeed({ status: "idle", origin: "https://d7.example.test" }),
            credentials: Ref.get(credentialsRef),
            prepareBrowserLogin: Effect.succeed(null),
            completeBrowserLogin: () =>
              Effect.succeed({ status: "idle", origin: "https://d7.example.test" }),
          }),
        );

        const envLayer = Layer.succeed(
          ServerEnvironment.ServerEnvironment,
          ServerEnvironment.ServerEnvironment.of({
            getEnvironmentId: Effect.succeed(TEST_ENV_ID),
            getDescriptor: Effect.succeed(makeDescriptor()),
          }),
        );
        const registryContext = yield* Layer.build(
          McpSessionRegistry.layer.pipe(Layer.provide(envLayer), Layer.provide(NodeCrypto.layer)),
        );
        const registry = Context.get(registryContext, McpSessionRegistry.McpSessionRegistry);
        const offered = (name: string) => ({
          name,
          description: "Review design notes",
          inputSchema: {
            type: "object",
            properties: { workstreamId: { type: "string" } },
            required: ["workstreamId"],
          },
        });
        let catalog = [offered("d7_list_workstream_events"), offered("d7_select")];
        const http = makeMockHttpClient((request) => {
          if (request.url !== "https://d7.example.test/api/dockyard/thread-tools")
            return { status: 404, body: {} };
          return {
            status: 200,
            body: request.method === "GET" ? { tools: catalog } : { delivered: true },
          };
        });
        const serverLayer = McpHttpServer.layerMcpTransport(
          Layer.merge(
            McpHttpServer.layerDockyardTaskToolkit,
            McpHttpServer.layerToolSearch.pipe(Layer.provide(DockyardTaskClient.layer)),
          ),
        ).pipe(
          Layer.provide(dockyardLinkLayer),
          Layer.provide(http.layer),
          Layer.provide(NodePath.layer),
          Layer.provide(envLayer),
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
          Layer.provide(Layer.succeedContext(registryContext)),
        );

        yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
          Layer.build,
        );

        const httpClient = yield* HttpClient.HttpClient;
        const rpc = (
          credential: string,
          method = "tools/list",
          params: object = {},
          proxy = false,
        ) =>
          Effect.gen(function* () {
            const headers = {
              accept: "application/json, text/event-stream",
              authorization: `Bearer ${credential}`,
              ...(proxy ? { "t3-tool-exposure": "deferred-proxy" } : {}),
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
            const response = yield* httpClient.post("/mcp", {
              headers: {
                ...headers,
                "mcp-session-id": init.headers["mcp-session-id"]!,
                "mcp-protocol-version": "2025-06-18",
              },
              body: HttpBody.text(
                JSON.stringify({ jsonrpc: "2.0", id: 2, method, params }),
                "application/json",
              ),
            });
            const text = yield* response.text;
            const messages = text.startsWith("data:")
              ? text
                  .split("\n")
                  .filter((line) => line.startsWith("data:"))
                  .map((line) => JSON.parse(line.slice(5)) as { readonly id?: number })
              : [JSON.parse(text) as { readonly id?: number }];
            return messages.find((message) => message.id === 2) as {
              readonly result?: { readonly tools?: ReadonlyArray<{ readonly name: string }> };
            };
          });
        const listed = (credential: string) =>
          rpc(credential).pipe(
            Effect.map((response) => response.result?.tools?.map((tool) => tool.name)),
          );
        const issue = (id: string, subagent = false) =>
          registry
            .issue({
              threadId: ThreadId.make(id),
              providerInstanceId:
                McpToolAccessTestkit.liveThreadShell(TEST_THREAD_ID).providerInstanceId,
              capabilities: new Set(["orchestration"]),
              subagent,
            })
            .pipe(Effect.map(({ config }) => config.authorizationHeader.slice("Bearer ".length)));
        const token = yield* issue(TEST_THREAD_ID);
        const local = Object.keys(DockyardTaskToolkit.tools);
        expect(yield* listed(token)).toEqual([]);
        expect(http.requests).toEqual([]);
        yield* Ref.set(credentialsRef, makeCredentials());
        expect(yield* listed(token)).toEqual([...local, "d7_list_workstream_events"]);
        const watch = { name: "d7_list_workstream_events", arguments: { workstreamId: "ws_1" } };
        expect(yield* rpc(token, "tools/call", watch)).toMatchObject({
          result: { structuredContent: { delivered: true } },
        });
        expect(http.requests.at(-1)).toMatchObject({
          method: "POST",
          headers: { "x-d7-thread-id": TEST_THREAD_ID },
          body: watch,
        });
        catalog = [offered("d7_design_decisions"), offered("d7_get_workstream")];
        const fresh = yield* issue("fresh");
        expect(yield* listed(fresh)).toEqual([...local, "d7_design_decisions"]);
        const search = yield* rpc(
          fresh,
          "tools/call",
          { name: "tool_search", arguments: { query: "d7_design_decisions" } },
          true,
        );
        expect(JSON.stringify(search)).toContain("d7_design_decisions");
        const call = { name: "d7_design_decisions", arguments: { workstreamId: "ws_1" } };
        expect(
          yield* rpc(fresh, "tools/call", { name: "tool_call", arguments: call }, true),
        ).toMatchObject({ result: { structuredContent: { delivered: true } } });
        expect(http.requests.at(-1)).toMatchObject({
          method: "POST",
          headers: { "x-d7-thread-id": "fresh" },
          body: call,
        });
        expect(http.requests.filter((req) => req.method === "GET")).toHaveLength(2);
        catalog = [offered("t3_thread_launch")];
        const malformed = yield* issue("malformed");
        expect(yield* listed(malformed)).toEqual(local);
        expect(yield* rpc(malformed, "tools/call", call)).toHaveProperty("error");
        const child = yield* issue("child", true);
        expect(yield* listed(child)).toEqual(local);
        expect(yield* rpc(child, "tools/call", call)).toHaveProperty("error");
        yield* Ref.set(credentialsRef, null);
        expect(yield* rpc(fresh, "tools/call", call)).toHaveProperty("error");
        expect(http.requests.filter((req) => req.method === "POST")).toHaveLength(2);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "d7 workstream CRUD & link tools forward payloads and default link thread to caller scope",
  () =>
    Effect.gen(function* () {
      const http = makeMockHttpClient((request) => {
        const parsed = new URL(request.url);
        if (parsed.pathname === "/api/dockyard/workstreams" && request.method === "POST") {
          return {
            status: 201,
            body: {
              workstream: {
                id: "ws_1",
                title: "Polish",
              },
            },
          };
        }
        if (parsed.pathname === "/api/dockyard/workstreams" && request.method === "GET") {
          return { status: 200, body: { workstreams: [{ id: "ws_1" }] } };
        }
        if (parsed.pathname === "/api/dockyard/workstreams/ws_1" && request.method === "GET") {
          return { status: 200, body: { workstream: { id: "ws_1" }, items: [], threads: [] } };
        }
        if (parsed.pathname === "/api/dockyard/workstreams/ws_1" && request.method === "PATCH") {
          return { status: 200, body: { workstream: { id: "ws_1", status: "paused" } } };
        }
        if (
          parsed.pathname === "/api/dockyard/workstreams/ws_1/items" &&
          request.method === "POST"
        ) {
          return { status: 201, body: { item: { id: "item_1", kind: "check" } } };
        }
        if (
          parsed.pathname === "/api/dockyard/workstreams/ws_1/threads" &&
          request.method === "POST"
        ) {
          return { status: 200, body: { threads: [{ threadId: TEST_THREAD_ID }] } };
        }
        return { status: 404, body: { error: "not found" } };
      });
      const codexInstanceId = ProviderInstanceId.make("codex");
      const testLayer = makeHandlerTestLayer({
        credentials: makeCredentials(),
        httpLayer: http.layer,
        threadShell: makeThreadShell({
          providerInstanceId: codexInstanceId,
          persistentIdentity: null,
        }),
        scope: {
          thread: {
            threadId: TEST_THREAD_ID,
            providerSessionId: "provider-session-1",
            providerInstanceId: codexInstanceId,
          },
        },
      });

      yield* Effect.gen(function* () {
        const created = yield* callTool("d7_create_workstream", {
          title: "Collaborative features polish",
          goal: "Polish workstream & multiplayer UX",
          teamSlug: "core-eng",
          projectRepos: ["semistrict/d7"],
        });
        expect(created).toMatchObject({
          workstream: { id: "ws_1", title: "Polish" },
          linkedCurrentThread: false,
          offerLinkCurrentThread: true,
        });

        const listed = yield* callTool("d7_list_workstreams", { teamSlug: "core-eng" });
        expect(listed).toEqual({ workstreams: [{ id: "ws_1" }] });

        const detail = yield* callTool("d7_get_workstream", { workstreamId: "ws_1" });
        expect(detail).toEqual({ workstream: { id: "ws_1" }, items: [], threads: [] });

        const updated = yield* callTool("d7_update_workstream", {
          workstreamId: "ws_1",
          status: "paused",
          projectRepos: ["semistrict/d7", "semistrict/web"],
        });
        expect(updated).toEqual({ workstream: { id: "ws_1", status: "paused" } });

        const addedItem = yield* callTool("d7_add_workstream_item", {
          workstreamId: "ws_1",
          kind: "check",
          title: "CI green",
          status: "passing",
        });
        expect(addedItem).toEqual({ item: { id: "item_1", kind: "check" } });

        const linked = yield* callTool("d7_link_workstream_thread", {
          workstreamId: "ws_1",
        });
        expect(linked).toEqual({
          workstreamId: "ws_1",
          linked: [
            { threadId: TEST_THREAD_ID, title: "Investigate checkout flake", movedFrom: [] },
          ],
          failed: [],
        });
      }).pipe(Effect.provide(testLayer));

      expect(
        http.requests.map((r) => {
          const parsed = new URL(r.url);
          return `${r.method} ${parsed.pathname}${parsed.search}`;
        }),
      ).toEqual([
        "POST /api/dockyard/workstreams",
        "GET /api/dockyard/workstreams?teamSlug=core-eng",
        "GET /api/dockyard/workstreams/ws_1?acknowledgeObserved=1",
        "PATCH /api/dockyard/workstreams/ws_1",
        "POST /api/dockyard/workstreams/ws_1/items",
        "POST /api/dockyard/workstreams/ws_1/threads",
      ]);
      expect(http.requests.slice(4).map((r) => r.headers["x-d7-thread-id"])).toEqual(
        Array(2).fill(TEST_THREAD_ID),
      );
      expect(http.requests[0]?.body).toMatchObject({
        projectRepos: ["semistrict/d7"],
      });
      expect(http.requests[3]?.body).toMatchObject({
        projectRepos: ["semistrict/d7", "semistrict/web"],
      });
      expect(http.requests[5]?.body).toMatchObject({
        threadId: TEST_THREAD_ID,
        environmentId: TEST_ENV_ID,
      });
    }),
);

it.effect(
  "d7_create_workstream links current thread only when linkCurrentThread is true without setting coordinator",
  () =>
    Effect.gen(function* () {
      const http = makeMockHttpClient(({ method, url }) => {
        const parsed = new URL(url);
        if (parsed.pathname === "/api/dockyard/workstreams" && method === "POST") {
          return {
            status: 201,
            body: { workstream: { id: "ws_linked", title: "Linked" } },
          };
        }
        if (
          parsed.pathname === "/api/dockyard/workstreams/ws_linked/threads" &&
          method === "POST"
        ) {
          return { status: 200, body: { threads: [{ threadId: TEST_THREAD_ID }] } };
        }
        return { status: 404, body: { error: "not found" } };
      });
      const testLayer = makeHandlerTestLayer({
        credentials: makeCredentials(),
        httpLayer: http.layer,
        scope: {
          thread: {
            threadId: TEST_THREAD_ID,
            providerSessionId: "provider-session-1",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
        },
      });
      const created = yield* callTool("d7_create_workstream", {
        title: "Linked",
        linkCurrentThread: true,
      }).pipe(Effect.provide(testLayer));
      expect(created).toEqual({
        workstream: { id: "ws_linked", title: "Linked" },
        linkedCurrentThread: true,
      });
      expect(http.requests.map((r) => `${r.method} ${new URL(r.url).pathname}`)).toEqual([
        "POST /api/dockyard/workstreams",
        "POST /api/dockyard/workstreams/ws_linked/threads",
      ]);
      expect(http.requests[0]?.body).toEqual({ title: "Linked" });
    }),
);

it.effect("organizes several threads at once, each under its own title, and reports the rest", () =>
  Effect.gen(function* () {
    const localId = ThreadId.make("thread-local");
    const sharedId = ThreadId.make("thread-shared");
    const unknownId = ThreadId.make("thread-unknown");
    const http = makeMockHttpClient(({ method, url }) => {
      const { pathname } = new URL(url);
      if (pathname === `/api/dockyard/threads/${sharedId}/access`) {
        return {
          status: 200,
          body: { access: { environmentId: "env-other", title: "Shared elsewhere" } },
        };
      }
      if (pathname === `/api/dockyard/threads/${localId}/workstream-context`) {
        return {
          status: 200,
          body: {
            workstreams: [
              { workstreamId: "ws_old", title: "Old" },
              { workstreamId: "ws_1", title: "New" },
            ],
          },
        };
      }
      if (pathname.endsWith("/workstream-context"))
        return { status: 200, body: { workstreams: [] } };
      if (method === "POST" || method === "DELETE") return { status: 200, body: {} };
      return { status: 404, body: { error: "not found" } };
    });
    const result = yield* callTool("d7_link_workstream_thread", {
      workstreamId: "ws_1",
      threadIds: [localId, sharedId, unknownId],
      move: true,
    }).pipe(
      Effect.provide(
        makeHandlerTestLayer({
          credentials: makeCredentials(),
          httpLayer: http.layer,
          // Writes need a live caller, which `liveThreadsLayer` runs on Codex.
          scope: {
            thread: {
              threadId: TEST_THREAD_ID,
              providerSessionId: "provider-session-1",
              providerInstanceId: ProviderInstanceId.make("codex"),
            },
          },
          otherThreads: [
            { ...makeThreadShell(), id: localId, title: "Fix the cart", branch: "fix/cart" },
          ],
        }),
      ),
    );

    expect(result).toMatchObject({
      linked: [
        { threadId: localId, title: "Fix the cart", movedFrom: ["ws_old"] },
        { threadId: sharedId, title: "Shared elsewhere", movedFrom: [] },
      ],
      failed: [{ threadId: unknownId }],
    });
    const writes = http.requests.filter(({ method }) => method !== "GET");
    expect(writes.filter(({ method }) => method === "POST").map(({ body }) => body)).toEqual(
      expect.arrayContaining([
        {
          threadId: localId,
          environmentId: TEST_ENV_ID,
          title: "Fix the cart",
          branch: "fix/cart",
        },
        { threadId: sharedId, environmentId: "env-other", title: "Shared elsewhere" },
      ]),
    );
    expect(
      writes.filter(({ method }) => method === "DELETE").map(({ url }) => new URL(url).pathname),
    ).toEqual([`/api/dockyard/workstreams/ws_old/threads/${localId}`]);
  }),
);

it.effect(
  "d7_set_workstream_coordinator gives an ordinary thread the workstream coordinator persistent identity",
  () =>
    Effect.gen(function* () {
      const dispatched: Array<Record<string, unknown>> = [];
      const http = makeMockHttpClient(({ method, url }) => {
        const { pathname } = new URL(url);
        if (pathname === "/api/dockyard/thread-tools" && method === "POST") {
          return {
            status: 200,
            body: {
              workstreamId: "ws_sec",
              workstreamTitle: "Security Minder",
              coordinator: {
                threadId: TEST_THREAD_ID,
                avatarSeed: "workstream-coordinator:ws_sec",
              },
              previousThreadId: "d7:coordinator:ws_sec:old",
              handoff: null,
            },
          };
        }
        return { status: 404, body: { error: "not found" } };
      });
      const layer = makeHandlerTestLayer({
        credentials: makeCredentials(),
        httpLayer: http.layer,
        threadShell: {
          ...makeThreadShell(),
          title: "Security Minder",
          persistentIdentity: null,
        },
        dispatched,
      });

      yield* Effect.gen(function* () {
        const client = yield* DockyardTaskClient.DockyardTaskClient;
        yield* client.callThreadTool("d7_set_workstream_coordinator", {
          workstreamId: "ws_sec",
          active: true,
        });
      }).pipe(Effect.provideService(CallingThread, TEST_THREAD_ID), Effect.provide(layer));

      expect(dispatched).toHaveLength(1);
      expect(dispatched[0]).toMatchObject({
        type: "thread.persistent-identity.set",
        threadId: TEST_THREAD_ID,
        persistentIdentity: {
          name: "Security Minder",
          description:
            'Coordinates workstream "Security Minder" (ws_sec): keeps tasks, checks, notes, and linked thread states accurate and drives work forward.',
          avatarSeed: "workstream-coordinator:ws_sec",
        },
      });
    }),
);

it.effect(
  "d7_set_workstream_coordinator names untitled threads from the workstream and preserves existing persistent identities",
  () =>
    Effect.gen(function* () {
      const untitledDispatched: Array<Record<string, unknown>> = [];
      const http = makeMockHttpClient(({ method, url }) => {
        const { pathname } = new URL(url);
        if (pathname === "/api/dockyard/thread-tools" && method === "POST") {
          return {
            status: 200,
            body: {
              workstreamId: "ws_sec",
              coordinator: {
                threadId: TEST_THREAD_ID,
                avatarSeed: "workstream-coordinator:ws_sec",
              },
              previousThreadId: null,
              handoff: null,
            },
          };
        }
        if (pathname === "/api/dockyard/workstreams/ws_sec" && method === "GET") {
          return {
            status: 200,
            body: { workstream: { id: "ws_sec", title: "Security Minder" } },
          };
        }
        return { status: 404, body: { error: "not found" } };
      });

      const untitledLayer = makeHandlerTestLayer({
        credentials: makeCredentials(),
        httpLayer: http.layer,
        threadShell: {
          ...makeThreadShell(),
          title: "New thread",
          persistentIdentity: null,
        },
        dispatched: untitledDispatched,
      });
      yield* Effect.gen(function* () {
        const client = yield* DockyardTaskClient.DockyardTaskClient;
        yield* client.callThreadTool("d7_set_workstream_coordinator", {
          workstreamId: "ws_sec",
          active: true,
        });
      }).pipe(Effect.provideService(CallingThread, TEST_THREAD_ID), Effect.provide(untitledLayer));

      expect(untitledDispatched).toHaveLength(1);
      expect(untitledDispatched[0]).toMatchObject({
        type: "thread.persistent-identity.set",
        threadId: TEST_THREAD_ID,
        persistentIdentity: {
          name: "Security Minder Coordinator",
          avatarSeed: "workstream-coordinator:ws_sec",
        },
      });

      const existingIdentityDispatched: Array<Record<string, unknown>> = [];
      const existingIdentityLayer = makeHandlerTestLayer({
        credentials: makeCredentials(),
        httpLayer: http.layer,
        threadShell: {
          ...makeThreadShell(),
          title: "Bouncer Fixer",
          persistentIdentity: {
            name: "Bouncer Fixer" as never,
            description: "Owns Bouncer bugs." as never,
            avatarSeed: "custom-bouncer-seed" as never,
          },
        },
        dispatched: existingIdentityDispatched,
      });
      yield* Effect.gen(function* () {
        const client = yield* DockyardTaskClient.DockyardTaskClient;
        yield* client.callThreadTool("d7_set_workstream_coordinator", {
          workstreamId: "ws_sec",
          active: true,
        });
      }).pipe(
        Effect.provideService(CallingThread, TEST_THREAD_ID),
        Effect.provide(existingIdentityLayer),
      );
      expect(existingIdentityDispatched).toHaveLength(0);
    }),
);

it.effect(
  "forwards task priority and search filters across d7_add_workstream_item, d7_update_workstream_item, d7_suggest_task, and d7_list_tasks",
  () =>
    Effect.gen(function* () {
      const http = makeMockHttpClient(() => ({ status: 200, body: { ok: true, tasks: [] } }));
      const codexInstanceId = ProviderInstanceId.make("codex");
      const threadShell = makeThreadShell({
        providerInstanceId: codexInstanceId,
        modelSelection: {
          instanceId: codexInstanceId,
          model: "gpt-6.3-astra",
          options: [{ id: "effort", value: "medium" }],
        },
      });
      const gitLayer = makeGitDriverLayer(() => ({ exitCode: 128, stdout: "" }));
      const layer = makeHandlerTestLayer({
        credentials: makeCredentials(),
        httpLayer: http.layer,
        threadShell,
        gitLayer,
        scope: {
          thread: {
            threadId: TEST_THREAD_ID,
            providerSessionId: "provider-session-1",
            providerInstanceId: codexInstanceId,
          },
        },
      });

      yield* Effect.gen(function* () {
        yield* callTool("d7_add_workstream_item", {
          workstreamId: "ws_sec",
          kind: "task",
          title: "Patch SSRF",
          priority: "urgent",
        });
        yield* callTool("d7_update_workstream_item", {
          workstreamId: "ws_sec",
          itemId: "wsi_1",
          priority: "none",
        });
        yield* callTool("d7_suggest_task", {
          workstreamId: "ws_sec",
          title: "Follow up on CSP",
          prompt: "Tighten CSP directives.",
          priority: "high",
        });
        yield* callTool("d7_list_tasks", {
          workstreamId: "ws_sec",
          status: "review",
          priority: "urgent",
          search: "SSRF",
        });
      }).pipe(Effect.provide(layer));

      expect(http.requests).toHaveLength(4);
      expect(http.requests[0]?.body).toMatchObject({
        kind: "task",
        title: "Patch SSRF",
        priority: "urgent",
      });
      expect(http.requests[1]?.body).toEqual({ priority: null });
      expect(http.requests[2]?.body).toMatchObject({
        title: "Follow up on CSP",
        priority: "high",
      });
      const listUrl = new URL(http.requests[3]!.url);
      expect(listUrl.pathname).toBe("/api/dockyard/tasks");
      expect(listUrl.searchParams.get("workstreamId")).toBe("ws_sec");
      expect(listUrl.searchParams.get("status")).toBe("review");
      expect(listUrl.searchParams.get("priority")).toBe("urgent");
      expect(listUrl.searchParams.get("search")).toBe("SSRF");
    }),
);

it.effect(
  "forwards task tags, projectRepos, tag/project filters, and d7_reorder_workstream_tasks",
  () =>
    Effect.gen(function* () {
      const http = makeMockHttpClient(() => ({ status: 200, body: { ok: true, tasks: [] } }));
      const codexInstanceId = ProviderInstanceId.make("codex");
      const threadShell = makeThreadShell({
        providerInstanceId: codexInstanceId,
        modelSelection: {
          instanceId: codexInstanceId,
          model: "gpt-6.3-astra",
        },
      });
      const gitLayer = makeGitDriverLayer(() => ({ exitCode: 128, stdout: "" }));
      const layer = makeHandlerTestLayer({
        credentials: makeCredentials(),
        httpLayer: http.layer,
        threadShell,
        gitLayer,
        scope: {
          thread: {
            threadId: TEST_THREAD_ID,
            providerSessionId: "provider-session-1",
            providerInstanceId: codexInstanceId,
          },
        },
      });

      yield* Effect.gen(function* () {
        yield* callTool("d7_add_workstream_item", {
          workstreamId: "ws_sec",
          kind: "task",
          title: "Fix Linux read tool injection",
          tags: ["security", "severity:high", "pr:9"],
          projectRepos: ["semistrict/d7"],
        });
        yield* callTool("d7_update_workstream_item", {
          workstreamId: "ws_sec",
          itemId: "wsi_1",
          tags: ["security", "severity:critical"],
          projectRepos: ["semistrict/d7", "semistrict/hotbed"],
        });
        yield* callTool("d7_reorder_workstream_tasks", {
          workstreamId: "ws_sec",
          taskIds: ["wsi_2", "wsi_1"],
          beforeTaskId: "wsi_3",
        });
        yield* callTool("d7_list_tasks", {
          workstreamId: "ws_sec",
          tags: ["security", "pr:*"],
          projectRepo: "semistrict/d7",
        });
      }).pipe(Effect.provide(layer));

      expect(http.requests).toHaveLength(4);
      expect(http.requests[0]?.body).toMatchObject({
        kind: "task",
        tags: ["security", "severity:high", "pr:9"],
        projectRepos: ["semistrict/d7"],
      });
      expect(http.requests[1]?.body).toEqual({
        tags: ["security", "severity:critical"],
        projectRepos: ["semistrict/d7", "semistrict/hotbed"],
      });
      expect(new URL(http.requests[2]!.url).pathname).toBe(
        "/api/dockyard/workstreams/ws_sec/tasks/reorder",
      );
      expect(http.requests[2]?.body).toEqual({
        taskIds: ["wsi_2", "wsi_1"],
        beforeTaskId: "wsi_3",
      });
      const listUrl = new URL(http.requests[3]!.url);
      expect(listUrl.searchParams.getAll("tag")).toEqual(["security", "pr:*"]);
      expect(listUrl.searchParams.get("projectRepo")).toBe("semistrict/d7");
    }),
);

it.effect("d7_task_action claim forwards an explicit threadId for another working thread", () =>
  Effect.gen(function* () {
    const http = makeMockHttpClient(() => ({ status: 200, body: { item: { id: "wsi_1" } } }));
    const codexInstanceId = ProviderInstanceId.make("codex");
    const threadShell = makeThreadShell({
      providerInstanceId: codexInstanceId,
      modelSelection: {
        instanceId: codexInstanceId,
        model: "gpt-6.3-astra",
      },
    });
    const localWorkerId = ThreadId.make("local-worker-thread");
    const localWorkerShell = makeThreadShell({
      id: localWorkerId,
      providerInstanceId: codexInstanceId,
      modelSelection: {
        instanceId: codexInstanceId,
        model: "gpt-6.3-astra",
      },
    });
    const gitLayer = makeGitDriverLayer(() => ({ exitCode: 128, stdout: "" }));
    const layer = makeHandlerTestLayer({
      credentials: makeCredentials(),
      httpLayer: http.layer,
      threadShell,
      otherThreads: [localWorkerShell],
      gitLayer,
      scope: {
        thread: {
          threadId: TEST_THREAD_ID,
          providerSessionId: "provider-session-1",
          providerInstanceId: codexInstanceId,
        },
      },
    });

    yield* Effect.gen(function* () {
      yield* callTool("d7_task_action", {
        workstreamId: "ws_sec",
        itemId: "wsi_1",
        action: "claim",
        threadId: localWorkerId,
      });
      yield* callTool("d7_task_action", {
        workstreamId: "ws_sec",
        itemId: "wsi_2",
        action: "claim",
        threadId: ThreadId.make("remote-worker-thread"),
      });
    }).pipe(Effect.provide(layer));

    expect(http.requests).toHaveLength(2);
    expect(new URL(http.requests[0]!.url).pathname).toBe(
      "/api/dockyard/workstreams/ws_sec/items/wsi_1/claim",
    );
    expect(http.requests[0]?.body).toEqual({
      linkedThreadId: "local-worker-thread",
      linkedEnvironmentId: TEST_ENV_ID,
    });
    expect(new URL(http.requests[1]!.url).pathname).toBe(
      "/api/dockyard/workstreams/ws_sec/items/wsi_2/claim",
    );
    expect(http.requests[1]?.body).toEqual({
      linkedThreadId: "remote-worker-thread",
      linkedEnvironmentId: null,
    });
  }),
);

it.effect(
  "forwards coordinatorModelSelection through d7_create_workstream and d7_update_workstream",
  () =>
    Effect.gen(function* () {
      const http = makeMockHttpClient((req) =>
        req.method === "POST"
          ? { status: 201, body: { workstream: { id: "ws_coord" } } }
          : { status: 200, body: { workstream: { id: "ws_coord" } } },
      );
      const codexInstanceId = ProviderInstanceId.make("codex");
      const threadShell = makeThreadShell({
        providerInstanceId: codexInstanceId,
        modelSelection: {
          instanceId: codexInstanceId,
          model: "gpt-6.3-astra",
        },
      });
      const gitLayer = makeGitDriverLayer(() => ({ exitCode: 128, stdout: "" }));
      const layer = makeHandlerTestLayer({
        credentials: makeCredentials(),
        httpLayer: http.layer,
        threadShell,
        gitLayer,
        scope: {
          thread: {
            threadId: TEST_THREAD_ID,
            providerSessionId: "provider-session-1",
            providerInstanceId: codexInstanceId,
          },
        },
      });

      yield* Effect.gen(function* () {
        yield* callTool("d7_create_workstream", {
          title: "Coordinator Model Test",
          coordinatorModelSelection: {
            instanceId: "codex",
            model: "gpt-6.3-astra",
            options: [{ id: "reasoningEffort", value: "high" }],
          },
          linkCurrentThread: false,
        });
        yield* callTool("d7_update_workstream", {
          workstreamId: "ws_coord",
          coordinatorModelSelection: null,
        });
      }).pipe(Effect.provide(layer));

      expect(http.requests).toHaveLength(2);
      expect(http.requests[0]?.body).toMatchObject({
        title: "Coordinator Model Test",
        coordinatorModelSelection: {
          instanceId: "codex",
          model: "gpt-6.3-astra",
          options: [{ id: "reasoningEffort", value: "high" }],
        },
      });
      expect(http.requests[1]?.body).toEqual({
        coordinatorModelSelection: null,
      });
    }),
);

it.effect(
  "exposes cloud org tools to write-capable outside MCP clients without a thread and hides them from read-only clients",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const dockyardLinkLayer = Layer.succeed(
          DockyardLink.DockyardLink,
          DockyardLink.DockyardLink.of({
            command: () => Effect.succeed({ status: "idle", origin: "https://d7.example.test" }),
            credentials: Effect.succeed(makeCredentials()),
            prepareBrowserLogin: Effect.succeed(null),
            completeBrowserLogin: () =>
              Effect.succeed({ status: "idle", origin: "https://d7.example.test" }),
          }),
        );
        const envLayer = Layer.succeed(
          ServerEnvironment.ServerEnvironment,
          ServerEnvironment.ServerEnvironment.of({
            getEnvironmentId: Effect.succeed(TEST_ENV_ID),
            getDescriptor: Effect.succeed(makeDescriptor()),
          }),
        );
        const registryContext = yield* Layer.build(
          McpSessionRegistry.layer.pipe(Layer.provide(envLayer), Layer.provide(NodeCrypto.layer)),
        );
        const http = makeMockHttpClient((request) => {
          if (request.url !== "https://d7.example.test/api/dockyard/thread-tools")
            return { status: 404, body: {} };
          if (request.method === "GET") {
            return {
              status: 200,
              body: {
                tools: [
                  {
                    name: "d7_move_workstream_items",
                    description: "Move items",
                    inputSchema: {
                      type: "object",
                      properties: {
                        sourceWorkstreamId: { type: "string" },
                        destinationWorkstreamId: { type: "string" },
                        itemIds: { type: "array", items: { type: "string" } },
                      },
                      required: ["sourceWorkstreamId", "destinationWorkstreamId", "itemIds"],
                    },
                  },
                ],
              },
            };
          }
          return { status: 200, body: { movedItems: [{ id: "wsi_1", workstreamId: "ws_2" }] } };
        });
        const clientAuthLayer = Layer.succeed(McpHttpServer.McpClientAuthenticator, {
          authenticate: (request) => {
            const auth = request.headers.authorization;
            if (auth === "Bearer outside-rw") {
              return Effect.succeed({
                environmentId: TEST_ENV_ID,
                requestNamespace: "client:outside-rw",
                thread: undefined,
                client: {
                  sessionId: "sess-rw",
                  label: "External RW",
                  access: "full-access" as const,
                },
                capabilities: new Set(["orchestration" as const]),
                issuedAt: DateTime.toEpochMillis(EPOCH),
                dockyardLinked: true,
              });
            }
            if (auth === "Bearer outside-ro") {
              return Effect.succeed({
                environmentId: TEST_ENV_ID,
                requestNamespace: "client:outside-ro",
                thread: undefined,
                client: {
                  sessionId: "sess-ro",
                  label: "External RO",
                  access: "read-only" as const,
                },
                capabilities: new Set(["orchestration" as const]),
                issuedAt: DateTime.toEpochMillis(EPOCH),
                dockyardLinked: true,
              });
            }
            return Effect.undefined;
          },
        });
        const serverLayer = McpHttpServer.layerMcpTransport(
          McpHttpServer.layerDockyardTaskToolkit,
        ).pipe(
          Layer.provide(dockyardLinkLayer),
          Layer.provide(http.layer),
          Layer.provide(NodePath.layer),
          Layer.provide(envLayer),
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
          Layer.provide(clientAuthLayer),
          Layer.provide(Layer.succeedContext(registryContext)),
        );
        yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
          Layer.build,
        );
        const httpClient = yield* HttpClient.HttpClient;
        const rpc = (token: string, method: string, params: object = {}) =>
          Effect.gen(function* () {
            const headers = {
              accept: "application/json, text/event-stream",
              authorization: `Bearer ${token}`,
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
                    clientInfo: { name: "ext", version: "1.0.0" },
                  },
                }),
                "application/json",
              ),
            });
            const response = yield* httpClient.post("/mcp", {
              headers: {
                ...headers,
                "mcp-session-id": init.headers["mcp-session-id"]!,
                "mcp-protocol-version": "2025-06-18",
              },
              body: HttpBody.text(
                JSON.stringify({ jsonrpc: "2.0", id: 2, method, params }),
                "application/json",
              ),
            });
            const text = yield* response.text;
            const messages = text.startsWith("data:")
              ? text
                  .split("\n")
                  .filter((line) => line.startsWith("data:"))
                  .map((line) => JSON.parse(line.slice(5)) as { readonly id?: number })
              : [JSON.parse(text) as { readonly id?: number }];
            return messages.find((message) => message.id === 2) as {
              readonly result?: {
                readonly tools?: ReadonlyArray<{ readonly name: string }>;
                readonly structuredContent?: unknown;
              };
            };
          });

        const rwTools = (yield* rpc("outside-rw", "tools/list")).result?.tools?.map((t) => t.name);
        expect(rwTools).toContain("d7_move_workstream_items");
        const callRes = yield* rpc("outside-rw", "tools/call", {
          name: "d7_move_workstream_items",
          arguments: {
            sourceWorkstreamId: "ws_1",
            destinationWorkstreamId: "ws_2",
            itemIds: ["wsi_1"],
          },
        });
        expect(callRes.result?.structuredContent).toEqual({
          movedItems: [{ id: "wsi_1", workstreamId: "ws_2" }],
        });
        expect(http.requests.at(-1)?.headers["x-d7-thread-id"]).toBeUndefined();

        const roTools = (yield* rpc("outside-ro", "tools/list")).result?.tools?.map((t) => t.name);
        expect(roTools).not.toContain("d7_move_workstream_items");
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
