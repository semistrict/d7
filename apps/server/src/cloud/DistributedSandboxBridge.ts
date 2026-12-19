import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ModelSelection,
  NodeId,
  OrchestrationV2ThreadShell,
  OrchestratorMcpFailure,
  Project,
  ProjectId,
  ProviderDriverKind,
  ProviderInteractionMode,
  RunId,
  RuntimeMode,
  ThreadId,
  type OrchestrationV2LinkedSender,
  type OrchestrationV2ThreadProjection,
  type OrchestratorMcpDelegateTaskInput,
  type OrchestratorMcpTaskCancelResult,
  type OrchestratorMcpThreadRun,
  type PersistentThreadIdentity,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import type { ClientModes, McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { forkParked } from "../serverActivation.ts";

const encodeThreadShell = Schema.encodeSync(Schema.toCodecJson(OrchestrationV2ThreadShell));
const decodeThreadShellOption = Schema.decodeUnknownOption(
  Schema.toCodecJson(OrchestrationV2ThreadShell),
);
const decodeProjectOption = Schema.decodeUnknownOption(Schema.toCodecJson(Project));

class DistributedBrokerError extends Schema.TaggedError<DistributedBrokerError>()(
  "DistributedBrokerError",
  {
    message: Schema.String,
    status: Schema.optional(Schema.Number),
    brokerMessage: Schema.optional(Schema.String),
  },
) {}

const isDistributedBrokerError = Schema.is(DistributedBrokerError);

function extractBrokerErrorMessage(text: string): string | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (
      parsed &&
      typeof parsed === "object" &&
      "error" in parsed &&
      typeof parsed.error === "string" &&
      parsed.error.trim().length > 0
    ) {
      return parsed.error.trim();
    }
  } catch {
    // Plain-text response body; fall back to truncated text below.
  }
  return trimmed.slice(0, 400);
}

export class DistributedBrokerAuthError extends Schema.TaggedError<DistributedBrokerAuthError>()(
  "DistributedBrokerAuthError",
  { status: Schema.Number, message: Schema.String },
) {}

export const isDistributedBrokerAuthError = Schema.is(DistributedBrokerAuthError);

export interface SerializedMcpCallerScope {
  readonly capabilities: ReadonlyArray<string>;
  readonly thread?: {
    readonly threadId: string;
    readonly providerSessionId: string;
    readonly providerInstanceId: string;
    readonly subagent?: boolean;
  };
  readonly client?: {
    readonly sessionId: string;
    readonly label: string;
    readonly access: string;
    readonly linked?: boolean;
    readonly narrowedTo?: {
      readonly runtimeMode: RuntimeMode;
      readonly interactionMode: ProviderInteractionMode;
    };
    readonly senderThread?: OrchestrationV2LinkedSender;
    readonly hostedAppUrl?: string;
  };
}

export function serializeMcpCallerScope(
  scope: McpInvocationScope,
  resolvedCaller?: {
    readonly limits: ClientModes;
    readonly senderThread?: OrchestrationV2LinkedSender | undefined;
  },
): SerializedMcpCallerScope {
  if (scope.client) {
    return {
      capabilities: [...scope.capabilities],
      client: {
        sessionId: scope.client.sessionId,
        label: scope.client.label,
        access: scope.client.access,
        ...(scope.client.linked !== undefined ? { linked: scope.client.linked } : {}),
        ...(resolvedCaller?.limits
          ? { narrowedTo: resolvedCaller.limits }
          : scope.client.narrowedTo
            ? { narrowedTo: scope.client.narrowedTo }
            : {}),
        ...(resolvedCaller?.senderThread
          ? { senderThread: resolvedCaller.senderThread }
          : scope.client.senderThread
            ? { senderThread: scope.client.senderThread }
            : {}),
        ...(scope.client.hostedAppUrl ? { hostedAppUrl: scope.client.hostedAppUrl } : {}),
      },
    };
  }
  const effectiveLimits: ClientModes = resolvedCaller?.limits ?? {
    runtimeMode: "approval-required",
    interactionMode: "plan",
  };
  return {
    capabilities: [...scope.capabilities],
    client: {
      sessionId: scope.thread ? `thread:${scope.thread.threadId}` : "distributed-caller",
      label: resolvedCaller?.senderThread?.title ?? "thread",
      access: effectiveLimits.runtimeMode,
      narrowedTo: effectiveLimits,
      ...(resolvedCaller?.senderThread ? { senderThread: resolvedCaller.senderThread } : {}),
    },
  };
}

export function distributedDelegateBaseUrl(): string | null {
  const raw = process.env.T3CODE_DISTRIBUTED_DELEGATE_URL?.trim();
  return raw ? raw.replace(/\/+$/, "") : null;
}

export function isDistributedSandboxMode(): boolean {
  return distributedDelegateBaseUrl() !== null;
}

function distributedShellSyncUrl(): string | null {
  const raw = process.env.T3CODE_SHELL_SYNC_URL?.trim();
  return raw ? raw.replace(/\/+$/, "") : null;
}

function distributedTokenFilePath(): string | null {
  const raw = process.env.T3CODE_DISTRIBUTED_TOKEN_FILE?.trim();
  return raw || null;
}

function distributedEnvBrokerToken(): string | null {
  const raw =
    process.env.T3CODE_DISTRIBUTED_TOKEN?.trim() || process.env.DOCKYARD_BROKER_TOKEN?.trim();
  return raw || null;
}

function distributedInternalSecret(): string | null {
  const raw = process.env.T3CODE_DISTRIBUTED_INTERNAL_SECRET?.trim();
  return raw || null;
}

function constantTimeEqualStrings(a: string, b: string): boolean {
  const maxLen = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < maxLen; i++) {
    diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return diff === 0;
}

export const authenticateDistributedBrokerRequest = Effect.fn(
  "DistributedSandboxBridge.authenticateDistributedBrokerRequest",
)(function* (request: HttpServerRequest.HttpServerRequest) {
  if (!isDistributedSandboxMode()) {
    return yield* new DistributedBrokerAuthError({
      status: 404,
      message: "Distributed sandbox endpoints are disabled.",
    });
  }
  const expectedSecret = distributedInternalSecret();
  if (!expectedSecret) {
    return yield* new DistributedBrokerAuthError({
      status: 403,
      message: "Distributed broker internal secret is not configured.",
    });
  }
  const providedSecret = request.headers["x-t3-distributed-internal-secret"];
  if (
    typeof providedSecret !== "string" ||
    !constantTimeEqualStrings(providedSecret.trim(), expectedSecret)
  ) {
    return yield* new DistributedBrokerAuthError({
      status: 403,
      message: "Forbidden: valid distributed broker authority is required.",
    });
  }
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  return yield* auth.authenticateHttpRequest(request);
});

