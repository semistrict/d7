export const FLAMINGO_ORIGIN = "https://flamingo.semistrict.com";

const EMBED_PARAMETER = "flamingo_embed";
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

const flamingoHost = new URL(FLAMINGO_ORIGIN).host;

/**
 * The address to keep for a Flamingo page, or null for any other site: a panel's page can offer
 * tools to the agent and suggest prompts. Loopback is a Flamingo under development.
 */
export function flamingoPageUrl(input: string): string | null {
  const url = URL.parse(input.trim());
  if (url === null || url.username !== "" || url.password !== "") return null;
  const hosted =
    url.protocol === "https:" &&
    (url.host === flamingoHost || url.host.endsWith(`.${flamingoHost}`));
  const local = url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);
  if (!hosted && !local) return null;
  url.searchParams.delete(EMBED_PARAMETER);
  return url.href;
}

/**
 * The Flamingo a page's address belongs to: the only one an identity for that page is meant for.
 * Null for any other site.
 */
export function flamingoOriginOf(address: string): string | null {
  const page = flamingoPageUrl(address);
  if (page === null) return null;
  const url = new URL(page);
  return url.protocol === "https:" ? FLAMINGO_ORIGIN : url.origin;
}

/** The address to frame. Null when `pageUrl` came from elsewhere and is not a Flamingo page. */
export function flamingoEmbedUrl(pageUrl: string): string | null {
  const page = flamingoPageUrl(pageUrl);
  if (page === null) return null;
  const url = new URL(page);
  url.searchParams.set(EMBED_PARAMETER, "1");
  return url.href;
}

/**
 * Who the viewer is, in Dockyard 7's words, or why it cannot say. The frame exchanges `assertion`
 * with Flamingo. A page's own code never sees it.
 */
export type FlamingoIdentity =
  | { readonly ok: true; readonly assertion: string }
  | { readonly ok: false; readonly reason: "signed-out" | "not-member" | "unavailable" };
