import {
  type VoiceWorkstreamToolName,
  voiceWorkstreamTool,
} from "@t3tools/shared/realtimeVoiceWorkstreamTools";
import {
  type AuthEnvironmentScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
} from "@t3tools/contracts/auth";
import type { RealtimeVoiceToolRequest } from "@t3tools/contracts/realtimeVoice";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";

import { CallingThread } from "../cloud/dockyardApi.ts";
import type * as DockyardTaskClient from "../cloud/DockyardTaskClient.ts";

export const isWorkstreamTool = (name: string): name is VoiceWorkstreamToolName =>
  voiceWorkstreamTool(name) !== undefined;

export const workstreamToolScope = (name: VoiceWorkstreamToolName): AuthEnvironmentScope =>
  voiceWorkstreamTool(name)?.reads ? AuthOrchestrationReadScope : AuthOrchestrationOperateScope;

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

/** A speaker asks for one thing at a time, so each voice tool is one action, not code. */
export const runWorkstreamTool = Effect.fn("voiceWorkstreamTools.runWorkstreamTool")(function* (
  client: DockyardTaskClient.DockyardTaskClient["Service"],
  name: VoiceWorkstreamToolName,
  args: Record<string, unknown>,
  { threadId, projectId }: Pick<RealtimeVoiceToolRequest, "threadId" | "projectId">,
) {
  const { action } = voiceWorkstreamTool(name)!;
  const { reply } = yield* client
    .callThreadTool(action, withoutBlanks(args, name) as Record<string, unknown>, {
      provenance: client.collectContextProvenance({
        threadId,
        projectId,
        agentProvider: "orb",
        agentName: "Orb",
      }),
    })
    .pipe(Effect.provideService(CallingThread, threadId));
  return reply;
});
