import {
  type CloudCall,
  type CloudCallResult,
  type CloudFrame,
  CloudFrameJson,
  type Delivery,
  type MachineFrame,
  MachineFrameJson,
  type ThreadAbout,
  type ThreadAddress,
  type ThreadState,
} from "@t3tools/contracts/dockyardProtocol";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ThreadHold } from "@t3tools/contracts/threadHold";
import { buildWorkstreamWatchHold } from "@t3tools/contracts/workstreams";
import type { WaitingPrompts } from "@t3tools/contracts/waitingPrompts";
import * as Schema from "effect/Schema";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { AppEnv } from "../env.ts";
import { parseRequestOrgHost } from "../lib/org-host.ts";
import { sealSessionCookie } from "../lib/session.ts";
import { integrationApi } from "../http/integration-api.ts";
import {
  createDurableObjectState,
  type FakeSocket,
  upgradeSocket,
} from "../testing/durableObject.ts";
import type { WorkstreamThreadNews } from "./WorkstreamThreads.ts";
import type { WorkstreamThreadFacts } from "@t3tools/contracts/workstreams";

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

// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- Isolate the external issuer while exercising the Worker and its real delivery stores.
vi.mock("@bouncer/client", () => ({
  verifyWorkloadToken: async (proof: string) => ({
    client_id: "https://hotbed.semistrict.com",
    org_id: proof === "primary" ? "hotbed-org" : "other-org",
  }),
}));

const { IntegrationDO } = await import("../durable-objects/integration-do.ts");
const { MachineDO } = await import("../durable-objects/machine-do.ts");

const OWNER = "gh:alice";
const HOUR = 3_600_000;
const encodeFrame = Schema.encodeSync(MachineFrameJson);
const decodeFrame = Schema.decodeUnknownSync(CloudFrameJson);

/** Real machine records of one owner, each with a machine that only speaks the protocol. */
function createCloud() {
  const machines = new Map<string, ReturnType<typeof createMachine>>();
  const orgs = new Map<string, ReturnType<typeof createOrg>>();

  /** An organization with these threads of the owner in its workstreams. */
  function createOrg(id: string) {
    const org = {
      linked: [] as Array<string>,
      watchHolds: [] as Array<{ readonly threadId: string; readonly hold: ThreadHold }>,
      releasedWatchHolds: [] as Array<{
        readonly workstreamId: string;
        readonly owner: string;
        readonly machineId: string;
        readonly threadId: string;
        readonly holdGen: string;
      }>,
      reachable: true,
      news: new Map<string, WorkstreamThreadNews>(),
      async workstreamThreadsOf() {
        return org.linked.map((threadId) => ({
          threadId,
          environmentId: "env-a",
          recap: org.news.get(threadId)?.about?.recap ?? null,
          reported: org.news.has(threadId),
        }));
      },
      async workstreamWatchHoldsOf() {
        if (!org.reachable) throw new Error("Unreachable");
        return org.watchHolds;
      },
      async releaseWorkstreamWatchHold(
        workstreamId: string,
        owner: string,
        machineId: string,
        threadId: string,
        holdGen: string,
      ) {
        if (!org.reachable) throw new Error("Unreachable");
        org.releasedWatchHolds.push({ workstreamId, owner, machineId, threadId, holdGen });
        org.watchHolds = org.watchHolds.filter(
          (entry) =>
            !(
              entry.threadId === threadId &&
              entry.hold.id === `workstream-watch:${workstreamId}:${holdGen}`
            ),
        );
      },
      async recordWorkstreamThread(_owner: string, threadId: string, news: WorkstreamThreadNews) {
        if (!org.reachable) throw new Error("Unreachable");
        org.news.set(threadId, news);
      },
      facts: [] as Array<{ readonly threadId: string; readonly facts: WorkstreamThreadFacts }>,
      async recordWorkstreamThreadFacts(
        _owner: string,
        entries: ReadonlyArray<{
          readonly threadId: string;
          readonly facts: WorkstreamThreadFacts;
        }>,
      ) {
        if (!org.reachable) throw new Error("Unreachable");
        org.facts.push(...entries);
      },
    };
    orgs.set(id, org);
    return org;
  }

  let admin = true;
  const env = {
    SESSION_SECRET: "fixture",
    INTEGRATION_DO: { getByName: () => integration },
    MACHINE_DO: { getByName: (name: string) => machines.get(name)!.record },
    USER_PROFILE_DO: {
      getByName: () => ({
        machineList: async () => [...machines.keys()].map((id) => ({ id })),
        listCachedOrgs: async () => [...orgs.keys()].map((orgId) => ({ orgId })),
      }),
    },
    ORG_DO: {
      getByName: (orgId: string) => ({
        workstreamThreadsOf: async () => orgs.get(orgId)?.workstreamThreadsOf() ?? [],
        validateActiveSession: async () => ({
          valid: true,
          role: "admin",
          roles: ["admin"],
          permissions: [],
          isAdmin: true,
        }),
        getActiveMemberAccess: async () => ({ isAdmin: admin }),
        getThreadAccess: async () => null,
      }),
    },
    ORG_REGISTRY_DO: {
      getByName: () => ({
        getOrg: async (orgId: string) => ({
          orgId,
          ownerUserId: OWNER,
          isPersonal: orgId === "org",
          slug: "alice",
          name: "Alice",
        }),
      }),
    },
  } as unknown as AppEnv;
  const integration = new IntegrationDO(createDurableObjectState(), env);
  function createMachine(id: string) {
    const state = createDurableObjectState();
    const record = new MachineDO(state, {
      ...env,
      ORG_DO: { getByName: (id: string) => orgs.get(id)! },
    } as unknown as AppEnv);
    let socket: FakeSocket | null = null;
    let sequence = 0;
    const say = (frame: MachineFrame) =>
      record.webSocketMessage(socket as unknown as WebSocket, encodeFrame(frame));
    const frames = (): ReadonlyArray<CloudFrame> =>
      (socket?.sent ?? []).map((raw) => decodeFrame(raw));
    const confirmed = new Set<string>();
    return {
      record,
      state,
      environmentId: EnvironmentId.make(`env-${id}`),
      upload(name: string, content: unknown) {
        sequence += 1;
        const bytes = new TextEncoder().encode(JSON.stringify(content));
        expect(record.save(`env-${id}`, name, String(sequence), bytes.buffer)).toBe(true);
      },
      async availability(ready: boolean) {
        const offer = frames().findLast((frame) => frame.type === "offer");
        if (!offer) throw new Error("No conditional delivery offered");
        say({ type: "availability", deliveryId: offer.deliveryId, ready });
        await state.background();
      },
      offers: () => frames().filter((f) => f.type === "offer"),
      async connect(protocol = 1) {
        socket = await upgradeSocket(() =>
          record.fetch(
            new Request(`https://threads.internal/?id=env-${id}`, {
              headers: { "X-D7-Machine-Id": id },
            }),
          ),
        );
        say({ type: "hello", protocol });
        await state.background();
      },
      disconnect() {
        socket?.close();
        socket = null;
      },
      frames,
      say,
      deliveries: () =>
        frames().flatMap((frame) => (frame.type === "deliver" ? [frame.delivery] : [])),
      welcome: () => frames().findLast((frame) => frame.type === "welcome")!,
      followed: () =>
        frames().findLast((frame) => frame.type === "follow" || frame.type === "welcome"),
      release(threadId: string, holdId: string) {
        say({ type: "released", threadId: ThreadId.make(threadId), holdIds: [holdId] });
      },
      /** Takes the messages that wait for a thread, as their machine does. */
      take(threadId: string, refuse?: string | ThreadAddress): ReadonlyArray<Delivery> {
        const taken: Array<Delivery> = [];
        for (;;) {
          const next = frames().find(
            (frame) =>
              frame.type === "deliver" &&
              frame.delivery.threadId === threadId &&
              !confirmed.has(frame.delivery.id),
          );
          if (next?.type !== "deliver") return taken;
          confirmed.add(next.delivery.id);
          taken.push(next.delivery);
          sequence += 1;
          say({
            type: "delivered",
            deliveryId: next.delivery.id,
            outcome:
              refuse === undefined
                ? { type: "accepted", sequence }
                : typeof refuse === "string"
                  ? { type: "refused", reason: refuse }
                  : { type: "moved", to: refuse },
          });
        }
      },
      report(
        threadId: string,
        threadState: ThreadState,
        about?: ThreadAbout,
        lifecycleActorThreadId?: string,
      ) {
        sequence += 1;
        say({
          type: "report",
          threadId: ThreadId.make(threadId),
          sequence,
          state: threadState,
          ...(about === undefined ? {} : { about }),
          ...(lifecycleActorThreadId === undefined
            ? {}
            : { lifecycleActorThreadId: ThreadId.make(lifecycleActorThreadId) }),
        });
      },
      async call(call: CloudCall): Promise<CloudCallResult> {
        const result = await record.callFromThread(id, `env-${id}`, call);
        await settle();
        return result!;
      },
    };
  }

  /** Runs what is due on every machine record, until nothing is. */
  async function settle() {
    for (let round = 0; round < 20; round += 1) {
      const due = [...machines.values()].filter(({ state }) => {
        const at = state.alarmAt();
        return at !== null && at <= vi.getMockedSystemTime()!.getTime();
      });
      if (due.length === 0) return;
      for (const { record, state } of due) {
        await state.storage.deleteAlarm();
        await record.alarm();
      }
    }
    throw new Error("The alarms never came to rest");
  }

  return {
    env,
    org: createOrg,
    integration,
    removeAdmin() {
      admin = false;
    },
    settle,
    async pass(ms: number) {
      vi.setSystemTime(vi.getMockedSystemTime()!.getTime() + ms);
      await settle();
    },
    /** An outdated machine is online, but its T3 Code is from before this connection. */
    async link(id: string, { outdated = false } = {}) {
      const machine = createMachine(id);
      machines.set(id, machine);
      machine.record.enroll(OWNER);
      await upgradeSocket(() =>
        machine.record.fetch(new Request(`https://host.internal/?id=env-${id}&label=${id}`)),
      );
      if (!outdated) await machine.connect();
      return machine;
    },
  };
}

