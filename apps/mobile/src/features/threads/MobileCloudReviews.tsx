import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import {
  canonicalReviewRepoFromHostAndSlug,
  cloudFindingDecisionLabel,
  cloudReviewCountsSummary,
  cloudReviewTriageSummary,
  formatCloudReviewLocation,
  matchCloudReviewToSubagent,
  sortCloudFindings,
  sortCloudReviews,
} from "@t3tools/client-runtime/cloud-reviews";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  CloudFindingQuickAction,
  CloudReview,
  CloudReviewsResult,
} from "@t3tools/contracts/cloudReviews";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as Haptics from "expo-haptics";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

const IDLE_CLOUD_REVIEWS_ATOM = Atom.make(AsyncResult.initial<CloudReviewsResult, never>()).pipe(
  Atom.withLabel("mobile:cloud-reviews:idle"),
);

export function MobileCloudReviewExpandableCard({
  environmentId,
  review,
  compact,
  showBranchTag = false,
  onMutated,
}: {
  readonly environmentId: EnvironmentId;
  readonly review: CloudReview;
  readonly compact?: boolean;
  readonly showBranchTag?: boolean;
  readonly onMutated?: (() => void) | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const [expanded, setExpanded] = useState(false);
  const [busyFindingId, setBusyFindingId] = useState<number | null>(null);
  const canOperate = useAtomValue(
    serverEnvironment.triageCloudReview.permissionAtom(environmentId),
  );
  const runTriage = useAtomCommand(serverEnvironment.triageCloudReview, { reportFailure: false });
  const countsSummary = cloudReviewCountsSummary(review, m);
  const triageSummary = cloudReviewTriageSummary(review, m);
  const findings = sortCloudFindings(review.findings);

  async function handleQuickAction(findingId: number, quickAction: CloudFindingQuickAction) {
    if (busyFindingId !== null) return;
    void Haptics.selectionAsync();
    setBusyFindingId(findingId);
    const result = await runTriage({
      environmentId,
      input: { reviewId: review.id, findingIds: [findingId], quickAction },
    });
    setBusyFindingId(null);
    if (result._tag === "Success") onMutated?.();
  }

  async function handleReopen(findingId: number) {
    if (busyFindingId !== null) return;
    void Haptics.selectionAsync();
    setBusyFindingId(findingId);
    const result = await runTriage({
      environmentId,
      input: { reviewId: review.id, findingIds: [findingId], decision: "open" },
    });
    setBusyFindingId(null);
    if (result._tag === "Success") onMutated?.();
  }

  return (
    <View
      className={
        compact
          ? "mt-1 ml-6 rounded-lg border border-border/70 bg-subtle/40 px-2.5 py-1.5"
          : "py-1.5"
      }
    >
      <View className="flex-row items-center gap-2">
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          onPress={() => {
            void Haptics.selectionAsync();
            setExpanded((prev) => !prev);
          }}
          className="min-h-10 min-w-0 flex-1 flex-row items-center gap-2 active:opacity-60"
        >
          <SymbolView
            name="checkmark.shield"
            size={14}
            tintColorClassName={
              review.state === "closed"
                ? "accent-success"
                : review.state === "failed"
                  ? "accent-danger"
                  : review.state === "in_progress"
                    ? "accent-info"
                    : "accent-warning"
            }
          />
          <View className="min-w-0 flex-1 gap-0.5">
            <Text className="font-t3-medium text-xs" numberOfLines={compact ? 1 : 2}>
              {compact
                ? `#${review.number} · ${countsSummary}`
                : `#${review.number} ${review.title}`}
            </Text>
            <Text className="text-2xs text-foreground-muted" numberOfLines={1}>
              {compact
                ? (triageSummary ?? review.title)
                : [countsSummary, triageSummary, showBranchTag ? review.branch : null]
                    .filter(Boolean)
                    .join(" · ")}
            </Text>
          </View>
          <SymbolView
            name={expanded ? "chevron.down" : "chevron.right"}
            size={11}
            tintColorClassName="accent-foreground-muted"
          />
        </Pressable>
      </View>
      {expanded ? (
        <View className="mt-1.5 gap-1.5 border-t border-border/60 pt-1.5">
          {review.summary ? (
            <Text className="text-xs text-foreground-muted">{review.summary}</Text>
          ) : null}
          {findings.map((finding) => {
            const loc = finding.locations[0];
            const isUnresolved = finding.decision === "open" || finding.decision === "accepted";
            return (
              <View key={finding.id} className="gap-1 border-t border-border/40 pt-1.5">
                <View className="flex-row items-baseline justify-between gap-2">
                  <Text className="min-w-0 flex-1 font-t3-medium text-xs" numberOfLines={2}>
                    {finding.title}
                  </Text>
                  <Text className="shrink-0 text-3xs text-foreground-muted">
                    {cloudFindingDecisionLabel(finding.decision, m)}
                  </Text>
                </View>
                {loc ? (
                  <Text className="font-mono text-3xs text-foreground-muted" numberOfLines={1}>
                    {formatCloudReviewLocation(loc)}
                  </Text>
                ) : null}
                {finding.summary ? (
                  <Text className="text-2xs text-foreground-muted" numberOfLines={4}>
                    {finding.summary}
                  </Text>
                ) : null}
                {canOperate ? (
                  <View className="flex-row flex-wrap gap-1.5 pt-0.5">
                    {isUnresolved ? (
                      <>
                        <Pressable
                          accessibilityRole="button"
                          disabled={busyFindingId !== null}
                          onPress={() => void handleQuickAction(finding.id, "verify")}
                          className="rounded-md border border-border px-2 py-1 active:opacity-60"
                        >
                          <Text className="text-3xs font-t3-medium">{gt`Verify`}</Text>
                        </Pressable>
                        <Pressable
                          accessibilityRole="button"
                          disabled={busyFindingId !== null}
                          onPress={() => void handleQuickAction(finding.id, "fix_if_verified")}
                          className="rounded-md border border-border px-2 py-1 active:opacity-60"
                        >
                          <Text className="text-3xs font-t3-medium">{gt`Fix if verified`}</Text>
                        </Pressable>
                        <Pressable
                          accessibilityRole="button"
                          disabled={busyFindingId !== null}
                          onPress={() => void handleQuickAction(finding.id, "wont_fix")}
                          className="rounded-md border border-border px-2 py-1 active:opacity-60"
                        >
                          <Text className="text-3xs text-foreground-muted">{gt`Won't fix`}</Text>
                        </Pressable>
                      </>
                    ) : (
                      <Pressable
                        accessibilityRole="button"
                        disabled={busyFindingId !== null}
                        onPress={() => void handleReopen(finding.id)}
                        className="rounded-md border border-border px-2 py-1 active:opacity-60"
                      >
                        <Text className="text-3xs text-foreground-muted">{gt`Reopen`}</Text>
                      </Pressable>
                    )}
                  </View>
                ) : null}
              </View>
            );
          })}
        </View>
      ) : null}
    </View>
  );
}

export function MobileSubagentCloudReviewCard({
  environmentId,
  threadId,
  childThreadId,
  subagentTitle,
  startedAtMs,
  completedAtMs,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly childThreadId: string | null | undefined;
  readonly subagentTitle: string | null | undefined;
  readonly startedAtMs: number | null;
  readonly completedAtMs: number | null;
}) {
  const supportsCloudReviews = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities.cloudReviews === true,
  );
  if (!supportsCloudReviews) return null;
  return (
    <MobileSubagentCloudReviewCardInner
      environmentId={environmentId}
      threadId={threadId}
      childThreadId={childThreadId}
      subagentTitle={subagentTitle}
      startedAtMs={startedAtMs}
      completedAtMs={completedAtMs}
    />
  );
}

