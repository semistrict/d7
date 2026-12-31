export const SELECTION_MULTI_CLICK_INTERVAL_MS = 500;
const SELECTION_SCROLL_SETTLE_MS = 150;
const SELECTION_TOOLBAR_GAP = 6;
const SELECTION_TOOLBAR_MARGIN = 8;
// Mobile browsers draw a native Copy/Look Up callout (~56px) plus selection handles (~24px)
// directly above or below the selection, on top of web content. Keep touch toolbars clear of it.
const TOUCH_SYSTEM_MENU_CLEARANCE = 88;
// Where the cursor sits across the toolbar: over its first action, past the border and padding.
const RELEASE_INSET = 16;

type SelectionToolbarSpace = {
  bounds: SelectionRect;
  viewport: { width: number; height: number };
};

export function intersectTouchBounds(view: Window, bounds: SelectionRect): SelectionRect {
  const vv = view.visualViewport;
  const left = vv ? vv.offsetLeft : 0;
  const top = vv ? vv.offsetTop : 0;
  const right = vv ? vv.offsetLeft + vv.width : view.innerWidth;
  const bottom = vv ? vv.offsetTop + vv.height : view.innerHeight;
  return {
    left: Math.max(bounds.left, left),
    top: Math.max(bounds.top, top),
    right: Math.min(bounds.right, right),
    bottom: Math.min(bounds.bottom, bottom),
  };
}

/** The widest a selection toolbar can be inside the visible part of `bounds`. */
export function resolveSelectionToolbarMaxWidth({ bounds, viewport }: SelectionToolbarSpace) {
  const width = Math.min(bounds.right, viewport.width) - Math.max(bounds.left, 0);
  return Math.max(0, width - 2 * SELECTION_TOOLBAR_MARGIN);
}

/**
 * Places a selection toolbar below the selection (or above if needed) aligned with `releaseX` or
 * `anchorLeft`. With `avoidSystemMenu` (touch), docks centered at the bottom of `bounds` clear of
 * the OS selection callout and handles, flipping to the top edge near the bottom.
 */
export function resolveSelectionToolbarPosition(
  options: SelectionToolbarSpace & {
    selection: { top: number; bottom: number };
    anchorLeft: number;
    releaseX?: number | null;
    avoidSystemMenu?: boolean;
    size: { width: number; height: number };
  },
) {
  const { bounds, selection, anchorLeft, releaseX, avoidSystemMenu, size, viewport } = options;
  const minLeft = Math.max(bounds.left, 0) + SELECTION_TOOLBAR_MARGIN;
  const maxLeft = Math.min(bounds.right, viewport.width) - SELECTION_TOOLBAR_MARGIN - size.width;
  const minTop = Math.max(bounds.top, 0) + SELECTION_TOOLBAR_MARGIN;
  const maxTop = Math.min(bounds.bottom, viewport.height) - SELECTION_TOOLBAR_MARGIN - size.height;
  if (avoidSystemMenu) {
    const visibleLeft = Math.max(bounds.left, 0);
    const visibleRight = Math.min(bounds.right, viewport.width);
    const centeredLeft = (visibleLeft + visibleRight - size.width) / 2;
    const clampedMaxTop = Math.max(minTop, maxTop);
    const bottomClearance = clampedMaxTop - selection.bottom;
    const topClearance = selection.top - (minTop + size.height);
    const y =
      bottomClearance >= TOUCH_SYSTEM_MENU_CLEARANCE
        ? clampedMaxTop
        : topClearance >= TOUCH_SYSTEM_MENU_CLEARANCE
          ? minTop
          : bottomClearance >= topClearance
            ? clampedMaxTop
            : minTop;
    return {
      x: Math.max(minLeft, Math.min(centeredLeft, maxLeft)),
      y,
    };
  }
  const left = releaseX == null ? anchorLeft : releaseX - RELEASE_INSET;
  const below = Math.max(selection.bottom + SELECTION_TOOLBAR_GAP, minTop);
  const above = Math.min(selection.top - SELECTION_TOOLBAR_GAP - size.height, maxTop);
  return {
    x: Math.max(minLeft, Math.min(left, maxLeft)),
    y: below <= maxTop ? below : above >= minTop ? above : Math.max(minTop, maxTop),
  };
}