const finished = (id: string, text?: string): ThreadState => ({
  type: "idle",
  lastTurn: {
    id,
    outcome: "completed",
    endedAt: vi.getMockedSystemTime()!.toISOString(),
    ...(text === undefined ? {} : { text }),
  },
});

const askB = (environmentId?: EnvironmentId, waitHours = 24): CloudCall => ({
  type: "ask",
  from: {
    threadId: ThreadId.make("asker"),
    title: "Fix login",
    limits: { runtimeMode: "full-access", interactionMode: "default" },
  },
  to: {
    ...(environmentId ? { environmentId } : {}),
    threadId: ThreadId.make("asked"),
    title: "API",
  },
  question: "Which port?",
  waitHours,
});

const answer = (questionId: string, dismissed = false, threadId = "asked"): CloudCall => ({
  type: "answer",
  threadId: ThreadId.make(threadId),
  questionId,
  answer: "Port 4000.",
  dismissed,
});

const questionIdOf = (result: CloudCallResult) => {
  if (result.type !== "asked") throw new Error(`Not asked: ${JSON.stringify(result)}`);
  return result.hold.id;
};

describe("questions between threads", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-12-25T12:00:00Z") });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("waits for a machine that is off, and brings its answer to one that is off by then", async () => {
    const cloud = createCloud();
    const a = await cloud.link("a");
    const b = await cloud.link("b");
    b.disconnect();

    const asked = await a.call(askB(b.environmentId));
    const id = questionIdOf(asked);
    expect(id).toMatch(/^tq_[A-Za-z0-9_-]{16}$/);
    expect(asked).toMatchObject({ hold: { summary: "Waiting for an answer from API" } });

    await cloud.pass(3 * HOUR);
    await b.connect();
    expect(b.welcome()).toMatchObject({ follow: ["asked"] });
    expect(b.take("asked")).toMatchObject([{ mode: "auto", text: expect.stringContaining(id) }]);

    a.disconnect();
    expect(await b.call(answer(id))).toMatchObject({
      type: "answered",
      asker: { environmentId: "env-a", threadId: "asker", title: "Fix login" },
    });
    expect(b.followed()).toMatchObject({ type: "follow", threadIds: [] });

    await a.connect();
    expect(a.welcome()).toMatchObject({ holds: [{ threadId: "asker", holdIds: [id] }] });
    const [outcome, ...others] = a.take("asker");
    expect(others).toEqual([]);
    expect(outcome).toMatchObject({ releases: id, text: expect.stringContaining("Port 4000.") });
    await a.connect();
    expect(a.welcome()).toMatchObject({ holds: [] });
    expect(a.state.alarmAt()).toBeNull();
    expect(b.state.alarmAt()).toBeNull();
  });

  it("reminds after every turn, then gives up with the agent's last message", async () => {
    const cloud = createCloud();
    const a = await cloud.link("a");
    const id = questionIdOf(await a.call(askB(a.environmentId)));
    // The turn that ended before the question arrived says nothing about it.
    a.report("asked", finished("turn-before"));
    expect(a.take("asked")).toHaveLength(1);

    for (let turn = 1; turn <= 10; turn += 1) {
      a.report("asked", { type: "working" });
      expect(a.take("asked")).toEqual([]);
      a.report("asked", finished(`turn-${turn}`, "It is 4000."));
      a.report("asked", finished(`turn-${turn}`, "It is 4000."));
      expect(a.take("asked")).toMatchObject([{ text: expect.stringContaining(id) }]);
    }
    a.report("asked", finished("turn-11", "It is 4000."));
    await cloud.settle();
    expect(a.take("asked")).toEqual([]);
    expect(a.take("asker")).toMatchObject([
      { releases: id, text: expect.stringContaining("It is 4000.") },
    ]);
  });

  it("ends the wait at the deadline while the machine is off or the thread still works", async () => {
    const cloud = createCloud();
    const a = await cloud.link("a");
    const b = await cloud.link("b");
    b.disconnect();
    await a.call(askB(b.environmentId, 48));
    await cloud.pass(47 * HOUR);
    expect(a.take("asker")).toEqual([]);
    await cloud.pass(HOUR);
    expect(a.take("asker")).toMatchObject([{ text: expect.stringContaining("never got") }]);
    // The question is not brought to a thread whose asker no longer waits.
    await b.connect();
    expect(b.take("asked")).toEqual([]);
  });

  it("tells the asker why nobody will answer", async () => {
    const cloud = createCloud();
    const a = await cloud.link("a");
    const b = await cloud.link("b");

    await a.call(askB(b.environmentId));
    b.take("asked", "it was deleted.");
    await cloud.settle();
    expect(a.take("asker")).toMatchObject([{ text: expect.stringContaining("it was deleted.") }]);

    await a.call(askB(b.environmentId));
    b.take("asked");
    b.report("asked", { type: "gone", reason: "archived" });
    await cloud.settle();
    expect(a.take("asker")).toMatchObject([{ text: expect.stringContaining("archived") }]);

    await a.call(askB(b.environmentId));
    b.take("asked");
    b.report("asked", {
      type: "idle",
      lastTurn: {
        id: "turn-1",
        outcome: "failed",
        error: "No credit",
        endedAt: vi.getMockedSystemTime()!.toISOString(),
      },
    });
    await cloud.settle();
    // The user may start it again at once.
    expect(a.take("asker")).toEqual([]);
    await cloud.pass(60_000);
    expect(a.take("asker")).toMatchObject([{ text: expect.stringContaining("No credit") }]);

    const old = await cloud.link("old", { outdated: true });
    expect(await a.call(askB(old.environmentId))).toMatchObject({
      type: "refused",
      message: expect.stringContaining('"old"'),
    });

    await a.call(askB(b.environmentId));
    await b.record.revoke(OWNER);
    await cloud.settle();
    expect(a.take("asker")).toMatchObject([{ text: expect.stringContaining("unlinked") }]);
  });

  it("follows a thread that moved to another machine", async () => {
    const cloud = createCloud();
    const a = await cloud.link("a");
    const b = await cloud.link("b");
    const c = await cloud.link("c");
    const id = questionIdOf(await a.call(askB(b.environmentId)));
    b.take("asked");
    b.report("asked", {
      type: "gone",
      reason: "moved",
      movedTo: { environmentId: c.environmentId, threadId: ThreadId.make("moved") },
    });
    await vi.waitFor(() => expect(c.take("moved")).toHaveLength(1));
    await cloud.settle();
    expect(b.followed()).toMatchObject({ type: "follow", threadIds: [] });
    await c.call(answer(id, false, "moved"));
    expect(a.take("asker")).toMatchObject([{ releases: id }]);
  });

  it("follows an asking thread that moved, and forgets one whose user stopped it", async () => {
    const cloud = createCloud();
    const a = await cloud.link("a");
    const b = await cloud.link("b");
    const c = await cloud.link("c");
    const moved = questionIdOf(await a.call(askB(b.environmentId)));
    const stopped = questionIdOf(await a.call(askB(b.environmentId)));
    b.take("asked");
    a.release("asker", stopped);
    await cloud.settle();
    expect(await b.call(answer(stopped))).toMatchObject({ type: "refused" });

    await b.call(answer(moved));
    a.take("asker", { environmentId: c.environmentId, threadId: ThreadId.make("asker-moved") });
    await vi.waitFor(async () => {
      await cloud.settle();
      const [late] = c.take("asker-moved");
      expect(late).toMatchObject({ text: expect.stringContaining("Port 4000.") });
      expect(late).not.toHaveProperty("releases");
    });
  });

  it("lets the asker take a question back, and nobody else answer it", async () => {
    const cloud = createCloud();
    const a = await cloud.link("a");
    const b = await cloud.link("b");
    const id = questionIdOf(await a.call(askB(b.environmentId)));
    b.take("asked");

    expect(await a.call(answer(id, false, "asker"))).toMatchObject({ type: "refused" });
    expect(await b.call(answer(id, false, "bystander"))).toMatchObject({ type: "refused" });
    expect(await a.call(answer(id, true, "asker"))).toMatchObject({
      type: "answered",
      outcome: "withdrawn",
    });
    b.report("asked", finished("turn-1"));
    expect(b.take("asked")).toEqual([]);
    expect(await b.call(answer(id))).toMatchObject({ type: "refused" });
    expect(a.take("asker")).toEqual([]);
  });

  it("finds a thread by its id alone, and refuses one it does not know", async () => {
    const cloud = createCloud();
    const a = await cloud.link("a");
    const b = await cloud.link("b");
    expect(await a.call(askB())).toMatchObject({ type: "refused" });
    b.record.save(b.environmentId, "thread:asked", "1", new ArrayBuffer(1));
    expect(await a.call(askB())).toMatchObject({ type: "asked", to: { environmentId: "env-b" } });
  });
});

