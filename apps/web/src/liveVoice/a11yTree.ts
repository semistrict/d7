/* oxlint-disable t3code/no-untranslated-copy -- accessibility tree snapshots are structured context for the Realtime voice model, not user-facing UI copy */

export interface A11yTreeOptions {
  /** Root element to walk (defaults to document.body). */
  readonly root?: HTMLElement | null;
  /** Maximum characters in the serialized accessibility tree (default 14_000). */
  readonly maxChars?: number;
  /** Maximum nodes emitted (default 320). */
  readonly maxNodes?: number;
  /** Callback invoked for every referenceable element to assign a stable ref id (e.g. ui-1). */
  readonly registerRef: (el: HTMLElement) => string;
}

export interface A11yNodeGeometry {
  readonly ref: string;
  readonly role: string;
  readonly name: string;
  readonly interactive: boolean;
  readonly isContainer: boolean;
  readonly rect: {
    readonly left: number;
    readonly top: number;
    readonly right: number;
    readonly bottom: number;
    readonly width: number;
    readonly height: number;
  };
}

export interface A11yTreeSnapshot {
  readonly tree: string;
  readonly nodeCount: number;
  readonly truncated: boolean;
  readonly focusedRef: string | null;
  readonly focusedSummary: string | null;
  readonly openDialogs: ReadonlyArray<string>;
  readonly nodes: ReadonlyArray<A11yNodeGeometry>;
}

const INTERACTIVE_ROLES = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "combobox",
  "listbox",
  "option",
  "checkbox",
  "radio",
  "switch",
  "tab",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "slider",
  "spinbutton",
  "treeitem",
]);

const LANDMARK_ROLES = new Set([
  "banner",
  "navigation",
  "main",
  "complementary",
  "contentinfo",
  "region",
  "dialog",
  "alertdialog",
  "log",
  "status",
  "alert",
  "tablist",
  "toolbar",
  "menu",
  "form",
  "search",
]);

const STRUCTURAL_ROLES = new Set([
  "heading",
  "article",
  "list",
  "listitem",
  "table",
  "row",
  "cell",
  "columnheader",
  "rowheader",
  "tabpanel",
  "group",
  "tree",
  "code",
  "blockquote",
  "img",
  "progressbar",
  "separator",
]);

const LEAF_NAME_ROLES = new Set([
  "button",
  "link",
  "tab",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "option",
  "heading",
  "checkbox",
  "radio",
  "switch",
  "columnheader",
  "rowheader",
]);

const IGNORED_TAGS = new Set([
  "SCRIPT",
  "STYLE",
  "NOSCRIPT",
  "TEMPLATE",
  "SVG",
  "PATH",
  "META",
  "LINK",
  "HEAD",
]);

