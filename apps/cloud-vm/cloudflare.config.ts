import { bindings, defineConfig, exports as cfExports } from "cf/config";

export default defineConfig(() => ({
  worker: {
    name: "dockyard7-vm",
    entrypoint: "./src/server.ts",
    compatibilityDate: "2026-11-25",
    compatibilityFlags: ["nodejs_compat"],
    limits: {
      cpuMs: 300_000,
    },
    exports: {
      LinuxVmDO: cfExports.durableObject({ storage: "sqlite" }),
    },
    env: {
      PI: bindings.worker({ worker: "dockyard7-pi" }),
      WORKSPACE_DISK: bindings.r2({ name: "d7-cloud-do-disks" }),
      CLADEFS_MASTER_KEY: bindings.secret(),
    },
    observability: {
      enabled: true,
    },
  },
}));
