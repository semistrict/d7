export interface PiProcess {
  pid: number;
  cwd: string;
  prompt: string | null;
  closed(): Promise<void>;
  read(): Promise<Uint8Array | null>;
  write(chunk: Uint8Array, stderr: boolean): Promise<void>;
  bash(id: number, command: string): Promise<{ stdout: string; stderr: string; exitCode: number }>;
  kill(id: number): Promise<void>;
}

export interface PiService {
  run(io: PiProcess): Promise<number>;
}
