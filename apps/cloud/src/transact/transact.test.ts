import { TRANSACT_TOOL_NAME, type ThreadToolContext } from "@t3tools/contracts/dockyardProtocol";
import {
  voiceWorkstreamTool,
  WORKSTREAM_VOICE_TOOLS,
} from "@t3tools/shared/realtimeVoiceWorkstreamTools";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";

import { actionCaller } from "../testing/actionCaller.ts";
import { startWorkersRuntime, type TestOrg } from "../testing/workersRuntime.ts";
import type { ActionCaller } from "./action.ts";
import { actions } from "./api.ts";
import { inputJsonSchema } from "./declaration.ts";
import { kinds } from "./objects.ts";
import { callThreadTool, legacyCatalog, transactTool } from "./tools.ts";

let workers: Awaited<ReturnType<typeof startWorkersRuntime>>;
beforeAll(async () => {
  workers = await startWorkersRuntime();
});
afterAll(() => workers.stop());

let organizations = 0;
async function createOrg() {
  const org = await workers.org(`org_${++organizations}`);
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
  const { id } = await org.createWorkstream({ title: "Launch", createdByUserId: "u_alice" });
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
    (await org.listWorkstreamItems(id))?.map(({ title }) => title).toSorted();
  const wakeDue = async () => (await org.wakesAt()) !== null;
  return { org, run, titles, id, wakeDue };
}

const thread = { machine: "m1", watcher: "t1", owner: "u_alice", login: "alice" };
const bob = { userId: "u_bob", displayName: "Bob", avatarUrl: null };

/** What the server tells Bob's open page. */
async function listen(org: TestOrg) {
  const { webSocket } = await org.fetch("https://org.internal/live/ws", {
    headers: {
      Upgrade: "websocket",
      "X-D7-User-Id": "u_bob",
      "X-D7-Session-Id": "sess_bob",
      "X-D7-Display-Name": "Bob",
      "X-D7-Can-Write": "1",
      "X-D7-User-Login": "bob",
    },
  });
  const sent: Array<string> = [];
  let waiting = () => {};
  webSocket!.accept();
  webSocket!.addEventListener("message", ({ data }) => {
    sent.push(String(data));
    waiting();
  });
  /** Everything sent before the first message with this text, and that message. */
  const until = async (text: string) => {
    while (!sent.some((message) => message.includes(text))) {
      await new Promise<void>((resume) => {
        waiting = resume;
      });
    }
    return sent.splice(0).join("\n");
  };
  return { until };
}

