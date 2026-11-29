import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";

const cloudDir = NodePath.resolve(import.meta.dirname, "..");
const repoRoot = NodePath.resolve(cloudDir, "../..");
const serverDir = NodePath.join(repoRoot, "apps/server");
const serverDistDir = NodePath.join(serverDir, "dist");
const stageDir = NodePath.join(cloudDir, ".t3-server-stage");
const stageDistDir = NodePath.join(stageDir, "dist");

const skipBuild =
  process.argv.includes("--skip-build") &&
  NodeFS.existsSync(NodePath.join(serverDistDir, "bin.mjs"));
if (!skipBuild) {
  console.log("[stage-t3-server] Building @t3tools/server bundle...");
  const res = NodeChildProcess.spawnSync("pnpm", ["--filter", "t3", "build:bundle"], {
    cwd: repoRoot,
    stdio: "inherit",
  });
  if (res.status !== 0) {
    process.exit(res.status ?? 1);
  }
}

const serverPkg = JSON.parse(NodeFS.readFileSync(NodePath.join(serverDir, "package.json"), "utf8"));

const fffVersion = serverPkg.dependencies["@ff-labs/fff-node"] ?? "0.11.0";

const runtimeDependencies = {
  "node-pty": serverPkg.dependencies["node-pty"] ?? "^1.2.0-beta.15",
  "@ff-labs/fff-node": fffVersion,
  "playwright-core": serverPkg.dependencies["playwright-core"] ?? "1.64.1",
  "proper-lockfile": serverPkg.dependencies["proper-lockfile"] ?? "4.1.2",
  zod: serverPkg.dependencies.zod ?? "^4.6.5",
  undici: "^7.16.0",
};

NodeFS.rmSync(stageDistDir, { recursive: true, force: true });
NodeFS.mkdirSync(stageDistDir, { recursive: true });

let copiedCount = 0;
let copiedBytes = 0;
for (const entry of NodeFS.readdirSync(serverDistDir)) {
  if (!entry.endsWith(".mjs")) continue;
  const src = NodePath.join(serverDistDir, entry);
  const dst = NodePath.join(stageDistDir, entry);
  NodeFS.copyFileSync(src, dst);
  copiedCount++;
  copiedBytes += NodeFS.statSync(dst).size;
}

const stagePkg = {
  name: "dockyard7-t3-server-runtime",
  version: serverPkg.version,
  private: true,
  type: "module",
  dependencies: runtimeDependencies,
};

NodeFS.writeFileSync(
  NodePath.join(stageDir, "package.json"),
  `${JSON.stringify(stagePkg, null, 2)}\n`,
);

console.log(
  `[stage-t3-server] Staged ${copiedCount} server bundle files (${(copiedBytes / (1024 * 1024)).toFixed(1)} MiB) into ${stageDir}`,
);
