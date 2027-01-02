/**
 * The organization's object in the real Workers runtime. Node can stand in for its storage, as
 * `durableObject.ts` does, but not for agents' code in a dynamic Worker or the Workers RPC between.
 */
import * as NodeURL from "node:url";

import { Miniflare, Response, type Request } from "miniflare";
import { build } from "vite";

import type { Call } from "../transact/objects.ts";
import type { MachineDO, OrgDO } from "./orgWorker.ts";

const COMPATIBILITY = { compatibilityDate: "2026-11-25", compatibilityFlags: ["nodejs_compat"] };
const pathOf = (relative: string) => NodeURL.fileURLToPath(new URL(relative, import.meta.url));

async function bundle(): Promise<string> {
  const built = await build({
    configFile: false,
    logLevel: "error",
    root: pathOf("../.."),
    ssr: { noExternal: true, resolve: { conditions: ["workerd", "worker", "module"] } },
    plugins: [
      {
        // Sign-in pages in React, which the object's module reaches but never renders.
        name: "no-pages",
        enforce: "pre",
        load: (id: string) =>
          id.endsWith("/auth-pages.tsx")
            ? "export let renderLocalBrowserConnectPage, renderLocalBrowserErrorPage;"
            : null,
      },
    ],
    build: {
      ssr: pathOf("./orgWorker.ts"),
      write: false,
      minify: false,
      target: "esnext",
      rolldownOptions: {
        external: [/^cloudflare:/, /^node:/],
        output: { codeSplitting: false },
      },
    },
  });
  const [output] = [built].flat();
  if (!output || !("output" in output)) throw new Error("The test Worker was not built.");
  return output.output[0].code;
}

export type TestOrg = DurableObjectStub<OrgDO>;

/** Starts one runtime for any number of organizations. */
export async function startWorkersRuntime() {
  /** Who answers the actions of each run of `runCode`. */
  const answering = new Map<string, Call>();
  const answers = async (request: Request) => {
    const { run, input } = (await request.json()) as { run: string; input: unknown };
    try {
      const path = new URL(request.url).pathname.slice(1);
      return Response.json({ answer: await answering.get(run)!(path, input) });
    } catch (error) {
      return Response.json({ error: error instanceof Error ? error.message : String(error) });
    }
  };
  const object = (exportName: string) => ({
    type: "durable-object" as const,
    worker: "main",
    exportName,
  });
  const stored = { type: "durable-object" as const, storage: "sqlite" as const };
  const runtime = new Miniflare({
    logRequests: false,
    // Otherwise it asks Cloudflare where this machine is, and keeps the answer in the checkout.
    cf: false,
    workers: [
      {
        config: {
          name: "main",
          ...COMPATIBILITY,
          manifest: {
            mainModule: "worker.js",
            modulesRoot: pathOf("."),
            modules: { "worker.js": { type: "esm", contents: await bundle() } },
          },
          env: {
            ORG_DO: object("OrgDO"),
            MACHINE_DO: object("MachineDO"),
            LOADER: { type: "worker-loader" },
            ANSWERS: { type: "fetcher", handler: answers },
          },
          exports: { OrgDO: stored, MachineDO: stored },
        },
      },
    ],
  });
  await runtime.ready;
  const objects = async <A extends OrgDO | MachineDO>(binding: string, name: string) => {
    const namespace = await runtime.getDurableObjectNamespace(binding);
    return namespace.getByName(name) as unknown as DurableObjectStub<A>;
  };
  return {
    org: (name: string) => objects<OrgDO>("ORG_DO", name),
    machine: (name: string) => objects<MachineDO>("MACHINE_DO", name),
    /** Runs an agent's code with answers from here instead of an organization. */
    runCode: async (code: string, call: Call): Promise<{ result?: string; error?: string }> => {
      const run = crypto.randomUUID();
      answering.set(run, call);
      try {
        const response = await runtime.dispatchFetch(`http://worker/${run}`, {
          method: "POST",
          body: code,
        });
        return (await response.json()) as { result?: string; error?: string };
      } finally {
        answering.delete(run);
      }
    },
    stop: () => runtime.dispose(),
  };
}
