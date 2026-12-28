/* oxlint-disable effecttsgo/node-builtin-import -- Vite build plugin runs synchronously in Node */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { vite as gtCompiler } from "@generaltranslation/compiler";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { uniwind } from "uniwind/vite";
import { defineConfig, type Plugin } from "vite";

import extraThemes from "./generated-uniwind-theme-names.json" with { type: "json" };

const __dirname = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const workspaceRoot = NodePath.resolve(__dirname, "../..");
const shimsDir = NodePath.resolve(__dirname, "src/web-shims");

const ASSET_REQUIRE_RE =
  /\brequire\(\s*(["'])([^"']+\.(?:png|jpe?g|gif|webp|svg|bmp|ico|ttf|otf|woff2?))\1\s*\)/g;

/**
 * Rewrites Metro-style static image/font `require("./foo.png")` calls into static ES imports
 * so Vite bundles and fingerprints them with the configured `base` path.
 */
function staticAssetRequirePlugin(): Plugin {
  return {
    name: "mobile-web-static-asset-require",
    enforce: "pre",
    transform(code, id) {
      if (id.includes("node_modules") || !/\.[cm]?[jt]sx?$/.test(id)) return null;
      if (!code.includes("require(")) return null;

      let count = 0;
      const imports: string[] = [];
      const rewritten = code.replace(ASSET_REQUIRE_RE, (_match, _quote: string, spec: string) => {
        const ident = `__rnwAsset${count++}`;
        imports.push(`import ${ident} from ${JSON.stringify(spec)};`);
        return ident;
      });
      if (count === 0) return null;
      return {
        code: `${imports.join("\n")}\n${rewritten}`,
        map: null,
      };
    },
  };
}

/**
 * Serves generated virtual modules that Metro's config normally creates on disk:
 * third-party licenses and WebView stream scripts.
 */
function generatedVirtualModulesPlugin(): Plugin {
  const virtualModules: Record<string, string> = {
    "@t3tools/mobile-third-party-licenses": "\0virtual:mobile-third-party-licenses",
    "@t3tools/mobile-device-stream": "\0virtual:mobile-device-stream",
    "@t3tools/mobile-preview-stream": "\0virtual:mobile-preview-stream",
  };

  return {
    name: "mobile-web-generated-virtuals",
    enforce: "pre",
    resolveId(source) {
      return virtualModules[source] ?? null;
    },
    load(id) {
      if (id === "\0virtual:mobile-third-party-licenses") {
        const generatedPath = NodePath.join(
          __dirname,
          ".generated",
          "third-party-licenses",
          "index.js",
        );
        if (NodeFS.existsSync(generatedPath)) {
          return NodeFS.readFileSync(generatedPath, "utf8");
        }
        return `export default { generatedAt: "", bundles: [], packages: [] };`;
      }
      if (id === "\0virtual:mobile-device-stream") {
        return `export default "";`;
      }
      if (id === "\0virtual:mobile-preview-stream") {
        return `export default "";`;
      }
      return null;
    },
  };
}

/**
 * Resolves `index.web.html` as the root HTML document in both dev and build.
 */
function webHtmlEntryPlugin(): Plugin {
  return {
    name: "mobile-web-html-entry",
    configureServer(server) {
      server.middlewares.use((req, _res, next) => {
        if (req.url === "/" || req.url === "/mobile" || req.url === "/mobile/") {
          req.url = "/index.web.html";
        }
        next();
      });
    },
  };
}

/**
 * Appends React Native APIs that `react-native-web` omits (`TurboModuleRegistry`,
 * `ToastAndroid`, `useAnimatedValue`) onto uniwind's web `react-native` entry.
 */
function reactNativeWebCompatPlugin(): Plugin {
  return {
    name: "mobile-web-rnw-compat",
    transform(code, id) {
      const normalized = id.replaceAll("\\", "/");
      if (!normalized.endsWith("uniwind/dist/module/components/web/index.js")) return null;
      return {
        code: `${code}
import { useRef as __rnwUseRef } from "react";
import { Animated as __rnwAnimated, Appearance as __rnwAppearance } from "react-native-web";
if (__rnwAppearance && typeof __rnwAppearance.setColorScheme !== "function") {
  __rnwAppearance.setColorScheme = (scheme) => {
    if (typeof document !== "undefined") {
      document.documentElement.style.colorScheme =
        scheme === "dark" || scheme === "light" ? scheme : "light dark";
    }
  };
}
export const TurboModuleRegistry = { get: () => null, getEnforcing: () => null };
export const ToastAndroid = { SHORT: 0, LONG: 1, TOP: 0, BOTTOM: 1, CENTER: 2, show: () => {}, showWithGravity: () => {}, showWithGravityAndOffset: () => {} };
export function useAnimatedValue(initialValue) {
  const ref = __rnwUseRef(null);
  if (ref.current === null) ref.current = new __rnwAnimated.Value(initialValue);
  return ref.current;
}
`,
        map: null,
      };
    },
  };
}

function shim(file: string): string {
  return NodePath.join(shimsDir, file);
}

export default defineConfig({
  base: "/mobile/",
  root: __dirname,
  publicDir: false,
  plugins: [
    webHtmlEntryPlugin(),
    generatedVirtualModulesPlugin(),
    staticAssetRequirePlugin(),
    reactNativeWebCompatPlugin(),
    uniwind({
      cssEntryFile: "./global.css",
      extraThemes,
    }),
    tailwindcss(),
    { ...gtCompiler(), apply: "build" },
    react({ compiler: true }),
  ],
  define: {
    __DEV__: JSON.stringify(process.env.NODE_ENV !== "production"),
    "process.env.EXPO_PUBLIC_SHOWCASE": JSON.stringify(""),
    "process.env.NODE_ENV": JSON.stringify(process.env.NODE_ENV ?? "production"),
  },
  resolve: {
    extensions: [
      ".web.tsx",
      ".web.ts",
      ".web.jsx",
      ".web.js",
      ".tsx",
      ".ts",
      ".jsx",
      ".js",
      ".mjs",
      ".json",
    ],
    dedupe: ["react", "react-dom"],
    alias: [
      // Exact and subpath shims for native-only packages.
      { find: /^expo\/fetch$/, replacement: shim("expo-fetch.ts") },
      { find: /^expo$/, replacement: shim("expo.ts") },
      { find: /^expo-application$/, replacement: shim("expo-application.ts") },
      { find: /^expo-audio$/, replacement: shim("expo-audio.ts") },
      { find: /^expo-blur$/, replacement: shim("expo-blur.tsx") },
      { find: /^expo-camera$/, replacement: shim("expo-camera.tsx") },
      { find: /^expo-clipboard$/, replacement: shim("expo-clipboard.ts") },
      { find: /^expo-constants$/, replacement: shim("expo-constants.ts") },
      { find: /^expo-crypto$/, replacement: shim("expo-crypto.ts") },
      { find: /^expo-device$/, replacement: shim("expo-device.ts") },
      { find: /^expo-document-picker$/, replacement: shim("expo-document-picker.ts") },
      { find: /^expo-file-system(\/legacy)?$/, replacement: shim("expo-file-system.ts") },
      { find: /^expo-glass-effect$/, replacement: shim("expo-glass-effect.tsx") },
      { find: /^expo-haptics$/, replacement: shim("expo-haptics.ts") },
      { find: /^expo-image$/, replacement: shim("expo-image.tsx") },
      { find: /^expo-image-manipulator$/, replacement: shim("expo-image-manipulator.ts") },
      { find: /^expo-image-picker$/, replacement: shim("expo-image-picker.ts") },
      { find: /^expo-keep-awake$/, replacement: shim("expo-keep-awake.ts") },
      { find: /^expo-linking$/, replacement: shim("expo-linking.ts") },
      { find: /^expo-network$/, replacement: shim("expo-network.ts") },
      { find: /^expo-notifications$/, replacement: shim("expo-notifications.ts") },
      { find: /^expo-observe$/, replacement: shim("expo-observe.ts") },
      { find: /^expo-paste-input$/, replacement: shim("expo-paste-input.tsx") },
      { find: /^expo-quick-actions$/, replacement: shim("expo-quick-actions.ts") },
      { find: /^expo-secure-store$/, replacement: shim("expo-secure-store.ts") },
      { find: /^expo-sensors$/, replacement: shim("expo-sensors.ts") },
      { find: /^expo-sharing$/, replacement: shim("expo-sharing.ts") },
      { find: /^expo-speech$/, replacement: shim("expo-speech.ts") },
      { find: /^expo-splash-screen$/, replacement: shim("expo-splash-screen.ts") },
      { find: /^expo-sqlite$/, replacement: shim("expo-sqlite.ts") },
      { find: /^expo-store-review$/, replacement: shim("expo-store-review.ts") },
      { find: /^expo-symbols$/, replacement: shim("expo-symbols.tsx") },
      { find: /^expo-updates$/, replacement: shim("expo-updates.ts") },
      { find: /^expo-video$/, replacement: shim("expo-video.tsx") },
      { find: /^expo-web-browser$/, replacement: shim("expo-web-browser.ts") },
      { find: /^expo-widgets$/, replacement: shim("expo-widgets.ts") },

      { find: /^@clerk\/expo(\/.*)?$/, replacement: shim("clerk-expo.tsx") },
      { find: /^@expo\/ui(\/.*)?$/, replacement: shim("expo-ui.tsx") },
      { find: /^@react-native-menu\/menu$/, replacement: shim("react-native-menu.tsx") },
      {
        find: /^react-native-gesture-handler\/ReanimatedSwipeable$/,
        replacement: shim("reanimated-swipeable.tsx"),
      },
      {
        find: /^react-native-gesture-handler$/,
        replacement: shim("react-native-gesture-handler.tsx"),
      },
      {
        find: /^react-native-keyboard-controller$/,
        replacement: shim("react-native-keyboard-controller.tsx"),
      },
      { find: /^react-native-nitro-modules$/, replacement: shim("react-native-nitro-modules.ts") },
      { find: /^react-native-reanimated$/, replacement: shim("react-native-reanimated.tsx") },
      { find: /^react-native-worklets$/, replacement: shim("react-native-worklets.ts") },
      { find: /^react-native-screens$/, replacement: shim("react-native-screens.tsx") },
      { find: /^react-native-webview$/, replacement: shim("react-native-webview.tsx") },
      {
        find: /^react-native-enriched-markdown$/,
        replacement: shim("react-native-enriched-markdown.tsx"),
      },
      { find: /^react-native-pdf-jsi$/, replacement: shim("react-native-pdf-jsi.tsx") },
      { find: /^react-native-image-viewing$/, replacement: shim("react-native-image-viewing.tsx") },
      { find: /^@t3tools\/mobile-source-text$/, replacement: shim("mobile-source-text.tsx") },
      { find: /^@t3tools\/mobile-highlights-native$/, replacement: shim("empty.ts") },
      { find: /^@t3tools\/mobile-review-diff-native$/, replacement: shim("empty.ts") },
      { find: /^@t3tools\/mobile-terminal-native$/, replacement: shim("empty.ts") },
      {
        find: /^@react-native\/assets-registry\/registry$/,
        replacement: shim("assets-registry.ts"),
      },

      // Node built-ins referenced defensively in shared modules.
      { find: /^node:crypto$/, replacement: shim("empty.ts") },
      { find: /^node:fs$/, replacement: shim("empty.ts") },
      { find: /^node:module$/, replacement: shim("empty.ts") },
      { find: /^node:path$/, replacement: shim("empty.ts") },
      { find: /^node:url$/, replacement: shim("empty.ts") },
    ],
  },
  server: {
    fs: {
      allow: [workspaceRoot],
    },
  },
  build: {
    outDir: "dist-web",
    emptyOutDir: true,
    sourcemap: false,
    rollupOptions: {
      input: NodePath.resolve(__dirname, "index.web.html"),
    },
  },
});
