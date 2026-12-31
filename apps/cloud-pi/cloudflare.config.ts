import { bindings, defineConfig } from "cf/config";

export default defineConfig(() => ({
  worker: {
    name: "dockyard7-pi",
    entrypoint: "./src/server.ts",
    compatibilityDate: "2026-11-25",
    compatibilityFlags: ["nodejs_compat"],
    workersDev: false,
    limits: { cpuMs: 300_000 },
    env: { AI: bindings.ai({ dev: { remote: true } }) },
  },
}));
