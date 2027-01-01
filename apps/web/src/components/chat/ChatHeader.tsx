import { formatThreadLink } from "@t3tools/shared/threadLinks";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { PersistentThreadIdentity } from "@t3tools/contracts/orchestrationV2";
import { contextMenuSourceOf } from "~/contextMenuSource";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  resolveProjectDisplayTitle,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { T, useGT, useMessages, Var } from "gt-react";
import { scratchProjectDefaultLabel } from "@t3tools/client-runtime/state/scratch-project-title";
import { ChevronDownIcon } from "lucide-react";
import {
  memo,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { flushSync } from "react-dom";
import { isTrailingDoubleClick } from "../Sidebar.logic";
import { Badge } from "../ui/badge";
import { MiddleTruncate } from "../ui/middle-truncate";
import { toastManager } from "../ui/toast";
import { useThreadActionMenu } from "~/hooks/useThreadActionMenu";
import { readLocalApi } from "~/localApi";
import { useProjects } from "../../state/entities";
import { useEnvironmentMachineKind } from "../../state/environments";
import { useProjectIconFallbacks } from "../../state/projects";
import { threadEnvironment } from "../../state/threads";
import { canShareWithGuestAtom } from "./guestShareAvailability";
import { shortcutLabelForCommand } from "../../keybindings";
import { primaryServerKeybindingsAtom } from "../../state/server";
import { useAtomValue } from "@effect/atom-react";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { ProjectFavicon } from "../ProjectFavicon";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
  WorkspaceBreadcrumbText,
} from "../WorkspaceBreadcrumb";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { resolvePersistentAgentAvatarSeed } from "@t3tools/shared/persistentAgentAvatar";
import { textDirection } from "~/textDirection";
import { useClientSettings } from "../../hooks/useSettings";
import { GuestShareIndicator } from "./GuestShareControls";
import { ThreadMultiplayerBar } from "../cloud/multiplayer/ThreadMultiplayerBar";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { PersistentAgentAvatar } from "../PersistentAgentAvatar";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

interface ChatHeaderProps {
  activeThreadEnvironmentId: EnvironmentId;
  activeThreadId: ThreadId;
  activeThreadTitle: string;
  activeThreadPersistentIdentity?: PersistentThreadIdentity | null | undefined;
  activeThreadLinkOrigin?: string | null | undefined;
  isServerThread: boolean;
  activeProject: EnvironmentProject | null;
  /** Where the thread came from: its parent, the thread it was forked from or that launched it. */
  originTitle: string | null;
  /** How it came from there, for the link's tooltip and accessible name. */
  originDescription: string | null;
  onOpenOrigin: () => void;
  /** The origin thread, for its own menu. Omitted when the thread came from a workflow run. */
  originThreadEnvironmentId?: EnvironmentId | undefined;
  originThreadId?: ThreadId | undefined;
  rightPanelOpen: boolean;
  /** Omitted where the project is a plain label: a thread pop-out starts no threads. */
  onNewThreadInProject?: (() => void) | undefined;
  onOpenProjectSettings?: (() => void) | undefined;
  onFindInThread?: ((threadRef: ScopedThreadRef) => void) | undefined;
}

function resolveRenameCommit(input: {
  readonly title: string;
  readonly originalTitle: string;
}): { action: "commit"; title: string } | { action: "reject-empty" } | { action: "noop" } {
  const trimmed = input.title.trim();
  if (trimmed.length === 0) return { action: "reject-empty" };
  if (trimmed === input.originalTitle) return { action: "noop" };
  return { action: "commit", title: trimmed };
}

