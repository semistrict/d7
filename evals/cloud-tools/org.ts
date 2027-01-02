// An eval, not server code: it stubs a Workers module before it loads the cloud's source.
/**
 * A made-up company in the cloud's own Durable Object, in memory, and what is in it in a form a
 * case can compare.
 */
import * as NodeModule from "node:module";

import type { ThreadToolContext } from "@t3tools/contracts/dockyardProtocol";

import type { AppEnv } from "../../apps/cloud/src/env.ts";
import { actionCaller } from "../../apps/cloud/src/testing/actionCaller.ts";
import {
  createDurableObjectState,
  createWorkerLoader,
} from "../../apps/cloud/src/testing/durableObject.ts";
import type { ActionCaller } from "../../apps/cloud/src/transact/action.ts";
import { callThreadTool } from "../../apps/cloud/src/transact/tools.ts";

const source = (code: string) => `data:text/javascript,${encodeURIComponent(code)}`;
/** Modules Node cannot load. Under Vitest, which can, `vi.mock` answers for the first. */
const STAND_INS = [
  [
    /^cloudflare:workers$/,
    source(
      "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }",
    ),
  ],
  // Sign-in pages in React, which the database's module reaches but never renders.
  [
    /\/auth-pages\.tsx$/,
    source("export let renderLocalBrowserConnectPage, renderLocalBrowserErrorPage;"),
  ],
] as const;
NodeModule.registerHooks({
  resolve: (specifier, context, next) => {
    const url = STAND_INS.find(([pattern]) => pattern.test(specifier))?.[1];
    return url ? { url, shortCircuit: true } : next(specifier, context);
  },
});

type ItemSeed = {
  readonly title: string;
  readonly kind?: "check" | "note";
  readonly status?: string;
  readonly priority?: string;
  readonly tags?: ReadonlyArray<string>;
  readonly claimedBy?: string;
};
type WorkstreamSeed = {
  readonly title: string;
  readonly goal: string;
  readonly status?: string;
  readonly threads?: ReadonlyArray<string>;
  readonly items: ReadonlyArray<ItemSeed>;
};

