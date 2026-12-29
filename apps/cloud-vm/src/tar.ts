export interface ExtractedTarFile {
  readonly path: string;
  readonly bytes: Uint8Array;
  readonly executable: boolean;
}

export interface StreamTarLimits {
  readonly maxFiles: number;
  readonly maxTotalBytes: number;
  readonly maxSingleFileBytes: number;
  readonly maxArchiveBytes: number;
  readonly stripLeadingComponents?: number;
}

export interface StreamTarResult {
  readonly fileCount: number;
  readonly totalBytes: number;
  readonly skippedFiles: number;
  readonly truncated: boolean;
  readonly exceededArchiveLimit: boolean;
}

export interface StreamTarCallbacks {
  readonly onDirectory: (relativePath: string) => Promise<void> | void;
  readonly onFile: (file: ExtractedTarFile) => Promise<void> | void;
}

const TAR_BLOCK_SIZE = 512;
const SKIPPED_TOP_DIRS = new Set([".git", ".repos", "node_modules"]);
const PAX_SIZE_RE = /^\d+$/;
const MAX_METADATA_ENTRY_BYTES = 64 * 1024;
const textDecoder = new TextDecoder();

function isAllZeroBlock(buf: Uint8Array): boolean {
  for (let i = 0; i < TAR_BLOCK_SIZE; i += 1) {
    if (buf[i] !== 0) return false;
  }
  return true;
}

function readTarString(buf: Uint8Array, offset: number, length: number): string {
  let end = offset;
  const max = Math.min(buf.length, offset + length);
  while (end < max && buf[end] !== 0) end += 1;
  return textDecoder.decode(buf.subarray(offset, end));
}

function readTarOctal(buf: Uint8Array, offset: number, length: number): number {
  const raw = readTarString(buf, offset, length).trim();
  if (!raw || !/^[0-7]+$/.test(raw)) return 0;
  const parsed = Number.parseInt(raw, 8);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
}

function parsePaxRecords(data: Uint8Array): Record<string, string> {
  const text = textDecoder.decode(data);
  const out: Record<string, string> = {};
  let pos = 0;
  while (pos < text.length) {
    const space = text.indexOf(" ", pos);
    if (space <= pos) break;
    const len = Number.parseInt(text.slice(pos, space), 10);
    if (!Number.isSafeInteger(len) || len <= 0 || pos + len > text.length) break;
    const record = text.slice(space + 1, pos + len - 1);
    const eq = record.indexOf("=");
    if (eq > 0) {
      out[record.slice(0, eq)] = record.slice(eq + 1);
    }
    pos += len;
  }
  return out;
}

function parseSafePaxSize(raw: string | undefined): number | null {
  if (raw === undefined || !PAX_SIZE_RE.test(raw)) return null;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 0) return null;
  return parsed;
}

function normalizeTarEntryPath(rawPath: string, stripLeadingComponents: number): string | null {
  const cleaned = rawPath.replaceAll("\\", "/").replace(/^\/+/, "");
  if (!cleaned) return null;
  const rawParts = cleaned.split("/").filter((seg) => seg.length > 0 && seg !== ".");
  if (rawParts.some((seg) => seg === "..")) return null;
  const parts = stripLeadingComponents > 0 ? rawParts.slice(stripLeadingComponents) : rawParts;
  if (parts.length === 0) return null;
  if (
    parts.some(
      (seg) =>
        seg === "." ||
        seg === ".." ||
        seg.includes("\0") ||
        seg.includes("\n") ||
        seg.includes("\r"),
    )
  ) {
    return null;
  }
  if (SKIPPED_TOP_DIRS.has(parts[0]!)) return null;
  return parts.join("/");
}

class StreamByteReader {
  readonly #reader: ReadableStreamDefaultReader<Uint8Array>;
  readonly #maxBytes: number;
  #current: Uint8Array = new Uint8Array(0);
  #offset = 0;
  #totalRead = 0;
  #eof = false;
  #exceeded = false;

  constructor(stream: ReadableStream<Uint8Array>, maxBytes: number) {
    this.#reader = stream.getReader();
    this.#maxBytes = maxBytes;
  }

  get exceeded(): boolean {
    return this.#exceeded;
  }

  async close(): Promise<void> {
    try {
      await this.#reader.cancel();
    } catch {
      // Ignore already-closed stream.
    } finally {
      this.#reader.releaseLock();
    }
  }