describe("threads in workstreams", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-12-25T12:00:00Z") });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps coordinator retirement until acknowledged without sending a chat message", async () => {
    const machine = await createCloud().link("a");
    machine.disconnect();
    machine.record.retireWorkstreamCoordinator(OWNER, "coord", "ws_rollout");
    await machine.connect();
    const retirement = machine.frames().find((frame) => frame.type === "retire-coordinator");
    expect(retirement).toMatchObject({ threadId: "coord", workstreamId: "ws_rollout" });
    expect(machine.deliveries()).toEqual([]);
    machine.say({
      type: "delivered",
      deliveryId: retirement!.id,
      outcome: { type: "accepted", sequence: 1 },
    });
    machine.disconnect();
    await machine.connect();
    expect(machine.frames().some((frame) => frame.type === "retire-coordinator")).toBe(false);
  });

  it("keeps settle-thread until acknowledged on protocol v5+ and skips older machines", async () => {
    const cloud = createCloud();
    const v5 = await cloud.link("a");
    await v5.connect(5);
    v5.disconnect();
    expect(
      v5.record.settleWorkstreamThread(OWNER, "worker-1", "ws_rollout", {
        requestedAt: "2026-12-25T12:00:00.000Z",
      }),
    ).toEqual({ queued: true });
    await v5.connect(5);
    const settleFrame = v5.frames().find((frame) => frame.type === "settle-thread");
    expect(settleFrame).toMatchObject({
      threadId: "worker-1",
      workstreamId: "ws_rollout",
      requestedAt: "2026-12-25T12:00:00.000Z",
    });
    expect(v5.deliveries()).toEqual([]);
    v5.say({
      type: "delivered",
      deliveryId: settleFrame!.id,
      outcome: { type: "accepted", sequence: 1 },
    });
    v5.disconnect();
    await v5.connect(5);
    expect(v5.frames().some((frame) => frame.type === "settle-thread")).toBe(false);

    const v4 = await cloud.link("b");
    await v4.connect(4);
    expect(v4.record.settleWorkstreamThread(OWNER, "worker-2", "ws_rollout")).toEqual({
      queued: false,
      reason: "protocol_lt_5",
    });
    expect(v4.frames().some((frame) => frame.type === "settle-thread")).toBe(false);
  });

  it("tells every organization of its threads, also one that was unreachable or came later", async () => {
    const cloud = createCloud();
    const acme = cloud.org("acme");
    acme.linked = ["t"];
    const machine = await cloud.link("a");
    expect(machine.followed()).toMatchObject({
      type: "follow",
      threadIds: ["t"],
      describe: [{ threadId: "t", recap: null }],
    });

    const recap = {
      turnId: "run-1",
      done: "Fixed the login redirect.",
      next: null,
      blocked: null,
      needsUser: null,
    };
    const about = { title: "Fix login", branch: "fix/login", pullRequests: [], recap };
    acme.reachable = false;
    machine.report("t", finished("run-1"), about);
    acme.reachable = true;
    await cloud.pass(HOUR);
    expect(acme.news.get("t")).toEqual({
      status: "idle",
      finishedAt: Date.parse("2026-12-25T12:00:00Z"),
      about,
    });

    const beta = cloud.org("beta");
    beta.linked = ["t"];
    await machine.record.workstreamsChanged("gh:mallory");
    await cloud.settle();
    expect(beta.news.size).toBe(0);
    await machine.record.workstreamsChanged(OWNER);
    await vi.waitFor(() => expect(beta.news.get("t")).toMatchObject({ about: { recap } }));

    // Local thread-watch turns carry fromWatch: true without a Dockyard deliveryId.
    machine.report(
      "t",
      {
        type: "idle",
        lastTurn: {
          id: "run-2",
          outcome: "completed",
          endedAt: "2026-12-25T12:05:00.000Z",
          fromWatch: true,
        },
      },
      about,
    );
    await vi.waitFor(() =>
      expect(acme.news.get("t")).toMatchObject({
        status: "idle",
        fromWatch: true,
        finishedAt: Date.parse("2026-12-25T12:05:00.000Z"),
      }),
    );

    // Self-initiated settle and interrupt actor ids are forwarded in WorkstreamThreadNews.
    machine.report(
      "t",
      {
        type: "idle",
        lastTurn: {
          id: "run-3",
          outcome: "stopped",
          endedAt: "2026-12-25T12:06:00.000Z",
          stoppedByThreadId: ThreadId.make("coord-1"),
        },
      },
      about,
    );
    await vi.waitFor(() =>
      expect(acme.news.get("t")).toMatchObject({
        status: "idle",
        stoppedByThreadId: "coord-1",
      }),
    );

    machine.report("t", { type: "gone", reason: "settled" }, about, "coord-1");
    await vi.waitFor(() =>
      expect(acme.news.get("t")).toMatchObject({
        status: "settled",
        lifecycleActorThreadId: "coord-1",
      }),
    );

    acme.linked = [];
    beta.linked = [];
    await machine.record.workstreamsChanged(OWNER);
    expect(machine.followed()).toMatchObject({ threadIds: [], describe: [] });
    expect(machine.state.alarmAt()).toBeNull();
  });

  it("tells organizations what uploads say of their threads, once it changed", async () => {
    const cloud = createCloud();
    const acme = cloud.org("acme");
    const machine = await cloud.link("a");
    const shell = (thread: object) => ({
      threads: [
        { id: "other", status: "failed" },
        { id: "t", status: "running", modelSelection: { model: "opus" }, ...thread },
      ],
    });
    const message = (id: string, time: string, rest: object) => ({
      id,
      createdBy: "agent",
      createdAt: `2026-12-25T${time}:00.000Z`,
      ...rest,
    });
    const said = (text: string, extra: object = {}) => ({
      projection: {
        runs: [
          { id: "run-0", ordinal: 1, userMessageId: "m-old-1" },
          { id: "run-1", ordinal: 2, userMessageId: "m-1" },
          { id: "run-2", ordinal: 3, userMessageId: "m-3" },
        ],
        messages: [
          message("m-1", "11:58", { role: "user", createdBy: "user", text: "Fix the login." }),
          message("m-2", "11:59", { role: "assistant", text }),
          message("m-3", "12:00", { role: "user", text: "Background work ended." }),
          message("m-4", "12:00", { role: "assistant", text: "I am st", streaming: true }),
          // In a long turn, messages whose place is not loaded come last.
          message("m-old-1", "11:00", { role: "user", createdBy: "user", text: "Say hello." }),
          message("m-old-2", "11:01", { role: "assistant", text: "Hello." }),
        ],
        plans: [
          {
            kind: "todo_list",
            status: "active",
            runId: "run-1",
            steps: [
              { id: "1", text: "Find it", status: "completed" },
              { id: "2", text: "Fix it", status: "running" },
            ],
          },
          // Plans come by id and checkpoints by scope, so older ones can come last.
          {
            kind: "todo_list",
            status: "active",
            runId: "run-0",
            steps: [{ id: "1", text: "Greet", status: "completed" }],
          },
        ],
        checkpoints: [
          {
            runId: "run-1",
            appRunOrdinal: 2,
            files: [{ path: "a.ts", kind: "modified", additions: 3, deletions: 1 }],
          },
          { runId: "run-2", appRunOrdinal: 3, files: [] },
          {
            runId: "run-0",
            appRunOrdinal: 1,
            files: [{ path: "b.ts", kind: "added", additions: 9, deletions: 0 }],
          },
        ],
        ...extra,
      },
    });

    // Uploads from before the thread was in a workstream count too.
    machine.upload("shell", shell({ activityRunStartedAt: "2026-12-25T11:59:00.000Z" }));
    machine.upload("thread:t", said("Reading the code."));
    acme.linked = ["t"];
    await machine.record.workstreamsChanged(OWNER);
    await cloud.pass(2_000);
    expect(acme.facts).toEqual([
      {
        threadId: "t",
        facts: {
          state: "working",
          since: Date.parse("2026-12-25T11:59:00Z"),
          request: null,
          waitingOn: [],
          limit: null,
          error: null,
          todo: {
            done: 1,
            total: 2,
            steps: [
              { text: "Find it", status: "completed" },
              { text: "Fix it", status: "running" },
            ],
          },
          lastMessage: { text: "Reading the code.", at: Date.parse("2026-12-25T11:59:00Z") },
          asked: { text: "Fix the login.", at: Date.parse("2026-12-25T11:58:00Z") },
          changes: { files: 1, additions: 3, deletions: 1 },
          model: "opus",
          subagents: 0,
        },
      },
    ]);

    // What a working thread says goes out every half a minute at most.
    acme.facts = [];
    machine.upload("thread:t", said("Found it."));
    await cloud.pass(10_000);
    machine.upload("thread:t", said("Running tests."));
    await cloud.pass(10_000);
    expect(acme.facts).toEqual([]);
    await cloud.pass(10_000);
    expect(acme.facts.map(({ facts }) => facts.lastMessage?.text)).toEqual(["Running tests."]);

    // A question goes out at once, with the text from the upload right after the thread list.
    acme.facts = [];
    acme.reachable = false;
    machine.upload(
      "shell",
      shell({
        pendingRuntimeRequest: {
          id: "q-2",
          kind: "user_input",
          createdAt: "2026-12-25T12:01:00.000Z",
        },
      }),
    );
    const ask = (requestId: string, question: string) => ({
      type: "user_input_request",
      requestId,
      questions: [{ question, options: [{ label: "4000" }, { label: "5000" }] }],
    });
    machine.upload(
      "thread:t",
      said("Running tests.", { turnItems: [ask("q-1", "Which host?"), ask("q-2", "Which port?")] }),
    );
    await cloud.pass(2_000);
    acme.reachable = true;
    await cloud.pass(60_000);
    expect(acme.facts.map(({ facts }) => facts)).toMatchObject([
      {
        state: "question",
        since: Date.parse("2026-12-25T12:01:00Z"),
        request: { text: "Which port?", options: ["4000", "5000"] },
      },
    ]);

    // An upload that says nothing new, or that nothing can be read from, is no news.
    acme.facts = [];
    machine.upload("thread:other", said("Not in a workstream."));
    machine.upload("shell", { threads: "none" });
    await cloud.pass(HOUR);
    expect(acme.facts).toEqual([]);
    expect(machine.state.alarmAt()).toBeNull();
  });
});

