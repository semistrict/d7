declare module "virtual:d7-cloud-vm-guest" {
  export interface SqlStorageCursor<T = Record<string, unknown>> {
    toArray(): Array<T>;
    one(): T;
  }

  export interface SqlStorageLike {
    exec<T = Record<string, unknown>>(
      query: string,
      ...bindings: Array<unknown>
    ): SqlStorageCursor<T>;
  }

  export interface CladefsR2Bucket {
    get(
      key: string,
      options?: {
        readonly range?: {
          readonly offset?: number;
          readonly length?: number;
          readonly suffix?: number;
        };
      },
    ): Promise<{
      readonly key: string;
      readonly etag?: string;
      readonly version?: string;
      readonly size: number;
      readonly uploaded: Date;
      readonly body?: unknown;
      arrayBuffer(): Promise<ArrayBuffer>;
    } | null>;
    head(key: string): Promise<{
      readonly key: string;
      readonly etag?: string;
      readonly version?: string;
      readonly size: number;
      readonly uploaded: Date;
    } | null>;
    list(options?: {
      readonly prefix?: string;
      readonly delimiter?: string;
      readonly cursor?: string;
      readonly limit?: number;
    }): Promise<{
      readonly objects: ReadonlyArray<{
        readonly key: string;
        readonly etag?: string;
        readonly version?: string;
        readonly size: number;
        readonly uploaded: Date;
      }>;
      readonly delimitedPrefixes: ReadonlyArray<string>;
      readonly truncated: boolean;
      readonly cursor?: string;
    }>;
    put(
      key: string,
      value: Uint8Array | ArrayBuffer,
      options?: { readonly onlyIf?: Headers | { readonly etagMatches?: string } },
    ): Promise<unknown>;
    delete(keys: string | Array<string>): Promise<void>;
  }

  export interface PartCacheBridge {
    getTail(key: string): Promise<Uint8Array | null>;
    putTail(key: string, bytes: Uint8Array): Promise<void>;
    getPart(key: string, partIndex: number): Promise<Uint8Array | null>;
    putPart(key: string, partIndex: number, bytes: Uint8Array): Promise<void>;
    hasPart(key: string, partIndex: number): Promise<boolean>;
  }

  export interface OpenCladefsDiskOptions {
    readonly wasm: unknown;
    readonly wasmModule?: WebAssembly.Module;
    readonly bucket: CladefsR2Bucket;
    readonly masterKeysText?: string;
    readonly partCache?: PartCacheBridge | null;
    readonly cellId: string;
    readonly sizeBytes: number;
    readonly holder: string;
    readonly token: string;
    readonly l1CacheBytes?: number;
    readonly checkpointEverySegments?: number;
  }

  export interface CladefsCellStoreInstance {
    readonly id: string;
    close(): Promise<void>;
    makeVersion(): Promise<{ readonly id: string }>;
    forkVersion(versionId: string, childCellId: string): Promise<unknown>;
  }

  export const CladefsCellStore: {
    openLazy(opts: OpenCladefsDiskOptions): CladefsCellStoreInstance;
  };

  export function createDoSqlitePartCache(
    sql: SqlStorageLike,
    opts?: { readonly maxParts?: number },
  ): PartCacheBridge;

  export interface DoSqliteBlockDeviceInstance {
    flushBacking(): Promise<void>;
    /** Runs `take` while the backing store holds the disk as it was at one moment. */
    cut<T>(take: () => Promise<T>): Promise<T>;
  }

  export const DoSqliteBlockDevice: new (opts: {
    readonly sql: SqlStorageLike;
    readonly diskId: string;
    readonly size: number;
    readonly backing?: CladefsCellStoreInstance;
    readonly base?: unknown;
    readonly deferBackingFlush?: boolean;
    readonly maxCacheBytes?: number;
  }) => DoSqliteBlockDeviceInstance;

  export const SqliteSwapDevice: new (opts: {
    readonly sql: SqlStorageLike;
    readonly size: number;
  }) => unknown;

  export const SparseBase: {
    fromKwsparse(decoded: unknown): unknown;
  };

  export const BaseDisk: new (base: unknown) => unknown;

  export function gunzipIfNeeded(bytes: Uint8Array): Promise<Uint8Array>;
  export function decodeKwsparse(bytes: Uint8Array): unknown;

  export interface HostCommandContext {
    readonly args: readonly string[];
    readonly pid: number;
    readonly cwd: string;
    readonly stdin: ReadableStream<Uint8Array>;
    readonly stdout: WritableStream<Uint8Array | string>;
    readonly stderr: WritableStream<Uint8Array | string>;
    readonly signal: AbortSignal;
  }

  export interface WorkerVmExecOptions {
    readonly signal?: AbortSignal;
    readonly cwd?: string;
    readonly env?: Record<string, string>;
    readonly timeout?: number;
    readonly input?: Uint8Array | string;
  }

  export interface WorkerVmExecResult {
    readonly stdout: string;
    readonly stderr: string;
    readonly exitCode: number | null;
    readonly signal: number | null;
  }

  export interface GuestProgram {
    readonly pid: number;
    readonly stdin: WritableStream<Uint8Array | string>;
    readonly stdout: ReadableStream<Uint8Array>;
    readonly stderr: ReadableStream<Uint8Array>;
    kill(signal: string): void;
    close(): Promise<void>;
    readonly ended: Promise<
      | { type: "exit"; code: number }
      | { type: "signal"; signal: number }
      | { type: "closed" | "lost" }
    >;
  }

  export interface WorkerLinuxVmInstance {
    readonly booted: boolean;
    boot(): Promise<void>;
    exec(
      cmd: string,
      args?: ReadonlyArray<string>,
      opts?: WorkerVmExecOptions,
    ): Promise<WorkerVmExecResult>;
    spawn(
      cmd: string,
      args: string[],
      opts: Omit<WorkerVmExecOptions, "input" | "signal"> & { readonly signal: AbortSignal },
    ): Promise<GuestProgram>;
    sync(timeoutMs?: number): Promise<void>;
    stop(reason?: string): Promise<void>;
  }

  export const WorkerLinuxVm: new (opts: {
    readonly kernel: WebAssembly.Module;
    readonly staticPrograms: Record<
      string,
      { readonly module: WebAssembly.Module; readonly memSize: number }
    >;
    readonly disks?: Array<unknown>;
    readonly swap?: unknown;
    readonly memoryMiB?: number;
    readonly memoryFallbackMiB?: Array<number>;
    readonly cmdline?: string;
    readonly commands?: Record<string, (ctx: HostCommandContext) => Promise<number>>;
    readonly net?:
      | boolean
      | {
          readonly connect: typeof import("cloudflare:sockets").connect;
        };
    readonly hotbed?: { readonly baseUrl?: string; readonly token?: string } | false;
    readonly git?:
      | { readonly authorize?: (url: URL) => Promise<Record<string, string> | undefined> }
      | false;
    readonly log?: (msg: string) => void;
  }) => WorkerLinuxVmInstance;

  export const KERNEL_MODULE: WebAssembly.Module;
  export const STATIC_PROGRAMS: Record<
    string,
    { readonly module: WebAssembly.Module; readonly memSize: number }
  >;
  export const DATA_KWSPARSE_GZ_B64: string;
  export const TOOLS_KWSPARSE_GZ_B64: string;
  export const cladefsWasm: unknown;
  export const cladefsWasmMod: WebAssembly.Module;
}
