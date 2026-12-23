import { errorDisplayMessage, thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { SidePanelStatus, SidePanelTool, ThreadSidePanel } from "@t3tools/contracts/sidePanel";
import { useGT, useMessages } from "gt-react";
import { type RefObject, useEffect, useEffectEvent, useRef } from "react";

import { offerSidePanel } from "~/sidePanels/sidePanelBridge";
import type { SidePanelFrame, SidePanelFrameEvents } from "~/sidePanels/sidePanelFrame";
import { useSidePanelSuggestionStore } from "~/sidePanels/sidePanelSuggestionStore";
import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";

import { toastManager } from "../ui/toast";

/** Text for a failed command, or null when it has nothing to say. */
export function useFailureText() {
  const m = useMessages();
  return (result: Parameters<typeof squashAtomCommandFailure>[0]) => {
    const cause = squashAtomCommandFailure(result);
    return errorDisplayMessage(cause, m) ?? thrownErrorMessage(cause, m);
  };
}

/** Offers a panel's page to the thread's agents while it is open, and removes the panel. */
export function useThreadSidePanel(input: {
  readonly threadRef: ScopedThreadRef;
  readonly panel: ThreadSidePanel;
  /** Whether this viewer may change the thread. Others only see the page. */
  readonly canOperate: boolean;
  readonly status: SidePanelStatus;
  readonly tools: ReadonlyArray<SidePanelTool>;
  readonly frame: RefObject<SidePanelFrame | null>;
  /** What becomes of the page itself once its panel is removed. */
  readonly removedDescription: string;
  readonly onRemoved: (() => void) | undefined;
}) {
  const gt = useGT();
  const failureText = useFailureText();
  const { threadRef, panel, canOperate, status, tools, frame } = input;
  const { environmentId, threadId } = threadRef;
  const setSidePanel = useOrchestrationCommand(threadEnvironment.setSidePanel, {
    reportFailure: false,
  });

  const offer = useRef<ReturnType<typeof offerSidePanel>>(null);
  const callTool = useEffectEvent(async (name: string, args: Readonly<Record<string, unknown>>) => {
    if (frame.current === null || status !== "ready") {
      // oxlint-disable-next-line t3code/no-untranslated-copy -- tool error returned to the agent
      return { _tag: "failed" as const, error: `The side panel is not ready (${status}).` };
    }
    const reply = await frame.current.call(name, args);
    return reply.ok
      ? { _tag: "done" as const, ...("result" in reply ? { result: reply.result } : {}) }
      : { _tag: "failed" as const, error: reply.error };
  });
  const reportPage = useEffectEvent(() => offer.current?.report({ status, tools }));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- offers the page's tools to agents through the server for as long as it is open
  useEffect(() => {
    if (!canOperate) return;
    offer.current = offerSidePanel({
      threadRef: { environmentId, threadId },
      panelId: panel.id,
      call: (name, args) => callTool(name, args),
    });
    reportPage();
    return () => {
      offer.current?.close();
      offer.current = null;
    };
  }, [canOperate, environmentId, threadId, panel.id]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the server what the open page now shows and offers
  useEffect(() => {
    offer.current?.report({ status, tools });
  }, [status, tools]);

  const remove = async () => {
    const removed = await setSidePanel({
      environmentId,
      input: { threadId, panelId: panel.id, panel: null },
    });
    if (removed._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Could not remove ${{ panel: panel.name }}`,
        description: failureText(removed),
      });
      return;
    }
    toastManager.add({
      type: "info",
      title: gt`Removed ${{ panel: panel.name }} from this thread`,
      description: input.removedDescription,
    });
    input.onRemoved?.();
  };

  const suggestPrompt: SidePanelFrameEvents["onSuggestPrompt"] = ({ text, label }) => {
    if (!canOperate || status !== "ready") return;
    useSidePanelSuggestionStore.getState().suggest(threadRef, {
      panelId: panel.id,
      panelName: panel.name,
      prompt: text,
      ...(label ? { label } : {}),
    });
  };

  return { onRemove: canOperate ? () => void remove() : undefined, suggestPrompt };
}
