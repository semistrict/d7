const STORAGE_PREFIX = "t3code:mobile-web:fs:";
const MAX_PERSISTED_BYTES = 256 * 1024;

const memoryFiles = new Map<string, string | Uint8Array>();
const memoryDirs = new Set<string>(["memory://cache", "memory://document", "memory://bundle"]);

function normalizeUri(parts: Array<string | { readonly uri: string }>): string {
  const joined = parts
    .map((part) => (typeof part === "string" ? part : part.uri))
    .filter((part) => part.length > 0)
    .join("/");
  return joined.replace(/([^:]\/)\/+/g, "$1").replace(/\/+$/, "");
}

function parentUri(uri: string): string {
  const idx = uri.lastIndexOf("/");
  if (idx <= "memory://".length) return uri;
  return uri.slice(0, idx);
}

function baseName(uri: string): string {
  const idx = uri.lastIndexOf("/");
  return idx === -1 ? uri : uri.slice(idx + 1);
}

function readStoredText(uri: string): string | null {
  if (!uri.startsWith("memory://document/") || typeof window === "undefined") return null;
  try {
    return window.localStorage.getItem(`${STORAGE_PREFIX}${uri}`);
  } catch {
    return null;
  }
}

function writeStoredText(uri: string, value: string): void {
  if (!uri.startsWith("memory://document/") || typeof window === "undefined") return;
  if (value.length > MAX_PERSISTED_BYTES) return;
  try {
    window.localStorage.setItem(`${STORAGE_PREFIX}${uri}`, value);
  } catch {
    // Ignore storage quota errors on web.
  }
}

function deleteStoredText(uri: string): void {
  if (!uri.startsWith("memory://document/") || typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(`${STORAGE_PREFIX}${uri}`);
  } catch {
    // Ignore storage errors on web.
  }
}

function getFileData(uri: string): string | Uint8Array | undefined {
  const mem = memoryFiles.get(uri);
  if (mem !== undefined) return mem;
  const stored = readStoredText(uri);
  if (stored !== null) {
    memoryFiles.set(uri, stored);
    return stored;
  }
  return undefined;
}

export class Directory {
  readonly uri: string;

  constructor(...parts: Array<string | { readonly uri: string }>) {
    this.uri = normalizeUri(parts);
  }

  get name(): string {
    return baseName(this.uri);
  }

  get parentDirectory(): Directory {
    return new Directory(parentUri(this.uri));
  }

  get exists(): boolean {
    return memoryDirs.has(this.uri);
  }

  create(_options?: { readonly intermediates?: boolean; readonly idempotent?: boolean }): void {
    memoryDirs.add(this.uri);
  }

  delete(): void {
    memoryDirs.delete(this.uri);
    const prefix = `${this.uri}/`;
    for (const key of memoryFiles.keys()) {
      if (key.startsWith(prefix)) {
        memoryFiles.delete(key);
        deleteStoredText(key);
      }
    }
    for (const dir of memoryDirs) {
      if (dir.startsWith(prefix)) memoryDirs.delete(dir);
    }
  }

  list(): Array<File | Directory> {
    const prefix = `${this.uri}/`;
    const out: Array<File | Directory> = [];
    const seen = new Set<string>();
    for (const key of memoryFiles.keys()) {
      if (!key.startsWith(prefix)) continue;
      const rest = key.slice(prefix.length);
      if (!rest.includes("/")) {
        seen.add(key);
        out.push(new File(key));
      }
    }
    for (const dir of memoryDirs) {
      if (!dir.startsWith(prefix)) continue;
      const rest = dir.slice(prefix.length);
      if (!rest.includes("/") && !seen.has(dir)) {
        out.push(new Directory(dir));
      }
    }
    return out;
  }
}

export class File {
  readonly uri: string;
  type = "";

  constructor(...parts: Array<string | { readonly uri: string }>) {
    this.uri = normalizeUri(parts);
  }

  get name(): string {
    return baseName(this.uri);
  }

  get parentDirectory(): Directory {
    return new Directory(parentUri(this.uri));
  }

  get exists(): boolean {
    return getFileData(this.uri) !== undefined;
  }

  get size(): number {
    const data = getFileData(this.uri);
    if (data === undefined) return 0;
    return typeof data === "string" ? new TextEncoder().encode(data).byteLength : data.byteLength;
  }

  create(_options?: { readonly intermediates?: boolean; readonly overwrite?: boolean }): void {
    memoryDirs.add(parentUri(this.uri));
    if (!this.exists) {
      memoryFiles.set(this.uri, "");
    }
  }

  textSync(): string {
    const data = getFileData(this.uri);
    if (data === undefined) return "";
    return typeof data === "string" ? data : new TextDecoder().decode(data);
  }

  async text(): Promise<string> {
    return this.textSync();
  }

  async bytes(): Promise<Uint8Array> {
    const data = getFileData(this.uri);
    if (data === undefined) return new Uint8Array();
    return typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data);
  }

  async base64(): Promise<string> {
    const bytes = await this.bytes();
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary);
  }

  write(content: string | Uint8Array): void {
    memoryDirs.add(parentUri(this.uri));
    if (typeof content === "string") {
      memoryFiles.set(this.uri, content);
      writeStoredText(this.uri, content);
    } else {
      memoryFiles.set(this.uri, new Uint8Array(content));
    }
  }

  writeSync(content: string | Uint8Array): void {
    this.write(content);
  }

  moveSync(destination: File | Directory, _options?: { readonly overwrite?: boolean }): void {
    const destUri =
      destination instanceof Directory ? `${destination.uri}/${this.name}` : destination.uri;
    const data = getFileData(this.uri);
    if (data !== undefined) {
      memoryDirs.add(parentUri(destUri));
      memoryFiles.set(destUri, data);
      if (typeof data === "string") writeStoredText(destUri, data);
    }
    this.delete();
  }

  move(destination: File | Directory): void {
    this.moveSync(destination);
  }

  copy(destination: File | Directory): void {
    const destUri =
      destination instanceof Directory ? `${destination.uri}/${this.name}` : destination.uri;
    const data = getFileData(this.uri);
    if (data !== undefined) {
      memoryDirs.add(parentUri(destUri));
      memoryFiles.set(destUri, data);
      if (typeof data === "string") writeStoredText(destUri, data);
    }
  }

  delete(): void {
    memoryFiles.delete(this.uri);
    deleteStoredText(this.uri);
  }

  static async downloadFileAsync(url: string, destination: File): Promise<File> {
    const response = await fetch(url, { credentials: "include" });
    const bytes = new Uint8Array(await response.arrayBuffer());
    const target = destination ?? new File(Paths.cache, baseName(url));
    target.write(bytes);
    return target;
  }
}

export const Paths = {
  cache: new Directory("memory://cache"),
  document: new Directory("memory://document"),
  bundle: new Directory("memory://bundle"),
};

export const cacheDirectory = "memory://cache/";
export const documentDirectory = "memory://document/";
export const EncodingType = {
  UTF8: "utf8",
  Base64: "base64",
} as const;

export async function writeAsStringAsync(
  fileUri: string,
  contents: string,
  _options?: { readonly encoding?: string },
): Promise<void> {
  new File(fileUri).write(contents);
}
