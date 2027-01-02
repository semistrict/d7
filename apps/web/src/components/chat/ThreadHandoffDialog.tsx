import { formatThreadLink } from "@t3tools/shared/threadLinks";
import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { defaultHandoffTarget } from "@t3tools/client-runtime/state/peerLinks";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ThreadHandoffOfflineInspectResult } from "@t3tools/contracts/rpc";
import { Link, useNavigate } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import { ArrowUpRightIcon, TriangleAlertIcon, WifiOffIcon } from "lucide-react";
import { useState } from "react";

import { useOwnerWindow } from "~/lib/ownerWindow";
import {
  useEnvironmentConnected,
  useEnvironmentLabel,
  useEnvironmentMachines,
  useEnvironments,
} from "~/state/environments";
import { useEnvironmentQuery } from "~/state/query";
import {
  offlineHandoffTargetsAtom,
  threadHandoffDialog,
  threadHandoffEnvironment,
} from "~/state/threadHandoff";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { DialogWindow } from "../DialogWindow";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Radio, RadioGroup } from "../ui/radio-group";
import { Spinner } from "../ui/spinner";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { useHandoffProject } from "./useHandoffProject";

export function ThreadHandoffDialogHost() {
  const request = useAtomValue(threadHandoffDialog.atom);
  if (request === null) return null;
  const close = () => threadHandoffDialog.close(request);
  return (
    <DialogWindow key={request.id} onWindowClosed={close}>
      <ThreadHandoffDialog threadRef={request.threadRef} onClose={close} />
    </DialogWindow>
  );
}

function ThreadHandoffDialog({
  threadRef,
  onClose,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly onClose: () => void;
}) {
  const sourceConnected = useEnvironmentConnected(threadRef.environmentId);
  if (!sourceConnected) {
    return <OfflineThreadHandoffDialog threadRef={threadRef} onClose={onClose} />;
  }
  return <OnlineThreadHandoffDialog threadRef={threadRef} onClose={onClose} />;
}

