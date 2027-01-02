/**
 * The Worker that `workersRuntime.ts` runs: the organization's object, with what a test has to
 * reach from outside, and agents' code on answers from Node.
 */
import { DurableObject } from "cloudflare:workers";

import { OrgDO as Org } from "../durable-objects/org-do.ts";
import { loadScript } from "../transact/sandbox.ts";
import { actionCaller } from "./actionCaller.ts";

export class OrgDO extends Org {
  /** When the object next wakes by itself. */
  wakesAt(): Promise<number | null> {
    return this.ctx.storage.getAlarm();
  }

  /** Wakes it as if it were that time. */
  async wakeAt(time: number): Promise<void> {
    const { now } = Date;
    Date.now = () => time;
    try {
      await this.alarm();
    } finally {
      Date.now = now;
    }
  }
}

/** A linked machine, which hears of watches unless it is offline. */
export class MachineDO extends DurableObject {
  private online = true;

  setOnline(online: boolean): void {
    this.online = online;
  }

  async workstreamWatchesChanged() {
    if (!this.online) throw new Error("offline");
    return { ok: true, seq: 1, holds: [] };
  }
}

interface Env {
  readonly LOADER: WorkerLoader;
  readonly ANSWERS: Fetcher;
}

export default {
  /** Runs the code in the body. Node answers each action it calls. */
  async fetch(request: Request, { LOADER, ANSWERS }: Env): Promise<Response> {
    const url = new URL(request.url);
    const call = async (path: string, input: unknown) => {
      const response = await ANSWERS.fetch(new URL(path, url), {
        method: "POST",
        body: JSON.stringify({ run: url.pathname.slice(1), input }),
      });
      const { answer, error } = (await response.json()) as { answer?: unknown; error?: string };
      if (error !== undefined) throw new Error(error);
      return answer;
    };
    try {
      const run = await loadScript(LOADER, await request.text(), actionCaller());
      return Response.json(await run(call));
    } catch (error) {
      return Response.json({ error: error instanceof Error ? error.message : String(error) });
    }
  },
};
