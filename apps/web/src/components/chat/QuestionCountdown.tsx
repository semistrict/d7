import {
  formatUserQuestionCountdown,
  getUserQuestionCountdownNowMs,
  subscribeUserQuestionCountdownTick,
} from "@t3tools/client-runtime/user-question";
import { useGT } from "gt-react";
import { ClockIcon } from "lucide-react";
import { useSyncExternalStore } from "react";

import { retainActiveUserPresence } from "../../lib/backgroundActivityReporter";
import { cn } from "../../lib/utils";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

function subscribeCountdownWithPresence(listener: () => void): () => void {
  const unsubscribeTick = subscribeUserQuestionCountdownTick(listener);
  const releasePresence = retainActiveUserPresence();
  return () => {
    releasePresence();
    unsubscribeTick();
  };
}

function ActiveQuestionCountdown({
  inactiveAt,
  className,
}: {
  readonly inactiveAt: string;
  readonly className?: string | undefined;
}) {
  const gt = useGT();
  const nowMs = useSyncExternalStore(
    subscribeCountdownWithPresence,
    getUserQuestionCountdownNowMs,
    getUserQuestionCountdownNowMs,
  );
  const formatted = formatUserQuestionCountdown(inactiveAt, nowMs);
  if (formatted === null) return null;
  const remainingMs = Date.parse(inactiveAt) - nowMs;
  const urgent = Number.isFinite(remainingMs) && remainingMs <= 30_000;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            data-question-countdown={formatted}
            aria-label={gt`Inactivity countdown: ${{ remaining: formatted }}`}
            className={cn(
              "inline-flex shrink-0 items-center gap-1 rounded px-1 py-0.5 text-2xs font-medium tabular-nums",
              urgent ? "text-warning" : "text-muted-foreground",
              className,
            )}
          />
        }
      >
        <ClockIcon className="size-3 shrink-0" aria-hidden />
        <span>{formatted}</span>
      </TooltipTrigger>
      <TooltipPopup side="top">
        {gt`Inactivity countdown (resets while you are active)`}
      </TooltipPopup>
    </Tooltip>
  );
}

export function QuestionCountdown({
  inactiveAt,
  className,
}: {
  readonly inactiveAt: string | null | undefined;
  readonly className?: string | undefined;
}) {
  if (!inactiveAt) return null;
  return <ActiveQuestionCountdown inactiveAt={inactiveAt} className={className} />;
}
