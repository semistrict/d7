/**
 * Packs the guest that fetch-guest.mjs downloads, and points guest-artifact.json to it.
 *
 *   node scripts/build-guest.mjs <rekernel checkout> <workerGuest> <cladefs_wasm> <archive directory>
 *
 * <workerGuest> is the output of `nix build .#packages.x86_64-linux.workerGuest` in that checkout, and
 * <cladefs_wasm> that of wasm-pack. The archive is not uploaded: see the command that is printed.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const MANIFEST_PATH = NodeURL.fileURLToPath(new URL("../guest-artifact.json", import.meta.url));

const INDEX = `export * from "./rekernel/cloudflare/src/index.ts";
export { BaseDisk, SparseBase } from "./rekernel/unkernel/js/core/block.ts";
export { decodeKwsparse, gunzipIfNeeded } from "./rekernel/unkernel/js/core/kwsparse.ts";
export { KERNEL_MODULE, STATIC_PROGRAMS } from "./guest/manifest.ts";
export { default as DATA_KWSPARSE_GZ_B64 } from "./data.kwsparse.gz.b64.mjs";
export { default as TOOLS_KWSPARSE_GZ_B64 } from "./tools.kwsparse.gz.b64.mjs";
export * as cladefsWasm from "./cladefs/cladefs_wasm.js";
export { default as cladefsWasmMod } from "./cladefs/cladefs_wasm_bg.wasm";
`;

function run(command, args) {
  return NodeChildProcess.execFileSync(command, args, { encoding: "utf-8" }).trim();
}

/** The commit of a checkout, which has to be what is packed. */
function commitOf(checkout) {
  const changes = run("git", ["-C", checkout, "status", "--porcelain"]);
  if (changes) throw new Error(`${checkout} has uncommitted changes:\n${changes}`);
  return run("git", ["-C", checkout, "rev-parse", "HEAD"]);
}

function main([rekernel, workerGuest, cladefs, outDir]) {
  if (!outDir) {
    throw new Error(
      "Usage: build-guest.mjs <rekernel> <workerGuest> <cladefs_wasm> <out directory>",
    );
  }
  const rekernelCommit = commitOf(rekernel);
  const unkernelCommit = commitOf(NodePath.join(rekernel, "unkernel"));

  const stage = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "d7-cloud-vm-guest-"));
  try {
    const copy = (from, to) =>
      NodeFS.cpSync(from, NodePath.join(stage, to), { recursive: true, dereference: true });
    for (const source of ["cloudflare/src", "unkernel/js/core"]) {
      copy(NodePath.join(rekernel, source), NodePath.join("rekernel", source));
    }
    for (const part of ["kernel.wasm", "manifest.ts", "progs"]) {
      copy(NodePath.join(workerGuest, part), NodePath.join("guest", part));
    }
    for (const file of ["cladefs_wasm.js", "cladefs_wasm_bg.wasm"]) {
      copy(NodePath.join(cladefs, file), NodePath.join("cladefs", file));
    }
    for (const disk of ["data.kwsparse.gz", "tools.kwsparse.gz"]) {
      const encoded = NodeFS.readFileSync(NodePath.join(workerGuest, disk), "base64");
      NodeFS.writeFileSync(
        NodePath.join(stage, `${disk}.b64.mjs`),
        `export default "${encoded}";\n`,
      );
    }
    NodeFS.writeFileSync(NodePath.join(stage, "index.mjs"), INDEX);

    NodeFS.mkdirSync(outDir, { recursive: true });
    const packed = NodePath.join(outDir, "guest.tar.gz");
    run("tar", ["-czf", packed, "-C", stage, "."]);
    const sha256 = NodeCrypto.createHash("sha256")
      .update(NodeFS.readFileSync(packed))
      .digest("hex");
    const name = `cloud-vm-guest-${rekernelCommit.slice(0, 7)}-${sha256.slice(0, 12)}.tar.gz`;
    const archive = NodePath.join(outDir, name);
    NodeFS.renameSync(packed, archive);

    const { bucket } = JSON.parse(NodeFS.readFileSync(MANIFEST_PATH, "utf-8"));
    const key = `_artifacts/${name}`;
    const manifest = { bucket, key, sha256, rekernelCommit, unkernelCommit };
    NodeFS.writeFileSync(MANIFEST_PATH, `${JSON.stringify(manifest, null, 2)}\n`);
    console.log(
      `Upload it before guest-artifact.json is merged:\n  cf r2 objects put ${key} --bucket-name ${bucket} --file ${archive}`,
    );
  } finally {
    NodeFS.rmSync(stage, { recursive: true, force: true });
  }
}

main(process.argv.slice(2));
