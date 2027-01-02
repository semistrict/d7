import { useAtomValue } from "@effect/atom-react";
import { selectProjectGroupingSettings } from "@t3tools/client-runtime/state/project-grouping";
import { resolvePersistentAgentAvatarSeed } from "@t3tools/shared/persistentAgentAvatar";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ThreadContextRecord } from "@t3tools/contracts/composerContext";
import { MessagesSquareIcon } from "lucide-react";
import { useGT } from "gt-react";

import { useClientSettings } from "~/hooks/useSettings";
import { useProjectIconFallbacks } from "~/state/projects";
import { textDirection } from "~/textDirection";
import { useProject } from "~/state/entities";
import { orchestrationEnvironment } from "~/state/orchestration";
import { useEnvironmentQuery } from "~/state/query";
import { environmentThreadShells } from "~/state/threads";
import { ContextChip, ContextChipLabel } from "./ContextChip";
import { ThreadLink } from "./entityLinks/EntityLink";
import { PersistentAgentAvatar } from "./PersistentAgentAvatar";
import { ProjectFavicon } from "./ProjectFavicon";

const selectShellTitle = (shell: EnvironmentThreadShell | null) =>
  shell === null ? null : shell.title.trim();
const selectShellProjectId = (shell: EnvironmentThreadShell | null) =>
  shell === null ? null : shell.projectId;

export function ThreadContextChip(props: {
  record: Pick<ThreadContextRecord, "environmentId" | "threadId" | "title">;
  projectId?: ProjectId | null;
  copyMarkdown?: string;
  unreadable?: boolean;
}) {
  const gt = useGT();
  const { environmentId, threadId } = props.record;
  const threadRef = { environmentId, threadId };
  const shellAtom = environmentThreadShells.quietThreadShellAtom(threadRef);
  const shellTitle = useAtomValue(shellAtom, selectShellTitle);
  const shellProjectId = useAtomValue(shellAtom, selectShellProjectId);
  const persistentAgentSeed = useAtomValue(shellAtom, (shell: EnvironmentThreadShell | null) =>
    shell?.persistentIdentity != null ? resolvePersistentAgentAvatarSeed(shell) : null,
  );
  const lookup = useEnvironmentQuery(
    shellTitle === null && props.projectId === undefined
      ? orchestrationEnvironment.threadLinkMetadata({
          environmentId,
          input: { threadIds: [threadId] },
        })
      : null,
  );
  const metadata = lookup.data?.[threadId];
  const projectId = shellProjectId ?? props.projectId ?? metadata?.projectId;
  const project = useProject(projectId ? scopeProjectRef(environmentId, projectId) : null);
  const groupingSettings = useClientSettings(selectProjectGroupingSettings);
  const iconFallbacks = useProjectIconFallbacks(project, groupingSettings);
  const title = shellTitle || metadata?.title.trim() || props.record.title;
  return (
    <ThreadLink
      environmentId={environmentId}
      threadId={threadId}
      title={title}
      projectId={projectId}
      unreadable={props.unreadable === true}
      render={
        <ContextChip
          kind="thread"
          {...(props.unreadable ? { state: "invalid" as const } : {})}
          render={<ThreadLink environmentId={environmentId} threadId={threadId} preview={false} />}
          aria-label={gt`Thread, ${{ title }}`}
          data-markdown-copy={props.copyMarkdown}
          className="no-underline"
        >
          {persistentAgentSeed !== null ? (
            <PersistentAgentAvatar
              seed={persistentAgentSeed}
              size={14}
              className="self-center rounded-xs"
            />
          ) : project ? (
            <ProjectFavicon
              project={project}
              fallbackProjects={iconFallbacks}
              className="size-[1em] self-center"
            />
          ) : (
            <MessagesSquareIcon />
          )}
          <ContextChipLabel dir={textDirection(title)}>{title}</ContextChipLabel>
        </ContextChip>
      }
    />
  );
}
