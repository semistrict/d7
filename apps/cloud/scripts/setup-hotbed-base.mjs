#!/usr/bin/env node
// Usage: node apps/cloud/scripts/setup-hotbed-base.mjs [--skip-build] [--fresh] [--verify] [--verify-only] [--upload-r2-only]

import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const cloudDir = NodePath.resolve(import.meta.dirname, "..");
const args = new Set(process.argv.slice(2));
const skipBuild = args.has("--skip-build");
const fresh = args.has("--fresh");
const verifyOnly = args.has("--verify-only");
const uploadR2Only = args.has("--upload-r2-only");
const skipR2 = args.has("--skip-r2");
const runVerify = verifyOnly || args.has("--verify");

function loadDevVars(filePath) {
  const vars = {};
  if (!NodeFS.existsSync(filePath)) return vars;
  const raw = NodeFS.readFileSync(filePath, "utf8");
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    vars[key] = val;
  }
  return vars;
}

const devVars = loadDevVars(NodePath.join(cloudDir, ".dev.vars"));
const hotbedUrl = (process.env.HOTBED_URL || devVars.HOTBED_URL || "").replace(/\/+$/, "");
const hotbedToken = process.env.HOTBED_TOKEN || devVars.HOTBED_TOKEN || "";
const project = process.env.HOTBED_PROJECT || devVars.HOTBED_PROJECT || "dockyard7";
const arch = process.env.HOTBED_ARCH || devVars.HOTBED_ARCH || "amd64";

if ((!uploadR2Only || runVerify) && (!hotbedUrl || !hotbedToken)) {
  console.error("Missing HOTBED_URL or HOTBED_TOKEN (set in env or apps/cloud/.dev.vars)");
  process.exit(1);
}

async function rpc(procedure, body, timeoutMs = 60_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${hotbedUrl}${procedure}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${hotbedToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await res.text();
    let parsed = {};
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        // non-JSON
      }
    }
    if (!res.ok) {
      throw new Error(
        `Hotbed ${procedure} failed (${res.status} ${parsed.code ?? ""}): ${parsed.message || text}`,
      );
    }
    return parsed;
  } finally {
    clearTimeout(timer);
  }
}

async function putFileChunked(workspaceId, path, bytes, mode = 0o644) {
  const CHUNK = 512 * 1024;
  if (bytes.byteLength <= CHUNK) {
    await rpc("/hotbed.v1.WorkspaceService/PutFile", {
      workspaceId,
      path,
      data: Buffer.from(bytes).toString("base64"),
      mode,
      mkdirParents: true,
    });
    return;
  }
  for (let offset = 0; offset < bytes.byteLength; offset += CHUNK) {
    const end = Math.min(offset + CHUNK, bytes.byteLength);
    await rpc("/hotbed.v1.WorkspaceService/PutFile", {
      workspaceId,
      path,
      data: Buffer.from(bytes.subarray(offset, end)).toString("base64"),
      mode,
      mkdirParents: true,
      append: offset > 0,
    });
  }
}

async function waitWorkspaceReady(wsId, timeoutMs = 300_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ws = await rpc("/hotbed.v1.WorkspaceService/GetWorkspace", { id: wsId });
    if (ws.state === "WORKSPACE_STATE_FAILED") {
      throw new Error(`Workspace ${wsId} failed: ${ws.reason || "unknown"}`);
    }
    if (ws.state === "WORKSPACE_STATE_RELEASED") {
      throw new Error(`Workspace ${wsId} released unexpectedly`);
    }
    if (ws.state !== "WORKSPACE_STATE_PREPARING") {
      return ws;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`Timed out waiting for workspace ${wsId} to become ready`);
}

