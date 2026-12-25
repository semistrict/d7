import { isDevProxiedPath } from "@t3tools/shared/devProxy";

import { EGRESS_PROXY_PREFIX, handleEgressProxy } from "./egressProxy.ts";
import type { Env } from "./env.ts";
import { GUEST_IMAGES_PREFIX, handleGuestImage } from "./guestImages.ts";
import { handleWisp } from "./wisp.ts";

async function handleAsset(request: Request, url: URL, env: Env): Promise<Response> {
  const asset = await env.ASSETS.fetch(request);
  const isHashed = url.pathname.startsWith("/assets/");
  // A chunk from an older deploy must fail to load, not arrive as the app's HTML.
  if (isHashed && asset.headers.get("content-type")?.startsWith("text/html")) {
    return new Response("Not found", { status: 404 });
  }
  const response = new Response(asset.body, asset);
  // SharedArrayBuffer, which Linux's CPUs share memory through, needs a cross-origin isolated page.
  response.headers.set("Cross-Origin-Opener-Policy", "same-origin");
  response.headers.set("Cross-Origin-Embedder-Policy", "require-corp");
  response.headers.set("Cross-Origin-Resource-Policy", "same-origin");
  response.headers.set(
    "Cache-Control",
    isHashed ? "public, max-age=31536000, immutable" : "no-cache",
  );
  return response;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/wisp" || url.pathname === "/wisp/") return handleWisp(request, url);
    if (url.pathname.startsWith(EGRESS_PROXY_PREFIX)) return handleEgressProxy(request, url, env);
    if (url.pathname.startsWith(GUEST_IMAGES_PREFIX)) {
      return handleGuestImage(request, url, env, ctx);
    }
    // The server for these runs inside the page, which answers them before they reach the network.
    if (isDevProxiedPath(url.pathname)) return new Response("Not found", { status: 404 });
    return handleAsset(request, url, env);
  },
} satisfies ExportedHandler<Env>;
