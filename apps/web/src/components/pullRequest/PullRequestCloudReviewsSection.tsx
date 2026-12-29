import {
  canonicalReviewRepoFromHostAndSlug,
  sortCloudReviews,
} from "@t3tools/client-runtime/cloud-reviews";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { PullRequestRef } from "@t3tools/contracts/pullRequest";
import { T, Var } from "gt-react";
import { ShieldCheckIcon } from "lucide-react";
import { memo } from "react";

import { useCloudFindingFeedback } from "../../hooks/useCloudFindingFeedback";
import { usePullRequestCloudReviews } from "../../hooks/useThreadCloudReviews";
import { CloudReviewDetailsItem } from "../chat/CloudReviewCard";

/**
 * Displays native Dockyard 7 cloud code reviews conducted on a pull request's repository and
 * head branch directly inside the Pull Request Summary tab.
 */
export const PullRequestCloudReviewsSection = memo(function PullRequestCloudReviewsSection({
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
  const repo = canonicalReviewRepoFromHostAndSlug(
    reference.host,
    headRepository ?? reference.repository,
  );
  const { reviews, refresh } = usePullRequestCloudReviews(environmentId, repo, headBranch);
  const findingFeedback = useCloudFindingFeedback(threadRef, { enabled: reviews.length > 0 });

  if (reviews.length === 0) return null;
  const sorted = sortCloudReviews(reviews);

  return (
    <div
      data-pr-cloud-reviews
      className="mt-3 rounded-lg border border-border/60 bg-card/40 px-2.5 py-2"
    >
      <div className="mb-1 flex items-center gap-1.5 px-1 text-xs font-medium text-muted-foreground">
        <ShieldCheckIcon aria-hidden className="size-3.5 shrink-0" />
        <span>
          <T>
            Reviews (<Var>{sorted.length}</Var>)
          </T>
        </span>
      </div>
      <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
        {sorted.map((review) => (
          <CloudReviewDetailsItem
            key={review.id}
            environmentId={environmentId}
            review={review}
            findingFeedback={findingFeedback}
            onMutated={refresh}
          />
        ))}
      </ul>
    </div>
  );
});
