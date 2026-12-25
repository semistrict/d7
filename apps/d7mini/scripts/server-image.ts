/* oxlint-disable effecttsgo/node-builtin-import -- Build script that only runs in Node. */
/**
 * Packs the built `apps/server` into the read-only disk Linux runs it from; `--upload` also puts it
 * in R2. Its name carries a hash of the server, so tabs open during a deploy keep their image.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const root = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");
const serverDist = NodePath.resolve(root, "../server/dist");
const images = NodePath.join(root, ".images");
const BUCKET = "d7mini-images";
const MEBIBYTE = 1024 * 1024;

const run = (command: string, args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync(command, args, { stdio: "inherit", cwd: root });

/** The page serves the web client itself, so the copy the server would serve is left out. */
const isServerFile = (path: string) =>
  !path.endsWith(".map") && path.split(NodePath.sep)[0] !== "client";

function serverFiles(): string[] {
  if (!NodeFS.existsSync(NodePath.join(serverDist, "bin.mjs"))) {
    throw new Error("Build the server first: pnpm run build:server");
  }
  return NodeFS.readdirSync(serverDist, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => NodePath.relative(serverDist, NodePath.join(entry.parentPath, entry.name)))
    .filter(isServerFile)
    .sort();
}

/** Homebrew does not put e2fsprogs on the PATH. */
function findMke2fs(): string {
  const candidates = [
    "/opt/homebrew/opt/e2fsprogs/sbin/mke2fs",
    "/usr/local/opt/e2fsprogs/sbin/mke2fs",
    "/usr/sbin/mke2fs",
    "/sbin/mke2fs",
  ];
  const found = candidates.find((path) => NodeFS.existsSync(path));
  if (!found) throw new Error("mke2fs is missing. Install e2fsprogs.");
  return found;
}

function build(): string {
  const files = serverFiles();
  const hash = NodeCrypto.createHash("sha256");
  let bytes = 0;
  for (const file of files) {
    const content = NodeFS.readFileSync(NodePath.join(serverDist, file));
    hash.update(`${file}\0${content.length}\0`).update(content);
    bytes += Math.ceil(content.length / 4096) * 4096;
  }
  const image = NodePath.join(images, `t3-server-${hash.digest("hex").slice(0, 16)}.img`);
  if (NodeFS.existsSync(image)) return image;

  NodeFS.rmSync(images, { recursive: true, force: true });
  const stage = NodePath.join(images, "stage");
  for (const file of files) {
    const target = NodePath.join(stage, "dist", file);
    NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
    NodeFS.copyFileSync(NodePath.join(serverDist, file), target);
  }
  const unfinished = NodePath.join(images, "unfinished.img");
  // Room for the file system's own tables; the disk is read-only, so none for growth.
  const mebibytes = Math.ceil((bytes * 1.05) / MEBIBYTE) + 4;
  run(findMke2fs(), [
    "-q",
    "-F",
    "-t",
    "ext4",
    "-b",
    "4096",
    "-m",
    "0",
    "-L",
    "t3server",
    "-O",
    "^has_journal,^metadata_csum,^orphan_file",
    "-E",
    "root_owner=0:0",
    "-d",
    stage,
    unfinished,
    `${mebibytes}M`,
  ]);
  NodeFS.rmSync(stage, { recursive: true });
  NodeFS.renameSync(unfinished, image);
  return image;
}

const image = build();
console.log(image);
if (process.argv.includes("--upload")) {
  run("cf", [
    "r2",
    "objects",
    "put",
    NodePath.basename(image),
    "--bucket-name",
    BUCKET,
    "--file",
    image,
    "--content-type",
    "application/octet-stream",
  ]);
}
