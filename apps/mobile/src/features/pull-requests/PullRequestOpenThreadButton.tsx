import { useAtomValue } from "@effect/atom-react";
import {
  findLinkedThreadsForPullRequest,
  type PullRequestLinkedThreadMatch,
  type PullRequestLookupTarget,
} from "@t3tools/client-runtime/thread-pull-requests";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { part, plural, useGT } from "gt-react-native";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Menu } from "../../components/ui/Menu";
import { cn } from "../../lib/cn";
import { environmentThreadShells } from "../../state/threads";
import { useOpenThread } from "../threads/thread-inspector-navigation";

export interface PullRequestOpenThreadButtonProps {
  readonly target: PullRequestLookupTarget;
  readonly excludeThreadId?: string | null | undefined;
  readonly tintColorClassName?: string | undefined;
  readonly textClassName?: string | undefined;
}

/**
 * Common action rendered alongside pull requests to jump directly to the corresponding thread
 * (or pick one when multiple threads link the same pull request).
 */
export function PullRequestOpenThreadButton({
  target,
  excludeThreadId,
  tintColorClassName = "accent-foreground-muted",
  textClassName = "text-foreground-muted",
}: PullRequestOpenThreadButtonProps) {
  const gt = useGT();
  const openThread = useOpenThread();
  const threads = useAtomValue(environmentThreadShells.threadShellsAtom);
  const hiddenKeys = useAtomValue(environmentThreadShells.hiddenThreadKeysAtom);
  const hidingAnywhere = useAtomValue(environmentThreadShells.anyEnvironmentHidingAtom);

  const matches = findLinkedThreadsForPullRequest(threads, target, {
    excludeThreadId,
    hiddenThreadKeys: hiddenKeys,
    hidingAnywhere,
  });

  if (matches.length === 0) return null;

  const openMatch = (match: PullRequestLinkedThreadMatch) => {
    openThread({
      environmentId: match.environmentId as EnvironmentId,
      threadId: match.threadId as ThreadId,
    });
  };

  if (matches.length === 1) {
    const match = matches[0]!;
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`Open thread: ${{ title: match.title }}`}
        hitSlop={6}
        onPress={(event) => {
          event.stopPropagation();
          openMatch(match);
        }}
        className="shrink-0 flex-row items-center gap-1 rounded-md px-1.5 py-0.5 active:opacity-70"
      >
        <SymbolView
          name="bubble.left.and.bubble.right"
          size={13}
          tintColorClassName={tintColorClassName}
        />
      </Pressable>
    );
  }

  const count = matches.length;
  return (
    <Menu
      title={gt`Open thread`}
      actions={matches.map((match) => ({
        id: `${match.environmentId}\u0000${match.threadId}`,
        title: match.title,
      }))}
      onPressAction={({ nativeEvent }) => {
        const selected = matches.find(
          (match) => `${match.environmentId}\u0000${match.threadId}` === nativeEvent.event,
        );
        if (selected) openMatch(selected);
      }}
    >
      <View
        accessibilityRole="button"
        accessibilityLabel={gt`${plural(
          { count },
          {
            one: part`Open ${{ count }} linked thread`,
            other: part`Open ${{ count }} linked threads`,
          },
        )}`}
        className="shrink-0 flex-row items-center gap-1 rounded-md px-1.5 py-0.5"
      >
        <SymbolView
          name="bubble.left.and.bubble.right"
          size={13}
          tintColorClassName={tintColorClassName}
        />
        <Text className={cn("text-2xs tabular-nums", textClassName)}>{count}</Text>
      </View>
    </Menu>
  );
}
