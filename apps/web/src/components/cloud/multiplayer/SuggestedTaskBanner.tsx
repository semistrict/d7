import { formatWorkstreamMarkdownLink } from "@t3tools/client-runtime/dockyard-references";
import { WorkstreamLink } from "../../entityLinks/EntityLink";
import { T, useGT, Var } from "gt-react";
import { BotIcon, CalendarClockIcon, CheckIcon, PlayIcon, XIcon } from "lucide-react";
import { use, useEffect, useEffectEvent, useRef, useState } from "react";
import { observeResize } from "~/lib/observeResize";
import { BackgroundThreadContext, HiddenThreadContext } from "../../chat/backgroundThread";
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
  getPendingTaskSuggestionsSnapshot,
  usePendingTaskSuggestions,
} from "./multiplayerLiveStore";
import {
  type CardRectSnapshot,
  type PointerPoint,
  type SuggestedTaskHoldController,
  computeAutoFileConflictDelayMs,
  computeSuggestedTaskRemainingMs,
  createSuggestedTaskHoldController,
  didRectMove,
  findPopupPortalElement,
  isLayoutShiftMouseLeave,
  isPointInsideRect,
  isSuggestedTaskServerPaused,
  shouldApplyPendingTaskHoldUpdate,
  shouldReleaseLayoutShiftHoldOnKey,
} from "./suggestedTaskCountdown.logic";
import { useBeginWorkstreamTask } from "./taskExecution";
import { TaskProjectPill, TaskTagPill } from "./TaskMetadataBadges";
import { TaskPriorityBadge } from "./TaskPriorityBadge";
import { TaskProvenanceDetails } from "./TaskProvenanceDetails";
import { WorkstreamAvatar } from "./WorkstreamAvatar";
import { RichText } from "../../RichText";

const AUTO_FILE_WINDOW_MS = 6_000;
const COUNTDOWN_TICK_MS = 100;
const HOLD_RETRY_DELAY_MS = 400;
const AUTO_FILE_CONFLICT_BACKOFF_MS = 1_000;
const RECENT_LAYOUT_SHIFT_WINDOW_MS = 400;

let lastWindowPointer: PointerPoint | null = null;
let pointerTrackerSubscribers = 0;

function handleTrackedPointerMove(event: PointerEvent): void {
  lastWindowPointer = { x: event.clientX, y: event.clientY };
}

