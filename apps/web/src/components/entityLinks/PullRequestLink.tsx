import { EnvironmentId, type ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ComponentProps, MouseEvent, ReactNode } from "react";

import { useOpenPrLink, usePullRequestPreviewTarget } from "~/lib/openPullRequestLink";
import { useQuietThreadShell } from "~/state/entities";
import { preloadPullRequestDetailPanel } from "../chat/rightPanelSurfacePreload";
import {
  PullRequestLinkPreview,
  type PullRequestLinkPreviewTarget,
} from "../pullRequest/PullRequestLinkPreview";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import {
  composeEntityTrigger,
  renderHasOwnClick,
  type EntityLinkElement,
  type EntityPreviewOptions,
} from "./mergeEntityTrigger";

export interface PullRequestLinkProps
  extends
    Omit<ComponentProps<"a">, "href" | "target" | "onClick" | "onAuxClick">,
    EntityPreviewOptions {
  /** Canonical pull request URL (may include a comment or commit anchor). */
  readonly url: string;
  /**
   * Explicit preview target when the caller already resolved it. Pass `null` to skip automatic
   * resolution; omit to resolve automatically from `url` and environment/project context.
   */
  readonly target?: PullRequestLinkPreviewTarget | null | undefined;
  /** Environment for preview resolution and opening (defaults to `threadRef?.environmentId`). */
  readonly environmentId?: EnvironmentId | null | undefined;
  /** Candidate environments to try first when `environmentId` is omitted (e.g. workstreams). */
  readonly preferredEnvironmentIds?: ReadonlyArray<EnvironmentId | string> | undefined;
  /** Project to prefer when resolving the repository (defaults to `threadRef`'s project). */
  readonly projectId?: ProjectId | null | undefined;
  /** Thread whose right panel receives the opened pull request and provides default context. */
  readonly threadRef?: ScopedThreadRef | undefined;
  /** Alternate right-panel host (e.g. a workstream panel or standalone PR list panel). */
  readonly panelRef?: ScopedThreadRef | undefined;
  /**
   * Whether preview resolution may borrow another project on the same host. Defaults to `true`
   * for explicit pull request links.
   */
  readonly lendHostProject?: boolean | undefined;
  /** Preload the pull request detail panel chunk on hover or focus. Defaults to `true`. */
  readonly preload?: boolean | undefined;
  /**
   * Custom trigger element (e.g. `<Button />`, `<Badge />`, `<ContextChip />`, `<InlineButton />`,
   * or a pre-built `<a>`/`<button>`). Defaults to `<a href={url} target="_blank" rel="noopener noreferrer" />`.
   */
  readonly render?: EntityLinkElement | undefined;
  /** Custom click handler. When omitted alongside `onOpen`, clicks open via `useOpenPrLink`. */
  readonly onClick?: ((event: MouseEvent<HTMLElement>) => void) | undefined;
  readonly onAuxClick?: ((event: MouseEvent<HTMLElement>) => void) | undefined;
  /** Custom open handler receiving `(event, url)` for both primary and middle clicks. */
  readonly onOpen?: ((event: MouseEvent<HTMLElement>, url: string) => void) | undefined;
  /** Shown on preview fetch error, or in a tooltip when no preview target is available. */
  readonly fallback?: ReactNode | undefined;
  readonly confirmBeforeOpen?: boolean | undefined;
  readonly startOpen?: (() => () => boolean) | undefined;
  readonly onOpenPullRequest?: ((url: string) => boolean) | undefined;
  readonly onOpenFallback?: ((url: string) => Promise<void>) | undefined;
}

type RenderablePullRequestLinkProps = PullRequestLinkProps & {
  readonly resolvedTarget: PullRequestLinkPreviewTarget | null;
};

