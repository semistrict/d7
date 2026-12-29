import {
  groupHotbedReviewsByPullRequest,
  type HotbedReviewPullRequestCandidate,
} from "@t3tools/client-runtime/hotbed-reviews";
import { threadPullRequestKeyOf } from "@t3tools/client-runtime/thread-pull-requests";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { T, useGT, Var } from "gt-react";
import { ChevronDownIcon, ChevronUpIcon } from "lucide-react";
import { memo, useState } from "react";

import { useOpenHotbedUrl } from "../../hooks/useOpenHotbedUrl";
import { useThreadHotbedReviews } from "../../hooks/useThreadHotbedReviews";
import { useOpenPrLink } from "../../lib/openPullRequestLink";
import { useQuietThreadShell } from "../../state/entities";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { HotbedReviewDetailsItem } from "./HotbedReviewCard";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { ThreadDetailsSection } from "./ThreadDetailsSection";

const REVIEWS_PAGE_COUNT = 4;

interface ThreadHotbedReviewsPanelProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}

export function useThreadPullRequestCandidates(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): {
  readonly candidates: ReadonlyArray<HotbedReviewPullRequestCandidate>;
  readonly currentBranch: string | null;
} {
  const threadRef = { environmentId, threadId };
  const thread = useQuietThreadShell(threadRef);
  const currentBranch = thread?.branch ?? null;
  const links = (thread?.pullRequests ?? []).filter((link) => link.source !== "stack-dismissed");
  const candidates: HotbedReviewPullRequestCandidate[] = links.map((link, index) => ({
    key: threadPullRequestKeyOf(link),
    number: link.number,
    host: link.host,
    repository: link.repository,
    url: link.url,
    title: link.snapshot?.title ?? null,
    headBranch: link.snapshot?.headBranch ?? null,
    isCurrentBranchPr: index === 0 && currentBranch !== null,
  }));
  return { candidates, currentBranch };
}

/**
 * Displays Hotbed code reviews associated with the current thread, grouped at a glance by
 * their matching pull request (or clearly separated when not tied to a pull request).
 */
export const ThreadHotbedReviewsPanel = memo(function ThreadHotbedReviewsPanel(
  props: ThreadHotbedReviewsPanelProps,
) {
  const gt = useGT();
  const threadRef = { environmentId: props.environmentId, threadId: props.threadId };
  const { reviews, failed } = useThreadHotbedReviews(props.environmentId, props.threadId);
  const { candidates, currentBranch } = useThreadPullRequestCandidates(
    props.environmentId,
    props.threadId,
  );
  const openPrLink = useOpenPrLink(threadRef);
  const { openHotbedUrl, openExternalUrl } = useOpenHotbedUrl(threadRef);
  const [visibleCount, setVisibleCount] = useState(REVIEWS_PAGE_COUNT);

  if (reviews.length === 0) return null;

  const visibleReviews = reviews.slice(0, visibleCount);
  const groups = groupHotbedReviewsByPullRequest(visibleReviews, candidates, currentBranch);
  const hiddenCount = Math.max(0, reviews.length - visibleCount);
  const hasPrGroup = groups.some((group) => group.pullRequest !== null);

  return (
    <ThreadDetailsSection
      headingId="thread-details-hotbed-reviews-heading"
      title={gt`Hotbed reviews`}
      data-thread-hotbed-reviews-panel
    >
      <div className="flex flex-col gap-2">
        {groups.map((group) => {
          const pr = group.pullRequest;
          return (
            <div key={pr ? pr.key : "unattached"} className="flex flex-col gap-0.5">
              {pr ? (
                <button
                  type="button"
                  onClick={(event) => openPrLink(event, pr.url)}
                  className="flex items-center gap-1.5 px-2 py-0.5 text-2xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                >
                  <PullRequestGlyph.pullRequest aria-hidden className="size-3 shrink-0" />
                  <span className="truncate">
                    <T>
                      PR #<Var>{pr.number}</Var>
                    </T>
                  </span>
                </button>
              ) : hasPrGroup || candidates.length > 0 ? (
                <span className="px-2 py-0.5 text-2xs font-medium text-muted-foreground">
                  <T>Not on a PR</T>
                </span>
              ) : null}
              <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
                {group.reviews.map((review) => (
                  <HotbedReviewDetailsItem
                    key={review.id}
                    review={review}
                    showBranchTag={pr === null}
                    onOpenUrl={(url, event) => void openHotbedUrl(url, event)}
                    onOpenExternal={openExternalUrl}
                  />
                ))}
              </ul>
            </div>
          );
        })}
      </div>
      {reviews.length > REVIEWS_PAGE_COUNT ? (
        <ThreadDetailsControl
          variant="ghost"
          size="sm"
          onClick={() =>
            setVisibleCount(
              hiddenCount > 0 ? visibleCount + REVIEWS_PAGE_COUNT : REVIEWS_PAGE_COUNT,
            )
          }
          part="row"
          tone="muted"
          className="w-full active:scale-100"
        >
          {hiddenCount > 0 ? (
            <ChevronDownIcon aria-hidden className="size-4 shrink-0" />
          ) : (
            <ChevronUpIcon aria-hidden className="size-4 shrink-0" />
          )}
          {hiddenCount > 0 ? (
            <T>
              Show <Var>{Math.min(hiddenCount, REVIEWS_PAGE_COUNT)}</Var> more
            </T>
          ) : (
            <T>Show less</T>
          )}
        </ThreadDetailsControl>
      ) : null}
      {failed ? (
        <p className="px-2.5 pt-1 text-2xs text-muted-foreground">
          <T>Could not refresh Hotbed reviews.</T>
        </p>
      ) : null}
    </ThreadDetailsSection>
  );
});
