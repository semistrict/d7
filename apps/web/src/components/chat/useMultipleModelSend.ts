import { formatWorkstreamMarkdownLink } from "@t3tools/client-runtime/dockyard-references";
import { useMessages, msg, plural, part } from "gt-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";

import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { settlePromise, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { useNavigate } from "@tanstack/react-router";
import { newMessageId } from "~/lib/utils";
import { getDockyardContextSnapshot } from "~/lib/dockyardApi";
import {
  claimWorkstreamTask,
  linkWorkstreamThread,
  updateThreadAccess,
} from "../cloud/multiplayer/multiplayerApi";
import {
  applyTaskUpdated,
  applyThreadAccessUpdated,
  applyWorkstreamItemUpserted,
  applyWorkstreamThreadsUpdated,
  clearPendingDraftAccessMode,
  clearPendingDraftWorkstream,
  clearPendingDraftWorkstreamTask,
  getPendingDraftAccessMode,
  getPendingDraftWorkstream,
  getPendingDraftWorkstreamTask,
  loadOrgTasks,
} from "../cloud/multiplayer/multiplayerLiveStore";
import { collapseExpandedComposerCursor } from "../../composer-logic";
import {
  type ComposerThreadTarget,
  composerDraftHasUserContent,
  type DraftId,
  useComposerDraftStore,
} from "../../composerDraftStore";
import type { ComposerHandleRef } from "../../composerHandleContext";
import { releaseDraftAttachments } from "../../lib/attachmentUploadQueue";
import type { buildMessageContext } from "../../lib/composerContextRecords";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { threadEnvironment } from "../../state/threads";
import { draftSendGroup } from "../../lib/draftThreadGroup";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { DEFAULT_INTERACTION_MODE } from "../../types";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  boundAttachmentIds,
  type ComposerSendSnapshot,
  deriveComposerSendTitle,
  type makeThreadErrorSetter,
  withMessageContext,
} from "../ChatView.logic";
import {
  draftFanoutSelectionsAtom,
  draftSendState,
  type MultipleModelTarget,
  type prepareTurnAttachments,
  restoreComposerDraft,
  startFanoutThread,
} from "./chatViewSend";
import type { useLocalDispatchState } from "./useLocalDispatchState";

interface MultipleModelSendInput {
  readonly environmentId: EnvironmentId;
  readonly routeThreadKey: string;
  readonly currentRouteThreadKeyRef: { readonly current: string | null };
  readonly draftId: DraftId | null;
  readonly composerDraftTarget: ComposerThreadTarget;
  readonly composerRef: ComposerHandleRef;
  readonly promptRef: { current: string };
  readonly runtimeMode: RuntimeMode;
  readonly startFromOrigin: boolean;
  readonly worktreeRepositories: ReadonlyArray<{ readonly path: string }> | undefined;
  readonly resetLocalDispatch: ReturnType<typeof useLocalDispatchState>["resetLocalDispatch"];
  readonly setThreadError: ReturnType<typeof makeThreadErrorSetter>;
}

/**
 * Starts one background thread per selected model, each in its own worktree. Failed models
 * stay selected and the prompt comes back, either straight into this composer or, when the
 * user has moved on, through a "Restore prompt" toast.
 */
