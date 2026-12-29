import {
  canonicalHotbedRepoFromHostAndSlug,
  sortHotbedReviews,
} from "@t3tools/client-runtime/hotbed-reviews";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { PullRequestRef } from "@t3tools/contracts/pullRequest";
import { T, Var } from "gt-react";
import { ShieldCheckIcon } from "lucide-react";
import { memo } from "react";

import { useHotbedFindingFeedback } from "../../hooks/useHotbedFindingFeedback";
import { useOpenHotbedUrl } from "../../hooks/useOpenHotbedUrl";
import { usePullRequestHotbedReviews } from "../../hooks/useThreadHotbedReviews";
import { HotbedReviewDetailsItem } from "../chat/HotbedReviewCard";

/**
 * Displays Hotbed code reviews conducted on a pull request's repository and head branch
 * directly inside the Pull Request Summary tab.
 */
export const PullRequestHotbedReviewsSection = memo(function PullRequestHotbedReviewsSection({
  environmentId,
  reference,
  headBranch,
  headRepository,
  threadRef,
}: {
  readonly environmentId: EnvironmentId;
  readonly reference: PullRequestRef;
  readonly headBranch: string;
  readonly headRepository?: string | null | undefined;
  readonly threadRef: ScopedThreadRef | null;
}) {
  const repo = canonicalHotbedRepoFromHostAndSlug(
    reference.host,
    headRepository ?? reference.repository,
  );
  const { reviews } = usePullRequestHotbedReviews(environmentId, repo, headBranch);
  const { openHotbedUrl, openExternalUrl } = useOpenHotbedUrl(threadRef);
  const findingFeedback = useHotbedFindingFeedback(threadRef);

  if (reviews.length === 0) return null;
  const sorted = sortHotbedReviews(reviews);

  return (
    <div
      data-pr-hotbed-reviews
      className="mt-3 rounded-lg border border-border/60 bg-card/40 px-2.5 py-2"
    >
      <div className="mb-1 flex items-center gap-1.5 px-1 text-xs font-medium text-muted-foreground">
        <ShieldCheckIcon aria-hidden className="size-3.5 shrink-0" />
        <span>
          <T>
            Hotbed reviews (<Var>{sorted.length}</Var>)
          </T>
        </span>
      </div>
      <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
        {sorted.map((review) => (
          <HotbedReviewDetailsItem
            key={review.id}
            review={review}
            findingFeedback={findingFeedback}
            onOpenUrl={(url, event) => void openHotbedUrl(url, event)}
            onOpenExternal={openExternalUrl}
          />
        ))}
      </ul>
    </div>
  );
});