describe("transactional code", () => {
  it("does a whole job in one call and returns only what the code picks", async () => {
    const { run, titles, id } = await createOrg();
    const reply = await run(`async (d7) => {
      const [workstream] = await d7.workstreams.list();
      const tasks = [];
      for (const title of ["Build", "Ship"]) {
        tasks.push(await workstream.addItem({ kind: "task", title }));
      }
      await tasks[0].linkTo(tasks[1], "blocks");
      await tasks[0].claim();
      console.log("added", tasks.length);
      const items = await workstream.items();
      return {
        me: d7.me.login,
        claimed: items.filter((item) => item.claimedBy?.linkedThreadId === d7.me.threadId).length,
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

  it("gives remote objects: fields to read, methods that act, calls that chain", async () => {
    const { org, run, titles, id } = await createOrg();
    const reply = await run(`async (d7) => {
      const from = await d7.workstreams.get("${id}");
      const task = await from.addItem({ kind: "task", title: "Draft", tags: ["new"] });
      const updated = await task.update({ title: "Build" });
      const { claimedBy } = await updated.claim();
      const other = await d7.workstreams.create({ title: "Other", linkCurrentThread: false });
      const { movedItems } = await d7.workstreams.get("${id}").moveItems([task], other);
      // The first object of the task still acts on it, in its new place.
      const done = await task.complete({ outcomeSummary: "Built" });
      return {
        titles: [task.title, updated.title, claimedBy.displayName],
        moved: movedItems[0].workstreamId === other.id,
        left: (await from.items()).length,
        done: [done.status, done.activatedTasks.length],
        found: (await d7.tasks.get(done)).workstreamTitle,
        listed: (await d7.tasks.list({ status: "all", workstreamId: other })).map((t) => t.title),
        returned: [await other.items()].flat().map(({ id, ...rest }) => "update" in rest),
        whole: movedItems,
      };
    }`);
    expect(reply.body.result).toMatchObject({
      titles: ["Draft", "Build", "Alice"],
      moved: true,
      left: 0,
      done: ["done", 0],
      found: "Other",
      listed: ["Build"],
      returned: [true],
    });
    const { whole } = reply.body.result as { readonly whole: ReadonlyArray<object> };
    expect(whole[0]).toMatchObject({ title: "Build" });
    expect(whole[0]).not.toHaveProperty("update");
    expect(await titles()).toEqual([]);
    const at = { environmentId: "env-1", ownerUserId: "u_alice" };
    const [task] = (await org.listOrgTasks("u_alice", { status: "all" })).tasks;
    for (const [workstreamId, known] of [
      [task!.item.id, true],
      ["wsi_none", false],
    ] as const) {
      const routing = await org.getMachineRoutingContext({ ...at, workstreamId });
      expect(routing?.hasWorkstream, workstreamId).toBe(known);
    }

    for (const [code, problem] of [
      ["d7.workstreams.lst()", "d7.workstreams.lst is not a function (line 1)"],
      [`d7.workstreams.get("${id}").close()`, 'does not implement the method "close"'],
      [`d7.workstreams.get("${id}").update("Title")`, "workstream.update: its options go in one"],
      ['d7.tasks.get("wsi_none").complete()', "d7.tasks.get: Workstream item not found"],
      ["({ all: d7.workstreams.list() })", "A call has to be awaited before its result is used"],
    ]) {
      expect((await run(`async (d7) => ${code}`)).body.error, code).toContain(problem);
    }
  });

  it("reads what a workstream holds when asked, and counts only that as seen", async () => {
    const { org, run, id, wakeDue } = await createOrg();
    const context = { threads: [{ threadId: "t1", title: "Mine" }] };
    const reply = await run(
      `async (d7) => {
        const [workstream] = await d7.workstreams.list();
        const count = async () => [(await workstream.items()).length, (await workstream.threads()).length];
        const counts = [await count()];
        for (const title of ["A", "B"]) await workstream.addItem({ kind: "task", title });
        await workstream.linkThreads();
        counts.push(await count());
        const [a, b] = await workstream.items();
        await a.linkTo(b, "blocks");
        await workstream.reorder([b], { position: "top" });
        const now = await workstream.items();
        return { counts, order: now.map(({ title }) => title), links: now.map(({ links }) => links.length) };
      }`,
      { context },
    );
    expect(reply.body).toEqual({
      result: {
        counts: [
          [0, 0],
          [2, 1],
        ],
        order: ["B", "A"],
        links: [1, 1],
      },
    });

    const news = async (code: string) => {
      await run(`async (d7) => { const workstream = await d7.workstreams.get("${id}"); ${code} }`);
      return wakeDue();
    };
    await org.setWorkstreamWatch(id, thread, true);
    await org.addWorkstreamItem(id, { kind: "note", title: "News", author: bob });
    expect(await news(`await workstream.addItem({ kind: "note", title: "Mine" });`)).toBe(true);
    expect(await news("await workstream.threads();")).toBe(true);
    expect(await news("await workstream.items();")).toBe(false);
    // Neither shows what changed in the workstream itself, such as its goal or a merge.
    await org.updateWorkstream(id, { goal: "Ship it" });
    expect(await news("await workstream.items(); await workstream.threads();")).toBe(true);
    expect(await news("await workstream.events();")).toBe(false);
  });

  it("takes from an object the id that is asked for", async () => {
    const { run, id } = await createOrg();
    const people = await run(`async (d7) => {
      const workstream = await d7.workstreams.get("${id}");
      const { members } = await d7.members.list();
      const updated = await workstream.updateParticipants({
        addUserIds: [d7.me, members.find(({ login }) => login === "bob")],
      });
      return updated.participantUserIds;
    }`);
    expect(people.body.result).toEqual(["u_alice", "u_bob"]);
    const linked = await run(
      `async (d7) => {
        const workstream = await d7.workstreams.get("${id}");
        return (await workstream.linkThreads({ threadIds: [d7.me] })).map(({ threadId }) => threadId);
      }`,
      { context: { threads: [{ threadId: "t1", title: "Mine" }] } },
    );
    expect(linked.body).toEqual({ result: ["t1"] });
  });

  it("finds a held suggestion again, for who may file it", async () => {
    const { run, id } = await createOrg();
    await run(`async (d7) => {
      const workstream = await d7.workstreams.get("${id}");
      await (await workstream.suggestTask({ title: "Later", prompt: "Do it" })).hold();
    }`);
    const suggested = `async (d7) => (await d7.tasks.list({ status: "suggested", search: "later" }))
      .map(({ title, filingState }) => [title, filingState])`;
    expect((await run(suggested)).body.result).toEqual([["Later", "pending"]]);
    expect(
      (await run(suggested, { caller: { userId: "u_bob", login: "bob" } })).body.result,
    ).toEqual([]);
    expect(
      (
        await run(`async (d7) => {
          const [task] = await d7.tasks.list({ status: "suggested" });
          return (await task.file()).filingState;
        }`)
      ).body.result,
    ).toBe("filed");
  });

  it("creates nothing that may belong in another organization, however it is called", async () => {
    const { run } = await createOrg();
    const caller = { misplaced: ["memories.add"] };
    const reply = await run(
      `async (d7) => { const { add } = d7.memories; await add({ slug: "s", summary: "s", body: "b" }); }`,
      { caller },
    );
    expect(reply.body.error).toContain("It is not clear which organization this is for");
    expect((await run("async (d7) => d7.memories.list()", { caller })).body.result).toEqual([]);
  });

  it("names the tools a machine's reviewers have", async () => {
    const { run } = await createOrg();
    const request = `async (d7) => (await d7.reviews.request({ title: "R", repo: "acme/app" })).guidance`;
    expect((await run(request)).body.result).toContain("call d7_review_start, d7_review_findings");
    expect((await run(request, { context: {} })).body.result).toContain("record it in d7_transact");
  });

  it("gives each kind of object its methods, which no field of it hides", async () => {
    const { run, id } = await createOrg();
    const reply = await run(`async (d7) => {
      const workstream = await d7.workstreams.get("${id}");
      const made = {
        workstream,
        item: await workstream.addItem({ kind: "task", title: "T" }),
        memory: await d7.memories.add({ slug: "s", summary: "s", body: "b" }),
        project: await d7.projects.create({ title: "P" }),
        review: await d7.reviews.get(await d7.reviews.request({ title: "R", repo: "acme/app" })),
      };
      return Object.fromEntries(Object.entries(made).map(([name, object]) => [
        name,
        Object.keys(object).filter((key) => typeof object[key] === "function"),
      ]));
    }`);
    const sorted = (methods: unknown) => Object.values(methods as object).toSorted();
    for (const [name, { methods }] of Object.entries(kinds)) {
      const given = (reply.body.result as Readonly<Record<string, unknown>>)[name];
      expect(sorted(given), name).toEqual(Object.keys(methods).toSorted());
    }
  });

  it("saves nothing when the code throws, a method refuses, or a call nobody awaited fails", async () => {
    const { run, titles, id } = await createOrg();
    const add = `await d7.workstreams.get("${id}").addItem({ kind: "task", title: "Half" });`;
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
      await d7.tasks.get("wsi_none");
    }`);
    expect(refused.body.error).toContain("d7.tasks.get: Workstream item not found (line 3)");
    const gone = `d7.tasks.get("wsi_none").delete()`;
    for (const floating of [
      // Last, before another call, and in helpers that go on after the function has returned.
      `${add} ${gone};`,
      `${gone}; ${add}`,
      `[1].forEach(async () => { await ${gone}; }); ${add}`,
      `[1].forEach(async () => { ${add} ${add} await ${gone}; });`,
      `[1].forEach(async () => { const task = await d7.tasks.get("wsi_none"); await task.delete(); }); ${add}`,
      // Code can handle only the last call of a chain.
      `await ${gone}.catch(() => {}); ${add}`,
    ]) {
      const reply = await run(`async (d7) => { ${floating} return "done"; }`);
      expect(reply.body.error, floating).toContain("d7.tasks.get: Workstream item not found");
      expect(reply.body.error, floating).toContain("await the call by itself");
    }
    expect(await titles()).toEqual([]);
  });

  it("keeps the other writes when the code handles a refusal, also of calls made at once", async () => {
    const { run, titles, id } = await createOrg();
    const reply = await run(`async (d7) => {
      const workstream = await d7.workstreams.get("${id}");
      const add = (title) => workstream.addItem({ kind: "task", title });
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
      `async (d7) => d7.workstreams.get("${from.id}").linkThreads({ threadIds: ["thr_a"] })`,
      {
        context,
      },
    );
    const live = await listen(org);
    await org.addWorkstreamItem(id, { kind: "note", title: "Before", author: bob });
    await live.until("Before");
    const reply = await run(
      `async (d7) => {
        try {
          await d7.workstreams.get("${id}").linkThreads({ threadIds: ["thr_a", "thr_none"], move: true });
        } catch (error) { return error.message; }
      }`,
      { context },
    );
    expect(reply.body.result).toContain("thr_none");
    expect((await org.getWorkstream(id))?.threads).toEqual([]);
    expect((await org.getWorkstream(from.id))?.threads).toHaveLength(1);
    await org.addWorkstreamItem(id, { kind: "note", title: "After", author: bob });
    expect(await live.until("After")).not.toContain("thr_a");
  });

  it("counts what a thread has read as seen, unless the code is undone", async () => {
    const { org, run, id, wakeDue } = await createOrg();
    await org.setWorkstreamWatch(id, thread, true);
    // The teammate's event takes the number of the one that is undone.
    await run(`async (d7) => {
      await d7.workstreams.get("${id}").addItem({ kind: "note", title: "Undone" });
      await d7.workstreams.get("${id}").events();
      throw new Error("no");
    }`);
    await org.addWorkstreamItem(id, { kind: "note", title: "News", author: bob });
    expect(await wakeDue()).toBe(true);
    await run(`async (d7) => { await d7.workstreams.get("${id}").events(); }`);
    expect(await wakeDue()).toBe(false);
  });

  it("stops retrying a machine that got the news, also after code that was undone", async () => {
    const { org, run, id, wakeDue } = await createOrg();
    const caller = { machineId: "m_laptop" };
    const machine = await workers.machine(caller.machineId);
    await machine.setOnline(false);
    await org.setWorkstreamWatch(id, { ...thread, machine: caller.machineId }, true);
    // It is told in the background, which fails while it is offline.
    await vi.waitUntil(wakeDue);
    await run(
      `async (d7) => {
        await d7.workstreams.get("${id}").setCoordinator({ active: true });
        throw new Error("no");
      }`,
      { caller },
    );
    await machine.setOnline(true);
    await org.wakeAt(Date.UTC(2100, 0, 1));
    expect(await wakeDue()).toBe(false);
  });

  it("tells no one about what was rolled back", async () => {
    const { org, run, id } = await createOrg();
    const live = await listen(org);
    const add = (title: string, end: string) =>
      run(`async (d7) => {
        await d7.workstreams.get("${id}").addItem({ kind: "note", title: "${title}" });
        ${end}
      }`);
    await add("Discarded for @bob", 'throw new Error("no");');
    await add("Kept for @bob", "");
    expect(await live.until("Kept")).not.toContain("Discarded");
  });

  it("holds callers to what they may do, and lets them read", async () => {
    const { run, titles, id } = await createOrg();
    const read = `async (d7) => (await d7.workstreams.list()).length`;
    const write = `async (d7) => { await d7.workstreams.get("${id}").addItem({ kind: "note", title: "x" }) }`;
    const limit = (to: "reads" | "delegated") => ({
      context: { limit: { to, reason: "Not from here." } },
    });
    for (const held of [{ caller: { canWrite: false } }, limit("reads")]) {
      expect((await run(read, held)).body.result).toBe(1);
      expect((await run(write, held)).status).toBe(400);
    }
    expect((await run(write, limit("reads"))).body.error).toContain("Not from here");
    expect(await titles()).toEqual([]);

    const lead = `async (d7) => d7.workstreams.get("${id}").setCoordinator({ active: true })`;
    expect((await run(lead, limit("delegated"))).body.error).toContain("Not from here");
    expect((await run(write, limit("delegated"))).status).toBe(200);
    expect(await titles()).toEqual(["x"]);
  });

  it("links only threads this account can show it has", async () => {
    const { org, run, id } = await createOrg();
    const link = `async (d7) => d7.workstreams.get("${id}").linkThreads({ threadIds: ["thr_a", "thr_b"] })`;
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
    const declared = (await run("async (d7) => d7.api.workstreams")).body.result;
    // Null is refused where it is not declared, so the declaration must not offer it.
    expect(declared).toContain("  update(options?: { title?: string; goal?: string; status?:");
    expect(declared).toContain("teamId?: string | null;");
    expect((await run("async (d7) => d7.api.reviews")).body.result).toContain(
      "  triage(findings: (Finding | number)[], decision: ",
    );
    expect((await run("async (d7) => { return (; }")).status).toBe(400);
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
