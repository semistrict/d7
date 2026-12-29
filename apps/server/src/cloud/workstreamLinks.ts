import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { DockyardJsonObject } from "./dockyardApi.ts";
import type * as DockyardTaskClient from "./DockyardTaskClient.ts";

type Client = DockyardTaskClient.DockyardTaskClient["Service"];

/**
 * Links a thread under its own title and branch. A thread that is neither here nor shared through
 * Dockyard 7 is refused, because linking an unknown id would record it as this account's.
 */
export const linkThread = Effect.fn("workstreamLinks.linkThread")(function* (
  client: Client,
  input: {
    readonly workstreamId: string;
    readonly threadId: ThreadId;
    readonly followLaunch?: boolean | undefined;
    /** Also unlinks it from its other workstreams, once it is in this one. */
    readonly move?: boolean | undefined;
  },
) {
  const { workstreamId, threadId } = input;
  const described = yield* client.describeThread(threadId);
  const thread =
    described !== null
      ? {
          threadId: described.threadId,
          ...(described.environmentId === undefined
            ? {}
            : { environmentId: described.environmentId }),
          ...(described.title === undefined ? {} : { title: described.title }),
          ...(described.branch === undefined ? {} : { branch: described.branch }),
        }
      : yield* client.getSharedThread(threadId, { workstreamId });
  if (thread === null) {
    return yield* new OrchestratorMcpFailure({
      code: "thread_not_found",
      message: `Thread \`${threadId}\` is not on this machine and is not shared through D7.`,
    });
  }
  const others =
    input.move === true
      ? (yield* client.listThreadWorkstreams(threadId, { workstreamId }))
          .map((workstream) => workstream.workstreamId)
          .filter((id) => id !== workstreamId)
      : [];
  yield* client.linkWorkstreamThread(
    workstreamId,
    input.followLaunch ? { ...thread, followLaunch: true } : thread,
  );
  yield* Effect.forEach(others, (id) => client.unlinkWorkstreamThread(id, threadId), {
    discard: true,
  });
  return {
    threadId,
    ...(thread.title === undefined ? {} : { title: thread.title }),
    movedFrom: others,
  };
});

const decodeWorkstream = Schema.decodeUnknownOption(
  Schema.Struct({ workstream: Schema.Struct({ id: Schema.String, title: Schema.String }) }),
);

/** The workstream in a reply that reads or creates one. */
export const workstreamIn = (reply: DockyardJsonObject) =>
  Option.getOrUndefined(decodeWorkstream(reply))?.workstream;
