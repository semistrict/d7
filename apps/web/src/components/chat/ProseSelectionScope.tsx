import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { createContext, use, useState, type ReactNode } from "react";

import type { ShortcutMatchContext } from "~/keybindings";
import type { ReviewCommentContext } from "~/reviewCommentContext";

import {
  ProseSelectionToolbar,
  type RightPanelSelectionQuoteActions,
} from "./ProseSelectionToolbar";

/**
 * Ambient citation and side-chat actions provided by the enclosing chat workspace. Any prose
 * region mounted beneath it inherits Cite and Ask in side chat without prop drilling.
 */
export const ProseSelectionActionsContext = createContext<RightPanelSelectionQuoteActions | null>(
  null,
);

/**
 * True inside a `CiteableProseRegion` and outside an explicit `ProseQuoteSource`. `RichText`
 * uses this to mark non-inline, non-inert blocks with `data-quote-source` automatically without
 * nesting duplicate quote sources.
 */
export const CiteableProseContext = createContext(false);

/**
 * Marks a logical prose unit (such as a heading plus its markdown body) as a single citeable
 * selection target so users can select across its children without losing selection actions.
 */
export function ProseQuoteSource({
  label = "",
  className,
  children,
}: {
  readonly label?: string | undefined;
  readonly className?: string | undefined;
  readonly children: ReactNode;
}) {
  return (
    <div data-quote-source={label} className={className}>
      <CiteableProseContext value={false}>{children}</CiteableProseContext>
    </div>
  );
}

/**
 * Universal citation and side-chat host for agent- and user-authored prose outside the main chat
 * timeline (PR descriptions, PR review guides, issues, cloud reviews, workstreams, etc.).
 */
export function CiteableProseRegion({
  viewport: externalViewport,
  environmentId,
  projectId,
  getShortcutContext,
  buildQuote,
  actions,
  className,
  children,
}: {
  /** Pass an existing scroll/clip viewport element, or omit to wrap `children` in one. */
  readonly viewport?: HTMLElement | null | undefined;
  readonly environmentId: EnvironmentId;
  readonly projectId?: ProjectId | undefined;
  readonly getShortcutContext?: ((target?: EventTarget | null) => ShortcutMatchContext) | undefined;
  readonly buildQuote: (input: {
    readonly text: string;
    readonly sourceLabel: string | undefined;
  }) => ReviewCommentContext | null;
  /** Overrides `ProseSelectionActionsContext` when supplied. */
  readonly actions?: RightPanelSelectionQuoteActions | undefined;
  readonly className?: string | undefined;
  readonly children: ReactNode;
}) {
  const inheritedActions = use(ProseSelectionActionsContext);
  const resolvedActions = actions ?? inheritedActions ?? undefined;
  const [ownViewport, setOwnViewport] = useState<HTMLDivElement | null>(null);
  const viewport = externalViewport !== undefined ? externalViewport : ownViewport;
  const body = (
    <CiteableProseContext value={resolvedActions !== undefined}>{children}</CiteableProseContext>
  );
  const toolbar = resolvedActions ? (
    <ProseSelectionToolbar
      viewport={viewport}
      environmentId={environmentId}
      projectId={projectId}
      getShortcutContext={getShortcutContext}
      buildQuote={buildQuote}
      actions={resolvedActions}
    />
  ) : null;

  if (externalViewport !== undefined) {
    return (
      <>
        {body}
        {toolbar}
      </>
    );
  }

  return (
    <div ref={setOwnViewport} className={className}>
      {body}
      {toolbar}
    </div>
  );
}
