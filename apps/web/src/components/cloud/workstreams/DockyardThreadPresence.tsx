import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import { AlertTriangleIcon, LayersIcon, PlusIcon } from "lucide-react";
import { use, useEffect, useId, useState } from "react";
import { hasDockyardOrgPermission, isDockyardCloudMode } from "~/lib/dockyardApi";
import { linkThreadToWorkstream, type WorkstreamSummary } from "~/lib/workstreamsApi";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { useDockyardContext } from "../DockyardOrgSwitcher";
import { BackgroundThreadContext, HiddenThreadContext } from "../../chat/backgroundThread";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../../ui/popover";
import { SharedTooltipTrigger } from "../../ui/shared-tooltip";
import { Spinner } from "../../ui/spinner";
import { toastManager } from "../../ui/toast";
import { WorkstreamPeerAvatarStack } from "./WorkstreamPeerAvatarStack";
import {
  applyWorkstreamTracksUpdated,
  isDockyardPrimaryEnvironment,
  popActivePresence,
  pushActivePresence,
  useBranchCollisions,
  useThreadRole,
  useThreadTypists,
  useThreadViewers,
  useWorkstreamForThread,
  useWorkstreamsList,
} from "./workstreamsLiveStore";

function DockyardThreadHeaderWorkstreamExtrasInner({
  environmentId,
  threadId,
  projectId,
  branch,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly projectId: string | null;
  readonly branch: string | null;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const presenceSourceId = useId();
  const background = use(BackgroundThreadContext);
  const hidden = use(HiddenThreadContext);
  const workstream = useWorkstreamForThread(threadId);
  const workstreams = useWorkstreamsList();
  const viewers = useThreadViewers(threadId);
  const collisions = useBranchCollisions(projectId, branch, threadId);

  const [pickerOpen, setPickerOpen] = useState(false);
  const [linkingWorkstreamId, setLinkingWorkstreamId] = useState<string | null>(null);

  const workstreamId = workstream?.id ?? null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reports active thread and workstream presence on a reference-counted stack while this thread view is visible
  useEffect(() => {
    if (hidden) {
      popActivePresence(presenceSourceId);
      return;
    }
    pushActivePresence(presenceSourceId, {
      workstreamId,
      threadId,
      priority: background ? 0 : 1,
    });
    return () => {
      popActivePresence(presenceSourceId);
    };
  }, [background, hidden, presenceSourceId, threadId, workstreamId]);

  const dockyardContext = useDockyardContext();
  const threadRole = useThreadRole(threadId);
  const canWriteThreads = dockyardContext
    ? hasDockyardOrgPermission(dockyardContext.activeOrg, "threads:write")
    : false;
  const linkableWorkstreams = workstreams.filter((entry) => entry.status !== "archived");
  const canLinkWorkstream =
    canWriteThreads &&
    threadRole !== "view" &&
    threadRole !== "none" &&
    !workstream &&
    linkableWorkstreams.length > 0;
  const firstCollision = collisions[0] ?? null;

  const handleLinkWorkstream = async (target: WorkstreamSummary) => {
    if (linkingWorkstreamId !== null) return;
    setLinkingWorkstreamId(target.id);
    const result = await linkThreadToWorkstream(target.id, threadId);
    setLinkingWorkstreamId(null);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not add thread to workstream`,
        description: result.error,
      });
      return;
    }
    applyWorkstreamTracksUpdated(
      result.data.workstreamId,
      result.data.tracks,
      result.data.workstream,
    );
    setPickerOpen(false);
    toastManager.add({
      type: "success",
      title: gt`Added thread to ${{ title: target.title }}`,
    });
  };

  if (!workstream && !canLinkWorkstream && !firstCollision && viewers.length === 0) {
    return null;
  }

  return (
    <div data-dockyard-thread-presence="true" className="flex shrink-0 items-center gap-1.5">
      {workstream ? (
        <SharedTooltipTrigger
          label={
            <T>
              Open workstream <Var>{workstream.title}</Var>
            </T>
          }
          render={
            <Badge
              variant="outline"
              size="sm"
              render={
                <button
                  type="button"
                  aria-label={gt`Open workstream ${{ title: workstream.title }}`}
                  onClick={() =>
                    void navigate({
                      to: "/workstreams/$workstreamId",
                      params: { workstreamId: workstream.id },
                    })
                  }
                />
              }
            />
          }
        >
          <LayersIcon />
          <span className="max-w-36 truncate">{workstream.title}</span>
        </SharedTooltipTrigger>
      ) : canLinkWorkstream ? (
        <Popover open={pickerOpen} onOpenChange={setPickerOpen}>
          <PopoverTrigger
            render={
              <Button
                size="xs"
                variant="outline"
                aria-label={gt`Add to workstream`}
                disabled={linkingWorkstreamId !== null}
              />
            }
          >
            <PlusIcon />
            <T>Add to workstream</T>
          </PopoverTrigger>
          <PopoverPopup width="sm" padding="compact" align="end">
            <div className="space-y-1">
              <div className="px-1.5 py-0.5 text-2xs font-semibold uppercase tracking-wide text-muted-foreground">
                <T>Add to workstream</T>
              </div>
              <ul className="max-h-60 space-y-0.5 overflow-y-auto">
                {linkableWorkstreams.map((entry) => {
                  const isLinking = linkingWorkstreamId === entry.id;
                  return (
                    <li key={entry.id}>
                      <button
                        type="button"
                        disabled={linkingWorkstreamId !== null}
                        onClick={() => void handleLinkWorkstream(entry)}
                        className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60"
                      >
                        <span className="flex min-w-0 items-center gap-1.5">
                          <LayersIcon className="size-3.5 shrink-0 text-muted-foreground" />
                          <span className="truncate font-medium">{entry.title}</span>
                        </span>
                        {isLinking ? (
                          <Spinner size="xs" />
                        ) : (
                          <span className="shrink-0 text-2xs tabular-nums text-muted-foreground">
                            <T>
                              <Var>{entry.activeTrackCount}</Var> active
                            </T>
                          </span>
                        )}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          </PopoverPopup>
        </Popover>
      ) : null}

      {firstCollision ? (
        <SharedTooltipTrigger
          label={
            <T>
              Another active track is using this branch: <Var>{firstCollision.title}</Var>
            </T>
          }
          render={
            <Badge
              variant="warning"
              size="sm"
              render={
                <button
                  type="button"
                  aria-label={gt`Branch collision with ${{ title: firstCollision.title }}`}
                  onClick={() =>
                    void navigate({
                      to: "/$environmentId/$threadId",
                      params: {
                        environmentId,
                        threadId: firstCollision.threadId as ThreadId,
                      },
                    })
                  }
                />
              }
            />
          }
        >
          <AlertTriangleIcon />
          <span className="max-w-44 truncate">
            <T>
              Branch collision · <Var>{firstCollision.title}</Var>
            </T>
          </span>
        </SharedTooltipTrigger>
      ) : null}

      <WorkstreamPeerAvatarStack peers={viewers} size="xs" maxVisible={4} />
    </div>
  );
}

export function DockyardThreadHeaderWorkstreamExtras(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly projectId: string | null;
  readonly branch: string | null;
}) {
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  if (!isDockyardPrimaryEnvironment(props.environmentId, primaryEnvironmentId)) return null;
  return <DockyardThreadHeaderWorkstreamExtrasInner key={props.threadId} {...props} />;
}

function DockyardThreadTypingStripInner({ threadId }: { readonly threadId: ThreadId }) {
  const typists = useThreadTypists(threadId);
  if (typists.length === 0) return null;

  const first = typists[0]!;
  const second = typists[1];
  const othersCount = typists.length - 1;

  return (
    <div
      data-dockyard-typing-strip="true"
      aria-live="polite"
      className="pointer-events-none absolute -top-5 right-3 left-3 flex items-center truncate text-xs text-muted-foreground"
    >
      {typists.length === 1 ? (
        <T>
          <Var>{first.displayName}</Var> is typing…
        </T>
      ) : typists.length === 2 && second ? (
        <T>
          <Var>{first.displayName}</Var> and <Var>{second.displayName}</Var> are typing…
        </T>
      ) : (
        <T>
          <Var>{first.displayName}</Var> and <Var>{othersCount}</Var> others are typing…
        </T>
      )}
    </div>
  );
}

export function DockyardThreadTypingStrip({ threadId }: { readonly threadId: ThreadId }) {
  if (!isDockyardCloudMode()) return null;
  return <DockyardThreadTypingStripInner threadId={threadId} />;
}
