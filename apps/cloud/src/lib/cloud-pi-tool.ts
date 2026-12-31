import { compile, type Schema } from "@earendil-works/pi-schema";
import type { PiToolResult, PiToolSpec } from "@t3tools/contracts/cloudPiProcess";

interface ToolContext {
  conversationId: string;
  callId: string;
}
interface CloudTool extends PiToolSpec {
  replay: "safe" | "unsafe";
  execute(args: unknown, context: ToolContext): Promise<PiToolResult>;
}

export interface Extension {
  name: string;
  tools: CloudTool[];
  sections: Array<() => string>;
}

export function defineTool<A>(
  tool: Omit<CloudTool, "parameters" | "execute"> & {
    parameters: Schema<A>;
    execute: (args: A, context: ToolContext) => Promise<PiToolResult>;
  },
): CloudTool {
  return {
    ...tool,
    async execute(args, context) {
      const validator = compile(tool.parameters);
      if (!validator.check(args)) throw new Error(`Invalid arguments for ${tool.name}`);
      return tool.execute(args, context);
    },
  };
}
