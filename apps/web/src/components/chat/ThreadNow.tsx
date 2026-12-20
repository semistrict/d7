import { CircleAlertIcon, RefreshCwIcon } from "lucide-react";
import {
  createContext,
  use,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";

import {
  threadErrorText,
  type ThreadSyncError,
  type ThreadSyncPhase,
} from "@t3tools/client-runtime/state/threads";

import { isDockyardCloud } from "~/cloud/publicConfig";
import { observeResize } from "~/lib/observeResize";
import { threadSyncLabel } from "../../threadSync";
import { cn } from "~/lib/utils";
import { useGT, useMessages } from "gt-react";

interface ThreadNowDisclosureState {
  readonly open: boolean;
  readonly setOpen: (open: boolean) => void;
  readonly panelId: string;
}

const ThreadNowDisclosureContext = createContext<ThreadNowDisclosureState | null>(null);

export function useThreadNowDisclosure(): ThreadNowDisclosureState {
  const ctx = use(ThreadNowDisclosureContext);
  const [fallbackOpen, setFallbackOpen] = useState(false);
  const fallbackPanelId = useId();
  return ctx ?? { open: fallbackOpen, setOpen: setFallbackOpen, panelId: fallbackPanelId };
}

/** A line of thread state for the end of the timeline. */
export interface ThreadNowItem {
  readonly id: string;
  readonly icon: ReactNode;
  readonly title: ReactNode;
  readonly description?: ReactNode;
  readonly actions?: ReactNode;
  readonly details?: ReactNode;
}

/** Matches ThreadStatusLine, so every line at the end of the timeline reads as one family. */
const lineClassName = cn(
  "mx-auto flex w-full min-w-0 max-w-(--chat-content-max-width) items-center gap-1.5 px-1 pb-2 text-xs text-muted-foreground [&_svg]:size-3.5 [&_svg]:shrink-0",
  // Inline actions keep their text size but get a finger-sized hit area on touch.
  "pointer-coarse:[&_[data-slot=inline-button]]:relative pointer-coarse:[&_[data-slot=inline-button]]:after:absolute pointer-coarse:[&_[data-slot=inline-button]]:after:-inset-x-1.5 pointer-coarse:[&_[data-slot=inline-button]]:after:-inset-y-3.5",
  "transition-opacity duration-150 ease-out starting:opacity-0 motion-reduce:transition-none",
);

/** One line of thread state at the end of the timeline: icon, title, detail, then actions. */
function ThreadNowLine({
  item,
  announce = false,
}: {
  readonly item: ThreadNowItem;
  /** Announces the line when it appears; only for something that needs the user. */
  readonly announce?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const textRef = useRef<HTMLSpanElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- only layout knows whether the text fits, and new text can overflow without a resize; actions that only repeat the text show when it does not fit
  useLayoutEffect(() => {
    const text = textRef.current;
    if (!text) return;
    const measure = () =>
      text.parentElement?.toggleAttribute("data-text-cut-off", text.scrollWidth > text.clientWidth);
    measure();
    return observeResize(text, measure);
  });
  return (
    <ThreadNowDisclosureContext value={{ open, setOpen, panelId }}>
      <div className="mx-auto w-full max-w-(--chat-content-max-width)">
        <div
          role={announce ? "alert" : undefined}
          className={cn(lineClassName, "items-baseline", open && item.details && "pb-0.5")}
          data-thread-now-line="true"
        >
          <span
            aria-hidden
            className="flex size-3.5 shrink-0 self-center items-center justify-center"
          >
            {item.icon}
          </span>
          <span ref={textRef} className="min-w-0 truncate">
            {item.title}
            {item.description ? (
              <>
                {" "}
                <span className="ms-0.5 text-muted-foreground/60 light:text-muted-foreground/80">
                  {item.description}
                </span>
              </>
            ) : null}
          </span>
          {item.actions ? (
            <span className="ms-1.5 flex shrink-0 items-baseline gap-2.5">{item.actions}</span>
          ) : null}
        </div>
        {item.details}
      </div>
    </ThreadNowDisclosureContext>
  );
}

function summarizeSyncError(
  raw: string | null | undefined,
  gt: ReturnType<typeof useGT>,
): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const queuedMatch = /\(queued on Hotbed:\s*([^)]+)\)/i.exec(trimmed);
  if (queuedMatch?.[1]) {
    return queuedMatch[1].trim().slice(0, 120);
  }
  if (/waiting for measurement/i.test(trimmed)) {
    return gt`Cluster node is running a benchmark, retrying automatically.`;
  }
  if (
    /cladefsd host memory full|waiting for memory|all eligible nodes are currently full/i.test(
      trimmed,
    )
  ) {
    return gt`Waiting for cluster capacity, retrying automatically.`;
  }
  if (/Timed out waiting for headless T3 Code server/i.test(trimmed)) {
    return gt`Workspace startup timed out, retrying automatically.`;
  }
  return null;
}

