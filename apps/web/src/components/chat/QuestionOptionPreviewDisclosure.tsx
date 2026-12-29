import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { T, useGT } from "gt-react";
import { ChevronRightIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import ChatMarkdown from "../ChatMarkdown";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";

export function QuestionOptionPreviewDisclosure({
  optionLabel,
  preview,
  cwd,
  threadRef,
  className,
}: {
  readonly optionLabel: string;
  readonly preview: string;
  readonly cwd: string | undefined;
  readonly threadRef?: ScopedThreadRef | undefined;
  readonly className?: string;
}) {
  const gt = useGT();
  const trimmed = preview.trim();
  if (trimmed.length === 0) return null;

  return (
    <div className={cn("min-w-0", className)} data-question-option-preview="true">
      <Collapsible>
        <CollapsibleTrigger
          aria-label={gt`Toggle preview for ${{ option: optionLabel }}`}
          className="group/preview inline-flex items-center gap-1 rounded-sm py-0.5 text-2xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <ChevronRightIcon
            aria-hidden
            className="size-3 shrink-0 transition-transform duration-150 group-data-panel-open/preview:rotate-90"
          />
          <span>
            <T>Preview</T>
          </span>
        </CollapsibleTrigger>
        <CollapsiblePanel>
          <div className="mt-1.5 min-w-0 rounded-md border border-border/70 bg-muted/25 p-2.5">
            <ChatMarkdown
              text={trimmed}
              cwd={cwd}
              threadRef={threadRef}
              lineBreaks
              className="text-xs text-foreground/85"
            />
          </div>
        </CollapsiblePanel>
      </Collapsible>
    </div>
  );
}
