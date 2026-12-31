import { defineTool, type Extension } from "./cloud-pi-tool.ts";
import { arr, bool, lit, num, obj, opt, str, union } from "@earendil-works/pi-schema";
import type { DoAgentToolExec } from "../../../server/src/cloudflare/doAgentLoop.ts";

export interface CloudPiBrowserHost {
  readonly getBrowserBinding: () => Fetcher | undefined;
  readonly getVm?: () => Promise<DoAgentToolExec>;
  readonly onToolStart?: (call: {
    readonly conversationId?: string;
    readonly name: string;
    readonly input: string;
  }) => void;
  readonly onToolEnd?: (call: {
    readonly conversationId?: string;
    readonly name: string;
    readonly input: string;
    readonly output: string;
    readonly isError?: boolean;
  }) => void;
}

interface CdpPending {
  readonly resolve: (value: Record<string, unknown>) => void;
  readonly reject: (err: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface BrowserTabState {
  readonly tabId: string;
  readonly sessionId: string;
  readonly targetId: string;
  readonly cdpSessionId: string;
  readonly ws: WebSocket;
  readonly pending: Map<number, CdpPending>;
  nextCmdId: number;
  url: string;
  title: string;
  viewport: { width: number; height: number };
}

interface ConversationBrowserBucket {
  readonly tabs: Map<string, BrowserTabState>;
  activeTabId: string | null;
}

export class CloudBrowserSessionManager {
  readonly #getBinding: () => Fetcher | undefined;
  readonly #buckets = new Map<string, ConversationBrowserBucket>();

  constructor(getBinding: () => Fetcher | undefined) {
    this.#getBinding = getBinding;
  }

  closeAll(): void {
    for (const { tabs } of this.#buckets.values()) {
      for (const tab of tabs.values()) tab.ws.close(1000, "Machine unlinked");
    }
    this.#buckets.clear();
  }

  #scopeKey(conversationId?: string): string {
    return conversationId?.trim() || "__default__";
  }

  #bucket(conversationId?: string): ConversationBrowserBucket {
    const key = this.#scopeKey(conversationId);
    let bucket = this.#buckets.get(key);
    if (!bucket) {
      bucket = { tabs: new Map(), activeTabId: null };
      this.#buckets.set(key, bucket);
    }
    return bucket;
  }

  listTabs(conversationId?: string) {
    const bucket = this.#buckets.get(this.#scopeKey(conversationId));
    if (!bucket) return [];
    return [...bucket.tabs.values()].map((tab) => ({
      tabId: tab.tabId,
      sessionId: tab.sessionId,
      url: tab.url,
      title: tab.title,
      viewport: tab.viewport,
      active: tab.tabId === bucket.activeTabId,
    }));
  }

  getTab(conversationId?: string, tabId?: string): BrowserTabState | null {
    const bucket = this.#buckets.get(this.#scopeKey(conversationId));
    if (!bucket) return null;
    const id = tabId?.trim() || bucket.activeTabId;
    if (!id) return null;
    return bucket.tabs.get(id) ?? null;
  }

