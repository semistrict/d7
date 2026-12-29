import { type Ref, type RefObject, useLayoutEffect } from "react";

import type { AppRouter } from "../router";
import { isHTMLElementOfAnyWindow, isShadowRootOfAnyWindow } from "./ownerWindow";

const MAX_ACTIVE_ELEMENT_DEPTH = 16;

const trackedDocuments = new Set<Document>();
const strictModeBlurredElements = new WeakSet<HTMLInputElement>();
let mayHoldSecureInput = false;

function getDeepActiveElement(doc: Document): Element | null {
  let active: Element | null = doc.activeElement;
  for (let depth = 0; depth < MAX_ACTIVE_ELEMENT_DEPTH && active; depth += 1) {
    if (active.shadowRoot && isShadowRootOfAnyWindow(active.shadowRoot)) {
      const nested = active.shadowRoot.activeElement;
      if (!nested || nested === active) break;
      active = nested;
      continue;
    }
    if (active.tagName === "IFRAME" || active.tagName === "FRAME") {
      try {
        const childDoc = (active as HTMLIFrameElement).contentDocument;
        if (childDoc?.activeElement) {
          active = childDoc.activeElement;
          continue;
        }
      } catch {
        // Cross-origin frame: stay on the frame element so callers treat it as opaque.
      }
    }
    break;
  }
  return active;
}

function isSecureTextElement(target: EventTarget | null): boolean {
  if (!isHTMLElementOfAnyWindow(target)) return false;
  if (target.tagName === "INPUT" && (target as HTMLInputElement).type === "password") {
    return true;
  }
  if (target.hasAttribute("data-secret-input")) {
    return true;
  }
  const view = target.ownerDocument.defaultView;
  if (!view) return false;
  const security = view.getComputedStyle(target).getPropertyValue("-webkit-text-security").trim();
  return security !== "" && security !== "none";
}

function isOpaqueOrSecureElement(target: EventTarget | null): boolean {
  if (!isHTMLElementOfAnyWindow(target)) return false;
  return (
    target.tagName === "WEBVIEW" ||
    target.tagName === "IFRAME" ||
    target.tagName === "FRAME" ||
    isSecureTextElement(target)
  );
}

function anyFocusedDocumentHoldsSecureInput(): boolean {
  for (const doc of trackedDocuments) {
    if (!doc.hasFocus()) continue;
    const active = getDeepActiveElement(doc);
    if (isOpaqueOrSecureElement(active)) return true;
  }
  return false;
}

/**
 * Releases any leaked macOS Carbon Secure Event Input lock in the desktop host
 * unless a focused D7 window still holds focus in a password/masked input or embedded frame.
 */
function releaseDesktopSecureInput(): void {
  const release = window.desktopBridge?.releaseSecureInput;
  if (!release) return;
  if (anyFocusedDocumentHoldsSecureInput()) return;
  mayHoldSecureInput = false;
  void release().catch(() => undefined);
}

/**
 * Blurs a focused secure input before submission or unmount so Blink emits
 * `TEXT_INPUT_TYPE_NONE` cleanly before the element disappears, then releases any leaked lock.
 */
export function blurSecureInputElement(
  element: HTMLInputElement | null | undefined,
  options?: { readonly deferRelease?: boolean },
): boolean {
  if (!window.desktopBridge?.releaseSecureInput) return false;
  let blurred = false;
  if (element && element.ownerDocument.activeElement === element) {
    element.blur();
    blurred = true;
  }
  if (blurred || mayHoldSecureInput) {
    if (options?.deferRelease) {
      queueMicrotask(() => {
        if (element && strictModeBlurredElements.has(element)) return;
        releaseDesktopSecureInput();
      });
    } else {
      releaseDesktopSecureInput();
    }
  }
  return blurred;
}

/** Blurs the focused password/masked input inside `container`, if any, before submit or unmount. */
export function blurFocusedSecureInput(container: Element | Document | null | undefined): boolean {
  if (!window.desktopBridge?.releaseSecureInput) return false;
  if (!container) return false;
  const doc =
    container.nodeType === Node.DOCUMENT_NODE ? (container as Document) : container.ownerDocument;
  if (!doc) return false;
  const active = getDeepActiveElement(doc);
  if (
    !isHTMLElementOfAnyWindow(active) ||
    !isSecureTextElement(active) ||
    (container !== doc && !container.contains(active))
  ) {
    return false;
  }
  active.blur();
  releaseDesktopSecureInput();
  return true;
}