function OnlineThreadHandoffDialog({
  threadRef,
  onClose,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const view = useOwnerWindow();
  const machines = useEnvironmentMachines();
  const targets = useEnvironmentQuery(
    threadHandoffEnvironment.options({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId },
    }),
  );
  const start = useAtomCommand(threadHandoffEnvironment.start, { reportFailure: false });
  const [picked, setPicked] = useState<EnvironmentId | null>(null);
  const options = targets.data?.options ?? [];
  const chosen = defaultHandoffTarget(options, picked);
  const needsProject = chosen?.projectSelectionRequired === true;
  const project = useHandoffProject(
    threadRef,
    chosen?.environmentId,
    needsProject,
    false,
    chosen?.projectChoices,
  );

  // The move outlasts the dialog: the thread's own notice shows how it goes.
  const move = (projectId?: ProjectId) => {
    if (chosen === undefined) return;
    onClose();
    void start({
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        environmentId: chosen.environmentId,
        ...(projectId === undefined ? {} : { projectId }),
      },
    }).then((result) => {
      if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not move the thread to ${{ machine: chosen.label }}`,
          ...(error instanceof Error ? { description: error.message } : {}),
          data: { about: formatThreadLink(threadRef) },
        }),
      );
    });
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            <T>Continue on another machine</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              The thread moves with its conversation and its code, including commits you have not
              pushed and uncommitted changes. This copy becomes read-only.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {targets.data === null && targets.error === null ? (
            <p className="flex items-center gap-2 text-muted-foreground text-sm">
              <Spinner size="sm" />
              <T>Asking linked machines…</T>
            </p>
          ) : targets.data === null ? (
            <p role="alert" className="text-destructive text-sm">
              {targets.error}
            </p>
          ) : options.length === 0 ? (
            <p className="text-muted-foreground text-sm">
              {gt`This machine has no linked machines.`}{" "}
              <Link
                to="/settings/connections"
                className="underline"
                onClick={() => {
                  if (view !== window) void window.desktopBridge?.revealWindow();
                  onClose();
                }}
              >
                {gt`Link one in Settings`}
              </Link>
            </p>
          ) : (
            <RadioGroup
              aria-label={gt`Machine to continue on`}
              value={chosen?.environmentId ?? ""}
              onValueChange={(value) => setPicked(value as EnvironmentId)}
            >
              {options.map((option) => (
                <label
                  key={option.environmentId}
                  className="flex items-start gap-2.5 text-sm has-data-disabled:text-muted-foreground"
                >
                  <Radio
                    className="mt-0.5"
                    value={option.environmentId}
                    disabled={option.reason !== null && !option.projectSelectionRequired}
                  />
                  <span className="flex min-w-0 flex-col gap-0.5">
                    <span className="flex min-w-0 items-center gap-1.5 font-medium">
                      <EnvironmentMachineIcon
                        kind={machines.get(option.environmentId) ?? "server"}
                        className="size-3.5 shrink-0"
                      />
                      <span className="truncate">
                        <Var>{option.label}</Var>
                      </span>
                    </span>
                    {option.reason === null ? null : (
                      <span className="text-muted-foreground text-xs">{option.reason}</span>
                    )}
                  </span>
                </label>
              ))}
            </RadioGroup>
          )}
          {project.picker}
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button
            size="sm"
            onClick={() => {
              if (project.clone) project.clone(move);
              else move(project.projectId);
            }}
            disabled={
              chosen === undefined || (needsProject && !project.projectId && !project.clone)
            }
          >
            {project.clone
              ? gt`Add project and move`
              : chosen === undefined
                ? gt`Move thread`
                : gt`Move to ${{ machine: chosen.label }}`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function OfflineHandoffInspectPanel({
  threadRef,
  targetEnvironmentId,
  targetLabel,
  onClose,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly targetEnvironmentId: EnvironmentId;
  readonly targetLabel: string;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const inspected = useEnvironmentQuery(
    threadHandoffEnvironment.offlineInspect({
      environmentId: targetEnvironmentId,
      input: {
        sourceEnvironmentId: threadRef.environmentId,
        sourceThreadId: threadRef.threadId,
      },
    }),
  );
  const startOffline = useAtomCommand(threadHandoffEnvironment.offlineStart, {
    reportFailure: false,
  });
  const [moving, setMoving] = useState(false);

  const data: ThreadHandoffOfflineInspectResult | null = inspected.data;
  const needsProject = data?.projectSelectionRequired === true;
  const project = useHandoffProject(
    threadRef,
    targetEnvironmentId,
    needsProject,
    moving,
    data?.projectChoices,
  );
  const effectiveProjectId = project.projectId ?? data?.projectId ?? undefined;
  const canSubmit =
    data !== null &&
    !moving &&
    (data.scratch ||
      !needsProject ||
      effectiveProjectId !== undefined ||
      project.clone !== undefined);

  const runMove = (projectId?: ProjectId) => {
    if (data === null) return;
    setMoving(true);
    void startOffline({
      environmentId: targetEnvironmentId,
      input: {
        sourceEnvironmentId: threadRef.environmentId,
        sourceThreadId: threadRef.threadId,
        ...(projectId === undefined ? {} : { projectId }),
        acceptReducedFidelity: true,
      },
    }).then((result) => {
      setMoving(false);
      if (result._tag === "Success") {
        onClose();
        void navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(
            scopeThreadRef(result.value.environmentId, result.value.threadId),
          ),
        });
        return;
      }
      if (isAtomCommandInterrupted(result)) return;
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not move the offline thread to ${{ machine: targetLabel }}`,
          ...(error instanceof Error ? { description: error.message } : {}),
          data: { about: formatThreadLink(threadRef) },
        }),
      );
    });
  };

  const formattedSyncTime = data
    ? new Date(data.snapshotUpdatedAt).toLocaleString(undefined, {
        dateStyle: "short",
        timeStyle: "short",
      })
    : null;

  return (
    <>
      {data === null && inspected.error === null ? (
        <p className="mt-3 flex items-center gap-2 text-muted-foreground text-sm">
          <Spinner size="sm" />
          <T>Checking synced thread copy in Dockyard 7…</T>
        </p>
      ) : data === null ? (
        <p role="alert" className="mt-3 text-destructive text-sm">
          {inspected.error}
        </p>
      ) : (
        <div className="mt-3 flex flex-col gap-3">
          {data.fidelity === "partial" || data.warnings.length > 0 ? (
            <div
              role="alert"
              data-offline-handoff-warning="true"
              className="rounded-lg border border-warning/35 bg-warning-surface p-3 text-xs"
            >
              <div className="flex items-start gap-2 font-medium text-warning-foreground">
                <TriangleAlertIcon aria-hidden className="mt-0.5 size-3.5 shrink-0" />
                <span>
                  {data.fidelity === "partial"
                    ? gt`Partial fidelity handoff: source machine is offline`
                    : gt`Offline handoff details`}
                </span>
              </div>
              <ul className="mt-2 list-disc space-y-1.5 pl-5 text-foreground/90">
                {data.warnings.map((warning) => (
                  <li key={warning.code}>
                    <span className="font-medium">{warning.title}:</span> {warning.detail}
                  </li>
                ))}
              </ul>
              <p className="mt-2 text-muted-foreground">
                <T>
                  Synced copy has <Var>{data.messageCount}</Var> messages as of{" "}
                  <Var>{formattedSyncTime}</Var>.
                </T>
                {data.sourceBranch && data.branchAvailableOnRemote === true ? (
                  <>
                    {" "}
                    <T>
                      Branch <Var>{data.sourceBranch}</Var> is available on the remote and will be
                      checked out.
                    </T>
                  </>
                ) : null}
              </p>
              {data.alreadyMovedTo ? (
                <div className="mt-2">
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={() => {
                      const moved = data.alreadyMovedTo!;
                      onClose();
                      void navigate({
                        to: "/$environmentId/$threadId",
                        params: buildThreadRouteParams(
                          scopeThreadRef(moved.environmentId, moved.threadId),
                        ),
                      });
                    }}
                  >
                    {gt`Open existing copy on ${{ machine: data.alreadyMovedTo.label }}`}
                    <ArrowUpRightIcon />
                  </Button>
                </div>
              ) : null}
            </div>
          ) : null}
          {data.reason ? <p className="text-muted-foreground text-xs">{data.reason}</p> : null}
          {project.picker}
        </div>
      )}
      <DialogFooter className="mt-4">
        <Button variant="outline" size="sm" onClick={onClose} disabled={moving}>
          <T>Cancel</T>
        </Button>
        <Button
          size="sm"
          onClick={() => {
            if (project.clone) project.clone(runMove);
            else runMove(effectiveProjectId);
          }}
          disabled={!canSubmit}
        >
          {moving ? (
            <>
              <Spinner size="xs" />
              <T>Moving…</T>
            </>
          ) : project.clone ? (
            gt`Add project and continue anyway`
          ) : data?.fidelity === "partial" ? (
            gt`Continue anyway to ${{ machine: targetLabel }}`
          ) : (
            gt`Move to ${{ machine: targetLabel }}`
          )}
        </Button>
      </DialogFooter>
    </>
  );
}