export const ChatHeader = memo(function ChatHeader({
  activeThreadEnvironmentId,
  activeThreadId,
  activeThreadTitle,
  activeThreadPersistentIdentity,
  activeThreadLinkOrigin,
  isServerThread,
  activeProject,
  originTitle,
  originDescription,
  onOpenOrigin,
  originThreadEnvironmentId,
  originThreadId,
  rightPanelOpen,
  onNewThreadInProject,
  onOpenProjectSettings,
  onFindInThread,
}: ChatHeaderProps) {
  const gt = useGT();
  const m = useMessages();
  const projects = useProjects();
  const projectGroupingSettings = useClientSettings(selectProjectGroupingSettings);
  const iconFallbacks = useProjectIconFallbacks(activeProject, projectGroupingSettings);
  const activeProjectName = activeProject
    ? (scratchProjectDefaultLabel(activeProject, m) ??
      resolveProjectDisplayTitle(activeProject, projects, projectGroupingSettings))
    : undefined;
  const activeProjectCwd = activeProject?.workspaceRoot ?? null;
  const interfaceFont = useClientSettings((settings) => settings.fontFamilySans);
  const breadcrumbContainerRef = useRef<HTMLDivElement>(null);
  const [collapseParentTitle, setCollapseParentTitle] = useState(false);
  const [compactActions, setCompactActions] = useState(false);
  const [compactProject, setCompactProject] = useState(false);
  const activeThreadRef = scopeThreadRef(activeThreadEnvironmentId, activeThreadId);
  const activeEnvironmentMachineKind = useEnvironmentMachineKind(activeThreadEnvironmentId);
  const canOperateThread = useEnvironmentScope(
    activeThreadEnvironmentId,
    AuthOrchestrationOperateScope,
  );
  const isOwnerEditable = canOperateThread;
  const canShareWithGuest = useAtomValue(canShareWithGuestAtom(activeThreadEnvironmentId));
  const originThreadRef =
    originThreadEnvironmentId !== undefined && originThreadId !== undefined
      ? scopeThreadRef(originThreadEnvironmentId, originThreadId)
      : null;
  const canShareOriginWithGuest = useAtomValue(
    canShareWithGuestAtom(originThreadEnvironmentId ?? activeThreadEnvironmentId),
  );
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const updateThreadMetadata = useOrchestrationCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });
  const [renaming, setRenaming] = useState<{
    threadId: ThreadId;
    environmentId: EnvironmentId;
    title: string;
  } | null>(null);
  if (
    renaming !== null &&
    (renaming.threadId !== activeThreadId ||
      renaming.environmentId !== activeThreadEnvironmentId ||
      !isOwnerEditable)
  ) {
    setRenaming(null);
  }
  const renamingTitle =
    isOwnerEditable &&
    renaming?.threadId === activeThreadId &&
    renaming.environmentId === activeThreadEnvironmentId
      ? renaming.title
      : null;
  const isRenamingTitle = renamingTitle !== null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures header width before paint via ResizeObserver to collapse secondary actions and project text on narrow panes
  useLayoutEffect(() => {
    const container = breadcrumbContainerRef.current;
    if (!container) return;
    const updateWidth = () => {
      const style = getComputedStyle(container);
      const paddingRight = Number.parseFloat(style.paddingRight) || 0;
      const next = Math.max(0, container.clientWidth - paddingRight);
      if (container.clientWidth > 0) {
        setCompactActions(next < 540);
        setCompactProject(next < 360);
      }
    };
    updateWidth();
    return observeResize(container, updateWidth);
  }, []);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the breadcrumb list DOM via ResizeObserver, a frame and font loads to collapse the parent title
  useEffect(() => {
    const list = breadcrumbContainerRef.current?.querySelector("ol");
    if (!list || originTitle === null) return;
    const measure = () => {
      const gap = Number.parseFloat(getComputedStyle(list).columnGap) || 0;
      const width = Array.from(list.children).reduce(
        (total, item) => {
          const label = item.querySelector('[data-slot="workspace-breadcrumb-text"]');
          const ellipsis = item.querySelector("[data-parent-breadcrumb-ellipsis]");
          return (
            total +
            (item.firstElementChild?.getBoundingClientRect().width ?? 0) +
            (label && getComputedStyle(label).maxWidth === "none"
              ? label.scrollWidth - label.clientWidth
              : 0) -
            (ellipsis?.getBoundingClientRect().width ?? 0)
          );
        },
        gap * (list.children.length - 1),
      );
      setCollapseParentTitle(width > list.clientWidth);
    };
    measure();
    const frame = requestAnimationFrame(measure);
    document.fonts.addEventListener("loadingdone", measure);
    const stopObserving = observeResize(list, measure);
    return () => {
      cancelAnimationFrame(frame);
      document.fonts.removeEventListener("loadingdone", measure);
      stopObserving();
    };
  }, [
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- title, font and rename changes resize the breadcrumb text without resizing the list, so it re-measures
    activeProjectName,
    activeThreadTitle,
    originTitle,
    interfaceFont,
    isRenamingTitle,
  ]);
  const renameCommittedRef = useRef(false);
  const titleButtonRef = useRef<HTMLButtonElement>(null);
  const startRename = () => {
    if (
      !isServerThread ||
      !isOwnerEditable ||
      !readEnvironmentScope(activeThreadEnvironmentId, AuthOrchestrationOperateScope)
    )
      return;
    renameCommittedRef.current = false;
    setRenaming({
      environmentId: activeThreadEnvironmentId,
      threadId: activeThreadId,
      title: activeThreadTitle,
    });
  };
  const closeRename = () => {
    flushSync(() => setRenaming(null));
    titleButtonRef.current?.focus({ preventScroll: true });
  };
  const commitRename = (title: string) => {
    setRenaming(null);
    if (
      !isOwnerEditable ||
      !readEnvironmentScope(activeThreadEnvironmentId, AuthOrchestrationOperateScope)
    )
      return;
    const resolution = resolveRenameCommit({
      title,
      originalTitle: renamingTitle ?? activeThreadTitle,
    });
    if (resolution.action === "reject-empty") {
      toastManager.add({ type: "warning", title: gt`Thread title cannot be empty` });
      return;
    }
    if (resolution.action === "noop") return;
    void updateThreadMetadata({
      environmentId: activeThreadEnvironmentId,
      input: { threadId: activeThreadId, title: resolution.title },
    }).then((result) => {
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add({
          type: "error",
          title: gt`Failed to rename thread`,
          description: thrownErrorMessage(error, m) ?? gt`An error occurred.`,
          data: { about: formatThreadLink(activeThreadRef, activeThreadTitle) },
        });
      }
    });
  };
  const { openMenu, closeMenu } = useThreadActionMenu({
    threadRef: isServerThread ? activeThreadRef : null,
    projectCwd: activeProjectCwd,
    onStartRename: startRename,
    onFind: onFindInThread,
    canShareWithGuest,
    shortcutLabel: (command) => shortcutLabelForCommand(keybindings, command),
  });
  const { openMenu: openOriginMenu } = useThreadActionMenu({
    threadRef: originThreadRef,
    projectCwd: null,
    canShareWithGuest: canShareOriginWithGuest,
  });
  const handleOriginContextMenu = (event: ReactMouseEvent) => {
    // The header's own handler opens the current thread's menu.
    event.stopPropagation();
    if (originThreadRef === null) return;
    event.preventDefault();
    openOriginMenu({ x: event.clientX, y: event.clientY }, contextMenuSourceOf(event));
  };
  const openMenuFromTitle = (event: ReactMouseEvent<HTMLButtonElement>) => {
    if (isTrailingDoubleClick(event.detail)) return;
    const rect = event.currentTarget.getBoundingClientRect();
    openMenu({ x: rect.left, y: rect.bottom + 4 }, contextMenuSourceOf(event));
  };
  const handleTitleDoubleClick = (event: ReactMouseEvent) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    if ((event.target as HTMLElement).closest("[data-thread-title-chevron]") !== null) return;
    closeMenu();
    startRename();
  };
  const handleHeaderContextMenu = (event: ReactMouseEvent) => {
    if (renamingTitle !== null) return;
    if (!isServerThread && onOpenProjectSettings === undefined) return;
    event.preventDefault();
    if (!isServerThread) {
      const api = readLocalApi();
      if (!api) return;
      void api.contextMenu
        .show(
          [{ id: "project-settings", label: gt`Project settings`, icon: "settings" }],
          { x: event.clientX, y: event.clientY },
          contextMenuSourceOf(event),
        )
        .then((action) => {
          if (action === "project-settings") onOpenProjectSettings?.();
        });
      return;
    }
    openMenu({ x: event.clientX, y: event.clientY }, contextMenuSourceOf(event));
  };
  const handleRenameKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter") {
      event.preventDefault();
      renameCommittedRef.current = true;
      commitRename(event.currentTarget.value);
      closeRename();
    } else if (event.key === "Escape") {
      event.preventDefault();
      renameCommittedRef.current = true;
      closeRename();
    }
  };
  const projectLabel = activeProject ? (
    <>
      <ProjectFavicon
        project={activeProject}
        fallbackProjects={iconFallbacks}
        className="size-3.5"
      />
      {compactProject ? null : (
        <MiddleTruncate
          data-slot="workspace-breadcrumb-text"
          value={activeProjectName ?? ""}
          showTitle={false}
          variant="cap-aligned"
        />
      )}
    </>
  ) : null;
  return (
    <div
      ref={breadcrumbContainerRef}
      className={cn(
        "flex min-w-0 flex-1 items-center gap-2 sm:gap-3",
        rightPanelOpen ? "pr-10 sm:pr-11" : "pr-10 sm:pr-28",
      )}
      data-touch-menu
      onContextMenu={handleHeaderContextMenu}
    >
      <WorkspaceBreadcrumb
        ariaLabel={gt`Thread breadcrumb`}
        className="flex-1 overflow-clip [overflow-clip-margin:2px]"
      >
        {activeProject ? (
          <>
            <WorkspaceBreadcrumbItem className="shrink">
              {onNewThreadInProject === undefined ? (
                <SharedTooltipTrigger
                  render={
                    <span className="inline-flex min-w-0 max-w-full items-center gap-1.5 text-muted-foreground" />
                  }
                  label={activeProjectName}
                >
                  {projectLabel}
                </SharedTooltipTrigger>
              ) : (
                <SharedTooltipTrigger
                  render={
                    <button
                      type="button"
                      aria-label={gt`New thread in ${{ project: activeProjectName }}`}
                      onClick={onNewThreadInProject}
                      className="inline-flex min-w-0 max-w-full cursor-pointer items-center gap-1.5 rounded-sm text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                      data-abandons-rename
                    />
                  }
                  label={
                    <>
                      <T>
                        New thread in <Var>{activeProjectName}</Var>
                      </T>
                    </>
                  }
                >
                  {projectLabel}
                </SharedTooltipTrigger>
              )}
            </WorkspaceBreadcrumbItem>
            {compactProject ? null : (
              <WorkspaceBreadcrumbSeparator>
                <WorkspaceBreadcrumbText>/</WorkspaceBreadcrumbText>
              </WorkspaceBreadcrumbSeparator>
            )}
          </>
        ) : null}
        {originTitle !== null ? (
          <>
            <WorkspaceBreadcrumbItem>
              <SharedTooltipTrigger
                render={
                  <button
                    type="button"
                    aria-label={originDescription ?? originTitle}
                    onClick={onOpenOrigin}
                    data-touch-menu
                    onContextMenu={handleOriginContextMenu}
                    className="inline-flex min-w-0 max-w-full cursor-pointer items-center rounded-sm text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    data-abandons-rename
                  />
                }
                label={originDescription ?? originTitle}
              >
                <WorkspaceBreadcrumbText
                  aria-hidden
                  dir={textDirection(originTitle)}
                  className={collapseParentTitle ? "w-0" : undefined}
                >
                  {originTitle}
                </WorkspaceBreadcrumbText>
                {collapseParentTitle ? (
                  <span aria-hidden data-parent-breadcrumb-ellipsis>
                    ...
                  </span>
                ) : null}
              </SharedTooltipTrigger>
            </WorkspaceBreadcrumbItem>
            <WorkspaceBreadcrumbSeparator>
              <WorkspaceBreadcrumbText>/</WorkspaceBreadcrumbText>
            </WorkspaceBreadcrumbSeparator>
          </>
        ) : null}
        <WorkspaceBreadcrumbItem current className="min-w-10 flex-1">
          {renamingTitle !== null ? (
            <input
              autoFocus
              dir="auto"
              aria-label={gt`Thread title`}
              className="min-w-0 flex-1 rounded-sm bg-transparent text-sm font-medium text-foreground outline-none ring-1 ring-inset ring-ring/50 focus:ring-ring"
              defaultValue={renamingTitle}
              onBlur={(event) => {
                if (renameCommittedRef.current) return;
                // Leaving by a breadcrumb button abandons an unfinished title; every other blur saves it.
                if (
                  event.relatedTarget instanceof HTMLElement &&
                  event.relatedTarget.closest("[data-abandons-rename]")
                ) {
                  setRenaming(null);
                  return;
                }
                commitRename(event.currentTarget.value);
              }}
              onFocus={(event) => event.currentTarget.select()}
              onKeyDown={handleRenameKeyDown}
            />
          ) : isServerThread ? (
            <SharedTooltipTrigger
              render={
                <button
                  ref={titleButtonRef}
                  type="button"
                  aria-label={gt`Thread actions for ${{ title: activeThreadTitle }}`}
                  aria-haspopup="menu"
                  onClick={openMenuFromTitle}
                  onDoubleClick={isOwnerEditable ? handleTitleDoubleClick : undefined}
                  className="group/thread-title inline-flex min-w-0 max-w-full cursor-pointer items-center gap-1 rounded-sm text-left focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                />
              }
              label={
                activeThreadPersistentIdentity?.description ? (
                  <div className="flex max-w-80 flex-col gap-1">
                    <span className="font-medium text-foreground">
                      {activeThreadPersistentIdentity.name}
                    </span>
                    <span className="text-xs leading-relaxed text-muted-foreground">
                      {activeThreadPersistentIdentity.description}
                    </span>
                  </div>
                ) : (
                  <div dir={textDirection(activeThreadTitle)}>{activeThreadTitle}</div>
                )
              }
            >
              {activeThreadPersistentIdentity != null ? (
                <PersistentAgentAvatar
                  seed={resolvePersistentAgentAvatarSeed({
                    id: activeThreadId,
                    persistentIdentity: activeThreadPersistentIdentity,
                  })}
                  name={activeThreadPersistentIdentity.name}
                  size={20}
                />
              ) : null}
              <h2 className="min-w-0" dir={textDirection(activeThreadTitle)}>
                <WorkspaceBreadcrumbText>{activeThreadTitle}</WorkspaceBreadcrumbText>
              </h2>
              <ChevronDownIcon
                aria-hidden
                data-thread-title-chevron
                className="size-3.5 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover/thread-title:opacity-100 group-focus-visible/thread-title:opacity-100"
              />
            </SharedTooltipTrigger>
          ) : (
            <SharedTooltipTrigger
              render={
                <h2
                  aria-label={activeThreadTitle}
                  className="min-w-0 flex-1"
                  dir={textDirection(activeThreadTitle)}
                />
              }
              label={<div dir={textDirection(activeThreadTitle)}>{activeThreadTitle}</div>}
            >
              <WorkspaceBreadcrumbText>{activeThreadTitle}</WorkspaceBreadcrumbText>
            </SharedTooltipTrigger>
          )}
          {renamingTitle === null && activeEnvironmentMachineKind === "cloud" ? (
            <SharedTooltipTrigger
              render={<Badge variant="info" size="sm" data-cloud-independent-badge="true" />}
              label={
                <T>
                  Runs independently in Dockyard Cloud. Stays active even when your desktop app is
                  closed.
                </T>
              }
            >
              <EnvironmentMachineIcon kind="cloud" className="size-3 shrink-0" />
              <T>Cloud</T>
            </SharedTooltipTrigger>
          ) : null}
          {renamingTitle === null && activeThreadLinkOrigin ? (
            <SharedTooltipTrigger
              render={<Badge variant="info" size="sm" />}
              label={
                <>
                  <T>
                    Started by an agent on <Var>{activeThreadLinkOrigin}</Var> through a linked
                    environment.
                  </T>
                </>
              }
            >
              <T>
                From <Var>{activeThreadLinkOrigin}</Var>
              </T>
            </SharedTooltipTrigger>
          ) : null}
        </WorkspaceBreadcrumbItem>
      </WorkspaceBreadcrumb>
      {isServerThread ? (
        <ThreadMultiplayerBar
          environmentId={activeThreadEnvironmentId}
          threadId={activeThreadId}
          compact={compactActions}
        />
      ) : null}
      {isServerThread ? (
        <GuestShareIndicator threadRef={activeThreadRef} compact={compactActions} />
      ) : null}
    </div>
  );
});
