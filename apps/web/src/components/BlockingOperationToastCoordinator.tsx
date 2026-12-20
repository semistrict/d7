import { describeBlockingOperations } from "@t3tools/client-runtime/rpc";
import { getMessages, mSource, onLocaleChange, type M } from "gt-react";

import { subscribeBlockingOperations } from "../rpc/blockingOperationState";
import { toastManager } from "./ui/toast";

/**
 * One loading toast covering any user-initiated blocking RPC that takes longer
 * than the local threshold, including actions started from closed menus or palettes.
 */
export function startBlockingOperationToasts(): () => void {
  let toastId: ReturnType<typeof toastManager.add> | null = null;
  let resolveMessage: M = mSource;
  let active = true;

  const refreshMessages = () => {
    void getMessages().then((next) => {
      if (active) resolveMessage = next;
    });
  };
  refreshMessages();
  const stopLocale = onLocaleChange(refreshMessages);

  const unsubscribe = subscribeBlockingOperations((operations) => {
    const summary = describeBlockingOperations(operations, resolveMessage);
    if (summary === null) {
      if (toastId !== null) {
        toastManager.close(toastId);
        toastId = null;
      }
      return;
    }

    const nextToast = {
      type: "loading" as const,
      title: summary.title,
      ...(summary.description === null ? {} : { description: summary.description }),
      timeout: 0,
    };

    if (toastId === null) {
      toastId = toastManager.add(nextToast);
    } else {
      toastManager.update(toastId, nextToast);
    }
  });

  return () => {
    active = false;
    stopLocale();
    unsubscribe();
    if (toastId !== null) {
      toastManager.close(toastId);
      toastId = null;
    }
  };
}
