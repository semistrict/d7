import { useAtomValue } from "@effect/atom-react";
import {
  buildWorkstreamCoordinatorIdentity,
  buildWorkstreamCoordinatorPrompt,
  createWorkstreamCoordinatorModelSaver,
  isClosedWorkstreamStatus,
  sanitizeWorkstreamCoordinatorModelSelection,
  slugifyWorkstreamTitle,
  workstreamCoordinatorAvatarSeed,
  type WorkstreamCoordinatorLeaseState,
  type WorkstreamLinkedThread,
  type WorkstreamSummary,
} from "@t3tools/client-runtime/workstreams";
import { EnvironmentId, ThreadId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import type { WorkstreamThreadStatus } from "@t3tools/contracts/workstreams";
import { createModelSelection, pickModelSelection } from "@t3tools/shared/model";
import { Link, useNavigate } from "@tanstack/react-router";
import { part, plural, T, useGT, Var } from "gt-react";
import { ArrowRightLeftIcon, BotIcon, PlayIcon, RefreshCwIcon, SquareIcon } from "lucide-react";
import { useState } from "react";

import { mergeEnvironmentSettings, useClientSettings } from "~/hooks/useSettings";
import { newMessageId } from "~/lib/utils";
import { getCustomModelOptionsByInstance } from "~/modelSelection";
import { providerInstanceEntriesFor } from "~/providerInstances";
import { useQuietThreadShells } from "~/state/entities";
import { useConnectedEnvironmentIds, usePrimaryEnvironmentId } from "~/state/environments";
import { environmentPresentations } from "~/state/presentation";
import {
  EMPTY_SERVER_PROVIDERS,
  environmentServerConfigsAtom,
  serverEnvironment,
} from "~/state/server";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { ProviderModelPicker } from "../../chat/ProviderModelPicker";
import { TraitsPicker } from "../../chat/TraitsPicker";
import { SETTINGS_PICKER_TRIGGER_CLASSNAME } from "../../settings/settingsLayout";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { CheckboxMark } from "../../ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../ui/dialog";
import { Input } from "../../ui/input";
import { Label } from "../../ui/label";
import { Spinner } from "../../ui/spinner";
import { Textarea } from "../../ui/textarea";
import { toastManager } from "../../ui/toast";
import { DockyardMemberAvatar } from "../DockyardMemberAvatar";
import {
  clearWorkstreamCoordinator,
  setWorkstreamCoordinator,
  updateWorkstream,
} from "./multiplayerApi";
import { applyWorkstreamThreadsUpdated, applyWorkstreamUpserted } from "./multiplayerLiveStore";
import {
  resolveCoordinatorModelSelection,
  useLaunchOnTarget,
  type LaunchTarget,
} from "./threadLaunchTarget";
import {
  useCoordinatorEnvironmentSelection,
  WorkstreamCoordinatorEnvironmentSelect,
} from "./WorkstreamCoordinatorLaunchControls";
import { WorkstreamAvatar } from "./WorkstreamAvatar";

const coordinatorModelSaver = createWorkstreamCoordinatorModelSaver(
  (workstreamId, coordinatorModelSelection) =>
    updateWorkstream(workstreamId, { coordinatorModelSelection }),
);

function CoordinatorStatusBadge({
  status,
  leaseState,
}: {
  readonly status: WorkstreamThreadStatus | null;
  readonly leaseState: WorkstreamCoordinatorLeaseState | null;
}) {
  if (leaseState === "offline_grace") {
    return (
      <Badge variant="warning" size="sm">
        <T>Offline</T>
      </Badge>
    );
  }
  if (leaseState === "released") {
    return (
      <Badge variant="secondary" size="sm">
        <T>Available</T>
      </Badge>
    );
  }
  switch (status) {
    case "working":
      return (
        <Badge variant="info" size="sm">
          <T>Working</T>
        </Badge>
      );
    case "needs-user":
      return (
        <Badge variant="warning" size="sm">
          <T>Waiting for an answer</T>
        </Badge>
      );
    case "failed":
      return (
        <Badge variant="error" size="sm">
          <T>Failed</T>
        </Badge>
      );
    case "settled":
    case "archived":
    case "deleted":
      return (
        <Badge variant="secondary" size="sm">
          <T>Stopped</T>
        </Badge>
      );
    default:
      return (
        <Badge variant="success" size="sm">
          <T>Watching</T>
        </Badge>
      );
  }
}

export function useStopWorkstreamCoordinator() {
  const gt = useGT();
  const localShells = useQuietThreadShells();
  const setPersistentIdentity = useAtomCommand(threadEnvironment.setPersistentIdentity, {
    reportFailure: false,
  });
  const interruptTurn = useAtomCommand(threadEnvironment.interruptTurn, { reportFailure: false });
  const settleThread = useAtomCommand(threadEnvironment.settle, { reportFailure: false });

  return async (
    workstream: WorkstreamSummary,
    options?: {
      readonly currentUserId?: string | null;
      readonly openEnvironmentId?: string | null;
    },
  ) => {
    const coordinator = workstream.coordinator ?? null;
    const activeThreadId =
      coordinator?.leaseState === "released" ? null : (coordinator?.threadId ?? null);
    if (!activeThreadId) return null;
    const result = await clearWorkstreamCoordinator(workstream.id);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not stop coordinator`,
        description: result.error,
      });
      return null;
    }
    applyWorkstreamThreadsUpdated(
      workstream.id,
      result.data.threads,
      result.data.workstream,
      result.data.coordinatorThread ?? null,
    );
    const isOwner =
      options?.currentUserId != null && coordinator?.ownerUserId === options.currentUserId;
    const openEnvironmentId = options?.openEnvironmentId ?? coordinator?.environmentId ?? null;
    const coordinatorSeed = workstreamCoordinatorAvatarSeed(workstream.id);
    if (isOwner && openEnvironmentId && result.data.previousThreadId === activeThreadId) {
      const local = localShells.find(
        (shell) => shell.id === activeThreadId && shell.environmentId === openEnvironmentId,
      );
      if (local?.persistentIdentity?.avatarSeed === coordinatorSeed) {
        const localThreadId = ThreadId.make(activeThreadId);
        const runtimeStatus = local.runtime?.status;
        const isWorking =
          runtimeStatus === "preparing" ||
          runtimeStatus === "starting" ||
          runtimeStatus === "running" ||
          runtimeStatus === "waiting" ||
          runtimeStatus === "queued";
        if (isWorking) {
          // Interrupt immediately; keep the coordinator identity intact so cloud retire-coordinator
          // settles the thread cleanly as soon as the interrupted turn finishes.
          void interruptTurn({
            environmentId: local.environmentId,
            input: { threadId: localThreadId },
          });
        } else {
          void setPersistentIdentity({
            environmentId: local.environmentId,
            input: { threadId: localThreadId, persistentIdentity: null },
          });
          if (local.archivedAt === null && local.settledOverride !== "settled") {
            void settleThread({
              environmentId: local.environmentId,
              input: { threadId: localThreadId },
            });
          }
        }
      }
    }
    return result.data;
  };
}

export function WorkstreamCoordinatorCard({
  workstream,
  coordinatorThread,
  threads,
  currentUserId,
  canWrite,
}: {
  readonly workstream: WorkstreamSummary;
  readonly coordinatorThread?: WorkstreamLinkedThread | null;
  readonly threads?: ReadonlyArray<WorkstreamLinkedThread>;
  readonly currentUserId: string | null;
  readonly canWrite: boolean;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const localShells = useQuietThreadShells();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const connectedEnvironmentIds = useConnectedEnvironmentIds();
  const launchOnTarget = useLaunchOnTarget();
  const setPersistentIdentity = useAtomCommand(threadEnvironment.setPersistentIdentity, {
    reportFailure: false,
  });
  const assumePersistentIdentity = useAtomCommand(threadEnvironment.assumePersistentIdentity, {
    reportFailure: false,
  });
  const startTurn = useAtomCommand(threadEnvironment.startTurn, { reportFailure: false });
  const interruptTurn = useAtomCommand(threadEnvironment.interruptTurn, { reportFailure: false });
  const settleThread = useAtomCommand(threadEnvironment.settle, { reportFailure: false });
  const stopWorkstreamCoordinator = useStopWorkstreamCoordinator();
  const updateServerSettings = useAtomCommand(serverEnvironment.updateSettings, {
    reportFailure: false,
  });
  const clientSettings = useClientSettings();
  const serverConfigsByEnv = useAtomValue(environmentServerConfigsAtom);
  const providersByEnv = useAtomValue(environmentPresentations.providersByEnvironmentAtom);
  const [busyAction, setBusyAction] = useState<"start" | "restart" | "takeover" | "stop" | null>(
    null,
  );
  const [agentDialogOpen, setAgentDialogOpen] = useState(false);
  const [agentEnabledDraft, setAgentEnabledDraft] = useState(false);
  const [agentSlugDraft, setAgentSlugDraft] = useState("");
  const [agentDescriptionDraft, setAgentDescriptionDraft] = useState("");
  const [agentSaving, setAgentSaving] = useState(false);
  const [agentError, setAgentError] = useState<string | null>(null);
  const [selectedModelOverride, setSelectedModelOverride] = useState<{
    readonly workstreamId: string;
    readonly environmentId: EnvironmentId;
    readonly selection: ModelSelection;
  } | null>(null);

  const persistentAgent = workstream.persistentAgent ?? null;

  const openAgentDialog = () => {
    setAgentEnabledDraft(persistentAgent !== null);
    setAgentSlugDraft(persistentAgent?.slug ?? "");
    setAgentDescriptionDraft(persistentAgent?.description ?? "");
    setAgentError(null);
    setAgentDialogOpen(true);
  };

  const handleSavePersistentAgent = async (event: React.FormEvent) => {
    event.preventDefault();
    if (agentSaving || !canWrite || isClosed) return;
    setAgentSaving(true);
    setAgentError(null);
    const trimmedSlug = agentSlugDraft.trim();
    const trimmedDescription = agentDescriptionDraft.trim();
    const result = await updateWorkstream(workstream.id, {
      persistentAgent: agentEnabledDraft
        ? {
            ...(trimmedSlug ? { slug: trimmedSlug } : {}),
            ...(trimmedDescription ? { description: trimmedDescription } : {}),
          }
        : null,
    });
    setAgentSaving(false);
    if (!result.ok) {
      setAgentError(result.error);
      return;
    }
    applyWorkstreamUpserted(result.data.workstream);
    setAgentDialogOpen(false);
    toastManager.add({
      type: "success",
      title: agentEnabledDraft
        ? gt`Published as persistent agent`
        : gt`Removed from persistent agent roster`,
    });
  };

  const coordinator = workstream.coordinator ?? null;
  const leaseState = coordinator?.leaseState ?? null;
  const isReleased = leaseState === "released";
  const isOfflineGrace = leaseState === "offline_grace";
  const unreadEventCount = coordinator?.unreadEventCount ?? 0;
  const leaseExpiryTime =
    isOfflineGrace && coordinator?.leaseExpiresAt
      ? new Date(coordinator.leaseExpiresAt).toLocaleTimeString(undefined, {
          hour: "2-digit",
          minute: "2-digit",
        })
      : null;
  const coordinatorSeed = workstreamCoordinatorAvatarSeed(workstream.id);
  const identity = buildWorkstreamCoordinatorIdentity(workstream);
  const isWorkstreamCoordinatorIdentity = (
    shell: (typeof localShells)[number] | undefined,
  ): shell is (typeof localShells)[number] =>
    shell?.persistentIdentity?.avatarSeed === coordinatorSeed;
  const activeThreadId = isReleased ? null : (coordinator?.threadId ?? null);
  const linked = activeThreadId
    ? coordinatorThread?.threadId === activeThreadId
      ? coordinatorThread
      : (threads?.find((thread) => thread.threadId === activeThreadId) ?? null)
    : null;
  const status = linked?.report?.status ?? null;
  const threadGone = status === "settled" || status === "archived" || status === "deleted";
  const isOwner =
    activeThreadId !== null && currentUserId !== null && coordinator?.ownerUserId === currentUserId;
  const canOpen =
    activeThreadId !== null &&
    (linked ? linked.myRole !== "none" : isOwner) &&
    (linked?.environmentId ?? coordinator?.environmentId) != null;
  const openEnvironmentId = linked?.environmentId ?? coordinator?.environmentId ?? null;
  const activeLocalCoordinatorShell =
    activeThreadId !== null && openEnvironmentId !== null
      ? localShells.find(
          (shell) => shell.id === activeThreadId && shell.environmentId === openEnvironmentId,
        )
      : undefined;
  const isClosed = isClosedWorkstreamStatus(workstream.status);

  const defaultEnvironmentId =
    (openEnvironmentId ? EnvironmentId.make(openEnvironmentId) : null) ??
    (primaryEnvironmentId !== null && connectedEnvironmentIds.includes(primaryEnvironmentId)
      ? primaryEnvironmentId
      : connectedEnvironmentIds[0]) ??
    primaryEnvironmentId;
  const environmentSelection = useCoordinatorEnvironmentSelection({
    preferredEnvironmentId: defaultEnvironmentId,
  });
  const targetEnvironmentId = environmentSelection.selectedEnvironmentId ?? defaultEnvironmentId;
  const launchTarget: LaunchTarget | null = targetEnvironmentId
    ? { kind: "scratch", environmentId: targetEnvironmentId }
    : null;
  const targetServerConfig = targetEnvironmentId
    ? serverConfigsByEnv.get(targetEnvironmentId)
    : undefined;
  const targetSettings = targetServerConfig?.settings ?? DEFAULT_SERVER_SETTINGS;
  const targetProviders =
    (targetEnvironmentId ? providersByEnv.get(targetEnvironmentId) : undefined) ??
    EMPTY_SERVER_PROVIDERS;
  const resolvedCoordinatorModel = resolveCoordinatorModelSelection(
    targetProviders,
    targetServerConfig,
    null,
    workstream.threadDefaults,
    workstream.coordinatorModelSelection,
    activeLocalCoordinatorShell?.modelSelection ?? null,
  );
  const hasExplicitModelOverride =
    targetEnvironmentId !== null &&
    selectedModelOverride?.workstreamId === workstream.id &&
    selectedModelOverride.environmentId === targetEnvironmentId;
  const coordinatorModelSelection =
    (hasExplicitModelOverride ? selectedModelOverride.selection : null) ?? resolvedCoordinatorModel;
  const providerEntries = providerInstanceEntriesFor(targetProviders, targetSettings, null);
  const modelOptionsByInstance = getCustomModelOptionsByInstance(
    mergeEnvironmentSettings(targetSettings, clientSettings),
    targetProviders,
    coordinatorModelSelection?.instanceId,
    coordinatorModelSelection?.model,
  );
  const activeProviderEntry = coordinatorModelSelection
    ? (providerEntries.find((entry) => entry.instanceId === coordinatorModelSelection.instanceId) ??
      null)
    : null;

  const handleSelectCoordinatorModel = (nextSelection: ModelSelection) => {
    if (!targetEnvironmentId) return;
    const workstreamId = workstream.id;
    setSelectedModelOverride({
      workstreamId,
      environmentId: targetEnvironmentId,
      selection: nextSelection,
    });
    void updateServerSettings({
      environmentId: targetEnvironmentId,
      input: { workstreamCoordinatorModelSelection: nextSelection },
    });
    const persistedSelection = sanitizeWorkstreamCoordinatorModelSelection(nextSelection);
    if (!persistedSelection) return;
    coordinatorModelSaver.enqueue(workstreamId, persistedSelection, (result, isLatest) => {
      if (!isLatest) return;
      setSelectedModelOverride((current) =>
        current?.workstreamId === workstreamId && current.environmentId === targetEnvironmentId
          ? null
          : current,
      );
      if (result.ok) {
        applyWorkstreamUpserted(result.data.workstream);
      } else {
        toastManager.add({
          type: "error",
          title: gt`Could not save coordinator model`,
          description: result.error,
        });
      }
    });
  };

  const handleAssignCoordinator = async (mode: "start" | "restart" | "takeover") => {
    if (busyAction !== null || !canWrite || isClosed) return;
    const target = launchTarget;
    if (!target) {
      toastManager.add({
        type: "info",
        title: gt`No connected environment available`,
        description: gt`Open Dockyard 7 on a connected computer to run the workstream coordinator.`,
      });
      return;
    }

    const shouldPersistModelSelection =
      hasExplicitModelOverride || !workstream.coordinatorModelSelection;
    setBusyAction(mode);
    const launched = await launchOnTarget(target, {
      title: identity.name,
      base: null,
      workspaceMode: "root",
      threadDefaults: workstream.threadDefaults,
      modelSelection: coordinatorModelSelection,
    });
    if (!launched.ok) {
      setBusyAction(null);
      toastManager.add({
        type: "error",
        title: gt`Could not start coordinator`,
        description: gt`Open Dockyard 7 on a connected computer and make sure a provider is ready.`,
      });
      return;
    }

    const previousThreadId = activeThreadId;
    const previousLocalShell =
      mode === "restart" && previousThreadId
        ? localShells.find(
            (shell) =>
              shell.id === previousThreadId && shell.environmentId === launched.environmentId,
          )
        : undefined;

    await coordinatorModelSaver.flush(workstream.id);
    const persistedModelSelection = shouldPersistModelSelection
      ? sanitizeWorkstreamCoordinatorModelSelection(coordinatorModelSelection)
      : null;
    const assigned = await setWorkstreamCoordinator(workstream.id, {
      threadId: launched.threadId,
      environmentId: launched.environmentId,
      title: identity.name,
      branch: launched.branch,
      avatarSeed: identity.avatarSeed,
      ...(persistedModelSelection ? { modelSelection: persistedModelSelection } : {}),
    });

    if (!assigned.ok) {
      setBusyAction(null);
      void settleThread({
        environmentId: launched.environmentId,
        input: { threadId: launched.threadId },
      });
      toastManager.add({
        type: "error",
        title: gt`Could not assign coordinator`,
        description: assigned.error,
      });
      return;
    }

    if (isWorkstreamCoordinatorIdentity(previousLocalShell)) {
      const assumed = await assumePersistentIdentity({
        environmentId: launched.environmentId,
        input: {
          threadId: launched.threadId,
          sourceThreadId: previousLocalShell.id,
        },
      });
      if (assumed._tag !== "Success") {
        await setPersistentIdentity({
          environmentId: launched.environmentId,
          input: {
            threadId: launched.threadId,
            persistentIdentity: {
              name: TrimmedNonEmptyString.make(identity.name),
              description: TrimmedNonEmptyString.make(identity.description),
              avatarSeed: TrimmedNonEmptyString.make(identity.avatarSeed),
            },
          },
        });
      }
    } else {
      await setPersistentIdentity({
        environmentId: launched.environmentId,
        input: {
          threadId: launched.threadId,
          persistentIdentity: {
            name: TrimmedNonEmptyString.make(identity.name),
            description: TrimmedNonEmptyString.make(identity.description),
            avatarSeed: TrimmedNonEmptyString.make(identity.avatarSeed),
          },
        },
      });
    }
    setBusyAction(null);

    applyWorkstreamThreadsUpdated(
      workstream.id,
      assigned.data.threads,
      assigned.data.workstream,
      assigned.data.coordinatorThread,
    );

    if (
      previousLocalShell &&
      isWorkstreamCoordinatorIdentity(previousLocalShell) &&
      previousLocalShell.id !== launched.threadId
    ) {
      void interruptTurn({
        environmentId: previousLocalShell.environmentId,
        input: { threadId: previousLocalShell.id },
      });
      void settleThread({
        environmentId: previousLocalShell.environmentId,
        input: { threadId: previousLocalShell.id },
      });
    }

    const prompt = buildWorkstreamCoordinatorPrompt({
      workstream,
      mode: isReleased ? "takeover" : mode,
      previousThreadId: assigned.data.previousThreadId ?? previousThreadId,
      previousOwnerDisplayName:
        coordinator?.ownerDisplayName ?? coordinator?.previousOwnerDisplayName,
      handoff: assigned.data.handoff,
    });
    void startTurn({
      environmentId: launched.environmentId,
      input: {
        threadId: launched.threadId,
        message: {
          messageId: newMessageId(),
          role: "user",
          text: prompt,
          attachments: [],
        },
        runtimeMode: launched.runtimeMode,
        interactionMode: launched.interactionMode,
      },
    });

    void navigate({
      to: "/$environmentId/$threadId",
      params: {
        environmentId: launched.environmentId,
        threadId: launched.threadId,
      },
    });
  };

  const handleStopCoordinator = async () => {
    if (busyAction !== null || !canWrite || !activeThreadId) return;
    setBusyAction("stop");
    const stopped = await stopWorkstreamCoordinator(workstream, {
      currentUserId,
      openEnvironmentId,
    });
    setBusyAction(null);
    if (!stopped) return;
    if (
      !stopped.workstream.coordinatorModelSelection &&
      coordinatorModelSelection &&
      !coordinatorModelSaver.hasPendingOrInFlight(workstream.id)
    ) {
      const persistedSelection =
        sanitizeWorkstreamCoordinatorModelSelection(coordinatorModelSelection);
      if (persistedSelection) {
        coordinatorModelSaver.enqueue(workstream.id, persistedSelection, (saved, isLatest) => {
          if (saved.ok && isLatest) {
            applyWorkstreamUpserted(saved.data.workstream);
          }
        });
      }
    }
  };

  const coordinatorInfo = (
    <>
      <WorkstreamAvatar
        workstream={workstream}
        name={identity.name}
        size={30}
        className="rounded-md"
      />
      <div className="flex min-w-0 flex-col gap-0.5">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-xs font-semibold text-foreground group-hover:underline">
            <T>Coordinator</T>
          </h2>
          {persistentAgent ? (
            <Badge variant="outline" size="sm" data-workstream-persistent-agent-badge="true">
              @{persistentAgent.slug}
            </Badge>
          ) : null}
          {activeThreadId || isReleased ? (
            <CoordinatorStatusBadge status={status} leaseState={leaseState} />
          ) : null}
          {unreadEventCount > 0 && (isOfflineGrace || isReleased) ? (
            <Badge variant="outline" size="sm">
              {gt`${plural(
                { count: unreadEventCount },
                {
                  one: part`${{ count: unreadEventCount }} queued event`,
                  other: part`${{ count: unreadEventCount }} queued events`,
                },
              )}`}
            </Badge>
          ) : null}
        </div>
        {activeThreadId ? (
          <div className="flex flex-col gap-0.5">
            {linked?.title?.trim() && linked.title.trim() !== identity.name ? (
              <p className="truncate text-xs font-medium text-foreground">{linked.title.trim()}</p>
            ) : null}
            <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <DockyardMemberAvatar
                displayName={coordinator?.ownerDisplayName ?? gt`Member`}
                avatarUrl={coordinator?.ownerAvatarUrl}
                size="xs"
              />
              <span className="truncate">
                {leaseExpiryTime ? (
                  <T>
                    Run by <Var>{coordinator?.ownerDisplayName ?? gt`a teammate`}</Var> · offline
                    until <Var>{leaseExpiryTime}</Var>
                  </T>
                ) : (
                  <T>
                    Run by <Var>{coordinator?.ownerDisplayName ?? gt`a teammate`}</Var>
                  </T>
                )}
              </span>
            </div>
            {coordinator?.checkpoint?.currentFocus ? (
              <p className="truncate text-2xs text-muted-foreground">
                {coordinator.checkpoint.currentFocus}
              </p>
            ) : null}
          </div>
        ) : isReleased ? (
          <div className="flex flex-col gap-0.5">
            <p className="text-xs text-muted-foreground">
              {coordinator?.previousOwnerDisplayName ? (
                <T>
                  Previous machine offline (<Var>{coordinator.previousOwnerDisplayName}</Var>).
                  Ready to resume with saved state.
                </T>
              ) : (
                <T>Previous machine offline. Ready to resume with saved state.</T>
              )}
            </p>
            {coordinator?.checkpoint?.currentFocus ? (
              <p className="truncate text-2xs text-muted-foreground">
                {coordinator.checkpoint.currentFocus}
              </p>
            ) : null}
          </div>
        ) : persistentAgent ? (
          <p className="truncate text-xs text-muted-foreground">{persistentAgent.description}</p>
        ) : (
          <p className="text-xs text-muted-foreground">
            <T>Keeps tasks, checks, and linked threads accurate and in flight.</T>
          </p>
        )}
      </div>
    </>
  );

  return (
    <section
      data-workstream-coordinator="true"
      className="@container/coordinator overflow-hidden rounded-lg border border-border bg-card"
    >
      <div className="flex flex-col @[46rem]/coordinator:flex-row @[46rem]/coordinator:items-center @[46rem]/coordinator:justify-between @[46rem]/coordinator:gap-2">
        {canOpen && openEnvironmentId && activeThreadId ? (
          <Link
            to="/$environmentId/$threadId"
            params={{ environmentId: openEnvironmentId, threadId: activeThreadId }}
            data-workstream-coordinator-open="true"
            className="group flex min-w-0 flex-1 items-center gap-3 px-4 py-3 transition-colors hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring @[46rem]/coordinator:pr-2"
          >
            {coordinatorInfo}
          </Link>
        ) : (
          <div className="flex min-w-0 flex-1 items-center gap-3 px-4 py-3 @[46rem]/coordinator:pr-2">
            {coordinatorInfo}
          </div>
        )}

        {!isClosed ? (
          <div className="flex flex-wrap items-center gap-1.5 px-4 pt-0 pb-3 @[46rem]/coordinator:py-3 @[46rem]/coordinator:pr-4 @[46rem]/coordinator:pl-2">
            {canWrite ? (
              <Button
                type="button"
                size="xs"
                variant={persistentAgent ? "outline" : "ghost-muted"}
                data-workstream-persistent-agent-configure="true"
                disabled={busyAction !== null}
                onClick={openAgentDialog}
              >
                <BotIcon />
                {persistentAgent ? <T>Roster settings</T> : <T>Publish agent</T>}
              </Button>
            ) : null}
            {canWrite ? (
              <WorkstreamCoordinatorEnvironmentSelect
                selection={environmentSelection}
                disabled={busyAction !== null}
              />
            ) : null}
            {canWrite &&
            coordinatorModelSelection &&
            providerEntries.length > 0 &&
            targetEnvironmentId ? (
              <div
                className="flex items-center gap-1"
                data-workstream-coordinator-model-picker="true"
              >
                <ProviderModelPicker
                  environmentId={targetEnvironmentId}
                  activeInstanceId={coordinatorModelSelection.instanceId}
                  model={coordinatorModelSelection.model}
                  lockedProvider={null}
                  instanceEntries={providerEntries}
                  modelOptionsByInstance={modelOptionsByInstance}
                  size="xs"
                  popupAlign="end"
                  isComposerOwned={false}
                  disabled={busyAction !== null}
                  settingLabel={gt`Coordinator model`}
                  triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                  onOpenProviderSetup={(instanceId) => {
                    void navigate({
                      to: "/settings/providers",
                      search: { environmentId: targetEnvironmentId, instanceId },
                    });
                  }}
                  onInstanceModelChange={(instanceId, model) =>
                    handleSelectCoordinatorModel(
                      pickModelSelection(coordinatorModelSelection, instanceId, model),
                    )
                  }
                />
                {activeProviderEntry ? (
                  <TraitsPicker
                    size="xs"
                    provider={activeProviderEntry.driverKind}
                    instanceId={coordinatorModelSelection.instanceId}
                    models={activeProviderEntry.models}
                    model={coordinatorModelSelection.model}
                    modelOptions={coordinatorModelSelection.options ?? []}
                    closeOnClick={false}
                    allowPromptInjectedEffort={false}
                    disabled={busyAction !== null}
                    triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                    onModelOptionsChange={(options) =>
                      handleSelectCoordinatorModel(
                        createModelSelection(
                          coordinatorModelSelection.instanceId,
                          coordinatorModelSelection.model,
                          options,
                        ),
                      )
                    }
                  />
                ) : null}
              </div>
            ) : null}
            {!activeThreadId ? (
              canWrite ? (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  data-workstream-coordinator-start="true"
                  disabled={busyAction !== null}
                  aria-busy={busyAction === "start"}
                  onClick={() => void handleAssignCoordinator("start")}
                >
                  {busyAction === "start" ? <Spinner size="xs" /> : <PlayIcon />}
                  <T>Start coordinator</T>
                </Button>
              ) : null
            ) : (
              <>
                {canWrite ? (
                  isOwner ? (
                    <Button
                      type="button"
                      size="xs"
                      variant={threadGone ? "outline" : "ghost-muted"}
                      data-workstream-coordinator-restart="true"
                      disabled={busyAction !== null}
                      aria-busy={busyAction === "restart"}
                      onClick={() => void handleAssignCoordinator("restart")}
                    >
                      {busyAction === "restart" ? (
                        <Spinner size="xs" />
                      ) : threadGone ? (
                        <PlayIcon />
                      ) : (
                        <RefreshCwIcon />
                      )}
                      {threadGone ? <T>Start coordinator</T> : <T>Restart fresh</T>}
                    </Button>
                  ) : (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      data-workstream-coordinator-takeover="true"
                      disabled={busyAction !== null}
                      aria-busy={busyAction === "takeover"}
                      onClick={() => void handleAssignCoordinator("takeover")}
                    >
                      {busyAction === "takeover" ? <Spinner size="xs" /> : <ArrowRightLeftIcon />}
                      <T>Take over</T>
                    </Button>
                  )
                ) : null}
                {canWrite ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost-muted"
                    data-workstream-coordinator-stop="true"
                    disabled={busyAction !== null}
                    aria-busy={busyAction === "stop"}
                    onClick={() => void handleStopCoordinator()}
                  >
                    {busyAction === "stop" ? <Spinner size="xs" /> : <SquareIcon />}
                    <T>Stop</T>
                  </Button>
                ) : null}
              </>
            )}
          </div>
        ) : activeThreadId && canWrite ? (
          <div className="flex flex-wrap items-center gap-1.5 px-4 pt-0 pb-3 @[46rem]/coordinator:py-3 @[46rem]/coordinator:pr-4 @[46rem]/coordinator:pl-2">
            <Button
              type="button"
              size="xs"
              variant="ghost-muted"
              data-workstream-coordinator-stop="true"
              disabled={busyAction !== null}
              aria-busy={busyAction === "stop"}
              onClick={() => void handleStopCoordinator()}
            >
              {busyAction === "stop" ? <Spinner size="xs" /> : <SquareIcon />}
              <T>Stop</T>
            </Button>
          </div>
        ) : null}
      </div>

      <Dialog
        open={agentDialogOpen}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && !agentSaving) {
            setAgentDialogOpen(false);
          }
        }}
      >
        <DialogPopup>
          <form
            className="flex min-h-0 flex-col"
            onSubmit={(event) => void handleSavePersistentAgent(event)}
          >
            <DialogHeader>
              <DialogTitle>
                <T>Persistent agent</T>
              </DialogTitle>
              <DialogDescription>
                <T>
                  Published workstreams appear in every thread&apos;s startup prompt across your
                  organization so agents file tasks here for related issues and wake this
                  coordinator.
                </T>
              </DialogDescription>
            </DialogHeader>
            <DialogPanel>
              <div className="flex flex-col gap-3">
                <button
                  type="button"
                  data-workstream-persistent-agent-enabled-toggle="true"
                  onClick={() => setAgentEnabledDraft((value) => !value)}
                  className="flex w-full cursor-pointer items-start gap-2 rounded-md border border-border/70 bg-muted/25 px-2.5 py-2 text-left text-xs transition-colors hover:bg-accent/40"
                >
                  <span className="mt-0.5 shrink-0">
                    <CheckboxMark checked={agentEnabledDraft} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="font-medium text-foreground">
                      <T>Publish in organization persistent-agent roster</T>
                    </div>
                    <div className="text-2xs text-muted-foreground">
                      <T>
                        Uncheck to stop listing this workstream in other threads&apos; startup
                        prompts.
                      </T>
                    </div>
                  </div>
                </button>

                {agentEnabledDraft ? (
                  <>
                    <div className="flex flex-col gap-1.5">
                      <Label htmlFor="coordinator-agent-slug-input">
                        <T>Slug</T>
                      </Label>
                      <Input
                        id="coordinator-agent-slug-input"
                        placeholder={slugifyWorkstreamTitle(workstream.title)}
                        value={agentSlugDraft}
                        onChange={(event) => setAgentSlugDraft(event.target.value)}
                      />
                    </div>
                    <div className="flex flex-col gap-1.5">
                      <Label htmlFor="coordinator-agent-description-input">
                        <T>When to file tasks here</T>
                      </Label>
                      <Textarea
                        id="coordinator-agent-description-input"
                        rows={4}
                        placeholder={
                          workstream.goal.trim() ||
                          gt`Describe what this domain owns and when other threads should file tasks in this workstream`
                        }
                        value={agentDescriptionDraft}
                        onChange={(event) => setAgentDescriptionDraft(event.target.value)}
                      />
                    </div>
                  </>
                ) : null}

                {agentError ? (
                  <p role="alert" className="text-xs text-destructive">
                    {agentError}
                  </p>
                ) : null}
              </div>
            </DialogPanel>
            <DialogFooter>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={agentSaving}
                onClick={() => setAgentDialogOpen(false)}
              >
                <T>Cancel</T>
              </Button>
              <Button size="sm" type="submit" disabled={agentSaving} aria-busy={agentSaving}>
                {agentSaving ? <Spinner size="xs" /> : null}
                <T>Save</T>
              </Button>
            </DialogFooter>
          </form>
        </DialogPopup>
      </Dialog>
    </section>
  );
}
