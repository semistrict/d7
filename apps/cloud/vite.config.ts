import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig, type Plugin } from "vite";

const __dirname = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const WEB_UI_DIST = NodePath.resolve(__dirname, "../web/dist");

const DOCKYARD_HEAD_INJECTION = [
  `<script>window.__DOCKYARD_CLOUD__=true;</script>`,
  `<link rel="preconnect" href="https://fonts.googleapis.com">`,
  `<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>`,
  `<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Archivo:wdth,wght@100..125,400..800&family=Martian+Mono:wght@400;500;600&display=swap">`,
  `<link rel="icon" type="image/svg+xml" href="/_dockyard/favicon.svg">`,
  `<link rel="stylesheet" href="/_dockyard/theme.css">`,
].join("\n");

function injectDockyardHead(html: string): string {
  let out = html
    .replace(/<title>[^<]*<\/title>/, "<title>dockyard 7</title>")
    .replace(
      /<link rel="icon" href="\/favicon\.ico"[^>]*>/,
      `<link rel="icon" type="image/svg+xml" href="/_dockyard/favicon.svg" />`,
    )
    .replace(
      /<link rel="apple-touch-icon" href="\/apple-touch-icon\.png"[^>]*>/,
      `<link rel="apple-touch-icon" href="/_dockyard/logo-main.svg" />`,
    )
    .replace(
      `src="/apple-touch-icon.png" alt="T3 Code"`,
      `src="/_dockyard/logo-main.svg" alt="dockyard 7"`,
    )
    .replace(`aria-label="T3 Code splash screen"`, `aria-label="dockyard 7 splash screen"`);
  if (!out.includes("/_dockyard/theme.css")) {
    out = out.replace("</head>", `${DOCKYARD_HEAD_INJECTION}\n</head>`);
  }
  return out;
}

/**
 * Serves the built `apps/web/dist` SPA assets directly in `cf dev` and copies them
 * into the Cloudflare Worker's static assets bundle in `cf build`.
 */
function t3WebUiAssetsPlugin(): Plugin {
  const virtualEntry = "\0dockyard7-prebuilt-web-entry";

  return {
    name: "dockyard7-t3-web-ui",
    resolveId(id) {
      if (id === virtualEntry) return virtualEntry;
      return null;
    },
    load(id) {
      if (id === virtualEntry) return "export {};";
      return null;
    },
    generateBundle(_options, bundle) {
      for (const key of Object.keys(bundle)) {
        if (key.includes("dockyard7-prebuilt-web-entry")) {
          delete bundle[key];
        }
      }
    },
    writeBundle(options) {
      if (!options.dir) return;
      const builtIndexPath = NodePath.join(options.dir, "index.html");
      if (NodeFS.existsSync(builtIndexPath)) {
        const html = NodeFS.readFileSync(builtIndexPath, "utf-8");
        NodeFS.writeFileSync(builtIndexPath, injectDockyardHead(html), "utf-8");
      }
    },
  };
}

export default defineConfig({
  publicDir: WEB_UI_DIST,
  server: {
    allowedHosts: ["host.docker.internal", ".localhost"],
    // Let the Worker handle CORS preflight (OPTIONS) so cross-origin clients like app.t3.codes behave identically in dev and production.
    cors: false,
  },
  plugins: [t3WebUiAssetsPlugin(), cloudflare()],
  environments: {
    client: {
      build: {
        rollupOptions: {
          input: "\0dockyard7-prebuilt-web-entry",
        },
      },
    },
  },
});
