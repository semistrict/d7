import { Link } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import { BotIcon, CalendarClockIcon, CheckIcon, PlayIcon, XIcon } from "lucide-react";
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
  applyTaskSuggested,
  applyTaskSuggestionRemoved,
  applyTaskUpdated,
  applyWorkstreamItemDeleted,
  applyWorkstreamItemUpserted,
  usePendingTaskSuggestions,
} from "./multiplayerLiveStore";
import {
  type CardRectSnapshot,
  type PointerPoint,
  computeSuggestedTaskRemainingMs,
  isLayoutShiftMouseLeave,
  isSuggestedTaskServerPaused,
} from "./suggestedTaskCountdown.logic";
import { useBeginWorkstreamTask } from "./taskExecution";
import { TaskProjectPill, TaskTagPill } from "./TaskMetadataBadges";
import { TaskPriorityBadge } from "./TaskPriorityBadge";
import { TaskProvenanceDetails } from "./TaskProvenanceDetails";
import { WorkstreamAvatar } from "./WorkstreamAvatar";
import { WorkstreamMarkdown } from "./WorkstreamMarkdown";

const AUTO_FILE_WINDOW_MS = 6_000;
const COUNTDOWN_TICK_MS = 100;
const HOLD_RETRY_DELAY_MS = 400;
const AUTO_FILE_CONFLICT_BACKOFF_MS = 1_000;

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

function readRectSnapshot(element: HTMLElement | null): CardRectSnapshot | null {
  if (!element) return null;
  const rect = element.getBoundingClientRect();
  return { top: rect.top, right: rect.right, bottom: rect.bottom, left: rect.left };
}

