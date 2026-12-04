/**
 * Ambient declarations for Cloudflare Containers `durable_object` scheduling policy APIs
 * while keeping the monorepo on `@cloudflare/workers-types@4`.
 */

interface ContainerExecPtyOptions {
  cols?: number;
  rows?: number;
}

interface ContainerExecOptions {
  cwd?: string;
  env?: Record<string, string>;
  user?: string;
  signal?: AbortSignal;
  pty?: boolean | ContainerExecPtyOptions;
  stdin?: ReadableStream | "pipe";
  stdout?: "pipe" | "ignore";
  stderr?: "pipe" | "ignore" | "combined";
}

interface ExecOutput {
  readonly stdout: ArrayBuffer;
  readonly stderr: ArrayBuffer;
  readonly exitCode: number;
}

interface ExecProcess {
  readonly stdin: WritableStream<Uint8Array> | null;
  readonly stdout: ReadableStream<Uint8Array> | null;
  readonly stderr: ReadableStream<Uint8Array> | null;
  readonly pid: number;
  readonly isPty: boolean;
  readonly exitCode: Promise<number>;
  output(): Promise<ExecOutput>;
  kill(signal?: number): void;
  resize(cols: number, rows: number): void;
}

interface ContainerInfo {
  readonly image: string;
  readonly labels: Record<string, string>;
}

interface ContainerStartupOptions {
  image?: string;
  containerSnapshot?: ContainerSnapshot;
  enableInternet?: boolean;
  instance?:
    | "lite"
    | "basic"
    | "standard-1"
    | "standard-2"
    | "standard-3"
    | "standard-4"
    | { vcpu: number; memoryMib: number; diskMb: number };
  labels?: Record<string, string>;
}

interface Container {
  readonly images: Record<string, string>;
  exec(cmd: string[], options?: ContainerExecOptions): Promise<ExecProcess>;
  inspect(): Promise<ContainerInfo | null>;
}
