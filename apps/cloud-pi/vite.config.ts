import { cloudflare } from "@cloudflare/vite-plugin";
import { build } from "esbuild";
import { defineConfig } from "vite";

const entry = "virtual:pi-rpc";

export default defineConfig({
  plugins: [
    {
      name: "pi-rpc",
      resolveId(id) {
        return id === entry ? "\0" + entry : null;
      },
      async load(id) {
        if (id !== "\0" + entry) return null;
        // Each guest process needs fresh module state (Pi captures stdio at import).
        // Link the published entrypoint at build time, with no runtime source evaluation.
        const bundle = await build({
          stdin: {
            contents:
              'export { main, createAgentSession, SessionManager, SettingsManager, DefaultResourceLoader, ModelRuntime } from "@earendil-works/pi-coding-agent"; export {createAssistantMessageEventStream} from "@earendil-works/pi-ai"',
            resolveDir: process.cwd(),
          },
          platform: "node",
          target: "esnext",
          format: "cjs",
          bundle: true,
          write: false,
          external: ["kerberos", "@silvia-odwyer/photon-node"],
          define: { "import.meta.url": JSON.stringify("file:///tmp/pi/dist/bundle/rpc-entry.js") },
        });
        const code = bundle.outputFiles[0]!.text.replace(/^#!.*\n/, "");
        return `export function start(require, process, globalThis, global, fetch, console) {
          const module = { exports: {} }, exports = module.exports;
          ${code}
          return module.exports;
        }`;
      },
    },
    cloudflare(),
  ],
  build: { sourcemap: false },
});
