import {
  type AuthMcpClientAccess,
  type EnvironmentId,
  type OrchestrationV2LinkedSender,
  type OrchestratorMcpFailure,
  type OrchestratorMcpThreadInterruptInput,
  type OrchestratorMcpThreadReadInput,
  type OrchestratorMcpThreadSendInput,
  type OrchestratorMcpThreadWaitInput,
  ProviderInstanceId,
  type ProviderInteractionMode,
  type RuntimeMode,
  ThreadId,
  type ThreadMetadataMcpUpdateInput,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import * as DistributedSandboxBridge from "../cloud/DistributedSandboxBridge.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import type { McpCapability, McpInvocationScope } from "./McpInvocationContext.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";
import * as ThreadMetadataMcpService from "./ThreadMetadataMcpService.ts";

const VALID_MCP_CAPABILITIES: ReadonlySet<McpCapability> = new Set([
  "preview",
  "orchestration",
  "worktree",
  "device",
  "pull-requests",
  "issues",
  "background-wait",
]);

const VALID_CLIENT_ACCESS: ReadonlySet<AuthMcpClientAccess> = new Set([
  "read-only",
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
]);

const VALID_RUNTIME_MODES: ReadonlySet<RuntimeMode> = new Set([
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
]);

const VALID_INTERACTION_MODES: ReadonlySet<ProviderInteractionMode> = new Set(["plan", "default"]);

function decodeCallerScope(
  environmentId: EnvironmentId,
  now: number,
  raw: DistributedSandboxBridge.SerializedMcpCallerScope | undefined,
  fallbackSenderThread: OrchestrationV2LinkedSender | undefined,
): McpInvocationScope | null {
  if (!raw || !Array.isArray(raw.capabilities)) {
    return null;
  }
  const capabilities = new Set<McpCapability>();
  for (const cap of raw.capabilities) {
    if (VALID_MCP_CAPABILITIES.has(cap as McpCapability)) {
      capabilities.add(cap as McpCapability);
    }
  }
  const thread =
    raw.thread &&
    typeof raw.thread.threadId === "string" &&
    typeof raw.thread.providerSessionId === "string" &&
    typeof raw.thread.providerInstanceId === "string"
      ? {
          threadId: ThreadId.make(raw.thread.threadId),
          providerSessionId: raw.thread.providerSessionId,
          providerInstanceId: ProviderInstanceId.make(raw.thread.providerInstanceId),
          ...(raw.thread.subagent !== undefined ? { subagent: Boolean(raw.thread.subagent) } : {}),
        }
      : undefined;

  let client: McpInvocationScope["client"] = undefined;
  if (raw.client) {
    if (!VALID_CLIENT_ACCESS.has(raw.client.access as AuthMcpClientAccess)) {
      return null;
    }
    const narrowedTo =
      raw.client.narrowedTo &&
      VALID_RUNTIME_MODES.has(raw.client.narrowedTo.runtimeMode) &&
      VALID_INTERACTION_MODES.has(raw.client.narrowedTo.interactionMode)
        ? {
            runtimeMode: raw.client.narrowedTo.runtimeMode,
            interactionMode: raw.client.narrowedTo.interactionMode,
          }
        : undefined;
    client = {
      sessionId: raw.client.sessionId,
      label: raw.client.label,
      access: raw.client.access as AuthMcpClientAccess,
      ...(raw.client.linked !== undefined ? { linked: Boolean(raw.client.linked) } : {}),
      ...(narrowedTo ? { narrowedTo } : {}),
      ...(raw.client.senderThread
        ? { senderThread: raw.client.senderThread }
        : fallbackSenderThread
          ? { senderThread: fallbackSenderThread }
          : {}),
      ...(raw.client.hostedAppUrl ? { hostedAppUrl: raw.client.hostedAppUrl } : {}),
    };
  }

  if (!thread && !client) {
    return null;
  }

  return {
    environmentId,
    capabilities,
    issuedAt: now,
    requestNamespace: "distributed-mcp",
    thread,
    client,
  };
}

/**
 * Authenticated internal endpoint allowing `WorkspaceHubDO` to forward cross-thread
 * MCP calls to the target thread's own container while preserving validated caller authority.
 */
export const layerDistributedMcpHttp = Layer.unwrap(
  Effect.gen(function* () {
    const serverEnv = yield* ServerEnvironment;
    const orchestrator = yield* OrchestratorMcpService.OrchestratorMcpService;
    const threadMetadata = yield* ThreadMetadataMcpService.ThreadMetadataMcpService;

    return HttpRouter.add(
      "POST",
      "/api/internal/distributed-mcp/invoke",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        yield* DistributedSandboxBridge.authenticateDistributedBrokerRequest(request);
        const body = (yield* request.json) as {
          method?:
            | "readThread"
            | "sendToThread"
            | "interruptThread"
            | "waitForThread"
            | "updateThreadMetadata";
          input?: unknown;
          senderThread?: OrchestrationV2LinkedSender;
          callerScope?: DistributedSandboxBridge.SerializedMcpCallerScope;
        };
        if (!body.method || !body.input) {
          return HttpServerResponse.jsonUnsafe(
            { code: "invalid_request", error: "method and input are required" },
            { status: 400 },
          );
        }

        const descriptor = yield* serverEnv.getDescriptor;
        const now = yield* Clock.currentTimeMillis;
        const scope = decodeCallerScope(
          descriptor.environmentId as EnvironmentId,
          now,
          body.callerScope,
          body.senderThread,
        );
        if (!scope) {
          return HttpServerResponse.jsonUnsafe(
            { code: "forbidden", error: "Valid callerScope is required for distributed MCP." },
            { status: 403 },
          );
        }

        const run: Effect.Effect<unknown, OrchestratorMcpFailure> = (() => {
          switch (body.method) {
            case "readThread":
              return orchestrator.readThread(scope, body.input as OrchestratorMcpThreadReadInput);
            case "sendToThread":
              return orchestrator.sendToThread(scope, body.input as OrchestratorMcpThreadSendInput);
            case "interruptThread":
              return orchestrator.interruptThread(
                scope,
                body.input as OrchestratorMcpThreadInterruptInput,
              );
            case "waitForThread":
              return orchestrator.waitForThread(
                scope,
                body.input as OrchestratorMcpThreadWaitInput,
              );
            case "updateThreadMetadata":
              return threadMetadata.update(scope, body.input as ThreadMetadataMcpUpdateInput);
          }
        })();

        return yield* run.pipe(
          Effect.map((result) => HttpServerResponse.jsonUnsafe(result, { status: 200 })),
          Effect.catch((error) =>
            Effect.succeed(
              HttpServerResponse.jsonUnsafe(
                {
                  code:
                    error && typeof error === "object" && "code" in error
                      ? String(error.code)
                      : "orchestration_error",
                  error: error instanceof Error ? error.message : String(error),
                },
                { status: 200 },
              ),
            ),
          ),
        );
      }).pipe(
        Effect.catch((error) => {
          if (DistributedSandboxBridge.isDistributedBrokerAuthError(error)) {
            return Effect.succeed(
              HttpServerResponse.jsonUnsafe(
                { code: "forbidden", error: error.message },
                { status: error.status },
              ),
            );
          }
          if (
            error &&
            typeof error === "object" &&
            "_tag" in error &&
            String(error._tag).startsWith("ServerAuth")
          ) {
            return Effect.succeed(
              HttpServerResponse.jsonUnsafe(
                { code: "unauthorized", error: "Unauthorized" },
                { status: 401 },
              ),
            );
          }
          return Effect.succeed(
            HttpServerResponse.jsonUnsafe(
              { code: "orchestration_error", error: String(error) },
              { status: 500 },
            ),
          );
        }),
      ),
    );
  }),
).pipe(Layer.provide(Layer.mergeAll(OrchestratorMcpService.layer, ThreadMetadataMcpService.layer)));
