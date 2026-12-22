import { SIDE_PANEL_PAGE_PROTOCOL } from "@t3tools/shared/sidePanelPage";

interface SidePanelPageOptions {
  /** Where the page's own server appears to it, without a trailing slash. */
  readonly basePath: string;
  /** Someone else's page: they may look and scroll, and nothing they do reaches it. */
  readonly viewOnly: boolean;
}

/** A page may run its own code, but reach nothing except its own server. */
const SIDE_PANEL_SANDBOX = "sandbox allow-scripts allow-forms";

export function sidePanelContentSecurityPolicy(origin: string, basePath: string): string {
  const own = `${origin}${basePath}/`;
  const ownSocket = own.replace(/^http/, "ws");
  return [
    "default-src 'none'",
    `script-src ${own} 'unsafe-inline' 'unsafe-eval' blob:`,
    `style-src ${own} 'unsafe-inline' blob:`,
    `img-src ${own} data: blob:`,
    `font-src ${own} data: blob:`,
    `media-src ${own} data: blob:`,
    `connect-src ${own} ${ownSocket} data: blob:`,
    `worker-src ${own} blob:`,
    `base-uri ${own}`,
    `form-action ${own}`,
    SIDE_PANEL_SANDBOX,
  ].join("; ");
}

const inlineJson = (value: unknown) => JSON.stringify(value).replaceAll("<", "\\u003c");

/**
 * Runs before the page's own scripts. It keeps the page's requests under its base path, stands in
 * for the storage an opaque origin does not have, and gives it the API Flamingo pages have:
 * `document.modelContext`, `site.host`, and the app's colors as CSS variables.
 */