function hasSelectionInsideElement(element: HTMLElement | null): boolean {
  if (!element || typeof window === "undefined") return false;
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return false;
  const anchorIn = selection.anchorNode !== null && element.contains(selection.anchorNode);
  const focusIn = selection.focusNode !== null && element.contains(selection.focusNode);
  return anchorIn || focusIn;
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
  const [layoutShiftHeld, setLayoutShiftHeld] = useState(false);
  const [customScheduleInput, setCustomScheduleInput] = useState(() =>
    formatDatetimeLocalValue(Date.now() + 2 * 60 * 60 * 1000),
  );
  const [busyAction, setBusyAction] = useState<"file" | "schedule" | "dismiss" | null>(null);
  const [remainingMs, setRemainingMs] = useState<number>(() =>
    computeSuggestedTaskRemainingMs(task.item.autoFileAt, Date.now(), AUTO_FILE_WINDOW_MS),
  );

  const cardRef = useRef<HTMLDivElement | null>(null);
  const lastPointerRef = useRef<PointerPoint | null>(null);
  const lastRectRef = useRef<CardRectSnapshot | null>(null);
  const deadlineRef = useRef<number | null>(null);
  const autoFileRetryAtRef = useRef<number>(0);
  const confirmedHoldRef = useRef<boolean>(false);
  const desiredHoldRef = useRef<boolean | null>(null);
  const holdSyncInFlightRef = useRef<boolean>(false);
  const holdRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const unmountedRef = useRef<boolean>(false);
  const autoFileFiredRef = useRef<boolean>(false);

  const serverPaused = isSuggestedTaskServerPaused(task.item.autoFileAt);
  const isLocallyHeld =
    hovered || focused || scheduleOpen || layoutShiftHeld || busyAction !== null || isBeginning;
  const isPaused = isLocallyHeld || serverPaused;

  const readHoldSyncState = useEffectEvent(() => ({
    isLocallyHeld,
    autoFileAt: task.item.autoFileAt,
  }));

  const flushServerHold = useEffectEvent(async () => {
    if (holdSyncInFlightRef.current) return;
    holdSyncInFlightRef.current = true;
    while (desiredHoldRef.current !== null) {
      const targetPaused = desiredHoldRef.current;
      desiredHoldRef.current = null;
      const liveState = readHoldSyncState();
      if (targetPaused && confirmedHoldRef.current && liveState.autoFileAt === null) {
        continue;
      }
      if (!targetPaused && !confirmedHoldRef.current) {
        continue;
      }
      const result = await holdPendingTaskSuggestion(
        task.workstreamId,
        task.item.id,
        targetPaused ? { paused: true } : { paused: false, resumeAfterMs: AUTO_FILE_WINDOW_MS },
      );
      if (result.ok) {
        confirmedHoldRef.current = targetPaused;
        applyTaskSuggested(result.data.task);
        continue;
      }
      if (result.status === 404 || result.status === 409) {
        confirmedHoldRef.current = false;
        desiredHoldRef.current = null;
        break;
      }
      if (targetPaused) {
        confirmedHoldRef.current = false;
        if (!unmountedRef.current) {
          await new Promise<void>((resolve) => {
            holdRetryTimerRef.current = setTimeout(() => {
              holdRetryTimerRef.current = null;
              resolve();
            }, HOLD_RETRY_DELAY_MS);
          });
          if (
            !unmountedRef.current &&
            !autoFileFiredRef.current &&
            desiredHoldRef.current === null &&
            readHoldSyncState().isLocallyHeld
          ) {
            desiredHoldRef.current = true;
          }
        }
      }
    }
    holdSyncInFlightRef.current = false;
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- serializes pause/resume hold requests to the server and retries transient hold failures
  useEffect(() => {
    if (autoFileFiredRef.current) return;
    if (isLocallyHeld) {
      if (!confirmedHoldRef.current || task.item.autoFileAt !== null) {
        desiredHoldRef.current = true;
        void flushServerHold();
      }
      return;
    }
    if (
      confirmedHoldRef.current ||
      holdSyncInFlightRef.current ||
      desiredHoldRef.current === true
    ) {
      desiredHoldRef.current = false;
      void flushServerHold();
    }
  }, [isLocallyHeld, task.item.autoFileAt]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases an active server hold when the card unmounts without being filed or dismissed
  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      if (holdRetryTimerRef.current !== null) {
        clearTimeout(holdRetryTimerRef.current);
        holdRetryTimerRef.current = null;
      }
      if (
        (confirmedHoldRef.current || desiredHoldRef.current === true) &&
        !autoFileFiredRef.current
      ) {
        confirmedHoldRef.current = false;
        desiredHoldRef.current = null;
        void holdPendingTaskSuggestion(task.workstreamId, task.item.id, {
          paused: false,
          resumeAfterMs: AUTO_FILE_WINDOW_MS,
        });
      }
    };
  }, [task.workstreamId, task.item.id]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases a layout-shift hold once the user interacts outside the card
  useEffect(() => {
    if (!layoutShiftHeld) return;
    const releaseIfOutside = (target: EventTarget | null) => {
      if (target instanceof Node && cardRef.current?.contains(target)) return;
      setLayoutShiftHeld(false);
    };
    const handlePointerDown = (event: PointerEvent) => {
      releaseIfOutside(event.target);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        event.key === "Shift" ||
        event.key === "Control" ||
        event.key === "Alt" ||
        event.key === "Meta"
      ) {
        return;
      }
      releaseIfOutside(event.target);
    };
    window.addEventListener("pointerdown", handlePointerDown, true);
    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      window.removeEventListener("pointerdown", handlePointerDown, true);
      window.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [layoutShiftHeld]);

  const triggerAutoFile = useEffectEvent(async () => {
    if (autoFileFiredRef.current || isPaused || busyAction !== null || isBeginning) return;
    autoFileFiredRef.current = true;
    setBusyAction("file");
    const result = await filePendingTaskSuggestion(task.workstreamId, task.item.id, {
      autoFile: true,
    });
    setBusyAction(null);
    if (!result.ok) {
      autoFileFiredRef.current = false;
      if (result.status === 409) {
        // Another pane paused/reset the countdown or the server deadline has not elapsed yet.
        autoFileRetryAtRef.current = Date.now() + AUTO_FILE_CONFLICT_BACKOFF_MS;
        return;
      }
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

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drives the 6-second auto-file countdown timer while the card is not paused locally or on the server
  useEffect(() => {
    if (isPaused) {
      deadlineRef.current = Date.now() + AUTO_FILE_WINDOW_MS;
      return;
    }
    const now = Date.now();
    const computedRemaining = computeSuggestedTaskRemainingMs(
      task.item.autoFileAt,
      now,
      AUTO_FILE_WINDOW_MS,
    );
    const backoffRemaining = Math.max(0, autoFileRetryAtRef.current - now);
    const initialRemaining = Math.max(computedRemaining, backoffRemaining);
    deadlineRef.current = now + initialRemaining;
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

  const handleMouseEnterOrMove = (event: React.MouseEvent<HTMLDivElement>) => {
    lastPointerRef.current = { x: event.clientX, y: event.clientY };
    lastRectRef.current = readRectSnapshot(cardRef.current);
    if (!hovered) {
      setHovered(true);
    }
    if (layoutShiftHeld) {
      setLayoutShiftHeld(false);
    }
    deadlineRef.current = Date.now() + AUTO_FILE_WINDOW_MS;
    setRemainingMs(AUTO_FILE_WINDOW_MS);
  };

  const handleMouseLeave = (event: React.MouseEvent<HTMLDivElement>) => {
    const currentRect = readRectSnapshot(cardRef.current);
    const shiftedOutFromUnderPointer =
      isLayoutShiftMouseLeave({
        eventPoint: { x: event.clientX, y: event.clientY },
        lastPointer: lastPointerRef.current,
        lastRect: lastRectRef.current,
        currentRect,
      }) || hasSelectionInsideElement(cardRef.current);
    setHovered(false);
    if (shiftedOutFromUnderPointer) {
      setLayoutShiftHeld(true);
      return;
    }
    deadlineRef.current = Date.now() + AUTO_FILE_WINDOW_MS;
    setRemainingMs(AUTO_FILE_WINDOW_MS);
  };

  const handleFocusCapture = () => {
    if (!focused) {
      setFocused(true);
    }
    deadlineRef.current = Date.now() + AUTO_FILE_WINDOW_MS;
    setRemainingMs(AUTO_FILE_WINDOW_MS);
  };

  const handleBlurCapture = (event: React.FocusEvent<HTMLDivElement>) => {
    const nextTarget = event.relatedTarget as Node | null;
    if (nextTarget && event.currentTarget.contains(nextTarget)) {
      return;
    }
    setFocused(false);
  };

  const handleScheduleOpenChange = (nextOpen: boolean) => {
    setScheduleOpen(nextOpen);
    if (nextOpen) {
      deadlineRef.current = Date.now() + AUTO_FILE_WINDOW_MS;
      setRemainingMs(AUTO_FILE_WINDOW_MS);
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
    const started = await onBegin(task);
    if (!started) {
      autoFileFiredRef.current = false;
    }
  };

  const effectiveRemainingMs = isPaused ? AUTO_FILE_WINDOW_MS : remainingMs;
  const secondsLeft = Math.max(0, Math.ceil(effectiveRemainingMs / 1000));
  const progressPercent = isPaused
    ? 100
    : Math.max(0, Math.min(100, (effectiveRemainingMs / AUTO_FILE_WINDOW_MS) * 100));

  return (
    <div
      ref={cardRef}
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
              {task.item.priority ? <TaskPriorityBadge priority={task.item.priority} /> : null}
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
            <div className="text-xs font-medium text-foreground">
              <WorkstreamMarkdown text={task.item.title} inline />
            </div>
            {task.item.body ? (
              <div className="line-clamp-2 text-2xs text-muted-foreground">
                <WorkstreamMarkdown text={task.item.body} inline />
              </div>
            ) : null}
            {(task.item.projectRepos && task.item.projectRepos.length > 0) ||
            (task.item.tags && task.item.tags.length > 0) ? (
              <div className="flex flex-wrap items-center gap-1 pt-0.5">
                {task.item.projectRepos?.map((repo) => (
                  <TaskProjectPill key={repo} repo={repo} />
                ))}
                {task.item.tags?.map((tag) => (
                  <TaskTagPill key={tag} tag={tag} />
                ))}
              </div>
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

function SuggestedTaskBannerConnected() {
  const allSuggestions = usePendingTaskSuggestions();
  const { beginTask, beginningTaskKey, isBeginningAny } = useBeginWorkstreamTask();

  if (allSuggestions.length === 0) {
    return null;
  }

  return (
    <div data-suggested-task-banner="true" className="flex flex-col-reverse gap-2">
      {allSuggestions.map((task) => {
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

export function SuggestedTaskBanner() {
  const context = useDockyardContext();
  if (!context) return null;
  return <SuggestedTaskBannerConnected />;
}