type SelectionRect = { left: number; top: number; right: number; bottom: number };

/** The boxes that clip `element`'s content, from itself up to but excluding `until`. */
export function selectionClipRects(element: Element | null, until: Element | null = null) {
  const clips: SelectionRect[] = [];
  for (let current = element; current && current !== until; current = current.parentElement) {
    const style = getComputedStyle(current);
    const clipX = style.overflowX !== "visible";
    const clipY = style.overflowY !== "visible";
    if (!clipX && !clipY) continue;
    const bounds = current.getBoundingClientRect();
    const left = bounds.left + current.clientLeft;
    const top = bounds.top + current.clientTop;
    clips.push({
      left: clipX ? left : -Infinity,
      right: clipX ? left + current.clientWidth : Infinity,
      top: clipY ? top : -Infinity,
      bottom: clipY ? top + current.clientHeight : Infinity,
    });
  }
  return clips;
}

export function isSelectionRectVisible(rect: SelectionRect, clips: readonly SelectionRect[]) {
  const { left, top, right, bottom } = intersectSelectionRects(rect, clips);
  return right > left && bottom > top;
}

export function intersectSelectionRects(rect: SelectionRect, clips: readonly SelectionRect[]) {
  let { left, top, right, bottom } = rect;
  for (const clip of clips) {
    left = Math.max(left, clip.left);
    top = Math.max(top, clip.top);
    right = Math.min(right, clip.right);
    bottom = Math.min(bottom, clip.bottom);
  }
  return { left, top, right, bottom };
}

/**
 * Interactive popovers pass getActionElement to keep editing their fields from replacing the
 * captured source selection.
 */
