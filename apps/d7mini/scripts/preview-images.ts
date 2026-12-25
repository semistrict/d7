/* oxlint-disable effecttsgo/node-builtin-import -- Build script that only runs in Node. */
/**
 * Fills a local preview's image bucket: the server image that was just built, and the live site's
 * Linux. So a preview needs no Cloudflare sign-in, and nothing has to be uploaded to try it.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import guestImages from "../guest/images.json" with { type: "json" };
import { putImage, root } from "./images.ts";

const LIVE_IMAGES = "https://d7mini.semistrict.com/images/";
const downloads = NodePath.join(root, ".guest-images");
const serverImages = NodePath.join(root, ".images");

async function download(name: string): Promise<string> {
  const file = NodePath.join(downloads, name);
  if (NodeFS.existsSync(file)) return file;
  const response = await fetch(new URL(name, LIVE_IMAGES));
  if (!response.ok) throw new Error(`Could not download ${name} (HTTP ${response.status}).`);
  const unfinished = `${file}.unfinished`;
  NodeFS.writeFileSync(unfinished, await response.bytes());
  NodeFS.renameSync(unfinished, file);
  return file;
}

NodeFS.mkdirSync(downloads, { recursive: true });
const files = [
  ...NodeFS.readdirSync(serverImages).map((name) => NodePath.join(serverImages, name)),
  ...(await Promise.all(Object.values(guestImages).map(download))),
];
for (const file of files) {
  putImage(file, NodePath.basename(file), "application/octet-stream", "preview");
}
