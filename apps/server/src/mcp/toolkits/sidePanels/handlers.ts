import {
  OrchestratorMcpFailure,
  SidePanelId,
  type SidePanelStatus,
  type OrchestrationV2Command,
  type ThreadId,
  type ThreadSidePanel,
} from "@t3tools/contracts";
import { flamingoPageUrl } from "@t3tools/shared/flamingoEmbed";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as SidePanelBroker from "../../../sidePanels/SidePanelBroker.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { dispatchFailure, newCommandId } from "../../threadAccess.ts";
import { SidePanelToolkit } from "./tools.ts";

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const callingThread = Effect.gen(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const { thread } = yield* McpInvocationContext.requireThreadScope(scope, "This tool");
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const { thread: record } = yield* threads
    .getThreadRecords(thread.threadId, [])
    .pipe(Effect.mapError(dispatchFailure));
  return { threadId: thread.threadId, panels: record.sidePanels ?? [] };
});

/** A page the thread already has is the same panel, however it is named. */
const findPanel = (panels: ReadonlyArray<ThreadSidePanel>, reference: string) => {
  const url = flamingoPageUrl(reference);
  const name = reference.toLowerCase();
  return (
    panels.find((panel) => panel.id === reference || panel.url === url) ??
    panels.find((panel) => panel.name.toLowerCase() === name)
  );
};

const requirePanel = Effect.fnUntraced(function* (reference: string) {
  const { threadId, panels } = yield* callingThread;
  const panel = findPanel(panels, reference);
  if (panel === undefined) {
    return yield* invalid(`This thread has no side panel "${reference}". See side_panel_list.`);
  }
  return { threadId, panel };
});

const HINTS: Partial<Record<SidePanelStatus | "closed", string>> = {
  closed:
    "The panel is on the thread, but its page runs only in a window that shows this thread, and none does now. Its tools appear when the user opens the thread. Until then, read and write the page's data with Flamingo's tools.",
  "sign-in": "Ask the user to sign in to Flamingo in the panel.",
  "no-access": "The user has no access to this page in Flamingo.",
  "not-found": "Flamingo has no page at this URL.",
  "copy-failed": "The fork could not copy this page. Ask the user to try again in the panel.",
  unreachable: "The page did not load, or is not a Flamingo page.",
};

const describe = (panel: ThreadSidePanel, shown: SidePanelBroker.ShownSidePanel | null) => {
  const status = shown?.status ?? ("closed" as const);
  const hint = HINTS[status];
  return {
    id: panel.id,
    name: panel.name,
    url: panel.url,
    status,
    ...(hint === undefined ? {} : { hint }),
    tools: shown?.tools ?? [],
  };
};

const nameFromUrl = (url: string) =>
  decodeURIComponent(new URL(url).pathname.split("/").findLast((part) => part !== "") ?? "").slice(
    0,
    80,
  ) || "Flamingo page";

const setPanel = Effect.fnUntraced(function* (
  threadId: ThreadId,
  panelId: SidePanelId,
  panel: Extract<OrchestrationV2Command, { type: "thread.side-panel.set" }>["panel"],
) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  yield* threads
    .dispatch({
      type: "thread.side-panel.set",
      commandId: yield* newCommandId(),
      threadId,
      panelId,
      panel,
    })
    .pipe(Effect.mapError(dispatchFailure));
});

export const layer = McpToolAccess.toLayer(SidePanelToolkit, {
  side_panel_list: McpToolAccess.readsAsCaller(() =>
    Effect.gen(function* () {
      const { threadId, panels } = yield* callingThread;
      const broker = yield* SidePanelBroker.SidePanelBroker;
      return {
        panels: panels.map((panel) => describe(panel, broker.shown(threadId, panel.id))),
      };
    }),
  ),
  side_panel_open: McpToolAccess.actsAsCaller(({ panel: reference, name }) =>
    Effect.gen(function* () {
      const { threadId, panels } = yield* callingThread;
      const broker = yield* SidePanelBroker.SidePanelBroker;
      const random = yield* SecureRandom.SecureRandom;
      const known = findPanel(panels, reference);
      const url = known?.url ?? flamingoPageUrl(reference);
      if (url === null) {
        return yield* invalid(
          `"${reference}" is neither a side panel of this thread nor the URL of a Flamingo page.`,
        );
      }
      const panel: ThreadSidePanel = {
        ...known,
        id: known?.id ?? SidePanelId.make(yield* random.uuidV4()),
        name: name ?? known?.name ?? nameFromUrl(url),
        url,
      };
      // Setting a panel replaces it, which would drop a copy a fork is still waiting for.
      if (known === undefined || (known.name !== panel.name && !known.copyPending)) {
        yield* setPanel(threadId, panel.id, { name: panel.name, url });
      }
      return describe(panel, yield* broker.open(threadId, panel.id));
    }),
  ),
  side_panel_call: McpToolAccess.actsAsCaller(({ panel: reference, tool, arguments: args }) =>
    Effect.gen(function* () {
      const { threadId, panel } = yield* requirePanel(reference);
      const broker = yield* SidePanelBroker.SidePanelBroker;
      const result = yield* broker
        .call({ threadId, panelId: panel.id, tool, arguments: args ?? {} })
        .pipe(
          Effect.mapError((error) =>
            error.reason === "failed"
              ? new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: error.message,
                })
              : invalid(error.message),
          ),
        );
      return { result: result ?? null };
    }),
  ),
  side_panel_remove: McpToolAccess.actsAsCaller(({ panel: reference }) =>
    Effect.gen(function* () {
      const { threadId, panel } = yield* requirePanel(reference);
      yield* setPanel(threadId, panel.id, null);
      return { id: panel.id, name: panel.name };
    }),
  ),
});
