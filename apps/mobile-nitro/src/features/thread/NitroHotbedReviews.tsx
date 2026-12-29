import { useAtomValue } from "@effect/atom-react";
import { findHotbedPreviewTab } from "@t3tools/client-runtime/hotbed-commands";
import {
  canonicalHotbedRepoFromHostAndSlug,
  formatHotbedReviewLocation,
  hotbedFindingDecisionLabel,
  hotbedReviewCountsSummary,
  hotbedReviewExternalUrl,
  hotbedReviewTriageSummary,
  matchHotbedReviewToSubagent,
  sortHotbedFindings,
  sortHotbedReviews,
} from "@t3tools/client-runtime/hotbed-reviews";
import { isAtomCommandInterrupted, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { HotbedReview, HotbedReviewsResult } from "@t3tools/contracts/hotbed";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { useCallback, useState } from "react";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { openUrl } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
import { previewEnvironment, useThreadServerBrowserTabs } from "../../state/preview.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { environmentServerConfigsAtom } from "../../state/threadList.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";

const IDLE_HOTBED_REVIEWS_ATOM = Atom.make(AsyncResult.initial<HotbedReviewsResult, never>()).pipe(
  Atom.withLabel("mobile-nitro:hotbed-reviews:idle"),
);

function useOpenNitroHotbedUrl(environmentId: EnvironmentId, threadId: ThreadId | null) {
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const theme = useTheme();
  const serverBrowserEnabled = useAtomValue(
    environmentServerConfigsAtom,
    (configs) => configs.get(environmentId)?.environment.capabilities.serverBrowser === true,
  );
  const canOpenPreview = useAtomValue(previewEnvironment.open.permissionAtom(environmentId));
  const { tabs: serverBrowserTabs } = useThreadServerBrowserTabs({
    environmentId,
    threadId: threadId ?? ("" as ThreadId),
    enabled: threadId !== null && serverBrowserEnabled && canOpenPreview,
  });

  return useCallback(
    async (url: string) => {
      if (threadId === null || !serverBrowserEnabled || !canOpenPreview) {
        openUrl(url);
        return;
      }
      const existingTab = findHotbedPreviewTab(serverBrowserTabs, url);
      if (existingTab !== null) {
        navigation.push("ThreadBrowserPreview", {
          environmentId,
          threadId,
          tabId: existingTab.tabId,
        });
        return;
      }
      const result = await runAtomCommand(
        appAtomRegistry,
        previewEnvironment.open,
        {
          environmentId,
          input: {
            threadId,
            url,
            runtime: "server",
            presentation: "embedded",
            colorScheme: theme.appearance,
          },
        },
        { reportFailure: false },
      );
      if (result._tag === "Success") {
        navigation.push("ThreadBrowserPreview", {
          environmentId,
          threadId,
          tabId: result.value.tabId,
        });
        return;
      }
      if (!isAtomCommandInterrupted(result)) {
        openUrl(url);
      }
    },
    [
      canOpenPreview,
      environmentId,
      navigation,
      serverBrowserEnabled,
      serverBrowserTabs,
      theme.appearance,
      threadId,
    ],
  );
}

function NitroHotbedReviewExpandableCard(props: {
  readonly review: HotbedReview;
  readonly compact?: boolean;
  readonly onOpenUrl: (url: string) => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const [expanded, setExpanded] = useState(false);
  const url = hotbedReviewExternalUrl(props.review);
  const countsSummary = hotbedReviewCountsSummary(props.review, m);
  const triageSummary = hotbedReviewTriageSummary(props.review, m);
  const findings = sortHotbedFindings(props.review.findings);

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
            <Text fontSize={12} fontWeight="medium" color={theme.foreground} numberOfLines={1}>
              {props.compact
                ? `#${props.review.id} · ${countsSummary}`
                : `#${props.review.id} ${props.review.title}`}
            </Text>
            <Text fontSize={11} color={theme.muted} numberOfLines={1}>
              {props.compact
                ? (triageSummary ?? props.review.title)
                : [countsSummary, triageSummary].filter(Boolean).join(" · ")}
            </Text>
          </View>
          <Icon name={expanded ? "chevron.down" : "chevron.right"} size={11} color={theme.muted} />
        </Pressable>
        {url ? (
          <Pressable
            onPress={() => props.onOpenUrl(url)}
            layout={{ minHeight: 36, minWidth: 36, alignItems: "center", justifyContent: "center" }}
          >
            <Icon name="arrow.up.right" size={12} color={theme.muted} />
          </Pressable>
        ) : null}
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
            return (
              <View key={finding.id} layout={{ gap: 2, paddingTop: 4 }}>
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
                    {hotbedFindingDecisionLabel(finding.decision, m)}
                  </Text>
                </View>
                {loc ? (
                  <Text fontSize={11} color={theme.muted} numberOfLines={1}>
                    {formatHotbedReviewLocation(loc)}
                  </Text>
                ) : null}
              </View>
            );
          })}
          {url ? (
            <Pressable
              onPress={() => props.onOpenUrl(url)}
              layout={{
                flexDirection: "row",
                alignItems: "center",
                alignSelf: "flex-end",
                gap: 4,
                paddingVertical: 4,
              }}
            >
              <Text fontSize={12} fontWeight="medium" color={theme.foreground}>
                {m(msg("Open in Hotbed"))}
              </Text>
              <Icon name="arrow.up.right" size={11} color={theme.foreground} />
            </Pressable>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

export function NitroSubagentHotbedReviewCard(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly childThreadId: string | null | undefined;
  readonly subagentTitle: string | null | undefined;
  readonly startedAtMs: number | null;
  readonly completedAtMs: number | null;
}) {
  const supportsHotbed = useAtomValue(
    environmentServerConfigsAtom,
    (configs) => configs.get(props.environmentId)?.environment.capabilities.hotbedCommands === true,
  );
  if (!supportsHotbed) return null;
  return <NitroSubagentHotbedReviewCardInner {...props} />;
}

function NitroSubagentHotbedReviewCardInner(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly childThreadId: string | null | undefined;
  readonly subagentTitle: string | null | undefined;
  readonly startedAtMs: number | null;
  readonly completedAtMs: number | null;
}) {
  const result = useAtomValue(
    serverEnvironment.hotbedThreadReviews({
      environmentId: props.environmentId,
      input: { threadId: props.threadId },
    }),
  );
  const openHotbedUrl = useOpenNitroHotbedUrl(props.environmentId, props.threadId);
  const reviews = Option.getOrNull(AsyncResult.value(result))?.reviews ?? [];
  const review = matchHotbedReviewToSubagent(reviews, props.childThreadId, props.subagentTitle, {
    startedAtMs: props.startedAtMs,
    completedAtMs: props.completedAtMs,
  });
  if (review === null) return null;
  return (
    <NitroHotbedReviewExpandableCard
      review={review}
      compact
      onOpenUrl={(url) => void openHotbedUrl(url)}
    />
  );
}

