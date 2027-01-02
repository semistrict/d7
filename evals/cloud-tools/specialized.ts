/**
 * The tools `d7_transact` replaced. Their definitions are as agents saw them at dfa62abc867, since
 * the source is gone; what they do is the same code the new tool runs.
 */
import { voiceWorkstreamTool } from "@t3tools/shared/realtimeVoiceWorkstreamTools";

import { legacyPaths } from "../../apps/cloud/src/transact/api.ts";
import type { CallCloud, ToolAnswer } from "./org.ts";
import definitions from "./specialized-tools.json" with { type: "json" };

export const specializedTools = definitions;

/** The field a tool's answer was in, where the action answers with the value alone. */
const RESULT_KEYS: Readonly<Record<string, string>> = {
  d7_list_workstreams: "workstreams",
  d7_create_workstream: "workstream",
  d7_update_workstream: "workstream",
  d7_update_workstream_participants: "workstream",
  d7_catch_up: "workstreams",
  d7_add_workstream_item: "item",
  d7_update_workstream_item: "item",
  d7_suggest_task: "item",
  d7_list_tasks: "tasks",
  d7_link_workstream_thread: "linked",
  d7_unlink_workstream_thread: "unlinked",
  d7_schedule_rollout: "stages",
};

export const hasSpecializedTool = (name: string) =>
  legacyPaths.has(name) || voiceWorkstreamTool(name) !== undefined;

export async function callSpecialized(
  call: CallCloud,
  name: string,
  input: unknown,
): Promise<ToolAnswer> {
  if (legacyPaths.has(name)) return call(name, input);
  const tool = voiceWorkstreamTool(name);
  if (!tool) return { text: `Unknown tool ${name}.`, isError: true };
  const { text, isError } = await call(tool.action, input);
  if (isError) return { text, isError };
  const { result } = JSON.parse(text) as { readonly result: unknown };
  const key = RESULT_KEYS[name];
  return {
    text: JSON.stringify(key === undefined ? (result ?? { ok: true }) : { [key]: result }),
    isError,
  };
}
