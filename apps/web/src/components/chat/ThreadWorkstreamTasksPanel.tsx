import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { Link } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import { ChevronDownIcon, ChevronUpIcon, CircleDashedIcon, ClockIcon } from "lucide-react";
import { memo, useState } from "react";

import { textDirection } from "~/textDirection";
import { cn } from "../../lib/utils";
import { useDockyardContext } from "../cloud/DockyardOrgSwitcher";
import { useActiveClaimedTasksForThread } from "../cloud/multiplayer/multiplayerLiveStore";
import { WorkstreamAvatar } from "../cloud/multiplayer/WorkstreamAvatar";
import { WorkstreamMarkdown } from "../cloud/multiplayer/WorkstreamMarkdown";
import { Tooltip, TooltipPopup, TooltipProvider, TooltipTrigger } from "../ui/tooltip";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { THREAD_DETAILS_PANEL_ICON_CLASS } from "./threadDetailsPanelStyles";

const TASKS_PAGE_COUNT = 4;

interface ThreadWorkstreamTasksPanelProps {
  readonly threadId: ThreadId;
}

function taskStatusDotClass(status: string | null | undefined): string {
  if (status === "in_progress") return "bg-sky-500";
  if (status === "review") return "bg-amber-500";
  return "bg-muted-foreground/60";
}

function taskStatusLabel(status: string | null | undefined, gt: ReturnType<typeof useGT>): string {
  if (status === "in_progress") return gt({ context: "workstream task status" })`In progress`;
  if (status === "review") return gt({ context: "workstream task status" })`In review`;
  return gt({ context: "workstream task status" })`To do`;
}

function ThreadWorkstreamTasksList({ threadId }: ThreadWorkstreamTasksPanelProps) {
  const gt = useGT();
  const tasks = useActiveClaimedTasksForThread(threadId);
  const [visibleCount, setVisibleCount] = useState(TASKS_PAGE_COUNT);

  if (tasks.length === 0) return null;

  const hiddenCount = Math.max(0, tasks.length - visibleCount);

  return (
    <TooltipProvider>
      <ThreadDetailsSection
        headingId="thread-details-workstream-tasks-heading"
        title={gt`Workstream tasks`}
        data-thread-workstream-tasks-panel
      >
        <ul className="m-0 max-h-[15.5rem] list-none overflow-y-auto p-0">
          {tasks.slice(0, visibleCount).map((task) => {
            const status = task.item.status;
            const statusLabel = taskStatusLabel(status, gt);
            const StatusIcon =
              status === "in_progress" || status === "review" ? ClockIcon : CircleDashedIcon;

            return (
              <li
                key={`${task.workstreamId}:${task.item.id}`}
                data-thread-workstream-task-row={task.item.id}
                className="relative flex min-w-0 items-center rounded-lg"
              >
                <Tooltip>
                  <TooltipTrigger
                    delay={200}
                    render={
                      <ThreadDetailsControl
                        size="sm"
                        variant="ghost"
                        part="row"
                        multiline
                        render={
                          <Link
                            to="/workstreams/$workstreamId"
                            params={{ workstreamId: task.workstreamId }}
                            search={{ item: task.item.id }}
                            draggable={false}
                            className="w-full min-w-0 no-underline"
                          />
                        }
                      />
                    }
                  >
                    <span className="relative inline-flex size-4 shrink-0 items-center justify-center">
                      <StatusIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
                      <span
                        className={cn(
                          "absolute -right-0.5 -top-0.5 size-1.5 rounded-full",
                          taskStatusDotClass(status),
                        )}
                        aria-hidden
                      />
                    </span>
                    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <span
                        className="block min-w-0 truncate text-sm font-medium leading-4 text-foreground/85"
                        dir={textDirection(task.item.title)}
                      >
                        <WorkstreamMarkdown
                          text={task.item.title}
                          inline
                          inert
                          className="inline [&>p]:inline"
                        />
                      </span>
                      <span className="sr-only">, </span>
                      <span className="flex min-w-0 items-center gap-1 text-2xs font-normal leading-4 text-muted-foreground">
                        <WorkstreamAvatar
                          workstreamId={task.workstreamId}
                          size={12}
                          className="size-3 shrink-0"
                        />
                        <span className="min-w-0 truncate">{task.workstreamTitle}</span>
                        <span className="shrink-0">· {statusLabel}</span>
                      </span>
                    </span>
                  </TooltipTrigger>
                  <TooltipPopup side="left">
                    <span className="block font-medium" dir={textDirection(task.item.title)}>
                      <WorkstreamMarkdown text={task.item.title} inline inert />
                    </span>
                    <span className="block text-muted-foreground">
                      {task.workstreamTitle} · {statusLabel}
                    </span>
                    <span className="block text-muted-foreground">
                      <T>Open in workstream</T>
                    </span>
                  </TooltipPopup>
                </Tooltip>
              </li>
            );
          })}
        </ul>
        {tasks.length > TASKS_PAGE_COUNT ? (
          <ThreadDetailsControl
            variant="ghost"
            size="sm"
            onClick={() =>
              setVisibleCount(hiddenCount > 0 ? visibleCount + TASKS_PAGE_COUNT : TASKS_PAGE_COUNT)
            }
            part="row"
            tone="muted"
            className="w-full active:scale-100"
          >
            {hiddenCount > 0 ? (
              <ChevronDownIcon aria-hidden className="size-4 shrink-0" />
            ) : (
              <ChevronUpIcon aria-hidden className="size-4 shrink-0" />
            )}
            {hiddenCount > 0 ? (
              <T>
                Show <Var>{Math.min(hiddenCount, TASKS_PAGE_COUNT)}</Var> more
              </T>
            ) : (
              <T>Show less</T>
            )}
          </ThreadDetailsControl>
        ) : null}
      </ThreadDetailsSection>
    </TooltipProvider>
  );
}

/**
 * Displays Dockyard 7 workstream tasks associated with the current thread as read-only links.
 * Task lifecycle changes (complete/release) are handled by the agent.
 */
export const ThreadWorkstreamTasksPanel = memo(function ThreadWorkstreamTasksPanel(
  props: ThreadWorkstreamTasksPanelProps,
) {
  const context = useDockyardContext();
  if (!context) return null;
  return <ThreadWorkstreamTasksList threadId={props.threadId} />;
});
