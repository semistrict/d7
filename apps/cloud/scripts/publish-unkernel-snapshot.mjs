import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodePerfHooks from "node:perf_hooks";
import * as NodeZlib from "node:zlib";
import {
  F_FLUSH,
  F_RO,
  NetStack,
  bundledBoot,
  createKernel,
  decodeKwsparse,
  decodeSnapshot,
  encodeSnapshot,
  loadKernelModule,
} from "../../web/node_modules/unkernel-web/dist/web.mjs";

const DATA_DISK_SIZE = 4 * 1024 * 1024 * 1024; // 4 GiB (matches CLADEFS_DEFAULT_DISK_SIZE)
const DATA_EXTENT_SIZE = 65_536; // 64 KiB (matches CLADEFS_DEFAULT_EXTENT_SIZE)
const SNAPSHOT_CHUNK_SIZE = 524_288; // 512 KiB raw chunks (~100-130 KiB gzipped each)
const BLOCK_SIZE = 4_096;
const DEFAULT_CONCURRENCY = 24;
const DEFAULT_WARM_DAEMON_TOKEN =
  "dockyard-browser-unkernel-warm-snapshot-loopback-token-v1-000000";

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

class FileBlockDevice {
  constructor(filePath, name, identity, { readOnly = false, touchedExtents = new Set() } = {}) {
    this.fd = NodeFS.openSync(filePath, readOnly ? "r" : "r+");
    this.size = NodeFS.fstatSync(this.fd).size;
    this.blockSize = BLOCK_SIZE;
    this.readOnly = readOnly;
    this.flags = readOnly ? F_RO : F_FLUSH;
    this.persistent = !readOnly;
    this.name = name;
    this.identity = identity;
    this.gen = 0;
    this.touchedExtents = touchedExtents;
  }
  read(off, views) {
    let curOff = off;
    for (const view of views) {
      let pos = 0;
      while (pos < view.byteLength) {
        const n = NodeFS.readSync(this.fd, view, pos, view.byteLength - pos, curOff + pos);
        if (n <= 0) {
          view.fill(0, pos);
          break;
        }
        pos += n;
      }
      curOff += view.byteLength;
    }
  }
  write(off, views) {
    if (this.readOnly) throw new Error("read-only disk");
    this.gen++;
    let curOff = off;
    for (const view of views) {
      const startExt = Math.floor(curOff / DATA_EXTENT_SIZE);
      const endExt = Math.floor((curOff + view.byteLength - 1) / DATA_EXTENT_SIZE);
      for (let e = startExt; e <= endExt; e++) this.touchedExtents.add(e);
      let pos = 0;
      while (pos < view.byteLength) {
        const n = NodeFS.writeSync(this.fd, view, pos, view.byteLength - pos, curOff + pos);
        if (n <= 0) break;
        pos += n;
      }
      curOff += view.byteLength;
    }
  }
  flush() {
    if (!this.readOnly) NodeFS.fsyncSync(this.fd);
  }
  snapshotState() {
    return { name: this.name, identity: this.identity, gen: this.readOnly ? 0 : this.gen };
  }
  snapshotSeal() {
    this.flush();
    return { state: this.snapshotState(), done: Promise.resolve() };
  }
  close() {
    NodeFS.closeSync(this.fd);
  }
}

async function uploadSystemExtent(origin, token, hash, rawBuf) {
  const url = `${origin}/api/dockyard/cladefs/system-extents/${hash}`;
  const head = await fetchWithRetry(url, {
    method: "HEAD",
    headers: { Authorization: `Bearer ${token}` },
  });
  if (head.status === 200) {
    return { deduplicated: true, gzBytes: 0 };
  }
  const gz = NodeZlib.gzipSync(rawBuf, { level: 6 });
  const put = await fetchWithRetry(url, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/octet-stream",
    },
    body: gz,
  });
  if (!put.ok) {
    throw new Error(
      `PUT extent ${hash} failed (${put.status}): ${await put.text().catch(() => "")}`,
    );
  }
  return { deduplicated: false, gzBytes: gz.byteLength };
}

