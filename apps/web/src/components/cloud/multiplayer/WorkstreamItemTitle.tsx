import type { BriefLine } from "@t3tools/shared/workstreamBrief";

import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { WorkstreamItemLink } from "../../entityLinks/EntityLink";
import { RichText } from "../../RichText";

/** The title of a task or check. A task opens in the Tasks tab. */
export function WorkstreamItemTitle({
  line: { source, title, reason },
  workstreamId,
  className,
}: {
  readonly line: BriefLine;
  readonly workstreamId: string;
  readonly className?: string;
}) {
  const dir = textDirection(title);
  // No tab lists checks, so there is nowhere to take the reader.
  if (source.type !== "item" || reason === "check-failing") {
    return (
      <span className={cn("text-foreground", className)} dir={dir}>
        <RichText text={title} inline />
      </span>
    );
  }
  return (
    <WorkstreamItemLink
      workstreamId={workstreamId}
      itemId={source.itemId}
      label={title}
      // Like the tabs, this moves within the page, so Back still leaves it.
      replace
      className={cn("text-foreground hover:underline", className)}
      dir={dir}
    >
      <RichText text={title} inline inert />
    </WorkstreamItemLink>
  );
}
