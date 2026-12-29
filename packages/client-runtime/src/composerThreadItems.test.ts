import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import {
  matchComposerEnvironmentItems,
  matchComposerProjectItems,
  matchComposerThreadItems,
  matchComposerWorkstreamItems,
  type ComposerProjectCandidate,
  type ComposerThreadCandidate,
  type ComposerWorkstreamCandidate,
} from "./composerThreadItems.ts";
import { settleComposerSearch } from "./composerEditor/triggerContinuation.ts";
import { makeThreadOpenLedger } from "./state/threadSearch.ts";

const environmentId = EnvironmentId.make("env-composer");

it("references projects by their host folder, leaving out other machines, archives and scratch", () => {
  const project: ComposerProjectCandidate = {
    id: ProjectId.make("common"),
    environmentId,
    title: "Common library",
    workspaceRoot: "/work/Shared code",
  };
  const projects = [
    project,
    { ...project, id: ProjectId.make("remote"), environmentId: EnvironmentId.make("other") },
    { ...project, id: ProjectId.make("archived"), archivedAt: "2026-10-01T00:00:00.000Z" },
    { ...project, id: ProjectId.make("scratch"), isScratch: true as const },
  ];
  const expected = [
    {
      id: "project:env-composer:common",
      type: "path",
      path: "/work/Shared code",
      label: "Common library",
      description: "/work/Shared code",
    },
  ];
  expect(matchComposerProjectItems({ projects, environmentId, query: " COMMON " })).toEqual(
    expected,
  );
  expect(matchComposerProjectItems({ projects, environmentId, query: "shared" })).toEqual(expected);
  expect(matchComposerProjectItems({ projects, environmentId, query: "" })).toEqual([]);
  expect(matchComposerProjectItems({ projects, environmentId, query: "missing" })).toEqual([]);

  const crowded = [
    ...["web-a", "web-b", "web-c", "web-d", "web-e"].map((name) => ({
      ...project,
      id: ProjectId.make(name),
      title: name,
      workspaceRoot: `/work/${name}`,
    })),
    { ...project, id: ProjectId.make("web"), title: "Web", workspaceRoot: "/work/site" },
    { ...project, id: ProjectId.make("folder"), title: "Site", workspaceRoot: "/work/web" },
  ];
  expect(
    matchComposerProjectItems({ projects: crowded, environmentId, query: "web" }).map(
      (item) => item.label,
    ),
  ).toEqual(["Web", "Site", "web-a", "web-b", "web-c"]);
});

function shell(
  id: string,
  title: string,
  overrides: Partial<ComposerThreadCandidate> = {},
): ComposerThreadCandidate {
  return {
    environmentId,
    id: ThreadId.make(id),
    title,
    branch: null,
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    latestUserMessageAt: null,
    opens: null,
    archivedAt: null,
    lineage: { rootThreadId: ThreadId.make(id), parentThreadId: null, relationshipToParent: null },
    ...overrides,
  };
}

it("ranks thread mentions like the palette and leaves out subagent, remote-delegate, and departed threads", () => {
  const items = matchComposerThreadItems({
    threadOpens: makeThreadOpenLedger(),
    shells: [
      shell("newer-mid-word", "Remodel the settings page", {
        updatedAt: "2026-10-20T00:00:00.000Z",
      }),
      shell("word", "Fix model picker"),
      shell("subagent", "Model review", {
        lineage: {
          rootThreadId: ThreadId.make("word"),
          parentThreadId: ThreadId.make("word"),
          relationshipToParent: "subagent",
        },
      }),
      shell("remote-delegate", "Model task", {
        delegatedFrom: {
          environmentId: EnvironmentId.make("env-parent"),
          threadId: ThreadId.make("parent"),
          title: "Model task",
        },
      }),
      shell("departed", "Model handoff", {
        handoff: {
          handoffId: "h-1",
          state: "departed",
          environmentId: EnvironmentId.make("env-dest"),
          label: "Dest",
          threadId: ThreadId.make("dest"),
        },
      }),
      shell("other-environment", "Model docs", { environmentId: EnvironmentId.make("env-other") }),
    ],
    environmentId,
    linkedEnvironments: new Map(),
    excludeThreadId: null,
    query: "model",
    now: Date.parse("2026-10-23T00:00:00.000Z"),
  });
  expect(items.map((item) => item.thread.threadId)).toEqual(["word", "newer-mid-word"]);
});

