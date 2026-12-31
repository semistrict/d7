export interface PiProcess {
  pid: number;
  cwd: string;
  prompt: string | null;
  closed(): Promise<void>;
  read(): Promise<Uint8Array | null>;
  write(chunk: Uint8Array, stderr: boolean): Promise<void>;
  bash(id: number, command: string, write: PiProcess["write"]): Promise<number>;
  kill(id: number): Promise<void>;
}

export interface PiService {
  run(io: PiProcess, turn?: PiTurn): Promise<number>;
}

export interface PiToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface PiToolResult {
  output: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>;
  details?: unknown;
  isError?: boolean;
}

export interface PiTurn {
  runId: string;
  prompt: string;
  instructions: string;
  history: string;
  tools: PiToolSpec[];
  model: { provider: string; id: string; contextWindow: number; maxTokens: number };
  generate(context: string): Promise<string>;
  execute(id: string, name: string, args: unknown): Promise<PiToolResult>;
  cancelled(): Promise<void>;
}
