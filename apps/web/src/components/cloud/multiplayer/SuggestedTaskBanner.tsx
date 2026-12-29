import { Link } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  BotIcon,
  CalendarClockIcon,
  CheckIcon,
  MinusIcon,
  OctagonAlertIcon,
  PlayIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { useDockyardContext } from "../DockyardOrgSwitcher";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { Popover, PopoverPopup, PopoverTrigger } from "../../ui/popover";
import { Spinner } from "../../ui/spinner";
import { toastManager } from "../../ui/toast";
import {
  deleteWorkstreamItem,
  filePendingTaskSuggestion,
  holdPendingTaskSuggestion,
  type OrgPickupableTask,
} from "./multiplayerApi";
import {
  applyTaskSuggestionRemoved,
  applyTaskUpdated,
  applyWorkstreamItemDeleted,
  applyWorkstreamItemUpserted,
  usePendingTaskSuggestions,
} from "./multiplayerLiveStore";
import { useBeginWorkstreamTask } from "./taskExecution";
import { TaskProvenanceDetails } from "./TaskProvenanceDetails";
import { WorkstreamAvatar } from "./WorkstreamAvatar";
import { WorkstreamMarkdown } from "./WorkstreamMarkdown";

const AUTO_FILE_WINDOW_MS = 6_000;
const COUNTDOWN_TICK_MS = 100;

function computeTomorrowNineAmMs(): number {
  const date = new Date();
  date.setDate(date.getDate() + 1);
  date.setHours(9, 0, 0, 0);
  return date.getTime();
}

