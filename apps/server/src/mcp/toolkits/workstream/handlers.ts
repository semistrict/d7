import * as Effect from "effect/Effect";

import * as DistributedSandboxBridge from "../../../cloud/DistributedSandboxBridge.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { readCaller } from "../../threadAccess.ts";
import { WorkstreamToolkit } from "./tools.ts";

const withCallerThread =
  <I, A, E, R>(
    call: (input: I & { readonly callerThreadId?: string | undefined }) => Effect.Effect<A, E, R>,
  ) =>
  (input: I) =>
    McpInvocationContext.McpInvocationContext.pipe(
      Effect.flatMap((scope) =>
        call({
          ...input,
          ...(scope.thread ? { callerThreadId: scope.thread.threadId } : {}),
        }),
      ),
    );

export const layer = McpToolAccess.toLayer(WorkstreamToolkit, {
  workstream_list: McpToolAccess.reads((input) =>
    readCaller().pipe(
      Effect.flatMap(({ scope }) =>
        DistributedSandboxBridge.workstreamList({
          ...input,
          ...(scope.thread ? { callerThreadId: scope.thread.threadId } : {}),
        }),
      ),
    ),
  ),
  workstream_get: McpToolAccess.reads((input) =>
    readCaller().pipe(
      Effect.flatMap(({ scope }) =>
        DistributedSandboxBridge.workstreamGet({
          ...input,
          ...(scope.thread ? { callerThreadId: scope.thread.threadId } : {}),
        }),
      ),
    ),
  ),
  workstream_create: McpToolAccess.writes(
    withCallerThread(DistributedSandboxBridge.workstreamCreate),
  ),
  workstream_update: McpToolAccess.writes(
    withCallerThread(DistributedSandboxBridge.workstreamUpdate),
  ),
  workstream_attach_thread: McpToolAccess.writes(
    withCallerThread(DistributedSandboxBridge.workstreamAttachThread),
  ),
  workstream_upsert_task: McpToolAccess.writes(
    withCallerThread(DistributedSandboxBridge.workstreamUpsertTask),
  ),
  workstream_upsert_check: McpToolAccess.writes(
    withCallerThread(DistributedSandboxBridge.workstreamUpsertCheck),
  ),
  workstream_add_note: McpToolAccess.writes(
    withCallerThread(DistributedSandboxBridge.workstreamAddNote),
  ),
  workstream_spawn_track: McpToolAccess.writesOwnerWork(
    "spawn workstream tracks",
    withCallerThread(DistributedSandboxBridge.workstreamSpawnTrack),
  ),
  workstream_split: McpToolAccess.writes(
    withCallerThread(DistributedSandboxBridge.workstreamSplit),
  ),
});
