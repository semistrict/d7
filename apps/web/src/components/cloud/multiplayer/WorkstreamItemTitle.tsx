import type { BriefLine } from "@t3tools/shared/workstreamBrief";
import { Link } from "@tanstack/react-router";

import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { WorkstreamMarkdown } from "./WorkstreamMarkdown";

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
        <WorkstreamMarkdown text={title} inline />
      </span>
    );
  }
  return (
    <Link
      to="/workstreams/$workstreamId"
      params={{ workstreamId }}
      search={{ item: source.itemId }}
      // Like the tabs, this moves within the page, so Back still leaves it.
      replace
      className={cn("text-foreground hover:underline", className)}
      dir={dir}
    >
      <WorkstreamMarkdown text={title} inline inert />
    </Link>
  );
}
