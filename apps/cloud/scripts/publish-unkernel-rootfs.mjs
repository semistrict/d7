import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeZlib from "node:zlib";

const DEFAULT_EXTENT_SIZE = 524_288; // 512 KiB read-only rootfs extents (8x fewer HTTP fetches than 64 KiB, gzipped < 1 MiB)
const BLOCK_SIZE = 4_096;
const DEFAULT_CONCURRENCY = 32;

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a?.startsWith("--")) {
      const key = a.slice(2);
      const val = argv[i + 1];
      if (val && !val.startsWith("--")) {
        args[key] = val;
        i++;
      } else {
        args[key] = "true";
      }
    }
  }
  return args;
}

function isAllZero(buf) {
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] !== 0) return false;
  }
  return true;
}

async function fetchWithRetry(url, init, attempts = 4) {
  let lastErr = null;
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(url, init);
      if (res.status >= 500 && i < attempts - 1) {
        await new Promise((r) => setTimeout(r, 300 * (i + 1)));
        continue;
      }
      return res;
    } catch (err) {
      lastErr = err;
      if (i < attempts - 1) {
        await new Promise((r) => setTimeout(r, 300 * (i + 1)));
      }
    }
  }
  throw lastErr ?? new Error(`Request failed: ${url}`);
}

const args = parseArgs(process.argv.slice(2));
const EXTENT_SIZE = Number(args["extent-size"]) || DEFAULT_EXTENT_SIZE;
const CONCURRENCY = Math.max(1, Math.min(64, Number(args.concurrency) || DEFAULT_CONCURRENCY));
const imagePath = args.image;
const cellId = args.cell || "dockyard-arm64-v1";
const origin = (args.origin || "https://d7.semistrict.com").replace(/\/+$/, "");
const token = args.token || process.env.DOCKYARD_PUBLISH_TOKEN || process.env.HOTBED_TOKEN || "";

if (!imagePath || !NodeFS.existsSync(imagePath)) {
  console.error(
    "Usage: node publish-unkernel-rootfs.mjs --image <path.ext4> [--cell dockyard-arm64-v1] [--origin https://d7.semistrict.com] [--token <bearer>]",
  );
  process.exit(1);
}
if (!token) {
  console.error("Missing publish token (--token or HOTBED_TOKEN / DOCKYARD_PUBLISH_TOKEN).");
  process.exit(1);
}

const stat = NodeFS.statSync(imagePath);
const diskSize = Math.ceil(stat.size / EXTENT_SIZE) * EXTENT_SIZE;
const totalExtents = Math.ceil(stat.size / EXTENT_SIZE);
console.log(
  `[publish-rootfs] Scanning ${imagePath} (${(stat.size / 1048576).toFixed(1)} MiB, ${totalExtents} extents of ${EXTENT_SIZE / 1024} KiB)...`,
);

const fd = NodeFS.openSync(imagePath, "r");
const extents = {};
const uniqueExtents = new Map(); // hash -> offset
const chunkBuf = Buffer.alloc(EXTENT_SIZE);

for (let idx = 0; idx < totalExtents; idx++) {
  chunkBuf.fill(0);
  const bytesRead = NodeFS.readSync(fd, chunkBuf, 0, EXTENT_SIZE, idx * EXTENT_SIZE);
  if (bytesRead === 0) break;
  if (isAllZero(chunkBuf)) continue;
  const hash = NodeCrypto.createHash("sha256").update(chunkBuf).digest("hex");
  extents[String(idx)] = hash;
  if (!uniqueExtents.has(hash)) {
    uniqueExtents.set(hash, idx * EXTENT_SIZE);
  }
}

const nonZeroCount = Object.keys(extents).length;
console.log(
  `[publish-rootfs] Non-zero extents: ${nonZeroCount} (${uniqueExtents.size} unique hashes, ${((uniqueExtents.size * EXTENT_SIZE) / 1048576).toFixed(1)} MiB raw)`,
);

const entries = [...uniqueExtents.entries()];
let cursor = 0;
let uploaded = 0;
let deduped = 0;
let totalGzipBytes = 0;
const startedAt = Date.now();

async function worker() {
  const localBuf = Buffer.alloc(EXTENT_SIZE);
  while (true) {
    const i = cursor++;
    if (i >= entries.length) return;
    const [hash, offset] = entries[i];
    const url = `${origin}/api/dockyard/cladefs/system-extents/${hash}`;
    const head = await fetchWithRetry(url, {
      method: "HEAD",
      headers: { Authorization: `Bearer ${token}` },
    });
    if (head.status === 200) {
      deduped++;
    } else {
      localBuf.fill(0);
      NodeFS.readSync(fd, localBuf, 0, EXTENT_SIZE, offset);
      const gz = NodeZlib.gzipSync(localBuf, { level: 6 });
      totalGzipBytes += gz.byteLength;
      const put = await fetchWithRetry(url, {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/octet-stream",
        },
        body: gz,
      });
      if (!put.ok) {
        const text = await put.text().catch(() => "");
        throw new Error(`PUT ${hash} failed (${put.status}): ${text}`);
      }
      uploaded++;
    }
    const done = uploaded + deduped;
    if (done % 200 === 0 || done === entries.length) {
      const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
      console.log(
        `[publish-rootfs] ${done}/${entries.length} extents (${uploaded} uploaded, ${deduped} deduped, ${(totalGzipBytes / 1048576).toFixed(1)} MiB gz, ${elapsedSec}s)`,
      );
    }
  }
}

await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));
NodeFS.closeSync(fd);

const manifest = {
  cellId,
  diskSize,
  blockSize: BLOCK_SIZE,
  extentSize: EXTENT_SIZE,
  extents,
  version: 1,
  updatedAt: Date.now(),
};
const putManifest = await fetchWithRetry(
  `${origin}/api/dockyard/cladefs/system/${encodeURIComponent(cellId)}`,
  {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(manifest),
  },
);
if (!putManifest.ok) {
  throw new Error(`PUT manifest failed (${putManifest.status}): ${await putManifest.text()}`);
}
console.log(`[publish-rootfs] Published system cell '${cellId}':`, await putManifest.json());