const readBrokerHeaders = Effect.fn("DistributedSandboxBridge.readBrokerHeaders")(function* () {
  let token = distributedEnvBrokerToken();
  const tokenFile = distributedTokenFilePath();
  if (tokenFile) {
    const fs = yield* FileSystem.FileSystem;
    const fromFile = yield* fs.readFileString(tokenFile).pipe(
      Effect.map((content) => content.trim()),
      Effect.orElseSucceed(() => ""),
    );
    if (fromFile) {
      token = fromFile;
    }
  }
  return {
    "content-type": "application/json",
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  } satisfies Record<string, string>;
});

const brokerRuntimeLayer = Layer.mergeAll(FetchHttpClient.layer, NodeFileSystem.layer);

const brokerPostJson = Effect.fn("DistributedSandboxBridge.brokerPostJson")(function* (
  url: string,
  body: unknown,
) {
  const client = yield* HttpClient.HttpClient;
  const headers = yield* readBrokerHeaders();
  const req = HttpClientRequest.post(url, { headers }).pipe(HttpClientRequest.bodyJsonUnsafe(body));
  const res = yield* client.execute(req);
  if (res.status < 200 || res.status >= 300) {
    const text = yield* res.text.pipe(Effect.orElseSucceed(() => ""));
    const brokerMessage = extractBrokerErrorMessage(text);
    return yield* new DistributedBrokerError({
      status: res.status,
      ...(brokerMessage ? { brokerMessage } : {}),
      message: `Broker POST ${url} failed (${res.status}): ${text.slice(0, 400)}`,
    });
  }
  return yield* res.json;
}, Effect.provide(brokerRuntimeLayer));

const brokerGetJson = Effect.fn("DistributedSandboxBridge.brokerGetJson")(function* (url: string) {
  const client = yield* HttpClient.HttpClient;
  const headers = yield* readBrokerHeaders();
  const req = HttpClientRequest.get(url, { headers });
  const res = yield* client.execute(req);
  if (res.status < 200 || res.status >= 300) {
    const text = yield* res.text.pipe(Effect.orElseSucceed(() => ""));
    const brokerMessage = extractBrokerErrorMessage(text);
    return yield* new DistributedBrokerError({
      status: res.status,
      ...(brokerMessage ? { brokerMessage } : {}),
      message: text
        ? `Broker GET ${url} failed (${res.status}): ${text.slice(0, 400)}`
        : `Broker GET ${url} failed (${res.status})`,
    });
  }
  return yield* res.json;
}, Effect.provide(brokerRuntimeLayer));

export interface DistributedDelegateLaunchResponse {
  readonly environmentId: string;
  readonly childThreadId: string;
  readonly runId?: string | null;
  readonly label?: string;
  readonly title?: string;
  readonly modelSelection: ModelSelection;
}

export const requestDistributedDelegation = Effect.fn(
  "DistributedSandboxBridge.requestDistributedDelegation",
)(function* (input: {
  readonly threads: ThreadManagementService.ThreadManagementService["Service"];
  readonly hereId: EnvironmentId;
  readonly parentThreadId: ThreadId;
  readonly parentRunId: RunId;
  readonly parentNodeId: NodeId;
  readonly parentTitle: string;
  readonly projectId: ProjectId;
  readonly task: string;
  readonly title?: string | undefined;
  readonly isolation: "shared" | "worktree";
  readonly role?: string | undefined;
  readonly modelSelection: ModelSelection;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  readonly mode: "async" | "wait";
  readonly clientRequestId: string;
  readonly commandId: CommandId;
  readonly rawInput: OrchestratorMcpDelegateTaskInput;
}) {
  const baseUrl = distributedDelegateBaseUrl();
  if (!baseUrl) {
    return yield* new OrchestratorMcpFailure({
      code: "orchestration_error",
      message: "Distributed sandbox delegation is not configured.",
    });
  }

  const rawResponse: unknown = yield* brokerPostJson(`${baseUrl}/delegate`, {
    parentThreadId: input.parentThreadId,
    parentRunId: input.parentRunId,
    parentTitle: input.parentTitle,
    projectId: input.projectId,
    task: input.task,
    title: input.title,
    isolation: input.isolation,
    role: input.role,
    modelSelection: input.modelSelection,
    runtimeMode: input.runtimeMode,
    interactionMode: input.interactionMode,
    mode: input.mode,
    clientRequestId: input.clientRequestId,
  }).pipe(
    Effect.mapError(
      (cause) =>
        new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: cause instanceof Error ? cause.message : String(cause),
        }),
    ),
  );
  const response = rawResponse as DistributedDelegateLaunchResponse;

  const childThreadId = ThreadId.make(response.childThreadId);
  const childEnvId = response.environmentId
    ? EnvironmentId.make(response.environmentId)
    : input.hereId;
  const remoteChild = {
    environmentId: childEnvId,
    threadId: childThreadId,
    label: response.label ?? "sandbox",
    title: response.title ?? input.title ?? input.parentTitle,
    ...(response.runId ? { runId: RunId.make(response.runId) } : {}),
  };

  const recorded = yield* input.threads
    .dispatch({
      type: "delegated_task.remote.request",
      commandId: input.commandId,
      parentThreadId: input.parentThreadId,
      parentRunId: input.parentRunId,
      parentNodeId: input.parentNodeId,
      task: input.task,
      ...(input.title === undefined ? {} : { title: input.title }),
      driver: ProviderDriverKind.make("remote"),
      modelSelection: response.modelSelection ?? input.modelSelection,
      remoteChild,
      completionWake: input.mode === "wait" ? "settled_only" : "always",
    })
    .pipe(
      Effect.mapError(
        (cause) =>
          new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: `Unable to record distributed delegated task: ${String(cause)}`,
          }),
      ),
    );

  const taskEvent = recorded.storedEvents.find(
    (stored) => stored.event.type === "subagent.updated",
  );
  const taskId =
    taskEvent?.event.type === "subagent.updated"
      ? taskEvent.event.payload.id
      : yield* input.threads.getThreadRecords(input.parentThreadId, ["subagents"]).pipe(
          Effect.map(
            ({ subagents }) =>
              subagents.find((task) => task.remoteChild?.threadId === childThreadId)?.id,
          ),
          Effect.orElseSucceed(() => undefined),
        );

  if (taskId === undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "orchestration_error",
      message: "The distributed delegated task was not recorded.",
    });
  }

  // Bind parent taskId so settlement pushes straight back to this parent task.
  yield* brokerPostJson(`${baseUrl}/bind-task`, {
    parentThreadId: input.parentThreadId,
    childThreadId,
    taskId,
    runId: response.runId ?? null,
  }).pipe(Effect.ignore);

  return { taskId };
});