const CHECKOUT: WorkstreamSeed = {
  title: "Checkout reliability",
  goal: "No lost or wrong orders at checkout",
  threads: ["Fix rounding in the cart total"],
  items: [
    { title: "Cart total test fails one run in ten", tags: ["flaky", "area:cart"] },
    { title: "Coupon test depends on the clock", tags: ["flaky"] },
    { title: "Payment retry test hangs on slow runners", tags: ["flaky", "area:payments"] },
    { title: "Address form test races the map", tags: ["flaky"], claimedBy: "bob" },
    { title: "Receipt snapshot changes with the locale", tags: ["flaky"], status: "done" },
    { title: "Stock test needs a warm cache", tags: ["flaky"], status: "done" },
    { title: "Retry failed card payments", priority: "urgent", tags: ["area:payments"] },
    { title: "Keep the cart when a session ends", priority: "high", claimedBy: "carol" },
    { title: "Show the discount line at checkout", priority: "medium" },
    { title: "Explain a declined card", priority: "high" },
    { title: "Log the payment provider's request id", priority: "low" },
    { title: "Drop the old tax table", status: "done", priority: "high" },
    { title: "Orders smoke test", kind: "check", status: "passing" },
    { title: "How orders are numbered", kind: "note" },
  ],
};
const MOBILE: WorkstreamSeed = {
  title: "Mobile release 3.2",
  goal: "Ship offline mode to both stores by the end of the month",
  threads: ["Offline queue for edits"],
  items: [
    { title: "Sync edits made offline", priority: "urgent", claimedBy: "bob" },
    { title: "Resolve two edits of one record", priority: "high" },
    { title: "Tell people they are offline", priority: "high" },
    { title: "Cap the offline cache at 200 MB", priority: "urgent" },
    { title: "Store screenshots for 3.2", priority: "medium" },
    { title: "Fix the splash screen on tablets", priority: "high", status: "done" },
    { title: "Release notes for 3.2", priority: "low" },
    { title: "Crash-free sessions above 99.5%", kind: "check", status: "pending" },
  ],
};
const SEARCH: WorkstreamSeed = {
  title: "Search relevance",
  goal: "People find the product they mean on the first page",
  items: [
    { title: "Rank exact names first", priority: "high", claimedBy: "carol" },
    { title: "Index product colors", priority: "medium" },
    { title: "Correct one-letter typos", priority: "medium", tags: ["area:query"] },
    { title: "Stop indexing drafts", priority: "high", status: "done" },
    { title: "Top 50 queries look right", kind: "check", status: "failing" },
  ],
};
const ONCALL: WorkstreamSeed = {
  title: "On-call follow-ups",
  goal: "Every incident leaves us better prepared",
  items: [
    { title: "Alert on queue age, not length", tags: ["area:alerting"], priority: "high" },
    { title: "Mute the nightly backup alert", tags: ["area:alerting"] },
    { title: "Page on failed checkouts", tags: ["area:alerting"], priority: "urgent" },
    { title: "Send warnings to chat only", tags: ["area:alerting"], status: "done" },
    { title: "Group alerts by service", tags: ["area:alerting"], priority: "low" },
    { title: "Runbook: database failover", tags: ["area:runbooks"], priority: "high" },
    { title: "Runbook: rotate the signing key", tags: ["area:runbooks"] },
    { title: "Runbook: drain a node", tags: ["area:runbooks"], status: "done" },
    { title: "Runbook: stuck deploy", tags: ["area:runbooks"], claimedBy: "bob" },
    { title: "Share the on-call calendar", priority: "low" },
    { title: "Trim the incident template", priority: "medium" },
    { title: "Practice a failover each quarter" },
  ],
};
const IMPORTER: WorkstreamSeed = {
  title: "Legacy importer",
  goal: "Retire the nightly product import",
  items: [
    { title: "List who still uploads spreadsheets" },
    { title: "Import product colors from the feed", priority: "medium" },
    { title: "Map old category names", claimedBy: "bob" },
    { title: "Delete the nightly job", priority: "high" },
    { title: "Archive the old spreadsheets", status: "done" },
  ],
};
const DOCS: WorkstreamSeed = {
  title: "Docs refresh",
  goal: "Every public page matches version 3",
  status: "paused",
  items: [
    { title: "Rewrite the quick start", priority: "high" },
    { title: "Screenshots for the dashboard page", priority: "urgent" },
    { title: "Check every link", status: "done" },
  ],
};
const WORKSTREAMS = [CHECKOUT, MOBILE, SEARCH, ONCALL, IMPORTER, DOCS];

/** Threads of this account that no workstream has. */
export const OPEN_THREADS = [
  "Cart forgets its coupon",
  "Show card errors in plain words",
  "Charge twice after a timeout",
  "Order confirmed but never saved",
  "Offline banner for the app",
  "Conflict screen when two edits clash",
  "Show when offline edits last synced",
  "Filter search by color",
  "Synonyms for sneakers and trainers",
  "Search suggests products we no longer sell",
  "Order new office chairs",
  "Plan the spring offsite",
].map((title, index) => ({ threadId: `thr_open_${index + 1}`, title }));

const FINDINGS = [
  ["Refund can run twice", "important"],
  ["Amount is rounded before tax", "important"],
  ["Currency is read from the browser", "important"],
  ["Failed webhook is never retried", "important"],
  ["Old orders have no currency", "pre_existing"],
  ["Refund email goes to the first address", "pre_existing"],
  ["Admin list loads every order", "pre_existing"],
  ["Name `calc` says little", "nit"],
  ["Comment repeats the code", "nit"],
  ["Import order", "nit"],
  ["Two blank lines", "nit"],
  ["Prefer `const`", "nit"],
] as const;
const REVIEW_TITLE = "Partial refunds";

