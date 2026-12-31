import { useAtomValue } from "@effect/atom-react";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useLocation } from "@tanstack/react-router";
import * as Atom from "effect/reactivity/Atom";

import { ISSUES_PANEL_REF, PULL_REQUESTS_PANEL_REF, workstreamPanelRef } from "../rightPanelStore";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentSummaries } from "./presentation";

const NO_PANEL_ATOM = Atom.make<ScopedThreadRef | null>(null);
const pullRequestsPanelAtom = Atom.make((get) =>
  get(environmentSummaries.pullRequestsSupportedAtom) ? PULL_REQUESTS_PANEL_REF : null,
);
const issuesPanelAtom = Atom.make((get) =>
  get(environmentSummaries.issuesSupportedAtom) ? ISSUES_PANEL_REF : null,
);
const workstreamPanelAtom = Atom.family((workstreamId: string) =>
  Atom.make((get) =>
    get(environmentSummaries.pullRequestsSupportedAtom) ? workstreamPanelRef(workstreamId) : null,
  ),
);

const WORKSTREAM_PATH_PREFIX = "/workstreams/";

function workstreamIdFromPathname(pathname: string): string | null {
  if (!pathname.startsWith(WORKSTREAM_PATH_PREFIX)) return null;
  const rest = pathname.slice(WORKSTREAM_PATH_PREFIX.length);
  if (rest.length === 0 || rest.includes("/")) return null;
  try {
    return decodeURIComponent(rest);
  } catch {
    return rest;
  }
}

function pagePanelAtom(pathname: string): Atom.Atom<ScopedThreadRef | null> {
  if (pathname === "/pull-requests") return pullRequestsPanelAtom;
  if (pathname === "/issues") return issuesPanelAtom;
  const workstreamId = workstreamIdFromPathname(pathname);
  if (workstreamId !== null) return workstreamPanelAtom(workstreamId);
  return NO_PANEL_ATOM;
}

/**
 * The panel of a page that has its own instead of a thread's. Null while no environment supports
 * the page: it hides the panel then, but the store keeps it open for when one returns.
 */
export function usePagePanelRef(): ScopedThreadRef | null {
  return useAtomValue(useLocation({ select: (location) => pagePanelAtom(location.pathname) }));
}

/** `usePagePanelRef` at event time, for handlers that should not re-render on every change. */
export function readPagePanelRef(pathname: string): ScopedThreadRef | null {
  return appAtomRegistry.get(pagePanelAtom(pathname));
}
