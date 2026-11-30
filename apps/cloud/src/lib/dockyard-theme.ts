/**
 * Visual theme for `dockyard 7`, matching OmniAgent Dockyard:
 * - Light mode: Lofting Vellum (daylight naval-architecture drafting sheet)
 * - Dark mode: Lofting Blueprint Dark (architectural cyanotype companion)
 *
 * Served directly from the Cloudflare Worker under `/_dockyard/*`.
 */

export const DOCKYARD_HEAD_INJECTION = [
  `<script>window.__DOCKYARD_CLOUD__=true;</script>`,
  `<link rel="preconnect" href="https://fonts.googleapis.com">`,
  `<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>`,
  `<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Archivo:wdth,wght@100..125,400..800&family=Martian+Mono:wght@400;500;600&display=swap">`,
  `<link rel="icon" type="image/svg+xml" href="/_dockyard/favicon.svg">`,
  `<link rel="stylesheet" href="/_dockyard/theme.css">`,
].join("\n");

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

const THEME_CSS = `/* ==========================================================================
   dockyard 7: Lofting Vellum (Light) & Lofting Blueprint Dark (Dark)
   Matching OmniAgent Dockyard over the real T3 Code UI.
   ========================================================================== */

/* Typography & Drafting Geometry (shared across Light & Dark) */
:root {
  --font-sans: "Archivo", ui-sans-serif, system-ui, sans-serif;
  --font-heading: "Archivo", ui-sans-serif, system-ui, sans-serif;
  --font-mono: "Martian Mono", ui-monospace, SFMono-Regular, Menlo, monospace;
  --radius: 0.25rem;
  --control-radius: 3px;
  --radius-sm: 2px;
  --radius-md: 3px;
  --radius-lg: 4px;
  --radius-xl: 4px;
  --radius-2xl: 5px;
  --radius-3xl: 6px;
  --shadow-composer: none;
  --shadow-composer-dark: none;
}

html,
body {
  font-family: var(--font-sans) !important;
  font-feature-settings: "cv02", "cv03", "cv04";
}

/* LIGHT MODE: Lofting Vellum (Daylight Architectural Drafting Sheet) */
html:root:not(.dark),
html:root:not(.dark) body,
html:root:not(.dark) [data-app-sidebar] {
  --background: #f3f0e6;
  --app-chrome-background: #f3f0e6;
  --surface-raised: #fbf9f2;
  --foreground: #14213d;
  --card: #fbf9f2;
  --card-foreground: #14213d;
  --popover: #fbf9f2;
  --popover-foreground: #14213d;
  --primary: #1e44c8;
  --primary-foreground: #ffffff;
  --secondary: #eae6d9;
  --secondary-foreground: #14213d;
  --muted: #eae6d9;
  --muted-foreground: #5b657a;
  --accent: #e5e1d3;
  --accent-foreground: #14213d;
  --message-surface: #fbf9f2;
  --message-action: #1e44c8;
  --message-action-foreground: #ffffff;
  --border: #c4bfb0;
  --input: #c4bfb0;
  --ring: #1e44c8;
  --destructive: #d4421e;
  --error: #d4421e;
  --error-foreground: #b83214;
  --destructive-foreground: #b83214;
  --success: #0e7c66;
  --success-foreground: #0b6352;
  --warning: #b87400;
  --warning-foreground: #8f5900;
  --info: #1e44c8;
  --info-foreground: #1e44c8;
  --update: #1e44c8;
  --update-foreground: #1e44c8;
  --sidebar: #eae6d9;
  --sidebar-foreground: #14213d;
  --sidebar-muted-foreground: #5b657a;
  --sidebar-control-surface: #e0dccd;
  --sidebar-row-hover: #e2decf;
  --sidebar-row-active: #dce4fa;
  --sidebar-row-selected: #dce4fa;
  --sidebar-border: #c4bfb0;
  --sidebar-stage-fade: #eae6d9;
  --code-background: #e5ebf9;
  --code-foreground: #14213d;
  --terminal-background: #fbf9f2;
  --terminal-foreground: #14213d;
  --terminal-cursor: #1e44c8;
  --terminal-selection-background: rgba(30, 68, 200, 0.16);
}

/* DARK MODE: Lofting Blueprint Dark (Architectural Cyanotype) */
html:root.dark,
html:root.dark body,
html:root.dark [data-app-sidebar] {
  --background: #0c1220;
  --app-chrome-background: #0c1220;
  --surface-raised: #121b2e;
  --foreground: #eaecef;
  --card: #121b2e;
  --card-foreground: #eaecef;
  --popover: #101829;
  --popover-foreground: #eaecef;
  --primary: #3b6ef5;
  --primary-foreground: #ffffff;
  --secondary: #152036;
  --secondary-foreground: #dce4f2;
  --muted: #131d33;
  --muted-foreground: #7f8fa8;
  --accent: #182540;
  --accent-foreground: #f2f5fa;
  --message-surface: #121b2e;
  --message-action: #3b6ef5;
  --message-action-foreground: #ffffff;
  --border: #22304d;
  --input: #22304d;
  --ring: #3b6ef5;
  --destructive: #e5534b;
  --error: #e5534b;
  --error-foreground: #f87171;
  --destructive-foreground: #f87171;
  --success: #10b981;
  --success-foreground: #34d399;
  --warning: #eab308;
  --warning-foreground: #facc15;
  --info: #3b6ef5;
  --info-foreground: #6ea0ff;
  --update: #3b6ef5;
  --update-foreground: #6ea0ff;
  --sidebar: #080d18;
  --sidebar-foreground: #dce4f2;
  --sidebar-muted-foreground: #7f8fa8;
  --sidebar-control-surface: #101829;
  --sidebar-row-hover: #131d33;
  --sidebar-row-active: #162447;
  --sidebar-row-selected: #162447;
  --sidebar-border: #22304d;
  --sidebar-stage-fade: #080d18;
  --code-background: #142038;
  --code-foreground: #eaecef;
  --terminal-background: #080d18;
  --terminal-foreground: #eaecef;
  --terminal-cursor: #3b6ef5;
  --terminal-selection-background: rgba(59, 110, 245, 0.28);
  --secondary-label: #7f8fa8;
}

/* Crisp 1px Drafting Hairlines on Sidebar */
[data-app-sidebar] {
  border-right: 1px solid var(--sidebar-border) !important;
  box-shadow: none !important;
}

/* Active Sidebar Thread Left Cobalt Rule */
[data-app-sidebar] [data-active="true"]:not([aria-label="Dockyard 7 home"]),
[data-app-sidebar] a[aria-current="page"]:not([aria-label="Dockyard 7 home"]) {
  border-radius: 2px !important;
  box-shadow: inset 3px 0 0 0 var(--primary) !important;
  font-weight: 600 !important;
}

/* Drafting Hairlines & Sharp Corners on Composer, Dialogs & Popovers */
[data-slot="dialog-popup"],
[data-slot="menu-popup"] {
  border-radius: 3px !important;
  border-color: var(--border) !important;
}

:not(pre) > code {
  font-family: var(--font-mono) !important;
  border-radius: 2px !important;
  border: 1px solid var(--border) !important;
  background-color: var(--code-background) !important;
  padding: 1px 5px !important;
}

.dark :not(pre) > code {
  border-color: #24375c !important;
  color: #9cc0ff !important;
}

:root:not(.dark) :not(pre) > code {
  border-color: #c5d1f0 !important;
  color: #162a68 !important;
}

/* Flat, crisp architectural drafting buttons (no chubby pill radii or glossy bevels) */
button,
[data-slot="button"],
a[data-slot="button"] {
  border-radius: 3px !important;
  box-shadow: none !important;
  --tw-shadow: 0 0 #0000 !important;
  --tw-inset-shadow: 0 0 #0000 !important;
  --tw-ring-offset-shadow: 0 0 #0000 !important;
}

button::before,
[data-slot="button"]::before,
a[data-slot="button"]::before {
  box-shadow: none !important;
  border-radius: 2px !important;
}

input,
textarea,
[data-slot="input"],
[role="dialog"],
[role="menu"],
[role="listbox"] {
  border-radius: 3px !important;
  box-shadow: none !important;
  --tw-shadow: 0 0 #0000 !important;
  --tw-inset-shadow: 0 0 #0000 !important;
}

/* Keep composer surface crisp and architectural */
[data-slot="composer-surface"],
[data-slot="composer-shell"],
[data-slot="composer-shell"]::before,
[data-slot="composer-host"],
[data-slot="composer-host"]::before,
[data-chat-composer-main-surface="true"],
[data-chat-composer-surface="true"],
[data-composer-banner-surface="detached"]::before,
form[data-composer-form],
[class*="rounded-2xl"],
[class*="rounded-3xl"] {
  border-radius: 4px !important;
  box-shadow: none !important;
}

[data-composer-banner-surface="attached"]::before {
  border-radius: 4px 4px 0 0 !important;
  box-shadow: none !important;
}

[data-slot="composer-banner-attachment"]
  + [data-slot="composer-banner-attachment"]
  [data-composer-banner-surface="attached"]::before {
  border-radius: 0 !important;
}
`;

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