  async sendCdp(
    tab: BrowserTabState,
    method: string,
    params: Record<string, unknown> = {},
    options?: { readonly timeoutMs?: number; readonly useRoot?: boolean },
  ): Promise<Record<string, unknown>> {
    const id = ++tab.nextCmdId;
    const timeoutMs = options?.timeoutMs ?? 20_000;
    const envelope: Record<string, unknown> = { id, method, params };
    if (!options?.useRoot && tab.cdpSessionId) {
      envelope.sessionId = tab.cdpSessionId;
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        tab.pending.delete(id);
        reject(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      tab.pending.set(id, { resolve, reject, timer });
      try {
        tab.ws.send(JSON.stringify(envelope));
      } catch (err) {
        clearTimeout(timer);
        tab.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async openTab(
    conversationId?: string,
    url?: string,
    reuseExistingTab = true,
  ): Promise<BrowserTabState> {
    const bucket = this.#bucket(conversationId);
    if (reuseExistingTab && bucket.activeTabId) {
      const existing = bucket.tabs.get(bucket.activeTabId);
      if (existing) {
        if (url) await this.navigate(existing, url);
        return existing;
      }
    }
    const binding = this.#getBinding();
    if (!binding) {
      throw new Error(
        "Cloudflare Browser Rendering binding (env.BROWSER) is not configured on this deployment.",
      );
    }
    const acquireRes = await binding.fetch("https://browser.internal/v1/acquire");
    if (!acquireRes.ok) {
      const text = await acquireRes.text().catch(() => acquireRes.statusText);
      throw new Error(`Browser Rendering acquire failed (${acquireRes.status}): ${text}`);
    }
    const acquired = (await acquireRes.json()) as { sessionId?: string };
    if (!acquired.sessionId) {
      throw new Error("Browser Rendering acquire returned no sessionId.");
    }
    const wsRes = await binding.fetch(
      `https://browser.internal/v1/connectDevtools?browser_session=${encodeURIComponent(acquired.sessionId)}`,
      { headers: { Upgrade: "websocket" } },
    );
    const ws = (wsRes as unknown as { webSocket?: WebSocket }).webSocket;
    if (!ws) {
      throw new Error("Browser Rendering connectDevtools did not return a WebSocket.");
    }
    ws.accept();

    const tabId = `tab-${crypto.randomUUID().slice(0, 8)}`;
    const pending = new Map<number, CdpPending>();
    const tab: BrowserTabState = {
      tabId,
      sessionId: acquired.sessionId,
      targetId: "",
      cdpSessionId: "",
      ws,
      pending,
      nextCmdId: 0,
      url: "about:blank",
      title: "",
      viewport: { width: 1280, height: 800 },
    };

    ws.addEventListener("message", (event) => {
      try {
        const raw = typeof event.data === "string" ? event.data : "";
        if (!raw) return;
        const msg = JSON.parse(raw) as {
          id?: number;
          result?: Record<string, unknown>;
          error?: { message?: string };
        };
        if (typeof msg.id === "number") {
          const entry = pending.get(msg.id);
          if (!entry) return;
          clearTimeout(entry.timer);
          pending.delete(msg.id);
          if (msg.error) {
            entry.reject(new Error(msg.error.message ?? "CDP error"));
          } else {
            entry.resolve(msg.result ?? {});
          }
        }
      } catch {
        // Ignore malformed CDP event frames.
      }
    });

    ws.addEventListener("close", () => {
      for (const [, entry] of pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error("Browser DevTools WebSocket closed."));
      }
      pending.clear();
      bucket.tabs.delete(tabId);
      if (bucket.activeTabId === tabId) {
        bucket.activeTabId = bucket.tabs.keys().next().value ?? null;
      }
    });

    const createdTarget = await this.sendCdp(
      tab,
      "Target.createTarget",
      { url: "about:blank" },
      { useRoot: true },
    );
    const targetId = typeof createdTarget.targetId === "string" ? createdTarget.targetId : "";
    if (!targetId) {
      ws.close(1000, "No targetId");
      throw new Error("Browser Rendering Target.createTarget returned no targetId.");
    }
    const attached = await this.sendCdp(
      tab,
      "Target.attachToTarget",
      { targetId, flatten: true },
      { useRoot: true },
    );
    const cdpSessionId = typeof attached.sessionId === "string" ? attached.sessionId : "";
    if (!cdpSessionId) {
      ws.close(1000, "No sessionId");
      throw new Error("Browser Rendering Target.attachToTarget returned no sessionId.");
    }
    const boundTab: BrowserTabState = { ...tab, targetId, cdpSessionId };

    bucket.tabs.set(tabId, boundTab);
    bucket.activeTabId = tabId;

    await this.sendCdp(boundTab, "Page.enable");
    await this.sendCdp(boundTab, "Runtime.enable");
    await this.sendCdp(boundTab, "Emulation.setDeviceMetricsOverride", {
      width: boundTab.viewport.width,
      height: boundTab.viewport.height,
      deviceScaleFactor: 1,
      mobile: false,
    }).catch(() => ({}));

    if (url) {
      await this.navigate(boundTab, url);
    }
    return boundTab;
  }

  async navigate(tab: BrowserTabState, url: string): Promise<void> {
    await this.sendCdp(tab, "Page.navigate", { url });
    await new Promise((resolve) => setTimeout(resolve, 400));
    const meta = await this.evaluate(tab, "({ url: location.href, title: document.title })").catch(
      () => null,
    );
    if (meta && typeof meta === "object") {
      const m = meta as { url?: unknown; title?: unknown };
      tab.url = typeof m.url === "string" ? m.url : url;
      tab.title = typeof m.title === "string" ? m.title : "";
    } else {
      tab.url = url;
    }
  }

  async evaluate(tab: BrowserTabState, expression: string): Promise<unknown> {
    const res = await this.sendCdp(tab, "Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    const exc = res.exceptionDetails as
      | { text?: string; exception?: { description?: string } }
      | undefined;
    if (exc) {
      throw new Error(exc.exception?.description || exc.text || "JavaScript evaluation failed");
    }
    const result = res.result as { value?: unknown } | undefined;
    return result?.value ?? null;
  }

  async snapshot(tab: BrowserTabState) {
    const script = `(() => {
      let idx = 0;
      const items = [];
      const selector = 'a,button,input,textarea,select,[role],[tabindex],h1,h2,h3,h4';
      for (const el of document.querySelectorAll(selector)) {
        if (items.length >= 250) break;
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 && rect.height <= 0) continue;
        const ref = 'e' + (++idx);
        el.setAttribute('data-d7-aria-ref', ref);
        const role = el.getAttribute('role') || el.tagName.toLowerCase();
        const label = (
          el.getAttribute('aria-label') ||
          el.getAttribute('placeholder') ||
          el.innerText ||
          el.getAttribute('name') ||
          ''
        ).trim().slice(0, 120);
        items.push({
          ref,
          role,
          name: label,
          tag: el.tagName.toLowerCase(),
          x: Math.round(rect.x + rect.width / 2),
          y: Math.round(rect.y + rect.height / 2),
        });
      }
      const text = (document.body?.innerText || '').trim().slice(0, 12000);
      return {
        url: location.href,
        title: document.title,
        elements: items,
        text,
      };
    })()`;
    const data = (await this.evaluate(tab, script)) as {
      url?: string;
      title?: string;
      elements?: Array<unknown>;
      text?: string;
    } | null;
    if (data?.url) tab.url = data.url;
    if (data?.title !== undefined) tab.title = data.title;
    return {
      tabId: tab.tabId,
      url: tab.url,
      title: tab.title,
      viewport: tab.viewport,
      elements: data?.elements ?? [],
      text: data?.text ?? "",
    };
  }

  async screenshot(tab: BrowserTabState, fullPage = false): Promise<string> {
    const res = await this.sendCdp(tab, "Page.captureScreenshot", {
      format: "png",
      ...(fullPage ? { captureBeyondViewport: true } : {}),
    });
    const base64 = typeof res.data === "string" ? res.data : "";
    if (!base64) throw new Error("Browser screenshot returned empty data.");
    return base64;
  }

  async closeTab(conversationId?: string, tabId?: string): Promise<string | null> {
    const bucket = this.#buckets.get(this.#scopeKey(conversationId));
    if (!bucket) return null;
    const tab = this.getTab(conversationId, tabId);
    if (!tab) return null;
    if (tab.targetId) {
      await this.sendCdp(
        tab,
        "Target.closeTarget",
        { targetId: tab.targetId },
        { useRoot: true, timeoutMs: 2_000 },
      ).catch(() => {});
    }
    try {
      tab.ws.close(1000, "Closed by preview_close");
    } catch {
      // Ignore already-closed WebSockets.
    }
    bucket.tabs.delete(tab.tabId);
    if (bucket.activeTabId === tab.tabId) {
      bucket.activeTabId = bucket.tabs.keys().next().value ?? null;
    }
    return tab.tabId;
  }
}

function resolveLocatorJs(locator?: string): string {
  if (!locator) return "null";
  const trimmed = locator.trim();
  if (trimmed.startsWith("aria-ref=")) {
    const ref = trimmed.slice("aria-ref=".length).trim();
    return `document.querySelector('[data-d7-aria-ref=' + ${JSON.stringify(ref)} + ']')`;
  }
  if (trimmed.startsWith("text=")) {
    const needle = trimmed.slice("text=".length).trim().toLowerCase();
    return `Array.from(document.querySelectorAll('a,button,input,label,[role],span,div')).find((el) => (el.innerText || el.getAttribute('aria-label') || '').trim().toLowerCase().includes(${JSON.stringify(needle)})) || null`;
  }
  return `document.querySelector(${JSON.stringify(trimmed)})`;
}

/**
 * Registers browser preview tools (`preview_open`, `preview_navigate`, `preview_snapshot`,
 * `preview_screenshot`, `preview_act`, `preview_evaluate`, `preview_status`, `preview_close`)
 * backed by Cloudflare Browser Rendering (`env.BROWSER`).
 */
export function createCloudPiBrowserExtension(
  host: CloudPiBrowserHost,
  manager = new CloudBrowserSessionManager(host.getBrowserBinding),
): Extension {
  const runTool = async <T>(
    name: string,
    args: unknown,
    fn: (conversationId?: string) => Promise<T>,
    rawConversationId?: string | number,
  ) => {
    const conversationId = rawConversationId !== undefined ? String(rawConversationId) : undefined;
    const inputSummary = JSON.stringify(args);
    host.onToolStart?.({
      ...(conversationId ? { conversationId } : {}),
      name,
      input: inputSummary,
    });
    try {
      const result = await fn(conversationId);
      const text = typeof result === "string" ? result : JSON.stringify(result, null, 2);
      host.onToolEnd?.({
        ...(conversationId ? { conversationId } : {}),
        name,
        input: inputSummary,
        output: text,
        isError: false,
      });
      return { output: [{ type: "text" as const, text }] };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      host.onToolEnd?.({
        ...(conversationId ? { conversationId } : {}),
        name,
        input: inputSummary,
        output: message,
        isError: true,
      });
      return { output: [{ type: "text" as const, text: `Error: ${message}` }], isError: true };
    }
  };

  const previewStatus = defineTool({
    name: "preview_status",
    description: "Report open Cloudflare Browser Rendering preview tabs, URL, title, and viewport.",
    replay: "safe",
    parameters: obj({
      tabId: opt(str()),
    }),
    execute: (args, api) =>
      runTool(
        "preview_status",
        args,
        async (conversationId) => {
          const tab = manager.getTab(conversationId, args.tabId);
          return {
            available: Boolean(host.getBrowserBinding()),
            tabId: tab?.tabId ?? null,
            url: tab?.url ?? null,
            title: tab?.title ?? null,
            viewport: tab?.viewport ?? null,
            tabs: manager.listTabs(conversationId),
          };
        },
        api?.conversationId,
      ),
  });

  const previewOpen = defineTool({
    name: "preview_open",
    description: "Open a headless browser preview tab via Cloudflare Browser Rendering.",
    replay: "unsafe",
    parameters: obj({
      url: opt(str({ description: "URL to load." })),
      reuseExistingTab: opt(bool({ description: "Reuse the active tab (default true)." })),
    }),
    execute: (args, api) =>
      runTool(
        "preview_open",
        args,
        async (conversationId) => {
          const tab = await manager.openTab(
            conversationId,
            args.url,
            args.reuseExistingTab !== false,
          );
          return {
            tabId: tab.tabId,
            url: tab.url,
            title: tab.title,
            viewport: tab.viewport,
            tabs: manager.listTabs(conversationId),
          };
        },
        api?.conversationId,
      ),
  });

  const previewNavigate = defineTool({
    name: "preview_navigate",
    description: "Navigate a Cloudflare Browser Rendering preview tab to a URL.",
    replay: "unsafe",
    parameters: obj({
      url: str({ description: "Destination URL." }),
      tabId: opt(str()),
    }),
    execute: (args, api) =>
      runTool(
        "preview_navigate",
        args,
        async (conversationId) => {
          const tab =
            manager.getTab(conversationId, args.tabId) ?? (await manager.openTab(conversationId));
          await manager.navigate(tab, args.url);
          return {
            tabId: tab.tabId,
            url: tab.url,
            title: tab.title,
            viewport: tab.viewport,
          };
        },
        api?.conversationId,
      ),
  });

  const previewSnapshot = defineTool({
    name: "preview_snapshot",
    description:
      "Capture interactive element refs (`aria-ref=eN`), visible text, and metadata from the preview page.",
    replay: "safe",
    parameters: obj({
      tabId: opt(str()),
    }),
    execute: (args, api) =>
      runTool(
        "preview_snapshot",
        args,
        async (conversationId) => {
          const tab = manager.getTab(conversationId, args.tabId);
          if (!tab) throw new Error("No open preview tab. Call preview_open first.");
          return manager.snapshot(tab);
        },
        api?.conversationId,
      ),
  });

  const previewScreenshot = defineTool({
    name: "preview_screenshot",
    description:
      "Capture a PNG screenshot of the preview tab and return it as image content. Optionally saves it to the Linux guest filesystem.",
    replay: "safe",
    parameters: obj({
      tabId: opt(str()),
      fullPage: opt(bool()),
      savePath: opt(str({ description: "Optional path in Linux guest (e.g. /tmp/shot.png)." })),
    }),
    execute: async (args, api) => {
      const conversationId =
        api?.conversationId !== undefined ? String(api.conversationId) : undefined;
      const inputSummary = JSON.stringify(args);
      host.onToolStart?.({
        ...(conversationId ? { conversationId } : {}),
        name: "preview_screenshot",
        input: inputSummary,
      });
      try {
        const tab = manager.getTab(conversationId, args.tabId);
        if (!tab) throw new Error("No open preview tab. Call preview_open first.");
        const base64 = await manager.screenshot(tab, Boolean(args.fullPage));
        let savedPath: string | null = null;
        if (args.savePath && host.getVm) {
          const vm = await host.getVm();
          const quoted = `'${args.savePath.replaceAll("'", "'\\''")}'`;
          const b64Quoted = `'${base64.replaceAll("'", "'\\''")}'`;
          const res = await vm.exec("/bin/bash", [
            "-c",
            `printf '%s' ${b64Quoted} | base64 -d > ${quoted}`,
          ]);
          if ((res.exitCode ?? 1) === 0) savedPath = args.savePath;
        }
        const meta = {
          tabId: tab.tabId,
          url: tab.url,
          mimeType: "image/png",
          byteLength: Math.floor((base64.length * 3) / 4),
          ...(savedPath ? { savedPath } : {}),
        };
        const metaText = JSON.stringify(meta, null, 2);
        host.onToolEnd?.({
          ...(conversationId ? { conversationId } : {}),
          name: "preview_screenshot",
          input: inputSummary,
          output: metaText,
          isError: false,
        });
        return {
          output: [
            { type: "text" as const, text: metaText },
            { type: "image" as const, data: base64, mimeType: "image/png" },
          ],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        host.onToolEnd?.({
          ...(conversationId ? { conversationId } : {}),
          name: "preview_screenshot",
          input: inputSummary,
          output: message,
          isError: true,
        });
        return { output: [{ type: "text" as const, text: `Error: ${message}` }], isError: true };
      }
    },
  });

  const previewAct = defineTool({
    name: "preview_act",
    description:
      "Interact with a preview page: click, type, hover, press, scroll, or select using locator (`aria-ref=eN`, `text=...`, or CSS selector) or coordinates.",
    replay: "unsafe",
    parameters: obj({
      action: union([
        lit("click"),
        lit("type"),
        lit("hover"),
        lit("press"),
        lit("scroll"),
        lit("select"),
      ]),
      tabId: opt(str()),
      locator: opt(str()),
      x: opt(num()),
      y: opt(num()),
      text: opt(str()),
      clear: opt(bool()),
      key: opt(str()),
      values: opt(arr(str())),
      deltaX: opt(num()),
      deltaY: opt(num()),
    }),
    execute: (args, api) =>
      runTool(
        "preview_act",
        args,
        async (conversationId) => {
          const tab = manager.getTab(conversationId, args.tabId);
          if (!tab) throw new Error("No open preview tab. Call preview_open first.");

          if (args.action === "press") {
            const key = args.key ?? "Enter";
            await manager.sendCdp(tab, "Input.dispatchKeyEvent", { type: "keyDown", key });
            await manager.sendCdp(tab, "Input.dispatchKeyEvent", { type: "keyUp", key });
            return { ok: true, action: "press", key };
          }

          if (args.action === "scroll") {
            const dx = args.deltaX ?? 0;
            const dy = args.deltaY ?? 400;
            await manager.evaluate(tab, `window.scrollBy(${dx}, ${dy}); true`);
            return { ok: true, action: "scroll", deltaX: dx, deltaY: dy };
          }

          if (
            args.action === "click" &&
            args.x !== undefined &&
            args.y !== undefined &&
            !args.locator
          ) {
            await manager.sendCdp(tab, "Input.dispatchMouseEvent", {
              type: "mousePressed",
              x: args.x,
              y: args.y,
              button: "left",
              clickCount: 1,
            });
            await manager.sendCdp(tab, "Input.dispatchMouseEvent", {
              type: "mouseReleased",
              x: args.x,
              y: args.y,
              button: "left",
              clickCount: 1,
            });
            return { ok: true, action: "click", x: args.x, y: args.y };
          }

          const lookup = resolveLocatorJs(args.locator);
          if (args.action === "click") {
            const clicked = await manager.evaluate(
              tab,
              `(() => { const el = ${lookup}; if (!el) return false; el.scrollIntoView({ block: 'center' }); el.click(); return true; })()`,
            );
            if (!clicked) throw new Error(`Element not found for locator: ${args.locator}`);
            return { ok: true, action: "click", locator: args.locator };
          }

          if (args.action === "hover") {
            const hovered = await manager.evaluate(
              tab,
              `(() => { const el = ${lookup}; if (!el) return false; el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); el.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true })); return true; })()`,
            );
            if (!hovered) throw new Error(`Element not found for locator: ${args.locator}`);
            return { ok: true, action: "hover", locator: args.locator };
          }

          if (args.action === "type") {
            const text = args.text ?? "";
            const typed = await manager.evaluate(
              tab,
              `(() => {
              const el = ${args.locator ? lookup : "document.activeElement"};
              if (!el) return false;
              el.focus();
              if ('value' in el) {
                el.value = ${args.clear ? "''" : "el.value"} + ${JSON.stringify(text)};
                el.dispatchEvent(new Event('input', { bubbles: true }));
                el.dispatchEvent(new Event('change', { bubbles: true }));
                return true;
              }
              return false;
            })()`,
            );
            if (!typed)
              throw new Error(`Could not type into locator: ${args.locator ?? "activeElement"}`);
            return { ok: true, action: "type", length: text.length };
          }

          const values = args.values ?? [];
          const selected = await manager.evaluate(
            tab,
            `(() => {
            const el = ${lookup};
            if (!el || el.tagName !== 'SELECT') return null;
            const want = new Set(${JSON.stringify(values)});
            const chosen = [];
            for (const opt of el.options) {
              opt.selected = want.has(opt.value) || want.has(opt.text);
              if (opt.selected) chosen.push(opt.value);
            }
            el.dispatchEvent(new Event('change', { bubbles: true }));
            return chosen;
          })()`,
          );
          if (!selected) throw new Error(`Select element not found for locator: ${args.locator}`);
          return { ok: true, action: "select", values: selected };
        },
        api?.conversationId,
      ),
  });

  const previewEvaluate = defineTool({
    name: "preview_evaluate",
    description: "Evaluate a JavaScript expression in the active preview page.",
    replay: "unsafe",
    parameters: obj({
      expression: str({ description: "JavaScript expression to evaluate." }),
      tabId: opt(str()),
    }),
    execute: (args, api) =>
      runTool(
        "preview_evaluate",
        args,
        async (conversationId) => {
          const tab = manager.getTab(conversationId, args.tabId);
          if (!tab) throw new Error("No open preview tab. Call preview_open first.");
          const value = await manager.evaluate(tab, args.expression);
          return { value };
        },
        api?.conversationId,
      ),
  });

  const previewClose = defineTool({
    name: "preview_close",
    description: "Close a Cloudflare Browser Rendering preview tab.",
    replay: "safe",
    parameters: obj({
      tabId: opt(str()),
    }),
    execute: (args, api) =>
      runTool(
        "preview_close",
        args,
        async (conversationId) => {
          const closedTabId = await manager.closeTab(conversationId, args.tabId);
          return {
            closed: closedTabId !== null,
            tabId: closedTabId,
            tabs: manager.listTabs(conversationId),
          };
        },
        api?.conversationId,
      ),
  });

  return {
    name: "d7-cloud-browser",
    tools: [
      previewOpen,
      previewNavigate,
      previewSnapshot,
      previewScreenshot,
      previewAct,
      previewEvaluate,
      previewStatus,
      previewClose,
    ],
    sections: [
      () =>
        "You have headless browser preview tools (`preview_open`, `preview_navigate`, `preview_snapshot`, `preview_screenshot`, `preview_act`, `preview_evaluate`, `preview_status`, `preview_close`) powered by Cloudflare Browser Rendering.",
    ],
  };
}
