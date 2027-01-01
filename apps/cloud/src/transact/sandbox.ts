import { sha256Hex } from "../lib/crypto.ts";
import { refusal, type ActionCaller } from "./action.ts";

/** Real work takes milliseconds. The transaction holds up everyone in the organization until then. */
const DEADLINE_MS = 5_000;
const CPU_LIMIT_MS = 2_000;
const MAX_LOG_CHARS = 4_000;

/** What a script reaches: each `d7.<namespace>.<name>(input)` is one call. */
export type ScriptHost = (path: string, input: unknown) => Promise<unknown>;

export interface ScriptReply {
  /** JSON, or absent when the script returned nothing. */
  readonly result?: string | undefined;
  readonly logs?: string | undefined;
}

type HarnessReply =
  | ({ readonly ok: true } & ScriptReply)
  | { readonly ok: false; readonly error: string };

interface Harness {
  verify(): Promise<void>;
  run(call: ScriptHost, constants: Readonly<Record<string, unknown>>): Promise<HarnessReply>;
}

const HARNESS = `import { WorkerEntrypoint } from "cloudflare:workers";
import script from "./script.js";

const show = (value) => {
  if (typeof value === "string") return value;
  if (value instanceof Error) return value.message;
  try { return JSON.stringify(value) ?? String(value); } catch { return String(value); }
};

/** Rejections no code has handled, also of a helper that was called but never awaited. */
const unhandled = new Map();
addEventListener("unhandledrejection", (event) => {
  event.preventDefault();
  unhandled.set(event.promise, event.reason);
});
addEventListener("rejectionhandled", (event) => { unhandled.delete(event.promise); });

export default class extends WorkerEntrypoint {
  verify() {
    if (typeof script(console) !== "function") {
      throw new Error("code must be one function: async (d7) => { ... }");
    }
  }

  async run(call, constants) {
    const logs = [];
    const log = (...values) => { logs.push(values.map(show).join(" ")); };
    const calls = [];
    unhandled.clear();
    const method = (path) => (...inputs) => {
      const reply = (async () => {
        if (inputs.length > 1) throw new Error("d7." + path + " takes one object.");
        try {
          return await call(path, inputs[0]);
        } catch (error) {
          throw new Error("d7." + path + ": " + error.message);
        }
      })();
      calls.push(reply.catch(() => {}));
      // A promise of the script's own, as the line above has handled the other one's failure.
      return reply.then((value) => value);
    };
    const d7 = new Proxy(constants, {
      get: (own, namespace) => typeof namespace !== "string" || namespace in own ? own[namespace] :
        new Proxy({}, {
          get: (_, name) => typeof name === "string" ? method(namespace + "." + name) : undefined,
        }),
    });
    try {
      const value = await script({ log, info: log, warn: log, error: log, debug: log })(d7);
      // Work nobody waited for is part of the transaction too, and so is its failure.
      let awaited;
      do {
        awaited = calls.length;
        await Promise.all(calls);
        await new Promise((resume) => { setTimeout(resume); });
      } while (calls.length > awaited);
      for (const reason of unhandled.values()) throw reason;
      if (value === undefined && calls.length === 0) {
        throw new Error("The code called nothing and returned nothing. Write one function: async (d7) => { ... }");
      }
      return { ok: true, result: JSON.stringify(value), logs: logs.join("\\n") || undefined };
    } catch (error) {
      const line = /script\\.js:(\\d+)/.exec(error?.stack ?? "")?.[1];
      return { ok: false, error: show(error) + (line ? " (line " + line + ")" : "") };
    }
  }
}`;

/** Comments and an opening parenthesis may come before the function. */
const FUNCTION_START =
  /^(?:\/\/[^\n]*\n|\/\*[\s\S]*?\*\/|\s|\((?=\s*(?:async\b|function\b|\()))*(?:async\s+)?(?:function\b|\([^)]*\)\s*=>|[\w$]+\s*=>)/;

/** Models at times fence the function, export it, or write only its body. */
export function scriptModule(code: string): string {
  const bare = code
    .trim()
    .replace(/^```\w*[ \t]*\n([\s\S]*?)\n?```$/, "$1")
    .trim()
    .replace(/^export\s+default\s+/, "")
    .replace(/[;\s]+$/, "");
  const isFunction = FUNCTION_START.test(bare);
  return `export default (console) => ${isFunction ? `(${bare}\n)` : `async (d7) => {${bare}\n}`};`;
}

/** Loads the script and reports what is wrong with its syntax before anything waits on it. */
export async function loadScript(
  loader: WorkerLoader,
  code: string,
  { userId, login, threadId, environmentId }: ActionCaller,
  constants: Readonly<Record<string, unknown>> = {},
): Promise<(call: ScriptHost) => Promise<ScriptReply>> {
  const script = scriptModule(code);
  // Workers are billed by id and code each day, so a person's repeated script keeps its worker.
  const id = `${userId}:${await sha256Hex(HARNESS + script)}`;
  // The loader calls back for the code, which only gets in during a transaction if asked inside it.
  const entrypoint = () =>
    loader
      .get(id, () => ({
        compatibilityDate: "2026-11-25",
        compatibilityFlags: ["disallow_importable_env"],
        mainModule: "harness.js",
        modules: { "harness.js": HARNESS, "script.js": script },
        env: {},
        globalOutbound: null,
        limits: { cpuMs: CPU_LIMIT_MS },
      }))
      .getEntrypoint() as unknown as Harness;
  try {
    await entrypoint().verify();
  } catch (error) {
    throw refusal(400, error instanceof Error ? error.message : String(error));
  }
  return async (call) => {
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      const reply = await Promise.race([
        entrypoint().run(call, { ...constants, me: { userId, login, threadId, environmentId } }),
        new Promise<never>((_, reject) => {
          deadline = setTimeout(
            () => reject(refusal(408, `The code ran longer than ${DEADLINE_MS / 1_000} s.`)),
            DEADLINE_MS,
          );
        }),
      ]);
      if (!reply.ok) throw refusal(400, reply.error);
      return {
        result: reply.result,
        logs:
          reply.logs && reply.logs.length > MAX_LOG_CHARS
            ? `${reply.logs.slice(0, MAX_LOG_CHARS)}…`
            : reply.logs,
      };
    } finally {
      clearTimeout(deadline);
    }
  };
}
