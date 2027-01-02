import { useAtomValue } from "@effect/atom-react";
import {
  mayContainStandaloneIssueLink,
  resolveIssueLinkTarget,
} from "@t3tools/client-runtime/issue-links";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ComponentProps, MouseEvent, ReactNode } from "react";

import { useOpenLink } from "~/browser/useOpenLink";
import { useOpenIssueLink } from "~/lib/openIssueLink";
import { useProjects } from "~/state/entities";
import { issueTrackerEnvironment } from "~/state/issueTrackers";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { preloadIssueDetailPanel } from "../chat/rightPanelSurfacePreload";
import { IssueLinkPreview, type IssueLinkPreviewTarget } from "../issue/IssueLinkPreview";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import {
  composeEntityTrigger,
  renderHasOwnClick,
  type EntityLinkElement,
  type EntityPreviewOptions,
} from "./mergeEntityTrigger";

export interface IssueLinkProps
  extends
    Omit<ComponentProps<"a">, "href" | "target" | "onClick" | "onAuxClick">,
    EntityPreviewOptions {
  /** Canonical issue URL. */
  readonly url: string;
  /** Explicit preview target when the caller already resolved it (`null` skips auto-resolution). */
  readonly target?: IssueLinkPreviewTarget | null | undefined;
  /** Environment for preview resolution and opening (defaults to `threadRef?.environmentId`). */
  readonly environmentId?: EnvironmentId | null | undefined;
  /** Thread whose right panel receives the opened issue. */
  readonly threadRef?: ScopedThreadRef | undefined;
  /** Alternate right-panel host (e.g. the Issues or workstream panel). */
  readonly panelRef?: ScopedThreadRef | undefined;
  /** Preload the issue detail panel chunk on hover or focus. Defaults to `true`. */
  readonly preload?: boolean | undefined;
  readonly render?: EntityLinkElement | undefined;
  readonly onClick?: ((event: MouseEvent<HTMLElement>) => void) | undefined;
  readonly onAuxClick?: ((event: MouseEvent<HTMLElement>) => void) | undefined;
  readonly onOpen?: ((event: MouseEvent<HTMLElement>, url: string) => void) | undefined;
  readonly fallback?: ReactNode | undefined;
}

type RenderableIssueLinkProps = IssueLinkProps & {
  readonly resolvedTarget: IssueLinkPreviewTarget | null;
};

function IssueLinkCore({
  url,
  target: _target,
  resolvedTarget,
  environmentId: _environmentId,
  threadRef: _threadRef,
  panelRef: _panelRef,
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
  children,
  ...rest
}: RenderableIssueLinkProps) {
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
          onPointerEnter: preloadIssueDetailPanel,
          onFocus: preloadIssueDetailPanel,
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
      <IssueLinkPreview
        link={trigger}
        originalUrl={url}
        target={resolvedTarget}
        {...(previewSide === undefined ? {} : { side: previewSide })}
        {...(previewAlign === undefined ? {} : { align: previewAlign })}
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

function AutoOpenIssueLink(props: RenderableIssueLinkProps) {
  const openIssueLink = useOpenIssueLink(props.threadRef, props.panelRef);
  const openLink = useOpenLink(props.threadRef);
  const effectiveEnvironmentId = props.environmentId ?? props.threadRef?.environmentId;
  return (
    <IssueLinkCore
      {...props}
      onOpen={(event, url) => {
        if (openIssueLink(event, url, effectiveEnvironmentId ?? undefined)) return;
        const isAnchor =
          event.currentTarget instanceof HTMLAnchorElement && event.currentTarget.href.length > 0;
        const modified =
          event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button === 1;
        if (modified && isAnchor) return;
        event.preventDefault();
        void openLink(url, { event }).catch(console.error);
      }}
    />
  );
}

function ResolvedIssueLink(props: RenderableIssueLinkProps) {
  const hasExplicitClick =
    props.onClick !== undefined || props.onOpen !== undefined || renderHasOwnClick(props.render);
  if (hasExplicitClick) {
    return <IssueLinkCore {...props} />;
  }
  return <AutoOpenIssueLink {...props} />;
}

function AutoTargetIssueLink(props: IssueLinkProps) {
  const effectiveEnvironmentId = props.environmentId ?? props.threadRef?.environmentId ?? null;
  const issuesEnabled = useAtomValue(
    serverEnvironment.configValueAtom(effectiveEnvironmentId),
    (config) => config?.environment.capabilities.issues === true,
  );
  const projects = useProjects();
  const trackers =
    useEnvironmentQuery(
      issuesEnabled && effectiveEnvironmentId !== null && mayContainStandaloneIssueLink(props.url)
        ? issueTrackerEnvironment.connections({ environmentId: effectiveEnvironmentId, input: {} })
        : null,
    ).data ?? undefined;
  const resolved =
    issuesEnabled && effectiveEnvironmentId !== null && props.url.length > 0
      ? resolveIssueLinkTarget({
          url: props.url,
          projects: projects.filter((project) => project.environmentId === effectiveEnvironmentId),
          trackers,
        })
      : null;
  const resolvedTarget: IssueLinkPreviewTarget | null =
    resolved === null || effectiveEnvironmentId === null
      ? null
      : { environmentId: effectiveEnvironmentId, input: resolved.ref };
  return <ResolvedIssueLink {...props} resolvedTarget={resolvedTarget} />;
}

export function IssueLink(props: IssueLinkProps) {
  if (props.target !== undefined || props.preview === false) {
    return <ResolvedIssueLink {...props} resolvedTarget={props.target ?? null} />;
  }
  return <AutoTargetIssueLink {...props} />;
}
