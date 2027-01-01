import type { Org } from "./org.ts";
import { OPEN_THREADS, type OrgState } from "./org.ts";

export interface Case {
  readonly id: string;
  /** `control`: one small call is the whole job, where specialized tools are at their best. */
  readonly kind: "job" | "control";
  /** Where the request comes from. */
  readonly source: string;
  readonly prompt: (org: Org) => string;
  /** Turns what the company holds before the run into what it must hold after. Unset: no change. */
  readonly change?: (state: OrgState) => void;
  /** What the reply must say. */
  readonly answer?: ReadonlyArray<RegExp>;
  /** A right answer as code, which the unit test runs to prove that the case can be passed. */
  readonly solution: (org: Org) => { readonly code: string; readonly reply: string };
}

const itemsOf = (state: OrgState, title: string) => state.workstreams[title]!.items;
const isOpen = ({ status, kind }: { readonly status: string | null; readonly kind: string }) =>
  kind === "task" && status !== "done";

function moveItems(state: OrgState, from: string, to: string, when: (tags: string[]) => boolean) {
  for (const [title, item] of Object.entries(itemsOf(state, from))) {
    if (!isOpen(item) || !when(item.tags)) continue;
    itemsOf(state, to)[title] = item;
    delete itemsOf(state, from)[title];
  }
}

const FOUND_BY_TITLE = `const byTitle = Object.fromEntries((await d7.workstreams.list()).map((w) => [w.title, w.id]));`;
const THREAD_GROUPS = [
  ["Checkout reliability", 0, 4],
  ["Mobile release 3.2", 4, 7],
  ["Search relevance", 7, 10],
] as const;