export const queryDistributedTaskRunStatus = Effect.fn(
  "DistributedSandboxBridge.queryDistributedTaskRunStatus",
)(function* (childThreadId: ThreadId): Effect.fn.Return<OrchestratorMcpThreadRun["status"] | null> {
  const baseUrl = distributedDelegateBaseUrl();
  if (!baseUrl) return null;
  const raw = yield* brokerGetJson(
    `${baseUrl}/task-status?childThreadId=${encodeURIComponent(childThreadId)}`,
  ).pipe(Effect.orElseSucceed(() => null));
  const s =
    raw && typeof raw === "object" && "status" in raw && typeof raw.status === "string"
      ? raw.status
      : null;
  if (
    s === "queued" ||
    s === "preparing" ||
    s === "starting" ||
    s === "running" ||
    s === "waiting" ||
    s === "completed" ||
    s === "failed" ||
    s === "cancelled" ||
    s === "interrupted" ||
    s === "rolled_back"
  ) {
    return s;
  }
  return null;
});

export const cancelDistributedTask = Effect.fn("DistributedSandboxBridge.cancelDistributedTask")(
  function* (input: {
    readonly threads: ThreadManagementService.ThreadManagementService["Service"];
    readonly random: SecureRandom.SecureRandom["Service"];
    readonly parentThreadId: ThreadId;
    readonly childThreadId: ThreadId;
    readonly taskId: NodeId;
    readonly reason?: string | undefined;
  }): Effect.fn.Return<OrchestratorMcpTaskCancelResult, OrchestratorMcpFailure> {
    const baseUrl = distributedDelegateBaseUrl();
    if (!baseUrl) {
      return yield* new OrchestratorMcpFailure({
        code: "orchestration_error",
        message: "Distributed sandbox mode is not configured.",
      });
    }
    yield* brokerPostJson(`${baseUrl}/task-cancel`, {
      parentThreadId: input.parentThreadId,
      childThreadId: input.childThreadId,
      taskId: input.taskId,
      reason: input.reason,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: `Failed to cancel remote child task: ${cause instanceof Error ? cause.message : String(cause)}`,
          }),
      ),
    );

    const nonce = yield* input.random.uuidV4();
    yield* input.threads
      .dispatch({
        type: "delegated_task.remote.complete",
        commandId: CommandId.make(`command:distributed-task-cancel:${input.taskId}:${nonce}`),
        parentThreadId: input.parentThreadId,
        taskId: input.taskId,
        status: "cancelled",
        result: input.reason?.trim() || "Task cancelled.",
        stoppedThere: "stopped",
      })
      .pipe(Effect.ignore);

    return {
      taskId: input.taskId,
      status: "cancel_requested",
    } satisfies OrchestratorMcpTaskCancelResult;
  },
);

export const listDistributedThreadShells = Effect.fn(
  "DistributedSandboxBridge.listDistributedThreadShells",
)(function* (
  projectId: ProjectId | null,
): Effect.fn.Return<ReadonlyArray<OrchestrationV2ThreadShell>, OrchestratorMcpFailure, never> {
  const baseUrl = distributedDelegateBaseUrl();
  if (!baseUrl) return [];
  const query = projectId ? `?projectId=${encodeURIComponent(projectId)}` : "";
  const raw = yield* brokerGetJson(`${baseUrl}/threads${query}`).pipe(
    Effect.mapError(
      (cause) =>
        new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: `Unable to list distributed threads: ${cause instanceof Error ? cause.message : String(cause)}`,
        }),
    ),
  );
  const shellsRaw =
    raw && typeof raw === "object" && "shells" in raw && Array.isArray(raw.shells)
      ? raw.shells
      : [];
  const decoded: Array<OrchestrationV2ThreadShell> = [];
  for (const item of shellsRaw) {
    const parsed = decodeThreadShellOption(item);
    if (Option.isSome(parsed)) {
      decoded.push(parsed.value);
    }
  }
  return decoded;
});

export const listDistributedProjects = Effect.fn(
  "DistributedSandboxBridge.listDistributedProjects",
)(function* (): Effect.fn.Return<ReadonlyArray<Project>, OrchestratorMcpFailure, never> {
  const baseUrl = distributedDelegateBaseUrl();
  if (!baseUrl) return [];
  const raw = yield* brokerGetJson(`${baseUrl}/projects`).pipe(
    Effect.mapError(
      (cause) =>
        new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: `Unable to list distributed projects: ${cause instanceof Error ? cause.message : String(cause)}`,
        }),
    ),
  );
  const projectsRaw =
    raw && typeof raw === "object" && "projects" in raw && Array.isArray(raw.projects)
      ? raw.projects
      : [];
  const decoded: Array<Project> = [];
  for (const item of projectsRaw) {
    const parsed = decodeProjectOption(item);
    if (Option.isSome(parsed)) {
      decoded.push(parsed.value);
    }
  }
  return decoded;
});

export const invokeDistributedThreadMcp = Effect.fn(
  "DistributedSandboxBridge.invokeDistributedThreadMcp",
)(function* <T>(input: {
  readonly targetThreadId: ThreadId;
  readonly method:
    | "readThread"
    | "sendToThread"
    | "interruptThread"
    | "waitForThread"
    | "updateThreadMetadata";
  readonly payload: unknown;
  readonly callerScope: SerializedMcpCallerScope;
  readonly senderThread?: OrchestrationV2LinkedSender | undefined;
}): Effect.fn.Return<T, OrchestratorMcpFailure, never> {
  const baseUrl = distributedDelegateBaseUrl();
  if (!baseUrl) {
    return yield* new OrchestratorMcpFailure({
      code: "orchestration_error",
      message: "Distributed sandbox mode is not configured.",
    });
  }
  const raw = yield* brokerPostJson(`${baseUrl}/thread-rpc`, {
    targetThreadId: input.targetThreadId,
    method: input.method,
    input: input.payload,
    callerScope: input.callerScope,
    ...(input.senderThread ? { senderThread: input.senderThread } : {}),
  }).pipe(
    Effect.mapError(
      (cause) =>
        new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: cause instanceof Error ? cause.message : String(cause),
        }),
    ),
  );
  if (raw && typeof raw === "object" && "error" in raw && typeof raw.error === "string") {
    return yield* new OrchestratorMcpFailure({
      code:
        "code" in raw && typeof raw.code === "string"
          ? (raw.code as OrchestratorMcpFailure["code"])
          : "orchestration_error",
      message: raw.error,
    });
  }
  return raw as T;
});