export function NitroPullRequestHotbedReviewsSection(props: {
  readonly environmentId: EnvironmentId;
  readonly host: string | undefined;
  readonly repository: string;
  readonly headRepository?: string | null | undefined;
  readonly headBranch: string;
}) {
  const theme = useTheme();
  const m = useMessages();
  const supportsHotbed = useAtomValue(
    environmentServerConfigsAtom,
    (configs) => configs.get(props.environmentId)?.environment.capabilities.hotbedCommands === true,
  );
  const repo = canonicalHotbedRepoFromHostAndSlug(
    props.host ?? "github.com",
    props.headRepository ?? props.repository,
  );
  const enabled = supportsHotbed && repo !== null && props.headBranch.trim().length > 0;
  const result = useAtomValue(
    enabled
      ? serverEnvironment.hotbedPullRequestReviews({
          environmentId: props.environmentId,
          input: { repo, branch: props.headBranch },
        })
      : IDLE_HOTBED_REVIEWS_ATOM,
  );
  const reviews = enabled
    ? sortHotbedReviews(Option.getOrNull(AsyncResult.value(result))?.reviews ?? [])
    : [];
  if (reviews.length === 0) return null;

  return (
    <View
      layout={{ marginTop: 12, paddingHorizontal: 14, paddingVertical: 10, borderWidth: 1, gap: 4 }}
      style={{ background: theme.groupedCard, borderColor: theme.border, cornerRadius: 12 }}
    >
      <Text fontSize={12} fontWeight="bold" color={theme.muted}>
        {m(msg("Hotbed reviews"))}
      </Text>
      {reviews.map((review) => (
        <NitroHotbedReviewExpandableCard
          key={review.id}
          review={review}
          onOpenUrl={(url) => openUrl(url)}
        />
      ))}
    </View>
  );
}
