import { describe, expect, it } from "vite-plus/test";

import {
  cladefsCellPrefix,
  deriveCladefsHolderId,
  encodeCrockfordBase32Padded,
  encodeGitHubRefPath,
  generateRandomCladefsCellId,
} from "./cell-id.ts";
import { createPiCommand } from "./pi-command.ts";
import { streamExtractTarArchive, type ExtractedTarFile } from "./tar.ts";

const CROCKFORD_RE = /^[0-9a-hjkmnp-tv-z]{13}$/;

function makeTarHeader(name: string, size: number, typeFlag = "0", mode = 0o644): Uint8Array {
  const header = new Uint8Array(512);
  const enc = new TextEncoder();
  header.set(enc.encode(name).subarray(0, 100), 0);
  header.set(enc.encode(`${mode.toString(8).padStart(7, "0")}\0`), 100);
  header.set(enc.encode("0000000\0"), 108);
  header.set(enc.encode("0000000\0"), 116);
  header.set(enc.encode(`${size.toString(8).padStart(11, "0")}\0`), 124);
  header.set(enc.encode("00000000000\0"), 136);
  header.fill(0x20, 148, 156);
  header[156] = typeFlag.charCodeAt(0);
  header.set(enc.encode("ustar\0"), 257);
  header.set(enc.encode("00"), 263);
  let sum = 0;
  for (let i = 0; i < 512; i += 1) sum += header[i]!;
  header.set(enc.encode(`${sum.toString(8).padStart(6, "0")}\0 `), 148);
  return header;
}

function buildTar(
  entries: ReadonlyArray<{ name: string; content?: string; typeFlag?: string; mode?: number }>,
) {
  const enc = new TextEncoder();
  const blocks: Array<Uint8Array> = [];
  for (const entry of entries) {
    const body = entry.content ? enc.encode(entry.content) : new Uint8Array(0);
    blocks.push(makeTarHeader(entry.name, body.byteLength, entry.typeFlag ?? "0", entry.mode));
    if (body.byteLength > 0) {
      const padded = new Uint8Array(Math.ceil(body.byteLength / 512) * 512);
      padded.set(body);
      blocks.push(padded);
    }
  }
  blocks.push(new Uint8Array(1024));
  const total = blocks.reduce((acc, b) => acc + b.byteLength, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const b of blocks) {
    out.set(b, off);
    off += b.byteLength;
  }
  return out;
}

function bytesToChunkedStream(bytes: Uint8Array, chunkSize = 137): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < bytes.byteLength; i += chunkSize) {
        controller.enqueue(bytes.subarray(i, Math.min(i + chunkSize, bytes.byteLength)));
      }
      controller.close();
    },
  });
}

describe("CladeFS cell identity and GitHub ref helpers", () => {
  it("formats u64 values in padded Crockford base32 matching cladefs base32_id", () => {
    expect(encodeCrockfordBase32Padded(0n)).toBe("0000000000000");
    expect(encodeCrockfordBase32Padded(1n)).toBe("0000000000001");
    expect(encodeCrockfordBase32Padded(0xffff_ffff_ffff_ffffn)).toBe("fzzzzzzzzzzzz");
  });

  it("generates fresh unique TENANT/CELL ids, R2 prefixes, and decimal u64 holders", async () => {
    const a = generateRandomCladefsCellId();
    const b = generateRandomCladefsCellId();
    expect(a).not.toBe(b);
    const [tenant, cell] = a.split("/");
    expect(tenant).toBe("0000000000001");
    expect(cell).toMatch(CROCKFORD_RE);
    expect(cell).not.toBe("0000000000000");
    expect(cladefsCellPrefix(a)).toBe(`tenants/${tenant}/cells/${cell}/`);

    const holder = await deriveCladefsHolderId("do-id-alpha");
    expect(holder).toMatch(/^[1-9][0-9]*$/);
    expect(BigInt(holder)).toBeLessThanOrEqual(0xffff_ffff_ffff_ffffn);
  });

  it("encodes GitHub ref segments without mangling branch slashes", () => {
    expect(encodeGitHubRefPath("main")).toBe("main");
    expect(encodeGitHubRefPath("release/1.2")).toBe("release/1.2");
    expect(encodeGitHubRefPath("feat/a b")).toBe("feat/a%20b");
    expect(() => encodeGitHubRefPath("release/../main")).toThrow();
  });
});