describe("prompts from the web", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-12-25T12:00:00Z") });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** The owner's thread page, and what it shows as waiting. */
  async function openPage(machine: Awaited<ReturnType<ReturnType<typeof createCloud>["link"]>>) {
    const socket = await upgradeSocket(() =>
      machine.record.fetch(
        new Request("https://collab.internal/", {
          headers: {
            Upgrade: "websocket",
            "X-D7-Thread-Id": "t",
            "X-D7-Owner-User-Id": OWNER,
            "X-D7-User-Id": OWNER,
            "X-D7-Org-Id": "org",
            "X-D7-Role": "owner",
          },
        }),
      ),
    );
    return {
      send: (text: string) =>
        machine.record.dispatchCollaboratorPrompt({
          ownerUserId: OWNER,
          ownerDisplayName: "Alice",
          threadId: "t",
          actingUserId: OWNER,
          actingDisplayName: "Alice",
          actingLogin: "alice",
          actingAvatarUrl: null,
          text,
        }),
      waiting: () =>
        socket.sent
          .map((raw) => JSON.parse(raw) as WaitingPrompts)
          .findLast(({ type }) => type === "waiting-prompts")!.prompts,
    };
  }

  it("shows a prompt as sent once the machine takes it, or gives it back when it cannot", async () => {
    const machine = await createCloud().link("a");
    const page = await openPage(machine);

    const sent = page.send("Run the tests");
    expect(machine.take("t")).toMatchObject([
      { text: "Run the tests", mode: "queue", author: { userId: OWNER, displayName: "Alice" } },
    ]);
    expect(await sent).toEqual({ ok: true, waiting: false });

    const refused = page.send("Run them again");
    machine.take("t", "it was archived.");
    expect(await refused).toMatchObject({ ok: false, status: 409 });
    expect(page.waiting()).toEqual([]);
  });

  it("keeps prompts for a machine that is off until it returns, a day passes, or they are cancelled", async () => {
    const cloud = createCloud();
    const machine = await cloud.link("a");
    machine.disconnect();
    const page = await openPage(machine);

    expect(await page.send("first")).toEqual({ ok: true, waiting: true });
    expect(await page.send("second")).toEqual({ ok: true, waiting: true });
    expect(page.waiting()).toMatchObject([
      { text: "first", failure: null },
      { text: "second", failure: null },
    ]);
    expect(machine.record.cancelPrompt("gh:mallory", "t", page.waiting()[0]!.id)).toBe(false);
    expect(machine.record.cancelPrompt(OWNER, "t", page.waiting()[0]!.id)).toBe(true);
    await machine.connect();
    expect(machine.take("t")).toMatchObject([{ text: "second" }]);
    expect(page.waiting()).toEqual([]);

    machine.disconnect();
    await page.send("third");
    await cloud.pass(24 * HOUR);
    expect(page.waiting()).toMatchObject([{ text: "third", failure: "expired" }]);
    await machine.connect();
    expect(machine.take("t")).toEqual([]);
    machine.record.cancelPrompt(OWNER, "t", page.waiting()[0]!.id);
    expect(page.waiting()).toEqual([]);
    expect(machine.state.alarmAt()).toBeNull();
  });
});

