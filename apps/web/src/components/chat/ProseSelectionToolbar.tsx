import { useAtomValue } from "@effect/atom-react";
import { ASSISTANT_CITATION_MAX_TEXT_LENGTH } from "@t3tools/contracts/assistantCitations";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react";
import {
  type MouseEvent,
  use,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

import { resolveShortcutCommand, type ShortcutMatchContext } from "~/keybindings";
import { captureCitedTextSelection } from "~/lib/assistantTextSelection";
import { isEditableFocused } from "~/lib/editableFocus";
import { useOwnerWindow } from "~/lib/ownerWindow";
import {
  intersectTouchBounds,
  isSelectionRectVisible,
  observeSelectionActions,
  resolveSelectionToolbarMaxWidth,
  resolveSelectionToolbarPosition,
  selectionClipRects,
} from "~/lib/selectionActions";
import type { ReviewCommentContext } from "~/reviewCommentContext";
import { primaryServerKeybindingsAtom } from "~/state/server";

import { Popover, PopoverPopup } from "../ui/popover";
import { usePortalContainer } from "../ui/portal-container";
import {
  AssistantCitationCommentEditor,
  type AssistantCitationCommentEditorHandle,
} from "./AssistantCitationCommentEditor";
import { AssistantSelectionMenu } from "./AssistantSelectionMenu";
import { resolveAssistantCitationCommentDismissal } from "./assistantCitationCommentDismissal";
import { BackgroundThreadContext, HiddenThreadContext } from "./backgroundThread";
import { composerFloatingLayerProps } from "./composerEventScope";

export interface RightPanelSelectionQuoteActions {
  readonly cite: (quote: ReviewCommentContext, options?: { readonly focus?: boolean }) => boolean;
  readonly updateComment: (quote: ReviewCommentContext) => void;
  readonly onCommitCite?: ((quote: ReviewCommentContext) => void) | undefined;
  readonly remove: (quoteId: string) => void;
  readonly submitAndSend?: (() => boolean) | undefined;
  readonly focusComposer?: (() => void) | undefined;
  readonly askInSideChat?: ((quote: ReviewCommentContext) => boolean) | undefined;
}

interface PendingQuoteComment {
  readonly quote: ReviewCommentContext;
  readonly source: HTMLElement;
  readonly range: Range;
  readonly clickedAt?: { readonly x: number; readonly y: number } | undefined;
}

function saveOffset(popup: HTMLElement | null) {
  const save = popup?.querySelector("[data-citation-save]");
  if (!popup || !save) return null;
  const button = save.getBoundingClientRect();
  const bounds = popup.getBoundingClientRect();
  return {
    x: bounds.right - button.left - button.width / 2,
    y: bounds.bottom - button.top - button.height / 2,
  };
}

function resolveQuoteAnchorRect(pending: PendingQuoteComment, viewport: HTMLElement | null) {
  const bounds = pending.source.getBoundingClientRect();
  const raw = pending.clickedAt
    ? new DOMRect(bounds.left + pending.clickedAt.x, bounds.top + pending.clickedAt.y, 0, 0)
    : (() => {
        const rects = pending.range.getClientRects();
        const rect = rects.item(rects.length - 1) ?? pending.range.getBoundingClientRect();
        const left = Math.min(Math.max(rect.left, bounds.left), bounds.right);
        const right = Math.max(Math.min(rect.right, bounds.right), left);
        return new DOMRect(left, rect.top, right - left, rect.height);
      })();
  if (!viewport) return raw;
  const clip = viewport.getBoundingClientRect();
  const x = Math.min(Math.max(raw.left, clip.left + 8), Math.max(clip.left + 8, clip.right - 8));
  const y = Math.min(Math.max(raw.top, clip.top + 8), Math.max(clip.top + 8, clip.bottom - 8));
  return new DOMRect(x, y, raw.width, raw.height);
}

export function ProseSelectionToolbar({
  viewport,
  sourceSelector = "[data-quote-source]",
  environmentId,
  projectId,
  getShortcutContext,
  buildQuote,
  actions,
}: {
  viewport: HTMLElement | null;
  sourceSelector?: string;
  environmentId: EnvironmentId;
  projectId?: ProjectId | undefined;
  getShortcutContext?: ((target?: EventTarget | null) => ShortcutMatchContext) | undefined;
  buildQuote: (input: {
    readonly text: string;
    readonly sourceLabel: string | undefined;
  }) => ReviewCommentContext | null;
  actions: RightPanelSelectionQuoteActions | undefined;
}) {
  const gt = useGT();
  const [selection, setSelection] = useState<{
    readonly text: string;
    readonly sourceLabel: string | undefined;
    readonly source: HTMLElement;
    readonly range: Range;
    readonly placement: Pick<
      Parameters<typeof resolveSelectionToolbarPosition>[0],
      "bounds" | "selection" | "anchorLeft" | "releaseX" | "avoidSystemMenu"
    >;
  } | null>(null);
  const [pendingComment, setPendingComment] = useState<PendingQuoteComment | null>(null);
  const [voiceSetupOpen, setVoiceSetupOpen] = useState(false);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const citeButtonRef = useRef<HTMLButtonElement>(null);
  const commentInputRef = useRef<HTMLTextAreaElement>(null);
  const commentPopupRef = useRef<HTMLDivElement>(null);
  const commentEditorRef = useRef<AssistantCitationCommentEditorHandle>(null);
  const draftCommentRef = useRef<string | null>(null);
  const observerRef = useRef<ReturnType<typeof observeSelectionActions> | null>(null);
  const backgroundThread = use(BackgroundThreadContext);
  const hiddenThread = use(HiddenThreadContext);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const view = useOwnerWindow();
  const portalContainer = usePortalContainer();

  const handleKeyDown = useEffectEvent((event: KeyboardEvent) => {
    const toolbar = toolbarRef.current;
    if (!toolbar || event.isComposing || event.defaultPrevented) return;
    const citeButton = citeButtonRef.current;
    if (citeButton && !citeButton.disabled) {
      const context = getShortcutContext?.(event.target) ?? {
        editableFocus: isEditableFocused(event.target),
      };
      if (
        resolveShortcutCommand(event, keybindings, { context }) === "chat.citeSelection" &&
        (!context.editableFocus ||
          (viewport !== null &&
            captureCitedTextSelection(viewport, view.getSelection(), sourceSelector)))
      ) {
        event.preventDefault();
        event.stopPropagation();
        citeButton.click();
        return;
      }
    }
    if (
      backgroundThread ||
      toolbar.contains(event.target as Node) ||
      event.key !== "Tab" ||
      event.shiftKey ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey
    ) {
      return;
    }
    const action = toolbar.querySelector<HTMLButtonElement>("button:enabled");
    if (!action) return;
    event.preventDefault();
    event.stopPropagation();
    action.focus({ preventScroll: true });
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the toolbar DOM node and places it beside the selection before paint
  useLayoutEffect(() => {
    const toolbar = toolbarRef.current;
    if (!toolbar || !selection) return;
    const viewportSize = { width: view.innerWidth, height: view.innerHeight };
    toolbar.style.left = "0px";
    toolbar.style.maxWidth = `${resolveSelectionToolbarMaxWidth({ bounds: selection.placement.bounds, viewport: viewportSize })}px`;
    const position = resolveSelectionToolbarPosition({
      ...selection.placement,
      releaseX: actions ? (selection.placement.releaseX ?? null) : null,
      size: { width: toolbar.offsetWidth, height: toolbar.offsetHeight },
      viewport: viewportSize,
    });
    toolbar.style.left = `${position.x}px`;
    toolbar.style.top = `${position.y}px`;
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drops the uncommitted comment draft held in a ref once the comment popover closes
  useEffect(() => {
    if (!pendingComment) draftCommentRef.current = null;
  }, [pendingComment]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to document selectionchange and keydown to track prose selections in the viewport
  useEffect(() => {
    if (!viewport || !actions) return;
    const clear = () => setSelection(null);
    const update = (releaseX: number | null, { touch }: { readonly touch: boolean }) => {
      const nativeSelection = view.getSelection();
      const captured = captureCitedTextSelection(viewport, nativeSelection, sourceSelector);
      if (!captured || captured.source.closest(".invisible") !== null) {
        clear();
        return;
      }
      const rect = captured.range.getBoundingClientRect();
      const viewportRect = viewport.getBoundingClientRect();
      if (!isSelectionRectVisible(rect, [viewportRect])) {
        clear();
        return;
      }
      const common = captured.range.commonAncestorContainer;
      const walker = view.document.createTreeWalker(common, NodeFilter.SHOW_TEXT);
      let node = common.nodeType === Node.TEXT_NODE ? common : walker.nextNode();
      let visible = false;
      for (; node && !visible; node = walker.nextNode()) {
        if (!captured.range.intersectsNode(node)) continue;
        if (node.parentElement && getComputedStyle(node.parentElement).userSelect === "none")
          continue;
        const fragment = view.document.createRange();
        fragment.selectNodeContents(node);
        if (node === captured.range.startContainer) {
          fragment.setStart(node, captured.range.startOffset);
        }
        if (node === captured.range.endContainer) {
          fragment.setEnd(node, captured.range.endOffset);
        }
        if (!fragment.toString().trim()) continue;
        const lines = Array.from(fragment.getClientRects());
        if (!lines.some((line) => isSelectionRectVisible(line, [viewportRect]))) continue;
        const clips = [viewportRect, ...selectionClipRects(node.parentElement, viewport)];
        visible = lines.some((line) => isSelectionRectVisible(line, clips));
      }
      if (!visible) {
        clear();
        return;
      }
      const rawLabel = captured.source.dataset.quoteSource?.trim();
      setSelection({
        text: captured.selector.text,
        sourceLabel: rawLabel || undefined,
        source: captured.source,
        range: captured.range,
        placement: {
          bounds: touch ? intersectTouchBounds(view, viewportRect) : viewportRect,
          selection: rect,
          anchorLeft: captured.source.getBoundingClientRect().left,
          releaseX,
          avoidSystemMenu: touch,
        },
      });
    };
    const observer = observeSelectionActions({
      element: viewport,
      getActionElement: () => toolbarRef.current,
      restoreAfterScroll: true,
      immediateMultiClick: true,
      onSelection: update,
      onDismiss: clear,
    });
    observerRef.current = observer;
    if (!hiddenThread) view.document.addEventListener("keydown", handleKeyDown, true);
    view.document.addEventListener("selectionchange", observer.selectionChanged);
    return () => {
      view.document.removeEventListener("keydown", handleKeyDown, true);
      view.document.removeEventListener("selectionchange", observer.selectionChanged);
      observer.dispose();
      observerRef.current = null;
    };
  }, [actions, hiddenThread, sourceSelector, view, viewport]);

  if (!actions) return null;

  const dismissToolbar = () => {
    observerRef.current?.cancel();
    setSelection(null);
  };

  const tooLong = selection !== null && selection.text.length > ASSISTANT_CITATION_MAX_TEXT_LENGTH;

  const cite = (event: MouseEvent<HTMLButtonElement>) => {
    if (!selection || tooLong) return false;
    const quote = buildQuote({ text: selection.text, sourceLabel: selection.sourceLabel });
    if (!quote || !actions.cite(quote, { focus: false })) return false;
    let clickedAt: { readonly x: number; readonly y: number } | undefined;
    if (
      !selection.placement.avoidSystemMenu &&
      event.detail > 0 &&
      !("pointerType" in event.nativeEvent && event.nativeEvent.pointerType === "touch")
    ) {
      const sourceRect = selection.source.getBoundingClientRect();
      clickedAt = { x: event.clientX - sourceRect.left, y: event.clientY - sourceRect.top };
    }
    const nextPending: PendingQuoteComment = {
      quote,
      source: selection.source,
      range: selection.range,
      clickedAt,
    };
    view.getSelection()?.removeAllRanges();
    dismissToolbar();
    setPendingComment(nextPending);
    return true;
  };

  const askInSideChat = actions.askInSideChat
    ? () => {
        if (!selection || tooLong) return;
        const quote = buildQuote({ text: selection.text, sourceLabel: selection.sourceLabel });
        if (!quote || !actions.askInSideChat?.(quote)) return;
        view.getSelection()?.removeAllRanges();
        dismissToolbar();
      }
    : undefined;

  const commitComment = (comment: string): boolean => {
    if (!pendingComment) return true;
    const trimmed = comment.trim();
    const updated =
      trimmed !== pendingComment.quote.text
        ? { ...pendingComment.quote, text: trimmed }
        : pendingComment.quote;
    if (trimmed !== pendingComment.quote.text) {
      actions.updateComment(updated);
    }
    actions.onCommitCite?.(updated);
    return true;
  };

  const settleDraft = (reason: string): boolean => {
    if (!pendingComment) return true;
    const dismissal = resolveAssistantCitationCommentDismissal({
      reason,
      draft: draftCommentRef.current,
      savedComment: pendingComment.quote.text || undefined,
    });
    if (dismissal.kind === "commit") return commitComment(dismissal.comment);
    return dismissal.kind !== "keep-open";
  };

  const settleDraftOnClose = (reason: string): boolean => {
    if (reason === "escape-key") {
      if (commentEditorRef.current?.confirmDiscard()) return false;
      commentEditorRef.current?.cancelDictation();
      if (pendingComment) actions.remove(pendingComment.quote.id);
      return true;
    }
    const finishing = commentEditorRef.current?.finish((comment) => {
      draftCommentRef.current = comment;
      if (settleDraft(reason)) setPendingComment(null);
    });
    return !finishing && settleDraft(reason);
  };

  const popupAnchor = pendingComment
    ? {
        contextElement: viewport ?? pendingComment.source,
        getBoundingClientRect: () => resolveQuoteAnchorRect(pendingComment, viewport),
      }
    : undefined;

  const menuPortalTarget =
    viewport?.closest<HTMLElement>('[data-slot="dialog-viewport"]') ??
    portalContainer ??
    view.document.body;

  return (
    <>
      {selection
        ? createPortal(
            <AssistantSelectionMenu
              ref={toolbarRef}
              citeButtonRef={citeButtonRef}
              tooLong={tooLong}
              onCite={cite}
              onAskInSideChat={askInSideChat}
              dismiss={dismissToolbar}
            />,
            menuPortalTarget,
          )
        : null}
      {pendingComment ? (
        <Popover
          open={!voiceSetupOpen}
          onOpenChange={(open, eventDetails) => {
            if (!open && !settleDraftOnClose(eventDetails.reason)) {
              eventDetails.cancel();
              return;
            }
            if (!open) setPendingComment(null);
          }}
        >
          <PopoverPopup
            keepMounted
            {...composerFloatingLayerProps}
            side={pendingComment.clickedAt ? "top" : "bottom"}
            align="end"
            alignOffset={
              pendingComment.clickedAt
                ? () => -(saveOffset(commentPopupRef.current)?.x ?? 0)
                : undefined
            }
            sideOffset={
              pendingComment.clickedAt
                ? ({ side, positioner }) => {
                    const offset = saveOffset(commentPopupRef.current);
                    if (!offset || side !== "top") return 4;
                    const right = resolveQuoteAnchorRect(pendingComment, viewport).right + offset.x;
                    return right > view.innerWidth - 8 || right - positioner.width < 8
                      ? 4
                      : -offset.y;
                  }
                : undefined
            }
            anchor={popupAnchor}
            initialFocus={() => {
              const input = commentInputRef.current;
              if (input) {
                input.focus({ preventScroll: true });
                input.setSelectionRange(input.value.length, input.value.length);
                input.scrollTop = input.scrollHeight;
              }
              return false;
            }}
            finalFocus={
              actions.focusComposer
                ? () => {
                    const activeElement = document.activeElement;
                    if (
                      activeElement === document.body ||
                      (activeElement !== null && commentPopupRef.current?.contains(activeElement))
                    ) {
                      actions.focusComposer?.();
                    }
                    return false;
                  }
                : undefined
            }
            ref={commentPopupRef}
            aria-label={gt`Edit citation comment`}
            width="md"
            padding="compact"
            onPointerDown={(event) => event.stopPropagation()}
          >
            <AssistantCitationCommentEditor
              key={pendingComment.quote.id}
              citation={{ comment: pendingComment.quote.text || undefined, environmentId }}
              environmentId={environmentId}
              projectId={projectId}
              inputRef={commentInputRef}
              editorRef={commentEditorRef}
              speechTarget={{ ownerKey: `prose-quote:${pendingComment.quote.id}` }}
              onVoiceSetupOpenChange={setVoiceSetupOpen}
              onDraftChange={(comment) => {
                draftCommentRef.current = comment;
              }}
              onSubmit={(comment) => {
                if (!commitComment(comment)) return false;
                setPendingComment(null);
                actions.focusComposer?.();
                return true;
              }}
              {...(actions.submitAndSend
                ? {
                    onSubmitAndSend: (comment: string) => {
                      if (!commitComment(comment)) return false;
                      setPendingComment(null);
                      return actions.submitAndSend?.() ?? false;
                    },
                  }
                : {})}
              onCancel={() => {
                actions.remove(pendingComment.quote.id);
                setPendingComment(null);
                actions.focusComposer?.();
              }}
            />
          </PopoverPopup>
        </Popover>
      ) : null}
    </>
  );
}
