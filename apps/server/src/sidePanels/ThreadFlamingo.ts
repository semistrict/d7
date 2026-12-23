import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { FlamingoSidePanel, ThreadSidePanel } from "@t3tools/contracts/sidePanel";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as FlamingoClient from "../cloud/FlamingoClient.ts";
import { flamingoSidePanels } from "./threadSidePanels.ts";

type Client = typeof FlamingoClient.FlamingoClient.Service;
type Panels = ReadonlyArray<ThreadSidePanel>;

const MAX_THREADS = 500;

/** The organization that owns a page, which Flamingo puts in its address. */
const organizationOf = ({ url }: FlamingoSidePanel) =>
  /^\/sites\/(tnt_[0-9a-f]{20})\//.exec(new URL(url).pathname)?.[1];

/**
 * Flamingo's tools in the workspace a thread works in: the one its panels' pages belong to, or
 * else the one the linked account had active when the thread first used Flamingo. Switching
 * workspaces elsewhere must not take a half-built page away from the agent building it.
 */
export class ThreadFlamingo extends Context.Service<
  ThreadFlamingo,
  {
    readonly listTools: (threadId: ThreadId, panels: Panels) => ReturnType<Client["listTools"]>;
    readonly callTool: (
      threadId: ThreadId,
      panels: Panels,
      name: string,
      args: Readonly<Record<string, unknown>>,
    ) => ReturnType<Client["callTool"]>;
  }
>()("t3/sidePanels/ThreadFlamingo") {}

const make = Effect.gen(function* () {
  const client = yield* FlamingoClient.FlamingoClient;
  const chosen = new Map<ThreadId, string>();

  const workspaceOf = Effect.fn("ThreadFlamingo.workspaceOf")(function* (
    threadId: ThreadId,
    panels: Panels,
  ): Effect.fn.Return<string, OrchestratorMcpFailure> {
    const known = chosen.get(threadId);
    const shown = flamingoSidePanels(panels).flatMap((panel) => organizationOf(panel) ?? []);
    if (known !== undefined && (shown.length === 0 || shown.includes(known))) return known;
    const active = client.organization(null);
    // A page from a workspace the account is not in says nothing about where to build.
    const organization = yield* shown[0] === undefined
      ? active
      : client.organization(shown[0]).pipe(
          Effect.catchIf(
            (error) => error.code === "capability_denied",
            () => (known === undefined ? active : Effect.succeed(known)),
          ),
        );
    chosen.delete(threadId);
    chosen.set(threadId, organization);
    for (const oldest of chosen.keys()) {
      if (chosen.size <= MAX_THREADS) break;
      chosen.delete(oldest);
    }
    return organization;
  });

  return ThreadFlamingo.of({
    listTools: Effect.fn("ThreadFlamingo.listTools")(function* (threadId, panels) {
      return yield* client.listTools(yield* workspaceOf(threadId, panels));
    }),
    callTool: Effect.fn("ThreadFlamingo.callTool")(function* (threadId, panels, name, args) {
      return yield* client.callTool(yield* workspaceOf(threadId, panels), name, args);
    }),
  });
});

export const layer = Layer.effect(ThreadFlamingo, make);