function distributedHttpErrorResponse(error: unknown) {
  if (isDistributedBrokerAuthError(error)) {
    return HttpServerResponse.jsonUnsafe({ error: error.message }, { status: error.status });
  }
  if (error && typeof error === "object" && "_tag" in error) {
    const tag = String(error._tag);
    if (tag.startsWith("ServerAuth")) {
      return HttpServerResponse.jsonUnsafe({ error: "Unauthorized" }, { status: 401 });
    }
  }
  return HttpServerResponse.jsonUnsafe({ error: String(error) }, { status: 500 });
}

/**
 * Internal authenticated HTTP endpoints inside each per-thread `t3 serve` container so
 * `WorkspaceHubDO` can launch delegated child threads, push distributed task completions
 * (waking the parent turn automatically), sync org project IDs, inspect status, and cancel child runs.
 */
export const layerDistributedSandboxHttp = Layer.mergeAll(
  HttpRouter.add(
    "POST",
    "/api/internal/distributed-task/complete",
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      yield* authenticateDistributedBrokerRequest(request);
      const random = yield* SecureRandom.SecureRandom;
      const body = (yield* request.json) as {
        parentThreadId?: string;
        taskId?: string;
        status?: "completed" | "failed" | "cancelled" | "interrupted";
        result?: string;
        executedModel?: string;
      };
      if (!body.parentThreadId || !body.taskId || !body.status) {
        return HttpServerResponse.jsonUnsafe({ error: "Missing required fields" }, { status: 400 });
      }
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const nonce = yield* random.uuidV4();
      yield* threads.dispatch({
        type: "delegated_task.remote.complete",
        commandId: CommandId.make(`command:distributed-complete:${body.taskId}:${nonce}`),
        parentThreadId: ThreadId.make(body.parentThreadId),
        taskId: NodeId.make(body.taskId),
        status: body.status,
        result: body.result ?? "",
        stoppedThere: body.status === "cancelled" ? "stopped" : "ran-out",
        ...(body.executedModel ? { executedModel: body.executedModel } : {}),
      });
      return HttpServerResponse.jsonUnsafe({ ok: true }, { status: 200 });
    }).pipe(Effect.catch((error) => Effect.succeed(distributedHttpErrorResponse(error)))),
  ),
  HttpRouter.add(
    "POST",
    "/api/internal/distributed-task/launch",
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      yield* authenticateDistributedBrokerRequest(request);
      const random = yield* SecureRandom.SecureRandom;
      const body = (yield* request.json) as {
        threadId: string;
        projectId: string;
        title: string;
        message: string;
        modelSelection: ModelSelection;
        runtimeMode?: RuntimeMode;
        interactionMode?: ProviderInteractionMode;
        delegatedFrom?: {
          environmentId: string;
          threadId: string;
          title?: string;
        };
      };
      if (!body.threadId || !body.projectId || !body.message || !body.modelSelection) {
        return HttpServerResponse.jsonUnsafe({ error: "Missing launch fields" }, { status: 400 });
      }
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const threadId = ThreadId.make(body.threadId);
      const projectId = ProjectId.make(body.projectId);
      const messageId = MessageId.make(yield* random.uuidV4());

      const created = yield* threads.dispatch({
        type: "thread.create",
        createdBy: "agent",
        creationSource: "mcp",
        commandId: CommandId.make(`command:distributed-launch:${threadId}`),
        threadId,
        projectId,
        title: body.title || "Subagent task",
        ...(body.title ? { titleRenamed: true } : {}),
        modelSelection: body.modelSelection,
        runtimeMode: body.runtimeMode ?? "full-access",
        interactionMode: body.interactionMode ?? "default",
        branch: null,
        worktreePath: null,
        ...(body.delegatedFrom
          ? {
              delegatedFrom: {
                environmentId: EnvironmentId.make(body.delegatedFrom.environmentId),
                threadId: ThreadId.make(body.delegatedFrom.threadId),
                title: body.delegatedFrom.title ?? body.title ?? "Parent thread",
              },
            }
          : {}),
        initialMessage: {
          messageId,
          text: body.message,
          attachments: [],
        },
      });

      const runEvent = created.storedEvents.find((e) => e.event.type === "run.created");
      const runId = runEvent?.event.type === "run.created" ? runEvent.event.payload.id : null;
      return HttpServerResponse.jsonUnsafe(
        {
          ok: true,
          threadId,
          runId,
          modelSelection: body.modelSelection,
        },
        { status: 200 },
      );
    }).pipe(Effect.catch((error) => Effect.succeed(distributedHttpErrorResponse(error)))),
  ),
  HttpRouter.add(
    "POST",
    "/api/internal/distributed-task/cancel",
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      yield* authenticateDistributedBrokerRequest(request);
      const random = yield* SecureRandom.SecureRandom;
      const body = (yield* request.json) as { threadId?: string; reason?: string };
      if (!body.threadId) {
        return HttpServerResponse.jsonUnsafe({ error: "threadId is required" }, { status: 400 });
      }
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const threadId = ThreadId.make(body.threadId);
      const shell = yield* threads.getThreadShell(threadId);
      if (!shell) {
        return HttpServerResponse.jsonUnsafe({ ok: true, alreadyGone: true }, { status: 200 });
      }
      const nonce = yield* random.uuidV4();
      yield* threads.interruptThread({
        projectId: shell.projectId,
        commandId: CommandId.make(`command:distributed-stop:${threadId}:${nonce}`),
        threadId,
        ...(body.reason ? { reason: body.reason } : {}),
      });
      return HttpServerResponse.jsonUnsafe({ ok: true }, { status: 200 });
    }).pipe(Effect.catch((error) => Effect.succeed(distributedHttpErrorResponse(error)))),
  ),
  HttpRouter.add(
    "POST",
    "/api/internal/distributed-task/project-sync",
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      yield* authenticateDistributedBrokerRequest(request);
      const body = (yield* request.json) as {
        projectId?: string;
        title?: string;
        workspaceRoot?: string;
      };
      if (!body.projectId || !body.workspaceRoot) {
        return HttpServerResponse.jsonUnsafe(
          { error: "projectId and workspaceRoot are required" },
          { status: 400 },
        );
      }
      const projects = yield* ProjectService.ProjectService;
      const projectId = ProjectId.make(body.projectId);
      yield* projects
        .create({
          commandId: CommandId.make(`command:distributed-project-sync:${projectId}`),
          projectId,
          title: body.title?.trim() || "workspace",
          workspaceRoot: body.workspaceRoot,
          createWorkspaceRootIfMissing: true,
        })
        .pipe(Effect.ignore);
      return HttpServerResponse.jsonUnsafe({ ok: true, projectId }, { status: 200 });
    }).pipe(Effect.catch((error) => Effect.succeed(distributedHttpErrorResponse(error)))),
  ),
  HttpRouter.add(
    "GET",
    "/api/internal/distributed-task/status",
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      yield* authenticateDistributedBrokerRequest(request);
      const url = new URL(request.url, "http://localhost");
      const threadIdParam = url.searchParams.get("threadId");
      if (!threadIdParam) {
        return HttpServerResponse.jsonUnsafe({ error: "threadId is required" }, { status: 400 });
      }
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const threadId = ThreadId.make(threadIdParam);
      const shell = yield* threads.getThreadShell(threadId);
      const projection = yield* threads
        .getThreadProjection(threadId)
        .pipe(Effect.orElseSucceed(() => null));
      const latestRun = projection
        ? projection.runs.toSorted((left, right) => right.ordinal - left.ordinal)[0]
        : undefined;
      let summary = "";
      if (projection) {
        const lastAssistant = [...projection.turnItems]
          .reverse()
          .find(
            (item) =>
              item.type === "assistant_message" &&
              typeof item.text === "string" &&
              item.text.trim().length > 0,
          );
        if (lastAssistant && lastAssistant.type === "assistant_message") {
          summary = lastAssistant.text.trim();
        }
      }
      return HttpServerResponse.jsonUnsafe(
        {
          threadId,
          status: latestRun?.status ?? null,
          shell: shell ? encodeThreadShell(shell) : null,
          summary,
        },
        { status: 200 },
      );
    }).pipe(Effect.catch((error) => Effect.succeed(distributedHttpErrorResponse(error)))),
  ),
);

