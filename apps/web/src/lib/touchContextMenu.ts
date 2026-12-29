import { isElementOfAnyWindow } from "./ownerWindow";

const HOLD_MS = 450;
const MOVE_TOLERANCE = 10;

function menuTarget(event: PointerEvent) {
  const path = event.composedPath().filter(isElementOfAnyWindow);
  const target = path[0];
  if (!target || path.some((node) => node.matches("input, textarea, select, [contenteditable]"))) {
    return null;
  }
  for (const node of path) {
    if (node.hasAttribute("data-touch-menu")) return target;
    // File trees and diffs delegate to rows inside a shadow root.
    const selector = node.getAttribute("data-touch-menu-for");
    if (selector && path.some((part) => part.matches(selector))) return target;
  }
  return null;
}

/** Some touch browsers never send contextmenu. Give the same handler first refusal on a hold. */
export function installTouchContextMenus(doc: Document) {
  const listeners = new AbortController();
  const options = { capture: true, signal: listeners.signal };
  let pending: AbortController | undefined;
  let menu: MouseEvent | undefined;
  let lastPressWasHold = false;
  let blockDoubleClick = false;

  // Prevent compatibility mouse events from moving focus away from the menu.
  function preventTap(event: TouchEvent) {
    if (menu?.defaultPrevented && event.cancelable) event.preventDefault();
  }

  function rememberMenu(event: MouseEvent) {
    menu = event;
    lastPressWasHold = true;
    doc.addEventListener("touchend", preventTap, { ...options, passive: false, once: true });
  }

  function cancel() {
    pending?.abort();
    pending = undefined;
  }

  function reset() {
    cancel();
    doc.removeEventListener("touchend", preventTap, true);
    menu = undefined;
  }

  function start(press: PointerEvent) {
    // Chromium counts a hold as the first tap of a double-click even after touchend is
    // prevented. A quick tap after dismissing the menu must not start renaming the row.
    blockDoubleClick = lastPressWasHold && press.pointerType === "touch";
    lastPressWasHold = false;
    reset();
    if (press.pointerType !== "touch" || !press.isPrimary || press.button !== 0) return;
    const target = menuTarget(press);
    if (!target) return;

    pending = new AbortController();
    const { signal } = pending;
    const { pointerId, clientX, clientY } = press;
    const timer = setTimeout(() => {
      cancel();
      if (!target.isConnected) return;
      const pointer = {
        pointerId,
        clientX,
        clientY,
        pointerType: "touch",
        isPrimary: true,
        bubbles: true,
        composed: true,
      };
      const event = new PointerEvent("contextmenu", { ...pointer, button: 2, cancelable: true });
      if (target.dispatchEvent(event)) return;
      rememberMenu(event);
      // Release pending drag sensors and surfaces that activate on pointerup rather than click.
      target.dispatchEvent(new PointerEvent("pointercancel", pointer));
    }, HOLD_MS);
    signal.addEventListener("abort", () => clearTimeout(timer));
    doc.addEventListener(
      "pointermove",
      (event) => {
        if (
          event.pointerId === pointerId &&
          Math.hypot(event.clientX - clientX, event.clientY - clientY) > MOVE_TOLERANCE
        )
          cancel();
      },
      { capture: true, signal },
    );
    doc.addEventListener("pointerup", cancel, { capture: true, signal });
    doc.addEventListener("pointercancel", cancel, { capture: true, signal });
    doc.addEventListener("dragstart", cancel, { capture: true, signal });
    const path = press.composedPath();
    doc.addEventListener(
      "scroll",
      (event) => {
        if (event.target && path.includes(event.target)) cancel();
      },
      { capture: true, signal },
    );
  }

  function followUp(event: MouseEvent) {
    // A native menu can arrive on either side of the timer. Keep the first handled event
    // through release, including a compatibility click retargeted to the newly opened menu.
    if (event.type === "contextmenu" && pending) {
      cancel();
      rememberMenu(event);
      return;
    }
    if (event.type === "dblclick") {
      if (!blockDoubleClick && !menu?.defaultPrevented) return;
    } else if (!menu?.defaultPrevented || (event.type === "click" && event.detail === 0)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }

  doc.addEventListener("pointerdown", start, options);
  doc.addEventListener("contextmenu", followUp, options);
  doc.addEventListener("click", followUp, options);
  doc.addEventListener("dblclick", followUp, options);
  doc.addEventListener("keydown", reset, options);
  doc.addEventListener("visibilitychange", reset, options);
  doc.defaultView?.addEventListener("blur", reset, { signal: listeners.signal });
  return () => {
    reset();
    listeners.abort();
  };
}
