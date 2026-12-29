/* oxlint-disable effecttsgo/node-builtin-import -- Vite build plugin runs synchronously in Node */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig, type Plugin } from "vite";

const __dirname = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const GUEST_VIRTUAL_ID = "virtual:d7-cloud-vm-guest";
const GUEST_ENTRY_PATH = NodePath.resolve(__dirname, ".guest/index.mjs");

function d7CloudVmGuestPlugin(): Plugin {
  return {
    name: "d7-cloud-vm-guest",
    resolveId(id) {
      if (id !== GUEST_VIRTUAL_ID) return null;
      if (!NodeFS.existsSync(GUEST_ENTRY_PATH)) {
        throw new Error(
          `Missing Linux guest bundle at ${GUEST_ENTRY_PATH}. Run "pnpm --dir apps/cloud-vm run fetch-guest" before building or deploying.`,
        );
      }
      return GUEST_ENTRY_PATH;
    },
  };
}

export default defineConfig({
  plugins: [d7CloudVmGuestPlugin(), cloudflare()],
  build: {
    sourcemap: false,
  },
});
