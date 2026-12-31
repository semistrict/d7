/* oxlint-disable effecttsgo/node-builtin-import -- Pi's published Node entrypoint requires Node-compatible streams, modules and a per-request config directory. */
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeStream from "node:stream";
import { WorkerEntrypoint } from "cloudflare:workers";
import { start } from "virtual:pi-rpc";
import type { PiProcess } from "./process.ts";

const loadBuiltin = NodeModule.createRequire(import.meta.url);
const model = "@cf/deepseek-ai/deepseek-v4.1-flash-1214";
const endpoint = "https://workers-ai.invalid/v1";
const agentDir = "/tmp/agent";

// Only the CLI's configuration lives on workerd's request-local filesystem.
// Give Pi just the bash tool so all workspace I/O goes through the guest.
function configurePi() {
  NodeFS.mkdirSync("/tmp/pi", { recursive: true });
  NodeFS.writeFileSync(
    "/tmp/pi/package.json",
    JSON.stringify({
      name: "@earendil-works/pi-coding-agent",
      version: "1.10.0",
      piConfig: { configDir: ".pi" },
    }),
  );
  NodeFS.mkdirSync(agentDir, { recursive: true });
  NodeFS.writeFileSync(
    agentDir + "/models.json",
    JSON.stringify({
      providers: {
        cloudflare: {
          baseUrl: endpoint,
          api: "openai-completions",
          apiKey: "binding",
          models: [{ id: model, name: "DeepSeek V4.1 Flash" }],
        },
      },
    }),
  );
}

function modelFetch(ai: Ai, lifetime: AbortSignal): typeof fetch {
  return async (input, init) => {
    const request = new Request(input, init);
    if (request.url !== endpoint + "/chat/completions" || request.method !== "POST")
      throw new Error("Only Workers AI chat completions are available");
    const { model: requested, ...body } = await request.json<Record<string, unknown>>();
    if (requested !== model) throw new Error("Unsupported Pi model");
    const response: unknown = await ai.run(model, body, {
      returnRawResponse: true,
      signal: AbortSignal.any([lifetime, request.signal]),
    });
    if (!(response instanceof Response)) throw new Error("Missing Workers AI response");
    return response;
  };
}

function guestChildren(io: PiProcess) {
  let sequence = 0;
  function spawn(file: string, args: string[]) {
    if (file !== "/bin/bash" || args.length !== 2 || args[0] !== "-c")
      throw new Error("Pi can only spawn guest bash");
    const pid = ++sequence;
    const child = Object.assign(new NodeEvents.EventEmitter(), {
      pid,
      stdout: new NodeStream.PassThrough(),
      stderr: new NodeStream.PassThrough(),
    });
    void io.bash(pid, args[1]!).then(
      (result) => {
        child.stdout.end(result.stdout);
        child.stderr.end(result.stderr);
        child.emit("exit", result.exitCode);
        child.emit("close", result.exitCode);
      },
      (error: unknown) => child.emit("error", error),
    );
    return child;
  }
  return {
    spawn,
    kill(id: number) {
      void io.kill(Math.abs(id)).catch(() => {});
      return true;
    },
  };
}

async function feedInput(io: PiProcess, stdin: NodeStream.PassThrough) {
  if (io.prompt !== null) {
    stdin.write(JSON.stringify({ type: "prompt", message: io.prompt }) + "\n");
    return;
  }
  for (;;) {
    const chunk = await io.read();
    if (!chunk) break;
    if (!stdin.write(chunk)) await new Promise<void>((resolve) => stdin.once("drain", resolve));
  }
  stdin.end();
}

interface PiEvent {
  type: string;
  success?: boolean;
  error?: string;
  message?: { role?: string; content?: { type: string; text?: string }[]; errorMessage?: string };
}

