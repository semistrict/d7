/* oxlint-disable effecttsgo/node-builtin-import -- Maintenance script that only runs in Node. */
/**
 * Repacks `deps/unkernel-*.tgz` from a clean, built checkout of semistrict/unkernel and points
 * `package.json` at the result: `node scripts/vendor-unkernel.ts <checkout>`, then `vp i`.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { build } from "vite";

const root = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");
const deps = NodePath.join(root, "deps");
const checkoutArgument = process.argv[2];
if (!checkoutArgument) throw new Error("Usage: node scripts/vendor-unkernel.ts <checkout>");
const checkout = NodePath.resolve(checkoutArgument);

const run = (command: string, args: ReadonlyArray<string>, cwd: string) =>
  NodeChildProcess.execFileSync(command, args, { cwd, encoding: "utf8" }).trim();

if (run("git", ["status", "--porcelain"], checkout)) throw new Error("Commit the checkout first.");
const gitHead = run("git", ["rev-parse", "HEAD"], checkout);

const previous = NodeFS.readdirSync(deps).find((file) => file.endsWith(".tgz"));
if (!previous) throw new Error("deps has no tarball to replace.");
const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vendor-unkernel-"));
run("tar", ["-xzf", NodePath.join(deps, previous), "-C", work], root);
const packed = NodePath.join(work, "package");

// The old tarball says which of the build's files a page needs.
const dist = NodePath.join(packed, "dist");
for (const file of NodeFS.readdirSync(dist, { recursive: true, encoding: "utf8" })) {
  const target = NodePath.join(dist, file);
  if (NodeFS.statSync(target).isDirectory() || file.startsWith("websocket.")) continue;
  NodeFS.copyFileSync(NodePath.join(checkout, "dist", file), target);
}
// The fork's own bundle does not export its WebSocket client. Its types are kept by hand.
await build({
  configFile: false,
  logLevel: "warn",
  build: {
    outDir: dist,
    emptyOutDir: false,
    target: "esnext",
    lib: {
      entry: NodePath.join(checkout, "js/core/ws.ts"),
      formats: ["es"],
      fileName: () => "websocket.mjs",
    },
  },
});
for (const file of ["LICENSE", "LICENSE-MIT", "THIRD-PARTY.md"]) {
  NodeFS.copyFileSync(NodePath.join(checkout, file), NodePath.join(packed, file));
}

const manifestPath = NodePath.join(packed, "package.json");
const manifest = JSON.parse(NodeFS.readFileSync(manifestPath, "utf8"));
manifest.version = manifest.version.replace(/\d+$/, (build: string) => String(Number(build) + 1));
manifest.gitHead = gitHead;
NodeFS.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

const tarball = `unkernel-${manifest.version}-${gitHead.slice(0, 8)}.tgz`;
const [report] = JSON.parse(run("npm", ["pack", "--json", "--pack-destination", work], packed));
NodeFS.copyFileSync(NodePath.join(work, report.filename), NodePath.join(deps, tarball));
NodeFS.rmSync(NodePath.join(deps, previous));
NodeFS.rmSync(work, { recursive: true });

const appManifest = NodePath.join(root, "package.json");
NodeFS.writeFileSync(
  appManifest,
  NodeFS.readFileSync(appManifest, "utf8").replace(`file:deps/${previous}`, `file:deps/${tarball}`),
);
