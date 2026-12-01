import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig, type Plugin } from "vite";

const __dirname = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const WEB_UI_DIST = NodePath.resolve(__dirname, "../web/dist");

const DOCKYARD_HEAD_INJECTION = `<script>window.__DOCKYARD_CLOUD__=true;</script>`;

function injectDockyardHead(html: string): string {
  let out = html.replace(/<title>[^<]*<\/title>/, "<title>Dockyard 7</title>");
  if (!out.includes("__DOCKYARD_CLOUD__")) {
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
