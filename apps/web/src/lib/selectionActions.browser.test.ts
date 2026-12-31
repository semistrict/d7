import { describe, expect, it, vi } from "vite-plus/test";
import {
  intersectTouchBounds,
  observeSelectionActions,
  resolveSelectionToolbarPosition,
} from "./selectionActions";

describe("observeSelectionActions", () => {
  it("consumes Escape only while an action element is shown", () => {
    using stack = new DisposableStack();
    // A side chat pane listens around the viewport; the main chat listens on the window.
    const pane = stack.adopt(document.body.appendChild(document.createElement("div")), (e) =>
      e.remove(),
    );
    const element = pane.appendChild(document.createElement("div"));
    let actionElement: HTMLElement | null = document.createElement("button");
    const onDismiss = vi.fn(() => {
      actionElement = null;
    });
    const actions = observeSelectionActions({
      element,
      getActionElement: () => actionElement,
      onSelection: () => {},
      onDismiss,
    });
    stack.defer(() => actions.dispose());
    const reached: string[] = [];
    const onPane = () => reached.push("pane");
    const onWindow = () => reached.push("window");
    pane.addEventListener("keydown", onPane);
    window.addEventListener("keydown", onWindow);
    stack.defer(() => {
      pane.removeEventListener("keydown", onPane);
      window.removeEventListener("keydown", onWindow);
    });
    const escape = (target: EventTarget) => {
      const event = new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      });
      target.dispatchEvent(event);
      return event.defaultPrevented;
    };

    expect(escape(element)).toBe(true);
    expect(reached).toEqual([]);
    expect(escape(element)).toBe(false);
    expect(reached).toEqual(["pane", "window"]);

    reached.length = 0;
    actionElement = document.createElement("button");
    expect(escape(document.body)).toBe(true);
    expect(reached).toEqual([]);
    expect(onDismiss).toHaveBeenCalledTimes(3);
  });

  it("shows the actions again when the window regains focus with the same selection", async () => {
    using stack = new DisposableStack();
    const element = stack.adopt(document.body.appendChild(document.createElement("p")), (e) =>
      e.remove(),
    );
    element.textContent = "Selected reply text";
    let shown = false;
    const actions = observeSelectionActions({
      element,
      restoreAfterScroll: true,
      onSelection: () => {
        shown = window.getSelection()?.toString() === "Selected reply text";
      },
      onDismiss: () => {
        shown = false;
      },
    });
    stack.defer(() => actions.dispose());
    stack.defer(() => window.getSelection()?.removeAllRanges());
    element.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, isPrimary: true }));
    window.getSelection()?.selectAllChildren(element);
    element.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, isPrimary: true }));
    element.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, detail: 1 }));
    await expect.poll(() => shown).toBe(true);

    window.dispatchEvent(new FocusEvent("blur"));
    window.dispatchEvent(new FocusEvent("focus"));

    expect(window.getSelection()?.toString()).toBe("Selected reply text");
    await expect.poll(() => shown).toBe(true);
  });

  it("keeps the actions while a scroller that does not hold the selection scrolls", async () => {
    using stack = new DisposableStack();
    const element = stack.adopt(document.body.appendChild(document.createElement("div")), (e) =>
      e.remove(),
    );
    const reply = element.appendChild(document.createElement("p"));
    reply.textContent = "Selected reply text";
    // A running command's output follows its own end beside the reply.
    const output = element.appendChild(document.createElement("div"));
    output.style.cssText = "height: 40px; overflow: auto";
    output.appendChild(document.createElement("div")).style.height = "400px";
    let shown = false;
    const actions = observeSelectionActions({
      element,
      restoreAfterScroll: true,
      onSelection: () => {
        shown = true;
      },
      onDismiss: () => {
        shown = false;
      },
    });
    stack.defer(() => actions.dispose());
    stack.defer(() => window.getSelection()?.removeAllRanges());
    reply.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, isPrimary: true }));
    window.getSelection()?.selectAllChildren(reply);
    reply.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, isPrimary: true }));
    reply.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, detail: 1 }));
    await expect.poll(() => shown).toBe(true);

    const scrolled = new Promise((resolve) =>
      output.addEventListener("scroll", resolve, { once: true }),
    );
    output.scrollTop = output.scrollHeight;
    await scrolled;

    expect(shown).toBe(true);
  });

  it("shows actions after a touch long-press that cancels the pointer", async () => {
    using stack = new DisposableStack();
    const element = stack.adopt(document.body.appendChild(document.createElement("p")), (e) =>
      e.remove(),
    );
    element.textContent = "Selected mobile reply";
    const calls: Array<{ releaseX: number | null; touch: boolean }> = [];
    const actions = observeSelectionActions({
      element,
      restoreAfterScroll: true,
      onSelection: (releaseX, meta) => {
        if (window.getSelection()?.toString() === "Selected mobile reply") {
          calls.push({ releaseX, touch: meta.touch });
        }
      },
      onDismiss: () => {},
    });
    stack.defer(() => actions.dispose());
    stack.defer(() => window.getSelection()?.removeAllRanges());
    document.addEventListener("selectionchange", actions.selectionChanged);
    stack.defer(() => document.removeEventListener("selectionchange", actions.selectionChanged));

    element.dispatchEvent(
      new PointerEvent("pointerdown", { bubbles: true, isPrimary: true, pointerType: "touch" }),
    );
    window.getSelection()?.selectAllChildren(element);
    window.dispatchEvent(
      new PointerEvent("pointercancel", { bubbles: true, isPrimary: true, pointerType: "touch" }),
    );

    await expect.poll(() => calls).toEqual([{ releaseX: null, touch: true }]);
  });

  it("shows actions on touch pointerup without mouseup and on native touch contextmenu", async () => {
    using stack = new DisposableStack();
    const element = stack.adopt(document.body.appendChild(document.createElement("p")), (e) =>
      e.remove(),
    );
    element.textContent = "Android touch selection";
    let shown = false;
    let lastTouch = false;
    const actions = observeSelectionActions({
      element,
      restoreAfterScroll: true,
      onSelection: (_releaseX, meta) => {
        shown = window.getSelection()?.toString() === "Android touch selection";
        lastTouch = meta.touch;
      },
      onDismiss: () => {
        shown = false;
      },
    });
    stack.defer(() => actions.dispose());
    stack.defer(() => window.getSelection()?.removeAllRanges());

    // Touch pointerup without compatibility mouseup.
    element.dispatchEvent(
      new PointerEvent("pointerdown", { bubbles: true, isPrimary: true, pointerType: "touch" }),
    );
    window.getSelection()?.selectAllChildren(element);
    window.dispatchEvent(
      new PointerEvent("pointerup", { bubbles: true, isPrimary: true, pointerType: "touch" }),
    );
    await expect.poll(() => shown).toBe(true);
    expect(lastTouch).toBe(true);

    // Android long-press contextmenu (unhandled by app) followed by pointercancel on the same touch.
    element.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
        isPrimary: true,
        pointerId: 7,
        pointerType: "touch",
      }),
    );
    expect(shown).toBe(false);
    element.dispatchEvent(
      new PointerEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        pointerType: "touch",
      }),
    );
    window.dispatchEvent(
      new PointerEvent("pointercancel", {
        bubbles: true,
        isPrimary: true,
        pointerId: 7,
        pointerType: "touch",
      }),
    );
    await expect.poll(() => shown).toBe(true);

    // A prevented touch contextmenu (e.g. custom link menu) followed by pointercancel stays dismissed.
    const preventContextMenu = (event: Event) => event.preventDefault();
    element.addEventListener("contextmenu", preventContextMenu);
    stack.defer(() => element.removeEventListener("contextmenu", preventContextMenu));
    element.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
        isPrimary: true,
        pointerId: 8,
        pointerType: "touch",
      }),
    );
    element.dispatchEvent(
      new PointerEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        pointerType: "touch",
      }),
    );
    window.dispatchEvent(
      new PointerEvent("pointercancel", {
        bubbles: true,
        isPrimary: true,
        pointerId: 8,
        pointerType: "touch",
      }),
    );
    expect(actions.pending).toBe(false);
    expect(shown).toBe(false);
    element.removeEventListener("contextmenu", preventContextMenu);

    // Desktop mouse contextmenu stays dismissed.
    element.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
        isPrimary: true,
        button: 2,
        pointerType: "mouse",
      }),
    );
    element.dispatchEvent(
      new PointerEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        pointerType: "mouse",
      }),
    );
    expect(actions.pending).toBe(false);
    expect(shown).toBe(false);
  });

  it("restores touch actions on handle selectionchange and preserves the toolbar across action tap", async () => {
    using stack = new DisposableStack();
    const element = stack.adopt(document.body.appendChild(document.createElement("p")), (e) =>
      e.remove(),
    );
    element.textContent = "Handle adjusted text";
    const actionButton = stack.adopt(
      document.body.appendChild(document.createElement("button")),
      (e) => e.remove(),
    );
    let shown = false;
    const actions = observeSelectionActions({
      element,
      getActionElement: () => (shown ? actionButton : null),
      restoreAfterScroll: true,
      onSelection: () => {
        shown = window.getSelection()?.toString() === "Handle adjusted text";
      },
      onDismiss: () => {
        shown = false;
      },
    });
    stack.defer(() => actions.dispose());
    stack.defer(() => window.getSelection()?.removeAllRanges());
    document.addEventListener("selectionchange", actions.selectionChanged);
    stack.defer(() => document.removeEventListener("selectionchange", actions.selectionChanged));

    // Initial touch selection, then dismiss via Escape.
    element.dispatchEvent(
      new PointerEvent("pointerdown", { bubbles: true, isPrimary: true, pointerType: "touch" }),
    );
    window.getSelection()?.selectAllChildren(element);
    window.dispatchEvent(
      new PointerEvent("pointercancel", { bubbles: true, isPrimary: true, pointerType: "touch" }),
    );
    await expect.poll(() => shown).toBe(true);

    element.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(shown).toBe(false);

    // Dragging a native handle fires selectionchange without pointerdown on element.
    document.dispatchEvent(new Event("selectionchange"));
    await expect.poll(() => shown).toBe(true);

    // Tapping the action button must not dismiss the toolbar if selection collapses before click.
    actionButton.dispatchEvent(
      new PointerEvent("pointerdown", { bubbles: true, isPrimary: true, pointerType: "touch" }),
    );
    window.getSelection()?.removeAllRanges();
    document.dispatchEvent(new Event("selectionchange"));
    expect(actions.pending).toBe(false);
    expect(shown).toBe(true);
  });
});

