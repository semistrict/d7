import { type Ref, type RefObject, useLayoutEffect } from "react";

import type { AppRouter } from "../router";
import { isHTMLElementOfAnyWindow, isShadowRootOfAnyWindow } from "./ownerWindow";

const trackedDocuments = new Set<Document>();
let mayHoldSecureInput = false;

function getDeepActiveElement(doc: Document): Element | null {
  let active: Element | null = doc.activeElement;
  while (active?.shadowRoot && isShadowRootOfAnyWindow(active.shadowRoot)) {
    const nested = active.shadowRoot.activeElement;
    if (!nested || nested === active) break;
    active = nested;
  }
  return active;
}

export function isSecureTextElement(target: EventTarget | null): boolean {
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

function isWebviewOrSecureElement(target: EventTarget | null): boolean {
  if (!isHTMLElementOfAnyWindow(target)) return false;
  return target.tagName === "WEBVIEW" || isSecureTextElement(target);
}

function anyFocusedDocumentHoldsSecureInput(): boolean {
  for (const doc of trackedDocuments) {
    if (!doc.hasFocus()) continue;
    const active = getDeepActiveElement(doc);
    if (isWebviewOrSecureElement(active)) return true;
  }
  return false;
}

/**
 * Releases any leaked macOS Carbon Secure Event Input lock in the desktop host
 * unless a focused D7 window still holds focus in a password/masked input or preview webview.
 */
export function releaseDesktopSecureInput(): void {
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
export function blurSecureInputElement(element: HTMLInputElement | null | undefined): boolean {
  let blurred = false;
  if (element && element.ownerDocument.activeElement === element) {
    element.blur();
    blurred = true;
  }
  if (blurred || mayHoldSecureInput) {
    releaseDesktopSecureInput();
  }
  return blurred;
}

/** Blurs the focused password/masked input inside `container`, if any, before submit or unmount. */
export function blurFocusedSecureInput(container: Element | Document | null | undefined): boolean {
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
 * Blurs a password/masked input synchronously in layout-effect cleanup (before React detaches
 * the DOM node) so Chromium tears down `ScopedPasswordInputEnabler` cleanly on unmount.
 */
export function useBlurSecureInputOnUnmount(
  ref: RefObject<HTMLInputElement | null>,
  enabled = true,
): void {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- blur focused password input before unmount so macOS releases Secure Event Input
  useLayoutEffect(() => {
    if (!enabled) return;
    return () => {
      blurSecureInputElement(ref.current);
    };
  }, [enabled, ref]);
}

/**
 * Tracks focus transitions off password/masked inputs and `<webview>` guests so leaked macOS
 * Secure Event Input locks are cleared even while the user remains in D7 (for example, when
 * returning to the chat composer to dictate).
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
    if (isWebviewOrSecureElement(event.target)) {
      mayHoldSecureInput = true;
      return;
    }
    if (mayHoldSecureInput || isWebviewOrSecureElement(event.relatedTarget)) {
      releaseDesktopSecureInput();
    }
  };

  const onFocusOut = (event: FocusEvent) => {
    if (!mayHoldSecureInput && !isWebviewOrSecureElement(event.target)) return;
    if (isWebviewOrSecureElement(event.relatedTarget)) {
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
    if (isHTMLElementOfAnyWindow(event.target) && event.target.tagName === "WEBVIEW") {
      mayHoldSecureInput = true;
      return;
    }
    if (mayHoldSecureInput && !isWebviewOrSecureElement(event.target)) {
      scheduleReleaseCheck();
    }
  };

  doc.addEventListener("focusin", onFocusIn, true);
  doc.addEventListener("focusout", onFocusOut, true);
  doc.addEventListener("input", onInput, true);
  doc.addEventListener("pointerdown", onPointerDown, true);

  const unsubscribeRouter = router
    ? router.subscribe("onResolved", () => {
        if (!anyFocusedDocumentHoldsSecureInput()) {
          releaseDesktopSecureInput();
        }
      })
    : undefined;

  return () => {
    doc.removeEventListener("focusin", onFocusIn, true);
    doc.removeEventListener("focusout", onFocusOut, true);
    doc.removeEventListener("input", onInput, true);
    doc.removeEventListener("pointerdown", onPointerDown, true);
    unsubscribeRouter?.();
    trackedDocuments.delete(doc);
  };
}
