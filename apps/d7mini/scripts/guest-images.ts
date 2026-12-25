/* oxlint-disable effecttsgo/node-builtin-import -- Build script that only runs in Node. */
/**
 * Uploads the kernel and tools disk that `guest/flake.nix` built, and makes the page start Linux
 * from them: `node scripts/guest-images.ts <build result>`.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { contentName, putImage, root } from "./images.ts";

const [result] = process.argv.slice(2);
if (!result) throw new Error("Usage: node scripts/guest-images.ts <build result>");

function publish(file: string, prefix: string, extension: string, contentType: string): string {
  const path = NodePath.resolve(result!, file);
  const hash = NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(path));
  const name = `${prefix}-${contentName(hash)}.${extension}`;
  putImage(path, name, contentType);
  return name;
}

const imagesFile = NodePath.join(root, "guest/images.json");
const images = {
  ...JSON.parse(NodeFS.readFileSync(imagesFile, "utf8")),
  kernel: publish("kernel.wasm", "d7mini-kernel", "wasm", "application/wasm"),
  tools: publish("tools.kwsparse.gz", "d7mini-tools", "kwsparse.gz", "application/octet-stream"),
};
NodeFS.writeFileSync(imagesFile, `${JSON.stringify(images, null, 2)}\n`);
