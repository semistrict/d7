import { isAllowedOrigin, isAllowedTarget } from "./access.ts";
import type { Env } from "./env.ts";

export const EGRESS_PROXY_PREFIX = "/proxy/";

const DOCKYARD_HOST = "d7.semistrict.com";

/** `cookie` is this site's own, attached by the browser; no program in Linux can set it. */
const DROPPED_REQUEST_HEADERS =
  /^(?:host|origin|referer|connection|content-length|cookie|x-rekernel-proxy|(?:cf|x-forwarded|sec-fetch|sec-ch)-.*)$/;

/** `fetch` in the page cannot set User-Agent, so programs in Linux send theirs under this name. */
const USER_AGENT_HEADER = "x-rekernel-user-agent";

function corsHeaders(request: Request, origin: string | null): Headers {
  const headers = new Headers();
  if (origin === null) return headers;
  headers.set("Access-Control-Allow-Origin", origin);
  headers.set("Vary", "Origin");
  headers.set("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS");
  headers.set("Access-Control-Max-Age", "86400");
  const requested = request.headers.get("access-control-request-headers");
  if (requested) headers.set("Access-Control-Allow-Headers", requested);
  return headers;
}

/** `/proxy/<host>/<path>`: HTTPS for programs in Linux that run on the page's JavaScript engine. */
export async function handleEgressProxy(
  request: Request,
  url: URL,
  env: Pick<Env, "DOCKYARD">,
): Promise<Response> {
  const origin = request.headers.get("origin");
  // Same-origin GETs carry no Origin header.
  const allowed =
    origin === null
      ? request.headers.get("sec-fetch-site") === "same-origin"
      : isAllowedOrigin(origin, url);
  if (!allowed) return new Response("Forbidden origin", { status: 403 });

  const cors = corsHeaders(request, origin);
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });

  const [, host = "", path = ""] =
    /^([^/]*)(.*)$/.exec(url.pathname.slice(EGRESS_PROXY_PREFIX.length)) ?? [];
  if (!isAllowedTarget(host, 443)) {
    return new Response("Forbidden target host", { status: 403, headers: cors });
  }

  const headers = new Headers();
  for (const [name, value] of request.headers) {
    if (!DROPPED_REQUEST_HEADERS.test(name)) headers.set(name, value);
  }
  const userAgent = headers.get(USER_AGENT_HEADER);
  if (userAgent !== null) {
    headers.set("user-agent", userAgent);
    headers.delete(USER_AGENT_HEADER);
  }

  const target = new URL(`https://${host}${path || "/"}${url.search}`);
  const network = target.host === DOCKYARD_HOST ? env.DOCKYARD : globalThis;
  const upstream = await network.fetch(target, {
    method: request.method,
    headers,
    body: request.body,
    redirect: "manual",
  });
  const responseHeaders = new Headers(upstream.headers);
  // The runtime decodes the body, and a cookie from the target must not land on this site.
  for (const name of ["content-encoding", "content-length", "set-cookie"]) {
    responseHeaders.delete(name);
  }
  for (const [name, value] of cors) responseHeaders.set(name, value);
  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: responseHeaders,
  });
}
