/** The Dockyard 7 server running inside Linux, and the page's own network calls to it. */
import { isDevProxiedPath } from "@t3tools/shared/devProxy";
import type { KernelHandle } from "unkernel/web";

import { GuestWebSocket } from "./guestWebSocket.ts";

const GUEST_ORIGIN = "http://127.0.0.1:3773";
const READY_TIMEOUT_MS = 60_000;

/** The server prints its one-time pairing token when it starts. */
const PAIRING_TOKEN = /(?:Token:\s*|#token=)([A-Z0-9]+)/;
const TERMINAL_COLOR = /\x1b\[[0-9;]*m/g;

export function findPairingToken(consoleOutput: string): string | null {
  return PAIRING_TOKEN.exec(consoleOutput.replace(TERMINAL_COLOR, ""))?.[1] ?? null;
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export class GuestServer {
  readonly #linux: Pick<KernelHandle, "fetch" | "connect">;
  /** The browser hides Set-Cookie from the page and only stores cookies from the network. */
  readonly #cookies = new Map<string, string>();

  constructor(linux: Pick<KernelHandle, "fetch" | "connect">) {
    this.#linux = linux;
  }

  #headers(init?: HeadersInit): Headers {
    const headers = new Headers(init);
    headers.set("origin", GUEST_ORIGIN);
    if (this.#cookies.size > 0) {
      headers.set(
        "cookie",
        [...this.#cookies].map(([name, value]) => `${name}=${value}`).join("; "),
      );
    }
    return headers;
  }

  async fetch(path: string, init: RequestInit = {}): Promise<Response> {
    const response = await this.#linux.fetch(new URL(path, GUEST_ORIGIN), {
      ...init,
      headers: this.#headers(init.headers),
    });
    for (const cookie of response.headers.getSetCookie()) {
      const [, name, value] = /^\s*([^=;]+)=([^;]*)/.exec(cookie) ?? [];
      if (name !== undefined && value !== undefined) this.#cookies.set(name.trim(), value.trim());
    }
    return response;
  }

  async waitUntilReady(): Promise<void> {
    const deadline = performance.now() + READY_TIMEOUT_MS;
    while (performance.now() < deadline) {
      const response = await this.fetch("/api/auth/session").catch(() => null);
      await response?.body?.cancel();
      if (response?.ok) return;
      await delay(100);
    }
    throw new Error("The Dockyard 7 server did not start within a minute. Reload to try again.");
  }

  async signIn(pairingToken: string): Promise<void> {
    const response = await this.fetch("/api/auth/browser-session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ credential: pairingToken }),
    });
    await response.body?.cancel();
    if (!response.ok) throw new Error(`Could not sign in to the server (HTTP ${response.status}).`);
  }

  /** Sends the page's requests for the server's routes into Linux; everything else is untouched. */
  install(): void {
    const isGuest = (url: URL) => url.host === location.host && isDevProxiedPath(url.pathname);

    const browserFetch = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input, location.href);
      if (!isGuest(url)) return browserFetch(input, init);
      const request = new Request(input, init);
      const body = await request.arrayBuffer();
      return this.fetch(url.pathname + url.search, {
        method: request.method,
        headers: request.headers,
        signal: request.signal,
        ...(body.byteLength > 0 ? { body } : {}),
      });
    };

    window.WebSocket = new Proxy(window.WebSocket, {
      construct: (BrowserWebSocket, args: ConstructorParameters<typeof WebSocket>) => {
        const [address, protocols] = args;
        const url = new URL(address, location.href);
        if (!isGuest(url)) return new BrowserWebSocket(address, protocols);
        const guestUrl = new URL(url.pathname + url.search, GUEST_ORIGIN);
        return new GuestWebSocket({
          url: url.href,
          guestUrl,
          protocols,
          headers: this.#headers(),
          connect: (port, options) => this.#linux.connect(port, options),
        });
      },
    });
  }
}
