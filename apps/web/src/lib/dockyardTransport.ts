import { issueRemoteWebSocketTicket } from "@t3tools/client-runtime/authorization";
import * as Redacted from "effect/Redacted";

import { readDesktopPrimaryBearerToken } from "~/environments/primary/desktopAuth";
import { readPrimaryEnvironmentTarget } from "~/environments/primary/target";

const isDesktop = () => typeof window !== "undefined" && window.desktopBridge !== undefined;

/**
 * Asks Dockyard 7 through the server that serves this page. The desktop page has no server behind
 * its own address, so there the request goes to the app's local server.
 */
export async function fetchDockyard(path: string, init?: RequestInit): Promise<Response> {
  if (!isDesktop()) return fetch(path, { credentials: "include", ...init });
  const primary = readPrimaryEnvironmentTarget();
  // With the local environment off there is no Dockyard 7 to ask, as on any other host without it.
  if (primary === null) return new Response(null, { status: 404 });
  const headers = new Headers(init?.headers);
  const token = await readDesktopPrimaryBearerToken();
  if (token !== null) headers.set("Authorization", `Bearer ${token}`);
  return fetch(new URL(path, primary.target.httpBaseUrl), {
    ...init,
    headers,
    credentials: "omit",
  });
}

async function desktopSocketUrl(path: string): Promise<string | null> {
  const primary = readPrimaryEnvironmentTarget();
  const bearerToken = await readDesktopPrimaryBearerToken();
  if (primary === null || bearerToken === null) return null;
  const { runtime } = await import("./runtime");
  const { ticket } = await runtime.runPromise(
    issueRemoteWebSocketTicket({
      httpBaseUrl: primary.target.httpBaseUrl,
      bearerToken,
      use: "media",
    }),
  );
  const url = new URL(path, primary.target.wsBaseUrl);
  url.searchParams.set("wsTicket", Redacted.value(ticket));
  return url.toString();
}

/**
 * Hands `use` the address of a Dockyard 7 live socket, or null when there is none to be had now. A
 * browser gets it before this returns; the desktop first needs a ticket, as a socket cannot send
 * its token. Ask again for every connection: a ticket is short-lived.
 */
export function withDockyardSocketUrl(path: string, use: (url: string | null) => void): void {
  if (isDesktop()) {
    void desktopSocketUrl(path)
      .catch(() => null)
      .then(use);
    return;
  }
  const url = new URL(path, window.location.origin);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  use(url.toString());
}