export const searchDistributedThreads = Effect.fn(
  "DistributedSandboxBridge.searchDistributedThreads",
)(function* (input: {
  readonly query: string;
  readonly projectId?: string | null;
  readonly limit?: number;
}) {
  const baseUrl = distributedDelegateBaseUrl();
  if (!baseUrl) {
    return {
      matches: [] as ReadonlyArray<{
        readonly threadId: ThreadId;
        readonly projectId: ProjectId;
        readonly title: string;
        readonly snippet: string;
        readonly updatedAt: string | null;
      }>,
    };
  }
  const raw = (yield* brokerPostJson(`${baseUrl}/search-threads`, input).pipe(
    Effect.orElseSucceed(() => ({ matches: [] })),
  )) as {
    matches?: ReadonlyArray<{
      threadId: string;
      projectId: string;
      title: string;
      snippet: string;
      updatedAt: string | null;
    }>;
  };
  return {
    matches: (raw.matches ?? []).map((m) => ({
      threadId: ThreadId.make(m.threadId),
      projectId: ProjectId.make(m.projectId),
      title: m.title,
      snippet: m.snippet,
      updatedAt: m.updatedAt,
    })),
  };
});

export const organizeDistributedThread = Effect.fn(
  "DistributedSandboxBridge.organizeDistributedThread",
)(function* (input: {
  readonly threadId: ThreadId;
  readonly commandType: string;
  readonly payload?: Record<string, unknown>;
}) {
  const baseUrl = distributedDelegateBaseUrl();
  if (!baseUrl) {
    return yield* new OrchestratorMcpFailure({
      code: "orchestration_error",
      message: "Distributed sandbox bridge is not configured.",
    });
  }
  const raw = (yield* brokerPostJson(`${baseUrl}/organize-thread`, input).pipe(
    Effect.mapError(
      (cause) =>
        new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: cause instanceof Error ? cause.message : String(cause),
        }),
    ),
  )) as { ok?: boolean; error?: string; persistentIdentity?: PersistentThreadIdentity | null };
  if (!raw.ok) {
    return yield* new OrchestratorMcpFailure({
      code: "thread_not_found",
      message: raw.error ?? `Thread ${input.threadId} was not found.`,
    });
  }
  return {
    sequence: 1,
    ...(raw.persistentIdentity !== undefined ? { persistentIdentity: raw.persistentIdentity } : {}),
  };
});

export const launchDistributedThread = Effect.fn(
  "DistributedSandboxBridge.launchDistributedThread",
)(function* (input: {
  readonly projectId: ProjectId;
  readonly title: string;
  readonly prompt?: string | null;
  readonly attachments?: ReadonlyArray<unknown>;
  readonly outputSchema?: unknown;
  readonly linkOrigin?: unknown;
  readonly delegatedFrom?: unknown;
  readonly workflowRun?: unknown;
  readonly createdBy?: string;
  readonly creationSource?: string;
  readonly modelSelection?: ModelSelection;
  readonly runtimeMode?: RuntimeMode;
  readonly interactionMode?: ProviderInteractionMode;
  readonly workspaceStrategy?: unknown;
}) {
  const baseUrl = distributedDelegateBaseUrl();
  if (!baseUrl) {
    return yield* new OrchestratorMcpFailure({
      code: "orchestration_error",
      message: "Distributed sandbox bridge is not configured.",
    });
  }
  const raw = (yield* brokerPostJson(`${baseUrl}/launch-thread`, input).pipe(
    Effect.mapError(
      (cause) =>
        new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: cause instanceof Error ? cause.message : String(cause),
        }),
    ),
  )) as { threadId: string; environmentId: string; title: string };
  return {
    threadId: ThreadId.make(raw.threadId),
    environmentId: EnvironmentId.make(raw.environmentId),
    title: raw.title,
  };
});

export const registerDistributedProject = Effect.fn(
  "DistributedSandboxBridge.registerDistributedProject",
)(function* (input: {
  readonly projectId: string;
  readonly title: string;
  readonly workspaceRoot: string;
}) {
  const baseUrl = distributedDelegateBaseUrl();
  if (!baseUrl) return;
  yield* brokerPostJson(`${baseUrl}/create-project`, input).pipe(
    Effect.mapError(
      (cause) =>
        new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: `Unable to register project with cloud broker: ${cause instanceof Error ? cause.message : String(cause)}`,
        }),
    ),
  );
});

type WorkstreamStatus = "active" | "paused" | "completed" | "archived";
type WorkstreamTemplate = "feature" | "migration" | "bug_sweep" | "research" | "custom";
type WorkstreamTaskStatus = "todo" | "in_progress" | "review" | "done";
type WorkstreamCheckStatus = "pending" | "passing" | "failing";
type WorkstreamInitialTask =
  | string
  | {
      readonly title: string;
      readonly body?: string | undefined;
      readonly status?: WorkstreamTaskStatus | undefined;
    };
