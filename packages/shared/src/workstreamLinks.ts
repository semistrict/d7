import { parseUrl } from "./url.ts";

export interface WorkstreamLink {
  readonly workstreamId: string;
  readonly itemId?: string | undefined;
}

const WORKSTREAM_ID_RE = /^ws_[A-Za-z0-9_-]{4,64}$/;
const WORKSTREAM_ITEM_ID_RE = /^wsi_[A-Za-z0-9_-]{4,64}$/;
function isDockyardAppOrigin(url: URL, appOrigins: ReadonlyArray<string>): boolean {
  if (url.origin === "null") return false;
  if (appOrigins.some((origin) => parseUrl(origin)?.origin === url.origin)) {
    return true;
  }
  if (url.protocol !== "https:") return false;
  const hostname = url.hostname.toLowerCase();
  return hostname === "d7.semistrict.com" || hostname.endsWith(".d7.semistrict.com");
}

function parseWorkstreamPath(
  pathname: string,
  searchParams: URLSearchParams,
  hash: string,
): WorkstreamLink | null {
  const normalizedPath = pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
  if (!normalizedPath.startsWith("/workstreams/")) return null;
  const segment = normalizedPath.slice("/workstreams/".length);
  if (!segment || segment.includes("/")) return null;
  let workstreamId: string;
  try {
    workstreamId = decodeURIComponent(segment);
  } catch {
    return null;
  }
  if (!WORKSTREAM_ID_RE.test(workstreamId)) return null;

  const queryItem = searchParams.get("item")?.trim();
  const hashItem = hash.startsWith("#") ? hash.slice(1).trim() : hash.trim();
  const candidateItem = queryItem || hashItem;
  const itemId =
    candidateItem && WORKSTREAM_ITEM_ID_RE.test(candidateItem) ? candidateItem : undefined;

  return itemId ? { workstreamId, itemId } : { workstreamId };
}

/** Parses a relative `/workstreams/ws_…` or Dockyard hosted workstream URL. */
export function parseWorkstreamLinkHref(
  href: string,
  appOrigins: ReadonlyArray<string> = [],
): WorkstreamLink | null {
  const trimmed = href.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("/workstreams/")) {
    const url = parseUrl(`https://d7.local${trimmed}`);
    if (!url) return null;
    return parseWorkstreamPath(url.pathname, url.searchParams, url.hash);
  }
  if (!/^https?:/i.test(trimmed)) return null;
  const url = parseUrl(trimmed);
  if (!url || !isDockyardAppOrigin(url, appOrigins)) return null;
  return parseWorkstreamPath(url.pathname, url.searchParams, url.hash);
}