/** Assigns a DOM node to an optional forwarded React ref without mutating props inside render. */
export function assignInputRef(
  externalRef: Ref<HTMLInputElement> | undefined,
  node: HTMLInputElement | null,
): void {
  if (typeof externalRef === "function") {
    externalRef(node);
  } else if (externalRef && typeof externalRef === "object") {
    externalRef.current = node;
  }
}

/**
 * Blurs a password/masked input synchronously in layout-effect cleanup on macOS desktop before
 * React detaches the node, while restoring focus across React Strict Mode's synchronous replay.
 */
export function useBlurSecureInputOnUnmount(
  ref: RefObject<HTMLInputElement | null>,
  enabled = true,
): void {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- blur focused password input before unmount on macOS desktop so Carbon releases Secure Event Input
  useLayoutEffect(() => {
    if (!enabled || !window.desktopBridge?.releaseSecureInput) return;
    const mounted = ref.current;
    if (mounted && strictModeBlurredElements.delete(mounted) && mounted.isConnected) {
      mounted.focus({ preventScroll: true });
    }
    return () => {
      const current = ref.current;
      if (blurSecureInputElement(current, { deferRelease: true }) && current) {
        strictModeBlurredElements.add(current);
        queueMicrotask(() => {
          strictModeBlurredElements.delete(current);
        });
      }
    };
  }, [enabled, ref]);
}

/**
 * Tracks focus transitions off password/masked inputs and embedded frames (`<webview>`, `<iframe>`)
 * so leaked macOS Secure Event Input locks are cleared even while the user remains in D7.
 */
export function startSecureInputHygiene(view: Window, router?: AppRouter): () => void {
  if (!window.desktopBridge?.releaseSecureInput) {
    return () => {};
  }
  const doc = view.document;
  trackedDocuments.add(doc);

  let pendingRelease = false;
  const scheduleReleaseCheck = () => {
    if (pendingRelease) return;
    pendingRelease = true;
    queueMicrotask(() => {
      pendingRelease = false;
      if (!mayHoldSecureInput) return;
      if (anyFocusedDocumentHoldsSecureInput()) return;
      releaseDesktopSecureInput();
    });
  };

  const onFocusIn = (event: FocusEvent) => {
    if (isOpaqueOrSecureElement(event.target)) {
      mayHoldSecureInput = true;
      return;
    }
    if (mayHoldSecureInput || isOpaqueOrSecureElement(event.relatedTarget)) {
      releaseDesktopSecureInput();
    }
  };

  const onFocusOut = (event: FocusEvent) => {
    if (!mayHoldSecureInput && !isOpaqueOrSecureElement(event.target)) return;
    if (isOpaqueOrSecureElement(event.relatedTarget)) {
      mayHoldSecureInput = true;
      return;
    }
    mayHoldSecureInput = true;
    scheduleReleaseCheck();
  };

  const onInput = (event: Event) => {
    if (isSecureTextElement(event.target)) {
      mayHoldSecureInput = true;
    }
  };

  const onPointerDown = (event: PointerEvent) => {
    if (
      isHTMLElementOfAnyWindow(event.target) &&
      (event.target.tagName === "WEBVIEW" ||
        event.target.tagName === "IFRAME" ||
        event.target.tagName === "FRAME")
    ) {
      mayHoldSecureInput = true;
      return;
    }
    if (mayHoldSecureInput && !isOpaqueOrSecureElement(event.target)) {
      scheduleReleaseCheck();
    }
  };

  // Focus entering a cross-origin iframe blurs the outer window while activeElement stays on the iframe.
  const onWindowBlur = () => {
    if (isOpaqueOrSecureElement(getDeepActiveElement(doc))) {
      mayHoldSecureInput = true;
    }
  };

  doc.addEventListener("focusin", onFocusIn, true);
  doc.addEventListener("focusout", onFocusOut, true);
  doc.addEventListener("input", onInput, true);
  doc.addEventListener("pointerdown", onPointerDown, true);
  view.addEventListener("blur", onWindowBlur);

  const unsubscribeRouter = router
    ? router.subscribe("onResolved", () => {
        if ((mayHoldSecureInput || doc.hasFocus()) && !anyFocusedDocumentHoldsSecureInput()) {
          releaseDesktopSecureInput();
        }
      })
    : undefined;

  return () => {
    doc.removeEventListener("focusin", onFocusIn, true);
    doc.removeEventListener("focusout", onFocusOut, true);
    doc.removeEventListener("input", onInput, true);
    doc.removeEventListener("pointerdown", onPointerDown, true);
    view.removeEventListener("blur", onWindowBlur);
    unsubscribeRouter?.();
    trackedDocuments.delete(doc);
  };
}
