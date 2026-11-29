import { describeBlockingOperations } from "@t3tools/client-runtime/rpc";

import { m } from "../i18n/messages";
import { subscribeBlockingOperations } from "../rpc/blockingOperationState";
import { toastManager } from "./ui/toast";

/**
 * One loading toast covering any user-initiated blocking RPC that takes longer
 * than the local threshold, including actions started from closed menus or palettes.
 */
export function startBlockingOperationToasts(): () => void {
  let toastId: ReturnType<typeof toastManager.add> | null = null;

  const unsubscribe = subscribeBlockingOperations((operations) => {
    const summary = describeBlockingOperations(operations, m);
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
    unsubscribe();
    if (toastId !== null) {
      toastManager.close(toastId);
      toastId = null;
    }
  };
}