/**
 * The sync status, last at the end of the timeline. It comes and goes within a second or two, so
 * it takes no height: it sits in the gap above the composer instead of moving the whole chat by a
 * line each time it shows and hides.
 */
export function ThreadSyncStatus({
  phase,
  errorMessage,
}: {
  readonly phase: ThreadSyncPhase;
  readonly errorMessage?: string | ThreadSyncError | null | undefined;
}) {
  const m = useMessages();
  const gt = useGT();
  const isCloud = isDockyardCloud();
  const isWaiting = isCloud && (phase === "loading" || phase === "syncing");
  const [waitTicks, setWaitTicks] = useState(0);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks wall-clock elapsed seconds while waking a cloud sandbox
  useEffect(() => {
    if (!isWaiting) return;
    const startedAt = Date.now();
    const timer = window.setInterval(() => {
      setWaitTicks(Math.floor((Date.now() - startedAt) / 1000));
    }, 1000);
    return () => {
      window.clearInterval(timer);
    };
  }, [isWaiting]);

  const elapsedSeconds = isWaiting ? waitTicks : 0;

  let label = threadSyncLabel(phase, m);
  if (isWaiting && elapsedSeconds >= 15) {
    label = gt`Waking cloud workspace, waiting for cluster capacity (${{ seconds: elapsedSeconds }}s)`;
  } else if (isWaiting && elapsedSeconds >= 2) {
    label = gt`Waking cloud workspace (${{ seconds: elapsedSeconds }}s)`;
  }
  const resolvedErrorMessage = errorMessage == null ? null : threadErrorText(errorMessage, m);
  const errorDetail = phase === "failed" ? summarizeSyncError(resolvedErrorMessage, gt) : null;

  return (
    <div
      className={cn(lineClassName, "pb-0")}
      role={phase === "failed" ? "alert" : "status"}
      data-composer-sync-status={phase}
    >
      {phase === "failed" ? <CircleAlertIcon aria-hidden /> : <RefreshCwIcon aria-hidden />}
      <span className="truncate">
        {label}
        {errorDetail ? (
          <span className="ms-1 text-muted-foreground/70">({errorDetail})</span>
        ) : null}
      </span>
    </div>
  );
}

/**
 * What the thread is doing now, at the end of the timeline: what needs you, background work,
 * then the goal.
 */
export function ThreadNow({
  attention,
  work,
  goal,
}: {
  /** Something that needs you elsewhere, such as a subagent's question. */
  readonly attention: ThreadNowItem | null;
  readonly work: ThreadNowItem | null;
  readonly goal: ThreadNowItem | null;
}): ReactNode {
  return (
    <>
      {attention ? <ThreadNowLine item={attention} announce /> : null}
      {work ? <ThreadNowLine item={work} /> : null}
      {goal ? <ThreadNowLine item={goal} /> : null}
    </>
  );
}
