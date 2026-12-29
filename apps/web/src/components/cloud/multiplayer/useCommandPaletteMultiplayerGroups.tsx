import { useNavigate } from "@tanstack/react-router";
import { reconcileCloudAndLocalProjects } from "@t3tools/client-runtime/cloud-projects";
import { isClosedWorkstreamStatus } from "@t3tools/client-runtime/workstreams";
import { createSharedThreadProjectLookup } from "@t3tools/client-runtime/shared-threads";
import { part, plural, useGT } from "gt-react";
import { BookOpenIcon, EyeIcon, LogInIcon, MessageSquareIcon } from "lucide-react";
import { useProjects } from "~/state/entities";
import { RemoteProjectIcon } from "../../ProjectFavicon";
import { useDockyardContext } from "../DockyardOrgSwitcher";
import { DOCKYARD_SIGN_IN_TARGET, useDockyardSignInOffered } from "../DockyardSignInLink";
import {
  ITEM_ICON_CLASS,
  type CommandPaletteActionItem,
  type CommandPaletteGroup,
} from "../../CommandPalette.logic";
import {
  getThreadAccessSnapshot,
  startFollowingPeer,
  stopFollowingPeer,
  useCloudMemories,
  useCloudProjects,
  useFollowingUserId,
  useOnlineOrgPeers,
  useSharedThreads,
  useWorkstreams,
} from "./multiplayerLiveStore";
import { WorkstreamAvatar } from "./WorkstreamAvatar";

export interface CommandPaletteMultiplayerGroups {
  readonly workstreamItems: ReadonlyArray<CommandPaletteActionItem>;
  readonly sharedThreadItems: ReadonlyArray<CommandPaletteActionItem>;
  readonly teammateItems: ReadonlyArray<CommandPaletteActionItem>;
  readonly rootWorkstreamItems: ReadonlyArray<CommandPaletteActionItem>;
  readonly searchGroups: ReadonlyArray<CommandPaletteGroup>;
}

const EMPTY_ITEMS: ReadonlyArray<CommandPaletteActionItem> = [];
const EMPTY_GROUPS: ReadonlyArray<CommandPaletteGroup> = [];
const EMPTY_RESULT: CommandPaletteMultiplayerGroups = {
  workstreamItems: EMPTY_ITEMS,
  sharedThreadItems: EMPTY_ITEMS,
  teammateItems: EMPTY_ITEMS,
  rootWorkstreamItems: EMPTY_ITEMS,
  searchGroups: EMPTY_GROUPS,
};

const ROOT_WORKSTREAM_LIMIT = 6;