type WorkstreamInitialCheck =
  | string
  | {
      readonly title: string;
      readonly body?: string | undefined;
    };

function mapWorkstreamBrokerError(cause: unknown): OrchestratorMcpFailure {
  if (isDistributedBrokerError(cause)) {
    const code =
      cause.status === 400
        ? "invalid_request"
        : cause.status === 403
          ? "capability_denied"
          : "orchestration_error";
    return new OrchestratorMcpFailure({
      code,
      message: cause.brokerMessage ?? cause.message,
    });
  }
  return new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: cause instanceof Error ? cause.message : String(cause),
  });
}

// Helpers below share the enclosing workstream* operation span.
const requireWorkstreamBaseUrl = Effect.fnUntraced(function* () {
  const baseUrl = distributedDelegateBaseUrl();
  if (!baseUrl) {
    return yield* new OrchestratorMcpFailure({
      code: "orchestration_error",
      message: "Distributed sandbox mode is not configured.",
    });
  }
  return baseUrl;
});

const unwrapWorkstreamResponse = Effect.fnUntraced(function* (raw: unknown) {
  if (raw && typeof raw === "object" && "error" in raw && typeof raw.error === "string") {
    return yield* new OrchestratorMcpFailure({
      code: "orchestration_error",
      message: raw.error,
    });
  }
  return raw;
});

export const workstreamList = Effect.fn("DistributedSandboxBridge.workstreamList")(
  function* (input?: {
    readonly status?: WorkstreamStatus | undefined;
  }): Effect.fn.Return<unknown, OrchestratorMcpFailure, never> {
    const baseUrl = yield* requireWorkstreamBaseUrl();
    const query = input?.status ? `?status=${encodeURIComponent(input.status)}` : "";
    const raw = yield* brokerGetJson(`${baseUrl}/workstreams${query}`).pipe(
      Effect.mapError(mapWorkstreamBrokerError),
    );
    return yield* unwrapWorkstreamResponse(raw);
  },
);

export const workstreamGet = Effect.fn("DistributedSandboxBridge.workstreamGet")(
  function* (input?: {
    readonly workstreamId?: string | undefined;
  }): Effect.fn.Return<unknown, OrchestratorMcpFailure, never> {
    const baseUrl = yield* requireWorkstreamBaseUrl();
    const workstreamId = input?.workstreamId?.trim();
    const query = workstreamId ? `?workstreamId=${encodeURIComponent(workstreamId)}` : "";
    const raw = yield* brokerGetJson(`${baseUrl}/workstream${query}`).pipe(
      Effect.mapError(mapWorkstreamBrokerError),
    );
    return yield* unwrapWorkstreamResponse(raw);
  },
);

export const workstreamCreate = Effect.fn("DistributedSandboxBridge.workstreamCreate")(
  function* (input: {
    readonly title: string;
    readonly goal?: string | undefined;
    readonly brief?: string | undefined;
    readonly template?: WorkstreamTemplate | undefined;
    readonly defaultBranch?: string | null | undefined;
    readonly projectId?: string | null | undefined;
    readonly initialTasks?: ReadonlyArray<WorkstreamInitialTask> | undefined;
    readonly initialChecks?: ReadonlyArray<WorkstreamInitialCheck> | undefined;
    readonly attachCurrentThread?: boolean | undefined;
  }): Effect.fn.Return<unknown, OrchestratorMcpFailure, never> {
    const baseUrl = yield* requireWorkstreamBaseUrl();
    const raw = yield* brokerPostJson(`${baseUrl}/workstream/create`, {
      ...input,
      attachCurrentThread: input.attachCurrentThread ?? true,
    }).pipe(Effect.mapError(mapWorkstreamBrokerError));
    return yield* unwrapWorkstreamResponse(raw);
  },
);

export const workstreamUpdate = Effect.fn("DistributedSandboxBridge.workstreamUpdate")(
  function* (input: {
    readonly workstreamId?: string | undefined;
    readonly title?: string | undefined;
    readonly goal?: string | undefined;
    readonly brief?: string | undefined;
    readonly status?: WorkstreamStatus | undefined;
    readonly template?: WorkstreamTemplate | undefined;
    readonly defaultBranch?: string | null | undefined;
    readonly projectId?: string | null | undefined;
    readonly deleteItemIds?: ReadonlyArray<string> | undefined;
  }): Effect.fn.Return<unknown, OrchestratorMcpFailure, never> {
    const baseUrl = yield* requireWorkstreamBaseUrl();
    const raw = yield* brokerPostJson(`${baseUrl}/workstream/update`, input).pipe(
      Effect.mapError(mapWorkstreamBrokerError),
    );
    return yield* unwrapWorkstreamResponse(raw);
  },
);

export const workstreamAttachThread = Effect.fn("DistributedSandboxBridge.workstreamAttachThread")(
  function* (input: {
    readonly workstreamId: string | null;
    readonly threadId?: string | null | undefined;
  }): Effect.fn.Return<unknown, OrchestratorMcpFailure, never> {
    const baseUrl = yield* requireWorkstreamBaseUrl();
    const raw = yield* brokerPostJson(`${baseUrl}/workstream/attach-thread`, input).pipe(
      Effect.mapError(mapWorkstreamBrokerError),
    );
    return yield* unwrapWorkstreamResponse(raw);
  },
);

export const workstreamUpsertTask = Effect.fn("DistributedSandboxBridge.workstreamUpsertTask")(
  function* (input: {
    readonly workstreamId?: string | undefined;
    readonly id?: string | undefined;
    readonly title?: string | undefined;
    readonly body?: string | undefined;
    readonly status?: WorkstreamTaskStatus | undefined;
    readonly evidence?: string | null | undefined;
    readonly threadId?: string | null | undefined;
    readonly linkCurrentThread?: boolean | undefined;
  }): Effect.fn.Return<unknown, OrchestratorMcpFailure, never> {
    const baseUrl = yield* requireWorkstreamBaseUrl();
    const raw = yield* brokerPostJson(`${baseUrl}/workstream/task`, input).pipe(
      Effect.mapError(mapWorkstreamBrokerError),
    );
    return yield* unwrapWorkstreamResponse(raw);
  },
);

