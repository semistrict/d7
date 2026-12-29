import { useAtomValue } from "@effect/atom-react";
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
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  CloudFindingQuickAction,
  CloudReview,
  CloudReviewsResult,
} from "@t3tools/contracts/cloudReviews";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { useCallback, useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { environmentServerConfigsAtom } from "../../state/threadList.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";

const IDLE_CLOUD_REVIEWS_ATOM = Atom.make(AsyncResult.initial<CloudReviewsResult, never>()).pipe(
  Atom.withLabel("mobile-nitro:cloud-reviews:idle"),
);

export function NitroCloudReviewExpandableCard(props: {
  readonly environmentId: EnvironmentId;
  readonly review: CloudReview;
  readonly compact?: boolean;
  readonly showBranchTag?: boolean;
  readonly onMutated?: (() => void) | undefined;
}) {
  const theme = useTheme();
  const m = useMessages();
  const [expanded, setExpanded] = useState(false);
  const [busyFindingId, setBusyFindingId] = useState<number | null>(null);
  const canOperate = useAtomValue(
    serverEnvironment.triageCloudReview.permissionAtom(props.environmentId),
  );
  const countsSummary = cloudReviewCountsSummary(props.review, m);
  const triageSummary = cloudReviewTriageSummary(props.review, m);
  const findings = sortCloudFindings(props.review.findings);

  const handleQuickAction = useCallback(
    async (findingId: number, quickAction: CloudFindingQuickAction) => {
      if (busyFindingId !== null) return;
      setBusyFindingId(findingId);
      const result = await runAtomCommand(
        appAtomRegistry,
        serverEnvironment.triageCloudReview,
        {
          environmentId: props.environmentId,
          input: { reviewId: props.review.id, findingIds: [findingId], quickAction },
        },
        { reportFailure: false },
      );
      setBusyFindingId(null);
      if (result._tag === "Success") props.onMutated?.();
    },
    [busyFindingId, props],
  );

  const handleReopen = useCallback(
    async (findingId: number) => {
      if (busyFindingId !== null) return;
      setBusyFindingId(findingId);
      const result = await runAtomCommand(
        appAtomRegistry,
        serverEnvironment.triageCloudReview,
        {
          environmentId: props.environmentId,
          input: { reviewId: props.review.id, findingIds: [findingId], decision: "open" },
        },
        { reportFailure: false },
      );
      setBusyFindingId(null);
      if (result._tag === "Success") props.onMutated?.();
    },
    [busyFindingId, props],
  );

  return (
    <View
      layout={
        props.compact
          ? {
              marginLeft: 26,
              marginBottom: 6,
              paddingHorizontal: 10,
              paddingVertical: 6,
              borderWidth: 1,
            }
          : { paddingVertical: 6 }
      }
      style={
        props.compact
          ? { background: theme.subtle, borderColor: theme.border, cornerRadius: 8 }
          : undefined
      }
    >
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Pressable
          onPress={() => setExpanded((prev) => !prev)}
          layout={{ flex: 1, minHeight: 36, flexDirection: "row", alignItems: "center", gap: 8 }}
        >
          <Icon
            name="checkmark.shield"
            size={14}
            color={
              props.review.state === "closed"
                ? theme.done
                : props.review.state === "failed"
                  ? theme.danger
                  : props.review.state === "in_progress"
                    ? theme.working
                    : theme.warning
            }
          />
          <View layout={{ flex: 1, gap: 2 }}>
            <Text
              fontSize={12}
              fontWeight="medium"
              color={theme.foreground}
              numberOfLines={props.compact ? 1 : 2}
            >
              {props.compact
                ? `#${props.review.number} · ${countsSummary}`
                : `#${props.review.number} ${props.review.title}`}
            </Text>
            <Text fontSize={11} color={theme.muted} numberOfLines={1}>
              {props.compact
                ? (triageSummary ?? props.review.title)
                : [countsSummary, triageSummary, props.showBranchTag ? props.review.branch : null]
                    .filter(Boolean)
                    .join(" · ")}
            </Text>
          </View>
          <Icon name={expanded ? "chevron.down" : "chevron.right"} size={11} color={theme.muted} />
        </Pressable>
      </View>
      {expanded ? (
        <View layout={{ gap: 6, paddingTop: 6 }}>
          {props.review.summary ? (
            <Text fontSize={12} color={theme.muted}>
              {props.review.summary}
            </Text>
          ) : null}
          {findings.map((finding) => {
            const loc = finding.locations[0];
            const isUnresolved = finding.decision === "open" || finding.decision === "accepted";
            return (
              <View key={finding.id} layout={{ gap: 4, paddingTop: 4 }}>
                <View
                  layout={{
                    flexDirection: "row",
                    alignItems: "baseline",
                    justifyContent: "space-between",
                    gap: 8,
                  }}
                >
                  <Text
                    fontSize={12}
                    fontWeight="medium"
                    color={theme.foreground}
                    numberOfLines={2}
                    layout={{ flex: 1 }}
                  >
                    {finding.title}
                  </Text>
                  <Text fontSize={11} color={theme.muted}>
                    {cloudFindingDecisionLabel(finding.decision, m)}
                  </Text>
                </View>
                {loc ? (
                  <Text fontSize={11} color={theme.muted} numberOfLines={1}>
                    {formatCloudReviewLocation(loc)}
                  </Text>
                ) : null}
                {finding.summary ? (
                  <Text fontSize={11} color={theme.muted} numberOfLines={4}>
                    {finding.summary}
                  </Text>
                ) : null}
                {canOperate ? (
                  <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 6, paddingTop: 2 }}>
                    {isUnresolved ? (
                      <>
                        <Pressable
                          disabled={busyFindingId !== null}
                          onPress={() => void handleQuickAction(finding.id, "verify")}
                          layout={{ paddingHorizontal: 8, paddingVertical: 4, borderWidth: 1 }}
                          style={{ borderColor: theme.border, cornerRadius: 6 }}
                        >
                          <Text fontSize={11} fontWeight="medium" color={theme.foreground}>
                            {m(msg("Verify"))}
                          </Text>
                        </Pressable>
                        <Pressable
                          disabled={busyFindingId !== null}
                          onPress={() => void handleQuickAction(finding.id, "fix_if_verified")}
                          layout={{ paddingHorizontal: 8, paddingVertical: 4, borderWidth: 1 }}
                          style={{ borderColor: theme.border, cornerRadius: 6 }}
                        >
                          <Text fontSize={11} fontWeight="medium" color={theme.foreground}>
                            {m(msg("Fix if verified"))}
                          </Text>
                        </Pressable>
                        <Pressable
                          disabled={busyFindingId !== null}
                          onPress={() => void handleQuickAction(finding.id, "wont_fix")}
                          layout={{ paddingHorizontal: 8, paddingVertical: 4, borderWidth: 1 }}
                          style={{ borderColor: theme.border, cornerRadius: 6 }}
                        >
                          <Text fontSize={11} color={theme.muted}>
                            {m(msg("Won't fix"))}
                          </Text>
                        </Pressable>
                      </>
                    ) : (
                      <Pressable
                        disabled={busyFindingId !== null}
                        onPress={() => void handleReopen(finding.id)}
                        layout={{ paddingHorizontal: 8, paddingVertical: 4, borderWidth: 1 }}
                        style={{ borderColor: theme.border, cornerRadius: 6 }}
                      >
                        <Text fontSize={11} color={theme.muted}>
                          {m(msg("Reopen"))}
                        </Text>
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

export function NitroSubagentCloudReviewCard(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly childThreadId: string | null | undefined;
  readonly subagentTitle: string | null | undefined;
  readonly startedAtMs: number | null;
  readonly completedAtMs: number | null;
}) {
  const supportsCloudReviews = useAtomValue(
    environmentServerConfigsAtom,
    (configs) => configs.get(props.environmentId)?.environment.capabilities.cloudReviews === true,
  );
  if (!supportsCloudReviews) return null;
  return <NitroSubagentCloudReviewCardInner {...props} />;
}

function NitroSubagentCloudReviewCardInner(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly childThreadId: string | null | undefined;
  readonly subagentTitle: string | null | undefined;
  readonly startedAtMs: number | null;
  readonly completedAtMs: number | null;
}) {
  const queryAtom = serverEnvironment.cloudThreadReviews({
    environmentId: props.environmentId,
    input: { threadId: props.threadId },
  });
  const result = useAtomValue(queryAtom);
  const reviews = Option.getOrNull(AsyncResult.value(result))?.reviews ?? [];
  const review = matchCloudReviewToSubagent(reviews, props.childThreadId, props.subagentTitle, {
    startedAtMs: props.startedAtMs,
    completedAtMs: props.completedAtMs,
  });
  if (review === null) return null;
  return (
    <NitroCloudReviewExpandableCard
      environmentId={props.environmentId}
      review={review}
      compact
      onMutated={() => appAtomRegistry.refresh(queryAtom)}
    />
  );
}

export function NitroPullRequestCloudReviewsSection(props: {
  readonly environmentId: EnvironmentId;
  readonly host: string | undefined;
  readonly repository: string;
  readonly headRepository?: string | null | undefined;
  readonly headBranch: string;
}) {
  const theme = useTheme();
  const m = useMessages();
  const supportsCloudReviews = useAtomValue(
    environmentServerConfigsAtom,
    (configs) => configs.get(props.environmentId)?.environment.capabilities.cloudReviews === true,
  );
  const repo = canonicalReviewRepoFromHostAndSlug(
    props.host ?? "github.com",
    props.headRepository ?? props.repository,
  );
  const enabled = supportsCloudReviews && repo !== null && props.headBranch.trim().length > 0;
  const activeAtom = enabled
    ? serverEnvironment.cloudPullRequestReviews({
        environmentId: props.environmentId,
        input: { repo, branch: props.headBranch },
      })
    : IDLE_CLOUD_REVIEWS_ATOM;
  const result = useAtomValue(activeAtom);
  const reviews = enabled
    ? sortCloudReviews(Option.getOrNull(AsyncResult.value(result))?.reviews ?? [])
    : [];
  if (reviews.length === 0) return null;

  return (
    <View
      layout={{ marginTop: 12, paddingHorizontal: 14, paddingVertical: 10, borderWidth: 1, gap: 4 }}
      style={{ background: theme.groupedCard, borderColor: theme.border, cornerRadius: 12 }}
    >
      <Text fontSize={12} fontWeight="bold" color={theme.muted}>
        {m(msg("Reviews"))}
      </Text>
      {reviews.map((review) => (
        <NitroCloudReviewExpandableCard
          key={review.id}
          environmentId={props.environmentId}
          review={review}
          onMutated={() => {
            if (enabled) appAtomRegistry.refresh(activeAtom);
          }}
        />
      ))}
    </View>
  );
}