async function uploadBatch(origin, token, items, concurrency, label) {
  let cursor = 0;
  let uploaded = 0;
  let deduped = 0;
  let totalGzBytes = 0;
  const startedAt = Date.now();

  async function worker() {
    while (true) {
      const i = cursor++;
      if (i >= items.length) return;
      const { hash, data } = items[i];
      const res = await uploadSystemExtent(origin, token, hash, data);
      if (res.deduplicated) deduped++;
      else {
        uploaded++;
        totalGzBytes += res.gzBytes;
      }
      const done = uploaded + deduped;
      if (done % 100 === 0 || done === items.length) {
        const sec = ((Date.now() - startedAt) / 1000).toFixed(1);
        console.log(
          `[publish-snapshot] ${label}: ${done}/${items.length} (${uploaded} uploaded, ${deduped} deduped, ${(totalGzBytes / 1048576).toFixed(1)} MiB gz, ${sec}s)`,
        );
      }
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(concurrency, Math.max(1, items.length)) }, worker),
  );
}

const args = parseArgs(process.argv.slice(2));
const imagePath = args.image;
const kernelPath = args.kernel;
const rootfsCellId = args.rootfs || "dockyard-arm64-v1";
const snapshotId = args.snapshot || `${rootfsCellId}-warm-v1`;
const dataCellId = args["data-cell"] || `${rootfsCellId}-warm-data`;
const memoryMiB = Number(args.mem) || 1024;
const cpus = Number(args.cpus) || 1;
const concurrency = Math.max(1, Math.min(48, Number(args.concurrency) || DEFAULT_CONCURRENCY));
const origin = (args.origin || "https://d7.semistrict.com").replace(/\/+$/, "");
const token = args.token || process.env.DOCKYARD_PUBLISH_TOKEN || process.env.HOTBED_TOKEN || "";
const daemonToken = args["daemon-token"] || DEFAULT_WARM_DAEMON_TOKEN;
const dryRun = args["dry-run"] === "true";

if (!imagePath || !NodeFS.existsSync(imagePath)) {
  console.error(
    "Usage: node publish-unkernel-snapshot.mjs --image <dockyard-arm64.ext4> [--kernel <unkernel.wasm>] [--rootfs dockyard-arm64-v1] [--snapshot dockyard-arm64-v1-warm-v1] [--origin https://d7.semistrict.com] [--token <bearer>]",
  );
  process.exit(1);
}
if (!dryRun && !token) {
  console.error("Missing publish token (--token or DOCKYARD_PUBLISH_TOKEN / HOTBED_TOKEN).");
  process.exit(1);
}

let wasmBytes;
if (kernelPath && NodeFS.existsSync(kernelPath)) {
  wasmBytes = NodeFS.readFileSync(kernelPath);
  console.log(
    `[publish-snapshot] Loaded kernel from ${kernelPath} (${(wasmBytes.byteLength / 1048576).toFixed(2)} MiB)`,
  );
} else {
  const kernelUrl = `${origin}/_unkernel/kernel.wasm`;
  console.log(`[publish-snapshot] Fetching kernel from ${kernelUrl}...`);
  const res = await fetchWithRetry(kernelUrl, {});
  if (!res.ok) throw new Error(`Failed to fetch ${kernelUrl} (${res.status})`);
  wasmBytes = new Uint8Array(await res.arrayBuffer());
}

const kernelModule = await loadKernelModule(wasmBytes, { smp: cpus > 1 });
const bundled = bundledBoot(kernelModule);
if (!bundled.datadisk) {
  throw new Error("Kernel wasm has no bundled kwdata datadisk.");
}

const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "d7-warm-snap-"));
const dataDiskPath = NodePath.join(tmpDir, "kwdata.img");

