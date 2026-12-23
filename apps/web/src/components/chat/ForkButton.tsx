import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import { T, useGT } from "gt-react";
import { GitForkIcon } from "lucide-react";
import { use, useState } from "react";

import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { TimelineRowCtx } from "./timelineRowContext";

export function ForkButton(props: {
  readonly label: string;
  readonly onFork: () => Promise<void>;
}) {
  const gt = useGT();
  const [busy, setBusy] = useState(false);
  const label = busy ? gt`Forking thread...` : props.label;
  return (
    <SharedTooltipTrigger
      render={
        <Button
          type="button"
          size="xs"
          variant="ghost"
          disabled={busy}
          data-fork-busy={busy ? "true" : undefined}
          onClick={() => {
            setBusy(true);
            void props.onFork().finally(() => setBusy(false));
          }}
          aria-label={label}
        />
      }
      label={label}
    >
      {busy ? (
        <>
          <Spinner className="size-3" />
          <span>
            <T>Forking...</T>
          </span>
        </>
      ) : (
        <GitForkIcon className="size-3" />
      )}
    </SharedTooltipTrigger>
  );
}

/** Forks someone else's thread from one of its messages. Renders nothing in views that cannot. */
export function ForkFromMessageButton(props: {
  readonly projectedItem: OrchestrationV2ProjectedTurnItem;
}) {
  const { onForkFromMessage } = use(TimelineRowCtx);
  const gt = useGT();
  const { item } = props.projectedItem;
  if (onForkFromMessage === undefined || item.status !== "completed") return null;
  return (
    <ForkButton
      label={
        item.type === "user_message" ? gt`Fork from this message` : gt`Fork from this response`
      }
      onFork={() => onForkFromMessage(props.projectedItem)}
    />
  );
}
