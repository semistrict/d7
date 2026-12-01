/**
 * Visual theme & static brand assets for `dockyard 7` served under `/_dockyard/*`
 * for auth pages and direct asset requests. The SPA itself bundles the shared
 * theme stylesheet (`apps/web/src/styles/dockyard-theme.css`) and local fonts.
 */
import THEME_CSS from "../../../web/src/styles/dockyard-theme.css?raw";

export const DOCKYARD_HEAD_INJECTION = `<script>window.__DOCKYARD_CLOUD__=true;</script>`;

const WORDMARK_LIGHT_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 156 24" fill="none">
  <text x="0" y="17.5" fill="#14213D" font-family="Archivo, ui-sans-serif, system-ui, sans-serif" font-size="14.5" font-weight="800" letter-spacing="1.8">DOCKYARD</text>
  <rect x="116" y="2" width="22" height="20" rx="2" fill="#14213D"/>
  <text x="127" y="16.5" text-anchor="middle" fill="#FBF9F2" font-family="Martian Mono, ui-monospace, monospace" font-size="12" font-weight="700" letter-spacing="0.5">7</text>
</svg>`;

const WORDMARK_DARK_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 156 24" fill="none">
  <text x="0" y="17.5" fill="#EEF2F8" font-family="Archivo, ui-sans-serif, system-ui, sans-serif" font-size="14.5" font-weight="800" letter-spacing="1.8">DOCKYARD</text>
  <rect x="116" y="2" width="22" height="20" rx="2" fill="#3B6EF5"/>
  <text x="127" y="16.5" text-anchor="middle" fill="#FFFFFF" font-family="Martian Mono, ui-monospace, monospace" font-size="12" font-weight="700" letter-spacing="0.5">7</text>
</svg>`;

const LOGO_MAIN_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" fill="none">
  <rect x="4" y="4" width="56" height="56" rx="4" stroke="#3B6EF5" stroke-width="2" fill="#0C1220"/>
  <rect x="9" y="9" width="46" height="46" rx="2" stroke="#3B6EF5" stroke-opacity="0.45" stroke-width="1"/>
  <path d="M32 2V9M32 55V62M2 32H9M55 32H62" stroke="#3B6EF5" stroke-width="1.5"/>
  <rect x="14" y="14" width="36" height="36" rx="2.5" fill="#1E44C8"/>
  <text x="32" y="39" text-anchor="middle" fill="#FFFFFF" font-family="Martian Mono, ui-monospace, monospace" font-size="20" font-weight="800" letter-spacing="-0.5">D7</text>
</svg>`;

const FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" fill="none">
  <rect x="1" y="1" width="30" height="30" rx="3" fill="#1E44C8"/>
  <rect x="3.5" y="3.5" width="25" height="25" rx="1.5" stroke="#FFFFFF" stroke-opacity="0.35" stroke-width="1"/>
  <text x="16" y="21" text-anchor="middle" fill="#FFFFFF" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="14" font-weight="800" letter-spacing="-0.5">D7</text>
</svg>`;

const MANIFEST_JSON = JSON.stringify(
  {
    name: "dockyard 7",
    short_name: "dockyard 7",
    start_url: "/",
    display: "standalone",
    background_color: "#0c1220",
    theme_color: "#1e44c8",
    icons: [
      {
        src: "/_dockyard/favicon.svg",
        sizes: "any",
        type: "image/svg+xml",
      },
      {
        src: "/_dockyard/logo-main.svg",
        sizes: "any",
        type: "image/svg+xml",
      },
    ],
  },
  null,
  2,
);

export function handleDockyardThemeAsset(request: Request): Response | null {
  const url = new URL(request.url);
  if (request.method !== "GET" && request.method !== "HEAD") return null;

  const cacheHeaders = {
    "Cache-Control": "public, max-age=300",
  };

  // Override T3 Code's built-in root icon & manifest files with D7 icons
  if (
    url.pathname === "/favicon.ico" ||
    url.pathname === "/favicon-16x16.png" ||
    url.pathname === "/favicon-32x32.png"
  ) {
    return new Response(FAVICON_SVG, {
      status: 200,
      headers: {
        "Content-Type": "image/svg+xml; charset=utf-8",
        ...cacheHeaders,
      },
    });
  }

  if (
    url.pathname === "/apple-touch-icon.png" ||
    url.pathname === "/icon-192x192.png" ||
    url.pathname === "/icon-512x512.png"
  ) {
    return new Response(LOGO_MAIN_SVG, {
      status: 200,
      headers: {
        "Content-Type": "image/svg+xml; charset=utf-8",
        ...cacheHeaders,
      },
    });
  }

  if (url.pathname === "/manifest.webmanifest") {
    return new Response(MANIFEST_JSON, {
      status: 200,
      headers: {
        "Content-Type": "application/manifest+json; charset=utf-8",
        ...cacheHeaders,
      },
    });
  }

  if (!url.pathname.startsWith("/_dockyard/")) return null;

  if (url.pathname === "/_dockyard/favicon.svg") {
    return new Response(FAVICON_SVG, {
      status: 200,
      headers: {
        "Content-Type": "image/svg+xml; charset=utf-8",
        ...cacheHeaders,
      },
    });
  }

  if (url.pathname === "/_dockyard/wordmark-light.svg") {
    return new Response(WORDMARK_LIGHT_SVG, {
      status: 200,
      headers: {
        "Content-Type": "image/svg+xml; charset=utf-8",
        ...cacheHeaders,
      },
    });
  }

  if (url.pathname === "/_dockyard/wordmark-dark.svg") {
    return new Response(WORDMARK_DARK_SVG, {
      status: 200,
      headers: {
        "Content-Type": "image/svg+xml; charset=utf-8",
        ...cacheHeaders,
      },
    });
  }

  if (url.pathname === "/_dockyard/logo-main.svg") {
    return new Response(LOGO_MAIN_SVG, {
      status: 200,
      headers: {
        "Content-Type": "image/svg+xml; charset=utf-8",
        ...cacheHeaders,
      },
    });
  }

  if (url.pathname === "/_dockyard/theme.css") {
    return new Response(THEME_CSS, {
      status: 200,
      headers: {
        "Content-Type": "text/css; charset=utf-8",
        "Cache-Control": "no-cache",
      },
    });
  }

  return new Response("Not Found", { status: 404 });
}
