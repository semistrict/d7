import { describe, expect, it } from "vite-plus/test";

import type { AppEnv } from "../env.ts";
import { handleDockyardThemeAsset, resolvePublicIconAssetPath } from "../lib/dockyard-theme.ts";
import { machineTransport } from "./machines.ts";

const MACHINE_ID = "a".repeat(48);
const MACHINE_ORIGIN = `https://m-${MACHINE_ID}.d7.semistrict.com`;

function createMachineEnv(onFetch: (request: Request) => Response | Promise<Response>): AppEnv {
  return {
    BASE_DOMAIN: "d7.semistrict.com",
    MACHINE_DO: {
      getByName: () => ({
        fetch: (request: Request) => Promise.resolve(onFetch(request)),
      }),
    },
  } as unknown as AppEnv;
}

describe("machineTransport signed asset and upload routes", () => {
  it("allows signed GET/HEAD /api/assets/* without DPoP, strips Cookie, and forwards media headers", async () => {
    const seen: Request[] = [];
    const env = createMachineEnv((req) => {
      seen.push(req);
      return new Response(new Uint8Array([137, 80, 78, 71]), {
        status: 200,
        headers: {
          "Content-Type": "image/png",
          "Content-Length": "4",
          "Cache-Control": "private, max-age=3600",
          "Accept-Ranges": "bytes",
          ETag: 'W/"img-1"',
        },
      });
    });

    const getUrl = new URL(`${MACHINE_ORIGIN}/api/assets/signed-token/photo.png`);
    const getRes = await machineTransport(
      new Request(getUrl, {
        method: "GET",
        headers: { Cookie: "dockyard7_session=secret", "Sec-Fetch-Mode": "navigate" },
      }),
      env,
      getUrl,
    );
    expect(getRes?.status).toBe(200);
    expect(getRes?.headers.get("content-type")).toBe("image/png");
    expect(getRes?.headers.get("content-length")).toBe("4");
    expect(getRes?.headers.get("accept-ranges")).toBe("bytes");
    expect(getRes?.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(seen[0]?.headers.get("cookie")).toBeNull();
    expect(new Uint8Array(await getRes!.arrayBuffer())).toEqual(new Uint8Array([137, 80, 78, 71]));

    const headRes = await machineTransport(new Request(getUrl, { method: "HEAD" }), env, getUrl);
    expect(headRes?.status).toBe(200);
    expect((await headRes!.arrayBuffer()).byteLength).toBe(0);
  });

  it("allows signed POST /api/attachments/upload/* without DPoP while still blocking unauthenticated /api/* routes", async () => {
    const env = createMachineEnv(() => new Response(null, { status: 204 }));

    const uploadUrl = new URL(`${MACHINE_ORIGIN}/api/attachments/upload/payload.sig`);
    const uploadRes = await machineTransport(
      new Request(uploadUrl, {
        method: "POST",
        headers: { "Content-Type": "image/png" },
        body: new Uint8Array([1, 2, 3]),
      }),
      env,
      uploadUrl,
    );
    expect(uploadRes?.status).toBe(204);

    const protectedUrl = new URL(`${MACHINE_ORIGIN}/api/threads`);
    const protectedRes = await machineTransport(new Request(protectedUrl), env, protectedUrl);
    expect(protectedRes?.status).toBe(403);
  });

  it("only accepts upstream CSP on signed assets when it remains sandboxed", async () => {
    const htmlUrl = new URL(`${MACHINE_ORIGIN}/api/assets/token/render.html`);
    const safeEnv = createMachineEnv(
      () =>
        new Response("<h1>ok</h1>", {
          status: 200,
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Content-Security-Policy": "sandbox allow-scripts allow-forms",
          },
        }),
    );
    const safeRes = await machineTransport(new Request(htmlUrl), safeEnv, htmlUrl);
    expect(safeRes?.headers.get("content-security-policy")).toBe(
      "sandbox allow-scripts allow-forms",
    );

    const unsafeEnv = createMachineEnv(
      () =>
        new Response("<h1>nope</h1>", {
          status: 200,
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Content-Security-Policy": "default-src *",
          },
        }),
    );
    const unsafeRes = await machineTransport(new Request(htmlUrl), unsafeEnv, htmlUrl);
    expect(unsafeRes?.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
  });
});

describe("dockyard web app icons", () => {
  it("delegates raster icon paths to static PNG assets and lists PNG icons in the manifest", async () => {
    for (const path of [
      "/apple-touch-icon.png",
      "/icon-192x192.png",
      "/icon-512x512.png",
      "/favicon-32x32.png",
      "/favicon.ico",
    ]) {
      expect(handleDockyardThemeAsset(new Request(`https://d7.semistrict.com${path}`))).toBeNull();
      expect(resolvePublicIconAssetPath(path)).toBe(path);
    }
    expect(resolvePublicIconAssetPath("/apple-touch-icon-precomposed.png")).toBe(
      "/apple-touch-icon.png",
    );

    const manifestRes = handleDockyardThemeAsset(
      new Request("https://d7.semistrict.com/manifest.webmanifest"),
    );
    expect(manifestRes?.status).toBe(200);
    const manifest = (await manifestRes!.json()) as {
      icons: Array<{ src: string; type: string; sizes: string }>;
    };
    expect(manifest.icons).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ src: "/icon-192x192.png", type: "image/png", sizes: "192x192" }),
        expect.objectContaining({ src: "/icon-512x512.png", type: "image/png", sizes: "512x512" }),
      ]),
    );
  });
});