export const workstreamUpsertCheck = Effect.fn("DistributedSandboxBridge.workstreamUpsertCheck")(
  function* (input: {
    readonly workstreamId?: string | undefined;
    readonly id?: string | undefined;
    readonly title?: string | undefined;
    readonly body?: string | undefined;
    readonly status?: WorkstreamCheckStatus | undefined;
    readonly evidence?: string | null | undefined;
  }): Effect.fn.Return<unknown, OrchestratorMcpFailure, never> {
    const baseUrl = yield* requireWorkstreamBaseUrl();
    const raw = yield* brokerPostJson(`${baseUrl}/workstream/check`, input).pipe(
      Effect.mapError(mapWorkstreamBrokerError),
    );
    return yield* unwrapWorkstreamResponse(raw);
  },
);

export const workstreamAddNote = Effect.fn("DistributedSandboxBridge.workstreamAddNote")(
  function* (input: {
    readonly workstreamId?: string | undefined;
    readonly id?: string | undefined;
    readonly title?: string | undefined;
    readonly body?: string | undefined;
    readonly evidence?: string | null | undefined;
  }): Effect.fn.Return<unknown, OrchestratorMcpFailure, never> {
    const baseUrl = yield* requireWorkstreamBaseUrl();
    const raw = yield* brokerPostJson(`${baseUrl}/workstream/note`, input).pipe(
      Effect.mapError(mapWorkstreamBrokerError),
    );
    return yield* unwrapWorkstreamResponse(raw);
  },
);

export const workstreamSpawnTrack = Effect.fn("DistributedSandboxBridge.workstreamSpawnTrack")(
  function* (input: {
    readonly workstreamId?: string | undefined;
    readonly title: string;
    readonly prompt: string;
    readonly branch?: string | null | undefined;
    readonly taskId?: string | null | undefined;
  }): Effect.fn.Return<unknown, OrchestratorMcpFailure, never> {
    const baseUrl = yield* requireWorkstreamBaseUrl();
    const raw = yield* brokerPostJson(`${baseUrl}/workstream/spawn-track`, input).pipe(
      Effect.mapError(mapWorkstreamBrokerError),
    );
    return yield* unwrapWorkstreamResponse(raw);
  },
);

export const workstreamSplit = Effect.fn("DistributedSandboxBridge.workstreamSplit")(
  function* (input: {
    readonly sourceWorkstreamId?: string | undefined;
    readonly splits: ReadonlyArray<{
      readonly title: string;
      readonly goal?: string | undefined;
      readonly brief?: string | undefined;
      readonly template?: WorkstreamTemplate | undefined;
      readonly defaultBranch?: string | null | undefined;
      readonly projectId?: string | null | undefined;
      readonly itemIds?: ReadonlyArray<string> | undefined;
      readonly threadIds?: ReadonlyArray<string> | undefined;
      readonly initialTasks?: ReadonlyArray<WorkstreamInitialTask> | undefined;
      readonly initialChecks?: ReadonlyArray<WorkstreamInitialCheck> | undefined;
      readonly keepInSource?: boolean | undefined;
    }>;
    readonly sourcePatch?:
      | {
          readonly title?: string | undefined;
          readonly goal?: string | undefined;
          readonly brief?: string | undefined;
          readonly status?: WorkstreamStatus | undefined;
        }
      | undefined;
    readonly note?: string | undefined;
  }): Effect.fn.Return<unknown, OrchestratorMcpFailure, never> {
    const baseUrl = yield* requireWorkstreamBaseUrl();
    const raw = yield* brokerPostJson(`${baseUrl}/workstream/split`, input).pipe(
      Effect.mapError(mapWorkstreamBrokerError),
    );
    return yield* unwrapWorkstreamResponse(raw);
  },
);

const SHELL_SYNC_NON_THREAD_EVENT_TYPES = new Set([
  "run.created",
  "run.updated",
  "subagent.updated",
]);

function shouldSyncShellEvent(eventType: string): boolean {
  return eventType.startsWith("thread.") || SHELL_SYNC_NON_THREAD_EVENT_TYPES.has(eventType);
}

function buildSearchableThreadText(
  turnItems: ReadonlyArray<{
    readonly type: string;
    readonly text?: string | undefined;
  }>,
): string {
  const parts: Array<string> = [];
  let total = 0;
  for (const item of turnItems) {
    if (item.type !== "user_message" && item.type !== "assistant_message") continue;
    const text = typeof item.text === "string" ? item.text.trim() : "";
    if (!text) continue;
    const remaining = 8192 - total;
    if (remaining <= 0) break;
    const slice = text.length > remaining ? text.slice(0, remaining) : text;
    parts.push(slice);
    total += slice.length + 1;
  }
  return parts.join("\n");
}

function normalizeUsageProvider(driver: string | undefined): string {
  if (!driver) return "opencode";
  if (driver === "claudeAgent") return "claude";
  return driver;
}

function buildUsageBucketsFromProjection(
  projection: OrchestrationV2ThreadProjection,
  fallbackIso: string,
): ReadonlyArray<Record<string, unknown>> {
  const providerThreadById = new Map(projection.providerThreads.map((pt) => [pt.id, pt] as const));
  const byKey = new Map<
    string,
    {
      day: string;
      provider: string;
      model: string;
      totals: {
        uncachedInputTokens: number;
        cachedInputTokens: number;
        cacheCreationTokens: number;
        outputTokens: number;
        reasoningTokens: number;
      };
      costUsd: number;
      cacheSavingsUsd: number;
      costSource: string;
      records: number;
      unpricedRecords: number;
      sessions: number;
    }
  >();
  for (const turn of projection.providerTurns) {
    const turnUsage = turn.turnTokenUsage;
    const snapUsage = turn.tokenUsage;
    if (!turnUsage && !snapUsage) continue;
    const cachedInput = turnUsage?.cachedInputTokens ?? snapUsage?.cachedInputTokens ?? 0;
    const cacheCreation = turnUsage?.cacheCreationTokens ?? 0;
    const rawInput = turnUsage?.inputTokens ?? snapUsage?.inputTokens ?? 0;
    const uncachedInput = Math.max(0, rawInput - cachedInput - cacheCreation);
    const output = turnUsage?.outputTokens ?? snapUsage?.outputTokens ?? 0;
    const reasoning = turnUsage?.reasoningTokens ?? snapUsage?.reasoningOutputTokens ?? 0;
    if (uncachedInput === 0 && cachedInput === 0 && cacheCreation === 0 && output === 0) {
      continue;
    }
    const tsDate = turn.completedAt ?? turn.startedAt;
    const iso = tsDate ? DateTime.formatIso(tsDate) : (snapUsage?.updatedAt ?? fallbackIso);
    const day = /^\d{4}-\d{2}-\d{2}/.test(iso) ? iso.slice(0, 10) : fallbackIso.slice(0, 10);
    const pt = providerThreadById.get(turn.providerThreadId);
    const provider = normalizeUsageProvider(
      pt?.driver ?? projection.thread.modelSelection?.instanceId,
    );
    const model =
      turn.model ?? turnUsage?.models?.[0] ?? projection.thread.modelSelection?.model ?? "unknown";
    const key = `${day}|${provider}|${model}`;
    const existing = byKey.get(key) ?? {
      day,
      provider,
      model,
      totals: {
        uncachedInputTokens: 0,
        cachedInputTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
      },
      costUsd: 0,
      cacheSavingsUsd: 0,
      costSource: "unpriced",
      records: 0,
      unpricedRecords: 0,
      sessions: 1,
    };
    existing.totals.uncachedInputTokens += uncachedInput;
    existing.totals.cachedInputTokens += cachedInput;
    existing.totals.cacheCreationTokens += cacheCreation;
    existing.totals.outputTokens += output;
    existing.totals.reasoningTokens += reasoning;
    existing.unpricedRecords += 1;
    existing.records += 1;
    byKey.set(key, existing);
  }
  return [...byKey.values()];
}