function subscribeWindowPointerTracker(): () => void {
  if (typeof window === "undefined") return () => {};
  pointerTrackerSubscribers += 1;
  if (pointerTrackerSubscribers === 1) {
    window.addEventListener("pointermove", handleTrackedPointerMove, {
      passive: true,
      capture: true,
    });
  }
  return () => {
    pointerTrackerSubscribers = Math.max(0, pointerTrackerSubscribers - 1);
    if (pointerTrackerSubscribers === 0) {
      window.removeEventListener("pointermove", handleTrackedPointerMove, {
        capture: true,
      });
    }
  };
}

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
  const [portalHovered, setPortalHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [scheduleOpen, setScheduleOpen] = useState(false);
  const [layoutShiftHeld, setLayoutShiftHeld] = useState(false);
  const [holdPending, setHoldPending] = useState(false);
  const [conflictPausedAt, setConflictPausedAt] = useState<number | null | undefined>(undefined);
  const [conflictRetryAt, setConflictRetryAt] = useState(0);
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
  const lastRectShiftAtRef = useRef<number>(0);
  const portalCleanupRef = useRef<(() => void) | null>(null);
  const deadlineRef = useRef<number | null>(null);
  const holdControllerRef = useRef<SuggestedTaskHoldController | null>(null);
  const finalizedRef = useRef<boolean>(false);
  const autoFileInFlightRef = useRef<boolean>(false);

  const serverPaused =
    isSuggestedTaskServerPaused(task.item.autoFileAt) ||
    (conflictPausedAt !== undefined && conflictPausedAt === task.item.autoFileAt);
  const isUserHeld =
    hovered || portalHovered || focused || scheduleOpen || layoutShiftHeld || isBeginning;
  const isPaused = isUserHeld || serverPaused || holdPending || busyAction !== null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- detects a card that mounted underneath an already-stationary cursor without waiting for a pointer move
  useEffect(() => {
    const element = cardRef.current;
    if (!element) return;
    const rect = readRectSnapshot(element);
    const alreadyHovered = element.matches(":hover") || isPointInsideRect(lastWindowPointer, rect);
    if (!alreadyHovered) return;
    if (lastWindowPointer) {
      lastPointerRef.current = lastWindowPointer;
    }
    lastRectRef.current = rect;
    setHovered(true);
    deadlineRef.current = Date.now() + AUTO_FILE_WINDOW_MS;
    setRemainingMs(AUTO_FILE_WINDOW_MS);
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cleans up any attached popup-portal hover listener on unmount
  useEffect(
    () => () => {
      portalCleanupRef.current?.();
      portalCleanupRef.current = null;
    },
    [],
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- observes composer/card geometry shifts while hovered so smooth or multi-frame shifts are recognized on mouseleave
  useEffect(() => {
    if (!hovered) return;
    const element = cardRef.current;
    if (!element) return;
    const initialRect = readRectSnapshot(element);
    if (initialRect && !lastRectRef.current) {
      lastRectRef.current = initialRect;
    }
    const stack = element.closest<HTMLElement>('[data-chat-composer-stack="true"]');
    const overlay = element.closest<HTMLElement>('[data-chat-composer-overlay="true"]');
    const observed: Element[] = [element];
    if (stack) observed.push(stack);
    if (overlay && overlay !== stack) observed.push(overlay);

    const recordShift = () => {
      const nextRect = readRectSnapshot(cardRef.current);
      if (!nextRect) return;
      if (didRectMove(lastRectRef.current, nextRect)) {
        lastRectShiftAtRef.current = Date.now();
      }
    };

    return observeResize(observed, recordShift);
  }, [hovered]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- owns the serialized server-hold lifecycle and releases any active or in-flight hold on unmount
  useEffect(() => {
    const controller = createSuggestedTaskHoldController<OrgPickupableTask>({
      retryDelayMs: HOLD_RETRY_DELAY_MS,
      isFinalized: () => finalizedRef.current,
      onPendingChange: setHoldPending,
      sendHold: async (paused) => {
        const result = await holdPendingTaskSuggestion(
          task.workstreamId,
          task.item.id,
          paused ? { paused: true } : { paused: false, resumeAfterMs: AUTO_FILE_WINDOW_MS },
        );
        return result.ok
          ? { ok: true, task: result.data.task }
          : { ok: false, status: result.status };
      },
      onHoldConfirmed: (updatedTask) => {
        if (shouldApplyPendingTaskHoldUpdate(getPendingTaskSuggestionsSnapshot(), updatedTask)) {
          applyTaskSuggested(updatedTask);
        }
      },
    });
    holdControllerRef.current = controller;
    return () => {
      holdControllerRef.current = null;
      controller.dispose();
    };
  }, [task.workstreamId, task.item.id]);

  const syncHoldState = useEffectEvent(() => {
    if (finalizedRef.current) return;
    holdControllerRef.current?.sync({
      isLocallyHeld: isUserHeld,
      serverAutoFileAt: task.item.autoFileAt,
    });
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- syncs local user-hold state into the serialized hold controller (independent of background auto-file attempts)
  useEffect(() => {
    if (finalizedRef.current || busyAction !== null) return;
    holdControllerRef.current?.sync({
      isLocallyHeld: isUserHeld,
      serverAutoFileAt: task.item.autoFileAt,
    });
  }, [isUserHeld, task.item.autoFileAt, busyAction]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears focused state when focus leaves a popup portal opened from inside the card
  useEffect(() => {
    if (!focused) return;
    const syncFocusAfterShift = () => {
      const active = document.activeElement;
      if (active && (cardRef.current?.contains(active) || findPopupPortalElement(active))) {
        return;
      }
      setFocused(false);
    };
    const handleFocusOut = () => {
      queueMicrotask(syncFocusAfterShift);
    };
    window.addEventListener("focusin", syncFocusAfterShift, true);
    window.addEventListener("focusout", handleFocusOut, true);
    return () => {
      window.removeEventListener("focusin", syncFocusAfterShift, true);
      window.removeEventListener("focusout", handleFocusOut, true);
    };
  }, [focused]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases a layout-shift hold once the user interacts outside the card
  useEffect(() => {
    if (!layoutShiftHeld) return;
    const releaseIfOutside = (target: EventTarget | null) => {
      if (target instanceof Node && cardRef.current?.contains(target)) return;
      if (findPopupPortalElement(target)) return;
      setLayoutShiftHeld(false);
    };
    const handlePointerDown = (event: PointerEvent) => {
      releaseIfOutside(event.target);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (!shouldReleaseLayoutShiftHoldOnKey(event)) return;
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
    if (
      finalizedRef.current ||
      autoFileInFlightRef.current ||
      isPaused ||
      busyAction !== null ||
      isBeginning
    ) {
      return;
    }
    autoFileInFlightRef.current = true;
    const attemptedAutoFileAt = task.item.autoFileAt;
    const result = await filePendingTaskSuggestion(task.workstreamId, task.item.id, {
      autoFile: true,
    });
    autoFileInFlightRef.current = false;
    if (!result.ok) {
      if (result.status === 409) {
        const delayMs = computeAutoFileConflictDelayMs({
          autoFileAt: result.autoFileAt,
          serverNow: result.serverNow,
          fallbackMs: AUTO_FILE_CONFLICT_BACKOFF_MS,
          maxDelayMs: AUTO_FILE_WINDOW_MS,
        });
        if (delayMs === null) {
          // Server reports auto-file is currently paused (e.g. held by another pane or our own hold).
          setConflictPausedAt(attemptedAutoFileAt);
          return;
        }
        setConflictRetryAt(Date.now() + delayMs);
        return;
      }
      toastManager.add({
        type: "error",
        title: gt`Could not file suggested task`,
        description: result.error,
        data: {
          about: formatWorkstreamMarkdownLink({
            workstreamId: task.workstreamId,
            itemId: task.item.id,
            title: task.item.title,
          }),
        },
      });
      return;
    }
    finalizedRef.current = true;
    applyTaskUpdated(result.data.task);
    applyWorkstreamItemUpserted(task.workstreamId, result.data.item, result.data.workstream);
    holdControllerRef.current?.markFinalized();
    toastManager.add({
      type: "success",
      title: gt`Filed ${{ title: formatWorkstreamMarkdownLink({ workstreamId: task.workstreamId, itemId: result.data.item.id, title: result.data.item.title }) }} to ${{ workstream: formatWorkstreamMarkdownLink({ workstreamId: task.workstreamId, title: task.workstreamTitle }) }}`,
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
    const backoffRemaining = Math.max(0, conflictRetryAt - now);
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
  }, [isPaused, task.item.autoFileAt, conflictRetryAt]);

  const attachPortalHoverHold = (portalElement: HTMLElement) => {
    portalCleanupRef.current?.();
    const handlePortalLeave = (portalEvent: MouseEvent) => {
      portalElement.removeEventListener("mouseleave", handlePortalLeave);
      portalCleanupRef.current = null;
      const nextTarget = portalEvent.relatedTarget;
      if (nextTarget instanceof Node && cardRef.current?.contains(nextTarget)) {
        setPortalHovered(false);
        return;
      }
      const nextPortal = findPopupPortalElement(nextTarget);
      if (nextPortal) {
        attachPortalHoverHold(nextPortal);
        return;
      }
      setPortalHovered(false);
      deadlineRef.current = Date.now() + AUTO_FILE_WINDOW_MS;
      setRemainingMs(AUTO_FILE_WINDOW_MS);
    };
    portalElement.addEventListener("mouseleave", handlePortalLeave);
    portalCleanupRef.current = () => {
      portalElement.removeEventListener("mouseleave", handlePortalLeave);
    };
  };

  const handleMouseEnterOrMove = (event: React.MouseEvent<HTMLDivElement>) => {
    const point = { x: event.clientX, y: event.clientY };
    lastWindowPointer = point;
    lastPointerRef.current = point;
    const rect = readRectSnapshot(cardRef.current);
    if (didRectMove(lastRectRef.current, rect)) {
      lastRectShiftAtRef.current = Date.now();
    }
    lastRectRef.current = rect;
    portalCleanupRef.current?.();
    portalCleanupRef.current = null;
    if (portalHovered) {
      setPortalHovered(false);
    }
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
    const portalTarget = findPopupPortalElement(event.relatedTarget);
    if (portalTarget) {
      setHovered(false);
      setPortalHovered(true);
      attachPortalHoverHold(portalTarget);
      return;
    }

    const currentRect = readRectSnapshot(cardRef.current);
    const shiftedOutFromUnderPointer =
      isLayoutShiftMouseLeave({
        eventPoint: { x: event.clientX, y: event.clientY },
        lastPointer: lastPointerRef.current,
        lastRect: lastRectRef.current,
        currentRect,
        recentLayoutShift: Date.now() - lastRectShiftAtRef.current <= RECENT_LAYOUT_SHIFT_WINDOW_MS,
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
    if (findPopupPortalElement(nextTarget)) {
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
    finalizedRef.current = true;
    setBusyAction("file");
    const result = await filePendingTaskSuggestion(task.workstreamId, task.item.id);
    if (!result.ok) {
      finalizedRef.current = false;
      setBusyAction(null);
      toastManager.add({
        type: "error",
        title: gt`Could not file task`,
        description: result.error,
        data: {
          about: formatWorkstreamMarkdownLink({
            workstreamId: task.workstreamId,
            itemId: task.item.id,
            title: task.item.title,
          }),
        },
      });
      return;
    }
    setBusyAction(null);
    applyTaskUpdated(result.data.task);
    applyWorkstreamItemUpserted(task.workstreamId, result.data.item, result.data.workstream);
    holdControllerRef.current?.markFinalized();
    toastManager.add({
      type: "success",
      title: gt`Filed ${{ title: formatWorkstreamMarkdownLink({ workstreamId: task.workstreamId, itemId: result.data.item.id, title: result.data.item.title }) }}`,
    });
  };

  const handleScheduleAt = async (scheduledAtMs: number) => {
    if (busyAction !== null || isBeginningAny || !Number.isFinite(scheduledAtMs)) return;
    finalizedRef.current = true;
    setBusyAction("schedule");
    const result = await filePendingTaskSuggestion(task.workstreamId, task.item.id, {
      schedule: {
        triggerKind: "at_time",
        scheduledAt: scheduledAtMs,
        gateMode: "warn_on_failing_checks",
      },
    });
    if (!result.ok) {
      finalizedRef.current = false;
      setBusyAction(null);
      toastManager.add({
        type: "error",
        title: gt`Could not schedule task`,
        description: result.error,
        data: {
          about: formatWorkstreamMarkdownLink({
            workstreamId: task.workstreamId,
            itemId: task.item.id,
            title: task.item.title,
          }),
        },
      });
      return;
    }
    setBusyAction(null);
    setScheduleOpen(false);
    applyTaskUpdated(result.data.task);
    applyWorkstreamItemUpserted(task.workstreamId, result.data.item, result.data.workstream);
    holdControllerRef.current?.markFinalized();
    toastManager.add({
      type: "success",
      title: gt`Scheduled ${{ title: formatWorkstreamMarkdownLink({ workstreamId: task.workstreamId, itemId: result.data.item.id, title: result.data.item.title }) }}`,
    });
  };

  const handleDismiss = async () => {
    if (busyAction !== null || isBeginningAny) return;
    finalizedRef.current = true;
    setBusyAction("dismiss");
    const result = await deleteWorkstreamItem(task.workstreamId, task.item.id);
    if (!result.ok) {
      finalizedRef.current = false;
      setBusyAction(null);
      toastManager.add({
        type: "error",
        title: gt`Could not dismiss suggested task`,
        description: result.error,
        data: {
          about: formatWorkstreamMarkdownLink({
            workstreamId: task.workstreamId,
            itemId: task.item.id,
            title: task.item.title,
          }),
        },
      });
      return;
    }
    setBusyAction(null);
    applyTaskSuggestionRemoved(task.workstreamId, task.item.id);
    applyWorkstreamItemDeleted(task.workstreamId, task.item.id, result.data.workstream);
    holdControllerRef.current?.markFinalized();
  };

  const handleBeginNow = async () => {
    if (busyAction !== null || isBeginningAny) return;
    finalizedRef.current = true;
    const started = await onBegin(task);
    if (started) {
      holdControllerRef.current?.markFinalized();
    } else {
      finalizedRef.current = false;
      syncHoldState();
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
              <WorkstreamLink
                workstreamId={task.workstreamId}
                className="inline-flex max-w-44 items-center gap-1 truncate font-medium text-muted-foreground hover:text-foreground hover:underline"
              >
                <WorkstreamAvatar workstreamId={task.workstreamId} size={12} className="size-3" />
                <span className="truncate">{task.workstreamTitle}</span>
              </WorkstreamLink>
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
              <RichText text={task.item.title} inline />
            </div>
            {task.item.body ? (
              <div className="line-clamp-2 text-2xs text-muted-foreground">
                <RichText text={task.item.body} inline />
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

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks the last window pointer position so a card mounting under a stationary cursor pauses immediately
  useEffect(() => subscribeWindowPointerTracker(), []);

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
  const isBackground = use(BackgroundThreadContext);
  const isHidden = use(HiddenThreadContext);
  if (!context || isBackground || isHidden) return null;
  return <SuggestedTaskBannerConnected />;
}
