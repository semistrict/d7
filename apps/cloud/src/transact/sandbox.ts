import { sha256Hex } from "../lib/crypto.ts";
import { refusal, type ActionCaller } from "./action.ts";
import { remoteApi, type Call } from "./objects.ts";

/** Real work takes milliseconds. The transaction holds up everyone in the organization until then. */
const DEADLINE_MS = 5_000;
const CPU_LIMIT_MS = 2_000;
const MAX_LOG_CHARS = 4_000;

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
  /** `settled` ends when the calls made so far have, and says how many those are. */
  run(d7: object, settled: () => Promise<number>): Promise<HarnessReply>;
}

const HARNESS = `import { WorkerEntrypoint } from "cloudflare:workers";
import script from "./script.js";

/** Methods stay out: they are stubs, which JSON would call for a \`toJSON\`. */
const json = (value) => JSON.stringify(value, (_, part) => {
  if (typeof part?.then === "function") {
    throw new Error("A call has to be awaited before its result is used.");
  }
  if (part === null || typeof part !== "object" || Array.isArray(part)) return part;
  return Object.fromEntries(
    Object.entries(part).filter(([, field]) => typeof field !== "function" || field.then),
  );
});

const show = (value) => {
  if (typeof value === "string") return value;
  if (value instanceof Error) return value.message;
  try { return json(value) ?? String(value); } catch { return String(value); }
};

/**
 * Rejections no code has handled, also of a helper that was called but never awaited. Each call of
 * a chain rejects by itself, and code can handle only the last.
 */
const unhandled = new Map();
addEventListener("unhandledrejection", (event) => {
  event.preventDefault();
  unhandled.set(event.promise, event.reason);
});
addEventListener("rejectionhandled", (event) => { unhandled.delete(event.promise); });

const failed = (error, advice = "") => {
  const line = /script\\.js:(\\d+)/.exec(error?.stack ?? "")?.[1];
  const message = show(error).replace(/\\.$/, "") + (line ? " (line " + line + ")" : "");
  return { ok: false, error: message + "." + advice };
};

export default class extends WorkerEntrypoint {
  verify() {
    if (typeof script(console) !== "function") {
      throw new Error("code must be one function: async (d7) => { ... }");
    }
  }

  async run(d7, settled) {
    const logs = [];
    const log = (...values) => { logs.push(values.map(show).join(" ")); };
    unhandled.clear();
    try {
      const value = await script({ log, info: log, warn: log, error: log, debug: log })(d7);
      // Work nobody waited for is part of the transaction too, and so is its failure.
      let before, calls;
      do {
        before = calls;
        calls = await settled();
        await new Promise((resume) => { setTimeout(resume); });
      } while (calls !== before);
      if (unhandled.size > 0) {
        const [error] = unhandled.values();
        return failed(error, " The code did not handle this. To go on after a refusal, await the call by itself, not in a chain.");
      }
      if (value === undefined && calls === 0) {
        throw new Error("The code called nothing and returned nothing. Write one function: async (d7) => { ... }");
      }
      return { ok: true, result: json(value), logs: logs.join("\\n") || undefined };
    } catch (error) {
      return failed(error);
    }
  }
}`;

/** Comments and an opening parenthesis may come before the function. */
const FUNCTION_START =
  /^(?:\/\/[^\n]*\n|\/\*[\s\S]*?\*\/|\s|\((?=\s*(?:async\b|function\b|\()))*(?:async\s+)?(?:function\b|\([^)]*\)\s*=>|[\w$]+\s*=>)/;

/** The code without the fence and the `export default` that models at times put around it. */
export const bareCode = (code: string): string =>
  code
    .trim()
    .replace(/^```\w*[ \t]*\n([\s\S]*?)\n?```$/, "$1")
    .trim()
    .replace(/^export\s+default\s+/, "")
    .replace(/[;\s]+$/, "");

/** Models also write only the function's body. */
export function scriptModule(code: string): string {
  const bare = bareCode(code);
  const isFunction = FUNCTION_START.test(bare);
  return `export default (console) => ${isFunction ? `(${bare}\n)` : `async (d7) => {${bare}\n}`};`;
}

/** What a script works on. Workers RPC gives it stubs of the functions in here. */
function scriptHost(
  call: Call,
  { userId, login, threadId, environmentId }: ActionCaller,
  declarationParts: Readonly<Record<string, string>>,
) {
  // One after the other, so that when the last call has ended, all have.
  let previous: Promise<unknown> = Promise.resolve();
  let calls = 0;
  let ended = false;
  const inTurn: Call = (path, input) => {
    calls += 1;
    const next = previous.then(() => {
      if (ended) throw refusal(400, "the code has already ended.");
      return call(path, input);
    });
    previous = next.catch(() => undefined);
    return next;
  };
  return {
    d7: {
      api: declarationParts,
      me: { userId, login, threadId, environmentId },
      ...remoteApi(inTurn),
    },
    settled: () => previous.then(() => calls),
    /** A call still running would otherwise write after the rollback. */
    end: async () => {
      ended = true;
      await previous;
    },
  };
}

/** Loads the script and reports what is wrong with its syntax before anything waits on it. */
export async function loadScript(
  loader: WorkerLoader,
  code: string,
  caller: ActionCaller,
): Promise<(call: Call) => Promise<ScriptReply>> {
  const script = scriptModule(code);
  // Workers are billed by id and code each day, so a person's repeated script keeps its worker.
  const id = `${caller.userId}:${await sha256Hex(HARNESS + script)}`;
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
  const { declarationParts } = await import("./declaration.ts");
  return async (call) => {
    const { d7, settled, end } = scriptHost(call, caller, declarationParts);
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      const reply = await Promise.race([
        entrypoint().run(d7, settled),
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
      await end();
    }
  };
}
