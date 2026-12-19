import * as Effect from "effect/Effect";

import * as DistributedSandboxBridge from "../../../cloud/DistributedSandboxBridge.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { readCaller } from "../../threadAccess.ts";
import { WorkstreamToolkit } from "./tools.ts";

export const layer = McpToolAccess.toLayer(WorkstreamToolkit, {
  workstream_list: McpToolAccess.reads((input) =>
    readCaller().pipe(Effect.andThen(DistributedSandboxBridge.workstreamList(input))),
  ),
  workstream_get: McpToolAccess.reads((input) =>
    readCaller().pipe(Effect.andThen(DistributedSandboxBridge.workstreamGet(input))),
  ),
  workstream_create: McpToolAccess.writes((input) =>
    DistributedSandboxBridge.workstreamCreate(input),
  ),
  workstream_update: McpToolAccess.writes((input) =>
    DistributedSandboxBridge.workstreamUpdate(input),
  ),
  workstream_attach_thread: McpToolAccess.writes((input) =>
    DistributedSandboxBridge.workstreamAttachThread(input),
  ),
  workstream_upsert_task: McpToolAccess.writes((input) =>
    DistributedSandboxBridge.workstreamUpsertTask(input),
  ),
  workstream_upsert_check: McpToolAccess.writes((input) =>
    DistributedSandboxBridge.workstreamUpsertCheck(input),
  ),
  workstream_add_note: McpToolAccess.writes((input) =>
    DistributedSandboxBridge.workstreamAddNote(input),
  ),
  workstream_spawn_track: McpToolAccess.writes((input) =>
    DistributedSandboxBridge.workstreamSpawnTrack(input),
  ),
  workstream_split: McpToolAccess.writes((input) =>
    DistributedSandboxBridge.workstreamSplit(input),
  ),
});