async function execAndWait(
  workspaceId,
  argsList,
  { timeoutMs = 600_000, env = {}, kind, noCapture } = {},
) {
  const envList = Object.entries(env).map(([k, v]) => `${k}=${v}`);
  const started = await rpc("/hotbed.v1.WorkspaceService/RunCommand", {
    workspaceId,
    args: argsList,
    tty: "TTY_MODE_OFF",
    ...(kind ? { kind } : {}),
    ...(noCapture !== undefined ? { noCapture } : {}),
    ...(envList.length > 0 ? { env: envList } : {}),
  });
  const deadline = Date.now() + timeoutMs;
  let lastState = null;
  while (Date.now() < deadline) {
    const sliceSec = Math.min(25, Math.max(1, Math.ceil((deadline - Date.now()) / 1000)));
    lastState = await rpc(
      "/hotbed.v1.WorkspaceService/QueryOutput",
      { id: started.id, wait: true, timeoutSeconds: sliceSec, raw: true, maxLines: 1 },
      (sliceSec + 15) * 1000,
    );
    if (
      lastState.state === "COMMAND_STATE_SUCCEEDED" ||
      lastState.state === "COMMAND_STATE_FAILED" ||
      lastState.state === "COMMAND_STATE_STOPPED"
    ) {
      break;
    }
  }
  const logs = await rpc("/hotbed.v1.WorkspaceService/GetLogLines", {
    id: started.id,
    tail: 5000,
  });
  const output = (logs.lines ?? []).join("\n");
  const exitCode =
    typeof lastState?.exitCode === "number"
      ? lastState.exitCode
      : lastState?.state === "COMMAND_STATE_SUCCEEDED"
        ? 0
        : 1;
  return { id: started.id, exitCode, output };
}

function stageAndPackServer() {
  const stageArgs = [NodePath.join(cloudDir, "scripts/stage-t3-server.mjs")];
  if (skipBuild) stageArgs.push("--skip-build");
  const stageRes = NodeChildProcess.spawnSync(process.execPath, stageArgs, {
    cwd: cloudDir,
    stdio: "inherit",
  });
  if (stageRes.status !== 0) process.exit(stageRes.status ?? 1);

  const tmpTar = NodePath.join(
    NodeOS.tmpdir(),
    `dockyard-t3-server-${NodeCrypto.randomUUID().slice(0, 8)}.tar.gz`,
  );
  const tarVer = NodeChildProcess.spawnSync("tar", ["--version"], { encoding: "utf8" });
  const isBsdTar = /bsdtar/i.test(`${tarVer.stdout ?? ""}${tarVer.stderr ?? ""}`);
  const tarArgs = [
    ...(isBsdTar ? ["--no-xattrs", "--no-mac-metadata"] : []),
    "-czf",
    tmpTar,
    "-C",
    NodePath.join(cloudDir, ".t3-server-stage"),
    "package.json",
    "dist",
  ];
  const tarRes = NodeChildProcess.spawnSync("tar", tarArgs, {
    env: { ...process.env, COPYFILE_DISABLE: "1" },
    stdio: "inherit",
  });
  if (tarRes.status !== 0) process.exit(tarRes.status ?? 1);
  return tmpTar;
}

function uploadRuntimeAssetsToR2(tarPath) {
  const bucket = process.env.DOCKYARD_R2_BUCKET || "dockyard7-backups";
  const uploads = [
    ["provision.sh", NodePath.join(cloudDir, "hotbed/provision.sh"), "text/plain; charset=utf-8"],
    [
      "git-credential-dockyard.sh",
      NodePath.join(cloudDir, "sandbox-bridge/git-credential-dockyard.sh"),
      "text/plain; charset=utf-8",
    ],
    [
      "gh-shim.mjs",
      NodePath.join(cloudDir, "sandbox-bridge/gh-shim.mjs"),
      "text/plain; charset=utf-8",
    ],
    // Publish the server last. Its ETag tells cold VMs when to install the new runtime.
    ["t3-server.tar.gz", tarPath, "application/gzip"],
  ];
  console.log(`[setup-hotbed] Uploading runtime assets to R2 bucket ${bucket}...`);
  for (const [name, filePath, contentType] of uploads) {
    const res = NodeChildProcess.spawnSync(
      "pnpm",
      [
        "exec",
        "cf",
        "r2",
        "objects",
        "put",
        `system/hotbed-runtime/${name}`,
        "--bucket-name",
        bucket,
        "--content-type",
        contentType,
        "--file",
        filePath,
      ],
      { cwd: cloudDir, stdio: "inherit" },
    );
    if (res.status !== 0) {
      throw new Error(`Failed uploading system/hotbed-runtime/${name} to R2`);
    }
  }
}

