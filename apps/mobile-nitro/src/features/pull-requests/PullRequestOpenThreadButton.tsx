import { useAtomValue } from "@effect/atom-react";
import {
  findLinkedThreadsForPullRequest,
  type PullRequestLinkedThreadMatch,
  type PullRequestLookupTarget,
} from "@t3tools/client-runtime/thread-pull-requests";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Text } from "nitro-ui-renderer";

import { m as mNow } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { environmentProjects, environmentThreadShells } from "../../state/threads.ts";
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
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const threads = useAtomValue(environmentThreadShells.quietThreadShellsAtom);
  const hiddenKeys = useAtomValue(environmentThreadShells.hiddenThreadKeysAtom);
  const hidingAnywhere = useAtomValue(environmentThreadShells.anyEnvironmentHidingAtom);
  const projects = useAtomValue(environmentProjects.projectsAtom);

  const matches = findLinkedThreadsForPullRequest(threads, target, {
    excludeThreadId,
    hiddenThreadKeys: hiddenKeys,
    hidingAnywhere,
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
    navigation.push("Thread", {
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

  return (
    <Pressable layout={BUTTON_LAYOUT} onPress={handlePress}>
      <Icon name="bubble.left.and.text.bubble.right" size={13} color={theme.secondary} />
      {matches.length > 1 ? (
        <Text fontSize={11} color={theme.secondary}>
          {String(matches.length)}
        </Text>
      ) : null}
    </Pressable>
  );
}
