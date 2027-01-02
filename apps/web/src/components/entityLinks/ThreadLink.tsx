import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { selectProjectGroupingSettings } from "@t3tools/client-runtime/state/project-grouping";
import { EnvironmentId, type ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { Link, useNavigate } from "@tanstack/react-router";
import type { ComponentProps, MouseEvent, ReactNode } from "react";

import { useClientSettings } from "~/hooks/useSettings";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { resolveThreadOpenRoute } from "~/lib/sideChatPane";
import { readThreadShell, useProject, useQuietThreadShell } from "~/state/entities";
import { orchestrationEnvironment } from "~/state/orchestration";
import { useProjectIconFallbacks } from "~/state/projects";
import { useEnvironmentQuery } from "~/state/query";
import { buildThreadRouteParams } from "~/threadRoutes";
import { ThreadChipHoverCard } from "../ThreadChipHoverCard";
import { ThreadHoverCardTrigger } from "../ThreadHoverCard";
import {
  composeEntityTrigger,
  type EntityLinkElement,
  type EntityPreviewOptions,
} from "./mergeEntityTrigger";

export interface ThreadLinkProps
  extends Omit<ComponentProps<"a">, "href" | "title" | "onClick">, EntityPreviewOptions {
  readonly environmentId: EnvironmentId | string;
  readonly threadId: ThreadId | string;
  /** Fallback title used when the thread shell is not loaded locally. */
  readonly title?: string | null | undefined;
  readonly projectId?: ProjectId | null | undefined;
  readonly unreadable?: boolean | undefined;
  /**
   * Open side chats as tabs beside their parent thread on unmodified primary click.
   * Defaults to `true` when rendering the default router `<Link>`.
   */
  readonly sideChatRouting?: boolean | undefined;
  readonly render?: EntityLinkElement | undefined;
  readonly onClick?: ((event: MouseEvent<HTMLElement>) => void) | undefined;
  readonly children?: ReactNode;
}

/** Mounted only while the hover popup is open so thread links hold zero extra subscriptions. */
function LazyThreadHoverCard({
  threadRef,
  fallbackTitle,
  projectId: explicitProjectId,
  unreadable,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly fallbackTitle: string | null | undefined;
  readonly projectId: ProjectId | null | undefined;
  readonly unreadable: boolean;
}) {
  const shell = useQuietThreadShell(threadRef);
  const lookup = useEnvironmentQuery(
    shell === null && explicitProjectId === undefined
      ? orchestrationEnvironment.threadLinkMetadata({
          environmentId: threadRef.environmentId,
          input: { threadIds: [threadRef.threadId] },
        })
      : null,
  );
  const metadata = lookup.data?.[threadRef.threadId];
  const projectId = shell?.projectId ?? explicitProjectId ?? metadata?.projectId ?? null;
  const project = useProject(
    projectId ? scopeProjectRef(threadRef.environmentId, projectId) : null,
  );
  const groupingSettings = useClientSettings(selectProjectGroupingSettings);
  const iconFallbacks = useProjectIconFallbacks(project, groupingSettings);
  const title =
    shell?.title.trim() || metadata?.title.trim() || fallbackTitle?.trim() || threadRef.threadId;

  return (
    <ThreadChipHoverCard
      threadRef={threadRef}
      title={title}
      project={project}
      iconFallbacks={iconFallbacks}
      unreadable={unreadable}
    />
  );
}

function DefaultThreadRouterLink({
  threadRef,
  sideChatRouting,
  onClick,
  ...rest
}: Omit<ComponentProps<"a">, "href"> & {
  readonly threadRef: ScopedThreadRef;
  readonly sideChatRouting: boolean;
}) {
  const navigate = useNavigate();
  const view = useOwnerWindow();
  const { className, style, id, role, tabIndex, dir, ref, ...ariaAndData } = rest;
  return (
    <Link
      {...(ariaAndData as Record<string, unknown>)}
      ref={ref}
      className={className}
      style={style}
      id={id}
      role={role}
      tabIndex={tabIndex}
      dir={dir}
      to="/$environmentId/$threadId"
      params={buildThreadRouteParams(threadRef)}
      draggable={false}
      onClick={(event) => {
        onClick?.(event);
        if (event.defaultPrevented || !sideChatRouting) return;
        const shell = readThreadShell(threadRef);
        if (shell?.lineage.sideChat !== true || event.button !== 0) return;
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        void navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(resolveThreadOpenRoute(threadRef, shell, view !== window)),
        });
      }}
    />
  );
}

export function ThreadLink({
  environmentId,
  threadId,
  title,
  projectId,
  unreadable = false,
  sideChatRouting = true,
  preview = true,
  previewSide = "top",
  previewAlign = "center",
  previewSideOffset = 4,
  render,
  onClick,
  children,
  ...rest
}: ThreadLinkProps) {
  const threadRef: ScopedThreadRef = {
    environmentId: EnvironmentId.make(environmentId),
    threadId: ThreadId.make(threadId),
  };
  const baseElement: EntityLinkElement = render ?? (
    <DefaultThreadRouterLink threadRef={threadRef} sideChatRouting={sideChatRouting} />
  );
  const trigger = composeEntityTrigger(
    baseElement,
    onClick === undefined ? {} : { onClick },
    rest as Record<string, unknown>,
    children,
  );

  if (!preview) return trigger;

  return (
    <ThreadHoverCardTrigger
      side={previewSide}
      align={previewAlign}
      sideOffset={previewSideOffset}
      render={trigger}
      card={
        <LazyThreadHoverCard
          threadRef={threadRef}
          fallbackTitle={title}
          projectId={projectId}
          unreadable={unreadable}
        />
      }
    />
  );
}
