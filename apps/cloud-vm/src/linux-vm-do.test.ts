import { describe, expect, it } from "vite-plus/test";

import {
  deriveCladefsCellId,
  deriveCladefsHolderId,
  encodeCrockfordBase32Padded,
} from "./cell-id.ts";
import { extractTarArchive } from "./tar.ts";

const CROCKFORD_RE = /^[0-9a-hjkmnp-tv-z]{13}$/;

function makeTarHeader(name: string, size: number, typeFlag = "0"): Uint8Array {
  const header = new Uint8Array(512);
  const enc = new TextEncoder();
  header.set(enc.encode(name).subarray(0, 100), 0);
  header.set(enc.encode("0000644\0"), 100);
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

function buildTar(entries: ReadonlyArray<{ name: string; content?: string; typeFlag?: string }>) {
  const enc = new TextEncoder();
  const blocks: Array<Uint8Array> = [];
  for (const entry of entries) {
    const body = entry.content ? enc.encode(entry.content) : new Uint8Array(0);
    blocks.push(makeTarHeader(entry.name, body.byteLength, entry.typeFlag ?? "0"));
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

describe("CladeFS cell identity derivation", () => {
  it("formats u64 values in padded Crockford base32 matching cladefs base32_id", () => {
    expect(encodeCrockfordBase32Padded(0n)).toBe("0000000000000");
    expect(encodeCrockfordBase32Padded(1n)).toBe("0000000000001");
    expect(encodeCrockfordBase32Padded(0xffff_ffff_ffff_ffffn)).toBe("fzzzzzzzzzzzz");
  });

  it("derives deterministic, unique, valid TENANT/CELL identifiers and decimal u64 holders", async () => {
    const a = await deriveCladefsCellId("do-id-alpha");
    const aAgain = await deriveCladefsCellId("do-id-alpha");
    const b = await deriveCladefsCellId("do-id-beta");

    expect(a).toBe(aAgain);
    expect(a).not.toBe(b);
    const [tenant, cell] = a.split("/");
    expect(tenant).toBe("0000000000001");
    expect(cell).toMatch(CROCKFORD_RE);
    expect(cell).not.toBe("0000000000000");

    const holder = await deriveCladefsHolderId("do-id-alpha");
    expect(holder).toMatch(/^[1-9][0-9]*$/);
    expect(BigInt(holder)).toBeLessThanOrEqual(0xffff_ffff_ffff_ffffn);
  });
});

describe("extractTarArchive", () => {
  it("strips the GitHub root prefix, skips .repos/.git/symlinks, and blocks traversal", () => {
    const tar = buildTar([
      { name: "owner-repo-abc123/", typeFlag: "5" },
      { name: "owner-repo-abc123/README.md", content: "# Hello\n" },
      { name: "owner-repo-abc123/src/index.ts", content: "export const x = 1;\n" },
      { name: "owner-repo-abc123/.repos/vendored/big.ts", content: "skip me" },
      { name: "owner-repo-abc123/.git/HEAD", content: "ref: refs/heads/main" },
      { name: "owner-repo-abc123/../escape.txt", content: "bad" },
      { name: "owner-repo-abc123/link", typeFlag: "2" },
    ]);

    const res = extractTarArchive(tar, {
      maxFiles: 100,
      maxTotalBytes: 1024 * 1024,
      maxSingleFileBytes: 1024 * 1024,
      stripLeadingComponents: 1,
    });

    expect(res.truncated).toBe(false);
    expect(res.skippedFiles).toBe(1); // symlink skipped
    expect(res.directories).toEqual(["src"]);
    expect(res.files.map((f) => f.path)).toEqual(["README.md", "src/index.ts"]);
    expect(new TextDecoder().decode(res.files[0]!.bytes)).toBe("# Hello\n");
  });

  it("enforces file count and total byte limits without throwing", () => {
    const tar = buildTar([
      { name: "r/a.txt", content: "12345" },
      { name: "r/b.txt", content: "67890" },
      { name: "r/c.txt", content: "abcde" },
    ]);

    const res = extractTarArchive(tar, {
      maxFiles: 2,
      maxTotalBytes: 1024,
      maxSingleFileBytes: 1024,
      stripLeadingComponents: 1,
    });

    expect(res.truncated).toBe(true);
    expect(res.files.map((f) => f.path)).toEqual(["a.txt", "b.txt"]);
    expect(res.skippedFiles).toBe(1);
  });
});
