/* oxlint-disable effecttsgo/node-builtin-import -- Vite build plugin runs synchronously in Node */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import tailwindcss from "@tailwindcss/vite";
import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig, type Plugin } from "vite";

const __dirname = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const WEB_UI_DIST = NodePath.resolve(__dirname, "../web/dist");
const MOBILE_WEB_DIST = NodePath.resolve(__dirname, "../mobile/dist-web");

const DOCKYARD_HEAD_INJECTION = `<script>window.__DOCKYARD_CLOUD__=true;</script>`;

function injectDockyardHead(html: string): string {
  let out = html.replace(/<title>[^<]*<\/title>/, "<title>Dockyard 7</title>");
  if (!out.includes("__DOCKYARD_CLOUD__")) {
    out = out.replace("</head>", `${DOCKYARD_HEAD_INJECTION}\n</head>`);
  }
  return out;
}

function stageMobileWebDist(targetDir: string): void {
  if (!NodeFS.existsSync(MOBILE_WEB_DIST)) return;
  const mobileOutDir = NodePath.join(targetDir, "mobile");
  NodeFS.rmSync(mobileOutDir, { recursive: true, force: true });
  NodeFS.cpSync(MOBILE_WEB_DIST, mobileOutDir, { recursive: true });
  const webHtmlPath = NodePath.join(mobileOutDir, "index.web.html");
  const indexHtmlPath = NodePath.join(mobileOutDir, "index.html");
  if (NodeFS.existsSync(webHtmlPath)) {
    const html = NodeFS.readFileSync(webHtmlPath, "utf-8");
    NodeFS.writeFileSync(indexHtmlPath, injectDockyardHead(html), "utf-8");
    NodeFS.rmSync(webHtmlPath, { force: true });
  } else if (NodeFS.existsSync(indexHtmlPath)) {
    const html = NodeFS.readFileSync(indexHtmlPath, "utf-8");
    NodeFS.writeFileSync(indexHtmlPath, injectDockyardHead(html), "utf-8");
  }
}

/**
 * Serves the built `apps/web/dist` and `apps/mobile/dist-web` SPA assets directly in `cf dev`
 * and copies them into the Cloudflare Worker's static assets bundle in `cf build`.
 */
function t3WebUiAssetsPlugin(): Plugin {
  return {
    name: "dockyard7-t3-web-ui",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const reqPath = (req.url ?? "").split("?")[0] ?? "";
        if (!reqPath.startsWith("/mobile/assets/")) return next();
        const relativePath = reqPath.slice("/mobile/".length);
        const filePath = NodePath.resolve(MOBILE_WEB_DIST, relativePath);
        if (!filePath.startsWith(MOBILE_WEB_DIST) || !NodeFS.existsSync(filePath)) return next();
        const ext = NodePath.extname(filePath).toLowerCase();
        const mime =
          ext === ".js" || ext === ".mjs"
            ? "application/javascript; charset=utf-8"
            : ext === ".css"
              ? "text/css; charset=utf-8"
              : ext === ".svg"
                ? "image/svg+xml"
                : ext === ".png"
                  ? "image/png"
                  : ext === ".jpg" || ext === ".jpeg"
                    ? "image/jpeg"
                    : ext === ".woff2"
                      ? "font/woff2"
                      : ext === ".ttf"
                        ? "font/ttf"
                        : "application/octet-stream";
        res.setHeader("Content-Type", mime);
        NodeFS.createReadStream(filePath).pipe(res);
      });
    },
    writeBundle(options) {
      if (!options.dir) return;
      const builtIndexPath = NodePath.join(options.dir, "index.html");
      if (NodeFS.existsSync(builtIndexPath)) {
        const html = NodeFS.readFileSync(builtIndexPath, "utf-8");
        NodeFS.writeFileSync(builtIndexPath, injectDockyardHead(html), "utf-8");
      }
      stageMobileWebDist(options.dir);
    },
  };
}

export default defineConfig({
  publicDir: WEB_UI_DIST,
  resolve: {
    alias: {
      "~/lib/utils": NodeURL.fileURLToPath(new URL("./src/lib/ui-classes.ts", import.meta.url)),
      "~/components/ui": NodePath.resolve(__dirname, "../web/src/components/ui"),
    },
  },
  server: {
    allowedHosts: ["host.docker.internal", ".localhost"],
    // Let the Worker handle CORS preflight (OPTIONS) so cross-origin clients like app.t3.codes behave identically in dev and production.
    cors: false,
  },
  plugins: [t3WebUiAssetsPlugin(), tailwindcss(), cloudflare()],
  environments: {
    client: {
      build: {
        rollupOptions: {
          input: {
            "dockyard-auth": NodeURL.fileURLToPath(new URL("./src/lib/auth.css", import.meta.url)),
          },
          output: {
            assetFileNames: (asset) =>
              asset.names.includes("dockyard-auth.css")
                ? "assets/[name][extname]"
                : "assets/[name]-[hash][extname]",
          },
        },
      },
    },
  },
});
