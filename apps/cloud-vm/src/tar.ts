export interface ExtractedTarFile {
  readonly path: string;
  readonly bytes: Uint8Array;
}

export interface ExtractTarLimits {
  readonly maxFiles: number;
  readonly maxTotalBytes: number;
  readonly maxSingleFileBytes: number;
  readonly stripLeadingComponents?: number;
}

export interface ExtractTarResult {
  readonly files: ReadonlyArray<ExtractedTarFile>;
  readonly directories: ReadonlyArray<string>;
  readonly totalBytes: number;
  readonly skippedFiles: number;
  readonly truncated: boolean;
}

const TAR_BLOCK_SIZE = 512;
const SKIPPED_TOP_DIRS = new Set([".git", ".repos", "node_modules"]);
const textDecoder = new TextDecoder();

function isAllZeroBlock(buf: Uint8Array, offset: number): boolean {
  for (let i = 0; i < TAR_BLOCK_SIZE; i += 1) {
    if (buf[offset + i] !== 0) return false;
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
  if (!raw) return 0;
  const parsed = Number.parseInt(raw, 8);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

function parsePaxRecords(data: Uint8Array): Record<string, string> {
  const text = textDecoder.decode(data);
  const out: Record<string, string> = {};
  let pos = 0;
  while (pos < text.length) {
    const space = text.indexOf(" ", pos);
    if (space <= pos) break;
    const len = Number.parseInt(text.slice(pos, space), 10);
    if (!Number.isFinite(len) || len <= 0) break;
    const record = text.slice(space + 1, pos + len - 1);
    const eq = record.indexOf("=");
    if (eq > 0) {
      out[record.slice(0, eq)] = record.slice(eq + 1);
    }
    pos += len;
  }
  return out;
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

/**
 * Parses an uncompressed POSIX USTAR / PAX tar archive with strict traversal and size guards.
 * Skips `.git/`, `.repos/`, `node_modules/`, symlinks, and device nodes.
 */
export function extractTarArchive(
  tarBytes: Uint8Array,
  limits: ExtractTarLimits,
): ExtractTarResult {
  const strip = limits.stripLeadingComponents ?? 1;
  const files: Array<ExtractedTarFile> = [];
  const dirSet = new Set<string>();
  let totalBytes = 0;
  let skippedFiles = 0;
  let truncated = false;
  let pendingPax: Record<string, string> | null = null;
  let pendingGnuLongName: string | null = null;

  let offset = 0;
  while (offset + TAR_BLOCK_SIZE <= tarBytes.length) {
    if (isAllZeroBlock(tarBytes, offset)) {
      break;
    }

    const nameField = readTarString(tarBytes, offset, 100);
    const prefixField = readTarString(tarBytes, offset + 345, 155);
    const typeFlag = String.fromCharCode(tarBytes[offset + 156]!);
    const headerSize = readTarOctal(tarBytes, offset + 124, 12);

    const paxSizeRaw = pendingPax?.size;
    const size =
      paxSizeRaw !== undefined && Number.isFinite(Number(paxSizeRaw))
        ? Number(paxSizeRaw)
        : headerSize;

    const dataStart = offset + TAR_BLOCK_SIZE;
    const dataEnd = dataStart + size;
    const paddedSize = Math.ceil(size / TAR_BLOCK_SIZE) * TAR_BLOCK_SIZE;
    const nextOffset = dataStart + paddedSize;
    if (dataEnd > tarBytes.length) {
      truncated = true;
      break;
    }

    if (typeFlag === "x") {
      pendingPax = parsePaxRecords(tarBytes.subarray(dataStart, dataEnd));
      offset = nextOffset;
      continue;
    }
    if (typeFlag === "g") {
      // Global PAX header (e.g. GitHub's `pax_global_header` commit sha) — ignore.
      offset = nextOffset;
      continue;
    }
    if (typeFlag === "L") {
      pendingGnuLongName = readTarString(tarBytes, dataStart, size);
      offset = nextOffset;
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
      offset = nextOffset;
      continue;
    }

    if (typeFlag === "5") {
      dirSet.add(relPath);
      offset = nextOffset;
      continue;
    }

    // Only extract regular files (`0` or NUL).
    if (typeFlag !== "0" && typeFlag !== "\0") {
      skippedFiles += 1;
      offset = nextOffset;
      continue;
    }

    if (size > limits.maxSingleFileBytes) {
      skippedFiles += 1;
      offset = nextOffset;
      continue;
    }
    if (files.length >= limits.maxFiles || totalBytes + size > limits.maxTotalBytes) {
      truncated = true;
      skippedFiles += 1;
      offset = nextOffset;
      continue;
    }

    const slash = relPath.lastIndexOf("/");
    if (slash > 0) {
      dirSet.add(relPath.slice(0, slash));
    }
    files.push({
      path: relPath,
      bytes: tarBytes.slice(dataStart, dataEnd),
    });
    totalBytes += size;
    offset = nextOffset;
  }

  return {
    files,
    directories: [...dirSet].sort(),
    totalBytes,
    skippedFiles,
    truncated,
  };
}
