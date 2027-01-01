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
import { kinds } from "./objects.ts";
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

async function createOrg(env: Partial<AppEnv> = {}) {
  const state = createDurableObjectState();
  const org = new OrgDO(state, { LOADER: createWorkerLoader(), ...env } as AppEnv);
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
  return {
    org,
    run,
    titles,
    id: workstream.id,
    wakeDue: () => state.alarmAt() !== null,
    settled: () => state.background(),
  };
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
      const { items } = await d7.workstreams.get(workstream);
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

  it("gives objects that keep up with their methods, and lets calls be chained", async () => {
    const { org, run, titles, id } = await createOrg();
    const reply = await run(`async (d7) => {
      const added = d7.workstreams.get("${id}").addItem({ kind: "task", title: "Draft" });
      const task = await d7.tasks.get((await added).id);
      await task.update({ title: "Build", tags: ["new"] });
      await task.claim();
      const claimedBy = task.claimedBy.displayName;
      const done = await d7.tasks.get(task).complete({ outcomeSummary: "Built" });
      const other = await d7.workstreams.create({ title: "Other", linkCurrentThread: false });
      const { movedItems } = await d7.workstreams.get("${id}").moveItems([task], other);
      return {
        claimedBy,
        status: done.status,
        activated: done.activatedTasks.length,
        moved: movedItems[0].workstreamId === other.id,
        titles: await d7.tasks.list({ status: "all", workstreamId: other })
          .map(({ title, workstreamTitle }) => [title, workstreamTitle]),
        fields: Object.keys(JSON.parse(JSON.stringify(task))).includes("update"),
      };
    }`);
    expect(reply.body).toEqual({
      result: {
        claimedBy: "Alice",
        status: "done",
        activated: 0,
        moved: true,
        titles: [["Build", "Other"]],
        fields: false,
      },
    });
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
      [
        "d7.workstreams.lst()",
        "d7.workstreams has no lst. It has list, get, create, catchUp (line 1).",
      ],
      ["d7.threads.link()", "d7 has no threads. It has api, me, workstreams"],
      [`d7.workstreams.get("${id}").close()`, "close is not a method of what was returned."],
      [`d7.workstreams.get("${id}").update("Title")`, "workstream.update: its options go in one"],
      ['d7.tasks.get("wsi_none").complete()', "d7.tasks.get: Workstream item not found"],
      ["d7.workstreams.list().length > 0", "A call has to be awaited before its result is used"],
      ["({ all: d7.workstreams.list() })", "A call has to be awaited before its result is used"],
    ]) {
      expect((await run(`async (d7) => ${code}`)).body.error, code).toContain(problem);
    }
  });

  it("keeps an object, and those given to its methods, as the cloud has them", async () => {
    const { org, run, id, wakeDue } = await createOrg();
    const context = { threads: [{ threadId: "t1", title: "Mine" }] };
    const reply = await run(
      `async (d7) => {
      const from = await d7.workstreams.get("${id}");
      const [listed] = await d7.workstreams.list();
      const to = await d7.workstreams.get(
        await d7.workstreams.create({ title: "To", linkCurrentThread: false }),
      );
      for (const title of ["A", "B", "C"]) await from.addItem({ kind: "task", title });
      await listed.addItem({ kind: "task", title: "D" });
      const [a, b] = from.items;
      await a.linkTo(b, "blocks");
      const linked = [a.links.length, b.links.length];
      await a.linkTo(b, "blocks", { remove: true });
      await from.reorder([b], { position: "top" });
      const first = from.items[0].title;
      await from.moveItems([a], to);
      await a.complete();
      await to.linkThreads();
      const same = async (object) =>
        JSON.stringify(object) === JSON.stringify(await d7.workstreams.get(object));
      return {
        linked,
        unlinked: [a.links, b.links].filter(Boolean).length,
        first,
        counts: [from.taskCount, to.doneTaskCount, to.threads.length],
        listed: [listed.taskCount, "items" in listed],
        same: [await same(from), await same(to)],
      };
    }`,
      { context },
    );
    expect(reply.body).toEqual({
      result: {
        linked: [1, 1],
        unlinked: 0,
        first: "B",
        counts: [3, 1, 1],
        listed: [4, false],
        same: [true, true],
      },
    });

    // Reading an object again by itself does not count as the thread having seen the news in it.
    const thread = { machine: "m1", watcher: "t1", owner: "u_alice", login: "alice" };
    await org.setWorkstreamWatch(id, thread, true);
    await org.addWorkstreamItem(id, {
      kind: "note",
      title: "News",
      author: { userId: "u_bob", displayName: "Bob", avatarUrl: null },
    });
    await run(`async (d7) => {
      const workstream = (await d7.workstreams.list()).find(({ id }) => id === "${id}");
      await workstream.addItem({ kind: "note", title: "Mine" });
    }`);
    expect(wakeDue()).toBe(true);
  });

  it("forgets what a newer record leaves out, and keeps what only some replies have", async () => {
    const { run, id } = await createOrg();
    const context = { threads: [{ threadId: "t1", title: "Mine" }] };
    const code = `async (d7) => {
      const from = await d7.workstreams.get("${id}");
      const to = await d7.workstreams.create({ title: "To", linkCurrentThread: false });
      const [a, b] = [
        await from.addItem({ kind: "task", title: "A" }),
        await from.addItem({ kind: "task", title: "B" }),
      ];
      await a.linkTo(b, "blocks");
      await from.reorder([b], { position: "top" });
      const links = [a.links.length, b.links.length];

      const listed = (await d7.tasks.list({ workstreamId: from })).find(({ title }) => title === "A");
      await from.moveItems([listed], to);

      await from.linkThreads();
      await from.watch({ threadIds: ["t1"] });
      await from.update({ goal: "Move it" });
      const watching = [from.goal, from.watching, from.watchThreadIds];
      await from.unwatch();

      const memory = await d7.memories.add({ slug: "s", summary: "s", body: "b" });
      const held = await d7.memories.get(memory);
      await held.update({ body: "c" });

      const requested = await d7.reviews.request({ title: "R", repo: "acme/app" });
      const review = await d7.reviews.get(requested);
      await review.start();
      await review.report([{ title: "F", summary: "s", file: "a.ts", line: 1 }]);
      const [finding] = review.findings;
      await review.triage([finding], "fixed", { commit: "abc1234", notes: "Done" });
      await review.finish();
      const closed = [review.state, "closedAt" in review, finding.fixedCommit, finding.fixedNotes];
      await review.reopen();
      await review.triage([finding], "reopen");
      await requested.comment("Look");
      const [other] = await d7.reviews.list();
      await other.comment("Look again");
      return {
        links,
        titles: [listed.workstreamTitle, "workstreamTitle" in a],
        watching: [...watching, from.watching, from.watchThreadIds ?? null],
        revisions: held.revisions.length,
        closed,
        open: [review.state, "closedAt" in review, "fixedCommit" in finding, "fixedNotes" in finding],
        requested: [requested.state, typeof requested.guidance, requested.responses.length],
        other: [other.state, "responses" in other],
      };
    }`;
    expect((await run(code, { context })).body).toEqual({
      result: {
        links: [1, 1],
        titles: ["To", false],
        watching: ["Move it", true, ["t1"], false, null],
        revisions: 2,
        closed: ["closed", true, "abc1234", "Done"],
        open: ["done", false, false, false],
        requested: ["done", "string", 1],
        other: ["done", false],
      },
    });
  });

  it("takes from an object the id that is asked for", async () => {
    const { run, id } = await createOrg();
    const people = await run(`async (d7) => {
      const workstream = await d7.workstreams.get("${id}");
      const { members } = await d7.members.list();
      await workstream.updateParticipants({ addUserIds: [d7.me, members.find(({ login }) => login === "bob")] });
      return workstream.participantUserIds;
    }`);
    expect(people.body.result).toEqual(["u_alice", "u_bob"]);
    const thread = await run(
      `async (d7) => {
        const workstream = await d7.workstreams.get("${id}");
        return (await workstream.linkThreads({ threadIds: [d7.me] })).map(({ threadId }) => threadId);
      }`,
      { context: { threads: [{ threadId: "t1", title: "Mine" }] } },
    );
    expect(thread.body).toEqual({ result: ["t1"] });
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
        Object.getOwnPropertyNames(Object.getPrototypeOf(object))
          .filter((key) => typeof object[key] === "function"),
      ]));
    }`);
    expect(reply.body).toEqual({
      result: Object.fromEntries(
        Object.entries(kinds).map(([name, { methods }]) => [name, Object.keys(methods)]),
      ),
    });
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
    expect(refused.body.error).toContain("d7.tasks.get: Workstream item not found");
    const gone = `d7.tasks.get("wsi_none").delete()`;
    for (const floating of [
      // Last, before another call, and in helpers that go on after the function has returned.
      `${add} ${gone};`,
      `${gone}; ${add}`,
      `[1].forEach(async () => { await ${gone}; }); ${add}`,
      `[1].forEach(async () => { ${add} ${add} await ${gone}; });`,
    ]) {
      const reply = await run(`async (d7) => { ${floating} return "done"; }`);
      expect(reply.body.error, floating).toContain("d7.tasks.get: Workstream item not found");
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
    const live = await openOrgLiveSocket(org, {
      userId: "u_bob",
      login: "bob",
      displayName: "Bob",
    });
    const before = live.sent.length;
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
    expect(live.sent.slice(before)).toEqual([]);
  });

  it("counts what a thread has read as seen, unless the code is undone", async () => {
    const { org, run, id, wakeDue } = await createOrg();
    const thread = { machine: "m1", watcher: "t1", owner: "u_alice", login: "alice" };
    await org.setWorkstreamWatch(id, thread, true);
    // The teammate's event takes the number of the one that is undone.
    await run(`async (d7) => {
      await d7.workstreams.get("${id}").addItem({ kind: "note", title: "Undone" });
      await d7.workstreams.get("${id}").events();
      throw new Error("no");
    }`);
    await org.addWorkstreamItem(id, {
      kind: "note",
      title: "News",
      author: { userId: "u_bob", displayName: "Bob", avatarUrl: null },
    });
    expect(wakeDue()).toBe(true);
    await run(`async (d7) => { await d7.workstreams.get("${id}"); }`);
    expect(wakeDue()).toBe(false);
  });

  it("stops retrying a machine that got the news, also after code that was undone", async () => {
    let online = false;
    const machine = {
      workstreamWatchesChanged: async () => {
        if (!online) throw new Error("offline");
        return { ok: true, seq: 1, holds: [] };
      },
    };
    const { org, run, id, wakeDue, settled } = await createOrg({
      MACHINE_DO: { getByName: () => machine } as unknown as AppEnv["MACHINE_DO"],
    });
    const thread = { machine: "m1", watcher: "t1", owner: "u_alice", login: "alice" };
    await org.setWorkstreamWatch(id, thread, true);
    await settled();
    expect(wakeDue()).toBe(true);
    await run(`async (d7) => {
      await d7.workstreams.get("${id}").setCoordinator({ active: true });
      throw new Error("no");
    }`);
    online = true;
    vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2100, 0, 1) });
    try {
      await org.alarm();
    } finally {
      vi.useRealTimers();
    }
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
        await d7.workstreams.get("${id}").addItem({ kind: "note", title: "${title}" });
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
