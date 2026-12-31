import * as Effect from "effect/Effect";
import type * as Tool from "effect/ai/Tool";

import { CallingThread } from "../../../cloud/dockyardApi.ts";
import * as DockyardTaskClient from "../../../cloud/DockyardTaskClient.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as SpawnWorkstreams from "../../SpawnWorkstreams.ts";
import {
  makeWorkstreamOperations,
  type WorkstreamOperations,
  type WorkstreamToolName,
} from "./operations.ts";
import { DockyardTaskToolkit } from "./tools.ts";

type Tools = typeof DockyardTaskToolkit.tools;

const run =
  <Name extends WorkstreamToolName>(name: Name) =>
  (input: Tool.Parameters<Tools[Name]>) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const client = yield* DockyardTaskClient.DockyardTaskClient;
      const threadId = scope.thread?.threadId;
      const operations: WorkstreamOperations = makeWorkstreamOperations(client, {
        threadId,
        provenance: (relevantPaths) => client.collectProvenance(scope, relevantPaths),
        ...(threadId === undefined
          ? {}
          : {
              onWorkstreamCreated: (workstreamId) =>
                SpawnWorkstreams.rememberWorkstream(threadId, workstreamId),
            }),
      });
      return yield* operations[name](input).pipe(Effect.provideService(CallingThread, threadId));
    });

const read = <Name extends WorkstreamToolName>(name: Name) => McpToolAccess.reads(run(name));
const write = <Name extends WorkstreamToolName>(name: Name, refused: string) =>
  McpToolAccess.writes(run(name), { linkedCallers: { refused } });

const handlers = {
  d7_list_workstreams: read("d7_list_workstreams"),
  d7_create_workstream: write("d7_create_workstream", "create D7 workstreams"),
  d7_get_workstream: read("d7_get_workstream"),
  d7_catch_up: read("d7_catch_up"),
  d7_merge_workstreams: write("d7_merge_workstreams", "merge D7 workstreams"),
  d7_update_workstream: write("d7_update_workstream", "update D7 workstreams"),
  d7_delete_workstream: write("d7_delete_workstream", "delete D7 workstreams"),
  d7_update_workstream_participants: write(
    "d7_update_workstream_participants",
    "change who is in D7 workstreams",
  ),
  d7_list_members: read("d7_list_members"),
  d7_add_workstream_item: write("d7_add_workstream_item", "add D7 workstream items"),
  d7_update_workstream_item: write("d7_update_workstream_item", "update D7 workstream items"),
  d7_reorder_workstream_tasks: write("d7_reorder_workstream_tasks", "reorder D7 workstream tasks"),
  d7_move_workstream_items: write("d7_move_workstream_items", "move D7 workstream items"),
  d7_delete_workstream_item: write("d7_delete_workstream_item", "delete D7 workstream items"),
  d7_link_workstream_thread: write("d7_link_workstream_thread", "link threads to D7 workstreams"),
  d7_unlink_workstream_thread: write(
    "d7_unlink_workstream_thread",
    "unlink threads from D7 workstreams",
  ),
  d7_suggest_task: write("d7_suggest_task", "suggest D7 workstream tasks"),
  d7_schedule_rollout: write("d7_schedule_rollout", "schedule D7 workstream rollouts"),
  d7_list_tasks: read("d7_list_tasks"),
  d7_task_action: write("d7_task_action", "act on D7 workstream tasks"),
} satisfies McpToolAccess.Handlers<typeof DockyardTaskToolkit.tools>;

export const layer = McpToolAccess.toLayer(DockyardTaskToolkit, handlers);