function PullRequestLinkCore({
  url,
  target: _target,
  resolvedTarget,
  environmentId: _environmentId,
  preferredEnvironmentIds: _preferredEnvironmentIds,
  projectId: _projectId,
  threadRef: _threadRef,
  panelRef: _panelRef,
  lendHostProject: _lendHostProject,
  preload = true,
  preview = true,
  previewSide,
  previewAlign,
  previewSideOffset: _previewSideOffset,
  render,
  onClick,
  onAuxClick,
  onOpen,
  fallback,
  confirmBeforeOpen,
  startOpen,
  onOpenPullRequest,
  onOpenFallback,
  children,
  ...rest
}: RenderablePullRequestLinkProps) {
  const baseElement: EntityLinkElement = render ?? (
    <a href={url} target="_blank" rel="noopener noreferrer" />
  );
  const openHandler =
    onClick === undefined && onOpen !== undefined
      ? {
          onClick: (event: MouseEvent<HTMLElement>) => onOpen(event, url),
          onAuxClick: (event: MouseEvent<HTMLElement>) => {
            if (event.button === 1) onOpen(event, url);
          },
        }
      : {};
  const behaviorProps: Record<string, unknown> = {
    ...(preload
      ? {
          onPointerEnter: preloadPullRequestDetailPanel,
          onFocus: preloadPullRequestDetailPanel,
        }
      : {}),
    ...openHandler,
    ...(onClick === undefined ? {} : { onClick }),
    ...(onAuxClick === undefined ? {} : { onAuxClick }),
  };
  const trigger = composeEntityTrigger(
    baseElement,
    behaviorProps,
    rest as Record<string, unknown>,
    children,
  );

  if (preview && resolvedTarget !== null) {
    return (
      <PullRequestLinkPreview
        link={trigger}
        originalUrl={url}
        target={resolvedTarget}
        {...(previewSide === undefined ? {} : { side: previewSide })}
        {...(previewAlign === undefined ? {} : { align: previewAlign })}
        {...(confirmBeforeOpen === undefined ? {} : { confirmBeforeOpen })}
        {...(startOpen === undefined ? {} : { startOpen })}
        {...(onOpenPullRequest === undefined ? {} : { onOpenPullRequest })}
        {...(onOpenFallback === undefined ? {} : { onOpenFallback })}
        {...(fallback === undefined ? {} : { fallback })}
      />
    );
  }
  if (preview && fallback !== undefined) {
    return (
      <SharedTooltipTrigger
        render={trigger}
        label={fallback}
        {...(previewSide === undefined ? {} : { side: previewSide })}
        {...(previewAlign === undefined ? {} : { align: previewAlign })}
      />
    );
  }
  return trigger;
}

function AutoOpenPullRequestLink(props: RenderablePullRequestLinkProps) {
  const openPrLink = useOpenPrLink(props.threadRef, props.panelRef);
  const targetEnvironmentId = props.environmentId ?? undefined;
  return (
    <PullRequestLinkCore
      {...props}
      onOpen={(event, url) => {
        openPrLink(event, url, props.threadRef, targetEnvironmentId);
      }}
    />
  );
}

function ResolvedPullRequestLink(props: RenderablePullRequestLinkProps) {
  const hasExplicitClick =
    props.onClick !== undefined || props.onOpen !== undefined || renderHasOwnClick(props.render);
  if (hasExplicitClick) {
    return <PullRequestLinkCore {...props} />;
  }
  return <AutoOpenPullRequestLink {...props} />;
}

function AutoTargetPullRequestLink(props: PullRequestLinkProps) {
  const effectiveEnvironmentId = props.environmentId ?? props.threadRef?.environmentId ?? null;
  const thread = useQuietThreadShell(
    props.projectId === undefined && props.threadRef !== undefined ? props.threadRef : null,
  );
  const effectiveProjectId = props.projectId ?? thread?.projectId ?? undefined;
  const preferredEnvironmentIds = props.preferredEnvironmentIds?.map((id) =>
    EnvironmentId.make(id),
  );
  const resolvedTarget = usePullRequestPreviewTarget(
    effectiveEnvironmentId,
    props.url,
    effectiveProjectId,
    {
      preferredEnvironmentIds,
      lendHostProject: props.lendHostProject ?? true,
    },
  );
  return <ResolvedPullRequestLink {...props} resolvedTarget={resolvedTarget} />;
}

export function PullRequestLink(props: PullRequestLinkProps) {
  if (props.target !== undefined || props.preview === false) {
    return <ResolvedPullRequestLink {...props} resolvedTarget={props.target ?? null} />;
  }
  return <AutoTargetPullRequestLink {...props} />;
}
