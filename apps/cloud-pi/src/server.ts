/* oxlint-disable effecttsgo/node-builtin-import -- Pi's published Node entrypoint requires Node-compatible streams, modules and a per-request config directory. */
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeStream from "node:stream";
import { WorkerEntrypoint } from "cloudflare:workers";
import { start } from "virtual:pi-rpc";
import type { PiProcess, PiTurn } from "@t3tools/contracts/cloudPiProcess";

import { runTurn } from "./turn.ts";
import { printOutput } from "./print-output.ts";

const loadBuiltin = NodeModule.createRequire(import.meta.url);
const model = "@cf/deepseek-ai/deepseek-v4.1-flash-1214";
const endpoint = "https://workers-ai.invalid/v1";
const agentDir = "/tmp/agent";

// Only the CLI's configuration lives on workerd's request-local filesystem.
// Give Pi just the bash tool so all workspace I/O goes through the guest.
function configurePi(turn?: PiTurn) {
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
        [turn ? "d7" : "cloudflare"]: {
          baseUrl: endpoint,
          api: "openai-completions",
          apiKey: "binding",
          models: turn
            ? [
                {
                  id: turn.model.id,
                  name: turn.model.id,
                  contextWindow: turn.model.contextWindow,
                  maxTokens: turn.model.maxTokens,
                },
              ]
            : [{ id: model, name: "DeepSeek V4.1 Flash" }],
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
    void io
      .bash(pid, args[1]!, async (chunk, isError) => {
        const pipe = isError ? child.stderr : child.stdout;
        if (!pipe.write(chunk)) await new Promise<void>((resolve) => pipe.once("drain", resolve));
      })
      .then(
        (code) => {
          child.stdout.end();
          child.stderr.end();
          child.emit("exit", code);
          child.emit("close", code);
        },
        (error: unknown) => {
          child.stdout.end();
          child.stderr.end();
          child.emit("error", error);
          child.emit("close", null);
        },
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

export default class PiWorker extends WorkerEntrypoint<{ AI: Ai }> {
  // Cloudflare requires a registered event handler even for an RPC-only Worker.
  override fetch(): Response {
    return new Response(null, { status: 404 });
  }

  async run(io: PiProcess, turn?: PiTurn) {
    configurePi(turn);
    const lifetime = new AbortController();
    const exit = Promise.withResolvers<number>();
    const stdin = new NodeStream.PassThrough();
    const print = io.prompt !== null ? printOutput(io, () => stdin.end()) : null;
    let outputFailure: Error | undefined;
    const output = (stderr: boolean) =>
      new NodeStream.Writable({
        write(chunk: Buffer, _encoding, done) {
          const sent =
            !stderr && print ? print.write(chunk) : io.write(new Uint8Array(chunk), stderr);
          void sent.then(
            () => done(),
            (error: Error) => {
              outputFailure = error;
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
      const pi = start(load, proc, globals, globals, request, console);
      if (turn) {
        const managed = runTurn(pi, io, turn, lifetime.signal).catch(async (error: unknown) => {
          await io.write(
            new TextEncoder().encode(error instanceof Error ? error.message : String(error)),
            true,
          );
          return 1;
        });
        return await Promise.race([managed, io.closed().then(() => 130)]);
      }
      void pi.main(["--mode", "rpc", ...proc.argv.slice(2)]).catch(exit.reject);
      void feedInput(io, stdin).catch(exit.reject);
      const flushed = exit.promise.then(async (status) => {
        await Promise.all(
          [stdout, stderr].map(
            (stream) =>
              new Promise<void>((resolve, reject) =>
                stream.end((error?: Error | null) => (error ? reject(error) : resolve())),
              ),
          ),
        );
        if (outputFailure) throw outputFailure;
        await print?.write();
        return status || print?.status || 0;
      });
      return await Promise.race([flushed, io.closed().then(() => 130)]);
    } finally {
      lifetime.abort();
      stdin.destroy();
    }
  }
}