export function observeSelectionActions({
  element,
  getActionElement,
  restoreAfterScroll = false,
  immediateMultiClick = false,
  onSelection,
  onDismiss,
}: {
  element: HTMLElement;
  getActionElement?: () => HTMLElement | null;
  restoreAfterScroll?: boolean;
  /**
   * Show double- and triple-click selections at once instead of waiting out the multi-click
   * interval. The action must then sit clear of the spot where a following click lands.
   */
  immediateMultiClick?: boolean;
  /** `releaseX` is where a single-click mouse or pen drag let go; null for every other selection. */
  onSelection: (releaseX: number | null, meta: { readonly touch: boolean }) => void;
  onDismiss: (reason: "interaction" | "cancel") => void;
}) {
  const document = element.ownerDocument;
  const view = document.defaultView!;
  let pointerDown = false;
  let gestureActive = false;
  let dismissed = false;
  let restorable = false;
  let restoreOnFocus = false;
  let actionPressed = false;
  let actionPressTimer: number | null = null;
  let releaseX: number | null = null;
  let timer: number | null = null;
  let frame: number | null = null;
  let touch = false;
  let touchGesturePointerId: number | null = null;
  let touchContextMenuEvent: MouseEvent | null = null;
  let lastPointerType: string | null = null;

  const isActionTarget = (target: EventTarget | null) =>
    target !== null && (getActionElement?.()?.contains(target as Node) ?? false);

  const isTouchMode = () =>
    lastPointerType !== null
      ? lastPointerType === "touch"
      : (view.matchMedia?.("(pointer: coarse)").matches ?? false);

  const clearActionPressed = () => {
    actionPressed = false;
    if (actionPressTimer !== null) {
      view.clearTimeout(actionPressTimer);
      actionPressTimer = null;
    }
  };
  const releaseActionPressed = () => {
    if (actionPressTimer !== null) view.clearTimeout(actionPressTimer);
    actionPressTimer = view.setTimeout(() => {
      actionPressTimer = null;
      actionPressed = false;
    }, 0);
  };
  const cancelPending = () => {
    if (timer !== null) view.clearTimeout(timer);
    if (frame !== null) view.cancelAnimationFrame(frame);
    timer = frame = null;
  };
  const cancel = () => {
    cancelPending();
    pointerDown = gestureActive = false;
    touchGesturePointerId = null;
    touchContextMenuEvent = null;
    dismissed = true;
    restorable = restoreOnFocus = false;
  };
  const dismiss = () => {
    cancel();
    onDismiss("cancel");
  };
  const onContextMenu = (event: MouseEvent) => {
    const touchEvent =
      ("pointerType" in event && event.pointerType === "touch") || (touch && gestureActive);
    if (touchEvent) {
      // Android Chrome fires contextmenu on long-press text selection; keep listening unless a custom menu claims it.
      pointerDown = false;
      gestureActive = false;
      dismissed = false;
      touchContextMenuEvent = event;
      schedule(0, null);
      queueMicrotask(() => {
        if (touchContextMenuEvent === event) touchContextMenuEvent = null;
        if (event.defaultPrevented) dismiss();
      });
      return;
    }
    cancel();
    onDismiss("interaction");
  };
  const schedule = (delay: number, x: number | null = null) => {
    const touchMode = isTouchMode();
    restorable = true;
    releaseX = touchMode ? null : x;
    cancelPending();
    timer = view.setTimeout(() => {
      timer = null;
      frame = view.requestAnimationFrame(() => {
        frame = null;
        onSelection(releaseX, { touch: touchMode });
      });
    }, delay);
  };
  const onPointerDown = (event: PointerEvent) => {
    if (!event.isPrimary) return;
    if (event.pointerType) lastPointerType = event.pointerType;
    if (isActionTarget(event.target)) {
      actionPressed = true;
      if (actionPressTimer !== null) {
        view.clearTimeout(actionPressTimer);
        actionPressTimer = null;
      }
      cancel();
      return;
    }
    clearActionPressed();
    cancelPending();
    pointerDown = event.button === 0;
    const inside = element.contains(event.target as Node);
    gestureActive = false;
    touchGesturePointerId = null;
    touchContextMenuEvent = null;
    dismissed = true;
    restorable = restoreOnFocus = false;
    if (inside) onDismiss("interaction");
    else if (getActionElement?.()) onDismiss("cancel");
  };
  const onSelectionStart = (event: PointerEvent) => {
    if (!event.isPrimary) return;
    const target = event.target as Element | null;
    if (target?.closest("button, [role=button]")) return;
    gestureActive = event.button === 0 && !event.defaultPrevented;
    dismissed = !gestureActive;
    touch = event.pointerType === "touch";
    touchGesturePointerId = touch && gestureActive ? event.pointerId : null;
  };
  const onPointerUp = (event: PointerEvent) => {
    if (!event.isPrimary) return;
    if (actionPressed) {
      releaseActionPressed();
      return;
    }
    if (touchGesturePointerId === event.pointerId) touchGesturePointerId = null;
    // Preventing pointerdown (for example on a toolbar) can suppress mouseup.
    if (event.button === 0) {
      pointerDown = false;
      if (event.pointerType === "touch" && gestureActive) {
        gestureActive = false;
        schedule(0, null);
      }
    }
  };
  const onPointerCancel = (event: PointerEvent) => {
    if (!event.isPrimary) return;
    if (actionPressed) {
      releaseActionPressed();
      return;
    }
    const matchingTouchGesture =
      event.pointerType === "touch" &&
      (gestureActive ||
        (touchGesturePointerId !== null && event.pointerId === touchGesturePointerId));
    if (matchingTouchGesture) {
      if (touchContextMenuEvent?.defaultPrevented) {
        dismiss();
        return;
      }
      // Mobile browsers cancel the pointer when native text selection or scrolling takes over.
      touchGesturePointerId = null;
      pointerDown = false;
      gestureActive = false;
      dismissed = false;
      schedule(0, null);
      return;
    }
    dismiss();
  };
  const onMouseUp = (event: MouseEvent) => {
    if (event.button !== 0) return;
    pointerDown = false;
    if (!gestureActive) return;
    gestureActive = false;
    if (event.detail >= 2) {
      schedule(immediateMultiClick ? 0 : SELECTION_MULTI_CLICK_INTERVAL_MS);
    } else {
      schedule(0, touch ? null : event.clientX);
    }
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.currentTarget === document && event.composedPath().includes(element)) return;
    if (isActionTarget(event.target) && event.key !== "Escape") return;
    if (event.key === "Escape") {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      if (getActionElement?.()) {
        event.preventDefault();
        event.stopPropagation();
      }
      dismiss();
    } else if (!pointerDown) {
      cancelPending();
      gestureActive = false;
      dismissed = false;
    }
  };
  const onFocusIn = (event: FocusEvent) => {
    if (isActionTarget(event.target)) cancel();
    else if (!pointerDown && getActionElement?.()) dismiss();
  };
  const onBlur = () => {
    // Focus inside the action element cancels the observer while its actions stay shown.
    const restore = (!dismissed && restorable) || Boolean(getActionElement?.());
    dismiss();
    restoreOnFocus = restore;
  };
  const onFocus = () => {
    if (!restoreOnFocus) return;
    restoreOnFocus = dismissed = false;
    schedule(0, releaseX);
  };
  const scrollMovesSelection = (scroller: Node) => {
    const selection = document.getSelection();
    if (!selection || selection.isCollapsed) return true;
    const range = selection.getRangeAt(0);
    const common = range.commonAncestorContainer;
    // A selection in a shadow tree is outside `element` here, so what moves it is unknown.
    if (!element.contains(common) || scroller.contains(common)) return true;
    if (!range.intersectsNode(scroller)) return false;
    // A triple-click range can end at offset 0 of the next block without selecting its text.
    const inside = range.cloneRange();
    if (!scroller.contains(range.startContainer)) inside.setStart(scroller, 0);
    if (!scroller.contains(range.endContainer)) inside.setEnd(scroller, scroller.childNodes.length);
    return inside.toString() !== "";
  };
  const onScroll = (event: Event) => {
    if (!scrollMovesSelection(event.target as Node)) return;
    cancelPending();
    releaseX = null;
    // Autoscroll during a drag must not cancel that gesture's eventual release.
    if (!pointerDown) {
      if (restoreAfterScroll && !dismissed && restorable) schedule(SELECTION_SCROLL_SETTLE_MS);
      else dismissed = true;
    }
    onDismiss("cancel");
  };
  const onResize = () => {
    if (isTouchMode() && !pointerDown && !dismissed && restorable) {
      cancelPending();
      releaseX = null;
      schedule(SELECTION_SCROLL_SETTLE_MS, null);
      onDismiss("cancel");
      return;
    }
    dismiss();
  };

  document.addEventListener("pointerdown", onPointerDown, true);
  element.addEventListener("pointerdown", onSelectionStart);
  view.addEventListener("pointerup", onPointerUp);
  view.addEventListener("mouseup", onMouseUp);
  view.addEventListener("pointercancel", onPointerCancel);
  element.addEventListener("keydown", onKeyDown);
  document.addEventListener("keydown", onKeyDown);
  document.addEventListener("focusin", onFocusIn);
  element.addEventListener("contextmenu", onContextMenu, true);
  element.addEventListener("scroll", onScroll, true);
  view.addEventListener("blur", onBlur);
  view.addEventListener("focus", onFocus);
  view.addEventListener("resize", onResize);
  view.visualViewport?.addEventListener("resize", onResize);
  view.visualViewport?.addEventListener("scroll", onResize);

  return {
    get pending() {
      return timer !== null || frame !== null;
    },
    cancel,
    selectionChanged(event?: Event) {
      if (actionPressed || isActionTarget(document.activeElement)) return;
      if (pointerDown || gestureActive) {
        onDismiss("cancel");
        return;
      }
      if (dismissed) {
        const nativeSelection = document.getSelection();
        if (
          event?.type === "selectionchange" &&
          isTouchMode() &&
          !restoreOnFocus &&
          nativeSelection !== null &&
          !nativeSelection.isCollapsed
        ) {
          dismissed = false;
        } else {
          return;
        }
      }
      if (timer === null && frame === null) {
        schedule(0);
      }
    },
    dispose() {
      clearActionPressed();
      cancel();
      document.removeEventListener("pointerdown", onPointerDown, true);
      element.removeEventListener("pointerdown", onSelectionStart);
      view.removeEventListener("pointerup", onPointerUp);
      view.removeEventListener("mouseup", onMouseUp);
      view.removeEventListener("pointercancel", onPointerCancel);
      element.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("focusin", onFocusIn);
      element.removeEventListener("contextmenu", onContextMenu, true);
      element.removeEventListener("scroll", onScroll, true);
      view.removeEventListener("blur", onBlur);
      view.removeEventListener("focus", onFocus);
      view.removeEventListener("resize", onResize);
      view.visualViewport?.removeEventListener("resize", onResize);
      view.visualViewport?.removeEventListener("scroll", onResize);
    },
  };
}
