import * as NodeCrypto from "node:crypto";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const __dirname = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const APP_DIR = NodePath.resolve(__dirname, "..");
const MANIFEST_PATH = NodePath.join(APP_DIR, "guest-artifact.json");
const GUEST_DIR = NodePath.join(APP_DIR, ".guest");
const SHA_STAMP_PATH = NodePath.join(GUEST_DIR, ".sha256");
const GUEST_ENTRY_PATH = NodePath.join(GUEST_DIR, "index.mjs");

function readManifest() {
  const raw = JSON.parse(NodeFS.readFileSync(MANIFEST_PATH, "utf-8"));
  if (!raw?.bucket || !raw?.key || !raw?.sha256) {
    throw new Error(`Invalid guest-artifact.json at ${MANIFEST_PATH}`);
  }
  return raw;
}

function sha256File(filePath) {
  const hash = NodeCrypto.createHash("sha256");
  hash.update(NodeFS.readFileSync(filePath));
  return hash.digest("hex");
}

function encodeR2ObjectKey(key) {
  return key
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

async function downloadViaCloudflareApi(bucket, key, outPath) {
  const token = process.env.CLOUDFLARE_API_TOKEN?.trim();
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID?.trim();
  if (!token || !accountId) return false;

  const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/r2/buckets/${encodeURIComponent(bucket)}/objects/${encodeR2ObjectKey(key)}`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(
      `Failed to fetch R2 guest artifact (${res.status} ${res.statusText}): ${detail.slice(0, 300)}`,
    );
  }
  const bytes = Buffer.from(await res.arrayBuffer());
  NodeFS.writeFileSync(outPath, bytes);
  return true;
}

function downloadViaCfCli(bucket, key, outPath) {
  const result = NodeChildProcess.spawnSync(
    "cf",
    ["r2", "objects", "get", key, "--bucket-name", bucket, "--quiet"],
    {
      encoding: null,
      maxBuffer: 128 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  if (result.error) {
    throw new Error(`Failed to invoke cf CLI to fetch guest artifact: ${result.error.message}`);
  }
  if (result.status !== 0) {
    const stderr = result.stderr ? result.stderr.toString("utf-8").trim() : "";
    throw new Error(
      `cf r2 objects get failed (exit ${result.status}): ${stderr || "unknown error"}`,
    );
  }
  NodeFS.writeFileSync(outPath, result.stdout);
}

async function main() {
  const manifest = readManifest();
  if (
    NodeFS.existsSync(SHA_STAMP_PATH) &&
    NodeFS.existsSync(GUEST_ENTRY_PATH) &&
    NodeFS.readFileSync(SHA_STAMP_PATH, "utf-8").trim() === manifest.sha256
  ) {
    console.log(`[cloud-vm] Guest bundle already up to date (${manifest.sha256.slice(0, 12)}).`);
    return;
  }

  const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "d7-cloud-vm-guest-"));
  const archivePath = NodePath.join(tmpDir, "guest.tar.gz");
  const extractDir = NodePath.join(tmpDir, "extract");
  NodeFS.mkdirSync(extractDir, { recursive: true });

  try {
    console.log(`[cloud-vm] Fetching ${manifest.bucket}/${manifest.key}...`);
    const usedApi = await downloadViaCloudflareApi(manifest.bucket, manifest.key, archivePath);
    if (!usedApi) {
      downloadViaCfCli(manifest.bucket, manifest.key, archivePath);
    }

    const actualSha = sha256File(archivePath);
    if (actualSha !== manifest.sha256) {
      throw new Error(
        `Guest artifact SHA-256 mismatch: expected ${manifest.sha256}, got ${actualSha}`,
      );
    }

    const tarRes = NodeChildProcess.spawnSync("tar", ["-xzf", archivePath, "-C", extractDir], {
      stdio: "inherit",
    });
    if (tarRes.status !== 0) {
      throw new Error(`tar extraction failed with exit code ${tarRes.status}`);
    }

    NodeFS.writeFileSync(NodePath.join(extractDir, ".sha256"), `${manifest.sha256}\n`, "utf-8");
    NodeFS.rmSync(GUEST_DIR, { recursive: true, force: true });
    NodeFS.renameSync(extractDir, GUEST_DIR);
    console.log(
      `[cloud-vm] Installed Linux 7.4 + CladeFS guest bundle (${manifest.sha256.slice(0, 12)}).`,
    );
  } finally {
    NodeFS.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