function printOutput(io: PiProcess, stdin: NodeStream.PassThrough) {
  let status = 0;
  const encoder = new TextEncoder();
  return {
    get status() {
      return status;
    },
    async write(line: string) {
      if (!line.trim()) return;
      const event: PiEvent = JSON.parse(line);
      if (event.type === "message_end" && event.message?.role === "assistant") {
        const text = event.message.content
          ?.filter((part) => part.type === "text")
          .map((part) => part.text)
          .join("");
        if (text) await io.write(encoder.encode(text + "\n"), false);
        if (event.message.errorMessage) {
          status = 1;
          await io.write(encoder.encode(event.message.errorMessage + "\n"), true);
        }
      }
      if (event.type === "response" && event.success === false) {
        status = 1;
        await io.write(encoder.encode((event.error ?? "Pi prompt failed") + "\n"), true);
        stdin.end();
      }
      if (event.type === "agent_settled") stdin.end();
    },
  };
}

export default class PiWorker extends WorkerEntrypoint<{ AI: Ai }> {
  async run(io: PiProcess) {
    configurePi();
    const lifetime = new AbortController();
    const exit = Promise.withResolvers<number>();
    const stdin = new NodeStream.PassThrough();
    const print = io.prompt !== null ? printOutput(io, stdin) : null;
    const output = (stderr: boolean) =>
      new NodeStream.Writable({
        write(chunk: Buffer, _encoding, done) {
          const sent =
            !stderr && print
              ? print.write(chunk.toString())
              : io.write(new Uint8Array(chunk), stderr);
          void sent.then(
            () => done(),
            (error: Error) => {
              exit.reject(error);
              done();
            },
          );
        },
      });
    const stdout = output(false);
    const stderr = output(true);
    const children = guestChildren(io);
    const proc = Object.assign(new NodeEvents.EventEmitter(), {
      pid: io.pid,
      argv: [
        "node",
        "pi",
        "--offline",
        "--no-approve",
        "--no-session",
        "--no-extensions",
        "--no-skills",
        "--no-themes",
        "--no-context-files",
        "--no-prompt-templates",
        "--no-mcp",
        "--provider",
        "cloudflare",
        "--model",
        model,
        "--tools",
        "bash",
      ],
      execArgv: [],
      env: { HOME: "/tmp", PI_PACKAGE_DIR: "/tmp/pi", PI_CODING_AGENT_DIR: agentDir, PATH: "/bin" },
      platform: "linux",
      versions: process.versions,
      version: process.version,
      features: {},
      cwd: () => io.cwd,
      stdin,
      stdout,
      stderr,
      execPath: "/bin/node",
      nextTick: process.nextTick,
      hrtime: process.hrtime,
      getBuiltinModule: process.getBuiltinModule,
      kill: children.kill,
      exit: (code = 0) => exit.resolve(code),
    });
    function load(specifier: string): unknown {
      const name = specifier.replace(/^node:/, "");
      switch (name) {
        case "module":
          return { createRequire: () => load };
        case "process":
          return proc;
        case "child_process":
          return { spawn: children.spawn };
        case "fs":
          return {
            ...NodeFS,
            accessSync: (path: string, mode?: number) => {
              if (path !== "/bin/bash") NodeFS.accessSync(path, mode);
            },
          };
        case "fs/promises":
          return {
            ...NodeFS.promises,
            access: async (path: string, mode?: number) => {
              if (path !== io.cwd) await NodeFS.promises.access(path, mode);
            },
          };
        default:
          return loadBuiltin("node:" + name);
      }
    }
    const request = modelFetch(this.env.AI, lifetime.signal);
    // Pi installs undici globals at startup. Keep them local to this invocation.
    const globals = new Proxy<Record<PropertyKey, unknown>>(
      { process: proc },
      {
        get: (target, key) =>
          key === "fetch" ? request : key in target ? target[key] : Reflect.get(globalThis, key),
      },
    );
    try {
      start(load, proc, globals, globals, request, console);
      void feedInput(io, stdin).catch(exit.reject);
      const status = await Promise.race([exit.promise, io.closed().then(() => 130)]);
      return status || print?.status || 0;
    } finally {
      lifetime.abort();
      stdin.destroy();
    }
  }
}
