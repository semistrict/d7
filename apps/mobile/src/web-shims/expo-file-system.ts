export const Paths = {
  cache: { uri: "memory://cache" },
  document: { uri: "memory://document" },
  bundle: { uri: "memory://bundle" },
};

export class Directory {
  uri: string;
  constructor(...parts: Array<string | { uri: string }>) {
    this.uri = parts.map((p) => (typeof p === "string" ? p : p.uri)).join("/");
  }
  get exists(): boolean {
    return false;
  }
  create(): void {}
  delete(): void {}
  list(): Array<File | Directory> {
    return [];
  }
}

export class File {
  uri: string;
  size = 0;
  type = "";
  constructor(...parts: Array<string | { uri: string }>) {
    this.uri = parts.map((p) => (typeof p === "string" ? p : p.uri)).join("/");
  }
  get exists(): boolean {
    return false;
  }
  async text(): Promise<string> {
    return "";
  }
  async base64(): Promise<string> {
    return "";
  }
  async bytes(): Promise<Uint8Array> {
    return new Uint8Array();
  }
  write(_content: string | Uint8Array): void {}
  delete(): void {}
  static async downloadFileAsync(url: string, destination: File): Promise<File> {
    return new File(destination?.uri ?? url);
  }
}
