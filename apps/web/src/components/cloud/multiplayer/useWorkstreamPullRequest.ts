import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ReportedPullRequest } from "@t3tools/contracts/dockyardProtocol";
import { useContext, type MouseEvent } from "react";

import { pullRequestLinkPanelTarget, useOpenPrLink } from "~/lib/openPullRequestLink";
import {
  selectActiveRightPanelSurface,
  useRightPanelStore,
  type PullRequestSurface,
} from "~/rightPanelStore";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { preloadPullRequestDetailPanel } from "../../chat/rightPanelSurfacePreload";
import { WorkstreamPanelRefContext } from "./WorkstreamPullRequestPanel";

type PullRequestAddress = Pick<ReportedPullRequest, "url" | "repository" | "number">;

function matchesPullRequestSurface(
  surface: PullRequestSurface,
  pullRequest: PullRequestAddress,
): boolean {
  if (surface.url === pullRequest.url) return true;
  if (
    surface.number !== pullRequest.number ||
    surface.repository.toLowerCase() !== pullRequest.repository.toLowerCase()
  ) {
    return false;
  }
  const link = sourceControlClients.parseChangeRequestUrl(pullRequest.url)?.link;
  const pullRequestHost = (link?.authority ?? link?.host)?.toLowerCase();
  return (
    surface.host === undefined ||
    pullRequestHost === undefined ||
    surface.host.toLowerCase() === pullRequestHost
  );
}

/** A link that opens the pull request beside the workstream, and whether it is open there now. */
export function useWorkstreamPullRequest(
  pullRequest: PullRequestAddress,
  threadEnvironmentIds: ReadonlyArray<string>,
) {
  const panelRef = useContext(WorkstreamPanelRefContext);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const openPrLink = useOpenPrLink(undefined, panelRef ?? undefined);
  const { url } = pullRequest;
  const isActive = useRightPanelStore((store) => {
    const surface = selectActiveRightPanelSurface(store.byThreadKey, panelRef);
    return surface?.kind === "pull-request" && matchesPullRequestSurface(surface, pullRequest);
  });
  const handleClick = (event: MouseEvent<HTMLAnchorElement>) => {
    // Prefer a linked thread's own environment when it is connected with this repository;
    // otherwise leave environment unset so teammates' PRs resolve through the viewer's client.
    const preferredEnvironmentId = threadEnvironmentIds
      .map((environmentId) => EnvironmentId.make(environmentId))
      .find(
        (environmentId) =>
          pullRequestLinkPanelTarget({
            url,
            environmentId,
            projectId: undefined,
            primaryEnvironmentId,
            lendHostProject: false,
          }) !== null,
      );
    openPrLink(event, url, undefined, preferredEnvironmentId);
  };
  return {
    isActive,
    linkProps: {
      href: url,
      target: "_blank",
      rel: "noopener noreferrer",
      "aria-current": isActive ? ("true" as const) : undefined,
      onPointerEnter: preloadPullRequestDetailPanel,
      onFocus: preloadPullRequestDetailPanel,
      onClick: handleClick,
    },
  };
}