function formatDatetimeLocalValue(timestampMs: number): string {
  const date = new Date(timestampMs);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function SuggestedTaskCard({
  task,
  isBeginning,
  isBeginningAny,
  onBegin,
}: {
  readonly task: OrgPickupableTask;
  readonly isBeginning: boolean;
  readonly isBeginningAny: boolean;
  readonly onBegin: (task: OrgPickupableTask) => Promise<boolean>;
}) {
  const gt = useGT();
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [scheduleOpen, setScheduleOpen] = useState(false);
  const [customScheduleInput, setCustomScheduleInput] = useState(() =>
    formatDatetimeLocalValue(Date.now() + 2 * 60 * 60 * 1000),
  );
  const [busyAction, setBusyAction] = useState<"file" | "schedule" | "dismiss" | null>(null);
  const [remainingMs, setRemainingMs] = useState<number>(() => {
    const autoFileAt = task.item.autoFileAt;
    if (typeof autoFileAt === "number" && Number.isFinite(autoFileAt)) {
      return Math.min(AUTO_FILE_WINDOW_MS, Math.max(0, autoFileAt - Date.now()));
    }
    return AUTO_FILE_WINDOW_MS;
  });

  const deadlineRef = useRef<number | null>(null);
  const serverHoldRef = useRef<boolean>(false);
  const autoFileFiredRef = useRef<boolean>(false);

  const isPaused = hovered || focused || scheduleOpen || busyAction !== null || isBeginning;

  const requestServerHold = (paused: boolean) => {
    if (paused) {
      if (serverHoldRef.current) return;
      serverHoldRef.current = true;
      void holdPendingTaskSuggestion(task.workstreamId, task.item.id, { paused: true });
      return;
    }
    if (!serverHoldRef.current) return;
    serverHoldRef.current = false;
    void holdPendingTaskSuggestion(task.workstreamId, task.item.id, {
      paused: false,
      resumeAfterMs: AUTO_FILE_WINDOW_MS,
    });
  };

  const pauseAndResetCountdown = () => {
    deadlineRef.current = Date.now() + AUTO_FILE_WINDOW_MS;
    setRemainingMs(AUTO_FILE_WINDOW_MS);
    requestServerHold(true);
  };

  const resumeFreshCountdown = () => {
    deadlineRef.current = Date.now() + AUTO_FILE_WINDOW_MS;
    setRemainingMs(AUTO_FILE_WINDOW_MS);
    requestServerHold(false);
  };

  const triggerAutoFile = useEffectEvent(async () => {
    if (autoFileFiredRef.current || busyAction !== null || isBeginning) return;
    autoFileFiredRef.current = true;
    setBusyAction("file");
    const result = await filePendingTaskSuggestion(task.workstreamId, task.item.id);
    setBusyAction(null);
    if (!result.ok) {
      autoFileFiredRef.current = false;
      toastManager.add({
        type: "error",
        title: gt`Could not file suggested task`,
        description: result.error,
      });
      return;
    }
    applyTaskUpdated(result.data.task);
    applyWorkstreamItemUpserted(task.workstreamId, result.data.item, result.data.workstream);
    toastManager.add({
      type: "success",
      title: gt`Filed "${{ title: result.data.item.title }}" to ${{ workstream: task.workstreamTitle }}`,
    });
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drives the 6-second auto-file countdown timer while the card is not hovered or focused
  useEffect(() => {
    if (isPaused) {
      return;
    }
    if (deadlineRef.current === null) {
      const autoFileAt = task.item.autoFileAt;
      const initialRemaining =
        typeof autoFileAt === "number" && Number.isFinite(autoFileAt)
          ? Math.min(AUTO_FILE_WINDOW_MS, Math.max(0, autoFileAt - Date.now()))
          : AUTO_FILE_WINDOW_MS;
      deadlineRef.current = Date.now() + initialRemaining;
    }
    const timer = setInterval(() => {
      const deadline = deadlineRef.current ?? Date.now();
      const nextRemaining = Math.max(0, deadline - Date.now());
      setRemainingMs(nextRemaining);
      if (nextRemaining <= 0) {
        clearInterval(timer);
        void triggerAutoFile();
      }
    }, COUNTDOWN_TICK_MS);
    return () => {
      clearInterval(timer);
    };
  }, [isPaused, task.item.autoFileAt]);

  const handleMouseEnterOrMove = () => {
    if (!hovered) {
      setHovered(true);
    }
    pauseAndResetCountdown();
  };

  const handleMouseLeave = () => {
    setHovered(false);
    if (!focused && !scheduleOpen && busyAction === null && !isBeginning) {
      resumeFreshCountdown();
    }
  };

  const handleFocusCapture = () => {
    if (!focused) {
      setFocused(true);
    }
    pauseAndResetCountdown();
  };

  const handleBlurCapture = (event: React.FocusEvent<HTMLDivElement>) => {
    const nextTarget = event.relatedTarget as Node | null;
    if (nextTarget && event.currentTarget.contains(nextTarget)) {
      return;
    }
    setFocused(false);
    if (!hovered && !scheduleOpen && busyAction === null && !isBeginning) {
      resumeFreshCountdown();
    }
  };

  const handleScheduleOpenChange = (nextOpen: boolean) => {
    setScheduleOpen(nextOpen);
    if (nextOpen) {
      pauseAndResetCountdown();
    } else if (!hovered && !focused && busyAction === null && !isBeginning) {
      resumeFreshCountdown();
    }
  };

  const handleFileNow = async () => {
    if (busyAction !== null || isBeginningAny) return;
    autoFileFiredRef.current = true;
    setBusyAction("file");
    const result = await filePendingTaskSuggestion(task.workstreamId, task.item.id);
    setBusyAction(null);
    if (!result.ok) {
      autoFileFiredRef.current = false;
      toastManager.add({
        type: "error",
        title: gt`Could not file task`,
        description: result.error,
      });
      return;
    }
    applyTaskUpdated(result.data.task);
    applyWorkstreamItemUpserted(task.workstreamId, result.data.item, result.data.workstream);
    toastManager.add({
      type: "success",
      title: gt`Filed "${{ title: result.data.item.title }}"`,
    });
  };

  const handleScheduleAt = async (scheduledAtMs: number) => {
    if (busyAction !== null || isBeginningAny || !Number.isFinite(scheduledAtMs)) return;
    autoFileFiredRef.current = true;
    setBusyAction("schedule");
    const result = await filePendingTaskSuggestion(task.workstreamId, task.item.id, {
      schedule: {
        triggerKind: "at_time",
        scheduledAt: scheduledAtMs,
        gateMode: "warn_on_failing_checks",
      },
    });
    setBusyAction(null);
    if (!result.ok) {
      autoFileFiredRef.current = false;
      toastManager.add({
        type: "error",
        title: gt`Could not schedule task`,
        description: result.error,
      });
      return;
    }
    setScheduleOpen(false);
    applyTaskUpdated(result.data.task);
    applyWorkstreamItemUpserted(task.workstreamId, result.data.item, result.data.workstream);
    toastManager.add({
      type: "success",
      title: gt`Scheduled "${{ title: result.data.item.title }}"`,
    });
  };

  const handleDismiss = async () => {
    if (busyAction !== null || isBeginningAny) return;
    autoFileFiredRef.current = true;
    setBusyAction("dismiss");
    const result = await deleteWorkstreamItem(task.workstreamId, task.item.id);
    setBusyAction(null);
    if (!result.ok) {
      autoFileFiredRef.current = false;
      toastManager.add({
        type: "error",
        title: gt`Could not dismiss suggested task`,
        description: result.error,
      });
      return;
    }
    applyTaskSuggestionRemoved(task.workstreamId, task.item.id);
    applyWorkstreamItemDeleted(task.workstreamId, task.item.id, result.data.workstream);
  };

  const handleBeginNow = async () => {
    if (busyAction !== null || isBeginningAny) return;
    autoFileFiredRef.current = true;
    pauseAndResetCountdown();
    const started = await onBegin(task);
    if (!started) {
      autoFileFiredRef.current = false;
      if (!hovered && !focused && !scheduleOpen) {
        resumeFreshCountdown();
      }
    }
  };

  const secondsLeft = Math.max(0, Math.ceil(remainingMs / 1000));
  const progressPercent = isPaused
    ? 100
    : Math.max(0, Math.min(100, (remainingMs / AUTO_FILE_WINDOW_MS) * 100));

  return (
    <div
      data-suggested-task-card={task.item.id}
      data-countdown-paused={isPaused ? "true" : "false"}
      onMouseEnter={handleMouseEnterOrMove}
      onMouseMove={handleMouseEnterOrMove}
      onMouseLeave={handleMouseLeave}
      onFocusCapture={handleFocusCapture}
      onBlurCapture={handleBlurCapture}
      className="overflow-hidden rounded-lg border border-primary/35 bg-card shadow-xs"
    >
      <div className="flex flex-col gap-2 px-3 py-2.5">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <div className="flex flex-wrap items-center gap-1.5 text-2xs">
              <Badge variant="info" size="sm">
                <BotIcon />
                <T>Suggested task</T>
              </Badge>
              {task.item.priority ? (
                <Badge
                  variant={
                    task.item.priority === "urgent"
                      ? "error"
                      : task.item.priority === "high"
                        ? "warning"
                        : task.item.priority === "medium"
                          ? "info"
                          : "secondary"
                  }
                  size="sm"
                >
                  {task.item.priority === "urgent" ? (
                    <>
                      <OctagonAlertIcon />
                      <T>Urgent</T>
                    </>
                  ) : task.item.priority === "high" ? (
                    <>
                      <ArrowUpIcon />
                      <T>High</T>
                    </>
                  ) : task.item.priority === "medium" ? (
                    <>
                      <MinusIcon />
                      <T>Medium</T>
                    </>
                  ) : (
                    <>
                      <ArrowDownIcon />
                      <T>Low</T>
                    </>
                  )}
                </Badge>
              ) : null}
              <Link
                to="/workstreams/$workstreamId"
                params={{ workstreamId: task.workstreamId }}
                className="inline-flex max-w-44 items-center gap-1 truncate font-medium text-muted-foreground hover:text-foreground hover:underline"
              >
                <WorkstreamAvatar workstreamId={task.workstreamId} size={12} className="size-3" />
                <span className="truncate">{task.workstreamTitle}</span>
              </Link>
              <span
                data-suggested-task-countdown="true"
                className="text-2xs font-medium text-muted-foreground tabular-nums"
              >
                {isPaused ? (
                  <T>Paused</T>
                ) : (
                  <T>
                    Auto-filing in <Var>{secondsLeft}</Var>s…
                  </T>
                )}
              </span>
            </div>
            <p className="text-xs font-medium text-foreground">
              <WorkstreamMarkdown text={task.item.title} inline />
            </p>
            {task.item.body ? (
              <p className="line-clamp-2 text-2xs text-muted-foreground">
                <WorkstreamMarkdown text={task.item.body} inline />
              </p>
            ) : null}
            {task.item.provenance ? (
              <TaskProvenanceDetails provenance={task.item.provenance} compact />
            ) : null}
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-1">
            <Button
              type="button"
              size="xs"
              variant="default"
              data-suggested-task-begin="true"
              disabled={busyAction !== null || isBeginningAny}
              aria-busy={isBeginning}
              onClick={() => void handleBeginNow()}
            >
              {isBeginning ? <Spinner size="xs" /> : <PlayIcon />}
              <T>Begin now</T>
            </Button>
            <Button
              type="button"
              size="xs"
              variant="outline"
              data-suggested-task-file="true"
              disabled={busyAction !== null || isBeginningAny}
              aria-busy={busyAction === "file"}
              onClick={() => void handleFileNow()}
            >
              {busyAction === "file" ? <Spinner size="xs" /> : <CheckIcon />}
              <T>File now</T>
            </Button>
            <Popover open={scheduleOpen} onOpenChange={handleScheduleOpenChange}>
              <PopoverTrigger
                render={
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    data-suggested-task-schedule="true"
                    disabled={busyAction !== null || isBeginningAny}
                  >
                    <CalendarClockIcon />
                    <T>Schedule</T>
                  </Button>
                }
              />
              <PopoverPopup align="end" width="sm" padding="compact">
                <div className="flex flex-col gap-2 text-xs">
                  <span className="px-1 text-2xs font-semibold uppercase tracking-wide text-muted-foreground">
                    <T>Schedule task</T>
                  </span>
                  <div className="flex flex-col gap-1">
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      disabled={busyAction !== null}
                      onClick={() => void handleScheduleAt(Date.now() + 2 * 60 * 60 * 1000)}
                    >
                      <T>In 2 hours</T>
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      disabled={busyAction !== null}
                      onClick={() => void handleScheduleAt(computeTomorrowNineAmMs())}
                    >
                      <T>Tomorrow 9:00 AM</T>
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      disabled={busyAction !== null}
                      onClick={() => void handleScheduleAt(Date.now() + 24 * 60 * 60 * 1000)}
                    >
                      <T>+24h</T>
                    </Button>
                  </div>
                  <div className="flex flex-col gap-1.5 border-t border-border pt-2">
                    <Input
                      type="datetime-local"
                      size="compact"
                      aria-label={gt`Custom schedule date and time`}
                      value={customScheduleInput}
                      onChange={(event) => setCustomScheduleInput(event.target.value)}
                    />
                    <Button
                      type="button"
                      size="xs"
                      variant="default"
                      disabled={busyAction !== null || !customScheduleInput}
                      onClick={() => {
                        const parsed = Date.parse(customScheduleInput);
                        if (Number.isFinite(parsed)) {
                          void handleScheduleAt(parsed);
                        }
                      }}
                    >
                      <T>Set time</T>
                    </Button>
                  </div>
                </div>
              </PopoverPopup>
            </Popover>
            <Button
              type="button"
              size="icon-xs"
              variant="ghost-muted"
              data-suggested-task-dismiss="true"
              disabled={busyAction !== null || isBeginningAny}
              aria-label={gt`Dismiss suggested task`}
              onClick={() => void handleDismiss()}
            >
              <XIcon />
            </Button>
          </div>
        </div>
      </div>

      <div className="h-1 w-full bg-muted/60">
        <div
          data-suggested-task-progress="true"
          className="h-full bg-primary transition-[width] duration-100 ease-linear"
          style={{ width: `${progressPercent}%` }}
        />
      </div>
    </div>
  );
}

function SuggestedTaskBannerConnected({ threadId }: { readonly threadId: string | null }) {
  const threadSuggestions = usePendingTaskSuggestions(threadId);
  const allSuggestions = usePendingTaskSuggestions();
  const { beginTask, beginningTaskKey, isBeginningAny } = useBeginWorkstreamTask();

  const visibleSuggestions = threadSuggestions.length > 0 ? threadSuggestions : allSuggestions;
  if (visibleSuggestions.length === 0) {
    return null;
  }

  return (
    <div data-suggested-task-banner="true" className="flex flex-col gap-2">
      {visibleSuggestions.map((task) => {
        const key = `${task.workstreamId}:${task.item.id}`;
        return (
          <SuggestedTaskCard
            key={key}
            task={task}
            isBeginning={beginningTaskKey === key}
            isBeginningAny={isBeginningAny}
            onBegin={(targetTask) => beginTask(targetTask, { fileFirst: true })}
          />
        );
      })}
    </div>
  );
}

export function SuggestedTaskBanner({ threadId }: { readonly threadId: string | null }) {
  const context = useDockyardContext();
  if (!context) return null;
  return <SuggestedTaskBannerConnected threadId={threadId} />;
}