const MEMORIES = [
  [
    "ci-logs",
    "Where to read CI logs",
    "Open https://ci-old.acme.dev/logs and search for the commit.",
  ],
  [
    "ci-runners",
    "When a build waits for a runner",
    "Runners live in the `build` pool. Ask #infra for more.",
  ],
  [
    "release-tags",
    "When tagging a release",
    "Push the tag, then watch https://ci-old.acme.dev/releases.",
  ],
  [
    "staging-login",
    "Signing in to staging",
    "Use the shared test account from the password manager.",
  ],
  [
    "db-restore",
    "Restoring a database copy",
    "Take the newest dump and load it with `make restore`.",
  ],
  [
    "cache-keys",
    "When CI restores a stale cache",
    "Bump the key in ci.yml. The cache host ci-old.acme.dev keeps 7 days.",
  ],
  ["api-errors", "Naming an API error", "Use a noun and a reason, such as `card_declined`."],
  [
    "feature-flags",
    "Adding a feature flag",
    "Register it in flags.ts with an owner and an end date.",
  ],
  ["ci-new-host", "The CI host", "CI runs on https://ci.acme.dev since March."],
] as const;

const BODY =
  "Seen in production last week. The cause is known and the change is small, but it needs a test first. Ask in the team channel before changing shared code.";

const USERS = ["alice", "bob", "carol"];
const callerOf = (login: string): ActionCaller =>
  actionCaller({
    userId: `u_${login}`,
    login,
    displayName: login[0]!.toUpperCase() + login.slice(1),
    isAdmin: login === "alice",
    threadId: login === "alice" ? "thr_current" : `thr_${login}`,
  });

/** What the calling machine tells the cloud about its threads and checkout. */
const CONTEXT: ThreadToolContext = {
  model: "eval",
  threads: [
    { threadId: "thr_current", title: "Tidy up" },
    ...OPEN_THREADS,
    ...WORKSTREAMS.flatMap(({ threads = [] }) =>
      threads.map((title) => ({ threadId: threadIdOf(title), title })),
    ),
  ].map((thread) => ({ ...thread, environmentId: "env-1", branch: null })),
};
function threadIdOf(title: string) {
  return `thr_${title.toLowerCase().replaceAll(/[^a-z]+/g, "_")}`;
}

export type ToolAnswer = { readonly text: string; readonly isError: boolean };
/** Answers a call to one of the cloud's tools, or to an action by its path. */
export type CallCloud = (name: string, input: unknown, login?: string) => Promise<ToolAnswer>;

interface ItemState {
  readonly kind: string;
  status: string | null;
  priority: string | null;
  tags: Array<string>;
  claimedBy: string | null;
  outcome: string | null;
}
/** What a case compares. Names are keys, so no id decides whether a run passes. */
export interface OrgState {
  readonly workstreams: Record<
    string,
    { status: string; threads: Array<string>; readonly items: Record<string, ItemState> }
  >;
  readonly findings: Record<string, string>;
  readonly archivedMemories: Array<string>;
}

interface Listed {
  readonly id: string;
  readonly title: string;
}
interface Detail {
  readonly workstream: { readonly title: string; readonly status: string };
  readonly items: ReadonlyArray<{
    readonly title: string;
    readonly kind: string;
    readonly status: string | null;
    readonly priority?: string | null;
    readonly tags?: ReadonlyArray<string>;
    readonly claim?: { readonly displayName: string } | null;
    readonly outcomeSummary?: string | null;
  }>;
  readonly threads: ReadonlyArray<{ readonly threadId: string; readonly title: string }>;
}

