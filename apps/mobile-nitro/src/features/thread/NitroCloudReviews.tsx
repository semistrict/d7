import { useAtomValue } from "@effect/atom-react";
import {
  canonicalReviewRepoFromHostAndSlug,
  cloudFindingDecisionLabel,
  cloudReviewCountsSummary,
  cloudReviewStateLabel,
  cloudReviewTriageSummary,
  cloudReviewVerdictLabel,
  formatCloudReviewLocation,
  matchCloudReviewToSubagent,
  sortCloudFindings,
  sortCloudReviews,
} from "@t3tools/client-runtime/cloud-reviews";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { cloudProjectRepoInfoFromIdentity } from "@t3tools/contracts/cloudProjects";
import type {
  CloudFindingQuickAction,
  CloudReview,
  CloudReviewDetailResult,
  CloudReviewsResult,
  CloudReviewSubmissionVerdict,
} from "@t3tools/contracts/cloudReviews";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { useCallback, useState } from "react";
import { Text, TextInput, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { environmentServerConfigsAtom } from "../../state/threadList.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";

const IDLE_CLOUD_REVIEWS_ATOM = Atom.make(AsyncResult.initial<CloudReviewsResult, never>()).pipe(
  Atom.withLabel("mobile-nitro:cloud-reviews:idle"),
);

const IDLE_CLOUD_REVIEW_DETAIL_ATOM = Atom.make(
  AsyncResult.initial<CloudReviewDetailResult, never>(),
).pipe(Atom.withLabel("mobile-nitro:cloud-review-detail:idle"));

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
  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [verdict, setVerdict] = useState<CloudReviewSubmissionVerdict>("comment");
  const [commentDraft, setCommentDraft] = useState("");
  const [draftNonce, setDraftNonce] = useState(0);
  const canOperate = useAtomValue(
    serverEnvironment.triageCloudReview.permissionAtom(props.environmentId),
  );

  const detailAtom = expanded
    ? serverEnvironment.cloudReviewDetail({
        environmentId: props.environmentId,
        input: { reviewId: props.review.id, orgId: props.review.orgId },
      })
    : IDLE_CLOUD_REVIEW_DETAIL_ATOM;
  const detailResult = useAtomValue(detailAtom);
  const detail = expanded
    ? (Option.getOrNull(AsyncResult.value(detailResult))?.review ?? null)
    : null;

  const activeReview = detail ?? props.review;
  const countsSummary = cloudReviewCountsSummary(activeReview, m);
  const triageSummary = cloudReviewTriageSummary(activeReview, m);
  const findings = sortCloudFindings(activeReview.findings);
  const responses = detail?.responses ?? [];
  const walkthroughSteps = detail?.walkthrough?.steps ?? [];

  const handleQuickAction = useCallback(
    async (findingId: number, quickAction: CloudFindingQuickAction) => {
      if (busy) return;
      setErrorText(null);
      setBusy(true);
      const result = await runAtomCommand(
        appAtomRegistry,
        serverEnvironment.triageCloudReview,
        {
          environmentId: props.environmentId,
          input: {
            reviewId: activeReview.id,
            orgId: activeReview.orgId,
            findingIds: [findingId],
            quickAction,
          },
        },
        { reportFailure: false },
      );
      setBusy(false);
      if (result._tag === "Success") {
        if (expanded) appAtomRegistry.refresh(detailAtom);
        props.onMutated?.();
      } else if (!isAtomCommandInterrupted(result)) {
        setErrorText(
          errorDisplayMessage(squashAtomCommandFailure(result), m) ??
            m(msg("Could not update finding.")),
        );
      }
    },
    [activeReview.id, activeReview.orgId, busy, detailAtom, expanded, m, props],
  );

  const handleReopen = useCallback(
    async (findingId: number) => {
      if (busy) return;
      setErrorText(null);
      setBusy(true);
      const result = await runAtomCommand(
        appAtomRegistry,
        serverEnvironment.triageCloudReview,
        {
          environmentId: props.environmentId,
          input: {
            reviewId: activeReview.id,
            orgId: activeReview.orgId,
            findingIds: [findingId],
            decision: "open",
          },
        },
        { reportFailure: false },
      );
      setBusy(false);
      if (result._tag === "Success") {
        if (expanded) appAtomRegistry.refresh(detailAtom);
        props.onMutated?.();
      } else if (!isAtomCommandInterrupted(result)) {
        setErrorText(
          errorDisplayMessage(squashAtomCommandFailure(result), m) ??
            m(msg("Could not reopen finding.")),
        );
      }
    },
    [activeReview.id, activeReview.orgId, busy, detailAtom, expanded, m, props],
  );

  const handleSubmitReview = useCallback(async () => {
    if (busy) return;
    const trimmed = commentDraft.trim();
    if (verdict === "comment" && !trimmed) return;
    setErrorText(null);
    setBusy(true);
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.submitCloudReview,
      {
        environmentId: props.environmentId,
        input: {
          reviewId: activeReview.id,
          orgId: activeReview.orgId,
          verdict,
          ...(trimmed ? { comment: trimmed } : {}),
        },
      },
      { reportFailure: false },
    );
    setBusy(false);
    if (result._tag === "Success") {
      setCommentDraft("");
      setDraftNonce((n) => n + 1);
      if (expanded) appAtomRegistry.refresh(detailAtom);
      props.onMutated?.();
    } else if (!isAtomCommandInterrupted(result)) {
      setErrorText(
        errorDisplayMessage(squashAtomCommandFailure(result), m) ??
          m(msg("Could not submit review feedback.")),
      );
    }
  }, [
    activeReview.id,
    activeReview.orgId,
    busy,
    commentDraft,
    detailAtom,
    expanded,
    m,
    props,
    verdict,
  ]);

  const handleLifecycle = useCallback(
    async (action: "close" | "reopen" | "cancel") => {
      if (busy) return;
      setErrorText(null);
      setBusy(true);
      const result = await runAtomCommand(
        appAtomRegistry,
        serverEnvironment.lifecycleCloudReview,
        {
          environmentId: props.environmentId,
          input: {
            reviewId: activeReview.id,
            orgId: activeReview.orgId,
            action,
          },
        },
        { reportFailure: false },
      );
      setBusy(false);
      if (result._tag === "Success") {
        if (expanded) appAtomRegistry.refresh(detailAtom);
        props.onMutated?.();
      } else if (!isAtomCommandInterrupted(result)) {
        setErrorText(
          errorDisplayMessage(squashAtomCommandFailure(result), m) ??
            m(msg("Could not update review state.")),
        );
      }
    },
    [activeReview.id, activeReview.orgId, busy, detailAtom, expanded, m, props],
  );

  const isClosedOrCancelled = activeReview.state === "closed" || activeReview.state === "cancelled";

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
              activeReview.state === "closed"
                ? theme.done
                : activeReview.state === "failed"
                  ? theme.danger
                  : activeReview.state === "in_progress"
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
                ? `#${activeReview.number} · ${countsSummary}`
                : `#${activeReview.number} ${activeReview.title}`}
            </Text>
            <Text fontSize={11} color={theme.muted} numberOfLines={1}>
              {props.compact
                ? (triageSummary ?? activeReview.title)
                : [
                    cloudReviewStateLabel(activeReview.state, m),
                    countsSummary,
                    triageSummary,
                    props.showBranchTag ? activeReview.branch : null,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
            </Text>
          </View>
          <Icon name={expanded ? "chevron.down" : "chevron.right"} size={11} color={theme.muted} />
        </Pressable>
      </View>
      {expanded ? (
        <View layout={{ gap: 8, paddingTop: 6 }}>
          {activeReview.summary ? (
            <Text fontSize={12} color={theme.muted}>
              {activeReview.summary}
            </Text>
          ) : null}
          {errorText ? (
            <Text fontSize={11} color={theme.danger}>
              {errorText}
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
                    {`#${finding.id} ${finding.title}`}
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
                {loc?.excerpt ? (
                  <View
                    layout={{ paddingHorizontal: 8, paddingVertical: 4 }}
                    style={{ background: theme.subtle, cornerRadius: 6 }}
                  >
                    <Text fontSize={10} color={theme.muted} numberOfLines={6}>
                      {loc.excerpt}
                    </Text>
                  </View>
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
                          disabled={busy}
                          onPress={() => void handleQuickAction(finding.id, "verify")}
                          layout={{ paddingHorizontal: 8, paddingVertical: 4, borderWidth: 1 }}
                          style={{ borderColor: theme.border, cornerRadius: 6 }}
                        >
                          <Text fontSize={11} fontWeight="medium" color={theme.foreground}>
                            {m(msg("Verify"))}
                          </Text>
                        </Pressable>
                        <Pressable
                          disabled={busy}
                          onPress={() => void handleQuickAction(finding.id, "fix_if_verified")}
                          layout={{ paddingHorizontal: 8, paddingVertical: 4, borderWidth: 1 }}
                          style={{ borderColor: theme.border, cornerRadius: 6 }}
                        >
                          <Text fontSize={11} fontWeight="medium" color={theme.foreground}>
                            {m(msg("Fix if verified"))}
                          </Text>
                        </Pressable>
                        <Pressable
                          disabled={busy}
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
                        disabled={busy}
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

          {walkthroughSteps.length > 0 ? (
            <View layout={{ gap: 4, paddingTop: 4 }}>
              <Text fontSize={11} fontWeight="medium" color={theme.muted}>
                {m(msg`Walkthrough (${{ count: walkthroughSteps.length }})`)}
              </Text>
              {walkthroughSteps.map((step) => (
                <View key={step.index} layout={{ gap: 2 }}>
                  <Text fontSize={11} fontWeight="medium" color={theme.foreground}>
                    {`${step.index}. ${step.title}`}
                  </Text>
                  {step.narrative ? (
                    <Text fontSize={11} color={theme.muted} numberOfLines={3}>
                      {step.narrative}
                    </Text>
                  ) : null}
                </View>
              ))}
            </View>
          ) : null}

          {responses.length > 0 ? (
            <View layout={{ gap: 4, paddingTop: 4 }}>
              <Text fontSize={11} fontWeight="medium" color={theme.muted}>
                {m(msg`Discussion (${{ count: responses.length }})`)}
              </Text>
              {responses.map((entry) => (
                <View
                  key={entry.id}
                  layout={{ gap: 2, paddingHorizontal: 8, paddingVertical: 4 }}
                  style={{ background: theme.subtle, cornerRadius: 6 }}
                >
                  <Text fontSize={10} color={theme.muted}>
                    {[
                      entry.actorDisplayName ??
                        entry.actorModel ??
                        (entry.actorKind === "user" ? m(msg("User")) : m(msg("Agent"))),
                      entry.verdict ? cloudReviewVerdictLabel(entry.verdict, m) : null,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </Text>
                  <Text fontSize={11} color={theme.foreground}>
                    {entry.body}
                  </Text>
                </View>
              ))}
            </View>
          ) : null}

          {canOperate ? (
            <View layout={{ gap: 6, paddingTop: 4 }}>
              <View
                layout={{ paddingHorizontal: 8, paddingVertical: 6, borderWidth: 1 }}
                style={{
                  background: theme.groupedCard,
                  borderColor: theme.border,
                  cornerRadius: 8,
                }}
              >
                <TextInput
                  key={draftNonce}
                  multiline
                  defaultValue=""
                  placeholder={m(msg("Write review feedback…"))}
                  onTextChanged={(change) => setCommentDraft(change.text)}
                  layout={{ minHeight: 52, maxHeight: 140 }}
                />
              </View>
              <View
                layout={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}
              >
                {(["comment", "request_changes", "approve"] as const).map((option) => (
                  <Pressable
                    key={option}
                    onPress={() => setVerdict(option)}
                    layout={{ paddingHorizontal: 8, paddingVertical: 4, borderWidth: 1 }}
                    style={{
                      borderColor: verdict === option ? theme.foreground : theme.border,
                      background: verdict === option ? theme.subtle : undefined,
                      cornerRadius: 6,
                    }}
                  >
                    <Text fontSize={11} fontWeight="medium" color={theme.foreground}>
                      {cloudReviewVerdictLabel(option, m)}
                    </Text>
                  </Pressable>
                ))}
                <Pressable
                  disabled={busy || (verdict === "comment" && commentDraft.trim().length === 0)}
                  onPress={() => void handleSubmitReview()}
                  layout={{ paddingHorizontal: 10, paddingVertical: 4 }}
                  style={{ background: theme.primary, cornerRadius: 6 }}
                >
                  <Text fontSize={11} fontWeight="medium" color={theme.primaryForeground}>
                    {m(msg("Submit"))}
                  </Text>
                </Pressable>
              </View>
              <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                {isClosedOrCancelled ? (
                  <Pressable
                    disabled={busy}
                    onPress={() => void handleLifecycle("reopen")}
                    layout={{ paddingHorizontal: 8, paddingVertical: 4, borderWidth: 1 }}
                    style={{ borderColor: theme.border, cornerRadius: 6 }}
                  >
                    <Text fontSize={11} fontWeight="medium" color={theme.foreground}>
                      {m(msg("Reopen review"))}
                    </Text>
                  </Pressable>
                ) : (
                  <>
                    <Pressable
                      disabled={busy}
                      onPress={() => void handleLifecycle("close")}
                      layout={{ paddingHorizontal: 8, paddingVertical: 4, borderWidth: 1 }}
                      style={{ borderColor: theme.border, cornerRadius: 6 }}
                    >
                      <Text fontSize={11} fontWeight="medium" color={theme.foreground}>
                        {m(msg("Close review"))}
                      </Text>
                    </Pressable>
                    <Pressable
                      disabled={busy}
                      onPress={() => void handleLifecycle("cancel")}
                      layout={{ paddingHorizontal: 8, paddingVertical: 4, borderWidth: 1 }}
                      style={{ borderColor: theme.border, cornerRadius: 6 }}
                    >
                      <Text fontSize={11} color={theme.muted}>
                        {m(msg("Cancel review"))}
                      </Text>
                    </Pressable>
                  </>
                )}
              </View>
            </View>
          ) : null}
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

export function NitroProjectCloudReviewsSection(props: { readonly member: EnvironmentProject }) {
  const m = useMessages();
  const supportsCloudReviews = useAtomValue(
    environmentServerConfigsAtom,
    (configs) =>
      configs.get(props.member.environmentId)?.environment.capabilities.cloudReviews === true,
  );
  const repoInfo = cloudProjectRepoInfoFromIdentity(props.member.repositoryIdentity);
  const repo = repoInfo.repoCanonicalKey ?? repoInfo.repoFullName ?? repoInfo.remoteUrl;
  const enabled = supportsCloudReviews && repo !== null;
  const activeAtom = enabled
    ? serverEnvironment.cloudReviewsList({
        environmentId: props.member.environmentId,
        input: { repo, limit: 20 },
      })
    : IDLE_CLOUD_REVIEWS_ATOM;
  const result = useAtomValue(activeAtom);
  const reviews = enabled
    ? sortCloudReviews(Option.getOrNull(AsyncResult.value(result))?.reviews ?? [])
    : [];
  if (reviews.length === 0) return null;

  return (
    <GroupedSection title={m(msg("Cloud reviews"))}>
      <View layout={{ paddingHorizontal: 14, paddingVertical: 6 }}>
        {reviews.map((review) => (
          <NitroCloudReviewExpandableCard
            key={review.id}
            environmentId={props.member.environmentId}
            review={review}
            showBranchTag
            onMutated={() => {
              if (enabled) appAtomRegistry.refresh(activeAtom);
            }}
          />
        ))}
      </View>
    </GroupedSection>
  );
}
