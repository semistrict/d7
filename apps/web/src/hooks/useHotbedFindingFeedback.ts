import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  appendHotbedFindingFeedbackToDraft,
  resolveHotbedFindingFeedbackEligibility,
} from "@t3tools/client-runtime/hotbed-reviews";
import { threadHandoffClosesComposer } from "@t3tools/client-runtime/state/peerLinks";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { isProviderNativeSubagentThread } from "@t3tools/contracts/orchestrationV2";
import { useGT, useMessages } from "gt-react";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { useComposerDraftStore } from "../composerDraftStore";
import { newMessageId } from "../lib/utils";
import { useQuietThreadShell, useThreadOutline } from "../state/entities";
import { useEnvironmentScope } from "../state/session";
import { threadEnvironment } from "../state/threads";
import { useAtomCommand } from "../state/use-atom-command";
import { DEFAULT_INTERACTION_MODE, DEFAULT_RUNTIME_MODE } from "../types";

export interface HotbedFindingFeedbackHandlers {
  readonly onAddToComposer?: ((text: string) => boolean) | undefined;
  readonly onSendFeedback?: ((text: string) => Promise<boolean>) | undefined;
}

/**
 * Provides thread-scoped composer staging and direct send handlers for Hotbed review finding
 * interactions. Direct sends require a verified existing server thread and synchronize any
 * pending composer runtime permission change before dispatch; local drafts only stage to composer.
 */
export function useHotbedFindingFeedback(
  threadRef: ScopedThreadRef | null,
  options?: { readonly enabled?: boolean },
): HotbedFindingFeedbackHandlers {
  const gt = useGT();
  const m = useMessages();
  const canOperateScope = useEnvironmentScope(
    threadRef?.environmentId ?? null,
    AuthOrchestrationOperateScope,
  );
  const threadShell = useQuietThreadShell(threadRef);
  const threadOutline = useThreadOutline(threadRef);
  const isLocalDraft = useComposerDraftStore(
    (store) => threadRef !== null && store.getDraftThreadByRef(threadRef) !== null,
  );
  const setThreadRuntimeMode = useAtomCommand(threadEnvironment.setRuntimeMode, {
    label: "hotbed finding runtime mode",
  });
  const startTurn = useAtomCommand(threadEnvironment.startTurn, {
    label: "hotbed finding feedback",
  });

  const serverThread = threadShell?.source ?? threadOutline?.projection.thread ?? null;
  const handoff = threadShell?.handoff ?? serverThread?.handoff ?? null;
  const composerClosed =
    serverThread !== null &&
    (isProviderNativeSubagentThread(serverThread) || threadHandoffClosesComposer(handoff));

  const eligibility = resolveHotbedFindingFeedbackEligibility({
    hasTarget: threadRef !== null,
    enabled: options?.enabled,
    canOperate: canOperateScope,
    hasServerThread: serverThread !== null,
    isLocalDraft,
    composerClosed,
  });

  if (threadRef === null || (!eligibility.canAdd && !eligibility.canSend)) {
    return {};
  }

  const onAddToComposer = eligibility.canAdd
    ? (text: string): boolean => {
        const store = useComposerDraftStore.getState();
        const existingPrompt = store.getComposerDraft(threadRef)?.prompt ?? "";
        const nextPrompt = appendHotbedFindingFeedbackToDraft(existingPrompt, text);
        store.setPrompt(threadRef, nextPrompt);
        return true;
      }
    : undefined;

  const onSendFeedback =
    eligibility.canSend && serverThread !== null
      ? async (text: string): Promise<boolean> => {
          const draft = useComposerDraftStore.getState().getComposerDraft(threadRef);
          const runtimeMode =
            draft?.runtimeMode ?? serverThread.runtimeMode ?? DEFAULT_RUNTIME_MODE;
          const interactionMode = serverThread.interactionMode ?? DEFAULT_INTERACTION_MODE;

          if (draft?.runtimeMode != null && draft.runtimeMode !== serverThread.runtimeMode) {
            const modeResult = await setThreadRuntimeMode({
              environmentId: threadRef.environmentId,
              input: {
                threadId: threadRef.threadId,
                runtimeMode: draft.runtimeMode,
                createdAt: new Date().toISOString(),
              },
            });
            if (modeResult._tag === "Failure") {
              if (!isAtomCommandInterrupted(modeResult)) {
                const failure = squashAtomCommandFailure(modeResult);
                toastManager.add(
                  stackedThreadToast({
                    type: "error",
                    title: gt`Could not send finding feedback`,
                    description: thrownErrorMessage(failure, m) ?? String(failure),
                  }),
                );
              }
              return false;
            }
          }

          const result = await startTurn({
            environmentId: threadRef.environmentId,
            input: {
              threadId: threadRef.threadId,
              message: {
                messageId: newMessageId(),
                role: "user",
                text,
                attachments: [],
              },
              runtimeMode,
              interactionMode,
              dispatchMode: "queue",
            },
          });
          if (result._tag === "Failure") {
            if (!isAtomCommandInterrupted(result)) {
              const failure = squashAtomCommandFailure(result);
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: gt`Could not send finding feedback`,
                  description: thrownErrorMessage(failure, m) ?? String(failure),
                }),
              );
            }
            return false;
          }
          return true;
        }
      : undefined;

  return { onAddToComposer, onSendFeedback };
}