function MobileSubagentCloudReviewCardInner({
  environmentId,
  threadId,
  childThreadId,
  subagentTitle,
  startedAtMs,
  completedAtMs,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly childThreadId: string | null | undefined;
  readonly subagentTitle: string | null | undefined;
  readonly startedAtMs: number | null;
  readonly completedAtMs: number | null;
}) {
  const queryAtom = serverEnvironment.cloudThreadReviews({
    environmentId,
    input: { threadId },
  });
  const result = useAtomValue(queryAtom);
  const refresh = useAtomRefresh(queryAtom);
  const reviews = Option.getOrNull(AsyncResult.value(result))?.reviews ?? [];
  const review = matchCloudReviewToSubagent(reviews, childThreadId, subagentTitle, {
    startedAtMs,
    completedAtMs,
  });
  if (review === null) return null;
  return (
    <MobileCloudReviewExpandableCard
      environmentId={environmentId}
      review={review}
      compact
      onMutated={refresh}
    />
  );
}

export function MobilePullRequestCloudReviewsSection({
  environmentId,
  host,
  repository,
  headRepository,
  headBranch,
}: {
  readonly environmentId: EnvironmentId;
  readonly host: string | undefined;
  readonly repository: string;
  readonly headRepository?: string | null | undefined;
  readonly headBranch: string;
}) {
  const supportsCloudReviews = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities.cloudReviews === true,
  );
  const repo = canonicalReviewRepoFromHostAndSlug(
    host ?? "github.com",
    headRepository ?? repository,
  );
  const enabled = supportsCloudReviews && repo !== null && headBranch.trim().length > 0;
  const activeAtom = enabled
    ? serverEnvironment.cloudPullRequestReviews({
        environmentId,
        input: { repo, branch: headBranch },
      })
    : IDLE_CLOUD_REVIEWS_ATOM;
  const result = useAtomValue(activeAtom);
  const refresh = useAtomRefresh(activeAtom);
  const gt = useGT();
  const reviews = enabled
    ? sortCloudReviews(Option.getOrNull(AsyncResult.value(result))?.reviews ?? [])
    : [];
  if (reviews.length === 0) return null;

  return (
    <View className="rounded-xl border border-border bg-grouped-card px-3.5 py-2.5">
      <Text accessibilityRole="header" className="mb-1 font-t3-bold text-xs text-foreground-muted">
        {gt`Reviews`}
      </Text>
      {reviews.map((review) => (
        <MobileCloudReviewExpandableCard
          key={review.id}
          environmentId={environmentId}
          review={review}
          onMutated={refresh}
        />
      ))}
    </View>
  );
}