  async #refill(): Promise<boolean> {
    if (this.#offset < this.#current.byteLength) return true;
    while (true) {
      if (this.#eof || this.#exceeded) return false;
      const { done, value } = await this.#reader.read();
      if (done) {
        this.#eof = true;
        return false;
      }
      if (!value || value.byteLength === 0) continue;
      this.#totalRead += value.byteLength;
      if (this.#totalRead > this.#maxBytes) {
        this.#exceeded = true;
        await this.#reader.cancel().catch(() => {});
        return false;
      }
      this.#current = value;
      this.#offset = 0;
      return true;
    }
  }

  async readExact(count: number): Promise<Uint8Array | null> {
    if (count === 0) return new Uint8Array(0);
    const out = new Uint8Array(count);
    let filled = 0;
    while (filled < count) {
      if (!(await this.#refill())) return null;
      const avail = this.#current.byteLength - this.#offset;
      const take = Math.min(avail, count - filled);
      out.set(this.#current.subarray(this.#offset, this.#offset + take), filled);
      this.#offset += take;
      filled += take;
    }
    return out;
  }

  async skipExact(count: number): Promise<boolean> {
    let remaining = count;
    while (remaining > 0) {
      if (!(await this.#refill())) return false;
      const avail = this.#current.byteLength - this.#offset;
      const take = Math.min(avail, remaining);
      this.#offset += take;
      remaining -= take;
    }
    return true;
  }
}

/**
 * Incrementally parses an uncompressed POSIX USTAR / PAX tar stream with bounded memory
 * (only buffers one file at a time up to `maxSingleFileBytes`), strict path traversal guards,
 * executable mode preservation, and non-negative PAX size validation.
 */
export async function streamExtractTarArchive(
  stream: ReadableStream<Uint8Array>,
  limits: StreamTarLimits,
  callbacks: StreamTarCallbacks,
): Promise<StreamTarResult> {
  const strip = limits.stripLeadingComponents ?? 1;
  const reader = new StreamByteReader(stream, limits.maxArchiveBytes);
  const emittedDirs = new Set<string>();
  let fileCount = 0;
  let totalBytes = 0;
  let skippedFiles = 0;
  let truncated = false;
  let pendingPax: Record<string, string> | null = null;
  let pendingGnuLongName: string | null = null;

  try {
    while (true) {
      const header = await reader.readExact(TAR_BLOCK_SIZE);
      if (!header) {
        if (reader.exceeded) {
          return {
            fileCount,
            totalBytes,
            skippedFiles,
            truncated: true,
            exceededArchiveLimit: true,
          };
        }
        break;
      }
      if (isAllZeroBlock(header)) {
        break;
      }

      const nameField = readTarString(header, 0, 100);
      const modeField = readTarOctal(header, 100, 8);
      const prefixField = readTarString(header, 345, 155);
      const typeFlag = String.fromCharCode(header[156]!);
      const headerSize = readTarOctal(header, 124, 12);

      const paxSize = parseSafePaxSize(pendingPax?.size);
      const size = paxSize ?? headerSize;
      const paddingBytes = (TAR_BLOCK_SIZE - (size % TAR_BLOCK_SIZE)) % TAR_BLOCK_SIZE;

      if (typeFlag === "x" || typeFlag === "g" || typeFlag === "L") {
        if (size > MAX_METADATA_ENTRY_BYTES) {
          if (!(await reader.skipExact(size + paddingBytes))) {
            truncated = true;
            break;
          }
          continue;
        }
        const metaBytes = await reader.readExact(size);
        if (!metaBytes || !(await reader.skipExact(paddingBytes))) {
          truncated = true;
          break;
        }
        if (typeFlag === "x") {
          pendingPax = parsePaxRecords(metaBytes);
        } else if (typeFlag === "L") {
          pendingGnuLongName = readTarString(metaBytes, 0, metaBytes.byteLength);
        }
        continue;
      }

      const rawName =
        pendingPax?.path ??
        pendingGnuLongName ??
        (prefixField ? `${prefixField}/${nameField}` : nameField);
      pendingPax = null;
      pendingGnuLongName = null;

      const relPath = normalizeTarEntryPath(rawName, strip);
      if (!relPath) {
        if (!(await reader.skipExact(size + paddingBytes))) {
          truncated = true;
          break;
        }
        continue;
      }

      if (typeFlag === "5") {
        if (!emittedDirs.has(relPath)) {
          emittedDirs.add(relPath);
          await callbacks.onDirectory(relPath);
        }
        if (!(await reader.skipExact(size + paddingBytes))) {
          truncated = true;
          break;
        }
        continue;
      }

      // Only extract regular files (`0` or NUL).
      if (typeFlag !== "0" && typeFlag !== "\0") {
        skippedFiles += 1;
        if (!(await reader.skipExact(size + paddingBytes))) {
          truncated = true;
          break;
        }
        continue;
      }

      if (size > limits.maxSingleFileBytes) {
        skippedFiles += 1;
        if (!(await reader.skipExact(size + paddingBytes))) {
          truncated = true;
          break;
        }
        continue;
      }

      if (fileCount >= limits.maxFiles || totalBytes + size > limits.maxTotalBytes) {
        truncated = true;
        skippedFiles += 1;
        if (!(await reader.skipExact(size + paddingBytes))) {
          break;
        }
        continue;
      }

      const slash = relPath.lastIndexOf("/");
      if (slash > 0) {
        const parentDir = relPath.slice(0, slash);
        if (!emittedDirs.has(parentDir)) {
          emittedDirs.add(parentDir);
          await callbacks.onDirectory(parentDir);
        }
      }

      const fileBytes = await reader.readExact(size);
      if (!fileBytes || !(await reader.skipExact(paddingBytes))) {
        truncated = true;
        break;
      }

      fileCount += 1;
      totalBytes += size;
      await callbacks.onFile({
        path: relPath,
        bytes: fileBytes,
        executable: (modeField & 0o111) !== 0,
      });
    }
  } finally {
    await reader.close();
  }

  return {
    fileCount,
    totalBytes,
    skippedFiles,
    truncated,
    exceededArchiveLimit: reader.exceeded,
  };
}
