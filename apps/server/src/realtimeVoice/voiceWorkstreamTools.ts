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

export const isWorkstreamTool = (name: string): name is WorkstreamToolName =>
  Object.hasOwn(tools, name);

export const workstreamToolScope = (name: WorkstreamToolName): AuthEnvironmentScope =>
  Context.get(tools[name].annotations, Tool.Readonly)
    ? AuthOrchestrationReadScope
    : AuthOrchestrationOperateScope;

/** Text the user can empty on purpose. Elsewhere voice models send "" for a value they don't have. */
const CLEARABLE_TEXT = new Set(["goal", "body", "summary"]);
/** An empty one takes the workstream out of its team. */
const CLEARABLE_TEAM = new Set(["teamSlug", "teamId"]);

function withoutBlanks(value: unknown, name: WorkstreamToolName): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => withoutBlanks(entry, name)).filter((entry) => entry !== "");
  }
  if (!Predicate.isObject(value)) return typeof value === "string" ? value.trim() : value;
  const kept: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(value)) {
    const entry = withoutBlanks(raw, name);
    if (entry !== null && entry !== "") kept[key] = entry;
    else if (entry === "" && CLEARABLE_TEXT.has(key)) kept[key] = entry;
    else if (name === "d7_update_workstream" && CLEARABLE_TEAM.has(key)) kept[key] = null;
  }
  return kept;
}

export const runWorkstreamTool = Effect.fn("voiceWorkstreamTools.runWorkstreamTool")(function* <
  Name extends WorkstreamToolName,
>(
  client: DockyardTaskClient.DockyardTaskClient["Service"],
  name: Name,
  args: Record<string, unknown>,
  { threadId, projectId }: Pick<RealtimeVoiceToolRequest, "threadId" | "projectId">,
) {
  // An unknown argument is refused: ignored, it would let the call act on the active thread instead.
  const input = yield* decodeInput[name](withoutBlanks(args, name), {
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
  return yield* operations[name](input as Tool.Parameters<(typeof tools)[Name]>).pipe(
    Effect.provideService(CallingThread, threadId),
  );
});