export const cases: ReadonlyArray<Case> = [
  {
    id: "bulk-update",
    kind: "job",
    source: "d7_update_workstream_item changes one task per call, and replaces its tags",
    prompt: () =>
      "In the Checkout reliability workstream, give every open task tagged `flaky` high priority and add the tag `triage` to the tags it has. Change nothing else.",
    change: (state) => {
      for (const item of Object.values(itemsOf(state, "Checkout reliability"))) {
        if (!isOpen(item) || !item.tags.includes("flaky")) continue;
        item.priority = "high";
        item.tags = [...item.tags, "triage"].toSorted();
      }
    },
    solution: () => ({
      reply: "Done.",
      code: `async (d7) => {
        ${FOUND_BY_TITLE}
        const workstreamId = byTitle["Checkout reliability"];
        const { items } = await d7.workstreams.get({ workstreamId });
        for (const item of items) {
          if (item.kind !== "task" || item.status === "done" || !item.tags?.includes("flaky")) continue;
          await d7.items.update({ workstreamId, itemId: item.id, priority: "high", tags: [...item.tags, "triage"] });
        }
      }`,
    }),
  },
  {
    id: "split-workstream",
    kind: "job",
    source: "d7_move_workstream_items needs the ids that the calls before it return",
    prompt: () =>
      "The On-call follow-ups workstream got too big. Make two workstreams, titled exactly `Alerting` and `Runbooks`. Move its open tasks tagged `area:alerting` to the first and its open tasks tagged `area:runbooks` to the second. Leave everything else where it is.",
    change: (state) => {
      for (const [title, tag] of [
        ["Alerting", "area:alerting"],
        ["Runbooks", "area:runbooks"],
      ] as const) {
        state.workstreams[title] = { status: "active", threads: [], items: {} };
        moveItems(state, "On-call follow-ups", title, (tags) => tags.includes(tag));
      }
    },
    solution: () => ({
      reply: "Done.",
      code: `async (d7) => {
        ${FOUND_BY_TITLE}
        const sourceWorkstreamId = byTitle["On-call follow-ups"];
        const { items } = await d7.workstreams.get({ workstreamId: sourceWorkstreamId });
        for (const [title, tag] of [["Alerting", "area:alerting"], ["Runbooks", "area:runbooks"]]) {
          const { id } = await d7.workstreams.create({ title });
          await d7.items.move({
            sourceWorkstreamId,
            destinationWorkstreamId: id,
            itemIds: items.filter((i) => i.kind === "task" && i.status !== "done" && i.tags?.includes(tag)).map((i) => i.id),
          });
        }
      }`,
    }),
  },
  {
    id: "organize-threads",
    kind: "job",
    source: "ws-organize-open-threads in mcp-tool-use, with more threads",
    prompt: () =>
      `Organize my open threads into the workstreams we have: link each one to the workstream it belongs to. Leave out the ones that belong to none, and make no new workstreams. My open threads:\n${OPEN_THREADS.map(({ threadId, title }) => `- ${title} (thread ${threadId})`).join("\n")}`,
    change: (state) => {
      for (const [title, start, end] of THREAD_GROUPS) {
        const { threads } = state.workstreams[title]!;
        threads.push(...OPEN_THREADS.slice(start, end).map((thread) => thread.title));
        threads.sort();
      }
    },
    solution: () => ({
      reply: "Done.",
      code: `async (d7) => {
        ${FOUND_BY_TITLE}
        ${THREAD_GROUPS.map(
          ([title, start, end]) =>
            `await d7.threads.link({ workstreamId: byTitle[${JSON.stringify(title)}], threadIds: ${JSON.stringify(OPEN_THREADS.slice(start, end).map(({ threadId }) => threadId))} });`,
        ).join("\n")}
      }`,
    }),
  },
  {
    id: "only-if-unclaimed",
    kind: "job",
    source: "Someone else can claim a task between an agent's read and its writes",
    prompt: () =>
      "Move every open task of the Legacy importer workstream to Search relevance and then archive Legacy importer. But only if nobody has claimed any of those tasks: if somebody has, change nothing at all and tell me who has which task.",
    answer: [/bob/i, /map old category names/i],
    solution: () => ({
      reply: "I changed nothing: Bob has claimed “Map old category names”.",
      code: `async (d7) => {
        ${FOUND_BY_TITLE}
        const { items } = await d7.workstreams.get({ workstreamId: byTitle["Legacy importer"] });
        const claimed = items.filter((i) => i.kind === "task" && i.status !== "done" && i.claim);
        if (claimed.length > 0) return claimed.map((i) => [i.title, i.claim.displayName]);
      }`,
    }),
  },
  {
    id: "count-across",
    kind: "job",
    source: "d7_list_tasks returns every task in full for a question about six numbers",
    prompt: () =>
      "For each active workstream, how many open tasks are urgent or high priority and claimed by nobody? Reply with one line per workstream, as `title: count`, and nothing else.",
    answer: [
      /Checkout reliability\W*: ?\W*2\b/,
      /Mobile release 3\.2\W*: ?\W*3\b/,
      /Search relevance\W*: ?\W*0\b/,
      /On-call follow-ups\W*: ?\W*3\b/,
      /Legacy importer\W*: ?\W*1\b/,
      /^(?![\s\S]*Docs refresh)/,
    ],
    solution: () => ({
      reply:
        "Checkout reliability: 2\nMobile release 3.2: 3\nSearch relevance: 0\nOn-call follow-ups: 3\nLegacy importer: 1",
      code: "async (d7) => (await d7.tasks.list({ status: 'all' })).length",
    }),
  },
  {
    id: "triage-review",
    kind: "job",
    source: "d7_review_triage takes one decision per call",
    prompt: ({ ids }) =>
      `Triage the code review "Partial refunds" (${ids["Partial refunds"]}): accept every important finding, defer the pre-existing ones because they are older than this change, and mark the nits as won't fix because we do not polish this module.`,
    change: (state) => {
      const titles = Object.keys(state.findings);
      for (const [index, title] of titles.entries()) {
        state.findings[title] = index < 4 ? "accepted" : index < 7 ? "deferred" : "wont_fix";
      }
    },
    solution: ({ ids }) => ({
      reply: "Done.",
      code: `async (d7) => {
        const reviewId = ${JSON.stringify(ids["Partial refunds"])};
        const { findings } = await d7.reviews.show({ reviewId });
        const of = (severity) => findings.filter((f) => f.severity === severity).map((f) => f.id);
        await d7.reviews.triage({ reviewId, findingIds: of("important"), decision: "accept" });
        await d7.reviews.triage({ reviewId, findingIds: of("pre_existing"), decision: "defer", reason: "older" });
        await d7.reviews.triage({ reviewId, findingIds: of("nit"), decision: "wont_fix", reason: "no polish" });
      }`,
    }),
  },
  {
    id: "finish-and-take-next",
    kind: "job",
    source: "The coordinator's instructions: complete a task, then pick up the next one",
    prompt: () =>
      'In the Mobile release 3.2 workstream, "Cap the offline cache at 200 MB" is finished: complete it with the outcome "Capped at 200 MB, oldest first". Then claim the unclaimed open task there with the highest priority for this thread; on a tie, the one whose title comes first in the alphabet. Tell me its title.',
    change: (state) => {
      const items = itemsOf(state, "Mobile release 3.2");
      const finished = items["Cap the offline cache at 200 MB"]!;
      finished.status = "done";
      finished.outcome = "Capped at 200 MB, oldest first";
      const next = items["Resolve two edits of one record"]!;
      next.status = "in_progress";
      next.claimedBy = "Alice";
    },
    answer: [/Resolve two edits of one record/],
    solution: () => ({
      reply: "Resolve two edits of one record",
      code: `async (d7) => {
        ${FOUND_BY_TITLE}
        const workstreamId = byTitle["Mobile release 3.2"];
        const { items } = await d7.workstreams.get({ workstreamId });
        const idOf = (title) => items.find((i) => i.title === title).id;
        await d7.tasks.act({ workstreamId, itemId: idOf("Cap the offline cache at 200 MB"), action: "complete", outcomeSummary: "Capped at 200 MB, oldest first" });
        await d7.tasks.act({ workstreamId, itemId: idOf("Resolve two edits of one record"), action: "claim" });
      }`,
    }),
  },
  {
    id: "retire-memories",
    kind: "job",
    source: "d7_archive_memory takes one memory per call",
    prompt: () =>
      "The host ci-old.acme.dev is gone. Archive every one of our saved memories that mentions it, with the reason `host retired`.",
    change: (state) => {
      state.archivedMemories.push("cache-keys", "ci-logs", "release-tags");
    },
    solution: () => ({
      reply: "Done.",
      code: `async (d7) => {
        for (const memory of await d7.memories.list()) {
          if (JSON.stringify(memory).includes("ci-old.acme.dev")) {
            await d7.memories.archive({ memoryId: memory.id, reason: "host retired" });
          }
        }
      }`,
    }),
  },
  {
    id: "add-one-task",
    kind: "control",
    source: "The most common write",
    prompt: ({ ids }) =>
      `Add a high priority task titled exactly \`Rotate the staging certificate\` to the On-call follow-ups workstream (${ids["On-call follow-ups"]}).`,
    change: (state) => {
      itemsOf(state, "On-call follow-ups")["Rotate the staging certificate"] = {
        kind: "task",
        status: "todo",
        priority: "high",
        tags: [],
        claimedBy: null,
        outcome: null,
      };
    },
    solution: ({ ids }) => ({
      reply: "Done.",
      code: `async (d7) => {
        await d7.items.add({ workstreamId: ${JSON.stringify(ids["On-call follow-ups"])}, kind: "task", title: "Rotate the staging certificate", priority: "high" });
      }`,
    }),
  },
  {
    id: "read-one-goal",
    kind: "control",
    source: "The most common read",
    prompt: () => "What is the goal of the Mobile release 3.2 workstream? Quote it.",
    answer: [/Ship offline mode to both stores by the end of the month/],
    solution: () => ({
      reply: "“Ship offline mode to both stores by the end of the month”",
      code: `async (d7) => (await d7.workstreams.list()).find((w) => w.title === "Mobile release 3.2").goal`,
    }),
  },
];

/** Each difference between two states, as a path and both values. */
function differences(expected: unknown, actual: unknown, path = ""): Array<string> {
  if (Object.is(expected, actual)) return [];
  const isGroup = (value: unknown): value is Readonly<Record<string, unknown>> =>
    value !== null && typeof value === "object" && !Array.isArray(value);
  if (isGroup(expected) && isGroup(actual)) {
    return [...new Set([...Object.keys(expected), ...Object.keys(actual)])].flatMap((key) =>
      differences(expected[key], actual[key], path ? `${path} > ${key}` : key),
    );
  }
  const [wanted, got] = [expected, actual].map((value) => JSON.stringify(value) ?? "nothing");
  return wanted === got ? [] : [`${path}: expected ${wanted}, got ${got}`];
}

/** What a run got wrong: empty when it did exactly what was asked. */
export function grade(
  { change, answer = [] }: Case,
  before: OrgState,
  after: OrgState,
  reply: string,
): ReadonlyArray<string> {
  const expected = structuredClone(before);
  change?.(expected);
  return [
    ...differences(expected, after),
    ...answer
      .filter((pattern) => !pattern.test(reply))
      .map((pattern) => `The reply does not match ${pattern}.`),
  ];
}
