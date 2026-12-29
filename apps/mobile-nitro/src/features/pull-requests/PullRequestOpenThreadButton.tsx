import { useAtomValue } from "@effect/atom-react";
import {
  findLinkedThreadsForPullRequest,
  type PullRequestLinkedThreadMatch,
  type PullRequestLookupTarget,
} from "@t3tools/client-runtime/thread-pull-requests";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { msg, part, plural } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Text } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { selectSplitDetail, useSplitRole } from "../../navigation/splitView.ts";
import type { DetailRoutes } from "../../routes.ts";
import { environmentProjects, quietVisibleThreadShellsAtom } from "../../state/threads.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { chooseOption } from "../../ui/uikit.ts";

const BUTTON_LAYOUT = {
  flexDirection: "row" as const,
  alignItems: "center" as const,
  gap: 3,
  paddingHorizontal: 5,
  paddingVertical: 3,
  flexShrink: 0,
};

export interface PullRequestOpenThreadButtonProps {
  readonly target: PullRequestLookupTarget;
  readonly excludeThreadId?: string | null | undefined;
}

/**
 * Common action rendered alongside pull requests to jump directly to the corresponding thread
 * (or choose one when multiple threads link the same pull request).
 */
export function PullRequestOpenThreadButton({
  target,
  excludeThreadId,
}: PullRequestOpenThreadButtonProps) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const splitRole = useSplitRole();
  const threads = useAtomValue(quietVisibleThreadShellsAtom);
  const projects = useAtomValue(environmentProjects.projectsAtom);

  const matches = findLinkedThreadsForPullRequest(threads, target, {
    excludeThreadId,
  });

  if (matches.length === 0) return null;

  const openMatch = (match: PullRequestLinkedThreadMatch) => {
    const shell = threads.find(
      (candidate) =>
        candidate.environmentId === match.environmentId && candidate.id === match.threadId,
    );
    const subtitle =
      (shell
        ? projects.find(
            (project) =>
              project.environmentId === match.environmentId && project.id === shell.projectId,
          )?.title
        : undefined) ?? mNow(msg("Project"));
    selectSplitDetail<DetailRoutes, "Thread">(navigation, splitRole, "Thread", {
      environmentId: match.environmentId as EnvironmentId,
      threadId: match.threadId as ThreadId,
      title: match.title || mNow(msg("Untitled thread")),
      subtitle,
    });
  };

  const handlePress = () => {
    if (matches.length === 1) {
      openMatch(matches[0]!);
      return;
    }
    void chooseOption(
      mNow(msg("Open thread")),
      matches.map((match) => ({ title: match.title, selected: false })),
    ).then((index) => {
      const selected = index === null ? undefined : matches[index];
      if (selected) openMatch(selected);
    });
  };

  const count = matches.length;
  const accessibilityTitle =
    count === 1
      ? m(msg`Open thread: ${{ title: matches[0]!.title }}`)
      : m(
          msg`${plural(
            { count },
            {
              one: part`Open ${{ count }} linked thread`,
              other: part`Open ${{ count }} linked threads`,
            },
          )}`,
        );

  return (
    <Pressable layout={BUTTON_LAYOUT} accessibilityTitle={accessibilityTitle} onPress={handlePress}>
      <Icon name="bubble.left.and.text.bubble.right" size={13} color={theme.secondary} />
      {count > 1 ? (
        <Text fontSize={11} color={theme.secondary}>
          {String(count)}
        </Text>
      ) : null}
    </Pressable>
  );
}