const PAGE_SCRIPT = String.raw`(({ protocol, basePath, viewOnly }) => {
  const rewrite = (input) => {
    if (typeof input !== "string") return input;
    const own = (path) => path === basePath || path.startsWith(basePath + "/");
    if (input.startsWith("/") && !input.startsWith("//")) return own(input) ? input : basePath + input;
    const url = URL.canParse(input, location.href) ? new URL(input, location.href) : null;
    if (url === null || url.host !== location.host || own(url.pathname)) return input;
    url.pathname = basePath + url.pathname;
    return url.href;
  };
  const rewriteUrl = (input) => rewrite(input instanceof URL ? input.href : input);

  // Reading storage throws at an opaque origin, which breaks apps that do so as they start.
  for (const name of ["localStorage", "sessionStorage"]) {
    const methods = {
      getItem(key) { return Object.hasOwn(this, key) ? this[key] : null; },
      setItem(key, value) { this[key] = String(value); },
      removeItem(key) { delete this[key]; },
      clear() { for (const key of Object.keys(this)) delete this[key]; },
      key(index) { return Object.keys(this)[index] ?? null; },
      get length() { return Object.keys(this).length; },
    };
    Object.defineProperty(window, name, { value: Object.create(methods), configurable: true });
  }

  const nativeFetch = window.fetch;
  window.fetch = (input, init) =>
    nativeFetch(input instanceof Request ? new Request(rewrite(input.url), input) : rewriteUrl(input), init);
  const nativeOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    return nativeOpen.call(this, method, rewriteUrl(url), ...rest);
  };
  for (const name of ["EventSource", "WebSocket", "Worker", "SharedWorker"]) {
    if (!window[name]) continue;
    window[name] = new Proxy(window[name], {
      construct: (target, [url, ...rest], self) => Reflect.construct(target, [rewriteUrl(url), ...rest], self),
    });
  }

  // Dev servers hand scripts root paths: imported images, reloaded stylesheets, CSS url().
  const nativeSetAttribute = Element.prototype.setAttribute;
  Element.prototype.setAttribute = function (name, value) {
    return nativeSetAttribute.call(this, name, /^(?:src|href|poster|action)$/i.test(name) ? rewrite(String(value)) : value);
  };
  const rewriteSetter = (type, property, change) => {
    let owner = type.prototype;
    while (owner && !Object.hasOwn(owner, property)) owner = Object.getPrototypeOf(owner);
    const native = owner && Object.getOwnPropertyDescriptor(owner, property);
    if (!native?.set) return;
    Object.defineProperty(type.prototype, property, {
      ...native,
      set(value) { native.set.call(this, typeof value === "string" ? change(value) : value); },
    });
  };
  for (const type of [HTMLImageElement, HTMLMediaElement, HTMLSourceElement, HTMLScriptElement]) rewriteSetter(type, "src", rewrite);
  for (const type of [HTMLLinkElement, HTMLAnchorElement]) rewriteSetter(type, "href", rewrite);
  rewriteSetter(HTMLStyleElement, "textContent", (css) =>
    css.replace(/(url\(\s*["']?)(\/(?!\/)[^"')]*)/g, (_match, open, url) => open + rewrite(url)));

  let port = null;
  let host = null;
  let loaded = false;
  const tools = new Map();
  const listeners = new Set();
  const send = (message) => port?.postMessage(message);
  const sendTools = () => send({ type: "tools", tools: [...tools.values()].map(({ execute, ...tool }) => tool) });
  const sendState = () => send({ type: "state", state: loaded ? "ready" : "loading" });

  const modelContext = Object.freeze({
    // The same name replaces the tool, so a hot reloaded module can register it again.
    registerTool(tool, { signal } = {}) {
      const { name, description, inputSchema, annotations, execute } = tool ?? {};
      if (typeof name !== "string" || !/^\S{1,128}$/.test(name)) throw new TypeError("A tool needs a name of up to 128 characters, without spaces.");
      if (typeof description !== "string" || description === "" || description.length > 4096) throw new TypeError("The tool " + name + " needs a description of up to 4,096 characters.");
      if (typeof execute !== "function") throw new TypeError("The tool " + name + " needs an execute function.");
      if (tools.size >= 64 && !tools.has(name)) throw new RangeError("A page can offer at most 64 tools.");
      const entry = JSON.parse(JSON.stringify({ name, description, inputSchema, annotations }));
      entry.execute = execute;
      const unregister = () => {
        if (tools.get(name) !== entry) return;
        tools.delete(name);
        sendTools();
      };
      if (signal?.aborted) return { unregister };
      signal?.addEventListener("abort", unregister, { once: true });
      tools.set(name, entry);
      sendTools();
      return { unregister };
    },
    unregisterTool(name) {
      if (tools.delete(name)) sendTools();
    },
  });
  for (const target of [document, navigator]) {
    Object.defineProperty(target, "modelContext", { value: modelContext, configurable: true });
  }

  const siteHost = Object.freeze({
    get embedded() { return host !== null; },
    get context() { return host && { ...host.context }; },
    get appearance() { return host && host.appearance; },
    suggestPrompt(text, { label } = {}) {
      if (port === null || typeof text !== "string" || text.trim() === "") return false;
      send({ type: "suggest-prompt", text, ...(label ? { label: String(label) } : {}) });
      return true;
    },
    onChange(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  });
  window.site = Object.freeze({ host: siteHost });

  const applyHost = (next) => {
    host = { ...host, ...next };
    const root = document.documentElement;
    root.style.colorScheme = host.appearance;
    root.classList.toggle("dark", host.appearance === "dark");
    for (const [name, value] of Object.entries(host.tokens)) root.style.setProperty("--" + name, value);
    for (const listener of [...listeners]) {
      try { listener(siteHost); } catch (error) { reportError(error); }
    }
  };

  const call = async ({ id, name, arguments: input }) => {
    const reply = { type: "call-result", id };
    try {
      const tool = tools.get(name);
      if (!tool) throw new Error("The page has no tool named " + name + ".");
      const result = await tool.execute(input, { ...siteHost.context });
      send({ ...reply, ok: true, result: result === undefined ? null : JSON.parse(JSON.stringify(result)) });
    } catch (error) {
      send({ ...reply, ok: false, error: String(error?.message ?? error) });
    }
  };

  window.addEventListener("message", (event) => {
    if (event.source !== window.parent || event.data?.protocol !== protocol || event.data.type !== "init") return;
    event.stopImmediatePropagation();
    const { context, appearance, tokens } = event.data;
    port = event.ports[0];
    port.onmessage = ({ data }) => {
      if (data.type === "theme") applyHost({ appearance: data.appearance, tokens: data.tokens });
      else if (data.type === "call") void call(data);
    };
    applyHost({ context, appearance, tokens });
    sendState();
    sendTools();
  });
  document.addEventListener("DOMContentLoaded", () => {
    loaded = true;
    sendState();
  });

  window.open = () => null;
  if (viewOnly) {
    const scrollKeys = new Set(["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "PageUp", "PageDown", "Home", "End", " "]);
    const ignored = "click dblclick auxclick contextmenu mousedown mouseup pointerdown pointerup touchstart touchend keydown keypress keyup beforeinput input change submit dragstart drop cut paste";
    for (const type of ignored.split(" ")) {
      window.addEventListener(type, (event) => {
        if (!event.isTrusted) return;
        event.stopImmediatePropagation();
        // Left to the browser, these scroll.
        const scrolls = type.startsWith("touch") || type.startsWith("pointer") || (type.startsWith("key") && scrollKeys.has(event.key));
        if (!scrolls) event.preventDefault();
      }, { capture: true, passive: false });
    }
  }

  window.parent.postMessage({ protocol, type: "ready" }, "*");
})`;

const rewriteRootPaths = (html: string, basePath: string) =>
  html.replace(
    /\b(href|src|action|poster)(\s*=\s*)(["'])(\/(?!\/)[^"']*)\3/gi,
    (match, name: string, equals: string, quote: string, path: string) =>
      path.startsWith(`${basePath}/`)
        ? match
        : `${name}${equals}${quote}${basePath}${path}${quote}`,
  );

/** The page with the script above ahead of everything in it, and its root paths under `basePath`. */
export function preparedSidePanelPage(html: string, options: SidePanelPageOptions): string {
  const page = rewriteRootPaths(html, options.basePath);
  const base = `${options.basePath}/`;
  // Vite imports modules by root path. Browsers that allow one map a page would drop the page's own.
  const importMap = /\btype\s*=\s*["']?importmap/i.test(page)
    ? ""
    : `<script type="importmap">${inlineJson({ imports: { "/": base, [base]: base } })}</script>`;
  const config = inlineJson({ protocol: SIDE_PANEL_PAGE_PROTOCOL, ...options });
  const added = `<script>${PAGE_SCRIPT}(${config});</script>${importMap}`;
  const start = /<head(?:\s[^>]*)?>/i.exec(page) ?? /<html(?:\s[^>]*)?>/i.exec(page);
  // Before the doctype, a script would put the page in quirks mode.
  const at = start
    ? start.index + start[0].length
    : (/^\s*<!doctype[^>]*>/i.exec(page)?.[0].length ?? 0);
  return page.slice(0, at) + added + page.slice(at);
}