async function buildAndCaptureBase() {
  console.log(`[setup-hotbed] Target: ${hotbedUrl} project=${project} arch=${arch}`);

  const tmpTar = stageAndPackServer();
  const tarBytes = NodeFS.readFileSync(tmpTar);
  console.log(
    `[setup-hotbed] Packed staged t3-server (${(tarBytes.byteLength / (1024 * 1024)).toFixed(2)} MiB)`,
  );
  try {
    if (!skipR2) {
      uploadRuntimeAssetsToR2(tmpTar);
    }
  } finally {
    NodeFS.unlinkSync(tmpTar);
  }
  if (uploadR2Only) return;

  // 3. Ensure 0-repo project exists
  await rpc("/hotbed.v1.ClusterService/AddProject", { name: project, repos: [] });

  // 4. Start provisioning session + capture-eligible VM workspace
  const sessionId = `d7-prov-${NodeCrypto.randomUUID().slice(0, 8)}`;
  await rpc("/hotbed.v1.SessionService/StartSession", {
    id: sessionId,
    agent: "dockyard7-provision",
    project,
    omitMemories: true,
    omitSkills: true,
  });

  let wsId = null;
  try {
    console.log(`[setup-hotbed] Creating capture-eligible VM workspace (fresh=${fresh})...`);
    const created = await rpc(
      "/hotbed.v1.WorkspaceService/CreateWorkspace",
      {
        sessionId,
        runtime: "vm",
        captureBase: true,
        noCapture: false,
        ...(fresh ? { fresh: true } : {}),
        placement: { runtime: "vm", arch, vmCpus: 4, vmMemoryBytes: String(4 * 1024 ** 3) },
      },
      120_000,
    );
    wsId = created.id;
    const readyWs = await waitWorkspaceReady(wsId);
    console.log(
      `[setup-hotbed] Workspace ${wsId} ready on node=${readyWs.node ?? readyWs.nodeId} (base=${readyWs.baseId}, forkMs=${readyWs.forkMillis})`,
    );

    // 5. Upload staged server tarball + bridge scripts + provision.sh
    console.log("[setup-hotbed] Uploading staged t3-server tarball & bridge shims...");
    await putFileChunked(wsId, "/tmp/dockyard-t3-server.tar.gz", tarBytes, 0o644);
    await putFileChunked(
      wsId,
      "/tmp/git-credential-dockyard.sh",
      NodeFS.readFileSync(NodePath.join(cloudDir, "sandbox-bridge/git-credential-dockyard.sh")),
      0o755,
    );
    await putFileChunked(
      wsId,
      "/tmp/gh-shim.mjs",
      NodeFS.readFileSync(NodePath.join(cloudDir, "sandbox-bridge/gh-shim.mjs")),
      0o755,
    );
    await putFileChunked(
      wsId,
      "/tmp/dockyard-provision.sh",
      NodeFS.readFileSync(NodePath.join(cloudDir, "hotbed/provision.sh")),
      0o755,
    );

    // 6. Run provision.sh as root inside the VM
    console.log("[setup-hotbed] Running provision.sh inside VM...");
    const startMs = Date.now();
    const res = await execAndWait(wsId, ["sudo", "bash", "/tmp/dockyard-provision.sh"], {
      timeoutMs: 600_000,
      kind: "build",
      noCapture: false,
    });
    console.log(res.output);
    if (res.exitCode !== 0) {
      throw new Error(`provision.sh exited with code ${res.exitCode}`);
    }
    console.log(
      `[setup-hotbed] provision.sh succeeded in ${((Date.now() - startMs) / 1000).toFixed(1)}s`,
    );

    // 7. Wait for automatic CladeFS base capture to finish (ws.captureBase flips false + baseId updates)
    console.log(
      "[setup-hotbed] Waiting for Hotbed to capture & upload warm CladeFS project base...",
    );
    const captureStart = Date.now();
    const captureDeadline = captureStart + 180_000;
    let capturedWs = null;
    while (Date.now() < captureDeadline) {
      const latest = await rpc("/hotbed.v1.WorkspaceService/GetWorkspace", { id: wsId });
      if (!latest.captureBase) {
        capturedWs = latest;
        break;
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
    if (!capturedWs) {
      throw new Error("Timed out waiting for Hotbed to finish capturing the project base");
    }
    console.log(
      `[setup-hotbed] Captured warm project base=${capturedWs.baseId} in ${((Date.now() - captureStart) / 1000).toFixed(1)}s`,
    );
  } finally {
    if (wsId) {
      await rpc("/hotbed.v1.WorkspaceService/ReleaseWorkspace", { id: wsId }).catch(() => {});
    }
    await rpc("/hotbed.v1.SessionService/EndSession", { id: sessionId }).catch(() => {});
  }
}

async function verifyEndToEnd() {
  console.log(`\n[verify-hotbed] Running live end-to-end smoke test against ${hotbedUrl}...`);
  const sessionId = `d7-smoke-${NodeCrypto.randomUUID().slice(0, 8)}`;
  await rpc("/hotbed.v1.SessionService/StartSession", {
    id: sessionId,
    agent: "dockyard7-smoke",
    project,
    omitMemories: true,
    omitSkills: true,
  });

  let ws1Id = null;
  let ws2Id = null;
  let snapId = null;
  try {
    // 1. Fork warm workspace from project base
    const t0 = Date.now();
    const ws1Created = await rpc("/hotbed.v1.WorkspaceService/CreateWorkspace", {
      sessionId,
      runtime: "vm",
      noCapture: true,
      placement: { runtime: "vm", arch, vmCpus: 2, vmMemoryBytes: String(2 * 1024 ** 3) },
    });
    ws1Id = ws1Created.id;
    const ws1 = await waitWorkspaceReady(ws1Id);
    console.log(
      `[verify-hotbed] 1. Warm fork ready: ws=${ws1.id} node=${ws1.node ?? ws1.nodeId} base=${ws1.baseId} totalMs=${Date.now() - t0} (forkMs=${ws1.forkMillis})`,
    );

    // 2. Write a marker file via PutFile + verify DeleteFile
    const marker = `dockyard7-smoke-${NodeCrypto.randomUUID()}`;
    await putFileChunked(ws1Id, "/var/lib/dockyard/smoke-marker.txt", Buffer.from(marker), 0o644);
    await putFileChunked(ws1Id, "/tmp/delete-me.txt", Buffer.from("bye"), 0o644);
    await rpc("/hotbed.v1.WorkspaceService/DeleteFile", {
      workspaceId: ws1Id,
      path: "/tmp/delete-me.txt",
    });
    console.log("[verify-hotbed] 2. PutFile + DeleteFile OK");

    // 3. Start headless T3 server on port 3773 as kind="server"
    const serverCmd = await rpc("/hotbed.v1.WorkspaceService/RunCommand", {
      workspaceId: ws1Id,
      args: [
        "/bin/bash",
        "-lc",
        "mkdir -p /var/lib/dockyard/t3 /workspace/scratch && exec node /opt/t3-server/dist/bin.mjs serve --base-dir /var/lib/dockyard/t3 --host 0.0.0.0 --port 3773",
      ],
      kind: "server",
      port: 3773,
      tty: "TTY_MODE_OFF",
      noCapture: true,
    });

    // 4. Probe HTTP proxy with X-Hotbed-Authorization
    let envPayload = null;
    let lastProbeStatus = "none";
    const probeDeadline = Date.now() + 30_000;
    while (Date.now() < probeDeadline) {
      const res = await fetch(`${hotbedUrl}/proxy/${ws1Id}/3773/.well-known/t3/environment`, {
        headers: {
          "X-Hotbed-Authorization": `Bearer ${hotbedToken}`,
        },
      });
      const text = await res.text();
      if (res.ok) {
        try {
          envPayload = JSON.parse(text);
          break;
        } catch {
          throw new Error(
            `Proxy returned 200 but invalid JSON (content-type=${res.headers.get("content-type")}, content-encoding=${res.headers.get("content-encoding")}): ${text.slice(0, 200)}`,
          );
        }
      }
      lastProbeStatus = `${res.status} ${text.slice(0, 200)}`;
      await new Promise((r) => setTimeout(r, 400));
    }
    if (!envPayload) {
      const logs = await rpc("/hotbed.v1.WorkspaceService/GetLogLines", {
        id: serverCmd.id,
        tail: 200,
      }).catch(() => ({ lines: [] }));
      throw new Error(
        `Timed out waiting for headless T3 server via Hotbed HTTP proxy (last=${lastProbeStatus})\nServer logs:\n${(logs.lines ?? []).join("\n")}`,
      );
    }
    console.log(
      `[verify-hotbed] 3. Live T3 server HTTP proxy OK (cmd=${serverCmd.id}, environmentId=${envPayload.environmentId ?? "ok"})`,
    );

    // 5. Concurrent exec inside live VM while server is running
    const check = await execAndWait(
      ws1Id,
      [
        "/bin/bash",
        "-lc",
        "test ! -e /tmp/delete-me.txt && cat /var/lib/dockyard/smoke-marker.txt && echo '' && which claude codex opencode agy git-credential-dockyard gh t3",
      ],
      { timeoutMs: 30_000 },
    );
    if (check.exitCode !== 0 || !check.output.includes(marker)) {
      throw new Error(`Concurrent exec verification failed: ${check.output}`);
    }
    console.log("[verify-hotbed] 4. Concurrent exec alongside kind=server OK");

    // 6. SnapshotWorkspace (stopCommands + release)
    const snapT0 = Date.now();
    const snapRes = await rpc(
      "/hotbed.v1.WorkspaceService/SnapshotWorkspace",
      {
        workspaceId: ws1Id,
        name: "dockyard7-smoke",
        stopCommands: true,
        release: true,
      },
      120_000,
    );
    snapId = snapRes.snapshot?.id ?? snapRes.id;
    ws1Id = null; // released by snapshot
    console.log(
      `[verify-hotbed] 5. SnapshotWorkspace OK: snap=${snapId} (${Date.now() - snapT0}ms)`,
    );

    // 7. Wake new workspace from snapshot and verify marker persisted
    const wakeT0 = Date.now();
    const ws2Created = await rpc("/hotbed.v1.WorkspaceService/CreateWorkspace", {
      sessionId,
      runtime: "vm",
      noCapture: true,
      fromSnapshot: snapId,
      placement: { runtime: "vm", arch, vmCpus: 2, vmMemoryBytes: String(2 * 1024 ** 3) },
    });
    ws2Id = ws2Created.id;
    const ws2 = await waitWorkspaceReady(ws2Id);
    const wakeCheck = await execAndWait(ws2Id, ["cat", "/var/lib/dockyard/smoke-marker.txt"], {
      timeoutMs: 30_000,
    });
    if (wakeCheck.exitCode !== 0 || wakeCheck.output.trim() !== marker) {
      throw new Error(`Snapshot wake marker mismatch: got ${JSON.stringify(wakeCheck.output)}`);
    }
    console.log(
      `[verify-hotbed] 6. fromSnapshot wake OK: ws=${ws2.id} node=${ws2.node ?? ws2.nodeId} totalMs=${Date.now() - wakeT0} (forkMs=${ws2.forkMillis}), marker persisted!`,
    );
  } finally {
    if (ws1Id) {
      await rpc("/hotbed.v1.WorkspaceService/ReleaseWorkspace", { id: ws1Id }).catch(() => {});
    }
    if (ws2Id) {
      await rpc("/hotbed.v1.WorkspaceService/ReleaseWorkspace", { id: ws2Id }).catch(() => {});
    }
    if (snapId) {
      await rpc("/hotbed.v1.WorkspaceService/DeleteWorkspaceSnapshot", { id: snapId }).catch(
        () => {},
      );
    }
    await rpc("/hotbed.v1.SessionService/EndSession", { id: sessionId }).catch(() => {});
    console.log("[verify-hotbed] Cleaned up smoke workspaces, snapshot, and session.");
  }
}

async function main() {
  if (!verifyOnly) {
    await buildAndCaptureBase();
  }
  if (runVerify) {
    await verifyEndToEnd();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
