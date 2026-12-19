import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import { AlertTriangleIcon, LayersIcon } from "lucide-react";
import { useEffect } from "react";
import { isDockyardCloudMode } from "~/lib/dockyardApi";
import { Badge } from "../../ui/badge";
import { SharedTooltipTrigger } from "../../ui/shared-tooltip";
import { WorkstreamPeerAvatarStack } from "./WorkstreamPeerAvatarStack";
import {
  setActivePresence,
  useBranchCollisions,
  useThreadTypists,
  useThreadViewers,
  useWorkstreamForThread,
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
  const workstream = useWorkstreamForThread(threadId);
  const viewers = useThreadViewers(threadId);
  const collisions = useBranchCollisions(projectId, branch, threadId);

  const workstreamId = workstream?.id ?? null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reports active thread and workstream presence to the multiplayer WebSocket while viewing this thread
  useEffect(() => {
    setActivePresence({ workstreamId, threadId });
    return () => {
      setActivePresence({ workstreamId: null, threadId: null });
    };
  }, [workstreamId, threadId]);

  const firstCollision = collisions[0] ?? null;

  if (!workstream && !firstCollision && viewers.length === 0) {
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
  if (!isDockyardCloudMode()) return null;
  return <DockyardThreadHeaderWorkstreamExtrasInner {...props} />;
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
