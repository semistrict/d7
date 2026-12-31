import {
  WORKSTREAM_TOOL_STATUS_LABELS,
  type VoiceWorkstreamToolName,
} from "@t3tools/shared/realtimeVoiceWorkstreamTools";
import {
  type AuthEnvironmentScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
} from "@t3tools/contracts/auth";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { RealtimeVoiceToolRequest } from "@t3tools/contracts/realtimeVoice";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";

import { CallingThread } from "../cloud/dockyardApi.ts";
import type * as DockyardTaskClient from "../cloud/DockyardTaskClient.ts";
import {
  makeWorkstreamOperations,
  type WorkstreamToolName,
} from "../mcp/toolkits/dockyardTask/operations.ts";
import { DockyardTaskToolkit } from "../mcp/toolkits/dockyardTask/tools.ts";

const { tools } = DockyardTaskToolkit;
const decodeInput = Record.map(tools, (tool) =>
  Schema.decodeUnknownEffect<Schema.Decoder<unknown>>(tool.parametersSchema),
);

export const isWorkstreamTool = (name: string): name is VoiceWorkstreamToolName =>
  Object.hasOwn(WORKSTREAM_TOOL_STATUS_LABELS, name);

const isLocal = (name: string): name is WorkstreamToolName => Object.hasOwn(tools, name);

export const workstreamToolScope = (name: VoiceWorkstreamToolName): AuthEnvironmentScope =>
  isLocal(name) && Context.get(tools[name].annotations, Tool.Readonly)
    ? AuthOrchestrationReadScope
    : AuthOrchestrationOperateScope;

/** Text the user can empty on purpose. Elsewhere voice models send "" for a value they don't have. */
const CLEARABLE_TEXT = new Set(["goal", "body", "summary"]);
/** Fields that clear to null on d7_update_workstream when empty or explicitly null. */
const CLEARABLE_TEAM = new Set(["teamSlug", "teamId"]);
/** Object fields that clear to null on d7_update_workstream only when explicitly null. */
const CLEARABLE_NULL_OBJECT = new Set(["coordinatorModelSelection", "persistentAgent"]);

function withoutBlanks(value: unknown, name: VoiceWorkstreamToolName): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => withoutBlanks(entry, name)).filter((entry) => entry !== "");
  }
  if (!Predicate.isObject(value)) return typeof value === "string" ? value.trim() : value;
  const kept: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(value)) {
    const entry = withoutBlanks(raw, name);
    if (entry !== null && entry !== "") kept[key] = entry;
    else if (entry === "" && CLEARABLE_TEXT.has(key)) kept[key] = entry;
    else if (
      name === "d7_update_workstream" &&
      (CLEARABLE_TEAM.has(key) || (CLEARABLE_NULL_OBJECT.has(key) && raw === null))
    )
      kept[key] = null;
  }
  return kept;
}

const THREAD_BOUND_CLOUD_TOOLS: ReadonlySet<VoiceWorkstreamToolName> = new Set([
  "d7_watch_workstream",
  "d7_unwatch_workstream",
]);

export const runWorkstreamTool = Effect.fn("voiceWorkstreamTools.runWorkstreamTool")(function* (
  client: DockyardTaskClient.DockyardTaskClient["Service"],
  name: VoiceWorkstreamToolName,
  args: Record<string, unknown>,
  { threadId, projectId }: Pick<RealtimeVoiceToolRequest, "threadId" | "projectId">,
) {
  const cleanedArgs = withoutBlanks(args, name) as Record<string, unknown>;
  if (!isLocal(name)) {
    if (THREAD_BOUND_CLOUD_TOOLS.has(name) && !threadId)
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "Open a thread to use this tool.",
      });
    return yield* client
      .callThreadTool(name, cleanedArgs)
      .pipe(Effect.provideService(CallingThread, threadId));
  }
  // An unknown argument is refused: ignored, it would let the call act on the active thread instead.
  const input = yield* decodeInput[name](cleanedArgs, {
    onExcessProperty: "error",
  }).pipe(
    Effect.mapError(
      (error) => new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),
    ),
  );
  const operations = makeWorkstreamOperations(client, {
    threadId,
    provenance: (relevantPaths) =>
      client.collectContextProvenance({
        threadId,
        projectId,
        relevantPaths,
        agentProvider: "orb",
        agentName: "Orb",
      }),
  });
  return yield* runLocal(operations, name, input).pipe(
    Effect.provideService(CallingThread, threadId),
  );
});

function runLocal<Name extends WorkstreamToolName>(
  operations: ReturnType<typeof makeWorkstreamOperations>,
  name: Name,
  input: unknown,
) {
  return operations[name](input as Tool.Parameters<(typeof tools)[Name]>);
}