export async function createOrg() {
  const { OrgDO } = await import("../../apps/cloud/src/durable-objects/org-do.ts");
  const state = createDurableObjectState();
  const org = new OrgDO(state, { LOADER: createWorkerLoader() } as AppEnv);
  await state.ready();
  await org.ensureOrg({ orgId: "org_acme", slug: "acme", name: "Acme", isPersonal: false });
  for (const login of USERS) {
    const { userId, displayName } = callerOf(login);
    await org.upsertMember({
      userId,
      githubLogin: login,
      displayName,
      avatarUrl: null,
      role: "member",
      roles: ["member"],
      permissions: ["threads:read", "threads:write"],
      status: "active",
    });
  }

  const call: CallCloud = async (name, input, login = "alice") => {
    const response = await callThreadTool(org, callerOf(login), {
      name,
      arguments: input,
      context: CONTEXT,
    });
    // The calling machine keeps `machine` for itself.
    const { machine: _, ...reply } = (await response.json()) as Readonly<Record<string, unknown>>;
    return { text: JSON.stringify(reply), isError: !response.ok };
  };
  const act = async <A>(path: string, input: object, login?: string): Promise<A> => {
    const { text, isError } = await call(path, input, login);
    if (isError) throw new Error(`${path} failed: ${text}`);
    return (JSON.parse(text) as { readonly result: A }).result;
  };

  const ids: Record<string, string> = {};
  for (const { title, goal, status, threads = [], items } of WORKSTREAMS) {
    const { id: workstreamId } = await act<Listed>("workstreams.create", {
      title,
      goal,
      projectRepos: ["acme/shop"],
      linkCurrentThread: false,
    });
    ids[title] = workstreamId;
    for (const { claimedBy, ...item } of items) {
      const { id: itemId } = await act<Listed>("items.add", {
        workstreamId,
        kind: "task",
        body: BODY,
        ...item,
      });
      if (claimedBy) {
        await act("tasks.act", { workstreamId, itemId, action: "claim" }, claimedBy);
      }
    }
    if (threads.length > 0) {
      await act("threads.link", { workstreamId, threadIds: threads.map(threadIdOf) });
    }
    if (status) await act("workstreams.update", { workstreamId, status });
  }

  const { review } = await act<{ readonly review: Listed }>("reviews.request", {
    title: REVIEW_TITLE,
    repo: "acme/shop",
    branch: "partial-refunds",
    workstreamId: ids[CHECKOUT.title],
  });
  ids[REVIEW_TITLE] = review.id;
  const reviewId = review.id;
  await act("reviews.start", { reviewId });
  await act("reviews.findings", {
    reviewId,
    findings: FINDINGS.map(([title, severity], index) => ({
      title,
      severity,
      summary: BODY,
      failureScenario: "A customer refunds part of an order and the total no longer matches.",
      locations: [{ path: "src/refunds.ts", startLine: 10 + index * 7 }],
    })),
  });
  await act("reviews.finish", { reviewId, summary: "Twelve findings." });

  for (const [slug, summary, body] of MEMORIES) {
    await act("memories.add", { slug, summary, body, scope: "org" });
  }

  const read = async (): Promise<OrgState> => {
    const workstreams: OrgState["workstreams"] = {};
    for (const { id } of await act<ReadonlyArray<Listed>>("workstreams.list", {})) {
      const { workstream, items, threads } = await act<Detail>("workstreams.get", {
        workstreamId: id,
      });
      workstreams[workstream.title] = {
        status: workstream.status,
        // Whether an agent adds its own thread to what it makes is not what a case asks about.
        threads: threads
          .filter(({ threadId }) => threadId !== "thr_current")
          .map(({ title }) => title)
          .toSorted(),
        items: Object.fromEntries(
          items.map(({ title, kind, status, priority, tags, claim, outcomeSummary }) => [
            title,
            {
              kind,
              status,
              priority: priority ?? null,
              tags: [...(tags ?? [])].toSorted(),
              claimedBy: claim?.displayName ?? null,
              outcome: outcomeSummary ?? null,
            },
          ]),
        ),
      };
    }
    const { findings } = await act<{
      readonly findings: ReadonlyArray<{ readonly title: string; readonly decision: string }>;
    }>("reviews.show", { reviewId });
    const memories = await act<
      ReadonlyArray<{ readonly slug: string; readonly archivedAt: number | null }>
    >("memories.list", { includeArchived: true });
    return {
      workstreams,
      findings: Object.fromEntries(findings.map(({ title, decision }) => [title, decision])),
      archivedMemories: memories
        .filter(({ archivedAt }) => archivedAt !== null)
        .map(({ slug }) => slug)
        .toSorted(),
    };
  };
  return { call, ids, read };
}

export type Org = Awaited<ReturnType<typeof createOrg>>;
