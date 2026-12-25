import { bindings, defineConfig } from "cf/config";

export default defineConfig({
  worker: {
    name: "d7mini",
    entrypoint: "./src/worker/index.ts",
    compatibilityDate: "2026-11-25",
    domains: ["d7mini.semistrict.com"],
    assets: {
      notFoundHandling: "single-page-application",
      // Every response needs the cross-origin isolation headers, or the page gets no SharedArrayBuffer.
      runWorkerFirst: true,
    },
    env: {
      ASSETS: bindings.assets(),
      // A deploy uploads the server image, the others are uploaded by hand. A local preview reads the live bucket.
      IMAGES: bindings.r2({ name: "d7mini-images", dev: { remote: true } }),
      // A plain request to d7.semistrict.com, on this same zone, would skip that site's Worker.
      DOCKYARD: bindings.worker({ worker: "dockyard7", dev: { remote: true } }),
    },
    observability: {
      enabled: true,
    },
  },
});