/**
 * When `T3CODE_SHELL_SYNC_URL` is set (inside every Dockyard per-thread sandbox), streams compact
 * `OrchestrationV2ThreadShell` updates and run settlements straight to `WorkspaceHubDO` so the
 * sidebar stays real-time and parent threads wake automatically when distributed children settle.
 */
export const layerDistributedShellPublisher = Layer.effectDiscard(
  Effect.gen(function* () {
    const syncUrl = distributedShellSyncUrl();
    if (!syncUrl) return;

    const threads = yield* ThreadManagementService.ThreadManagementService;
    const deliveredRunIds = new Set<string>();
    const pendingSettlements = new Map<
      string,
      {
        readonly threadId: ThreadId;
        readonly settledStatus: "completed" | "failed" | "cancelled" | "interrupted";
        readonly settledRunId: string;
      }
    >();

    const publishThreadState = Effect.fn("DistributedSandboxBridge.publishThreadState")(
      function* (
        threadId: ThreadId,
        settledStatus: "completed" | "failed" | "cancelled" | "interrupted" | null,
        settledRunId: string | null,
      ) {
        const shell = yield* threads
          .getThreadShell(threadId)
          .pipe(Effect.orElseSucceed(() => null));
        let settledRun:
          | {
              readonly runId: string;
              readonly status: "completed" | "failed" | "cancelled" | "interrupted";
              readonly summary: string;
              readonly executedModel?: string;
            }
          | undefined;

        let searchText: string | undefined;
        let usageBuckets: ReadonlyArray<Record<string, unknown>> | undefined;
        if (settledStatus && settledRunId && !deliveredRunIds.has(settledRunId)) {
          pendingSettlements.set(settledRunId, { threadId, settledStatus, settledRunId });
          const projection = yield* threads
            .getThreadProjection(threadId)
            .pipe(Effect.orElseSucceed(() => null));
          let summary = "";
          let executedModel: string | undefined;
          if (projection) {
            searchText = buildSearchableThreadText(projection.turnItems);
            const fallbackIso = DateTime.formatIso(yield* DateTime.now);
            const computedUsage = buildUsageBucketsFromProjection(projection, fallbackIso);
            if (computedUsage.length > 0) {
              usageBuckets = computedUsage;
            }
            const matchingItems = projection.turnItems.filter(
              (item) => item.runId === settledRunId && item.type === "assistant_message",
            );
            const lastMsg = matchingItems.at(-1);
            if (lastMsg && lastMsg.type === "assistant_message") {
              summary = lastMsg.text.trim();
            }
            if (!summary) {
              const lastError = [...projection.turnItems]
                .reverse()
                .find((item) => item.runId === settledRunId && item.type === "error");
              if (lastError && lastError.type === "error") {
                summary = (lastError.title ?? "").trim();
              }
            }
            const run = projection.runs.find((r) => r.id === settledRunId);
            const turn = run?.activeAttemptId
              ? projection.providerTurns.find((t) => t.runAttemptId === run.activeAttemptId)
              : undefined;
            if (turn?.model) executedModel = turn.model;
          }
          settledRun = {
            runId: settledRunId,
            status: settledStatus,
            summary:
              summary || (settledStatus === "completed" ? "Completed." : `Run ${settledStatus}.`),
            ...(executedModel ? { executedModel } : {}),
          };
        } else if (settledStatus === null && settledRunId === "include-search") {
          const projection = yield* threads
            .getThreadProjection(threadId)
            .pipe(Effect.orElseSucceed(() => null));
          if (projection) {
            searchText = buildSearchableThreadText(projection.turnItems);
          }
        }

        const posted = yield* brokerPostJson(syncUrl, {
          threadId,
          shell: shell ? encodeThreadShell(shell) : null,
          ...(settledRun ? { settledRun } : {}),
          ...(searchText !== undefined ? { searchText } : {}),
          ...(usageBuckets !== undefined ? { usageBuckets } : {}),
        }).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );
        if (posted && settledRun) {
          deliveredRunIds.add(settledRun.runId);
          pendingSettlements.delete(settledRun.runId);
        }
      },
      Effect.ignoreCause({ log: true }),
    );

    // Retry unacknowledged run settlements until the broker confirms receipt.
    yield* forkParked(
      Effect.forever(
        Effect.sleep(Duration.seconds(5)).pipe(
          Effect.andThen(
            Effect.forEach(
              [...pendingSettlements.values()],
              (pending) =>
                publishThreadState(pending.threadId, pending.settledStatus, pending.settledRunId),
              { concurrency: 1 },
            ),
          ),
        ),
      ).pipe(Effect.ignoreCause({ log: true })),
    );

    yield* forkParked(
      Stream.runForEach(threads.streamDomainEvents, (event) => {
        if (!shouldSyncShellEvent(event.type)) {
          return Effect.void;
        }
        let settledStatus: "completed" | "failed" | "cancelled" | "interrupted" | null = null;
        let settledRunId: string | null = null;
        if (event.type === "run.updated") {
          const status = event.payload.status;
          if (
            status === "completed" ||
            status === "failed" ||
            status === "cancelled" ||
            status === "interrupted"
          ) {
            settledStatus = status;
            settledRunId = event.payload.id;
          }
        } else if (event.type === "run.created") {
          settledRunId = "include-search";
        }
        return publishThreadState(event.threadId, settledStatus, settledRunId);
      }).pipe(Effect.ignoreCause({ log: true })),
    );
  }),
);