describe("streamExtractTarArchive", () => {
  it("streams entries, preserves executable mode bits, skips .repos/.git/symlinks, and blocks traversal", async () => {
    const tar = buildTar([
      { name: "owner-repo-abc123/", typeFlag: "5", mode: 0o755 },
      { name: "owner-repo-abc123/README.md", content: "# Hello\n", mode: 0o644 },
      { name: "owner-repo-abc123/scripts/run.sh", content: "#!/bin/sh\necho ok\n", mode: 0o755 },
      { name: "owner-repo-abc123/.repos/vendored/big.ts", content: "skip me" },
      { name: "owner-repo-abc123/.git/HEAD", content: "ref: refs/heads/main" },
      { name: "owner-repo-abc123/../escape.txt", content: "bad" },
      { name: "owner-repo-abc123/link", typeFlag: "2" },
    ]);

    const dirs: Array<string> = [];
    const files: Array<ExtractedTarFile> = [];
    const res = await streamExtractTarArchive(
      bytesToChunkedStream(tar, 97),
      {
        maxFiles: 100,
        maxTotalBytes: 1024 * 1024,
        maxSingleFileBytes: 1024 * 1024,
        maxArchiveBytes: 1024 * 1024,
        stripLeadingComponents: 1,
      },
      {
        onDirectory: (d) => {
          dirs.push(d);
        },
        onFile: (f) => {
          files.push(f);
        },
      },
    );

    expect(res.truncated).toBe(false);
    expect(res.exceededArchiveLimit).toBe(false);
    expect(res.skippedFiles).toBe(1);
    expect(dirs).toEqual(["scripts"]);
    expect(files.map((f) => ({ path: f.path, executable: f.executable }))).toEqual([
      { path: "README.md", executable: false },
      { path: "scripts/run.sh", executable: true },
    ]);
    expect(new TextDecoder().decode(files[0]!.bytes)).toBe("# Hello\n");
  });

  it("ignores negative or fractional PAX size records without looping and enforces limits", async () => {
    const paxBadNeg = "13 size=-512\n";
    const paxBadFrac = "12 size=1.5\n";
    const tar = buildTar([
      { name: "PaxHeader/a", content: paxBadNeg, typeFlag: "x" },
      { name: "r/a.txt", content: "12345" },
      { name: "PaxHeader/b", content: paxBadFrac, typeFlag: "x" },
      { name: "r/b.txt", content: "67890" },
      { name: "r/c.txt", content: "abcde" },
    ]);

    const files: Array<ExtractedTarFile> = [];
    const res = await streamExtractTarArchive(
      bytesToChunkedStream(tar, 128),
      {
        maxFiles: 2,
        maxTotalBytes: 1024,
        maxSingleFileBytes: 1024,
        maxArchiveBytes: 1024 * 1024,
        stripLeadingComponents: 1,
      },
      {
        onDirectory: () => {},
        onFile: (f) => {
          files.push(f);
        },
      },
    );

    expect(res.truncated).toBe(true);
    expect(files.map((f) => f.path)).toEqual(["a.txt", "b.txt"]);
    expect(res.skippedFiles).toBe(1);
  });

  it("aborts streaming immediately when uncompressed archive bytes exceed maxArchiveBytes", async () => {
    const tar = buildTar([{ name: "r/big.txt", content: "x".repeat(4096) }]);
    const res = await streamExtractTarArchive(
      bytesToChunkedStream(tar, 256),
      {
        maxFiles: 10,
        maxTotalBytes: 1024 * 1024,
        maxSingleFileBytes: 1024 * 1024,
        maxArchiveBytes: 1024,
        stripLeadingComponents: 1,
      },
      {
        onDirectory: () => {},
        onFile: () => {},
      },
    );

    expect(res.exceededArchiveLimit).toBe(true);
    expect(res.fileCount).toBe(0);
  });
});

describe("Linux Pi processes", () => {
  it("cancels guest commands when the Pi process goes away and releases the machine for the next run", async () => {
    const started = Promise.withResolvers<AbortSignal>();
    const ended = Promise.withResolvers<{ type: "signal"; signal: number }>();
    const events: string[] = [];
    const command = createPiCommand(
      {
        async run(io) {
          if (io.pid === 43) return 0;
          const child = io.bash(1, "sleep 60", io.write);
          await io.closed();
          expect(await child).toBe(137);
          return 130;
        },
      },
      () => ({
        spawn: async (_file, _args, { signal }) => ({
          pid: 44,
          stdin: new WritableStream({ close: () => started.resolve(signal) }),
          stdout: new ReadableStream({ start: (stream) => stream.close() }),
          stderr: new ReadableStream({ start: (stream) => stream.close() }),
          ended: ended.promise,
          kill(name) {
            events.push(name);
            ended.resolve({ type: "signal", signal: 9 });
          },
          async close() {
            events.push("close");
          },
        }),
      }),
    );
    const context = (pid: number, signal: AbortSignal) => ({
      args: ["--mode", "rpc"],
      pid,
      cwd: "/home/agent/workspace",
      stdin: new ReadableStream<Uint8Array>(),
      stdout: new WritableStream<Uint8Array | string>(),
      stderr: new WritableStream<Uint8Array | string>(),
      signal,
    });
    const process = new AbortController();
    const first = command(context(42, process.signal));
    const childSignal = await started.promise;
    expect(childSignal.aborted).toBe(false);
    process.abort();
    expect(childSignal.aborted).toBe(true);
    expect(await command(context(43, new AbortController().signal))).toBe(0);
    expect(await first).toBe(130);
    expect(events).toEqual(["SIGKILL", "close"]);
  });
});
