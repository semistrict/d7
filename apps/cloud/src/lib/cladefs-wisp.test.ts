import { describe, expect, it } from "vite-plus/test";
import {
  CLADEFS_DEFAULT_DISK_SIZE,
  CLADEFS_DEFAULT_EXTENT_SIZE,
  applyCladefsExtentDelta,
  cladefsExtentR2Key,
  cladefsThreadCellId,
  isValidCladefsCellId,
  isValidCladefsHash,
} from "./cladefs.ts";
import { runHybridBash, type DurablePiToolHost } from "./durable-pi-tools.ts";
import {
  WISP_CLOSE,
  WISP_CLOSE_NORMAL,
  WISP_CONNECT,
  WISP_CONTINUE,
  WISP_DATA,
  WISP_SOCK_TCP,
  decodeWispPacket,
  encodeWispClose,
  encodeWispContinue,
  encodeWispData,
  isBlockedWispTarget,
} from "./wisp-v1.ts";

describe("cladefs manifest helpers", () => {
  const hashA = "a".repeat(64);
  const hashB = "b".repeat(64);

  it("scopes R2 extent keys strictly by orgId", () => {
    expect(cladefsExtentR2Key("org_1", hashA)).toBe(`cladefs/org_1/extents/${hashA}.gz`);
    expect(cladefsExtentR2Key("org_1", hashA)).not.toBe(cladefsExtentR2Key("org_2", hashA));
    expect(cladefsThreadCellId("thr_123")).toBe("thread:thr_123");
    expect(isValidCladefsCellId("thread:thr_123")).toBe(true);
    expect(isValidCladefsCellId("../escape")).toBe(false);
    expect(isValidCladefsHash(hashA)).toBe(true);
    expect(isValidCladefsHash("not-a-hash")).toBe(false);
  });

  it("applies extent puts and deletes and rejects out-of-range or invalid hashes", () => {
    const first = applyCladefsExtentDelta({
      baseExtents: {},
      diskSize: CLADEFS_DEFAULT_DISK_SIZE,
      extentSize: CLADEFS_DEFAULT_EXTENT_SIZE,
      puts: { "0": hashA, "12": hashB },
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.extents).toEqual({ "0": hashA, "12": hashB });

    const second = applyCladefsExtentDelta({
      baseExtents: first.extents,
      diskSize: CLADEFS_DEFAULT_DISK_SIZE,
      extentSize: CLADEFS_DEFAULT_EXTENT_SIZE,
      deletes: [0],
      puts: { "12": hashA },
    });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.extents).toEqual({ "12": hashA });

    const badHash = applyCladefsExtentDelta({
      baseExtents: {},
      diskSize: CLADEFS_DEFAULT_DISK_SIZE,
      extentSize: CLADEFS_DEFAULT_EXTENT_SIZE,
      puts: { "1": "xyz" },
    });
    expect(badHash.ok).toBe(false);

    const outOfRange = applyCladefsExtentDelta({
      baseExtents: {},
      diskSize: 65536 * 4,
      extentSize: 65536,
      puts: { "4": hashA },
    });
    expect(outOfRange.ok).toBe(false);
  });
});

describe("Wisp v1 framing and SSRF target filtering", () => {
  it("round-trips CONNECT, DATA, CONTINUE, and CLOSE packets", () => {
    const hostBytes = new TextEncoder().encode("github.com");
    const connectRaw = new Uint8Array(8 + hostBytes.byteLength);
    const dv = new DataView(connectRaw.buffer);
    dv.setUint8(0, WISP_CONNECT);
    dv.setUint32(1, 7, true);
    dv.setUint8(5, WISP_SOCK_TCP);
    dv.setUint16(6, 443, true);
    connectRaw.set(hostBytes, 8);

    expect(decodeWispPacket(connectRaw)).toEqual({
      type: WISP_CONNECT,
      streamId: 7,
      sockType: WISP_SOCK_TCP,
      port: 443,
      hostname: "github.com",
    });

    const cont = decodeWispPacket(encodeWispContinue(0, 128));
    expect(cont).toEqual({ type: WISP_CONTINUE, streamId: 0, bufferRemaining: 128 });

    const data = decodeWispPacket(encodeWispData(7, new Uint8Array([1, 2, 3])));
    expect(data?.type).toBe(WISP_DATA);
    if (data?.type === WISP_DATA) {
      expect(data.streamId).toBe(7);
      expect(Array.from(data.data)).toEqual([1, 2, 3]);
    }

    const close = decodeWispPacket(encodeWispClose(7, WISP_CLOSE_NORMAL));
    expect(close).toEqual({ type: WISP_CLOSE, streamId: 7, reason: WISP_CLOSE_NORMAL });
  });

  it("blocks private, loopback, link-local, and internal targets while allowing public hosts", () => {
    expect(isBlockedWispTarget("localhost", 80)).not.toBeNull();
    expect(isBlockedWispTarget("127.0.0.1", 8080)).not.toBeNull();
    expect(isBlockedWispTarget("10.0.0.5", 443)).not.toBeNull();
    expect(isBlockedWispTarget("172.16.1.1", 443)).not.toBeNull();
    expect(isBlockedWispTarget("192.168.1.10", 443)).not.toBeNull();
    expect(isBlockedWispTarget("169.254.169.254", 80)).not.toBeNull();
    expect(isBlockedWispTarget("::1", 443)).not.toBeNull();
    expect(isBlockedWispTarget("metadata.google.internal", 80)).not.toBeNull();
    expect(isBlockedWispTarget("github.com", 0)).not.toBeNull();

    expect(isBlockedWispTarget("github.com", 443)).toBeNull();
    expect(isBlockedWispTarget("registry.npmjs.org", 443)).toBeNull();
    expect(isBlockedWispTarget("1.1.1.1", 443)).toBeNull();
  });
});

describe("DurablePi browser-unkernel bash delegation", () => {
  it("routes bash commands to the attached browser unkernel sandbox when available", async () => {
    const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
    let mutated = 0;
    const host: DurablePiToolHost = {
      getWorkspace: () => {
        throw new Error("should not touch DO workspace when browser unkernel is attached");
      },
      getWorkspaceRoot: () => "/workspace/repo",
      getRepoInfo: () => ({ repoFullName: "semistrict/demo", defaultBranch: "main" }),
      hasContainerBackend: () => false,
      hasBrowserSandbox: () => true,
      callBrowserSandbox: async <T>(tool: string, args: Record<string, unknown>) => {
        calls.push({ tool, args });
        return { stdout: "Linux unkernel 7.3\n", stderr: "", exitCode: 0 } as T;
      },
      execInContainer: async () => {
        throw new Error("should not escalate to container");
      },
      onWorkspaceMutated: () => {
        mutated += 1;
      },
    };

    const res = await runHybridBash(host, { command: "uname -a" });
    expect(res.backend).toBe("browser-unkernel");
    expect(res.stdout).toBe("Linux unkernel 7.3\n");
    expect(res.exitCode).toBe(0);
    expect(mutated).toBe(1);
    expect(calls).toEqual([
      {
        tool: "bash",
        args: { command: "uname -a", cwd: "/workspace/repo" },
      },
    ]);
  });
});