describe("resolveSelectionToolbarPosition", () => {
  it("docks touch toolbars at the bottom clear of the OS callout, flipping to top near the bottom edge", () => {
    const bounds = { left: 0, top: 56, right: 390, bottom: 700 };
    const viewport = { width: 390, height: 844 };
    const size = { width: 260, height: 40 };

    const middle = resolveSelectionToolbarPosition({
      bounds,
      viewport,
      selection: { top: 330, bottom: 350 },
      anchorLeft: 80,
      avoidSystemMenu: true,
      size,
    });
    expect(middle).toEqual({ x: 65, y: 652 });

    const nearBottom = resolveSelectionToolbarPosition({
      bounds,
      viewport,
      selection: { top: 610, bottom: 635 },
      anchorLeft: 80,
      avoidSystemMenu: true,
      size,
    });
    expect(nearBottom).toEqual({ x: 65, y: 64 });
  });

  it("intersects DOMRect bounds with a zoomed/panned visual viewport on all four edges", () => {
    const domRect = new DOMRect(0, 56, 390, 644);
    const zoomedView = {
      innerWidth: 390,
      innerHeight: 844,
      visualViewport: { offsetLeft: 40, offsetTop: 250, width: 280, height: 400 },
    } as unknown as Window;

    const clipped = intersectTouchBounds(zoomedView, domRect);
    expect(clipped).toEqual({ left: 40, top: 250, right: 320, bottom: 650 });

    const flipped = resolveSelectionToolbarPosition({
      bounds: clipped,
      viewport: { width: 390, height: 844 },
      selection: { top: 600, bottom: 620 },
      anchorLeft: 80,
      avoidSystemMenu: true,
      size: { width: 220, height: 40 },
    });
    expect(flipped).toEqual({ x: 70, y: 258 });
  });
});
