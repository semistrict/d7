import { isAllowedOrigin } from "./access.ts";
import type { Env } from "./env.ts";

export const GUEST_IMAGES_PREFIX = "/images/";

const IMAGE_KEYS = new Set([
  "data-template-32g.kwsparse.gz",
  // The mirror page's kernel, server and tools.
  "rekernel-browser-wasm64.wasm",
  "t3-server.img",
  "tools-wasm64.kwsparse.gz",
]);

/** What `scripts/server-image.ts` and `scripts/guest-images.ts` upload, named after its content. */
const BUILT_IMAGE =
  /^(?:t3-server-[0-9a-f]{16}\.img|d7mini-kernel-[0-9a-f]{16}\.wasm|d7mini-tools-[0-9a-f]{16}\.kwsparse\.gz)$/;

/** Larger images are cached only when a request reads them whole anyway. */
const MAX_WARM_BYTES = 64 * 1024 * 1024;

function imageHeaders(key: string, object: R2Object): Headers {
  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set(
    "Content-Type",
    key.endsWith(".wasm") ? "application/wasm" : "application/octet-stream",
  );
  headers.set("ETag", object.httpEtag);
  headers.set("Accept-Ranges", "bytes");
  headers.set("Cache-Control", "public, max-age=86400");
  // The mirror page is cross-origin isolated too, so it may only load what opts in.
  headers.set("Cross-Origin-Resource-Policy", "cross-origin");
  return headers;
}

function withCors(headers: Headers, origin: string | null, cache: "HIT" | "MISS"): Headers {
  const out = new Headers(headers);
  out.set("X-R2-Cache", cache);
  out.set("Vary", "Origin");
  if (origin !== null) {
    out.set("Access-Control-Allow-Origin", origin);
    out.set(
      "Access-Control-Expose-Headers",
      "Content-Range, Content-Length, Accept-Ranges, ETag, X-R2-Cache",
    );
  }
  return out;
}

function preflight(origin: string | null): Response {
  const headers = new Headers({
    "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
    "Access-Control-Allow-Headers": "Range, If-None-Match, If-Modified-Since",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  });
  if (origin !== null) headers.set("Access-Control-Allow-Origin", origin);
  return new Response(null, { status: 204, headers });
}

function resolveRange(range: R2Range, size: number): { offset: number; length: number } {
  // R2 may list every field, with those that do not apply undefined.
  const { offset, length, suffix }: { offset?: number; length?: number; suffix?: number } = range;
  if (suffix !== undefined) return { offset: size - suffix, length: suffix };
  const start = offset ?? 0;
  return { offset: start, length: length ?? size - start };
}

/** Streams the kernel and disk images from R2 through the edge cache, whole or by Range. */
export async function handleGuestImage(
  request: Request,
  url: URL,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  const key = url.pathname.slice(GUEST_IMAGES_PREFIX.length);
  if (!IMAGE_KEYS.has(key) && !BUILT_IMAGE.test(key))
    return new Response("Not found", { status: 404 });
  const requestOrigin = request.headers.get("origin");
  const origin = isAllowedOrigin(requestOrigin, url) ? requestOrigin : null;
  if (request.method === "OPTIONS") return preflight(origin);
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method not allowed", {
      status: 405,
      headers: { Allow: "GET, HEAD, OPTIONS" },
    });
  }

  // Only the version varies the key, so made-up query strings cannot fill the cache.
  const cacheUrl = new URL(url.pathname, url);
  const version = url.searchParams.get("v");
  if (version !== null) cacheUrl.searchParams.set("v", version);
  const cacheKey = new Request(cacheUrl);
  const isHead = request.method === "HEAD";
  const range = isHead ? null : request.headers.get("range");

  const cached = await caches.default.match(
    range === null ? cacheKey : new Request(cacheUrl, { headers: { Range: range } }),
  );
  if (cached) {
    if (isHead) await cached.body?.cancel();
    return new Response(isHead ? null : cached.body, {
      status: cached.status,
      headers: withCors(cached.headers, origin, "HIT"),
    });
  }

  const warmCache = async (size: number) => {
    if (size > MAX_WARM_BYTES) return;
    const whole = await env.IMAGES.get(key);
    if (!whole) return;
    const headers = imageHeaders(key, whole);
    headers.set("Content-Length", String(whole.size));
    await caches.default.put(cacheKey, new Response(whole.body, { headers }));
  };

  if (isHead) {
    const object = await env.IMAGES.head(key);
    if (!object) return new Response("Not found", { status: 404 });
    ctx.waitUntil(warmCache(object.size));
    const headers = withCors(imageHeaders(key, object), origin, "MISS");
    headers.set("Content-Length", String(object.size));
    return new Response(null, { headers });
  }

  const object = await env.IMAGES.get(key, range === null ? {} : { range: request.headers });
  if (!object) return new Response("Not found", { status: 404 });
  const headers = imageHeaders(key, object);
  if (range !== null && object.range) {
    ctx.waitUntil(warmCache(object.size));
    const { offset, length } = resolveRange(object.range, object.size);
    headers.set("Content-Range", `bytes ${offset}-${offset + length - 1}/${object.size}`);
    headers.set("Content-Length", String(length));
    return new Response(object.body, { status: 206, headers: withCors(headers, origin, "MISS") });
  }
  headers.set("Content-Length", String(object.size));
  const [body, copy] = object.body.tee();
  ctx.waitUntil(caches.default.put(cacheKey, new Response(copy, { headers })));
  return new Response(body, { headers: withCors(headers, origin, "MISS") });
}