export function useMultipleModelSend(input: MultipleModelSendInput) {
  const m = useMessages();
  const {
    environmentId,
    routeThreadKey,
    currentRouteThreadKeyRef,
    draftId,
    composerDraftTarget,
    composerRef,
    promptRef,
    runtimeMode,
    startFromOrigin,
    worktreeRepositories,
    resetLocalDispatch,
    setThreadError,
  } = input;
  const navigate = useNavigate();
  const startThreadTurn = useOrchestrationCommand(threadEnvironment.startTurn, {
    reportFailure: false,
  });
  const clearComposerDraftContent = useComposerDraftStore((store) => store.clearComposerContent);
  const fanoutSelectionsAtom = draftFanoutSelectionsAtom(routeThreadKey);
  const { sendInFlight: sendInFlightRef, uncertainSubmissions: uncertainSubmissionsRef } =
    draftSendState(routeThreadKey);

  return async ({
    threadId,
    project,
    branch,
    selections,
    targets,
    sendSnapshot,
    createdAt,
    attachmentsPromise,
    usesAttachmentUploads,
    readFileBlockReason,
    buildOutgoingMessageContext,
    isCurrentSend,
    draftChangedDuringPreparation,
  }: {
    readonly threadId: ThreadId;
    readonly project: EnvironmentProject;
    readonly branch: string;
    readonly selections: ReadonlyArray<ModelSelection>;
    readonly targets: ReadonlyArray<MultipleModelTarget>;
    readonly sendSnapshot: ComposerSendSnapshot;
    readonly createdAt: string;
    readonly attachmentsPromise: ReturnType<typeof prepareTurnAttachments>;
    readonly usesAttachmentUploads: boolean;
    readonly readFileBlockReason: () => string | null;
    readonly buildOutgoingMessageContext: (
      attachmentIds: ReadonlyArray<string>,
    ) => ReturnType<typeof buildMessageContext>;
    /** False once a newer send from this composer started. */
    readonly isCurrentSend: () => boolean;
    readonly draftChangedDuringPreparation: () => boolean;
  }) => {
    const { attachments: attachmentsSnapshot } = sendSnapshot;
    const failedSelections: ModelSelection[] = [];
    let clearedDraft = false;
    let releasedComposer = false;
    let canRestoreDraft = () => false;
    let startedCount = 0;
    // Anything thrown here (an attachment the server can no longer take)
    // fails every selection; the draft restore below still runs.
    const sendResult = await settlePromise(async () => {
      const attachments = await attachmentsPromise;
      if (draftChangedDuringPreparation())
        throw new Error(
          m(msg("Draft changed while preparing this message. Review it and send again.")),
        );
      const fileBlockReason = readFileBlockReason();
      if (fileBlockReason !== null) throw new Error(fileBlockReason);
      const context = buildOutgoingMessageContext(
        boundAttachmentIds(attachments, attachmentsSnapshot),
      );
      const title = deriveComposerSendTitle(sendSnapshot, m);
      clearComposerDraftContent(composerDraftTarget);
      if (currentRouteThreadKeyRef.current === routeThreadKey) {
        promptRef.current = "";
        composerRef.current?.resetCursorState();
      }
      clearedDraft = true;
      const clearedDraftSnapshot = useComposerDraftStore
        .getState()
        .getComposerDraft(composerDraftTarget);
      const submittedSelections = appAtomRegistry.get(fanoutSelectionsAtom);
      canRestoreDraft = () =>
        currentRouteThreadKeyRef.current === routeThreadKey &&
        isCurrentSend() &&
        useComposerDraftStore.getState().getComposerDraft(composerDraftTarget) ===
          clearedDraftSnapshot &&
        appAtomRegistry.get(fanoutSelectionsAtom) === submittedSelections;
      setThreadError(threadId, null);
      // Every thread a group draft starts joins the draft's group.
      const group = draftSendGroup(
        draftId ? useComposerDraftStore.getState().getDraftSession(draftId)?.group : undefined,
        environmentId,
      );
      const signedInToDockyard = getDockyardContextSnapshot() !== null;
      const draftAccessMode = getPendingDraftAccessMode(threadId);
      const pendingWorkstream = getPendingDraftWorkstream(threadId);
      const pendingTask = getPendingDraftWorkstreamTask(threadId);
      let firstStartedThreadId: ThreadId | null = null;
      const starts = Promise.all(
        targets.map(async (target) => {
          const startedThreadId = await startFanoutThread({
            retryKey: JSON.stringify([
              routeThreadKey,
              target.selection.instanceId,
              target.selection.model,
              sendSnapshot.messageText,
              // Context IDs survive draft restoration and attachment re-uploads.
              context?.records.map((record) => record.contextId) ?? [],
            ]),
            model: target.selection.model,
            uncertainSubmissions: uncertainSubmissionsRef.current,
            beforeStart: async (targetThreadId) => {
              if (!signedInToDockyard) return;
              // Persist visibility before workstream linking or turn start so a Private pick is never exposed.
              const accessResult = await updateThreadAccess(targetThreadId, {
                environmentId,
                title,
                accessMode: draftAccessMode,
              }).catch(() => null);
              if (accessResult?.ok) {
                applyThreadAccessUpdated(accessResult.data.access);
              } else if (draftAccessMode === "private") {
                const errorDetail =
                  accessResult && !accessResult.ok
                    ? accessResult.error
                    : m(msg("Could not save private thread visibility."));
                throw new Error(errorDetail);
              }
              if (pendingWorkstream) {
                await linkWorkstreamThread(pendingWorkstream.id, {
                  threadId: targetThreadId,
                  environmentId,
                  title,
                  branch,
                })
                  .then((linkResult) => {
                    if (linkResult.ok) {
                      applyWorkstreamThreadsUpdated(
                        pendingWorkstream.id,
                        linkResult.data.threads,
                        linkResult.data.workstream,
                      );
                    }
                  })
                  .catch(() => undefined);
              }
            },
            start: async (targetThreadId) =>
              startThreadTurn({
                environmentId,
                input: {
                  threadId: targetThreadId,
                  message: {
                    messageId: newMessageId(),
                    role: "user",
                    attachments,
                    ...withMessageContext({
                      text: target.text,
                      context,
                    }),
                  },
                  modelSelection: target.selection,
                  titleSeed: title,
                  runtimeMode,
                  interactionMode: DEFAULT_INTERACTION_MODE,
                  bootstrap: {
                    createThread: {
                      projectId: project.id,
                      title,
                      modelSelection: target.selection,
                      runtimeMode,
                      interactionMode: DEFAULT_INTERACTION_MODE,
                      branch,
                      worktreePath: null,
                      createdAt: createdAt,
                      ...(group ? { group } : {}),
                    },
                    prepareWorktree: {
                      projectCwd: project.workspaceRoot,
                      baseBranch: branch,
                      requireWorktree: true,
                      ...(startFromOrigin ? { startFromOrigin: true } : {}),
                      ...(worktreeRepositories ? { repositories: worktreeRepositories } : {}),
                    },
                    runSetupScript: true,
                  },
                  createdAt: createdAt,
                },
              }),
            openThread: (threadId) =>
              void navigate({
                to: "/$environmentId/$threadId",
                params: buildThreadRouteParams(scopeThreadRef(environmentId, threadId)),
              }),
          });
          if (startedThreadId !== null) {
            startedCount += 1;
            if (firstStartedThreadId === null) {
              firstStartedThreadId = startedThreadId;
            }
          } else {
            failedSelections.push(target.selection);
          }
        }),
      );
      sendInFlightRef.current = false;
      resetLocalDispatch();
      releasedComposer = true;
      await starts;
      if (signedInToDockyard && pendingTask && firstStartedThreadId !== null) {
        clearPendingDraftWorkstreamTask(threadId);
        await claimWorkstreamTask(pendingTask.workstreamId, pendingTask.itemId, {
          linkedThreadId: firstStartedThreadId,
          linkedEnvironmentId: environmentId,
        })
          .then((claimResult) => {
            if (claimResult.ok) {
              applyTaskUpdated(claimResult.data.task);
              applyWorkstreamItemUpserted(
                pendingTask.workstreamId,
                claimResult.data.item,
                claimResult.data.workstream,
              );
            } else if (claimResult.conflict || claimResult.status === 409) {
              const claimer = claimResult.claim?.displayName;
              toastManager.add(
                stackedThreadToast({
                  type: "warning",
                  title: claimer
                    ? m(msg`Already claimed by ${{ name: claimer }}`)
                    : m(msg("Task is already claimed")),
                  description: claimResult.error,
                  data: {
                    about: formatWorkstreamMarkdownLink({
                      workstreamId: pendingTask.workstreamId,
                      itemId: pendingTask.itemId,
                      title: pendingTask.title,
                    }),
                  },
                }),
              );
              void loadOrgTasks({ force: true });
            }
          })
          .catch(() => undefined);
      }
      if (startedCount > 0) {
        toastManager.add(
          stackedThreadToast({
            type: "success",
            title: m(
              msg`${plural(
                { count: startedCount },
                {
                  one: part`Started ${{ count: startedCount }} thread in background`,
                  other: part`Started ${{ count: startedCount }} threads in background`,
                },
              )}`,
            ),
          }),
        );
      }
      if (failedSelections.length === 0) {
        clearPendingDraftWorkstream(threadId);
        clearPendingDraftAccessMode(threadId);
        if (usesAttachmentUploads) {
          releaseDraftAttachments(attachmentsSnapshot);
        }
      }
    });
    if (sendResult._tag === "Failure") {
      const error = squashAtomCommandFailure(sendResult);
      failedSelections.push(...selections);
      setThreadError(threadId, thrownErrorMessage(error, m) ?? m(msg("Failed to send messages.")));
    }
    const restoreFailedDraft = () => {
      appAtomRegistry.set(fanoutSelectionsAtom, failedSelections);
      if (clearedDraft) {
        restoreComposerDraft(composerDraftTarget, sendSnapshot);
        if (composerRef.current && currentRouteThreadKeyRef.current === routeThreadKey) {
          promptRef.current = sendSnapshot.draftText;
          composerRef.current.resetCursorState({
            cursor: collapseExpandedComposerCursor(
              sendSnapshot.draftText,
              sendSnapshot.draftText.length,
            ),
            prompt: sendSnapshot.draftText,
            detectTrigger: true,
          });
        }
      }
    };
    if (failedSelections.length > 0) {
      if (canRestoreDraft() && composerRef.current) {
        restoreFailedDraft();
      } else if (clearedDraft) {
        const recoveryToastId = toastManager.add(
          stackedThreadToast({
            type: "error",
            title: m(msg("A background prompt could not be sent")),
            description: m(
              msg(
                "Your newer draft is unchanged. Restore the failed prompt when this composer is empty.",
              ),
            ),
            timeout: 0,
            actionProps: {
              children: m(msg("Restore prompt")),
              onClick: () => {
                if (
                  !draftId ||
                  !useComposerDraftStore.getState().getDraftSession(draftId) ||
                  sendInFlightRef.current ||
                  composerDraftHasUserContent(
                    useComposerDraftStore.getState().getComposerDraft(composerDraftTarget),
                  )
                ) {
                  toastManager.update(recoveryToastId, {
                    description: m(
                      msg(
                        "Return to the original draft and send or clear its current prompt before restoring.",
                      ),
                    ),
                  });
                  return;
                }
                restoreFailedDraft();
                void navigate({ to: "/draft/$draftId", params: { draftId } });
                toastManager.close(recoveryToastId);
              },
            },
          }),
        );
      }
    }
    if (!releasedComposer) {
      sendInFlightRef.current = false;
      resetLocalDispatch();
    }
  };
}