function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function escapeQuote(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function truncateText(value: string, maxLen: number): string {
  if (value.length <= maxLen) return value;
  return `${value.slice(0, Math.max(0, maxLen - 1))}…`;
}

function isInsideLiveVoice(el: Element | null): boolean {
  return Boolean(el?.closest("[data-live-voice-root]"));
}

function isHiddenFromA11y(el: HTMLElement): boolean {
  if (!el.isConnected || isInsideLiveVoice(el)) return true;
  if (el.hidden || el.getAttribute("aria-hidden") === "true" || el.hasAttribute("inert")) {
    return true;
  }
  const style = window.getComputedStyle(el);
  if (style.display === "none" || style.visibility === "hidden") {
    return true;
  }
  // Treat zero-opacity leaf elements as hidden, but allow animated/transitioning wrappers if they have visible area.
  if (style.opacity === "0" && el.childElementCount === 0) {
    return true;
  }
  return false;
}

function intersectsViewport(el: HTMLElement): boolean {
  const rect = el.getBoundingClientRect();
  if (rect.width <= 0 && rect.height <= 0) {
    // Elements with `display: contents` report a zero rect while their children are visible.
    return window.getComputedStyle(el).display === "contents";
  }
  const margin = 24;
  return (
    rect.bottom >= -margin &&
    rect.right >= -margin &&
    rect.top <= window.innerHeight + margin &&
    rect.left <= window.innerWidth + margin
  );
}

function computeImplicitRole(el: HTMLElement): string | null {
  const explicit = el.getAttribute("role")?.trim().toLowerCase();
  if (explicit) {
    if (explicit === "none" || explicit === "presentation") return null;
    return explicit.split(/\s+/)[0] ?? null;
  }

  // Recognize key T3 Code regions even when rendered as semantic divs
  if (el.getAttribute("data-sidebar") === "sidebar") return "navigation";
  if (el.hasAttribute("data-chat-messages")) return "log";
  if (el.hasAttribute("data-right-panel")) return "complementary";
  if (el.hasAttribute("data-terminal-drawer")) return "region";
  if (el.hasAttribute("data-chat-composer")) return "region";

  switch (el.tagName) {
    case "BUTTON":
    case "SUMMARY":
      return "button";
    case "A":
      return el.hasAttribute("href") ? "link" : null;
    case "INPUT": {
      const type = (el.getAttribute("type") ?? "text").toLowerCase();
      if (type === "hidden") return null;
      if (type === "checkbox") return "checkbox";
      if (type === "radio") return "radio";
      if (type === "search") return "searchbox";
      if (type === "range") return "slider";
      if (type === "number") return "spinbutton";
      if (type === "button" || type === "submit" || type === "reset") return "button";
      return "textbox";
    }
    case "TEXTAREA":
      return "textbox";
    case "SELECT":
      return el.hasAttribute("multiple") ? "listbox" : "combobox";
    case "OPTION":
      return "option";
    case "H1":
    case "H2":
    case "H3":
    case "H4":
    case "H5":
    case "H6":
      return "heading";
    case "NAV":
      return "navigation";
    case "MAIN":
      return "main";
    case "ASIDE":
      return "complementary";
    case "HEADER":
      return el.closest("article, section, main") ? null : "banner";
    case "FOOTER":
      return el.closest("article, section, main") ? null : "contentinfo";
    case "ARTICLE":
      return "article";
    case "DIALOG":
      return "dialog";
    case "FORM":
      return "form";
    case "SECTION":
      return el.hasAttribute("aria-label") || el.hasAttribute("aria-labelledby") ? "region" : null;
    case "UL":
    case "OL":
      return "list";
    case "LI":
      return "listitem";
    case "TABLE":
      return "table";
    case "TR":
      return "row";
    case "TH":
      return "columnheader";
    case "TD":
      return "cell";
    case "PRE":
      return "code";
    case "BLOCKQUOTE":
      return "blockquote";
    case "IMG":
      return el.getAttribute("alt")?.trim() ? "img" : null;
    case "PROGRESS":
      return "progressbar";
    default:
      if (el.getAttribute("contenteditable") === "true") {
        return "textbox";
      }
      return null;
  }
}

function resolveAriaLabelledBy(el: HTMLElement): string {
  const ids = el.getAttribute("aria-labelledby")?.trim();
  if (!ids) return "";
  const parts: string[] = [];
  for (const id of ids.split(/\s+/)) {
    const target = document.getElementById(id);
    if (target) {
      const text = normalizeWhitespace(target.textContent ?? "");
      if (text) parts.push(text);
    }
  }
  return parts.join(" ");
}

function resolveAssociatedLabel(el: HTMLElement): string {
  if (
    el instanceof HTMLInputElement ||
    el instanceof HTMLTextAreaElement ||
    el instanceof HTMLSelectElement
  ) {
    if (el.labels && el.labels.length > 0) {
      const parts = Array.from(el.labels)
        .map((label) => normalizeWhitespace(label.textContent ?? ""))
        .filter(Boolean);
      if (parts.length > 0) return parts.join(" ");
    }
  }
  return "";
}

export function computeAccessibleName(el: HTMLElement, role: string | null): string {
  const labelledBy = resolveAriaLabelledBy(el);
  if (labelledBy) return truncateText(labelledBy, 120);

  const ariaLabel = el.getAttribute("aria-label")?.trim();
  if (ariaLabel) return truncateText(normalizeWhitespace(ariaLabel), 120);

  const associated = resolveAssociatedLabel(el);
  if (associated) return truncateText(associated, 120);

  if (el.tagName === "IMG") {
    const alt = el.getAttribute("alt")?.trim();
    if (alt) return truncateText(normalizeWhitespace(alt), 100);
  }

  if (el.hasAttribute("data-sidebar")) return "Sidebar";
  if (el.hasAttribute("data-chat-messages")) return "Messages";
  if (el.hasAttribute("data-right-panel")) return "Right panel";
  if (el.hasAttribute("data-terminal-drawer")) return "Terminal";
  if (el.hasAttribute("data-chat-composer")) return "Composer";

  const placeholder = el.getAttribute("placeholder")?.trim();
  const title = el.getAttribute("title")?.trim();

  if (role && LEAF_NAME_ROLES.has(role)) {
    const text = normalizeWhitespace(el.innerText || el.textContent || "");
    if (text) return truncateText(text, 120);
  }

  if (placeholder) return truncateText(normalizeWhitespace(placeholder), 100);
  if (title) return truncateText(normalizeWhitespace(title), 100);

  return "";
}

function computeControlValue(el: HTMLElement, role: string | null): string | null {
  if (el instanceof HTMLInputElement) {
    if (el.type === "password") {
      return el.value.length > 0 ? "[masked]" : "";
    }
    if (el.type === "checkbox" || el.type === "radio" || el.type === "button") {
      return null;
    }
    return truncateText(normalizeWhitespace(el.value), 120);
  }
  if (el instanceof HTMLTextAreaElement) {
    return truncateText(normalizeWhitespace(el.value), 160);
  }
  if (el instanceof HTMLSelectElement) {
    const selected = el.selectedOptions[0]?.textContent;
    return selected ? truncateText(normalizeWhitespace(selected), 80) : el.value;
  }
  if (role === "textbox" && el.getAttribute("contenteditable") === "true") {
    return truncateText(normalizeWhitespace(el.innerText || el.textContent || ""), 160);
  }
  const valueText = el.getAttribute("aria-valuetext") ?? el.getAttribute("aria-valuenow");
  if (valueText !== null && valueText.trim().length > 0) {
    return truncateText(valueText.trim(), 60);
  }
  return null;
}

function computeAccessibleStates(el: HTMLElement, role: string | null): string[] {
  const states: string[] = [];

  if (document.activeElement === el) {
    states.push("focused");
  }

  if (
    el.getAttribute("aria-disabled") === "true" ||
    ("disabled" in el && Boolean((el as HTMLButtonElement).disabled))
  ) {
    states.push("disabled");
  }

  const ariaChecked = el.getAttribute("aria-checked");
  if (ariaChecked === "true" || ariaChecked === "mixed") {
    states.push(ariaChecked === "mixed" ? "checked=mixed" : "checked");
  } else if (
    el instanceof HTMLInputElement &&
    (el.type === "checkbox" || el.type === "radio") &&
    el.checked
  ) {
    states.push("checked");
  } else if (
    (role === "switch" || role === "checkbox") &&
    (el.getAttribute("data-state") === "checked" || el.hasAttribute("data-checked"))
  ) {
    states.push("checked");
  }

  if (
    el.getAttribute("aria-selected") === "true" ||
    el.getAttribute("data-selected") === "true" ||
    el.getAttribute("data-active") === "true"
  ) {
    states.push("selected");
  }

  const expanded = el.getAttribute("aria-expanded");
  if (expanded === "true") states.push("expanded");
  else if (expanded === "false") states.push("collapsed");

  const pressed = el.getAttribute("aria-pressed");
  if (pressed === "true") states.push("pressed");

  const current = el.getAttribute("aria-current");
  if (current && current !== "false") {
    states.push(`current=${current}`);
  }

  if (role === "heading") {
    const ariaLevel = el.getAttribute("aria-level");
    const tagMatch = /^H([1-6])$/.exec(el.tagName);
    const level = ariaLevel ?? tagMatch?.[1];
    if (level) states.push(`level=${level}`);
  }

  if (el.getAttribute("aria-modal") === "true") {
    states.push("modal");
  }

  if (
    el.getAttribute("aria-readonly") === "true" ||
    (el instanceof HTMLInputElement && el.readOnly)
  ) {
    states.push("readonly");
  }

  return states;
}

function shouldAssignRef(el: HTMLElement, role: string | null): boolean {
  if (!role) return false;
  if (INTERACTIVE_ROLES.has(role)) return true;
  if (LANDMARK_ROLES.has(role)) return true;
  if (STRUCTURAL_ROLES.has(role)) return true;
  const tabIndex = el.getAttribute("tabindex");
  if (tabIndex !== null && tabIndex !== "-1") return true;
  return false;
}

function isScrollableForA11y(el: HTMLElement): boolean {
  const style = window.getComputedStyle(el);
  const oy = style.overflowY;
  return (
    (oy === "auto" || oy === "scroll" || oy === "overlay") && el.scrollHeight > el.clientHeight + 24
  );
}

export function buildAccessibilityTree(options: A11yTreeOptions): A11yTreeSnapshot {
  const root = options.root ?? document.body;
  const maxChars = options.maxChars ?? 14_000;
  const maxNodes = options.maxNodes ?? 320;

  if (!root) {
    return {
      tree: "",
      nodeCount: 0,
      truncated: false,
      focusedRef: null,
      focusedSummary: null,
      openDialogs: [],
      nodes: [],
    };
  }

  const lines: string[] = [];
  const nodes: A11yNodeGeometry[] = [];
  const recordedRefs = new Set<string>();
  let charCount = 0;
  let nodeCount = 0;
  let truncated = false;
  let focusedRef: string | null = null;
  let focusedSummary: string | null = null;
  const openDialogs: string[] = [];

  const recordGeometry = (
    el: HTMLElement,
    ref: string,
    role: string,
    name: string,
    isContainer: boolean,
  ): void => {
    if (recordedRefs.has(ref)) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 1 || rect.height <= 1) return;
    recordedRefs.add(ref);
    nodes.push({
      ref,
      role,
      name,
      interactive: INTERACTIVE_ROLES.has(role),
      isContainer,
      rect: {
        left: rect.left,
        top: rect.top,
        right: rect.right,
        bottom: rect.bottom,
        width: rect.width,
        height: rect.height,
      },
    });
  };

  const pushLine = (depth: number, content: string): boolean => {
    if (nodeCount >= maxNodes || charCount >= maxChars) {
      truncated = true;
      return false;
    }
    const indent = "  ".repeat(Math.min(depth, 10));
    const line = `${indent}- ${content}`;
    if (charCount + line.length + 1 > maxChars && lines.length > 0) {
      truncated = true;
      return false;
    }
    lines.push(line);
    charCount += line.length + 1;
    nodeCount += 1;
    return true;
  };

  const emitTextWithRef = (ownerEl: HTMLElement | null, text: string, depth: number): void => {
    const snippet = truncateText(text, 240);
    if (ownerEl && ownerEl !== document.body && ownerEl !== document.documentElement) {
      const rect = ownerEl.getBoundingClientRect();
      if (rect.width > 4 && rect.height > 4) {
        const ref = options.registerRef(ownerEl);
        recordGeometry(ownerEl, ref, "text", truncateText(text, 80), false);
        pushLine(depth, `text [ref=${ref}]: "${escapeQuote(snippet)}"`);
        return;
      }
    }
    pushLine(depth, `text: "${escapeQuote(snippet)}"`);
  };

  const emitDirectText = (el: HTMLElement, depth: number): void => {
    let buffer = "";
    for (const child of Array.from(el.childNodes)) {
      if (child.nodeType === Node.TEXT_NODE) {
        const piece = normalizeWhitespace(child.textContent ?? "");
        if (piece) {
          buffer = buffer ? `${buffer} ${piece}` : piece;
        }
      }
    }
    if (!buffer) return;
    emitTextWithRef(el, buffer, depth);
  };

  const walk = (node: Node, depth: number): void => {
    if (truncated) return;

    if (node.nodeType === Node.TEXT_NODE) {
      const text = normalizeWhitespace(node.textContent ?? "");
      if (text) {
        emitTextWithRef(node.parentElement, text, depth);
      }
      return;
    }

    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as HTMLElement;
    if (IGNORED_TAGS.has(el.tagName)) return;
    if (isHiddenFromA11y(el)) return;
    if (!intersectsViewport(el)) return;

    const role = computeImplicitRole(el);
    const isMeaningfulRole =
      role !== null &&
      (INTERACTIVE_ROLES.has(role) || LANDMARK_ROLES.has(role) || STRUCTURAL_ROLES.has(role));

    if (!isMeaningfulRole) {
      // Collapse generic wrapper divs/spans so only semantic roles and visible text appear.
      const children = Array.from(el.childNodes);
      // Merge adjacent inline text inside simple text-only wrappers into one clean text line.
      const hasSemanticOrBlockChild = children.some(
        (child) =>
          child.nodeType === Node.ELEMENT_NODE &&
          !IGNORED_TAGS.has((child as Element).tagName) &&
          !["SPAN", "STRONG", "EM", "B", "I", "CODE", "SMALL", "MARK", "TIME"].includes(
            (child as Element).tagName,
          ),
      );
      if (!hasSemanticOrBlockChild && children.length > 0) {
        const inlineText = normalizeWhitespace(el.innerText || el.textContent || "");
        if (inlineText) {
          emitTextWithRef(el, truncateText(inlineText, 260), depth);
          return;
        }
      }
      for (const child of children) {
        walk(child, depth);
        if (truncated) break;
      }
      return;
    }

    const name = computeAccessibleName(el, role);
    const states = computeAccessibleStates(el, role);
    const value = computeControlValue(el, role);
    const assignable = shouldAssignRef(el, role) || isScrollableForA11y(el);
    const ref = assignable ? options.registerRef(el) : null;
    if (ref) {
      const displayName =
        name ||
        value ||
        truncateText(normalizeWhitespace(el.innerText || el.textContent || ""), 80);
      const isContainer =
        LANDMARK_ROLES.has(role) ||
        role === "list" ||
        role === "table" ||
        role === "tree" ||
        role === "tabpanel" ||
        role === "group";
      recordGeometry(el, ref, role, displayName, isContainer);
    }

    if (role === "dialog" || role === "alertdialog") {
      openDialogs.push(name || "Dialog");
    }

    const tokens: string[] = [role];
    if (name) {
      tokens.push(`"${escapeQuote(name)}"`);
    }
    if (ref) {
      tokens.push(`[ref=${ref}]`);
    }
    for (const state of states) {
      tokens.push(`[${state}]`);
    }
    if (isScrollableForA11y(el)) {
      const maxScroll = Math.max(1, el.scrollHeight - el.clientHeight);
      const pct = Math.round((el.scrollTop / maxScroll) * 100);
      tokens.push(`[scroll=${pct}%]`);
    }

    if (document.activeElement === el) {
      focusedRef = ref;
      focusedSummary = `${role}${name ? ` "${name}"` : ""}${ref ? ` [${ref}]` : ""}`;
    }

    // For leaf controls whose text is already captured as the accessible name, emit one clean line.
    if (role === "code") {
      const snippet = truncateText(normalizeWhitespace(el.innerText || el.textContent || ""), 280);
      const header = snippet ? `${tokens.join(" ")}: "${escapeQuote(snippet)}"` : tokens.join(" ");
      pushLine(depth, header);
      return;
    }

    if (
      role === "textbox" ||
      role === "searchbox" ||
      role === "combobox" ||
      role === "spinbutton" ||
      role === "slider"
    ) {
      const line =
        value !== null ? `${tokens.join(" ")}: "${escapeQuote(value)}"` : tokens.join(" ");
      pushLine(depth, line);
      return;
    }

    if (LEAF_NAME_ROLES.has(role)) {
      // Only descend if the button/link contains nested interactive controls (rare) or had no name.
      const hasNestedInteractive = Boolean(
        el.querySelector("button, a[href], input, select, textarea, [role='button']"),
      );
      if (!hasNestedInteractive) {
        if (!name) {
          const fallback = truncateText(
            normalizeWhitespace(el.innerText || el.textContent || ""),
            120,
          );
          if (fallback) tokens.push(`"${escapeQuote(fallback)}"`);
        }
        pushLine(depth, tokens.join(" "));
        return;
      }
    }

    // Container / landmark / article / list / listitem / dialog
    const beforeChildrenCount = lines.length;
    if (!pushLine(depth, `${tokens.join(" ")}:`)) return;

    const childNodes = Array.from(el.childNodes);
    const hasOnlyText = childNodes.every((child) => child.nodeType === Node.TEXT_NODE);
    if (hasOnlyText) {
      emitDirectText(el, depth + 1);
    } else {
      for (const child of childNodes) {
        walk(child, depth + 1);
        if (truncated) break;
      }
    }

    // Remove trailing colon if no children were emitted underneath this container.
    if (lines.length === beforeChildrenCount + 1) {
      const idx = beforeChildrenCount;
      const emitted = lines[idx];
      if (emitted && emitted.endsWith(":")) {
        // Drop completely empty unlabelled structural containers (`list`, `group`, `article`, `listitem`)
        const isUnlabelledContainer =
          !name && !ref && !LANDMARK_ROLES.has(role) && !INTERACTIVE_ROLES.has(role);
        if (isUnlabelledContainer) {
          lines.pop();
          charCount -= emitted.length + 1;
          nodeCount -= 1;
        } else {
          lines[idx] = emitted.slice(0, -1);
          charCount -= 1;
        }
      }
    }
  };

  for (const child of Array.from(root.childNodes)) {
    walk(child, 0);
    if (truncated) break;
  }

  return {
    tree: lines.join("\n"),
    nodeCount,
    truncated,
    focusedRef,
    focusedSummary,
    openDialogs,
    nodes,
  };
}
