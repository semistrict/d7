import { TRANSACT_TOOL_NAME, type ThreadToolContext } from "@t3tools/contracts/dockyardProtocol";
import {
  voiceWorkstreamTool,
  WORKSTREAM_VOICE_TOOLS,
} from "@t3tools/shared/realtimeVoiceWorkstreamTools";
import { describe, expect, it, vi } from "vite-plus/test";

import type { AppEnv } from "../env.ts";
import { actionCaller } from "../testing/actionCaller.ts";
import {
  createDurableObjectState,
  createWorkerLoader,
  openOrgLiveSocket,
} from "../testing/durableObject.ts";
import type { ActionCaller } from "./action.ts";
import { actions } from "./api.ts";
import { inputJsonSchema } from "./declaration.ts";
import { callThreadTool, legacyCatalog, transactTool } from "./tools.ts";

// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- cloudflare:workers is a Workers runtime virtual module unavailable in Node tests
vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    ctx: unknown;
    env: unknown;
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));

const { OrgDO } = await import("../durable-objects/org-do.ts");

async function createOrg() {
  const state = createDurableObjectState();
  const org = new OrgDO(state, { LOADER: createWorkerLoader() } as AppEnv);
  await state.ready();
  await org.ensureOrg({ orgId: "org_1", slug: "acme", name: "Acme", isPersonal: false });
  for (const login of ["alice", "bob"]) {
    await org.upsertMember({
      userId: `u_${login}`,
      githubLogin: login,
      displayName: login,
      avatarUrl: null,
      role: "member",
      roles: ["member"],
      permissions: ["threads:read", "threads:write"],
      status: "active",
    });
  }
  const workstream = await org.createWorkstream({ title: "Launch", createdByUserId: "u_alice" });
  const run = async (
    code: string,
    { caller, context }: { caller?: Partial<ActionCaller>; context?: ThreadToolContext } = {},
  ) => {
    const response = await callThreadTool(org, actionCaller(caller), {
      name: TRANSACT_TOOL_NAME,
      arguments: { code },
      ...(context ? { context } : {}),
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  const titles = async () =>
    (await org.getWorkstream(workstream.id))?.items.map(({ title }) => title).toSorted();
  return { org, run, titles, id: workstream.id, wakeDue: () => state.alarmAt() !== null };
}

describe("transactional code", () => {
  it("does a whole job in one call and returns only what the code picks", async () => {
    const { run, titles, id } = await createOrg();
    const reply = await run(`async (d7) => {
      const [workstream] = await d7.workstreams.list();
      const tasks = [];
      for (const title of ["Build", "Ship"]) {
        tasks.push(await d7.items.add({ workstreamId: workstream.id, kind: "task", title }));
      }
      await d7.tasks.link({ taskId: tasks[0].id, otherTaskId: tasks[1].id, relation: "blocks" });
      await d7.tasks.act({ workstreamId: workstream.id, itemId: tasks[0].id, action: "claim" });
      console.log("added", tasks.length);
      const { items } = await d7.workstreams.get({ workstreamId: workstream.id });
      return {
        me: d7.me.login,
        claimed: items.filter((item) => item.claim?.linkedThreadId === d7.me.threadId).length,
        blocked: items.filter((item) => item.links?.some((l) => l.relation === "blocked_by")).length,
      };
    }`);
    expect(reply).toEqual({
      status: 200,
      body: { result: { me: "alice", claimed: 1, blocked: 1 }, logs: "added 2" },
    });
    expect(await titles()).toEqual(["Build", "Ship"]);
    expect(id).toMatch(/^ws_/);
  });

  it("saves nothing when the code throws, a method refuses, or a call nobody awaited fails", async () => {
    const { run, titles, id } = await createOrg();
    const add = `await d7.items.add({ workstreamId: "${id}", kind: "task", title: "Half" });`;
    expect(
      await run(`async (d7) => {
        ${add}
        throw new Error("Changed my mind");
      }`),
    ).toEqual({
      status: 400,
      body: { error: "Changed my mind (line 3). Nothing was changed." },
    });
    const refused = await run(`async (d7) => {
      ${add}
      await d7.items.update({ workstreamId: "${id}", itemId: "wsi_none", title: "Gone" });
    }`);
    expect(refused.body.error).toContain("d7.items.update: Workstream item not found");
    const gone = `d7.items.delete({ workstreamId: "${id}", itemId: "wsi_none" })`;
    for (const floating of [
      // Last, before another call, and in helpers that go on after the function has returned.
      `${add} ${gone};`,
      `${gone}; ${add}`,
      `[1].forEach(async () => { await ${gone}; }); ${add}`,
      `[1].forEach(async () => { ${add} ${add} await ${gone}; });`,
    ]) {
      const reply = await run(`async (d7) => { ${floating} return "done"; }`);
      expect(reply.body.error, floating).toContain("d7.items.delete: Workstream item not found");
    }
    expect(await titles()).toEqual([]);
  });

  it("keeps the other writes when the code handles a refusal, also of calls made at once", async () => {
    const { run, titles, id } = await createOrg();
    const reply = await run(`async (d7) => {
      const add = (title) => d7.items.add({ workstreamId: "${id}", kind: "task", title });
      const results = await Promise.allSettled([add("One"), add(""), add("Two")]);
      const early = add("");
      await add("Three");
      await early.catch(() => {});
      return results.map(({ status }) => status);
    }`);
    expect(reply.body.result).toEqual(["fulfilled", "rejected", "fulfilled"]);
    expect(await titles()).toEqual(["One", "Three", "Two"]);
  });

  it("undoes a refused call whole, and tells no one of it", async () => {
    const { org, run, id } = await createOrg();
    const from = await org.createWorkstream({ title: "From", createdByUserId: "u_alice" });
    const context = { threads: [{ threadId: "thr_a", title: "Known" }] };
    await run(
      `async (d7) => d7.threads.link({ workstreamId: "${from.id}", threadIds: ["thr_a"] })`,
      {
        context,
      },
    );
    const live = await openOrgLiveSocket(org, {
      userId: "u_bob",
      login: "bob",
      displayName: "Bob",
    });
    const before = live.sent.length;
    const reply = await run(
      `async (d7) => {
        try {
          await d7.threads.link({ workstreamId: "${id}", threadIds: ["thr_a", "thr_none"], move: true });
        } catch (error) { return error.message; }
      }`,
      { context },
    );
    expect(reply.body.result).toContain("thr_none");
    expect((await org.getWorkstream(id))?.threads).toEqual([]);
    expect((await org.getWorkstream(from.id))?.threads).toHaveLength(1);
    expect(live.sent.slice(before)).toEqual([]);
  });

  it("counts what a thread has read as seen, unless the code is undone", async () => {
    const { org, run, id, wakeDue } = await createOrg();
    const thread = { machine: "m1", watcher: "t1", owner: "u_alice", login: "alice" };
    await org.setWorkstreamWatch(id, thread, true);
    // The teammate's event takes the number of the one that is undone.
    await run(`async (d7) => {
      await d7.items.add({ workstreamId: "${id}", kind: "note", title: "Undone" });
      await d7.workstreams.get({ workstreamId: "${id}" });
      await d7.workstreams.events({ workstreamId: "${id}" });
      throw new Error("no");
    }`);
    await org.addWorkstreamItem(id, {
      kind: "note",
      title: "News",
      author: { userId: "u_bob", displayName: "Bob", avatarUrl: null },
    });
    expect(wakeDue()).toBe(true);
    await run(`async (d7) => { await d7.workstreams.get({ workstreamId: "${id}" }); }`);
    expect(wakeDue()).toBe(false);
  });

  it("tells no one about what was rolled back", async () => {
    const { org, run, id } = await createOrg();
    const live = await openOrgLiveSocket(org, {
      userId: "u_bob",
      login: "bob",
      displayName: "Bob",
    });
    const heard = (title: string) => live.sent.some((event) => event.includes(title));
    const add = (title: string, end: string) =>
      run(`async (d7) => {
        await d7.items.add({ workstreamId: "${id}", kind: "note", title: "${title}" });
        ${end}
      }`);
    await add("Discarded for @bob", 'throw new Error("no");');
    expect(heard("Discarded")).toBe(false);
    await add("Kept for @bob", "");
    expect(heard("Kept")).toBe(true);
  });

  it("holds callers to what they may do, and lets them read", async () => {
    const { run, titles, id } = await createOrg();
    const read = `async (d7) => (await d7.workstreams.list()).length`;
    const write = `async (d7) => { await d7.items.add({ workstreamId: "${id}", kind: "note", title: "x" }) }`;
    const limit = (to: "reads" | "delegated") => ({
      context: { limit: { to, reason: "Not from here." } },
    });
    for (const held of [{ caller: { canWrite: false } }, limit("reads")]) {
      expect((await run(read, held)).body.result).toBe(1);
      expect((await run(write, held)).status).toBe(400);
    }
    expect((await run(write, limit("reads"))).body.error).toContain("Not from here.");
    expect(await titles()).toEqual([]);

    const lead = `async (d7) => d7.workstreams.setCoordinator({ workstreamId: "${id}", active: true })`;
    expect((await run(lead, limit("delegated"))).body.error).toContain("Not from here.");
    expect((await run(write, limit("delegated"))).status).toBe(200);
    expect(await titles()).toEqual(["x"]);
  });

  it("links only threads this account can show it has", async () => {
    const { org, run, id } = await createOrg();
    const link = `async (d7) => d7.threads.link({ workstreamId: "${id}", threadIds: ["thr_a", "thr_b"] })`;
    const known = { threadId: "thr_a", title: "A", branch: "main" };
    expect((await run(link, { context: { threads: [known] } })).body.error).toContain("thr_b");
    expect((await org.getWorkstream(id))?.threads).toEqual([]);
    const both = { threads: [known, { threadId: "thr_b", title: "B" }] };
    expect((await run(link, { context: both })).status).toBe(200);
    expect((await org.getWorkstream(id))?.threads.map(({ title }) => title).toSorted()).toEqual([
      "A",
      "B",
    ]);
  });

  it("runs code however a model wraps it, and explains what it cannot run", async () => {
    const { run } = await createOrg();
    for (const code of [
      "```js\nasync (d7) => 1;\n```",
      "export default async function main(d7) { return 1; }",
      "return 1;",
      "// count\nasync (d7) => 1",
      "(async (d7) => 1)",
    ]) {
      expect((await run(code)).body.result, code).toBe(1);
    }
    const update = (await run("async (d7) => d7.api.workstreams.update")).body.result;
    // Null is refused where it is not declared, so the declaration must not offer it.
    expect(update).toContain("goal?: string; status?: WorkstreamStatus;");
    expect(update).toContain("teamId?: string | null;");
    expect((await run("async (d7) => d7.api.reviews.triage")).body.result).toContain(
      "Promise<Reviewed>",
    );
    expect((await run("async (d7) => { return (; }")).status).toBe(400);
    expect((await run("async (d7) => d7.workstreams.lst()")).body.error).toContain(
      "d7.workstreams.lst: there is no such method",
    );
    expect((await run("const main = async (d7) => 1")).body.error).toContain("returned nothing");
    expect((await run("async (d7) => 'x'.repeat(70000)")).body.error).toContain("Return only");
  });
});

it("takes what each voice tool sends", () => {
  for (const { name, parameters } of WORKSTREAM_VOICE_TOOLS) {
    const { properties, required } = inputJsonSchema(
      actions.get(voiceWorkstreamTool(name)!.action)!,
    );
    const spoken = parameters as { properties: object; required?: ReadonlyArray<string> };
    expect(Object.keys(properties ?? {}).toSorted(), name).toEqual(
      Object.keys(spoken.properties).toSorted(),
    );
    expect([...(required ?? [])].toSorted(), name).toEqual([...(spoken.required ?? [])].toSorted());
  }
});

it("gives older machines the tools they know beside the new one", async () => {
  const names = (hasThread: boolean) => legacyCatalog(hasThread).map(({ name }) => name);
  expect(names(true)).toContain("d7_select");
  expect(names(false)).toEqual([
    "d7_transact",
    "d7_move_workstream_items",
    "d7_reorder_workstream_tasks",
    "d7_set_task_link",
  ]);
  // Installed machines refuse a catalog with a longer description.
  for (const { description } of [transactTool, ...legacyCatalog(true)]) {
    expect(description.length).toBeLessThanOrEqual(2_048);
  }
});
