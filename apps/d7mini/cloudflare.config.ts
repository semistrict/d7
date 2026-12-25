import { bindings, defineConfig, triggers } from "cf/config";

export default defineConfig({
  worker: {
    name: "d7mini",
    entrypoint: "./src/worker/index.ts",
    compatibilityDate: "2026-11-25",
    domains: ["d7mini.semistrict.com"],
    // Dockyard 7's `*.d7.semistrict.com/*` route also matches /proxy/d7.semistrict.com/ here, unless a
    // more specific route does.
    triggers: [triggers.fetch({ pattern: "d7mini.semistrict.com/*", zone: "semistrict.com" })],
    assets: {
      notFoundHandling: "single-page-application",
      // Every response needs the cross-origin isolation headers, or the page gets no SharedArrayBuffer.
      runWorkerFirst: true,
    },
    env: {
      ASSETS: bindings.assets(),
      // A deploy uploads the server image, the others are uploaded by hand. scripts/preview-images.ts
      // fills a local preview's own bucket.
      IMAGES: bindings.r2({ name: "d7mini-images" }),
    },
    observability: {
      enabled: true,
    },
  },
});