it("also offers threads on linked machines, naming the machine, but no other machine's", () => {
  const vps = EnvironmentId.make("env-vps");
  const items = matchComposerThreadItems({
    threadOpens: makeThreadOpenLedger(),
    shells: [
      shell("here", "Deploy script"),
      shell("there", "Deploy script", { environmentId: vps }),
      shell("unlinked", "Deploy notes", { environmentId: EnvironmentId.make("env-unlinked") }),
    ],
    environmentId,
    linkedEnvironments: new Map([[vps, "Hetzner VPS"]]),
    excludeThreadId: null,
    query: "deploy",
    now: Date.parse("2026-10-23T00:00:00.000Z"),
  });
  expect(items.map(({ thread, label, description }) => ({ thread, label, description }))).toEqual([
    { thread: { environmentId, threadId: "here" }, label: "Deploy script", description: "Thread" },
    {
      thread: { environmentId: vps, threadId: "there" },
      label: "Deploy script",
      description: "Thread on Hetzner VPS",
    },
  ]);

  const sameIdItems = matchComposerThreadItems({
    threadOpens: makeThreadOpenLedger(),
    shells: [
      shell("same", "Deploy script"),
      shell("same", "Deploy script", { environmentId: vps }),
    ],
    environmentId,
    linkedEnvironments: new Map([[vps, "Hetzner VPS"]]),
    excludeThreadId: ThreadId.make("same"),
    query: "deploy",
    now: Date.parse("2026-10-23T00:00:00.000Z"),
  });
  expect(sameIdItems.map(({ thread, description }) => ({ thread, description }))).toEqual([
    {
      thread: { environmentId: vps, threadId: "same" },
      description: "Thread on Hetzner VPS",
    },
  ]);
});

it("offers a thread found by a typo only when no other result holds the typed text", () => {
  const offered = (query: string, others: ReadonlyArray<{ label: string; path?: string }>) => {
    const threads = matchComposerThreadItems({
      threadOpens: makeThreadOpenLedger(),
      shells: [shell("attract", "Trial attract demos"), shell("remodel", "Remodel settings")],
      environmentId,
      linkedEnvironments: new Map(),
      excludeThreadId: null,
      query,
      now: Date.parse("2026-10-23T00:00:00.000Z"),
    });
    return settleComposerSearch({
      trigger: { kind: "path", query, rangeStart: 0, rangeEnd: query.length + 1 },
      results: [...threads, ...others],
      isPending: false,
    }).items.map((item) => item.label);
  };
  const file = { label: "index.ts", path: "src/astra/index.ts" };
  const unrelated = { label: "aStreamReader.ts", path: "src/aStreamReader.ts" };
  expect(offered("astra", [file])).toEqual(["index.ts"]);
  expect(offered("astra", [unrelated])).toEqual(["Trial attract demos", "aStreamReader.ts"]);
  // The typo pass also finds text inside a word, which is a real match.
  expect(offered("model", [{ label: "model.ts" }])).toEqual(["Remodel settings", "model.ts"]);
});

describe("matchComposerEnvironmentItems", () => {
  const environments = [
    { environmentId: EnvironmentId.make("env-here"), label: "Laptop", machine: "laptop" },
    { environmentId: EnvironmentId.make("env-vps"), label: "Hetzner VPS", machine: "cloud" },
    { environmentId: EnvironmentId.make("env-mini"), label: "Mac mini", machine: "mac-mini" },
  ] as const;

  it("offers the other machines matching the query, never the composer's own", () => {
    expect(
      matchComposerEnvironmentItems({
        environments,
        linkedEnvironments: new Map(),
        environmentId: EnvironmentId.make("env-here"),
        query: "  vps ",
      }),
    ).toEqual([
      {
        id: "environment:env-vps",
        type: "environment",
        environmentId: "env-vps",
        machine: "cloud",
        label: "Hetzner VPS",
        description: "Machine",
      },
    ]);
    expect(
      matchComposerEnvironmentItems({
        environments,
        linkedEnvironments: new Map(),
        environmentId: EnvironmentId.make("env-here"),
        query: "lap",
      }),
    ).toEqual([]);
    expect(
      matchComposerEnvironmentItems({
        environments,
        linkedEnvironments: new Map(),
        environmentId: EnvironmentId.make("env-here"),
        query: "",
      }),
    ).toEqual([]);
    const labelsFor = (label: string, query: string) =>
      matchComposerEnvironmentItems({
        environments: [
          { environmentId: EnvironmentId.make("env-other"), label, machine: "laptop" },
        ],
        linkedEnvironments: new Map(),
        environmentId: EnvironmentId.make("env-here"),
        query,
      }).map((item) => item.label);
    expect(labelsFor("Ada’s MacBook Pro", "ada's")).toEqual(["Ada’s MacBook Pro"]);
    expect(labelsFor("Café Mac", "cafe")).toEqual(["Café Mac"]);
  });
});

it("matches persistent identity threads by name and description and exposes their identity", () => {
  const items = matchComposerThreadItems({
    shells: [
      shell("agent-triage", "Triage Bot", {
        persistentIdentity: {
          name: "Triage Bot",
          description: "Handles incoming dependency issues for Project B.",
          avatarSeed: "triage-seed",
        },
      }),
      shell("normal-thread", "Unrelated work"),
    ],
    environmentId,
    linkedEnvironments: new Map(),
    excludeThreadId: null,
    query: "dependency",
    now: Date.parse("2026-10-23T00:00:00.000Z"),
    threadOpens: makeThreadOpenLedger(),
  });
  expect(items).toEqual([
    {
      id: `thread:${environmentId}:agent-triage`,
      type: "thread",
      thread: { environmentId, threadId: ThreadId.make("agent-triage") },
      label: "Triage Bot",
      description: "Handles incoming dependency issues for Project B.",
      persistentIdentity: {
        name: "Triage Bot",
        description: "Handles incoming dependency issues for Project B.",
        avatarSeed: "triage-seed",
      },
      matchedByTypo: false,
    },
  ]);
});