describe("Hotbed deliveries", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-12-25T12:00:00Z") });
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  async function approvedLink() {
    const cloud = createCloud();
    const machine = await cloud.link("a");
    machine.record.save(machine.environmentId, "thread:reviewed", "1", new ArrayBuffer(1));
    machine.disconnect();
    const origin = "https://d7.semistrict.com";
    const api = origin + "/api/v1";
    const host = parseRequestOrgHost(new URL(origin), cloud.env);
    const send = (path: string, init?: RequestInit) =>
      integrationApi(new Request(path, init), cloud.env, host, null);
    const headers = { Authorization: "Bearer primary", "Content-Type": "application/json" };
    expect((await send(api + "/workload")).status).toBe(401);
    expect(await (await send(api + "/workload", { headers })).json()).toEqual({
      clientId: "https://hotbed.semistrict.com",
      organizationId: "hotbed-org",
    });
    const start = await send(api + "/links", {
      method: "POST",
      headers,
      body: JSON.stringify({ organizationName: "Semistrict Hotbed", requestedBy: "alice" }),
    });
    expect(start.status).toBe(201);
    const { id, approvalUrl, confirmationCode } = (await start.json()) as {
      id: string;
      approvalUrl: string;
      confirmationCode: string;
    };
    expect(confirmationCode).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    const { cookie } = await sealSessionCookie(
      cloud.env,
      {
        userId: OWNER,
        sessionId: "alice",
        orgId: "org",
        orgName: "Alice",
        orgSlug: "alice",
        role: "admin",
        displayName: "Alice",
        githubLogin: "alice",
        email: null,
        avatarUrl: null,
        authProvider: "github",
      },
      true,
    );
    expect((await send(approvalUrl + "wrong", { headers: { cookie } })).status).toBe(404);
    const read = await send(approvalUrl, { headers: { cookie } });
    const html = await read.text();
    expect(html).toContain("Semistrict Hotbed");
    expect(html).toContain("hotbed-org");
    expect(html).toContain("alice");
    const form = html
      .match(/<form\b(?=[^>]*\bmethod="post")[^>]*\baction="([^"]+)"/)?.[1]
      ?.replaceAll("&amp;", "&");
    if (!form) throw new Error("Missing consent form");
    const approve = (from: string, confirm?: string) => {
      const body = new FormData();
      if (confirm !== undefined) body.set("confirm", confirm);
      return send(form, { method: "POST", headers: { Origin: from, cookie }, body });
    };
    expect((await approve("https://other.d7.semistrict.com", confirmationCode)).status).toBe(403);
    // Missing or wrong confirmation is rejected without activating the link.
    expect((await approve(origin)).status).toBe(400);
    expect((await approve(origin, "WRONG-CODE")).status).toBe(400);
    expect((await approve(origin, confirmationCode)).status).toBe(303);
    expect((await approve(origin, confirmationCode)).status).toBe(409);
    const thread = api + "/threads/reviewed";
    const linkHeaders = { ...headers, "D7-Link-Id": id, "Idempotency-Key": "batch" };
    expect(
      (await send(thread, { headers: { ...linkHeaders, Authorization: "Bearer other" } })).status,
    ).toBe(403);
    expect(await (await send(thread, { headers: linkHeaders })).json()).toEqual({
      id: "reviewed",
      environmentId: "env-a",
      url: "https://alice.d7.semistrict.com/env-a/reviewed",
    });
    const enable = (scope: string) =>
      send(form.replace("action=approve", "action=" + scope), {
        method: "POST",
        headers: { Origin: origin, cookie },
      });
    return { cloud, machine, send, thread, linkHeaders, api, headers, id, enable };
  }
  it("binds integration submissions to the consenting administrator and Hotbed organization", async () => {
    const { cloud, machine, send, thread, linkHeaders, api, headers, id, enable } =
      await approvedLink();
    expect((await enable("notifications")).status).toBe(303);
    const post = () =>
      send(thread + "/messages", {
        method: "POST",
        headers: linkHeaders,
        body: JSON.stringify({
          kind: "notice",
          mode: "queue",
          event: "agent_message",
          wake: "always",
          text: "hello",
        }),
      });
    const first = await post();
    expect(first.status).toBe(202);
    const queued = (await first.json()) as { id: string };
    expect(await (await post()).json()).toEqual(queued);
    await cloud.integration.alarm();
    await machine.connect(2);
    await machine.availability(true);
    expect(machine.take("reviewed")).toMatchObject([{ text: "hello" }]);
    await machine.state.background();
    expect(
      await (await send(api + "/deliveries/" + queued.id, { headers: linkHeaders })).json(),
    ).toEqual({ id: queued.id, status: "accepted" });
    expect((await send(api + "/links/" + id, { headers, method: "DELETE" })).status).toBe(200);
    expect((await post()).status).toBe(403);
  });

  it("cancels legacy Hotbed review notices instead of dispatching them", async () => {
    const { cloud, machine, send, thread, linkHeaders } = await approvedLink();
    await machine.connect(2);
    const response = await send(thread + "/messages", {
      method: "POST",
      headers: { ...linkHeaders, "Idempotency-Key": "review:legacy:1" },
      body: JSON.stringify({ kind: "notice", mode: "queue", wake: "always", text: "review" }),
    });
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({
      status: "cancelled",
      reason: "Replaced by native Dockyard 7 Cloud reviews",
    });
    await cloud.integration.alarm();
    expect(machine.deliveries()).toEqual([]);
  });
  it("keeps answers queued on older or busy desktops and validates before dispatch", async () => {
    const { cloud, machine, send, thread, linkHeaders, api, enable } = await approvedLink();
    await machine.connect();
    const question = (wake: string) =>
      send(thread + "/messages", {
        method: "POST",
        headers: { ...linkHeaders, "Idempotency-Key": "question:826:2" },
        body: JSON.stringify({
          kind: "notice",
          mode: "queue",
          event: "question",
          wake,
          text: "An answer arrived",
        }),
      });
    expect((await question("idle")).status).toBe(403);
    expect((await enable("notifications")).status).toBe(303);
    expect((await question("always")).status).toBe(400);
    const response = await question("idle");
    expect(response.status).toBe(202);
    const answer = (await response.json()) as { id: string };
    await cloud.integration.alarm();
    expect(machine.offers()).toEqual([]);
    machine.disconnect();
    await machine.connect(2);
    expect(machine.deliveries()).toEqual([]);
    await machine.availability(false);
    await cloud.pass(5000);
    await cloud.integration.alarm();
    expect(machine.offers()).toHaveLength(2);
    await machine.availability(true);
    expect(machine.deliveries()).toEqual([]);
    expect(await (await question("idle")).json()).toMatchObject({
      id: answer.id,
      status: "queued",
      validationRequired: true,
    });
    const validate = () =>
      send(api + "/deliveries/" + answer.id + "/validate", {
        method: "POST",
        headers: linkHeaders,
      });
    expect((await validate()).status).toBe(200);
    await cloud.integration.alarm();
    await machine.availability(true);
    expect(machine.take("reviewed")).toMatchObject([
      {
        text: "An answer arrived",
        policy: { event: "question" },
        notice: { summary: "Hotbed question" },
      },
    ]);
    await machine.state.background();
    expect(await (await question("idle")).json()).toEqual({ id: answer.id, status: "accepted" });
  });
  it("requires separate consent for watches and returns one launch address on replay", async () => {
    const { cloud, machine, send, linkHeaders, api, enable } = await approvedLink();
    await machine.connect(2);
    const launch = (base: string) =>
      send(api + "/threads", {
        method: "POST",
        headers: { ...linkHeaders, "Idempotency-Key": "watch:1" },
        body: JSON.stringify({
          threadId: "reviewed",
          environmentId: "env-a",
          title: "Fix build",
          text: "Investigate",
          base,
        }),
      });
    expect((await launch("main")).status).toBe(403);
    expect((await enable("launches")).status).toBe(303);
    expect((await launch("../path")).status).toBe(400);
    const launched = await launch("main");
    expect(launched.status).toBe(202);
    const watch = (await launched.json()) as { id: string };
    await cloud.integration.alarm();
    await machine.availability(true);
    cloud.integration.validate(watch.id);
    await cloud.integration.alarm();
    await machine.availability(true);
    expect(machine.take("reviewed")).toMatchObject([{ policy: { event: "launch", base: "main" } }]);
    await machine.state.background();
    expect(await (await launch("main")).json()).toEqual({
      id: watch.id,
      status: "accepted",
      threadId: "d7:launch:" + watch.id,
      environmentId: "env-a",
    });
  });

  it("expires a CI failure waiting for source validation and unblocks the next message", async () => {
    const { cloud, machine, send, linkHeaders, thread, enable } = await approvedLink();
    await enable("notifications");
    const post = async (key: string, fields: object) =>
      send(thread + "/messages", {
        method: "POST",
        headers: { ...linkHeaders, "Idempotency-Key": key },
        body: JSON.stringify({
          kind: "notice",
          mode: "queue",
          text: "failure",
          wake: "always",
          ...fields,
        }),
      });
    const expiresAt = vi.getMockedSystemTime()!.getTime() + 30000;
    const ci = await post("failure", {
      event: "ci_failure",
      pullRequest: { url: "https://github.com/owner/repo/pull/1", headSha: "a".repeat(40) },
      expiresAt,
    });
    expect(ci.status).toBe(202);
    const { id } = (await ci.json()) as { id: string };
    expect((await post("failure", { event: "agent_message" })).status).toBe(409);
    expect((await post("message", { event: "agent_message" })).status).toBe(202);
    await machine.connect(2);
    await cloud.integration.alarm();
    await machine.availability(true);
    expect(cloud.integration.delivery(id, false)).toMatchObject({ validationRequired: true });
    await cloud.pass(30001);
    await cloud.integration.alarm();
    expect(cloud.integration.delivery(id, false)).toMatchObject({ status: "failed" });
    await cloud.integration.alarm();
    await machine.availability(true);
    expect(machine.take("reviewed")).toMatchObject([{ policy: { event: "agent_message" } }]);
    await machine.state.background();
  });

  it("cancels legacy Hotbed memory notices instead of dispatching them", async () => {
    const { cloud, machine, send, linkHeaders, thread, enable } = await approvedLink();
    await enable("notifications");
    await machine.connect(2);
    const response = await send(thread + "/messages", {
      method: "POST",
      headers: { ...linkHeaders, "Idempotency-Key": "memory:legacy:1" },
      body: JSON.stringify({
        kind: "notice",
        mode: "queue",
        event: "memory",
        wake: "running",
        runId: "run-1",
        text: "legacy hotbed memory",
      }),
    });
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({
      status: "cancelled",
      reason: "Replaced by native Dockyard 7 Cloud memories",
    });
    await cloud.integration.alarm();
    expect(machine.deliveries()).toEqual([]);
  });

  const address = { threadId: "reviewed" };
  const agentPolicy = { event: "agent_message" } as const;
  async function linked() {
    const cloud = createCloud();
    const machine = await cloud.link("a");
    machine.record.save(machine.environmentId, "thread:reviewed", "1", new ArrayBuffer(1));
    machine.disconnect();
    const link = cloud.integration;
    link.propose("link", "hotbed-org", "proof");
    expect(
      link.approve("wrong", { orgId: "org", owner: OWNER }, { confirmText: "hotbed-org" }),
    ).toBe("conflict");
    expect(link.approve("proof", { orgId: "org", owner: OWNER })).toBe("invalid_confirmation");
    expect(
      link.approve("proof", { orgId: "org", owner: OWNER }, { confirmText: "hotbed-org" }),
    ).toBe("approved");
    expect(
      link.approve("proof", { orgId: "other", owner: "other" }, { confirmText: "hotbed-org" }),
    ).toBe("conflict");
    link.enable({ owner: OWNER, orgId: "org" }, "notifications");
    const result = await link.submit("batch", address, "notice", agentPolicy);
    if (typeof result === "number") throw new Error("Notice rejected " + result);
    await link.alarm();
    return { cloud, link, machine, id: result.id };
  }

  it("requires fresh confirmation after sleep and drops a superseded answer before dispatch", async () => {
    const { link, machine, cloud, id } = await linked();
    link.delivery(id, true);
    const answer = await link.submit("question", address, "answer", { event: "question" });
    if (typeof answer === "number") throw new Error("Question rejected");
    await link.alarm();
    await machine.connect(2);
    await machine.availability(true);
    link.validate(answer.id);
    await link.alarm();
    await cloud.pass(31000);
    await machine.availability(true);
    expect(link.delivery(answer.id, false)).toMatchObject({ validationRequired: true });
    expect(link.delivery(answer.id, true)).toMatchObject({ status: "cancelled" });
    expect(link.validate(answer.id)).toMatchObject({ status: "cancelled" });
    expect(machine.deliveries()).toEqual([]);
  });
  it("keeps the receipt across HTTP retries, lost acknowledgements and later batches", async () => {
    const { machine, link, id } = await linked();
    expect(await link.submit("batch", address, "different", agentPolicy)).toBe(409);
    expect(await link.submit("batch", address, "notice", agentPolicy)).toEqual({
      id,
      status: "queued",
    });
    await link.submit("next", address, "next notice", agentPolicy);
    await machine.connect(2);
    await machine.availability(true);
    const first = machine.deliveries();
    expect(first).toMatchObject([
      { text: "notice", policy: { event: "agent_message" }, mode: "queue" },
    ]);
    expect(link.delivery(id, true)).toBe(409);
    machine.disconnect();
    await machine.connect(2);
    await machine.availability(true);
    expect(machine.take("reviewed")).toEqual(first);
    await machine.state.background();
    expect(await link.submit("batch", address, "notice", agentPolicy)).toEqual({
      id,
      status: "accepted",
    });
    await link.alarm();
    await machine.availability(true);
    await machine.state.background();
    expect(machine.take("reviewed")).toMatchObject([{ text: "next notice" }]);
    await machine.state.background();
  });

  it.each(["cancel", "revoke", "lose access"])(
    "never dispatches waiting notices after %s",
    async (action) => {
      const { machine, link, id, cloud } = await linked();
      if (action === "cancel") expect(link.delivery(id, true)).toEqual({ id, status: "cancelled" });
      if (action === "revoke") link.revoke();
      if (action === "lose access") cloud.removeAdmin();
      await machine.connect(2);
      await machine.availability(true);
      expect(machine.deliveries()).toEqual([]);
      expect(link.delivery(id, false)).toMatchObject({
        status: action === "lose access" ? "failed" : "cancelled",
      });
    },
  );

  it("limits team consent to the administrator’s threads within the team", async () => {
    const cloud = createCloud();
    const team = cloud.org("team");
    const machine = await cloud.link("a");
    machine.record.save(machine.environmentId, "thread:reviewed", "1", new ArrayBuffer(1));
    machine.disconnect();
    const link = cloud.integration;
    link.propose("link", "hotbed-org", "proof");
    expect(
      link.approve("proof", { orgId: "team", owner: OWNER }, { confirmText: "hotbed-org" }),
    ).toBe("approved");
    link.enable({ owner: OWNER, orgId: "team" }, "notifications");
    expect(await link.submit("batch", address, "notice", agentPolicy)).toBe(403);
    team.linked.push("reviewed");
    expect(await link.submit("batch", address, "notice", agentPolicy)).toMatchObject({
      status: "queued",
    });
    await link.alarm();
    team.linked.length = 0;
    await machine.connect(2);
    await machine.availability(true);
    expect(machine.deliveries()).toEqual([]);
  });

  it("releases a waiting notice if the desktop was unlinked while offline", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { link, machine, id } = await linked();
      await machine.record.revoke(OWNER);
      vi.setSystemTime(Date.now() + 6 * HOUR);
      await link.alarm();
      expect(link.delivery(id, false)).toMatchObject({ status: "failed" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses ambiguous addresses and follows a confirmed move under the same delivery id", async () => {
    const { machine, link, id, cloud } = await linked();
    const other = await cloud.link("b");
    other.disconnect();
    await other.connect(2);
    other.record.save(other.environmentId, "thread:reviewed", "1", new ArrayBuffer(1));
    expect(await link.submit("collision", address, "new", agentPolicy)).toBe(409);
    await machine.connect(2);
    await machine.availability(true);
    const [original] = machine.take("reviewed", {
      environmentId: other.environmentId,
      threadId: ThreadId.make("reviewed"),
    });
    await machine.state.background();
    await link.alarm();
    await other.availability(true);
    await other.state.background();
    expect(other.take("reviewed")).toEqual([original]);
    await other.state.background();
    expect(link.delivery(id, false)).toEqual({ id, status: "accepted" });
  });

  it("syncs workstream watch holds to protocol v4 machines, hides them from older machines, and scopes Stop releases by generation", async () => {
    const cloud = createCloud();
    const org = cloud.org("org");
    const hold = buildWorkstreamWatchHold({
      workstreamId: "ws_sync",
      holdGen: "gen1",
      title: "Falsim coverage",
      ongoing: true,
      filterThreadIds: ["t1", "t2"],
      openedAt: "2026-01-01T00:00:00.000Z",
    });
    org.watchHolds.push({ threadId: "watcher", hold });

    const machine = await cloud.link("a");
    // Older protocol v3 machines never see workstream holds in welcome or sync-holds.
    await machine.connect(3);
    expect(machine.welcome().syncHolds).toBeUndefined();
    expect(machine.welcome().holds).toEqual([]);
    expect(machine.frames().some((frame) => frame.type === "sync-holds")).toBe(false);

    // Protocol v4 machines receive cached syncHolds + seq on welcome and live sync-holds updates.
    await machine.connect(4);
    expect(machine.welcome().syncHolds).toEqual([
      { threadId: ThreadId.make("watcher"), holds: [hold] },
    ]);
    expect(machine.welcome().syncHoldsSeq).toBeGreaterThan(0);
    expect(machine.welcome().holds).toEqual([
      { threadId: ThreadId.make("watcher"), holdIds: [hold.id] },
    ]);

    const updatedHold = buildWorkstreamWatchHold({
      workstreamId: "ws_sync",
      holdGen: "gen1",
      title: "Falsim coverage",
      ongoing: true,
      openedAt: "2026-01-01T00:00:00.000Z",
    });
    org.watchHolds = [{ threadId: "watcher", hold: updatedHold }];
    const syncResult = await machine.record.workstreamWatchesChanged(OWNER, "a");
    expect(syncResult).toEqual({
      ok: true,
      seq: expect.any(Number),
      holds: [{ threadId: "watcher", holds: [updatedHold] }],
    });
    const syncFrame = machine.frames().findLast((frame) => frame.type === "sync-holds");
    expect(syncFrame).toMatchObject({
      type: "sync-holds",
      seq: syncResult.ok ? syncResult.seq : -1,
      holds: [{ threadId: ThreadId.make("watcher"), holds: [updatedHold] }],
    });

    // A failed refresh reports { ok: false, retry: false } (MachineDO owns its own refresh retry) instead of a stale sequence.
    org.reachable = false;
    expect(await machine.record.workstreamWatchesChanged(OWNER, "a")).toEqual({
      ok: false,
      retry: false,
    });

    // Releasing a watch hold also recalls queued wakes tagged with that hold generation.
    machine.record.queueWorkstreamNotice(OWNER, "ws_other", {
      id: "workstream-watch:ws_other:in-flight",
      threadId: ThreadId.make("watcher"),
      mode: "auto",
      text: "Unrelated in-flight notice",
    });
    machine.record.queueWorkstreamNotice(OWNER, "ws_sync", {
      id: "workstream-watch:ws_sync:queued-1",
      threadId: ThreadId.make("watcher"),
      mode: "auto",
      holdId: updatedHold.id,
      text: "Update from stopped watch",
    });
    machine.release("watcher", hold.id);
    await machine.state.background();
    expect(machine.take("watcher").map((delivery) => delivery.id)).toEqual([
      "workstream-watch:ws_other:in-flight",
    ]);
    expect(machine.deliveries().map((delivery) => delivery.id)).not.toContain(
      "workstream-watch:ws_sync:queued-1",
    );
    const holdGen2 = buildWorkstreamWatchHold({
      workstreamId: "ws_sync",
      holdGen: "gen2",
      title: "Falsim coverage",
      ongoing: true,
      openedAt: "2026-01-02T00:00:00.000Z",
    });
    org.watchHolds = [{ threadId: "watcher", hold: holdGen2 }];
    org.reachable = true;
    await machine.record.workstreamWatchesChanged(OWNER, "a");
    expect(org.releasedWatchHolds).toEqual([
      {
        workstreamId: "ws_sync",
        owner: OWNER,
        machineId: "a",
        threadId: "watcher",
        holdGen: "gen1",
      },
    ]);
    expect(org.watchHolds).toEqual([{ threadId: "watcher", hold: holdGen2 }]);
  });
});
