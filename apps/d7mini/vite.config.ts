/* oxlint-disable effecttsgo/node-builtin-import -- Vite build plugin runs synchronously in Node */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig, type Plugin } from "vite";

const root = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));

const WEB_ENTRY = /<script type="module"[^>]* src="([^"]+)"><\/script>/;

/** Makes the built web client's page load the boot layer, which imports the client once Linux is up. */
function bootBeforeWebClient(): Plugin {
  return {
    name: "d7mini-boot-before-web-client",
    applyToEnvironment: (environment) => environment.name === "client",
    writeBundle(options, bundle) {
      const boot = Object.values(bundle).find((file) => file.type === "chunk" && file.isEntry);
      if (!options.dir || !boot) this.error("The boot layer was not built.");
      const page = NodePath.join(options.dir, "index.html");
      const html = NodeFS.readFileSync(page, "utf8");
      const webEntry = WEB_ENTRY.exec(html);
      if (!webEntry) this.error("apps/web/dist/index.html has no module script to boot.");
      NodeFS.writeFileSync(
        page,
        html.replace(
          webEntry[0],
          `<meta name="rekernel-app-entry" content="${webEntry[1]}" />\n    <script type="module" src="/${boot.fileName}"></script>`,
        ),
      );
    },
  };
}

/** Tells the boot layer which server image to start. Only a build needs one to exist. */
function serverImageName(): Plugin {
  return {
    name: "d7mini-server-image-name",
    apply: "build",
    config() {
      const images = NodePath.join(root, ".images");
      const files = NodeFS.existsSync(images) ? NodeFS.readdirSync(images) : [];
      const image = files.find((file) => /^t3-server-.*\.img$/.test(file));
      if (!image) throw new Error("Build the server image first: pnpm run build:server");
      return { define: { __SERVER_IMAGE__: JSON.stringify(image) } };
    },
  };
}

export default defineConfig({
  publicDir: NodePath.resolve(root, "../web/dist"),
  plugins: [serverImageName(), bootBeforeWebClient(), cloudflare()],
  environments: {
    client: {
      build: {
        target: "esnext",
        rollupOptions: { input: { rekernel_boot: NodePath.join(root, "src/boot/main.ts") } },
      },
    },
  },
});