export function useCommandPaletteMultiplayerGroups(input: {
  readonly localThreadItems: ReadonlyArray<CommandPaletteActionItem>;
}): CommandPaletteMultiplayerGroups {
  const gt = useGT();
  const navigate = useNavigate();
  const context = useDockyardContext();
  const signInOffered = useDockyardSignInOffered();
  const workstreams = useWorkstreams();
  const cloudProjects = useCloudProjects();
  const cloudMemories = useCloudMemories();
  const localProjects = useProjects();
  const sharedThreads = useSharedThreads();
  const onlinePeers = useOnlineOrgPeers();
  const followingUserId = useFollowingUserId();

  if (context === null) {
    if (!signInOffered) return EMPTY_RESULT;
    const signInItems: ReadonlyArray<CommandPaletteActionItem> = [
      {
        kind: "action",
        value: "dockyard-sign-in",
        title: gt`Sign in to Dockyard 7`,
        description: gt`See workstreams, shared threads, and teammates`,
        descriptionBelow: true,
        searchTerms: ["Dockyard 7", "sign in", "workstream", "shared thread", "teammate", "follow"],
        icon: <LogInIcon className={ITEM_ICON_CLASS} />,
        run: async () => {
          await navigate(DOCKYARD_SIGN_IN_TARGET);
        },
      },
    ];
    return {
      ...EMPTY_RESULT,
      rootWorkstreamItems: signInItems,
      searchGroups: [{ value: "multiplayer:sign-in", label: gt`Workstreams`, items: signInItems }],
    };
  }

  const localThreadIds = new Set<string>();
  for (const item of input.localThreadItems) {
    if (item.threadRef) {
      localThreadIds.add(item.threadRef.threadId);
    }
  }

  const workstreamsById = new Map(workstreams.map((ws) => [ws.id, ws] as const));
  const projectLookup = createSharedThreadProjectLookup(cloudProjects, localProjects);

  const sortedWorkstreams = workstreams.toSorted(
    (left, right) =>
      Number(isClosedWorkstreamStatus(left.status)) -
      Number(isClosedWorkstreamStatus(right.status)),
  );

  const workstreamItems: CommandPaletteActionItem[] = sortedWorkstreams.map((ws) => {
    const isClosed = isClosedWorkstreamStatus(ws.status);
    const statusLabel =
      ws.status === "active"
        ? gt`Active`
        : ws.status === "paused"
          ? gt`Paused`
          : ws.status === "completed"
            ? gt`Completed`
            : gt`Archived`;
    const totalTasks = ws.taskCount ?? 0;
    const doneTasks = ws.doneTaskCount ?? 0;
    const descriptionParts: string[] = [statusLabel];
    if (totalTasks > 0) {
      descriptionParts.push(
        gt`${plural(
          { count: totalTasks },
          {
            one: part`${{ done: doneTasks }}/${{ count: totalTasks }} task`,
            other: part`${{ done: doneTasks }}/${{ count: totalTasks }} tasks`,
          },
        )}`,
      );
    }
    if (ws.teamSlug) {
      descriptionParts.push(`@${ws.teamSlug}`);
    }

    return {
      kind: "action",
      value: `workstream:${ws.id}`,
      title: ws.title,
      description: descriptionParts.join(" · "),
      descriptionBelow: true,
      searchTerms: [
        ws.title,
        ws.goal,
        ws.teamSlug ? `@${ws.teamSlug}` : "",
        ws.status,
        statusLabel,
        "workstream",
      ].filter((term) => term.length > 0),
      icon: <WorkstreamAvatar workstream={ws} size={16} className={ITEM_ICON_CLASS} />,
      ...(isClosed ? { secondary: true } : {}),
      run: async () => {
        await navigate({
          to: "/workstreams/$workstreamId",
          params: { workstreamId: ws.id },
        });
      },
    };
  });

  const sharedThreadItems: CommandPaletteActionItem[] = sharedThreads.flatMap((thread) => {
    if (!thread.environmentId || localThreadIds.has(thread.threadId)) {
      return [];
    }
    const environmentId = thread.environmentId;
    const title = thread.title?.trim() || gt`Shared thread`;
    const roleLabel =
      thread.myRole === "owner"
        ? gt`Owner`
        : thread.myRole === "collaborate"
          ? gt`Can suggest`
          : thread.myRole === "view"
            ? gt`View only`
            : "";
    const resolvedProject = projectLookup.resolve(thread);
    const description = [
      resolvedProject.projectTitle ?? "",
      thread.ownerDisplayName.trim(),
      roleLabel,
    ]
      .filter(Boolean)
      .join(" · ");
    const hasProjectIcon =
      resolvedProject.projectIcon !== null ||
      resolvedProject.projectFaviconDataUrl !== null ||
      resolvedProject.localProject !== null ||
      Boolean(resolvedProject.projectTitle);

    return [
      {
        kind: "action" as const,
        value: `shared-thread:${environmentId}:${thread.threadId}`,
        title,
        description,
        descriptionBelow: true,
        searchTerms: [
          title,
          thread.ownerDisplayName,
          resolvedProject.projectTitle ?? "",
          "shared thread",
        ].filter((term) => term.length > 0),
        icon: hasProjectIcon ? (
          <RemoteProjectIcon
            projectIcon={resolvedProject.projectIcon}
            faviconDataUrl={resolvedProject.projectFaviconDataUrl}
            localProject={resolvedProject.localProject}
            projectTitle={resolvedProject.projectTitle}
            className={ITEM_ICON_CLASS}
          />
        ) : (
          <MessageSquareIcon className={ITEM_ICON_CLASS} />
        ),
        run: async () => {
          await navigate({
            to: "/$environmentId/$threadId",
            params: { environmentId, threadId: thread.threadId },
          });
        },
      },
    ];
  });

  const teammateItems: CommandPaletteActionItem[] = onlinePeers.map((peer) => {
    const isFollowing = followingUserId === peer.userId;
    const peerWorkstream = peer.workstreamId ? workstreamsById.get(peer.workstreamId) : undefined;
    const peerThread = peer.threadId
      ? (getThreadAccessSnapshot(peer.threadId) ?? undefined)
      : undefined;
    const description = peerWorkstream
      ? peerWorkstream.title
      : peerThread?.title?.trim()
        ? peerThread.title.trim()
        : peer.workstreamId
          ? gt`In a workstream`
          : peer.threadId
            ? gt`In a thread`
            : gt`Online`;

    return {
      kind: "action",
      value: `teammate:${peer.userId}`,
      title: isFollowing
        ? gt`Stop following ${{ name: peer.displayName }}`
        : gt`Follow ${{ name: peer.displayName }}`,
      description,
      descriptionBelow: true,
      searchTerms: [peer.displayName, "follow", "online", "teammate"].filter(
        (term) => term.length > 0,
      ),
      icon: <EyeIcon className={ITEM_ICON_CLASS} />,
      run: async () => {
        if (isFollowing) {
          stopFollowingPeer();
        } else {
          startFollowingPeer(peer.userId);
        }
      },
    };
  });

  const reconciledProjects = reconcileCloudAndLocalProjects(cloudProjects, localProjects);
  const cloudProjectItems: CommandPaletteActionItem[] = cloudProjects
    .filter((project) => project.archivedAt === null)
    .map((project) => {
      const localMatches = reconciledProjects.localCheckoutsFor(project.id);
      const descriptionParts: string[] = [];
      if (project.repoFullName) descriptionParts.push(project.repoFullName);
      descriptionParts.push(
        gt`${plural(
          { count: project.checkouts.length },
          {
            one: part`${{ count: project.checkouts.length }} checkout`,
            other: part`${{ count: project.checkouts.length }} checkouts`,
          },
        )}`,
      );
      return {
        kind: "action" as const,
        value: `cloud-project:${project.id}`,
        title: project.title,
        description: descriptionParts.join(" · "),
        descriptionBelow: true,
        searchTerms: [
          project.title,
          project.repoFullName ?? "",
          project.description,
          "cloud project",
          "project",
        ].filter((term) => term.length > 0),
        icon: (
          <RemoteProjectIcon
            projectIcon={project.projectIcon}
            faviconDataUrl={project.faviconDataUrl}
            localProject={localMatches[0] ?? null}
            projectTitle={project.title}
            className={ITEM_ICON_CLASS}
          />
        ),
        run: async () => {
          const firstLocal = localMatches[0];
          await navigate({
            to: "/settings/projects",
            search: firstLocal
              ? {
                  project:
                    firstLocal.repositoryIdentity?.origin?.canonicalKey ??
                    firstLocal.repositoryIdentity?.canonicalKey ??
                    `${firstLocal.environmentId}:${firstLocal.workspaceRoot}`,
                  machine: firstLocal.environmentId,
                  checkout: undefined,
                }
              : { project: undefined, machine: undefined, checkout: undefined },
          });
        },
      };
    });

  const cloudProjectById = new Map(cloudProjects.map((project) => [project.id, project] as const));
  const cloudMemoryItems: CommandPaletteActionItem[] = cloudMemories
    .filter((memory) => memory.archivedAt === null)
    .map((memory) => {
      const project = memory.projectId ? cloudProjectById.get(memory.projectId) : null;
      const scopeLabel =
        memory.scope === "org"
          ? gt`Org`
          : memory.scope === "project"
            ? (project?.title ?? gt`Project`)
            : gt`For ${{
                name: memory.targetUserDisplayName ?? memory.targetUserId ?? gt`teammate`,
              }}`;
      return {
        kind: "action" as const,
        value: `cloud-memory:${memory.id}`,
        title: memory.slug,
        description: `${scopeLabel} · ${memory.summary}`,
        descriptionBelow: true,
        searchTerms: [
          memory.slug,
          memory.summary,
          memory.body,
          memory.authorDisplayName,
          memory.targetUserDisplayName ?? "",
          project?.title ?? "",
          "memory",
          "cloud memory",
        ].filter((term) => term.length > 0),
        icon: <BookOpenIcon className={ITEM_ICON_CLASS} />,
        run: async () => {
          await navigate({
            to: "/settings/threads",
            hash: "cloud-memories",
          });
        },
      };
    });

  const searchGroups: CommandPaletteGroup[] = [];
  if (workstreamItems.length > 0) {
    searchGroups.push({
      value: "multiplayer:workstreams",
      label: gt`Workstreams`,
      items: workstreamItems,
    });
  }
  if (cloudProjectItems.length > 0) {
    searchGroups.push({
      value: "multiplayer:cloud-projects",
      label: gt`Cloud Projects`,
      items: cloudProjectItems,
    });
  }
  if (cloudMemoryItems.length > 0) {
    searchGroups.push({
      value: "multiplayer:cloud-memories",
      label: gt`Cloud Memories`,
      items: cloudMemoryItems,
    });
  }
  if (sharedThreadItems.length > 0) {
    searchGroups.push({
      value: "multiplayer:shared-threads",
      label: gt`Shared Threads`,
      items: sharedThreadItems,
    });
  }
  if (teammateItems.length > 0) {
    searchGroups.push({
      value: "multiplayer:teammates",
      label: gt`Online Teammates`,
      items: teammateItems,
    });
  }

  const rootWorkstreamItems = workstreamItems
    .filter((item) => !item.secondary)
    .slice(0, ROOT_WORKSTREAM_LIMIT);

  return {
    workstreamItems,
    sharedThreadItems,
    teammateItems,
    rootWorkstreamItems,
    searchGroups,
  };
}
