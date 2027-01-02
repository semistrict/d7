import type { ReportedPullRequest } from "@t3tools/contracts/dockyardProtocol";
import { useMessages } from "gt-react";

import { cn } from "~/lib/utils";
import { PullRequestGlyph } from "../../pullRequest/pullRequestIcons";
import {
  PullRequestStateGlyph,
  pullRequestChecksStatePresentation,
} from "../../pullRequest/pullRequestPresentation";
import { SharedTooltipTrigger } from "../../ui/shared-tooltip";

/** The state of a reported pull request, which is unknown until its machine first reads it. */
export function WorkstreamPullRequestGlyph({
  pullRequest: { state, isDraft },
  className,
}: {
  readonly pullRequest: Pick<ReportedPullRequest, "state" | "isDraft">;
  readonly className?: string | undefined;
}) {
  return state === null ? (
    <PullRequestGlyph.pullRequest
      aria-hidden
      className={cn("size-4 shrink-0 text-muted-foreground", className)}
    />
  ) : (
    <PullRequestStateGlyph
      state={state}
      isDraft={isDraft}
      {...(className === undefined ? {} : { className })}
    />
  );
}

export function WorkstreamPullRequestChecks({
  pullRequest: { state, checks },
  className,
}: {
  readonly pullRequest: Pick<ReportedPullRequest, "state" | "checks">;
  readonly className?: string | undefined;
}) {
  const m = useMessages();
  if (state !== "open" || checks === null) return null;
  const { Icon, label, toneClassName } = pullRequestChecksStatePresentation(checks, m);
  return (
    <SharedTooltipTrigger render={<span className="inline-flex shrink-0" />} label={label}>
      <Icon role="img" aria-label={label} className={cn("size-3.5", toneClassName, className)} />
    </SharedTooltipTrigger>
  );
}