function OfflineThreadHandoffDialog({
  threadRef,
  onClose,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const sourceLabel = useEnvironmentLabel(threadRef.environmentId) ?? threadRef.environmentId;
  const { environments } = useEnvironments();
  const machines = useEnvironmentMachines();
  const targetIds = useAtomValue(offlineHandoffTargetsAtom(threadRef.environmentId));
  const [picked, setPicked] = useState<EnvironmentId | null>(null);

  const targets = targetIds.map((environmentId) => ({
    environmentId,
    label: environments.find((env) => env.environmentId === environmentId)?.label ?? environmentId,
  }));
  const chosen =
    targets.find((target) => target.environmentId === picked) ??
    (targets.length === 1 ? targets[0] : undefined);

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            <span className="flex items-center gap-2">
              <WifiOffIcon aria-hidden className="size-4 text-muted-foreground" />
              <T>Move offline thread</T>
            </span>
          </DialogTitle>
          <DialogDescription>
            <T>
              <Var>{sourceLabel}</Var> is offline. You can still continue this thread on an online
              machine using the copy synced to Dockyard 7.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {targets.length === 0 ? (
            <>
              <p className="text-muted-foreground text-sm">
                <T>
                  No connected machine is ready to receive an offline handoff right now. Connect
                  another machine running an updated version of T3 Code.
                </T>
              </p>
              <DialogFooter className="mt-4">
                <Button variant="outline" size="sm" onClick={onClose}>
                  <T>Close</T>
                </Button>
              </DialogFooter>
            </>
          ) : (
            <>
              <RadioGroup
                aria-label={gt`Machine to continue on`}
                value={chosen?.environmentId ?? ""}
                onValueChange={(value) => setPicked(value as EnvironmentId)}
              >
                {targets.map((target) => (
                  <label
                    key={target.environmentId}
                    className="flex items-center gap-2.5 text-sm font-medium"
                  >
                    <Radio value={target.environmentId} />
                    <EnvironmentMachineIcon
                      kind={machines.get(target.environmentId) ?? "server"}
                      className="size-3.5 shrink-0"
                    />
                    <span className="truncate">
                      <Var>{target.label}</Var>
                    </span>
                  </label>
                ))}
              </RadioGroup>
              {chosen ? (
                <OfflineHandoffInspectPanel
                  key={chosen.environmentId}
                  threadRef={threadRef}
                  targetEnvironmentId={chosen.environmentId}
                  targetLabel={chosen.label}
                  onClose={onClose}
                />
              ) : (
                <DialogFooter className="mt-4">
                  <Button variant="outline" size="sm" onClick={onClose}>
                    <T>Cancel</T>
                  </Button>
                  <Button size="sm" disabled>
                    <T>Continue anyway</T>
                  </Button>
                </DialogFooter>
              )}
            </>
          )}
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