describe("matchComposerWorkstreamItems", () => {
  function workstream(
    id: string,
    title: string,
    overrides: Partial<ComposerWorkstreamCandidate> = {},
  ): ComposerWorkstreamCandidate {
    return {
      id,
      title,
      status: "active",
      teamSlug: null,
      persistentAgent: null,
      updatedAt: "2026-10-20T00:00:00.000Z",
      ...overrides,
    };
  }

  it("matches open workstreams by title, persistent agent slug, ws_ id prefix, team, and description while leaving out closed ones", () => {
    const workstreams = [
      workstream("ws_archived", "Hotbed Legacy", { status: "archived" }),
      workstream("ws_completed", "Hotbed Migration", { status: "completed" }),
      workstream("ws_paused", "Hotbed Staging", { status: "paused" }),
      workstream("ws_AT5apX6ZJq0C2Su1", "Hotbed Fixer", {
        persistentAgent: { slug: "hotbed-fixer", description: "Owns fleet incidents" },
      }),
      workstream("ws_Billing9999", "Billing Cleanup", {
        teamSlug: "infra",
      }),
    ];

    expect(
      matchComposerWorkstreamItems({ workstreams, query: "Hotbed" }).map((item) => ({
        id: item.id,
        label: item.label,
        description: item.description,
      })),
    ).toEqual([
      { id: "workstream:ws_AT5apX6ZJq0C2Su1", label: "Hotbed Fixer", description: "Workstream" },
      { id: "workstream:ws_paused", label: "Hotbed Staging", description: "Workstream · Paused" },
    ]);

    expect(
      matchComposerWorkstreamItems({ workstreams, query: "hotbed-fixer" }).map(
        (item) => item.workstream.id,
      ),
    ).toEqual(["ws_AT5apX6ZJq0C2Su1"]);
    expect(
      matchComposerWorkstreamItems({ workstreams, query: "ws_AT5" }).map(
        (item) => item.workstream.id,
      ),
    ).toEqual(["ws_AT5apX6ZJq0C2Su1"]);
    expect(
      matchComposerWorkstreamItems({ workstreams, query: "incidents" }).map(
        (item) => item.workstream.id,
      ),
    ).toEqual(["ws_AT5apX6ZJq0C2Su1"]);
    expect(
      matchComposerWorkstreamItems({ workstreams, query: "infra" }).map(
        (item) => item.workstream.id,
      ),
    ).toEqual(["ws_Billing9999"]);
    expect(matchComposerWorkstreamItems({ workstreams, query: "" })).toEqual([]);
  });

  it("does not match random workstream id characters on short or non-ws_ queries", () => {
    const workstreams = [
      workstream("ws_AT5apX6ZJq0C2Su1", "Billing"),
      workstream("ws_TJ9t4WBwAv8m5De4", "Alpha"),
    ];
    for (const query of ["w", "s", "ws", "ws_", "su", "at5", "tj9"]) {
      expect(matchComposerWorkstreamItems({ workstreams, query }), `query=${query}`).toEqual([]);
    }
    expect(
      matchComposerWorkstreamItems({ workstreams, query: "ws_at5" }).map(
        (item) => item.workstream.id,
      ),
    ).toEqual(["ws_AT5apX6ZJq0C2Su1"]);
  });

  it("ranks match quality ahead of active vs paused status", () => {
    const workstreams = [
      workstream("ws_paused_exact", "Hotbed", { status: "paused" }),
      ...["ws_desc_1", "ws_desc_2", "ws_desc_3", "ws_desc_4", "ws_desc_5"].map((id, index) =>
        workstream(id, `Other ${index + 1}`, {
          persistentAgent: { slug: `other-${index + 1}`, description: "Mentions hotbed" },
        }),
      ),
    ];
    expect(matchComposerWorkstreamItems({ workstreams, query: "Hotbed" })[0]?.workstream.id).toBe(
      "ws_paused_exact",
    );
  });

  it("keeps multi-word workstream queries open across spaces with settleComposerSearch", () => {
    const workstreams = [workstream("ws_fixer", "Hotbed Fixer")];
    const results = matchComposerWorkstreamItems({ workstreams, query: "Hotbed F" });
    const settled = settleComposerSearch({
      trigger: { kind: "path", query: "Hotbed F", rangeStart: 0, rangeEnd: 9 },
      results,
      isPending: false,
    });
    expect(settled.trigger).not.toBeNull();
    expect(settled.items.map((item) => item.label)).toEqual(["Hotbed Fixer"]);
  });
});
