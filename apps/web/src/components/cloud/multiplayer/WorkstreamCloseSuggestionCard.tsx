import { formatWorkstreamMarkdownLink } from "@t3tools/client-runtime/dockyard-references";
import { Link } from "@tanstack/react-router";
import {
  isClosedWorkstreamStatus,
  isWorkstreamTaskClosedStatus,
  isWorkstreamThreadClosedStatus,
  overlayLocalWorkstreamThreads,
  type WorkstreamLinkedThread,
} from "@t3tools/client-runtime/workstreams";
import type { WorkstreamCloseSuggestion } from "@t3tools/contracts/workstreams";
import { part, plural, T, useGT, Var } from "gt-react";
import { CheckCircle2Icon, CheckIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { RichText } from "../../RichText";
import { useQuietThreadShells } from "~/state/entities";
import { useConnectedEnvironmentIds } from "~/state/environments";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { WorkLogRow } from "../../chat/WorkLog";
import { Button } from "../../ui/button";
import { Spinner } from "../../ui/spinner";
import { toastManager } from "../../ui/toast";
import { useDockyardContext } from "../DockyardOrgSwitcher";
import { closeWorkstream } from "./multiplayerApi";
import {
  applyWorkstreamUpserted,
  loadWorkstreamDetail,
  usePendingTaskSuggestions,
  useWorkstreamById,
  useWorkstreamDetail,
} from "./multiplayerLiveStore";
import { WorkstreamAvatar } from "./WorkstreamAvatar";

export function WorkstreamCloseSuggestionCard({
  suggestion,
}: {
  readonly suggestion: WorkstreamCloseSuggestion;
}) {
  const gt = useGT();
  const dockyardContext = useDockyardContext();
  const detailState = useWorkstreamDetail(suggestion.workstreamId);
  const summaryFromStore = useWorkstreamById(suggestion.workstreamId);
  const pendingSuggestions = usePendingTaskSuggestions();
  const localShells = useQuietThreadShells();
  const connectedEnvironmentIds = useConnectedEnvironmentIds();
  const connectedEnvironmentIdSet = new Set<string>(connectedEnvironmentIds);
  const settleThread = useAtomCommand(threadEnvironment.settle, { reportFailure: false });
  const [closing, setClosing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Two clicks can land before a render.
  const inFlightRef = useRef(false);
  const hasDockyardContext = dockyardContext !== null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads live workstream detail for close-readiness checks
  useEffect(() => {
    if (!hasDockyardContext) return;
    void loadWorkstreamDetail(suggestion.workstreamId);
  }, [hasDockyardContext, suggestion.workstreamId]);

  const workstream = detailState.detail?.workstream ?? summaryFromStore;
  const title = workstream?.title ?? suggestion.title;
  const isClosed = workstream !== null && isClosedWorkstreamStatus(workstream.status);

  if (isClosed) {
    return (
      <WorkLogRow
        data-workstream-close-suggestion={suggestion.workstreamId}
        data-workstream-close-state="closed"
        icon={<CheckIcon className="size-3.5 text-icon-muted" aria-hidden />}
        label={
          <>
            <Link
              to="/workstreams/$workstreamId"
              params={{ workstreamId: suggestion.workstreamId }}
              className="underline-offset-2 hover:underline"
            >
              {title}
            </Link>
            {" · "}
            <T>Workstream closed</T>
          </>
        }
      />
    );
  }

  const detail = detailState.detail;
  const incompleteFiledTasks = detail
    ? detail.items.filter(
        (item) => item.kind === "task" && !isWorkstreamTaskClosedStatus(item.status),
      )
    : [];
  const pendingWorkstreamTasks = pendingSuggestions.filter(
    (entry) =>
      entry.workstreamId === suggestion.workstreamId &&
      !isWorkstreamTaskClosedStatus(entry.item.status),
  );
  const incompleteTaskCount = incompleteFiledTasks.length + pendingWorkstreamTasks.length;
  const rawThreads: WorkstreamLinkedThread[] = detail
    ? [
        ...detail.threads,
        ...(detail.coordinatorThread &&
        !detail.threads.some((t) => t.threadId === detail.coordinatorThread?.threadId)
          ? [detail.coordinatorThread]
          : []),
      ]
    : [];
  const overlaidThreads = detail
    ? overlayLocalWorkstreamThreads(rawThreads, localShells, connectedEnvironmentIdSet)
    : [];
  const workingThreads = overlaidThreads.filter((thread) => thread.report?.status === "working");
  const openThreads = overlaidThreads.filter(
    (thread) => !isWorkstreamThreadClosedStatus(thread.report?.status),
  );
  const openThreadCount = detail ? openThreads.length : (suggestion.openThreadCount ?? 0);
  const hasBlockers = incompleteTaskCount > 0 || workingThreads.length > 0;
  const canClose = dockyardContext !== null && !hasBlockers && !closing;

  const handleClose = async () => {
    if (inFlightRef.current || !canClose) return;
    inFlightRef.current = true;
    setClosing(true);
    setError(null);
    const result = await closeWorkstream(suggestion.workstreamId).finally(() => {
      inFlightRef.current = false;
      setClosing(false);
    });
    if (!result.ok) {
      setError(result.error);
      void loadWorkstreamDetail(suggestion.workstreamId, { force: true });
      return;
    }
    applyWorkstreamUpserted(result.data.workstream);
    void loadWorkstreamDetail(suggestion.workstreamId, { force: true });
    let remainingUnsettled = 0;
    for (const target of result.data.threadsToSettle) {
      const local = localShells.find(
        (shell) =>
          shell.id === target.threadId &&
          (target.environmentId === null || shell.environmentId === target.environmentId) &&
          connectedEnvironmentIdSet.has(shell.environmentId),
      );
      const runtimeStatus = local?.runtime?.status;
      const isLocalWorking =
        runtimeStatus === "preparing" ||
        runtimeStatus === "starting" ||
        runtimeStatus === "running" ||
        runtimeStatus === "waiting" ||
        runtimeStatus === "queued";
      if (
        local &&
        !isLocalWorking &&
        local.archivedAt === null &&
        local.settledOverride !== "settled"
      ) {
        void settleThread({
          environmentId: local.environmentId,
          input: { threadId: local.id },
        });
      } else if (!local || isLocalWorking) {
        remainingUnsettled += 1;
      }
    }
    if (remainingUnsettled > 0) {
      toastManager.add({
        type: "warning",
        title: gt`Closed workstream`,
        description: gt`${plural(
          { count: remainingUnsettled },
          {
            one: part`${{ count: remainingUnsettled }} thread on another or older machine could not be settled automatically.`,
            other: part`${{ count: remainingUnsettled }} threads on other or older machines could not be settled automatically.`,
          },
        )}`,
        data: {
          about: formatWorkstreamMarkdownLink({
            workstreamId: suggestion.workstreamId,
            title: result.data.workstream.title,
          }),
        },
      });
    } else {
      toastManager.add({
        type: "success",
        title: gt`Closed workstream`,
        data: {
          about: formatWorkstreamMarkdownLink({
            workstreamId: suggestion.workstreamId,
            title: result.data.workstream.title,
          }),
        },
      });
    }
  };

  return (
    <section
      data-workstream-close-suggestion={suggestion.workstreamId}
      data-workstream-close-state={hasBlockers ? "blocked" : "ready"}
      aria-label={gt`Close workstream`}
      className="flex min-w-0 flex-col rounded-xl border border-border/60 bg-card p-1"
    >
      <div className="flex min-h-9 min-w-0 items-center gap-2 px-2.5 pb-1">
        {workstream ? (
          <WorkstreamAvatar workstream={workstream} size={18} className="size-4.5 shrink-0" />
        ) : (
          <CheckCircle2Icon aria-hidden className="size-4 shrink-0 text-icon-muted" />
        )}
        <h3 className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
          <T>
            Close workstream{" "}
            <Link
              to="/workstreams/$workstreamId"
              params={{ workstreamId: suggestion.workstreamId }}
              className="underline-offset-2 hover:underline"
            >
              <Var>{title}</Var>
            </Link>
            ?
          </T>
        </h3>
      </div>
      <div className="flex min-w-0 flex-col gap-2 rounded-lg border border-border bg-background px-3 py-2.5">
        {suggestion.summary ? (
          <RichText text={suggestion.summary} className="min-w-0 text-sm text-foreground" />
        ) : null}
        {hasBlockers ? (
          <p className="min-w-0 text-xs text-muted-foreground">
            {incompleteTaskCount > 0 && workingThreads.length > 0
              ? gt`Cannot close yet: ${plural(
                  { tasks: incompleteTaskCount },
                  {
                    one: part`${{ tasks: incompleteTaskCount }} incomplete task`,
                    other: part`${{ tasks: incompleteTaskCount }} incomplete tasks`,
                  },
                )} and ${plural(
                  { threads: workingThreads.length },
                  {
                    one: part`${{ threads: workingThreads.length }} working thread`,
                    other: part`${{ threads: workingThreads.length }} working threads`,
                  },
                )} remaining.`
              : incompleteTaskCount > 0
                ? gt`Cannot close yet: ${plural(
                    { count: incompleteTaskCount },
                    {
                      one: part`${{ count: incompleteTaskCount }} incomplete task`,
                      other: part`${{ count: incompleteTaskCount }} incomplete tasks`,
                    },
                  )} remaining.`
                : gt`Waiting for ${plural(
                    { count: workingThreads.length },
                    {
                      one: part`${{ count: workingThreads.length }} working thread`,
                      other: part`${{ count: workingThreads.length }} working threads`,
                    },
                  )} to finish before closing.`}
          </p>
        ) : (
          <p className="min-w-0 text-xs text-muted-foreground">
            {openThreadCount > 0
              ? gt`Marks the workstream completed and settles ${plural(
                  { count: openThreadCount },
                  {
                    one: part`${{ count: openThreadCount }} open thread`,
                    other: part`${{ count: openThreadCount }} open threads`,
                  },
                )}.`
              : gt`Marks the workstream completed and settles its threads.`}
          </p>
        )}
        {error ? (
          <p role="alert" className="min-w-0 text-xs text-destructive">
            {error}
          </p>
        ) : null}
        <div className="flex items-center justify-end gap-2 pt-0.5">
          <Button
            type="button"
            size="sm"
            variant="default"
            disabled={!canClose}
            aria-busy={closing}
            onClick={() => void handleClose()}
          >
            {closing ? <Spinner size="xs" /> : <CheckIcon className="size-3.5" aria-hidden />}
            <T>Close workstream</T>
          </Button>
        </div>
      </div>
    </section>
  );
}