try {
  // Seed fresh 4 GiB sparse kwdata disk matching CLADEFS_DEFAULT_DISK_SIZE
  const touchedExtents = new Set();
  const seedFd = NodeFS.openSync(dataDiskPath, "w+");
  NodeFS.ftruncateSync(seedFd, DATA_DISK_SIZE);
  const rawKw =
    bundled.datadisk[0] === 0x1f && bundled.datadisk[1] === 0x8b
      ? NodeZlib.gunzipSync(bundled.datadisk)
      : bundled.datadisk;
  const img = decodeKwsparse(rawKw);
  for (let i = 0; i < img.indices.length; i++) {
    const byteOff = img.indices[i] * img.blockSize;
    const block = img.block(i);
    NodeFS.writeSync(seedFd, block, 0, block.byteLength, byteOff);
    const startExt = Math.floor(byteOff / DATA_EXTENT_SIZE);
    const endExt = Math.floor((byteOff + block.byteLength - 1) / DATA_EXTENT_SIZE);
    for (let e = startExt; e <= endExt; e++) touchedExtents.add(e);
  }
  NodeFS.fsyncSync(seedFd);
  NodeFS.closeSync(seedFd);

  const rootfsIdentity = `cladefs-ro:${rootfsCellId}`;
  const dataIdentity = `cladefs-warm:${dataCellId}`;
  const offlineNet = {
    connect() {
      throw new Error("offline snapshot capture");
    },
    close() {},
  };

  console.log(
    `[publish-snapshot] Booting golden VM (rootfs=${rootfsCellId}, mem=${memoryMiB}MiB, cpus=${cpus})...`,
  );
  const rootfs1 = new FileBlockDevice(imagePath, rootfsCellId, rootfsIdentity, { readOnly: true });
  const data1 = new FileBlockDevice(dataDiskPath, dataCellId, dataIdentity, {
    readOnly: false,
    touchedExtents,
  });

  const tBoot0 = NodePerfHooks.performance.now();
  const k1 = await createKernel({
    kernel: kernelModule,
    distro: rootfs1,
    disks: [data1],
    net: new NetStack({ backend: offlineNet }),
    memoryMiB,
    cpus,
    jit: true,
    vsock: true,
    worker: false,
  });

  const bootScript = `
set -e
mkdir -p /workspace/scratch /var/lib/dockyard/state/codex /var/lib/dockyard/state/antigravity/antigravity-acp /var/lib/dockyard/t3/userdata /etc
cat > /etc/gitconfig <<'EOF'
[user]
\tname = Dockyard 7
\temail = dockyard7@users.noreply.d7.semistrict.com
[safe]
\tdirectory = *
[credential]
\thelper = !git-credential-dockyard
\tuseHttpPath = true
EOF
rm -f /var/lib/dockyard/t3/userdata/server-owner.sqlite* /tmp/t3-server.log
export HOME=/root
export PATH=/root/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
export LANG=C.UTF-8
export IS_SANDBOX=1
export T3CODE_SERVER_BROWSER_SANDBOX=0
export NODE_COMPILE_CACHE=/opt/t3-server/.compile-cache
export T3CODE_DEV_AUTH_TOKEN=${daemonToken}
export T3CODE_NO_BROWSER=1
export AGY_ACP_FORCE_FILE_STORAGE=1
export AGY_CLI_DISABLE_AUTO_UPDATE=true
export GEMINI_HOME=/var/lib/dockyard/state/antigravity
export CODEX_HOME=/var/lib/dockyard/state/codex
export OPENCODE_CONFIG=/var/lib/dockyard/state/opencode.json
export T3CODE_DISTRIBUTED_TOKEN_FILE=/tmp/dockyard-broker.token
export T3CODE_CLAUDE_PROBE_TIMEOUT_MS=90000
export T3CODE_CODEX_PROBE_TIMEOUT_MS=90000
export T3CODE_OPENCODE_PROBE_TIMEOUT_MS=90000
export T3CODE_ANTIGRAVITY_PROBE_TIMEOUT_MS=90000
export T3CODE_PI_PROBE_TIMEOUT_MS=90000
setsid node /opt/t3-server/dist/bin.mjs serve \
  --base-dir /var/lib/dockyard/t3 \
  --host 0.0.0.0 --port 3773 \
  --mode web --dev-url http://127.0.0.1:3773 --no-browser \
  >/tmp/t3-server.log 2>&1 </dev/null &
echo $! > /tmp/t3-server.pid
for i in $(seq 1 360); do
  code=$(curl -sS -o /dev/null -w "%{http_code}" http://127.0.0.1:3773/.well-known/t3/environment 2>/dev/null || echo 000)
  if [ "$code" = "200" ]; then
    curl -fsS -H "Authorization: Bearer ${daemonToken}" http://127.0.0.1:3773/api/auth/session >/dev/null 2>&1 || true
    sleep 2.5
    echo "SERVER_READY_ITER=$i"
    exit 0
  fi
  if ! kill -0 "$(cat /tmp/t3-server.pid)" 2>/dev/null; then
    echo "SERVER_DIED"
    tail -n 40 /tmp/t3-server.log
    exit 1
  fi
  sleep 0.5
done
echo "TIMEOUT"
tail -n 40 /tmp/t3-server.log
exit 1
`;
  const bootRes = await k1.exec("/bin/bash", ["-c", bootScript], {
    user: "root",
    timeout: 240_000,
  });
  if (bootRes.exitCode !== 0) {
    console.error(bootRes.stdout, bootRes.stderr);
    throw new Error(`Golden t3-server boot failed (exit ${bootRes.exitCode})`);
  }
  console.log(
    `[publish-snapshot] Golden t3-server ready in ${((NodePerfHooks.performance.now() - tBoot0) / 1000).toFixed(2)}s (${bootRes.stdout.trim()})`,
  );

  const tSnap0 = NodePerfHooks.performance.now();
  const snap = await k1.snapshot({ dropCaches: true, stop: true });
  const encodedSnap = encodeSnapshot(snap);
  const dataDiskGen = data1.gen;
  rootfs1.close();
  data1.close();
  console.log(
    `[publish-snapshot] Captured snapshot in ${(NodePerfHooks.performance.now() - tSnap0).toFixed(0)} ms: ${(encodedSnap.byteLength / 1048576).toFixed(2)} MiB raw sparse (dataDiskGen=${dataDiskGen}, touchedDataExtents=${touchedExtents.size})`,
  );

  // Extract the exact post-snapshot 64 KiB data extents BEFORE verification mutates the disk!
  const dataExtentsManifest = {};
  const uniqueDataExtents = new Map();
  const readFd = NodeFS.openSync(dataDiskPath, "r");
  const sortedExtents = [...touchedExtents].sort((a, b) => a - b);
  for (const extIdx of sortedExtents) {
    const buf = Buffer.alloc(DATA_EXTENT_SIZE);
    NodeFS.readSync(readFd, buf, 0, DATA_EXTENT_SIZE, extIdx * DATA_EXTENT_SIZE);
    if (isAllZero(buf)) continue;
    const hash = NodeCrypto.createHash("sha256").update(buf).digest("hex");
    dataExtentsManifest[String(extIdx)] = hash;
    if (!uniqueDataExtents.has(hash)) {
      uniqueDataExtents.set(hash, buf);
    }
  }
  NodeFS.closeSync(readFd);
  console.log(
    `[publish-snapshot] Golden data cell: ${Object.keys(dataExtentsManifest).length} non-zero 64 KiB extents (${uniqueDataExtents.size} unique, ${((uniqueDataExtents.size * DATA_EXTENT_SIZE) / 1048576).toFixed(2)} MiB raw)`,
  );

  // Self-verify restore before publishing (using the disk file; extents were already snapshotted above)
  console.log("[publish-snapshot] Verifying snapshot restore locally...");
  const rootfs2 = new FileBlockDevice(imagePath, rootfsCellId, rootfsIdentity, { readOnly: true });
  const data2 = new FileBlockDevice(dataDiskPath, dataCellId, dataIdentity, { readOnly: false });
  data2.gen = dataDiskGen;
  const tVerify0 = NodePerfHooks.performance.now();
  const k2 = await createKernel({
    kernel: kernelModule,
    distro: rootfs2,
    disks: [data2],
    net: new NetStack({ backend: offlineNet }),
    cpus,
    jit: true,
    vsock: true,
    worker: false,
    restore: decodeSnapshot(encodedSnap),
  });
  const envRes = await k2.fetch("http://127.0.0.1:3773/.well-known/t3/environment");
  const authRes = await k2.fetch("http://127.0.0.1:3773/api/auth/session", {
    headers: { Authorization: `Bearer ${daemonToken}` },
  });
  const authJson = await authRes.json();
  if (!envRes.ok || !authRes.ok || !authJson?.authenticated) {
    throw new Error(
      `Snapshot restore verification failed: env=${envRes.status} auth=${authRes.status} body=${JSON.stringify(authJson)}`,
    );
  }
  console.log(
    `[publish-snapshot] Verified restore -> HTTP 200 authenticated in ${(NodePerfHooks.performance.now() - tVerify0).toFixed(0)} ms!`,
  );
  await k2.stop();
  rootfs2.close();
  data2.close();

  if (dryRun) {
    console.log("[publish-snapshot] --dry-run complete; skipping R2 upload.");
    process.exit(0);
  }

  // 1. Upload golden data cell extents + manifest
  const dataUploadItems = [...uniqueDataExtents.entries()].map(([hash, data]) => ({ hash, data }));
  await uploadBatch(origin, token, dataUploadItems, concurrency, "data-cell");
  const dataCellManifest = {
    cellId: dataCellId,
    diskSize: DATA_DISK_SIZE,
    blockSize: BLOCK_SIZE,
    extentSize: DATA_EXTENT_SIZE,
    extents: dataExtentsManifest,
    version: 1,
    updatedAt: Date.now(),
  };
  const putDataCell = await fetchWithRetry(
    `${origin}/api/dockyard/cladefs/system/${encodeURIComponent(dataCellId)}`,
    {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(dataCellManifest),
    },
  );
  if (!putDataCell.ok) {
    throw new Error(`PUT data cell failed (${putDataCell.status}): ${await putDataCell.text()}`);
  }
  console.log(
    `[publish-snapshot] Published golden data cell '${dataCellId}':`,
    await putDataCell.json(),
  );

  // 2. Chunk & upload golden VM snapshot + manifest
  const chunkHashes = [];
  const uniqueSnapChunks = new Map();
  for (let off = 0; off < encodedSnap.byteLength; off += SNAPSHOT_CHUNK_SIZE) {
    const slice = encodedSnap.subarray(
      off,
      Math.min(off + SNAPSHOT_CHUNK_SIZE, encodedSnap.byteLength),
    );
    const hash = NodeCrypto.createHash("sha256").update(slice).digest("hex");
    chunkHashes.push(hash);
    if (!uniqueSnapChunks.has(hash)) {
      uniqueSnapChunks.set(hash, slice);
    }
  }
  console.log(
    `[publish-snapshot] Snapshot split into ${chunkHashes.length} chunks (${uniqueSnapChunks.size} unique)`,
  );
  const snapUploadItems = [...uniqueSnapChunks.entries()].map(([hash, data]) => ({ hash, data }));
  await uploadBatch(origin, token, snapUploadItems, concurrency, "vm-snapshot");

  const snapManifest = {
    snapshotId,
    rootfsCellId,
    dataCellId,
    dataDiskIdentity: dataIdentity,
    dataDiskGen,
    memoryMiB,
    cpus,
    daemonToken,
    rawBytes: encodedSnap.byteLength,
    chunkSize: SNAPSHOT_CHUNK_SIZE,
    chunks: chunkHashes,
    updatedAt: Date.now(),
  };
  const putSnap = await fetchWithRetry(
    `${origin}/api/dockyard/cladefs/system-snapshots/${encodeURIComponent(snapshotId)}`,
    {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(snapManifest),
    },
  );
  if (!putSnap.ok) {
    throw new Error(`PUT snapshot manifest failed (${putSnap.status}): ${await putSnap.text()}`);
  }
  console.log(
    `[publish-snapshot] Published golden snapshot '${snapshotId}':`,
    await putSnap.json(),
  );
} finally {
  NodeFS.rmSync(tmpDir, { recursive: true, force: true });
}
