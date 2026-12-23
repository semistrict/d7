import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  SidePanelId,
  SidePanelOutcome,
  SidePanelReportInput,
  SidePanelRequest,
} from "@t3tools/contracts/sidePanel";

import { createServerRequestBridge, WEB_CLIENT_ID } from "../lib/serverRequestBridge";
import { useRightPanelStore } from "../rightPanelStore";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { sidePanelEnvironment } from "../state/sidePanels";

type PanelReport = NonNullable<SidePanelReportInput["panel"]>;

interface OpenPanel {
  readonly threadRef: ScopedThreadRef;
  readonly panelId: SidePanelId;
  readonly call: (
    tool: string,
    args: Readonly<Record<string, unknown>>,
  ) => Promise<SidePanelOutcome>;
  /** Null until its view first reports. */
  report: PanelReport | null;
}

const openPanels = new Set<OpenPanel>();
/** The server connection each environment's open panels were last reported to. */
const reportedTo = new Map<EnvironmentId, string>();

const samePanel = (left: OpenPanel, right: OpenPanel) =>
  left.panelId === right.panelId &&
  left.threadRef.threadId === right.threadRef.threadId &&
  left.threadRef.environmentId === right.threadRef.environmentId;

const sendReport = ({ threadRef, panelId, report }: OpenPanel) =>
  void runAtomCommand(
    appAtomRegistry,
    sidePanelEnvironment.report,
    {
      environmentId: threadRef.environmentId,
      input: { clientId: WEB_CLIENT_ID, threadId: threadRef.threadId, panelId, panel: report },
    },
    { reportFailure: false },
  );

async function answer(
  environmentId: EnvironmentId,
  { threadId, panelId, action }: SidePanelRequest,
): Promise<SidePanelOutcome> {
  if (action._tag === "open") {
    const threadRef = scopeThreadRef(environmentId, threadId);
    useRightPanelStore.getState().openSidePanel(threadRef, panelId, true);
    return { _tag: "done" };
  }
  const panel = [...openPanels].find(
    (candidate) =>
      candidate.panelId === panelId &&
      candidate.threadRef.threadId === threadId &&
      candidate.threadRef.environmentId === environmentId,
  );
  return panel
    ? panel.call(action.tool, action.arguments)
    : // oxlint-disable-next-line t3code/no-untranslated-copy -- tool error returned to the agent
      { _tag: "failed", error: "The side panel is no longer open." };
}

/** Lets agents open side panels in this window and use the pages it has open. */
export const retainSidePanelBridge = createServerRequestBridge({
  messages: (environmentId) =>
    sidePanelEnvironment.requests({ environmentId, input: { clientId: WEB_CLIENT_ID } }),
  requestsIn: ({ requests }) => requests,
  handle: (environmentId, request) =>
    void answer(environmentId, request).then((outcome) =>
      runAtomCommand(
        appAtomRegistry,
        sidePanelEnvironment.respond,
        {
          environmentId,
          input: { clientId: WEB_CLIENT_ID, requestId: request.requestId, outcome },
        },
        { reportFailure: false },
      ),
    ),
  onMessage: (environmentId, { connectionId }) => {
    if (reportedTo.get(environmentId) === connectionId) return;
    reportedTo.set(environmentId, connectionId);
    for (const panel of openPanels) {
      if (panel.threadRef.environmentId === environmentId) sendReport(panel);
    }
  },
});

/** Offers an open panel's page to agents until `close`. */
export function offerSidePanel(offer: Omit<OpenPanel, "report">) {
  const panel: OpenPanel = { ...offer, report: null };
  openPanels.add(panel);
  const release = retainSidePanelBridge(panel.threadRef.environmentId);
  return {
    report: (report: PanelReport) => {
      panel.report = report;
      sendReport(panel);
    },
    close: () => {
      openPanels.delete(panel);
      // A thread pop-out can show the same panel as the main window.
      sendReport(
        [...openPanels].find((other) => samePanel(other, panel)) ?? { ...panel, report: null },
      );
      release();
    },
  };
}
